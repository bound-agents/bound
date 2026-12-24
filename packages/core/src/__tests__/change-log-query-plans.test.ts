import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { applySchema } from "../schema";

const stamp = "2026-01-01T00:00:00.000Z";

function plan(db: Database, sql: string, ...args: string[]): string {
	return db
		.query<{ detail: string }, string[]>(`EXPLAIN QUERY PLAN ${sql}`)
		.all(...args)
		.map((row) => row.detail)
		.join("\n");
}

test("outbox evidence and relay latest-HLC use covering entity seeks", () => {
	using db = new Database(":memory:");
	applySchema(db);
	expect(
		plan(
			db,
			"SELECT 1 FROM change_log WHERE table_name = ? AND row_id = ? LIMIT 1",
			"messages",
			"missing",
		),
	).toContain(
		"SEARCH change_log USING COVERING INDEX idx_change_log_entity_hlc (table_name=? AND row_id=?)",
	);
	expect(
		plan(
			db,
			"SELECT row_id, max(hlc) FROM change_log WHERE table_name = ? AND row_id IN (?, ?) GROUP BY row_id",
			"messages",
			"a",
			"b",
		),
	).toContain(
		"SEARCH change_log USING COVERING INDEX idx_change_log_entity_hlc (table_name=? AND row_id=?)",
	);
});

test("drift evidence uses timestamp ranges and bounded predecessor seeks", () => {
	using db = new Database(":memory:");
	applySchema(db);
	expect(plan(db, "SELECT MIN(timestamp) FROM change_log")).toContain("idx_change_log_timestamp");
	expect(
		plan(
			db,
			"SELECT 1 FROM change_log WHERE table_name IN (?, ?, ?) AND timestamp > ? AND timestamp <= ? LIMIT 1",
			"semantic_memory",
			"skills",
			"hosts",
			stamp,
			stamp,
		),
	).toContain(
		"SEARCH change_log USING COVERING INDEX idx_change_log_table_timestamp (table_name=? AND timestamp>? AND timestamp<?)",
	);
	expect(
		plan(
			db,
			"SELECT q.hlc FROM change_log q WHERE q.table_name = 'threads' AND q.row_id = ? AND q.hlc < ? ORDER BY q.hlc DESC LIMIT 1",
			"thread",
			stamp,
		),
	).toContain(
		"SEARCH q USING COVERING INDEX idx_change_log_entity_hlc (table_name=? AND row_id=? AND hlc<?)",
	);
});
