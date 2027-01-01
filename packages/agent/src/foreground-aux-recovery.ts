import type { Database } from "bun:sqlite";
import {
	enqueueMessage,
	enqueueNotification,
	findLatestThreadCancelNoticeAt,
	findThreadAgentIdById,
	hasForegroundAuxParentResult,
	listUnsettledForegroundAuxSeeds,
	resolveDeferredToolResult,
	retireRunExternalWakes,
	withTx,
	writeMessageMetadata,
} from "@bound/core";
import type { TypedEventEmitter } from "@bound/shared";

/** What boot recovery did with the foreground aux errands a restart cut off (#1082). */
export interface ForegroundAuxRecovery {
	/** Errands queued to run again from their seed, on the background aux path. */
	rerun: number;
	/** Finished errands whose stored report was handed to the parent. */
	delivered: number;
	/** Errands left alone: the parent was cancelled, is gone, or is not a main thread. */
	dropped: number;
	/** Errands whose parent had already stored a result; only marked settled. */
	settled: number;
}

/**
 * Recover foreground aux errands that a restart cut off (#1082).
 *
 * A foreground errand runs in a loop nested in its parent's turn, and the parent stores the
 * batch's tool rows only once every call of it has returned. A restart ends both, so the
 * parent never stores the result, and no loop is left to run or report the errand.
 *
 * Each such errand is handed to the background aux path, which already survives restarts:
 * its seed gets the `background_parent` correlation, so the dispatcher owns the thread.
 *
 * - **Parent stored a result:** a `tool_result` on the parent after the seed answers the call
 *   ID or names the aux thread, deleted rows included. The seed is marked `foreground_settled`
 *   and nothing runs, so a finished errand is listed at most once more after it ends.
 * - **Finished before the restart:** its stored `foreground_report` is delivered through
 *   `resolveDeferredToolResult`. The parent has no placeholder, so the report waits as a
 *   held `background_result` notification and reaches the parent once (#955). Nothing runs.
 * - **Unfinished:** the seed is queued, the errand runs again with the identity's persona,
 *   memory namespace and tool limits, and its report reaches the parent the same way. The
 *   parent is told first that the errand is running again, so it does not start it twice.
 * - **Parent cancelled (a cancel notice from this host at or after the seed), gone, or itself
 *   an aux thread:** nothing runs and nothing is delivered. The seed is marked
 *   `foreground_settled`. An aux thread's own loop is not woken by a held notification, so
 *   nothing may be queued on one.
 *
 * Call it once at startup, before pending threads are re-dispatched. Each errand is settled
 * in its own transaction; one that fails is logged by the caller and retried next start.
 */
export function recoverForegroundAuxErrands(params: {
	db: Database;
	siteId: string;
	eventBus: TypedEventEmitter;
	onError?: (seedMessageId: string, error: unknown) => void;
}): ForegroundAuxRecovery {
	const { db, siteId, eventBus } = params;
	const outcome: ForegroundAuxRecovery = { rerun: 0, delivered: 0, dropped: 0, settled: 0 };
	for (const seed of listUnsettledForegroundAuxSeeds(db, siteId)) {
		try {
			if (hasForegroundAuxParentResult(db, seed)) {
				settleSeed(db, seed.seedMessageId, siteId);
				outcome.settled++;
				continue;
			}
			const parent = findThreadAgentIdById(db, seed.parentThreadId);
			const cancelledAt = findLatestThreadCancelNoticeAt(db, seed.parentThreadId, siteId);
			if (
				parent === null ||
				parent.agent_id !== null ||
				(cancelledAt !== null && cancelledAt >= seed.seededAt)
			) {
				settleSeed(db, seed.seedMessageId, siteId);
				outcome.dropped++;
				continue;
			}
			const background_parent = {
				thread_id: seed.parentThreadId,
				call_id: seed.parentCallId,
				agent_name: seed.agentName,
			};
			const report = seed.report;
			withTx(db, () => {
				// First, so the held result below stamps `background_reported` on this seed.
				writeMessageMetadata(db, seed.seedMessageId, { background_parent }, siteId);
				if (report) {
					resolveDeferredToolResult(
						db,
						seed.parentThreadId,
						seed.parentCallId,
						report.content,
						report.isError,
						siteId,
						undefined,
						undefined,
						{ owner: { auxThread: seed.auxThreadId, since: seed.seededAt } },
					);
					return;
				}
				enqueueNotification(
					db,
					seed.parentThreadId,
					{
						type: "proactive",
						content: `A restart cut off auxiliary agent '${seed.agentName}' (thread ${seed.auxThreadId}) before its result was saved in this thread. It is running again in the background; its report arrives here when it finishes. Do not invoke it again for the same errand.`,
					},
					`foreground-aux-rerun:${seed.seedMessageId}`,
				);
				enqueueMessage(db, seed.seedMessageId, seed.auxThreadId);
			});
			if (report) {
				outcome.delivered++;
			} else {
				outcome.rerun++;
				eventBus.emit("notify:enqueued", { thread_id: seed.auxThreadId });
			}
			eventBus.emit("notify:enqueued", { thread_id: seed.parentThreadId });
		} catch (error) {
			params.onError?.(seed.seedMessageId, error);
		}
	}
	return outcome;
}

/**
 * #1085 S5f: a seed marked settled also retires its settled, untaken external wakes in the
 * same transaction (a cancelled parent, an abort after a drain, a runner that threw), so no
 * later run resumes them. A wake still running is left for its own waiter.
 */
function settleSeed(db: Database, seedMessageId: string, siteId: string): void {
	withTx(db, () => {
		retireRunExternalWakes(db, "aux", seedMessageId);
		writeMessageMetadata(db, seedMessageId, { foreground_settled: true }, siteId);
	});
}
