import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import type { SyncedTableName } from "@bound/shared";
import { CONSISTENCY_TABLES, getPkColumn, SYNCED_TABLE_NAMES } from "../change-log";
import {
	computeTableBucketDigests,
	computeTableStateDigest,
	getBackfillableEntriesSorted,
	getBucketScopePage,
	mergeDiffEntries,
	mismatchedBuckets,
} from "../consistency";
import { bucketSqlExpression, computePkBucket } from "../row-buckets";
import { getCachedRowStateHashes } from "../row-hash-cache";
import { applySchema } from "../schema";

/**
 * #437: the routing-preference tables join the consistency set. Their primary
 * keys are not `id`, so every digest, bucket, and invalidation path must key
 * off the table's own PK column.
 */

const MODIFIED = "2026-01-01T00:00:00.000Z";

const ROUTING_TABLES = [
	{
		table: "model_routing_rules",
		pk: "logical_model",
		insert: (db: Database, pk: string, value: string, modifiedAt = MODIFIED) =>
			db.run(
				"INSERT INTO model_routing_rules (logical_model, route_order, fallback_policy, deleted, modified_at) VALUES (?, ?, NULL, 0, ?)",
				[pk, JSON.stringify([value]), modifiedAt],
			),
		update: (db: Database, pk: string, value: string) =>
			db.run(
				"UPDATE model_routing_rules SET route_order = ?, modified_at = '2026-02-01T00:00:00.000Z' WHERE logical_model = ?",
				[JSON.stringify([value]), pk],
			),
	},
	{
		table: "route_drains",
		pk: "route_id",
		insert: (db: Database, pk: string, value: string, modifiedAt = MODIFIED) =>
			db.run(
				"INSERT INTO route_drains (route_id, drained_at, reason, deleted, modified_at) VALUES (?, ?, ?, 0, ?)",
				[pk, MODIFIED, value, modifiedAt],
			),
		update: (db: Database, pk: string, value: string) =>
			db.run(
				"UPDATE route_drains SET reason = ?, modified_at = '2026-02-01T00:00:00.000Z' WHERE route_id = ?",
				[value, pk],
			),
	},
	{
		table: "model_aliases",
		pk: "provider_key",
		insert: (db: Database, pk: string, value: string, modifiedAt = MODIFIED) =>
			db.run(
				"INSERT INTO model_aliases (provider_key, logical_model, deleted, modified_at) VALUES (?, ?, 0, ?)",
				[pk, value, modifiedAt],
			),
		update: (db: Database, pk: string, value: string) =>
			db.run(
				"UPDATE model_aliases SET logical_model = ?, modified_at = '2026-02-01T00:00:00.000Z' WHERE provider_key = ?",
				[value, pk],
			),
	},
] as const;

function freshDb(): Database {
	const db = new Database(":memory:");
	applySchema(db);
	return db;
}

const LEGACY_TABLES = [
	"users",
	"hosts",
	"cluster_config",
	"threads",
	"messages",
	"turns",
	"semantic_memory",
	"memory_edges",
	"tasks",
	"files",
	"advisories",
	"skills",
];

describe("routing tables in CONSISTENCY_TABLES (#437)", () => {
	it("appends the routing tables after the legacy set so peer table indexes stay stable", () => {
		expect(CONSISTENCY_TABLES.slice(0, LEGACY_TABLES.length)).toEqual(LEGACY_TABLES);
		expect(CONSISTENCY_TABLES.slice(LEGACY_TABLES.length)).toEqual([
			"model_routing_rules",
			"route_drains",
			"model_aliases",
			"credentials",
			"mcp_auth_challenges",
			"api_usage",
			"agents",
			"connector_handles",
			"webhooks",
			"rss_feeds",
			"checks",
			"client_sessions",
		]);
	});

	it("covers every synced table exactly once", () => {
		expect([...CONSISTENCY_TABLES].sort()).toEqual([...SYNCED_TABLE_NAMES].sort());
	});

	for (const spec of ROUTING_TABLES) {
		const table = spec.table as SyncedTableName;

		describe(table, () => {
			it(`keys off ${spec.pk}, with a bucket index and invalidation triggers`, () => {
				expect(getPkColumn(table)).toBe(spec.pk);
				const db = freshDb();
				const index = db
					.query("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?")
					.get(`idx_${table}_digest_bucket`) as { sql: string } | null;
				expect(index?.sql).toContain(spec.pk);
				const triggers = (
					db
						.query("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ?")
						.all(table) as Array<{ name: string }>
				).map((row) => row.name);
				for (const op of ["insert", "update", "delete"]) {
					expect(triggers).toContain(`rsh_inv_${table}_${op}`);
					expect(triggers).toContain(`tbd_inv_${table}_${op}`);
				}
			});

			it("bucket-scoped reads use the digest index instead of a table scan", () => {
				const db = freshDb();
				const plan = db
					.query(
						`EXPLAIN QUERY PLAN SELECT ${spec.pk} FROM ${table} WHERE ${bucketSqlExpression(spec.pk)} = ? ORDER BY ${spec.pk}`,
					)
					.all(3) as Array<{ detail: string }>;
				expect(plan.some((step) => step.detail.includes(`idx_${table}_digest_bucket`))).toBe(true);
			});

			it("digests equal tables equally and detect a value change", () => {
				const a = freshDb();
				const b = freshDb();
				for (const db of [a, b]) {
					for (let i = 0; i < 10; i++) spec.insert(db, `key-${i}`, `value-${i}`);
				}
				expect(computeTableStateDigest(a, table).digest).toBe(
					computeTableStateDigest(b, table).digest,
				);
				expect(computeTableStateDigest(a, table).rowCount).toBe(10);
				const before = computeTableBucketDigests(a, table).digests;
				expect(before).toEqual(computeTableBucketDigests(b, table).digests);

				spec.update(b, "key-3", "changed");
				expect(computeTableStateDigest(a, table).digest).not.toBe(
					computeTableStateDigest(b, table).digest,
				);
				expect(mismatchedBuckets(before, computeTableBucketDigests(b, table).digests)).toEqual([
					computePkBucket("key-3"),
				]);
			});

			it("a write invalidates only the cached row hash and bucket digest it touches", () => {
				const db = freshDb();
				spec.insert(db, "key-a", "one");
				spec.insert(db, "key-b", "two");
				getCachedRowStateHashes(db, table, ["key-a", "key-b"]);
				computeTableBucketDigests(db, table);
				const cachedPks = () =>
					(
						db
							.query("SELECT pk FROM row_state_hashes WHERE table_name = ? ORDER BY pk")
							.all(table) as Array<{ pk: string }>
					).map((row) => row.pk);
				const cachedBuckets = () =>
					(
						db
							.query("SELECT bucket FROM table_bucket_digests WHERE table_name = ?")
							.all(table) as Array<{ bucket: number }>
					).map((row) => row.bucket);
				expect(cachedPks()).toEqual(["key-a", "key-b"]);
				const bucket = computePkBucket("key-a");
				expect(cachedBuckets()).toContain(bucket);

				spec.update(db, "key-a", "edited");
				expect(cachedPks()).toEqual(["key-b"]);
				expect(cachedBuckets()).not.toContain(bucket);

				const fresh = computeTableBucketDigests(db, table);
				expect(fresh.recomputedBuckets).toBe(1);
			});

			it("advertises entries and bucket pages keyed by the table PK", () => {
				const db = freshDb();
				spec.insert(db, "key-b", "two", "2026-01-02T00:00:00.000Z");
				spec.insert(db, "key-a", "one");
				const entries = getBackfillableEntriesSorted(db, table);
				expect(entries.map((entry) => entry.pk)).toEqual(["key-a", "key-b"]);
				expect(entries[1].modified_at).toBe("2026-01-02T00:00:00.000Z");
				expect(entries.every((entry) => entry.hash.length > 0)).toBe(true);

				const bucket = computePkBucket("key-a");
				const page = getBucketScopePage(db, table, [bucket], {}, 100);
				expect(page.map((row) => row.pk)).toContain("key-a");
				expect(page.every((row) => row.bucket === bucket)).toBe(true);
				expect(getBackfillableEntriesSorted(db, table, [bucket]).map((e) => e.pk)).toContain(
					"key-a",
				);
			});
		});
	}
});

describe("mcp_auth_challenges in CONSISTENCY_TABLES", () => {
	const table = "mcp_auth_challenges" as SyncedTableName;

	function insertChallenge(db: Database, id: string, status: string, modifiedAt = MODIFIED): void {
		db.run(
			`INSERT INTO mcp_auth_challenges (id, server_name, owning_site_id, server_url, scope_demand, granted_scopes, resource_metadata_hint, client_id, status, failure_reason, deleted, modified_at)
			 VALUES (?, 'mcp-voting', 'hub-site', 'https://example.test/mcp', '[]', '[]', NULL, NULL, ?, NULL, 0, ?)`,
			[id, status, modifiedAt],
		);
	}

	it("is appended after credentials, ahead of api_usage (#615)", () => {
		const index = CONSISTENCY_TABLES.indexOf("mcp_auth_challenges");
		expect(CONSISTENCY_TABLES.slice(index - 1, index + 2)).toEqual([
			"credentials",
			"mcp_auth_challenges",
			"api_usage",
		]);
	});

	it("has a digest bucket index and bucket-digest invalidation triggers", () => {
		expect(getPkColumn(table)).toBe("id");
		const db = freshDb();
		const index = db
			.query("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?")
			.get("idx_mcp_auth_challenges_digest_bucket") as { sql: string } | null;
		expect(index?.sql).toContain("id");
		const triggers = (
			db
				.query("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ?")
				.all(table) as Array<{ name: string }>
		).map((row) => row.name);
		for (const op of ["insert", "update", "delete"]) {
			expect(triggers).toContain(`rsh_inv_mcp_auth_challenges_${op}`);
			expect(triggers).toContain(`tbd_inv_mcp_auth_challenges_${op}`);
		}
	});

	it("detects a stale pending row against a newer resolved row", () => {
		const spoke = freshDb();
		const hub = freshDb();
		insertChallenge(spoke, "challenge-1", "pending");
		insertChallenge(hub, "challenge-1", "resolved", "2026-02-01T00:00:00.000Z");

		expect(computeTableStateDigest(spoke, table).digest).not.toBe(
			computeTableStateDigest(hub, table).digest,
		);
		expect(
			mismatchedBuckets(
				computeTableBucketDigests(spoke, table).digests,
				computeTableBucketDigests(hub, table).digests,
			),
		).toEqual([computePkBucket("challenge-1")]);

		const diff = mergeDiffEntries(
			getBackfillableEntriesSorted(spoke, table),
			getBackfillableEntriesSorted(hub, table),
		);
		expect(diff.remoteNewerMismatch).toEqual(["challenge-1"]);
		expect(diff.localNewerMismatch).toEqual([]);
		expect(diff.matching).toBe(0);
	});
});
