import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import fc from "fast-check";
import { insertRow, softDelete, updateRow, updateRowIf, withTx } from "../change-log";
import {
	compareAllTables,
	computeTableBucketDigests,
	computeTableStateDigest,
	getBackfillableEntriesSorted,
	getBucketScopePage,
	isTableBucketDigests,
	mergeDiffEntries,
	summarizeBucketDigests,
} from "../consistency";
import { findClusterConfigValueByKey } from "../repositories/cluster-config";
import { bucketSqlExpression, computePkBucket, TABLE_DIGEST_BUCKET_COUNT } from "../row-buckets";
import { getCachedRowStateHashes } from "../row-hash-cache";
import { applySchema } from "../schema";

const stamp = "2026-01-01T00:00:00.000Z";
const now = Date.parse(stamp);
const site = "site";
const keys = ["0", "1", "-1", "", "__proto__", '[",]\n|', "é", "\ue000", "😀", "\0a"];
const key = fc.constantFrom(...keys);
const value = fc.constantFrom("[1]", "[]", "[0,1]", '["|\\n"]');
const sha = (str: string) => createHash("sha256").update(str).digest("hex");
const binary = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));

// SQLite's TEXT substr() counts code points up to the first NUL.
function bucket(pk: string): number {
	let hash = 0;
	for (const char of Array.from(pk.split("\0", 1)[0]).slice(-4)) {
		hash = (hash * 37 + (char.codePointAt(0) ?? 0)) % TABLE_DIGEST_BUCKET_COUNT;
	}
	return hash;
}

function observe(db: Database, state: ReadonlyMap<string, { value: string; deleted: number }>) {
	const hashes = new Map(
		[...state]
			.sort(([a], [b]) => binary(a, b))
			.map(([pk, row]) => [
				pk,
				sha(JSON.stringify({ deleted: row.deleted, key: pk, value: row.value })),
			]),
	);
	const framed = [...hashes].map(([pk, hash]) => ({ pk, line: `${JSON.stringify([pk, hash])}\n` }));
	const expected = Array.from({ length: TABLE_DIGEST_BUCKET_COUNT }, (_, b) =>
		framed.filter(({ pk }) => bucket(pk) === b),
	);
	const actual = computeTableBucketDigests(db, "cluster_config", { now });
	const digests = expected.map((rows) => `b1:${sha(rows.map(({ line }) => line).join(""))}`);
	expect(actual.digests).toEqual(digests);
	expect(actual.rowCounts).toEqual(expected.map((rows) => rows.length));
	expect(summarizeBucketDigests(actual.digests)).toBe(`bt1:${sha(`${digests.join("\n")}\n`)}`);
	const requested = [...keys, "not present", "0"];
	for (const pk of keys) {
		const row = state.get(pk);
		expect(findClusterConfigValueByKey(db, pk)).toEqual(
			row?.deleted === 0 ? { value: row.value } : null,
		);
	}
	const rowCache = getCachedRowStateHashes(db, "cluster_config", requested);
	expect(rowCache.hashes).toEqual(hashes);
	expect(rowCache.cacheHitCount).toBe(hashes.size);
	expect(rowCache.cacheMissCount).toBe(new Set(requested).size - hashes.size);
	for (const [index, rows] of expected.entries()) {
		if (rows.length === 0) continue;
		const pks = rows.map(({ pk }) => pk);
		const scoped = getCachedRowStateHashes(db, "cluster_config", pks, index);
		expect(scoped.cacheHitCount).toBe(pks.length);
		expect(scoped.hashes).toEqual(new Map(pks.map((pk) => [pk, hashes.get(pk)])));
	}
	const flat = computeTableStateDigest(db, "cluster_config", 2);
	expect(flat.rowCount).toBe(state.size);
	expect(flat.digest).toBe(`v1:${sha(framed.map(({ line }) => line).join(""))}`);
}

const op = fc.record({
	kind: fc.constantFrom("put", "put", "insert", "soft-delete", "cas", "abort", "observe"),
	pk: key,
	value,
	before: value,
});

test("cold and warm row hashes agree across the 500-key query boundary", () => {
	using db = new Database(":memory:");
	applySchema(db);
	const pks = Array.from({ length: 501 }, (_, i) => `${i}|\n😀`);
	withTx(db, () => {
		for (const pk of pks)
			insertRow(
				db,
				"cluster_config",
				{ key: pk, value: "[]", modified_at: stamp, deleted: 0 },
				site,
			);
	});
	const expected = new Map(
		pks.map((pk) => [pk, sha(JSON.stringify({ deleted: 0, key: pk, value: "[]" }))]),
	);
	fc.assert(
		fc.property(fc.constantFrom(499, 500, 501), fc.boolean(), (count, reverse) => {
			const query = db.transaction(() => {
				const requested = (reverse ? pks.slice().reverse() : pks).slice(0, count);
				const truth = new Map(requested.map((pk) => [pk, expected.get(pk)]));
				const cold = getCachedRowStateHashes(db, "cluster_config", requested.concat(requested[0]));
				expect(cold).toEqual({ hashes: truth, cacheHitCount: 0, cacheMissCount: count });
				const warm = getCachedRowStateHashes(db, "cluster_config", requested);
				expect(warm).toEqual({ hashes: truth, cacheHitCount: count, cacheMissCount: 0 });
				throw rollback;
			});
			const rollback = new Error("reset cache");
			try {
				query();
			} catch (error) {
				if (error !== rollback) throw error;
			}
		}),
		{ numRuns: 9, examples: [[501, true]] },
	);
});

for (const eager of [true, false]) {
	test(`config row/cache/outbox refinement (${eager ? "eager" : "delayed"} observation)`, () => {
		fc.assert(
			fc.property(fc.array(op, { minLength: 3, maxLength: 12 }), key, (ops, initial) => {
				using db = new Database(":memory:");
				applySchema(db);
				const model = new Map<string, { value: string; deleted: number }>();
				const outbox: Array<{ key: string; value: string; deleted: number }> = [];
				const insert = (pk: string, v: string) =>
					insertRow(
						db,
						"cluster_config",
						{ key: pk, value: v, modified_at: stamp, deleted: 0 },
						site,
					);
				const save = (pk: string, v: string, deleted: number) => {
					model.set(pk, { value: v, deleted });
					outbox.push({ key: pk, value: v, deleted });
				};
				insert(initial, "[1]");
				save(initial, "[1]", 0);
				observe(db, model);
				// Explicit [] replaces a nonempty value; it is not "unset" or a merge.
				updateRow(db, "cluster_config", initial, { value: "[]" }, site);
				save(initial, "[]", 0);
				expect(findClusterConfigValueByKey(db, initial)).toEqual({ value: "[]" });
				for (const step of ops) {
					const { pk, kind, value: v, before } = step;
					const old = model.get(pk);
					switch (kind) {
						case "insert":
							if (old) expect(() => insert(pk, v)).toThrow();
							else {
								insert(pk, v);
								save(pk, v, 0);
							}
							break;
						case "put":
							if (old) updateRow(db, "cluster_config", pk, { value: v, deleted: 0 }, site);
							else insert(pk, v);
							save(pk, v, 0);
							break;
						case "soft-delete":
							if (old) {
								softDelete(db, "cluster_config", pk, site);
								save(pk, old.value, 1);
							} else expect(() => softDelete(db, "cluster_config", pk, site)).toThrow();
							break;
						case "cas":
							expect(
								updateRowIf(db, "cluster_config", pk, { value: before }, { value: v }, site),
							).toBe(old?.value === before);
							if (old?.value === before) save(pk, v, old.deleted);
							break;
						case "abort":
							expect(() =>
								withTx(db, () => {
									if (old) updateRow(db, "cluster_config", pk, { value: v }, site);
									else insert(pk, v);
									computeTableBucketDigests(db, "cluster_config", { now });
									throw new Error("rollback marker");
								}),
							).toThrow("rollback marker");
							break;
					}
					if (eager || kind === "observe") observe(db, model);
				}
				observe(db, model);
				const history = db
					.query<{ row_id: string; row_data: string }, []>(
						"SELECT row_id, row_data FROM change_log ORDER BY hlc",
					)
					.all();
				expect(
					history.map(({ row_id, row_data }) => {
						const { key: pk, value: v, deleted } = JSON.parse(row_data);
						expect(row_id).toBe(pk);
						return { key: pk, value: v, deleted };
					}),
				).toEqual(outbox);
			}),
			{ numRuns: 32 },
		);
	});
}

test("bucket framing, cursor and reconnect offsets partition SQLite text keys", () => {
	using db = new Database(":memory:");
	applySchema(db);
	const sql = db.query<{ bucket: number }, [string]>(
		`SELECT ${bucketSqlExpression("?1")} AS bucket`,
	);
	fc.assert(
		fc.property(fc.array(fc.constantFrom(...keys, "a", "😀abc"), { maxLength: 9 }), (chars) => {
			const pk = chars.join("");
			expect(sql.get(pk)?.bucket).toBe(bucket(pk));
			expect(computePkBucket(pk)).toBe(bucket(pk));
		}),
		{ numRuns: 80, examples: [[["\0a"]]] },
	);

	const scope = Array.from({ length: TABLE_DIGEST_BUCKET_COUNT }, (_, b) => b);
	db.transaction(() => {
		for (const pk of keys)
			insertRow(
				db,
				"cluster_config",
				{ key: pk, value: "[]", deleted: 0, modified_at: stamp },
				site,
			);
	})();
	const ordered = keys
		.map((pk) => ({ pk, bucket: bucket(pk), modified_at: stamp }))
		.sort((a, b) => a.bucket - b.bucket || binary(a.pk, b.pk));
	fc.assert(
		fc.property(
			fc.subarray(scope, { minLength: 1 }),
			fc.integer({ min: 1, max: 5 }),
			(selected, size) => {
				const expected = ordered.filter((row) => selected.includes(row.bucket));
				let after: { bucket: number; pk: string } | undefined;
				for (let offset = 0; offset <= expected.length; offset += size) {
					const chunk = expected.slice(offset, offset + size);
					const page = getBucketScopePage(db, "cluster_config", selected, { after }, size);
					expect(page).toEqual(chunk);
					expect(getBucketScopePage(db, "cluster_config", selected, { offset }, size)).toEqual(
						chunk,
					);
					after = page.at(-1);
				}
			},
		),
		{ numRuns: 35 },
	);
});

test("bucket digest validation requires every array slot to contain a frame", () => {
	const frame = `b1:${"0".repeat(64)}`;
	fc.assert(
		fc.property(fc.integer({ min: 0, max: TABLE_DIGEST_BUCKET_COUNT - 1 }), (index) => {
			const digests = Array.from({ length: TABLE_DIGEST_BUCKET_COUNT }, () => frame);
			expect(isTableBucketDigests(digests)).toBe(true);
			delete digests[index];
			expect(isTableBucketDigests(digests)).toBe(false);
		}),
		{ numRuns: 20 },
	);
});

test("raw replay-like PK moves and re-inserts refine both warmed caches", () => {
	fc.assert(
		fc.property(
			fc.shuffledSubarray(keys, { minLength: 2, maxLength: 2 }),
			value,
			([before, after], next) => {
				using db = new Database(":memory:");
				applySchema(db);
				const seed = (pk: string, v: string) =>
					db.run("INSERT INTO cluster_config (key, value, modified_at) VALUES (?, ?, ?)", [
						pk,
						v,
						stamp,
					]);
				seed(before, "[1]");
				observe(db, new Map([[before, { value: "[1]", deleted: 0 }]]));
				db.run("UPDATE cluster_config SET key = ?, value = ? WHERE key = ?", [after, next, before]);
				observe(db, new Map([[after, { value: next, deleted: 0 }]]));
				seed(before, "[]");
				observe(
					db,
					new Map([
						[before, { value: "[]", deleted: 0 }],
						[after, { value: next, deleted: 0 }],
					]),
				);
			},
		),
		{ numRuns: 16 },
	);
});

test("backfill diffs agree with set intersection across SQLite and peer key orders", () => {
	using db = new Database(":memory:");
	applySchema(db);
	fc.assert(
		fc.property(fc.subarray(keys), fc.subarray(keys), (left, right) => {
			const run = db.transaction(() => {
				for (const pk of left)
					insertRow(
						db,
						"cluster_config",
						{ key: pk, value: "[]", deleted: 0, modified_at: stamp },
						site,
					);
				const local = getBackfillableEntriesSorted(db, "cluster_config");
				const remote = right
					.slice()
					.sort()
					.map((pk) => ({
						pk,
						modified_at: stamp,
						hash: sha(JSON.stringify({ deleted: 0, key: pk, value: "[]" })),
					}));
				const change = mergeDiffEntries(local, remote);
				const pkDiff = compareAllTables(
					db,
					new Map([["cluster_config", { count: right.length, pks: remote.map(({ pk }) => pk) }]]),
					["cluster_config"],
				)[0];
				const expected = {
					matching: left.filter((pk) => right.includes(pk)).length,
					localOnly: left.filter((pk) => !right.includes(pk)).sort(),
					remoteOnly: right.filter((pk) => !left.includes(pk)).sort(),
				};
				for (const diff of [change, pkDiff])
					expect({
						matching: diff.matching,
						localOnly: diff.localOnly.sort(),
						remoteOnly: diff.remoteOnly.sort(),
					}).toEqual(expected);
				expect(change.localNewerMismatch).toEqual([]);
				expect(change.remoteNewerMismatch).toEqual([]);
				throw rollback;
			});
			const rollback = new Error("reset fixture");
			try {
				run();
			} catch (error) {
				if (error !== rollback) throw error;
			}
		}),
		{ numRuns: 50, examples: [[["\ue000", "😀"], ["😀"]]] },
	);
});
