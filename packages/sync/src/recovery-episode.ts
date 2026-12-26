import type { RecoveryTransferStatus } from "@bound/core";

// Recovery-work bounds, not retention policy. Pages refresh only inactivity.
const RECOVERY_MAX_PASSES = 3;
export const RECOVERY_EPISODE_MS = 15 * 60_000;
// Seven active days across all passes; neither pages nor proof reset this.
const RECOVERY_TRANSFER_MS = 7 * 24 * 60 * 60_000;
const RECOVERY_ADMISSION_MS = 24 * 60 * 60_000;

export function startRecoveryEpisode(options: {
	current: () => boolean;
	runPass: () => void;
	finish: (status: RecoveryTransferStatus) => void;
	now?: () => number;
	schedule?: (run: () => void, ms: number) => () => void;
}) {
	const now = options.now ?? (() => performance.now());
	const schedule =
		options.schedule ??
		((run, ms) => {
			const timer = setTimeout(run, ms);
			return () => clearTimeout(timer);
		});
	let remaining = RECOVERY_EPISODE_MS;
	let admissionRemaining = RECOVERY_ADMISSION_MS;
	let transferRemaining = RECOVERY_TRANSFER_MS;
	let requestAt: number | undefined;
	let firstRequest = true;
	let transferring = true;
	let since = now();
	let paused = false;
	let stopped = false;
	let passes = 0;
	let cancelDeadline: (() => void) | undefined;
	let cancelRetry: (() => void) | undefined;
	function stop() {
		stopped = true;
		cancelDeadline?.();
		cancelRetry?.();
	}
	function finish(status: RecoveryTransferStatus) {
		if (stopped) return;
		stop();
		if (options.current()) options.finish(status);
	}
	function account() {
		const elapsed = Math.max(0, now() - since);
		if (paused) admissionRemaining -= elapsed;
		else {
			remaining -= elapsed;
			transferRemaining -= elapsed;
		}
		since = now();
	}
	function arm() {
		cancelDeadline?.();
		cancelDeadline = schedule(
			() => finish(paused || !transferring ? "proof-timeout" : "timeout"),
			Math.max(0, paused ? admissionRemaining : Math.min(remaining, transferRemaining)),
		);
	}
	function admissionWaiting(waiting: boolean) {
		if (stopped || waiting === paused) return;
		account();
		if (waiting && requestAt !== undefined) {
			// A busy reply identifies the whole poll round trip as admission.
			const refund = Math.max(0, now() - requestAt);
			remaining += refund;
			transferRemaining += refund;
			admissionRemaining -= refund;
		}
		requestAt = undefined;
		paused = waiting;
		arm();
	}
	function refresh(transfer: boolean) {
		if (stopped) return;
		admissionWaiting(false);
		account();
		requestAt = undefined;
		transferring = transfer;
		remaining = RECOVERY_EPISODE_MS;
		arm();
	}
	function run() {
		if (stopped || !options.current()) return stop();
		passes++;
		firstRequest = true;
		refresh(true);
		options.runPass();
	}
	arm();
	queueMicrotask(run);
	return {
		stop,
		admissionWaiting,
		requesting() {
			if (!stopped) requestAt = now();
		},
		progress() {
			firstRequest = false;
			refresh(true);
		},
		proving: () => refresh(false),
		result(status: RecoveryTransferStatus) {
			if (stopped) return;
			admissionWaiting(false);
			if (status !== "proof-digest-mismatch" || passes >= RECOVERY_MAX_PASSES)
				return finish(
					status === "invalid-sequence" && passes > 1 && firstRequest
						? "proof-digest-mismatch"
						: status,
				);
			// A mismatch consumed a real comparison; retain the hub's durable
			// accounting and refresh both the copied state and independent proof.
			cancelRetry = schedule(run, 1_000 * 2 ** (passes - 1));
		},
	};
}
