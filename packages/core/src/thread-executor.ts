import type { Database } from "bun:sqlite";
import type { Logger } from "@bound/shared";
import { formatError } from "@bound/shared";
import { hasPending, resetProcessingDurableDispatchForThread } from "./dispatch";

/** Large cold-cache contexts (200k+ tokens) can spend 10+ minutes in the
 *  silence-timeout retry loop alone, so a single run gets 30 minutes. */
const DEFAULT_RUN_TIMEOUT_MS = 30 * 60 * 1000;

export interface ExecutorRunResult {
	yielded?: boolean;
	error?: string;
	[key: string]: unknown;
}

export interface ExecutorOptions {
	/** Maximum time (ms) a single runFn invocation may take before the
	 *  executor requests cancellation. The lock remains held until the
	 *  callback settles so a late callback cannot overlap a replacement run.
	 *  Default: 30 minutes. */
	runTimeoutMs?: number;
}

class ExecutorTimeoutError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ExecutorTimeoutError";
	}
}

export class ThreadExecutor {
	private activeLocks = new Set<string>();
	private readonly runTimeoutMs: number;
	private draining = false;
	private readonly idleWaiters = new Set<() => void>();

	constructor(
		private db: Database,
		private logger: Logger,
		options?: ExecutorOptions,
	) {
		this.runTimeoutMs = options?.runTimeoutMs ?? DEFAULT_RUN_TIMEOUT_MS;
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
	): Promise<boolean> {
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
					const result = await this.withTimeout(runPromise, threadId, abortController, (error) => {
						this.logger.error(
							`[thread-executor] ${threadId}: ${formatError(error)}; cancellation requested, lock retained until runFn settles`,
							{ threadId, runTimeoutMs: this.runTimeoutMs },
						);
						try {
							retryAfterTimeout = onTimeout?.(error) !== false;
						} catch (handlerError) {
							this.logger.error(
								`[thread-executor] ${threadId}: timeout handler failed: ${formatError(handlerError)}`,
							);
						}
					});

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
	 * Race a promise against a timeout. If the timeout fires first, request
	 * cancellation and reject; the caller still waits for the original callback
	 * to settle before releasing the thread lock.
	 */
	private withTimeout(
		promise: Promise<ExecutorRunResult>,
		threadId: string,
		abortController: AbortController,
		onTimeout: (error: ExecutorTimeoutError) => void,
	): Promise<ExecutorRunResult> {
		if (this.runTimeoutMs <= 0) return promise;

		return new Promise<ExecutorRunResult>((resolve, reject) => {
			const timer = setTimeout(() => {
				const error = new ExecutorTimeoutError(
					`runFn timeout after ${this.runTimeoutMs}ms for thread ${threadId}`,
				);
				abortController.abort(error);
				onTimeout(error);
				reject(error);
			}, this.runTimeoutMs);

			promise.then(
				(result) => {
					clearTimeout(timer);
					resolve(result);
				},
				(error) => {
					clearTimeout(timer);
					reject(error);
				},
			);
		});
	}
}
