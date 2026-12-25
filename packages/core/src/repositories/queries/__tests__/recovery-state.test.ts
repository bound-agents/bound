import { Database, type SQLQueryBindings } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { SyncedTableName } from "@bound/shared";
import { CONSISTENCY_TABLES } from "../../../change-log";
import { CANONICAL_RELATIONS } from "../../../memory-relations";
import { applyMetricsSchema } from "../../../metrics-schema";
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

function recoveryPagePlans(run: () => void) {
	const issued = new Set<string>();
	const query = db.query.bind(db);
	const prepare = db.prepare.bind(db);
	db.query = ((statement: string) => {
		issued.add(statement);
		return query(statement);
	}) as typeof db.query;
	db.prepare = ((statement: string) => {
		issued.add(statement);
		return prepare(statement);
	}) as typeof db.prepare;
	try {
		run();
	} finally {
		db.query = query;
		db.prepare = prepare;
	}
	return [...issued].map((statement) => {
		// The actual statements are bound and run above; values here represent
		// their optional lower bound and LIMIT for EXPLAIN.
		const params: SQLQueryBindings[] =
			(statement.match(/\?/g) ?? []).length === 2 ? ["a", 1] : statement.includes("?") ? [1] : [];
		using explain = prepare<{ detail: string }, SQLQueryBindings[]>(
			`EXPLAIN QUERY PLAN ${statement}`,
		);
		return explain
			.all(...params)
			.map(({ detail }) => detail)
			.join("; ");
	});
}

function seedRecoveryPage(db: Database, table: SyncedTableName, pk: string) {
	const required = db
		.query<{ name: string; type: string }, [string]>(
			`SELECT name, type FROM pragma_table_info(?) WHERE pk > 0 OR "notnull" = 1`,
		)
		.all(table);
	const insert = db.prepare(
		`INSERT INTO "${table}" (${required.map(({ name }) => `"${name}"`).join(", ")})
		 VALUES (${required.map(() => "?").join(", ")})`,
	);
	for (const key of ["a", "b"]) {
		insert.run(
			...required.map(({ name, type }) => {
				if (name === pk) return key;
				if (name === "relation") return CANONICAL_RELATIONS[0];
				return type === "TEXT" ? key : 1;
			}),
		);
	}
}

for (const table of CONSISTENCY_TABLES) {
	describe(`recovery page plans: ${table}`, () => {
		it.each(["verify", "oversized key", "transfer", "live", "deleted"] as const)(
			"uses the primary key for %s pages",
			(mode) => {
				applyMetricsSchema(db);
				const { pk, columns } = prepareRecoveryTable(db, table);
				seedRecoveryPage(db, table, pk);
				const details = [undefined, "a"].map((after) =>
					recoveryPagePlans(() => {
						if (mode === "transfer" || mode === "live" || mode === "deleted") {
							readRecoveryRowPage(
								db,
								table,
								columns,
								after,
								1,
								undefined,
								mode === "transfer" ? undefined : mode,
							);
						} else
							db.transaction(() => {
								readRecoveryVerificationPage(
									db,
									table,
									columns,
									after,
									1,
									mode === "verify" ? 1024 : 1,
								);
							})();
					}),
				);
				// Each reader must execute both its length probe and its payload/key read.
				const index = db
					.query<{ name: string }, [string]>(
						`SELECT name FROM pragma_index_list(?) WHERE origin = 'pk'`,
					)
					.get(table)?.name;
				expect(index).toBeDefined();
				const first = expect.stringMatching(
					new RegExp(`^SCAN ${table} USING (?:COVERING )?INDEX ${index}$`),
				);
				const next = expect.stringMatching(
					new RegExp(`^SEARCH ${table} USING (?:COVERING )?INDEX ${index} \\(${pk}>\\?\\)$`),
				);
				expect(details).toEqual([
					[first, first],
					[next, next],
				]);
			},
		);
	});
}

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
		expect(readRecoveryRowPage(db, "cluster_config", columns, undefined, 1).rows).toEqual([
			{ key: "a", value: 1n, modified_at: "v1", deleted: 0n },
		]);
		const tombstone = { key: "b", value: 9007199254740993n, modified_at: "v1", deleted: 1n };
		expect(readRecoveryRowPage(db, "cluster_config", columns, "a", 1).rows).toEqual([tombstone]);
		expect(readRecoveryRowPage(db, "cluster_config", columns, "b", 1).rows).toEqual([]);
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

	it("bounds transfer pages by projected bytes and carries an oversized row alone", () => {
		db.run(`INSERT INTO cluster_config (key, value, modified_at, deleted) VALUES
			('a', '😀', 'v1', 0), ('b', 'éé', 'v1', 0),
			('c', '12345678901234567890', 'v1', 1), ('d', 'z', 'v1', 0)`);
		const { columns } = prepareRecoveryTable(db, "cluster_config");
		const read = (after?: string) =>
			readRecoveryRowPage(db, "cluster_config", columns, after, 32, 10);
		expect(read()).toMatchObject({ rows: [{ key: "a" }], complete: false, oversized: false });
		expect(read("a")).toMatchObject({ rows: [{ key: "b" }], complete: false, oversized: false });
		expect(read("b")).toMatchObject({
			rows: [{ key: "c", value: "12345678901234567890" }],
			complete: false,
			oversized: true,
		});
		expect(read("c")).toMatchObject({ rows: [{ key: "d" }], complete: true, oversized: false });
		expect(db.inTransaction).toBe(false);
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
				rows: [
					{
						key: new Uint8Array(),
						value: Buffer.from("😀"),
						modified_at: Buffer.from("v1"),
						deleted: 0n,
					},
				],
				complete: false,
			});
			expect(read("", 1, 1024)).toMatchObject({
				rows: [{ key: new Uint8Array([98]) }],
				complete: false,
			});
			expect(read("b", 32, 10)).toEqual({ rows: [], oversizedKey: "c", complete: true });
			expect(read("b", 32, 12)).toMatchObject({
				rows: [{ key: new Uint8Array([99]), deleted: 1n }],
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
			rows: [
				{
					id: new Uint8Array([107, 101, 121]),
					role: new Uint8Array([115, 121, 115, 116, 101, 109]),
					content: null,
				},
			],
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
