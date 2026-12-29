/**
 * #1053: the agent's `connector detach` cancels the handle's task through
 * `cancelTask`, in one commit with the handle delete, and a task that detaches
 * its own handle still finishes its turn.
 */
import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, setSystemTime } from "bun:test";
import { randomUUID } from "node:crypto";
import {
	applyMetricsSchema,
	applySchema,
	createDatabase,
	insertRow,
	setChangelogEventBus,
	updateRowIf,
} from "@bound/core";
import { createConnectorTool, type PlatformMcpRegistry } from "@bound/platforms";
import type { ChangeLogEntry } from "@bound/shared";
import { applyLWWReducer } from "@bound/sync";
import { cancelTask, reassertCancels, registerTaskRunAborter } from "../task-cancel";

const T0 = Date.parse("2026-12-29T12:00:00.000Z");
const siteA = "site-a-runs";
const siteB = "site-b-detaches";
const registry = {
	getClient: () => undefined,
	stopSubscription: () => {},
} as unknown as PlatformMcpRegistry;

function at(offsetMs: number): void {
	setSystemTime(new Date(T0 + offsetMs));
}

function makeDb(): Database {
	const db = createDatabase(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	return db;
}

/** A connector handle with a running event task bound to thread `thread-h`. */
function seedRunningHandle(db: Database, lease: string): { handleId: string; taskId: string } {
	const now = new Date().toISOString();
	const handleId = `h-${randomUUID()}`;
	const taskId = randomUUID();
	insertRow(
		db,
		"tasks",
		{
			id: taskId,
			type: "event",
			status: "running",
			trigger_spec: `connector:event:${handleId}`,
			payload: JSON.stringify({ handle_id: handleId, server_name: "discord" }),
			created_at: now,
			created_by: "system",
			owner_user_id: "system",
			thread_id: "thread-h",
			claimed_by: siteA,
			claimed_at: now,
			lease_id: lease,
			next_run_at: null,
			run_count: 0,
			no_history: 0,
			inject_mode: "results",
			require_success: 0,
			alert_threshold: 5,
			consecutive_failures: 0,
			event_depth: 0,
			no_quiescence: 0,
			allow_fallback: 0,
			heartbeat_at: now,
			modified_at: now,
			deleted: 0,
		} as never,
		siteA,
	);
	insertRow(
		db,
		"connector_handles",
		{
			id: handleId,
			server_name: "discord",
			event_name: "message.received",
			event_args: "{}",
			delivery_mode: "push",
			cursor: null,
			task_id: taskId,
			created_at: now,
			deleted: 0,
			modified_at: now,
		},
		siteA,
	);
	return { handleId, taskId };
}

function detachTool(db: Database, siteId: string, threadId?: string) {
	return createConnectorTool({
		registry,
		db,
		siteId,
		...(threadId
			? {
					caller: {
						threadId,
						resolveActing: () => ({ userId: "system", identities: new Set(["system"]) }),
					},
				}
			: {}),
		cancelTask: (taskId, { along, ownRun }) =>
			cancelTask(db, taskId, siteId, { deleteTask: true, along, afterRunHere: ownRun }),
	});
}

function task(db: Database, id: string) {
	return db.query("SELECT status, deleted, lease_id FROM tasks WHERE id = ?").get(id) as {
		status: string;
		deleted: number;
		lease_id: string | null;
	};
}

function handleDeleted(db: Database, id: string): number {
	return (
		db.query("SELECT deleted FROM connector_handles WHERE id = ?").get(id) as {
			deleted: number;
		}
	).deleted;
}

describe("#1053: connector detach cancels its task", () => {
	let dbA: Database;
	let dbB: Database;
	const cursors = new Map<string, string>();
	const unregister: Array<() => void> = [];

	function ship(from: Database, fromSite: string, to: Database): void {
		const entries = from
			.query("SELECT * FROM change_log WHERE site_id = ? AND hlc > ? ORDER BY hlc ASC")
			.all(fromSite, cursors.get(fromSite) ?? "") as ChangeLogEntry[];
		for (const entry of entries) applyLWWReducer(to, entry);
		const last = entries.at(-1);
		if (last) cursors.set(fromSite, last.hlc);
	}

	beforeEach(() => {
		setChangelogEventBus(null);
		at(0);
		dbA = makeDb();
		dbB = makeDb();
		cursors.clear();
	});

	afterEach(() => {
		for (const stop of unregister.splice(0)) stop();
		setSystemTime();
		dbA.close();
		dbB.close();
	});

	it("cancels and deletes a task running on another host, and keeps it deleted", async () => {
		const lease = randomUUID();
		const { handleId, taskId } = seedRunningHandle(dbA, lease);
		ship(dbA, siteA, dbB);

		at(1_000);
		const reply = await detachTool(dbB, siteB).execute?.({ action: "detach", handle_id: handleId });
		expect(reply).toStartWith("Detached:");
		expect(task(dbB, taskId)).toEqual({ status: "cancelled", deleted: 1, lease_id: null });

		// The run on A completes before the cancel reaches it; its clock is later.
		at(2_000);
		updateRowIf(
			dbA,
			"tasks",
			taskId,
			{ status: "running", lease_id: lease, deleted: 0 },
			{ status: "pending", claimed_by: null, claimed_at: null, lease_id: null },
			siteA,
		);
		ship(dbA, siteA, dbB);
		ship(dbB, siteB, dbA);
		expect(task(dbB, taskId).deleted).toBe(0);

		at(3_000);
		expect(reassertCancels(dbB, siteB)).toBe(1);
		ship(dbB, siteB, dbA);
		expect(task(dbA, taskId)).toMatchObject({ status: "cancelled", deleted: 1 });
		expect(handleDeleted(dbA, handleId)).toBe(1);
	});

	it("stops a run on the detaching host at once", async () => {
		const { handleId, taskId } = seedRunningHandle(dbA, randomUUID());
		const aborted: string[] = [];
		unregister.push(
			registerTaskRunAborter(siteA, (id) => {
				aborted.push(id);
				return true;
			}),
		);
		await detachTool(dbA, siteA, "thread-other").execute?.({
			action: "detach",
			handle_id: handleId,
		});
		expect(aborted).toEqual([taskId]);
		expect(task(dbA, taskId)).toMatchObject({ status: "cancelled", deleted: 1 });
	});

	it("leaves the handle when the cancel fails", async () => {
		const { handleId, taskId } = seedRunningHandle(dbA, randomUUID());
		dbA.run("UPDATE tasks SET type = 'heartbeat' WHERE id = ?", [taskId]);
		const reply = await detachTool(dbA, siteA).execute?.({ action: "detach", handle_id: handleId });
		expect(reply).toStartWith("Error:");
		expect(handleDeleted(dbA, handleId)).toBe(0);
		expect(task(dbA, taskId).deleted).toBe(0);
	});

	it("lets a task that detaches its own handle finish its turn, then cancels it", async () => {
		const lease = randomUUID();
		const { handleId, taskId } = seedRunningHandle(dbA, lease);
		const aborted: string[] = [];
		unregister.push(
			registerTaskRunAborter(siteA, (id) => {
				aborted.push(id);
				return true;
			}),
		);
		const reply = await detachTool(dbA, siteA, "thread-h").execute?.({
			action: "detach",
			handle_id: handleId,
		});
		expect(reply).toStartWith("Detached:");
		expect(handleDeleted(dbA, handleId)).toBe(1);
		// The run keeps its lease, so its heartbeat refreshes and completion still match.
		expect(aborted).toEqual([]);
		expect(task(dbA, taskId)).toEqual({ status: "running", deleted: 0, lease_id: lease });
		expect(reassertCancels(dbA, siteA)).toBe(0);

		// The turn ends and its completion re-arms the listener.
		const completed = updateRowIf(
			dbA,
			"tasks",
			taskId,
			{ status: "running", lease_id: lease, deleted: 0 },
			{ status: "pending", claimed_by: null, claimed_at: null, lease_id: null },
			siteA,
		);
		expect(completed).toBe(true);

		// The next heartbeat tick applies the kept cancel.
		expect(reassertCancels(dbA, siteA)).toBe(1);
		expect(task(dbA, taskId)).toMatchObject({ status: "cancelled", deleted: 1 });
	});
});
