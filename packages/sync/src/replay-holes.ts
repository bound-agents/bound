import { type Database, SQLiteError } from "bun:sqlite";
import { createHash } from "node:crypto";
import { findSyncedRowVersion, getPkColumn } from "@bound/core";
import {
	type ChangeLogEntry,
	HLC_ZERO,
	type SyncedTableName,
	TABLE_REDUCER_MAP,
} from "@bound/shared";
import { getPeerCursor, updatePeerCursor } from "./peer-cursor.js";

/**
 * A new conflict past this many unresolved ones refuses the whole batch without
 * an acknowledgement. Holes are never evicted to make room.
 */
export const MAX_REPLAY_HOLES_PER_PEER = 10_000;

/** An incoming change that could not be stored (#933). Never carries row contents. */
interface ReplayHole {
	peer_site_id: string;
	incoming_hlc: string;
	table_name: SyncedTableName;
	/** From `journalRowId`. */
	row_id: string;
	/** Null when the change carried no version. */
	incoming_modified_at: string | null;
}

/**
 * Only a secondary uniqueness conflict in a synced table can be set aside. The
 * reducers handle primary keys themselves, so a primary-key error here means the
 * local changelog is wrong and must fail the batch.
 */
export function isUniquenessConflict(error: unknown): boolean {
	return error instanceof SQLiteError && error.code === "SQLITE_CONSTRAINT_UNIQUE";
}

const MAX_JOURNALED_ROW_ID_BYTES = 1_024;
const ROW_ID_DIGEST = "sha256:";

/** The row ID, or its digest when it is oversized or could be mistaken for a digest. */
function journalRowId(rowId: string): string {
	if (Buffer.byteLength(rowId) <= MAX_JOURNALED_ROW_ID_BYTES && !rowId.startsWith(ROW_ID_DIGEST)) {
		return rowId;
	}
	return ROW_ID_DIGEST + createHash("sha256").update(rowId).digest("hex");
}

/**
 * Call inside the replay transaction. Returns whether the hole is new. A copy of a
 * version already held under an earlier HLC adds none: that hole fences the copy,
 * and whatever stores the version settles both.
 */
export function recordReplayHole(db: Database, change: ReplayHole): boolean {
	const hole = { ...change, row_id: journalRowId(change.row_id) };
	const known = db
		.query("SELECT 1 FROM sync_replay_holes WHERE peer_site_id = ? AND incoming_hlc = ?")
		.get(hole.peer_site_id, hole.incoming_hlc);
	if (known) return false;
	// `modified_at` alone does not identify a credential's version.
	if (TABLE_REDUCER_MAP[hole.table_name] !== "credential-generation") {
		const sameVersion = db
			.query(
				`SELECT 1 FROM sync_replay_holes WHERE table_name = ? AND row_id = ?
				AND peer_site_id = ? AND incoming_modified_at = ? AND incoming_hlc < ? LIMIT 1`,
			)
			.get(
				hole.table_name,
				hole.row_id,
				hole.peer_site_id,
				hole.incoming_modified_at,
				hole.incoming_hlc,
			);
		if (sameVersion) return false;
	}
	const count = db
		.query<{ n: number }, [string]>(
			"SELECT count(*) AS n FROM sync_replay_holes WHERE peer_site_id = ?",
		)
		.get(hole.peer_site_id);
	if ((count?.n ?? 0) >= MAX_REPLAY_HOLES_PER_PEER) {
		throw new Error("Too many unresolved incoming conflicts from this peer; batch refused");
	}
	db.run(
		`INSERT INTO sync_replay_holes
		(peer_site_id, incoming_hlc, table_name, row_id, incoming_modified_at, first_seen_at)
		VALUES (?, ?, ?, ?, ?, ?)`,
		[
			hole.peer_site_id,
			hole.incoming_hlc,
			hole.table_name,
			hole.row_id,
			hole.incoming_modified_at,
			new Date().toISOString(),
		],
	);
	return true;
}

function deleteHole(db: Database, peerSiteId: string, hlc: string): void {
	db.run("DELETE FROM sync_replay_holes WHERE peer_site_id = ? AND incoming_hlc = ?", [
		peerSiteId,
		hlc,
	]);
}

type StoredVersion = ReturnType<typeof findSyncedRowVersion>;

function storedVersion(db: Database, table: SyncedTableName, rowId: string): StoredVersion {
	return findSyncedRowVersion(db, table, getPkColumn(table), rowId);
}

/** Whether replaying the held change now would find the stored row already as new. */
function satisfies(row: StoredVersion, hole: ReplayHole): boolean {
	const reducer = TABLE_REDUCER_MAP[hole.table_name];
	// The journal does not hold a credential's full version, so wait for its replay.
	if (!row || !reducer || reducer === "credential-generation") return false;
	// Without a version, replay keeps an existing append-only row and overwrites any other.
	if (hole.incoming_modified_at === null) return reducer === "append-only";
	return row.modified_at !== null && row.modified_at >= hole.incoming_modified_at;
}

function isSatisfied(db: Database, hole: ReplayHole): boolean {
	// A digest names no row to look up; an event for the row has to settle it.
	if (hole.row_id.startsWith(ROW_ID_DIGEST)) return false;
	return satisfies(storedVersion(db, hole.table_name, hole.row_id), hole);
}

function firstHole(db: Database, peerSiteId: string): ReplayHole | null {
	return db
		.query<ReplayHole, [string]>(
			"SELECT * FROM sync_replay_holes WHERE peer_site_id = ? ORDER BY incoming_hlc LIMIT 1",
		)
		.get(peerSiteId);
}

/** After a complete row pull: the committed rows, not the pull's outcome, settle holes. */
export function retireSatisfiedReplayHoles(db: Database, table: string): void {
	const holes = db
		.query<ReplayHole, [string]>("SELECT * FROM sync_replay_holes WHERE table_name = ?")
		.all(table);
	for (const hole of holes) {
		db.transaction(() => {
			if (isSatisfied(db, hole)) deleteHole(db, hole.peer_site_id, hole.incoming_hlc);
		}).immediate();
	}
}

/** A change that replayed without a conflict: stored now, or already superseded. */
export interface SettledChange {
	hlc: string;
	table: SyncedTableName;
	rowId: string;
}

/**
 * Finish a batch inside its replay transaction: retire the holes it settled, then
 * move `last_received` up to, never past, the first one left. Returns the highest
 * HLC in this batch that is safe to acknowledge, or null when there is none.
 */
export function settleReplayBatch(
	db: Database,
	peerSiteId: string,
	entries: ChangeLogEntry[],
	settled: SettledChange[],
): string | null {
	// Raw read justification: host-local journal, read inside the replay transaction.
	if (db.query("SELECT 1 FROM sync_replay_holes LIMIT 1").get()) {
		const sameRow = db.query<ReplayHole, [string, string]>(
			"SELECT * FROM sync_replay_holes WHERE table_name = ? AND row_id = ?",
		);
		const rows = new Map<string, { change: SettledChange; stored: StoredVersion }>();
		for (const change of settled) {
			const key = `${change.table}:${change.rowId}`;
			const row = rows.get(key) ?? {
				change,
				stored: storedVersion(db, change.table, change.rowId),
			};
			rows.set(key, row);
			if (row.stored) deleteHole(db, peerSiteId, change.hlc);
		}
		// A newer version from any peer settles every older hole for the row.
		for (const { change, stored } of rows.values()) {
			for (const hole of sameRow.all(change.table, journalRowId(change.rowId))) {
				if (satisfies(stored, hole)) deleteHole(db, hole.peer_site_id, hole.incoming_hlc);
			}
		}
	}
	// A local edit, a recovery page or an older build may have stored the row meanwhile.
	let hole = firstHole(db, peerSiteId);
	while (hole && isSatisfied(db, hole)) {
		deleteHole(db, peerSiteId, hole.incoming_hlc);
		hole = firstHole(db, peerSiteId);
	}

	let safe: string | null = null;
	for (const { hlc } of entries) {
		if ((!hole || hlc < hole.incoming_hlc) && (safe === null || hlc > safe)) safe = hlc;
	}
	const stored = getPeerCursor(db, peerSiteId)?.last_received ?? HLC_ZERO;
	const previous = hole && stored >= hole.incoming_hlc ? HLC_ZERO : stored;
	updatePeerCursor(db, peerSiteId, {
		last_received: safe !== null && safe > previous ? safe : previous,
	});
	return safe;
}
