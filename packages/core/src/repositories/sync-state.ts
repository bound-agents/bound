import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { HLC_ZERO, type SyncedTableName, type SyncState } from "@bound/shared";
import { type NotNull, sql } from "kysely";
import { getAll, getOne, queryBuilder } from "../query-builder";

export function getPeerSiteId(db: Database): string | undefined {
	try {
		const row = getOne(db, queryBuilder.selectFrom("sync_state").select("peer_site_id").limit(1));
		return row?.peer_site_id;
	} catch {
		return undefined;
	}
}

export function listSyncState(db: Database): SyncState[] {
	return getAll(
		db,
		queryBuilder
			.selectFrom("sync_state")
			.select([
				"peer_site_id",
				"last_received",
				"last_sent",
				"last_confirmed",
				"last_sync_at",
				"sync_errors",
			])
			// `SyncState` treats `sync_errors` as non-null; the column defaults to 0.
			.$narrowType<{ sync_errors: NotNull }>(),
	);
}

/** Durable and host-local, independent of the lifetime of a sync_state row. */
export function hasSyncRecoveryObligation(db: Database, peerSiteId?: string): boolean {
	const gaps = queryBuilder.selectFrom("sync_recovery_obligations").select("peer_site_id");
	return (
		getOne(
			db,
			(peerSiteId === undefined ? gaps : gaps.where("peer_site_id", "=", peerSiteId)).limit(1),
		) !== null
	);
}

export function listSyncRecoveryObligations(db: Database) {
	return getAll(
		db,
		queryBuilder
			.selectFrom("sync_recovery_obligations")
			.select(["peer_site_id", "first_missed_hlc"])
			.orderBy("peer_site_id"),
	);
}

const RECOVERY_CONFLICT_LIMIT_PER_PEER = 64;

type RecoveryConflictReason =
	| "schema-mismatch"
	| "secondary-unique-conflict"
	| "credential-version-conflict"
	| "append-only-conflict"
	| "row-constraint-conflict"
	| "invalid-row-image"
	| "source-row-too-large"
	| "resident-row-too-large"
	| "resident-read-budget";

/** Call after the failed merge transaction has rolled back. No row images enter this store. */
export function recordSyncRecoveryConflict(
	db: Database,
	peer: string,
	table: SyncedTableName,
	key: string | null,
	reason: RecoveryConflictReason,
): void {
	db.transaction(() => {
		const records = queryBuilder
			.selectFrom("sync_recovery_conflicts")
			.where("peer_site_id", "=", peer);
		const existing = getOne(
			db,
			records
				.select("reason")
				.where("table_name", "=", table)
				.where("row_key", key === null ? "is" : "=", key)
				.where("reason", "=", reason),
		);
		if (existing) return;
		// A retry still represented by the interval stays omitted even if an
		// unrelated conflict freed a detail slot in the meantime.
		const omitted = getOne(
			db,
			queryBuilder
				.selectFrom("sync_recovery_conflict_overflow")
				.select("reason")
				.where("peer_site_id", "=", peer)
				.where("table_name", "=", table)
				.where("reason", "=", reason)
				.where((eb) =>
					key === null
						? eb("keyless", "=", 1)
						: eb.and([eb("lowest_key", "<=", key), eb("highest_key", ">=", key)]),
				),
		);
		if (omitted) return;
		const now = new Date().toISOString();
		const count =
			getOne(
				db,
				records.select((eb) => eb.fn.countAll<number>().as("n")),
			)?.n ?? 0;
		if (count < RECOVERY_CONFLICT_LIMIT_PER_PEER) {
			db.run(
				`INSERT INTO sync_recovery_conflicts (peer_site_id, table_name, row_key, reason, first_seen_at)
				VALUES (?, ?, ?, ?, ?)`,
				[peer, table, key, reason, now],
			);
			return;
		}
		// Keep one conservative interval per table/reason, not a set or a count.
		db.run(
			`INSERT INTO sync_recovery_conflict_overflow
			(peer_site_id, table_name, reason, lowest_key, highest_key, keyless, first_seen_at)
			VALUES (?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT (peer_site_id, table_name, reason) DO UPDATE SET
				lowest_key = coalesce(min(lowest_key, excluded.lowest_key), lowest_key, excluded.lowest_key),
				highest_key = coalesce(max(highest_key, excluded.highest_key), highest_key, excluded.highest_key),
				keyless = max(keyless, excluded.keyless)
			WHERE (excluded.keyless = 1 AND keyless = 0)
			   OR (excluded.lowest_key IS NOT NULL AND
			       (lowest_key IS NULL OR excluded.lowest_key < lowest_key OR excluded.highest_key > highest_key))`,
			[peer, table, reason, key, key, key === null ? 1 : 0, now],
		);
	}).immediate();
}

/** A full live source-table pass can retire only its own keyless size diagnosis. */
export function clearSyncRecoverySourceSizeFailure(
	db: Database,
	peer: string,
	table: SyncedTableName,
): void {
	// Every completed live table lands here, so read before asking for the write lock.
	const recorded = (from: "sync_recovery_conflicts" | "sync_recovery_conflict_overflow") =>
		getOne(
			db,
			queryBuilder
				.selectFrom(from)
				.select("reason")
				.where("peer_site_id", "=", peer)
				.where("table_name", "=", table)
				.where("reason", "=", "source-row-too-large"),
		) !== null;
	if (!recorded("sync_recovery_conflicts") && !recorded("sync_recovery_conflict_overflow")) return;
	db.transaction(() => {
		db.run(
			"DELETE FROM sync_recovery_conflicts WHERE peer_site_id = ? AND table_name = ? AND reason = 'source-row-too-large'",
			[peer, table],
		);
		db.run(
			"DELETE FROM sync_recovery_conflict_overflow WHERE peer_site_id = ? AND table_name = ? AND reason = 'source-row-too-large'",
			[peer, table],
		);
	}).immediate();
}

/** Run only inside the page transaction: a failing page must not clear diagnostics. */
export function clearSyncRecoveryPageConflicts(
	db: Database,
	peer: string,
	table: SyncedTableName,
	keys: string[],
	// Only an ordered merge that committed the prior tombstone and live pages
	// can certify a prefix. The min/max keys of an arbitrary page prove no such thing.
	coverage?: { through: string | undefined; complete: boolean },
): void {
	const rowMatch = keys.length ? ` OR row_key IN (${keys.map(() => "?").join(", ")})` : "";
	db.run(
		`DELETE FROM sync_recovery_conflicts WHERE peer_site_id = ? AND table_name = ?
		AND (reason = 'schema-mismatch' OR ? OR row_key <= ?${rowMatch})`,
		[peer, table, coverage?.complete ? 1 : 0, coverage?.through ?? null, ...keys],
	);
	if (coverage?.complete) {
		db.run(
			"DELETE FROM sync_recovery_conflict_overflow WHERE peer_site_id = ? AND table_name = ?",
			[peer, table],
		);
		return;
	}
	const singletonMatch = keys.length
		? ` OR (lowest_key = highest_key AND highest_key IN (${keys.map(() => "?").join(", ")}))`
		: "";
	db.run(
		`DELETE FROM sync_recovery_conflict_overflow WHERE peer_site_id = ? AND table_name = ?
		AND (reason = 'schema-mismatch' OR (keyless = 0 AND (highest_key <= ?${singletonMatch})))`,
		[peer, table, coverage?.through ?? null, ...keys],
	);
}

const HELD_CHANGE = ": incoming-unique-conflict (";
const HELD_CHANGE_LINES_PER_PEER = 64;

/** A source size diagnosis alone blocks no merge; name it for what it is. */
export function syncRecoveryConflictHeading(diagnostics: readonly string[]): string {
	if (diagnostics.every((line) => line.includes(HELD_CHANGE))) return "incoming changes held";
	const sourceSizeOnly = diagnostics.every((line) =>
		/^ {4}\S+(?: \(key unavailable\)|: additional conflict details omitted): source-row-too-large \(/.test(
			line,
		),
	);
	return sourceSizeOnly ? "recovery source row too large" : "recovery merge blocked";
}

function hasLocalTable(db: Database, name: string): boolean {
	// The standalone CLI can read a database that hasn't run this schema yet.
	const table = sql`SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ${name}`;
	return getOne(db, { compile: () => table.compile(queryBuilder) }) !== null;
}

type RecoveryVerificationFailure =
	| "deadline-exceeded"
	| "cancelled"
	| "schema-mismatch"
	| "invalid-row-image"
	| "unsupported-digest-version"
	| "read-failed";

/** Record only a fixed reason; no row keys, payloads or raw exceptions. */
export function setSyncRecoveryVerificationFailure(
	db: Database,
	peer: string,
	reason: RecoveryVerificationFailure | null,
): void {
	if (reason === null) {
		db.run("DELETE FROM sync_recovery_verification_failures WHERE peer_site_id = ?", [peer]);
	} else {
		db.run(
			`INSERT INTO sync_recovery_verification_failures (peer_site_id, reason) VALUES (?, ?)
			ON CONFLICT (peer_site_id) DO UPDATE SET reason = excluded.reason WHERE reason <> excluded.reason`,
			[peer, reason],
		);
	}
}

export function getSyncRecoveryVerificationFailure(db: Database, peer: string): string | null {
	return (
		getOne(
			db,
			queryBuilder
				.selectFrom("sync_recovery_verification_failures")
				.select("reason")
				.where("peer_site_id", "=", peer),
		)?.reason ?? null
	);
}

export function listSyncRecoveryVerificationFailures(db: Database) {
	if (!hasLocalTable(db, "sync_recovery_verification_failures")) return [];
	return getAll(
		db,
		queryBuilder
			.selectFrom("sync_recovery_verification_failures")
			.selectAll()
			.orderBy("peer_site_id"),
	);
}

/** A host-local membership nonce fences removed/re-added identities without per-peer tombstones.
 * Removing any peer conservatively invalidates all outstanding local recovery attempts.
 */
export function getSyncRecoveryAttemptRevision(db: Database, peer: string): string {
	const membership =
		getOne(
			db,
			queryBuilder
				.selectFrom("host_meta")
				.select("value")
				.where("key", "=", "recovery_membership_revision"),
		)?.value ?? "initial";
	return `${membership}:${getSyncRecoveryTimeoutEpoch(db, peer)}`;
}

/** Only installed keyring removal calls this; a disconnect does not retire timeout state. */
export function clearSyncRecoveryPeer(db: Database, peer: string): void {
	db.transaction(() => {
		db.run(
			"INSERT INTO host_meta (key, value) VALUES ('recovery_membership_revision', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
			[randomUUID()],
		);
		setSyncRecoveryVerificationFailure(db, peer, null);
		clearSyncRecoveryRetry(db, peer);
		db.run("DELETE FROM sync_recovery_timeout_epochs WHERE peer_site_id = ?", [peer]);
		db.run("DELETE FROM sync_recovery_conflicts WHERE peer_site_id = ?", [peer]);
		db.run("DELETE FROM sync_recovery_conflict_overflow WHERE peer_site_id = ?", [peer]);
		db.run("DELETE FROM sync_replay_holes WHERE peer_site_id = ?", [peer]);
	}).immediate();
}

/** A missing epoch is the initial revision, including for timeouts from older releases. */
export function getSyncRecoveryTimeoutEpoch(db: Database, peer: string): number {
	return (
		getOne(
			db,
			queryBuilder
				.selectFrom("sync_recovery_timeout_epochs")
				.select("epoch")
				.where("peer_site_id", "=", peer),
		)?.epoch ?? 0
	);
}

function recoveryTimeoutTarget(db: Database, peer: string) {
	const target = sql<{
		reason: string | null;
		epoch: number;
		membership_revision: string;
		first_missed_hlc: string | null;
		pruned_through_hlc: string | null;
	}>`
		SELECT failure.reason, coalesce(revision.epoch, 0) AS epoch,
   coalesce((SELECT value FROM host_meta WHERE key = 'recovery_membership_revision'), 'initial') AS membership_revision,
			gap.first_missed_hlc, gap.pruned_through_hlc
		FROM (SELECT ${peer} AS peer) AS target
		LEFT JOIN sync_recovery_verification_failures AS failure ON failure.peer_site_id = target.peer
		LEFT JOIN sync_recovery_timeout_epochs AS revision ON revision.peer_site_id = target.peer
		LEFT JOIN sync_recovery_obligations AS gap ON gap.peer_site_id = target.peer
		WHERE failure.peer_site_id IS NOT NULL OR gap.peer_site_id IS NOT NULL
			OR EXISTS (SELECT 1 FROM sync_state WHERE peer_site_id = target.peer)
			OR EXISTS (SELECT 1 FROM hosts WHERE site_id = target.peer AND deleted = 0)
	`;
	return getOne(db, { compile: () => target.compile(queryBuilder) });
}

/** Operator-only; the preview runs outside the write lock. Recheck after it returns. */
export function resetSyncRecoveryTimeout(db: Database, peer: string, preview: () => void): void {
	if (!hasLocalTable(db, "sync_recovery_timeout_epochs")) {
		throw new Error("Start the upgraded daemon before resetting a recovery verification timeout.");
	}
	const expected = recoveryTimeoutTarget(db, peer);
	const name = JSON.stringify(peer);
	if (!expected)
		throw new Error(`Unknown peer site ID ${name}. Copy the full site ID from sync-status.`);
	if (expected.reason !== "deadline-exceeded") {
		throw new Error(`No recovery verification timeout is recorded for ${name}.`);
	}
	preview();
	db.transaction(() => {
		const actual = recoveryTimeoutTarget(db, peer);
		if (
			actual?.reason !== expected.reason ||
			actual.epoch !== expected.epoch ||
			actual.membership_revision !== expected.membership_revision ||
			actual.first_missed_hlc !== expected.first_missed_hlc ||
			actual.pruned_through_hlc !== expected.pruned_through_hlc
		) {
			throw new Error(
				`The recovery verification timeout for ${name} changed. Check sync-status and try again.`,
			);
		}
		setSyncRecoveryVerificationFailure(db, peer, null);
	}).immediate();
}

export const MAX_SYNC_RECOVERY_RETRY_MS = 60_000;
export const SYNC_RECOVERY_RECEIPT_TTL_MS = 30_000;
const MAX_RECOVERY_FAILURE_COUNT = 7;

type RecoveryRetryReason = "digest-mismatch" | "read-failed" | "cancelled";
interface RecoveryRetryGap {
	first_missed_hlc: string;
	pruned_through_hlc: string;
}

function recoveryRetryRows() {
	return queryBuilder
		.selectFrom("sync_recovery_retry as retry")
		.innerJoin("sync_recovery_obligations as gap", (join) =>
			join
				.onRef("gap.peer_site_id", "=", "retry.peer_site_id")
				.onRef("gap.first_missed_hlc", "=", "retry.first_missed_hlc")
				.onRef("gap.pruned_through_hlc", "=", "retry.pruned_through_hlc"),
		)
		.selectAll("retry");
}

function remainingRecoveryDelay(row: { failure_count: number; failed_at_ms: number }, now: number) {
	if (row.failure_count === 0) return 0;
	const delay = Math.min(MAX_SYNC_RECOVERY_RETRY_MS, 1000 * 2 ** (row.failure_count - 1));
	return Math.max(0, delay - Math.max(0, now - row.failed_at_ms));
}

/** Call only after the socket has released any live receipt for this peer. */
export function getSyncRecoveryRetryDelay(db: Database, peer: string, now: number): number {
	const query = recoveryRetryRows().where("retry.peer_site_id", "=", peer);
	let retry = getOne(db, query);
	if (retry?.receipt_started_at_ms != null) {
		// The last process lost its receipt. Settle it once, at reconnect or
		// when the receipt would have expired, whichever happened first.
		finishSyncRecoveryReceipt(
			db,
			peer,
			retry,
			Math.min(now, retry.receipt_started_at_ms + SYNC_RECOVERY_RECEIPT_TTL_MS),
		);
		retry = getOne(db, query);
	}
	if (!retry || retry.failure_count === 0) return 0;
	if (now < retry.failed_at_ms) {
		// A backwards step reanchors one full delay without resetting the count.
		// Persist it so reconnects and restarts do not keep reapplying the delay.
		db.run(
			"UPDATE sync_recovery_retry SET failed_at_ms = ? WHERE peer_site_id = ? AND failed_at_ms = ?",
			[now, peer, retry.failed_at_ms],
		);
	}
	return remainingRecoveryDelay(retry, now);
}

/** Persist before sending the first receipt byte; this does not count a failure yet. */
export function reserveSyncRecoveryReceipt(
	db: Database,
	peer: string,
	gap: RecoveryRetryGap,
	now: number,
): boolean {
	return (
		db.run(
			`INSERT INTO sync_recovery_retry
		SELECT peer_site_id, first_missed_hlc, pruned_through_hlc, 'cancelled', 0, ?4, ?4
		FROM sync_recovery_obligations
		WHERE peer_site_id = ?1 AND first_missed_hlc = ?2 AND pruned_through_hlc = ?3
		ON CONFLICT (peer_site_id) DO UPDATE SET receipt_started_at_ms = excluded.receipt_started_at_ms
		WHERE first_missed_hlc = excluded.first_missed_hlc
			AND pruned_through_hlc = excluded.pruned_through_hlc AND receipt_started_at_ms IS NULL`,
			[peer, gap.first_missed_hlc, gap.pruned_through_hlc, now],
		).changes === 1
	);
}

/** Consume the reservation once. Null releases it without charging superseded credentials. */
export function finishSyncRecoveryReceipt(
	db: Database,
	peer: string,
	gap: RecoveryRetryGap,
	failedAt: number | null,
): void {
	db.run(
		`UPDATE sync_recovery_retry SET receipt_started_at_ms = NULL,
			failure_count = CASE WHEN ?4 IS NULL THEN failure_count ELSE min(?5, failure_count + 1) END,
			reason = CASE WHEN ?4 IS NULL THEN reason ELSE 'cancelled' END,
			failed_at_ms = coalesce(?4, failed_at_ms)
		WHERE peer_site_id = ?1 AND first_missed_hlc = ?2 AND pruned_through_hlc = ?3
			AND receipt_started_at_ms IS NOT NULL
			AND EXISTS (SELECT 1 FROM sync_recovery_obligations
				WHERE peer_site_id = ?1 AND first_missed_hlc = ?2 AND pruned_through_hlc = ?3)`,
		[peer, gap.first_missed_hlc, gap.pruned_through_hlc, failedAt, MAX_RECOVERY_FAILURE_COUNT],
	);
}

export function recordSyncRecoveryRetry(
	db: Database,
	peer: string,
	gap: RecoveryRetryGap,
	reason: RecoveryRetryReason,
	now: number,
): void {
	// Only the current gap may acquire a record. The single statement covers
	// the check and update, even if another connection widened the gap.
	db.run(
		`INSERT INTO sync_recovery_retry
		SELECT peer_site_id, first_missed_hlc, pruned_through_hlc, ?4, 1, ?5, NULL
		FROM sync_recovery_obligations
		WHERE peer_site_id = ?1 AND first_missed_hlc = ?2 AND pruned_through_hlc = ?3
		ON CONFLICT (peer_site_id) DO UPDATE SET
			failure_count = CASE WHEN first_missed_hlc = excluded.first_missed_hlc
				AND pruned_through_hlc = excluded.pruned_through_hlc THEN min(?6, failure_count + 1) ELSE 1 END,
			first_missed_hlc = excluded.first_missed_hlc,
			pruned_through_hlc = excluded.pruned_through_hlc,
			reason = excluded.reason, failed_at_ms = excluded.failed_at_ms`,
		[peer, gap.first_missed_hlc, gap.pruned_through_hlc, reason, now, MAX_RECOVERY_FAILURE_COUNT],
	);
}

export function clearSyncRecoveryRetry(db: Database, peer: string, gap?: RecoveryRetryGap): void {
	if (gap) {
		db.run(
			"DELETE FROM sync_recovery_retry WHERE peer_site_id = ? AND first_missed_hlc = ? AND pruned_through_hlc = ?",
			[peer, gap.first_missed_hlc, gap.pruned_through_hlc],
		);
	} else {
		db.run("DELETE FROM sync_recovery_retry WHERE peer_site_id = ?", [peer]);
	}
}

/** Shared by sync-status and clusterinfo; reading status never extends a delay. */
export function listSyncRecoveryRetryLines(db: Database, now = Date.now()): Map<string, string> {
	if (!hasLocalTable(db, "sync_recovery_retry") || !hasLocalTable(db, "sync_recovery_obligations"))
		return new Map();
	return new Map(
		getAll(
			db,
			recoveryRetryRows().where("retry.failure_count", ">", 0).orderBy("retry.peer_site_id"),
		).map((row) => {
			const delay = remainingRecoveryDelay(row, now);
			const count =
				row.failure_count >= MAX_RECOVERY_FAILURE_COUNT
					? `${MAX_RECOVERY_FAILURE_COUNT}+`
					: row.failure_count;
			const failures = row.failure_count === 1 ? "failure" : "failures";
			return [
				row.peer_site_id,
				`recovery verification failed: ${row.reason} (${count} consecutive ${failures}; ${delay ? `retry in ${delay} ms` : "retry available"})`,
			];
		}),
	);
}

/** The stored version of one synced row, for settling a held incoming change (#933). */
export function findSyncedRowVersion(
	db: Database,
	table: SyncedTableName,
	pkColumn: string,
	id: string,
): { modified_at: string | null } | null {
	const query = sql<{
		modified_at: string | null;
	}>`SELECT modified_at FROM ${sql.table(table)} WHERE ${sql.ref(pkColumn)} = ${id}`;
	return getOne(db, { compile: () => query.compile(queryBuilder) });
}

/** Changes held back by a unique value another row owns (#933), by table and row only. */
function addHeldChangeLines(db: Database, byPeer: Map<string, string[]>): void {
	if (!hasLocalTable(db, "sync_replay_holes")) return;
	const peers = getAll(
		db,
		queryBuilder
			.selectFrom("sync_replay_holes")
			.select((eb) => ["peer_site_id", eb.fn.countAll<number>().as("n")])
			.groupBy("peer_site_id"),
	);
	for (const { peer_site_id, n } of peers) {
		const lines = byPeer.get(peer_site_id) ?? [];
		const held = getAll(
			db,
			queryBuilder
				.selectFrom("sync_replay_holes")
				.select(["table_name", "row_id", "first_seen_at"])
				.where("peer_site_id", "=", peer_site_id)
				.orderBy("incoming_hlc")
				.limit(HELD_CHANGE_LINES_PER_PEER),
		);
		for (const row of held) {
			lines.push(
				`    ${row.table_name} key ${JSON.stringify(row.row_id)}${HELD_CHANGE}first seen: ${row.first_seen_at})`,
			);
		}
		if (n > held.length) lines.push(`    all tables${HELD_CHANGE}${n - held.length} more)`);
		byPeer.set(peer_site_id, lines);
	}
}

export function listSyncRecoveryConflictLines(db: Database): Map<string, string[]> {
	const byPeer = new Map<string, string[]>();
	addRecoveryConflictLines(db, byPeer);
	addHeldChangeLines(db, byPeer);
	return byPeer;
}

function addRecoveryConflictLines(db: Database, byPeer: Map<string, string[]>): void {
	if (!hasLocalTable(db, "sync_recovery_conflicts")) return;
	const rows = getAll(
		db,
		queryBuilder
			.selectFrom("sync_recovery_conflicts")
			.selectAll()
			.orderBy("peer_site_id")
			.orderBy("table_name")
			.orderBy("row_key")
			.orderBy("reason"),
	);
	for (const row of rows) {
		const key =
			row.reason === "schema-mismatch"
				? " (table schema)"
				: row.row_key === null
					? " (key unavailable)"
					: ` key ${JSON.stringify(row.row_key)}`;
		const lines = byPeer.get(row.peer_site_id) ?? [];
		lines.push(`    ${row.table_name}${key}: ${row.reason} (first seen: ${row.first_seen_at})`);
		byPeer.set(row.peer_site_id, lines);
	}
	if (hasLocalTable(db, "sync_recovery_conflict_overflow")) {
		const overflow = getAll(
			db,
			queryBuilder
				.selectFrom("sync_recovery_conflict_overflow")
				.selectAll()
				.orderBy("peer_site_id")
				.orderBy("table_name")
				.orderBy("reason"),
		);
		for (const row of overflow) {
			const lines = byPeer.get(row.peer_site_id) ?? [];
			lines.push(
				`    ${row.table_name}: additional conflict details omitted: ${row.reason} (first omitted: ${row.first_seen_at})`,
			);
			byPeer.set(row.peer_site_id, lines);
		}
	}
}

export function countSyncStatePeers(db: Database): number {
	const row = getOne(
		db,
		queryBuilder.selectFrom("sync_state").select((eb) => eb.fn.countAll<number>().as("count")),
	);
	return row?.count ?? 0;
}

export function getMinSyncReceivedHlc(db: Database): string {
	const row = getOne(
		db,
		queryBuilder
			.selectFrom("sync_state")
			.select((eb) => eb.fn.min<string | null>("last_received").as("min_hlc")),
	);
	return row?.min_hlc ?? HLC_ZERO;
}
