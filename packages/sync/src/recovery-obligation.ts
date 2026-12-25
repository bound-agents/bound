import type { Database } from "bun:sqlite";

export interface RecoveryObligation {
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

export function sameRecoveryGap(
	left: RecoveryObligation | null,
	right: RecoveryObligation,
): boolean {
	return (
		left?.first_missed_hlc === right.first_missed_hlc &&
		left.pruned_through_hlc === right.pruned_through_hlc
	);
}
