import type { Database } from "bun:sqlite";
import type { Logger, TurnEnd, TypedEventEmitter } from "@bound/shared";
import { formatError } from "@bound/shared";
import {
	type CancelBoundary,
	hasPending,
	resetProcessingDurableDispatchForThread,
} from "./dispatch";
import { cancelEarlierMessages, cancelTurn, endTurn, reportTurns } from "./turn-reports";

/**
 * Absolute per-run deadline for executor callers that have NO resettable
 * inactivity watchdog of their own (background aux dispatch, platform intake).
 * Large cold-cache contexts (200k+ tokens) can spend 10+ minutes in the
 * silence-timeout retry loop alone, so such a run gets 30 minutes.
 *
 * This is a caller policy, never an executor default: a run whose caller
 * passes no `runTimeoutMs` has no absolute deadline. Interactive turns are
 * guarded by the message handler's activity-reset watchdog instead, so a
 * long but active turn (e.g. an hours-long Yard) is not killed mid-flight.
 */
export const UNWATCHED_RUN_DEADLINE_MS = 30 * 60 * 1000;

/**
 * Resettable inactivity budget for watched turns (interactive and platform
 * intake): the run is aborted only after this long with no agent activity.
 * Must exceed the inner stream-level silence budget (10 min x 3 retries =
 * 30 min worst case) plus grace for context assembly and tool execution, so
 * inner retry logic recovers before the whole turn is torn down.
 */
export const WATCHED_TURN_INACTIVITY_TIMEOUT_MS = 35 * 60 * 1000;

/** Wait before a thread's first retry after a failure (#963). It doubles with each further one. */
const RETRY_BASE_DELAY_MS = 250;
/** Longest wait between two retries, and so the longest recovery takes once the fault is gone. */
const RETRY_MAX_DELAY_MS = 30_000;

export interface ExecutorRunResult {
	yielded?: boolean;
	error?: string;
	/** The loop's terminal outcome, if one ran. */
	outcome?: string;
	/** Why an `aborted` loop stopped, when it was not a plain cancel. */
	abortReason?: string;
	/** Why a safety filter stopped the reply of a run that otherwise completed. */
	refusal?: string;
	/** Why the run could not read its input. Its claims are released and retried after a backoff. */
	retry?: Error;
	/** Nothing was claimed, or the claims gave the turn nothing to read, so no turn ran (#966). */
	noTurn?: boolean;
	/**
	 * #1085 D9-3: another writer (the external turn's route host, or the erasure drain) already
	 * wrote the thread's notice of how this turn ended. It decides how `turnEndOf` classifies
	 * the end: an `aborted` run stopped by the route host (`external turn stopped`, no error)
	 * ends `cancelled`, as a native cancel does, rather than `failed`.
	 */
	noticeAlreadyWritten?: boolean;
	[key: string]: unknown;
}

/** Per-call cancellation policy for one `execute()` drain. */
export interface ExecutorRunPolicy {
	/** Absolute wall-clock deadline (ms) for each runFn invocation. When it
	 *  passes, the executor aborts the run's signal with an
	 *  {@link ExecutorTimeoutError}; the lock remains held until the callback
	 *  settles so a late callback cannot overlap a replacement run.
	 *  Omitted or <= 0: no absolute deadline. */
	runTimeoutMs?: number;
}

/** Timer seam so tests can drive deadlines and backoffs deterministically. Delays are monotonic. */
export interface ExecutorTimers {
	setTimeout(callback: () => void, delayMs: number): unknown;
	clearTimeout(handle: unknown): void;
}

export interface ExecutorOptions {
	timers?: ExecutorTimers;
	/** A driven thread has no run live and none due, also when a drain or stop dropped its retry. */
	onQuiet?: (threadId: string) => void;
	/** Report which client messages each turn takes, and how it ends (#986). */
	eventBus?: TypedEventEmitter;
}

/**
 * The text a failure is reported with. An error can have no message, and an empty text must
 * not read as "no error" (#1002).
 */
export function failureText(error: unknown): string {
	const text = formatError(error);
	if (text.trim()) return text;
	if (error instanceof Error && error.name && error.name !== "Error") return error.name;
	return "The turn failed without an error message.";
}

function turnEndOf(result: ExecutorRunResult): TurnEnd {
	if (result.outcome === "aborted" && !result.abortReason) return { outcome: "cancelled" };
	// D9-3: a user's stop the route host applied ends cancelled, as a native cancel does.
	if (
		result.noticeAlreadyWritten &&
		result.outcome === "aborted" &&
		result.error === undefined &&
		result.abortReason === "external turn stopped"
	)
		return { outcome: "cancelled" };
	const reasons = [
		result.error,
		result.refusal,
		result.outcome === "aborted" ? result.abortReason : undefined,
	].filter((reason) => typeof reason === "string");
	if (reasons.length > 0) {
		const error = failureText(reasons.find((reason) => reason.trim()) ?? "");
		return { outcome: "failed", error };
	}
	return { outcome: result.outcome === "parked" ? "parked" : "completed" };
}

const realTimers: ExecutorTimers = {
	setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
	clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** Abort reason for a run that outlived its caller-selected executor deadline. */
export class ExecutorTimeoutError extends Error {
	constructor(
		readonly threadId: string,
		readonly deadlineMs: number,
	) {
		super(`thread executor run deadline of ${deadlineMs}ms exceeded for thread ${threadId}`);
		this.name = "ExecutorTimeoutError";
	}
}

/** The run that holds a thread's lock, and what a cancel does to it (#987). */
interface LiveRun {
	controller: AbortController;
	onCancel?: () => void;
	/** This host's clock when the run began (#1077). */
	startedAt: number;
}

export class ThreadExecutor {
	private activeLocks = new Set<string>();
	private readonly liveRuns = new Map<string, LiveRun>();
	private readonly timers: ExecutorTimers;
	private readonly onQuiet: (threadId: string) => void;
	private draining = false;
	private readonly idleWaiters = new Set<() => void>();
	private stopped = false;
	/** Failures in a row, per thread. Absent once a run succeeds. */
	private readonly failures = new Map<string, number>();
	/** The one pending retry of each thread that is backing off. */
	private readonly retryTimers = new Map<string, unknown>();
	/** Steps of finished work that could not be written yet, oldest first. */
	private readonly unsettled = new Map<string, { steps: Array<() => void>; error: unknown }>();

	constructor(
		private db: Database,
		private logger: Logger,
		options?: ExecutorOptions,
	) {
		this.timers = options?.timers ?? realTimers;
		this.onQuiet = options?.onQuiet ?? (() => {});
		if (options?.eventBus) reportTurns(db, options.eventBus, logger);
	}

	get activeThreads(): ReadonlySet<string> {
		return this.activeLocks;
	}

	isActive(threadId: string): boolean {
		return this.activeLocks.has(threadId);
	}

	/** When the run live on a thread began, by this host's clock; undefined when none is (#1077). */
	runStartedAt(threadId: string): number | undefined {
		return this.liveRuns.get(threadId)?.startedAt;
	}

	/** True once {@link beginDrain} has been called. */
	get isDraining(): boolean {
		return this.draining;
	}

	/**
	 * Stop the run that is live on a thread because its user cancelled it (#987).
	 * A run that registered `onCancel` settles its claims there, so neither a retry
	 * nor a restart runs them again, and its signal is aborted. The lock is held
	 * until it settles. An ordinary turn registers nothing: `agent:cancel` stops it,
	 * and the cancel route then retires the messages it had claimed (#993). False when this
	 * executor has no run on the thread: it is idle, or its run is scheduled,
	 * nested in another turn, or on another host.
	 */
	cancel(threadId: string): boolean {
		const run = this.liveRuns.get(threadId);
		cancelTurn(this.db, threadId, run !== undefined);
		if (!run) return false;
		if (run.onCancel) {
			run.onCancel();
			run.controller.abort();
		}
		return true;
	}

	/** A later message has overtaken the cancel, so only the client's earlier messages end (#998). */
	cancelEarlier(threadId: string, boundary: CancelBoundary): void {
		cancelEarlierMessages(this.db, threadId, boundary, this.activeLocks.has(threadId));
	}

	/**
	 * Enter drain mode for a graceful restart (#530). New `execute` calls return
	 * at once without claiming, in-flight runs stop yielding to newly queued
	 * entries so the current turn finishes its reply, and no thread starts a
	 * follow-up run. Queued entries stay durable for the next process. One-way:
	 * a drained executor is torn down, never resumed.
	 */
	beginDrain(): void {
		this.draining = true;
		this.cancelRetries();
	}

	/**
	 * Drop pending retries and try once more to settle finished work. Queued rows
	 * stay durable for the next process. Safe to call again.
	 */
	stop(): void {
		this.stopped = true;
		this.cancelRetries();
		for (const threadId of [...this.unsettled.keys()]) this.settleAgain(threadId);
	}

	private cancelRetries(): void {
		const dropped = [...this.retryTimers];
		this.retryTimers.clear();
		for (const [, timer] of dropped) this.timers.clearTimeout(timer);
		for (const [threadId] of dropped) this.reportQuiet(threadId);
	}

	private reportQuiet(threadId: string): void {
		if (this.activeLocks.has(threadId) || this.retryTimers.has(threadId)) return;
		try {
			this.onQuiet(threadId);
		} catch (error) {
			this.logger.error(
				`[thread-executor] ${threadId}: onQuiet callback failed: ${formatError(error)}`,
				{ threadId },
			);
		}
	}

	/**
	 * Dispatch a thread, and again for as long as `attempt` reports work left
	 * (#963). After a failure the thread backs off: a wake that arrives meanwhile
	 * is covered by the pending retry, so it neither shortens the wait nor adds an
	 * attempt. Its row is already queued. Other threads are unaffected. Never rejects.
	 */
	async drive(threadId: string, attempt: (isRetry: boolean) => Promise<boolean>): Promise<void> {
		await this.driveOnce(threadId, attempt, false);
	}

	private async driveOnce(
		threadId: string,
		attempt: (isRetry: boolean) => Promise<boolean>,
		isRetry: boolean,
	): Promise<void> {
		if (this.draining || this.stopped) {
			this.reportQuiet(threadId);
			return;
		}
		if (this.activeLocks.has(threadId) || this.retryTimers.has(threadId)) return;
		let again = true;
		try {
			again = await attempt(isRetry);
			if (!again) this.failures.delete(threadId);
		} catch (error) {
			this.recordFailure(threadId, error);
		}
		if (!again || this.draining || this.stopped) {
			this.reportQuiet(threadId);
			return;
		}
		if (this.retryTimers.has(threadId)) return;
		const delayMs = this.retryDelayMs(threadId);
		if (delayMs === 0) {
			setTimeout(() => void this.driveOnce(threadId, attempt, true), 0);
			return;
		}
		this.retryTimers.set(
			threadId,
			this.timers.setTimeout(() => {
				this.retryTimers.delete(threadId);
				void this.driveOnce(threadId, attempt, true);
			}, delayMs),
		);
	}

	private retryDelayMs(threadId: string): number {
		const failures = this.failures.get(threadId) ?? 0;
		if (failures === 0) return 0;
		return Math.min(RETRY_BASE_DELAY_MS * 2 ** (failures - 1), RETRY_MAX_DELAY_MS);
	}

	/** Count a failure. Only the 1st, 2nd, 4th, 8th, ... in a row is logged. */
	private recordFailure(threadId: string, error: unknown): void {
		const failures = (this.failures.get(threadId) ?? 0) + 1;
		this.failures.set(threadId, failures);
		if (!Number.isInteger(Math.log2(failures))) return;
		this.logger.error(`[thread-executor] ${threadId}: ${formatError(error)}`, {
			threadId,
			failures,
			retryDelayMs: this.retryDelayMs(threadId),
		});
	}

	private recordSuccess(threadId: string): void {
		const failures = this.failures.get(threadId);
		if (!failures) return;
		this.failures.delete(threadId);
		this.logger.info(`[thread-executor] ${threadId}: recovered`, { threadId, failures });
	}

	/**
	 * Write the outcome of work a run has finished: its report, its acknowledgement
	 * (#963). If `step` throws it is kept in memory and retried, in order, before
	 * the thread's next run, so finished work is not run again because a write
	 * failed. A step must be safe to repeat. A restart forgets it.
	 */
	settle(threadId: string, step: () => void): void {
		const waiting = this.unsettled.get(threadId);
		if (waiting) {
			waiting.steps.push(step);
			return;
		}
		try {
			step();
		} catch (error) {
			this.unsettled.set(threadId, { steps: [step], error });
		}
	}

	/** Retry the thread's unsettled steps. False while one still fails. */
	private settleAgain(threadId: string): boolean {
		const waiting = this.unsettled.get(threadId);
		if (!waiting) return true;
		try {
			for (let step = waiting.steps[0]; step; step = waiting.steps[0]) {
				step();
				waiting.steps.shift();
			}
		} catch (error) {
			waiting.error = error;
			return false;
		}
		this.unsettled.delete(threadId);
		return true;
	}

	/** Return the claims of an unfinished run to the queue, after anything still unsettled. */
	private releaseClaims(threadId: string): void {
		this.settle(threadId, () => {
			resetProcessingDurableDispatchForThread(this.db, threadId);
		});
	}

	/**
	 * Resolve true once no thread holds the executor lock, or false when
	 * `timeoutMs` elapses first.
	 */
	waitForIdle(timeoutMs: number): Promise<boolean> {
		if (this.activeLocks.size === 0) return Promise.resolve(true);
		return new Promise<boolean>((resolve) => {
			const waiter = () => {
				if (this.activeLocks.size > 0) return;
				clearTimeout(timer);
				this.idleWaiters.delete(waiter);
				resolve(true);
			};
			const timer = setTimeout(() => {
				this.idleWaiters.delete(waiter);
				resolve(false);
			}, timeoutMs);
			this.idleWaiters.add(waiter);
		});
	}

	/**
	 * Execute the drain loop for a thread. If the thread is already locked,
	 * returns immediately (the active loop will pick up new messages).
	 *
	 * Returns true if the caller should dispatch again: entries remain after the
	 * lock is released, or the run failed. {@link drive} does so, with a backoff.
	 */
	async execute(
		threadId: string,
		runFn: (
			shouldYield: () => boolean,
			abortSignal: AbortSignal,
			onCancel: (settle: () => void) => void,
		) => Promise<ExecutorRunResult>,
		onComplete?: (result: ExecutorRunResult) => Promise<void>,
		onTimeout?: (error: Error) => boolean | undefined,
		policy: ExecutorRunPolicy = {},
	): Promise<boolean> {
		const runTimeoutMs = policy.runTimeoutMs ?? 0;
		if (this.activeLocks.has(threadId)) return false;
		// Draining: leave the entries pending for the respawned daemon.
		if (this.draining) return false;
		if (!this.settleAgain(threadId)) {
			this.recordFailure(threadId, this.unsettled.get(threadId)?.error);
			return true;
		}
		this.activeLocks.add(threadId);
		let failed = false;
		// A run that yields and goes on is the same turn: it keeps the time it first began (#1077).
		const startedAt = Date.now();

		try {
			while (true) {
				const shouldYield = () => !this.draining && hasPending(this.db, threadId);
				const abortController = new AbortController();
				const live: LiveRun = { controller: abortController, startedAt };
				this.liveRuns.set(threadId, live);
				const runPromise = Promise.resolve().then(() =>
					runFn(shouldYield, abortController.signal, (settle) => {
						live.onCancel = settle;
					}),
				);
				let retryAfterTimeout = true;

				try {
					const result = await this.withTimeout(
						runPromise,
						threadId,
						runTimeoutMs,
						abortController,
						(error) => {
							this.logger.error(
								`[thread-executor] ${threadId}: run timeout: ${formatError(error)}; cancellation requested, lock retained until runFn settles`,
								{ threadId, runTimeoutMs },
							);
							try {
								retryAfterTimeout = onTimeout?.(error) !== false;
							} catch (handlerError) {
								this.logger.error(
									`[thread-executor] ${threadId}: timeout handler failed: ${formatError(handlerError)}`,
								);
							}
						},
					);

					if (result.retry) throw result.retry;
					if (result.yielded) {
						this.releaseClaims(threadId);
						if (this.draining || this.unsettled.has(threadId)) break;
						continue;
					}

					// A run that found nothing to claim leaves its turn to the wake that came since.
					if (!result.noTurn || !hasPending(this.db, threadId)) {
						endTurn(this.db, threadId, turnEndOf(result));
					}
					if (onComplete) await onComplete(result);
					if (this.unsettled.has(threadId)) break;
					// Read the queue first: if that keeps failing, the backoff has to grow.
					const more = !this.draining && hasPending(this.db, threadId);
					this.recordSuccess(threadId);
					if (!more) break;
				} catch (error) {
					// A timeout only requests cancellation. Keep the executor lock until
					// the callback settles so a late callback cannot overlap a replacement
					// run or acknowledge work claimed by that replacement.
					if (error instanceof ExecutorTimeoutError) {
						await runPromise.catch(() => undefined);
						if (!retryAfterTimeout) {
							endTurn(this.db, threadId, { outcome: "failed", error: error.message });
							break;
						}
					} else {
						failed = true;
						this.recordFailure(threadId, error);
					}
					// Reset any processing entries so they can be re-claimed on next attempt
					this.releaseClaims(threadId);
					break;
				}
			}
		} finally {
			this.activeLocks.delete(threadId);
			this.liveRuns.delete(threadId);
			for (const waiter of [...this.idleWaiters]) waiter();
		}

		// Check if entries accumulated during the run that weren't drained.
		// Caller should re-trigger dispatch if true. A draining executor never
		// re-triggers: the entries wait for the next process.
		if (this.draining) return false;
		if (failed) return true;
		const waiting = this.unsettled.get(threadId);
		if (waiting) {
			this.recordFailure(threadId, waiting.error);
			return true;
		}
		try {
			return hasPending(this.db, threadId);
		} catch (error) {
			this.recordFailure(threadId, error);
			return true;
		}
	}

	/**
	 * Race a promise against the caller's absolute deadline. If the deadline
	 * fires first, request cancellation (abort reason: ExecutorTimeoutError) and
	 * reject; the caller still waits for the original callback to settle before
	 * releasing the thread lock. No deadline (<= 0): the promise passes through.
	 */
	private withTimeout(
		promise: Promise<ExecutorRunResult>,
		threadId: string,
		runTimeoutMs: number,
		abortController: AbortController,
		onTimeout: (error: ExecutorTimeoutError) => void,
	): Promise<ExecutorRunResult> {
		if (!(runTimeoutMs > 0)) return promise;

		return new Promise<ExecutorRunResult>((resolve, reject) => {
			const timer = this.timers.setTimeout(() => {
				// Cancelled already: it is only slow to stop, and must not be retried (#987).
				if (abortController.signal.aborted) return;
				const error = new ExecutorTimeoutError(threadId, runTimeoutMs);
				abortController.abort(error);
				onTimeout(error);
				reject(error);
			}, runTimeoutMs);

			promise.then(
				(result) => {
					this.timers.clearTimeout(timer);
					resolve(result);
				},
				(error) => {
					this.timers.clearTimeout(timer);
					reject(error);
				},
			);
		});
	}
}
