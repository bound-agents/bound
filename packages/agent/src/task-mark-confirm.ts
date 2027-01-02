import type { Database } from "bun:sqlite";
import { isKeyedTaskMergeOn } from "@bound/core";
import { getConfirmedSyncWatermark } from "@bound/sync";

/** What a task run's mark names (R-ET174, R-ET175). */
export interface TaskMark {
	taskId: string;
	wakeId: string;
	leaseId: string;
}

/** Whether a stored copy of the task carries the mark: the wake, the lease, still running. */
export function taskCopyCarriesMark(
	row: { status?: unknown; lease_id?: unknown; deleted?: unknown; external_wake?: unknown } | null,
	mark: TaskMark,
): boolean {
	if (!row || row.status !== "running" || row.lease_id !== mark.leaseId) return false;
	if (Number(row.deleted ?? 0) !== 0 || typeof row.external_wake !== "string") return false;
	try {
		const parsed = JSON.parse(row.external_wake) as { wakeId?: unknown };
		return parsed.wakeId === mark.wakeId;
	} catch {
		return false;
	}
}

function readTask(db: Database, id: string) {
	return db
		.query("SELECT status, lease_id, deleted, external_wake FROM tasks WHERE id = ?")
		.get(id) as Record<string, unknown> | null;
}

/** What a pull of one task row reports: rows not applied, and the hub's copy as it was sent. */
export interface TaskRowPullResult {
	failed: number;
	/** The row the hub sent for the task, before any merge here; null when it sent none. */
	hubRow: Record<string, unknown> | null;
}

/**
 * #1085 R-ET175, R-ET201, R-ET207: confirms a task mark against the hub's stored copy.
 *
 * - No hub (this host is the hub, or the only host): this host's committed copy counts.
 * - A spoke: keyed task merging must be on. Waits until the hub has acknowledged the
 *   change-log entry that wrote the mark, then pulls the hub's stored copy of the row.
 *   The mark is confirmed only when the pull applied every row and the copy the hub sent,
 *   read before it is merged here, carries the mark: a hub copy older than the local one
 *   (the mark's push parked or quarantined there) never confirms it, even though the
 *   merge keeps the local mark. Without a pull, a release, or no ack within `timeoutMs`,
 *   the mark is not confirmed: no wake is sent (R-ET207).
 */
export function createTaskMarkConfirm(options: {
	db: Database;
	siteId: string;
	/** Null when this host is the hub or the only host. */
	hubSiteId: string | null;
	/** Pulls the hub's stored copy of one task row, applies it here and reports it. */
	pullTaskRow?: (taskId: string) => Promise<TaskRowPullResult>;
	timeoutMs?: number;
	pollMs?: number;
}): (mark: TaskMark, signal?: AbortSignal) => Promise<boolean> {
	const { db, siteId, hubSiteId } = options;
	const timeoutMs = options.timeoutMs ?? 30_000;
	const pollMs = options.pollMs ?? 250;
	return async (mark, signal) => {
		if (hubSiteId === null) return taskCopyCarriesMark(readTask(db, mark.taskId), mark);
		if (!options.pullTaskRow || !isKeyedTaskMergeOn(db)) return false;
		const written = db
			.query(
				"SELECT hlc FROM change_log WHERE table_name = 'tasks' AND row_id = ? AND site_id = ? ORDER BY hlc DESC LIMIT 1",
			)
			.get(mark.taskId, siteId) as { hlc: string } | null;
		if (!written) return false;
		const until = Date.now() + timeoutMs;
		while (getConfirmedSyncWatermark(db, hubSiteId) < written.hlc) {
			if (signal?.aborted || Date.now() >= until) return false;
			await abortableSleep(Math.min(pollMs, Math.max(0, until - Date.now())), signal);
		}
		if (signal?.aborted) return false;
		let pulled: TaskRowPullResult;
		try {
			pulled = await options.pullTaskRow(mark.taskId);
		} catch {
			return false;
		}
		if (pulled.failed !== 0 || !taskCopyCarriesMark(pulled.hubRow, mark)) return false;
		return taskCopyCarriesMark(readTask(db, mark.taskId), mark);
	};
}

/** Sleeps `ms`, or until `signal` fires. */
function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		if (signal?.aborted) return resolve();
		const done = () => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", done);
			resolve();
		};
		const timer = setTimeout(done, ms);
		signal?.addEventListener("abort", done, { once: true });
	});
}
