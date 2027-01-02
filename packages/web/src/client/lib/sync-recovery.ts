/** Client-side shape and wording for `/api/status/network` `syncRecovery` rows (#1125). */
export interface SyncRecoveryInfo {
	peer_site_id: string;
	replay_paused: boolean;
	first_missed_at: string | null;
	verification_blocked: string | null;
	merge_blocked: string | null;
}

/** The recovery row for a peer whose outbound replay is paused; null otherwise. */
export function pausedRecovery(
	rows: readonly SyncRecoveryInfo[] | undefined,
	peerSiteId: string,
): SyncRecoveryInfo | null {
	const row = rows?.find((r) => r.peer_site_id === peerSiteId);
	return row?.replay_paused ? row : null;
}

/** Why replay is paused, worded as `boundctl sync-status` words it. */
export function recoveryReason(row: SyncRecoveryInfo): string {
	if (row.verification_blocked) return `recovery verification blocked: ${row.verification_blocked}`;
	if (row.merge_blocked) return row.merge_blocked;
	if (row.first_missed_at) return `awaiting recovery (first missed write: ${row.first_missed_at})`;
	return "awaiting recovery";
}
