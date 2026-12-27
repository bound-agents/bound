import type { Database } from "bun:sqlite";
import type { TypedEventEmitter } from "@bound/shared";

/** Runs live in this process, per database and thread. */
const liveRuns = new WeakMap<Database, Map<string, Set<ThreadRun>>>();

/** One run's part in the status its thread shows. */
export interface ThreadRun {
	/** Show the thread as running. */
	thinking(): void;
	/** The run is over. Reports idle if it was the thread's last live run. Safe to repeat. */
	end(): void;
}

/** Whether any run is live on `threadId` in this process. */
export function hasLiveThreadRun(db: Database, threadId: string): boolean {
	return liveRuns.get(db)?.has(threadId) === true;
}

/**
 * Register a run on `threadId` (#981). An ordinary turn, a platform intake turn
 * or a background aux run can be live together with a scheduled run, because the
 * scheduler does not take the ThreadExecutor lock. Every run that reports
 * `status:forward` does it through this, so only the last one to end reports idle.
 */
export function startThreadRun(
	db: Database,
	eventBus: TypedEventEmitter,
	threadId: string,
): ThreadRun {
	const threads = liveRuns.get(db) ?? new Map<string, Set<ThreadRun>>();
	liveRuns.set(db, threads);
	const runs = threads.get(threadId) ?? new Set<ThreadRun>();
	threads.set(threadId, runs);
	const report = (status: "thinking" | "idle") =>
		eventBus.emit("status:forward", { thread_id: threadId, status, tokens: 0, detail: null });
	const run: ThreadRun = {
		thinking: () => {
			if (runs.has(run)) report("thinking");
		},
		end: () => {
			if (!runs.delete(run) || runs.size > 0) return;
			threads.delete(threadId);
			report("idle");
		},
	};
	runs.add(run);
	return run;
}
