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

/**
 * Incoming changes to one row that could not be stored (#933). Never carries row
 * contents. Changes with an ordered version share one hole per peer and row (#949):
 * once the newest is stored, replay would discard every earlier one. A credential,
 * or a change without a version, has a hole of its own.
 */
interface ReplayHole {
	peer_site_id: string;
	/** The first change held. */
	incoming_hlc: string;
	table_name: SyncedTableName;
	/** From `journalRowId`. */
	row_id: string;
	/** The newest version held. Null when the change carried none. */
	incoming_modified_at: string | null;
}

/** `modified_at` alone does not order a credential's versions. */
function hasOrderedVersion(hole: ReplayHole): boolean {
	return (
		hole.incoming_modified_at !== null &&
		TABLE_REDUCER_MAP[hole.table_name] !== "credential-generation"
	);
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
 * Merge a peer's holes for one row, which an earlier build recorded per version,
 * into the first. Returns that hole, or null when there is none.
 */
function mergeRowHoles(db: Database, row: ReplayHole): ReplayHole | null {
	const key = [row.peer_site_id, row.table_name, row.row_id];
	const where =
		"peer_site_id = ? AND table_name = ? AND row_id = ? AND incoming_modified_at IS NOT NULL";
	const [first, ...later] = db
		.query<ReplayHole, string[]>(
			`SELECT * FROM sync_replay_holes WHERE ${where} ORDER BY incoming_hlc`,
		)
		.all(...key);
	if (!first || later.length === 0) return first ?? null;
	db.run(`DELETE FROM sync_replay_holes WHERE ${where} AND incoming_hlc > ?`, [
		...key,
		first.incoming_hlc,
	]);
	return later.reduce((merged, hole) => extendHole(db, merged, hole), first);
}

/** Make `hole` cover `change` too: the earlier HLC and the newer version. */
function extendHole(db: Database, hole: ReplayHole, change: ReplayHole): ReplayHole {
	const incoming_hlc =
		change.incoming_hlc < hole.incoming_hlc ? change.incoming_hlc : hole.incoming_hlc;
	const incoming_modified_at =
		(change.incoming_modified_at ?? "") > (hole.incoming_modified_at ?? "")
			? change.incoming_modified_at
			: hole.incoming_modified_at;
	if (incoming_hlc !== hole.incoming_hlc || incoming_modified_at !== hole.incoming_modified_at) {
		db.run(
			`UPDATE sync_replay_holes SET incoming_hlc = ?, incoming_modified_at = ?
			WHERE peer_site_id = ? AND incoming_hlc = ?`,
			[incoming_hlc, incoming_modified_at, hole.peer_site_id, hole.incoming_hlc],
		);
	}
	return { ...hole, incoming_hlc, incoming_modified_at };
}

function countHoles(db: Database, peerSiteId: string): number {
	const count = db
		.query<{ n: number }, [string]>(
			"SELECT count(*) AS n FROM sync_replay_holes WHERE peer_site_id = ?",
		)
		.get(peerSiteId);
	return count?.n ?? 0;
}

function mergePeerHoles(db: Database, peerSiteId: string): void {
	const repeated = db
		.query<ReplayHole, [string]>(
			`SELECT * FROM sync_replay_holes
			WHERE peer_site_id = ? AND incoming_modified_at IS NOT NULL
			GROUP BY table_name, row_id HAVING count(*) > 1`,
		)
		.all(peerSiteId);
	for (const row of repeated) if (hasOrderedVersion(row)) mergeRowHoles(db, row);
}

/**
 * Call inside the replay transaction. Returns whether the hole is new, rather than
 * one already held for this change or extended to cover it.
 */
export function recordReplayHole(db: Database, change: ReplayHole): boolean {
	const hole = { ...change, row_id: journalRowId(change.row_id) };
	if (hasOrderedVersion(hole)) {
		const held = mergeRowHoles(db, hole);
		if (held && !satisfies(storedVersion(db, change.table_name, change.row_id), held)) {
			extendHole(db, held, hole);
			return false;
		}
		// An earlier event in this batch settled it, so the fence can start here instead.
		if (held) deleteHole(db, held);
	}
	const known = db
		.query("SELECT 1 FROM sync_replay_holes WHERE peer_site_id = ? AND incoming_hlc = ?")
		.get(hole.peer_site_id, hole.incoming_hlc);
	if (known) return false;
	if (countHoles(db, hole.peer_site_id) >= MAX_REPLAY_HOLES_PER_PEER) {
		mergePeerHoles(db, hole.peer_site_id);
		if (countHoles(db, hole.peer_site_id) >= MAX_REPLAY_HOLES_PER_PEER) {
			throw new Error("Too many unresolved incoming conflicts from this peer; batch refused");
		}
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

/** Matches the version too, so a hole extended since it was read stays. */
function deleteHole(db: Database, hole: ReplayHole): void {
	db.run(
		`DELETE FROM sync_replay_holes
		WHERE peer_site_id = ? AND incoming_hlc = ? AND incoming_modified_at IS ?`,
		[hole.peer_site_id, hole.incoming_hlc, hole.incoming_modified_at],
	);
}

type StoredVersion = ReturnType<typeof findSyncedRowVersion>;

function storedVersion(db: Database, table: SyncedTableName, rowId: string): StoredVersion {
	return findSyncedRowVersion(db, table, getPkColumn(table), rowId);
}

/** Whether replaying every change the hole covers would find the stored row already as new. */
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
			if (isSatisfied(db, hole)) deleteHole(db, hole);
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
		const own = db.query<ReplayHole, [string, string]>(
			"SELECT * FROM sync_replay_holes WHERE peer_site_id = ? AND incoming_hlc = ?",
		);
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
			if (!row.stored) continue;
			// A shared hole may cover newer versions than this one, so only its version settles it.
			const hole = own.get(peerSiteId, change.hlc);
			if (hole && !hasOrderedVersion(hole)) deleteHole(db, hole);
		}
		// A newer version from any peer settles every older hole for the row.
		for (const { change, stored } of rows.values()) {
			for (const hole of sameRow.all(change.table, journalRowId(change.rowId))) {
				if (satisfies(stored, hole)) deleteHole(db, hole);
			}
		}
	}
	// A local edit, a recovery page or an older build may have stored the row meanwhile.
	let hole = firstHole(db, peerSiteId);
	while (hole && isSatisfied(db, hole)) {
		deleteHole(db, hole);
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
