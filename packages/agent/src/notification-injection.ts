import type { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import {
	BACKGROUND_RESULT_EVENT,
	type DispatchEntry,
	findIntrospectRequestByCorrelationId,
	findMessageById,
	hasPendingClientToolCalls,
	insertMessageRow,
	keepUnwrittenNotification,
	releaseKeptNotifications,
	TOOL_RESULT,
} from "@bound/core";
import { type EventMap, formatError, type Logger, type TypedEventEmitter } from "@bound/shared";
import {
	buildIntrospectNotificationPrefix,
	buildThreadNotePrefix,
	MCP_AUTH_RESOLUTION_EVENT,
	NOTIFICATION_TAG_PREFIX,
	PROACTIVE_NOTIFICATION_PREFIX,
} from "@bound/shared/notification-format";
import { isWarmPokeNotificationPayload, WARM_POKE_MARKER } from "./cache-warm-poke";

/**
 * The payload's notification kind. Most producers set `type`; wake payloads
 * routed through `routeNotificationWakeup` (MCP OAuth settlement) set
 * `event_type` instead.
 */
function notificationKind(payload: Record<string, unknown>): unknown {
	return payload.type ?? payload.event_type;
}

/**
 * Tag for a message sent from another thread. `sender` is stamped by the
 * `notify` tool; without it (daemon notices, rows queued by older builds) the
 * author is unknown, so the tag names none.
 */
function threadNotePrefix(
	kind: "notification" | "introspect request",
	payload: Record<string, unknown>,
	fallback: string,
): string {
	const { sender, source_thread: source } = payload;
	return typeof sender === "string" && typeof source === "string"
		? buildThreadNotePrefix(kind, sender, source)
		: fallback;
}

/** Render a notification payload as the developer-message text the agent reads. */
export function formatNotification(payload: Record<string, unknown>): string {
	// #1085 piece 14d (R-ET36): an external turn's work returned here to continue natively.
	if (payload.kind === "external_turn_continuation") {
		return `${NOTIFICATION_TAG_PREFIX} The external turn ${String(payload.continues ?? "unknown")} stopped partway and its work returned to this host. Its completed steps are in the history above; continue the work from there without repeating them.`;
	}
	switch (notificationKind(payload)) {
		case "task_complete":
			return `${NOTIFICATION_TAG_PREFIX} Task "${payload.task_name}" completed. Result: ${payload.result ?? "success"}`;
		case "advisory_created":
			return `${NOTIFICATION_TAG_PREFIX} New advisory: ${payload.title ?? "Untitled"}. ${payload.detail ?? ""}`.trim();
		case "proactive":
			return `${threadNotePrefix("notification", payload, PROACTIVE_NOTIFICATION_PREFIX)} ${payload.content ?? ""}`.trim();
		case "introspect":
			return `${threadNotePrefix(
				"introspect request",
				payload,
				buildIntrospectNotificationPrefix(String(payload.source_thread ?? "unknown")),
			)} ${payload.content ?? ""}`.trim();
		case BACKGROUND_RESULT_EVENT:
			// The turn that started the work never stored its call (#955).
			if (typeof payload.aux_thread === "string") {
				return `${PROACTIVE_NOTIFICATION_PREFIX} A background auxiliary agent (thread ${payload.aux_thread}) finished. The turn that started it was cut off before its call was saved. Report:\n${payload.content ?? ""}`.trim();
			}
			// Raw tool output does not belong in a developer message.
			return `${NOTIFICATION_TAG_PREFIX} Background execution ${payload.execution_id} finished, but the turn that started it was cut off before its call was saved, so its output is not available. Run it again if the output is still needed.`;
		case MCP_AUTH_RESOLUTION_EVENT:
			// `text` is `formatWakeText`'s output, already written for the model.
			if (typeof payload.text === "string" && payload.text.trim().length > 0) {
				return `${NOTIFICATION_TAG_PREFIX} ${payload.text.trim()}`;
			}
			return `${NOTIFICATION_TAG_PREFIX} ${JSON.stringify(payload)}`;
		case "cache_warm_poke":
			// Warm-poke wakeup (issue #10). Runs tool-less with clamped output — it
			// exists only to re-read the cached prefix. The marker prefix lets the
			// target selector count prior pokes since the last real activity.
			return `${WARM_POKE_MARKER} This is an automated cache-warming turn. No action is required and no reply is expected; this turn exists only to keep the conversation's prompt cache warm. Stop immediately.`;
		default:
			return `${NOTIFICATION_TAG_PREFIX} ${JSON.stringify(payload)}`;
	}
}

/** The check for an already stored notification failed, so it may or may not be stored (#963). */
class NotificationLookupError extends Error {}

function lookUp<T>(read: () => T): T {
	try {
		return read();
	} catch (err) {
		throw new NotificationLookupError(formatError(err), { cause: err });
	}
}

/**
 * The `messages.id` a claimed notification is injected under. A yielded turn
 * re-batches its claim (the executor resets the row to `pending`) and the
 * next run re-claims the same durable row, so the id is derived from the
 * durable row id: every reclaim maps to the one row the first claim wrote
 * (#737). Entries without a durable row (hand-built test fixtures) get a
 * fresh id.
 */
export function notificationMessageId(durableWorkId: string | undefined): string {
	if (!durableWorkId) return randomUUID();
	const hex = createHash("sha256").update(`notification:${durableWorkId}`).digest("hex");
	const variant = ((Number.parseInt(hex[16] ?? "0", 16) & 0x3) | 0x8).toString(16);
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Write one claimed notification entry into `messages` as a `developer` row
 * (invariant #19) so context assembly hands it to the agent. Returns the
 * message id, or null when the entry is not a notification or its payload is
 * unreadable.
 *
 * Idempotent per durable dispatch row: a re-claim after a yield returns the
 * row the earlier claim persisted and writes nothing (#737). The dispatch
 * entry's `message_id` is NOT reused, because sender-keyed notifications
 * carry `notify:<id>` there and a user message's id already names its row.
 *
 * When `eventBus` is given, a newly persisted row is emitted as
 * `message:broadcast` so live WS clients render the notification card
 * immediately. Cache-warm pokes are skipped: they are not user-visible
 * notifications. A failed broadcast is only logged, because the row is stored.
 */
export function injectNotificationMessage(
	db: Database,
	siteId: string,
	hostName: string,
	threadId: string,
	entry: DispatchEntry,
	eventBus?: TypedEventEmitter,
	logger?: Logger,
): string | null {
	if (entry.event_type !== "notification" || !entry.event_payload) return null;
	const payload = JSON.parse(entry.event_payload) as Record<string, unknown>;
	const messageId = notificationMessageId(entry.durable_work_id);
	if (lookUp(() => findMessageById(db, messageId))) return messageId;
	// Before stable IDs, only introspect persisted a link back to the dispatch:
	// correlation_id in the payload and introspect_id on the random-ID row.
	// Without that link there is no safe way to identify an older delivery.
	const correlationId = payload.correlation_id;
	if (
		entry.durable_work_id &&
		payload.type === "introspect" &&
		typeof correlationId === "string" &&
		correlationId.length > 0
	) {
		const prior = lookUp(() => findIntrospectRequestByCorrelationId(db, threadId, correlationId));
		if (prior) return prior.id;
	}
	const now = new Date().toISOString();
	insertMessageRow(
		db,
		{
			id: messageId,
			thread_id: threadId,
			role: "developer",
			content: formatNotification(payload),
			model_id: null,
			tool_name: null,
			created_at: now,
			modified_at: now,
			host_origin: hostName,
			deleted: 0,
			exit_code: null,
			// Written with the row: a retry finds the row and would never add it (#960).
			metadata:
				payload.type === "introspect" && typeof payload.correlation_id === "string"
					? JSON.stringify({ introspect_id: payload.correlation_id })
					: null,
		},
		siteId,
	);
	if (eventBus && notificationKind(payload) !== "cache_warm_poke") {
		try {
			const message = findMessageById(db, messageId);
			if (message) {
				eventBus.emit("message:broadcast", {
					message: message as EventMap["message:broadcast"]["message"],
					thread_id: threadId,
				});
			}
		} catch (err) {
			logger?.warn("[notify] Failed to broadcast notification message", {
				messageId,
				threadId,
				error: formatError(err),
			});
		}
	}
	return messageId;
}

export interface ResolveDelegationMessageIdParams {
	db: Database;
	siteId: string;
	hostName: string;
	threadId: string;
	claimed: DispatchEntry[];
	logger?: Logger;
	/** When given, each injected notification row is broadcast to live WS clients. */
	eventBus?: TypedEventEmitter;
}

export interface ResolveDelegationMessageIdResult {
	/**
	 * A real `messages.id` representing the claimed batch — the last injected
	 * notification's id, or a non-notification claim's id (which already equals
	 * its `messages.id`), or empty string when there are no claims.
	 *
	 * Preference order (highest wins):
	 * 1. A non-notification claim (user / tool_result — dispatch entry id
	 *    already equals the messages.id).
	 * 2. The id of the last notification this call injected into messages.
	 * 3. Empty string (no claims).
	 */
	delegationMessageId: string;
	/**
	 * IDs of the batch's notification messages, in claim order. A re-claim
	 * after a yield returns the rows the first claim persisted (#737).
	 */
	insertedMessageIds: string[];
	/**
	 * The claims to acknowledge once the turn ends. A notification whose row
	 * could not be written is left out (#957) and kept for the thread's next claim
	 * ({@link keepUnwrittenNotification}, #960), so it cannot spin the drain
	 * loop. An unreadable payload can never be delivered, so it is kept in, and
	 * so is a cache-warm poke that could not be written: it is dropped, because
	 * its text must not reach a later turn (#962).
	 */
	acknowledgeable: DispatchEntry[];
	/**
	 * The claims that give the turn something to read: every message and tool
	 * result, and each notification whose row is stored. When it is empty the
	 * turn has no new input and must not run (#962).
	 */
	input: DispatchEntry[];
	/** Kept notifications whose lookup failed: they may be stored already (#963). */
	notFound: { entries: DispatchEntry[]; error?: Error };
}

/**
 * The claims that may be acknowledged before injection has returned: everything
 * but notifications, whose text is not known to be stored yet (#960).
 */
export function claimsWithoutNotifications(claimed: DispatchEntry[]): DispatchEntry[] {
	return claimed.filter((entry) => entry.event_type !== "notification");
}

/**
 * Inject any claimed notification entries into the `messages` table (as
 * `role: "developer"` rows so they survive Stage 2.5 of context assembly and
 * reach the agent), and return a real `messages.id` for the claimed batch.
 *
 * Every caller that claims executor rows must do this before it acknowledges
 * them (#957): a notification's text exists only in its dispatch payload, and
 * its dispatch message id names no `messages` row.
 */
export function resolveDelegationMessageId(
	params: ResolveDelegationMessageIdParams,
): ResolveDelegationMessageIdResult {
	const { db, siteId, hostName, threadId, claimed, logger, eventBus } = params;
	const insertedMessageIds: string[] = [];
	const acknowledgeable: DispatchEntry[] = [];
	const input: DispatchEntry[] = [];
	const notFound: ResolveDelegationMessageIdResult["notFound"] = { entries: [] };
	let firstRealMessageId: string | undefined;

	for (const entry of claimed) {
		if (entry.event_type !== "notification") {
			// enqueueMessage / enqueueToolResult store the real messages.id
			// in the dispatch payload's message_id, so it's safe to forward verbatim.
			firstRealMessageId ??= entry.message_id;
			acknowledgeable.push(entry);
			input.push(entry);
			continue;
		}
		let keep = false;
		let messageId: string | null = null;
		try {
			// Invariant #19: injected system-generated context uses role='developer'.
			messageId = injectNotificationMessage(
				db,
				siteId,
				hostName,
				threadId,
				entry,
				eventBus,
				logger,
			);
		} catch (err) {
			keep = !(err instanceof SyntaxError) && !isWarmPokeNotificationPayload(entry.event_payload);
			if (keep) keepUnwrittenNotification(db, entry);
			if (keep && err instanceof NotificationLookupError) {
				notFound.entries.push(entry);
				notFound.error = err;
			}
			logger?.error("[notify] Failed to inject notification message", {
				messageId: entry.message_id,
				threadId,
				error: formatError(err),
			});
		}
		if (messageId) {
			insertedMessageIds.push(messageId);
			input.push(entry);
		}
		if (!keep) acknowledgeable.push(entry);
	}

	const delegationMessageId =
		firstRealMessageId ??
		(insertedMessageIds.length > 0 ? insertedMessageIds[insertedMessageIds.length - 1] : "");

	return { delegationMessageId, insertedMessageIds, acknowledgeable, input, notFound };
}

/**
 * Opens a local turn's boundary and injects its claimed notifications.
 * `turnStartAt` is captured BEFORE the injection (#610): the post-turn
 * `runIntrospectResponseStamp` looks for `introspect_id` on developer rows
 * created at or after `turnStartAt`, so a boundary taken after injection
 * misses every synchronous `notify` request and its caller times out. A
 * re-claimed notification keeps the row an earlier, yielded run wrote (#737),
 * so the boundary moves back to the oldest such row. If a row cannot be read
 * back, the turn still runs and only that adjustment is lost.
 *
 * `retry` is set when nothing can be read and a lookup failed: the text may be
 * stored and unanswered, so the turn must be retried rather than skipped (#963).
 *
 * `held` lists tool results that only a notification without a stored row let the
 * claim take while the thread still waits on another client call (#966). They are
 * in neither `input` nor `acknowledgeable`. The caller returns `yielded`, which
 * puts them back in the queue, where the claim rule holds them again.
 */
export function injectTurnNotifications(params: ResolveDelegationMessageIdParams): Omit<
	ResolveDelegationMessageIdResult,
	"notFound"
> & {
	turnStartAt: string;
	held: DispatchEntry[];
	retry?: Error;
} {
	let turnStartAt = new Date().toISOString();
	const { notFound, ...result } = resolveDelegationMessageId(params);
	for (const id of result.insertedMessageIds) {
		try {
			const row = findMessageById(params.db, id);
			// created_at can run ahead of the clock; modified_at is then the write time (#917).
			for (const at of [row?.created_at, row?.modified_at])
				if (at && at < turnStartAt) turnStartAt = at;
		} catch (err) {
			params.logger?.warn("[notify] Failed to read a notification's time", {
				messageId: id,
				threadId: params.threadId,
				error: formatError(err),
			});
		}
	}
	let { acknowledgeable, input } = result;
	let held: DispatchEntry[] = [];
	let lookupError = notFound.error;
	// Every message is input, so whatever is missing from it is a notification.
	if (
		input.length > 0 &&
		input.length < params.claimed.length &&
		input.every((entry) => entry.event_type === TOOL_RESULT)
	) {
		let waiting = true;
		try {
			waiting = hasPendingClientToolCalls(params.db, params.threadId);
		} catch (err) {
			lookupError ??= err instanceof Error ? err : new Error(formatError(err));
		}
		if (waiting) {
			held = input;
			input = [];
			acknowledgeable = acknowledgeable.filter((entry) => !held.includes(entry));
		}
	}
	const retry = input.length === 0 ? lookupError : undefined;
	if (retry) releaseKeptNotifications(params.db, params.threadId, notFound.entries);
	return { turnStartAt, ...result, acknowledgeable, input, held, ...(retry && { retry }) };
}
