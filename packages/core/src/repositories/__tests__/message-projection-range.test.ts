import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { applySchema } from "../../schema";
import { listLiveMessageProjectionRange } from "../messages";

function seed(db: Database, rows: Array<[id: string, at: string, deleted?: number]>) {
	applySchema(db);
	const insert = db.prepare(
		"INSERT INTO messages (id, thread_id, role, content, created_at, host_origin, deleted) VALUES (?, 't', 'user', ?, ?, 'peer', ?)",
	);
	for (const [id, at, deleted = 0] of rows) insert.run(id, id, at, deleted);
	insert.finalize();
}

const ids = (rows: { id: string }[]) => rows.map(({ id }) => id);

test("reads the first count rows from the window start, up to the anchor", () => {
	using db = new Database(":memory:");
	seed(db, [
		["a", "1"],
		["b", "2"],
		["gone", "2", 1],
		["c", "2"],
		["d", "3"],
		["e", "4"],
	]);
	const range = (anchorCreatedAt: string, count: number, windowLimit = 100) =>
		ids(
			listLiveMessageProjectionRange(db, "t", { anchorCreatedAt, count }, windowLimit, () => false),
		);
	expect(range("3", 10)).toEqual(["a", "b", "c", "d"]);
	expect(range("4", 2)).toEqual(["a", "b"]);
	expect(range("2", 0)).toEqual([]);
	// Newest three live rows are c, d, e: the window starts at c.
	expect(range("4", 2, 3)).toEqual(["c", "d"]);
	expect(range("1", 1, 3)).toEqual([]);
	// Non-ASCII anchors are compared in JS string order.
	expect(range("\u{1F600}", 10, 100)).toEqual(["a", "b", "c", "d", "e"]);
});

test("skipped rows do not count toward the range", () => {
	using db = new Database(":memory:");
	seed(db, [
		["a", "1"],
		["skip", "1"],
		["b", "2"],
	]);
	expect(
		ids(
			listLiveMessageProjectionRange(
				db,
				"t",
				{ anchorCreatedAt: "2", count: 2 },
				100,
				(row) => row.id === "skip",
			),
		),
	).toEqual(["a", "b"]);
});
