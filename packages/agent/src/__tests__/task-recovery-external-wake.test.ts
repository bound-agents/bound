import { describe, expect, it } from "bun:test";
import { applySchema, createDatabase, insertRow } from "@bound/core";
import type { Logger } from "@bound/shared";
import { recoverInterruptedTasks } from "../task-recovery";

// #1085: a task whose run sent an external wake whose outcome no run has taken stays
// `running` at boot; its wake may still be running on the route host, and eviction asks
// that host first (R-ET178) instead of recovery starting the task again.

const SITE = "site-a";
const T0 = "2027-01-01T00:00:00.000Z";
const logger = { info() {}, warn() {}, error() {}, debug() {} } as unknown as Logger;
const MARK = JSON.stringify({ wakeId: "w1", routeSiteId: "route" });

function setup(
	sendState: { taken: string | null } | null,
	mark: string | null = MARK,
	status = "running",
) {
	const db = createDatabase(":memory:");
	applySchema(db);
	insertRow(
		db,
		"tasks",
		{
			id: "t1",
			type: "deferred",
			status,
			claimed_by: SITE,
			claimed_at: T0,
			lease_id: "lease-1",
			trigger_spec: "{}",
			created_at: T0,
			modified_at: T0,
			deleted: 0,
			external_wake: mark,
		} as never,
		SITE,
	);
	if (sendState) {
		db.run(
			"INSERT INTO external_wake_sends (wake_id, thread_id, turn_kind, owner_id, state, left_host, route_site_id, outcome_taken_at, created_at, modified_at) VALUES ('w1', 'th', 'task', 'o', 'accepted', 1, 'route', ?, 'x', 'x')",
			[sendState.taken],
		);
	}
	return db;
}

const task = (db: ReturnType<typeof createDatabase>) =>
	db.query("SELECT status, claimed_by, external_wake FROM tasks WHERE id = 't1'").get();

describe("boot recovery of a task with an untaken external wake", () => {
	it("leaves the task running while its wake's outcome is untaken", () => {
		const db = setup({ taken: null });
		expect(recoverInterruptedTasks(db, SITE, logger)).toBe(0);
		expect(task(db)).toEqual({ status: "running", claimed_by: SITE, external_wake: MARK });
	});

	it("recovers the task once the wake's outcome was taken", () => {
		const db = setup({ taken: T0 });
		expect(recoverInterruptedTasks(db, SITE, logger)).toBe(1);
		expect(task(db)).toMatchObject({ claimed_by: null, external_wake: null });
	});

	it("recovers a marked task whose wake has no send record here", () => {
		const db = setup(null);
		expect(recoverInterruptedTasks(db, SITE, logger)).toBe(1);
	});

	it("recovers a task without a mark as before", () => {
		const db = setup({ taken: null }, null);
		expect(recoverInterruptedTasks(db, SITE, logger)).toBe(1);
	});

	it("recovers a claimed task with an untaken wake: only a running task is left alone", () => {
		const db = setup({ taken: null }, MARK, "claimed");
		expect(recoverInterruptedTasks(db, SITE, logger)).toBe(1);
		expect(task(db)).toMatchObject({ claimed_by: null });
	});
});
