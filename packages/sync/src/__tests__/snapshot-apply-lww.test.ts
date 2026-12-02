import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import { applySchema } from "@bound/core";
import { applySnapshotRows } from "../reducers.js";

const T1 = "2026-12-01T10:00:00.000Z";
const T2 = "2026-12-01T11:00:00.000Z";

function memoryRow(id: string, value: string, modifiedAt: string | null): Record<string, unknown> {
	return {
		id,
		key: `key-${id}`,
		value,
		source: "peer",
		created_at: T1,
		modified_at: modifiedAt,
		deleted: 0,
	};
}

function seedLocal(db: Database, id: string, value: string, modifiedAt: string | null): void {
	// Local rows written directly: the test exercises the apply path, not the outbox.
	db.run(
		"INSERT INTO semantic_memory (id, key, value, source, created_at, modified_at, deleted) VALUES (?, ?, ?, 'local', ?, ?, 0)",
		[id, `key-${id}`, value, T1, modifiedAt],
	);
}

function readValue(db: Database, id: string): string | undefined {
	return (
		db.query("SELECT value FROM semantic_memory WHERE id = ?").get(id) as { value: string } | null
	)?.value;
}

function marker(db: Database, id: string): { modified_at: string | null } | null {
	return db
		.query(
			"SELECT modified_at FROM snapshot_applied_rows WHERE table_name = 'semantic_memory' AND row_id = ?",
		)
		.get(id) as { modified_at: string | null } | null;
}

describe("applySnapshotRows LWW ordering (#370)", () => {
	let db: Database;

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		// semantic_memory.modified_at is NOT NULL in the schema; legacy NULL
		// rows are exercised on a relaxed copy of the table below.
	});

	it("applies a tied modified_at (ties go to the peer, matching mergeDiffEntries)", () => {
		seedLocal(db, "tie", "local", T1);
		const applied = applySnapshotRows(db, "semantic_memory", [memoryRow("tie", "remote", T1)]);
		expect(applied).toBe(1);
		expect(readValue(db, "tie")).toBe("remote");
		expect(marker(db, "tie")).toEqual({ modified_at: T1 });
	});

	it("applies a strictly newer remote row", () => {
		seedLocal(db, "newer", "local", T1);
		expect(applySnapshotRows(db, "semantic_memory", [memoryRow("newer", "remote", T2)])).toBe(1);
		expect(readValue(db, "newer")).toBe("remote");
	});

	it("skips a strictly older remote row and does not count it as applied", () => {
		seedLocal(db, "older", "local", T2);
		const applied = applySnapshotRows(db, "semantic_memory", [memoryRow("older", "remote", T1)]);
		expect(applied).toBe(0);
		expect(readValue(db, "older")).toBe("local");
		expect(marker(db, "older")).toBeNull();
	});

	it("counts fresh inserts and skipped conflicts separately in one batch", () => {
		seedLocal(db, "keep", "local", T2);
		const applied = applySnapshotRows(db, "semantic_memory", [
			memoryRow("keep", "remote", T1),
			memoryRow("fresh", "remote", T1),
		]);
		expect(applied).toBe(1);
		expect(readValue(db, "fresh")).toBe("remote");
	});

	it("converges NULL-modified_at legacy rows and never clobbers newer local rows with NULL", () => {
		db.run("DROP TABLE semantic_memory");
		db.run(`CREATE TABLE semantic_memory (
			id TEXT PRIMARY KEY, key TEXT NOT NULL, value TEXT NOT NULL, source TEXT,
			created_at TEXT NOT NULL, modified_at TEXT, deleted INTEGER NOT NULL DEFAULT 0
		) STRICT`);
		seedLocal(db, "local-null", "local", null);
		seedLocal(db, "remote-null", "local", T1);
		seedLocal(db, "both-null", "local", null);

		const applied = applySnapshotRows(db, "semantic_memory", [
			memoryRow("local-null", "remote", T1),
			memoryRow("remote-null", "remote", null),
			memoryRow("both-null", "remote", null),
		]);

		expect(applied).toBe(2);
		expect(readValue(db, "local-null")).toBe("remote");
		expect(readValue(db, "remote-null")).toBe("local");
		expect(readValue(db, "both-null")).toBe("remote");
		expect(marker(db, "both-null")).toEqual({ modified_at: null });
	});

	it("counts per-row fallback writes by actual changes", () => {
		seedLocal(db, "fb-keep", "local", T2);
		// A NOT NULL violation on one row fails the batch and forces the per-row path.
		const applied = applySnapshotRows(db, "semantic_memory", [
			memoryRow("fb-keep", "remote", T1),
			memoryRow("fb-fresh", "remote", T1),
			{ ...memoryRow("fb-bad", "remote", T1), value: null },
		]);
		expect(applied).toBe(1);
		expect(readValue(db, "fb-keep")).toBe("local");
		expect(readValue(db, "fb-fresh")).toBe("remote");
		expect(marker(db, "fb-fresh")).toEqual({ modified_at: T1 });
		expect(marker(db, "fb-keep")).toBeNull();
	});
});
