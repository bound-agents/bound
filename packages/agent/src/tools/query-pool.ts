/**
 * Process pool for the `query` tool (#713, #826). `bun:sqlite` is
 * synchronous, so a slow statement on the daemon's main thread blocks the
 * whole event loop: inference streams stop being read and every other thread
 * on the host stalls. The pool runs each statement in a child process
 * (`query-worker.ts`) and enforces a wall-clock budget per statement.
 *
 * Cancellation is SIGKILL plus a fresh process in the slot. `bun:sqlite`
 * binds neither `sqlite3_interrupt` nor `sqlite3_progress_handler`, and a Bun
 * `Worker` only stops at its next return to JavaScript, so a thread-based
 * pool could not stop a statement still inside one native `sqlite3_step` (an
 * aggregate over a full scan). Killing the process stops it there too: the OS
 * frees its CPU and closes its file descriptors, which drops the WAL read
 * lock, so the writer can checkpoint again. Draining processes are counted,
 * and the pool refuses new statements while `maxDraining` of them have not
 * yet been reaped.
 */
import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";
import type { Subprocess } from "bun";
import type {
	ConversationScope,
	QueryJobMessage,
	QueryOutcome,
	QueryReplyMessage,
	QuerySource,
} from "./query-sql";
import { QUERY_WORKER_ENV } from "./query-worker";

/** Default wall-clock budget per statement. */
const QUERY_BUDGET_MS = 30_000;

/** True inside a `bun build --compile` binary. */
function isCompiledRuntime(main: string = Bun.main): boolean {
	return main.startsWith("/$bunfs/") || /^[A-Za-z]:[\\/]~BUN[\\/]/.test(main);
}

/** How to start one query worker process. */
export interface QueryWorkerCommand {
	cmd: string[];
	env: Record<string, string | undefined>;
}

/**
 * A compiled binary re-runs itself with `QUERY_WORKER_ENV=1`, which its entry
 * point turns into a worker before loading anything else; from source, Bun
 * runs `query-worker.ts` directly.
 */
export function queryWorkerCommand(
	main: string = Bun.main,
	execPath: string = process.execPath,
	env: Record<string, string | undefined> = process.env,
): QueryWorkerCommand {
	const workerEnv = { ...env, [QUERY_WORKER_ENV]: "1" };
	return isCompiledRuntime(main)
		? { cmd: [execPath], env: workerEnv }
		: {
				cmd: [execPath, fileURLToPath(new URL("./query-worker.ts", import.meta.url))],
				env: workerEnv,
			};
}

function defaultPoolSize(): number {
	return Math.min(4, Math.max(2, Math.floor(availableParallelism() / 2)));
}

export interface QueryWorkerPoolOptions {
	/** Processes kept for statements (default: half the cores, clamped to 2–4). */
	size?: number;
	/** Wall-clock budget per statement, in ms (default `QUERY_BUDGET_MS`). */
	budgetMs?: number;
	/** Killed processes allowed to await reaping at once before new statements are refused. */
	maxDraining?: number;
	/** Called when a process is killed over budget or exits unexpectedly. */
	onReplace?: (reason: "budget" | "crash", detail: string) => void;
	/** Override how a worker process starts (tests, probes). */
	workerCommand?: QueryWorkerCommand;
}

interface Job {
	source: QuerySource;
	sql: string;
	scope?: ConversationScope;
	resolve: (outcome: QueryOutcome) => void;
}

interface Slot {
	proc: Subprocess;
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

const SHUT_DOWN = "Error: query worker pool is shut down";

export class QueryWorkerPool {
	readonly size: number;
	readonly budgetMs: number;
	private readonly maxDraining: number;
	private readonly command: QueryWorkerCommand;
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
		this.command = options.workerCommand ?? queryWorkerCommand();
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

	/**
	 * Run one prechecked statement; resolves with TSV or an `Error: ...` line,
	 * never rejects. A `scope` limits conversation tables to those users (#843).
	 */
	run(source: QuerySource, sql: string, scope?: ConversationScope): Promise<QueryOutcome> {
		if (this.closed) return Promise.resolve({ content: SHUT_DOWN });
		if (this.draining >= this.maxDraining) {
			return Promise.resolve({
				content: `Error: ${this.draining} cancelled over-budget queries are still unwinding on this host; retry shortly with a narrower query (the budget is ${formatSeconds(this.budgetMs)} per statement)`,
			});
		}
		return new Promise((resolve) => {
			this.queue.push({ source, sql, ...(scope && { scope }), resolve });
			this.pump();
		});
	}

	/** Kill every worker process. Pending statements resolve with an error. */
	close(): void {
		this.closed = true;
		for (const job of this.queue.splice(0)) job.resolve({ content: SHUT_DOWN });
		for (let i = 0; i < this.slots.length; i++) {
			const slot = this.slots[i];
			if (!slot) continue;
			this.slots[i] = undefined;
			if (slot.job) {
				clearTimeout(slot.job.timer);
				slot.job.job.resolve({ content: SHUT_DOWN });
			}
			slot.proc.kill("SIGKILL");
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
		const slot = {} as Slot;
		slot.proc = Bun.spawn({
			cmd: this.command.cmd,
			env: this.command.env,
			stdin: "ignore",
			stdout: "ignore",
			stderr: "inherit",
			serialization: "advanced",
			ipc: (message: QueryReplyMessage) => {
				const current = slot.job;
				if (this.slots[index] !== slot || !current || message.id !== current.id) return;
				clearTimeout(current.timer);
				slot.job = undefined;
				const { id: _id, ...outcome } = message;
				current.job.resolve(outcome);
				this.pump();
			},
		});
		// The pool must never keep a finished daemon alive.
		slot.proc.unref();
		void slot.proc.exited.then((code) => {
			if (this.slots[index] !== slot) return;
			const detail = slot.proc.signalCode
				? `exited on ${slot.proc.signalCode}`
				: `exited with code ${code}`;
			this.replace(index, slot, "crash", detail, `Error: Query error: query worker ${detail}`);
		});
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
		const message: QueryJobMessage = {
			id,
			source: job.source,
			sql: job.sql,
			...(job.scope && { scope: job.scope }),
		};
		slot.proc.send(message);
	}

	/** Fail the slot's statement, kill its process, and free the slot for a fresh one. */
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
		slot.proc.kill("SIGKILL");
		void slot.proc.exited.then(() => {
			this.draining--;
		});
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
