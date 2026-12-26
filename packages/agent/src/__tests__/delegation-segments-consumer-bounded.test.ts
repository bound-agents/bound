import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import type { LLMMessage } from "@bound/llm";
import type { ContextSegment } from "@bound/shared";
import { resolveSegments } from "../delegation-segments";

const BIG = "x".repeat(256 * 1024);

function createDb(): Database {
	const db = new Database(":memory:");
	db.run(`CREATE TABLE messages (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, role TEXT NOT NULL,
		content TEXT NOT NULL, model_id TEXT, tool_name TEXT, created_at TEXT NOT NULL, modified_at TEXT,
		host_origin TEXT NOT NULL, deleted INTEGER DEFAULT 0, metadata TEXT) STRICT`);
	db.run(
		"CREATE INDEX idx_messages_live_thread_created ON messages(thread_id, created_at) WHERE deleted = 0",
	);
	return db;
}

function insertRows(
	db: Database,
	rows: Array<
		[id: string, thread: string, role: string, content: string, tool: string | null, at: string]
	>,
): void {
	const insert = db.prepare(
		"INSERT INTO messages (id, thread_id, role, content, tool_name, created_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, 'peer')",
	);
	db.transaction(() => {
		for (const row of rows) insert.run(...row);
	})();
	insert.finalize();
}

/** Counts rows stepped and content bytes returned by every content-bearing message read. */
function trackContentReads(db: Database) {
	const reads = { rows: 0, bytes: 0, sql: [] as string[] };
	for (const method of ["query", "prepare"] as const) {
		const original = db[method].bind(db);
		db[method] = ((sql: string) => {
			const stmt = original(sql);
			if (!sql.includes('"content"') || !sql.includes('from "messages"')) return stmt;
			reads.sql.push(sql);
			const count = (row: unknown) => {
				reads.rows++;
				reads.bytes += Buffer.byteLength((row as { content?: string }).content ?? "");
			};
			const all = stmt.all.bind(stmt);
			stmt.all = (...params) => {
				const rows = all(...params);
				for (const row of rows) count(row);
				return rows;
			};
			const iterate = stmt.iterate.bind(stmt);
			stmt.iterate = function* (...params) {
				for (const row of iterate(...params)) {
					count(row);
					yield row;
				}
			};
			return stmt;
		}) as typeof db.query;
	}
	return reads;
}

function contents(messages: LLMMessage[]): unknown[] {
	return messages.map((message) => message.content);
}

test("a fixed range reads the same rows and bytes however much history follows it", () => {
	using db = createDb();
	// Range: four model-facing rows plus one Yard bookkeeping row inside them.
	insertRows(db, [
		["r0", "t", "assistant", "zero", null, "01"],
		["r1", "t", "assistant", "one", null, "02"],
		["yard", "t", "tool_result", "bookkeeping", "yard-client-1", "02"],
		["r2", "t", "assistant", "two", null, "03"],
		["r3", "t", "assistant", "three", null, "04"],
	]);
	const segments: ContextSegment[] = [
		{ kind: "range", thread_id: "t", anchor_created_at: "04", count: 4 },
	];
	const measure = () => {
		const reads = trackContentReads(db);
		const resolved = resolveSegments(segments, db, 0);
		return { reads: { rows: reads.rows, bytes: reads.bytes }, resolved, sql: reads.sql };
	};
	const before = measure();
	expect(contents(before.resolved)).toEqual(["zero", "one", "two", "three"]);

	// Outside the range: a tied row after the last range row, large later bodies,
	// a large deleted row, and a large body on another thread.
	const outside: Parameters<typeof insertRows>[1] = [
		["tie", "t", "assistant", BIG, null, "04"],
		["gone", "t", "assistant", BIG, null, "03"],
		["other", "u", "assistant", BIG, null, "01"],
	];
	for (let i = 0; i < 40; i++) outside.push([`later-${i}`, "t", "assistant", BIG, null, `9${i}`]);
	insertRows(db, outside);
	db.run("UPDATE messages SET deleted = 1 WHERE id = 'gone'");

	const after = measure();
	expect(JSON.stringify(after.resolved)).toBe(JSON.stringify(before.resolved));
	// Five rows stepped (the Yard row is read to be skipped); only their bytes.
	expect(after.reads).toEqual({ rows: 5, bytes: "zeroonebookkeepingtwothree".length });
	expect(after.reads).toEqual(before.reads);

	// The live partial index supplies both the filters and the order.
	expect(after.sql).toHaveLength(1);
	const sql = after.sql[0];
	const params = ["t", "04"];
	const plan = db
		.query<{ detail: string }, string[]>(`EXPLAIN QUERY PLAN ${sql}`)
		.all(...params)
		.map(({ detail }) => detail);
	expect(plan).toEqual([expect.stringContaining("idx_messages_live_thread_created")]);
	expect(plan.join("\n")).not.toContain("TEMP B-TREE");
});

test("legacy pointers on threads over 100,000 live rows count from the newest-window start", () => {
	using db = createDb();
	const total = 100_005;
	const at = (i: number) => String(i).padStart(7, "0");
	const rows: Parameters<typeof insertRows>[1] = [];
	for (let i = 0; i < total; i++) rows.push([`m${i}`, "t", "assistant", `c${i}`, null, at(i)]);
	// Large bodies at the thread's oldest rows, which the legacy window excludes.
	for (let i = 0; i < 5; i++) rows[i][3] = BIG;
	insertRows(db, rows);

	const reads = trackContentReads(db);
	// The legacy window starts at row 5, so the first two window rows are 5 and 6.
	const resolved = resolveSegments(
		[{ kind: "range", thread_id: "t", anchor_created_at: at(9), count: 2 }],
		db,
		0,
	);
	expect(contents(resolved)).toEqual(["c5", "c6"]);
	expect({ rows: reads.rows, bytes: reads.bytes }).toEqual({ rows: 2, bytes: 4 });
	// The window-start bound and anchor are index columns: no table seek before them.
	const windowSql = reads.sql.at(-1) ?? "";
	expect(windowSql).toContain("(created_at, rowid) >=");
	const plan = db
		.query<{ detail: string }, Array<string | number>>(`EXPLAIN QUERY PLAN ${windowSql}`)
		.all("t", at(9), at(5), at(5), 6)
		.map(({ detail }) => detail);
	expect(plan).toEqual([expect.stringContaining("idx_messages_live_thread_created")]);
	expect(plan.join("\n")).not.toContain("TEMP B-TREE");

	// Rows before the window are not part of the range: the anchor names row 3,
	// so the legacy receiver found zero rows and refused the context.
	expect(() =>
		resolveSegments([{ kind: "range", thread_id: "t", anchor_created_at: at(3), count: 1 }], db, 0),
	).toThrow(
		`resolveSegments: range for thread t expects 1 rows up to ${at(3)} but only 0 are present (the confirmed-synced history prefix has not reached this host yet)`,
	);
	expect(reads.bytes).toBe(4);
});

test("a range past the replicated rows keeps the missing-row error", () => {
	using db = createDb();
	insertRows(db, [
		["a", "t", "assistant", "a", null, "1"],
		["b", "t", "assistant", "b", null, "2"],
	]);
	expect(() =>
		resolveSegments([{ kind: "range", thread_id: "t", anchor_created_at: "3", count: 3 }], db, 0),
	).toThrow(
		"resolveSegments: range for thread t expects 3 rows up to 3 but only 2 are present (the confirmed-synced history prefix has not reached this host yet)",
	);
});
