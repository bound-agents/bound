import type { Database } from "bun:sqlite";
import {
	findTaskById,
	forgetKeptCancel,
	getKeptCancels,
	keepCancel,
	updateRow,
	withTx,
} from "@bound/core";
import { isUncancellableTaskType } from "@bound/shared";
import { closeTaskFailureAdvisory } from "./task-failure-advisory";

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

/** Per host (site id): the scheduler that can stop a run here. Kept cancels live in `host_meta`. */
const aborters = new Map<string, RunAborter>();

/** The scheduler on `siteId` registers how to stop one of its runs. */
export function registerTaskRunAborter(siteId: string, aborter: RunAborter): () => void {
	aborters.set(siteId, aborter);
	return () => {
		if (aborters.get(siteId) === aborter) aborters.delete(siteId);
	};
}

function writeCancel(
	db: Database,
	taskId: string,
	siteId: string,
	deleteTask: boolean,
	modifiedAt?: string,
): void {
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
			...(deleteTask ? { deleted: 1 } : {}),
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

export interface CancelOptions {
	/** Soft-delete the task as well, and keep it deleted when restoring (#1048). */
	deleteTask?: boolean;
	/** Writes that commit with the cancel or not at all, such as deleting the binding (#1049). */
	along?: () => void;
	/**
	 * The caller is the task's own run on this host (a task detaching its own
	 * connector handle, #1053). If the task is still running here, the cancel is
	 * kept but not written, so the run finishes its turn; the next restore after
	 * the run ends applies it.
	 */
	afterRunHere?: boolean;
}

function runsHere(task: { status: string; claimed_by: string | null }, siteId: string): boolean {
	return (task.status === "running" || task.status === "claimed") && task.claimed_by === siteId;
}

/**
 * Cancel a task and stop its run. A run on this host is aborted now; a run on
 * another host stops at that host's next heartbeat once the cancel reaches it.
 * The cancel is recorded in `host_meta`, so the daemon on this host restores it
 * even when the cancel came from `boundctl` or before a restart (#1049).
 */
export function cancelTask(
	db: Database,
	taskId: string,
	siteId: string,
	options: CancelOptions = {},
): CancelOutcome {
	const before = findTaskById(db, taskId);
	const refusal = before ? cancelRefusal(before) : null;
	if (refusal) throw new Error(refusal);
	const wasRunning = before?.status === "running" || before?.status === "claimed";
	const deleteTask = options.deleteTask === true;
	if (options.afterRunHere && before && runsHere(before, siteId)) {
		withTx(db, () => {
			options.along?.();
			keepCancel(db, siteId, taskId, {
				until: Date.now() + CANCEL_REASSERT_WINDOW_MS,
				deleted: deleteTask,
				afterRun: true,
			});
		});
		return { wasRunning, stopped: false };
	}
	withTx(db, () => {
		options.along?.();
		writeCancel(db, taskId, siteId, deleteTask);
		keepCancel(db, siteId, taskId, {
			until: Date.now() + CANCEL_REASSERT_WINDOW_MS,
			deleted: deleteTask,
		});
	});
	closeFailureAdvisoryOnCancel(db, siteId, taskId, before);
	const stopped = aborters.get(siteId)?.(taskId, `Task ${taskId} was cancelled`) ?? false;
	return { wasRunning, stopped };
}

/** Whether this host holds a cancel deferred until the task's run here ends (#1053, #1055). */
export function hasDeferredCancel(db: Database, siteId: string, taskId: string): boolean {
	const task = findTaskById(db, taskId);
	if (!task || cancelRefusal(task)) return false;
	return getKeptCancels(db, siteId).get(taskId)?.afterRun === true;
}

/**
 * The row fields that cancel a task whose run here is ending, or null when it
 * holds no deferred cancel. The scheduler merges them into the run's own
 * completion or failure write, so the run end and the cancel are one row
 * version and no peer can see the re-armed row without the cancel (#1058).
 * After that write commits, call {@link settleDeferredCancel} in the same
 * transaction. Heartbeats and consolidation never get them (#1032).
 */
export function deferredCancelUpdates(
	db: Database,
	siteId: string,
	taskId: string,
): {
	status: "cancelled";
	next_run_at: null;
	claimed_by: null;
	claimed_at: null;
	lease_id: null;
	deleted?: number;
} | null {
	if (!hasDeferredCancel(db, siteId, taskId)) return null;
	const kept = getKeptCancels(db, siteId).get(taskId);
	return {
		status: "cancelled",
		next_run_at: null,
		claimed_by: null,
		claimed_at: null,
		lease_id: null,
		...(kept?.deleted ? { deleted: 1 } : {}),
	};
}

/** A deferred cancel was written with the run end: keep restoring it for the usual window. */
export function settleDeferredCancel(db: Database, siteId: string, taskId: string): void {
	const kept = getKeptCancels(db, siteId).get(taskId);
	if (!kept?.afterRun) return;
	keepCancel(db, siteId, taskId, {
		until: Date.now() + CANCEL_REASSERT_WINDOW_MS,
		deleted: kept.deleted,
	});
}

function writeDeferredCancel(
	db: Database,
	siteId: string,
	taskId: string,
	deleted: boolean,
	now: number,
): void {
	withTx(db, () => {
		writeCancel(db, taskId, siteId, deleted);
		keepCancel(db, siteId, taskId, { until: now + CANCEL_REASSERT_WINDOW_MS, deleted });
	});
	closeFailureAdvisoryOnCancel(db, siteId, taskId, findTaskById(db, taskId));
}

/** A cancelled task's failures need no attention (#1078). Runs after the cancel commits. */
function closeFailureAdvisoryOnCancel(
	db: Database,
	siteId: string,
	taskId: string,
	task: { consecutive_failures: number | null; alert_threshold: number | null } | null,
): void {
	closeTaskFailureAdvisory(db, siteId, taskId, {
		mayExist: (task?.consecutive_failures ?? 0) >= (task?.alert_threshold ?? 1) && task !== null,
		note: "The task was cancelled.",
	});
}

/**
 * Apply a deferred cancel now. The caller asserts that no run of the task is
 * live in this process: its run has just ended, or the task is about to start
 * one (#1055). A claim made after the run ended is cleared with the cancel.
 * Returns whether a deferred cancel was written.
 */
export function applyDeferredCancel(db: Database, siteId: string, taskId: string): boolean {
	const kept = getKeptCancels(db, siteId).get(taskId);
	if (!kept?.afterRun) return false;
	const task = findTaskById(db, taskId);
	if (!task || task.deleted || cancelRefusal(task)) return false;
	writeDeferredCancel(db, siteId, taskId, kept.deleted, Date.now());
	return true;
}

export interface ReassertOptions {
	/**
	 * Whether a run of the task is live in this process. Without it, a task
	 * claimed or running here is taken to be running. The scheduler passes its
	 * own runs, so a row left `running` by a daemon that stopped mid-run gets its
	 * deferred cancel on the first tick after a restart (#1055).
	 */
	runIsLive?: (taskId: string) => boolean;
}

/**
 * Restore cancels this host made that a later write from the running host
 * overturned. Returns how many were restored.
 */
export function reassertCancels(
	db: Database,
	siteId: string,
	options: ReassertOptions = {},
): number {
	let restored = 0;
	const now = Date.now();
	for (const [taskId, kept] of getKeptCancels(db, siteId)) {
		const task = findTaskById(db, taskId);
		if (kept.afterRun && task && !task.deleted) {
			// Heartbeats and consolidation never take a cancel; drop a stray record (#1032).
			if (cancelRefusal(task)) {
				forgetKeptCancel(db, siteId, taskId);
				continue;
			}
			// A deferred cancel waits, however long, for its run here to end, then
			// starts its restore window when it is first written.
			if (runsHere(task, siteId) && (options.runIsLive?.(taskId) ?? true)) continue;
			writeDeferredCancel(db, siteId, taskId, kept.deleted, now);
			restored++;
			continue;
		}
		if (now > kept.until || !task || (task.deleted && !kept.deleted)) {
			forgetKeptCancel(db, siteId, taskId);
			continue;
		}
		if (task.status === "cancelled" && (task.deleted || !kept.deleted)) continue;
		writeCancel(db, taskId, siteId, kept.deleted, restoreStamp(task));
		restored++;
	}
	return restored;
}
