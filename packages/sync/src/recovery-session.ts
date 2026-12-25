import type { Database } from "bun:sqlite";
import { getSyncRecoveryVerificationFailure } from "@bound/core";
import {
	type Acceptance,
	createRecoveryAcceptance,
	type RecoveryClaim,
	type RecoveryReceipt,
} from "./recovery-acceptance.js";
import { getRecoveryObligation, sameRecoveryGap } from "./recovery-obligation.js";
import { DIGEST_VERSION } from "./recovery-state.js";
import type { verifyRecoveryState } from "./recovery-verification.js";

export type RecoveryProofRequest =
	(RecoveryClaim & { kind: "verify" }) | (RecoveryReceipt & { kind: "accept" });
type RecoveryStatus = Acceptance | "wrong-peer" | "verification-failed" | "verification-blocked";
export type RecoveryProofReply =
	{ kind: "receipt"; attemptId: string } | { kind: "result"; status: RecoveryStatus };

/** Constructed only on a verified gap request, not on ordinary connections. */
export function createRecoverySession(options: {
	db: Database;
	peerSiteId: string;
	verify: typeof verifyRecoveryState;
	isCurrent: () => boolean;
	onCredentialsChanged?: (abort: () => void) => () => void;
	send: (reply: RecoveryProofReply) => boolean;
	resume: () => void;
}) {
	const { db, peerSiteId, verify, isCurrent, send, resume } = options;
	const controller = new AbortController();
	const acceptance = createRecoveryAcceptance(db, peerSiteId);
	const current = () => !controller.signal.aborted && isCurrent();
	const reply = (status: RecoveryStatus) => send({ kind: "result", status });
	const unsubscribe = options.onCredentialsChanged?.(() => controller.abort());
	let verification: Promise<void> | undefined;
	let issued = false;
	return {
		abort() {
			controller.abort();
			unsubscribe?.();
		},
		verify(request: RecoveryClaim): Promise<void> {
			// One verification per authenticated gap session. A reconnect does not
			// override a persisted deadline block.
			verification ??= (async () => {
				try {
					const proof = await verify(db.filename, {
						peerSiteId,
						digestVersion: request.digestVersion,
						signal: controller.signal,
						isPeerCurrent: current,
					});
					if (!current()) return;
					const gap = proof.history.gap;
					if (
						gap?.peerSiteId !== peerSiteId ||
						!sameRecoveryGap(gap, request) ||
						!sameRecoveryGap(getRecoveryObligation(db, peerSiteId), request)
					) {
						reply("gap-mismatch");
						return;
					}
					if (request.digestVersion !== DIGEST_VERSION || request.digest !== proof.digest) {
						reply("digest-mismatch");
						return;
					}
					const attemptId = acceptance.issue(proof, { signal: controller.signal });
					issued = send({ kind: "receipt", attemptId });
				} catch {
					if (current()) reply("verification-failed");
				} finally {
					if (!issued) unsubscribe?.();
				}
			})();
			return verification;
		},
		accept(receipt: RecoveryReceipt): void {
			if (!current()) return;
			const status = issued ? acceptance.accept(receipt) : "stale-attempt";
			reply(status);
			if (status === "accepted") {
				unsubscribe?.();
				resume();
			}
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
