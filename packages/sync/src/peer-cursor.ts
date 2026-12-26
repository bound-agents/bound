import type { Database } from "bun:sqlite";
import { HLC_ZERO, type SyncState } from "@bound/shared";

// Both outbound writers bind peer_site_id first. Check the durable fence in
// the write itself, so an ordinary ACK can never race obligation creation.
const NO_RECOVERY_GAP =
	"NOT EXISTS (SELECT 1 FROM sync_recovery_obligations WHERE peer_site_id = ?1)";

export function getPeerCursor(db: Database, peerSiteId: string): SyncState | null {
	const result = db
		.query(
			`SELECT peer_site_id, last_received, last_sent, last_confirmed, last_sync_at, sync_errors
			FROM sync_state
			WHERE peer_site_id = ?`,
		)
		.get(peerSiteId) as SyncState | undefined;

	return result ?? null;
}

export function updatePeerCursor(
	db: Database,
	peerSiteId: string,
	updates: Partial<
		Pick<SyncState, "last_received" | "last_sent" | "last_confirmed" | "sync_errors">
	>,
): void {
	const now = new Date().toISOString();

	const setClauses = ["last_sync_at = excluded.last_sync_at"];
	if (updates.last_received !== undefined)
		setClauses.push("last_received = excluded.last_received");
	if (updates.last_sent !== undefined) setClauses.push("last_sent = excluded.last_sent");
	if (updates.last_confirmed !== undefined) {
		// Delayed ACKs cannot revoke evidence already recorded for this peer.
		setClauses.push("last_confirmed = MAX(sync_state.last_confirmed, excluded.last_confirmed)");
	}
	if (updates.sync_errors !== undefined) setClauses.push("sync_errors = excluded.sync_errors");

	// Snapshot ACKs supply both inbound and outbound fields. Ignore the whole
	// ACK while fenced; independent inbound replay uses last_received alone.
	const outbound = updates.last_sent !== undefined || updates.last_confirmed !== undefined;
	db.run(
		`INSERT INTO sync_state (peer_site_id, last_received, last_sent, last_confirmed, sync_errors, last_sync_at)
		SELECT ?, ?, ?, ?, ?, ? WHERE ${outbound ? NO_RECOVERY_GAP : "TRUE"}
		ON CONFLICT(peer_site_id) DO UPDATE SET
		${setClauses.join(", ")}`,
		[
			peerSiteId,
			updates.last_received ?? HLC_ZERO,
			updates.last_sent ?? HLC_ZERO,
			updates.last_confirmed ?? HLC_ZERO,
			updates.sync_errors ?? 0,
			now,
		] as const,
	);
}

/**
 * Apply a peer's CHANGELOG_ACK. `last_confirmed` and `last_sent` both only move
 * forward here: an ACK for an earlier frame that arrives after the drain has
 * advanced `last_sent` past it must not rewind the drain cursor (#602), or the
 * next resume re-sends frames the peer already holds. Intentional resets (e.g.
 * snapshot seeding to HLC_ZERO) go through {@link updatePeerCursor}.
 */
export function advancePeerCursorFromAck(db: Database, peerSiteId: string, cursor: string): void {
	db.run(
		`INSERT INTO sync_state (peer_site_id, last_received, last_sent, last_confirmed, sync_errors, last_sync_at)
		SELECT ?, ?, ?, ?, 0, ? WHERE ${NO_RECOVERY_GAP}
		ON CONFLICT(peer_site_id) DO UPDATE SET
		last_sync_at = excluded.last_sync_at,
		last_sent = MAX(sync_state.last_sent, excluded.last_sent),
		last_confirmed = MAX(sync_state.last_confirmed, excluded.last_confirmed)`,
		[peerSiteId, HLC_ZERO, cursor, cursor, new Date().toISOString()] as const,
	);
}

export function resetSyncErrors(db: Database, peerSiteId: string): void {
	db.run("UPDATE sync_state SET sync_errors = 0 WHERE peer_site_id = ?", [peerSiteId]);
}

export function incrementSyncErrors(db: Database, peerSiteId: string): void {
	// First try to insert if doesn't exist
	db.run(
		`INSERT INTO sync_state (peer_site_id, sync_errors, last_received, last_sent)
		VALUES (?, 1, '${HLC_ZERO}', '${HLC_ZERO}')
		ON CONFLICT(peer_site_id) DO UPDATE SET
		sync_errors = sync_errors + 1`,
		[peerSiteId],
	);
}

/**
 * The confirmed-sync watermark for a peer: the highest HLC this peer has
 * acknowledged receiving from us (`last_confirmed`). This is the ONLY input
 * allowed to decide a delegation range anchor (R-UD11). A range segment may
 * cover a row only if that row's latest change_log HLC <= this watermark, so
 * the consumer already holds every row the range points at. That relies on the
 * outbound selection: a peer is sent every retained entry it neither wrote nor
 * supplied, so its cumulative ACK never covers one it was not sent (#916).
 *
 * Defaults to HLC_ZERO when no confirmation exists or the stored confirmation
 * would cover a pending gap. This forces all segments inline (R-UD6).
 */
export function getConfirmedSyncWatermark(db: Database, peerSiteId: string): string {
	const row = db
		.query<{ last_confirmed: string }, [string]>(
			`SELECT cursor.last_confirmed FROM sync_state AS cursor
			 LEFT JOIN sync_recovery_obligations AS gap USING (peer_site_id)
			 WHERE cursor.peer_site_id = ?
			 AND (gap.first_missed_hlc IS NULL OR cursor.last_confirmed < gap.first_missed_hlc)`,
		)
		.get(peerSiteId);
	return row?.last_confirmed ?? HLC_ZERO;
}

/** Minimum safe outbound acknowledgement across tracked peers and durable gaps, for pruning. */
export function getMinConfirmedHlc(db: Database): string {
	const row = db
		.query<{ min_hlc: string | null }, [string]>(
			`
		SELECT MIN(safe_hlc) AS min_hlc FROM (
			SELECT CASE WHEN cursor.last_confirmed >= gap.first_missed_hlc THEN ?1
				ELSE cursor.last_confirmed END AS safe_hlc
			FROM sync_state AS cursor LEFT JOIN sync_recovery_obligations AS gap USING (peer_site_id)
			UNION ALL
			SELECT ?1 FROM sync_recovery_obligations AS gap
			WHERE NOT EXISTS (SELECT 1 FROM sync_state WHERE peer_site_id = gap.peer_site_id)
		)
	`,
		)
		.get(HLC_ZERO);
	return row?.min_hlc ?? HLC_ZERO;
}
