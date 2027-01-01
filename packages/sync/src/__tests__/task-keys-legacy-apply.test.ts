import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import {
	applySchema,
	computeRowStateHash,
	getCachedRowStateHashes,
	insertRow,
	updateRow,
} from "@bound/core";
import type { ChangeLogEntry } from "@bound/shared";
import { applyLWWReducer, applySnapshotRows } from "../reducers.js";

// #1112: a winning `tasks` copy that carries none of the ordering keys (written by an
// older release) clears the stored keys, so hosts that hold the same row agree.

const T0 = "2027-01-01T00:00:00.000Z";
const T1 = "2027-01-01T00:01:00.000Z";
const KEYS = ["settings_modified_at", "run_epoch", "run_gen", "run_gen_key", "run_modified_at"];

const fresh = () => {
	const db = new Database(":memory:");
	applySchema(db);
	return db;
};
const row = (db: Database) =>
	db.query("SELECT * FROM tasks WHERE id = 't1'").get() as Record<string, unknown>;
const hash = (db: Database) => getCachedRowStateHashes(db, "tasks", ["t1"]).hashes.get("t1");
const entry = (data: Record<string, unknown>, site = "old"): ChangeLogEntry => ({
	hlc: `${String(data.modified_at)}_0001_${site}`,
	table_name: "tasks",
	row_id: "t1",
	site_id: site,
	timestamp: String(data.modified_at),
	row_data: JSON.stringify(data),
});
const oldFull = (over: Record<string, unknown> = {}) => ({
	id: "t1",
	type: "cron",
	status: "pending",
	trigger_spec: "0 * * * *",
	created_at: T0,
	modified_at: T1,
	deleted: 0,
	...over,
});
const keyed = (site: string) => {
	const db = fresh();
	insertRow(db, "tasks", { ...oldFull(), modified_at: T0 } as never, site);
	return db;
};

describe("a winning tasks copy without keys clears the stored keys (#1112)", () => {
	it("a full row from an older release, by changelog and by snapshot", () => {
		for (const apply of [
			(db: Database) => applyLWWReducer(db, entry(oldFull({ status: "cancelled" }))).applied,
			(db: Database) => applySnapshotRows(db, "tasks", [oldFull({ status: "cancelled" })]) > 0,
		]) {
			const db = keyed("a");
			expect(row(db).run_gen_key).not.toBeNull();
			expect(apply(db)).toBe(true);
			expect(row(db).status).toBe("cancelled");
			for (const k of KEYS) expect(row(db)[k]).toBeNull();
		}
	});

	it("an old partial entry", () => {
		const db = keyed("a");
		expect(
			applyLWWReducer(db, entry({ id: "t1", heartbeat_at: "h", modified_at: T1 })).applied,
		).toBe(true);
		expect(row(db).heartbeat_at).toBe("h");
		for (const k of KEYS) expect(row(db)[k]).toBeNull();
	});

	it("a losing copy without keys changes nothing, and a keyed copy keeps its keys", () => {
		const db = keyed("a");
		const before = row(db);
		expect(applyLWWReducer(db, entry(oldFull({ modified_at: T0, status: "x" }))).applied).toBe(
			false,
		);
		expect(row(db)).toEqual(before);
		const source = keyed("b");
		updateRow(source, "tasks", "t1", { model_hint: "m" }, "b", { modifiedAt: T1 });
		expect(applyLWWReducer(db, entry(row(source), "b")).applied).toBe(true);
		expect(row(db)).toEqual(row(source));
	});

	it("two new hosts and one old host end with equal hashes", () => {
		const a = keyed("a");
		const b = fresh();
		// b holds a's keyed copy. The old host's schema has no key columns, so its copy of
		// a's row is a's row without them (getTableColumns caches per table name within a
		// process, so the old host is modelled as its row, not as a second schema).
		applySnapshotRows(b, "tasks", [row(a)]);
		const strip = (r: Record<string, unknown>) =>
			Object.fromEntries(Object.entries(r).filter(([k]) => !KEYS.includes(k)));
		const oldWrite = { ...strip(row(a)), status: "cancelled", modified_at: T1 };
		// Its newer copy reaches a by changelog and b by snapshot.
		applyLWWReducer(a, entry(oldWrite));
		applySnapshotRows(b, "tasks", [oldWrite]);
		expect(row(a)).toEqual(row(b));
		expect(hash(a)).toBe(hash(b));
		expect(strip(row(a))).toEqual(oldWrite);
		// The old host hashes a row without the columns; that schema skew is settled by the
		// column-skew equivalences, not here. Its row content matches.
		expect(hash(a)).toBe(computeRowStateHash(row(b), "tasks"));
	});
});
