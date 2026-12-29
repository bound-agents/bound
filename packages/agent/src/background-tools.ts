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
	listUnresolvedBackgroundToolPlaceholders,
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

interface Job extends BackgroundToolExecution {
	controller: AbortController;
	settled: boolean;
	done: Promise<void>;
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

	constructor(private readonly deps: BackgroundToolManagerDeps) {
		this.placeholderWaitMs = deps.placeholderWaitMs ?? DEFAULT_PLACEHOLDER_WAIT_MS;
		this.placeholderPollMs = deps.placeholderPollMs ?? DEFAULT_PLACEHOLDER_POLL_MS;
		this.deliveryAttempts = Math.max(1, deps.deliveryAttempts ?? DEFAULT_DELIVERY_ATTEMPTS);
		this.deliveryRetryMs = deps.deliveryRetryMs ?? DEFAULT_DELIVERY_RETRY_MS;
	}

	/**
	 * Cancel a thread's background executions when the operator cancels the
	 * thread (`agent:cancel`). Idempotent; returns a detach function.
	 */
	attachThreadCancellation(): () => void {
		if (this.detachCancel) return this.detachCancel;
		const onCancel = (event: { thread_id: string }): void => {
			this.cancelThread(event.thread_id, "thread cancelled");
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

	/** Active executions, optionally scoped to one thread. */
	list(threadId?: string): BackgroundToolExecution[] {
		const out: BackgroundToolExecution[] = [];
		for (const job of this.jobs.values()) {
			if (threadId !== undefined && job.threadId !== threadId) continue;
			const { id, threadId: tid, callId, toolName, startedAt } = job;
			out.push({ id, threadId: tid, callId, toolName, startedAt });
		}
		return out;
	}

	/**
	 * Abort an in-flight execution and deliver a cancellation error to its
	 * thread immediately (a run that ignores its signal can't hold delivery).
	 * Returns false when the id is unknown or already finished. `wake: false`
	 * stores the result without resuming the thread.
	 */
	cancel(
		executionId: string,
		reason = "cancelled",
		options: { wake?: boolean; interrupted?: boolean } = {},
	): boolean {
		const job = this.jobs.get(executionId);
		if (!job || job.settled) return false;
		job.settled = true;
		job.controller.abort(new Error(reason));
		this.deliver(
			job,
			`Error: background execution ${job.id} (${job.toolName}) ${reason}`,
			true,
			undefined,
			options,
		);
		return true;
	}

	/**
	 * Cancel every in-flight execution on a thread the user cancelled; returns
	 * how many. The thread must stay stopped, so nothing wakes it (#947).
	 */
	cancelThread(threadId: string, reason = "thread cancelled"): number {
		let count = 0;
		for (const job of [...this.jobs.values()]) {
			if (job.threadId === threadId && this.cancel(job.id, reason, { wake: false })) count++;
		}
		return count;
	}

	/**
	 * Abort everything (daemon shutdown) and deliver cancellation errors. Like an
	 * orphan's, such an error does not run an aux that already reported (#950).
	 */
	shutdown(reason = "interrupted: daemon shutting down"): void {
		this.detachCancel?.();
		for (const job of [...this.jobs.values()]) this.cancel(job.id, reason, { interrupted: true });
		// A delivery still retrying is left to the boot reap, which resolves its placeholder.
		this.stopped = true;
	}

	/**
	 * Resolve this host's placeholders whose execution is not live in this
	 * process (left behind by a crash or restart). Returns how many.
	 */
	reapOrphans(): number {
		const live = new Set(this.jobs.keys());
		let reaped = 0;
		for (const row of listUnresolvedBackgroundToolPlaceholders(this.deps.db, this.deps.siteId)) {
			if (live.has(row.execution_id)) continue;
			resolveDeferredToolResult(
				this.deps.db,
				row.thread_id,
				row.call_id,
				`Error: background execution ${row.execution_id} was interrupted before it finished (the daemon restarted). Re-run the command if its result is still needed.`,
				true,
				this.deps.siteId,
				this.deps.eventBus,
				undefined,
				{ owner: { executionId: row.execution_id }, interrupted: true },
			);
			this.deps.eventBus.emit("notify:enqueued", { thread_id: row.thread_id });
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
		this.deliver(job, content, outcome.exitCode !== 0, outcome.metadata);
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
	 */
	private deliver(
		job: Job,
		content: string,
		isError: boolean,
		metadata?: Record<string, unknown>,
		options: { wake?: boolean; interrupted?: boolean } = {},
	): void {
		const failure = this.tryDeliver(job, content, isError, metadata, options);
		if (failure === null) {
			this.jobs.delete(job.id);
			return;
		}
		const retry = this.retryDelivery(job, content, isError, metadata, options, failure).finally(
			() => {
				this.jobs.delete(job.id);
				this.retrying.delete(retry);
			},
		);
		this.retrying.add(retry);
	}

	private async retryDelivery(
		job: Job,
		content: string,
		isError: boolean,
		metadata: Record<string, unknown> | undefined,
		options: { wake?: boolean; interrupted?: boolean },
		firstFailure: string,
	): Promise<void> {
		let failure: string | null = firstFailure;
		let delay = this.deliveryRetryMs;
		for (let attempt = 2; attempt <= this.deliveryAttempts && failure !== null; attempt++) {
			await new Promise((resolve) => setTimeout(resolve, delay));
			delay *= 2;
			if (this.stopped) return;
			failure = this.tryDeliver(job, content, isError, metadata, options);
		}
		if (failure === null) return;
		if (this.stopped) return;
		const fallback = this.tryDeliver(
			job,
			`Error: background execution ${job.id} (${job.toolName}) finished, but its result could not be stored after ${this.deliveryAttempts} attempts: ${failure}`,
			true,
			undefined,
			options,
		);
		if (fallback !== null) {
			this.deps.logger?.error(
				"[background-tools] could not store a background result or its error; the placeholder is resolved at the next restart",
				{ executionId: job.id, threadId: job.threadId, error: fallback },
			);
		}
	}

	/** One delivery attempt. Null when the result is stored (or already was), else the error. */
	private tryDeliver(
		job: Job,
		content: string,
		isError: boolean,
		metadata: Record<string, unknown> | undefined,
		options: { wake?: boolean; interrupted?: boolean },
	): string | null {
		try {
			if (this.placeholder(job)?.delivered) return null;
			resolveDeferredToolResult(
				this.deps.db,
				job.threadId,
				job.callId,
				content,
				isError,
				this.deps.siteId,
				this.deps.eventBus,
				metadata,
				{ owner: { executionId: job.id }, ...options },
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
		// resolveDeferredToolResult only enqueues the wake; re-drive an idle
		// thread the same way background aux delivery does (#220).
		if (options.wake !== false) {
			this.deps.eventBus.emit("notify:enqueued", { thread_id: job.threadId });
		}
		return null;
	}
}
