/**
 * #1032: a task cancelled mid-run stays cancelled, on the host that ran it and on
 * the host that cancelled it, whatever the run does next.
 */

import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, setSystemTime } from "bun:test";
import { randomUUID } from "node:crypto";
import type { AgentLoopConfig, AgentLoopResult } from "@bound/agent";
import type { AppContext } from "@bound/core";
import {
	applyMetricsSchema,
	applySchema,
	createDatabase,
	insertRow,
	setChangelogEventBus,
	updateRow,
	updateRowIf,
} from "@bound/core";
import type { ChangeLogEntry } from "@bound/shared";
import { TypedEventEmitter } from "@bound/shared";
import { applyLWWReducer } from "@bound/sync";
import {
	EVICTION_SELECTOR_SQL,
	healStuckTasks,
	ORPHAN_HEARTBEAT_TIMEOUT,
	Scheduler,
	STUCK_THRESHOLD,
} from "../scheduler";
import { CANCEL_REASSERT_WINDOW_MS, cancelTask, reassertCancels } from "../task-cancel";
import { createCancelTool } from "../tools/cancel";
import type { ToolContext } from "../types";
import { waitFor } from "./helpers";

const T0 = Date.parse("2026-12-29T00:22:00.000Z");
const MINUTE = 60_000;
const quiet = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

function at(offsetMs: number): void {
	setSystemTime(new Date(T0 + offsetMs));
}

function makeDb(): Database {
	const db = createDatabase(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	const now = new Date().toISOString();
	db.run(
		"INSERT INTO threads (id, user_id, interface, host_origin, color, created_at, last_message_at, modified_at, deleted) VALUES ('caller', 'system', 'web', 'test', 0, ?, ?, ?, 0)",
		[now, now, now],
	);
	return db;
}

function ctxFor(db: Database, siteId: string): AppContext {
	return {
		db,
		logger: quiet,
		eventBus: new TypedEventEmitter(),
		hostName: `host-${siteId}`,
		siteId,
		config: {
			allowlist: { default_web_user: "test", users: { test: { display_name: "Test" } } },
			modelBackends: { backends: [], default: "mock" },
		},
		optionalConfig: {},
	} as unknown as AppContext;
}

function toolCtx(
	db: Database,
	siteId: string,
	extra: { threadId?: string; taskId?: string } = {},
): ToolContext {
	return {
		db,
		threadId: extra.threadId ?? "caller",
		...(extra.taskId ? { taskId: extra.taskId } : {}),
		siteId,
		eventBus: new TypedEventEmitter(),
		logger: quiet,
	} as unknown as ToolContext;
}

function seedTask(
	db: Database,
	siteId: string,
	fields: {
		id: string;
		status: string;
		lease?: string | null;
		threadId?: string | null;
		type?: "deferred" | "cron" | "heartbeat";
		owner?: string;
	},
): void {
	const now = new Date().toISOString();
	const running = fields.status === "running";
	const type = fields.type ?? "deferred";
	const triggerSpec =
		type === "cron"
			? { type: "cron", expression: "0 * * * *" }
			: type === "heartbeat"
				? { type: "heartbeat", interval_ms: 1_800_000 }
				: { type: "deferred", run_at: now };
	insertRow(
		db,
		"tasks",
		{
			id: fields.id,
			type,
			status: fields.status,
			trigger_spec: JSON.stringify(triggerSpec),
			payload: "watch the rollout",
			created_at: now,
			created_by: "system",
			owner_user_id: fields.owner ?? "system",
			thread_id: fields.threadId ?? null,
			claimed_by: running ? siteId : null,
			claimed_at: running ? now : null,
			lease_id: fields.lease ?? null,
			next_run_at: running ? null : new Date(Date.now() - 1000).toISOString(),
			last_run_at: null,
			run_count: 0,
			max_runs: null,
			requires: null,
			model_hint: null,
			no_history: 0,
			inject_mode: "status",
			depends_on: null,
			require_success: 0,
			alert_threshold: 5,
			consecutive_failures: 0,
			event_depth: 0,
			no_quiescence: 0,
			heartbeat_at: running ? now : null,
			result: null,
			error: null,
			allow_fallback: 0,
			modified_at: now,
			deleted: 0,
		} as never,
		siteId,
	);
}

function row(db: Database, id: string) {
	return db
		.query(
			"SELECT status, lease_id, claimed_by, next_run_at, consecutive_failures, error, heartbeat_at, modified_at FROM tasks WHERE id = ?",
		)
		.get(id) as {
		status: string;
		lease_id: string | null;
		claimed_by: string | null;
		next_run_at: string | null;
		consecutive_failures: number;
		error: string | null;
		heartbeat_at: string | null;
		modified_at: string;
	};
}

type SchedulerInternals = {
	running: boolean;
	runningTasks: Map<string, { leaseId: string; startedAt: Date; abort: AbortController }>;
	updateHeartbeats(): void;
};

describe("#1032: a cancel from another host survives the running host", () => {
	let dbA: Database;
	let dbB: Database;
	const siteA = "site-a-runs";
	const siteB = "site-b-cancels";
	const cursors = new Map<string, string>();

	/** Deliver every change `fromSite` wrote since the last delivery. */
	function ship(from: Database, fromSite: string, to: Database): void {
		const entries = from
			.query("SELECT * FROM change_log WHERE site_id = ? AND hlc > ? ORDER BY hlc ASC")
			.all(fromSite, cursors.get(fromSite) ?? "") as ChangeLogEntry[];
		for (const entry of entries) applyLWWReducer(to, entry);
		const last = entries.at(-1);
		if (last) cursors.set(fromSite, last.hlc);
	}

	function evictable(db: Database): unknown[] {
		const now = Date.now();
		const iso = (ms: number) => new Date(now - ms).toISOString();
		return db
			.query(EVICTION_SELECTOR_SQL)
			.all(iso(600_000), iso(600_000), iso(ORPHAN_HEARTBEAT_TIMEOUT));
	}

	function runningOnA(id: string, lease: string) {
		const a = new Scheduler(
			ctxFor(dbA, siteA),
			(() => ({})) as never,
		) as unknown as SchedulerInternals;
		a.running = true;
		const abort = new AbortController();
		a.runningTasks.set(id, { leaseId: lease, startedAt: new Date(), abort });
		return { a, abort };
	}

	beforeEach(() => {
		setChangelogEventBus(null);
		at(0);
		dbA = makeDb();
		dbB = makeDb();
		cursors.clear();
	});

	afterEach(() => {
		setSystemTime();
		dbA.close();
		dbB.close();
	});

	it("keeps the cancel when the running host refreshes its heartbeat before the cancel syncs", async () => {
		const id = randomUUID();
		const lease = randomUUID();
		seedTask(dbA, siteA, { id, status: "running", lease });
		ship(dbA, siteA, dbB);
		const { a, abort } = runningOnA(id, lease);

		at(1_000);
		const reply = await createCancelTool(toolCtx(dbB, siteB)).execute({ task_id: id });
		expect(reply).toContain(`Task cancelled: ${id}`);
		expect(reply).toContain("still finishing");

		// The running host refreshes before it has seen the cancel.
		at(2_000);
		a.updateHeartbeats();
		ship(dbA, siteA, dbB);
		ship(dbB, siteB, dbA);
		expect(row(dbB, id).status).toBe("cancelled");
		expect(row(dbA, id).status).toBe("cancelled");

		// Once the cancel is visible, the next refresh stops the run instead of writing.
		at(32_000);
		a.updateHeartbeats();
		expect(abort.signal.aborted).toBe(true);
		ship(dbA, siteA, dbB);
		expect(row(dbB, id).status).toBe("cancelled");
		expect(row(dbB, id).lease_id).toBeNull();

		// Long afterwards, neither eviction nor the stuck-row healer revives it.
		at(STUCK_THRESHOLD + ORPHAN_HEARTBEAT_TIMEOUT + 60_000);
		for (const [db, site] of [
			[dbA, siteA],
			[dbB, siteB],
		] as const) {
			expect(evictable(db)).toHaveLength(0);
			healStuckTasks(db, quiet as never, site, new Date());
			expect(row(db, id).status).toBe("cancelled");
		}
	});

	it("stops the run when a peer's cancel arrives without a heartbeat refresh in between", () => {
		const id = randomUUID();
		const lease = randomUUID();
		seedTask(dbA, siteA, { id, status: "running", lease });
		ship(dbA, siteA, dbB);
		const { a, abort } = runningOnA(id, lease);

		at(1_000);
		createCancelTool(toolCtx(dbB, siteB)).execute({ task_id: id });
		ship(dbB, siteB, dbA);
		at(31_000);
		a.updateHeartbeats();

		expect(abort.signal.aborted).toBe(true);
		expect(row(dbA, id).status).toBe("cancelled");
	});

	it("restores a cancel that the running host's terminal write overturned", () => {
		const id = randomUUID();
		const lease = randomUUID();
		seedTask(dbA, siteA, { id, status: "running", lease });
		ship(dbA, siteA, dbB);

		at(1_000);
		cancelTask(dbB, id, siteB);
		// The run completes on A before A has seen the cancel; its wall clock is later.
		at(2_000);
		updateRowIf(
			dbA,
			"tasks",
			id,
			{ status: "running", lease_id: lease, deleted: 0 },
			{ status: "completed", claimed_by: null, claimed_at: null, lease_id: null },
			siteA,
		);
		ship(dbA, siteA, dbB);
		ship(dbB, siteB, dbA);
		expect(row(dbB, id).status).toBe("completed");
		expect(row(dbA, id).status).toBe("completed");

		at(3_000);
		expect(reassertCancels(dbB, siteB)).toBe(1);
		expect(row(dbB, id).status).toBe("cancelled");
		ship(dbB, siteB, dbA);
		expect(row(dbA, id).status).toBe("cancelled");
		// Nothing left to restore once the cancel holds.
		expect(reassertCancels(dbB, siteB)).toBe(0);
	});

	it("stops restoring a cancel once the reassert window has passed", () => {
		const id = randomUUID();
		const lease = randomUUID();
		seedTask(dbA, siteA, { id, status: "running", lease });
		ship(dbA, siteA, dbB);

		at(1_000);
		cancelTask(dbB, id, siteB);
		at(1_000 + CANCEL_REASSERT_WINDOW_MS + 1_000);
		updateRowIf(
			dbA,
			"tasks",
			id,
			{ status: "running", lease_id: lease, deleted: 0 },
			{ status: "completed", claimed_by: null, claimed_at: null, lease_id: null },
			siteA,
		);
		ship(dbA, siteA, dbB);

		expect(reassertCancels(dbB, siteB)).toBe(0);
		expect(row(dbB, id).status).toBe("completed");
	});

	it("lets a refresh overtake a peer's unrelated edit that carries a stale heartbeat_at", () => {
		const id = randomUUID();
		const lease = randomUUID();
		seedTask(dbA, siteA, { id, status: "running", lease });
		ship(dbA, siteA, dbB);
		const { a, abort } = runningOnA(id, lease);

		// B edits the row at its wall clock, holding the claim-time heartbeat_at.
		// A never receives the edit (one-way delivery), so it keeps refreshing.
		at(MINUTE);
		updateRow(dbB, "tasks", id, { model_hint: "fast" }, siteB);
		const last = 21 * MINUTE;
		for (let t = MINUTE + 30_000; t <= last; t += 30_000) {
			at(t);
			a.updateHeartbeats();
		}
		ship(dbA, siteA, dbB);

		expect(abort.signal.aborted).toBe(false);
		expect(row(dbB, id).heartbeat_at).toBe(new Date(T0 + last).toISOString());
		expect(evictable(dbB)).toHaveLength(0);
	});

	it("keeps a cancel when the running host's clock is more than 2 minutes ahead (#1044)", () => {
		const id = randomUUID();
		const lease = randomUUID();
		seedTask(dbA, siteA, { id, status: "running", lease });
		ship(dbA, siteA, dbB);
		const { a, abort } = runningOnA(id, lease);
		const skew = 3 * MINUTE;

		at(1_000);
		cancelTask(dbB, id, siteB);
		// Each round A refreshes before B's latest write reaches it, then the hosts
		// exchange changes and B restores its cancel on its next heartbeat tick.
		let rounds = 0;
		for (let t = 2_000; t < CANCEL_REASSERT_WINDOW_MS; t += 30_000) {
			at(t + skew);
			a.updateHeartbeats();
			if (abort.signal.aborted) break;
			ship(dbA, siteA, dbB);
			ship(dbB, siteB, dbA);
			at(t + 15_000);
			reassertCancels(dbB, siteB);
			rounds++;
		}
		ship(dbA, siteA, dbB);
		ship(dbB, siteB, dbA);

		expect(abort.signal.aborted).toBe(true);
		expect(rounds).toBeLessThanOrEqual(2);
		expect(row(dbA, id).status).toBe("cancelled");
		expect(row(dbB, id).status).toBe("cancelled");
	});
});

describe("#1032: a run cancelled on its own host", () => {
	let db: Database;
	const siteId = "site-local";

	beforeEach(() => {
		setChangelogEventBus(null);
		db = makeDb();
		const now = new Date().toISOString();
		db.run("INSERT INTO host_meta (key, value) VALUES ('site_id', ?)", [siteId]);
		db.run(
			"INSERT INTO threads (id, user_id, interface, host_origin, created_at, last_message_at, modified_at, deleted) VALUES ('work', 'system', 'scheduler', ?, ?, ?, ?, 0)",
			[siteId, now, now, now],
		);
	});

	afterEach(() => {
		db.close();
	});

	/** Start a scheduler whose single run waits until the test ends it. */
	async function startHeldRun(
		ending: AgentLoopResult | Error = {
			messagesCreated: 1,
			toolCallsMade: 0,
			filesChanged: 0,
		},
	) {
		let config: AgentLoopConfig | undefined;
		let finish: (() => void) | undefined;
		const factory = (loopConfig: AgentLoopConfig) => ({
			run: () =>
				new Promise<AgentLoopResult>((resolve, reject) => {
					config = loopConfig;
					finish = () => (ending instanceof Error ? reject(ending) : resolve(ending));
				}),
		});
		const scheduler = new Scheduler(ctxFor(db, siteId), factory as never, {
			leaseVerifySettleMs: 0,
		});
		const { stop } = scheduler.start(10);
		await waitFor(() => finish !== undefined, { message: "run did not start" });
		return {
			config: () => config as AgentLoopConfig,
			async end() {
				finish?.();
				await waitFor(() => scheduler.activeTaskCount === 0, { message: "run did not end" });
			},
			stop,
		};
	}

	const endings: Array<[string, AgentLoopResult | Error]> = [
		["a success", { messagesCreated: 1, toolCallsMade: 0, filesChanged: 0 }],
		["a soft error", { messagesCreated: 1, toolCallsMade: 0, filesChanged: 0, error: "no route" }],
		["a hard error", new Error("relay died")],
	];

	for (const [label, ending] of endings) {
		it(`stops the run and stays cancelled after ${label}`, async () => {
			const id = randomUUID();
			seedTask(db, siteId, { id, status: "pending", threadId: "work" });
			const run = await startHeldRun(ending);
			try {
				const reply = await createCancelTool(toolCtx(db, siteId)).execute({ task_id: id });
				expect(reply).toContain("stopped");
				expect(run.config().abortSignal?.aborted).toBe(true);
				await run.end();
			} finally {
				run.stop();
			}

			const after = row(db, id);
			expect(after.status).toBe("cancelled");
			expect(after.consecutive_failures).toBe(0);
			expect(after.next_run_at).toBeNull();
			expect(after.lease_id).toBeNull();
			const alerts = db.query("SELECT COUNT(*) AS n FROM messages WHERE role = 'alert'").get() as {
				n: number;
			};
			expect(alerts.n).toBe(0);
		});
	}

	it("ends a cron task cancelled mid-run instead of re-arming it", async () => {
		const id = randomUUID();
		seedTask(db, siteId, { id, status: "pending", threadId: "work", type: "cron" });
		const run = await startHeldRun();
		try {
			await createCancelTool(toolCtx(db, siteId)).execute({ task_id: id });
			await run.end();
		} finally {
			run.stop();
		}
		const after = row(db, id);
		expect(after.status).toBe("cancelled");
		expect(after.next_run_at).toBeNull();
		healStuckTasks(db, quiet as never, siteId, new Date(), new Set());
		expect(row(db, id).status).toBe("cancelled");
	});

	it("refreshes through onActivity until a peer's cancel lands, then stops the run", async () => {
		const id = randomUUID();
		seedTask(db, siteId, { id, status: "pending", threadId: "work" });
		const run = await startHeldRun();
		try {
			const before = row(db, id);
			run.config().onActivity?.();
			const refreshed = row(db, id);
			expect(refreshed.status).toBe("running");
			expect(Date.parse(refreshed.modified_at)).toBe(Date.parse(before.modified_at) + 1);
			expect(run.config().abortSignal?.aborted).toBe(false);

			// A cancel written as another host would: this host's aborter is not called.
			cancelTask(db, id, "site-peer");
			expect(run.config().abortSignal?.aborted).toBe(false);
			run.config().onActivity?.();
			expect(run.config().abortSignal?.aborted).toBe(true);
			await run.end();
		} finally {
			run.stop();
		}
		expect(row(db, id).status).toBe("cancelled");
	});

	it("refuses a cancel from the task's own run and keeps it running", async () => {
		const id = randomUUID();
		seedTask(db, siteId, { id, status: "pending", threadId: "work" });
		const run = await startHeldRun();
		try {
			const tool = createCancelTool(toolCtx(db, siteId, { taskId: id }));
			const reply = await tool.execute({ task_id: id });
			expect(reply).toContain("cannot cancel itself");
			expect(run.config().abortSignal?.aborted).toBe(false);

			const sweep = await tool.execute({ payload_match: "watch the rollout" });
			expect(sweep).toContain("No tasks found");
			expect(sweep).toContain("cannot cancel itself");
			expect(row(db, id).status).toBe("running");
			await run.end();
		} finally {
			run.stop();
		}
		expect(row(db, id).status).toBe("completed");
	});

	it("payload_match cancels a running task", async () => {
		const id = randomUUID();
		seedTask(db, siteId, { id, status: "running", lease: randomUUID() });
		const reply = await createCancelTool(toolCtx(db, siteId)).execute({
			payload_match: "watch the rollout",
		});
		expect(reply).toContain("Cancelled 1 tasks");
		expect(row(db, id).status).toBe("cancelled");
		expect(row(db, id).lease_id).toBeNull();
	});

	it("payload_match does not reach a running task another user owns", async () => {
		const now = new Date().toISOString();
		db.run(
			"INSERT INTO threads (id, user_id, interface, host_origin, created_at, last_message_at, modified_at, deleted) VALUES ('alice-thread', 'alice', 'web', ?, ?, ?, ?, 0)",
			[siteId, now, now, now],
		);
		const mine = randomUUID();
		const theirs = randomUUID();
		const theirLease = randomUUID();
		seedTask(db, siteId, { id: mine, status: "running", lease: randomUUID(), owner: "alice" });
		seedTask(db, siteId, { id: theirs, status: "running", lease: theirLease, owner: "bob" });

		const reply = await createCancelTool(toolCtx(db, siteId, { threadId: "alice-thread" })).execute(
			{ payload_match: "watch the rollout" },
		);
		expect(reply).toContain("Cancelled 1 tasks");
		expect(row(db, mine).status).toBe("cancelled");
		expect(row(db, theirs).status).toBe("running");
		expect(row(db, theirs).lease_id).toBe(theirLease);
	});

	it("refuses a heartbeat, so healStuckTasks never has a stranded one to miss", () => {
		const id = randomUUID();
		seedTask(db, siteId, { id, status: "running", lease: randomUUID(), type: "heartbeat" });
		expect(() => cancelTask(db, id, siteId)).toThrow("Cannot cancel heartbeat tasks");
		expect(row(db, id).status).toBe("running");
	});
});
