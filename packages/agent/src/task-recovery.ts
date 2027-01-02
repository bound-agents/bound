import type { Database } from "bun:sqlite";
import {
	discardUnfinishedTaskFires,
	findFinishedTaskRunAt,
	findMessageById,
	hasConsumedDurableWork,
	listDuePendingTasks,
	listTasksHeldBySite,
	releaseProcessingIntakeDurableWork,
	reopenConsumedIntakeDurableWork,
	updateRow,
	withTx,
} from "@bound/core";
import type { Logger, Task } from "@bound/shared";
import { formatError } from "@bound/shared";
import { parseTaskExternalWakeMark } from "./external-wake-eviction";
import {
	DEFERRED_MAX_RETRIES,
	getCronNextRunAt,
	getHeartbeatNextRunAt,
	isConnectivityFailure,
	MAX_EVENT_TASK_FAILURE_BACKOFFS,
	taskFireIdempotencyKey,
} from "./scheduler";
import { closeTaskFailureAdvisory, raiseTaskFailureAdvisory } from "./task-failure-advisory";
import { computeFiringKey, deriveFiringWakeupIds } from "./task-resolution";
import { RESTART_ERROR } from "./task-wakeup";

/** Time for sync to deliver a peer's takeover before this host retries. */
const RESTART_RETRY_DELAY_MS = 60_000;
/** Covers the gap between a claim's logged `modified_at` and the columns stored here. */
const CLAIM_VERSION_MARGIN_MS = 1000;

/**
 * Version for a recovery write: just after this host's last claim or heartbeat,
 * not the current time. A peer evicts only minutes after that, so its takeover
 * during the downtime stays newer and wins last-writer-wins.
 */
function recoveryVersion(task: Task): string {
	const last = Math.max(
		...[task.modified_at, task.claimed_at, task.heartbeat_at].map((value) =>
			value ? Date.parse(value) || 0 : 0,
		),
	);
	return new Date(last + CLAIM_VERSION_MARGIN_MS).toISOString();
}

function nextRecurringRun(task: Task, logger: Logger): string | null {
	return (
		getCronNextRunAt(task, logger, "restart recovery") ??
		getHeartbeatNextRunAt(task, new Date(), logger)
	);
}

function finishedRunUpdates(task: Task, finishedAt: string, logger: Logger): Partial<Task> {
	return {
		status: task.type === "deferred" ? "completed" : "pending",
		result: "completed before a host restart; outcome recorded by restart recovery",
		error: "",
		run_count: (task.run_count ?? 0) + 1,
		last_run_at: finishedAt,
		consecutive_failures: 0,
		next_run_at: nextRecurringRun(task, logger),
	};
}

function interruptedRunUpdates(
	db: Database,
	siteId: string,
	task: Task,
	startedAt: string | null,
	logger: Logger,
): Partial<Task> {
	const failures = (task.consecutive_failures ?? 0) + 1;
	const retryAt = new Date(Date.now() + RESTART_RETRY_DELAY_MS).toISOString();
	const updates: Partial<Task> = {
		status: "pending",
		error: RESTART_ERROR,
		consecutive_failures: failures,
	};
	if (task.type === "deferred") {
		return failures > DEFERRED_MAX_RETRIES
			? { ...updates, status: "failed", next_run_at: null }
			: { ...updates, next_run_at: retryAt };
	}
	if (task.type === "event") {
		// The run already consumed its deliveries. Reopen them even at the retry
		// limit: the next event then carries them, and none is lost (#943).
		if (task.thread_id && startedAt) {
			reopenConsumedIntakeDurableWork(db, siteId, task.thread_id, startedAt);
		}
		return { ...updates, next_run_at: null };
	}
	return { ...updates, next_run_at: nextRecurringRun(task, logger) };
}

/**
 * A firing this host consumed without evidence that it ran here: a peer may
 * have held the task, which is no interruption (#943). It still needs a new
 * instant, because the consumed row blocks enqueueing this one again.
 */
function spentInstantUpdates(task: Task, logger: Logger): Partial<Task> {
	if (task.type === "deferred") {
		return { next_run_at: new Date(Date.now() + RESTART_RETRY_DELAY_MS).toISOString() };
	}
	return { next_run_at: task.type === "event" ? null : nextRecurringRun(task, logger) };
}

/** Why the operator should hear about a recovered task, if at all (#943). */
function recoveryAlert(task: Task, updates: Partial<Task>): string | null {
	if (updates.status === "failed") return null;
	const failures = updates.consecutive_failures;
	if (failures === undefined || failures === (task.consecutive_failures ?? 0)) return null;
	if (task.type === "event" && failures === MAX_EVENT_TASK_FAILURE_BACKOFFS) {
		return `Event task ${task.id} was ${RESTART_ERROR} ${failures} times in a row and will not retry by itself. Its deliveries are kept and run with the next event.`;
	}
	if (task.type !== "deferred" && failures === task.alert_threshold) {
		return `Task ${task.id} was ${RESTART_ERROR} ${failures} times in a row.`;
	}
	return null;
}

/**
 * #1085 R-ET178, R-ET184: the task's mark names a wake this host sent whose outcome no run
 * has taken. The wake may still run on the route host, so the task stays `running` and the
 * eviction pass asks that host before anything runs it again.
 */
function holdsUntakenExternalWake(db: Database, task: Task): boolean {
	// Only a task whose run started may have sent the wake; a `claimed` row is recovered.
	if (task.status !== "running") return false;
	const mark = parseTaskExternalWakeMark(task.external_wake);
	if (!mark) return false;
	// Raw read justification: one host-local, unsynced send record, by primary key.
	const send = db
		.query<{ outcome_taken_at: string | null }, [string]>(
			"SELECT outcome_taken_at FROM external_wake_sends WHERE wake_id = ?",
		)
		.get(mark.wakeId);
	return send !== null && (send.outcome_taken_at === null || send.outcome_taken_at === "");
}

/**
 * Recover this host's tasks after its previous process ended (#940). Runs at
 * boot, before the scheduler, so nothing here can still be running locally.
 *
 * A `task_fire` row is consumed as soon as its run starts, and the run's wakeup
 * message id derives from the same scheduled instant. Returning a task to
 * `pending` at that instant therefore never runs it again: the consumed row
 * blocks the enqueue, and once that is pruned the existing wakeup closes the
 * task as already dispatched. An interrupted run gets a new instant instead.
 *
 * Event tasks get no instant. One would let the rendezvous pick a peer, which
 * lacks this host's deliveries; the scheduler delivers those itself once its
 * startup hold ends (#948).
 */
export function recoverInterruptedTasks(db: Database, siteId: string, logger: Logger): number {
	// The scheduler enqueues these again from the live task rows.
	discardUnfinishedTaskFires(db, siteId);
	releaseProcessingIntakeDurableWork(db, siteId);

	const candidates: Array<{ task: Task; startedAt: string | null; spent?: boolean }> = [];
	for (const task of listTasksHeldBySite(db, siteId)) {
		if (holdsUntakenExternalWake(db, task)) {
			logger.info("[recovery] Task left running: its external wake's outcome is untaken", {
				taskId: task.id,
			});
			continue;
		}
		candidates.push({ task, startedAt: task.claimed_at });
	}
	// Tasks an earlier build returned to `pending` at an instant already spent here.
	for (const task of listDuePendingTasks(db, new Date().toISOString())) {
		const firingKey = computeFiringKey(task.id, task.next_run_at);
		if (!firingKey || !task.next_run_at) continue;
		const wakeup = findMessageById(db, deriveFiringWakeupIds(firingKey).wakeupMessageId);
		const ranHere = wakeup?.host_origin === siteId;
		const key = taskFireIdempotencyKey({ task_id: task.id, scheduled_at: task.next_run_at });
		if (ranHere || hasConsumedDurableWork(db, siteId, "task_fire", key)) {
			candidates.push({ task, startedAt: ranHere ? wakeup.created_at : null, spent: !ranHere });
		}
	}

	let recovered = 0;
	for (const { task, startedAt, spent } of candidates) {
		try {
			const updates = withTx(db, () => {
				let next: Partial<Task>;
				if (task.status === "claimed") {
					next = {
						status: "pending",
						next_run_at:
							task.type === "event"
								? null
								: new Date(Date.now() + RESTART_RETRY_DELAY_MS).toISOString(),
					};
				} else if (spent) {
					next = spentInstantUpdates(task, logger);
				} else {
					const finishedAt =
						startedAt && task.thread_id
							? findFinishedTaskRunAt(db, {
									taskId: task.id,
									threadId: task.thread_id,
									siteId,
									since: startedAt,
								})
							: null;
					next = finishedAt
						? finishedRunUpdates(task, finishedAt, logger)
						: interruptedRunUpdates(db, siteId, task, startedAt, logger);
				}
				updateRow(
					db,
					"tasks",
					task.id,
					{ ...next, claimed_by: null, claimed_at: null, lease_id: null },
					siteId,
					// Its own claim: no kind, so only run_modified_at rises (#1112).
					{ modifiedAt: recoveryVersion(task) },
				);
				return next;
			});
			recovered++;
			logger.info("[recovery] Recovered task after restart", {
				taskId: task.id,
				type: task.type,
				status: updates.status,
				nextRunAt: updates.next_run_at,
			});
			const alert = recoveryAlert(task, updates);
			if (updates.consecutive_failures === 0 && (task.consecutive_failures ?? 0) > 0) {
				closeTaskFailureAdvisory(db, siteId, task.id, {
					mayExist:
						(task.consecutive_failures ?? 0) >= (task.alert_threshold ?? 1) &&
						!isConnectivityFailure(task.error ?? ""),
				});
			}
			if (updates.status === "failed" || alert) {
				raiseTaskFailureAdvisory(
					db,
					siteId,
					{ id: task.id, thread_id: task.thread_id ?? null },
					alert
						? {
								title: `Task has failed ${updates.consecutive_failures} times consecutively`,
								detail: alert,
								action: "Check why the host keeps restarting during this task's runs.",
								impact: "The task's work is delayed until it runs again.",
								evidence: JSON.stringify({
									taskId: task.id,
									consecutiveFailures: updates.consecutive_failures,
								}),
							}
						: {
								title: "Task stopped after repeated interruptions",
								detail: `Deferred task ${task.id} was ${RESTART_ERROR} with no retries left. It will not run again.`,
								action:
									"Check what the task already did, then schedule a replacement if it is needed.",
								impact: "The task's remaining work is not being done.",
								evidence: JSON.stringify({
									taskId: task.id,
									consecutiveFailures: updates.consecutive_failures,
								}),
							},
				);
			}
		} catch (error) {
			// Boot must continue; the scheduler's eviction still covers a held row.
			logger.error("[recovery] Failed to recover task after restart", {
				taskId: task.id,
				error: formatError(error),
			});
		}
	}
	return recovered;
}
