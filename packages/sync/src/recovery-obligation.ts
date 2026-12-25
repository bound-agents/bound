import type { Database } from "bun:sqlite";

interface RecoveryObligation {
	first_missed_hlc: string;
	pruned_through_hlc: string;
}

export function getRecoveryObligation(db: Database, peerSiteId: string): RecoveryObligation | null {
	return db
		.query<RecoveryObligation, [string]>(
			"SELECT first_missed_hlc, pruned_through_hlc FROM sync_recovery_obligations WHERE peer_site_id = ?",
		)
		.get(peerSiteId);
}

/** Record a gap in the same write transaction as the bounded prefix deletion. */
export function recordRecoveryObligation(
	db: Database,
	peerSiteId: string,
	firstMissedHlc: string,
	prunedThroughHlc: string,
): void {
	if (!db.inTransaction) throw new Error("Recording a recovery obligation requires a transaction");
	db.run(
		`INSERT INTO sync_recovery_obligations (peer_site_id, first_missed_hlc, pruned_through_hlc)
		 VALUES (?, ?, ?)
		 ON CONFLICT(peer_site_id) DO UPDATE SET
			first_missed_hlc = MIN(first_missed_hlc, excluded.first_missed_hlc),
			pruned_through_hlc = MAX(pruned_through_hlc, excluded.pruned_through_hlc)`,
		[peerSiteId, firstMissedHlc, prunedThroughHlc],
	);
}
