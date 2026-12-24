import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { applySchema } from "../../schema";
import { listLiveMessageProjectionPrefix } from "../messages";

const CONTENT = "x".repeat(256 * 1024);

function seed(db: Database, count: number, yardRows = 0) {
	applySchema(db);
	const insert = db.prepare(
		"INSERT INTO messages (id, thread_id, role, content, tool_name, created_at, host_origin) VALUES (?, 'thread', 'tool_result', ?, ?, ?, 'peer')",
	);
	const ids = Array.from({ length: count }, (_, i) => String(i).padStart(4, "0"));
	db.transaction(() => {
		for (const [i, id] of ids.entries()) {
			insert.run(id, CONTENT, i < yardRows ? "yard-client-test" : "tool-id", id);
		}
	})();
	insert.finalize();
	return ids;
}

function trackReads(db: Database) {
	const scan = { sql: "", visits: 0, finalized: false, pointReads: 0 };
	for (const method of ["query", "prepare"] as const) {
		const original = db[method].bind(db);
		db[method] = ((sql: string) => {
			const stmt = original(sql);
			if (sql.startsWith('select "tool_name" from "messages"')) scan.pointReads++;
			if (!sql.startsWith("select ") || !sql.includes("octet_length(content)")) return stmt;
			scan.sql = sql;
			const all = stmt.all.bind(stmt);
			stmt.all = (...params) => {
				const rows = all(...params);
				scan.visits += rows.length;
				return rows;
			};
			const iterate = stmt.iterate.bind(stmt);
			stmt.iterate = function* (...params) {
				for (const row of iterate(...params)) {
					scan.visits++;
					yield row;
				}
			};
			const finalize = stmt.finalize.bind(stmt);
			stmt.finalize = () => {
				finalize();
				scan.finalized = true;
			};
			return stmt;
		}) as typeof db.query;
	}
	return scan;
}

for (const matches of [true, false]) {
	test(`large tool results: ${matches ? "matching head reaches the byte limit" : "mismatching head stops immediately"}`, () => {
		using db = new Database(":memory:");
		const ids = seed(db, 12);
		const scan = trackReads(db);
		const rows = listLiveMessageProjectionPrefix(
			db,
			"thread",
			matches ? ids : ["absent", ...ids.slice(1)],
			CONTENT.length,
		);
		expect(rows.map(({ id }) => id)).toEqual(matches ? [ids[0]] : []);
		expect(scan.visits).toBe(matches ? 2 : 1);
		expect(scan.pointReads).toBe(matches ? 0 : 1);
		expect(scan.finalized).toBe(true);
		// The live partial index supplies order and the deleted predicate without
		// fetching any field after content in the table record.
		expect(scan.sql).toMatch(
			/^select "id", rowid as "rid", "role", octet_length\(content\) as "bytes" from "messages" where "thread_id" = \? and "deleted" = 0 order by "created_at" asc, rowid asc limit \?$/,
		);
		const params = ["thread", 12];
		const plan = db
			.query<{ detail: string }, typeof params>(`EXPLAIN QUERY PLAN ${scan.sql}`)
			.all(...params);
		expect(plan.map(({ detail }) => detail)).toEqual([
			expect.stringContaining("idx_messages_live_thread_created"),
		]);
		const ops = db
			.query<{ opcode: string; p1: number; p2: number; p5: number }, typeof params>(
				`EXPLAIN ${scan.sql}`,
			)
			.all(...params);
		const tableCursor = ops.find(({ opcode }) => opcode === "DeferredSeek")?.p2;
		const columns = ops.filter(({ opcode, p1 }) => opcode === "Column" && p1 === tableCursor);
		expect(columns.map(({ p2 }) => p2).sort()).toEqual([0, 2, 3]);
		// SQLite sets both length/type flags for octet_length (no overflow payload).
		expect((columns.find(({ p2 }) => p2 === 3)?.p5 ?? 0) & 0xc0).toBe(0xc0);
	});
}

test("a run of Yard results cannot consume the entire thread before an inline fallback", () => {
	using db = new Database(":memory:");
	const ids = seed(db, 80, 79);
	const scan = trackReads(db);
	expect(listLiveMessageProjectionPrefix(db, "thread", ids.slice(-1), CONTENT.length)).toEqual([]);
	expect(scan.visits).toBeGreaterThan(0);
	expect(scan.visits).toBeLessThan(79);
	expect(scan.finalized).toBe(true);
});
