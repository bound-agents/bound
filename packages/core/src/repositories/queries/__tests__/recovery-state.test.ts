import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { applySchema } from "../../../schema";
import {
	clearSyncRecoveryPageConflicts,
	listSyncRecoveryConflictLines,
	recordSyncRecoveryConflict,
} from "../../sync-state";
import {
	prepareRecoveryTable,
	RECOVERY_PAGE_LIMIT,
	RecoverySchemaMismatch,
	readRecoveryRow,
	readRecoveryRowPage,
	readRecoveryVerificationPage,
} from "../recovery-state";

let db: Database;

beforeEach(() => {
	db = new Database(":memory:");
	applySchema(db);
});
afterEach(() => db.close());

describe("recovery state reads", () => {
	it("uses the declared key, seeks strictly after it, and preserves exact integers", () => {
		db.run("DROP TABLE cluster_config");
		db.run(`CREATE TABLE cluster_config (
			key TEXT PRIMARY KEY, value INTEGER NOT NULL, modified_at TEXT NOT NULL,
			deleted INTEGER NOT NULL
		) STRICT`);
		db.run(`INSERT INTO cluster_config VALUES ('b', 9007199254740993, 'v1', 1), ('a', 1, 'v1', 0)`);
		const { pk, columns } = prepareRecoveryTable(db, "cluster_config");
		expect(pk).toBe("key");
		expect(columns).toEqual(["deleted", "key", "modified_at", "value"]);
		expect(readRecoveryRowPage(db, "cluster_config", columns, undefined, 1)).toEqual([
			{ key: "a", value: 1n, modified_at: "v1", deleted: 0n },
		]);
		const tombstone = { key: "b", value: 9007199254740993n, modified_at: "v1", deleted: 1n };
		expect(readRecoveryRowPage(db, "cluster_config", columns, "a", 1)).toEqual([tombstone]);
		expect(readRecoveryRowPage(db, "cluster_config", columns, "b", 1)).toEqual([]);
		expect(readRecoveryRow(db, "cluster_config", columns, "b")).toEqual(tombstone);
		expect(readRecoveryRow(db, "cluster_config", columns, "missing")).toBeNull();
	});

	it("omits per-host relevance hints from the recovery projection", () => {
		const { pk, columns } = prepareRecoveryTable(db, "semantic_memory");
		expect(pk).toBe("id");
		expect(columns).toContain("modified_at");
		expect(columns).not.toContain("last_accessed_at");
	});

	it.each([
		"id TEXT, deleted INTEGER, modified_at TEXT",
		"id TEXT PRIMARY KEY, modified_at TEXT",
		"id TEXT PRIMARY KEY, deleted INTEGER",
		"id TEXT, deleted INTEGER, modified_at TEXT, PRIMARY KEY (id, modified_at)",
		"id TEXT, deleted INTEGER, modified_at TEXT PRIMARY KEY",
	])("rejects incompatible table definitions: %s", (definition) => {
		db.run("DROP TABLE semantic_memory");
		db.run(`CREATE TABLE semantic_memory (${definition}) STRICT`);
		expect(() => prepareRecoveryTable(db, "semantic_memory")).toThrow(RecoverySchemaMismatch);
	});

	it.each([0, -1, 1.5, RECOVERY_PAGE_LIMIT + 1])("rejects page limit %s", (limit) => {
		expect(() => readRecoveryRowPage(db, "cluster_config", ["key"], undefined, limit)).toThrow(
			"Invalid recovery page request",
		);
	});

	it("uses both byte and row limits before projecting payloads and resumes without skipping rows", () => {
		db.exec(
			"DROP TABLE cluster_config; CREATE TABLE cluster_config (key TEXT PRIMARY KEY, value TEXT, modified_at TEXT, deleted INTEGER)",
		);
		db.run(
			"INSERT INTO cluster_config VALUES ('', '😀', 'v1', 0), ('b', 'éé', 'v1', 0), ('c', '12345678', 'v1', 1)",
		);
		const { columns } = prepareRecoveryTable(db, "cluster_config");
		const read = (after: string | undefined, limit: number, bytes: number) =>
			readRecoveryVerificationPage(db, "cluster_config", columns, after, limit, bytes);
		expect(() => read(undefined, 32, 10)).toThrow("requires a read transaction");
		db.transaction(() => {
			expect(read(undefined, 32, 10)).toEqual({
				rows: [{ key: "", value: "😀", modified_at: "v1", deleted: 0n }],
				complete: false,
			});
			expect(read("", 1, 1024)).toMatchObject({ rows: [{ key: "b" }], complete: false });
			expect(() => read("b", 32, 10)).toThrow("Recovery row exceeds verification page byte budget");
			expect(read("b", 32, 12)).toMatchObject({
				rows: [{ key: "c", deleted: 1n }],
				complete: true,
			});
		})();
	});

	it("does not materialize legacy system message payloads", () => {
		db.run(`INSERT INTO messages (id, thread_id, role, content, created_at, host_origin)
			VALUES ('key', 'thread', 'system', hex(zeroblob(4096)), 'v1', 'hub')`);
		const { columns } = prepareRecoveryTable(db, "messages");
		expect(
			db.transaction(() =>
				readRecoveryVerificationPage(db, "messages", columns, undefined, 32, 12),
			)(),
		).toMatchObject({
			rows: [{ id: "key", role: "system", content: null }],
			complete: true,
		});
	});
});

describe("local recovery conflict diagnostics", () => {
	it("returns no diagnostics against a database without the local recovery schema", () => {
		using legacy = new Database(":memory:");
		expect(listSyncRecoveryConflictLines(legacy).size).toBe(0);
	});

	it("deduplicates a detail, distinguishes its reason, and clears only the committed keys", () => {
		recordSyncRecoveryConflict(db, "peer-a", "files", "x", "secondary-unique-conflict");
		const first = listSyncRecoveryConflictLines(db).get("peer-a");
		expect(first).toEqual([
			expect.stringMatching(/^ {4}files key "x": secondary-unique-conflict \(first seen: /),
		]);
		recordSyncRecoveryConflict(db, "peer-a", "files", "x", "secondary-unique-conflict");
		expect(listSyncRecoveryConflictLines(db).get("peer-a")).toEqual(first);
		recordSyncRecoveryConflict(db, "peer-a", "files", "x", "invalid-row-image");
		recordSyncRecoveryConflict(db, "peer-a", "files", null, "schema-mismatch");
		recordSyncRecoveryConflict(db, "peer-a", "files", null, "invalid-row-image");
		recordSyncRecoveryConflict(db, "peer-a", "files", "y", "invalid-row-image");
		recordSyncRecoveryConflict(db, "peer-b", "files", "x", "invalid-row-image");
		recordSyncRecoveryConflict(db, "peer-a", "tasks", "x", "invalid-row-image");
		expect(listSyncRecoveryConflictLines(db).get("peer-a")).toHaveLength(6);
		db.transaction(() => clearSyncRecoveryPageConflicts(db, "peer-a", "files", ["x"])).immediate();
		const remaining = listSyncRecoveryConflictLines(db);
		expect(remaining.get("peer-a")).toEqual([
			expect.stringContaining("files (key unavailable): invalid-row-image"),
			expect.stringContaining('files key "y": invalid-row-image'),
			expect.stringContaining('tasks key "x": invalid-row-image'),
		]);
		expect(remaining.get("peer-b")).toEqual([
			expect.stringContaining('files key "x": invalid-row-image'),
		]);
	});

	it("keeps overflow conservative until a certified scan clears it", () => {
		for (let i = 0; i < 64; i++) {
			recordSyncRecoveryConflict(db, "peer-a", "files", `fill-${i}`, "invalid-row-image");
		}
		recordSyncRecoveryConflict(db, "peer-a", "files", "y", "invalid-row-image");
		const first = listSyncRecoveryConflictLines(db).get("peer-a")?.at(-1);
		expect(first).toContain("additional conflict details omitted: invalid-row-image");
		recordSyncRecoveryConflict(db, "peer-a", "files", "x", "invalid-row-image");
		recordSyncRecoveryConflict(db, "peer-a", "files", null, "invalid-row-image");
		recordSyncRecoveryConflict(db, "peer-a", "files", null, "invalid-row-image");
		db.transaction(() => {
			clearSyncRecoveryPageConflicts(db, "peer-a", "files", [], { through: "y", complete: false });
		}).immediate();
		expect(listSyncRecoveryConflictLines(db).get("peer-a")).toEqual([first]);
		recordSyncRecoveryConflict(db, "peer-a", "files", "x", "invalid-row-image");
		expect(listSyncRecoveryConflictLines(db).get("peer-a")).toEqual([first]);
		db.transaction(() => {
			clearSyncRecoveryPageConflicts(db, "peer-a", "files", [], { through: "y", complete: true });
		}).immediate();
		expect(listSyncRecoveryConflictLines(db).has("peer-a")).toBe(false);
	});
});
