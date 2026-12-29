import type Database from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createCoreTestDb } from "../../__tests__/test-database";
import { updateRow } from "../../change-log";
import {
	CheckValidationError,
	createCheckBinding,
	deleteCheckBinding,
	updateCheckBinding,
} from "../check-bindings";
import {
	findActiveCheckByThreadId,
	findCheckById,
	findCheckByName,
	findCheckDeletedFlagById,
	listActiveChecks,
} from "../checks";
import { findThreadArchiveBlocker } from "../queries/find-thread-archive-blocker";
import { getCheckWithTaskById, listChecksWithTask } from "../queries/get-check-with-task";
import { findTaskWorkspaceBinding } from "../workspace-bindings";

const SITE_ID = "site-test";

describe("check bindings", () => {
	let db: Database;

	beforeEach(() => {
		db = createCoreTestDb();
	});

	/** Stand-in for the agent's cancelTask, which core cannot import. */
	function cancel(taskId: string, deleteBinding: () => void): void {
		deleteBinding();
		updateRow(db, "tasks", taskId, { status: "cancelled", lease_id: null }, SITE_ID);
	}

	afterEach(() => {
		db.close();
	});

	it("creates thread + event task + check row with defaults", () => {
		const { checkId, taskId, threadId } = createCheckBinding(db, SITE_ID, {
			name: "disk",
			command: "df -h",
			prompt: "Investigate disk pressure",
		});
		const check = findCheckById(db, checkId);
		expect(check).toMatchObject({
			name: "disk",
			command: "df -h",
			trigger_mode: "on_nonzero",
			interval_seconds: 300,
			timeout_seconds: 60,
			last_output_hash: null,
			last_run_at: null,
			task_id: taskId,
			thread_id: threadId,
		});
		const task = db
			.prepare("SELECT type, trigger_spec, system_prompt_addition FROM tasks WHERE id = ?")
			.get(taskId) as Record<string, unknown>;
		expect(task).toEqual({
			type: "event",
			trigger_spec: "check:disk",
			system_prompt_addition: "Investigate disk pressure",
		});
		const thread = db
			.prepare("SELECT interface, title FROM threads WHERE id = ?")
			.get(threadId) as Record<string, unknown>;
		expect(thread).toEqual({ interface: "check", title: "Check: disk" });
	});

	it("rejects bad names, empty commands, low intervals, bad timeouts and modes", () => {
		const bad: Array<Record<string, unknown>> = [
			{ name: "Bad Name", command: "true" },
			{ name: "", command: "true" },
			{ name: "ok", command: "   " },
			{ name: "ok", command: "true", interval_seconds: 30 },
			{ name: "ok", command: "true", interval_seconds: 90.5 },
			{ name: "ok", command: "true", timeout_seconds: 0 },
			{ name: "ok", command: "true", timeout_seconds: 601 },
			{ name: "ok", command: "true", trigger_mode: "on_full_moon" },
		];
		for (const input of bad) {
			expect(() =>
				createCheckBinding(db, SITE_ID, input as { name: unknown; command: unknown }),
			).toThrow(CheckValidationError);
		}
		expect(listActiveChecks(db)).toEqual([]);
	});

	it("rejects a duplicate live name and restores a deleted one in place", () => {
		const first = createCheckBinding(db, SITE_ID, { name: "disk", command: "df" });
		expect(() => createCheckBinding(db, SITE_ID, { name: "disk", command: "df" })).toThrow(
			"already exists",
		);
		expect(deleteCheckBinding(db, SITE_ID, first.checkId, cancel)).toBe(true);
		expect(findCheckDeletedFlagById(db, first.checkId)).toEqual({ deleted: 1 });
		const second = createCheckBinding(db, SITE_ID, { name: "disk", command: "df -i" });
		expect(second.checkId).toBe(first.checkId);
		expect(findCheckByName(db, "disk")?.command).toBe("df -i");
	});

	it("update resets the on_change cursor only when the probe changes", () => {
		const { checkId, taskId } = createCheckBinding(db, SITE_ID, {
			name: "page",
			command: "cat /tmp/x",
			trigger_mode: "on_change",
		});
		db.prepare("UPDATE checks SET last_output_hash = 'h1' WHERE id = ?").run(checkId);

		updateCheckBinding(db, SITE_ID, checkId, { interval_seconds: 120, description: "d" });
		expect(findCheckById(db, checkId)).toMatchObject({
			interval_seconds: 120,
			description: "d",
			last_output_hash: "h1",
		});

		updateCheckBinding(db, SITE_ID, checkId, { command: "cat /tmp/y", model_hint: "haiku" });
		expect(findCheckById(db, checkId)?.last_output_hash).toBeNull();
		const task = db.prepare("SELECT model_hint FROM tasks WHERE id = ?").get(taskId) as {
			model_hint: string;
		};
		expect(task.model_hint).toBe("haiku");

		expect(() => updateCheckBinding(db, SITE_ID, checkId, { no_history: "yes" })).toThrow(
			"no_history must be a boolean",
		);
		expect(updateCheckBinding(db, SITE_ID, "missing", { description: "x" })).toBe(false);
	});

	it("delete soft-deletes and cancels the task; missing id returns false", () => {
		const { checkId, taskId } = createCheckBinding(db, SITE_ID, { name: "disk", command: "df" });
		expect(deleteCheckBinding(db, SITE_ID, checkId, cancel)).toBe(true);
		expect(findCheckById(db, checkId)).toBeNull();
		const task = db.prepare("SELECT status FROM tasks WHERE id = ?").get(taskId) as {
			status: string;
		};
		expect(task.status).toBe("cancelled");
		expect(deleteCheckBinding(db, SITE_ID, checkId, cancel)).toBe(false);
	});

	it("thread finders, list-with-task, and archive blocker see live checks only", () => {
		const { checkId, threadId } = createCheckBinding(db, SITE_ID, {
			name: "disk",
			command: "df",
			no_history: true,
		});
		createCheckBinding(db, SITE_ID, { name: "alpha", command: "true" });
		expect(findActiveCheckByThreadId(db, threadId)).toMatchObject({ id: checkId, name: "disk" });
		expect(listChecksWithTask(db).map((r) => r.name)).toEqual(["alpha", "disk"]);
		const row = getCheckWithTaskById(db, checkId);
		expect(row?.no_history).toBe(1);
		expect(row).not.toHaveProperty("last_output_hash");
		expect(findThreadArchiveBlocker(db, threadId)).toEqual({ kind: "check", label: "disk" });

		deleteCheckBinding(db, SITE_ID, checkId, cancel);
		expect(findActiveCheckByThreadId(db, threadId)).toBeNull();
		expect(getCheckWithTaskById(db, checkId)).toBeNull();
	});

	it("binds a workspace on the event task and surfaces it on reads (#491)", () => {
		const { checkId, taskId } = createCheckBinding(db, SITE_ID, {
			name: "ws",
			command: "true",
			workspace: " bound@laptop ",
		});
		expect(findTaskWorkspaceBinding(db, taskId)).toEqual({ name: "bound", host: "laptop" });
		expect(getCheckWithTaskById(db, checkId)?.workspace).toBe("bound@laptop");
		expect(listChecksWithTask(db)[0]?.workspace).toBe("bound@laptop");

		updateCheckBinding(db, SITE_ID, checkId, { workspace: "other" });
		expect(findTaskWorkspaceBinding(db, taskId)).toEqual({ name: "other", host: null });
		updateCheckBinding(db, SITE_ID, checkId, { workspace: "" });
		expect(findTaskWorkspaceBinding(db, taskId)).toBeNull();
		expect(getCheckWithTaskById(db, checkId)?.workspace).toBeNull();

		updateCheckBinding(db, SITE_ID, checkId, { workspace: "again" });
		deleteCheckBinding(db, SITE_ID, checkId, cancel);
		expect(findTaskWorkspaceBinding(db, taskId)).toBeNull();
	});

	it("rejects malformed workspace references", () => {
		expect(() =>
			createCheckBinding(db, SITE_ID, { name: "bad", command: "true", workspace: "a b" }),
		).toThrow(CheckValidationError);
		expect(() =>
			createCheckBinding(db, SITE_ID, { name: "bad", command: "true", workspace: 7 }),
		).toThrow("workspace must be a string");
		const { checkId } = createCheckBinding(db, SITE_ID, { name: "ok", command: "true" });
		expect(() => updateCheckBinding(db, SITE_ID, checkId, { workspace: "x@" })).toThrow(
			"Invalid workspace",
		);
		expect(getCheckWithTaskById(db, checkId)?.workspace).toBeNull();
	});

	it("pauses and resumes through the synced paused column", () => {
		const { checkId } = createCheckBinding(db, SITE_ID, { name: "p", command: "true" });
		expect(findCheckById(db, checkId)?.paused).toBe(0);
		updateCheckBinding(db, SITE_ID, checkId, { paused: true });
		expect(getCheckWithTaskById(db, checkId)?.paused).toBe(1);
		updateCheckBinding(db, SITE_ID, checkId, { paused: false });
		expect(findCheckById(db, checkId)?.paused).toBe(0);
		expect(() => updateCheckBinding(db, SITE_ID, checkId, { paused: "yes" })).toThrow(
			"paused must be a boolean",
		);
		const created = createCheckBinding(db, SITE_ID, { name: "p2", command: "true", paused: true });
		expect(findCheckById(db, created.checkId)?.paused).toBe(1);
	});
});
