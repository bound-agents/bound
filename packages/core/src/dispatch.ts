import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import {
	EXTERNAL_WAKE_FIELDS,
	isExternalNotifyWakeup,
	type MessageOrder,
	type NumberedMessage,
	type TurnEnd,
	type TypedEventEmitter,
	YARD_CLIENT_CALL_ID_PREFIX,
} from "@bound/shared";
import { readMessageMetadata, updateRow, withTx, writeMessageMetadata } from "./change-log";
import {
	acknowledgeDurableWork,
	consumePendingDispatchByIdempotencyKey,
	type DurableWorkRow,
	deadLetterClaimedDurableWork,
	emitDurableWorkWritten,
	insertDurableWork,
	LOCAL_WORK_TARGET,
	retireIntakeForThread,
} from "./durable-work";
import { readExternalWakeSend, settleErasedExternalWake } from "./external-wake-sends";
import {
	EXTERNAL_LINK_HOLDS,
	EXTERNAL_WAKE_ERASED_REASON,
	EXTERNAL_WAKE_STALE_REASON,
	findRunningExternalWakeForThread,
	parseExternalWakeOutcome,
	readExternalWakeTurn,
	refuseErasedExternalWake,
} from "./external-wake-turns";
import {
	type BackgroundPlaceholderOwner,
	countBackgroundToolCallsByThread,
	findBackgroundAuxSeed,
	findBackgroundPlaceholderDeliveryState,
	findLatestLiveMessageCreatedAtByThread,
	findMessageById,
	findToolResultByCallRow,
	listRunningBackgroundExecutions,
	REDACTED_CONTENT,
} from "./repositories/messages";
import { noteTurnCall, noteTurnClaim, openTurnMessages } from "./turn-reports";

/**
 * One dispatch event as consumers see it. Every dispatch row lives in
 * `durable_work` (`kind = 'dispatch_message'`, `target_site_id = 'local'`);
 * this projection keeps the queue-shaped field names the dispatcher, the WS
 * session host, and the aux loops read.
 *
 * For a `client_tool_call`, `claimed_by` is the connection the call is bound
 * to (`payload.connection_id`) and `status` is the client-call lifecycle:
 * `pending` (not yet sent), `processing` (sent to the client), `acknowledged`
 * (a result landed), or `expired` (TTL, connection close, cancel, or a nested
 * loop that gave up on it).
 */
export interface DispatchEntry {
	message_id: string;
	thread_id: string;
	status: string;
	claimed_by: string | null;
	/** The client that sent this user message, and its number for it (#993). */
	sent_as?: NumberedMessage;
	/** This user message does not say who sent it: an older daemon queued it (#986). */
	sender_unknown?: boolean;
	event_type: string;
	event_payload: string | null;
	created_at: string;
	modified_at: string;
	durable_work_id?: string;
	durable_claim_token?: string | null;
	/**
	 * A `client_tool_call` enqueued for a call relayed from another host's loop
	 * (#783). Its result belongs to the relay awaiter, never to a local wake.
	 */
	relay_owned?: boolean;
	/** A caller on this host is awaiting this call inline; do not enqueue a resume. */
	inline_owned?: boolean;
	/** Relay request id a relayed call's verdict correlates by (#786). */
	relay_request_id?: string;
	/** Producer site that relayed the call and awaits its verdict (#786). */
	relay_source_site?: string;
	/** The `tool_call` message that made this client call (#1016). */
	call_message?: string;
	/** On a client call: the messages its turn had taken, if known (#998, #1002). */
	turn_messages?: NumberedMessage[];
}

/** JSON payload of a `dispatch_message` durable row. */
export interface DispatchWorkPayload {
	message_id: string;
	thread_id: string;
	event_type: string;
	event_payload: string | null;
	/** Connection a `client_tool_call` is bound to; null when unbound. */
	connection_id?: string | null;
	/** When a restart last cut a `client_tool_call` off from its connection (#947). */
	unbound_at?: string;
	/** Set on a `client_tool_call` whose loop runs on another host (#783). */
	relay_owned?: boolean;
	/** Set on a client call a caller on this host awaits inline (scheduler, background tool, Yard). */
	inline_owned?: boolean;
	/** Id of the model's tool call this one serves, when it runs under an id of its own (#958). */
	origin_call_id?: string;
	/** Relay request id a relayed call's verdict correlates by (#786). */
	relay_request_id?: string;
	/** Producer site that relayed the call (#786). */
	relay_source_site?: string;
	/** The `tool_call` message that made this client call (#1016). */
	call_message?: string;
	/** The stored result of this client call names it. Absent on calls of older versions (#1016). */
	names_result?: boolean;
	/** Redacted while the client still needed its arguments; erase them when it settles (#958). */
	erase_when_settled?: boolean;
	/** Set on a notification when its thread is cancelled: it waits for another wake (#993). */
	after_cancel?: boolean;
	/** The client that sent a user message, and its number for it (#993). */
	client_id?: string;
	client_seq?: number;
	/** A client that does not number its messages sent this one, so no cancel retires it (#993). */
	unnumbered?: boolean;
	/** No client sent this user message: a platform did, or the daemon itself (#1002). */
	no_client?: boolean;
	/** A cancel retired this user message, or stopped the turn that had taken it (#993, #998). */
	cancelled?: boolean;
	/** What the thread still had in flight when a turn first took this numbered message (#998). */
	older?: OlderWork;
	/**
	 * Set on a client call its turn waits for, and copied to its result (#1010): the messages that
	 * turn had taken (#998). Empty for a turn that took none, and absent when they are not known
	 * (#1002).
	 */
	turn_messages?: NumberedMessage[];
	/** On a client call and its result: the turn that made the call, also one with no message (#1010). */
	turn_key?: string;
	/** Its turn ended without completing, so its result continues nothing (#1010). */
	turn_ended?: boolean;
	/** How the turn that took this message ended, unless it completed or was cancelled (#1002). */
	turn_outcome?: StoredTurnOutcome;
}

type StoredTurnOutcome = Extract<TurnEnd["outcome"], "failed" | "parked">;

/** The last message a client had sent when it cancelled (#993). */
export interface CancelBoundary {
	client_id: string;
	last_seq: number;
}

// Event type constants
export const CLIENT_TOOL_CALL = "client_tool_call";
export const TOOL_RESULT = "tool_result";

/**
 * `last_error` stamp that marks a consumed `client_tool_call` row as expired
 * rather than acknowledged. Expiry is terminal and must never be redriven, so
 * it retires to `consumed` (pruned with the other consumed fences) instead of
 * `dead_letter` (which `workspool redrive` would put back on the wire).
 */
export const CLIENT_TOOL_CALL_EXPIRED = "client_tool_call expired";

/** Every dispatch row: local-only, one durable kind, event type in the payload. */
const DISPATCH_SCOPE = `target_site_id = '${LOCAL_WORK_TARGET}' AND kind = 'dispatch_message'`;
/** Client tool calls wait on a client, never on the executor. */
const CLIENT_CALL_SCOPE = `${DISPATCH_SCOPE} AND json_extract(payload, '$.event_type') = '${CLIENT_TOOL_CALL}'`;
/** Executor-drained dispatch rows (everything except client tool calls). */
const EXECUTOR_SCOPE = `${DISPATCH_SCOPE} AND json_extract(payload, '$.event_type') IS NOT '${CLIENT_TOOL_CALL}'`;
const IN_FLIGHT = "claim_state IN ('pending', 'processing')";
/** Leaves out notifications a cancel has told to wait for the thread's next turn (#993). */
const NOT_AFTER_CANCEL = "json_extract(payload, '$.after_cancel') IS NULL";
/**
 * SQL condition: the row is not held for an external turn that still runs here (#1085,
 * R-ET74). A held row names the wake of that turn; once its link is settled (the turn
 * ended, was interrupted or recovered), the row is ordinary pending work and starts a new
 * turn (R-ET157, R-ET158). A row without the field costs one null check.
 */
const NOT_HELD_FOR_EXTERNAL_TURN = `(json_extract(payload, '$.after_external_turn') IS NULL
	OR NOT EXISTS (SELECT 1 FROM external_wake_turns l
		WHERE l.wake_id = json_extract(durable_work.payload, '$.after_external_turn') AND ${EXTERNAL_LINK_HOLDS}))`;
const WAKES_THREAD = `${NOT_AFTER_CANCEL} AND ${NOT_HELD_FOR_EXTERNAL_TURN}`;

function toolResultIdempotencyKey(threadId: string, callId: string, entryId?: string): string {
	return entryId === undefined ? `tool-result:${threadId}:${callId}` : `tool-result-of:${entryId}`;
}

/** Idempotency key of the durable row backing one client tool call entry. */
export function clientToolCallIdempotencyKey(entryId: string): string {
	return `client-tool-call:${entryId}`;
}

/** Dispatch wakeups share one durable kind; the event type stays in the payload. */
function enqueueDurableDispatch(
	db: Database,
	threadId: string,
	messageId: string,
	eventType: string,
	eventPayload: string | null,
	idempotencyKey: string,
	order?: MessageOrder | "no_client",
): boolean {
	return insertDurableWork(db, {
		id: randomUUID(),
		target_site_id: LOCAL_WORK_TARGET,
		kind: "dispatch_message",
		payload: JSON.stringify({
			message_id: messageId,
			thread_id: threadId,
			event_type: eventType,
			event_payload: eventPayload,
			...(typeof order === "string" ? { [order]: true } : order),
		} satisfies DispatchWorkPayload),
		idempotency_key: idempotencyKey,
	});
}

const MAX_CANCEL_BOUNDARIES = 1000;
/**
 * The newest cancel boundary per thread and client, for a message that the daemon handles
 * only after the cancel that followed it (#993). In memory: a restart drops such messages
 * with their connection.
 */
const cancelBoundaries = new WeakMap<Database, Map<string, number>>();

/** Remember a cancel, so that messages its client had already sent start no turn (#993). */
export function noteCancelBoundary(db: Database, threadId: string, boundary: CancelBoundary): void {
	const seen = cancelBoundaries.get(db) ?? new Map<string, number>();
	cancelBoundaries.set(db, seen);
	const key = JSON.stringify([threadId, boundary.client_id]);
	const last = Math.max(boundary.last_seq, seen.get(key) ?? 0);
	seen.delete(key);
	seen.set(key, last);
	if (seen.size > MAX_CANCEL_BOUNDARIES) {
		for (const oldest of seen.keys()) {
			seen.delete(oldest);
			break;
		}
	}
}

/**
 * Enqueue a user message for dispatch. Idempotent on its message id. One that its client
 * sent before a cancel is not queued (#993).
 */
export function enqueueMessage(
	db: Database,
	messageId: string,
	threadId: string,
	order?: MessageOrder,
): void {
	if (order && order !== "unnumbered") {
		const key = JSON.stringify([threadId, order.client_id]);
		if (order.client_seq <= (cancelBoundaries.get(db)?.get(key) ?? 0)) return;
	}
	enqueueDurableDispatch(
		db,
		threadId,
		messageId,
		"user_message",
		null,
		messageId,
		order ?? "no_client",
	);
}

/** Whether this host queued `messageId` itself, in any claim state, until the row is pruned. */
export function hasDispatchForMessage(db: Database, messageId: string): boolean {
	return (
		db
			.query(
				"SELECT 1 FROM durable_work WHERE kind = 'dispatch_message' AND idempotency_key = ? AND target_site_id = ?",
			)
			.get(messageId, LOCAL_WORK_TARGET) !== null
	);
}

/**
 * Enqueue a notification for dispatch. While an external turn holds the thread on this
 * host (piece 13, R-ET74) it is queued held for that turn instead, so no native turn
 * starts beside it; one indexed read on the holding links otherwise.
 */
export function enqueueNotification(
	db: Database,
	threadId: string,
	payload: Record<string, unknown>,
	idempotencyKey?: string,
): string {
	const entryId = idempotencyKey ?? randomUUID();
	const key = idempotencyKey ?? `notify:${entryId}`;
	const heldFor = findRunningExternalWakeForThread(db, threadId);
	if (heldFor) {
		insertHeldNotification(db, threadId, entryId, payload, heldFor, key);
		return entryId;
	}
	enqueueDurableDispatch(db, threadId, entryId, "notification", JSON.stringify(payload), key);
	return entryId;
}

/**
 * Piece 13 (R-ET74): queue a notification that arrived on the route host while the
 * thread's external turn `wakeId` runs here. It is stored durably but starts no turn and
 * is claimed by none while that turn runs, so no native turn starts beside it. When the
 * turn ends it is ordinary pending work (R-ET157). Same key as {@link enqueueNotification},
 * so a resend adds nothing. The harness slice takes it as a further prompt (R-ET155) by
 * acknowledging the row in the same transaction that hands it to the harness.
 */
export function holdNotificationForExternalTurn(
	db: Database,
	threadId: string,
	payload: Record<string, unknown>,
	wakeId: string,
	idempotencyKey?: string,
): boolean {
	const entryId = idempotencyKey ?? randomUUID();
	return insertHeldNotification(
		db,
		threadId,
		entryId,
		payload,
		wakeId,
		idempotencyKey ?? `notify:${entryId}`,
	);
}

function insertHeldNotification(
	db: Database,
	threadId: string,
	entryId: string,
	payload: Record<string, unknown>,
	wakeId: string,
	idempotencyKey: string,
): boolean {
	return insertDurableWork(db, {
		id: randomUUID(),
		target_site_id: LOCAL_WORK_TARGET,
		kind: "dispatch_message",
		payload: JSON.stringify({
			message_id: entryId,
			thread_id: threadId,
			event_type: "notification",
			event_payload: JSON.stringify(payload),
			after_external_turn: wakeId,
		}),
		idempotency_key: idempotencyKey,
	});
}

/**
 * Enqueue a client tool call for dispatch. The call waits on the client to
 * execute and return a result. The durable row's id IS the entry id, and the
 * connection the call is bound to rides in `payload.connection_id`.
 *
 * `relayOwned` marks a call relayed from a loop running on another host
 * (#783). The result of such a call is the relay awaiter's to return: the WS
 * result handler must not queue a local `tool_result` wake for it, or this
 * host starts a second loop on a thread whose live owner is elsewhere.
 * Returns the generated entry ID.
 */
export function enqueueClientToolCall(
	db: Database,
	threadId: string,
	payload: { call_id: string; tool_name: string; arguments: Record<string, unknown> },
	connectionId: string,
	options: {
		inlineOwned?: boolean;
		relayOwned?: boolean;
		relayRequestId?: string;
		relaySourceSite?: string;
		originCallId?: string;
		callMessage?: string;
	} = {},
): string {
	const messageId = randomUUID();
	const turn =
		options.inlineOwned || options.relayOwned
			? undefined
			: noteTurnCall(db, threadId, messageId, payload.call_id);
	insertDurableWork(db, {
		id: messageId,
		target_site_id: LOCAL_WORK_TARGET,
		kind: "dispatch_message",
		payload: JSON.stringify({
			message_id: messageId,
			thread_id: threadId,
			event_type: CLIENT_TOOL_CALL,
			event_payload: JSON.stringify(payload),
			connection_id: connectionId,
			...(options.inlineOwned ? { inline_owned: true } : {}),
			...(options.relayOwned ? { relay_owned: true } : {}),
			...(options.relayRequestId ? { relay_request_id: options.relayRequestId } : {}),
			...(options.relaySourceSite ? { relay_source_site: options.relaySourceSite } : {}),
			...(options.originCallId ? { origin_call_id: options.originCallId } : {}),
			...(options.callMessage ? { call_message: options.callMessage } : {}),
			names_result: true,
			...(turn?.messages ? { turn_messages: turn.messages } : {}),
			...(turn ? { turn_key: turn.key } : {}),
		} satisfies DispatchWorkPayload),
		idempotency_key: clientToolCallIdempotencyKey(messageId),
	});
	return messageId;
}

/** Metadata that ties a stored `tool_result` to its client call (#1016). */
export function clientResultLink(
	entry: Pick<DispatchEntry, "message_id" | "call_message">,
): Record<string, string> {
	return {
		call_row: entry.message_id,
		...(entry.call_message ? { call_message: entry.call_message } : {}),
	};
}

/**
 * The stored answer to one client call, or null (#1016). An answer that names no call counts only
 * for a call queued by an older version, whose result was stored without a name.
 */
export function findClientCallResult(
	db: Database,
	threadId: string,
	callId: string,
	entryId: string,
): { content: string; isError: boolean } | null {
	let row = findToolResultByCallRow(db, threadId, callId, entryId);
	if (!row) {
		const call = db
			.query(
				`SELECT json_extract(payload, '$.names_result') AS named FROM durable_work WHERE id = ? AND ${CLIENT_CALL_SCOPE}`,
			)
			.get(entryId) as { named: number | null } | null;
		if (call && call.named !== 1) row = findToolResultByCallRow(db, threadId, callId, null);
	}
	return row && { content: row.content, isError: (row.exit_code ?? 0) !== 0 };
}

/**
 * Enqueue a tool result entry to trigger agent loop resume.
 *
 * IDEMPOTENT per call (R-UD9): `entryId` is the row of the client call that this result
 * answers, and the result's key comes from it. Delivering the same result again is a no-op,
 * also after it was taken, and returns the EXISTING entry's id. A later call that reuses the
 * call ID has its own row, so its result still wakes the thread (#1006). The result keeps that
 * row's id and the messages its turn had taken, so it can be linked to the turn after the call
 * was pruned (#1010).
 *
 * A caller without a call row, such as a nested loop, leaves `entryId` out. The result is then
 * idempotent on `(thread_id, call_id)`, as are those that v0.0.356 and earlier queued.
 *
 * Returns the (existing or newly-created) entry id.
 */
export function enqueueToolResult(
	db: Database,
	threadId: string,
	callId: string,
	entryId?: string,
): string {
	const messageId = randomUUID();
	const key = toolResultIdempotencyKey(threadId, callId, entryId);
	const call =
		entryId === undefined
			? null
			: (db
					.query(
						`SELECT json_extract(payload, '$.turn_messages') AS messages, json_extract(payload, '$.turn_key') AS turn_key,
						   json_extract(payload, '$.turn_ended') AS turn_ended FROM durable_work WHERE id = ? AND ${CLIENT_CALL_SCOPE}`,
					)
					.get(entryId) as {
					messages: string | null;
					turn_key: string | null;
					turn_ended: number | null;
				} | null);
	insertDurableWork(db, {
		id: randomUUID(),
		target_site_id: LOCAL_WORK_TARGET,
		kind: "dispatch_message",
		payload: JSON.stringify({
			message_id: messageId,
			thread_id: threadId,
			event_type: TOOL_RESULT,
			event_payload: JSON.stringify({ call_id: callId, entry_id: entryId }),
			...(call?.messages ? { turn_messages: JSON.parse(call.messages) } : {}),
			...(call?.turn_key ? { turn_key: call.turn_key } : {}),
			...(call?.turn_ended ? { turn_ended: true } : {}),
		} satisfies DispatchWorkPayload),
		idempotency_key: key,
	});
	const existing = db
		.query(
			"SELECT payload FROM durable_work WHERE kind = 'dispatch_message' AND idempotency_key = ?",
		)
		.get(key) as { payload: string } | null;
	return existing ? (JSON.parse(existing.payload) as { message_id: string }).message_id : messageId;
}

/** True for the wake of a background tool that finished while its host was up (#950). */
export function isBackgroundToolWake(
	entry: Pick<DispatchEntry, "event_type" | "event_payload">,
): boolean {
	if (entry.event_type !== TOOL_RESULT || !entry.event_payload) return false;
	return (
		(JSON.parse(entry.event_payload) as { background_tool?: boolean }).background_tool === true
	);
}

/**
 * True while a finished background tool's wake waits, unclaimed, on `threadId` (#1046): its
 * result landed after the thread's running turn last looked, so that turn has not seen it.
 */
export function hasPendingBackgroundToolWake(db: Database, threadId: string): boolean {
	return (
		db
			.query(
				`SELECT 1 FROM durable_work
				 WHERE ${EXECUTOR_SCOPE} AND claim_state = 'pending' AND json_extract(payload, '$.thread_id') = ?
				   AND json_extract(payload, '$.event_type') = '${TOOL_RESULT}'
				   AND json_extract(json_extract(payload, '$.event_payload'), '$.background_tool') IS 1
				 LIMIT 1`,
			)
			.get(threadId) !== null
	);
}

/** Notification type of a background result that had no placeholder to land on (#955). */
export const BACKGROUND_RESULT_EVENT = "background_result";

interface HeldBackgroundResult {
	type: typeof BACKGROUND_RESULT_EVENT;
	content: string;
	is_error: boolean;
	metadata?: Record<string, unknown>;
	/** Set for an aux; a background tool has `execution_id` instead. */
	aux_thread?: string;
	execution_id?: string;
	/** Store the result if its placeholder appears, but never wake the thread for it. */
	silent?: boolean;
}

const HELD_RESULT_KEY_PREFIX = "background-result:";

function heldResultKey(owner: { auxThread: string } | { executionId: string }): string {
	return `${HELD_RESULT_KEY_PREFIX}${"auxThread" in owner ? owner.auxThread : owner.executionId}`;
}

/** Scheduled runs live in this process, per database and thread. */
const scheduledRuns = new WeakMap<Database, Map<string, number>>();

/**
 * Keep background results from waking `threadId` while a scheduled run is live
 * on it (#955). The scheduler does not take the ThreadExecutor lock, so a wake
 * would start a second loop mid-turn, and that loop would take a held result
 * from the turn about to store it. Everything else on the thread still runs at
 * once. The hold is in memory, so a restart ends it. After calling the returned
 * release, re-drive the thread if {@link hasPending} says so.
 */
export function holdBackgroundWakes(db: Database, threadId: string): () => void {
	const runs = scheduledRuns.get(db) ?? new Map<string, number>();
	scheduledRuns.set(db, runs);
	runs.set(threadId, (runs.get(threadId) ?? 0) + 1);
	let released = false;
	return () => {
		if (released) return;
		released = true;
		const remaining = (runs.get(threadId) ?? 1) - 1;
		if (remaining > 0) runs.set(threadId, remaining);
		else runs.delete(threadId);
	};
}

/** SQL condition that leaves out rows {@link holdBackgroundWakes} is holding. */
function claimableNow(db: Database, threadId: string): string {
	if (!scheduledRuns.get(db)?.has(threadId)) return "1";
	return `NOT (idempotency_key GLOB '${HELD_RESULT_KEY_PREFIX}*'
		OR (json_extract(payload, '$.event_type') IS '${TOOL_RESULT}'
			AND json_extract(json_extract(payload, '$.event_payload'), '$.background') IS 1))`;
}

/**
 * Keep a result whose placeholder is not stored (#955). It waits as a pending
 * notification that no loop claims while the turn is live: the executor lock
 * keeps others off the thread, or {@link holdBackgroundWakes} for a scheduled
 * run. The turn takes it back when it stores the placeholder
 * ({@link takeEarlyBackgroundResult}). If the turn ended without storing it, the
 * notification itself tells the thread.
 */
function holdEarlyBackgroundResult(
	db: Database,
	threadId: string,
	owner: BackgroundPlaceholderOwner,
	result: Pick<HeldBackgroundResult, "content" | "is_error" | "metadata">,
	silent: boolean,
	siteId: string,
): void {
	const key = heldResultKey(owner);
	enqueueNotification(
		db,
		threadId,
		{
			type: BACKGROUND_RESULT_EVENT,
			...result,
			...("auxThread" in owner
				? { aux_thread: owner.auxThread }
				: { execution_id: owner.executionId }),
			...(silent ? { silent } : {}),
		} satisfies HeldBackgroundResult,
		key,
	);
	if (silent) consumePendingDispatchByIdempotencyKey(db, key);
	if ("auxThread" in owner) {
		// No placeholder can prove the delivery, so the errand's seed does.
		const seed = findBackgroundAuxSeed(db, owner.auxThread);
		if (seed) writeMessageMetadata(db, seed.seedMessageId, { background_reported: true }, siteId);
	}
}

/**
 * The result of background work that finished before this placeholder was stored
 * (#955), or null. Call it in the transaction that inserts the row, and insert
 * the returned content instead of the placeholder text: updating the row after
 * its insert could share the insert's `modified_at` and be dropped by a peer.
 * The held notification becomes one ordinary `tool_result` wake.
 */
export function takeEarlyBackgroundResult(
	db: Database,
	threadId: string,
	callId: string,
	placeholderMetadata: Record<string, unknown> | undefined,
): { content: string; exitCode: number; metadata: Record<string, unknown> } | null {
	const auxThread = placeholderMetadata?.aux_thread;
	const executionId = (
		placeholderMetadata?.background_tool as { execution_id?: unknown } | undefined
	)?.execution_id;
	const owner =
		typeof auxThread === "string"
			? { auxThread }
			: typeof executionId === "string"
				? { executionId }
				: null;
	if (!owner) return null;

	const alreadyTold = {
		content: "[Background work finished. Its result was already delivered to this thread.]",
		exitCode: 0,
		metadata: { background_delivered: true },
	};
	const key = heldResultKey(owner);
	const row = db
		.query(
			"SELECT payload FROM durable_work WHERE kind = 'dispatch_message' AND idempotency_key = ?",
		)
		.get(key) as { payload: string } | null;
	if (!row) {
		const reported =
			typeof auxThread === "string" && findBackgroundAuxSeed(db, auxThread)?.reported === true;
		return reported ? alreadyTold : null;
	}
	const payload = JSON.parse(row.payload) as DispatchWorkPayload;
	const held = JSON.parse(payload.event_payload ?? "{}") as HeldBackgroundResult;
	if (!held.silent) {
		// Another loop on this thread took the notification: it has the result.
		if (consumePendingDispatchByIdempotencyKey(db, key) === 0) return alreadyTold;
	}
	// After a cancel the result is stored, but starts no turn (#998).
	if (!held.silent && !payload.after_cancel) {
		const wake = JSON.stringify({
			call_id: callId,
			background: true,
			...("executionId" in owner ? { background_tool: true, execution_id: owner.executionId } : {}),
		});
		const wakeKey = toolResultIdempotencyKey(threadId, callId);
		const enqueue = (k: string) =>
			enqueueDurableDispatch(db, threadId, randomUUID(), TOOL_RESULT, wake, k);
		if (!enqueue(wakeKey)) enqueue(`${wakeKey}:${key}`);
	}
	return {
		content: held.content,
		exitCode: held.is_error ? 1 : 0,
		metadata: { ...held.metadata, background_delivered: true },
	};
}

/**
 * #1099: when a background result is delivered. It is never at or before the
 * thread's newest live row, so the projected result sorts after everything the
 * model has already been sent, even when the clock reads earlier than that row.
 */
function backgroundDeliveryInstant(db: Database, threadId: string): string {
	const now = Date.now();
	const newest = findLatestLiveMessageCreatedAtByThread(db, threadId)?.created_at;
	const floor = newest ? Date.parse(newest) + 1 : Number.NEGATIVE_INFINITY;
	return new Date(Number.isFinite(floor) && floor > now ? floor : now).toISOString();
}

/**
 * Resolve a deferred tool result by updating the placeholder tool_result message
 * with the real content and queueing the wake of its thread, in one transaction:
 * a crash leaves both or neither. Events are emitted after the commit.
 *
 * The placeholder was written by the loop when the tool returned a
 * `DeferredToolResult`. It is found by `(thread_id, tool_name=callId,
 * role='tool_result')` and `options.owner`, which callers that know the errand
 * must pass, because a parent may reuse a call ID (#950). The `background`
 * marker is cleared so the row stops counting as in-flight.
 *
 * If an owner's placeholder is not stored yet, the result is held until it is
 * (#955). Without an owner, a missing placeholder only queues the wake.
 *
 * Pass `eventBus` to push the recomputed in-flight count to subscribers
 * (`background:count`). The count is always re-derived from `messages`, never
 * decremented, so a client that missed a frame resyncs rather than drifting.
 */
export function resolveDeferredToolResult(
	db: Database,
	threadId: string,
	callId: string,
	content: string,
	isError: boolean,
	siteId: string,
	eventBus?: TypedEventEmitter,
	/** Metadata merged onto the row with the result (e.g. `mcp_calls`, #682). */
	extraMetadata?: Record<string, unknown>,
	options: {
		owner?: BackgroundPlaceholderOwner;
		/** The host stopped before the background tool finished. */
		interrupted?: boolean;
		/** False stores the result without waking the thread. */
		wake?: boolean;
	} = {},
): void {
	const { owner, interrupted = false, wake = true } = options;
	withTx(db, () => {
		const row = findBackgroundPlaceholderDeliveryState(db, threadId, callId, owner);
		if (!row && owner) {
			holdEarlyBackgroundResult(
				db,
				threadId,
				owner,
				{ content, is_error: isError, ...(extraMetadata ? { metadata: extraMetadata } : {}) },
				!wake || interrupted,
				siteId,
			);
			return;
		}
		if (row) {
			// Drop the `background` key rather than setting it false: the in-flight
			// query counts rows that CARRY the marker, and writeMessageMetadata merges
			// (so it could never remove a key). Stamp `background_delivered` in its
			// place so delivery is durable on the row itself — the dispatcher's
			// clobber guard keys on proof-of-delivery, not on the in-flight marker
			// having been present (#220: a placeholder that missed its stamp must
			// still be resolvable). Any sibling metadata is preserved.
			const { background: _wasBackground, ...rest } = readMessageMetadata(db, row.id) ?? {};
			// #1099: keep the text the model already saw and the delivery instant, so the
			// context projects the result as a new message after the cached history instead
			// of rewriting the placeholder in place. A repeat delivery keeps the first stamp.
			const previous = findMessageById(db, row.id);
			const placeholderStamp =
				!row.delivered && previous && typeof rest.background_placeholder !== "string"
					? {
							background_placeholder: previous.content,
							background_delivered_at: backgroundDeliveryInstant(db, threadId),
						}
					: {};
			updateRow(
				db,
				"messages",
				row.id,
				{
					content,
					exit_code: isError ? 1 : 0,
					metadata: JSON.stringify({
						...rest,
						...extraMetadata,
						// An unlabelled row is recognised by its text, which is now replaced.
						...(owner && "auxThread" in owner ? { aux_thread: owner.auxThread } : {}),
						...placeholderStamp,
						background_delivered: true,
					}),
				},
				siteId,
			);
		}
		if (!wake) return;

		// An interrupted tool's wake names its execution too, so that an overtaken cancel can
		// drop it (#1006), but it is not the wake of a tool that finished (#950).
		const payload = JSON.stringify({
			call_id: callId,
			...(owner ? { background: true } : {}),
			...(owner && "executionId" in owner
				? {
						...(interrupted ? {} : { background_tool: true }),
						execution_id: owner.executionId,
					}
				: {}),
		});
		const enqueue = (key: string) =>
			enqueueDurableDispatch(db, threadId, randomUUID(), TOOL_RESULT, payload, key);
		const key = toolResultIdempotencyKey(threadId, callId);
		// A wake row outlives its use, so a reused call ID finds the key taken by an
		// earlier result. Queue this one under its own row. A repeat adds nothing.
		if (!enqueue(key) && row && !row.delivered) enqueue(`${key}:${row.id}`);
	});

	if (eventBus) {
		eventBus.emit("background:count", {
			thread_id: threadId,
			count: countBackgroundToolCallsByThread(db, threadId),
		});
	}
}

type ClientCallRow = Pick<
	DurableWorkRow,
	"id" | "payload" | "claim_state" | "last_error" | "created_at" | "claimed_at" | "consumed_at"
>;

const CLIENT_CALL_COLUMNS =
	"id, payload, claim_state, last_error, created_at, claimed_at, consumed_at";

function clientCallStatus(row: Pick<ClientCallRow, "claim_state" | "last_error">): string {
	if (row.claim_state === "consumed")
		return row.last_error === CLIENT_TOOL_CALL_EXPIRED ? "expired" : "acknowledged";
	if (row.claim_state === "dead_letter") return "expired";
	return row.claim_state;
}

function toClientEntry(row: ClientCallRow): DispatchEntry {
	const payload = JSON.parse(row.payload) as DispatchWorkPayload;
	return {
		message_id: payload.message_id,
		thread_id: payload.thread_id,
		status: clientCallStatus(row),
		claimed_by: payload.connection_id ?? null,
		event_type: payload.event_type,
		event_payload: payload.event_payload,
		created_at: row.created_at,
		modified_at: row.consumed_at ?? row.claimed_at ?? row.created_at,
		durable_work_id: row.id,
		...(payload.inline_owned ? { inline_owned: true } : {}),
		...(payload.relay_owned ? { relay_owned: true } : {}),
		...(payload.relay_request_id ? { relay_request_id: payload.relay_request_id } : {}),
		...(payload.relay_source_site ? { relay_source_site: payload.relay_source_site } : {}),
		...(payload.call_message ? { call_message: payload.call_message } : {}),
		...(payload.turn_messages ? { turn_messages: payload.turn_messages } : {}),
	};
}

function selectClientCalls(db: Database, where: string, params: string[]): DispatchEntry[] {
	return (
		db
			.query(
				`SELECT ${CLIENT_CALL_COLUMNS} FROM durable_work WHERE ${CLIENT_CALL_SCOPE} AND ${where} ORDER BY created_at ASC, rowid ASC`,
			)
			.all(...params) as ClientCallRow[]
	).map(toClientEntry);
}

/** New `payload` of a client call that settles: drops arguments redacted while it ran (#958). */
const SETTLED_CLIENT_PAYLOAD = `CASE WHEN json_extract(payload, '$.erase_when_settled') IS 1
	THEN json_set(payload, '$.event_payload',
		json_set(json_extract(payload, '$.event_payload'), '$.arguments', json('{}')) || '')
	ELSE payload END`;

/** Retire in-flight client tool call rows matching `where` as expired. */
function expireClientCallsWhere(db: Database, where: string, params: string[]): number {
	return db.run(
		`UPDATE durable_work SET claim_state = 'consumed', consumed_at = ?, last_error = ?, claim_token = NULL, claimed_at = NULL,
		   payload = ${SETTLED_CLIENT_PAYLOAD}
		 WHERE ${CLIENT_CALL_SCOPE} AND ${IN_FLIGHT} AND ${where}`,
		[new Date().toISOString(), CLIENT_TOOL_CALL_EXPIRED, ...params],
	).changes;
}

/** Atomic SELECT + expire inside BEGIN IMMEDIATE to prevent TOCTOU races. */
function expireAndReturnClientCalls(
	db: Database,
	where: string,
	params: string[],
): DispatchEntry[] {
	db.exec("BEGIN IMMEDIATE");
	try {
		const expired = selectClientCalls(db, `${IN_FLIGHT} AND ${where}`, params);
		if (expired.length > 0) {
			const ids = expired.map((entry) => entry.message_id);
			expireClientCallsWhere(db, `id IN (${ids.map(() => "?").join(",")})`, ids);
		}
		db.exec("COMMIT");
		return expired;
	} catch (error) {
		try {
			db.exec("ROLLBACK");
		} catch {
			// ROLLBACK may fail if transaction was already rolled back
		}
		throw error;
	}
}

/** One client tool call entry by id, or null when it is gone. */
export function findClientToolCallEntry(db: Database, entryId: string): DispatchEntry | null {
	const row = db
		.query(`SELECT ${CLIENT_CALL_COLUMNS} FROM durable_work WHERE id = ? AND ${CLIENT_CALL_SCOPE}`)
		.get(entryId) as ClientCallRow | null;
	return row ? toClientEntry(row) : null;
}

/** Current status of one client tool call entry, or null when it is gone. */
export function getClientToolCallStatus(db: Database, entryId: string): string | null {
	const row = db
		.query(`SELECT claim_state, last_error FROM durable_work WHERE id = ? AND ${CLIENT_CALL_SCOPE}`)
		.get(entryId) as Pick<ClientCallRow, "claim_state" | "last_error"> | null;
	return row ? clientCallStatus(row) : null;
}

/**
 * True when this connection owned an expired call for the given thread and call ID.
 * The WS result handler checks this only when the sender owns no live dispatch.
 */
export function hasExpiredClientToolCall(
	db: Database,
	threadId: string,
	callId: string,
	connectionId: string,
): boolean {
	const row = db
		.query(
			`SELECT 1 AS hit FROM durable_work
			 WHERE ${CLIENT_CALL_SCOPE}
			   AND json_extract(payload, '$.thread_id') = ?
			   AND json_extract(payload, '$.connection_id') = ?
			   AND ((claim_state = 'consumed' AND last_error = ?) OR claim_state = 'dead_letter')
			   AND json_extract(json_extract(payload, '$.event_payload'), '$.call_id') = ?
			 LIMIT 1`,
		)
		.get(threadId, connectionId, CLIENT_TOOL_CALL_EXPIRED, callId) as { hit: number } | null;
	return row !== null;
}

/**
 * Expire one client tool call entry if it is still in flight. Returns true when
 * this call moved it to `expired`, false when a result already acknowledged it
 * (or someone else expired it). The caller that wins this transition owns the
 * call's single result row (#278): the WS result handler discards a late result
 * for an expired entry, and refuses to persist one for an entry it cannot ack.
 */
export function expireClientToolCallIfInFlight(db: Database, entryId: string): boolean {
	return expireClientCallsWhere(db, "id = ?", [entryId]) > 0;
}

/**
 * Expire one client tool call entry if it is still in flight and report the
 * state it was expired from, decided atomically with the expiry: `pending`
 * means no client had taken it, `processing` that one may be running it. Null
 * when a result already acknowledged it or someone else expired it.
 */
export function expireClientToolCallReportingState(
	db: Database,
	entryId: string,
): "pending" | "processing" | null {
	for (;;) {
		const row = db
			.query(`SELECT claim_state FROM durable_work WHERE id = ? AND ${CLIENT_CALL_SCOPE}`)
			.get(entryId) as { claim_state: string } | null;
		const state = row?.claim_state;
		if (state !== "pending" && state !== "processing") return null;
		// Compare-and-set on the state read: a pending entry taken meanwhile retries.
		if (expireClientCallsWhere(db, "id = ? AND claim_state = ?", [entryId, state]) > 0)
			return state;
	}
}

/** Mark a single in-flight client tool call entry as acknowledged. */
export function acknowledgeClientToolCall(db: Database, entryId: string): void {
	db.run(
		`UPDATE durable_work SET claim_state = 'consumed', consumed_at = ?, last_error = NULL, claim_token = NULL, claimed_at = NULL,
		   payload = ${SETTLED_CLIENT_PAYLOAD}
		 WHERE id = ? AND ${CLIENT_CALL_SCOPE} AND ${IN_FLIGHT}`,
		[new Date().toISOString(), entryId],
	);
}

/**
 * Check if a thread's stopped turn still waits on a client tool call (pending
 * or processing). Counts only calls whose result wakes the thread. A call with
 * a live awaiter (`inline_owned`, `relay_owned`) returns there instead, so it
 * must not hold back the turn: a background call can run for many minutes
 * after the foreground results have landed (#947).
 *
 * A claim runs this under the write lock, so each state is looked up through a
 * partial index that holds no consumed rows (#966).
 */
export function hasPendingClientToolCalls(
	db: Database,
	threadId: string,
	queuedBefore?: string,
): boolean {
	// With `queuedBefore` (#1077), only a call queued before it counts.
	const waitsOn = (state: "pending" | "processing") =>
		`EXISTS (SELECT 1 FROM durable_work
			 WHERE ${CLIENT_CALL_SCOPE} AND claim_state = '${state}' AND json_extract(payload, '$.thread_id') = ?1
			   AND json_extract(payload, '$.inline_owned') IS NOT 1
			   AND json_extract(payload, '$.relay_owned') IS NOT 1
			   AND (?2 IS NULL OR created_at < ?2))`;
	const row = db
		.query(`SELECT ${waitsOn("pending")} OR ${waitsOn("processing")} AS waiting`)
		.get(threadId, queuedBefore ?? null) as { waiting: number };
	return row.waiting === 1;
}

/**
 * True if a connection is holding any in-flight (pending|processing) client
 * tool call. Used by the WS liveness sweep to scope its blast radius: a
 * connection is only force-closed when it has an actual wedged call to free,
 * so a silent-but-idle client (nothing outstanding) is never disturbed.
 */
export function hasInFlightClientToolCallsForConnection(
	db: Database,
	connectionId: string,
): boolean {
	const row = db
		.query(
			`SELECT COUNT(*) AS c FROM durable_work
			 WHERE ${CLIENT_CALL_SCOPE} AND ${IN_FLIGHT} AND json_extract(payload, '$.connection_id') = ?`,
		)
		.get(connectionId) as { c: number };
	return row.c > 0;
}

/**
 * Get all pending/processing client tool calls for a thread, oldest first.
 * Returns the entries (event_payload is JSON-encoded).
 */
export function getPendingClientToolCalls(db: Database, threadId: string): DispatchEntry[] {
	return selectClientCalls(db, `${IN_FLIGHT} AND json_extract(payload, '$.thread_id') = ?`, [
		threadId,
	]);
}

/** Distinct threads holding an unresolved client tool call (boot recovery log). */
export function listThreadsWithPendingClientToolCalls(db: Database): string[] {
	return (
		db
			.query(
				`SELECT DISTINCT json_extract(payload, '$.thread_id') AS thread_id FROM durable_work
				 WHERE ${CLIENT_CALL_SCOPE} AND ${IN_FLIGHT}`,
			)
			.all() as Array<{ thread_id: string }>
	).map((row) => row.thread_id);
}

/**
 * Number of client tool calls a connection has in flight on the client: rows
 * whose `tool:call` frame was sent (`processing`) and that no result, expiry,
 * or cancel has settled yet (#315).
 */
export function countProcessingClientToolCallsForConnection(
	db: Database,
	connectionId: string,
): number {
	const row = db
		.query(
			`SELECT COUNT(*) AS c FROM durable_work
			 WHERE ${CLIENT_CALL_SCOPE} AND claim_state = 'processing' AND json_extract(payload, '$.connection_id') = ?`,
		)
		.get(connectionId) as { c: number } | null;
	return row?.c ?? 0;
}

/**
 * Client tool calls bound to a connection but not yet sent to it, oldest
 * first (#315). These wait in the session host's admission queue.
 */
export function listQueuedClientToolCallsForConnection(
	db: Database,
	connectionId: string,
): DispatchEntry[] {
	return selectClientCalls(
		db,
		"claim_state = 'pending' AND json_extract(payload, '$.connection_id') = ?",
		[connectionId],
	);
}

/**
 * Bind a queued (still `pending`) client tool call to the connection that will
 * run it, without advancing its state or claim time (#315). Queue listing and
 * the connection-close reaper key on `payload.connection_id`, so a call queued
 * under an empty or stale connection id is still found.
 */
export function assignQueuedClientToolCallConnection(
	db: Database,
	entryId: string,
	connectionId: string,
): void {
	db.run(
		`UPDATE durable_work SET payload = json_set(payload, '$.connection_id', ?)
		 WHERE id = ? AND ${CLIENT_CALL_SCOPE} AND claim_state = 'pending'`,
		[connectionId, entryId],
	);
}

/**
 * Expire stale client tool calls that exceeded TTL.
 * Returns the list of expired entries.
 * Atomic SELECT + UPDATE inside BEGIN IMMEDIATE to prevent TOCTOU races.
 *
 * A `processing` row ages from `claimed_at`, the moment `tool:call` was sent,
 * so time spent in the session host's admission queue (#315) never counts
 * against execution. A `pending` row (never sent) ages from `created_at`, or
 * from the last restart that cut it off from its client (`unbound_at`), so a
 * satellite gets the full TTL to return after a restart.
 *
 * `excludeThreadIds` skips entries whose thread is in the set. The TTL clock
 * does not reset after dispatch, so a call that legitimately holds for a
 * passenger — a human deliberating at a permission gate, a slow local exec —
 * burns the same window as a genuinely stuck call. The expiry scan passes the
 * threads that still have a live client session here so those calls aren't
 * reaped out from under a connected client; a dead connection has no entry in
 * the set and expires as before. Liveness is defined in `delegation.ts`
 * (`getClientSessions`), which lives above `core` in the dep graph, so the
 * caller resolves the set and hands it down rather than core reaching up for it.
 *
 * The live-session exemptions cover only calls bound to a connection. A call
 * unbound by a restart may belong to a satellite that never returns, and no
 * disconnect will ever reap it, so another live session on its thread must not
 * keep it (and the results it holds back) waiting forever (#947).
 * `awaitedThreadIds` exempts threads whose running loop times its own calls,
 * bound or not. `awaitedEntryIds` exempts single calls whose in-process awaiter
 * (a background tool run) is still timing them, after the thread's loop has
 * ended its turn and its session may look dead.
 */
export function expireClientToolCalls(
	db: Database,
	ttlMs: number,
	threadId?: string,
	excludeThreadIds?: readonly string[],
	excludeChildrenOfThreadIds?: readonly string[],
	awaitedThreadIds?: readonly string[],
	awaitedEntryIds?: readonly string[],
): DispatchEntry[] {
	const cutoff = new Date(Date.now() - ttlMs).toISOString();
	const threadExpr = "json_extract(payload, '$.thread_id')";
	const unbound = "json_extract(payload, '$.connection_id') IS NULL";
	const conditions = [
		"(CASE WHEN claim_state = 'processing' THEN COALESCE(claimed_at, created_at) ELSE COALESCE(json_extract(payload, '$.unbound_at'), created_at) END) < ?",
	];
	const params: string[] = [cutoff];
	if (threadId) {
		conditions.push(`${threadExpr} = ?`);
		params.push(threadId);
	}
	const excluded = excludeThreadIds?.filter((t) => t.length > 0) ?? [];
	if (excluded.length > 0) {
		conditions.push(`(${unbound} OR ${threadExpr} NOT IN (${excluded.map(() => "?").join(", ")}))`);
		params.push(...excluded);
	}
	// A child (aux) thread's call relayed here from another host waits under
	// its parent's live session (#295); the relayed wait owns its expiry.
	const parents = excludeChildrenOfThreadIds?.filter((t) => t.length > 0) ?? [];
	if (parents.length > 0) {
		conditions.push(
			`(${unbound} OR ${threadExpr} NOT IN (SELECT id FROM threads WHERE parent_thread_id IN (${parents.map(() => "?").join(", ")})))`,
		);
		params.push(...parents);
	}
	const awaited = awaitedThreadIds?.filter((t) => t.length > 0) ?? [];
	if (awaited.length > 0) {
		conditions.push(`${threadExpr} NOT IN (${awaited.map(() => "?").join(", ")})`);
		params.push(...awaited);
	}
	const awaitedEntries = awaitedEntryIds?.filter((id) => id.length > 0) ?? [];
	if (awaitedEntries.length > 0) {
		conditions.push(`id NOT IN (${awaitedEntries.map(() => "?").join(", ")})`);
		params.push(...awaitedEntries);
	}
	return expireAndReturnClientCalls(db, conditions.join(" AND "), params);
}

/**
 * Expire all in-flight (pending|processing) client tool calls bound to a
 * specific connection, returning the affected entries.
 *
 * On WS close, reap the entire connection. On eviction, limit the reap to the
 * lost subscription and its inherited aux calls: the socket can still serve
 * its other threads. Atomic SELECT + UPDATE inside BEGIN IMMEDIATE.
 */
export function expireClientToolCallsForConnection(
	db: Database,
	connectionId: string,
	sessionThreadId?: string,
): DispatchEntry[] {
	const connection = "json_extract(payload, '$.connection_id') = ?";
	if (sessionThreadId === undefined)
		return expireAndReturnClientCalls(db, connection, [connectionId]);
	const thread = "json_extract(payload, '$.thread_id')";
	return expireAndReturnClientCalls(
		db,
		`${connection} AND (${thread} = ? OR ${thread} IN (SELECT id FROM threads WHERE parent_thread_id = ?))`,
		[connectionId, sessionThreadId, sessionThreadId],
	);
}

/**
 * Cancel all in-flight client tool calls for a specific thread. With `queuedBefore` (an ISO
 * time on this host's clock), only calls queued before it (#1077).
 * Returns the count of cancelled entries.
 */
export function cancelClientToolCalls(
	db: Database,
	threadId: string,
	queuedBefore?: string,
): number {
	const onThread = "json_extract(payload, '$.thread_id') = ?";
	return queuedBefore === undefined
		? expireClientCallsWhere(db, onThread, [threadId])
		: expireClientCallsWhere(db, `${onThread} AND created_at < ?`, [threadId, queuedBefore]);
}

/**
 * Bind an in-flight client tool call to a connection and mark it sent
 * (`processing`, claim time = now). Used when (re-)delivering tool calls.
 */
export function updateClaimedBy(db: Database, entryId: string, connectionId: string): void {
	db.run(
		`UPDATE durable_work
		 SET payload = json_set(payload, '$.connection_id', ?), claim_state = 'processing', claimed_at = ?
		 WHERE id = ? AND ${CLIENT_CALL_SCOPE} AND ${IN_FLIGHT}`,
		[connectionId, new Date().toISOString(), entryId],
	);
}

/**
 * Boot recovery for client tool calls: every in-flight call is bound to a
 * connection that died with the previous process, whether or not it was sent.
 * Return them all to `pending`, unbound, so a reconnecting client is
 * re-assigned on its next connection, and start their expiry clock now.
 * Returns the number of entries reset.
 */
export function resetProcessingClientToolCalls(db: Database): number {
	// The inline awaiter did not survive the restart. Replaying its call
	// could repeat a side effect and cannot resume the original caller.
	// v0.0.350 and earlier set no flag on a background or Yard call, but only
	// awaited calls carry this id prefix (#947).
	expireClientCallsWhere(
		db,
		`(json_extract(payload, '$.inline_owned') = 1
		  OR json_extract(json_extract(payload, '$.event_payload'), '$.call_id') GLOB ?)`,
		[`${YARD_CLIENT_CALL_ID_PREFIX}*`],
	);
	return db.run(
		`UPDATE durable_work
		 SET claim_state = 'pending', claim_token = NULL, claimed_at = NULL,
		     payload = json_set(payload, '$.connection_id', NULL, '$.unbound_at', ?)
		 WHERE ${CLIENT_CALL_SCOPE} AND ${IN_FLIGHT}`,
		[new Date().toISOString()],
	).changes;
}

/**
 * Boot recovery for relay-owned client tool calls (#786). The relay awaiter
 * that would have returned their verdict to the producer died with the
 * previous process, and the inbound request may already be consumed, so a
 * redelivered call could repeat a side effect with nowhere to send the
 * result. Expire every in-flight relay-owned call instead and return the
 * entries as they were before expiry (`status` tells a call sent to the
 * client from one that never left the admission queue).
 */
export function expireRelayOwnedClientToolCalls(db: Database): DispatchEntry[] {
	return expireAndReturnClientCalls(db, "json_extract(payload, '$.relay_owned') = 1", []);
}

/** The client tool call enqueued for one relay request, or null (#786). */
export function findClientToolCallByRelayRequest(
	db: Database,
	requestId: string,
): DispatchEntry | null {
	return (
		selectClientCalls(db, "json_extract(payload, '$.relay_request_id') = ?", [requestId])[0] ?? null
	);
}

type DispatchRow = { id: string; payload: string; created_at: string; position: number };

/**
 * In-process sources of live background executions, per database (#1006). A tool whose turn ended
 * before it stored the placeholder has no row yet, so only the runner that holds it can name it.
 */
const liveBackgroundSources = new WeakMap<Database, Set<(threadId: string) => string[]>>();

/**
 * Let a claim record `list(threadId)` among the background tools a thread has in flight, also
 * those without a placeholder. Returns the function that removes the source again.
 */
export function registerLiveBackgroundExecutions(
	db: Database,
	list: (threadId: string) => string[],
): () => void {
	const sources = liveBackgroundSources.get(db) ?? new Set();
	liveBackgroundSources.set(db, sources);
	sources.add(list);
	return () => {
		sources.delete(list);
	};
}

/**
 * The thread's client calls, tool results and background tools that are in flight now. A claim
 * runs this under the write lock, so each stored part is found through a partial index (#966).
 */
function findOlderWork(db: Database, threadId: string): OlderWork {
	const inState = (state: "pending" | "processing") =>
		db
			.query(
				`SELECT id FROM durable_work
				 WHERE ${DISPATCH_SCOPE} AND claim_state = '${state}' AND json_extract(payload, '$.thread_id') = ?
				   AND json_extract(payload, '$.event_type') IN ('${CLIENT_TOOL_CALL}', '${TOOL_RESULT}')`,
			)
			.all(threadId) as Array<{ id: string }>;
	const background = new Set(listRunningBackgroundExecutions(db, threadId));
	for (const list of liveBackgroundSources.get(db) ?? []) {
		for (const id of list(threadId)) background.add(id);
	}
	return {
		rows: [...inState("pending"), ...inState("processing")].map((row) => row.id),
		background: [...background],
	};
}

/** Claim the selected rows, pending or kept unwritten, under fresh claim tokens. */
function claimDispatchRows(
	db: Database,
	threadId: string,
	rows: DispatchRow[],
	claimedBy: string,
	now: string,
): DispatchEntry[] {
	const entries: DispatchEntry[] = [];
	const unrecorded = rows.filter((row) => {
		const payload = parseObject(row.payload);
		return payload.client_id !== undefined && payload.older === undefined;
	});
	if (unrecorded.length > 0) {
		const older = JSON.stringify(findOlderWork(db, threadId));
		for (const row of unrecorded) {
			db.run(
				"UPDATE durable_work SET payload = json_set(payload, '$.older', json(?)) WHERE id = ?",
				[older, row.id],
			);
		}
	}
	for (const row of rows) {
		const token = randomUUID();
		db.prepare(
			"UPDATE durable_work SET claim_state = 'processing', claim_token = ?, claimed_at = ?, attempt_count = attempt_count + 1, payload = json_remove(payload, '$.after_cancel') WHERE id = ? AND claim_state IN ('pending', 'processing')",
		).run(token, now, row.id);
		const payload = JSON.parse(row.payload) as DispatchWorkPayload;
		entries.push({
			message_id: payload.message_id,
			thread_id: payload.thread_id,
			event_type: payload.event_type,
			event_payload: payload.event_payload,
			status: "processing",
			claimed_by: claimedBy,
			created_at: row.created_at,
			modified_at: now,
			durable_work_id: row.id,
			...(payload.client_id !== undefined &&
				payload.client_seq !== undefined && {
					sent_as: { client_id: payload.client_id, client_seq: payload.client_seq },
				}),
			...(payload.event_type === "user_message" &&
				payload.client_id === undefined &&
				!payload.no_client &&
				!payload.unnumbered && { sender_unknown: true }),
			durable_claim_token: token,
		});
	}
	return entries;
}

/** Claimed notifications whose message could not be written, per database and thread. */
const unwrittenNotifications = new WeakMap<Database, Map<string, Set<string>>>();

/**
 * Keep a claimed notification whose message could not be written (#960). The row
 * stays `processing`, so it neither wakes the thread nor spins the drain loop,
 * and the thread's next claim takes it again. This is held in memory because the
 * database has just refused a write. A restart returns the row to `pending`.
 */
export function keepUnwrittenNotification(db: Database, entry: DispatchEntry): void {
	if (!entry.durable_work_id) return;
	const threads = unwrittenNotifications.get(db) ?? new Map<string, Set<string>>();
	unwrittenNotifications.set(db, threads);
	const ids = threads.get(entry.thread_id) ?? new Set<string>();
	threads.set(entry.thread_id, ids.add(entry.durable_work_id));
}

/** Durable row ids kept by {@link keepUnwrittenNotification} for a thread, as a JSON array. */
export function unwrittenNotificationIds(db: Database, threadId: string): string {
	return JSON.stringify([...(unwrittenNotifications.get(db)?.get(threadId) ?? [])]);
}

/**
 * Stop keeping these rows, so that releasing the thread's claims returns them to
 * `pending`. Only for a turn that will be retried with a backoff (#963).
 */
export function releaseKeptNotifications(
	db: Database,
	threadId: string,
	entries: DispatchEntry[],
): void {
	forgetUnwritten(db, threadId, entries);
}

function forgetUnwritten(db: Database, threadId: string, entries: DispatchEntry[]): void {
	const threads = unwrittenNotifications.get(db);
	const ids = threads?.get(threadId);
	if (!threads || !ids) return;
	for (const entry of entries) if (entry.durable_work_id) ids.delete(entry.durable_work_id);
	if (ids.size === 0) threads.delete(threadId);
}

/** True for the wake of a cache-warm poke, whose turn runs without tools. */
function isWarmPokeWake(row: DispatchRow): boolean {
	const payload = parseObject(row.payload);
	return (
		payload.event_type === "notification" &&
		parseObject(payload.event_payload).type === "cache_warm_poke"
	);
}

function claimPendingWhere(
	db: Database,
	threadId: string,
	claimedBy: string,
	scope: string,
	/** Claim for a dispatched turn: it needs a wake of its own, and held tool results are none. */
	forTurn = false,
): DispatchEntry[] {
	const now = new Date().toISOString();
	db.exec("BEGIN IMMEDIATE");
	try {
		// Selected apart, so each finds its rows through an index: a claim holds the write lock (#962).
		const select = (condition: string, ...params: string[]) =>
			db
				.query(
					`SELECT id, payload, created_at, rowid AS position FROM durable_work
					 WHERE ${scope} AND ${condition} AND ${NOT_HELD_FOR_EXTERNAL_TURN} AND json_extract(payload, '$.thread_id') = ?
					   AND ${claimableNow(db, threadId)}
					 ORDER BY created_at, rowid`,
				)
				.all(...params, threadId) as DispatchRow[];
		const pending = select("claim_state = 'pending'");
		const waits = (row: DispatchRow) => parseObject(row.payload).after_cancel === true;
		const wakes = pending.filter((row) => !waits(row));
		const held =
			forTurn &&
			(wakes.length === 0 ||
				(wakes.every(
					(row) => (JSON.parse(row.payload) as DispatchWorkPayload).event_type === TOOL_RESULT,
				) &&
					hasPendingClientToolCalls(db, threadId)));
		// A notification kept from an earlier turn (#960) or a cancel (#993) rides along but
		// starts no turn. It needs a turn that can act on it, so cache-warm pokes leave it
		// for the next one (#962).
		const keptIds = unwrittenNotifications.get(db)?.get(threadId) ?? [];
		const takesKept = !held && !(forTurn && wakes.every(isWarmPokeWake));
		// One lookup per id: for a list, SQLite may scan every dispatch row instead.
		const kept = takesKept
			? [
					...[...keptIds].flatMap((id) => select("claim_state = 'processing' AND id = ?", id)),
					...pending.filter(waits),
				]
			: [];
		const rows = [...kept, ...wakes].sort((a, b) =>
			a.created_at === b.created_at
				? a.position - b.position
				: a.created_at < b.created_at
					? -1
					: 1,
		);
		const entries = held ? [] : claimDispatchRows(db, threadId, rows, claimedBy, now);
		db.exec("COMMIT");
		forgetUnwritten(db, threadId, entries);
		return entries;
	} catch (error) {
		try {
			db.exec("ROLLBACK");
		} catch {}
		throw error;
	}
}

/**
 * Claim all pending messages for a thread. Returns the claimed entries and marks
 * them as 'processing' under a fresh claim token.
 * Skips client_tool_call entries — they wait for client execution.
 * Claims nothing while {@link hasPending} is holding tool results back. Also
 * takes notifications an earlier turn could not write (#960), unless only
 * cache-warm pokes woke the thread (#962).
 */
export function claimPending(db: Database, threadId: string, claimedBy: string): DispatchEntry[] {
	const entries = claimPendingWhere(db, threadId, claimedBy, EXECUTOR_SCOPE, true);
	noteTurnClaim(db, threadId, entries);
	return entries;
}

/**
 * Claim ONLY the pending `notification` entries for a thread.
 *
 * A nested aux loop owns its thread for the whole invocation, so the main
 * dispatcher refuses to claim for it (#294). The nested loop drains its own
 * notifications between turns through this narrower claim: `tool_result`
 * re-wakes, user messages, and client-tool calls stay untouched because the
 * inline client-tool resolver and the dispatcher own those.
 */
export function claimPendingNotifications(
	db: Database,
	threadId: string,
	claimedBy: string,
): DispatchEntry[] {
	return claimPendingWhere(
		db,
		threadId,
		claimedBy,
		`${DISPATCH_SCOPE} AND json_extract(payload, '$.event_type') = 'notification'`,
	);
}

/**
 * Mark a batch of dispatch entries as consumed (dispatch complete). Claimed
 * entries retire under their claim token; bare message ids retire whichever
 * in-flight executor row carries that message id.
 */
export function acknowledgeBatch(db: Database, entries: DispatchEntry[] | string[]): void {
	if (entries.length === 0) return;
	if (typeof entries[0] === "string") {
		const ids = entries as string[];
		db.run(
			`UPDATE durable_work SET claim_state = 'consumed', consumed_at = ?, claim_token = NULL, claimed_at = NULL
			 WHERE ${EXECUTOR_SCOPE} AND ${IN_FLIGHT}
			   AND json_extract(payload, '$.message_id') IN (${ids.map(() => "?").join(",")})`,
			[new Date().toISOString(), ...ids],
		);
		return;
	}
	for (const entry of entries as DispatchEntry[])
		if (entry.durable_work_id && entry.durable_claim_token)
			acknowledgeDurableWork(db, entry.durable_work_id, entry.durable_claim_token);
}

/** `last_error` of a message wake whose message has not synced to this host yet (#970). */
const MESSAGE_AWAITING_SYNC_LAST_ERROR = "waiting for the message to sync";
/** How long a message wake waits for its message: longer than a sync backlog of several hours. */
const MESSAGE_SYNC_WAIT_MS = 24 * 60 * 60_000;
/** `last_error` of a message wake that stopped waiting. `workspool redrive` puts it back. */
const MESSAGE_SYNC_WAIT_ENDED_LAST_ERROR = "the message did not sync within 24 hours";

/**
 * Take claimed user messages a turn cannot read out of its input (#970). A message
 * that is not here yet is parked as a dead letter, so only its own wake waits, until
 * {@link reopenMessagesAwaitingSync} finds it. A deleted message is acknowledged and
 * wakes nothing. Returns the entries left, and how many were parked.
 */
export function setAsideUnreadableMessages(
	db: Database,
	entries: DispatchEntry[],
): { input: DispatchEntry[]; parked: number } {
	const waiting: DispatchEntry[] = [];
	const deleted: DispatchEntry[] = [];
	for (const entry of entries) {
		if (entry.event_type !== "user_message") continue;
		const message = findMessageById(db, entry.message_id);
		if (!message) waiting.push(entry);
		else if (message.deleted) deleted.push(entry);
	}
	if (waiting.length + deleted.length === 0) return { input: entries, parked: 0 };
	withTx(db, () => {
		for (const entry of waiting) {
			if (!entry.durable_work_id || !entry.durable_claim_token) continue;
			deadLetterClaimedDurableWork(
				db,
				entry.durable_work_id,
				entry.durable_claim_token,
				MESSAGE_AWAITING_SYNC_LAST_ERROR,
			);
		}
		acknowledgeBatch(db, deleted);
	});
	const aside = new Set([...waiting, ...deleted]);
	return { input: entries.filter((entry) => !aside.has(entry)), parked: waiting.length };
}

/** `last_error` of work for a thread whose row has not synced to this host yet (#971). */
const THREAD_AWAITING_SYNC_LAST_ERROR = "waiting for the thread to sync";
/** `last_error` of work that stopped waiting for its thread. `workspool redrive` puts it back. */
const THREAD_SYNC_WAIT_ENDED_LAST_ERROR = "the thread did not sync within 24 hours";

/**
 * Park claimed work for a thread whose row is not here yet (#971). Without the row
 * this host cannot tell an aux thread from a main one, so nothing runs: each entry
 * waits as a dead letter until {@link reopenMessagesAwaitingSync} finds the row.
 * Other threads are not held up. Returns how many were parked.
 */
export function parkClaimsAwaitingThread(db: Database, entries: DispatchEntry[]): number {
	let parked = 0;
	withTx(db, () => {
		for (const entry of entries) {
			if (!entry.durable_work_id || !entry.durable_claim_token) continue;
			if (
				deadLetterClaimedDurableWork(
					db,
					entry.durable_work_id,
					entry.durable_claim_token,
					THREAD_AWAITING_SYNC_LAST_ERROR,
				)
			)
				parked++;
		}
	});
	return parked;
}

/**
 * Return parked wakes whose message, or for #971 whose thread, is here now to
 * `pending`, also one whose wait ended. Returns their threads.
 */
export function reopenMessagesAwaitingSync(db: Database): string[] {
	const reopen = `UPDATE durable_work SET claim_state = 'pending', last_error = NULL, dead_lettered_at = NULL, expires_at = NULL
		 WHERE ${EXECUTOR_SCOPE} AND claim_state = 'dead_letter' AND last_error IN (?, ?)`;
	const returning = "RETURNING json_extract(payload, '$.thread_id') AS thread_id";
	const messages = db
		.query(
			`${reopen}
			   AND EXISTS (SELECT 1 FROM messages m WHERE m.id = json_extract(durable_work.payload, '$.message_id'))
			 ${returning}`,
		)
		.all(MESSAGE_AWAITING_SYNC_LAST_ERROR, MESSAGE_SYNC_WAIT_ENDED_LAST_ERROR) as Array<{
		thread_id: string;
	}>;
	const threads = db
		.query(
			`${reopen}
			   AND EXISTS (SELECT 1 FROM threads t WHERE t.id = json_extract(durable_work.payload, '$.thread_id'))
			 ${returning}`,
		)
		.all(THREAD_AWAITING_SYNC_LAST_ERROR, THREAD_SYNC_WAIT_ENDED_LAST_ERROR) as Array<{
		thread_id: string;
	}>;
	return [...new Set([...messages, ...threads].map((row) => row.thread_id))];
}

/**
 * End the wait of wakes parked longer than {@link MESSAGE_SYNC_WAIT_MS} for their
 * message or their thread, so the caller can log each once. Each stays a dead
 * letter for the rest of its retention: a row that arrives in that time still
 * wakes the thread, and `workspool redrive` can run it too.
 */
export function endMessageSyncWaits(
	db: Database,
	nowMs = Date.now(),
): Array<{ message_id: string; thread_id: string; awaiting: "message" | "thread" }> {
	const cutoff = new Date(nowMs - MESSAGE_SYNC_WAIT_MS).toISOString();
	const end = (ended: string, waiting: string) =>
		db
			.query(
				`UPDATE durable_work SET last_error = ?
				 WHERE ${EXECUTOR_SCOPE} AND claim_state = 'dead_letter' AND last_error = ? AND dead_lettered_at <= ?
				 RETURNING json_extract(payload, '$.message_id') AS message_id, json_extract(payload, '$.thread_id') AS thread_id`,
			)
			.all(ended, waiting, cutoff) as Array<{ message_id: string; thread_id: string }>;
	return [
		...end(MESSAGE_SYNC_WAIT_ENDED_LAST_ERROR, MESSAGE_AWAITING_SYNC_LAST_ERROR).map((row) => ({
			...row,
			awaiting: "message" as const,
		})),
		...end(THREAD_SYNC_WAIT_ENDED_LAST_ERROR, THREAD_AWAITING_SYNC_LAST_ERROR).map((row) => ({
			...row,
			awaiting: "thread" as const,
		})),
	];
}

/** Whether any wake is parked for its message or its thread, also past the end of its wait. */
export function hasMessagesAwaitingSync(db: Database): boolean {
	return (
		db
			.query(
				`SELECT 1 FROM durable_work WHERE ${EXECUTOR_SCOPE} AND claim_state = 'dead_letter' AND last_error IN (?, ?, ?, ?) LIMIT 1`,
			)
			.get(
				MESSAGE_AWAITING_SYNC_LAST_ERROR,
				MESSAGE_SYNC_WAIT_ENDED_LAST_ERROR,
				THREAD_AWAITING_SYNC_LAST_ERROR,
				THREAD_SYNC_WAIT_ENDED_LAST_ERROR,
			) !== null
	);
}

/**
 * Release only this thread's abandoned executor dispatch claims after a
 * yielded or failed loop. Client tool calls keep their own lifecycle: a
 * `processing` call is still out on the client. A notification that could not be
 * written stays kept: returning it to `pending` would wake the thread again at
 * once for as long as the write fails (#960).
 */
export function resetProcessingDurableDispatchForThread(db: Database, threadId: string): number {
	return db.run(
		`UPDATE durable_work
		 SET claim_state = 'pending', claim_token = NULL, claimed_at = NULL
		 WHERE ${EXECUTOR_SCOPE}
		   AND claim_state = 'processing'
		   AND json_extract(payload, '$.thread_id') = ?
		   AND id NOT IN (SELECT value FROM json_each(?))`,
		[threadId, unwrittenNotificationIds(db, threadId)],
	).changes;
}

/**
 * Check if a thread has any pending (unclaimed) dispatch rows that the
 * executor should drain. Excludes client_tool_call entries — those are
 * waiting for client execution, not executor work, and would otherwise cause
 * the drain loop to spin (claimPending skips them, but the loop re-enters
 * while hasPending still reports true). See hasPendingClientToolCalls for the
 * client side.
 *
 * `tool_result` rows alone do not count while the turn still waits on another
 * client call (#947): resuming then would run inference with an unanswered
 * tool call. A user message or notification still runs at once and takes the
 * held results with it. Background results do not count while a scheduled run is
 * live on the thread ({@link holdBackgroundWakes}), nor do notifications that a cancel
 * left for the next turn ({@link cancelQueuedWork}).
 */
export function hasPending(db: Database, threadId: string): boolean {
	const row = db
		.query(
			`SELECT COUNT(*) AS c, SUM(json_extract(payload, '$.event_type') IS NOT '${TOOL_RESULT}') AS other
			 FROM durable_work
			 WHERE ${EXECUTOR_SCOPE} AND claim_state = 'pending' AND json_extract(payload, '$.thread_id') = ?
			   AND ${WAKES_THREAD} AND ${claimableNow(db, threadId)}`,
		)
		.get(threadId) as { c: number; other: number | null };
	if (row.c === 0) return false;
	return (row.other ?? 0) > 0 || !hasPendingClientToolCalls(db, threadId);
}

/**
 * SQL condition: the dispatch row's thread is a foreground aux thread (#1071). The dispatcher
 * never claims work on one, because the nested loop that owns it runs inside its parent's
 * turn. A background aux, whose seed names its parent, is the dispatcher's, and a thread
 * whose row has not synced is parked by it (#971), so neither matches.
 */
const ON_FOREGROUND_AUX_THREAD = `EXISTS (SELECT 1 FROM threads t
	 WHERE t.id = json_extract(durable_work.payload, '$.thread_id') AND t.agent_id IS NOT NULL)
 AND NOT EXISTS (SELECT 1 FROM messages m
	 WHERE m.thread_id = json_extract(durable_work.payload, '$.thread_id')
	   AND m.role = 'user' AND m.deleted = 0
	   AND json_extract(CASE WHEN json_valid(m.metadata) THEN m.metadata END, '$.background_parent.call_id') IS NOT NULL)`;

/**
 * Distinct threads holding a pending dispatch row (boot re-dispatch). A foreground aux
 * thread is left out: no dispatch claims its work, so it would be found at every start (#1071).
 */
export function listThreadsWithPendingDispatch(db: Database): string[] {
	return (
		db
			.query(
				`SELECT DISTINCT json_extract(payload, '$.thread_id') AS thread_id FROM durable_work
				 WHERE ${DISPATCH_SCOPE} AND claim_state = 'pending' AND ${WAKES_THREAD}
				   AND NOT (${ON_FOREGROUND_AUX_THREAD})`,
			)
			.all() as Array<{ thread_id: string }>
	).map((row) => row.thread_id);
}

/** `last_error` of a re-wake retired because nothing can ever claim it (#1071). */
const UNCLAIMABLE_AUX_WAKE_RETIRED = "no loop takes the wake of a foreground aux thread";

/**
 * Retire pending client-result wakes of foreground aux threads at boot (#1071). Nothing
 * claims one: the dispatcher skips the thread, and its nested loop reads each result inline
 * from `messages` and consumes the wake itself. Builds before v0.0.352 queued a wake for
 * every answered aux call; one the loop did not consume (an abort, a crash, or a call sent
 * again after a restart) stayed pending. A crash between storing a result and consuming its
 * wake leaves one too. The row holds only the call ID; the result is in `messages`. Wakes of
 * background tools and held results are left alone. Returns how many were retired.
 */
export function retireUnclaimableAuxToolResults(db: Database): number {
	return db.run(
		`UPDATE durable_work
		 SET claim_state = 'consumed', consumed_at = ?, last_error = ?, claim_token = NULL, claimed_at = NULL
		 WHERE ${EXECUTOR_SCOPE} AND claim_state = 'pending'
		   AND json_extract(payload, '$.event_type') = '${TOOL_RESULT}'
		   AND json_extract(json_extract(payload, '$.event_payload'), '$.background_tool') IS NULL
		   AND json_extract(json_extract(payload, '$.event_payload'), '$.background') IS NULL
		   AND ${ON_FOREGROUND_AUX_THREAD}`,
		[new Date().toISOString(), UNCLAIMABLE_AUX_WAKE_RETIRED],
	).changes;
}

/**
 * Retire the pending `tool_result` re-wake for one `(thread_id, call_id)`.
 *
 * The normal client-tool track leaves this to the generic dispatcher: the loop
 * stops, `enqueueToolResult` queues a re-wake, and `claimPending` consumes it.
 * A NESTED loop (an aux invocation, #201) has no re-wake path — it resolves the
 * tool inline and keeps running — so nothing would ever claim the row. Left
 * pending it becomes a phantom wakeup that never expires (`dispatch_message`
 * carries a null TTL) and that crash-recovery re-dispatches on the next boot,
 * accumulating one row per inline tool call for the aux thread's lifetime
 * (#253). The inline resolver calls this to close the entry it will never use.
 */
export function acknowledgeToolResultForCall(db: Database, threadId: string, callId: string): void {
	consumePendingDispatchByIdempotencyKey(db, toolResultIdempotencyKey(threadId, callId));
}

/** SQL for the user messages that a cancel retires, and its parameters. */
function beforeCancel(boundary?: CancelBoundary): {
	where: string;
	params: Array<string | number>;
} {
	const numbered = "json_extract(payload, '$.unnumbered') IS NULL";
	const clientId = "json_extract(payload, '$.client_id')";
	if (!boundary) return { where: `${numbered} AND ${clientId} IS NULL`, params: [] };
	return {
		where: `${numbered} AND (${clientId} IS NOT ? OR json_extract(payload, '$.client_seq') <= ?)`,
		params: [boundary.client_id, boundary.last_seq],
	};
}

/** Retire user messages in `state` that match `where`, and collect the numbered ones. */
function retireMessages(
	db: Database,
	threadId: string,
	state: "pending" | "processing",
	where: string,
	params: Array<string | number>,
	cancelled: NumberedMessage[],
): number {
	const rows = db
		.query(
			`UPDATE durable_work SET claim_state = 'consumed', consumed_at = ?, claim_token = NULL, claimed_at = NULL,
			   payload = json_set(payload, '$.cancelled', json('true'))
			 WHERE ${EXECUTOR_SCOPE} AND claim_state = ? AND json_extract(payload, '$.thread_id') = ?
			   AND json_extract(payload, '$.event_type') = 'user_message' AND ${where}
			 RETURNING json_extract(payload, '$.client_id') AS client_id, json_extract(payload, '$.client_seq') AS client_seq`,
		)
		.all(new Date().toISOString(), state, threadId, ...params) as Array<{
		client_id: string | null;
		client_seq: number;
	}>;
	for (const { client_id, client_seq } of rows) {
		if (client_id !== null) cancelled.push({ client_id, client_seq });
	}
	return rows.length;
}

/**
 * Keep everything queued on a thread from starting a turn after its user cancelled it
 * (#993), whether it is `pending` or claimed by a run: a yield, a retry or a restart
 * would return a claim to `pending` (#978).
 *
 * User messages and `tool_result` wakes are retired; their text stays in `messages` for
 * the next turn. A notification's text exists only in its row and nobody may report it
 * again, so it stays queued and joins the next turn without starting one. So does a
 * background result still held for its placeholder (#955), unless the placeholder is stored
 * first (#998). Cache-warm pokes are dropped.
 *
 * The queue has no order between a message and a cancel, because they arrive on different
 * connections, so `boundary` supplies it: messages the cancelling client sent after it are
 * kept. Other clients' messages go by the order the daemon handled them in. Without a
 * boundary (an older client) no client's message is retired, since any of them may be newer
 * than the cancel. One from a client that does not number its messages is never retired: that
 * client would not understand that its message was dropped.
 *
 * `waitingTurn` is what {@link findWaitingTurnMessages} found before the cancel. Those messages
 * are marked, so a client that was disconnected learns of the cancel after a restart.
 *
 * `queuedBefore` (an ISO time on this host's clock, which stamps every dispatch row's
 * `created_at`) leaves alone what reached the queue at or after it: a stop forwarded from
 * another host without a boundary covers only what this host had before it (#1077).
 *
 * `othersQueuedBefore` (same clock) is for a forwarded stop with a boundary, which can arrive
 * late: another client's waiting message is retired only if it was queued before it. What a run
 * had claimed is part of the stopped run and is retired as before.
 *
 * Returns how many user messages were waiting in the queue, how many a run had claimed, and
 * the numbered ones among them.
 */
export function cancelQueuedWork(
	db: Database,
	threadId: string,
	boundary?: CancelBoundary,
	waitingTurn: NumberedMessage[] = [],
	queuedBefore?: string,
	othersQueuedBefore?: string,
): { queued: number; claimed: number; cancelled: NumberedMessage[] } {
	const now = new Date().toISOString();
	const onThread = "json_extract(payload, '$.thread_id') = ?";
	const eventType = "json_extract(payload, '$.event_type')";
	const cancel = beforeCancel(boundary);
	const older = queuedBefore === undefined ? "" : " AND created_at < ?";
	const olderParams = queuedBefore === undefined ? [] : [queuedBefore];
	const where = `${cancel.where}${older}`;
	const params = [...cancel.params, ...olderParams];
	const cancelled: NumberedMessage[] = [];
	return withTx(db, () => {
		for (const { client_id, client_seq } of waitingTurn) {
			db.run(
				`UPDATE durable_work SET payload = json_set(payload, '$.cancelled', json('true'))
				 WHERE ${EXECUTOR_SCOPE} AND claim_state = 'consumed' AND ${onThread}
				   AND json_extract(payload, '$.client_id') = ? AND json_extract(payload, '$.client_seq') = ?`,
				[threadId, client_id, client_seq],
			);
		}
		db.run(
			`UPDATE durable_work SET claim_state = 'consumed', consumed_at = ?, claim_token = NULL, claimed_at = NULL
			 WHERE ${EXECUTOR_SCOPE} AND ${IN_FLIGHT} AND ${onThread} AND ${eventType} IS NOT 'user_message'
			   AND (${eventType} IS NOT 'notification'
			     OR json_extract(json_extract(payload, '$.event_payload'), '$.type') IS 'cache_warm_poke')${older}`,
			[now, threadId, ...olderParams],
		);
		// A notification held for an external turn is in flight too: it waits for the thread's
		// next turn after the cancel like any other (#993).
		db.run(
			`UPDATE durable_work SET payload = json_set(payload, '$.after_cancel', json('true'))
			 WHERE ${EXECUTOR_SCOPE} AND ${IN_FLIGHT} AND ${onThread}
			   AND ${eventType} = 'notification' AND ${NOT_AFTER_CANCEL}${older}`,
			[threadId, ...olderParams],
		);
		const pending =
			boundary && othersQueuedBefore !== undefined
				? {
						where: `${where} AND (json_extract(payload, '$.client_id') IS ? OR created_at < ?)`,
						params: [...params, boundary.client_id, othersQueuedBefore],
					}
				: { where, params };
		const queued = retireMessages(
			db,
			threadId,
			"pending",
			pending.where,
			pending.params,
			cancelled,
		);
		const claimed = retireMessages(db, threadId, "processing", where, params, cancelled);
		// A platform message relayed before the cancel would start a turn once its row is
		// claimed, reopened after its thread syncs, or taken back from a peer (#1006). It has no
		// client number, so only its arrival here orders it against the stop.
		const intake = retireIntakeForThread(db, threadId, othersQueuedBefore ?? queuedBefore, now);
		return { queued: queued + intake, claimed, cancelled };
	});
}

/**
 * Durable row id of the newest queued user message that a cancel would retire, or null (#998).
 * With `queuedBefore`, only one queued before it (#1077).
 */
export function findNewestMessageToCancel(
	db: Database,
	threadId: string,
	boundary?: CancelBoundary,
	queuedBefore?: string,
): string | null {
	const { where, params } = beforeCancel(boundary);
	const older = queuedBefore === undefined ? "" : " AND created_at < ?";
	const row = db
		.query(
			`SELECT id FROM durable_work
			 WHERE ${EXECUTOR_SCOPE} AND ${IN_FLIGHT} AND json_extract(payload, '$.thread_id') = ?
			   AND json_extract(payload, '$.event_type') = 'user_message' AND ${where}${older}
			 ORDER BY created_at DESC, rowid DESC LIMIT 1`,
		)
		.get(threadId, ...params, ...(queuedBefore === undefined ? [] : [queuedBefore])) as {
		id: string;
	} | null;
	return row?.id ?? null;
}

/**
 * Whether the dispatch row of this message reached the queue before `queuedBefore` (#1077). A
 * message with no row left was queued long ago and counts as before.
 */
export function isMessageQueuedBefore(
	db: Database,
	threadId: string,
	messageId: string,
	queuedBefore: string,
): boolean {
	const row = db
		.query(
			`SELECT min(created_at) AS at FROM durable_work
			 WHERE ${EXECUTOR_SCOPE} AND json_extract(payload, '$.thread_id') = ?
			   AND json_extract(payload, '$.message_id') = ?`,
		)
		.get(threadId, messageId) as { at: string | null };
	return row.at === null || row.at < queuedBefore;
}

/**
 * Retire the queued user messages that the boundary's own client numbered up to `last_seq`
 * (#1077). Other clients' messages are kept: they can be newer than the stop. For a stop that
 * spares a newer run, so nothing it covers starts a turn after that run.
 */
export function cancelOwnMessages(
	db: Database,
	threadId: string,
	boundary: CancelBoundary,
): NumberedMessage[] {
	const cancelled: NumberedMessage[] = [];
	withTx(db, () =>
		retireMessages(
			db,
			threadId,
			"pending",
			"json_extract(payload, '$.unnumbered') IS NULL AND json_extract(payload, '$.client_id') = ? AND json_extract(payload, '$.client_seq') <= ?",
			[boundary.client_id, boundary.last_seq],
			cancelled,
		),
	);
	return cancelled;
}

/** The messages stored on the thread's client calls that match `where` (#998). */
function messagesOfCalls(
	db: Database,
	threadId: string,
	where: string,
	params: string[] = [],
): NumberedMessage[] {
	const rows = db
		.query(
			`SELECT json_extract(payload, '$.turn_messages') AS messages FROM durable_work
			 WHERE ${CLIENT_CALL_SCOPE} AND json_extract(payload, '$.thread_id') = ?
			   AND json_extract(payload, '$.turn_messages') IS NOT NULL
			   AND json_extract(payload, '$.turn_ended') IS NULL AND ${where}`,
		)
		.all(threadId, ...params) as Array<{ messages: string }>;
	return rows.flatMap((row) => JSON.parse(row.messages) as NumberedMessage[]);
}

/** A client call that a turn stopped for, and the messages that turn had taken, if known. */
export interface WaitedCall {
	id: string;
	callId: string;
	messages?: NumberedMessage[];
	/** The turn that made it, unless an older daemon queued it (#1010). */
	turnKey?: string;
	/** That turn failed or was parked (#1010). */
	turnEnded?: boolean;
}

type WaitedCallRow = {
	id: string;
	call_id: string;
	messages: string | null;
	turn_key: string | null;
	turn_ended: number | null;
};

function toWaitedCall({ id, call_id, messages, turn_key, turn_ended }: WaitedCallRow): WaitedCall {
	return {
		id,
		callId: call_id,
		...(messages !== null && { messages: JSON.parse(messages) as NumberedMessage[] }),
		...(turn_key !== null && { turnKey: turn_key }),
		...(turn_ended ? { turnEnded: true } : {}),
	};
}

const CALL_ID = "json_extract(json_extract(payload, '$.event_payload'), '$.call_id')";
/** On a tool result: the row of the client call that it answers (#1010). */
const ANSWERED_ENTRY = "json_extract(json_extract(payload, '$.event_payload'), '$.entry_id')";
/** What a client call, or a result that copied them, says about its turn. */
const TURN_COLUMNS = `json_extract(payload, '$.turn_messages') AS messages,
	json_extract(payload, '$.turn_key') AS turn_key, json_extract(payload, '$.turn_ended') AS turn_ended`;
const WAITED_CALL_COLUMNS = `id, ${CALL_ID} AS call_id, ${TURN_COLUMNS}`;
const WAKES_TURN = `json_extract(payload, '$.inline_owned') IS NOT 1
	AND json_extract(payload, '$.relay_owned') IS NOT 1`;

/** A foreground tool result: the call ID it answers, and the call's row if the result names it. */
export interface ResultRef {
	callId: string;
	entryId?: string;
}

/**
 * The calls that these tool results answer, also after a restart (#998). A result names the row
 * of its call and carries what that call stored, so neither pruning nor a clock step changes the
 * answer (#1010).
 *
 * One that names no row was queued by v0.0.356 or earlier, or by a caller without a call row.
 * Calls that share its ID share that one result, so it answers the call that settled last before
 * it was queued and all that settled since (#1002), except those with a result of their own. One
 * still in flight waits for its own answer. An earlier one is over, such as a cancelled call; at
 * the same instant, an expired call counts as the earlier one. A pruned call is left out.
 */
export function findResumedCalls(
	db: Database,
	threadId: string,
	results: ResultRef[],
): WaitedCall[] {
	const named = results.flatMap(({ callId, entryId }) => {
		if (entryId === undefined) return [];
		const row = db
			.query(
				`SELECT ${TURN_COLUMNS} FROM durable_work WHERE kind = 'dispatch_message' AND idempotency_key = ?`,
			)
			.get(toolResultIdempotencyKey(threadId, callId, entryId)) as Omit<
			WaitedCallRow,
			"id" | "call_id"
		> | null;
		return row ? [toWaitedCall({ ...row, id: entryId, call_id: callId })] : [];
	});
	const callIds = results.flatMap((r) => (r.entryId === undefined ? [r.callId] : []));
	if (callIds.length === 0) return named;
	const rows = db
		.query(
			`SELECT ${WAITED_CALL_COLUMNS}, coalesce(consumed_at, '') AS settled_at,
			   last_error IS '${CLIENT_TOOL_CALL_EXPIRED}' AS expired FROM durable_work
			 WHERE ${CLIENT_CALL_SCOPE} AND NOT (${IN_FLIGHT}) AND json_extract(payload, '$.thread_id') = ?
			   AND ${WAKES_TURN} AND ${CALL_ID} IN (SELECT value FROM json_each(?))
			   AND NOT EXISTS (SELECT 1 FROM durable_work AS own WHERE own.kind = 'dispatch_message'
			     AND own.idempotency_key = 'tool-result-of:' || durable_work.id)`,
		)
		.all(threadId, JSON.stringify(callIds)) as Array<
		WaitedCallRow & { settled_at: string; expired: number }
	>;
	const matched = [...new Set(callIds)].flatMap((callId) => {
		const settled = rows.filter((row) => row.call_id === callId);
		if (settled.length < 2) return settled.map(toWaitedCall);
		const result = db
			.query(
				"SELECT created_at FROM durable_work WHERE kind = 'dispatch_message' AND idempotency_key = ?",
			)
			.get(toolResultIdempotencyKey(threadId, callId)) as { created_at: string } | null;
		const before = settled
			.map((row) => row.settled_at)
			.filter((at) => !result || at <= result.created_at)
			.sort();
		const since = before.at(-1) ?? "";
		const answered = settled.some((row) => row.settled_at === since && !row.expired);
		return settled
			.filter(
				(row) => row.settled_at > since || (row.settled_at === since && !(answered && row.expired)),
			)
			.map(toWaitedCall);
	});
	return [...named, ...matched];
}

/** The unanswered client calls that turns of this thread stopped for (#1002). */
export function findCallsWaitedFor(db: Database, threadId: string): WaitedCall[] {
	const rows = db
		.query(
			`SELECT ${WAITED_CALL_COLUMNS} FROM durable_work
			 WHERE ${CLIENT_CALL_SCOPE} AND ${IN_FLIGHT} AND json_extract(payload, '$.thread_id') = ?
			   AND ${WAKES_TURN}`,
		)
		.all(threadId) as WaitedCallRow[];
	return rows.map(toWaitedCall);
}

/**
 * Replace the messages stored on a client call whose turn has taken more since (#1002), or the
 * turn it belongs to, once another turn has taken it over (#1010). The call can be answered
 * already, while its result is queued, so the result's copy is replaced too (#1010). Only these
 * fields change.
 */
export function storeCallMessages(
	db: Database,
	entryId: string,
	messages: NumberedMessage[] | undefined,
	turnKey?: string,
): void {
	const sets: string[] = [];
	const params: string[] = [];
	if (messages) {
		sets.push("'$.turn_messages', json(?)");
		params.push(JSON.stringify(messages));
	}
	if (turnKey) {
		sets.push("'$.turn_key', ?");
		params.push(turnKey);
	}
	if (sets.length === 0) return;
	db.run(
		`UPDATE durable_work SET payload = json_set(payload, ${sets.join(", ")})
		 WHERE (id = ? AND ${CLIENT_CALL_SCOPE})
		   OR (kind = 'dispatch_message' AND idempotency_key = ?)`,
		[...params, entryId, toolResultIdempotencyKey("", "", entryId)],
	);
}

/**
 * Mark client calls whose turn failed or was parked, and their results (#1010). Neither holds a
 * later turn nor continues one, also once the turn's message rows are pruned.
 */
export function storeTurnEnded(db: Database, entryIds: string[]): void {
	if (entryIds.length === 0) return;
	db.run(
		`UPDATE durable_work SET payload = json_set(payload, '$.turn_ended', json('true'))
		 WHERE (${CLIENT_CALL_SCOPE} AND id IN (SELECT value FROM json_each(?1)))
		   OR (kind = 'dispatch_message'
		     AND idempotency_key IN (SELECT 'tool-result-of:' || value FROM json_each(?1)))`,
		[JSON.stringify(entryIds)],
	);
}

/**
 * The numbered messages of a turn that waits for a client tool, or none (#998). A turn that a
 * notification started has none. Read it before a cancel expires the calls. Calls that a failed
 * or parked turn left, and messages whose turn is stored as such, are left out: that turn has
 * ended, and a cancel must not relabel it (#1010).
 */
export function findWaitingTurnMessages(
	db: Database,
	threadId: string,
	queuedBefore?: string,
): NumberedMessage[] {
	// With `queuedBefore` (#1077), only calls and results queued before it say which turn waits:
	// an open turn may be a newer one, so the open turns are not asked.
	const older = queuedBefore === undefined ? "" : " AND created_at < ?";
	const olderParams = queuedBefore === undefined ? [] : [queuedBefore];
	const answered = foregroundResults(db, threadId, `${IN_FLIGHT}${older}`, olderParams);
	if (answered.length === 0 && !hasPendingClientToolCalls(db, threadId, queuedBefore)) return [];
	return [
		...(queuedBefore === undefined ? openTurnMessages(db, threadId) : []),
		...messagesOfCalls(db, threadId, `${IN_FLIGHT}${older}`, olderParams),
		...(answered.length > 0 ? findResumedCalls(db, threadId, answered) : []).flatMap((call) =>
			call.turnEnded ? [] : (call.messages ?? []),
		),
	].filter((m) => findStoredTurnEnd(db, threadId, m) === null);
}

/** Notifications that a cancel left waiting for the thread's next turn (#998). */
export function countWaitingNotifications(db: Database, threadId: string): number {
	const row = db
		.query(
			`SELECT COUNT(*) AS c FROM durable_work
			 WHERE ${EXECUTOR_SCOPE} AND json_extract(payload, '$.thread_id') = ?1
			   AND json_extract(payload, '$.after_cancel') IS NOT NULL
			   AND (claim_state = 'pending'
			     OR (claim_state = 'processing' AND id IN (SELECT value FROM json_each(?2))))`,
		)
		.get(threadId, unwrittenNotificationIds(db, threadId)) as { c: number };
	return row.c;
}

/**
 * What a thread had in flight when a turn began (#998). It is a list of random IDs, not a
 * position or a time: a row ID can be reused once a peer has taken the newest row, and a
 * clock can step back.
 */
export interface OlderWork {
	/** `durable_work` ids of client calls and tool results. */
	rows: string[];
	/** Execution ids of background tools. */
	background: string[];
}

/**
 * What is older than the first turn that took a message the client sent after its cancel, or
 * null when no turn has (#993). Empty for a message that an earlier version claimed.
 */
export function findLaterTurn(
	db: Database,
	threadId: string,
	boundary: CancelBoundary,
): OlderWork | null {
	const row = db
		.query(
			`SELECT json_extract(payload, '$.older') AS older FROM durable_work
			 WHERE ${EXECUTOR_SCOPE} AND claim_state != 'pending'
			   AND json_extract(payload, '$.thread_id') = ? AND json_extract(payload, '$.client_id') = ?
			   AND json_extract(payload, '$.client_seq') > ?
			   AND json_extract(payload, '$.cancelled') IS NULL
			 ORDER BY json_extract(payload, '$.client_seq') LIMIT 1`,
		)
		.get(threadId, boundary.client_id, boundary.last_seq) as { older: string | null } | null;
	if (!row) return null;
	return row.older ? (JSON.parse(row.older) as OlderWork) : { rows: [], background: [] };
}

/**
 * Settle a cancel that a later message overtook (#998): that message has already started a
 * turn, which goes on. What the thread was doing before that turn cannot wake it any more:
 * the client calls queued before it, the results of those calls and of background tools
 * started before it, and the client's own earlier messages, also those the turn has claimed.
 * Everything newer is left alone. Relayed platform intake has no client number, so with
 * `receivedBefore` (this host's clock) intake that reached this host at or after it is left
 * too. Returns the calls to stop on their clients.
 */
export function cancelWorkBefore(
	db: Database,
	threadId: string,
	boundary: CancelBoundary,
	older: OlderWork,
	receivedBefore?: string,
): {
	calls: DispatchEntry[];
	/** A turn was waiting for one of these calls, or for its result to be taken. */
	waitingTurn: boolean;
	queued: number;
	cancelled: NumberedMessage[];
} {
	const onThread = "json_extract(payload, '$.thread_id') = ?";
	const callId = CALL_ID;
	const background = "json_extract(json_extract(payload, '$.event_payload'), '$.background')";
	const own =
		"json_extract(payload, '$.client_id') = ? AND json_extract(payload, '$.client_seq') <= ?";
	const cancelled: NumberedMessage[] = [];
	return withTx(db, () => {
		const rows = JSON.stringify(older.rows);
		const isOld = "id IN (SELECT value FROM json_each(?))";
		const calls = selectClientCalls(db, `${IN_FLIGHT} AND ${isOld}`, [rows]);
		expireClientCallsWhere(db, isOld, [rows]);
		// The result of an old call can be queued after the turn began, so it goes by the call it
		// names. One that names none (v0.0.356 or earlier) goes by its call ID: if that was reused,
		// the newest call decides; both rows exist, so their order is known.
		// A background wake can share the ID of a client call, so it goes by its row or execution.
		const results = db
			.query(
				`UPDATE durable_work SET claim_state = 'consumed', consumed_at = ?, claim_token = NULL, claimed_at = NULL
				 WHERE ${EXECUTOR_SCOPE} AND ${IN_FLIGHT} AND ${onThread}
				   AND json_extract(payload, '$.event_type') = '${TOOL_RESULT}'
				   AND (${isOld}
				     OR (${background} IS NOT 1 AND ${ANSWERED_ENTRY} IN (SELECT value FROM json_each(?)))
				     OR (${background} IS NOT 1 AND ${ANSWERED_ENTRY} IS NULL AND ${callId} IN (
				       SELECT call FROM (
				         SELECT ${callId} AS call, id, max(rowid) FROM durable_work
				         WHERE ${CLIENT_CALL_SCOPE} AND ${onThread} GROUP BY 1)
				       WHERE ${isOld}))
				     OR json_extract(json_extract(payload, '$.event_payload'), '$.execution_id')
				       IN (SELECT value FROM json_each(?)))
				 RETURNING ${background} AS background`,
			)
			.all(
				new Date().toISOString(),
				threadId,
				rows,
				rows,
				threadId,
				rows,
				JSON.stringify(older.background),
			) as Array<{ background: number | null }>;
		const params = [boundary.client_id, boundary.last_seq];
		const queued = retireMessages(db, threadId, "pending", own, params, cancelled);
		retireMessages(db, threadId, "processing", own, params, cancelled);
		// Relayed platform messages have no client number, and the later turn did not take them,
		// so they would start a turn after it (#1006).
		const intake = retireIntakeForThread(db, threadId, receivedBefore);
		return {
			calls,
			waitingTurn:
				calls.some((call) => !call.inline_owned && !call.relay_owned) ||
				results.some((result) => result.background !== 1),
			queued: queued + intake,
			cancelled,
		};
	});
}

/** Where a client's message is in this host's queue, until its row is pruned (#986). */
export function findNumberedMessageState(
	db: Database,
	threadId: string,
	message: NumberedMessage,
): "queued" | "consumed" | "unknown" {
	const row = db
		.query(
			`SELECT claim_state FROM durable_work
			 WHERE ${EXECUTOR_SCOPE} AND json_extract(payload, '$.thread_id') = ?
			   AND json_extract(payload, '$.client_id') = ? AND json_extract(payload, '$.client_seq') = ? LIMIT 1`,
		)
		.get(threadId, message.client_id, message.client_seq) as { claim_state: string } | null;
	if (!row) return "unknown";
	return row.claim_state === "pending" || row.claim_state === "processing" ? "queued" : "consumed";
}

const NUMBERED_ROW = `${EXECUTOR_SCOPE} AND claim_state = 'consumed'
	AND json_extract(payload, '$.thread_id') = ? AND json_extract(payload, '$.client_id') = ?
	AND json_extract(payload, '$.client_seq') = ?`;

/**
 * Remember on the messages' rows that their turn did not complete, for a client that asks after
 * a restart (#1002). The reason is not stored: the thread's alert has it.
 */
export function storeTurnEnd(
	db: Database,
	threadId: string,
	messages: NumberedMessage[],
	outcome: StoredTurnOutcome,
): void {
	for (const { client_id, client_seq } of messages) {
		db.run(
			`UPDATE durable_work SET payload = json_set(payload, '$.turn_outcome', ?) WHERE ${NUMBERED_ROW}`,
			[outcome, threadId, client_id, client_seq],
		);
	}
}

/** What {@link storeTurnEnd} stored for this message, until its row is pruned. */
export function findStoredTurnEnd(
	db: Database,
	threadId: string,
	message: NumberedMessage,
): TurnEnd | null {
	const row = db
		.query(
			`SELECT json_extract(payload, '$.turn_outcome') AS outcome FROM durable_work WHERE ${NUMBERED_ROW} LIMIT 1`,
		)
		.get(threadId, message.client_id, message.client_seq) as {
		outcome: StoredTurnOutcome | null;
	} | null;
	if (!row?.outcome) return null;
	if (row.outcome === "parked") return { outcome: "parked" };
	return {
		outcome: "failed",
		error: "The turn that took this message failed. The thread shows why.",
	};
}

/** Whether a message whose sender is unknown was queued before `since` and is not finished (#986). */
export function hasUnknownSenderQueued(db: Database, threadId: string, since: string): boolean {
	return (
		db
			.query(
				`SELECT 1 FROM durable_work
				 WHERE ${EXECUTOR_SCOPE} AND ${IN_FLIGHT} AND json_extract(payload, '$.thread_id') = ?
				   AND json_extract(payload, '$.event_type') = 'user_message'
				   AND json_extract(payload, '$.client_id') IS NULL
				   AND json_extract(payload, '$.no_client') IS NULL
				   AND json_extract(payload, '$.unnumbered') IS NULL AND created_at < ? LIMIT 1`,
			)
			.get(threadId, since) !== null
	);
}

/** The client results that wait to resume a turn (#986). Background results do not. */
export function findQueuedResults(db: Database, threadId: string): ResultRef[] {
	return foregroundResults(db, threadId, "claim_state = 'pending'");
}

function foregroundResults(
	db: Database,
	threadId: string,
	state: string,
	stateParams: string[] = [],
): ResultRef[] {
	const rows = db
		.query(
			`SELECT ${CALL_ID} AS call_id, ${ANSWERED_ENTRY} AS entry_id FROM durable_work
			 WHERE ${EXECUTOR_SCOPE} AND ${state} AND json_extract(payload, '$.thread_id') = ?
			   AND json_extract(payload, '$.event_type') = '${TOOL_RESULT}'
			   AND json_extract(json_extract(payload, '$.event_payload'), '$.background') IS NOT 1`,
		)
		.all(...stateParams, threadId) as Array<{ call_id: string; entry_id: string | null }>;
	return rows.map((row) => ({ callId: row.call_id, entryId: row.entry_id ?? undefined }));
}

/** Whether a cancel retired this message, until its row is pruned (#993). */
export function isMessageCancelled(
	db: Database,
	threadId: string,
	message: NumberedMessage,
): boolean {
	return (
		db
			.query(
				`SELECT 1 FROM durable_work
				 WHERE ${EXECUTOR_SCOPE} AND claim_state = 'consumed'
				   AND json_extract(payload, '$.thread_id') = ? AND json_extract(payload, '$.client_id') = ?
				   AND json_extract(payload, '$.client_seq') = ?
				   AND json_extract(payload, '$.cancelled') IS NOT NULL LIMIT 1`,
			)
			.get(threadId, message.client_id, message.client_seq) !== null
	);
}

/** Text waiting in `durable_work`, as {@link eraseQueuedText} offers it for matching. */
export interface QueuedText {
	workId: string;
	/** The thread the row wakes. */
	threadId: string;
	/** Set for a notification, whether queued here or on its way to or from a peer. */
	notification?: Record<string, unknown>;
	/** Set for a client tool call. */
	clientCall?: { callId: unknown; toolName: unknown; originCallId: unknown };
	/**
	 * Set for an external wake: the stored messages it triggers on or was assembled
	 * from. A matched external wake is dropped, never rewritten.
	 */
	external?: { messageIds: string[] };
}

/**
 * Notification fields that route, correlate or label it. Every other field may hold
 * text, including fields added later, so it is erased.
 */
const KEPT_NOTIFICATION_FIELDS = new Set([
	"type",
	"event_type",
	"notification_id",
	"correlation_id",
	"source_thread",
	"sender",
	"aux_thread",
	"execution_id",
	"is_error",
	"silent",
]);

function eraseNotification(notification: Record<string, unknown>): Record<string, unknown> {
	const erased: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(notification)) {
		if (KEPT_NOTIFICATION_FIELDS.has(key)) erased[key] = value;
		else if (typeof value === "string") erased[key] = REDACTED_CONTENT;
	}
	return erased;
}

function parseObject(json: unknown): Record<string, unknown> {
	try {
		const value: unknown = typeof json === "string" ? JSON.parse(json) : null;
		return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
	} catch {
		return {};
	}
}

/**
 * Erase the text of queued rows that mention `threadId` and satisfy `matches`
 * (#958). Only `payload` changes: the row keeps its id, key and claim, so a
 * pending wake still runs, a claim still acknowledges and a repeat is still a
 * duplicate. A client call still in flight needs its arguments, so those go when
 * it settles. Call it in the redaction's transaction. Returns the rows matched.
 *
 * Covers this host's `dispatch_message` and `notify_wakeup` rows in every state.
 */
export function eraseQueuedText(
	db: Database,
	threadId: string,
	matches: (queued: QueuedText) => boolean,
	options: { siteId?: string } = {},
): number {
	const rows = db
		.query(
			`SELECT id, kind, payload, claim_state, target_site_id FROM durable_work
			 WHERE kind IN ('dispatch_message', 'notify_wakeup') AND instr(payload, ?) > 0`,
		)
		.all(threadId) as Array<
		Pick<DurableWorkRow, "id" | "kind" | "payload" | "claim_state" | "target_site_id">
	>;
	let erased = 0;
	for (const row of rows) {
		const payload = parseObject(row.payload);
		const queued = { workId: row.id, threadId: String(payload.thread_id) };
		if (row.kind === "notify_wakeup" && isExternalNotifyWakeup(payload)) {
			// Until external wakes are erased precisely, a matched one is dropped: a
			// `payload` key would make it a native wake on this host and on older ones.
			if (!matches({ ...queued, external: { messageIds: externalWakeMessageIds(payload) } }))
				continue;
			// A route host's inbox copy is refused before it goes: eraseExternalWakes does that.
			if (
				options.siteId !== undefined &&
				row.target_site_id === options.siteId &&
				readExternalWakeSend(db, row.id) === null
			)
				continue;
			db.run("DELETE FROM durable_work WHERE id = ?", [row.id]);
			// Step 4: the sender's ledger entry settles `erased` in this transaction.
			settleErasedExternalWake(db, row.id, options.siteId);
			erased++;
			continue;
		}
		let next: Record<string, unknown>;
		if (row.kind === "notify_wakeup") {
			const notification = (payload.payload ?? {}) as Record<string, unknown>;
			if (!matches({ ...queued, notification })) continue;
			next = { ...payload, payload: eraseNotification(notification) };
		} else if (payload.event_type === "notification") {
			const notification = parseObject(payload.event_payload);
			if (!matches({ ...queued, notification })) continue;
			next = { ...payload, event_payload: JSON.stringify(eraseNotification(notification)) };
		} else if (payload.event_type === CLIENT_TOOL_CALL) {
			const call = parseObject(payload.event_payload);
			const clientCall = {
				callId: call.call_id,
				toolName: call.tool_name,
				originCallId: payload.origin_call_id,
			};
			if (!matches({ ...queued, clientCall })) continue;
			next =
				row.claim_state === "pending" || row.claim_state === "processing"
					? { ...payload, erase_when_settled: true }
					: { ...payload, event_payload: JSON.stringify({ ...call, arguments: {} }) };
		} else continue;
		db.run("UPDATE durable_work SET payload = ? WHERE id = ?", [JSON.stringify(next), row.id]);
		erased++;
	}
	return erased;
}

/** Message IDs an external wake names: its triggers and its history's sources. */
function externalWakeMessageIds(payload: Record<string, unknown>): string[] {
	const ids = new Set<string>();
	const collect = (list: unknown, field: string) => {
		if (!Array.isArray(list)) return;
		for (const item of list) {
			const id = (item as Record<string, unknown> | null)?.[field];
			if (typeof id === "string") ids.add(id);
		}
	};
	collect(payload.triggers, "message_id");
	const context = payload.context as Record<string, unknown> | null | undefined;
	collect(context?.history_sources, "id");
	return [...ids];
}

/** What an erasure removed: a thread, stored messages, or repeated-source keys (D7). */
export interface ErasedSources {
	/** A deleted thread: matches a wake for it and one repeating its summary or title. */
	threadId?: string;
	messageIds?: readonly string[];
	/** `thread:<id>` / `memory:<id>` keys, as built by `repeatedSourceKey`. */
	keys?: readonly string[];
}

function repeatedKeysOf(payload: Record<string, unknown>): string[] {
	const repeated = payload.repeated as { keys?: unknown } | null | undefined;
	return Array.isArray(repeated?.keys)
		? repeated.keys.filter((k): k is string => typeof k === "string")
		: [];
}

/**
 * Step 4 (R-ET113, D7): delete every queued external wake on this host that names
 * one of `sources`, by its recorded keys (own thread, trigger and history message
 * IDs, repeated keys). Native wakes and other work are untouched. Call it in the
 * erasure's transaction. Returns rows deleted. Which copy a row is decides what
 * happens to it:
 * - starting host's own outgoing row: it has a ledger entry (`external_wake_sends`);
 *   the entry settles `erased` (unchanged behaviour);
 * - route host's inbox row: no ledger entry and `target_site_id` is this host. A
 *   pending or dead-lettered row, or a processing row whose link is still
 *   `claimed`, is refused (link `refused`, `external_wake_refused` reply with
 *   `reason: "erased"`) before the delete. A row whose link is open, finished or
 *   refused keeps its link and gets no reply, but loses its text (stub below);
 * - hub's forwarded row: no ledger entry, addressed to another host. Deleted with
 *   no reply (the hub cannot know whether a frame already left).
 * A consumed row is kept for its duplicate fence (id, key, claim) but its payload
 * becomes {@link erasedExternalWakeStub}: still external, no text. Replies
 * written inside an open transaction are pushed to `options.replies` for the
 * caller to announce after commit.
 */
export function eraseExternalWakes(
	db: Database,
	sources: ErasedSources,
	options: {
		siteId: string;
		replies?: Array<{ id: string; target_site_id: string }>;
	},
): number {
	const keys = new Set(sources.keys ?? []);
	if (sources.threadId !== undefined) keys.add(`thread:${sources.threadId}`);
	const messageIds = new Set(sources.messageIds ?? []);
	if (keys.size === 0 && messageIds.size === 0) return 0;
	const rows = db
		.query<
			{
				id: string;
				payload: string;
				claim_state: string;
				target_site_id: string;
				source_site: string | null;
			},
			[]
		>(
			`SELECT id, payload, claim_state, target_site_id, source_site FROM durable_work
			 WHERE kind = 'notify_wakeup' AND ${EXTERNAL_WAKE_WITH_TEXT}`,
		)
		.all();
	let erased = 0;
	const replies: Array<{ id: string; target_site_id: string }> = [];
	const stub = (row: { id: string; payload: string }, payload: Record<string, unknown>) =>
		db.run("UPDATE durable_work SET payload = ? WHERE id = ?", [
			JSON.stringify(erasedExternalWakeStub(payload)),
			row.id,
		]);
	for (const row of rows) {
		const payload = parseObject(row.payload);
		if (!isExternalNotifyWakeup(payload)) continue;
		const named =
			(sources.threadId !== undefined && payload.thread_id === sources.threadId) ||
			repeatedKeysOf(payload).some((k) => keys.has(k)) ||
			externalWakeMessageIds(payload).some((id) => messageIds.has(id));
		if (!named) continue;
		if (row.claim_state === "consumed") {
			stub(row, payload);
			continue;
		}
		const own = readExternalWakeSend(db, row.id) !== null;
		const inbox = !own && row.target_site_id === options.siteId;
		if (inbox) {
			if (!["pending", "processing", "dead_letter"].includes(row.claim_state)) {
				stub(row, payload);
				continue;
			}
			const reply = refuseErasedExternalWake(db, row, options.siteId);
			if (reply === false) {
				stub(row, payload);
				continue;
			}
			if (reply) replies.push(reply);
		}
		db.run("DELETE FROM durable_work WHERE id = ?", [row.id]);
		if (own) settleErasedExternalWake(db, row.id, options.siteId);
		erased++;
	}
	if (replies.length > 0) {
		if (!db.inTransaction) emitDurableWorkWritten(replies);
		else options.replies?.push(...replies);
	}
	return erased;
}

/**
 * SQL: a `notify_wakeup` row in the external form that still carries text. The
 * external form is the one {@link isExternalNotifyWakeup} decides: an object naming
 * any of `EXTERNAL_WAKE_FIELDS`, so a malformed wake without `route_id` still
 * matches. A native wake names none of them and never matches. A malformed payload
 * never reaches `json_type` (the CASE guards it), so one bad row cannot fail a
 * query or a trigger. Stubs (`erased`) are left out.
 */
export const EXTERNAL_WAKE_WITH_TEXT = `(CASE WHEN json_valid(payload) AND json_type(payload) = 'object'
	THEN (${EXTERNAL_WAKE_FIELDS.map((field) => `json_type(payload, '$.${field}') IS NOT NULL`).join(" OR ")})
		AND json_type(payload, '$.erased') IS NULL
	ELSE 0 END)`;

/**
 * Step 5: replace a held external wake's payload with its erased stub (IDs only), so a
 * late resend of an erased wake does not keep its text on this host. Call it in the
 * refusal's transaction. Returns whether a row changed.
 */
export function stubExternalWakeText(db: Database, id: string): boolean {
	const row = db
		.query<{ payload: string }, [string]>(
			`SELECT payload FROM durable_work WHERE id = ? AND kind = 'notify_wakeup' AND ${EXTERNAL_WAKE_WITH_TEXT}`,
		)
		.get(id);
	if (!row) return false;
	const payload = parseObject(row.payload);
	if (!isExternalNotifyWakeup(payload)) return false;
	db.run("UPDATE durable_work SET payload = ? WHERE id = ?", [
		JSON.stringify(erasedExternalWakeStub(payload)),
		id,
	]);
	return true;
}

/**
 * The payload an erased external wake keeps when its row must stay (fence): IDs
 * only, never `payload` or `message_id` (it must stay external on every host).
 */
function erasedExternalWakeStub(payload: Record<string, unknown>): Record<string, unknown> {
	return {
		...(typeof payload.thread_id === "string" && { thread_id: payload.thread_id }),
		route_id: typeof payload.route_id === "string" ? payload.route_id : "erased",
		erased: true,
	};
}

/**
 * Step 4 (D7): a wake stored from a peer or claimed after its erasure already
 * arrived. Derived from synced rows already here: a listed message or memory that
 * is redacted or deleted, or a listed thread that is soft-deleted, is an erasure.
 * A `thread:<id>` key whose thread has neither summary nor title is treated as
 * erased (a needless refusal is acceptable, a leak is not). A missing row is not
 * proof of erasure.
 */
export function externalWakeSourcesErased(db: Database, raw: string): boolean {
	const payload = parseObject(raw);
	if (!isExternalNotifyWakeup(payload)) return false;
	// Step 5: a stub stored in place of a known-erased wake is itself proof of erasure.
	if (payload.erased === true) return true;
	const threadIds = new Set<string>();
	if (typeof payload.thread_id === "string") threadIds.add(payload.thread_id);
	const textThreads: string[] = [];
	const memories: string[] = [];
	for (const key of repeatedKeysOf(payload)) {
		if (key.startsWith("thread:")) textThreads.push(key.slice(7));
		else if (key.startsWith("memory:")) memories.push(key.slice(7));
	}
	for (const id of [...threadIds, ...textThreads]) {
		const t = db
			.query<{ deleted: number; summary: string | null; title: string | null }, [string]>(
				"SELECT deleted, summary, title FROM threads WHERE id = ?",
			)
			.get(id);
		if (!t) continue;
		if (t.deleted === 1) return true;
		if (textThreads.includes(id) && !t.summary && !t.title) return true;
	}
	for (const id of externalWakeMessageIds(payload)) {
		const m = db
			.query<{ deleted: number; content: string }, [string]>(
				"SELECT deleted, content FROM messages WHERE id = ?",
			)
			.get(id);
		if (m && (m.deleted === 1 || m.content === REDACTED_CONTENT)) return true;
	}
	for (const id of memories) {
		const m = db
			.query<{ deleted: number; value: string }, [string]>(
				"SELECT deleted, value FROM semantic_memory WHERE id = ?",
			)
			.get(id);
		if (m && (m.deleted === 1 || m.value === REDACTED_CONTENT)) return true;
	}
	return false;
}

/**
 * Step 5, store time: the payload to store for a row arriving from a peer. An external
 * wake this host already knows must keep no text (its link was refused with reason
 * `erased` or `stale`, or {@link externalWakeSourcesErased} matches) is stored as its
 * erased stub, so its text never lands here; the row (and its fence) is kept and
 * acknowledged as usual. A payload naming `erased` at all (any value) is stored as the
 * stub too: {@link EXTERNAL_WAKE_WITH_TEXT} never matches such a row, so text kept in
 * it could never be erased later. On the route host the stub's claim is refused with
 * reason `erased` (a repeat with a link is answered from the link, `stale` included);
 * the hub forwards the stub and never the text. Every other row is returned unchanged
 * after a kind check and, for `notify_wakeup`, a field-name check.
 */
export function externalWakePayloadToStore(
	db: Database,
	row: { id: string; kind: string; payload: unknown },
): unknown {
	if (row.kind !== "notify_wakeup" || !isExternalNotifyWakeup(row.payload)) return row.payload;
	const payload = row.payload as Record<string, unknown>;
	if (payload.erased !== undefined) return erasedExternalWakeStub(payload);
	const recorded = parseExternalWakeOutcome(readExternalWakeTurn(db, row.id));
	const reason =
		recorded?.kind === "error" ? (recorded.body as { reason?: unknown }).reason : undefined;
	const textless = reason === EXTERNAL_WAKE_ERASED_REASON || reason === EXTERNAL_WAKE_STALE_REASON;
	if (textless || externalWakeSourcesErased(db, JSON.stringify(payload)))
		return erasedExternalWakeStub(payload);
	return payload;
}
