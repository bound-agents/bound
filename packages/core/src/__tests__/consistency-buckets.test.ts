import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import {
	BUCKET_DIGEST_MAX_AGE_MS,
	computeTableBucketDigests,
	getBackfillableEntriesSorted,
	getBucketScopePage,
	isBucketScope,
	isTableBucketDigests,
	mismatchedBuckets,
	refreshTableBucketDigests,
	summarizeBucketDigests,
} from "../consistency";
import { applyMetricsSchema } from "../metrics-schema";
import { bucketSqlExpression, computePkBucket, TABLE_DIGEST_BUCKET_COUNT } from "../row-buckets";
import { getCachedRowStateHashes } from "../row-hash-cache";
import { applySchema, installRowHashInvalidationTriggers } from "../schema";

const NOW = Date.parse("2026-12-03T12:00:00.000Z");

function insertMessage(db: Database, id: string, role = "user", content = "content"): void {
	db.run(
		"INSERT INTO messages (id, thread_id, role, content, created_at, modified_at, host_origin, deleted) VALUES (?, 'thread-1', ?, ?, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 'hub', 0)",
		[id, role, content],
	);
}

function freshDb(): Database {
	const db = new Database(":memory:");
	applySchema(db);
	return db;
}

/** A PK whose bucket is `bucket`, deterministic per (bucket, n). */
function pkInBucket(bucket: number, n: number): string {
	for (let i = 0; ; i++) {
		const pk = `msg-${n}-${i}`;
		if (computePkBucket(pk) === bucket) return pk;
	}
}

describe("digest bucket function (#410)", () => {
	it("the TypeScript bucket matches the SQLite expression for every kind of PK", () => {
		const db = new Database(":memory:");
		const pks = [
			"",
			"a",
			"ab",
			"abc",
			"abcd",
			"é",
			"😀",
			"x😀y",
			"kéy😀z",
			"12345",
			"0",
			crypto.randomUUID(),
			"site-id-hex-0123456789abcdef",
		];
		for (let i = 0; i < 500; i++) pks.push(crypto.randomUUID());
		for (const pk of pks) {
			const row = db.query(`SELECT ${bucketSqlExpression("?1")} AS bucket`).get(pk) as {
				bucket: number;
			};
			expect(row.bucket).toBe(computePkBucket(pk));
			expect(row.bucket).toBeGreaterThanOrEqual(0);
			expect(row.bucket).toBeLessThan(TABLE_DIGEST_BUCKET_COUNT);
		}
	});

	it("reuses the digest's row hash for a key containing embedded NUL", () => {
		using db = freshDb();
		const pk = "\0a";
		insertMessage(db, pk);
		const digest = computeTableBucketDigests(db, "messages", { now: NOW });
		expect(digest.rowCounts[0]).toBe(1);
		expect(computeTableBucketDigests(db, "messages", { now: NOW, force: true }).cacheHitCount).toBe(
			1,
		);
	});

	it("spreads random UUIDs across every bucket", () => {
		const counts = new Array<number>(TABLE_DIGEST_BUCKET_COUNT).fill(0);
		for (let i = 0; i < 20_000; i++) counts[computePkBucket(crypto.randomUUID())]++;
		const expected = 20_000 / TABLE_DIGEST_BUCKET_COUNT;
		expect(Math.min(...counts)).toBeGreaterThan(expected * 0.6);
		expect(Math.max(...counts)).toBeLessThan(expected * 1.4);
	});

	it("bucket-scoped reads use the covering expression index instead of a table scan or table lookups", () => {
		const db = freshDb();
		const msgPlan = db
			.query(
				`EXPLAIN QUERY PLAN SELECT id FROM messages WHERE role != 'system' AND ${bucketSqlExpression("id")} = ? ORDER BY id`,
			)
			.all(3) as Array<{ detail: string }>;
		expect(
			msgPlan.some((step) => step.detail.includes("COVERING INDEX idx_messages_digest_bucket")),
		).toBe(true);

		const pagePlan = db
			.query(
				`EXPLAIN QUERY PLAN SELECT id AS pk, modified_at, ${bucketSqlExpression("id")} AS bucket FROM messages WHERE role != 'system' AND ${bucketSqlExpression("id")} IN (1, 3) ORDER BY ${bucketSqlExpression("id")} ASC, id ASC LIMIT 100`,
			)
			.all() as Array<{ detail: string }>;
		expect(
			pagePlan.some((step) => step.detail.includes("COVERING INDEX idx_messages_digest_bucket")),
		).toBe(true);

		const rshPlan = db
			.query(
				"EXPLAIN QUERY PLAN SELECT pk, state_hash FROM row_state_hashes WHERE table_name = ? AND bucket = ? ORDER BY pk ASC",
			)
			.all("messages", 3) as Array<{ detail: string }>;
		expect(
			rshPlan.some((step) => step.detail.includes("COVERING INDEX idx_row_state_hashes_bucket")),
		).toBe(true);
	});
});

describe("bucketed table digests (#410)", () => {
	let db: Database;

	beforeEach(() => {
		db = freshDb();
		for (let i = 0; i < 300; i++) insertMessage(db, `m-${i}`);
	});

	it("covers exactly the rows getBackfillableEntriesSorted returns", () => {
		insertMessage(db, "sys-1", "system");
		const digests = computeTableBucketDigests(db, "messages", { now: NOW });
		const entries = getBackfillableEntriesSorted(db, "messages");
		expect(digests.digests).toHaveLength(TABLE_DIGEST_BUCKET_COUNT);
		expect(digests.rowCounts.reduce((sum, count) => sum + count, 0)).toBe(entries.length);
		expect(entries.some((entry) => entry.pk === "sys-1")).toBe(false);
		const allBuckets = Array.from({ length: TABLE_DIGEST_BUCKET_COUNT }, (_, bucket) => bucket);
		expect(getBackfillableEntriesSorted(db, "messages", allBuckets)).toEqual(entries);
		for (let bucket = 0; bucket < TABLE_DIGEST_BUCKET_COUNT; bucket++) {
			const scoped = getBackfillableEntriesSorted(db, "messages", [bucket]);
			expect(scoped.length).toBe(digests.rowCounts[bucket]);
			expect(scoped.every((entry) => computePkBucket(entry.pk) === bucket)).toBe(true);
		}
	});

	it("excludes role='system' messages so they never break digest equality", () => {
		const other = freshDb();
		for (let i = 0; i < 300; i++) insertMessage(other, `m-${i}`);
		insertMessage(db, "sys-only-here", "system");
		expect(computeTableBucketDigests(db, "messages", { now: NOW }).digests).toEqual(
			computeTableBucketDigests(other, "messages", { now: NOW }).digests,
		);
	});

	it("reuses cached bucket digests without re-walking rows", () => {
		const first = computeTableBucketDigests(db, "messages", { now: NOW });
		expect(first.recomputedBuckets).toBe(TABLE_DIGEST_BUCKET_COUNT);
		const second = computeTableBucketDigests(db, "messages", { now: NOW + 1000 });
		expect(second.recomputedBuckets).toBe(0);
		expect(second.cacheHitCount + second.cacheMissCount).toBe(0);
		expect(second.digests).toEqual(first.digests);
		expect(second.rowCounts).toEqual(first.rowCounts);
	});

	it("a one-row change dirties only that row's bucket", () => {
		const before = computeTableBucketDigests(db, "messages", { now: NOW });
		db.run("UPDATE messages SET content = 'edited' WHERE id = 'm-42'");
		const after = computeTableBucketDigests(db, "messages", { now: NOW });
		expect(after.recomputedBuckets).toBe(1);
		expect(mismatchedBuckets(before.digests, after.digests)).toEqual([computePkBucket("m-42")]);
	});

	it("inserts and physical deletes invalidate their bucket, raw SQL included", () => {
		const before = computeTableBucketDigests(db, "messages", { now: NOW });
		insertMessage(db, "brand-new");
		db.run("DELETE FROM messages WHERE id = 'm-7'");
		const after = computeTableBucketDigests(db, "messages", { now: NOW });
		const expected = [...new Set([computePkBucket("brand-new"), computePkBucket("m-7")])].sort(
			(a, b) => a - b,
		);
		expect(after.recomputedBuckets).toBe(expected.length);
		expect(mismatchedBuckets(before.digests, after.digests)).toEqual(expected);
	});

	it("a role flip into or out of 'system' changes the bucket digest", () => {
		const before = computeTableBucketDigests(db, "messages", { now: NOW });
		db.run("UPDATE messages SET role = 'system' WHERE id = 'm-9'");
		const hidden = computeTableBucketDigests(db, "messages", { now: NOW });
		const bucket = computePkBucket("m-9");
		expect(mismatchedBuckets(before.digests, hidden.digests)).toEqual([bucket]);
		expect(hidden.rowCounts[bucket]).toBe((before.rowCounts[bucket] ?? 0) - 1);
	});

	it("expired or forced digests are recomputed, so a missed invalidation cannot hide drift forever", () => {
		const truth = computeTableBucketDigests(db, "messages", { now: NOW });
		// Simulate a missed invalidation: the stored digest no longer matches rows.
		db.run(
			"UPDATE table_bucket_digests SET digest = ? WHERE table_name = 'messages' AND bucket = 5",
			[`b1:${"0".repeat(64)}`],
		);
		const stale = computeTableBucketDigests(db, "messages", { now: NOW + 1 });
		expect(stale.digests[5]).toBe(`b1:${"0".repeat(64)}`);
		const forced = computeTableBucketDigests(db, "messages", { now: NOW + 2, force: true });
		expect(forced.recomputedBuckets).toBe(TABLE_DIGEST_BUCKET_COUNT);
		expect(forced.digests).toEqual(truth.digests);

		db.run(
			"UPDATE table_bucket_digests SET digest = ? WHERE table_name = 'messages' AND bucket = 5",
			[`b1:${"0".repeat(64)}`],
		);
		const expired = computeTableBucketDigests(db, "messages", {
			now: NOW + 2 + BUCKET_DIGEST_MAX_AGE_MS + 1,
		});
		expect(expired.recomputedBuckets).toBe(TABLE_DIGEST_BUCKET_COUNT);
		expect(expired.digests).toEqual(truth.digests);
	});

	it("a malformed stored digest is treated as dirty", () => {
		computeTableBucketDigests(db, "messages", { now: NOW });
		db.run(
			"UPDATE table_bucket_digests SET digest = 'garbage' WHERE table_name = 'messages' AND bucket = 2",
		);
		expect(computeTableBucketDigests(db, "messages", { now: NOW }).recomputedBuckets).toBe(1);
	});

	it("equal tables summarize equal; any bucket difference changes the summary", () => {
		const other = freshDb();
		for (let i = 0; i < 300; i++) insertMessage(other, `m-${i}`);
		const left = computeTableBucketDigests(db, "messages", { now: NOW }).digests;
		const right = computeTableBucketDigests(other, "messages", { now: NOW }).digests;
		expect(summarizeBucketDigests(left)).toBe(summarizeBucketDigests(right));
		other.run("UPDATE messages SET content = 'x' WHERE id = 'm-1'");
		const changed = computeTableBucketDigests(other, "messages", { now: NOW }).digests;
		expect(summarizeBucketDigests(changed)).not.toBe(summarizeBucketDigests(left));
		expect(mismatchedBuckets(left, changed)).toEqual([computePkBucket("m-1")]);
	});

	it("records each row's bucket in row_state_hashes", () => {
		computeTableBucketDigests(db, "messages", { now: NOW });
		const rows = db
			.query("SELECT pk, bucket FROM row_state_hashes WHERE table_name = 'messages'")
			.all() as Array<{ pk: string; bucket: number }>;
		expect(rows).toHaveLength(300);
		expect(rows.every((row) => row.bucket === computePkBucket(row.pk))).toBe(true);
	});
});

describe("bucket digest rebuild locking", () => {
	/** Two WAL connections to one file DB; `reader` never waits for a lock. */
	function withTwoConnections(run: (writer: Database, reader: Database) => void): void {
		const dir = mkdtempSync(join(tmpdir(), "bound-bucket-lock-"));
		const path = join(dir, "bound.db");
		const writer = new Database(path);
		const reader = new Database(path);
		try {
			writer.run("PRAGMA journal_mode = WAL");
			writer.run("PRAGMA busy_timeout = 0");
			reader.run("PRAGMA busy_timeout = 0");
			applySchema(writer);
			for (let i = 0; i < 300; i++) insertMessage(writer, `m-${i}`);
			run(writer, reader);
		} finally {
			reader.close();
			writer.close();
			cleanupTmpDirSync(dir);
		}
	}

	/**
	 * Counts outermost transactions run. Nested ones (savepoints, such as the
	 * row-hash cache fill) and Bun's internal re-entry are not counted.
	 */
	function countTransactions(db: Database): { readonly count: number } {
		const original = db.transaction.bind(db);
		const counter = { count: 0 };
		const wrapped = new WeakSet<object>();
		let depth = 0;
		db.transaction = ((fn: Parameters<Database["transaction"]>[0]) => {
			if (wrapped.has(fn)) return original(fn);
			const body = ((...args: unknown[]) => {
				if (depth === 0) counter.count++;
				depth++;
				try {
					return fn(...args);
				} finally {
					depth--;
				}
			}) as typeof fn;
			wrapped.add(body);
			return original(body);
		}) as Database["transaction"];
		return counter;
	}

	it("serves an all-fresh table without taking the write lock", () => {
		withTwoConnections((writer, reader) => {
			const first = computeTableBucketDigests(reader, "messages", { now: NOW });
			writer.run("BEGIN IMMEDIATE");
			try {
				const second = computeTableBucketDigests(reader, "messages", { now: NOW + 1000 });
				expect(second.recomputedBuckets).toBe(0);
				expect(second.digests).toEqual(first.digests);
			} finally {
				writer.run("ROLLBACK");
			}
		});
	});

	it("rebuilds each dirty bucket in its own short transaction", () => {
		const db = freshDb();
		for (let i = 0; i < 300; i++) insertMessage(db, `m-${i}`);
		const transactions = countTransactions(db);
		const cold = computeTableBucketDigests(db, "messages", { now: NOW });
		expect(cold.recomputedBuckets).toBe(TABLE_DIGEST_BUCKET_COUNT);
		expect(transactions.count).toBe(TABLE_DIGEST_BUCKET_COUNT);

		db.run("UPDATE messages SET content = 'edited' WHERE id = 'm-42'");
		computeTableBucketDigests(db, "messages", { now: NOW });
		expect(transactions.count).toBe(TABLE_DIGEST_BUCKET_COUNT + 1);

		// All buckets fresh: no transaction at all.
		computeTableBucketDigests(db, "messages", { now: NOW });
		expect(transactions.count).toBe(TABLE_DIGEST_BUCKET_COUNT + 1);
	});

	it("a budgeted refresh releases the write lock between batches", () => {
		withTwoConnections((writer, reader) => {
			const truth = computeTableBucketDigests(writer, "messages", { now: NOW, force: true });
			reader.run("DELETE FROM table_bucket_digests");

			let remaining = TABLE_DIGEST_BUCKET_COUNT;
			let rounds = 0;
			while (remaining > 0) {
				const step = refreshTableBucketDigests(reader, "messages", { maxBuckets: 8, now: NOW });
				expect(step.recomputedBuckets).toBe(8);
				expect(step.remainingBuckets).toBe(remaining - 8);
				remaining = step.remainingBuckets;
				rounds++;
				// Between batches another connection can take the write lock at once.
				writer.run("BEGIN IMMEDIATE");
				writer.run("ROLLBACK");
			}
			expect(rounds).toBe(TABLE_DIGEST_BUCKET_COUNT / 8);
			const warmed = computeTableBucketDigests(reader, "messages", { now: NOW });
			expect(warmed.recomputedBuckets).toBe(0);
			expect(warmed.digests).toEqual(truth.digests);
			expect(
				refreshTableBucketDigests(reader, "messages", { maxBuckets: 8, now: NOW }),
			).toMatchObject({ recomputedBuckets: 0, remainingBuckets: 0 });
		});
	});

	it("rejects a non-positive refresh budget", () => {
		const db = freshDb();
		expect(() => refreshTableBucketDigests(db, "messages", { maxBuckets: 0 })).toThrow(RangeError);
	});
});

describe("bucket-scoped pages (#410)", () => {
	it("cursor pages and offset pages walk the same (bucket, pk)-ordered row set", () => {
		const db = freshDb();
		const scope = [3, 17, 40];
		for (const bucket of scope)
			for (let n = 0; n < 7; n++) insertMessage(db, pkInBucket(bucket, n));
		for (let i = 0; i < 50; i++) insertMessage(db, `noise-${i}`);
		insertMessage(db, pkInBucket(17, 99), "system");

		const expected = getBackfillableEntriesSorted(db, "messages", scope)
			.map((entry) => ({ bucket: computePkBucket(entry.pk), pk: entry.pk }))
			.sort((a, b) => a.bucket - b.bucket || (a.pk < b.pk ? -1 : a.pk > b.pk ? 1 : 0));

		const viaCursor: Array<{ bucket: number; pk: string }> = [];
		let after: { bucket: number; pk: string } | undefined;
		for (;;) {
			const page = getBucketScopePage(db, "messages", scope, { after }, 4);
			viaCursor.push(...page.map((row) => ({ bucket: row.bucket, pk: row.pk })));
			if (page.length < 4) break;
			const last = page.at(-1);
			if (!last) break;
			after = { bucket: last.bucket, pk: last.pk };
		}
		expect(viaCursor).toEqual(expected);

		const viaOffset = getBucketScopePage(db, "messages", scope, { offset: 5 }, 100).map((row) => ({
			bucket: row.bucket,
			pk: row.pk,
		}));
		expect(viaOffset).toEqual(expected.slice(5));
	});

	it("rejects non-canonical scopes", () => {
		expect(isBucketScope([1, 2, 3])).toBe(true);
		expect(isBucketScope([])).toBe(false);
		expect(isBucketScope([2, 1])).toBe(false);
		expect(isBucketScope([1, 1])).toBe(false);
		expect(isBucketScope([TABLE_DIGEST_BUCKET_COUNT])).toBe(false);
		expect(isBucketScope([1.5])).toBe(false);
		expect(isBucketScope("1")).toBe(false);
		const db = freshDb();
		expect(() => getBucketScopePage(db, "messages", [2, 1], {}, 10)).toThrow();
	});

	it("rejects a digest list with just one hole", () => {
		const digests = Array.from({ length: TABLE_DIGEST_BUCKET_COUNT }, () => `b1:${"a".repeat(64)}`);
		delete digests[0];
		expect(isTableBucketDigests(digests)).toBe(false);
	});

	it("validates bucket digest lists", () => {
		const good = new Array(TABLE_DIGEST_BUCKET_COUNT).fill(`b1:${"a".repeat(64)}`);
		expect(isTableBucketDigests(good)).toBe(true);
		expect(isTableBucketDigests(good.slice(1))).toBe(false);
		expect(isTableBucketDigests([...good.slice(1), "v1:bad"])).toBe(false);
		expect(isTableBucketDigests({})).toBe(false);
	});
});

describe("row_state_hashes bucket migration (#410)", () => {
	it("adds and backfills the bucket column on a pre-#410 cache", () => {
		const db = new Database(":memory:");
		db.run(`CREATE TABLE row_state_hashes (
			table_name TEXT NOT NULL, pk TEXT NOT NULL, state_hash TEXT NOT NULL, hashed_at TEXT NOT NULL,
			PRIMARY KEY (table_name, pk)
		) STRICT, WITHOUT ROWID`);
		for (const pk of ["alpha", "beta", "m-1", crypto.randomUUID()]) {
			db.run("INSERT INTO row_state_hashes VALUES ('messages', ?, 'h', 'now')", [pk]);
		}
		// Record the current messages column set so the cache is not discarded as
		// one of unknown provenance; this test covers only the bucket backfill.
		const reference = new Database(":memory:");
		applySchema(reference);
		const recorded = reference
			.query("SELECT columns FROM row_state_hash_schemas WHERE table_name = 'messages'")
			.get() as { columns: string };
		reference.close();
		db.run(
			"CREATE TABLE row_state_hash_schemas (table_name TEXT PRIMARY KEY, columns TEXT NOT NULL, recorded_at TEXT NOT NULL) STRICT, WITHOUT ROWID",
		);
		db.run("INSERT INTO row_state_hash_schemas VALUES ('messages', ?, 'now')", [recorded.columns]);
		applySchema(db);
		installRowHashInvalidationTriggers(db);
		const rows = db.query("SELECT pk, bucket FROM row_state_hashes").all() as Array<{
			pk: string;
			bucket: number;
		}>;
		expect(rows).toHaveLength(4);
		expect(rows.every((row) => row.bucket === computePkBucket(row.pk))).toBe(true);
		const indexes = db
			.query(
				"SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'row_state_hashes'",
			)
			.all() as Array<{ name: string }>;
		expect(indexes.map((index) => index.name)).toContain("idx_row_state_hashes_bucket");
	});

	it("upgrades legacy non-covering bucket indexes on messages and row_state_hashes", () => {
		using db = freshDb();
		db.run("DROP INDEX idx_row_state_hashes_bucket");
		db.run("CREATE INDEX idx_row_state_hashes_bucket ON row_state_hashes (table_name, bucket, pk)");
		db.run("DROP INDEX idx_messages_digest_bucket");
		db.run(
			`CREATE INDEX idx_messages_digest_bucket ON messages (${bucketSqlExpression("id")}, id)`,
		);

		installRowHashInvalidationTriggers(db);

		const rshIdx = db
			.query<{ sql: string }, []>(
				"SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_row_state_hashes_bucket'",
			)
			.get();
		expect(rshIdx?.sql).toContain("state_hash");

		const msgIdx = db
			.query<{ sql: string }, []>(
				"SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_messages_digest_bucket'",
			)
			.get();
		expect(msgIdx?.sql).toContain("role");
		expect(msgIdx?.sql).toContain("modified_at");
	});

	it("upgrades a legacy non-covering bucket index on other consistency tables (#649)", () => {
		using db = freshDb();
		applyMetricsSchema(db);
		installRowHashInvalidationTriggers(db);
		db.run("DROP INDEX idx_turns_digest_bucket");
		db.run(`CREATE INDEX idx_turns_digest_bucket ON turns (${bucketSqlExpression("id")}, id)`);

		installRowHashInvalidationTriggers(db);

		const turnsIdx = db
			.query<{ sql: string }, []>(
				"SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_turns_digest_bucket'",
			)
			.get();
		expect(turnsIdx?.sql).toContain("modified_at");
	});
});

describe("bucket-scoped reads stay index-bounded on large tables (#649)", () => {
	function pagePlan(db: Database, table: string, pk: string, ordering: string): string[] {
		const expr = bucketSqlExpression(pk);
		return (
			db
				.query(
					`EXPLAIN QUERY PLAN SELECT ${pk} AS pk, ${ordering}, ${expr} AS bucket FROM ${table} WHERE ${expr} IN (1, 3) ORDER BY ${expr} ASC, ${pk} ASC LIMIT 100`,
				)
				.all() as Array<{ detail: string }>
		).map((step) => step.detail);
	}

	it("a turns bucket page is a covering-index scan", () => {
		using db = freshDb();
		applyMetricsSchema(db);
		installRowHashInvalidationTriggers(db);
		expect(
			pagePlan(db, "turns", "id", "modified_at").some((detail) =>
				detail.includes("COVERING INDEX idx_turns_digest_bucket"),
			),
		).toBe(true);
	});

	it("a credentials bucket page covers its generation ordering key", () => {
		using db = freshDb();
		expect(
			pagePlan(
				db,
				"credentials",
				"id",
				"printf('%020d|%s|%s', generation, modified_at, updated_by) AS modified_at",
			).some((detail) => detail.includes("COVERING INDEX idx_credentials_digest_bucket")),
		).toBe(true);
	});

	/** Wrap `db` so every SQL text it prepares is recorded. */
	function recordingDb(db: Database): { db: Database; sql: string[] } {
		const sql: string[] = [];
		const proxy = new Proxy(db, {
			get(target, property, receiver) {
				if (property === "query") {
					return (text: string) => {
						sql.push(text);
						return target.query(text);
					};
				}
				const value = Reflect.get(target, property, receiver);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		return { db: proxy, sql };
	}

	it("bucket-scoped entries read row_state_hashes per bucket, never by a table-wide PK range", () => {
		using db = freshDb();
		for (let i = 0; i < 400; i++) insertMessage(db, crypto.randomUUID());
		getBackfillableEntriesSorted(db, "messages");
		const buckets = [2, 9, 40];
		const recorder = recordingDb(db);
		const entries = getBackfillableEntriesSorted(recorder.db, "messages", buckets);

		expect(entries.length).toBeGreaterThan(0);
		expect(entries.every((entry) => buckets.includes(computePkBucket(entry.pk)))).toBe(true);
		const cacheReads = recorder.sql.filter((text) => text.includes("FROM row_state_hashes"));
		expect(cacheReads.length).toBeGreaterThan(0);
		expect(cacheReads.every((text) => text.includes("bucket = ?"))).toBe(true);
		const plan = db
			.query(`EXPLAIN QUERY PLAN ${cacheReads[0]}`)
			.all("messages", 2, "a", "b") as Array<{ detail: string }>;
		expect(plan.some((step) => step.detail.includes("idx_row_state_hashes_bucket"))).toBe(true);
	});

	it("a bucket-scoped page resolves cached hashes from its own buckets only", () => {
		using db = freshDb();
		for (let i = 0; i < 400; i++) insertMessage(db, crypto.randomUUID());
		getBackfillableEntriesSorted(db, "messages");
		const page = getBucketScopePage(db, "messages", [5, 6], {}, 1000);
		const result = getCachedRowStateHashes(
			db,
			"messages",
			page.map((row) => row.pk),
			"by-pk",
		);
		expect(result.cacheMissCount).toBe(0);
		expect(result.cacheHitCount).toBe(page.length);
		expect(result.hashes.size).toBe(page.length);
	});
});
