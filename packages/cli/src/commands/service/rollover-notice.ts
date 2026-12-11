// Rollover completion notice (#577). `daemon action=rollover` hands off to a
// detached `bound service upgrade --local` and returns before the drain, swap,
// restart, and stability watch finish. The handoff file records who asked; the
// daemon that comes up afterwards (the new one, or the old one after a
// rollback) waits for the upgrade's outcome file, wakes that thread once, and
// marks the handoff handled so later restarts stay quiet.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DaemonRolloverOutcome } from "@bound/shared";

/** Where `daemon action=rollover` records its {@link RolloverHandoff}. */
export function daemonRolloverHandoffPath(dataDir: string): string {
	return join(dataDir, "daemon-rollover-handoff.json");
}

/** How a handoff ended: woken, dropped (thread gone or ineligible), or timed out. */
type RolloverHandoffDisposition = "delivered" | "discarded" | "expired";

/** The calling thread and build identities a rollover started with. */
export interface RolloverHandoff {
	readonly id: string;
	readonly thread_id: string;
	readonly user_id: string | null;
	readonly previous_version: string;
	readonly previous_commit: string;
	readonly target_version: string;
	readonly target_commit: string | null;
	readonly started_at: string;
	/** Set once the notice is delivered or dropped; a handled handoff never fires again. */
	readonly handled_at: string | null;
	readonly disposition: RolloverHandoffDisposition | null;
	readonly disposition_reason: string | null;
}

/** What the woken thread is told. */
export interface RolloverNotice {
	readonly handoff: RolloverHandoff;
	readonly outcome: DaemonRolloverOutcome;
	/** The commit of the daemon delivering the notice: the new build, or the old one after a rollback. */
	readonly commit: string;
	readonly text: string;
}

export type RolloverDelivery =
	{ readonly delivered: true } | { readonly delivered: false; readonly reason: string };

/** Longest a handoff waits for its outcome before it is dropped. */
const ROLLOVER_NOTICE_TIMEOUT_MS = 2 * 60 * 60 * 1000;
const ROLLOVER_NOTICE_POLL_INTERVAL_MS = 2_000;
/**
 * How long after the outcome a thread whose client has not reattached waits
 * before the wakeup runs anyway (#606). A `boundless` thread woken at boot
 * would otherwise run headless, without the client's tools.
 */
const ROLLOVER_CLIENT_GRACE_MS = 60_000;

/** Writes `handoff` via a same-directory rename, so a reader never sees half a file. */
export function writeHandoffFile(path: string, handoff: RolloverHandoff): void {
	const tmp = `${path}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(handoff)}\n`);
	renameSync(tmp, path);
}

const str = (value: unknown): string | null => (typeof value === "string" ? value : null);
const DISPOSITIONS: readonly string[] = ["delivered", "discarded", "expired"];

/** The handoff at `path`, or null when it is absent or unreadable. */
export function readHandoffFile(path: string): RolloverHandoff | null {
	if (!existsSync(path)) return null;
	let raw: Record<string, unknown>;
	try {
		raw = JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>;
	} catch {
		return null;
	}
	if (raw === null || typeof raw !== "object") return null;
	const id = str(raw.id);
	const threadId = str(raw.thread_id);
	const startedAt = str(raw.started_at);
	if (!id || !threadId || !startedAt) return null;
	const disposition = str(raw.disposition);
	return {
		id,
		thread_id: threadId,
		user_id: str(raw.user_id),
		previous_version: str(raw.previous_version) ?? "unknown",
		previous_commit: str(raw.previous_commit) ?? "unknown",
		target_version: str(raw.target_version) ?? "unknown",
		target_commit: str(raw.target_commit),
		started_at: startedAt,
		handled_at: str(raw.handled_at),
		disposition:
			disposition && DISPOSITIONS.includes(disposition)
				? (disposition as RolloverHandoffDisposition)
				: null,
		disposition_reason: str(raw.disposition_reason),
	};
}

/** The message the calling thread receives. */
export function formatRolloverNotice(
	handoff: RolloverHandoff,
	outcome: DaemonRolloverOutcome,
	commit: string,
): string {
	const target = `bound ${handoff.target_version}${handoff.target_commit ? ` (${handoff.target_commit})` : ""}`;
	const lines = outcome.ok
		? [
				`Daemon rollover finished: ok. ${target} is installed and passed the stability watch.`,
				`Running version ${outcome.version}, commit ${commit} (was ${handoff.previous_version}, commit ${handoff.previous_commit}).`,
			]
		: [
				`Daemon rollover finished: failed and rolled back. ${target} did not stay up; the daemon runs the previous binaries again.`,
				`Running commit ${commit} (rollover target version ${outcome.version}).`,
				`Error: ${outcome.error ?? "unknown"}`,
			];
	lines.push(`Finished at ${outcome.finished_at || "unknown"}; started at ${handoff.started_at}.`);
	return lines.join("\n");
}

/** True when `outcome` was written by the upgrade `handoff` started. */
function outcomeBelongsTo(outcome: DaemonRolloverOutcome, handoff: RolloverHandoff): boolean {
	const finished = Date.parse(outcome.finished_at);
	const started = Date.parse(handoff.started_at);
	// The rollover removes the old outcome before launching, so an undated
	// outcome can only be this upgrade's.
	if (Number.isNaN(finished) || Number.isNaN(started)) return true;
	return finished >= started;
}

export interface RolloverNoticeDeps {
	readHandoff: () => RolloverHandoff | null;
	writeHandoff: (handoff: RolloverHandoff) => void;
	readOutcome: () => DaemonRolloverOutcome | null;
	/** Wakes the recorded thread, or says why it cannot be woken. */
	deliver: (notice: RolloverNotice) => RolloverDelivery;
	/**
	 * True while the thread expects a client (a `boundless` thread) that has
	 * not reattached yet; delivery waits for it up to the client grace window.
	 * Absent: deliver as soon as the outcome is recorded.
	 */
	awaitingClient?: (threadId: string) => boolean;
	/** This daemon's commit. */
	commit: () => string;
	now: () => Date;
	log: (level: "info" | "warn", message: string, meta?: Record<string, unknown>) => void;
	setTimer: (fn: () => void, ms: number) => unknown;
	clearTimer: (handle: unknown) => void;
}

/** `idle`: nothing to do; `pending`: still waiting on the outcome; `handled`: done for good. */
export type RolloverNoticeStep = "idle" | "pending" | "handled";

/**
 * One check: delivers or drops the notice once the upgrade has recorded its
 * outcome, or gives up after `timeoutMs` from the handoff's start.
 */
export function checkRolloverNotice(
	deps: Pick<
		RolloverNoticeDeps,
		"readHandoff" | "writeHandoff" | "readOutcome" | "deliver" | "commit" | "now" | "log"
	> &
		Pick<RolloverNoticeDeps, "awaitingClient">,
	timeoutMs: number = ROLLOVER_NOTICE_TIMEOUT_MS,
	clientGraceMs: number = ROLLOVER_CLIENT_GRACE_MS,
): RolloverNoticeStep {
	const handoff = deps.readHandoff();
	if (!handoff || handoff.handled_at !== null) return "idle";
	const now = deps.now();
	const settle = (disposition: RolloverHandoffDisposition, reason: string | null) => {
		deps.writeHandoff({
			...handoff,
			handled_at: now.toISOString(),
			disposition,
			disposition_reason: reason,
		});
	};

	const outcome = deps.readOutcome();
	if (!outcome || !outcomeBelongsTo(outcome, handoff)) {
		const started = Date.parse(handoff.started_at);
		if (Number.isNaN(started) || now.getTime() - started >= timeoutMs) {
			const reason = `no rollover outcome within ${Math.round(timeoutMs / 1000)}s of ${handoff.started_at}`;
			settle("expired", reason);
			deps.log("warn", "[daemon] Rollover notice dropped: no outcome recorded", {
				threadId: handoff.thread_id,
				reason,
			});
			return "handled";
		}
		return "pending";
	}

	if (deps.awaitingClient?.(handoff.thread_id)) {
		// The grace window runs from the outcome, which the upgrade writes once
		// the new daemon answers HTTP, so a reattaching client has a full window.
		const finished = Date.parse(outcome.finished_at);
		const graceStart = Number.isNaN(finished) ? Date.parse(handoff.started_at) : finished;
		if (!Number.isNaN(graceStart) && now.getTime() - graceStart < clientGraceMs) return "pending";
		deps.log("info", "[daemon] Rollover notice: no client reattached; delivering anyway", {
			threadId: handoff.thread_id,
		});
	}

	const commit = deps.commit();
	let delivery: RolloverDelivery;
	try {
		delivery = deps.deliver({
			handoff,
			outcome,
			commit,
			text: formatRolloverNotice(handoff, outcome, commit),
		});
	} catch (error) {
		delivery = {
			delivered: false,
			reason: `delivery threw: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
	if (delivery.delivered) {
		settle("delivered", null);
		deps.log("info", "[daemon] Rollover notice delivered", {
			threadId: handoff.thread_id,
			ok: outcome.ok,
			version: outcome.version,
		});
	} else {
		settle("discarded", delivery.reason);
		deps.log("warn", "[daemon] Rollover notice dropped", {
			threadId: handoff.thread_id,
			reason: delivery.reason,
		});
	}
	return "handled";
}

export interface RolloverNoticeWatcher {
	/** Checks now and keeps polling while the outcome is pending. Idempotent. */
	start(): void;
	stop(): void;
}

/**
 * Polls {@link checkRolloverNotice} until it settles. `bound service upgrade
 * --local` writes its outcome after the stability watch, which ends after the
 * replacement daemon has booted, so the outcome is usually absent at startup.
 */
export function createRolloverNoticeWatcher(
	deps: RolloverNoticeDeps,
	options: { pollIntervalMs?: number; timeoutMs?: number; clientGraceMs?: number } = {},
): RolloverNoticeWatcher {
	const pollIntervalMs = options.pollIntervalMs ?? ROLLOVER_NOTICE_POLL_INTERVAL_MS;
	const timeoutMs = options.timeoutMs ?? ROLLOVER_NOTICE_TIMEOUT_MS;
	const clientGraceMs = options.clientGraceMs ?? ROLLOVER_CLIENT_GRACE_MS;
	let timer: unknown = null;
	let stopped = false;

	const tick = () => {
		timer = null;
		if (stopped) return;
		let step: RolloverNoticeStep;
		try {
			step = checkRolloverNotice(deps, timeoutMs, clientGraceMs);
		} catch (error) {
			deps.log("warn", "[daemon] Rollover notice check failed", {
				error: error instanceof Error ? error.message : String(error),
			});
			step = "pending";
		}
		if (step === "pending" && !stopped) timer = deps.setTimer(tick, pollIntervalMs);
	};

	return {
		start() {
			stopped = false;
			if (timer !== null) return;
			tick();
		},
		stop() {
			stopped = true;
			if (timer !== null) deps.clearTimer(timer);
			timer = null;
		},
	};
}
