/**
 * Worker pool for the `query` tool (#713). `bun:sqlite` is synchronous, so a
 * slow statement on the daemon's main thread blocks the whole event loop:
 * inference streams stop being read and every other thread on the host
 * stalls. The pool runs each statement on a Bun `Worker` instead and enforces
 * a wall-clock budget per statement.
 *
 * Cancellation is `worker.terminate()` plus a fresh worker in the slot:
 * `bun:sqlite` binds neither `sqlite3_interrupt` nor
 * `sqlite3_progress_handler`. Terminate stops the worker at its next return
 * to JavaScript, so a statement that streams rows stops at once, but a
 * statement still inside one native `sqlite3_step` (an aggregate over a full
 * scan) keeps its thread until that step returns. Those draining workers are
 * counted, and the pool refuses new statements while `maxDraining` of them
 * are still unwinding, which bounds the CPU and WAL snapshots that cancelled
 * statements can hold.
 */
import { availableParallelism } from "node:os";
import type { QueryJobMessage, QueryOutcome, QueryReplyMessage, QuerySource } from "./query-sql";

/** Default wall-clock budget per statement. */
export const QUERY_BUDGET_MS = 30_000;

/**
 * The worker entry's path relative to the repository root. `scripts/build.ts`
 * passes it as an extra entrypoint with `root` at the repository root, so a
 * compiled binary resolves `./<this path>` from its embedded filesystem.
 */
export const QUERY_WORKER_ENTRY = "packages/agent/src/tools/query-worker.ts";

/** True inside a `bun build --compile` binary. */
function isCompiledRuntime(main: string = Bun.main): boolean {
	return main.startsWith("/$bunfs/") || /^[A-Za-z]:[\\/]~BUN[\\/]/.test(main);
}

/** What `new Worker()` loads: the bundled entry in a binary, the source file otherwise. */
export function queryWorkerSpecifier(main: string = Bun.main): string {
	return isCompiledRuntime(main)
		? `./${QUERY_WORKER_ENTRY}`
		: new URL("./query-worker.ts", import.meta.url).href;
}

function defaultPoolSize(): number {
	return Math.min(4, Math.max(2, Math.floor(availableParallelism() / 2)));
}

export interface QueryWorkerPoolOptions {
	/** Workers kept for statements (default: half the cores, clamped to 2–4). */
	size?: number;
	/** Wall-clock budget per statement, in ms (default `QUERY_BUDGET_MS`). */
	budgetMs?: number;
	/** Cancelled workers allowed to unwind at once before new statements are refused. */
	maxDraining?: number;
	/** Called when a worker is terminated over budget or crashes. */
	onReplace?: (reason: "budget" | "crash", detail: string) => void;
	/** Override the worker entry (tests, probes). */
	workerSpecifier?: string;
}

interface Job {
	source: QuerySource;
	sql: string;
	resolve: (outcome: QueryOutcome) => void;
}

interface Slot {
	worker: Worker;
	job?: { id: number; job: Job; timer: ReturnType<typeof setTimeout> };
}

export interface QueryWorkerPoolStats {
	size: number;
	busy: number;
	queued: number;
	draining: number;
	replaced: number;
}

function formatSeconds(ms: number): string {
	return ms % 1000 === 0 ? `${ms / 1000}s` : `${ms}ms`;
}

export class QueryWorkerPool {
	readonly size: number;
	readonly budgetMs: number;
	private readonly maxDraining: number;
	private readonly specifier: string;
	private readonly onReplace?: QueryWorkerPoolOptions["onReplace"];
	private readonly slots: Array<Slot | undefined>;
	private readonly queue: Job[] = [];
	private nextId = 1;
	private draining = 0;
	private replaced = 0;
	private closed = false;

	constructor(options: QueryWorkerPoolOptions = {}) {
		this.size = Math.max(1, options.size ?? defaultPoolSize());
		this.budgetMs = Math.max(1, options.budgetMs ?? QUERY_BUDGET_MS);
		this.maxDraining = Math.max(1, options.maxDraining ?? this.size);
		this.specifier = options.workerSpecifier ?? queryWorkerSpecifier();
		this.onReplace = options.onReplace;
		this.slots = new Array(this.size).fill(undefined);
	}

	stats(): QueryWorkerPoolStats {
		return {
			size: this.size,
			busy: this.slots.filter((s) => s?.job).length,
			queued: this.queue.length,
			draining: this.draining,
			replaced: this.replaced,
		};
	}

	/** Run one prechecked statement; resolves with TSV or an `Error: ...` line, never rejects. */
	run(source: QuerySource, sql: string): Promise<QueryOutcome> {
		if (this.closed) return Promise.resolve({ content: "Error: query worker pool is shut down" });
		if (this.draining >= this.maxDraining) {
			return Promise.resolve({
				content: `Error: ${this.draining} cancelled over-budget queries are still unwinding on this host; retry shortly with a narrower query (the budget is ${formatSeconds(this.budgetMs)} per statement)`,
			});
		}
		return new Promise((resolve) => {
			this.queue.push({ source, sql, resolve });
			this.pump();
		});
	}

	/** Terminate every worker. Pending statements resolve with an error. */
	close(): void {
		this.closed = true;
		for (const job of this.queue.splice(0)) {
			job.resolve({ content: "Error: query worker pool is shut down" });
		}
		for (let i = 0; i < this.slots.length; i++) {
			const slot = this.slots[i];
			if (!slot) continue;
			if (slot.job) {
				clearTimeout(slot.job.timer);
				slot.job.job.resolve({ content: "Error: query worker pool is shut down" });
			}
			slot.worker.terminate();
			this.slots[i] = undefined;
		}
	}

	private pump(): void {
		for (let i = 0; i < this.slots.length && this.queue.length > 0; i++) {
			if (this.slots[i]?.job) continue;
			const job = this.queue.shift();
			if (job) this.dispatch(i, job);
		}
	}

	private spawn(index: number): Slot {
		const worker = new Worker(this.specifier);
		// The pool must never keep a finished process alive. Bun's Worker has
		// unref(); the DOM Worker type in scope does not declare it.
		(worker as unknown as { unref(): void }).unref();
		const slot: Slot = { worker };
		worker.onmessage = (event: MessageEvent<QueryReplyMessage>) => {
			const current = slot.job;
			if (this.slots[index] !== slot || !current || event.data.id !== current.id) return;
			clearTimeout(current.timer);
			slot.job = undefined;
			const { id: _id, ...outcome } = event.data;
			current.job.resolve(outcome);
			this.pump();
		};
		worker.onerror = (event: ErrorEvent) => {
			if (this.slots[index] !== slot) return;
			const detail = event.message || "worker error";
			event.preventDefault?.();
			this.replace(
				index,
				slot,
				"crash",
				detail,
				`Error: Query error: query worker failed: ${detail}`,
			);
		};
		this.slots[index] = slot;
		return slot;
	}

	private dispatch(index: number, job: Job): void {
		const slot = this.slots[index] ?? this.spawn(index);
		const id = this.nextId++;
		const timer = setTimeout(() => {
			if (slot.job?.id !== id) return;
			this.replace(
				index,
				slot,
				"budget",
				`over the ${formatSeconds(this.budgetMs)} budget`,
				`Error: query cancelled after exceeding the ${formatSeconds(this.budgetMs)} wall-clock budget. Narrow it: filter on indexed columns, add a LIMIT, avoid LIKE/instr/json_each scans over all of messages.content, and bound time ranges.`,
			);
		}, this.budgetMs);
		slot.job = { id, job, timer };
		const message: QueryJobMessage = { id, source: job.source, sql: job.sql };
		slot.worker.postMessage(message);
	}

	/** Fail the slot's statement, terminate its worker, and free the slot for a fresh one. */
	private replace(
		index: number,
		slot: Slot,
		reason: "budget" | "crash",
		detail: string,
		error: string,
	): void {
		const current = slot.job;
		slot.job = undefined;
		if (current) clearTimeout(current.timer);
		this.slots[index] = undefined;
		this.replaced++;
		this.draining++;
		let settled = false;
		const drained = () => {
			if (settled) return;
			settled = true;
			this.draining--;
		};
		slot.worker.addEventListener("close", drained);
		slot.worker.onmessage = null;
		slot.worker.onerror = null;
		slot.worker.terminate();
		this.onReplace?.(reason, detail);
		current?.job.resolve({ content: error });
		this.pump();
	}
}

let shared: QueryWorkerPool | undefined;

/** The process-wide pool every `query` tool instance shares. */
export function getSharedQueryWorkerPool(): QueryWorkerPool {
	shared ??= new QueryWorkerPool();
	return shared;
}
