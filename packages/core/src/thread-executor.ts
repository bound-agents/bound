import type { Database } from "bun:sqlite";
import type { Logger } from "@bound/shared";
import { formatError } from "@bound/shared";
import { hasPending, resetProcessingDurableDispatchForThread } from "./dispatch";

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

export interface ExecutorRunResult {
	yielded?: boolean;
	error?: string;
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

/** Timer seam so tests can drive executor deadlines deterministically. */
export interface ExecutorTimers {
	setTimeout(callback: () => void, delayMs: number): unknown;
	clearTimeout(handle: unknown): void;
}

export interface ExecutorOptions {
	timers?: ExecutorTimers;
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

export class ThreadExecutor {
	private activeLocks = new Set<string>();
	private readonly timers: ExecutorTimers;
	private draining = false;
	private readonly idleWaiters = new Set<() => void>();

	constructor(
		private db: Database,
		private logger: Logger,
		options?: ExecutorOptions,
	) {
		this.timers = options?.timers ?? realTimers;
	}

	get activeThreads(): ReadonlySet<string> {
		return this.activeLocks;
	}

	isActive(threadId: string): boolean {
		return this.activeLocks.has(threadId);
	}

	/** True once {@link beginDrain} has been called. */
	get isDraining(): boolean {
		return this.draining;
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
	 * Returns true if pending entries remain after the lock is released,
	 * signaling the caller should re-trigger dispatch.
	 */
	async execute(
		threadId: string,
		runFn: (shouldYield: () => boolean, abortSignal: AbortSignal) => Promise<ExecutorRunResult>,
		onComplete?: (result: ExecutorRunResult) => Promise<void>,
		onTimeout?: (error: Error) => boolean | undefined,
		policy: ExecutorRunPolicy = {},
	): Promise<boolean> {
		const runTimeoutMs = policy.runTimeoutMs ?? 0;
		if (this.activeLocks.has(threadId)) return false;
		// Draining: leave the entries pending for the respawned daemon.
		if (this.draining) return false;
		this.activeLocks.add(threadId);

		try {
			while (true) {
				const shouldYield = () => !this.draining && hasPending(this.db, threadId);
				const abortController = new AbortController();
				const runPromise = Promise.resolve().then(() => runFn(shouldYield, abortController.signal));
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

					if (result.yielded) {
						resetProcessingDurableDispatchForThread(this.db, threadId);
						if (this.draining) break;
						continue;
					}

					if (onComplete) await onComplete(result);
					if (this.draining || !hasPending(this.db, threadId)) break;
				} catch (error) {
					// A timeout only requests cancellation. Keep the executor lock until
					// the callback settles so a late callback cannot overlap a replacement
					// run or acknowledge work claimed by that replacement.
					if (error instanceof ExecutorTimeoutError) {
						await runPromise.catch(() => undefined);
						if (!retryAfterTimeout) break;
					} else {
						this.logger.error(`[thread-executor] ${threadId}: ${formatError(error)}`);
					}
					// Reset any processing entries so they can be re-claimed on next attempt
					resetProcessingDurableDispatchForThread(this.db, threadId);
					break;
				}
			}
		} finally {
			this.activeLocks.delete(threadId);
			for (const waiter of [...this.idleWaiters]) waiter();
		}

		// Check if entries accumulated during the run that weren't drained.
		// Caller should re-trigger dispatch if true. A draining executor never
		// re-triggers: the entries wait for the next process.
		if (this.draining) return false;
		return hasPending(this.db, threadId);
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
