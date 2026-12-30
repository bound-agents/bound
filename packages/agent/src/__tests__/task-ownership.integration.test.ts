import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applySchema, createDatabase } from "@bound/core";
import {
	BOUND_NAMESPACE,
	deterministicUUID,
	SYSTEM_TASK_OWNER,
	type Task,
	TypedEventEmitter,
} from "@bound/shared";
import { cleanupTmpDir } from "@bound/shared/test-utils";
import { scheduleRateLimitResume } from "../rate-limit-park";
import { Scheduler, type SchedulerConfig } from "../scheduler";
import { resolveTaskExecutionOwnership } from "../task-ownership";
import { createNotifyTool } from "../tools/notify";
import { createTaskTool } from "../tools/task";
import type { AgentLoopConfig, ToolContext } from "../types";
import { waitFor } from "./helpers";

// The executing host's default_web_user is deliberately a DIFFERENT user from
// the one who schedules: the incident had a spoke whose operator user differed
// from the user owning the scheduling thread.
const OPERATOR = deterministicUUID(BOUND_NAMESPACE, "operator");
const KARA = "45a75db9-0000-4000-8000-000000000001";
const MALLORY = "00000000-0000-4000-8000-00000000bad0";

const logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

function insertUser(db: Database, id: string, deleted = 0): void {
	const now = new Date().toISOString();
	db.run(
		"INSERT INTO users (id, display_name, platform_ids, first_seen_at, modified_at, deleted) VALUES (?, ?, NULL, ?, ?, ?)",
		[id, id.slice(0, 8), now, now, deleted],
	);
}

function insertThread(db: Database, id: string, userId: string, iface = "web"): void {
	const now = new Date().toISOString();
	db.run(
		"INSERT INTO threads (id, user_id, interface, host_origin, color, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, 'test', 0, ?, ?, ?, 0)",
		[id, userId, iface, now, now, now],
	);
}

function insertRawTask(
	db: Database,
	fields: {
		id: string;
		type: string;
		thread_id?: string | null;
		owner_user_id?: string | null;
		origin_thread_id?: string | null;
	},
): void {
	const now = new Date().toISOString();
	const past = new Date(Date.now() - 60_000).toISOString();
	db.run(
		`INSERT INTO tasks (id, type, status, trigger_spec, payload, thread_id, origin_thread_id, owner_user_id, next_run_at,
			run_count, no_history, inject_mode, alert_threshold, consecutive_failures, created_at, created_by, modified_at, deleted)
		VALUES (?, ?, 'pending', ?, 'do it', ?, ?, ?, ?, 0, 0, 'status', 5, 0, ?, 'system', ?, 0)`,
		[
			fields.id,
			fields.type,
			fields.type === "cron"
				? JSON.stringify({ type: "cron", expression: "* * * * *" })
				: fields.type === "event"
					? JSON.stringify({ type: "event", event: "webhook:x" })
					: JSON.stringify({ type: "deferred", at: past }),
			fields.thread_id ?? null,
			fields.origin_thread_id ?? null,
			fields.owner_user_id ?? null,
			past,
			now,
			now,
		],
	);
}

function insertWebhookBinding(db: Database, taskId: string, threadId: string, deleted = 0): void {
	const now = new Date().toISOString();
	db.run(
		`INSERT INTO webhooks (id, name, secret, signature_format, description, task_id, thread_id, created_at, deleted, modified_at)
		VALUES (?, ?, 'sealed', 'github', NULL, ?, ?, ?, ?, ?)`,
		[randomUUID(), `hook-${taskId.slice(0, 6)}`, taskId, threadId, now, deleted, now],
	);
}

const fullTask = (db: Database, id: string) =>
	db.query("SELECT * FROM tasks WHERE id = ?").get(id) as Task;

type TaskRow = {
	status: string;
	thread_id: string | null;
	owner_user_id: string | null;
	run_count: number;
	error: string | null;
};
const taskRow = (db: Database, id: string) =>
	db
		.query("SELECT status, thread_id, owner_user_id, run_count, error FROM tasks WHERE id = ?")
		.get(id) as TaskRow | null;
const threadOwner = (db: Database, id: string | null) =>
	id
		? ((db.query("SELECT user_id FROM threads WHERE id = ?").get(id) as { user_id: string } | null)
				?.user_id ?? null)
		: null;

describe("task ownership provenance (scheduler → child → notify)", () => {
	let tmpDir: string;
	let db: Database;
	let eventBus: TypedEventEmitter;
	let appContext: Record<string, unknown>;
	const siteId = "site-spoke";

	const toolCtx = (threadId: string | undefined): ToolContext =>
		({ db, siteId, eventBus, logger, threadId }) as unknown as ToolContext;

	beforeEach(() => {
		tmpDir = mkdtempSync(join(tmpdir(), "task-ownership-"));
		db = createDatabase(join(tmpDir, "test.db"));
		applySchema(db);
		eventBus = new TypedEventEmitter();
		insertUser(db, OPERATOR);
		insertUser(db, KARA);
		insertUser(db, MALLORY);
		appContext = {
			db,
			config: {
				allowlist: { default_web_user: "operator", users: { operator: { display_name: "Op" } } },
				modelBackends: { backends: [], default: "" },
			},
			optionalConfig: { mcp_servers: [] },
			eventBus,
			logger,
			siteId,
			hostName: "spoke",
		};
	});

	afterEach(async () => {
		db.close();
		await cleanupTmpDir(tmpDir);
	});

	async function runScheduler(
		until: () => boolean,
		onRun: (config: AgentLoopConfig) => Promise<void> = async () => {},
		opts: { ctx?: Record<string, unknown>; config?: SchedulerConfig } = {},
	): Promise<void> {
		const factory = (config: AgentLoopConfig) =>
			({
				run: async () => {
					await onRun(config);
					return { messagesCreated: 1, toolCallsMade: 0, filesChanged: 0 };
				},
			}) as never;
		const scheduler = new Scheduler((opts.ctx ?? appContext) as never, factory, opts.config);
		const { stop } = scheduler.start(20);
		try {
			await waitFor(until, { message: "scheduler condition not reached", timeoutMs: 15_000 });
		} finally {
			stop();
		}
	}

	it("a user task and its child run as the scheduling user, so notify back to the parent succeeds", async () => {
		const parent = randomUUID();
		insertThread(db, parent, KARA);

		const scheduled = await createTaskTool(toolCtx(parent)).execute?.({
			action: "schedule",
			task_description: "watch CI, then follow up",
			delay: "now",
		});
		const taskId = String(scheduled).trim();
		expect(taskRow(db, taskId)?.owner_user_id).toBe(KARA);

		let childId: string | null = null;
		let notifyResult: string | null = null;
		await runScheduler(
			() => notifyResult !== null,
			async (config) => {
				if (config.taskId === taskId) {
					const r = await createTaskTool(toolCtx(config.threadId)).execute?.({
						action: "schedule",
						task_description: "report the result to the parent",
						delay: "now",
					});
					childId = String(r).trim();
				} else if (childId && config.taskId === childId) {
					notifyResult = String(
						await createNotifyTool(toolCtx(config.threadId)).execute?.({
							thread_id: parent,
							message: "CI is green",
							background: true,
						}),
					);
				}
			},
		);

		const first = taskRow(db, taskId);
		const child = taskRow(db, childId ?? "");
		expect(threadOwner(db, first?.thread_id ?? null)).toBe(KARA);
		expect(child?.owner_user_id).toBe(KARA);
		expect(threadOwner(db, child?.thread_id ?? null)).toBe(KARA);
		expect(notifyResult).toMatch(/^Notification enqueued for thread/);
		// The guard is untouched: an operator-owned thread still cannot notify Kara.
		const operatorThread = randomUUID();
		insertThread(db, operatorThread, OPERATOR, "scheduler");
		const blocked = await createNotifyTool(toolCtx(operatorThread)).execute?.({
			thread_id: parent,
			message: "x",
		});
		expect(blocked).toBe("Error: Cannot notify a thread owned by a different user.");
	}, 20_000);

	it("rejects scheduling against a foreign user's thread, leaving no task behind", async () => {
		const malloryThread = randomUUID();
		const karaThread = randomUUID();
		insertThread(db, malloryThread, MALLORY);
		insertThread(db, karaThread, KARA);
		const result = await createTaskTool(toolCtx(malloryThread)).execute?.({
			action: "schedule",
			task_description: "impersonate",
			delay: "now",
			thread_id: karaThread,
		});
		expect(String(result)).toMatch(/owned by a different user/);
		expect((db.query("SELECT COUNT(*) AS n FROM tasks").get() as { n: number }).n).toBe(0);
	});

	it("parks a legacy task with no owner and no bound thread instead of running it as the host operator", async () => {
		const origin = randomUUID();
		insertThread(db, origin, KARA);
		const id = randomUUID();
		insertRawTask(db, { id, type: "deferred" });
		db.run("UPDATE tasks SET origin_thread_id = ? WHERE id = ?", [origin, id]);
		let ran = false;
		await runScheduler(
			() => taskRow(db, id)?.status === "failed",
			async () => {
				ran = true;
			},
		);
		expect(ran).toBe(false);
		expect(taskRow(db, id)?.error).toMatch(
			/task ownership unresolved.*no system-producer provenance/,
		);
		expect(taskRow(db, id)?.thread_id).toBeNull();
		expect(taskRow(db, id)?.owner_user_id).toBeNull();
	});

	it("parks an ambiguous legacy task (scheduled by A, executed as B) without elevating either identity", async () => {
		// Kara scheduled it; a pre-ownership host minted its execution thread as
		// its own operator. Neither thread is ownership provenance.
		const origin = randomUUID();
		insertThread(db, origin, KARA);
		const execAsOperator = randomUUID();
		insertThread(db, execAsOperator, OPERATOR, "scheduler");
		const execAsKara = randomUUID();
		insertThread(db, execAsKara, KARA, "scheduler");
		const asB = randomUUID();
		insertRawTask(db, {
			id: asB,
			type: "deferred",
			thread_id: execAsOperator,
			origin_thread_id: origin,
		});
		const asA = randomUUID();
		insertRawTask(db, { id: asA, type: "cron", thread_id: execAsKara, origin_thread_id: origin });
		const threadsBefore = (db.query("SELECT COUNT(*) AS n FROM threads").get() as { n: number }).n;
		let ran = false;
		await runScheduler(
			() => taskRow(db, asB)?.status === "failed" && taskRow(db, asA)?.status === "failed",
			async () => {
				ran = true;
			},
		);
		expect(ran).toBe(false);
		for (const [id, exec] of [
			[asB, execAsOperator],
			[asA, execAsKara],
		] as const) {
			const row = taskRow(db, id);
			expect(row?.owner_user_id).toBeNull();
			expect(row?.thread_id).toBe(exec);
			expect(row?.run_count).toBe(0);
			expect(row?.error).toMatch(/task ownership unresolved/);
		}
		expect(threadOwner(db, execAsOperator)).toBe(OPERATOR);
		expect((db.query("SELECT COUNT(*) AS n FROM threads").get() as { n: number }).n).toBe(
			threadsBefore,
		);
	}, 20_000);

	it("parks a task whose owner user is deleted, or that is bound to another user's thread", async () => {
		const gone = randomUUID();
		insertUser(db, gone, 1);
		const deletedOwner = randomUUID();
		insertRawTask(db, { id: deletedOwner, type: "deferred", owner_user_id: gone });
		const foreignThread = randomUUID();
		insertThread(db, foreignThread, MALLORY);
		const crossBound = randomUUID();
		insertRawTask(db, {
			id: crossBound,
			type: "deferred",
			owner_user_id: KARA,
			thread_id: foreignThread,
		});
		await runScheduler(
			() =>
				taskRow(db, deletedOwner)?.status === "failed" &&
				taskRow(db, crossBound)?.status === "failed",
		);
		expect(taskRow(db, deletedOwner)?.error).toMatch(/does not exist or was deleted/);
		expect(taskRow(db, crossBound)?.error).toMatch(/bound to thread .* owned by/);
	}, 20_000);

	it("never runs a task on an aux thread, whatever its type (#969)", async () => {
		const aux = randomUUID();
		insertThread(db, aux, KARA, "aux");
		db.run("UPDATE threads SET agent_id = 'worker' WHERE id = ?", [aux]);
		const ids = ["deferred", "cron"].map((type) => {
			const id = randomUUID();
			insertRawTask(db, { id, type, owner_user_id: KARA, thread_id: aux });
			return id;
		});
		const runs: string[] = [];
		await runScheduler(
			() => ids.every((id) => taskRow(db, id)?.status !== "pending" && taskRow(db, id)?.error),
			async (config) => {
				runs.push(config.threadId);
			},
		);
		expect(runs).toEqual([]);
		for (const id of ids) {
			expect(taskRow(db, id)).toMatchObject({ status: "failed", run_count: 0, thread_id: aux });
			expect(taskRow(db, id)?.error).toMatch(/auxiliary agent thread/);
		}
		expect(db.query("SELECT id FROM messages WHERE thread_id = ?").all(aux)).toEqual([]);
	}, 20_000);

	it("never runs a usage-limit resume whose thread row is missing (#973)", async () => {
		const missing = randomUUID();
		const { taskId } = scheduleRateLimitResume(db, siteId, {
			threadId: missing,
			model: "m",
			modelHint: null,
			routeId: null,
			// Due before the other task, so it is passed over and not just later.
			resetsAt: Date.now() - 120_000,
			attempt: 1,
		});
		// The parking host knew the owner; only the thread row is absent here.
		db.run("UPDATE tasks SET owner_user_id = ? WHERE id = ?", [KARA, taskId]);
		const ordinary = randomUUID();
		const minted = randomUUID();
		insertRawTask(db, { id: ordinary, type: "deferred", owner_user_id: KARA, thread_id: minted });
		const runs: string[] = [];
		await runScheduler(
			() => taskRow(db, ordinary)?.run_count === 1,
			async (config) => {
				runs.push(config.threadId);
			},
		);
		// Any other task still creates the thread it names.
		expect(runs).toEqual([minted]);
		expect(threadOwner(db, minted)).toBe(KARA);
		expect(threadOwner(db, missing)).toBeNull();
		expect(db.query("SELECT id FROM messages WHERE thread_id = ?").all(missing)).toEqual([]);
		// It waits for the row instead (#974).
		expect(taskRow(db, taskId)).toMatchObject({ status: "pending", run_count: 0, error: null });
	}, 20_000);

	it("backfills a legacy webhook event task only from its producer binding", async () => {
		const delivery = randomUUID();
		insertThread(db, delivery, SYSTEM_TASK_OWNER, "webhook");
		const id = randomUUID();
		insertRawTask(db, { id, type: "event", thread_id: delivery });
		insertWebhookBinding(db, id, delivery);
		const ownership = resolveTaskExecutionOwnership(db, fullTask(db, id), OPERATOR);
		expect(ownership).toEqual({
			ok: true,
			ownerUserId: SYSTEM_TASK_OWNER,
			threadUserId: OPERATOR,
			backfill: true,
		});
	});

	it("preserves the owner identity on a second host and across a retry", async () => {
		const id = randomUUID();
		insertRawTask(db, { id, type: "deferred", owner_user_id: KARA });
		// Second host: different site, different operator user.
		const hostB = {
			...appContext,
			siteId: "site-b",
			hostName: "host-b",
			config: {
				allowlist: { default_web_user: "bob", users: { bob: { display_name: "Bob" } } },
				modelBackends: { backends: [], default: "" },
			},
		};
		const seen: string[] = [];
		await runScheduler(
			() => taskRow(db, id)?.run_count === 1,
			async (config) => {
				seen.push(config.threadId);
			},
			{ ctx: hostB },
		);
		const firstThread = taskRow(db, id)?.thread_id ?? null;
		expect(threadOwner(db, firstThread)).toBe(KARA);
		expect(taskRow(db, id)?.owner_user_id).toBe(KARA);

		// Retry on the original host re-uses the bound thread and identity.
		const past = new Date(Date.now() - 60_000).toISOString();
		db.run(
			"UPDATE tasks SET status = 'pending', next_run_at = ?, trigger_spec = ?, claimed_by = NULL, lease_id = NULL WHERE id = ?",
			[past, JSON.stringify({ type: "deferred", at: past }), id],
		);
		await runScheduler(
			() => taskRow(db, id)?.run_count === 2,
			async (config) => {
				seen.push(config.threadId);
			},
		);
		expect(taskRow(db, id)?.thread_id).toBe(firstThread);
		expect(taskRow(db, id)?.owner_user_id).toBe(KARA);
		expect(seen).toEqual([firstThread, firstThread]);
		expect(threadOwner(db, firstThread)).toBe(KARA);
	}, 30_000);

	it("cron rotation mints the replacement thread for the task owner, not the host operator", async () => {
		const exec = randomUUID();
		insertThread(db, exec, KARA, "scheduler");
		const now = new Date().toISOString();
		const insert = db.prepare(
			"INSERT INTO messages (id, thread_id, role, content, created_at, modified_at, host_origin, deleted) VALUES (?, ?, 'assistant', 'x', ?, ?, 'test', 0)",
		);
		for (let i = 0; i < 201; i++) insert.run(randomUUID(), exec, now, now);
		const id = randomUUID();
		insertRawTask(db, { id, type: "cron", thread_id: exec, owner_user_id: KARA });
		await runScheduler(() => (taskRow(db, id)?.run_count ?? 0) >= 1);
		const rotated = taskRow(db, id)?.thread_id ?? null;
		expect(rotated).not.toBe(exec);
		expect(threadOwner(db, rotated)).toBe(KARA);
	});

	it("system-owned tasks keep running under the host operator", async () => {
		const id = randomUUID();
		insertRawTask(db, { id, type: "deferred", owner_user_id: SYSTEM_TASK_OWNER });
		await runScheduler(() => taskRow(db, id)?.run_count === 1);
		expect(threadOwner(db, taskRow(db, id)?.thread_id ?? null)).toBe(OPERATOR);
	});

	it("a system task bound to another operator's thread runs in a new system-owned thread (#915)", async () => {
		// Kara is the operator of the host that first ran it; this host's operator differs.
		const foreign = randomUUID();
		insertThread(db, foreign, KARA, "scheduler");
		const own = randomUUID();
		insertThread(db, own, OPERATOR, "scheduler");
		const delivery = randomUUID();
		insertThread(db, delivery, SYSTEM_TASK_OWNER, "webhook");
		const [moved, kept, keptSystem] = [foreign, own, delivery].map((thread_id) => {
			const id = randomUUID();
			insertRawTask(db, { id, type: "deferred", owner_user_id: SYSTEM_TASK_OWNER, thread_id });
			return id;
		});
		const runs = new Map<string, string>();
		await runScheduler(
			() => runs.size === 3 && taskRow(db, moved)?.status !== "running",
			async (config) => {
				if (config.taskId) runs.set(config.taskId, config.threadId);
			},
		);
		const fresh = runs.get(moved) ?? null;
		expect(fresh).not.toBe(foreign);
		expect(threadOwner(db, fresh)).toBe(SYSTEM_TASK_OWNER);
		expect(taskRow(db, moved)?.thread_id).toBe(fresh);
		expect(db.query("SELECT id FROM messages WHERE thread_id = ?").all(foreign)).toEqual([]);
		// One operator: threads of this operator or the system are kept.
		expect(runs.get(kept)).toBe(own);
		expect(runs.get(keptSystem)).toBe(delivery);
	}, 20_000);

	it("a system task alternating between hosts with different operators moves once and then keeps its thread (#915)", async () => {
		const foreign = randomUUID();
		insertThread(db, foreign, KARA, "scheduler");
		const id = randomUUID();
		insertRawTask(db, {
			id,
			type: "deferred",
			owner_user_id: SYSTEM_TASK_OWNER,
			thread_id: foreign,
		});
		const config = appContext.config as Record<string, unknown>;
		const hosts = [
			appContext,
			{
				...appContext,
				config: {
					...config,
					allowlist: { default_web_user: "other", users: { other: { display_name: "Other" } } },
				},
			},
		];
		const threads: string[] = [];
		for (const ctx of [...hosts, ...hosts]) {
			db.run(
				"UPDATE tasks SET status = 'pending', next_run_at = ?, claimed_by = NULL, claimed_at = NULL, lease_id = NULL WHERE id = ?",
				[new Date(Date.now() - 60_000).toISOString(), id],
			);
			const before = threads.length;
			await runScheduler(
				() => threads.length > before && taskRow(db, id)?.status !== "running",
				async (c) => {
					if (c.taskId === id) threads.push(c.threadId);
				},
				{ ctx },
			);
		}
		expect(threads).toHaveLength(4);
		expect(threads[0]).not.toBe(foreign);
		expect(new Set(threads).size).toBe(1);
		expect(threadOwner(db, threads[0] ?? null)).toBe(SYSTEM_TASK_OWNER);
		expect(taskRow(db, id)?.thread_id).toBe(threads[0]);
	}, 60_000);

	it("a run that lost its lease does not rebind the task to a new thread (#915)", async () => {
		const foreign = randomUUID();
		insertThread(db, foreign, KARA, "scheduler");
		const id = randomUUID();
		insertRawTask(db, {
			id,
			type: "deferred",
			owner_user_id: SYSTEM_TASK_OWNER,
			thread_id: foreign,
		});
		// A peer claims the task again after this run's lease check, just before the rebind.
		let reclaimed = false;
		const reclaimingLogger = {
			...logger,
			info: (message: string) => {
				if (message.includes("another operator's thread")) {
					db.run("UPDATE tasks SET lease_id = 'peer-lease', claimed_by = 'peer' WHERE id = ?", [
						id,
					]);
					reclaimed = true;
				}
			},
		};
		let ran = false;
		await runScheduler(
			() => reclaimed,
			async () => {
				ran = true;
			},
			{ ctx: { ...appContext, logger: reclaimingLogger } },
		);
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(ran).toBe(false);
		expect(taskRow(db, id)?.thread_id).toBe(foreign);
		expect(
			(db.query("SELECT lease_id FROM tasks WHERE id = ?").get(id) as { lease_id: string })
				.lease_id,
		).toBe("peer-lease");
	}, 20_000);

	it("system descendants: children of a system task are owned by its execution thread's user", async () => {
		// A system task executes for the host operator, so a child it schedules
		// is an operator-owned user task, never system-elevated.
		const id = randomUUID();
		insertRawTask(db, { id, type: "deferred", owner_user_id: SYSTEM_TASK_OWNER });
		let childId: string | null = null;
		await runScheduler(
			() => childId !== null,
			async (config) => {
				if (config.taskId !== id) return;
				const r = await createTaskTool(toolCtx(config.threadId)).execute?.({
					action: "schedule",
					task_description: "child of system task",
					delay: "1h",
				});
				childId = String(r).trim();
			},
		);
		const child = fullTask(db, childId ?? "");
		expect(child.owner_user_id).toBe(OPERATOR);
		expect(child.requires).toBeNull();

		// A child scheduled from a system-owned delivery thread stays system-owned
		// (system work is not user identity).
		const delivery = randomUUID();
		insertThread(db, delivery, SYSTEM_TASK_OWNER, "webhook");
		const r2 = await createTaskTool(toolCtx(delivery)).execute?.({
			action: "schedule",
			task_description: "child of delivery thread",
			delay: "1h",
		});
		const sysChild = fullTask(db, String(r2).trim());
		expect(sysChild.owner_user_id).toBe(SYSTEM_TASK_OWNER);
		expect(sysChild.requires).toBeNull();
	}, 20_000);
});

describe("resolveTaskExecutionOwnership", () => {
	let db: Database;
	beforeEach(() => {
		db = createDatabase(":memory:");
		applySchema(db);
		insertUser(db, KARA);
	});
	afterEach(() => db.close());

	it("treats legacy heartbeat/consolidation rows as system-owned without trusting their threads", () => {
		const t = randomUUID();
		insertThread(db, t, MALLORY, "scheduler");
		for (const type of ["heartbeat", "consolidation"] as const) {
			expect(
				resolveTaskExecutionOwnership(
					db,
					{ id: "x", type, thread_id: t, owner_user_id: null },
					OPERATOR,
				),
			).toEqual({
				ok: true,
				ownerUserId: SYSTEM_TASK_OWNER,
				threadUserId: OPERATOR,
				backfill: true,
			});
		}
	});

	it("resolves legacy event tasks only from a live producer binding with a matching system delivery thread", () => {
		const ok = (id: string, thread: string | null) =>
			resolveTaskExecutionOwnership(
				db,
				{ id, type: "event", thread_id: thread, owner_user_id: null },
				OPERATOR,
			).ok;
		const sysThread = randomUUID();
		insertThread(db, sysThread, SYSTEM_TASK_OWNER, "webhook");
		const otherSys = randomUUID();
		insertThread(db, otherSys, SYSTEM_TASK_OWNER, "webhook");
		const userThread = randomUUID();
		insertThread(db, userThread, KARA, "webhook");

		const bound = randomUUID();
		insertWebhookBinding(db, bound, sysThread);
		expect(ok(bound, sysThread)).toBe(true);

		// A system-owned thread alone is not provenance.
		expect(ok(randomUUID(), sysThread)).toBe(false);
		// Deleted binding.
		const deleted = randomUUID();
		insertWebhookBinding(db, deleted, sysThread, 1);
		expect(ok(deleted, sysThread)).toBe(false);
		// Binding names a different delivery thread than the task is bound to.
		const mismatched = randomUUID();
		insertWebhookBinding(db, mismatched, otherSys);
		expect(ok(mismatched, sysThread)).toBe(false);
		// Delivery thread owned by a user, not the system.
		const userBound = randomUUID();
		insertWebhookBinding(db, userBound, userThread);
		expect(ok(userBound, userThread)).toBe(false);
		// Non-event legacy types never resolve from bindings.
		expect(
			resolveTaskExecutionOwnership(
				db,
				{ id: bound, type: "cron", thread_id: sysThread, owner_user_id: null },
				OPERATOR,
			).ok,
		).toBe(false);
	});

	it("rate-limit resume tasks are owned by the parked thread's user", () => {
		const t = randomUUID();
		insertThread(db, t, KARA);
		const { taskId } = scheduleRateLimitResume(db, "site", {
			threadId: t,
			model: "m",
			modelHint: null,
			routeId: null,
			resetsAt: Date.now() + 60_000,
			attempt: 1,
		});
		expect(
			(
				db.query("SELECT owner_user_id FROM tasks WHERE id = ?").get(taskId) as {
					owner_user_id: string;
				}
			).owner_user_id,
		).toBe(KARA);
	});

	it("never trusts a missing user owner row", () => {
		expect(
			resolveTaskExecutionOwnership(
				db,
				{ id: "x", type: "deferred", thread_id: null, owner_user_id: "nobody" },
				OPERATOR,
			).ok,
		).toBe(false);
	});

	it("system tasks keep only operator or system threads; seeded types keep any thread (#915)", () => {
		const kara = randomUUID();
		insertThread(db, kara, KARA, "scheduler");
		const resolve = (type: string, thread_id = kara) =>
			resolveTaskExecutionOwnership(
				db,
				{ id: "x", type, thread_id, owner_user_id: SYSTEM_TASK_OWNER },
				OPERATOR,
			);
		const base = {
			ok: true,
			ownerUserId: SYSTEM_TASK_OWNER,
			threadUserId: OPERATOR,
			backfill: false,
		};
		const system = { ...base, threadUserId: SYSTEM_TASK_OWNER };
		for (const type of ["deferred", "cron", "event"]) {
			expect(resolve(type)).toEqual({ ...system, freshThread: true });
		}
		// Heartbeat and consolidation fire on every host and keep one thread.
		for (const type of ["heartbeat", "consolidation"]) {
			expect(resolve(type)).toEqual(base);
		}
		const op = randomUUID();
		insertThread(db, op, OPERATOR, "scheduler");
		expect(resolve("deferred", op)).toEqual(base);
		// A system-owned thread is kept.
		const sys = randomUUID();
		insertThread(db, sys, SYSTEM_TASK_OWNER, "scheduler");
		expect(resolve("cron", sys)).toEqual(base);
	});
});

describe("system/operator principal crosses system delivery threads (#645, #647)", () => {
	let tmpDir: string;
	let db: Database;
	let eventBus: TypedEventEmitter;
	const siteId = "site-spoke";

	const ctxFor = (threadId: string, taskId?: string): ToolContext =>
		({
			db,
			siteId,
			eventBus,
			logger,
			threadId,
			taskId,
			operatorUserId: OPERATOR,
		}) as unknown as ToolContext;

	let heartbeatTask: string;
	let heartbeatThread: string;
	let discordThread: string;
	let karaThread: string;
	let malloryThread: string;

	beforeEach(() => {
		tmpDir = mkdtempSync(join(tmpdir(), "task-ownership-system-"));
		db = createDatabase(join(tmpDir, "test.db"));
		applySchema(db);
		eventBus = new TypedEventEmitter();
		insertUser(db, OPERATOR);
		insertUser(db, KARA);
		insertUser(db, MALLORY);
		// Heartbeat: system-owned task whose execution thread is the operator's.
		heartbeatThread = randomUUID();
		insertThread(db, heartbeatThread, OPERATOR, "scheduler");
		heartbeatTask = randomUUID();
		insertRawTask(db, {
			id: heartbeatTask,
			type: "cron",
			thread_id: heartbeatThread,
			owner_user_id: SYSTEM_TASK_OWNER,
		});
		discordThread = randomUUID();
		insertThread(db, discordThread, SYSTEM_TASK_OWNER, "platform");
		karaThread = randomUUID();
		insertThread(db, karaThread, KARA);
		malloryThread = randomUUID();
		insertThread(db, malloryThread, MALLORY);
	});

	afterEach(async () => {
		db.close();
		await cleanupTmpDir(tmpDir);
	});

	it("heartbeat notifies a system-owned delivery thread", async () => {
		const result = await createNotifyTool(ctxFor(heartbeatThread, heartbeatTask)).execute?.({
			thread_id: discordThread,
			message: "recover the stranded DM",
			background: true,
		});
		expect(String(result)).toMatch(/^Notification enqueued for thread/);
	});

	it("a system-owned task is system-acting even without the operator id wired", async () => {
		const ctx = { ...ctxFor(heartbeatThread, heartbeatTask), operatorUserId: undefined };
		const result = await createNotifyTool(ctx as ToolContext).execute?.({
			thread_id: discordThread,
			message: "x",
			background: true,
		});
		expect(String(result)).toMatch(/^Notification enqueued for thread/);
	});
	it("heartbeat schedules a recovery task against a system-owned delivery thread", async () => {
		const result = await createTaskTool(ctxFor(heartbeatThread, heartbeatTask)).execute?.({
			action: "schedule",
			task_description: "retry the stranded DM",
			delay: "now",
			thread_id: discordThread,
		});
		const [id] = String(result).trim().split("\n");
		const row = db
			.query("SELECT owner_user_id, origin_thread_id FROM tasks WHERE id = ?")
			.get(id) as {
			owner_user_id: string;
			origin_thread_id: string;
		} | null;
		expect(row?.owner_user_id).toBe(OPERATOR);
		expect(row?.origin_thread_id).toBe(discordThread);
	});

	it("a system delivery thread notifies the operator's thread", async () => {
		const operatorThread = randomUUID();
		insertThread(db, operatorThread, OPERATOR);
		const result = await createNotifyTool(ctxFor(discordThread)).execute?.({
			thread_id: operatorThread,
			message: "DM answered",
			background: true,
		});
		expect(String(result)).toMatch(/^Notification enqueued for thread/);
	});

	it("the system/operator principal never reaches a non-operator human", async () => {
		for (const caller of [discordThread, heartbeatThread]) {
			const r = await createNotifyTool(ctxFor(caller, heartbeatTask)).execute?.({
				thread_id: karaThread,
				message: "x",
				background: true,
			});
			expect(r).toBe("Error: Cannot notify a thread owned by a different user.");
		}
		const scheduled = await createTaskTool(ctxFor(heartbeatThread, heartbeatTask)).execute?.({
			action: "schedule",
			task_description: "x",
			delay: "now",
			thread_id: karaThread,
		});
		expect(String(scheduled)).toMatch(/owned by a different user/);
	});

	it("distinct humans stay isolated from each other and from system threads", async () => {
		const notifyKara = await createNotifyTool(ctxFor(malloryThread)).execute?.({
			thread_id: karaThread,
			message: "x",
			background: true,
		});
		expect(notifyKara).toBe("Error: Cannot notify a thread owned by a different user.");
		const notifySystem = await createNotifyTool(ctxFor(malloryThread)).execute?.({
			thread_id: discordThread,
			message: "x",
			background: true,
		});
		expect(notifySystem).toBe("Error: Cannot notify a thread owned by a different user.");
		// A non-operator human's thread acts only for that human.
		for (const target of [karaThread, discordThread]) {
			const r = await createTaskTool(ctxFor(malloryThread)).execute?.({
				action: "schedule",
				task_description: "x",
				delay: "now",
				thread_id: target,
			});
			expect(String(r)).toMatch(/owned by a different user/);
		}
		expect(
			(
				db.query("SELECT COUNT(*) AS n FROM tasks WHERE id != ?").get(heartbeatTask) as {
					n: number;
				}
			).n,
		).toBe(0);
	});
});
