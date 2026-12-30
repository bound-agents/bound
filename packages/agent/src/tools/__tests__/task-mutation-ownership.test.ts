import Database from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { applySchema } from "@bound/core";
import { SYSTEM_TASK_OWNER } from "@bound/shared";
import type { ToolContext } from "../../types";
import { createCancelTool } from "../cancel";
import { createTaskTool } from "../task";

const OPERATOR = "user-operator";
const ALICE = "user-alice";
const BOB = "user-bob";
const NOW = "2026-01-01T00:00:00.000Z";

describe("task update and cancel ownership (#867)", () => {
	let db: Database;

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		for (const [thread, user] of [
			["t-operator", OPERATOR],
			["t-alice", ALICE],
			["t-bob", BOB],
			["t-system", SYSTEM_TASK_OWNER],
		]) {
			db.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, 'web', 'site', 0, ?, ?, ?, 0)",
				[thread, user, NOW, NOW, NOW],
			);
		}
	});

	afterEach(() => {
		db.close();
	});

	function addTask(
		id: string,
		owner: string | null,
		opts: { type?: string; payload?: string; threadId?: string } = {},
	): void {
		db.run(
			"INSERT INTO tasks (id, type, status, trigger_spec, payload, thread_id, owner_user_id, created_at, modified_at, deleted) VALUES (?, ?, 'pending', 'x', ?, ?, ?, ?, ?, 0)",
			[
				id,
				opts.type ?? "deferred",
				opts.payload ?? "sweep",
				opts.threadId ?? null,
				owner,
				NOW,
				NOW,
			],
		);
	}

	const row = (id: string) => db.query("SELECT * FROM tasks WHERE id = ?").get(id);
	const status = (id: string) => (row(id) as { status: string }).status;

	function ctx(threadId: string | undefined, extra: Partial<ToolContext> = {}): ToolContext {
		return {
			db,
			siteId: "site",
			eventBus: { on: () => {}, off: () => {}, emit: () => {}, once: () => {} },
			logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
			operatorUserId: OPERATOR,
			threadId,
			...extra,
		} as unknown as ToolContext;
	}

	const cancel = async (context: ToolContext, input: Record<string, unknown>) =>
		String(await createCancelTool(context).execute?.(input));
	const update = async (context: ToolContext, taskId: string) =>
		String(
			await createTaskTool(context).execute?.({
				action: "update",
				task_id: taskId,
				no_history: true,
			}),
		);

	it("update changes the caller's own task", async () => {
		addTask("alice-task", ALICE);
		expect(await update(ctx("t-alice"), "alice-task")).toStartWith("Updated task");
		expect(row("alice-task")).toMatchObject({ no_history: 1 });
	});

	it("update leaves another user's and system tasks untouched, as if missing", async () => {
		addTask("alice-task", ALICE);
		addTask("system-task", SYSTEM_TASK_OWNER);
		for (const id of ["alice-task", "system-task"]) {
			const before = row(id);
			expect(await update(ctx("t-bob"), id)).toBe(`Error: task '${id}' not found`);
			expect(row(id)).toEqual(before);
		}
		expect(await update(ctx("t-bob"), "missing")).toBe("Error: task 'missing' not found");
	});

	it("cancel by id cancels the caller's own task", async () => {
		addTask("alice-task", ALICE);
		expect(await cancel(ctx("t-alice"), { task_id: "alice-task" })).toBe(
			"Task cancelled: alice-task",
		);
		expect(status("alice-task")).toBe("cancelled");
	});

	it("cancel by id leaves another user's task untouched, as if missing", async () => {
		addTask("alice-task", ALICE);
		const before = row("alice-task");
		expect(await cancel(ctx("t-bob"), { task_id: "alice-task" })).toBe(
			"Error: Task not found: alice-task",
		);
		expect(row("alice-task")).toEqual(before);
		expect(await cancel(ctx("t-bob"), { task_id: "missing" })).toBe(
			"Error: Task not found: missing",
		);
	});

	it("does not reveal the type of an unauthorized task", async () => {
		addTask("hb", SYSTEM_TASK_OWNER, { type: "heartbeat" });
		expect(await cancel(ctx("t-bob"), { task_id: "hb" })).toBe("Error: Task not found: hb");
	});

	it("payload_match cancels only the caller's tasks", async () => {
		addTask("alice-task", ALICE);
		addTask("bob-task", BOB);
		addTask("system-task", SYSTEM_TASK_OWNER);
		const others = [row("alice-task"), row("system-task")];
		expect(await cancel(ctx("t-bob"), { payload_match: "sweep" })).toBe(
			"Cancelled 1 tasks matching payload: sweep",
		);
		expect(status("bob-task")).toBe("cancelled");
		expect([row("alice-task"), row("system-task")]).toEqual(others);
	});

	it("payload_match reports only other users' matches as no match", async () => {
		addTask("alice-task", ALICE);
		const before = row("alice-task");
		expect(await cancel(ctx("t-bob"), { payload_match: "sweep" })).toBe(
			"No tasks found matching payload: sweep",
		);
		expect(row("alice-task")).toEqual(before);
	});

	it("operator threads manage operator and system tasks but not another user's", async () => {
		addTask("op-task", OPERATOR);
		addTask("system-task", SYSTEM_TASK_OWNER);
		addTask("alice-task", ALICE);
		const before = row("alice-task");
		expect(await update(ctx("t-operator"), "system-task")).toStartWith("Updated task");
		expect(await cancel(ctx("t-operator"), { payload_match: "sweep" })).toBe(
			"Cancelled 2 tasks matching payload: sweep",
		);
		expect(row("alice-task")).toEqual(before);
	});

	it("system delivery threads manage system and operator tasks", async () => {
		addTask("op-task", OPERATOR);
		addTask("system-task", SYSTEM_TASK_OWNER);
		expect(await cancel(ctx("t-system"), { payload_match: "sweep" })).toBe(
			"Cancelled 2 tasks matching payload: sweep",
		);
	});

	it("a system-owned task run is system-acting even without a known operator", async () => {
		addTask("running", SYSTEM_TASK_OWNER, { payload: "runner" });
		addTask("system-task", SYSTEM_TASK_OWNER);
		const context = ctx("t-operator", { taskId: "running", operatorUserId: undefined });
		expect(await cancel(context, { task_id: "system-task" })).toBe("Task cancelled: system-task");
	});

	it("a user's scheduled run manages that user's other tasks", async () => {
		addTask("running", ALICE, { payload: "runner" });
		addTask("child", ALICE);
		expect(await cancel(ctx("t-alice", { taskId: "running" }), { task_id: "child" })).toBe(
			"Task cancelled: child",
		);
	});

	it("ownerless legacy tasks are managed only by operator and system callers", async () => {
		// The thread a legacy row ran in records the host, not who scheduled it.
		addTask("legacy", null, { threadId: "t-alice" });
		const before = row("legacy");
		expect(await cancel(ctx("t-alice"), { task_id: "legacy" })).toBe(
			"Error: Task not found: legacy",
		);
		expect(row("legacy")).toEqual(before);
		expect(await cancel(ctx("t-operator"), { task_id: "legacy" })).toBe("Task cancelled: legacy");
	});

	it("refuses a soft-deleted caller thread", async () => {
		addTask("alice-task", ALICE);
		const before = row("alice-task");
		db.run("UPDATE threads SET deleted = 1 WHERE id = 't-alice'");
		expect(await cancel(ctx("t-alice"), { task_id: "alice-task" })).toBe(
			"Error: Task not found: alice-task",
		);
		expect(await update(ctx("t-alice"), "alice-task")).toBe("Error: task 'alice-task' not found");
		expect(row("alice-task")).toEqual(before);
	});

	it("payload_match does not count another user's bound task as skipped", async () => {
		addTask("bob-task", BOB);
		addTask("bound-task", SYSTEM_TASK_OWNER, { type: "event" });
		db.run(
			"INSERT INTO webhooks (id, name, secret, signature_format, task_id, thread_id, created_at, modified_at, deleted) VALUES ('wh', 'hook', 'shh', 'raw', 'bound-task', 't-system', ?, ?, 0)",
			[NOW, NOW],
		);
		const before = row("bound-task");
		expect(await cancel(ctx("t-bob"), { payload_match: "sweep" })).toBe(
			"Cancelled 1 tasks matching payload: sweep",
		);
		expect(row("bound-task")).toEqual(before);
	});

	it("refuses a caller with no live thread", async () => {
		addTask("alice-task", ALICE);
		const before = row("alice-task");
		expect(await cancel(ctx(undefined), { task_id: "alice-task" })).toBe(
			"Error: Task not found: alice-task",
		);
		expect(await update(ctx("gone"), "alice-task")).toBe("Error: task 'alice-task' not found");
		expect(row("alice-task")).toEqual(before);
	});

	const schedule = async (context: ToolContext, after: string) =>
		String(
			await createTaskTool(context).execute?.({
				action: "schedule",
				task_description: "follow up",
				delay: "1h",
				after,
			}),
		).trim();
	const taskCount = () => (db.query("SELECT COUNT(*) AS n FROM tasks").get() as { n: number }).n;

	it("schedule treats another user's task in after as missing (#889)", async () => {
		addTask("alice-task", ALICE);
		addTask("bob-task", BOB);
		const before = taskCount();
		expect(await schedule(ctx("t-bob"), "alice-task")).toBe("Error: task 'alice-task' not found");
		expect(await schedule(ctx("t-bob"), "missing")).toBe("Error: task 'missing' not found");
		expect(taskCount()).toBe(before);
		const own = await schedule(ctx("t-bob"), "bob-task");
		expect(row(own)).toMatchObject({
			owner_user_id: BOB,
			depends_on: JSON.stringify(["bob-task"]),
		});
	});

	it("operator and system callers schedule after operator, system and legacy tasks (#889)", async () => {
		addTask("op-task", OPERATOR);
		addTask("system-task", SYSTEM_TASK_OWNER);
		addTask("legacy", null);
		addTask("alice-task", ALICE);
		for (const caller of ["t-operator", "t-system"]) {
			for (const dep of ["op-task", "system-task", "legacy"]) {
				const id = await schedule(ctx(caller), dep);
				expect(row(id)).toMatchObject({ depends_on: JSON.stringify([dep]) });
			}
			expect(await schedule(ctx(caller), "alice-task")).toBe("Error: task 'alice-task' not found");
		}
	});
});
