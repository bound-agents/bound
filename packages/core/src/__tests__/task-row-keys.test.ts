import type { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import { insertRow, logTaskCasWrite, softDelete, updateRow, updateRowIf } from "../change-log";
import { createDatabase } from "../database";
import { applySchema } from "../schema";

// #1112 slice 2: every task write keeps the ordering keys of the groups it changes.

let db: Database;
const SITE = "site-a";
const T0 = "2027-01-01T00:00:00.000Z";

const keys = (id = "t1") =>
	db
		.query(
			"SELECT settings_modified_at, run_epoch, run_gen, run_gen_key, run_modified_at, modified_at FROM tasks WHERE id = ?",
		)
		.get(id) as Record<string, string | number | null>;

const changeLogCount = () =>
	(db.query("SELECT COUNT(*) AS n FROM change_log").get() as { n: number }).n;

function insertTask(id = "t1"): void {
	insertRow(
		db,
		"tasks",
		{
			id,
			type: "cron",
			status: "pending",
			trigger_spec: "0 * * * *",
			created_at: T0,
			modified_at: T0,
			deleted: 0,
		} as never,
		SITE,
	);
}

beforeEach(() => {
	db = createDatabase(":memory:");
	applySchema(db);
});

describe("task ordering keys", () => {
	it("an insert starts at epoch 0, generation 0, both stamps its modified_at", () => {
		insertTask();
		const k = keys();
		expect(k.run_epoch).toBe(0);
		expect(k.run_gen).toBe(0);
		expect(k.settings_modified_at).toBe(T0);
		expect(k.run_modified_at).toBe(T0);
		expect(typeof k.run_gen_key).toBe("string");
		expect((k.run_gen_key as string).length).toBeGreaterThan(0);
		const logged = JSON.parse(
			(db.query("SELECT row_data FROM change_log").get() as { row_data: string }).row_data,
		);
		expect(logged.run_epoch).toBe(0);
	});

	it("a settings edit raises only settings_modified_at", () => {
		insertTask();
		const before = keys();
		updateRow(db, "tasks", "t1", { model_hint: "x" }, SITE);
		const after = keys();
		expect((after.settings_modified_at as string) > (before.settings_modified_at as string)).toBe(
			true,
		);
		expect(after.run_modified_at).toBe(before.run_modified_at);
		expect(after.run_gen).toBe(0);
		expect(after.run_gen_key).toBe(before.run_gen_key);
	});

	it("a refresh raises only run_modified_at", () => {
		insertTask();
		const before = keys();
		updateRowIf(db, "tasks", "t1", { status: "pending" }, { heartbeat_at: "h" }, SITE);
		const after = keys();
		expect((after.run_modified_at as string) > (before.run_modified_at as string)).toBe(true);
		expect(after.settings_modified_at).toBe(before.settings_modified_at);
		expect(after.run_gen).toBe(0);
		expect(after.run_epoch).toBe(0);
	});

	it("a write that changes no value leaves both groups alone", () => {
		insertTask();
		const before = keys();
		updateRow(db, "tasks", "t1", { status: "pending", model_hint: null }, SITE);
		const after = keys();
		expect(after.settings_modified_at).toBe(before.settings_modified_at);
		expect(after.run_modified_at).toBe(before.run_modified_at);
	});

	it("a claim raises run_gen and draws a new run_gen_key", () => {
		insertTask();
		const before = keys();
		updateRowIf(
			db,
			"tasks",
			"t1",
			{ status: "pending" },
			{ status: "claimed", claimed_by: SITE },
			SITE,
			{ taskWrite: "claim" },
		);
		const after = keys();
		expect(after.run_gen).toBe(1);
		expect(after.run_epoch).toBe(0);
		expect(after.run_gen_key).not.toBe(before.run_gen_key);
	});
	it("a lease-ending write raises run_gen, not run_epoch", () => {
		insertTask();
		db.run("UPDATE tasks SET status = 'claimed', claimed_by = 'peer' WHERE id = 't1'");
		updateRow(db, "tasks", "t1", { status: "pending", claimed_by: null }, SITE, {
			taskWrite: "lease-end",
		});
		expect(keys().run_gen).toBe(1);
		expect(keys().run_epoch).toBe(0);
	});

	it("a cancel raises run_epoch and run_gen, from the status alone", () => {
		insertTask();
		insertTask("t2");
		updateRow(db, "tasks", "t1", { status: "cancelled" }, SITE);
		updateRow(db, "tasks", "t2", { status: "cancelled" }, SITE);
		for (const id of ["t1", "t2"]) {
			expect(keys(id).run_epoch).toBe(1);
			expect(keys(id).run_gen).toBe(1);
		}
	});

	it("a delete raises run_epoch", () => {
		insertTask();
		softDelete(db, "tasks", "t1", SITE);
		expect(keys().run_epoch).toBe(1);
		expect(keys().run_gen).toBe(1);
	});

	it("a stored stamp that does not parse never yields a stamp at or below it", () => {
		insertTask();
		db.run("UPDATE tasks SET run_modified_at = 'zzz-not-a-date' WHERE id = 't1'");
		updateRow(db, "tasks", "t1", { heartbeat_at: "h" }, SITE);
		expect((keys().run_modified_at as string) > "zzz-not-a-date").toBe(true);
	});

	it("logTaskCasWrite refuses to run outside the writer's transaction", () => {
		insertTask();
		const before = db.query("SELECT * FROM tasks WHERE id = 't1'").get() as Record<string, unknown>;
		expect(() => logTaskCasWrite(db, SITE, before, T0, "claim")).toThrow(/transaction/);
		const n = changeLogCount();
		db.transaction(() => {
			db.run("UPDATE tasks SET status = 'claimed', claimed_by = ? WHERE id = 't1'", [SITE]);
			logTaskCasWrite(db, SITE, before, "2027-01-01T00:00:01.000Z", "claim");
		})();
		expect(changeLogCount()).toBe(n + 1);
		expect(keys().run_gen).toBe(1);
	});

	it("a stamp never drops to or below the stored value", () => {
		insertTask();
		db.run("UPDATE tasks SET run_modified_at = '2999-01-01T00:00:00.000Z' WHERE id = 't1'");
		updateRow(db, "tasks", "t1", { heartbeat_at: "h" }, SITE, { modifiedAt: T0 });
		expect(keys().run_modified_at).toBe("2999-01-01T00:00:00.001Z");
		// modified_at stays exactly as today's writer set it.
		expect(keys().modified_at).toBe(T0);
	});

	it("a legacy row with null keys reads as epoch 0 and gets keys on its next write", () => {
		insertTask();
		db.run(
			"UPDATE tasks SET settings_modified_at = NULL, run_epoch = NULL, run_gen = NULL, run_gen_key = NULL, run_modified_at = NULL",
		);
		updateRow(db, "tasks", "t1", { status: "cancelled" }, SITE);
		expect(keys().run_epoch).toBe(1);
		// The untouched settings group takes the key the keyed merge already reads it as.
		expect(keys().settings_modified_at).toBe(T0);
	});

	it("keeps the change-log count: one entry per write", () => {
		insertTask();
		const n = changeLogCount();
		updateRow(db, "tasks", "t1", { model_hint: "x" }, SITE);
		softDelete(db, "tasks", "t1", SITE);
		expect(changeLogCount()).toBe(n + 2);
	});
});
