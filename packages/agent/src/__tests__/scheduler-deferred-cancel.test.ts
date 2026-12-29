/**
 * #1055: a task that detaches its own connector handle gets a cancel deferred
 * until its run ends. Nothing may start another run of it before that cancel
 * is written: not an event already queued, not a restart, not an eviction.
 */
import type { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentLoopConfig, AgentLoopResult } from "@bound/agent";
import type { AppContext } from "@bound/core";
import {
	applyMetricsSchema,
	applySchema,
	createDatabase,
	findTaskById,
	getKeptCancels,
	keepCancel,
} from "@bound/core";
import { TypedEventEmitter } from "@bound/shared";
import { cleanupTmpDir } from "@bound/shared/test-utils";
import { Scheduler } from "../scheduler";
import {
	CANCEL_REASSERT_WINDOW_MS,
	cancelTask,
	deferredCancelUpdates,
	reassertCancels,
} from "../task-cancel";
import { ownFixtureTasksAsSystem, sleep, waitFor } from "./helpers";

const TRIGGER = "connector:event:h-self";

describe("#1055: a self-detached task never runs again", () => {
	let tmpDir: string;
	let db: Database;
	let siteId: string;
	let eventBus: TypedEventEmitter;

	beforeAll(() => {
		tmpDir = mkdtempSync(
			join(tmpdir(), `sched-deferred-cancel-${randomBytes(4).toString("hex")}-`),
		);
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
		for (const table of ["tasks", "turns", "durable_work", "messages", "threads", "change_log"]) {
			db.run(`DELETE FROM ${table}`);
		}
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

	function insertThread(id: string): void {
		const now = new Date().toISOString();
		db.run(
			`INSERT INTO threads (id, user_id, interface, host_origin, created_at, last_message_at, modified_at, deleted)
			 VALUES (?, 'u', 'platform', ?, ?, ?, ?, 0)`,
			[id, siteId, now, now, now],
		);
	}

	function insertEventTask(id: string, threadId: string, status = "pending"): void {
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
				?, 'event', ?, ?, NULL, ?,
				?, ?, ?, NULL, NULL,
				0, NULL, NULL, NULL, 0,
				'results', NULL, 0, 5,
				0, 0, 0,
				?, NULL, NULL, ?, 'system', ?, 0
			)`,
			[
				id,
				status,
				TRIGGER,
				threadId,
				status === "pending" ? null : siteId,
				status === "pending" ? null : now,
				status === "running" ? randomUUID() : null,
				status === "running" ? now : null,
				now,
				now,
			],
		);
	}

	function taskRow(id: string) {
		return db.query("SELECT status, deleted, run_count FROM tasks WHERE id = ?").get(id) as {
			status: string;
			deleted: number;
			run_count: number;
		};
	}

	it("does not start a run for an event queued after the turn ends", async () => {
		const taskId = randomUUID();
		const threadId = randomUUID();
		insertThread(threadId);
		insertEventTask(taskId, threadId);

		const runs: AgentLoopConfig[] = [];
		const scheduler = new Scheduler(makeCtx(), (config: AgentLoopConfig) => ({
			run: async (): Promise<AgentLoopResult> => {
				runs.push(config);
				// The turn detaches its own handle.
				cancelTask(db, taskId, siteId, { deleteTask: true, afterRunHere: true });
				return { messagesCreated: 1, toolCallsMade: 1, filesChanged: 0 };
			},
		}));
		const { stop } = scheduler.start(10);
		try {
			scheduler.onEvent(TRIGGER, null);
			await waitFor(
				() => taskRow(taskId).run_count === 1 || taskRow(taskId).status === "cancelled",
				{
					message: "first run did not finish",
				},
			);
			// An event that was already queued arrives before the next heartbeat tick.
			scheduler.onEvent(TRIGGER, null);
			await sleep(150);
		} finally {
			stop();
		}
		expect(runs).toHaveLength(1);
		expect(taskRow(taskId)).toMatchObject({ status: "cancelled", deleted: 1 });
	});

	it("applies the deferred cancel on the first tick after a restart", async () => {
		const taskId = randomUUID();
		const threadId = randomUUID();
		insertThread(threadId);
		// The previous daemon stopped mid-run: the row still reads running here.
		insertEventTask(taskId, threadId, "running");
		keepCancel(db, siteId, taskId, {
			until: Date.now() + CANCEL_REASSERT_WINDOW_MS,
			deleted: true,
			afterRun: true,
		});

		const runs: AgentLoopConfig[] = [];
		const scheduler = new Scheduler(makeCtx(), (config: AgentLoopConfig) => ({
			run: async (): Promise<AgentLoopResult> => {
				runs.push(config);
				return { messagesCreated: 1, toolCallsMade: 0, filesChanged: 0 };
			},
		}));
		const { stop } = scheduler.start(10);
		try {
			(scheduler as unknown as { updateHeartbeats(): void }).updateHeartbeats();
			scheduler.onEvent(TRIGGER, null);
			await sleep(100);
		} finally {
			stop();
		}
		expect(runs).toHaveLength(0);
		expect(taskRow(taskId)).toMatchObject({ status: "cancelled", deleted: 1 });
	});

	it("applies the deferred cancel once a peer evicts the run", () => {
		const taskId = randomUUID();
		const threadId = randomUUID();
		insertThread(threadId);
		insertEventTask(taskId, threadId, "running");
		cancelTask(db, taskId, siteId, { deleteTask: true, afterRunHere: true });
		expect(reassertCancels(db, siteId)).toBe(0);
		// A peer's eviction lands: the row is pending again and no longer ours.
		db.run(
			"UPDATE tasks SET status = 'pending', claimed_by = NULL, claimed_at = NULL, lease_id = NULL WHERE id = ?",
			[taskId],
		);
		expect(reassertCancels(db, siteId)).toBe(1);
		expect(taskRow(taskId)).toMatchObject({ status: "cancelled", deleted: 1 });
		// The peer re-claiming it after the eviction is cancelled too.
		db.run("UPDATE tasks SET status = 'claimed', claimed_by = 'peer', deleted = 0 WHERE id = ?", [
			taskId,
		]);
		expect(reassertCancels(db, siteId)).toBe(1);
		expect(taskRow(taskId)).toMatchObject({ status: "cancelled", deleted: 1 });
	});

	it("keeps waiting while the run is still live in this process", () => {
		const taskId = randomUUID();
		const threadId = randomUUID();
		insertThread(threadId);
		insertEventTask(taskId, threadId, "running");
		cancelTask(db, taskId, siteId, { deleteTask: true, afterRunHere: true });
		expect(reassertCancels(db, siteId, { runIsLive: () => true })).toBe(0);
		expect(taskRow(taskId)).toMatchObject({ status: "running", deleted: 0 });
	});

	/** Task row versions this host logged after the run's last `running` version. */
	function versionsAfterRun(id: string): Array<{ status: string; deleted?: number }> {
		const rows = db
			.query(
				"SELECT row_data FROM change_log WHERE table_name = 'tasks' AND row_id = ? ORDER BY hlc",
			)
			.all(id) as Array<{ row_data: string }>;
		const versions = rows.map(
			(r) => JSON.parse(r.row_data) as { status: string; deleted?: number },
		);
		const lastRunning = versions.findLastIndex((v) => v.status === "running");
		return versions.slice(lastRunning + 1);
	}

	async function runOnceDetaching(outcome: "ok" | "soft" | "hard"): Promise<string> {
		const taskId = randomUUID();
		const threadId = randomUUID();
		insertThread(threadId);
		insertEventTask(taskId, threadId);
		const scheduler = new Scheduler(makeCtx(), () => ({
			run: async (): Promise<AgentLoopResult> => {
				cancelTask(db, taskId, siteId, { deleteTask: true, afterRunHere: true });
				if (outcome === "hard") throw new Error("boom");
				return {
					messagesCreated: 1,
					toolCallsMade: 1,
					filesChanged: 0,
					...(outcome === "soft" ? { error: "soft boom" } : {}),
				};
			},
		}));
		const { stop } = scheduler.start(10);
		try {
			scheduler.onEvent(TRIGGER, null);
			await waitFor(() => taskRow(taskId).status === "cancelled", {
				message: "run did not end cancelled",
			});
			await sleep(50);
		} finally {
			stop();
		}
		return taskId;
	}

	// #1058: a peer that receives the run's end must already see the cancel, so no
	// sync batch can hand it a claimable re-armed row.
	for (const outcome of ["ok", "soft", "hard"] as const) {
		it(`writes the ${outcome} run end and the deferred cancel as one row change`, async () => {
			const taskId = await runOnceDetaching(outcome);
			const after = versionsAfterRun(taskId);
			expect(after.length).toBeGreaterThan(0);
			expect(after[0]).toMatchObject({ status: "cancelled", deleted: 1 });
			expect(after.some((v) => v.status !== "cancelled")).toBe(false);
			// The written cancel is now an ordinary kept cancel with its restore window.
			expect(getKeptCancels(db, siteId).get(taskId)).toMatchObject({ deleted: true });
			expect(getKeptCancels(db, siteId).get(taskId)?.afterRun).toBeUndefined();
		});
	}

	it("keeps the soft-error result and run count on the cancelled row", async () => {
		const taskId = await runOnceDetaching("soft");
		const row = db
			.query("SELECT run_count, error, lease_id, claimed_by FROM tasks WHERE id = ?")
			.get(taskId) as { run_count: number; error: string; lease_id: null; claimed_by: null };
		expect(row).toMatchObject({ run_count: 1, lease_id: null, claimed_by: null });
		expect(row.error).toContain("soft boom");
	});

	it("never folds a cancel into a heartbeat's run end (#1032)", () => {
		const taskId = randomUUID();
		const threadId = randomUUID();
		insertThread(threadId);
		insertEventTask(taskId, threadId, "running");
		db.run("UPDATE tasks SET type = 'heartbeat' WHERE id = ?", [taskId]);
		keepCancel(db, siteId, taskId, { until: Date.now() + 60_000, deleted: true, afterRun: true });
		expect(deferredCancelUpdates(db, siteId, taskId)).toBeNull();
	});

	describe("runTask with a deferred cancel", () => {
		type Internals = {
			runTask(task: unknown): void;
			runningTasks: Map<string, { leaseId: string; startedAt: Date; abort: AbortController }>;
		};

		function claimedWithDeferredCancel(): string {
			const taskId = randomUUID();
			const threadId = randomUUID();
			insertThread(threadId);
			insertEventTask(taskId, threadId, "claimed");
			keepCancel(db, siteId, taskId, {
				until: Date.now() + CANCEL_REASSERT_WINDOW_MS,
				deleted: true,
				afterRun: true,
			});
			return taskId;
		}

		function schedulerCountingRuns(runs: string[]): Internals {
			return new Scheduler(makeCtx(), (config: AgentLoopConfig) => ({
				run: async (): Promise<AgentLoopResult> => {
					runs.push(config.threadId);
					return { messagesCreated: 0, toolCallsMade: 0, filesChanged: 0 };
				},
			})) as unknown as Internals;
		}

		it("writes the cancel instead of starting a run when none is live here", async () => {
			const taskId = claimedWithDeferredCancel();
			const runs: string[] = [];
			schedulerCountingRuns(runs).runTask(findTaskById(db, taskId));
			await sleep(30);
			expect(runs).toHaveLength(0);
			expect(taskRow(taskId)).toMatchObject({ status: "cancelled", deleted: 1 });
			expect(getKeptCancels(db, siteId).get(taskId)?.afterRun).toBeUndefined();
		});

		it("leaves the cancel to the live run's end when a run is live here", async () => {
			const taskId = claimedWithDeferredCancel();
			const runs: string[] = [];
			const scheduler = schedulerCountingRuns(runs);
			scheduler.runningTasks.set(taskId, {
				leaseId: randomUUID(),
				startedAt: new Date(),
				abort: new AbortController(),
			});
			scheduler.runTask(findTaskById(db, taskId));
			await sleep(30);
			expect(runs).toHaveLength(0);
			expect(taskRow(taskId)).toMatchObject({ status: "claimed", deleted: 0 });
			expect(getKeptCancels(db, siteId).get(taskId)?.afterRun).toBe(true);
		});
	});
});
