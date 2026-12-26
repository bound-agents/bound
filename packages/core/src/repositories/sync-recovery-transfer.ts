import type { Database } from "bun:sqlite";
import { sql } from "kysely";
import { getAll, getOne, queryBuilder } from "../query-builder";
import { clearSyncRecoveryPeer } from "./sync-state";

const reconnect = "; after resolving the cause, run boundctl sync-reconnect on the spoke";
export const transferLabels = {
	waiting:
		"waiting; retries automatically while connected; waiting eventually stops; a reconnect starts a fresh pass",
	transferring: "transferring; keep the spoke connected",
	complete: "complete; page pass finished, not proof of convergence",
	accepted: "accepted; hub verified and accepted the exact gap",
	"proof-local-deadline": `stopped (proof-local-deadline); address verifier cost and run boundctl sync-recovery-reset for the hub on this spoke${reconnect}`,
	"proof-read-failed": `stopped (proof-read-failed); check this spoke's recovery logs${reconnect}`,
	"proof-blocked": `stopped (proof-blocked); resolve the hub's verification timeout and run boundctl sync-recovery-reset for this spoke on the hub${reconnect}`,
	"proof-digest-mismatch": `stopped (proof-digest-mismatch); state changed or diverged; inspect merge diagnostics${reconnect}`,
	"proof-refused": `stopped (proof-refused); inspect the hub's verification and retry diagnostics${reconnect}`,
	"proof-timeout": `stopped (proof-timeout); queue wait, outbound writes or a reply exhausted a time budget; inspect both hosts${reconnect}`,
	"stale-gap": `stopped (stale-gap); check the current gap on the hub${reconnect}`,
	"invalid-sequence": `stopped (invalid-sequence); check both hosts' sync logs${reconnect}`,
	"not-admitted": `stopped (not-admitted); check the hub's recovery configuration and logs${reconnect}`,
	"row-too-large": `stopped (row-too-large); inspect source-row-too-large in sync-status on the hub; keep recovery paused if the row cannot be repaired${reconnect}`,
	"invalid-row-image": `stopped (invalid-row-image); check the hub logs for the affected table${reconnect}`,
	"schema-mismatch": `stopped (schema-mismatch); check that both hosts run the same supported build${reconnect}`,
	"read-failed": `stopped (read-failed); check the hub's recovery logs${reconnect}`,
	"apply-failed": `stopped (apply-failed); check local merge diagnostics${reconnect}`,
	"resident-row-too-large": `stopped (resident-row-too-large); inspect the named row on this spoke via its normal interface; do not discard pending writes${reconnect}`,
	"resident-read-budget": `stopped (resident-read-budget); inspect the named row in local merge diagnostics; do not discard pending writes${reconnect}`,
	timeout: `stopped (timeout); page reply, transfer inactivity or cumulative work budget exhausted; inspect progress and both hosts' logs${reconnect}`,
	"send-refused": `stopped (send-refused); check connection health${reconnect}`,
	"credentials-changed": `stopped (credentials-changed); check the installed keyring and PSK configuration${reconnect}`,
	disconnected:
		"stopped (disconnected); reconnect automatically starts a fresh pass; use boundctl sync-reconnect on the spoke to reconnect now",
	interrupted:
		"stopped (interrupted); run boundctl sync-reconnect on the spoke to start a fresh pass",
} as const;

export type RecoveryTransferStatus = keyof typeof transferLabels;

export function recordSyncRecoveryTransfer(
	db: Database,
	peerSiteId: string,
	gap: { first_missed_hlc: string; pruned_through_hlc: string },
	status: RecoveryTransferStatus,
): void {
	db.run(
		`INSERT INTO sync_recovery_transfer (peer_site_id, first_missed_hlc, pruned_through_hlc, status)
		 VALUES (?, ?, ?, ?)
		 ON CONFLICT(peer_site_id) DO UPDATE SET first_missed_hlc = excluded.first_missed_hlc,
		 pruned_through_hlc = excluded.pruned_through_hlc, status = excluded.status
		 WHERE first_missed_hlc <> excluded.first_missed_hlc
		    OR pruned_through_hlc <> excluded.pruned_through_hlc OR status <> excluded.status`,
		[peerSiteId, gap.first_missed_hlc, gap.pruned_through_hlc, status],
	);
}

export function clearSyncRecoveryTransfer(
	db: Database,
	peerSiteId: string,
	currentGap?: { first_missed_hlc: string; pruned_through_hlc: string },
): void {
	if (currentGap) {
		db.run(
			"DELETE FROM sync_recovery_transfer WHERE peer_site_id = ? AND (first_missed_hlc <> ? OR pruned_through_hlc <> ?)",
			[peerSiteId, currentGap.first_missed_hlc, currentGap.pruned_through_hlc],
		);
	} else {
		db.run("DELETE FROM sync_recovery_transfer WHERE peer_site_id = ?", [peerSiteId]);
	}
}

/** Authenticated nonempty hub replay beyond the observed gap makes only this local hint obsolete. */
export function clearSyncRecoveryTransferOnReplay(
	db: Database,
	peerSiteId: string,
	replayHlc: string,
): void {
	db.run("DELETE FROM sync_recovery_transfer WHERE peer_site_id = ? AND pruned_through_hlc < ?", [
		peerSiteId,
		replayHlc,
	]);
}

/** Reconcile installed trust before opening sessions; invalid config must pass no peer set. */
export function reconcileSyncRecoveryLocalState(
	db: Database,
	peerIds?: ReadonlySet<string>,
	hubSiteId?: string | null,
): void {
	if (peerIds) {
		const formerPeers = getAll(
			db,
			queryBuilder
				.selectFrom("sync_recovery_timeout_epochs")
				.select("peer_site_id")
				.union(
					queryBuilder.selectFrom("sync_recovery_verification_failures").select("peer_site_id"),
				)
				.union(queryBuilder.selectFrom("sync_recovery_retry").select("peer_site_id"))
				.union(queryBuilder.selectFrom("sync_recovery_conflicts").select("peer_site_id"))
				.union(queryBuilder.selectFrom("sync_recovery_conflict_overflow").select("peer_site_id"))
				.union(queryBuilder.selectFrom("sync_replay_holes").select("peer_site_id")),
		);
		for (const { peer_site_id } of formerPeers) {
			if (!peerIds.has(peer_site_id)) clearSyncRecoveryPeer(db, peer_site_id);
		}
	}
	const rows = getAll(
		db,
		queryBuilder.selectFrom("sync_recovery_transfer").select(["peer_site_id", "status"]),
	);
	for (const { peer_site_id, status } of rows) {
		if (
			(peerIds && !peerIds.has(peer_site_id)) ||
			(hubSiteId !== undefined && peer_site_id !== hubSiteId)
		)
			clearSyncRecoveryTransfer(db, peer_site_id);
		else if (status === "waiting" || status === "transferring") {
			db.run("UPDATE sync_recovery_transfer SET status = 'interrupted' WHERE peer_site_id = ?", [
				peer_site_id,
			]);
		}
	}
}

export function listSyncRecoveryTransferLines(db: Database): Map<string, string> {
	// A new CLI may be inspecting a database whose daemon has not migrated yet.
	const table = sql`SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'sync_recovery_transfer'`;
	if (!getOne(db, { compile: () => table.compile(queryBuilder) })) return new Map();
	const rows = getAll(
		db,
		queryBuilder
			.selectFrom("sync_recovery_transfer")
			.select(["peer_site_id", "status"])
			.orderBy("peer_site_id"),
	);
	return new Map(
		rows
			.filter(({ status }) => Object.hasOwn(transferLabels, status))
			.map(({ peer_site_id, status }) => [
				peer_site_id,
				`recovery transfer ${transferLabels[status as RecoveryTransferStatus]}`,
			]),
	);
}
