import { describe, expect, it } from "bun:test";
import { applySchema, createDatabase, insertRow } from "@bound/core";
import type { Logger } from "@bound/shared";
import { recoverInterruptedTasks } from "../task-recovery";

// #1112: a host ending its own claim at boot raises only run_modified_at. Raising
// run_gen would let an old copy of its own tie with another host's newer claim.

const SITE = "site-a";
const T0 = "2027-01-01T00:00:00.000Z";
const logger = { info() {}, warn() {}, error() {}, debug() {} } as unknown as Logger;

describe("boot recovery keys (#1112)", () => {
	it("returns its own claim without raising run_gen or run_epoch", () => {
		const db = createDatabase(":memory:");
		applySchema(db);
		insertRow(
			db,
			"tasks",
			{
				id: "t1",
				type: "cron",
				status: "claimed",
				claimed_by: SITE,
				claimed_at: T0,
				trigger_spec: "0 * * * *",
				created_at: T0,
				modified_at: T0,
				deleted: 0,
			} as never,
			SITE,
		);
		const before = db.query("SELECT * FROM tasks WHERE id = 't1'").get() as Record<string, unknown>;
		expect(recoverInterruptedTasks(db, SITE, logger)).toBe(1);
		const after = db.query("SELECT * FROM tasks WHERE id = 't1'").get() as Record<string, unknown>;
		expect(after.status).toBe("pending");
		expect(after.run_gen).toBe(0);
		expect(after.run_epoch).toBe(0);
		expect(after.run_gen_key).toBe(before.run_gen_key);
		expect((after.run_modified_at as string) > (before.run_modified_at as string)).toBe(true);
	});
});
