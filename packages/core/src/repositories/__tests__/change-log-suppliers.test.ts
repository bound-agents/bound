import type Database from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { createCoreTestDb } from "../../__tests__/test-database";
import {
	isSpokeEntryOutbound,
	listSpokeChangeLogEntriesAfterHlc,
	recordChangeLogSupplier,
} from "../change-log-suppliers";
import { getHostMetaValue } from "../host-meta";

const SELF = "self";
let db: Database;

beforeEach(() => {
	db = createCoreTestDb();
});
afterEach(() => {
	db.close();
});

const hlc = (n: number) => `2026-01-01T00:00:00.000Z_${n.toString(16).padStart(4, "0")}_x`;

function log(n: number, site: string): void {
	db.run("INSERT INTO change_log VALUES (?, 'messages', ?, ?, '2026-01-01', '{}')", [
		hlc(n),
		`${n}`,
		site,
	]);
}

function outbound(hub: string, after = 0, limit = 100): number[] {
	return listSpokeChangeLogEntriesAfterHlc<{ row_id: string }>(
		db,
		hlc(after),
		SELF,
		hub,
		limit,
	).map((row) => Number(row.row_id));
}

const stretches = () => JSON.parse(getHostMetaValue(db, "change_log_suppliers") ?? "[]");

test("a hub is owed local entries and those another hub supplied, in HLC pages", () => {
	recordChangeLogSupplier(db, "a");
	log(1, "remote");
	log(2, SELF);
	recordChangeLogSupplier(db, "b");
	log(3, "remote");
	log(4, "a");
	log(5, SELF);
	recordChangeLogSupplier(db, "a");
	log(6, "remote");

	expect(outbound("a")).toEqual([2, 3, 5]);
	expect(outbound("b")).toEqual([1, 2, 5, 6]);
	expect(outbound("a", 0, 2)).toEqual([2, 3]);
	expect(outbound("a", 3, 2)).toEqual([5]);
	for (const hub of ["a", "b"]) {
		const rows = db
			.query<{ hlc: string; site_id: string; row_id: string }, []>(
				"SELECT hlc, site_id, row_id FROM change_log ORDER BY hlc",
			)
			.all();
		expect(
			rows.filter((row) => isSpokeEntryOutbound(db, row, SELF, hub)).map((r) => Number(r.row_id)),
		).toEqual(outbound(hub));
	}
});

test("repeating a supplier writes nothing", () => {
	recordChangeLogSupplier(db, "a");
	log(1, "remote");
	recordChangeLogSupplier(db, "a");
	expect(stretches()).toHaveLength(1);
});

test("an unused stretch is replaced, and pruned ones are dropped", () => {
	recordChangeLogSupplier(db, "a");
	log(1, "remote");
	recordChangeLogSupplier(db, "b");
	recordChangeLogSupplier(db, "a");
	expect(stretches()).toHaveLength(1);

	recordChangeLogSupplier(db, "b");
	log(2, "remote");
	db.run("DELETE FROM change_log WHERE hlc <= ?", [hlc(1)]);
	recordChangeLogSupplier(db, "c");
	expect(stretches().map((s: { hub: string }) => s.hub)).toEqual(["b", "c"]);
});

test("when the record is full the oldest entries go to every hub", () => {
	for (let n = 1; n <= 80; n++) {
		recordChangeLogSupplier(db, n % 2 ? "a" : "b");
		log(n, "remote");
	}
	expect(stretches()).toHaveLength(64);
	expect(outbound("a")).toContain(1);
	expect(outbound("b")).toContain(1);
	expect(outbound("a")).not.toContain(79);
	expect(outbound("b")).toContain(79);
});
