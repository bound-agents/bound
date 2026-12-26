import type { Database } from "bun:sqlite";
import {
	finishSyncRecoveryReceipt,
	getSyncRecoveryAttemptRevision,
	getSyncRecoveryVerificationFailure,
	recordSyncRecoveryRetry,
	reserveSyncRecoveryReceipt,
	SYNC_RECOVERY_RECEIPT_TTL_MS,
	setSyncRecoveryVerificationFailure,
} from "@bound/core";
import {
	type Acceptance,
	createRecoveryAcceptance,
	type RecoveryClaim,
	type RecoveryReceipt,
} from "./recovery-acceptance.js";
import { getRecoveryObligation, sameRecoveryGap } from "./recovery-obligation.js";
import { DIGEST_VERSION } from "./recovery-state.js";
import { RecoveryVerificationError, type verifyRecoveryState } from "./recovery-verification.js";

export type RecoveryProofRequest =
	(RecoveryClaim & { kind: "verify" }) | (RecoveryReceipt & { kind: "accept" });
type RecoveryStatus =
	Acceptance | "wrong-peer" | "verification-failed" | "verification-blocked" | "verification-busy";
export type RecoveryProofReply =
	| { kind: "receipt"; attemptId: string }
	| { kind: "result"; status: RecoveryStatus }
	| { kind: "result"; status: "verification-backoff"; retryAfterMs: number };

/** Constructed only on an admitted gap request, not on ordinary connections. */
export function createRecoverySession(options: {
	db: Database;
	peerSiteId: string;
	verify: typeof verifyRecoveryState;
	isCurrent: () => boolean;
	credentialsCurrent: () => boolean;
	onCredentialsChanged: (abort: () => void) => () => void;
	now: () => number;
	monotonicNow?: () => number;
	onAccountingError: () => void;
	/** Receives only a fixed code. Distinct codes share one stored retry reason. */
	onVerificationFailed: (code: RecoveryVerificationError["code"]) => void;
	send: (reply: RecoveryProofReply) => boolean;
	resume: () => void;
}) {
	const { db, peerSiteId, verify, isCurrent, credentialsCurrent, now, send, resume } = options;
	const controller = new AbortController();
	const acceptance = createRecoveryAcceptance(db, peerSiteId, options.monotonicNow);
	const current = () => !controller.signal.aborted && isCurrent() && credentialsCurrent();
	const reply = (status: RecoveryStatus) => send({ kind: "result", status });
	let receipt: { claim: RecoveryClaim; startedAt: number } | undefined;
	const finishReceipt = (outcome: "abandoned" | "expired" | "shutdown" | "accepted") => {
		const outstanding = receipt;
		if (!outstanding) return;
		receipt = undefined;
		unsubscribe();
		// On acceptance SQLite already removed this row with the obligation.
		// On shutdown leave the reservation for admission to settle, just like a crash.
		if (outcome === "accepted" || outcome === "shutdown") return;
		const failedAt = !credentialsCurrent()
			? null
			: outcome === "expired"
				? Math.min(now(), outstanding.startedAt + SYNC_RECOVERY_RECEIPT_TTL_MS)
				: now();
		try {
			finishSyncRecoveryReceipt(db, peerSiteId, outstanding.claim, failedAt);
		} catch {
			// Leave the durable reservation for the next admission. A storage
			// failure must not interrupt peer removal, reload, or shutdown.
			options.onAccountingError();
		}
	};
	const unwatch = options.onCredentialsChanged(() => {
		controller.abort("credentials");
		finishReceipt("abandoned");
	});
	let watching = true;
	const unsubscribe = () => {
		if (!watching) return;
		watching = false;
		unwatch();
	};
	return {
		abort(reason: "disconnect" | "shutdown") {
			controller.abort(reason);
			finishReceipt(
				reason === "shutdown" ? "shutdown" : acceptance.expired() ? "expired" : "abandoned",
			);
			unsubscribe();
		},
		expireReceipt(): boolean {
			if (!receipt || !acceptance.expired()) return false;
			finishReceipt("expired");
			return true;
		},
		async verify(request: RecoveryClaim): Promise<boolean> {
			const hasGap = () => sameRecoveryGap(getRecoveryObligation(db, peerSiteId), request);
			const disconnected = () => controller.signal.reason === "disconnect" && credentialsCurrent();
			try {
				const epoch = getSyncRecoveryAttemptRevision(db, peerSiteId);
				const notReset = () => getSyncRecoveryAttemptRevision(db, peerSiteId) === epoch;
				// A reset clears the timeout, not the cost of a failed read for the same gap.
				const recordRetry = (reason: "cancelled" | "read-failed" | "digest-mismatch") => {
					recordSyncRecoveryRetry(db, peerSiteId, request, reason, now());
				};
				let proof: Awaited<ReturnType<typeof verifyRecoveryState>>;
				try {
					proof = await verify(db.filename, {
						peerSiteId,
						digestVersion: request.digestVersion,
						signal: controller.signal,
					});
				} catch (error) {
					const code = error instanceof RecoveryVerificationError ? error.code : "read-failed";
					if (code === "busy") {
						if (current()) reply("verification-busy");
						return false;
					}
					if (code !== "cancelled" && code !== "shutdown") options.onVerificationFailed(code);
					if (code === "deadline-exceeded") {
						db.transaction(() => {
							if (notReset() && credentialsCurrent() && hasGap() && (current() || disconnected())) {
								setSyncRecoveryVerificationFailure(db, peerSiteId, code);
							}
						}).immediate();
					} else if (current() || disconnected()) {
						recordRetry(disconnected() ? "cancelled" : "read-failed");
					}
					if (current()) reply("verification-failed");
					return false;
				}
				if (disconnected()) {
					recordRetry("cancelled");
					return false;
				}
				if (!current()) return false;
				const gap = proof.history.gap;
				if (!hasGap()) {
					reply("gap-mismatch");
					return false;
				}
				if (gap?.peerSiteId !== peerSiteId || !sameRecoveryGap(gap, request)) {
					// No usable snapshot for the still-current request. The retry
					// write independently checks the exact gap again.
					recordRetry("read-failed");
					reply("gap-mismatch");
					return false;
				}
				if (request.digestVersion !== DIGEST_VERSION || request.digest !== proof.digest) {
					recordRetry("digest-mismatch");
					reply("digest-mismatch");
					return false;
				}
				const attemptId = acceptance.issue(proof, { signal: controller.signal });
				const startedAt = now();
				const reserved = db
					.transaction(() => {
						// The epoch must still match under the same write lock as the reservation.
						return notReset() && reserveSyncRecoveryReceipt(db, peerSiteId, request, startedAt);
					})
					.immediate();
				if (!reserved) {
					reply(hasGap() ? "verification-failed" : "gap-mismatch");
					return false;
				}
				receipt = { claim: request, startedAt };
				let sent = false;
				try {
					sent = send({ kind: "receipt", attemptId });
					return sent;
				} finally {
					if (!sent) finishReceipt("abandoned");
				}
			} finally {
				if (!receipt) unsubscribe();
			}
		},
		accept(ack: RecoveryReceipt): boolean {
			if (!current()) return false;
			if (!receipt) {
				// A premature accept does not displace a running worker.
				reply(ack.peerSiteId === peerSiteId ? "stale-attempt" : "wrong-peer");
				return true;
			}
			let status: RecoveryStatus = "stale-attempt";
			const expired = acceptance.expired();
			try {
				if (ack.peerSiteId !== peerSiteId) status = "wrong-peer";
				else if (!expired) status = acceptance.accept(ack);
			} finally {
				finishReceipt(status === "accepted" ? "accepted" : expired ? "expired" : "abandoned");
			}
			reply(status);
			if (status === "accepted") resume();
			return false;
		},
	};
}

export function validateRecoveryClaim(db: Database, request: RecoveryClaim): RecoveryStatus | null {
	const gap = getRecoveryObligation(db, request.peerSiteId);
	if (!gap) return "missing-obligation";
	if (!sameRecoveryGap(gap, request)) return "gap-mismatch";
	if (getSyncRecoveryVerificationFailure(db, request.peerSiteId) === "deadline-exceeded")
		return "verification-blocked";
	return null;
}
