import Database from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { advertiseWorkspaceSession, applySchema, findTaskWorkspaceBinding } from "@bound/core";
import type { ToolContext } from "../../types";
import { createTaskTool } from "../task";

const OWNER = "user-owner";
const OTHER = "user-other";

function insertThread(db: Database.Database, id: string, userId: string, deleted = 0): void {
	const now = new Date().toISOString();
	db.run(
		"INSERT INTO threads (id, user_id, interface, host_origin, color, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, 'web', 'test-site', 0, ?, ?, ?, ?)",
		[id, userId, now, now, now, deleted],
	);
}

function getExecute(tool: ReturnType<typeof createTaskTool>) {
	const execute = tool.execute;
	if (!execute) throw new Error("Tool execute is required");
	return execute;
}

describe("Native Task Tool", () => {
	let db: Database.Database;
	const siteId = "test-site";
	let toolContext: ToolContext;

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		insertThread(db, "caller-thread", OWNER);

		toolContext = {
			db,
			siteId,
			threadId: "caller-thread",
			eventBus: {
				on: () => {},
				off: () => {},
				emit: () => {},
				once: () => {},
			} as any,
			logger: {
				debug: () => {},
				info: () => {},
				warn: () => {},
				error: () => {},
			},
		};
	});

	afterEach(() => {
		db.close();
	});

	describe("action=schedule", () => {
		it("should accept cron expression with comma and spaces preserving full string", async () => {
			const tool = createTaskTool(toolContext);
			const result = await getExecute(tool)({
				action: "schedule",
				task_description: "Test cron task",
				cron: "0,30 * * * *",
			});

			expect(typeof result).toBe("string");
			expect(result).not.toMatch(/Error/);

			// Verify task was created with correct cron expression
			const taskId = result.trim();
			const task = db.prepare("SELECT * FROM tasks WHERE id = ?").get(taskId) as any;
			expect(task).not.toBeNull();
			expect(task.id).toBe(taskId);

			const triggerSpec = JSON.parse(task.trigger_spec);
			expect(triggerSpec.type).toBe("cron");
			expect(triggerSpec.expression).toBe("0,30 * * * *");
		});

		it("should reject cron expression with only 3 fields", async () => {
			const tool = createTaskTool(toolContext);
			const result = await getExecute(tool)({
				action: "schedule",
				task_description: "Test cron task",
				cron: "0 * *",
			});

			expect(typeof result).toBe("string");
			expect(result).toMatch(/Error/);
			expect(result).toMatch(/5 fields/i);
		});

		it("should return descriptive error when no trigger params provided", async () => {
			const tool = createTaskTool(toolContext);
			const result = await getExecute(tool)({
				action: "schedule",
				task_description: "Test cron task",
			});

			expect(typeof result).toBe("string");
			expect(result).toMatch(/Error/);
			expect(result).toMatch(/must specify/i);
		});

		it("should accept delay format and compute next_run_at", async () => {
			const tool = createTaskTool(toolContext);
			const result = await getExecute(tool)({
				action: "schedule",
				task_description: "Test delay task",
				delay: "5m",
			});

			expect(typeof result).toBe("string");
			expect(result).not.toMatch(/Error/);

			const taskId = result.trim();
			const task = db.prepare("SELECT * FROM tasks WHERE id = ?").get(taskId) as any;
			expect(task).not.toBeNull();

			const triggerSpec = JSON.parse(task.trigger_spec);
			expect(triggerSpec.type).toBe("deferred");
			expect(triggerSpec.at).toBeDefined();

			// Verify next_run_at is about 5 minutes from now
			const nextRun = new Date(triggerSpec.at);
			const expectedTime = new Date(Date.now() + 5 * 60 * 1000);
			const diff = Math.abs(nextRun.getTime() - expectedTime.getTime());
			expect(diff).toBeLessThan(2000); // within 2 seconds
		});

		it("should accept on_event trigger", async () => {
			const tool = createTaskTool(toolContext);
			const result = await getExecute(tool)({
				action: "schedule",
				task_description: "Test event task",
				on_event: "file:changed",
			});

			expect(typeof result).toBe("string");
			expect(result).not.toMatch(/Error/);

			const taskId = result.trim();
			const task = db.prepare("SELECT * FROM tasks WHERE id = ?").get(taskId) as any;
			expect(task).not.toBeNull();

			// #343: the raw key, which Scheduler.onEvent matches directly.
			expect(task.trigger_spec).toBe("file:changed");
		});

		it("should use threadId from context when thread_id param not provided", async () => {
			insertThread(db, "test-thread-123", OWNER);
			const contextWithThreadId = {
				...toolContext,
				threadId: "test-thread-123",
			};
			const tool = createTaskTool(contextWithThreadId);
			const result = await getExecute(tool)({
				action: "schedule",
				task_description: "Test task",
				cron: "0 * * * *",
			});

			const taskId = result.trim();
			const task = db.prepare("SELECT * FROM tasks WHERE id = ?").get(taskId) as any;
			expect(task.origin_thread_id).toBe("test-thread-123");
		});

		it("should use explicit thread_id param when provided", async () => {
			insertThread(db, "explicit-thread-456", OWNER);
			const tool = createTaskTool(toolContext);
			const result = await getExecute(tool)({
				action: "schedule",
				task_description: "Test task",
				cron: "0 * * * *",
				thread_id: "explicit-thread-456",
			});

			const [taskId] = result.trim().split("\n");
			const task = db.prepare("SELECT * FROM tasks WHERE id = ?").get(taskId) as any;
			expect(task.origin_thread_id).toBe("explicit-thread-456");
			expect(task.owner_user_id).toBe(OWNER);
			// The firing still runs in its own execution thread.
			expect(task.thread_id).toBeNull();
		});

		it("warns that an explicit thread_id is the origin, not the execution thread", async () => {
			insertThread(db, "explicit-thread-789", OWNER);
			const result = await getExecute(createTaskTool(toolContext))({
				action: "schedule",
				task_description: "Test task",
				delay: "now",
				thread_id: "explicit-thread-789",
			});
			const lines = result.trim().split("\n");
			expect(lines[0]).not.toMatch(/Error/);
			expect(lines[1]).toMatch(/^Note: /);
			expect(lines[1]).toContain("explicit-thread-789");
			expect(lines[1]).toMatch(/own new thread/);
			expect(lines[1]).toMatch(/notify/);
		});

		it("does not warn when thread_id is omitted or names the calling thread", async () => {
			const omitted = await getExecute(createTaskTool(toolContext))({
				action: "schedule",
				task_description: "x",
				delay: "5m",
			});
			expect(omitted.trim().split("\n")).toHaveLength(1);
			const self = await getExecute(createTaskTool(toolContext))({
				action: "schedule",
				task_description: "x",
				delay: "5m",
				thread_id: "caller-thread",
			});
			expect(self.trim().split("\n")).toHaveLength(1);
		});

		describe("ownership provenance", () => {
			const countTasks = () =>
				(db.prepare("SELECT COUNT(*) AS n FROM tasks").get() as { n: number }).n;

			it("stores the calling thread's owner as owner_user_id", async () => {
				const result = await getExecute(createTaskTool(toolContext))({
					action: "schedule",
					task_description: "owned",
					delay: "5m",
				});
				const task = db.prepare("SELECT * FROM tasks WHERE id = ?").get(result.trim()) as any;
				expect(task.owner_user_id).toBe(OWNER);
				expect(task.origin_thread_id).toBe("caller-thread");
			});

			it("rejects an explicit thread_id owned by a different user", async () => {
				insertThread(db, "foreign-thread", OTHER);
				const result = await getExecute(createTaskTool(toolContext))({
					action: "schedule",
					task_description: "borrow identity",
					delay: "5m",
					thread_id: "foreign-thread",
				});
				expect(result).toMatch(/^Error: .*owned by a different user/);
				expect(countTasks()).toBe(0);
			});

			it("rejects an explicit thread_id that is deleted or missing", async () => {
				insertThread(db, "dead-thread", OWNER, 1);
				for (const thread_id of ["dead-thread", "no-such-thread"]) {
					const result = await getExecute(createTaskTool(toolContext))({
						action: "schedule",
						task_description: "x",
						delay: "5m",
						thread_id,
					});
					expect(result).toMatch(/^Error: .*not found or is deleted/);
				}
				expect(countTasks()).toBe(0);
			});

			it("fails closed without a live calling thread", async () => {
				const noThread = await getExecute(createTaskTool({ ...toolContext, threadId: undefined }))({
					action: "schedule",
					task_description: "x",
					delay: "5m",
				});
				expect(noThread).toMatch(/^Error: cannot schedule a task without a calling thread/);
				insertThread(db, "deleted-caller", OWNER, 1);
				const deleted = await getExecute(
					createTaskTool({ ...toolContext, threadId: "deleted-caller" }),
				)({ action: "schedule", task_description: "x", delay: "5m" });
				expect(deleted).toMatch(/^Error: calling thread 'deleted-caller' not found or is deleted/);
				expect(countTasks()).toBe(0);
			});
		});

		it("should accept optional payload parameter", async () => {
			const tool = createTaskTool(toolContext);
			const payloadJson = JSON.stringify({ key: "value" });
			const result = await getExecute(tool)({
				action: "schedule",
				task_description: "Test task",
				cron: "0 * * * *",
				payload: payloadJson,
			});

			const taskId = result.trim();
			const task = db.prepare("SELECT * FROM tasks WHERE id = ?").get(taskId) as any;
			expect(task.payload).toBe(payloadJson);
		});

		it("should accept model_hint parameter", async () => {
			const tool = createTaskTool(toolContext);
			const result = await getExecute(tool)({
				action: "schedule",
				task_description: "Test task",
				cron: "0 * * * *",
				model_hint: "opus",
			});

			const taskId = result.trim();
			const task = db.prepare("SELECT * FROM tasks WHERE id = ?").get(taskId) as any;
			expect(task.model_hint).toBe("opus");
		});

		it("should set no_history flag when provided", async () => {
			const tool = createTaskTool(toolContext);
			const result = await getExecute(tool)({
				action: "schedule",
				task_description: "Test task",
				cron: "0 * * * *",
				no_history: true,
			});

			const taskId = result.trim();
			const task = db.prepare("SELECT * FROM tasks WHERE id = ?").get(taskId) as any;
			expect(task.no_history).toBe(1);
		});

		it("should persist allow_fallback when provided and default it to 0", async () => {
			const tool = createTaskTool(toolContext);
			const optedIn = await getExecute(tool)({
				action: "schedule",
				task_description: "Test task",
				cron: "0 * * * *",
				allow_fallback: true,
			});
			const optedOut = await getExecute(tool)({
				action: "schedule",
				task_description: "Test task",
				cron: "0 * * * *",
			});

			const inRow = db
				.prepare("SELECT allow_fallback FROM tasks WHERE id = ?")
				.get(optedIn.trim()) as any;
			const outRow = db
				.prepare("SELECT allow_fallback FROM tasks WHERE id = ?")
				.get(optedOut.trim()) as any;
			expect(inRow.allow_fallback).toBe(1);
			expect(outRow.allow_fallback).toBe(0);

			const log = db
				.prepare("SELECT row_data FROM change_log WHERE table_name = 'tasks' AND row_id = ?")
				.get(optedIn.trim()) as { row_data: string } | null;
			expect(JSON.parse(log?.row_data ?? "{}").allow_fallback).toBe(1);
		});

		it("should accept alert_threshold parameter", async () => {
			const tool = createTaskTool(toolContext);
			const result = await getExecute(tool)({
				action: "schedule",
				task_description: "Test task",
				cron: "0 * * * *",
				alert_threshold: 5,
			});

			const taskId = result.trim();
			const task = db.prepare("SELECT * FROM tasks WHERE id = ?").get(taskId) as any;
			expect(task.alert_threshold).toBe(5);
		});

		it("should fold task_description into payload when payload is omitted (#64)", async () => {
			const tool = createTaskTool(toolContext);
			const result = await getExecute(tool)({
				action: "schedule",
				task_description: "Draft the RFC for state-aware backfill",
				delay: "5m",
			});

			expect(typeof result).toBe("string");
			expect(result).not.toMatch(/Error/);

			const taskId = result.trim();
			const task = db.prepare("SELECT * FROM tasks WHERE id = ?").get(taskId) as any;
			expect(task).not.toBeNull();
			expect(task.payload).toBe("Draft the RFC for state-aware backfill");
		});

		it("should prefer an explicit payload over task_description (#64)", async () => {
			const tool = createTaskTool(toolContext);
			const result = await getExecute(tool)({
				action: "schedule",
				task_description: "human-readable summary",
				payload: '{"instructions":"actual instructions"}',
				delay: "5m",
			});

			const taskId = result.trim();
			const task = db.prepare("SELECT * FROM tasks WHERE id = ?").get(taskId) as any;
			expect(task.payload).toBe('{"instructions":"actual instructions"}');
		});

		it("should fold task_description into payload when payload is an empty string (#64)", async () => {
			// Regression: models passing payload:"" (e.g. as a workaround for a
			// null-rejecting optional param) defeated the `??` fold, since "" is not
			// nullish. The task then woke with an empty payload and exited.
			const tool = createTaskTool(toolContext);
			const result = await getExecute(tool)({
				action: "schedule",
				task_description: "Answer the passenger's bread question in full",
				payload: "",
				delay: "5m",
			});

			expect(result).not.toMatch(/Error/);
			const taskId = result.trim();
			const task = db.prepare("SELECT * FROM tasks WHERE id = ?").get(taskId) as any;
			expect(task.payload).toBe("Answer the passenger's bread question in full");
		});

		it("should treat a whitespace-only payload as absent and store null when no task_description (#64)", async () => {
			const tool = createTaskTool(toolContext);
			const result = await getExecute(tool)({
				action: "schedule",
				payload: "   ",
				delay: "5m",
			});

			expect(result).not.toMatch(/Error/);
			const taskId = result.trim();
			const task = db.prepare("SELECT * FROM tasks WHERE id = ?").get(taskId) as any;
			expect(task.payload).toBeNull();
		});

		it("should accept a sub-minute delay in seconds and compute next_run_at", async () => {
			const tool = createTaskTool(toolContext);
			const result = await getExecute(tool)({
				action: "schedule",
				task_description: "Test seconds delay",
				delay: "5s",
			});

			expect(typeof result).toBe("string");
			expect(result).not.toMatch(/Error/);

			const taskId = result.trim();
			const task = db.prepare("SELECT * FROM tasks WHERE id = ?").get(taskId) as any;
			expect(task).not.toBeNull();

			const triggerSpec = JSON.parse(task.trigger_spec);
			expect(triggerSpec.type).toBe("deferred");

			const nextRun = new Date(triggerSpec.at);
			const expectedTime = new Date(Date.now() + 5 * 1000);
			const diff = Math.abs(nextRun.getTime() - expectedTime.getTime());
			expect(diff).toBeLessThan(2000); // within 2 seconds
		});

		it("should dispatch immediately when delay is 'now' (#181)", async () => {
			const tool = createTaskTool(toolContext);
			const result = await getExecute(tool)({
				action: "schedule",
				task_description: "Test immediate dispatch",
				delay: "now",
			});

			expect(typeof result).toBe("string");
			expect(result).not.toMatch(/Error/);

			const taskId = result.trim();
			const task = db.prepare("SELECT * FROM tasks WHERE id = ?").get(taskId) as any;
			expect(task).not.toBeNull();

			const triggerSpec = JSON.parse(task.trigger_spec);
			expect(triggerSpec.type).toBe("deferred");

			// next_run_at is at-or-before now, so the next scheduler poll picks it up.
			expect(task.next_run_at).not.toBeNull();
			const nextRun = new Date(task.next_run_at).getTime();
			expect(nextRun).toBeLessThanOrEqual(Date.now() + 1000);
			expect(nextRun).toBeGreaterThan(Date.now() - 5000);
		});

		it("should also accept '0' and 'immediate' as immediate dispatch (#181)", async () => {
			const tool = createTaskTool(toolContext);
			for (const delay of ["0", "immediate"]) {
				const result = await getExecute(tool)({
					action: "schedule",
					task_description: `Test immediate via ${delay}`,
					delay,
				});
				expect(result).not.toMatch(/Error/);
				const task = db.prepare("SELECT * FROM tasks WHERE id = ?").get(result.trim()) as any;
				expect(JSON.parse(task.trigger_spec).type).toBe("deferred");
				expect(new Date(task.next_run_at).getTime()).toBeLessThanOrEqual(Date.now() + 1000);
			}
		});

		it("should list valid units when the delay format is unparseable", async () => {
			const tool = createTaskTool(toolContext);
			const result = await getExecute(tool)({
				action: "schedule",
				task_description: "Test bad delay",
				delay: "soon",
			});

			expect(result).toMatch(/Error/);
			expect(result).toMatch(/s, m, h, or d/);
		});
	});

	describe("action=schedule workspace (#342)", () => {
		it("binds the task to a headless workspace and warns when nothing serves it (#749)", async () => {
			const tool = createTaskTool(toolContext);
			const result = await getExecute(tool)({
				action: "schedule",
				task_description: "run the tests",
				delay: "now",
				workspace: "bound@MSI",
			});
			const [taskId, note] = result.split("\n");
			expect(taskId).not.toMatch(/Error/);
			expect(findTaskWorkspaceBinding(db, taskId ?? "")).toEqual({ name: "bound", host: "MSI" });
			expect(note).toContain("no live satellite serves workspace 'bound@MSI'");
		});

		it("reports the serving satellite when a workspace session is advertised (#749)", async () => {
			advertiseWorkspaceSession(db, {
				siteId,
				connectionId: "conn-1",
				name: "bound",
				hostName: "MSI",
				clientTools: "[]",
			});
			const tool = createTaskTool(toolContext);
			const result = await getExecute(tool)({
				action: "schedule",
				task_description: "run the tests",
				delay: "now",
				workspace: "bound",
			});
			const [taskId, note] = result.split("\n");
			expect(findTaskWorkspaceBinding(db, taskId ?? "")).toEqual({ name: "bound", host: null });
			expect(note).toBe("Workspace 'bound' is served by bound@MSI.");
		});

		it("ignores an advertisement from a stale remote host (#749)", async () => {
			const stale = new Date(Date.now() - 60 * 60 * 1000).toISOString();
			db.run(
				"INSERT INTO hosts (site_id, host_name, online_at, modified_at, deleted, work_spool_capable, credentials_capable) VALUES ('peer', 'MSI', ?, ?, 0, 1, 0)",
				[stale, stale],
			);
			advertiseWorkspaceSession(db, {
				siteId: "peer",
				connectionId: "conn-1",
				name: "bound",
				hostName: "MSI",
				clientTools: "[]",
			});
			const result = await getExecute(createTaskTool(toolContext))({
				action: "schedule",
				task_description: "run the tests",
				delay: "now",
				workspace: "bound@MSI",
			});
			expect(result).toContain("no live satellite serves workspace 'bound@MSI'");
		});

		it("rejects a malformed workspace and creates no task", async () => {
			const tool = createTaskTool(toolContext);
			const result = await getExecute(tool)({
				action: "schedule",
				task_description: "x",
				delay: "now",
				workspace: "not valid",
			});
			expect(result).toMatch(/^Error: invalid workspace/);
			const count = db.prepare("SELECT COUNT(*) AS n FROM tasks").get() as { n: number };
			expect(count.n).toBe(0);
		});
	});

	describe("action=update", () => {
		// Helper: schedule a task and return its id.
		async function scheduleTask(
			tool: ReturnType<typeof createTaskTool>,
			extra: Record<string, unknown> = {},
		): Promise<string> {
			const result = await getExecute(tool)({
				action: "schedule",
				task_description: "Seed task",
				cron: "0 * * * *",
				...extra,
			});
			expect(result).not.toMatch(/Error/);
			return result.trim();
		}

		it("should toggle no_history on an existing task (#100)", async () => {
			const tool = createTaskTool(toolContext);
			const taskId = await scheduleTask(tool, { no_history: false });

			let task = db.prepare("SELECT * FROM tasks WHERE id = ?").get(taskId) as any;
			expect(task.no_history).toBe(0);

			const result = await getExecute(tool)({
				action: "update",
				task_id: taskId,
				no_history: true,
			});
			expect(result).toMatch(/Updated task/);
			expect(result).toMatch(/no_history/);

			task = db.prepare("SELECT * FROM tasks WHERE id = ?").get(taskId) as any;
			expect(task.no_history).toBe(1);
		});

		it("should toggle allow_fallback on and off via update", async () => {
			const tool = createTaskTool(toolContext);
			const taskId = await scheduleTask(tool);

			const on = await getExecute(tool)({
				action: "update",
				task_id: taskId,
				allow_fallback: true,
			});
			expect(on).toMatch(/Updated task/);
			expect(on).toMatch(/allow_fallback/);
			let task = db.prepare("SELECT allow_fallback FROM tasks WHERE id = ?").get(taskId) as any;
			expect(task.allow_fallback).toBe(1);

			await getExecute(tool)({ action: "update", task_id: taskId, allow_fallback: false });
			task = db.prepare("SELECT allow_fallback FROM tasks WHERE id = ?").get(taskId) as any;
			expect(task.allow_fallback).toBe(0);
		});

		it("should re-enable history (no_history=false) on update", async () => {
			const tool = createTaskTool(toolContext);
			const taskId = await scheduleTask(tool, { no_history: true });

			await getExecute(tool)({ action: "update", task_id: taskId, no_history: false });

			const task = db.prepare("SELECT * FROM tasks WHERE id = ?").get(taskId) as any;
			expect(task.no_history).toBe(0);
		});

		it("should update model_hint and clear it with an empty string", async () => {
			const tool = createTaskTool(toolContext);
			const taskId = await scheduleTask(tool, { model_hint: "opus" });

			await getExecute(tool)({ action: "update", task_id: taskId, model_hint: "haiku" });
			let task = db.prepare("SELECT * FROM tasks WHERE id = ?").get(taskId) as any;
			expect(task.model_hint).toBe("haiku");

			await getExecute(tool)({ action: "update", task_id: taskId, model_hint: "" });
			task = db.prepare("SELECT * FROM tasks WHERE id = ?").get(taskId) as any;
			expect(task.model_hint).toBeNull();
		});

		it("should update alert_threshold", async () => {
			const tool = createTaskTool(toolContext);
			const taskId = await scheduleTask(tool);

			await getExecute(tool)({ action: "update", task_id: taskId, alert_threshold: 7 });
			const task = db.prepare("SELECT * FROM tasks WHERE id = ?").get(taskId) as any;
			expect(task.alert_threshold).toBe(7);
		});

		it("should reject alert_threshold <= 0", async () => {
			const tool = createTaskTool(toolContext);
			const taskId = await scheduleTask(tool);

			const result = await getExecute(tool)({
				action: "update",
				task_id: taskId,
				alert_threshold: 0,
			});
			expect(result).toMatch(/Error/);
			expect(result).toMatch(/greater than 0/i);
		});

		it("should leave omitted fields unchanged", async () => {
			const tool = createTaskTool(toolContext);
			const taskId = await scheduleTask(tool, { model_hint: "opus", alert_threshold: 4 });

			await getExecute(tool)({ action: "update", task_id: taskId, no_history: true });

			const task = db.prepare("SELECT * FROM tasks WHERE id = ?").get(taskId) as any;
			expect(task.no_history).toBe(1);
			expect(task.model_hint).toBe("opus"); // untouched
			expect(task.alert_threshold).toBe(4); // untouched
		});

		it("should error when task_id is missing", async () => {
			const tool = createTaskTool(toolContext);
			const result = await getExecute(tool)({ action: "update", no_history: true });
			expect(result).toMatch(/Error/);
			expect(result).toMatch(/task_id/);
		});

		it("should error when the task does not exist", async () => {
			const tool = createTaskTool(toolContext);
			const result = await getExecute(tool)({
				action: "update",
				task_id: "nonexistent-id",
				no_history: true,
			});
			expect(result).toMatch(/Error/);
			expect(result).toMatch(/not found/i);
		});

		it("should error when no mutable fields are provided", async () => {
			const tool = createTaskTool(toolContext);
			const taskId = await scheduleTask(tool);

			const result = await getExecute(tool)({ action: "update", task_id: taskId });
			expect(result).toMatch(/Error/);
			expect(result).toMatch(/at least one/i);
		});

		it("should refuse a task modifying itself (ctx.taskId === task_id)", async () => {
			// A task's own agent loop must not be able to rewrite its own config.
			// This closes the class of incident where a webhook/event task cleared
			// its own model_hint mid-run (silently upgrading cost). See
			// bound_issue:task-self-clears-own-model_hint-via-task-update-20260601.
			const taskId = await scheduleTask(createTaskTool(toolContext), { model_hint: "opus" });

			// Build a context whose running task IS the task being updated.
			const selfContext: ToolContext = { ...toolContext, taskId };
			const selfTool = createTaskTool(selfContext);

			const result = await getExecute(selfTool)({
				action: "update",
				task_id: taskId,
				model_hint: "",
			});

			expect(result).toMatch(/Error/);
			expect(result).toMatch(/itself|own/i);

			// The hint must be untouched.
			const task = db.prepare("SELECT * FROM tasks WHERE id = ?").get(taskId) as any;
			expect(task.model_hint).toBe("opus");
		});

		it("should still allow updating a different task when running inside a task loop", async () => {
			const runningTaskId = await scheduleTask(createTaskTool(toolContext));
			const otherTaskId = await scheduleTask(createTaskTool(toolContext), { model_hint: "opus" });

			const selfContext: ToolContext = { ...toolContext, taskId: runningTaskId };
			const selfTool = createTaskTool(selfContext);

			const result = await getExecute(selfTool)({
				action: "update",
				task_id: otherTaskId,
				model_hint: "haiku",
			});

			expect(result).toMatch(/Updated task/);
			const task = db.prepare("SELECT * FROM tasks WHERE id = ?").get(otherTaskId) as any;
			expect(task.model_hint).toBe("haiku");
		});
	});
});
