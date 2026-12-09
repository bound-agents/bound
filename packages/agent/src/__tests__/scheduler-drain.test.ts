import type { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentLoopConfig, AgentLoopResult } from "@bound/agent";
import type { AppContext } from "@bound/core";
import { applyMetricsSchema, applySchema, createDatabase } from "@bound/core";
import { TypedEventEmitter } from "@bound/shared";
import { cleanupTmpDir } from "@bound/shared/test-utils";
import { Scheduler } from "../scheduler";

/**
 * Graceful-restart drain (#530): a paused scheduler claims no new tasks (tick
 * or event) but keeps refreshing heartbeats for tasks already running, so a
 * drain long enough to outlive the orphan threshold does not get them evicted.
 */
describe("Scheduler.pauseIntake (#530 drain)", () => {
	let tmpDir: string;
	let db: Database;
	let siteId: string;
	let eventBus: TypedEventEmitter;

	beforeAll(() => {
		tmpDir = mkdtempSync(join(tmpdir(), `sched-drain-${randomBytes(4).toString("hex")}-`));
		db = createDatabase(join(tmpDir, "test.db"));
		applySchema(db);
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
		db.run("DELETE FROM change_log");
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
			},
			optionalConfig: {},
		} as unknown as AppContext;
	}

	function makeAgentLoopFactory(): (config: AgentLoopConfig) => {
		run: () => Promise<AgentLoopResult>;
	} {
		return () => ({
			run: async () => ({ messagesCreated: 1, toolCallsMade: 0, filesChanged: 0 }),
		});
	}

	function insertPendingEventTask(triggerSpec: string): string {
		const id = randomUUID();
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
				?, 'event', 'pending', ?, NULL, NULL,
				NULL, NULL, NULL, NULL, NULL,
				0, NULL, NULL, '', 0,
				'status', NULL, 0, 5,
				0, 0, 0,
				NULL, NULL, NULL, ?, 'system', ?, 0
			)`,
			[id, triggerSpec, now, now],
		);
		return id;
	}

	function statusOf(taskId: string): string {
		const row = db.query("SELECT status FROM tasks WHERE id = ?").get(taskId) as {
			status: string;
		} | null;
		return row?.status ?? "<missing>";
	}

	it("stops event claims while paused and leaves the task pending", () => {
		const triggerSpec = "webhook:drain";
		const taskId = insertPendingEventTask(triggerSpec);
		const scheduler = new Scheduler(makeCtx(), makeAgentLoopFactory(), {
			modelValidator: () => ({ ok: true as const }),
		});

		scheduler.pauseIntake();
		expect(scheduler.isIntakePaused).toBe(true);
		scheduler.onEvent(triggerSpec, null);

		expect(statusOf(taskId)).toBe("pending");
		expect(scheduler.activeTaskCount).toBe(0);
	});

	it("cancels the tick timer but keeps the heartbeat refresh running", () => {
		const scheduler = new Scheduler(makeCtx(), makeAgentLoopFactory(), {});
		const handle = scheduler.start(60_000);
		const internals = scheduler as unknown as {
			intervalId: unknown;
			heartbeatInterval: unknown;
		};
		expect(internals.intervalId).not.toBeNull();

		handle.pauseIntake();

		expect(internals.intervalId).toBeNull();
		expect(internals.heartbeatInterval).not.toBeNull();
		handle.stop();
		expect(internals.heartbeatInterval).toBeNull();
	});

	it("reports tasks this host is running through activeTaskCount", () => {
		const scheduler = new Scheduler(makeCtx(), makeAgentLoopFactory(), {});
		const running = (
			scheduler as unknown as { runningTasks: Map<string, { leaseId: string; startedAt: Date }> }
		).runningTasks;
		running.set("t1", { leaseId: "l1", startedAt: new Date() });
		expect(scheduler.activeTaskCount).toBe(1);
		running.delete("t1");
		expect(scheduler.activeTaskCount).toBe(0);
	});
});
