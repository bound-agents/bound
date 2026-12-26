import type { Database } from "bun:sqlite";
import type { RecoveryTransferStatus } from "@bound/core";
import { RecoveryResidentReadLimit } from "./recovery-merge.js";
import { type RecoveryObligation, sameRecoveryGap } from "./recovery-obligation.js";
import { acceptRecoveryTransferPage, firstRecoveryPage } from "./recovery-page.js";
import {
	RECOVERY_PAGE_DEADLINE_MS,
	RECOVERY_PAGE_PACE_MS,
	type RecoveryPageReply,
	type RecoveryPageRequest,
} from "./recovery-page-wire.js";

// Keep the largest retry interval well inside the hub's five-second turn.
const BUSY_BACKOFF_MAX_MS = 2_000;

export type { RecoveryTransferStatus } from "@bound/core";
export function startRecoveryPageClient(options: {
	db: Database;
	hub: string;
	gap: RecoveryObligation;
	current: () => boolean;
	send: (request: RecoveryPageRequest) => boolean;
	status: (status: RecoveryTransferStatus) => void;
	admissionWaiting?: (waiting: boolean) => void;
	admissionRequest?: () => void;
	progress?: () => void;
	schedule?: (callback: () => void, delay: number) => () => void;
}) {
	let next = firstRecoveryPage();
	let sequence = 0;
	let awaiting = false;
	let stopped = false;
	let cancelDeadline: (() => void) | undefined;
	let cancelRetry: (() => void) | undefined;
	let lastStatus: RecoveryTransferStatus | undefined;
	function report(status: RecoveryTransferStatus) {
		if (status === lastStatus) return;
		lastStatus = status;
		options.status(status);
	}
	const schedule =
		options.schedule ??
		((callback, delay) => {
			const timer = setTimeout(callback, delay);
			return () => clearTimeout(timer);
		});
	let busyBackoff = RECOVERY_PAGE_PACE_MS * 2;
	function stop() {
		stopped = true;
		cancelDeadline?.();
		cancelRetry?.();
		cancelDeadline = cancelRetry = undefined;
	}
	function finish(status: RecoveryTransferStatus) {
		stop();
		report(status);
	}
	function retry() {
		cancelRetry = schedule(request, busyBackoff);
		report("waiting");
		busyBackoff = Math.min(busyBackoff * 2, BUSY_BACKOFF_MAX_MS);
	}
	function request() {
		cancelRetry = undefined;
		if (stopped || !options.current()) return stop();
		options.admissionWaiting?.(false);
		options.admissionRequest?.();
		if (!options.send({ ...options.gap, kind: "recovery-page-request", sequence })) {
			return retry();
		}
		awaiting = true;
		cancelDeadline = schedule(() => {
			if (!options.current()) return stop();
			finish("timeout");
		}, RECOVERY_PAGE_DEADLINE_MS + 2_000);
	}
	function receive(reply: RecoveryPageReply) {
		if (!options.current()) return stop();
		if (stopped || !awaiting || reply.sequence !== sequence || !sameRecoveryGap(options.gap, reply))
			return;
		awaiting = false;
		cancelDeadline?.();
		cancelDeadline = undefined;
		if (reply.status === "busy") {
			options.admissionWaiting?.(true);
			return retry();
		}
		if (reply.status !== "page") return finish(reply.status);
		busyBackoff = RECOVERY_PAGE_PACE_MS * 2;
		try {
			const applied = acceptRecoveryTransferPage(options.db, options.hub, next, reply.page, {
				boundedResidentReads: true,
			});
			options.progress?.();
			if (!applied.next) return finish("complete");
			next = applied.next;
		} catch (error) {
			return finish(error instanceof RecoveryResidentReadLimit ? error.reason : "apply-failed");
		}
		sequence++;
		// Timers may round down; leave room for the hub's monotonic pacing floor.
		cancelRetry = schedule(request, RECOVERY_PAGE_PACE_MS + 10);
		report("transferring");
	}
	report("transferring");
	queueMicrotask(request);
	return { receive, stop, isAwaiting: () => !stopped && awaiting };
}
