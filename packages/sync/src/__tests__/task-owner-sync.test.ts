/**
 * `tasks.owner_user_id` replicates between UPGRADED nodes only. Task ownership
 * ships under a coordinated-upgrade contract: every node runs a schema with the
 * column before any node publishes it, so both nodes here apply the current
 * schema. Changelog replay and snapshot seeding must carry the owner verbatim
 * and never clear it on a later update that changes other columns.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { applySchema } from "@bound/core";
import type { ChangeLogEntry } from "@bound/shared";
import { applyLWWReducer, applySnapshotRows } from "../reducers.js";

const T1 = "2026-12-09T10:00:00.000Z";
const T2 = "2026-12-09T11:00:00.000Z";
const OWNER = "45a75db9-0000-4000-8000-000000000001";

function taskRow(id: string, over: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		id,
		type: "deferred",
		status: "pending",
		trigger_spec: JSON.stringify({ type: "deferred", at: T1 }),
		payload: "do the thing",
		created_at: T1,
		created_by: "site-a",
		thread_id: null,
		origin_thread_id: "origin-thread",
		owner_user_id: OWNER,
		run_count: 0,
		allow_fallback: 0,
		modified_at: T1,
		deleted: 0,
		...over,
	};
}

function event(hlc: string, row: Record<string, unknown>): ChangeLogEntry {
	return {
		hlc,
		table_name: "tasks",
		row_id: String(row.id),
		site_id: "site-a",
		timestamp: String(row.modified_at),
		row_data: JSON.stringify(row),
	};
}

function owner(db: Database, id: string): string | null | undefined {
	return (
		db.query("SELECT owner_user_id FROM tasks WHERE id = ?").get(id) as {
			owner_user_id: string | null;
		} | null
	)?.owner_user_id;
}

describe("task owner replication between upgraded nodes", () => {
	let source: Database;
	let peer: Database;

	beforeEach(() => {
		source = new Database(":memory:");
		peer = new Database(":memory:");
		applySchema(source);
		applySchema(peer);
	});

	afterEach(() => {
		source.close();
		peer.close();
	});

	it("replay: an insert carries the owner and a later status update keeps it", () => {
		expect(applyLWWReducer(peer, event(`${T1}_0001_site-a`, taskRow("t1"))).applied).toBe(true);
		expect(owner(peer, "t1")).toBe(OWNER);

		const update = taskRow("t1", { status: "completed", run_count: 1, modified_at: T2 });
		expect(applyLWWReducer(peer, event(`${T2}_0001_site-a`, update)).applied).toBe(true);
		const row = peer
			.query("SELECT status, run_count, owner_user_id FROM tasks WHERE id = 't1'")
			.get() as Record<string, unknown>;
		expect(row).toEqual({ status: "completed", run_count: 1, owner_user_id: OWNER });
	});

	it("replay: an older event does not overwrite a newer owner-bearing row", () => {
		applyLWWReducer(peer, event(`${T2}_0001_site-a`, taskRow("t2", { modified_at: T2 })));
		const stale = taskRow("t2", { owner_user_id: "someone-else", modified_at: T1 });
		expect(applyLWWReducer(peer, event(`${T1}_0001_site-a`, stale)).applied).toBe(false);
		expect(owner(peer, "t2")).toBe(OWNER);
	});

	it("snapshot: rows read off an upgraded source seed an upgraded peer with owners intact", () => {
		for (const row of [
			taskRow("s-user"),
			taskRow("s-system", { owner_user_id: "system" }),
			taskRow("s-legacy", { owner_user_id: null }),
		]) {
			const cols = Object.keys(row);
			source.run(
				`INSERT INTO tasks (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
				cols.map((c) => row[c] as string | number | null),
			);
		}
		const rows = source.query("SELECT * FROM tasks ORDER BY id").all() as Array<
			Record<string, unknown>
		>;
		expect(applySnapshotRows(peer, "tasks", rows)).toBe(3);
		expect(owner(peer, "s-user")).toBe(OWNER);
		expect(owner(peer, "s-system")).toBe("system");
		// A legacy NULL owner stays NULL: snapshot never invents provenance.
		expect(owner(peer, "s-legacy")).toBeNull();
	});

	it("snapshot after replay: a newer snapshot image keeps the replicated owner", () => {
		applyLWWReducer(peer, event(`${T1}_0001_site-a`, taskRow("t3")));
		const newer = taskRow("t3", { status: "completed", modified_at: T2 });
		expect(applySnapshotRows(peer, "tasks", [newer])).toBe(1);
		expect(owner(peer, "t3")).toBe(OWNER);
		expect(
			(peer.query("SELECT status FROM tasks WHERE id = 't3'").get() as { status: string }).status,
		).toBe("completed");
	});
});
