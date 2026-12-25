import type { Database } from "bun:sqlite";
import { type RecoveryObligation, sameRecoveryGap } from "./recovery-obligation.js";
import { acceptRecoveryTransferPage, firstRecoveryPage } from "./recovery-page.js";
import {
	RECOVERY_PAGE_DEADLINE_MS,
	RECOVERY_PAGE_PACE_MS,
	type RecoveryPageFailure,
	type RecoveryPageReply,
	type RecoveryPageRequest,
} from "./recovery-page-wire.js";
import { MAX_VERIFICATION_MS } from "./recovery-state.js";

// Per page, cover a maximum-duration proof already in the slot, including
// checkpoint pacing, reaping and a retry landing after the slot opens.
export const RECOVERY_PAGE_BUSY_BUDGET_MS = MAX_VERIFICATION_MS + 10_000;
const BUSY_BACKOFF_MAX_MS = 2_000;

export type RecoveryTransferStatus =
	| RecoveryPageFailure
	| "transferring"
	| "complete"
	| "apply-failed"
	| "timeout"
	| "send-refused"
	| "credentials-changed";
export function startRecoveryPageClient(options: {
	db: Database;
	hub: string;
	gap: RecoveryObligation;
	current: () => boolean;
	send: (request: RecoveryPageRequest) => boolean;
	status: (status: RecoveryTransferStatus) => void;
	monotonicNow?: () => number;
	schedule?: (callback: () => void, delay: number) => () => void;
}) {
	let next = firstRecoveryPage();
	let sequence = 0;
	let awaiting = false;
	let stopped = false;
	let cancelDeadline: (() => void) | undefined;
	let cancelRetry: (() => void) | undefined;
	const now = options.monotonicNow ?? (() => performance.now());
	const schedule =
		options.schedule ??
		((callback, delay) => {
			const timer = setTimeout(callback, delay);
			return () => clearTimeout(timer);
		});
	let busyUntil: number | undefined;
	let busyBackoff = RECOVERY_PAGE_PACE_MS * 2;
	function stop() {
		stopped = true;
		cancelDeadline?.();
		cancelRetry?.();
	}
	function finish(status: RecoveryTransferStatus) {
		stop();
		options.status(status);
	}
	function request() {
		if (stopped || !options.current()) return stop();
		if (busyUntil !== undefined && now() >= busyUntil) return finish("busy");
		if (!options.send({ ...options.gap, kind: "recovery-page-request", sequence })) {
			return finish("send-refused");
		}
		awaiting = true;
		cancelDeadline = schedule(() => finish("timeout"), RECOVERY_PAGE_DEADLINE_MS + 2_000);
	}
	function receive(reply: RecoveryPageReply) {
		if (
			stopped ||
			!awaiting ||
			!options.current() ||
			reply.sequence !== sequence ||
			!sameRecoveryGap(options.gap, reply)
		)
			return;
		awaiting = false;
		cancelDeadline?.();
		if (reply.status === "busy") {
			const time = now();
			busyUntil ??= time + RECOVERY_PAGE_BUSY_BUDGET_MS;
			if (time >= busyUntil) return finish("busy");
			cancelRetry = schedule(request, Math.ceil(Math.min(busyBackoff, busyUntil - time)));
			busyBackoff = Math.min(busyBackoff * 2, BUSY_BACKOFF_MAX_MS);
			return;
		}
		if (reply.status !== "page") return finish(reply.status);
		busyUntil = undefined;
		busyBackoff = RECOVERY_PAGE_PACE_MS * 2;
		try {
			const applied = acceptRecoveryTransferPage(options.db, options.hub, next, reply.page, {
				boundedResidentReads: true,
			});
			if (!applied.next) return finish("complete");
			next = applied.next;
		} catch {
			return finish("apply-failed");
		}
		sequence++;
		// Timers may round down; leave room for the hub's monotonic pacing floor.
		cancelRetry = schedule(request, RECOVERY_PAGE_PACE_MS + 10);
	}
	options.status("transferring");
	queueMicrotask(request);
	return { receive, stop, isAwaiting: () => !stopped && awaiting };
}
