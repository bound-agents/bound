import type { Database } from "bun:sqlite";
import { createLogger, type SyncedTableName } from "@bound/shared";
import { CryptoHasher } from "bun";
import { getPkColumn, validateColumnName } from "./change-log.js";
import { computePkBucket } from "./row-buckets.js";

const HASH_EXCLUDED_COLUMNS = new Set(["modified_at"]);
/**
 * Tables whose `modified_at` is replicated state rather than bookkeeping. A
 * `hosts` heartbeat writes only `modified_at`, and peer liveness (`resolveModel`,
 * `clusterinfo`, task eviction, leader election) reads it, so heartbeat-only drift
 * must change the row hash and the table-state digest (#376).
 */
const MODIFIED_AT_STATE_TABLES: ReadonlySet<string> = new Set(["hosts"]);
/**
 * Cache-format marker for tables whose hash recipe changed. A cached entry
 * without its table's marker was written by an older recipe and is treated as a
 * miss, so a pre-upgrade `hosts` hash that ignored `modified_at` can never mask
 * heartbeat-only drift. The marker lives only in `row_state_hashes`; callers and
 * the wire always see the bare hex digest.
 */
const CACHE_FORMAT_MARKERS: Readonly<Record<string, string>> = { hosts: "rsh2:" };
const IN_BATCH_SIZE = 500;
const logger = createLogger("core", "row-hash-cache");
let warnedMissingCacheTable = false;
const cacheTableExists = new WeakMap<Database, boolean>();

function compareUtf8Bytes(left: Uint8Array, right: Uint8Array): number {
	const length = Math.min(left.length, right.length);
	for (let index = 0; index < length; index++) {
		const difference = (left[index] ?? 0) - (right[index] ?? 0);
		if (difference !== 0) return difference;
	}
	return left.length - right.length;
}

function utf8Range(pks: readonly string[]): [string, string] {
	const encoder = new TextEncoder();
	let first = pks[0];
	let last = pks[0];
	if (first === undefined || last === undefined) throw new Error("non-empty PK list expected");
	let firstBytes = encoder.encode(first);
	let lastBytes = firstBytes;
	for (const pk of pks.slice(1)) {
		const bytes = encoder.encode(pk);
		if (compareUtf8Bytes(bytes, firstBytes) < 0) {
			first = pk;
			firstBytes = bytes;
		}
		if (compareUtf8Bytes(bytes, lastBytes) > 0) {
			last = pk;
			lastBytes = bytes;
		}
	}
	return [first, last];
}

function canonicalSerialize(row: Record<string, unknown>, includeModifiedAt: boolean): string {
	const keys = Object.keys(row)
		.filter((key) => includeModifiedAt || !HASH_EXCLUDED_COLUMNS.has(key))
		.sort();
	let out = "{";
	for (let index = 0; index < keys.length; index++) {
		if (index > 0) out += ",";
		const key = keys[index];
		out += `${JSON.stringify(key)}:${JSON.stringify(row[key] ?? null)}`;
	}
	return `${out}}`;
}

/**
 * Deterministic state hash shared by cache warming and consistency comparison.
 * `modified_at` is excluded except for tables where it is replicated state
 * (`hosts`); omitting `table` keeps the table-agnostic recipe.
 */
export function computeRowStateHash(row: Record<string, unknown>, table?: SyncedTableName): string {
	const hasher = new CryptoHasher("sha256");
	hasher.update(
		canonicalSerialize(row, table !== undefined && MODIFIED_AT_STATE_TABLES.has(table)),
	);
	return hasher.digest("hex");
}

function encodeCachedHash(table: SyncedTableName, hash: string): string {
	const marker = CACHE_FORMAT_MARKERS[table];
	return marker === undefined ? hash : `${marker}${hash}`;
}

/** Returns null for an entry written by an older hash recipe for this table. */
function decodeCachedHash(table: SyncedTableName, stored: string): string | null {
	const marker = CACHE_FORMAT_MARKERS[table];
	if (marker === undefined) return stored;
	return stored.startsWith(marker) ? stored.slice(marker.length) : null;
}

export interface CachedRowStateHashes {
	hashes: Map<string, string>;
	cacheHitCount: number;
	cacheMissCount: number;
}

/**
 * Resolve state hashes for a page without scanning its table. Cache misses alone
 * select full rows and are populated before the surrounding consistency exchange
 * observes the returned map.
 *
 * With `bucket`, the cache is read through the `(table_name, bucket, pk)` index
 * bounded by each bucket's own PK range, never by one PK range over the whole
 * request: hash-spread digest buckets (#410) put a page's PKs across nearly the
 * full key space, so a single range would scan the table's entire cache (#649).
 * A number asserts every PK belongs to that bucket; `"by-pk"` groups the PKs
 * by their own bucket first, for pages that span several buckets.
 */
export function getCachedRowStateHashes(
	db: Database,
	table: SyncedTableName,
	pks: readonly string[],
	bucket?: number | "by-pk",
): CachedRowStateHashes {
	if (pks.length === 0) return { hashes: new Map(), cacheHitCount: 0, cacheMissCount: 0 };
	const uniquePks = [...new Set(pks)];
	const hashes = new Map<string, string>();
	const missing: string[] = [];
	let cacheExists = cacheTableExists.get(db) === true;
	if (!cacheExists) {
		cacheExists =
			db
				.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'row_state_hashes'")
				.get() !== null;
		if (cacheExists) cacheTableExists.set(db, true);
	}
	if (!cacheExists) {
		if (!warnedMissingCacheTable) {
			warnedMissingCacheTable = true;
			logger.warn("Row state hash cache table is absent; falling back to uncached hashes", {
				event: "row_state_hash_cache_unavailable",
				table,
			});
		}
		const pkColumn = getPkColumn(table);
		validateColumnName(pkColumn);
		for (let start = 0; start < uniquePks.length; start += IN_BATCH_SIZE) {
			const batch = uniquePks.slice(start, start + IN_BATCH_SIZE);
			const rows = db
				.query(`SELECT * FROM ${table} WHERE ${pkColumn} IN (${batch.map(() => "?").join(", ")})`)
				.all(...batch) as Array<Record<string, unknown>>;
			for (const row of rows) hashes.set(String(row[pkColumn]), computeRowStateHash(row, table));
		}
		return { hashes, cacheHitCount: 0, cacheMissCount: uniquePks.length };
	}
	const resolve = db.transaction(() => {
		const requested = new Set(uniquePks);
		let cached: Array<{ pk: string; state_hash: string }>;
		if (bucket === undefined) {
			const [firstPk, lastPk] = utf8Range(uniquePks);
			cached = db
				.query(
					"SELECT pk, state_hash FROM row_state_hashes WHERE table_name = ? AND pk >= ? AND pk <= ? ORDER BY pk ASC",
				)
				.all(table, firstPk, lastPk) as Array<{ pk: string; state_hash: string }>;
		} else {
			const groups = new Map<number, string[]>();
			if (bucket === "by-pk") {
				for (const pk of uniquePks) {
					const pkBucket = computePkBucket(pk);
					const group = groups.get(pkBucket);
					if (group) group.push(pk);
					else groups.set(pkBucket, [pk]);
				}
			} else {
				groups.set(bucket, uniquePks);
			}
			// Raw read justification: row_state_hashes is a host-local cache table, not a synced table.
			const byBucket = db.query(
				"SELECT pk, state_hash FROM row_state_hashes WHERE table_name = ? AND bucket = ? AND pk >= ? AND pk <= ? ORDER BY pk ASC",
			);
			cached = [];
			for (const [groupBucket, groupPks] of groups) {
				const [firstPk, lastPk] = utf8Range(groupPks);
				const rows = byBucket.all(table, groupBucket, firstPk, lastPk) as Array<{
					pk: string;
					state_hash: string;
				}>;
				for (const row of rows) cached.push(row);
			}
		}
		for (const row of cached) {
			if (!requested.has(row.pk)) continue;
			const hash = decodeCachedHash(table, row.state_hash);
			if (hash !== null) hashes.set(row.pk, hash);
		}
		for (const pk of uniquePks) if (!hashes.has(pk)) missing.push(pk);
		const pkColumn = getPkColumn(table);
		validateColumnName(pkColumn);
		for (let start = 0; start < missing.length; start += IN_BATCH_SIZE) {
			const batch = missing.slice(start, start + IN_BATCH_SIZE);
			const placeholders = batch.map(() => "?").join(", ");
			const rows = db
				.query(`SELECT * FROM ${table} WHERE ${pkColumn} IN (${placeholders})`)
				.all(...batch) as Array<Record<string, unknown>>;
			for (const row of rows) {
				const pk = String(row[pkColumn]);
				const stateHash = computeRowStateHash(row, table);
				hashes.set(pk, stateHash);
				db.run(
					"INSERT INTO row_state_hashes (table_name, pk, state_hash, hashed_at, bucket) VALUES (?, ?, ?, ?, ?) ON CONFLICT(table_name, pk) DO UPDATE SET state_hash = excluded.state_hash, hashed_at = excluded.hashed_at, bucket = excluded.bucket",
					[
						table,
						pk,
						encodeCachedHash(table, stateHash),
						new Date().toISOString(),
						computePkBucket(pk),
					],
				);
			}
		}
	});
	resolve();
	return {
		hashes,
		cacheHitCount: uniquePks.length - missing.length,
		cacheMissCount: missing.length,
	};
}
