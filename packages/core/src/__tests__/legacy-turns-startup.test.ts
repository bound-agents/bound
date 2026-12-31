import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { computeTableBucketDigests } from "../consistency";
import { applyMetricsSchema } from "../metrics-schema";
import { getCachedRowStateHashes } from "../row-hash-cache";
import { applySchema } from "../schema";

function seedLegacyTurns(
	db: Database,
	pk: "TEXT PRIMARY KEY" | "INTEGER PRIMARY KEY AUTOINCREMENT",
) {
	db.exec(`CREATE TABLE turns (
		id ${pk}, thread_id TEXT, task_id TEXT, dag_root_id TEXT,
		model_id TEXT NOT NULL, tokens_in INTEGER NOT NULL, tokens_out INTEGER NOT NULL,
		cost_usd REAL, created_at TEXT NOT NULL
	) STRICT;
	INSERT INTO turns (id, model_id, tokens_in, tokens_out, created_at)
	VALUES (1, 'legacy-model', 12, 34, '2026-01-01T00:00:00.000Z');`);
}

function migrateAndCheck(db: Database) {
	expect(
		db.query("SELECT name FROM pragma_table_info('turns') WHERE name = 'modified_at'").get(),
	).toBeNull();
	applySchema(db, { deferLargeIndexes: true });
	applyMetricsSchema(db);

	expect(
		db
			.query(
				"SELECT id, model_id, tokens_in, tokens_out, created_at, modified_at, deleted FROM turns",
			)
			.all(),
	).toEqual([
		{
			id: "1",
			model_id: "legacy-model",
			tokens_in: 12,
			tokens_out: 34,
			created_at: "2026-01-01T00:00:00.000Z",
			modified_at: null,
			deleted: 0,
		},
	]);
	const objects = db
		.query<{ name: string }, []>(
			`SELECT name FROM sqlite_schema
		WHERE tbl_name = 'turns' AND (name = 'idx_turns_digest_bucket' OR type = 'trigger')
		ORDER BY name`,
		)
		.all();
	expect(objects.map(({ name }) => name)).toEqual([
		"idx_turns_digest_bucket",
		"rhe_inv_turns_delete",
		"rsh_inv_turns_delete",
		"rsh_inv_turns_insert",
		"rsh_inv_turns_update",
		"tbd_inv_turns_delete",
		"tbd_inv_turns_insert",
		"tbd_inv_turns_update",
	]);
	expect(
		db.query("SELECT name FROM pragma_index_info('idx_turns_digest_bucket') ORDER BY seqno").all(),
	).toEqual([{ name: null }, { name: "id" }, { name: "modified_at" }]);

	getCachedRowStateHashes(db, "turns", ["1"]);
	computeTableBucketDigests(db, "turns");
	const rowCache = db.query("SELECT pk FROM row_state_hashes WHERE table_name = 'turns'");
	const bucketCache = db.query(
		"SELECT bucket FROM table_bucket_digests WHERE table_name = 'turns'",
	);
	expect(rowCache.get()).toEqual({ pk: "1" });

	// Neither schema pass should rewrite the turns cache on a normal restart.
	const cachedBuckets = bucketCache.all();
	expect(cachedBuckets.length).toBeGreaterThan(0);
	applySchema(db, { deferLargeIndexes: true });
	// Core schema always recreates the memory FTS triggers. Only check the
	// schema cookie across the metrics pass, which has no routine DDL changes.
	const schemaVersion = db.query("PRAGMA schema_version").get();
	applyMetricsSchema(db);
	expect(db.query("PRAGMA schema_version").get()).toEqual(schemaVersion);
	expect(rowCache.get()).toEqual({ pk: "1" });
	expect(bucketCache.all()).toEqual(cachedBuckets);

	db.run("UPDATE turns SET tokens_in = 13 WHERE id = '1'");
	expect(rowCache.get()).toBeNull();
	expect(bucketCache.all().length).toBeLessThan(cachedBuckets.length);
}

test("startup migrates a text-id turns table without modified_at (#871)", () => {
	using db = new Database(":memory:");
	seedLegacyTurns(db, "TEXT PRIMARY KEY");
	migrateAndCheck(db);
});

test("startup migrates the checkpointed main file copied without its WAL (#871)", () => {
	const dir = mkdtempSync(join(tmpdir(), "bound-legacy-turns-"));
	try {
		const sourcePath = join(dir, "source.sqlite");
		const copyPath = join(dir, "copy.sqlite");
		using source = new Database(sourcePath);
		source.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0");
		seedLegacyTurns(source, "INTEGER PRIMARY KEY AUTOINCREMENT");
		source.exec("PRAGMA wal_checkpoint(TRUNCATE)");
		applyMetricsSchema(source);
		expect(source.query("SELECT modified_at FROM turns").get()).toEqual({ modified_at: null });
		expect(existsSync(`${sourcePath}-wal`)).toBe(true);
		copyFileSync(sourcePath, copyPath);
		expect(existsSync(`${copyPath}-wal`)).toBe(false);
		using copy = new Database(copyPath);
		migrateAndCheck(copy);
	} finally {
		cleanupTmpDirSync(dir);
	}
});
