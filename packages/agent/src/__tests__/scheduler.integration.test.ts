import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentLoopResult } from "@bound/agent";
import { applySchema, type createAppContext, createDatabase } from "@bound/core";
import { TypedEventEmitter } from "@bound/shared";
import { cleanupTmpDir } from "@bound/shared/test-utils";
import { externalTurnLoopEnd } from "../external-turn-runner";
import { Scheduler } from "../scheduler";
import { ownFixtureTasksAsSystem, sleep, waitFor } from "./helpers";

describe("Scheduler Integration", () => {
	let tmpDir: string;
	let dbPath: string;
	let db: Database;
	let appContext: ReturnType<typeof createAppContext>;

	beforeAll(() => {
		tmpDir = mkdtempSync(join(tmpdir(), "scheduler-integration-test-"));
		dbPath = join(tmpDir, "test.db");

		db = createDatabase(dbPath);
		applySchema(db);
		ownFixtureTasksAsSystem(db);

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
			siteId: randomUUID(),
			hostName: "test-host",
		};
	});

	afterAll(async () => {
		db.close();
		await cleanupTmpDir(tmpDir);
	});

	it("runs deferred tasks with next_run_at in the past", async () => {
		const taskId = randomUUID();
		const userId = randomUUID();
		const now = new Date();
		const pastTime = new Date(now.getTime() - 60000).toISOString();
		const nowStr = now.toISOString();

		// Insert user
		db.exec(`
			INSERT INTO users (id, display_name, platform_ids, first_seen_at, modified_at, deleted)
			VALUES ('${userId}', 'Test User', NULL, '${nowStr}', '${nowStr}', 0)
		`);

		// Insert thread
		const threadId = randomUUID();
		db.exec(`
			INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted)
			VALUES ('${threadId}', '${userId}', 'web', 'test', 0, 'Test Thread', NULL, NULL, NULL, NULL, '${nowStr}', '${nowStr}', '${nowStr}', 0)
		`);

		// Insert deferred task
		db.exec(`
			INSERT INTO tasks (
				id, type, status, trigger_spec, payload, thread_id,
				claimed_by, claimed_at, lease_id, next_run_at, last_run_at,
				run_count, max_runs, requires, model_hint, no_history,
				inject_mode, depends_on, require_success, alert_threshold,
				consecutive_failures, event_depth, no_quiescence,
				heartbeat_at, result, error, created_at, created_by, modified_at, deleted
			) VALUES (
				'${taskId}', 'deferred', 'pending', 'in 10m', NULL, '${threadId}',
				NULL, NULL, NULL, '${pastTime}', NULL,
				0, NULL, NULL, NULL, 0,
				'status', NULL, 0, 5,
				0, 0, 0,
				NULL, NULL, NULL, '${nowStr}', 'system', '${nowStr}', 0
			)
		`);

		const agentLoopFactory = (): { run: () => Promise<AgentLoopResult> } => {
			return {
				run: async (): Promise<AgentLoopResult> => ({
					messagesCreated: 1,
					toolCallsMade: 0,
					filesChanged: 0,
				}),
			};
		};

		const scheduler = new Scheduler(appContext as any, agentLoopFactory);
		const { stop } = scheduler.start(20); // Fast poll for testing

		// Wait for scheduler to complete the task
		await waitFor(
			() =>
				(
					db.query("SELECT status FROM tasks WHERE id = ?").get(taskId) as
						{ status: string } | undefined
				)?.status === "completed",
			{ message: "deferred task did not complete" },
		);

		stop();

		const updatedTask = db.query("SELECT status FROM tasks WHERE id = ?").get(taskId) as
			{ status: string } | undefined;

		expect(updatedTask).toBeDefined();
		expect(updatedTask?.status).toBe("completed");
	});

	it("computes next_run_at for cron tasks", async () => {
		const taskId = randomUUID();
		const now = new Date();
		const nowStr = now.toISOString();
		const initialNextRun = nowStr;

		// Insert cron task
		db.exec(`
			INSERT INTO tasks (
				id, type, status, trigger_spec, payload, thread_id,
				claimed_by, claimed_at, lease_id, next_run_at, last_run_at,
				run_count, max_runs, requires, model_hint, no_history,
				inject_mode, depends_on, require_success, alert_threshold,
				consecutive_failures, event_depth, no_quiescence,
				heartbeat_at, result, error, created_at, created_by, modified_at, deleted
			) VALUES (
				'${taskId}', 'cron', 'pending', '0 * * * *', NULL, NULL,
				NULL, NULL, NULL, '${initialNextRun}', NULL,
				0, NULL, NULL, NULL, 0,
				'status', NULL, 0, 5,
				0, 0, 0,
				NULL, NULL, NULL, '${nowStr}', 'system', '${nowStr}', 0
			)
		`);

		const agentLoopFactory = (): { run: () => Promise<AgentLoopResult> } => ({
			run: async (): Promise<AgentLoopResult> => ({
				messagesCreated: 0,
				toolCallsMade: 0,
				filesChanged: 0,
			}),
		});

		const scheduler = new Scheduler(appContext as any, agentLoopFactory);
		const { stop } = scheduler.start(20);

		// Cron tasks complete fast and get rescheduled back to pending,
		// so check run_count instead of status to detect completion.
		await waitFor(
			() =>
				((
					db.query("SELECT run_count FROM tasks WHERE id = ?").get(taskId) as {
						run_count: number;
					} | null
				)?.run_count ?? 0) > 0,
			{ message: "cron task did not complete" },
		);
		stop();

		const updatedTask = db
			.query("SELECT status, next_run_at, run_count FROM tasks WHERE id = ?")
			.get(taskId) as { status: string; next_run_at: string | null; run_count: number } | null;

		expect(updatedTask).not.toBeNull();
		expect(updatedTask?.run_count).toBeGreaterThan(0);
		// After completion, cron task is rescheduled to pending with new next_run_at
		expect(updatedTask?.next_run_at).not.toBe(initialNextRun);
	});

	it("respects task dependencies", async () => {
		const depTaskId = randomUUID();
		const depTaskId2 = randomUUID();
		const taskId = randomUUID();
		const now = new Date().toISOString();
		const pastTime = new Date(Date.now() - 60000).toISOString();

		// Insert dependency tasks
		db.exec(`
			INSERT INTO tasks (
				id, type, status, trigger_spec, payload, thread_id,
				claimed_by, claimed_at, lease_id, next_run_at, last_run_at,
				run_count, max_runs, requires, model_hint, no_history,
				inject_mode, depends_on, require_success, alert_threshold,
				consecutive_failures, event_depth, no_quiescence,
				heartbeat_at, result, error, created_at, created_by, modified_at, deleted
			) VALUES (
				'${depTaskId}', 'deferred', 'completed', 'in 10m', NULL, NULL,
				NULL, NULL, NULL, NULL, NULL,
				1, NULL, NULL, NULL, 0,
				'status', NULL, 0, 5,
				0, 0, 0,
				NULL, NULL, NULL, '${now}', 'system', '${now}', 0
			)
		`);

		db.exec(`
			INSERT INTO tasks (
				id, type, status, trigger_spec, payload, thread_id,
				claimed_by, claimed_at, lease_id, next_run_at, last_run_at,
				run_count, max_runs, requires, model_hint, no_history,
				inject_mode, depends_on, require_success, alert_threshold,
				consecutive_failures, event_depth, no_quiescence,
				heartbeat_at, result, error, created_at, created_by, modified_at, deleted
			) VALUES (
				'${depTaskId2}', 'deferred', 'completed', 'in 10m', NULL, NULL,
				NULL, NULL, NULL, NULL, NULL,
				1, NULL, NULL, NULL, 0,
				'status', NULL, 0, 5,
				0, 0, 0,
				NULL, NULL, NULL, '${now}', 'system', '${now}', 0
			)
		`);

		// Insert dependent task
		db.exec(`
			INSERT INTO tasks (
				id, type, status, trigger_spec, payload, thread_id,
				claimed_by, claimed_at, lease_id, next_run_at, last_run_at,
				run_count, max_runs, requires, model_hint, no_history,
				inject_mode, depends_on, require_success, alert_threshold,
				consecutive_failures, event_depth, no_quiescence,
				heartbeat_at, result, error, created_at, created_by, modified_at, deleted
			) VALUES (
				'${taskId}', 'deferred', 'pending', 'in 10m', NULL, NULL,
				NULL, NULL, NULL, '${pastTime}', NULL,
				0, NULL, NULL, NULL, 0,
				'status', '${JSON.stringify([depTaskId, depTaskId2])}', 0, 5,
				0, 0, 0,
				NULL, NULL, NULL, '${now}', 'system', '${now}', 0
			)
		`);

		const agentLoopFactory = (): { run: () => Promise<AgentLoopResult> } => ({
			run: async (): Promise<AgentLoopResult> => ({
				messagesCreated: 0,
				toolCallsMade: 0,
				filesChanged: 0,
			}),
		});

		const scheduler = new Scheduler(appContext as any, agentLoopFactory);
		const { stop } = scheduler.start(20);

		await waitFor(
			() =>
				(
					db.query("SELECT status FROM tasks WHERE id = ?").get(taskId) as
						{ status: string } | undefined
				)?.status !== "pending",
			{ message: "dependent task did not run" },
		);
		stop();

		const task = db.query("SELECT status FROM tasks WHERE id = ?").get(taskId) as
			{ status: string } | undefined;

		// Task should have progressed beyond pending (dependencies were satisfied)
		expect(task).toBeDefined();
		expect(task?.status).not.toBe("pending");
	});

	it("does not overwrite task already claimed by another host", async () => {
		const taskId = randomUUID();
		const now = new Date();
		const nowStr = now.toISOString();
		const pastTime = new Date(now.getTime() - 60000).toISOString();

		// Insert a task that's already claimed by another host
		db.exec(`
			INSERT INTO tasks (
				id, type, status, trigger_spec, payload, thread_id,
				claimed_by, claimed_at, lease_id, next_run_at, last_run_at,
				run_count, max_runs, requires, model_hint, no_history,
				inject_mode, depends_on, require_success, alert_threshold,
				consecutive_failures, event_depth, no_quiescence,
				heartbeat_at, result, error, created_at, created_by, modified_at, deleted
			) VALUES (
				'${taskId}', 'deferred', 'claimed', 'in 10m', NULL, NULL,
				'other-host', '${nowStr}', NULL, '${pastTime}', NULL,
				0, NULL, NULL, NULL, 0,
				'status', NULL, 0, 5,
				0, 0, 0,
				NULL, NULL, NULL, '${nowStr}', 'system', '${nowStr}', 0
			)
		`);

		const agentLoopFactory = (): { run: () => Promise<AgentLoopResult> } => ({
			run: async (): Promise<AgentLoopResult> => ({
				messagesCreated: 0,
				toolCallsMade: 0,
				filesChanged: 0,
			}),
		});

		const scheduler = new Scheduler(appContext as any, agentLoopFactory);
		const { stop } = scheduler.start(20);

		// Let a few ticks pass
		await sleep(60);
		stop();

		const task = db.query("SELECT status, claimed_by FROM tasks WHERE id = ?").get(taskId) as {
			status: string;
			claimed_by: string | null;
		} | null;

		// Task should still be claimed by the other host, not overwritten
		expect(task?.claimed_by).toBe("other-host");
	});

	it("handles host affinity constraints", async () => {
		const taskId = randomUUID();
		const now = new Date().toISOString();
		const pastTime = new Date(Date.now() - 60000).toISOString();

		// Insert task requiring a different host
		db.exec(`
			INSERT INTO tasks (
				id, type, status, trigger_spec, payload, thread_id,
				claimed_by, claimed_at, lease_id, next_run_at, last_run_at,
				run_count, max_runs, requires, model_hint, no_history,
				inject_mode, depends_on, require_success, alert_threshold,
				consecutive_failures, event_depth, no_quiescence,
				heartbeat_at, result, error, created_at, created_by, modified_at, deleted
			) VALUES (
				'${taskId}', 'deferred', 'pending', 'in 10m', NULL, NULL,
				NULL, NULL, NULL, '${pastTime}', NULL,
				0, NULL, '${JSON.stringify({ host: "other-host" })}', NULL, 0,
				'status', NULL, 0, 5,
				0, 0, 0,
				NULL, NULL, NULL, '${now}', 'system', '${now}', 0
			)
		`);

		const agentLoopFactory = (): { run: () => Promise<AgentLoopResult> } => ({
			run: async (): Promise<AgentLoopResult> => ({
				messagesCreated: 0,
				toolCallsMade: 0,
				filesChanged: 0,
			}),
		});

		const scheduler = new Scheduler(appContext as any, agentLoopFactory);
		const { stop } = scheduler.start(20);

		// Host affinity mismatch — task stays pending; wait enough cycles to confirm
		await sleep(60);
		stop();

		const task = db.query("SELECT status FROM tasks WHERE id = ?").get(taskId) as
			{ status: string } | undefined;

		// Task should remain pending since host doesn't match
		expect(task?.status).toBe("pending");
	});

	it("persists thread_id back to task row when task had no thread", async () => {
		const taskId = randomUUID();
		const now = new Date().toISOString();
		const pastTime = new Date(Date.now() - 60000).toISOString();

		// Insert a deferred task with thread_id = NULL
		db.exec(`
			INSERT INTO tasks (
				id, type, status, trigger_spec, payload, thread_id,
				claimed_by, claimed_at, lease_id, next_run_at, last_run_at,
				run_count, max_runs, requires, model_hint, no_history,
				inject_mode, depends_on, require_success, alert_threshold,
				consecutive_failures, event_depth, no_quiescence,
				heartbeat_at, result, error, created_at, created_by, modified_at, deleted
			) VALUES (
				'${taskId}', 'deferred', 'pending', 'in 10m', 'Do something', NULL,
				NULL, NULL, NULL, '${pastTime}', NULL,
				0, NULL, NULL, NULL, 0,
				'status', NULL, 0, 5,
				0, 0, 0,
				NULL, NULL, NULL, '${now}', 'system', '${now}', 0
			)
		`);

		const agentLoopFactory = (): { run: () => Promise<AgentLoopResult> } => ({
			run: async (): Promise<AgentLoopResult> => ({
				messagesCreated: 1,
				toolCallsMade: 0,
				filesChanged: 0,
			}),
		});

		// Use correct camelCase config key so shouldSkipDueToBudget doesn't throw
		const localCtx = {
			...appContext,
			config: {
				allowlist: { default_web_user: "test", users: { test: { display_name: "Test" } } },
				modelBackends: { backends: [], default: "" },
			},
		};

		const scheduler = new Scheduler(localCtx as any, agentLoopFactory);
		const { stop } = scheduler.start(20);

		// Wait for the task to complete (run_count > 0 means it ran)
		await waitFor(
			() =>
				(
					db.query("SELECT run_count FROM tasks WHERE id = ?").get(taskId) as {
						run_count: number;
					} | null
				)?.run_count === 1,
			{ message: "task did not complete", timeoutMs: 5000 },
		);
		stop();

		const updatedTask = db.query("SELECT thread_id FROM tasks WHERE id = ?").get(taskId) as {
			thread_id: string | null;
		} | null;

		expect(updatedTask).not.toBeNull();
		// The scheduler should have persisted the generated thread_id back
		expect(updatedTask?.thread_id).not.toBeNull();
		expect(typeof updatedTask?.thread_id).toBe("string");

		// Verify the thread actually exists in the threads table
		// biome-ignore lint/style/noNonNullAssertion: asserted above
		const thread = db.query("SELECT id FROM threads WHERE id = ?").get(updatedTask!.thread_id) as {
			id: string;
		} | null;
		expect(thread).not.toBeNull();
	});

	it("reschedules cron tasks after heartbeat eviction", async () => {
		const taskId = randomUUID();
		const now = new Date();
		const nowStr = now.toISOString();
		// Heartbeat 11 minutes ago — past the 10-minute EVICTION_TIMEOUT
		const staleHeartbeat = new Date(now.getTime() - 660_000).toISOString();

		// Insert a cron task in 'running' state with a stale heartbeat
		db.exec(`
			INSERT INTO tasks (
				id, type, status, trigger_spec, payload, thread_id,
				claimed_by, claimed_at, lease_id, next_run_at, last_run_at,
				run_count, max_runs, requires, model_hint, no_history,
				inject_mode, depends_on, require_success, alert_threshold,
				consecutive_failures, event_depth, no_quiescence,
				heartbeat_at, result, error, created_at, created_by, modified_at, deleted
			) VALUES (
				'${taskId}', 'cron', 'running', '0 * * * *', NULL, NULL,
				'test-host', '${nowStr}', NULL, NULL, '${nowStr}',
				3, NULL, NULL, NULL, 0,
				'status', NULL, 0, 1,
				0, 0, 0,
				'${staleHeartbeat}', NULL, NULL, '${nowStr}', 'system', '${nowStr}', 0
			)
		`);

		const agentLoopFactory = (): { run: () => Promise<AgentLoopResult> } => ({
			run: async (): Promise<AgentLoopResult> => ({
				messagesCreated: 0,
				toolCallsMade: 0,
				filesChanged: 0,
			}),
		});

		const scheduler = new Scheduler(appContext as any, agentLoopFactory);
		const { stop } = scheduler.start(20);

		// Wait for eviction to happen (phase0 runs every tick)
		await waitFor(
			() =>
				(db.query("SELECT status FROM tasks WHERE id = ?").get(taskId) as { status: string } | null)
					?.status !== "running",
			{ message: "cron task was not evicted" },
		);
		stop();

		const task = db
			.query("SELECT status, next_run_at, consecutive_failures, error FROM tasks WHERE id = ?")
			.get(taskId) as {
			status: string;
			next_run_at: string | null;
			consecutive_failures: number;
			error: string | null;
		} | null;

		expect(task).not.toBeNull();
		// Cron task should be rescheduled to pending, NOT stuck in failed
		expect(task?.status).toBe("pending");
		expect(task?.next_run_at).not.toBeNull();
		// consecutive_failures should be incremented
		expect(task?.consecutive_failures).toBe(1);
	});

	it("creates separate execution thread when task has origin_thread_id", async () => {
		const taskId = randomUUID();
		const originThreadId = randomUUID();
		const now = new Date().toISOString();
		const pastTime = new Date(Date.now() - 60000).toISOString();

		// Create the origin thread (the conversation that scheduled the task)
		db.exec(`
			INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted)
			VALUES ('${originThreadId}', 'user-1', 'web', 'test', 0, 'Origin Conversation', NULL, NULL, NULL, NULL, '${now}', '${now}', '${now}', 0)
		`);

		// Insert task with origin_thread_id set but thread_id = NULL
		// (simulating what the schedule command should do)
		db.exec(`
			INSERT INTO tasks (
				id, type, status, trigger_spec, payload, thread_id, origin_thread_id,
				claimed_by, claimed_at, lease_id, next_run_at, last_run_at,
				run_count, max_runs, requires, model_hint, no_history,
				inject_mode, depends_on, require_success, alert_threshold,
				consecutive_failures, event_depth, no_quiescence,
				heartbeat_at, result, error, created_at, created_by, modified_at, deleted
			) VALUES (
				'${taskId}', 'deferred', 'pending', 'in 10m', 'Do something', NULL, '${originThreadId}',
				NULL, NULL, NULL, '${pastTime}', NULL,
				0, NULL, NULL, NULL, 0,
				'status', NULL, 0, 5,
				0, 0, 0,
				NULL, NULL, NULL, '${now}', 'system', '${now}', 0
			)
		`);

		const agentLoopFactory = (): { run: () => Promise<AgentLoopResult> } => ({
			run: async (): Promise<AgentLoopResult> => ({
				messagesCreated: 1,
				toolCallsMade: 0,
				filesChanged: 0,
			}),
		});

		const localCtx = {
			...appContext,
			config: {
				allowlist: { default_web_user: "test", users: { test: { display_name: "Test" } } },
				modelBackends: { backends: [], default: "" },
			},
		};

		const scheduler = new Scheduler(localCtx as any, agentLoopFactory);
		const { stop } = scheduler.start(20);

		await waitFor(
			() =>
				(
					db.query("SELECT run_count FROM tasks WHERE id = ?").get(taskId) as {
						run_count: number;
					} | null
				)?.run_count === 1,
			{ message: "task did not complete", timeoutMs: 5000 },
		);
		stop();

		const updatedTask = db
			.query("SELECT thread_id, origin_thread_id FROM tasks WHERE id = ?")
			.get(taskId) as { thread_id: string | null; origin_thread_id: string | null } | null;

		expect(updatedTask).not.toBeNull();
		// Execution thread should be created and persisted
		expect(updatedTask?.thread_id).not.toBeNull();
		// Origin thread reference should be preserved
		expect(updatedTask?.origin_thread_id).toBe(originThreadId);
		// Execution thread must be DIFFERENT from origin thread
		expect(updatedTask?.thread_id).not.toBe(originThreadId);
	});

	// DEFERRED_RETRY_BACKOFF_MS is 5s per consecutive failure — these tests need > 5s wall time.
	// bun:test default timeout is 5s, so we extend to 20s.
	it("auto-retries failed deferred tasks up to DEFERRED_MAX_RETRIES", async () => {
		const taskId = randomUUID();
		const now = new Date();
		const pastTime = new Date(now.getTime() - 60000).toISOString();
		const nowStr = now.toISOString();

		// Ensure operator user exists (scheduler creates threads referencing this user)
		const operatorUserId = require("@bound/shared").deterministicUUID(
			require("@bound/shared").BOUND_NAMESPACE,
			"test",
		);
		db.exec(`
			INSERT OR IGNORE INTO users (id, display_name, platform_ids, first_seen_at, modified_at, deleted)
			VALUES ('${operatorUserId}', 'Test Operator', NULL, '${nowStr}', '${nowStr}', 0)
		`);

		// Insert deferred task with 0 consecutive failures
		db.exec(`
			INSERT INTO tasks (
				id, type, status, trigger_spec, payload, thread_id,
				claimed_by, claimed_at, lease_id, next_run_at, last_run_at,
				run_count, max_runs, requires, model_hint, no_history,
				inject_mode, depends_on, require_success, alert_threshold,
				consecutive_failures, event_depth, no_quiescence,
				heartbeat_at, result, error, created_at, created_by, modified_at, deleted
			) VALUES (
				'${taskId}', 'deferred', 'pending', 'in 10m', NULL, NULL,
				NULL, NULL, NULL, '${pastTime}', NULL,
				0, NULL, NULL, NULL, 0,
				'status', NULL, 0, 5,
				0, 0, 0,
				NULL, NULL, NULL, '${nowStr}', 'system', '${nowStr}', 0
			)
		`);

		let runCount = 0;
		const agentLoopFactory = (): { run: () => Promise<AgentLoopResult> } => ({
			run: async (): Promise<AgentLoopResult> => {
				runCount++;
				// Fail on first attempt, succeed on second
				if (runCount === 1) {
					return {
						messagesCreated: 0,
						toolCallsMade: 0,
						filesChanged: 0,
						error: "LLM silence timeout: no chunk received for 60000ms",
					};
				}
				return {
					messagesCreated: 1,
					toolCallsMade: 0,
					filesChanged: 0,
				};
			},
		});

		const scheduler = new Scheduler(appContext as any, agentLoopFactory, {
			retryBackoffMs: 50,
			basePollIntervalMs: 20,
		});
		const { stop } = scheduler.start(20);

		// Wait for the task to complete (should fail once, retry, then succeed)
		await waitFor(
			() =>
				(
					db.query("SELECT status FROM tasks WHERE id = ?").get(taskId) as {
						status: string;
					} | null
				)?.status === "completed",
			{ message: "deferred task did not auto-retry and complete", timeoutMs: 3000 },
		);
		stop();

		const finalTask = db
			.query("SELECT status, run_count, consecutive_failures FROM tasks WHERE id = ?")
			.get(taskId) as {
			status: string;
			run_count: number;
			consecutive_failures: number;
		} | null;

		expect(finalTask).not.toBeNull();
		expect(finalTask?.status).toBe("completed");
		// Should have run twice (first fail + retry success)
		expect(runCount).toBe(2);
		// consecutive_failures resets to 0 on success
		expect(finalTask?.consecutive_failures).toBe(0);
	}, 5_000);

	it("never auto-retries a deferred task whose external turn may have run (#1085)", async () => {
		const taskId = randomUUID();
		const now = new Date();
		const pastTime = new Date(now.getTime() - 60000).toISOString();
		const nowStr = now.toISOString();
		const operatorUserId = require("@bound/shared").deterministicUUID(
			require("@bound/shared").BOUND_NAMESPACE,
			"test",
		);
		db.exec(`
			INSERT OR IGNORE INTO users (id, display_name, platform_ids, first_seen_at, modified_at, deleted)
			VALUES ('${operatorUserId}', 'Test Operator', NULL, '${nowStr}', '${nowStr}', 0)
		`);
		db.exec(`
			INSERT INTO tasks (
				id, type, status, trigger_spec, payload, thread_id,
				claimed_by, claimed_at, lease_id, next_run_at, last_run_at,
				run_count, max_runs, requires, model_hint, no_history,
				inject_mode, depends_on, require_success, alert_threshold,
				consecutive_failures, event_depth, no_quiescence,
				heartbeat_at, result, error, created_at, created_by, modified_at, deleted
			) VALUES (
				'${taskId}', 'deferred', 'pending', 'in 10m', NULL, NULL,
				NULL, NULL, NULL, '${pastTime}', NULL,
				0, NULL, NULL, NULL, 0,
				'status', NULL, 0, 5,
				0, 0, 0,
				NULL, NULL, NULL, '${nowStr}', 'system', '${nowStr}', 0
			)
		`);
		let runCount = 0;
		const agentLoopFactory = (): { run: () => Promise<AgentLoopResult> } => ({
			run: async (): Promise<AgentLoopResult> => {
				runCount++;
				return {
					messagesCreated: 0,
					toolCallsMade: 0,
					filesChanged: 0,
					outcome: "aborted",
					error: "External turn interrupted; it may have run on the route host",
					abortReason: "external turn interrupted",
					mayHaveRun: true,
				};
			},
		});
		const scheduler = new Scheduler(appContext as any, agentLoopFactory, {
			retryBackoffMs: 50,
			basePollIntervalMs: 20,
		});
		const { stop } = scheduler.start(20);
		await waitFor(
			() =>
				(db.query("SELECT status FROM tasks WHERE id = ?").get(taskId) as { status: string } | null)
					?.status === "failed",
			{ message: "deferred task did not fail", timeoutMs: 3000 },
		);
		// Several poll intervals past the retry backoff: no second run.
		await new Promise((r) => setTimeout(r, 300));
		stop();
		const row = db.query("SELECT status, next_run_at FROM tasks WHERE id = ?").get(taskId) as {
			status: string;
		};
		expect(row.status).toBe("failed");
		expect(runCount).toBe(1);
	}, 5_000);

	it("an external turn stopped by a user or cancel ends as a native cancel: no failure, no rerun (#1085)", async () => {
		const taskId = randomUUID();
		const now = new Date();
		const pastTime = new Date(now.getTime() - 60000).toISOString();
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
				'${taskId}', 'deferred', 'pending', 'in 10m', NULL, NULL,
				NULL, NULL, NULL, '${pastTime}', NULL,
				0, NULL, NULL, NULL, 0,
				'status', NULL, 0, 5,
				0, 0, 0,
				NULL, NULL, NULL, '${nowStr}', 'system', '${nowStr}', 0
			)
		`);
		let runCount = 0;
		const end = externalTurnLoopEnd({ kind: "stopped", wakeId: "w", take: "w" });
		const agentLoopFactory = (): { run: () => Promise<AgentLoopResult> } => ({
			run: async (): Promise<AgentLoopResult> => {
				runCount++;
				return { messagesCreated: 0, toolCallsMade: 0, filesChanged: 0, ...end };
			},
		});
		const scheduler = new Scheduler(appContext as any, agentLoopFactory, {
			retryBackoffMs: 50,
			basePollIntervalMs: 20,
		});
		const { stop } = scheduler.start(20);
		await waitFor(
			() =>
				(db.query("SELECT status FROM tasks WHERE id = ?").get(taskId) as { status: string } | null)
					?.status === "completed",
			{ message: "stopped task did not end", timeoutMs: 3000 },
		);
		await new Promise((r) => setTimeout(r, 300));
		stop();
		const row = db
			.query("SELECT status, consecutive_failures, error FROM tasks WHERE id = ?")
			.get(taskId) as { status: string; consecutive_failures: number; error: string | null };
		// The completion path writes error '' (scheduler.ts 3222), as for any completed run.
		expect(row).toEqual({ status: "completed", consecutive_failures: 0, error: "" });
		expect(runCount).toBe(1);
	}, 5_000);

	it("stops retrying deferred tasks after DEFERRED_MAX_RETRIES", async () => {
		const taskId = randomUUID();
		const now = new Date();
		const pastTime = new Date(now.getTime() - 60000).toISOString();
		const nowStr = now.toISOString();

		// Insert deferred task already at max-1 consecutive failures
		db.exec(`
			INSERT INTO tasks (
				id, type, status, trigger_spec, payload, thread_id,
				claimed_by, claimed_at, lease_id, next_run_at, last_run_at,
				run_count, max_runs, requires, model_hint, no_history,
				inject_mode, depends_on, require_success, alert_threshold,
				consecutive_failures, event_depth, no_quiescence,
				heartbeat_at, result, error, created_at, created_by, modified_at, deleted
			) VALUES (
				'${taskId}', 'deferred', 'pending', 'in 10m', NULL, NULL,
				NULL, NULL, NULL, '${pastTime}', NULL,
				1, NULL, NULL, NULL, 0,
				'status', NULL, 0, 5,
				1, 0, 0,
				NULL, NULL, NULL, '${nowStr}', 'system', '${nowStr}', 0
			)
		`);

		const agentLoopFactory = (): { run: () => Promise<AgentLoopResult> } => ({
			run: async (): Promise<AgentLoopResult> => ({
				messagesCreated: 0,
				toolCallsMade: 0,
				filesChanged: 0,
				error: "Some transient error",
			}),
		});

		const scheduler = new Scheduler(appContext as any, agentLoopFactory, {
			retryBackoffMs: 50,
			basePollIntervalMs: 20,
		});
		const { stop } = scheduler.start(20);

		// Wait for the task to be marked as failed and exceed max retries.
		// Task starts with consecutive_failures = 1.
		// After first failure run: consecutive_failures = 2 (retries because 2 <= DEFERRED_MAX_RETRIES)
		// After second failure run: consecutive_failures = 3 (does NOT retry because 3 > DEFERRED_MAX_RETRIES)
		await waitFor(
			() => {
				const t = db
					.query("SELECT status, consecutive_failures FROM tasks WHERE id = ?")
					.get(taskId) as { status: string; consecutive_failures: number } | null;
				// Final state: status='failed', consecutive_failures=3 (exceeded max)
				return t?.status === "failed" && t.consecutive_failures > 2;
			},
			{ message: "task did not reach final failure state", timeoutMs: 3000 },
		);
		stop();

		const finalTask = db
			.query("SELECT status, consecutive_failures FROM tasks WHERE id = ?")
			.get(taskId) as { status: string; consecutive_failures: number } | null;

		expect(finalTask).not.toBeNull();
		expect(finalTask?.status).toBe("failed");
		expect(finalTask?.consecutive_failures).toBe(3);
	}, 5_000);

	it("aborts runTask via lease verification when peer wins LWW between CAS and verification (split-brain defense)", async () => {
		// Models the split-brain race documented in
		// _outcome:heartbeat-2026052[23]T*: two replicas both succeed at their
		// local phase1/phase3 CAS because each replica's SQLite sees status='pending'
		// independently. The post-CAS verification re-reads the row and bails if
		// LWW resolution has converged on a peer's claim.
		//
		// BOUND_LEASE_VERIFY_SETTLE_MS=0 (set in test preload) makes the verification
		// fire on the next setImmediate tick, so we can deterministically stage the
		// "peer wins LWW" outcome by directly mutating the row right after runTask.

		const taskId = randomUUID();
		const threadId = randomUUID();
		const userId = randomUUID();
		const ourSiteId = (appContext as any).siteId as string;
		const peerSiteId = randomUUID();
		const peerLeaseId = randomUUID();
		const nowStr = new Date().toISOString();

		// Seed the user, thread, and a task already in the 'claimed' state by us
		// (i.e., phase1 has succeeded locally; phase3 has not yet been called).
		db.exec(`
			INSERT OR IGNORE INTO users (id, display_name, first_seen_at, modified_at, deleted)
			VALUES ('${userId}', 'lease-verify-test', '${nowStr}', '${nowStr}', 0)
		`);
		db.exec(`
			INSERT INTO threads (
				id, user_id, interface, host_origin, created_at,
				last_message_at, modified_at, deleted
			) VALUES (
				'${threadId}', '${userId}', 'cron', '${ourSiteId}', '${nowStr}',
				'${nowStr}', '${nowStr}', 0
			)
		`);
		db.exec(`
			INSERT INTO tasks (
				id, type, status, trigger_spec, payload, thread_id,
				claimed_by, claimed_at, lease_id, next_run_at, last_run_at,
				run_count, max_runs, requires, model_hint, no_history,
				inject_mode, depends_on, require_success, alert_threshold,
				consecutive_failures, event_depth, no_quiescence,
				heartbeat_at, result, error, created_at, created_by, modified_at, deleted
			) VALUES (
				'${taskId}', 'cron', 'claimed', '0 * * * *', NULL, '${threadId}',
				'${ourSiteId}', '${nowStr}', '${randomUUID()}', '${nowStr}', NULL,
				0, NULL, NULL, NULL, 0,
				'status', NULL, 0, 5,
				0, 0, 0,
				'${nowStr}', NULL, NULL, '${nowStr}', 'system', '${nowStr}', 0
			)
		`);

		let agentLoopRunCount = 0;
		const agentLoopFactory = (): { run: () => Promise<AgentLoopResult> } => ({
			run: async (): Promise<AgentLoopResult> => {
				agentLoopRunCount += 1;
				return { messagesCreated: 0, toolCallsMade: 0, filesChanged: 0 };
			},
		});

		const scheduler = new Scheduler(appContext as any, agentLoopFactory);

		const task = db.query("SELECT * FROM tasks WHERE id = ?").get(taskId) as
			Record<string, unknown> | undefined;
		expect(task).toBeDefined();

		// Drive runTask directly. This performs the local claimed→running CAS
		// synchronously, then schedules verification + agent-loop launch via
		// setImmediate. We stage the peer-wins overwrite *before* the setImmediate
		// callback fires so verification observes peer ownership.
		(scheduler as unknown as { runTask: (t: unknown) => void }).runTask(task);

		// Confirm the local CAS succeeded (we wrote 'running' + a fresh lease_id).
		const afterCas = db
			.query("SELECT status, claimed_by, lease_id FROM tasks WHERE id = ?")
			.get(taskId) as { status: string; claimed_by: string; lease_id: string };
		expect(afterCas.status).toBe("running");
		expect(afterCas.claimed_by).toBe(ourSiteId);
		const ourLeaseId = afterCas.lease_id;

		// Simulate sync delivering a peer's winning LWW write: the peer's CAS
		// also succeeded locally on their side, replicated to us, and resolved
		// to the higher HLC. After convergence, our row reflects the peer.
		db.exec(`
			UPDATE tasks
			SET claimed_by = '${peerSiteId}', lease_id = '${peerLeaseId}'
			WHERE id = '${taskId}'
		`);

		// Wait for the verification body to finish (it removes the task from
		// runningTasks on both the bail and the run path) instead of a fixed
		// sleep that a loaded host can outrun. The assertions below then tell
		// the two paths apart.
		await waitFor(
			() =>
				!(scheduler as unknown as { runningTasks: Map<string, unknown> }).runningTasks.has(taskId),
			{ timeoutMs: 10_000, message: "lease-verification body completed" },
		);

		// Verification should have observed the peer's claimed_by, bailed before
		// any agent-loop side effects, and removed the task from runningTasks.
		expect(agentLoopRunCount).toBe(0);
		expect(
			(scheduler as unknown as { runningTasks: Map<string, unknown> }).runningTasks.has(taskId),
		).toBe(false);

		// And no [Task wakeup] developer message should have been inserted on
		// the loser side — that insert happens *after* the verification check.
		const wakeupRows = db
			.query(
				"SELECT id FROM messages WHERE thread_id = ? AND role = 'developer' AND content LIKE '%Task wakeup%'",
			)
			.all(threadId);
		expect(wakeupRows).toHaveLength(0);

		// Sanity: the row still reflects the peer's ownership (we did not undo it).
		const finalRow = db
			.query("SELECT claimed_by, lease_id FROM tasks WHERE id = ?")
			.get(taskId) as { claimed_by: string; lease_id: string };
		expect(finalRow.claimed_by).toBe(peerSiteId);
		expect(finalRow.lease_id).toBe(peerLeaseId);
		expect(finalRow.lease_id).not.toBe(ourLeaseId);
	});
});
