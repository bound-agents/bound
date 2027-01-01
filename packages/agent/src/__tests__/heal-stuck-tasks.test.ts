import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applySchema, type createAppContext, createDatabase, insertRow } from "@bound/core";
import type { Task } from "@bound/shared";
import { TypedEventEmitter } from "@bound/shared";
import { cleanupTmpDir } from "@bound/shared/test-utils";
import {
	DEFERRED_MAX_RETRIES,
	DEFERRED_RETRY_BACKOFF_MS_DEFAULT,
	healStuckTasks,
	rescheduleHeartbeat,
	STUCK_THRESHOLD,
} from "../scheduler";
import { findLiveSystemTaskId } from "../task-resolution";

describe("healStuckTasks", () => {
	let tmpDir: string;
	let dbPath: string;
	let db: Database;
	let appContext: ReturnType<typeof createAppContext>;
	let siteId: string;

	beforeAll(() => {
		tmpDir = mkdtempSync(join(tmpdir(), "heal-stuck-tasks-test-"));
		dbPath = join(tmpDir, "test.db");

		db = createDatabase(dbPath);
		applySchema(db);

		siteId = randomUUID();
		appContext = {
			db,
			config: {
				allowlist: { default_web_user: "test", users: { test: { display_name: "Test" } } },
				modelBackends: { backends: [], default: "" },
			},
			optionalConfig: {
				mcp_servers: [],
			},
			eventBus: new TypedEventEmitter(),
			logger: {
				debug: () => {},
				info: () => {},
				warn: () => {},
				error: () => {},
			},
			siteId,
			hostName: "test-host",
		};
	});

	const cleanupDb = () => {
		// Clear all tasks and change_log entries to avoid cross-test contamination
		db.exec("DELETE FROM change_log");
		db.exec("DELETE FROM tasks");
	};

	afterAll(async () => {
		db.close();
		await cleanupTmpDir(tmpDir);
	});

	describe("AC4.1: Success cases", () => {
		it("recovers a stuck cron task", () => {
			cleanupDb();
			const taskId = randomUUID();
			const now = new Date();
			const nowStr = now.toISOString();
			const stuckTime = new Date(now.getTime() - STUCK_THRESHOLD - 60000).toISOString();

			// Insert a cron task in failed state with stale claim metadata
			db.exec(`
				INSERT INTO tasks (
					id, type, status, trigger_spec, payload, thread_id,
					claimed_by, claimed_at, lease_id, next_run_at, last_run_at,
					run_count, max_runs, requires, model_hint, no_history,
					inject_mode, depends_on, require_success, alert_threshold,
					consecutive_failures, event_depth, no_quiescence,
					heartbeat_at, result, error, created_at, created_by, modified_at, deleted
				) VALUES (
					'${taskId}', 'cron', 'failed', '0 * * * *', NULL, NULL,
					'peer-A', '${stuckTime}', 'lease-1', NULL, NULL,
					0, NULL, NULL, NULL, 0,
					'status', NULL, 0, 5,
					0, 0, 0,
					NULL, NULL, 'test error', '${nowStr}', 'system', '${nowStr}', 0
				)
			`);

			// Run healer
			const recovered = healStuckTasks(db, appContext.logger, siteId, new Date());

			// Verify recovery
			expect(recovered).toBe(1);

			const updatedTask = db
				.query(
					"SELECT status, claimed_by, claimed_at, lease_id, next_run_at FROM tasks WHERE id = ?",
				)
				.get(taskId) as Partial<Task> | undefined;

			expect(updatedTask?.status).toBe("pending");
			expect(updatedTask?.claimed_by).toBeNull();
			expect(updatedTask?.claimed_at).toBeNull();
			expect(updatedTask?.lease_id).toBeNull();
			expect(updatedTask?.next_run_at).toBeDefined();
			expect(updatedTask?.next_run_at).not.toBeNull();

			// Verify exactly one change_log entry for this task
			const changeLogEntries = db
				.query("SELECT COUNT(*) as c FROM change_log WHERE row_id = ?")
				.get(taskId) as { c: number } | undefined;
			expect(changeLogEntries?.c).toBe(1);
		});

		it("recovers a stuck heartbeat task", () => {
			cleanupDb();
			const taskId = randomUUID();
			const now = new Date();
			const nowStr = now.toISOString();
			const stuckTime = new Date(now.getTime() - STUCK_THRESHOLD - 60000).toISOString();

			// Insert a heartbeat task in failed state with stale claim metadata
			db.exec(`
				INSERT INTO tasks (
					id, type, status, trigger_spec, payload, thread_id,
					claimed_by, claimed_at, lease_id, next_run_at, last_run_at,
					run_count, max_runs, requires, model_hint, no_history,
					inject_mode, depends_on, require_success, alert_threshold,
					consecutive_failures, event_depth, no_quiescence,
					heartbeat_at, result, error, created_at, created_by, modified_at, deleted
				) VALUES (
					'${taskId}', 'heartbeat', 'failed', '{"interval_ms":120000}', NULL, NULL,
					'peer-A', '${stuckTime}', 'lease-1', NULL, NULL,
					0, NULL, NULL, NULL, 0,
					'status', NULL, 0, 5,
					0, 0, 0,
					NULL, NULL, 'heartbeat error', '${nowStr}', 'system', '${nowStr}', 0
				)
			`);

			// Run healer
			const recovered = healStuckTasks(db, appContext.logger, siteId, new Date());

			// Verify recovery
			expect(recovered).toBe(1);

			const updatedTask = db
				.query("SELECT status, next_run_at FROM tasks WHERE id = ?")
				.get(taskId) as Partial<Task> | undefined;

			expect(updatedTask?.status).toBe("pending");
			expect(updatedTask?.next_run_at).toBeDefined();
			expect(updatedTask?.next_run_at).not.toBeNull();

			// NOTE: rescheduleHeartbeat now routes through outbox (Phase 2 R-LR11). It does not
			// clear claim metadata; the next phase1 claim CAS overwrites stale claim columns.
		});

		it("recovers a stuck event task", () => {
			cleanupDb();
			const taskId = randomUUID();
			const now = new Date();
			const nowStr = now.toISOString();
			const stuckTime = new Date(now.getTime() - STUCK_THRESHOLD - 60000).toISOString();

			// Insert an event task in failed state with stale claim metadata
			db.exec(`
				INSERT INTO tasks (
					id, type, status, trigger_spec, payload, thread_id,
					claimed_by, claimed_at, lease_id, next_run_at, last_run_at,
					run_count, max_runs, requires, model_hint, no_history,
					inject_mode, depends_on, require_success, alert_threshold,
					consecutive_failures, event_depth, no_quiescence,
					heartbeat_at, result, error, created_at, created_by, modified_at, deleted
				) VALUES (
					'${taskId}', 'event', 'failed', 'webhook:bound', NULL, NULL,
					'peer-A', '${stuckTime}', 'lease-1', NULL, NULL,
					0, NULL, NULL, NULL, 0,
					'status', NULL, 0, 5,
					0, 0, 0,
					NULL, NULL, 'event error', '${nowStr}', 'system', '${nowStr}', 0
				)
			`);

			// Run healer
			const recovered = healStuckTasks(db, appContext.logger, siteId, new Date());

			// Verify recovery
			expect(recovered).toBe(1);

			const updatedTask = db
				.query(
					"SELECT status, claimed_by, claimed_at, lease_id, next_run_at FROM tasks WHERE id = ?",
				)
				.get(taskId) as Partial<Task> | undefined;

			expect(updatedTask?.status).toBe("pending");
			expect(updatedTask?.claimed_by).toBeNull();
			expect(updatedTask?.claimed_at).toBeNull();
			expect(updatedTask?.lease_id).toBeNull();

			// Verify exactly one change_log entry for this task
			const changeLogEntries = db
				.query("SELECT COUNT(*) as c FROM change_log WHERE row_id = ?")
				.get(taskId) as { c: number } | undefined;
			expect(changeLogEntries?.c).toBe(1);
		});

		it("recovers a stuck deferred task with backoff formula", () => {
			cleanupDb();
			const taskId = randomUUID();
			const now = new Date();
			const nowStr = now.toISOString();
			const stuckTime = new Date(now.getTime() - STUCK_THRESHOLD - 60000).toISOString();

			// Insert a deferred task in failed state with consecutive_failures = 1
			db.exec(`
				INSERT INTO tasks (
					id, type, status, trigger_spec, payload, thread_id,
					claimed_by, claimed_at, lease_id, next_run_at, last_run_at,
					run_count, max_runs, requires, model_hint, no_history,
					inject_mode, depends_on, require_success, alert_threshold,
					consecutive_failures, event_depth, no_quiescence,
					heartbeat_at, result, error, created_at, created_by, modified_at, deleted
				) VALUES (
					'${taskId}', 'deferred', 'failed', 'in 10m', NULL, NULL,
					'peer-A', '${stuckTime}', 'lease-1', NULL, NULL,
					0, NULL, NULL, NULL, 0,
					'status', NULL, 0, 5,
					1, 0, 0,
					NULL, NULL, 'deferred error', '${nowStr}', 'system', '${nowStr}', 0
				)
			`);

			// Run healer
			const beforeTime = Date.now();
			const recovered = healStuckTasks(db, appContext.logger, siteId, new Date());

			// Verify recovery
			expect(recovered).toBe(1);

			const updatedTask = db
				.query(
					"SELECT status, claimed_by, claimed_at, lease_id, next_run_at FROM tasks WHERE id = ?",
				)
				.get(taskId) as Partial<Task> | undefined;

			expect(updatedTask?.status).toBe("pending");
			expect(updatedTask?.claimed_by).toBeNull();
			expect(updatedTask?.claimed_at).toBeNull();
			expect(updatedTask?.lease_id).toBeNull();

			// Verify backoff formula: next_run_at = now + DEFERRED_RETRY_BACKOFF_MS * consecutive_failures
			// With consecutive_failures = 1 initially, after increment it becomes 2
			// RFC R-LR3 prescribes post-increment: next_run_at = now + DEFERRED_RETRY_BACKOFF_MS * (prev + 1)
			// Phase 3 resolved the Phase 1/3 divergence by migrating the healer to post-increment.
			// Both paths now use the same formula: retryBackoffMs * (consecutive_failures + 1).
			// For prev=1: (1+1) * 5000 = 10000ms
			const expectedBackoffMs = DEFERRED_RETRY_BACKOFF_MS_DEFAULT * 2; // 2 * 5000
			const expectedNextRunAt = new Date(beforeTime + expectedBackoffMs);
			const actualNextRunAt = updatedTask?.next_run_at ? new Date(updatedTask.next_run_at) : null;

			expect(actualNextRunAt).toBeDefined();
			expect(actualNextRunAt).not.toBeNull();
			// Allow 1000ms tolerance for timing variations
			expect(
				Math.abs((actualNextRunAt?.getTime() ?? 0) - expectedNextRunAt.getTime()),
			).toBeLessThan(1000);

			// Verify exactly one change_log entry for this task
			const changeLogEntries = db
				.query("SELECT COUNT(*) as c FROM change_log WHERE row_id = ?")
				.get(taskId) as { c: number } | undefined;
			expect(changeLogEntries?.c).toBe(1);
		});
	});

	describe("AC4.2: Failure modes", () => {
		it("does not recover a task with recent claim (within threshold)", () => {
			cleanupDb();
			const taskId = randomUUID();
			const now = new Date();
			const nowStr = now.toISOString();
			// Set claimed_at to 5 minutes ago (well within the 20-minute threshold)
			const recentTime = new Date(now.getTime() - 5 * 60 * 1000).toISOString();

			db.exec(`
				INSERT INTO tasks (
					id, type, status, trigger_spec, payload, thread_id,
					claimed_by, claimed_at, lease_id, next_run_at, last_run_at,
					run_count, max_runs, requires, model_hint, no_history,
					inject_mode, depends_on, require_success, alert_threshold,
					consecutive_failures, event_depth, no_quiescence,
					heartbeat_at, result, error, created_at, created_by, modified_at, deleted
				) VALUES (
					'${taskId}', 'cron', 'failed', '0 * * * *', NULL, NULL,
					'peer-A', '${recentTime}', 'lease-1', NULL, NULL,
					0, NULL, NULL, NULL, 0,
					'status', NULL, 0, 5,
					0, 0, 0,
					NULL, NULL, 'test error', '${nowStr}', 'system', '${nowStr}', 0
				)
			`);

			// Run healer
			const recovered = healStuckTasks(db, appContext.logger, siteId, new Date());

			// Should not recover
			expect(recovered).toBe(0);

			const updatedTask = db
				.query("SELECT status, claimed_by FROM tasks WHERE id = ?")
				.get(taskId) as Partial<Task> | undefined;

			expect(updatedTask?.status).toBe("failed");
			expect(updatedTask?.claimed_by).toBe("peer-A");
		});

		it("does not recover a task with no claim metadata", () => {
			cleanupDb();
			const taskId = randomUUID();
			const now = new Date();
			const nowStr = now.toISOString();

			db.exec(`
				INSERT INTO tasks (
					id, type, status, trigger_spec, payload, thread_id,
					claimed_by, claimed_at, lease_id, next_run_at, last_run_at,
					run_count, max_runs, requires, model_hint, no_history,
					inject_mode, depends_on, require_success, alert_threshold,
					consecutive_failures, event_depth, no_quiescence,
					heartbeat_at, result, error, created_at, created_by, modified_at, deleted
				) VALUES (
					'${taskId}', 'event', 'failed', 'webhook:test', NULL, NULL,
					NULL, NULL, NULL, NULL, NULL,
					0, NULL, NULL, NULL, 0,
					'status', NULL, 0, 5,
					0, 0, 0,
					NULL, NULL, 'test error', '${nowStr}', 'system', '${nowStr}', 0
				)
			`);

			// Run healer
			const recovered = healStuckTasks(db, appContext.logger, siteId, new Date());

			// Should not recover (no claimed_by)
			expect(recovered).toBe(0);

			const updatedTask = db.query("SELECT status FROM tasks WHERE id = ?").get(taskId) as
				Partial<Task> | undefined;

			expect(updatedTask?.status).toBe("failed");
		});
	});

	// #87: ordinary terminal rows must remain untouched, while failed deferred
	// rows below their retry limit recover with the prescribed backoff.
	describe("#87: terminal and retryable deferred rows", () => {
		const insertStuckTask = (
			taskId: string,
			type: string,
			status: string,
			consecutiveFailures: number,
			triggerSpec: string,
		) => {
			const now = new Date();
			const nowStr = now.toISOString();
			const stuckTime = new Date(now.getTime() - STUCK_THRESHOLD - 60000).toISOString();
			db.exec(`
				INSERT INTO tasks (
					id, type, status, trigger_spec, payload, thread_id,
					claimed_by, claimed_at, lease_id, next_run_at, last_run_at,
					run_count, max_runs, requires, model_hint, no_history,
					inject_mode, depends_on, require_success, alert_threshold,
					consecutive_failures, event_depth, no_quiescence,
					heartbeat_at, result, error, created_at, created_by, modified_at, deleted
				) VALUES (
					'${taskId}', '${type}', '${status}', '${triggerSpec}', NULL, NULL,
					'peer-A', '${stuckTime}', 'lease-1', NULL, NULL,
					0, NULL, NULL, NULL, 0,
					'status', NULL, 0, 5,
					${consecutiveFailures}, 0, 0,
					NULL, NULL, 'test error', '${nowStr}', 'system', '${nowStr}', 0
				)
			`);
		};

		it("does not resurrect cancelled cron tasks", () => {
			cleanupDb();
			const taskId = randomUUID();
			insertStuckTask(taskId, "cron", "cancelled", 0, "0 * * * *");

			expect(healStuckTasks(db, appContext.logger, siteId, new Date())).toBe(0);
			const updated = db
				.query("SELECT status, claimed_by, claimed_at, lease_id FROM tasks WHERE id = ?")
				.get(taskId) as Partial<Task> | undefined;
			expect(updated).toMatchObject({
				status: "cancelled",
				claimed_by: "peer-A",
				claimed_at: expect.any(String),
				lease_id: "lease-1",
			});
			const changeLog = db
				.query("SELECT COUNT(*) as c FROM change_log WHERE row_id = ?")
				.get(taskId) as { c: number } | undefined;
			expect(changeLog?.c).toBe(0);
		});

		it("does not resurrect cancelled deferred tasks", () => {
			cleanupDb();
			const taskId = randomUUID();
			insertStuckTask(taskId, "deferred", "cancelled", 0, "in 10m");

			expect(healStuckTasks(db, appContext.logger, siteId, new Date())).toBe(0);
			const updated = db.query("SELECT status FROM tasks WHERE id = ?").get(taskId) as
				Partial<Task> | undefined;
			expect(updated?.status).toBe("cancelled");
		});

		it("does not resurrect cancelled event tasks", () => {
			cleanupDb();
			const taskId = randomUUID();
			insertStuckTask(taskId, "event", "cancelled", 0, "webhook:bound");

			expect(healStuckTasks(db, appContext.logger, siteId, new Date())).toBe(0);
			const updated = db
				.query("SELECT status, claimed_by, claimed_at, lease_id FROM tasks WHERE id = ?")
				.get(taskId) as Partial<Task> | undefined;
			expect(updated).toMatchObject({
				status: "cancelled",
				claimed_by: "peer-A",
				claimed_at: expect.any(String),
				lease_id: "lease-1",
			});
			const changeLog = db
				.query("SELECT COUNT(*) as c FROM change_log WHERE row_id = ?")
				.get(taskId) as { c: number } | undefined;
			expect(changeLog?.c).toBe(0);
		});

		it("does not reselect retry-exhausted deferred tasks", () => {
			cleanupDb();
			const taskId = randomUUID();
			insertStuckTask(taskId, "deferred", "failed", DEFERRED_MAX_RETRIES, "in 10m");

			expect(healStuckTasks(db, appContext.logger, siteId, new Date())).toBe(0);
			const updated = db.query("SELECT status, claimed_by FROM tasks WHERE id = ?").get(taskId) as
				Partial<Task> | undefined;
			expect(updated?.status).toBe("failed");
			expect(updated?.claimed_by).toBe("peer-A");
		});

		it("recovers retryable deferred tasks with post-increment backoff", () => {
			cleanupDb();
			const taskId = randomUUID();
			insertStuckTask(taskId, "deferred", "failed", DEFERRED_MAX_RETRIES - 1, "in 10m");
			// retryDeferredTask reads Date.now() internally (the `now` param to
			// healStuckTasks is only the user-interaction anchor), so the exact
			// backoff instant can't be predicted from a single clock read — the
			// old `toBe(now + backoff)` assert flaked whenever a millisecond
			// ticked between the test's Date and the implementation's. Bracket
			// the call instead.
			const before = Date.now();
			expect(healStuckTasks(db, appContext.logger, siteId, new Date(before))).toBe(1);
			const after = Date.now();
			const updated = db
				.query(
					"SELECT status, claimed_by, claimed_at, lease_id, consecutive_failures, next_run_at FROM tasks WHERE id = ?",
				)
				.get(taskId) as Partial<Task> | undefined;
			expect(updated).toMatchObject({
				status: "pending",
				claimed_by: null,
				claimed_at: null,
				lease_id: null,
				consecutive_failures: DEFERRED_MAX_RETRIES,
			});
			const backoff = DEFERRED_RETRY_BACKOFF_MS_DEFAULT * DEFERRED_MAX_RETRIES;
			const nextRunAt = new Date(updated?.next_run_at ?? 0).getTime();
			expect(nextRunAt).toBeGreaterThanOrEqual(before + backoff);
			expect(nextRunAt).toBeLessThanOrEqual(after + backoff);
		});

		for (const type of ["heartbeat", "consolidation"] as const) {
			const spec = type === "heartbeat" ? '{"interval_ms":120000}' : '{"interval_ms":14400000}';
			const rowsOfType = () =>
				db.query("SELECT * FROM tasks WHERE type = ? ORDER BY created_at").all(type) as Task[];
			const insertLive = (id: string, createdAt: string) =>
				insertRow(
					db,
					"tasks",
					{
						id,
						type,
						status: "pending",
						trigger_spec: spec,
						next_run_at: new Date(Date.now() + 60_000).toISOString(),
						created_at: createdAt,
						modified_at: createdAt,
						deleted: 0,
					} as never,
					siteId,
				);

			it(`cancels every live ${type} but the first by (created_at, id)`, () => {
				cleanupDb();
				insertLive("later", "2027-01-01T00:00:01.000Z");
				insertLive("zz", "2027-01-01T00:00:00.000Z");
				insertLive("aa", "2027-01-01T00:00:00.000Z");
				const before = new Map(rowsOfType().map((t) => [t.id, t as Record<string, unknown>]));

				healStuckTasks(db, appContext.logger, siteId, new Date());

				const rows = rowsOfType() as unknown as Array<Record<string, unknown>>;
				const live = rows.filter((t) => t.status !== "cancelled" && t.deleted === 0);
				expect(live.map((t) => t.id)).toEqual(["aa"]);
				expect(findLiveSystemTaskId(db, type)).toBe("aa");
				for (const id of ["zz", "later"]) {
					const r = rows.find((t) => t.id === id) as Record<string, unknown>;
					const b = before.get(id) as Record<string, unknown>;
					expect(r.status).toBe("cancelled");
					expect(r.run_epoch).toBe(Number(b.run_epoch) + 1);
					expect(r.run_gen).toBe(Number(b.run_gen) + 1);
				}
				// Converged: a second tick changes nothing.
				const logged = (db.query("SELECT COUNT(*) AS c FROM change_log").get() as { c: number }).c;
				healStuckTasks(db, appContext.logger, siteId, new Date());
				expect((db.query("SELECT COUNT(*) AS c FROM change_log").get() as { c: number }).c).toBe(
					logged,
				);
			});

			it(`heals a cancelled ${type} with no claim on the next tick`, () => {
				cleanupDb();
				insertLive("gone", "2027-01-01T00:00:00.000Z");
				db.run("UPDATE tasks SET status = 'cancelled', claimed_by = NULL WHERE id = 'gone'");

				expect(healStuckTasks(db, appContext.logger, siteId, new Date())).toBe(1);
				const live = rowsOfType().filter((t) => t.status !== "cancelled");
				expect(live).toHaveLength(1);
				expect(live[0]?.id).not.toBe("gone");
				expect(healStuckTasks(db, appContext.logger, siteId, new Date())).toBe(0);
			});

			it(`leaves a cancelled ${type} cancelled and starts a live successor (#1112)`, () => {
				cleanupDb();
				const taskId = randomUUID();
				insertStuckTask(taskId, type, "cancelled", 0, spec);

				expect(healStuckTasks(db, appContext.logger, siteId, new Date())).toBe(1);
				const cancelled = db.query("SELECT status FROM tasks WHERE id = ?").get(taskId) as
					Partial<Task> | undefined;
				expect(cancelled?.status).toBe("cancelled");
				const live = rowsOfType().filter((t) => t.status !== "cancelled");
				expect(live).toHaveLength(1);
				expect(live[0]?.id).not.toBe(taskId);
				expect(live[0]?.status).toBe("pending");
				expect(live[0]?.deleted).toBe(0);
				expect(live[0]?.next_run_at).not.toBeNull();
				// No change-log entry moves the cancelled row.
				const logged = db
					.query("SELECT COUNT(*) as c FROM change_log WHERE row_id = ?")
					.get(taskId) as { c: number };
				expect(logged.c).toBe(0);
			});

			it(`heals a cancelled ${type} once: repeated ticks keep one successor`, () => {
				cleanupDb();
				const taskId = randomUUID();
				insertStuckTask(taskId, type, "cancelled", 0, spec);

				expect(healStuckTasks(db, appContext.logger, siteId, new Date())).toBe(1);
				expect(healStuckTasks(db, appContext.logger, siteId, new Date())).toBe(0);
				expect(healStuckTasks(db, appContext.logger, siteId, new Date())).toBe(0);
				expect(rowsOfType()).toHaveLength(2);
				expect(rowsOfType().filter((t) => t.status === "pending")).toHaveLength(1);
			});

			it(`starts no successor for a cancelled ${type} while a live one exists`, () => {
				cleanupDb();
				const cancelledId = randomUUID();
				const liveId = randomUUID();
				insertStuckTask(cancelledId, type, "cancelled", 0, spec);
				insertStuckTask(liveId, type, "completed", 0, spec);

				// Only the completed row is revived, in place.
				expect(healStuckTasks(db, appContext.logger, siteId, new Date())).toBe(1);
				const rows = rowsOfType();
				expect(rows).toHaveLength(2);
				expect(rows.find((t) => t.id === cancelledId)?.status).toBe("cancelled");
				expect(rows.find((t) => t.id === liveId)?.status).toBe("pending");
			});

			it(`two hosts healing the same cancelled ${type} name the same successor`, () => {
				cleanupDb();
				const taskId = randomUUID();
				insertStuckTask(taskId, type, "cancelled", 0, spec);
				healStuckTasks(db, appContext.logger, siteId, new Date());
				const first = rowsOfType().find((t) => t.id !== taskId)?.id;
				cleanupDb();
				insertStuckTask(taskId, type, "cancelled", 0, spec);
				healStuckTasks(db, appContext.logger, randomUUID(), new Date());
				expect(rowsOfType().find((t) => t.id !== taskId)?.id).toBe(first);
			});
			it(`rescheduleHeartbeat leaves a cancelled ${type} cancelled`, () => {
				cleanupDb();
				const taskId = randomUUID();
				insertStuckTask(taskId, type, "cancelled", 0, spec);
				const task = db.query("SELECT * FROM tasks WHERE id = ?").get(taskId) as Task;
				rescheduleHeartbeat(db, task, appContext.logger, "test", siteId, new Date());
				const after = db.query("SELECT status FROM tasks WHERE id = ?").get(taskId) as Task;
				expect(after.status).toBe("cancelled");
			});
			it(`stops reporting a cancelled ${type} once its successor is live`, () => {
				cleanupDb();
				insertStuckTask(randomUUID(), type, "cancelled", 0, spec);
				const warns: string[] = [];
				const logger = { ...appContext.logger, warn: (m: string) => warns.push(m) };
				healStuckTasks(db, logger, siteId, new Date());
				const first = warns.length;
				expect(first).toBeGreaterThan(0);
				healStuckTasks(db, logger, siteId, new Date());
				expect(warns.length).toBe(first);
			});
		}

		it("revives a heartbeat stuck in completed state (#104)", () => {
			cleanupDb();
			const taskId = randomUUID();
			insertStuckTask(taskId, "heartbeat", "completed", 0, '{"interval_ms":120000}');

			expect(healStuckTasks(db, appContext.logger, siteId, new Date())).toBe(1);
			const updated = db.query("SELECT status, next_run_at FROM tasks WHERE id = ?").get(taskId) as
				Partial<Task> | undefined;
			expect(updated?.status).toBe("pending");
			expect(updated?.next_run_at).not.toBeNull();
		});
		for (const status of ["completed", "failed"] as const) {
			it(`revives a consolidation task stuck in ${status} state (perpetual system task)`, () => {
				cleanupDb();
				const taskId = randomUUID();
				insertStuckTask(taskId, "consolidation", status, 0, '{"interval_ms":14400000}');

				expect(healStuckTasks(db, appContext.logger, siteId, new Date())).toBe(1);
				const updated = db
					.query("SELECT status, next_run_at FROM tasks WHERE id = ?")
					.get(taskId) as Partial<Task> | undefined;
				expect(updated?.status).toBe("pending");
				expect(updated?.next_run_at).not.toBeNull();
			});
		}

		it("revives an event task stuck in completed state", () => {
			cleanupDb();
			const taskId = randomUUID();
			insertStuckTask(taskId, "event", "completed", 0, "webhook:bound");

			expect(healStuckTasks(db, appContext.logger, siteId, new Date())).toBe(1);
			const updated = db
				.query("SELECT status, claimed_by, claimed_at, lease_id FROM tasks WHERE id = ?")
				.get(taskId) as Partial<Task> | undefined;
			expect(updated).toMatchObject({
				status: "pending",
				claimed_by: null,
				claimed_at: null,
				lease_id: null,
			});
		});
	});
});
