import type { Database } from "bun:sqlite";
import {
	awaitExternalWakeRun,
	type ExternalWakeRunOptions,
	type ExternalWakeRunOutcome,
	ExternalWakeUnstartedAsker,
	type ExternalWakeUnstartedProbe,
} from "./external-wake-answers";
import {
	type ExternalWakeAnswerLogger,
	type ExternalWakeSendRow,
	findRunExternalWake,
	readExternalWakeSend,
} from "./external-wake-sends";

/**
 * Step 9 S3, guard: a task or aux run that already has a wake (settled or not, outcome not
 * yet taken) resumes it instead of building a second one. `build` runs only when the run has
 * none. The match is turn kind + owner (task ID, aux seed message ID); a record whose outcome
 * an earlier run took never matches, so a later occurrence of the same task builds afresh.
 * With no send record this is one indexed read and `build` runs as before.
 */
export function startOrResumeRunExternalWake<T>(
	db: Database,
	turnKind: "task" | "aux",
	ownerId: string,
	build: () => T,
): { resumed: ExternalWakeSendRow } | { built: T } {
	const existing = findRunExternalWake(db, turnKind, ownerId);
	if (existing) return { resumed: existing };
	return { built: build() };
}

export interface RunExternalWakeWaitOptions extends Omit<ExternalWakeRunOptions, "deadline"> {
	/**
	 * The route host's answer to `only_if_unstarted` (createExternalWakeUnstartedProbe). Asked
	 * only about an `accepted` record past its wake expiry, when the hub may have dead-lettered it.
	 */
	probe?: ExternalWakeUnstartedProbe | null;
	/** How often the waiter checks whether to ask (the asker still limits the rate). */
	probeCheckMs?: number;
	/** Shortest gap between two questions about one wake; defaults to the message sweep's. */
	probeEveryMs?: number;
}

/**
 * Step 9 S3 (R-ET73, R-ET82, O4): waits on a task or aux run's wake with the deadline stored
 * on its send record, so a wait started again after a restart keeps the time that remains; a
 * deadline that passed while the host was down takes the stop path at once, and an answer
 * accepted meanwhile wins (both by {@link awaitExternalWakeRun}). An unreadable stored
 * deadline is logged and the wait runs without a limit. While the record is `accepted` and
 * its wake has expired, the route host is asked whether the wake ever started, at the
 * sweep's rate with one question in flight: a confirmed `void` ends the run `interrupted`
 * (never a reason to run the task again); `running` leaves the turn alone.
 *
 * This only returns the outcome; it never marks it taken. Contract for the caller (S2, S5):
 * call {@link markExternalWakeOutcomeTaken} inside the same transaction that ends the run
 * or reschedules it (task status, next_run_at, the aux result), so a crash before that
 * commit leaves the outcome untaken and the restarted run resumes this wake through
 * {@link startOrResumeRunExternalWake} instead of building a second one. An `aborted`
 * outcome (a release: this host is going down, the turn is still wanted) must never be
 * marked; the restarted host waits on the record again. A run that ends without taking an
 * outcome (cancelled, failed, abandoned) calls {@link retireRunExternalWakes} in its
 * finishing transaction instead.
 */
export async function awaitRunExternalWake(
	db: Database,
	wakeId: string,
	siteId: string,
	logger: ExternalWakeAnswerLogger,
	options: RunExternalWakeWaitOptions,
): Promise<ExternalWakeRunOutcome> {
	const { probe, probeCheckMs, probeEveryMs, ...run } = options;
	const stored = readExternalWakeSend(db, wakeId)?.run_deadline_at ?? null;
	const parsed = stored === null ? Number.NaN : Date.parse(stored);
	const deadline = Number.isFinite(parsed) ? parsed : undefined;
	if (stored !== null && deadline === undefined)
		logger.warn("[relay] External wake run deadline unreadable; waiting without a limit", {
			wakeId,
			runDeadlineAt: stored,
		});
	let timer: ReturnType<typeof setInterval> | undefined;
	if (probe) {
		const asker = new ExternalWakeUnstartedAsker(db, siteId, logger, probeEveryMs);
		const check = () => {
			const entry = readExternalWakeSend(db, wakeId);
			if (
				entry?.state === "accepted" &&
				entry.expires_at !== null &&
				Date.parse(entry.expires_at) <= Date.now()
			)
				asker.ask(probe, entry);
		};
		timer = setInterval(check, probeCheckMs ?? 5_000);
		check();
	}
	try {
		return await awaitExternalWakeRun(db, wakeId, siteId, logger, { ...run, deadline });
	} finally {
		if (timer) clearInterval(timer);
	}
}
