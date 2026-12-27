import type { Database } from "bun:sqlite";
import {
	acknowledgeBatch,
	type DispatchEntry,
	findHostRoutingRowById,
	findMessageById,
	hasDispatchForMessage,
	insertMessageRow,
	TOOL_RESULT,
	withTx,
} from "@bound/core";
import {
	BOUND_NAMESPACE,
	deterministicUUID,
	type EventMap,
	type Logger,
	type TypedEventEmitter,
} from "@bound/shared";
import { injectTurnNotifications, notificationMessageId } from "./notification-injection";
import type { TopologyRole } from "./topology";
import { forwardNotificationToAuxOwner } from "./wakeup-routing";

/**
 * True on the one host that may run a background aux's errand (#967). The seed
 * replicates to every host; the errand's dispatch row does not. A consumed row is
 * pruned in time, so the site that wrote the seed counts as well.
 */
export function ownsBackgroundAux(
	db: Database,
	siteId: string,
	seed: { seedMessageId: string; hostOrigin: string },
): boolean {
	return seed.hostOrigin === siteId || hasDispatchForMessage(db, seed.seedMessageId);
}

/**
 * Say in the aux's thread that this host did not run what was queued under `workId`, once per
 * `workId`. Returns the alert's text. A cancel gives the same alert for what it drops (#998).
 */
export function alertForeignAux(
	params: {
		db: Database;
		siteId: string;
		hostName: string;
		threadId: string;
		ownerSiteId: string;
		eventBus: TypedEventEmitter;
	},
	workId: string,
): string {
	const { db, siteId, hostName, threadId, ownerSiteId, eventBus } = params;
	const owner = findHostRoutingRowById(db, ownerSiteId)?.host_name ?? ownerSiteId;
	const id = deterministicUUID(BOUND_NAMESPACE, `foreign-aux:${workId}`);
	const alert = `This auxiliary agent runs on host ${owner}, so ${hostName} did not start it. The message is saved in this thread, but it does not wake the agent. To get a reply, send it from ${owner}.`;
	if (findMessageById(db, id)) return alert;
	const now = new Date().toISOString();
	insertMessageRow(
		db,
		{
			id,
			thread_id: threadId,
			role: "alert",
			content: alert,
			model_id: null,
			tool_name: null,
			created_at: now,
			modified_at: now,
			host_origin: hostName,
			deleted: 0,
			exit_code: null,
			metadata: null,
		},
		siteId,
	);
	const message = findMessageById(db, id);
	if (message)
		eventBus.emit("message:broadcast", {
			message: message as EventMap["message:broadcast"]["message"],
			thread_id: threadId,
		});
	return alert;
}

/**
 * Settle what woke a background aux on a host that may not run it (#967).
 *
 * A notification is forwarded to the owner when that host is up. Otherwise it is
 * stored in the thread. A user message is already stored there. For both, an alert
 * says that nothing ran. A tool result is stored too, and the owner's loop is the
 * one waiting for it, so it needs no alert. Returns the alert's text, if there is one.
 *
 * Throws when a read or write fails. Every step is safe to repeat, so the executor
 * releases the claims and tries again after a backoff (#963).
 */
export function settleForeignAuxClaims(params: {
	db: Database;
	siteId: string;
	hostName: string;
	threadId: string;
	ownerSiteId: string;
	claimed: DispatchEntry[];
	topologyRole?: TopologyRole;
	logger: Logger;
	eventBus: TypedEventEmitter;
}): string | undefined {
	const { db, siteId, hostName, threadId, ownerSiteId, topologyRole, logger, eventBus } = params;
	const remaining = params.claimed.filter((entry) => {
		if (entry.event_type !== "notification") return true;
		// An attempt cut off before its ack may have stored it: it will replicate from here.
		if (findMessageById(db, notificationMessageId(entry.durable_work_id))) return true;
		return !forwardNotificationToAuxOwner(db, siteId, ownerSiteId, entry, topologyRole);
	});
	logger.info("[agent] Not running a background aux that another host owns", {
		threadId,
		ownerSiteId,
		forwarded: params.claimed.length - remaining.length,
	});
	if (remaining.length === 0) return undefined;

	const { input, acknowledgeable, held, retry } = injectTurnNotifications({
		db,
		siteId,
		hostName,
		threadId,
		claimed: remaining,
		logger,
		eventBus,
	});
	const unanswered = input.filter((entry) => entry.event_type !== TOOL_RESULT).at(-1);
	const alert = unanswered
		? alertForeignAux(params, unanswered.durable_work_id ?? unanswered.message_id)
		: undefined;
	// No turn runs here, so there is none to hold a stored tool result for (#966). All or
	// nothing: a retry that no longer found the message would lose its alert (#1002).
	withTx(db, () => acknowledgeBatch(db, [...acknowledgeable, ...held]));
	// Only set when no message was claimed, so no prompt is waiting for the alert's text.
	if (retry) throw retry;
	return alert;
}
