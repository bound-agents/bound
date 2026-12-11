// Delivers the daemon rollover completion notice (#577) to the thread that
// asked for the rollover, through the same wakeup routing `notify` uses.

import type { Database } from "bun:sqlite";
import { routeNotificationWakeup } from "@bound/agent";
import {
	findLiveThreadById,
	findThreadAgentIdById,
	listClientSessionSiteIdsByThreadId,
} from "@bound/core";
import type { TypedEventEmitter } from "@bound/shared";
import { daemonRolloverOutcomePath, readOutcomeJson } from "../service/daemon-control.js";
import {
	createRolloverNoticeWatcher,
	daemonRolloverHandoffPath,
	type RolloverDelivery,
	type RolloverNotice,
	type RolloverNoticeWatcher,
	readHandoffFile,
	writeHandoffFile,
} from "../service/rollover-notice.js";

export interface RolloverNoticeDeliveryContext {
	db: Database;
	eventBus: TypedEventEmitter;
	siteId: string;
	topologyRole?: "hub" | "spoke";
	/** Aux threads whose loop runs in this process; any other aux thread cannot be woken. */
	runningAuxThreadIds: () => readonly string[];
}

/**
 * Wakes the recorded thread with `notice`, or says why it cannot: the thread
 * is gone or deleted, belongs to another user, or is an aux thread with no
 * loop here (a restart ends every aux loop, so its queue would strand).
 */
export function deliverRolloverNotice(
	ctx: RolloverNoticeDeliveryContext,
	notice: RolloverNotice,
): RolloverDelivery {
	const { handoff, outcome } = notice;
	const thread = findLiveThreadById(ctx.db, handoff.thread_id);
	if (!thread)
		return { delivered: false, reason: `thread ${handoff.thread_id} not found or deleted` };
	if (handoff.user_id && thread.user_id && handoff.user_id !== thread.user_id) {
		return {
			delivered: false,
			reason: `thread ${handoff.thread_id} now belongs to another user`,
		};
	}
	const agentId = findThreadAgentIdById(ctx.db, thread.id)?.agent_id;
	if (agentId && !ctx.runningAuxThreadIds().includes(thread.id)) {
		return {
			delivered: false,
			reason: `aux thread ${handoff.thread_id} has no loop running on this host`,
		};
	}
	routeNotificationWakeup(
		ctx.db,
		ctx.eventBus,
		ctx.siteId,
		thread.id,
		{
			type: "proactive",
			source_thread: null,
			content: notice.text,
			// Stable per handoff, so a relayed wakeup dedupes on retry.
			notification_id: `daemon-rollover:${handoff.id}`,
			daemon_rollover: {
				version: outcome.version,
				commit: notice.commit,
				ok: outcome.ok,
				error: outcome.error,
				finished_at: outcome.finished_at,
				previous_commit: handoff.previous_commit,
			},
		},
		ctx.topologyRole,
	);
	return { delivered: true };
}

/**
 * True when `threadId` is a live `boundless` thread with no attached client
 * session yet (#606): its client tools arrive only once boundless reattaches.
 */
export function threadAwaitsClient(db: Database, threadId: string): boolean {
	const thread = findLiveThreadById(db, threadId);
	if (thread?.interface !== "boundless") return false;
	return listClientSessionSiteIdsByThreadId(db, threadId).length === 0;
}

/** The production watcher over `<dataDir>`'s handoff and outcome files. */
export function createDaemonRolloverNoticeWatcher(
	ctx: RolloverNoticeDeliveryContext & {
		dataDir: string;
		commit: () => string;
		log: (level: "info" | "warn", message: string, meta?: Record<string, unknown>) => void;
	},
): RolloverNoticeWatcher {
	const handoffFile = daemonRolloverHandoffPath(ctx.dataDir);
	const outcomeFile = daemonRolloverOutcomePath(ctx.dataDir);
	return createRolloverNoticeWatcher({
		readHandoff: () => readHandoffFile(handoffFile),
		writeHandoff: (handoff) => writeHandoffFile(handoffFile, handoff),
		readOutcome: () => readOutcomeJson(outcomeFile),
		deliver: (notice) => deliverRolloverNotice(ctx, notice),
		awaitingClient: (threadId) => threadAwaitsClient(ctx.db, threadId),
		commit: ctx.commit,
		now: () => new Date(),
		log: ctx.log,
		setTimer: (fn, ms) => {
			const timer = setTimeout(fn, ms);
			timer.unref?.();
			return timer;
		},
		clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
	});
}
