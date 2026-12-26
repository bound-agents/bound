import type { Database } from "bun:sqlite";
import {
	getSyncRecoveryAttemptRevision,
	getSyncRecoveryVerificationFailure,
	type RecoveryTransferStatus,
	setSyncRecoveryVerificationFailure,
} from "@bound/core";
import type { RecoveryClaim } from "./recovery-acceptance.js";
import type { RecoveryObligation } from "./recovery-obligation.js";
import type { RecoveryProofReply, RecoveryProofRequest } from "./recovery-session.js";
import { DIGEST_VERSION, MAX_VERIFICATION_MS } from "./recovery-state.js";
import { RecoveryVerificationError, type verifyRecoveryState } from "./recovery-verification.js";

// Bound local draining/snapshot work separately from admission. A busy hub can
// have arbitrarily many earlier readers, each with its own watchdog budget.
const EPISODE_MS = 2 * (MAX_VERIFICATION_MS + 20_000) + 30_000;
const REPLY_MS = MAX_VERIFICATION_MS + 20_000;

export function startRecoveryProofClient(options: {
	db: Database;
	hub: string;
	siteId: string;
	gap: RecoveryObligation;
	current: () => boolean;
	outboundReady: () => boolean;
	verify: typeof verifyRecoveryState;
	send: (request: RecoveryProofRequest) => boolean;
	status: (status: RecoveryTransferStatus) => void;
	admissionWaiting?: (waiting: boolean) => void;
	admissionRequest?: () => void;
	schedule?: (callback: () => void, delay: number) => () => void;
}) {
	const controller = new AbortController();
	const epoch = getSyncRecoveryAttemptRevision(options.db, options.hub);
	const current = () => !controller.signal.aborted && options.current();
	const schedule =
		options.schedule ??
		((run, ms) => {
			const timer = setTimeout(run, ms);
			return () => clearTimeout(timer);
		});
	let cancelRetry: (() => void) | undefined;
	let claim: RecoveryClaim | undefined;
	let awaiting: "receipt" | "result" | undefined;
	let backoff = 250;
	let cancelEpisode: (() => void) | undefined;
	let verifying = false;
	const done = Promise.withResolvers<void>();
	function stop() {
		controller.abort();
		cancelRetry?.();
		cancelEpisode?.();
		if (!verifying) done.resolve();
	}
	function finish(status: RecoveryTransferStatus) {
		if (!current()) return stop();
		stop();
		options.status(status);
	}
	function retry(run: () => void, delay = backoff) {
		cancelRetry?.();
		cancelRetry = schedule(run, delay);
		backoff = Math.min(backoff * 2, 2_000);
	}
	function request() {
		if (!current() || !claim) return stop();
		options.admissionWaiting?.(false);
		options.admissionRequest?.();
		if (!options.send({ ...claim, kind: "verify" })) return retry(request);
		awaiting = "receipt";
		cancelEpisode?.();
		cancelEpisode = schedule(() => finish("proof-timeout"), REPLY_MS);
	}
	async function begin() {
		if (!current()) return stop();
		try {
			if (getSyncRecoveryVerificationFailure(options.db, options.hub) === "deadline-exceeded")
				return finish("proof-local-deadline");
			if (!options.outboundReady()) return retry(() => void begin());
			verifying = true;
			const proof = await options.verify(options.db.filename, {
				digestVersion: DIGEST_VERSION,
				signal: controller.signal,
			});
			if (!current()) return stop();
			if (getSyncRecoveryAttemptRevision(options.db, options.hub) !== epoch)
				return finish("proof-refused");
			claim = {
				...options.gap,
				peerSiteId: options.siteId,
				digestVersion: DIGEST_VERSION,
				digest: proof.digest,
			};
			request();
		} catch (error) {
			if (!current()) return stop();
			if (error instanceof RecoveryVerificationError && error.code === "deadline-exceeded") {
				try {
					if (getSyncRecoveryAttemptRevision(options.db, options.hub) === epoch)
						setSyncRecoveryVerificationFailure(options.db, options.hub, "deadline-exceeded");
				} catch {
					// The transfer status still records the blocked outcome.
				}
				return finish("proof-local-deadline");
			}
			finish("proof-read-failed");
		} finally {
			verifying = false;
			if (controller.signal.aborted) done.resolve();
		}
	}
	cancelEpisode = schedule(() => finish("proof-timeout"), EPISODE_MS);
	options.status("waiting");
	void Promise.resolve().then(begin);
	const work = done.promise;
	return {
		stop,
		work,
		receive(reply: RecoveryProofReply) {
			if (!current() || !claim || !awaiting) return;
			if (reply.kind === "receipt") {
				if (awaiting !== "receipt") return;
				awaiting = "result";
				cancelEpisode?.();
				cancelEpisode = schedule(() => finish("proof-timeout"), 30_000);
				// Receipt is single-use. Never resend acceptance or manufacture a receipt.
				if (!options.send({ ...claim, kind: "accept", attemptId: reply.attemptId }))
					finish("send-refused");
				return;
			}
			if (
				awaiting === "receipt" &&
				(reply.status === "verification-busy" || reply.status === "verification-backoff")
			) {
				awaiting = undefined;
				cancelEpisode?.();
				options.admissionWaiting?.(true);
				retry(request, reply.status === "verification-backoff" ? reply.retryAfterMs : backoff);
				return;
			}
			finish(
				reply.status === "accepted" && awaiting === "result"
					? "accepted"
					: reply.status === "verification-blocked"
						? "proof-blocked"
						: reply.status === "digest-mismatch"
							? "proof-digest-mismatch"
							: "proof-refused",
			);
		},
	};
}
