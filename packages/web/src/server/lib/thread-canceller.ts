import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { cancelRateLimitParkTasks } from "@bound/agent";
import {
	type CancelBoundary,
	cancelClientToolCalls,
	cancelOwnMessages,
	cancelQueuedWork,
	cancelWorkBefore,
	countWaitingNotifications,
	findHostSiteIdAndNameById,
	findLaterTurn,
	findLiveThreadById,
	findWaitingTurnMessages,
	getPendingClientToolCalls,
	getSiteId,
	hasPending,
	hasPendingClientToolCalls,
	insertMessageRow,
	noteCancelBoundary,
	THREAD_CANCEL_NOTICE_PREFIX,
	threadCancelNoticeMetadata,
} from "@bound/core";
import type { createLogger, TypedEventEmitter } from "@bound/shared";
import type {
	CancelBeforeTurn,
	CancelLiveRun,
	EmitToolCancel,
	ReportCancelledErrand,
} from "./handler-types";

export interface ThreadCancellerDeps {
	db: Database;
	eventBus: TypedEventEmitter;
	siteId: string;
	log: Pick<ReturnType<typeof createLogger>, "info" | "error">;
	emitToolCancel?: EmitToolCancel;
	cancelLiveRun?: CancelLiveRun;
	reportCancelledErrand?: ReportCancelledErrand;
	cancelBeforeTurn?: CancelBeforeTurn;
}

/** What one host's local cancel did (#987, #993, #998). `body` is the route's answer. */
export type ThreadCancelOutcome =
	| { found: false }
	| {
			found: true;
			body: {
				cancelled: true;
				thread_id: string;
				run_stopped?: boolean;
				stopped?: string[];
				waiting_notifications?: number;
				failed_steps?: string[];
			};
	  };

/** What a forwarded stop asks of this host's cancel beyond a local one (#1077). */
export interface ThreadCancelOptions {
	/**
	 * The live run is newer than the stop: leave it running. With a boundary, it is still noted,
	 * so a covered message that arrives later is not queued, and the pending messages that the
	 * boundary's own client numbered up to it are retired. Nothing else is.
	 */
	spareRun?: boolean;
	/**
	 * An ISO time on this host's clock. Queued work, client calls and usage-limit resumes that
	 * reached this host at or after it are newer than the stop and are left alone. Set for a
	 * forwarded stop without a boundary, which no message order can bound.
	 */
	queuedBefore?: string;
	/**
	 * An ISO time on this host's clock, for a forwarded stop with a boundary. The boundary orders
	 * only its own client's messages, so another client's waiting message is retired only if it
	 * was queued before this.
	 */
	othersQueuedBefore?: string;
	/**
	 * The stop was forwarded from another host, which writes its own notice. This host adds
	 * one only when it stopped or retired something, so one stop does not leave a notice
	 * from every host that was asked.
	 */
	forwarded?: boolean;
}

/**
 * This host's own cancel of a thread: the body of `POST /api/status/cancel` (#1077 moved it
 * here so a forwarded `thread_cancel` runs the same steps). It never asks another host.
 * Throws only after it has tried to stop the run.
 */
export function createThreadCanceller(
	deps: ThreadCancellerDeps,
): (
	threadId: string,
	boundary?: CancelBoundary,
	options?: ThreadCancelOptions,
) => ThreadCancelOutcome {
	const {
		db,
		eventBus,
		siteId,
		log,
		emitToolCancel,
		cancelLiveRun,
		reportCancelledErrand,
		cancelBeforeTurn,
	} = deps;
	return (threadId, boundary, options) => {
		if (options?.spareRun) {
			if (!findLiveThreadById(db, threadId)) return { found: false };
			if (!boundary) {
				return {
					found: true,
					body: { cancelled: true, thread_id: threadId, run_stopped: false, stopped: [] },
				};
			}
			noteCancelBoundary(db, threadId, boundary);
			// A covered message already queued here would start a turn after the spared run. Only the
			// boundary's own client is retired: another client's message can be newer than the stop.
			const retired = cancelOwnMessages(db, threadId, boundary);
			if (retired.length > 0) {
				eventBus.emit("messages:cancelled", { thread_id: threadId, messages: retired });
			}
			return {
				found: true,
				body: {
					cancelled: true,
					thread_id: threadId,
					run_stopped: false,
					stopped: retired.length > 0 ? ["queued_work"] : [],
				},
			};
		}
		const queuedBefore = options?.queuedBefore;
		// Background tools that started at or after the cutoff are newer than the stop (#1077).
		const startedBefore = queuedBefore === undefined ? undefined : Date.parse(queuedBefore);
		let live: ReturnType<CancelLiveRun> | undefined;
		let aborted = false;
		// Stop the run live on this host (#987). The executor stops a platform intake
		// turn or a background aux run; agent:cancel stops an ordinary turn and the
		// thread's background tools. In-flight relayed inference is cancelled by the
		// loop's own relay cancel path. A run on another host is reached by the caller
		// forwarding a `thread_cancel` (#1077).
		const abortRun = (): void => {
			aborted = true;
			try {
				live = cancelLiveRun?.(threadId, startedBefore);
			} finally {
				eventBus.emit("agent:cancel", {
					thread_id: threadId,
					...(startedBefore !== undefined && { started_before: startedBefore }),
				});
			}
		};
		const failedSteps: string[] = [];
		/** One failed step must not keep the others from running (#993). */
		const attempt = <T>(step: string, fn: () => T): T | undefined => {
			try {
				return fn();
			} catch (error) {
				if (!failedSteps.includes(step)) failedSteps.push(step);
				log.error(`[cancel] Step ${step} failed`, {
					threadId,
					error: error instanceof Error ? error.message : String(error),
				});
				return undefined;
			}
		};
		try {
			if (!findLiveThreadById(db, threadId)) return { found: false };

			if (boundary) noteCancelBoundary(db, threadId, boundary);
			// The daemon can handle a message sent after this cancel first. If that message has
			// started a turn, the turn goes on, and only what is older than it is stopped (#998).
			const later = boundary && attempt("queued_work", () => findLaterTurn(db, threadId, boundary));
			if (boundary && later) {
				const dropped = attempt("queued_work", () =>
					cancelWorkBefore(db, threadId, boundary, later, options?.othersQueuedBefore),
				);
				const stoppedTool = attempt("abort", () =>
					cancelBeforeTurn?.(threadId, boundary, later.background),
				);
				if (dropped?.calls.length) {
					attempt("client_calls", () =>
						emitToolCancel?.(dropped.calls, threadId, "thread_canceled"),
					);
				}
				if (dropped?.cancelled.length) {
					eventBus.emit("messages:cancelled", {
						thread_id: threadId,
						messages: dropped.cancelled,
					});
				}
				// The later turn's own result may have been held back only by an older call.
				if (attempt("queued_work", () => hasPending(db, threadId))) {
					eventBus.emit("notify:enqueued", { thread_id: threadId });
				}
				return {
					found: true,
					body: {
						cancelled: true,
						thread_id: threadId,
						run_stopped: dropped?.waitingTurn === true || stoppedTool === true,
						stopped: [
							...(dropped?.waitingTurn ? ["waiting_turn"] : []),
							...(stoppedTool ? ["background_tool"] : []),
							...(dropped?.queued ? ["queued_work"] : []),
						],
						...(failedSteps.length > 0 && { failed_steps: failedSteps }),
					},
				};
			}

			// Read pending client tool calls BEFORE aborting or expiring them: either can
			// clear the rows tool:cancel needs.
			const calls = attempt("client_calls", () => ({
				pending: getPendingClientToolCalls(db, threadId).filter(
					(call) => queuedBefore === undefined || call.created_at < queuedBefore,
				),
				// A call that a live run awaits says nothing about a stopped turn here: that run can
				// be on another host, scheduled or nested, and goes on (#987).
				holdTurn: hasPendingClientToolCalls(db, threadId, queuedBefore),
				turnMessages: findWaitingTurnMessages(db, threadId, queuedBefore),
			}));

			// Before every write: a full disk must not keep the run going (#993).
			attempt("abort", abortRun);

			const expired = attempt("client_calls", () =>
				cancelClientToolCalls(db, threadId, queuedBefore),
			);
			// The abort may have expired some already, so count those read before it.
			const cancelledToolCalls =
				expired === undefined ? 0 : Math.max(expired, calls?.pending.length ?? 0);
			if (cancelledToolCalls > 0) {
				attempt("client_calls", () => {
					if (calls) emitToolCancel?.(calls.pending, threadId, "thread_canceled");
				});
				log.info(
					`[cancel] Expired ${cancelledToolCalls} pending client tool call(s) for thread ${threadId}`,
				);
			}

			// Nothing queued before the cancel may start a turn (#947, #993). An errand whose
			// parent could not be told stays queued.
			const work = attempt("queued_work", () => {
				reportCancelledErrand?.(threadId, boundary, queuedBefore);
				return cancelQueuedWork(
					db,
					threadId,
					boundary,
					calls?.turnMessages,
					queuedBefore,
					options?.othersQueuedBefore,
				);
			});
			if (work?.cancelled.length) {
				eventBus.emit("messages:cancelled", { thread_id: threadId, messages: work.cancelled });
			}

			// #387: a cancel also drops a pending usage-limit resume so a parked
			// turn never restarts on its own after the operator stopped it.
			const cancelledResumes =
				attempt("usage_limit_resume", () =>
					cancelRateLimitParkTasks(db, siteId, threadId, queuedBefore),
				) ?? [];
			if (cancelledResumes.length > 0) {
				eventBus.emit("llm:rate_limit_park_cleared", {
					thread_id: threadId,
					reason: "cancelled",
					cancelled_task_ids: cancelledResumes,
				});
			}

			// A later message that is already queued starts the turn that takes them.
			const waiting =
				attempt("notice", () =>
					hasPending(db, threadId) ? 0 : countWaitingNotifications(db, threadId),
				) ?? 0;
			// What this host's cancel did, which a forwarded stop needs before it adds a notice.
			const didSomething =
				live?.run === true ||
				live?.backgroundTool === true ||
				cancelledToolCalls > 0 ||
				cancelledResumes.length > 0 ||
				(work !== undefined &&
					(work.queued > 0 || work.cancelled.length > 0 || (!live?.run && work.claimed > 0)));
			attempt("notice", () => {
				if (options?.forwarded && !didSomething) return;
				const localSiteId = getSiteId(db);
				// The name the `hosts` table shows; the site ID if this host has no row yet (#1084).
				const hostNameValue = findHostSiteIdAndNameById(db, localSiteId)?.host_name ?? localSiteId;
				const addNotice = (
					content: string,
					writer: string,
					metadata: string | null = null,
				): void => {
					const now = new Date().toISOString();
					insertMessageRow(
						db,
						{
							id: randomUUID(),
							thread_id: threadId,
							role: "developer",
							content,
							model_id: null,
							tool_name: null,
							created_at: now,
							modified_at: now,
							host_origin: hostNameValue,
							deleted: 0,
							exit_code: null,
							metadata,
						},
						writer,
					);
				};
				if (cancelledToolCalls > 0) {
					addNotice(
						"[Client tool calls cancelled] Pending client tool calls were cancelled by user request.",
						localSiteId,
					);
				}
				// Persist cancellation message per spec R-E14
				const waits =
					waiting === 0
						? ""
						: `. ${waiting} queued ${waiting === 1 ? "notification waits" : "notifications wait"} for the next turn.`;
				// The site ID lets this host's boot reap tell its own cancel from a peer's (#1057).
				addNotice(
					`${THREAD_CANCEL_NOTICE_PREFIX} on host ${hostNameValue}${waits}`,
					siteId,
					threadCancelNoticeMetadata(siteId),
				);
			});

			// A turn that waits for client calls or a usage limit holds no run, but it is
			// stopped here too.
			const waitingTurn =
				(calls?.holdTurn === true && cancelledToolCalls > 0) || cancelledResumes.length > 0;
			// A live run's own claims are part of that run, not of the queue.
			const queuedWork = work && (work.queued > 0 || (!live?.run && work.claimed > 0));
			return {
				found: true,
				body: {
					cancelled: true,
					thread_id: threadId,
					...(live && {
						run_stopped: live.run || live.backgroundTool || waitingTurn,
						stopped: [
							...(live.run ? ["run"] : []),
							...(waitingTurn ? ["waiting_turn"] : []),
							...(live.backgroundTool ? ["background_tool"] : []),
							...(queuedWork ? ["queued_work"] : []),
						],
					}),
					...(waiting > 0 && { waiting_notifications: waiting }),
					...(failedSteps.length > 0 && { failed_steps: failedSteps }),
				},
			};
		} catch (error) {
			if (!aborted) attempt("abort", abortRun);
			throw error;
		}
	};
}
