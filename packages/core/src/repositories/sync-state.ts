import type { Database } from "bun:sqlite";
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
	| "invalid-row-image";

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

export function listSyncRecoveryConflictLines(db: Database): Map<string, string[]> {
	if (!hasLocalTable(db, "sync_recovery_conflicts")) return new Map();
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
	const byPeer = new Map<string, string[]>();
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
	return byPeer;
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
