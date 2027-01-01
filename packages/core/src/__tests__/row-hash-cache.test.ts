import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { TABLE_REDUCER_MAP } from "@bound/shared";
import {
	dangerouslyExecuteRawWrite,
	insertRow,
	SYNCED_TABLE_NAMES,
	softDelete,
	updateRow,
} from "../change-log.js";
import { computeTableBucketDigests, computeTableStateDigest } from "../consistency.js";
import { applyMetricsSchema } from "../metrics-schema.js";
import { computeRowStateHash, getCachedRowStateHashes } from "../row-hash-cache.js";
import { applySchema, installRowHashInvalidationTriggers } from "../schema.js";
import { createCoreTestDb } from "./test-database.js";

describe("row state hash cache", () => {
	test("computes canonical hashes for cache misses and reuses warm entries", () => {
		const db = createCoreTestDb();
		db.run(
			"INSERT INTO semantic_memory (id, key, value, created_at, modified_at) VALUES ('m1', 'key', 'value', 'now', 'now')",
		);
		const cold = getCachedRowStateHashes(db, "semantic_memory", ["m1"]);
		expect(cold.cacheMissCount).toBe(1);
		expect(cold.cacheHitCount).toBe(0);
		expect(cold.hashes.get("m1")).toBe(
			computeRowStateHash(
				db.query("SELECT * FROM semantic_memory WHERE id = 'm1'").get() as Record<string, unknown>,
			),
		);
		const warm = getCachedRowStateHashes(db, "semantic_memory", ["m1"]);
		expect(warm.cacheHitCount).toBe(1);
		expect(warm.cacheMissCount).toBe(0);
		db.close();
	});

	test("matches independent fixed SHA-256 digest fixtures for representative values", () => {
		const row = {
			id: "m1",
			key: "null-json",
			value: '{"x":1}',
			n: null,
			i: 42,
			f: 1.5,
			blob: new Uint8Array([1, 2, 255]),
			modified_at: "ignored",
		};
		expect(computeRowStateHash(row)).toBe(
			"c05b700393e9d797b038c7c7db40389f395aa51b5d0996c86981493a4fbf87cd",
		);
	});

	test("uses a UTF-8 byte range scan for non-ASCII cache keys", () => {
		const db = createCoreTestDb();
		const ids = ["a", "x\u{10000}b", "x\uFF61a"];
		for (const id of ids)
			db.run(
				"INSERT INTO semantic_memory (id, key, value, created_at, modified_at) VALUES (?, ?, ?, 'now', 'now')",
				[id, id, id],
			);
		getCachedRowStateHashes(db, "semantic_memory", ids);

		const result = getCachedRowStateHashes(db, "semantic_memory", ids);

		expect(result.cacheHitCount).toBe(3);
		expect(result.cacheMissCount).toBe(0);
		for (const id of ids)
			expect(result.hashes.get(id)).toBe(
				computeRowStateHash(
					db.query("SELECT * FROM semantic_memory WHERE id = ?").get(id) as Record<string, unknown>,
				),
			);
		db.close();
	});

	test("starts using a cache table created after an initial uncached lookup", () => {
		const db = createCoreTestDb();
		db.run(
			"INSERT INTO semantic_memory (id, key, value, created_at, modified_at) VALUES ('m1', 'key', 'value', 'now', 'now')",
		);
		db.run("DROP TABLE row_state_hashes");

		const uncached = getCachedRowStateHashes(db, "semantic_memory", ["m1"]);
		expect(uncached.cacheMissCount).toBe(1);
		expect(uncached.cacheHitCount).toBe(0);

		installRowHashInvalidationTriggers(db);
		const cached = getCachedRowStateHashes(db, "semantic_memory", ["m1"]);
		expect(cached.cacheMissCount).toBe(1);
		expect(
			db
				.query(
					"SELECT state_hash FROM row_state_hashes WHERE table_name = 'semantic_memory' AND pk = 'm1'",
				)
				.get(),
		).not.toBeNull();
		expect(getCachedRowStateHashes(db, "semantic_memory", ["m1"]).cacheHitCount).toBe(1);
		db.close();
	});

	test("a raw primary-key update invalidates the previous cached key", () => {
		using db = createCoreTestDb();
		db.run("INSERT INTO cluster_config (key, value, modified_at) VALUES ('0', '[]', 'now')");
		expect(getCachedRowStateHashes(db, "cluster_config", ["0"]).hashes.has("0")).toBe(true);
		db.run("UPDATE cluster_config SET key = '1' WHERE key = '0'");
		expect(getCachedRowStateHashes(db, "cluster_config", ["0"]).hashes.size).toBe(0);
	});

	test("schema upgrade replaces a NEW-only update trigger and clears its orphaned hashes", () => {
		using db = createCoreTestDb();
		db.run("DROP TRIGGER rsh_inv_cluster_config_update");
		db.run(`CREATE TRIGGER rsh_inv_cluster_config_update AFTER UPDATE ON cluster_config BEGIN
			DELETE FROM row_state_hashes WHERE table_name = 'cluster_config' AND pk = NEW.key;
		END`);
		db.run("INSERT INTO cluster_config (key, value, modified_at) VALUES ('0', '[]', 'now')");
		getCachedRowStateHashes(db, "cluster_config", ["0"]);
		db.run("UPDATE cluster_config SET key = '1' WHERE key = '0'");
		installRowHashInvalidationTriggers(db);
		expect(getCachedRowStateHashes(db, "cluster_config", ["0"]).hashes.size).toBe(0);
		getCachedRowStateHashes(db, "cluster_config", ["1"]);
		db.run("UPDATE cluster_config SET key = '2' WHERE key = '1'");
		expect(getCachedRowStateHashes(db, "cluster_config", ["1"]).hashes.size).toBe(0);
	});

	test("triggers invalidate cached rows after a raw synced-table update", () => {
		const db = createCoreTestDb();
		db.run(
			"INSERT INTO semantic_memory (id, key, value, created_at, modified_at) VALUES ('m1', 'key', 'old', 'now', 'now')",
		);
		getCachedRowStateHashes(db, "semantic_memory", ["m1"]);
		db.run("UPDATE semantic_memory SET value = 'new' WHERE id = 'm1'");
		const result = getCachedRowStateHashes(db, "semantic_memory", ["m1"]);
		expect(result.cacheMissCount).toBe(1);
		expect(result.hashes.get("m1")).toBe(
			computeRowStateHash(
				db.query("SELECT * FROM semantic_memory WHERE id = 'm1'").get() as Record<string, unknown>,
			),
		);
		db.close();
	});

	test("installs invalidation triggers for every table in TABLE_REDUCER_MAP", () => {
		const db = createCoreTestDb({ metrics: true });
		const names = new Set(
			(
				db
					.query("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'rsh_inv_%'")
					.all() as Array<{ name: string }>
			).map((t) => t.name),
		);
		const tables = Object.keys(TABLE_REDUCER_MAP);
		expect([...SYNCED_TABLE_NAMES].sort()).toEqual([...tables].sort());
		for (const table of tables)
			for (const op of ["insert", "update", "delete"])
				expect(names.has(`rsh_inv_${table}_${op}`)).toBe(true);
		db.close();
	});

	test("installs exactly three correct triggers for every synced table in either schema order and is idempotent", () => {
		for (const appliers of [
			[applySchema, applyMetricsSchema],
			[applyMetricsSchema, applySchema],
		] as const) {
			const db = new Database(":memory:");
			for (const apply of appliers) apply(db);
			for (const apply of appliers) apply(db);
			const triggers = db
				.query(
					"SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'rsh_inv_%'",
				)
				.all() as Array<{ name: string; sql: string }>;
			expect(triggers).toHaveLength(SYNCED_TABLE_NAMES.length * 3);
			for (const table of SYNCED_TABLE_NAMES)
				for (const op of ["insert", "update", "delete"])
					expect(triggers.map((t) => t.name)).toContain(`rsh_inv_${table}_${op}`);
			expect(
				triggers.filter((t) => t.name.includes("hosts_")).every((t) => t.sql.includes("site_id")),
			).toBe(true);
			expect(
				triggers
					.filter((t) => t.name.includes("cluster_config_"))
					.every((t) => t.sql.includes("key")),
			).toBe(true);
			expect(triggers.some((t) => t.name.includes("row_state_hashes"))).toBe(false);
			expect(SYNCED_TABLE_NAMES).not.toContain("row_state_hashes" as never);
			db.close();
		}
	});

	test("turns writes invalidate a cached row when metrics schema is applied after core schema", () => {
		const db = createCoreTestDb({ metrics: true });
		db.run(
			"INSERT INTO turns (id, model_id, tokens_in, tokens_out, created_at) VALUES ('t1', 'm', 1, 1, 'now')",
		);
		getCachedRowStateHashes(db, "turns", ["t1"]);
		expect(
			db.query("SELECT 1 FROM row_state_hashes WHERE table_name = 'turns' AND pk = 't1'").get(),
		).not.toBeNull();
		db.run("UPDATE turns SET tokens_in = 2 WHERE id = 't1'");
		expect(
			db.query("SELECT 1 FROM row_state_hashes WHERE table_name = 'turns' AND pk = 't1'").get(),
		).toBeNull();
		db.close();
	});

	test("a column added by a schema migration invalidates that table's cached hashes and bucket digests", () => {
		using db = new Database(":memory:");
		applySchema(db);
		applyMetricsSchema(db);
		// Boot a pre-upgrade host whose turns table predates `substituted_from`.
		db.run("ALTER TABLE turns DROP COLUMN substituted_from");
		installRowHashInvalidationTriggers(db);
		db.run(
			"INSERT INTO turns (id, model_id, tokens_in, tokens_out, created_at) VALUES ('t1', 'm', 1, 1, 'now')",
		);
		db.run(
			"INSERT INTO semantic_memory (id, key, value, created_at, modified_at) VALUES ('m1', 'key', 'value', 'now', 'now')",
		);
		getCachedRowStateHashes(db, "turns", ["t1"]);
		getCachedRowStateHashes(db, "semantic_memory", ["m1"]);
		computeTableBucketDigests(db, "turns");

		// The upgrade's ADD COLUMN adds `"substituted_from":null` to every row's
		// canonical image without firing any row trigger.
		applyMetricsSchema(db);

		const row = db.query("SELECT * FROM turns WHERE id = 't1'").get() as Record<string, unknown>;
		const resolved = getCachedRowStateHashes(db, "turns", ["t1"]);
		expect(resolved.cacheMissCount).toBe(1);
		expect(resolved.hashes.get("t1")).toBe(computeRowStateHash(row, "turns"));
		expect(computeTableBucketDigests(db, "turns").digests).toEqual(
			computeTableBucketDigests(db, "turns", { force: true }).digests,
		);
		// Tables whose column set did not change keep their warm entries.
		expect(getCachedRowStateHashes(db, "semantic_memory", ["m1"]).cacheHitCount).toBe(1);
	});

	test("adding the tasks ordering keys (#1112) invalidates cached tasks hashes and bucket digests", () => {
		using db = new Database(":memory:");
		applySchema(db);
		// Boot a pre-upgrade host whose tasks table predates the ordering keys.
		for (const column of [
			"settings_modified_at",
			"run_epoch",
			"run_gen",
			"run_gen_key",
			"run_modified_at",
		])
			db.run(`ALTER TABLE tasks DROP COLUMN ${column}`);
		installRowHashInvalidationTriggers(db);
		db.run(
			"INSERT INTO tasks (id, type, status, trigger_spec, inject_mode, created_at, created_by, modified_at) VALUES ('k1', 'cron', 'pending', '0 * * * *', 'results', 'now', 'system', 'now')",
		);
		getCachedRowStateHashes(db, "tasks", ["k1"]);
		computeTableBucketDigests(db, "tasks");
		expect(getCachedRowStateHashes(db, "tasks", ["k1"]).cacheHitCount).toBe(1);

		// The upgrade's ADD COLUMNs add five null keys to every row's canonical image
		// without firing any row trigger.
		applySchema(db);

		const row = db.query("SELECT * FROM tasks WHERE id = 'k1'").get() as Record<string, unknown>;
		expect("run_gen_key" in row).toBe(true);
		const resolved = getCachedRowStateHashes(db, "tasks", ["k1"]);
		expect(resolved.cacheMissCount).toBe(1);
		expect(resolved.hashes.get("k1")).toBe(computeRowStateHash(row, "tasks"));
		expect(computeTableBucketDigests(db, "tasks").digests).toEqual(
			computeTableBucketDigests(db, "tasks", { force: true }).digests,
		);
	});

	test("a cache with no recorded column set is discarded once, then kept warm across reboots", () => {
		using db = createCoreTestDb();
		db.run(
			"INSERT INTO semantic_memory (id, key, value, created_at, modified_at) VALUES ('m1', 'key', 'value', 'now', 'now')",
		);
		// A cache written before column sets were recorded may hold hashes of an
		// older column set; nothing proves otherwise, so it must not be trusted.
		db.run("DROP TABLE IF EXISTS row_state_hash_schemas");
		dangerouslyExecuteRawWrite(db, {
			sql: "INSERT OR REPLACE INTO row_state_hashes (table_name, pk, state_hash, hashed_at) VALUES ('semantic_memory', 'm1', 'stale', 'now')",
			reason: "test seeds a pre-upgrade cache entry",
		});
		installRowHashInvalidationTriggers(db);
		const row = db.query("SELECT * FROM semantic_memory WHERE id = 'm1'").get() as Record<
			string,
			unknown
		>;
		expect(getCachedRowStateHashes(db, "semantic_memory", ["m1"]).hashes.get("m1")).toBe(
			computeRowStateHash(row),
		);
		installRowHashInvalidationTriggers(db);
		expect(getCachedRowStateHashes(db, "semantic_memory", ["m1"]).cacheHitCount).toBe(1);
	});

	test("schema write seams invalidate cached rows", () => {
		const db = new Database(":memory:");
		applySchema(db);
		const memory = (id: string, value: string) => ({
			id,
			key: id,
			value,
			created_at: "now",
			modified_at: "now",
			deleted: 0,
		});
		db.run(
			"INSERT INTO row_state_hashes (table_name, pk, state_hash, hashed_at) VALUES ('semantic_memory', 'insert', 'stale', 'now')",
		);
		insertRow(db, "semantic_memory", memory("insert", "v"), "site");
		expect(db.query("SELECT 1 FROM row_state_hashes WHERE pk = 'insert'").get()).toBeNull();
		insertRow(db, "semantic_memory", memory("update", "v"), "site");
		getCachedRowStateHashes(db, "semantic_memory", ["update"]);
		updateRow(db, "semantic_memory", "update", { value: "new" }, "site");
		expect(db.query("SELECT 1 FROM row_state_hashes WHERE pk = 'update'").get()).toBeNull();
		expect(getCachedRowStateHashes(db, "semantic_memory", ["update"]).hashes.get("update")).toBe(
			computeRowStateHash(
				db.query("SELECT * FROM semantic_memory WHERE id = 'update'").get() as Record<
					string,
					unknown
				>,
			),
		);
		insertRow(db, "semantic_memory", memory("delete", "v"), "site");
		getCachedRowStateHashes(db, "semantic_memory", ["delete"]);
		softDelete(db, "semantic_memory", "delete", "site");
		expect(db.query("SELECT 1 FROM row_state_hashes WHERE pk = 'delete'").get()).toBeNull();
		insertRow(db, "semantic_memory", memory("raw", "v"), "site");
		getCachedRowStateHashes(db, "semantic_memory", ["raw"]);
		dangerouslyExecuteRawWrite(db, {
			sql: "UPDATE semantic_memory SET value = 'raw-new' WHERE id = 'raw'",
			reason: "test cache invalidation",
		});
		expect(db.query("SELECT 1 FROM row_state_hashes WHERE pk = 'raw'").get()).toBeNull();
		expect(getCachedRowStateHashes(db, "semantic_memory", ["raw"]).hashes.get("raw")).toBe(
			computeRowStateHash(
				db.query("SELECT * FROM semantic_memory WHERE id = 'raw'").get() as Record<string, unknown>,
			),
		);
		db.close();
	});

	describe("hosts modified_at is replicated state (#376)", () => {
		const insertHost = (db: Database, siteId: string, modifiedAt: string) =>
			db.run(
				"INSERT INTO hosts (site_id, host_name, modified_at, work_spool_capable) VALUES (?, 'h', ?, 1)",
				[siteId, modifiedAt],
			);
		const hostRow = (db: Database, siteId: string) =>
			db.query("SELECT * FROM hosts WHERE site_id = ?").get(siteId) as Record<string, unknown>;

		test("hosts hashes change on a heartbeat-only modified_at bump; other tables ignore it", () => {
			const host = { site_id: "s", host_name: "h", modified_at: "2026-12-01T23:00:00.000Z" };
			const beat = { ...host, modified_at: "2026-12-02T00:00:00.000Z" };
			expect(computeRowStateHash(host, "hosts")).not.toBe(computeRowStateHash(beat, "hosts"));
			const memory = { id: "m", value: "v", modified_at: "2026-12-01T23:00:00.000Z" };
			const touched = { ...memory, modified_at: "2026-12-02T00:00:00.000Z" };
			expect(computeRowStateHash(memory, "semantic_memory")).toBe(
				computeRowStateHash(touched, "semantic_memory"),
			);
			expect(computeRowStateHash(memory, "semantic_memory")).toBe(computeRowStateHash(memory));
			expect(computeRowStateHash(host)).toBe(computeRowStateHash(beat));
		});

		test("cache entries resolve to the table-aware hash and stay unprefixed for non-hosts tables", () => {
			const db = createCoreTestDb();
			insertHost(db, "s1", "2026-12-01T23:00:00.000Z");
			db.run(
				"INSERT INTO semantic_memory (id, key, value, created_at, modified_at) VALUES ('m1', 'key', 'value', 'now', 'now')",
			);
			const cold = getCachedRowStateHashes(db, "hosts", ["s1"]);
			expect(cold.hashes.get("s1")).toBe(computeRowStateHash(hostRow(db, "s1"), "hosts"));
			const warm = getCachedRowStateHashes(db, "hosts", ["s1"]);
			expect(warm.cacheHitCount).toBe(1);
			expect(warm.hashes.get("s1")).toBe(cold.hashes.get("s1"));
			getCachedRowStateHashes(db, "semantic_memory", ["m1"]);
			const stored = db
				.query("SELECT table_name, state_hash FROM row_state_hashes ORDER BY table_name")
				.all() as Array<{ table_name: string; state_hash: string }>;
			expect(stored.find((row) => row.table_name === "hosts")?.state_hash).toBe(
				`rsh2:${cold.hashes.get("s1")}`,
			);
			expect(stored.find((row) => row.table_name === "semantic_memory")?.state_hash).toMatch(
				/^[0-9a-f]{64}$/,
			);
			db.close();
		});

		test("a pre-upgrade cached hosts hash is a miss, so it cannot mask heartbeat-only drift", () => {
			const local = createCoreTestDb();
			const remote = createCoreTestDb();
			insertHost(local, "msi", "2026-12-01T23:00:27.130Z");
			insertHost(remote, "msi", "2026-12-02T00:10:00.000Z");
			// Both replicas carry the old recipe's entry, which ignored modified_at and
			// so is identical on both sides despite the heartbeat gap.
			for (const db of [local, remote]) {
				const legacy = computeRowStateHash(hostRow(db, "msi"));
				db.run(
					"INSERT INTO row_state_hashes (table_name, pk, state_hash, hashed_at) VALUES ('hosts', 'msi', ?, '2026-12-01T23:02:18Z')",
					[legacy],
				);
			}
			const localResult = getCachedRowStateHashes(local, "hosts", ["msi"]);
			const remoteResult = getCachedRowStateHashes(remote, "hosts", ["msi"]);
			expect(localResult.cacheMissCount).toBe(1);
			expect(localResult.hashes.get("msi")).not.toBe(remoteResult.hashes.get("msi"));
			expect(computeTableStateDigest(local, "hosts").digest).not.toBe(
				computeTableStateDigest(remote, "hosts").digest,
			);
			// The miss rewrote the entry in the current format, so the next read hits.
			expect(getCachedRowStateHashes(local, "hosts", ["msi"]).cacheHitCount).toBe(1);
			local.close();
			remote.close();
		});

		test("a heartbeat UPDATE moves the hosts table-state digest", () => {
			const db = createCoreTestDb();
			insertHost(db, "hub", "2026-12-01T23:00:51.553Z");
			const before = computeTableStateDigest(db, "hosts").digest;
			db.run("UPDATE hosts SET modified_at = '2026-12-02T00:00:00.000Z' WHERE site_id = 'hub'");
			expect(computeTableStateDigest(db, "hosts").digest).not.toBe(before);
			db.close();
		});
	});
});
