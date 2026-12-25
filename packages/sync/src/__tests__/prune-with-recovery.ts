import type { Database } from "bun:sqlite";
import { raiseChangeLogHlcFloor } from "@bound/core";
import { HLC_ZERO } from "@bound/shared";

const PRUNE_BATCH_SIZE = 1_000;

/** Record a gap in the same write transaction as the bounded prefix deletion. */
function recordRecoveryObligation(
	db: Database,
	peerSiteId: string,
	firstMissedHlc: string,
	prunedThroughHlc: string,
): void {
	if (!db.inTransaction) throw new Error("Recording a recovery obligation requires a transaction");
	raiseChangeLogHlcFloor(db, prunedThroughHlc);
	db.run(
		`INSERT INTO sync_recovery_obligations (peer_site_id, first_missed_hlc, pruned_through_hlc)
		 VALUES (?, ?, ?)
		 ON CONFLICT(peer_site_id) DO UPDATE SET
			first_missed_hlc = MIN(first_missed_hlc, excluded.first_missed_hlc),
			pruned_through_hlc = MAX(pruned_through_hlc, excluded.pruned_through_hlc)`,
		[peerSiteId, firstMissedHlc, prunedThroughHlc],
	);
	// An offline peer may have accepted frames on its last socket without
	// acknowledging them. Discard optimistic progress that crossed the gap in
	// the same transaction as the obligation and deletion.
	db.run(
		`UPDATE sync_state
		 SET last_sent = CASE WHEN last_confirmed < ?1 THEN last_confirmed ELSE ?2 END
		 WHERE peer_site_id = ?3 AND last_sent >= ?1`,
		[firstMissedHlc, HLC_ZERO, peerSiteId],
	);
}

/** Simulate hub deletion past an ACK in tests. Production never imports this module. */
export function pruneWithRecoveryForTest(
	db: Database,
	candidateCutoff: string,
	canPrunePastAck: (peerSiteId: string) => boolean,
): { deleted: number } {
	return db
		.transaction(() => {
			// A gap survives even if legacy snapshot cleanup removed the peer's cursor.
			// In that case conservatively pin until the cursor and capability are re-established.
			const peers = db
				.query<{ peer_site_id: string; last_confirmed: string; tracked: number }, [string]>(
					`
			SELECT peer_site_id, last_confirmed, 1 AS tracked FROM sync_state
			UNION ALL
			SELECT peer_site_id, ?, 0 FROM sync_recovery_obligations AS obligation
			WHERE NOT EXISTS (SELECT 1 FROM sync_state WHERE peer_site_id = obligation.peer_site_id)
		`,
				)
				.all(HLC_ZERO);
			let cutoff = candidateCutoff;
			for (const peer of peers) {
				if (
					(!peer.tracked || !canPrunePastAck(peer.peer_site_id)) &&
					peer.last_confirmed < cutoff
				) {
					cutoff = peer.last_confirmed;
				}
			}
			if (cutoff <= HLC_ZERO) return { deleted: 0 };
			const batch = db
				.query<{ hlc: string }, [string, number]>(
					"SELECT hlc FROM change_log WHERE hlc <= ? ORDER BY hlc LIMIT ?",
				)
				.all(cutoff, PRUNE_BATCH_SIZE);
			const through = batch.at(-1)?.hlc;
			if (!through) return { deleted: 0 };
			for (const peer of peers) {
				const firstMissed = batch.find(({ hlc }) => hlc > peer.last_confirmed);
				if (firstMissed) recordRecoveryObligation(db, peer.peer_site_id, firstMissed.hlc, through);
			}
			const { changes: deleted } = db.run("DELETE FROM change_log WHERE hlc <= ?", [through]);
			if (deleted !== batch.length)
				throw new Error("Changelog deletion did not match selected batch");
			return { deleted };
		})
		.immediate();
}
