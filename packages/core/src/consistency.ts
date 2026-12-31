import type { Database } from "bun:sqlite";
import { type SyncedTableName, TABLE_REDUCER_MAP } from "@bound/shared";
import { CryptoHasher } from "bun";
import { CONSISTENCY_TABLES, getPkColumn, validateColumnName } from "./change-log.js";
import { bucketSqlExpression, TABLE_DIGEST_BUCKET_COUNT } from "./row-buckets.js";
import { getCachedRowStateHashes } from "./row-hash-cache.js";

export interface TableDiff {
	table: SyncedTableName;
	localCount: number;
	remoteCount: number;
	localOnly: string[];
	remoteOnly: string[];
	matching: number;
}

/**
 * SQL predicate (without the `WHERE` keyword) selecting only the rows of a
 * synced table that may participate in cross-host sync, or `null` when every
 * row is syncable.
 *
 * Single source of truth for invariant #19: `role='system'` messages are
 * forbidden in the `messages` table and rejected by the reducer, so they must
 * never enter the backfill diff. This predicate MUST be applied identically on
 * both sides of the diff — the *advertising* side (`streamConsistencyPages`,
 * which enumerates a peer's rows) and the *comparing* side (the
 * `getBackfillable*` helpers). Filtering one side but not the other makes the
 * unsyncable rows perpetually appear as `remoteOnly`, so every backfill cycle
 * re-pulls the same rows without ever converging (a hot, self-perpetuating
 * full-table scan). Route both sides through this function so they cannot drift.
 */
export function syncableRowPredicate(table: SyncedTableName): string | null {
	if (table === "messages") return "role != 'system'";
	return null;
}

/** Compose `syncableRowPredicate` into a ` WHERE ...` fragment (empty when null). */
export function syncableWhereClause(table: SyncedTableName): string {
	const predicate = syncableRowPredicate(table);
	return predicate ? ` WHERE ${predicate}` : "";
}

export function getLocalPksSorted(db: Database, table: SyncedTableName): string[] {
	const pkCol = getPkColumn(table);
	const rows = db
		.query(`SELECT ${pkCol} AS pk FROM ${table} ORDER BY ${pkCol} ASC`)
		.all() as Array<{ pk: string }>;
	return rows.map((r) => r.pk);
}

export function getBackfillablePksSorted(db: Database, table: SyncedTableName): string[] {
	const pkCol = getPkColumn(table);
	const rows = db
		.query(`SELECT ${pkCol} AS pk FROM ${table}${syncableWhereClause(table)} ORDER BY ${pkCol} ASC`)
		.all() as Array<{ pk: string }>;
	return rows.map((r) => r.pk);
}

export function countUnsyncableLocalOnly(
	db: Database,
	localOnlyPks: string[],
): { table: string; count: number; reason: string }[] {
	if (localOnlyPks.length === 0) return [];
	const results: { table: string; count: number; reason: string }[] = [];
	let systemCount = 0;
	for (const pk of localOnlyPks) {
		const row = db.query("SELECT role FROM messages WHERE id = ?").get(pk) as {
			role: string;
		} | null;
		if (row?.role === "system") systemCount++;
	}
	if (systemCount > 0) {
		results.push({
			table: "messages",
			count: systemCount,
			reason: "role='system' (invariant #19, hub rejects these)",
		});
	}
	return results;
}

function comparePk(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

// SQLite BINARY orders UTF-8 bytes, while peers can sort the same keys by
// UTF-16 code units. Normalize before a merge without copying ordered inputs.
function inMergeOrder<T>(items: T[], key: (item: T) => string): T[] {
	for (let i = 1; i < items.length; i++) {
		if (comparePk(key(items[i - 1]), key(items[i])) > 0)
			return items.slice().sort((a, b) => comparePk(key(a), key(b)));
	}
	return items;
}

export function mergeDiffPks(
	localPks: string[],
	remotePks: string[],
): { localOnly: string[]; remoteOnly: string[]; matching: number } {
	localPks = inMergeOrder(localPks, (pk) => pk);
	remotePks = inMergeOrder(remotePks, (pk) => pk);
	const localOnly: string[] = [];
	const remoteOnly: string[] = [];
	let matching = 0;
	let li = 0;
	let ri = 0;

	while (li < localPks.length && ri < remotePks.length) {
		const cmp = comparePk(localPks[li], remotePks[ri]);
		if (cmp < 0) {
			localOnly.push(localPks[li]);
			li++;
		} else if (cmp > 0) {
			remoteOnly.push(remotePks[ri]);
			ri++;
		} else {
			matching++;
			li++;
			ri++;
		}
	}

	while (li < localPks.length) {
		localOnly.push(localPks[li]);
		li++;
	}
	while (ri < remotePks.length) {
		remoteOnly.push(remotePks[ri]);
		ri++;
	}

	return { localOnly, remoteOnly, matching };
}

export function compareAllTables(
	db: Database,
	remoteTables: Map<string, { count: number; pks: string[] }>,
	tables?: SyncedTableName[],
): TableDiff[] {
	const tablesToCheck = tables ?? CONSISTENCY_TABLES;
	const results: TableDiff[] = [];

	for (const table of tablesToCheck) {
		const localPks = getLocalPksSorted(db, table);
		const remote = remoteTables.get(table);
		if (!remote) {
			results.push({
				table,
				localCount: localPks.length,
				remoteCount: 0,
				localOnly: localPks,
				remoteOnly: [],
				matching: 0,
			});
			continue;
		}
		const diff = mergeDiffPks(localPks, remote.pks);
		results.push({
			table,
			localCount: localPks.length,
			remoteCount: remote.count,
			localOnly: diff.localOnly,
			remoteOnly: diff.remoteOnly,
			matching: diff.matching,
		});
	}

	return results;
}

/**
 * Per-row entry in the consistency check protocol. `modified_at` is included
 * when the row has it (most synced tables) so the receiver can do
 * bidirectional last-writer-wins resolution on mismatched hashes without
 * blindly clobbering newer local state.
 */
/**
 * SELECT fragment producing the per-row ordering key the consistency protocol
 * carries in `ConsistencyEntry.modified_at`. Every table uses `modified_at`
 * except `credentials`, whose key is the fixed-width
 * `(generation, modified_at, updated_by)` string so digest-merge push/pull
 * decisions follow generation order (R-CS27). Both peers derive the key the
 * same way, and older peers never advertise `credentials` (it sits past the end
 * of their CONSISTENCY_TABLES).
 */
export function consistencyOrderingSelect(table: SyncedTableName): string {
	if (TABLE_REDUCER_MAP[table] === "credential-generation") {
		return "printf('%020d|%s|%s', generation, modified_at, updated_by) AS modified_at";
	}
	return "modified_at";
}

export interface ConsistencyEntry {
	pk: string;
	hash: string;
	modified_at: string | null;
}

/**
 * Spoke-side helper: fetch all backfillable rows from the table, hash each,
 * and return sorted entries. Matches the `messages.role != 'system'` filter
 * from `getBackfillablePksSorted` (system messages are reducer-rejected).
 *
 * With `buckets`, only rows of those digest buckets are returned (#410), so a
 * bucket-scoped advertisement is diffed against exactly the same row set.
 */
export function getBackfillableEntriesSorted(
	db: Database,
	table: SyncedTableName,
	buckets?: readonly number[],
): ConsistencyEntry[] {
	const pkCol = getPkColumn(table);
	validateColumnName(pkCol);
	const conditions = [syncableRowPredicate(table)];
	if (buckets !== undefined) conditions.push(bucketScopeCondition(pkCol, buckets));
	const where = conditions.filter((condition): condition is string => condition !== null);
	const query = `SELECT ${pkCol}, ${consistencyOrderingSelect(table)} FROM ${table}${where.length > 0 ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY ${pkCol} ASC`;
	const rows = db.query(query).all() as Array<Record<string, unknown>>;
	const cached = getCachedRowStateHashes(
		db,
		table,
		rows.map((row) => String(row[pkCol])),
		buckets === undefined ? undefined : "by-pk",
	);
	return rows.flatMap((row) => {
		const pk = String(row[pkCol]);
		const hash = cached.hashes.get(pk);
		return hash
			? [{ pk, hash, modified_at: typeof row.modified_at === "string" ? row.modified_at : null }]
			: [];
	});
}

/**
 * Hash-aware diff. Compared to `mergeDiffPks`, this also detects rows whose
 * PK exists on both sides but whose content (hash) differs, and routes them
 * by `modified_at` direction:
 * - localOnly: PK present locally only → push (fabricate change_log)
 * - remoteOnly: PK present remotely only → pull
 * - localNewerMismatch: hashes differ, local modified_at strictly greater → push
 * - remoteNewerMismatch: hashes differ, otherwise → pull
 *
 * On modified_at ties (or either side missing modified_at), the row falls
 * into remoteNewerMismatch — hub is treated as authoritative for tiebreakers,
 * matching existing snapshot-seeding semantics where the snapshot is the
 * source of truth.
 */
export interface ConsistencyDiff {
	localOnly: string[];
	remoteOnly: string[];
	localNewerMismatch: string[];
	remoteNewerMismatch: string[];
	matching: number;
}

/**
 * Recorded `(local hash, peer hash)` pairs for one peer and table (#1083),
 * keyed by pk. A pair counts as matching only while both hashes still equal
 * the recorded ones.
 */
export type RowEquivalences = ReadonlyMap<string, { local: string; remote: string }>;

const NO_EQUIVALENCES: RowEquivalences = new Map();

function equivalenceTableExists(db: Database): boolean {
	return (
		db
			.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'row_hash_equivalences'")
			.get() !== null
	);
}

/** One indexed range read per (peer, table); empty when nothing is recorded. */
export function loadRowEquivalences(db: Database, peer: string, table: string): RowEquivalences {
	if (!equivalenceTableExists(db)) return NO_EQUIVALENCES;
	const rows = db
		.query<{ pk: string; local_hash: string; remote_hash: string }, [string, string]>(
			"SELECT pk, local_hash, remote_hash FROM row_hash_equivalences WHERE table_name = ? AND peer_site_id = ?",
		)
		.all(table, peer);
	if (rows.length === 0) return NO_EQUIVALENCES;
	return new Map(rows.map((row) => [row.pk, { local: row.local_hash, remote: row.remote_hash }]));
}

export interface NoOpPullEvidence {
	/** PKs the apply itself reports as written (not failed, skipped or merged). */
	applied?: ReadonlySet<string>;
	/** `computeRowStateHash` of each full row image received from the peer, by pk. */
	receivedHashes?: ReadonlyMap<string, string>;
	/** PKs that arrived in column chunks; never recorded. */
	chunked?: ReadonlySet<string>;
	/** Records loaded for this pass; a pulled pk among them that is not
	 * recorded again is deleted. */
	existing?: RowEquivalences;
	/** Checked before each transaction; when false, recording stops without writing. */
	isOpen?: () => boolean;
}

/** Rows per recording transaction; the caller yields to the event loop between them. */
const NO_OP_PULL_RECORD_CHUNK = 2_000;

/**
 * After a row pull, remember rows whose local hash did not move (#1083): the
 * peer's row differs from ours only in columns one side does not have. With
 * `evidence`, a row is recorded only if the apply reports it written, it did not
 * arrive in column chunks, and the received image hashes to the advertised hash
 * (the peer's row did not change between advertising and answering). A new
 * record replaces the row's old one and removes that row's records for any
 * other peer, so the table holds at most one record per row.
 *
 * Work per call depends only on `remote` (the transport passes one page): every
 * delete and lookup is by (table_name, pk), and `existing` is probed per pulled
 * pk, never walked. A former peer's records for rows that are never pulled
 * again stay until the row is deleted or the table's column set changes; they
 * are never loaded, since loads are per peer.
 *
 * Work is split into transactions of `chunkSize` rows with an event-loop yield
 * between them (a cold `turns` is ~324,000 rows). Each chunk reads the current
 * local hash and writes its records in the same transaction, so a local write
 * landing between two chunks moves that row's hash and the row is not recorded.
 * Returns the number of rows recorded.
 */
export async function recordNoOpPulls(
	db: Database,
	peer: string,
	table: string,
	before: ReadonlyMap<string, string>,
	remote: readonly ConsistencyEntry[],
	evidence?: NoOpPullEvidence,
	chunkSize = NO_OP_PULL_RECORD_CHUNK,
): Promise<number> {
	if (before.size === 0 || remote.length === 0 || !equivalenceTableExists(db)) return 0;
	const syncedTable = table as SyncedTableName;
	const candidates = remote.filter((entry) => {
		const local = before.get(entry.pk);
		if (local === undefined || local === entry.hash) return false;
		if (evidence?.applied && !evidence.applied.has(entry.pk)) return false;
		if (evidence?.chunked?.has(entry.pk)) return false;
		if (evidence?.receivedHashes && evidence.receivedHashes.get(entry.pk) !== entry.hash) {
			return false;
		}
		return true;
	});
	const candidatePks = new Set(candidates.map((entry) => entry.pk));
	// Records of pulled rows that cannot be re-recorded are stale.
	const existing = evidence?.existing;
	const stale = existing
		? [...before.keys()].filter((pk) => existing.has(pk) && !candidatePks.has(pk))
		: [];
	if (candidates.length === 0 && stale.length === 0) return 0;
	const yieldTurn = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
	for (let start = 0; start < stale.length; start += chunkSize) {
		if (evidence?.isOpen && !evidence.isOpen()) return 0;
		const batch = stale.slice(start, start + chunkSize);
		db.transaction(() => {
			for (const pk of batch) {
				db.run(
					"DELETE FROM row_hash_equivalences WHERE table_name = ? AND peer_site_id = ? AND pk = ?",
					[table, peer, pk],
				);
			}
		})();
		await yieldTurn();
	}
	let recorded = 0;
	for (let start = 0; start < candidates.length; start += chunkSize) {
		if (evidence?.isOpen && !evidence.isOpen()) return recorded;
		const batch = candidates.slice(start, start + chunkSize);
		recorded += db.transaction(() => {
			const after = getCachedRowStateHashes(
				db,
				syncedTable,
				batch.map((entry) => entry.pk),
			).hashes;
			const now = new Date().toISOString();
			let written = 0;
			for (const entry of batch) {
				const local = before.get(entry.pk) as string;
				if (after.get(entry.pk) !== local) {
					db.run(
						"DELETE FROM row_hash_equivalences WHERE table_name = ? AND peer_site_id = ? AND pk = ?",
						[table, peer, entry.pk],
					);
					continue;
				}
				db.run(
					"DELETE FROM row_hash_equivalences WHERE table_name = ? AND pk = ? AND peer_site_id != ?",
					[table, entry.pk, peer],
				);
				db.run(
					"INSERT INTO row_hash_equivalences (peer_site_id, table_name, pk, local_hash, remote_hash, recorded_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(table_name, pk, peer_site_id) DO UPDATE SET local_hash = excluded.local_hash, remote_hash = excluded.remote_hash, recorded_at = excluded.recorded_at",
					[peer, table, entry.pk, local, entry.hash, now],
				);
				written++;
			}
			return written;
		})();
		if (start + chunkSize < candidates.length) await yieldTurn();
	}
	return recorded;
}

export function mergeDiffEntries(
	local: ConsistencyEntry[],
	remote: ConsistencyEntry[],
	equivalences: RowEquivalences = NO_EQUIVALENCES,
): ConsistencyDiff {
	local = inMergeOrder(local, (entry) => entry.pk);
	remote = inMergeOrder(remote, (entry) => entry.pk);
	const localOnly: string[] = [];
	const remoteOnly: string[] = [];
	const localNewerMismatch: string[] = [];
	const remoteNewerMismatch: string[] = [];
	let matching = 0;
	let li = 0;
	let ri = 0;

	while (li < local.length && ri < remote.length) {
		const cmp = comparePk(local[li].pk, remote[ri].pk);
		if (cmp < 0) {
			localOnly.push(local[li].pk);
			li++;
		} else if (cmp > 0) {
			remoteOnly.push(remote[ri].pk);
			ri++;
		} else {
			const recorded = equivalences.size > 0 ? equivalences.get(local[li].pk) : undefined;
			if (
				local[li].hash === remote[ri].hash ||
				(recorded !== undefined &&
					recorded.local === local[li].hash &&
					recorded.remote === remote[ri].hash)
			) {
				matching++;
			} else {
				const localMa = local[li].modified_at;
				const remoteMa = remote[ri].modified_at;
				// Local strictly newer → push. Otherwise (remote newer, equal,
				// or either side missing modified_at) → pull. Hub authoritative on ties.
				if (localMa != null && remoteMa != null && localMa > remoteMa) {
					localNewerMismatch.push(local[li].pk);
				} else {
					remoteNewerMismatch.push(local[li].pk);
				}
			}
			li++;
			ri++;
		}
	}

	while (li < local.length) {
		localOnly.push(local[li].pk);
		li++;
	}
	while (ri < remote.length) {
		remoteOnly.push(remote[ri].pk);
		ri++;
	}

	return { localOnly, remoteOnly, localNewerMismatch, remoteNewerMismatch, matching };
}

/** Wire format of a table state digest: version tag plus a hex SHA-256. */
const TABLE_STATE_DIGEST_PATTERN = /^v1:[0-9a-f]{64}$/;
const TABLE_STATE_DIGEST_PAGE_SIZE = 5000;

export interface TableStateDigest {
	digest: string;
	rowCount: number;
	cacheHitCount: number;
	cacheMissCount: number;
}

/** True only for a well-formed digest; anything else falls back to the row stream. */
export function isTableStateDigest(value: unknown): value is string {
	return typeof value === "string" && TABLE_STATE_DIGEST_PATTERN.test(value);
}

/**
 * Deterministic digest over the `(pk, row state hash)` pairs that
 * `getBackfillableEntriesSorted` would produce, in SQLite's binary PK order.
 * Two tables digest equal exactly when the state-aware row comparison would
 * find no drift (modulo SHA-256 collisions). It applies the same syncable-row
 * filter, reads only PKs plus the `row_state_hashes` cache, and hashes full
 * rows only for cache misses, which it populates.
 */
export function computeTableStateDigest(
	db: Database,
	table: SyncedTableName,
	pageSize = TABLE_STATE_DIGEST_PAGE_SIZE,
): TableStateDigest {
	const pkCol = getPkColumn(table);
	validateColumnName(pkCol);
	const predicate = syncableRowPredicate(table);
	const hasher = new CryptoHasher("sha256");
	let rowCount = 0;
	let cacheHitCount = 0;
	let cacheMissCount = 0;
	let cursor: string | undefined;
	for (;;) {
		const conditions = [predicate, cursor === undefined ? null : `${pkCol} > ?`].filter(
			(condition): condition is string => condition !== null,
		);
		const where = conditions.length > 0 ? ` WHERE ${conditions.join(" AND ")}` : "";
		const params = cursor === undefined ? [pageSize] : [cursor, pageSize];
		const rows = db
			.query(`SELECT ${pkCol} AS pk FROM ${table}${where} ORDER BY ${pkCol} ASC LIMIT ?`)
			.all(...params) as Array<{ pk: unknown }>;
		if (rows.length === 0) break;
		const pks = rows.map((row) => String(row.pk));
		const cached = getCachedRowStateHashes(db, table, pks);
		cacheHitCount += cached.cacheHitCount;
		cacheMissCount += cached.cacheMissCount;
		for (const pk of pks) {
			const hash = cached.hashes.get(pk);
			if (!hash) continue;
			hasher.update(`${JSON.stringify([pk, hash])}\n`);
			rowCount++;
		}
		if (rows.length < pageSize) break;
		cursor = pks[pks.length - 1];
	}
	return { digest: `v1:${hasher.digest("hex")}`, rowCount, cacheHitCount, cacheMissCount };
}

// ── Bucketed table digests (#410) ─────────────────────────────────────────

const BUCKET_DIGEST_PATTERN = /^b1:[0-9a-f]{64}$/;
const BUCKET_SUMMARY_PATTERN = /^bt1:[0-9a-f]{64}$/;

/**
 * Maximum age of a cached bucket digest before it is recomputed from rows.
 * Triggers invalidate a bucket on every SQL write, raw writes included, so this
 * is a safeguard: a bucket whose invalidation was somehow missed (a table that
 * predates its trigger, a cache row restored from a backup) can hide drift for
 * at most this long.
 */
export const BUCKET_DIGEST_MAX_AGE_MS = 60 * 60 * 1000;

export interface TableBucketDigests {
	/** One `b1:<sha256 hex>` digest per bucket, indexed by bucket. */
	digests: string[];
	/** Syncable row count per bucket, parallel to `digests`. */
	rowCounts: number[];
	/** Buckets rebuilt from rows during this call (dirty, expired, or forced). */
	recomputedBuckets: number;
	cacheHitCount: number;
	cacheMissCount: number;
}

/** True only for an array of exactly {@link TABLE_DIGEST_BUCKET_COUNT} well-formed digests. */
export function isTableBucketDigests(value: unknown): value is string[] {
	if (!Array.isArray(value) || value.length !== TABLE_DIGEST_BUCKET_COUNT) return false;
	for (const digest of value) {
		if (typeof digest !== "string" || !BUCKET_DIGEST_PATTERN.test(digest)) return false;
	}
	return true;
}

/** True for a well-formed bucket summary (`bt1:<sha256 hex>`). */
export function isBucketDigestSummary(value: unknown): value is string {
	return typeof value === "string" && BUCKET_SUMMARY_PATTERN.test(value);
}

/**
 * Collapse a table's bucket digests into one echoable value. A responder whose
 * buckets all match answers with this summary; the requester recomputes it from
 * the digests it sent to verify the claim.
 */
export function summarizeBucketDigests(digests: readonly string[]): string {
	const hasher = new CryptoHasher("sha256");
	for (const digest of digests) hasher.update(`${digest}\n`);
	return `bt1:${hasher.digest("hex")}`;
}

/**
 * True for a strictly ascending list of in-range bucket indexes. Bucket scopes
 * arrive over the wire, so they are validated before they narrow a diff.
 */
export function isBucketScope(value: unknown): value is number[] {
	if (!Array.isArray(value) || value.length === 0) return false;
	let previous = -1;
	for (const bucket of value) {
		if (!Number.isInteger(bucket) || bucket <= previous || bucket >= TABLE_DIGEST_BUCKET_COUNT)
			return false;
		previous = bucket;
	}
	return true;
}

function bucketScopeCondition(pkCol: string, buckets: readonly number[]): string {
	if (!isBucketScope(buckets)) throw new Error("Invalid digest bucket scope");
	return `${bucketSqlExpression(pkCol)} IN (${buckets.join(", ")})`;
}

function recomputeBucketDigest(
	db: Database,
	table: SyncedTableName,
	pkCol: string,
	bucket: number,
): { digest: string; rowCount: number; cacheHitCount: number; cacheMissCount: number } {
	const predicate = syncableRowPredicate(table);
	const rows = db
		.query(
			`SELECT ${pkCol} AS pk FROM ${table} WHERE ${predicate ? `${predicate} AND ` : ""}${bucketSqlExpression(pkCol)} = ? ORDER BY ${pkCol} ASC`,
		)
		.all(bucket) as Array<{ pk: unknown }>;
	const pks = rows.map((row) => String(row.pk));
	const cached = getCachedRowStateHashes(db, table, pks, bucket);
	const hasher = new CryptoHasher("sha256");
	let rowCount = 0;
	for (const pk of pks) {
		const hash = cached.hashes.get(pk);
		if (!hash) continue;
		hasher.update(`${JSON.stringify([pk, hash])}\n`);
		rowCount++;
	}
	return {
		digest: `b1:${hasher.digest("hex")}`,
		rowCount,
		cacheHitCount: cached.cacheHitCount,
		cacheMissCount: cached.cacheMissCount,
	};
}

interface StoredBucketDigest {
	digest: string;
	row_count: number;
	computed_at: string;
}

interface BucketDigestOptions {
	maxAgeMs?: number;
	now?: number;
}

function readStoredBucketDigests(
	db: Database,
	table: SyncedTableName,
): Map<number, StoredBucketDigest> {
	const rows = db
		.query(
			"SELECT bucket, digest, row_count, computed_at FROM table_bucket_digests WHERE table_name = ?",
		)
		.all(table) as Array<StoredBucketDigest & { bucket: number }>;
	const stored = new Map<number, StoredBucketDigest>();
	for (const row of rows) stored.set(row.bucket, row);
	return stored;
}

function isFreshBucketDigest(
	cached: StoredBucketDigest | null | undefined,
	now: number,
	maxAgeMs: number,
): cached is StoredBucketDigest {
	if (!cached || !BUCKET_DIGEST_PATTERN.test(cached.digest)) return false;
	const age = now - Date.parse(cached.computed_at);
	return age >= 0 && age <= maxAgeMs;
}

/**
 * Rebuild one bucket's digest from its rows and store it, inside its own short
 * IMMEDIATE transaction: a concurrent writer cannot slip a row into this bucket
 * between the rows read and the digest stored, and the write lock is released
 * before the next bucket. Unless forced, a bucket another caller refreshed since
 * the caller's lock-free read is reused instead of rebuilt.
 */
function rebuildStoredBucketDigest(
	db: Database,
	table: SyncedTableName,
	pkCol: string,
	bucket: number,
	options: { now: number; maxAgeMs: number; force: boolean },
): {
	digest: string;
	rowCount: number;
	cacheHitCount: number;
	cacheMissCount: number;
	recomputed: boolean;
} {
	const run = db.transaction(() => {
		if (!options.force) {
			const current = db
				.query(
					"SELECT digest, row_count, computed_at FROM table_bucket_digests WHERE table_name = ? AND bucket = ?",
				)
				.get(table, bucket) as StoredBucketDigest | null;
			if (isFreshBucketDigest(current, options.now, options.maxAgeMs)) {
				return {
					digest: current.digest,
					rowCount: current.row_count,
					cacheHitCount: 0,
					cacheMissCount: 0,
					recomputed: false,
				};
			}
		}
		const fresh = recomputeBucketDigest(db, table, pkCol, bucket);
		db.run(
			"INSERT INTO table_bucket_digests (table_name, bucket, digest, row_count, computed_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(table_name, bucket) DO UPDATE SET digest = excluded.digest, row_count = excluded.row_count, computed_at = excluded.computed_at",
			[table, bucket, fresh.digest, fresh.rowCount, new Date(options.now).toISOString()],
		);
		return { ...fresh, recomputed: true };
	});
	return run.immediate();
}

/**
 * Per-bucket digests over the same `(pk, row state hash)` lines that
 * {@link computeTableStateDigest} hashes, restricted to each bucket's rows in
 * SQLite's binary PK order. Clean buckets come from `table_bucket_digests` in
 * one lock-free read; when every bucket is cached and fresh no write lock is
 * taken at all. A bucket missing there (invalidated by a write), older than
 * `maxAgeMs`, or forced is rebuilt from its rows through the bucket expression
 * index in its own short IMMEDIATE transaction, so a cold rebuild of a large
 * table releases the write lock between buckets instead of starving every
 * concurrent writer for the whole table.
 */
export function computeTableBucketDigests(
	db: Database,
	table: SyncedTableName,
	options: BucketDigestOptions & { force?: boolean } = {},
): TableBucketDigests {
	const pkCol = getPkColumn(table);
	validateColumnName(pkCol);
	const now = options.now ?? Date.now();
	const maxAgeMs = options.maxAgeMs ?? BUCKET_DIGEST_MAX_AGE_MS;
	const force = options.force === true;
	const stored = force ? new Map<number, StoredBucketDigest>() : readStoredBucketDigests(db, table);
	const digests: string[] = [];
	const rowCounts: number[] = [];
	let recomputedBuckets = 0;
	let cacheHitCount = 0;
	let cacheMissCount = 0;
	for (let bucket = 0; bucket < TABLE_DIGEST_BUCKET_COUNT; bucket++) {
		const cached = stored.get(bucket);
		if (!force && isFreshBucketDigest(cached, now, maxAgeMs)) {
			digests.push(cached.digest);
			rowCounts.push(cached.row_count);
			continue;
		}
		const fresh = rebuildStoredBucketDigest(db, table, pkCol, bucket, { now, maxAgeMs, force });
		if (fresh.recomputed) recomputedBuckets++;
		cacheHitCount += fresh.cacheHitCount;
		cacheMissCount += fresh.cacheMissCount;
		digests.push(fresh.digest);
		rowCounts.push(fresh.rowCount);
	}
	return { digests, rowCounts, recomputedBuckets, cacheHitCount, cacheMissCount };
}

export interface BucketDigestRefresh {
	/** Buckets rebuilt from rows during this call. */
	recomputedBuckets: number;
	/** Stale buckets left for a later call because the budget ran out. */
	remainingBuckets: number;
	cacheHitCount: number;
	cacheMissCount: number;
}

/**
 * Rebuild at most `maxBuckets` stale bucket digests of `table`, each in its own
 * short IMMEDIATE transaction. A caller on an event loop warms a cold table in
 * slices, yielding between calls until `remainingBuckets` reaches 0, after
 * which {@link computeTableBucketDigests} is a single lock-free read.
 */
export function refreshTableBucketDigests(
	db: Database,
	table: SyncedTableName,
	options: BucketDigestOptions & { maxBuckets: number },
): BucketDigestRefresh {
	if (!Number.isInteger(options.maxBuckets) || options.maxBuckets < 1) {
		throw new RangeError(
			`bucket refresh budget must be a positive integer, got ${options.maxBuckets}`,
		);
	}
	const pkCol = getPkColumn(table);
	validateColumnName(pkCol);
	const now = options.now ?? Date.now();
	const maxAgeMs = options.maxAgeMs ?? BUCKET_DIGEST_MAX_AGE_MS;
	const stored = readStoredBucketDigests(db, table);
	const stale: number[] = [];
	for (let bucket = 0; bucket < TABLE_DIGEST_BUCKET_COUNT; bucket++) {
		if (!isFreshBucketDigest(stored.get(bucket), now, maxAgeMs)) stale.push(bucket);
	}
	let recomputedBuckets = 0;
	let cacheHitCount = 0;
	let cacheMissCount = 0;
	for (const bucket of stale.slice(0, options.maxBuckets)) {
		const fresh = rebuildStoredBucketDigest(db, table, pkCol, bucket, {
			now,
			maxAgeMs,
			force: false,
		});
		if (fresh.recomputed) recomputedBuckets++;
		cacheHitCount += fresh.cacheHitCount;
		cacheMissCount += fresh.cacheMissCount;
	}
	return {
		recomputedBuckets,
		remainingBuckets: Math.max(0, stale.length - options.maxBuckets),
		cacheHitCount,
		cacheMissCount,
	};
}

/** Indexes of buckets whose digests differ between two well-formed digest lists. */
export function mismatchedBuckets(local: readonly string[], remote: readonly string[]): number[] {
	const out: number[] = [];
	for (let bucket = 0; bucket < TABLE_DIGEST_BUCKET_COUNT; bucket++) {
		if (local[bucket] !== remote[bucket]) out.push(bucket);
	}
	return out;
}

/** Position inside a bucket-scoped stream: the last `(bucket, pk)` already sent. */
export interface BucketScopeCursor {
	bucket: number;
	pk: string;
}

/**
 * One page of a bucket-scoped consistency advertisement, ordered by
 * `(bucket, pk)` and drawn from the same syncable rows the bucket digests cover.
 * Pages after the first resume from `after` (live stream) or `offset` (a
 * reconnect resume, which only carries a row offset).
 */
export function getBucketScopePage(
	db: Database,
	table: SyncedTableName,
	buckets: readonly number[],
	position: { after?: BucketScopeCursor; offset?: number },
	limit: number,
): Array<{ pk: string; modified_at: string | null; bucket: number }> {
	const pkCol = getPkColumn(table);
	validateColumnName(pkCol);
	const bucketExpr = bucketSqlExpression(pkCol);
	const conditions = [syncableRowPredicate(table), bucketScopeCondition(pkCol, buckets)].filter(
		(condition): condition is string => condition !== null,
	);
	const params: Array<string | number> = [];
	if (position.after) {
		conditions.push(`(${bucketExpr}, ${pkCol}) > (?, ?)`);
		params.push(position.after.bucket, position.after.pk);
	}
	params.push(limit);
	const offsetClause = !position.after && position.offset ? " OFFSET ?" : "";
	if (offsetClause) params.push(position.offset ?? 0);
	const rows = db
		.query(
			`SELECT ${pkCol} AS pk, ${consistencyOrderingSelect(table)}, ${bucketExpr} AS bucket FROM ${table} WHERE ${conditions.join(" AND ")} ORDER BY ${bucketExpr} ASC, ${pkCol} ASC LIMIT ?${offsetClause}`,
		)
		.all(...params) as Array<{ pk: unknown; modified_at: unknown; bucket: number }>;
	return rows.map((row) => ({
		pk: String(row.pk),
		modified_at: typeof row.modified_at === "string" ? row.modified_at : null,
		bucket: row.bucket,
	}));
}
