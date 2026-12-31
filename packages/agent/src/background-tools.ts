/**
 * Dispatcher-owned background tool runner (#384).
 *
 * A tool call made with `background: true` (bms_bash — including MCP bridge
 * subcommands dispatched through it — and client tools such as
 * boundless_shell) returns a `DeferredToolResult` immediately so the loop keeps
 * going. The real work runs here, out of band, and its result lands on the
 * persisted placeholder through `resolveDeferredToolResult` — the same
 * resolution path a background `aux.invoke` (#76) uses — which re-wakes the
 * originating thread.
 *
 * Durable state: the placeholder row carries `metadata.background = true`
 * (counted by `countBackgroundToolCallsByThread`, which drives the boundless
 * StatusBar and web UI badges) plus `metadata.background_tool` naming the
 * execution. A daemon restart loses the in-memory execution, so
 * `reapOrphans()` resolves this host's leftover placeholders with an error at
 * startup instead of leaving the thread's background count stuck forever.
 */
import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import {
	findBackgroundPlaceholderDeliveryState,
	findLatestThreadCancelNoticeAt,
	listUnresolvedBackgroundToolPlaceholders,
	registerLiveBackgroundExecutions,
	resolveDeferredToolResult,
} from "@bound/core";
import type { DeferredToolResult } from "@bound/loop";
import { capToolResultContent, type Logger, type TypedEventEmitter } from "@bound/shared";

/** Outcome of one background run, before the cap and finalization. */
interface BackgroundToolOutcome {
	content: string;
	exitCode: number;
	/** Metadata merged onto the placeholder row on delivery (e.g. `mcp_calls`, #682). */
	metadata?: Record<string, unknown>;
}

export interface BackgroundToolStart {
	threadId: string;
	/** The originating tool call id; the placeholder row's `tool_name`. */
	callId: string;
	toolName: string;
	/** The work itself. Must honor `signal` for cancellation to stop it. */
	run: (signal: AbortSignal) => Promise<BackgroundToolOutcome>;
	/**
	 * Optional post-processing before delivery (e.g. offloading oversized
	 * output to a VFS file). The universal 256 KiB cap runs after it.
	 */
	finalize?: (content: string, durationMs: number) => Promise<string> | string;
}

export interface BackgroundToolExecution {
	id: string;
	threadId: string;
	callId: string;
	toolName: string;
	startedAt: number;
}

export interface BackgroundToolManagerDeps {
	db: Database;
	siteId: string;
	eventBus: TypedEventEmitter;
	logger?: Logger;
	/**
	 * How long a finished run waits for the loop to persist its placeholder
	 * before delivering anyway. A fast command can finish before the loop's
	 * TOOL_PERSIST stage writes the row; resolving first would leave the
	 * placeholder stamped in-flight forever.
	 */
	placeholderWaitMs?: number;
	placeholderPollMs?: number;
	/**
	 * Attempts to store a result before falling back to an error result (#1047).
	 * The delay doubles after each failed attempt.
	 */
	deliveryAttempts?: number;
	deliveryRetryMs?: number;
}

interface PendingDelivery {
	content: string;
	isError: boolean;
	metadata?: Record<string, unknown>;
	options: { wake?: boolean; interrupted?: boolean };
}

interface Job extends BackgroundToolExecution {
	controller: AbortController;
	settled: boolean;
	done: Promise<void>;
	/** The result waiting to be stored while its write is retried (#1047). */
	pending: PendingDelivery | null;
	/** A result (or its replacement) is on the placeholder: nothing can be cancelled any more. */
	stored: boolean;
	/** The delivery is a cancellation. */
	cancelled: boolean;
	/** Ends the current retry delay early (a cancel or shutdown). */
	wakeRetry: (() => void) | null;
}

const DEFAULT_PLACEHOLDER_WAIT_MS = 120_000;
const DEFAULT_PLACEHOLDER_POLL_MS = 25;
const DEFAULT_DELIVERY_ATTEMPTS = 5;
const DEFAULT_DELIVERY_RETRY_MS = 1_000;

/** Shared metadata key stamped on the placeholder row. */
const BACKGROUND_TOOL_METADATA_KEY = "background_tool";

export class BackgroundToolManager {
	private readonly jobs = new Map<string, Job>();
	private readonly placeholderWaitMs: number;
	private readonly placeholderPollMs: number;
	private readonly deliveryAttempts: number;
	private readonly deliveryRetryMs: number;
	/** Deliveries whose first write failed and that are waiting to retry (#1047). */
	private readonly retrying = new Set<Promise<void>>();
	private stopped = false;
	private detachCancel: (() => void) | null = null;
	private readonly detachLive: () => void;

	constructor(private readonly deps: BackgroundToolManagerDeps) {
		this.placeholderWaitMs = deps.placeholderWaitMs ?? DEFAULT_PLACEHOLDER_WAIT_MS;
		this.placeholderPollMs = deps.placeholderPollMs ?? DEFAULT_PLACEHOLDER_POLL_MS;
		this.deliveryAttempts = Math.max(1, deps.deliveryAttempts ?? DEFAULT_DELIVERY_ATTEMPTS);
		this.deliveryRetryMs = deps.deliveryRetryMs ?? DEFAULT_DELIVERY_RETRY_MS;
		// A claim records these as older work, also before their placeholder is stored (#1006).
		this.detachLive = registerLiveBackgroundExecutions(deps.db, (threadId) =>
			this.list(threadId).map((execution) => execution.id),
		);
	}

	/**
	 * Cancel a thread's background executions when the operator cancels the
	 * thread (`agent:cancel`). Idempotent; returns a detach function.
	 */
	attachThreadCancellation(): () => void {
		if (this.detachCancel) return this.detachCancel;
		const onCancel = (event: { thread_id: string; started_before?: number }): void => {
			this.cancelThread(event.thread_id, "thread cancelled", event.started_before);
		};
		this.deps.eventBus.on("agent:cancel", onCancel);
		this.detachCancel = () => {
			this.deps.eventBus.off("agent:cancel", onCancel);
			this.detachCancel = null;
		};
		return this.detachCancel;
	}

	/** Start a background execution and return the loop's placeholder. */
	start(input: BackgroundToolStart): DeferredToolResult {
		const id = `bg-${randomUUID()}`;
		const controller = new AbortController();
		const job: Job = {
			id,
			threadId: input.threadId,
			callId: input.callId,
			toolName: input.toolName,
			startedAt: Date.now(),
			controller,
			settled: false,
			done: Promise.resolve(),
			pending: null,
			stored: false,
			cancelled: false,
			wakeRetry: null,
		};
		this.jobs.set(id, job);
		job.done = this.drive(job, input);
		return {
			deferred: true,
			description: `[Background: ${input.toolName} running as background execution ${id}. The result will replace this placeholder and re-wake the thread when it finishes. Cancel it with the cancel tool (background_id: "${id}") or by cancelling the thread.]`,
			metadata: {
				[BACKGROUND_TOOL_METADATA_KEY]: { execution_id: id, tool: input.toolName },
			},
		};
	}

	/** Active executions, optionally scoped to one thread. A stored result is no longer active. */
	list(threadId?: string): BackgroundToolExecution[] {
		const out: BackgroundToolExecution[] = [];
		for (const job of this.jobs.values()) {
			if (job.stored) continue;
			if (threadId !== undefined && job.threadId !== threadId) continue;
			const { id, threadId: tid, callId, toolName, startedAt } = job;
			out.push({ id, threadId: tid, callId, toolName, startedAt });
		}
		return out;
	}

	/**
	 * Whether the execution finished and its result is waiting for a retried write
	 * (#1052). A cancel then replaces that result instead of stopping a run.
	 */
	resultPending(executionId: string): boolean {
		const job = this.jobs.get(executionId);
		return job !== undefined && !job.stored && !job.cancelled && job.pending !== null;
	}

	/**
	 * Abort an in-flight execution and deliver a cancellation error to its
	 * thread immediately (a run that ignores its signal can't hold delivery).
	 * Returns false when the id is unknown or its result is already stored.
	 * `wake: false` stores the result without resuming the thread.
	 *
	 * A run that finished but whose result is still being retried has nothing to
	 * abort: the cancel replaces that result with a cancellation error, so a
	 * thread cancel leaves the thread asleep (#1052). A later `wake: false` cancel
	 * of a cancellation still waiting to be stored drops its wake.
	 */
	cancel(
		executionId: string,
		reason = "cancelled",
		options: { wake?: boolean; interrupted?: boolean } = {},
	): boolean {
		const job = this.jobs.get(executionId);
		if (!job || job.stored) return false;
		if (!job.settled) {
			job.settled = true;
			job.cancelled = true;
			job.controller.abort(new Error(reason));
			this.deliver(job, {
				content: `Error: background execution ${job.id} (${job.toolName}) ${reason}`,
				isError: true,
				options,
			});
			return true;
		}
		const pending = job.pending;
		if (!pending || this.stopped) return false;
		if (job.cancelled) {
			if (options.wake !== false || pending.options.wake === false) return false;
			pending.options = { ...pending.options, wake: false };
			return true;
		}
		job.cancelled = true;
		job.pending = {
			content: `Error: background execution ${job.id} (${job.toolName}) ${reason} after it finished; its result could not be stored yet and was discarded`,
			isError: true,
			options,
		};
		job.wakeRetry?.();
		return true;
	}

	/**
	 * Cancel every in-flight execution on a thread the user cancelled; returns
	 * how many. The thread must stay stopped, so nothing wakes it (#947). With
	 * `startedBefore` (epoch ms, #1077), one started at or after it is newer than
	 * the stop and is left running.
	 */
	cancelThread(threadId: string, reason = "thread cancelled", startedBefore?: number): number {
		let count = 0;
		for (const job of [...this.jobs.values()]) {
			if (job.threadId !== threadId) continue;
			if (startedBefore !== undefined && job.startedAt >= startedBefore) continue;
			if (this.cancel(job.id, reason, { wake: false })) count++;
		}
		return count;
	}

	/**
	 * Abort everything (daemon shutdown) and deliver cancellation errors. Like an
	 * orphan's, such an error does not run an aux that already reported (#950).
	 * A delivery waiting to retry stops at once and is left to the boot reap.
	 */
	shutdown(reason = "interrupted: daemon shutting down"): void {
		this.detachCancel?.();
		this.detachLive();
		this.stopped = true;
		for (const job of [...this.jobs.values()]) {
			if (job.settled) job.wakeRetry?.();
			else this.cancel(job.id, reason, { interrupted: true });
		}
	}

	/**
	 * Resolve this host's placeholders whose execution is not live in this
	 * process (left behind by a crash or restart). Returns how many.
	 *
	 * A placeholder older than the thread's newest cancel notice belongs to a
	 * thread its user cancelled before the restart, whose cancellation result may
	 * not have been stored (#1057). It gets a cancellation error and no wake, so
	 * the thread stays asleep. The notice is a separate row the cancel route
	 * writes, so it can be durable when the result write was failing.
	 */
	reapOrphans(): number {
		const live = new Set(this.jobs.keys());
		const cancelNotices = new Map<string, string | null>();
		let reaped = 0;
		for (const row of listUnresolvedBackgroundToolPlaceholders(this.deps.db, this.deps.siteId)) {
			if (live.has(row.execution_id)) continue;
			if (!cancelNotices.has(row.thread_id)) {
				cancelNotices.set(
					row.thread_id,
					findLatestThreadCancelNoticeAt(this.deps.db, row.thread_id, this.deps.siteId),
				);
			}
			const cancelledAt = cancelNotices.get(row.thread_id) ?? null;
			const cancelled = cancelledAt !== null && cancelledAt >= row.created_at;
			resolveDeferredToolResult(
				this.deps.db,
				row.thread_id,
				row.call_id,
				cancelled
					? `Error: background execution ${row.execution_id} was stopped because the thread was cancelled (the daemon restarted before its cancellation was stored).`
					: `Error: background execution ${row.execution_id} was interrupted before it finished (the daemon restarted). Re-run the command if its result is still needed.`,
				true,
				this.deps.siteId,
				this.deps.eventBus,
				undefined,
				{
					owner: { executionId: row.execution_id },
					interrupted: true,
					...(cancelled ? { wake: false } : {}),
				},
			);
			if (!cancelled) this.deps.eventBus.emit("notify:enqueued", { thread_id: row.thread_id });
			reaped++;
		}
		return reaped;
	}

	/** Test/shutdown helper: resolves once every current run has delivered. */
	async whenIdle(): Promise<void> {
		while (this.jobs.size > 0 || this.retrying.size > 0) {
			await Promise.all([...[...this.jobs.values()].map((job) => job.done), ...this.retrying]);
		}
	}

	private async drive(job: Job, input: BackgroundToolStart): Promise<void> {
		// Yield once so start() returns the placeholder before any work runs.
		await Promise.resolve();
		let outcome: BackgroundToolOutcome;
		try {
			outcome = await input.run(job.controller.signal);
		} catch (error) {
			outcome = {
				content: `Error: ${error instanceof Error ? error.message : String(error)}`,
				exitCode: 1,
			};
		}
		if (job.settled) return; // cancelled — the cancellation already delivered
		let content = outcome.content;
		if (input.finalize) {
			try {
				content = await input.finalize(content, Date.now() - job.startedAt);
			} catch (error) {
				this.deps.logger?.warn("[background-tools] finalize failed; delivering raw output", {
					executionId: job.id,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
		content = capToolResultContent(content);
		await this.waitForPlaceholder(job);
		if (job.settled) return;
		job.settled = true;
		this.deliver(job, {
			content,
			isError: outcome.exitCode !== 0,
			...(outcome.metadata ? { metadata: outcome.metadata } : {}),
			options: {},
		});
	}

	private async waitForPlaceholder(job: Job): Promise<void> {
		const deadline = Date.now() + this.placeholderWaitMs;
		while (!job.settled && Date.now() < deadline) {
			if (this.placeholder(job)) return;
			await new Promise((resolve) => setTimeout(resolve, this.placeholderPollMs));
		}
		if (!job.settled) {
			this.deps.logger?.warn("[background-tools] placeholder never appeared; delivering anyway", {
				executionId: job.id,
				threadId: job.threadId,
				callId: job.callId,
			});
		}
	}

	private placeholder(job: Job): { id: string; delivered: boolean } | null {
		return findBackgroundPlaceholderDeliveryState(this.deps.db, job.threadId, job.callId, {
			executionId: job.id,
		});
	}

	/**
	 * Store the result and wake the thread. A failed write is retried with a doubling
	 * delay; after the last attempt an error result is stored instead, so the thread
	 * is not left waiting until a restart (#1047). The job stays listed until then.
	 * Each attempt stores whatever `job.pending` holds then, so a cancel during the
	 * retry changes what is stored and whether it wakes the thread (#1052).
	 */
	private deliver(job: Job, delivery: PendingDelivery): void {
		job.pending = delivery;
		const failure = this.tryDeliver(job);
		if (failure === null) {
			this.jobs.delete(job.id);
			return;
		}
		const retry = this.retryDelivery(job, failure).finally(() => {
			job.wakeRetry = null;
			this.jobs.delete(job.id);
			this.retrying.delete(retry);
		});
		this.retrying.add(retry);
	}

	/** Wait `ms`, or less when a cancel or shutdown ends the wait. */
	private retryDelay(job: Job, ms: number): Promise<void> {
		if (this.stopped) return Promise.resolve();
		return new Promise((resolve) => {
			const done = (): void => {
				clearTimeout(timer);
				if (job.wakeRetry === done) job.wakeRetry = null;
				resolve();
			};
			const timer = setTimeout(done, ms);
			job.wakeRetry = done;
		});
	}

	private async retryDelivery(job: Job, firstFailure: string): Promise<void> {
		let failure: string | null = firstFailure;
		let delay = this.deliveryRetryMs;
		for (let attempt = 2; attempt <= this.deliveryAttempts && failure !== null; attempt++) {
			await this.retryDelay(job, delay);
			delay *= 2;
			if (this.stopped) return;
			failure = this.tryDeliver(job);
		}
		if (failure === null || this.stopped || !job.pending) return;
		const what = job.cancelled ? "its cancellation" : "finished, but its result";
		job.pending = {
			content: `Error: background execution ${job.id} (${job.toolName}) ${what} could not be stored after ${this.deliveryAttempts} attempts: ${failure}`,
			isError: true,
			options: job.pending.options,
		};
		const fallback = this.tryDeliver(job);
		if (fallback !== null) {
			this.deps.logger?.error(
				"[background-tools] could not store a background result or its error; the placeholder is resolved at the next restart",
				{ executionId: job.id, threadId: job.threadId, error: fallback },
			);
		}
	}

	/** One attempt to store `job.pending`. Null when it is stored (or already was), else the error. */
	private tryDeliver(job: Job): string | null {
		const delivery = job.pending;
		if (!delivery) return null;
		try {
			if (this.placeholder(job)?.delivered) {
				job.stored = true;
				job.pending = null;
				return null;
			}
			resolveDeferredToolResult(
				this.deps.db,
				job.threadId,
				job.callId,
				delivery.content,
				delivery.isError,
				this.deps.siteId,
				this.deps.eventBus,
				delivery.metadata,
				{ owner: { executionId: job.id }, ...delivery.options },
			);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			this.deps.logger?.error("[background-tools] failed to deliver background result", {
				executionId: job.id,
				threadId: job.threadId,
				error: message,
			});
			return message;
		}
		// Stored: from here on a cancel has nothing to stop, also from a listener below.
		job.stored = true;
		job.pending = null;
		// resolveDeferredToolResult only enqueues the wake; re-drive an idle
		// thread the same way background aux delivery does (#220).
		if (delivery.options.wake !== false) {
			this.deps.eventBus.emit("notify:enqueued", { thread_id: job.threadId });
		}
		return null;
	}
}
