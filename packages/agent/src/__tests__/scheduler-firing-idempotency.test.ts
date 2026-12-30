/**
 * Regression (#432): a second dispatcher of a firing must not hard-fail on the
 * deterministic wakeup / quiescence message ids.
 *
 * runTask derives the wakeup triplet and quiescence note ids from
 * `computeFiringKey(task.id, task.next_run_at)`. When a peer's rows for the same
 * firing replicate here first (or a prior local dispatch persisted them before
 * stale-running recovery), a plain insert threw `UNIQUE constraint failed:
 * messages.id`; the hard-error path then bumped `consecutive_failures`, marked
 * the task `failed`, and wrote a `failalert` into the live thread.
 *
 * Contract under test (real runTask path via scheduler.start):
 *  - existing wakeup id: no loop runs, no alert, consecutive_failures unchanged,
 *    claim released (cron advanced to pending; deferred closed), no extra rows.
 *  - existing quiescence id: the firing runs normally and the note is not re-inserted.
 */

import type { Database } from "bun:sqlite";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	setSystemTime,
	spyOn,
} from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentLoopConfig, AgentLoopResult } from "@bound/agent";
import type { AppContext } from "@bound/core";
import { applyMetricsSchema, applySchema, createDatabase, findTaskById } from "@bound/core";
import type { ChangeLogEntry } from "@bound/shared";
import { BOUND_NAMESPACE, deterministicUUID, TypedEventEmitter } from "@bound/shared";
import { cleanupTmpDir } from "@bound/shared/test-utils";
import { applyLWWReducer } from "@bound/sync";
import { Scheduler } from "../scheduler";
import {
	computeFiringKey,
	deriveFiringArtifactId,
	deriveFiringWakeupIds,
} from "../task-resolution";
import { ownFixtureTasksAsSystem, sleep, waitFor } from "./helpers";

describe("Scheduler: deterministic firing ids already present (#432)", () => {
	let tmpDir: string;
	let db: Database;
	let siteId: string;
	let eventBus: TypedEventEmitter;

	beforeAll(() => {
		tmpDir = mkdtempSync(join(tmpdir(), `sched-firing-idem-${randomBytes(4).toString("hex")}-`));
		db = createDatabase(join(tmpDir, "test.db"));
		applySchema(db);
		ownFixtureTasksAsSystem(db);
		applyMetricsSchema(db);
	});

	beforeEach(() => {
		siteId = randomUUID();
		eventBus = new TypedEventEmitter();
		db.run("DELETE FROM host_meta");
		db.run("INSERT INTO host_meta (key, value) VALUES ('site_id', ?)", [siteId]);
	});

	afterEach(() => {
		db.run("DELETE FROM tasks");
		db.run("DELETE FROM turns");
		db.run("DELETE FROM messages");
		db.run("DELETE FROM threads");
		db.run("DELETE FROM advisories");
	});

	afterAll(async () => {
		db.close();
		await cleanupTmpDir(tmpDir);
	});

	function makeCtx(): AppContext {
		return {
			db,
			logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
			eventBus,
			hostName: "test-host",
			siteId,
			config: {
				allowlist: { default_web_user: "test", users: { test: { display_name: "Test" } } },
				modelBackends: {
					backends: [
						{
							id: "mock",
							provider: "openai-compatible",
							model: "mock",
							base_url: "http://localhost:11434",
							context_window: 8000,
							price_per_m_input: 0,
							price_per_m_output: 0,
						},
					],
					default: "mock",
				},
			},
			optionalConfig: {},
		} as unknown as AppContext;
	}

	function recordingFactory(configs: AgentLoopConfig[]) {
		return (config: AgentLoopConfig) => ({
			run: async (): Promise<AgentLoopResult> => {
				configs.push(config);
				return { messagesCreated: 1, toolCallsMade: 0, filesChanged: 0 };
			},
		});
	}

	const CRON_SPEC = JSON.stringify({ type: "cron", expression: "0 * * * *" });
	const HEARTBEAT_SPEC = JSON.stringify({ type: "heartbeat", interval_ms: 1_800_000 });

	function specFor(type: "cron" | "deferred" | "heartbeat"): string {
		if (type === "cron") return CRON_SPEC;
		if (type === "heartbeat") return HEARTBEAT_SPEC;
		return '{"type":"deferred"}';
	}

	function insertTask(opts: {
		id: string;
		type: "cron" | "deferred" | "heartbeat";
		threadId: string;
		nextRunAt: string;
	}): void {
		const now = new Date().toISOString();
		db.run(
			`INSERT INTO tasks (
				id, type, status, trigger_spec, payload, thread_id,
				claimed_by, claimed_at, lease_id, next_run_at, last_run_at,
				run_count, max_runs, requires, model_hint, no_history,
				inject_mode, depends_on, require_success, alert_threshold,
				consecutive_failures, event_depth, no_quiescence,
				heartbeat_at, result, error, created_at, created_by, modified_at, deleted
			) VALUES (
				?, ?, 'pending', ?, 'do the thing', ?,
				NULL, NULL, NULL, ?, NULL,
				0, NULL, NULL, NULL, 0,
				'results', NULL, 0, 1,
				0, 0, 0,
				NULL, NULL, NULL, ?, 'system', ?, 0
			)`,
			[opts.id, opts.type, specFor(opts.type), opts.threadId, opts.nextRunAt, now, now],
		);
	}

	function insertThread(id: string): void {
		const now = new Date().toISOString();
		db.run(
			`INSERT INTO threads (id, user_id, interface, host_origin, created_at, last_message_at, modified_at, deleted)
			 VALUES (?, ?, 'scheduler', ?, ?, ?, ?, 0)`,
			// The host operator owns it: system tasks keep only operator or system threads (#915).
			[id, deterministicUUID(BOUND_NAMESPACE, "test"), siteId, now, now, now],
		);
	}

	function insertMessage(id: string, threadId: string, role: string, content: string): void {
		const now = new Date().toISOString();
		db.run(
			`INSERT INTO messages (id, thread_id, role, content, created_at, modified_at, host_origin, deleted)
			 VALUES (?, ?, ?, ?, ?, ?, 'peer-site', 0)`,
			[id, threadId, role, content, now, now],
		);
	}

	/** Seed the peer's wakeup triplet for this firing, as if it had replicated here. */
	function seedWakeupTriplet(taskId: string, nextRunAt: string, threadId: string): void {
		const key = computeFiringKey(taskId, nextRunAt) as string;
		const ids = deriveFiringWakeupIds(key);
		insertMessage(ids.wakeupMessageId, threadId, "developer", "[Task wakeup] peer");
		insertMessage(
			ids.toolCallMessageId,
			threadId,
			"tool_call",
			JSON.stringify([{ type: "tool_use", id: ids.toolUseId, name: "retrieve_task", input: {} }]),
		);
		insertMessage(ids.toolResultMessageId, threadId, "tool_result", "peer payload");
	}

	function taskRow(id: string) {
		return db
			.query(
				"SELECT status, error, result, next_run_at, claimed_by, lease_id, run_count, consecutive_failures FROM tasks WHERE id = ?",
			)
			.get(id) as {
			status: string;
			error: string | null;
			result: string | null;
			next_run_at: string | null;
			claimed_by: string | null;
			lease_id: string | null;
			run_count: number;
			consecutive_failures: number;
		};
	}

	function count(sql: string, ...params: string[]): number {
		return (db.query(sql).get(...params) as { c: number }).c;
	}

	it("releases a cron firing whose wakeup triplet already exists without failing or re-running", async () => {
		const taskId = randomUUID();
		const threadId = randomUUID();
		const nextRunAt = new Date(Date.now() - 60_000).toISOString();
		insertThread(threadId);
		insertTask({ id: taskId, type: "cron", threadId, nextRunAt });
		seedWakeupTriplet(taskId, nextRunAt, threadId);

		const configs: AgentLoopConfig[] = [];
		const scheduler = new Scheduler(makeCtx(), recordingFactory(configs));
		const { stop } = scheduler.start(10);
		try {
			await waitFor(
				() => {
					const t = taskRow(taskId);
					return t.status === "pending" && t.next_run_at !== nextRunAt;
				},
				{ timeoutMs: 5000, message: "cron firing was not released and advanced" },
			);
			await sleep(100);
		} finally {
			stop();
		}

		const task = taskRow(taskId);
		expect(task.status).toBe("pending");
		expect(task.consecutive_failures).toBe(0);
		expect(task.run_count).toBe(0);
		expect(task.claimed_by).toBeNull();
		expect(task.lease_id).toBeNull();
		expect(task.error ?? "").not.toContain("UNIQUE");
		expect(new Date(task.next_run_at as string).getTime()).toBeGreaterThan(Date.now());
		expect(configs).toHaveLength(0);
		expect(count("SELECT COUNT(*) AS c FROM messages WHERE role = 'alert'")).toBe(0);
		expect(count("SELECT COUNT(*) AS c FROM messages WHERE thread_id = ?", threadId)).toBe(3);
	});

	it("closes a deferred firing whose wakeup triplet already exists without failing or re-running", async () => {
		const taskId = randomUUID();
		const threadId = randomUUID();
		const nextRunAt = new Date(Date.now() - 60_000).toISOString();
		insertThread(threadId);
		insertTask({ id: taskId, type: "deferred", threadId, nextRunAt });
		seedWakeupTriplet(taskId, nextRunAt, threadId);

		const configs: AgentLoopConfig[] = [];
		const scheduler = new Scheduler(makeCtx(), recordingFactory(configs));
		const { stop } = scheduler.start(10);
		try {
			await waitFor(() => taskRow(taskId).status === "completed", {
				timeoutMs: 5000,
				message: "deferred firing was not released",
			});
			await sleep(100);
		} finally {
			stop();
		}

		const task = taskRow(taskId);
		expect(task.consecutive_failures).toBe(0);
		expect(task.lease_id).toBeNull();
		expect(task.result).toContain("already dispatched");
		expect(configs).toHaveLength(0);
		expect(count("SELECT COUNT(*) AS c FROM messages WHERE role = 'alert'")).toBe(0);
		expect(count("SELECT COUNT(*) AS c FROM messages WHERE thread_id = ?", threadId)).toBe(3);
	});

	it("runs normally when only the quiescence note id already exists", async () => {
		const taskId = randomUUID();
		const threadId = randomUUID();
		const nextRunAt = new Date(Date.now() - 60_000).toISOString();
		insertThread(threadId);
		insertTask({ id: taskId, type: "cron", threadId, nextRunAt });
		const quiescenceId = deriveFiringArtifactId(
			computeFiringKey(taskId, nextRunAt) as string,
			"quiescence",
		);
		insertMessage(quiescenceId, threadId, "developer", "peer quiescence note");

		const configs: AgentLoopConfig[] = [];
		const scheduler = new Scheduler(makeCtx(), recordingFactory(configs));
		const { stop } = scheduler.start(10);
		// Idle well past the 30-minute quiescence-note threshold. Set after start(),
		// which resets the idle clock; no tick runs before this synchronous write.
		(scheduler as unknown as { lastUserInteractionAt: Date }).lastUserInteractionAt = new Date(
			Date.now() - 2 * 3_600_000,
		);
		try {
			await waitFor(() => configs.length === 1 && taskRow(taskId).status === "pending", {
				timeoutMs: 5000,
				message: "cron firing with a pre-existing quiescence note did not complete",
			});
		} finally {
			stop();
		}

		const task = taskRow(taskId);
		expect(task.consecutive_failures).toBe(0);
		expect(task.error ?? "").not.toContain("UNIQUE");
		expect(count("SELECT COUNT(*) AS c FROM messages WHERE role = 'alert'")).toBe(0);
		const note = db.query("SELECT content FROM messages WHERE id = ?").get(quiescenceId) as {
			content: string;
		};
		expect(note.content).toBe("peer quiescence note");
		// Single wakeup row + the one pre-existing quiescence note.
		expect(count("SELECT COUNT(*) AS c FROM messages WHERE thread_id = ?", threadId)).toBe(2);
	});

	it("starts the heartbeat loop before scanning the outbox audit", async () => {
		const taskId = randomUUID();
		const threadId = randomUUID();
		insertThread(threadId);
		insertTask({ id: taskId, type: "heartbeat", threadId, nextRunAt: new Date().toISOString() });
		const mark = () =>
			count(
				"SELECT COUNT(*) AS c FROM semantic_memory WHERE key = '_validation:outbox-audit-last-run'",
			);
		db.run("DELETE FROM semantic_memory WHERE key LIKE '_validation:%-last-run'");
		using queries = spyOn(db, "query");
		using prepares = spyOn(db, "prepare");
		const startedAudit = () =>
			[...queries.mock.calls, ...prepares.mock.calls].some(([sql]) =>
				/MIN\("?timestamp"?\).*FROM "?change_log"?/i.test(sql),
			);
		let auditAtLoopStart: boolean | undefined;
		const { stop } = new Scheduler(makeCtx(), () => ({
			run: async () => {
				auditAtLoopStart = startedAudit();
				return { messagesCreated: 1, toolCallsMade: 0, filesChanged: 0 };
			},
		})).start(10);
		try {
			await waitFor(() => taskRow(taskId).run_count === 1);
			expect(auditAtLoopStart).toBe(false);
			expect(startedAudit()).toBe(true);
			expect(mark()).toBe(1);
		} finally {
			stop();
			db.run("DELETE FROM semantic_memory WHERE key LIKE '_validation:%-last-run'");
		}
	});

	it("reads the heartbeat thread list from the firing's execution thread", async () => {
		const taskId = randomUUID();
		const threadId = randomUUID();
		const siblingId = randomUUID();
		insertThread(threadId);
		insertThread(siblingId);
		db.run("UPDATE threads SET title = 'Sibling work' WHERE id = ?", [siblingId]);
		insertMessage(randomUUID(), siblingId, "assistant", "done");
		insertTask({ id: taskId, type: "heartbeat", threadId, nextRunAt: new Date().toISOString() });
		db.run("UPDATE tasks SET last_run_at = ? WHERE id = ?", [
			new Date(Date.now() - 3_600_000).toISOString(),
			taskId,
		]);

		const { stop } = new Scheduler(makeCtx(), recordingFactory([])).start(10);
		try {
			await waitFor(() => taskRow(taskId).run_count === 1);
		} finally {
			stop();
		}

		const delivered = db
			.query("SELECT content FROM messages WHERE thread_id = ?")
			.all(threadId) as Array<{ content: string }>;
		expect(delivered.map((m) => m.content).join("\n")).toContain('- [you] "Sibling work": 1');
	});

	it("excludes the lease settle wait from scheduler preflight timing", async () => {
		const taskId = randomUUID();
		const threadId = randomUUID();
		insertThread(threadId);
		insertTask({ id: taskId, type: "heartbeat", threadId, nextRunAt: new Date().toISOString() });
		const ctx = makeCtx();
		using warnings = spyOn(ctx.logger, "warn");
		let monotonicMs = 0;
		let waits = 0;
		using _clock = spyOn(performance, "now").mockImplementation(() => monotonicMs);
		const originalSetTimeout = globalThis.setTimeout;
		using _timers = spyOn(globalThis, "setTimeout").mockImplementation(
			(callback, delay, ...args) => {
				if (delay !== 250) return originalSetTimeout(callback, delay, ...args);
				return originalSetTimeout(() => {
					waits++;
					monotonicMs += 250;
					callback(...args);
				}, 0);
			},
		);
		const configs: AgentLoopConfig[] = [];
		const { stop } = new Scheduler(ctx, recordingFactory(configs), {
			leaseVerifySettleMs: 250,
		}).start(10);
		try {
			await waitFor(() => configs.length === 1 && taskRow(taskId).status === "pending");
			expect(waits).toBe(1);
			expect(warnings.mock.calls.some(([, fields]) => fields?.step === "scheduler-preflight")).toBe(
				false,
			);
		} finally {
			stop();
		}
	});

	// The 2026-12-05T06:07Z incident (#445): the hub ran the 06:00 heartbeat
	// firing and its wakeup triplet + quiescence note replicated to the spoke;
	// the spoke then claimed the same pending row (same next_run_at) and its
	// second insert of the deterministic ids threw UNIQUE constraint failed.
	it("replicates the next schedule when releasing an already-dispatched heartbeat", async () => {
		const taskId = randomUUID();
		const threadId = randomUUID();
		const startedAt = "2026-01-01T00:01:00.000Z";
		const releasedAt = "2026-01-01T00:01:01.000Z";
		const expectedNextRunAt = "2026-01-01T00:30:00.000Z";
		using replica = createDatabase(":memory:");
		applySchema(replica);
		setSystemTime(new Date(startedAt));
		try {
			insertThread(threadId);
			insertTask({ id: taskId, type: "heartbeat", threadId, nextRunAt: startedAt });
			seedWakeupTriplet(taskId, startedAt, threadId);
			insertMessage(
				deriveFiringArtifactId(computeFiringKey(taskId, startedAt) as string, "quiescence"),
				threadId,
				"developer",
				"peer quiescence note",
			);

			const configs: AgentLoopConfig[] = [];
			const ctx = makeCtx();
			ctx.logger.info = (message) => {
				if (!message.includes("Firing already dispatched elsewhere")) return;
				const running = findTaskById(db, taskId);
				if (!running) throw new Error("Running task missing");
				const columns = Object.keys(running);
				replica.run(
					`INSERT INTO tasks (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
					Object.values(running),
				);
				setSystemTime(new Date(releasedAt));
			};
			const { stop } = new Scheduler(ctx, recordingFactory(configs)).start(10);
			try {
				await waitFor(
					() => taskRow(taskId).status === "pending" && findTaskById(replica, taskId) !== null,
				);
			} finally {
				stop();
			}

			const changes = db
				.query<ChangeLogEntry, [string, string]>(
					`SELECT * FROM change_log WHERE table_name = 'tasks' AND row_id = ?
				 AND json_extract(row_data, '$.modified_at') = ? ORDER BY hlc`,
				)
				.all(taskId, releasedAt);
			for (const change of changes) applyLWWReducer(replica, change);
			const scheduled = {
				status: "pending",
				next_run_at: expectedNextRunAt,
				claimed_by: null,
				lease_id: null,
				consecutive_failures: 0,
				run_count: 0,
				error: null,
			};
			expect(findTaskById(replica, taskId)).toMatchObject(scheduled);
			expect(taskRow(taskId)).toMatchObject(scheduled);
			expect(changes).toHaveLength(1);
			expect(configs).toHaveLength(0);
			expect(count("SELECT COUNT(*) AS c FROM messages WHERE role = 'alert'")).toBe(0);
			expect(count("SELECT COUNT(*) AS c FROM messages WHERE thread_id = ?", threadId)).toBe(4);
		} finally {
			setSystemTime();
		}
	});

	// A firing whose tool_call / tool_result rows exist without the wakeup row
	// (wakeup lost from a partially-applied replication batch, or a partial local
	// persist) must also release rather than collide on the second triplet insert.
	for (const present of ["toolCallMessageId", "toolResultMessageId"] as const) {
		it(`releases a firing when only the ${present} row of the triplet exists`, async () => {
			const taskId = randomUUID();
			const threadId = randomUUID();
			const nextRunAt = new Date(Date.now() - 60_000).toISOString();
			insertThread(threadId);
			insertTask({ id: taskId, type: "cron", threadId, nextRunAt });
			const ids = deriveFiringWakeupIds(computeFiringKey(taskId, nextRunAt) as string);
			insertMessage(ids[present], threadId, "tool_result", "peer partial");

			const configs: AgentLoopConfig[] = [];
			const scheduler = new Scheduler(makeCtx(), recordingFactory(configs));
			const { stop } = scheduler.start(10);
			try {
				await waitFor(
					() => {
						const t = taskRow(taskId);
						return t.status !== "running" && t.next_run_at !== nextRunAt;
					},
					{ timeoutMs: 5000, message: "partial-triplet firing was not released" },
				);
				await sleep(100);
			} finally {
				stop();
			}

			const task = taskRow(taskId);
			expect(task.status).toBe("pending");
			expect(task.consecutive_failures).toBe(0);
			expect(task.error ?? "").not.toContain("UNIQUE");
			expect(configs).toHaveLength(0);
			expect(count("SELECT COUNT(*) AS c FROM messages WHERE role = 'alert'")).toBe(0);
			expect(count("SELECT COUNT(*) AS c FROM messages WHERE thread_id = ?", threadId)).toBe(1);
		});
	}
});
