import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import {
	applySchema,
	DEFERRED_INDEX_ROW_THRESHOLD,
	DEFERRED_INDEXES,
	ensureDeferredIndexes,
	listMissingDeferredIndexes,
} from "../schema";

function hasIndex(db: Database, name: string): boolean {
	return (
		db
			.query<{ n: number }, [string]>(
				"SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'index' AND name = ?",
			)
			.get(name)?.n === 1
	);
}

/** A database that looks large: one message row at the threshold rowid. */
function largeDbWithoutDeferredIndexes(): Database {
	const db = new Database(":memory:");
	applySchema(db);
	for (const index of DEFERRED_INDEXES) db.run(`DROP INDEX ${index.name}`);
	const now = new Date().toISOString();
	db.run(
		"INSERT INTO messages (rowid, id, thread_id, role, content, created_at, host_origin, deleted) VALUES (?, 'm1', 't1', 'user', 'hi', ?, 'h', 0)",
		[DEFERRED_INDEX_ROW_THRESHOLD, now],
	);
	return db;
}

describe("deferred schema indexes (#620)", () => {
	it("lists idx_messages_created_host as deferrable", () => {
		expect(DEFERRED_INDEXES.map((i) => i.name)).toContain("idx_messages_created_host");
	});

	it("builds deferred indexes inline by default and on small databases", () => {
		const db = new Database(":memory:");
		expect(applySchema(db)).toEqual([]);
		expect(hasIndex(db, "idx_messages_created_host")).toBe(true);

		const small = new Database(":memory:");
		expect(applySchema(small, { deferLargeIndexes: true })).toEqual([]);
		expect(hasIndex(small, "idx_messages_created_host")).toBe(true);
		db.close();
		small.close();
	});

	it("skips them on a large table when asked, then ensureDeferredIndexes builds them", () => {
		const db = largeDbWithoutDeferredIndexes();
		expect(applySchema(db, { deferLargeIndexes: true })).toEqual(["idx_messages_created_host"]);
		expect(hasIndex(db, "idx_messages_created_host")).toBe(false);
		expect(listMissingDeferredIndexes(db)).toEqual(["idx_messages_created_host"]);

		expect(ensureDeferredIndexes(db)).toEqual(["idx_messages_created_host"]);
		expect(hasIndex(db, "idx_messages_created_host")).toBe(true);
		expect(listMissingDeferredIndexes(db)).toEqual([]);
		expect(ensureDeferredIndexes(db)).toEqual([]);
		db.close();
	});

	it("still builds them on a large table when the caller does not defer", () => {
		const db = largeDbWithoutDeferredIndexes();
		expect(applySchema(db)).toEqual([]);
		expect(hasIndex(db, "idx_messages_created_host")).toBe(true);
		db.close();
	});
});
