import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import {
	getChangeLogHlcFloor,
	getSyncRecoveryAttemptRevision,
	SYNC_RECOVERY_RECEIPT_TTL_MS,
	setSyncRecoveryVerificationFailure,
} from "@bound/core";
import { getPeerCursor } from "./peer-cursor.js";
import { getRecoveryObligation, sameRecoveryGap } from "./recovery-obligation.js";
import { DIGEST_VERSION, type RecoveryVerification } from "./recovery-state.js";

type VerifiedGap = NonNullable<RecoveryVerification["history"]["gap"]>;
export type RecoveryClaim = VerifiedGap & { digestVersion: string; digest: string };
export type RecoveryReceipt = RecoveryClaim & { attemptId: string };
export type Acceptance =
	| "accepted"
	| "stale-attempt"
	| "missing-obligation"
	| "gap-mismatch"
	| "digest-mismatch"
	| "unfenced-history"
	| "cursor-ahead";

const supportedDigest = new RegExp(`^${DIGEST_VERSION}:[0-9a-f]{64}$`);

/** One acceptor per authenticated peer session. Issue only from the local verifier. */
export function createRecoveryAcceptance(
	db: Database,
	authenticatedPeer: string,
	now = () => performance.now(),
) {
	let pending:
		| {
				receipt: RecoveryReceipt;
				snapshotFloor: string | null;
				deadline: number;
				timeoutEpoch: string;
				signal?: AbortSignal;
		  }
		| undefined;

	return {
		expired(): boolean {
			return pending !== undefined && now() >= pending.deadline;
		},
		issue(proof: RecoveryVerification, options?: { ttlMs?: number; signal?: AbortSignal }): string {
			pending = undefined;
			const { gap } = proof.history;
			const ttl = options?.ttlMs ?? SYNC_RECOVERY_RECEIPT_TTL_MS;
			if (gap?.peerSiteId !== authenticatedPeer)
				throw new Error("Recovery proof does not name the authenticated peer");
			if (!supportedDigest.test(proof.digest))
				throw new Error("Recovery receipt requires a local gap proof with a supported digest");
			if (!Number.isSafeInteger(ttl) || ttl <= 0 || ttl > SYNC_RECOVERY_RECEIPT_TTL_MS)
				throw new Error("Invalid recovery receipt lifetime");
			const attemptId = randomUUID();
			pending = {
				receipt: { ...gap, attemptId, digestVersion: DIGEST_VERSION, digest: proof.digest },
				snapshotFloor: proof.history.hlcFloor,
				deadline: now() + ttl,
				timeoutEpoch: getSyncRecoveryAttemptRevision(db, authenticatedPeer),
				signal: options?.signal,
			};
			return attemptId;
		},
		accept(ack: RecoveryReceipt): Acceptance {
			const attempt = pending;
			if (
				!attempt ||
				attempt.receipt.attemptId !== ack.attemptId ||
				ack.peerSiteId !== authenticatedPeer
			)
				return "stale-attempt";
			// Consume before touching SQLite, including on a mismatch or rollback.
			pending = undefined;
			const expected = attempt.receipt;
			if (ack.digestVersion !== expected.digestVersion || ack.digest !== expected.digest)
				return "digest-mismatch";
			if (!sameRecoveryGap(ack, expected)) return "gap-mismatch";
			if (db.inTransaction)
				throw new Error("Recovery acceptance requires its own write transaction");
			return db
				.transaction((): Acceptance => {
					if (attempt.signal?.aborted || now() >= attempt.deadline) return "stale-attempt";
					const peer = expected.peerSiteId;
					if (getSyncRecoveryAttemptRevision(db, peer) !== attempt.timeoutEpoch)
						return "stale-attempt";
					const gap = getRecoveryObligation(db, peer);
					if (!gap) return "missing-obligation";
					if (!sameRecoveryGap(gap, expected)) return "gap-mismatch";
					const through = gap.pruned_through_hlc;
					// Pruning must have established this floor in the same transaction as
					// the gap. Establishing it for the first time here is already too late.
					if ((attempt.snapshotFloor ?? "") < through || (getChangeLogHlcFloor(db) ?? "") < through)
						return "unfenced-history";
					const cursor = getPeerCursor(db, peer);
					// Do not rewind, or resume from an optimistic cursor beyond the proof.
					if (cursor && (cursor.last_sent > through || cursor.last_confirmed > through))
						return "cursor-ahead";
					const deleted = db.run("DELETE FROM sync_recovery_obligations WHERE peer_site_id = ?", [
						peer,
					]);
					if (deleted.changes !== 1) throw new Error("Recovery obligation was not deleted");
					setSyncRecoveryVerificationFailure(db, peer, null);
					const advanced = db.run(
						`INSERT INTO sync_state (peer_site_id, last_sent, last_confirmed)
					VALUES (?1, ?2, ?2) ON CONFLICT (peer_site_id) DO UPDATE SET
					last_sent = excluded.last_sent, last_confirmed = excluded.last_confirmed`,
						[peer, through],
					);
					if (advanced.changes !== 1) throw new Error("Recovery cursors were not advanced");
					return "accepted";
				})
				.immediate();
		},
	};
}
