import type { Database } from "bun:sqlite";
import { findTaskById, updateRow } from "@bound/core";
import { isUncancellableTaskType } from "@bound/shared";

/**
 * How long a host that cancelled a task keeps restoring the cancel if a write
 * from the host running it overturns it (#1032). Such a write was stamped after
 * the cancel but made before that host saw it, so last-writer-wins keeps it.
 */
export const CANCEL_REASSERT_WINDOW_MS = 30 * 60 * 1000;

/**
 * How far a heartbeat refresh's version may trail the wall clock. A refresh is
 * stamped just past the stored version so an unseen cancel stays newer, but no
 * older than this, so it still overtakes a peer's unrelated edit (which carries
 * a stale `heartbeat_at`) well before eviction could act on it.
 */
export const HEARTBEAT_REFRESH_MAX_LAG_MS = 2 * 60 * 1000;

/** Why a task may not be cancelled, or null. Shared by every cancel path. */
export function cancelRefusal(task: { type: string }): string | null {
	return isUncancellableTaskType(task.type)
		? `Cannot cancel ${task.type} tasks (uncancellable by design)`
		: null;
}

type RunAborter = (taskId: string, reason: string) => boolean;

/** Per host (site id): the scheduler that can stop a run here, and cancels to keep. */
const aborters = new Map<string, RunAborter>();
const cancels = new Map<string, Map<string, number>>();

/** The scheduler on `siteId` registers how to stop one of its runs. */
export function registerTaskRunAborter(siteId: string, aborter: RunAborter): () => void {
	aborters.set(siteId, aborter);
	return () => {
		if (aborters.get(siteId) === aborter) aborters.delete(siteId);
	};
}

function writeCancel(db: Database, taskId: string, siteId: string, modifiedAt?: string): void {
	// One write ends the run's claim as well: a cancelled row holds no lease, so no
	// refresh, completion, failure or retry on the running host can match it.
	updateRow(
		db,
		"tasks",
		taskId,
		{
			status: "cancelled",
			next_run_at: null,
			claimed_by: null,
			claimed_at: null,
			lease_id: null,
		},
		siteId,
		modifiedAt ? { modifiedAt } : { supersede: true },
	);
}

/**
 * The version a restored cancel is stamped with. A run that overturned the
 * cancel with a heartbeat refresh keeps refreshing until the restore reaches
 * it, and each refresh may be stamped as late as its own wall clock less
 * {@link HEARTBEAT_REFRESH_MAX_LAG_MS}. Stamping the restore that far past the
 * refresh it overturns keeps it newer than the run's next refreshes for that
 * long, however far ahead the running host's clock is (#1044). A terminal write
 * is not repeated, so one millisecond past it is enough.
 */
function restoreStamp(task: { status: string; modified_at: string }): string | undefined {
	if (task.status !== "running") return undefined;
	const stored = Date.parse(task.modified_at);
	if (!Number.isFinite(stored)) return undefined;
	return new Date(Math.max(stored + HEARTBEAT_REFRESH_MAX_LAG_MS, Date.now())).toISOString();
}

export interface CancelOutcome {
	/** The task was claimed or running when it was cancelled. */
	wasRunning: boolean;
	/** Its run was on this host and has been told to stop. */
	stopped: boolean;
}

/**
 * Cancel a task and stop its run. A run on this host is aborted now; a run on
 * another host stops at that host's next heartbeat once the cancel reaches it.
 */
export function cancelTask(db: Database, taskId: string, siteId: string): CancelOutcome {
	const before = findTaskById(db, taskId);
	const refusal = before ? cancelRefusal(before) : null;
	if (refusal) throw new Error(refusal);
	const wasRunning = before?.status === "running" || before?.status === "claimed";
	writeCancel(db, taskId, siteId);
	let kept = cancels.get(siteId);
	if (!kept) {
		kept = new Map();
		cancels.set(siteId, kept);
	}
	kept.set(taskId, Date.now() + CANCEL_REASSERT_WINDOW_MS);
	const stopped = aborters.get(siteId)?.(taskId, `Task ${taskId} was cancelled`) ?? false;
	return { wasRunning, stopped };
}

/**
 * Restore cancels this host made that a later write from the running host
 * overturned. Returns how many were restored.
 */
export function reassertCancels(db: Database, siteId: string): number {
	const kept = cancels.get(siteId);
	if (!kept) return 0;
	let restored = 0;
	const now = Date.now();
	for (const [taskId, until] of kept) {
		const task = findTaskById(db, taskId);
		if (now > until || !task || task.deleted) {
			kept.delete(taskId);
			continue;
		}
		if (task.status === "cancelled") continue;
		writeCancel(db, taskId, siteId, restoreStamp(task));
		restored++;
	}
	if (kept.size === 0) cancels.delete(siteId);
	return restored;
}
