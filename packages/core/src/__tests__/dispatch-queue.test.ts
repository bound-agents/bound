import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TypedEventEmitter } from "@bound/shared";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { setChangelogEventBus, withTx } from "../change-log";
import { createDatabase } from "../database";
import {
	acknowledgeBatch,
	acknowledgeClientToolCall,
	acknowledgeToolResultForCall,
	assignQueuedClientToolCallConnection,
	CLIENT_TOOL_CALL,
	cancelClientToolCalls,
	cancelQueuedWork,
	claimPending,
	claimPendingNotifications,
	countProcessingClientToolCallsForConnection,
	enqueueClientToolCall,
	enqueueMessage,
	enqueueNotification,
	enqueueToolResult,
	expireClientToolCallIfInFlight,
	expireClientToolCalls,
	expireClientToolCallsForConnection,
	findClientToolCallEntry,
	findWaitingTurnMessages,
	getClientToolCallStatus,
	getPendingClientToolCalls,
	hasExpiredClientToolCall,
	hasInFlightClientToolCallsForConnection,
	hasPending,
	hasPendingClientToolCalls,
	holdBackgroundWakes,
	isBackgroundToolWake,
	keepUnwrittenNotification,
	listQueuedClientToolCallsForConnection,
	listThreadsWithPendingClientToolCalls,
	listThreadsWithPendingDispatch,
	resetProcessingClientToolCalls,
	resetProcessingDurableDispatchForThread,
	resolveDeferredToolResult,
	retireUnclaimableAuxToolResults,
	TOOL_RESULT,
	takeEarlyBackgroundResult,
	unwrittenNotificationIds,
	updateClaimedBy,
} from "../dispatch";
import { resetProcessingDurableWork } from "../durable-work";
import { findBackgroundPlaceholderDeliveryState } from "../repositories/messages";
import { applySchema } from "../schema";

let db: ReturnType<typeof createDatabase>;
let dbPath: string;

beforeEach(() => {
	dbPath = join(tmpdir(), `bound-test-${randomBytes(4).toString("hex")}.db`);
	db = createDatabase(dbPath);
	applySchema(db);
});

afterEach(() => {
	db.close();
	cleanupTmpDirSync(dbPath);
});

interface DispatchRow {
	id: string;
	message_id: string;
	thread_id: string;
	event_type: string;
	event_payload: string | null;
	connection_id: string | null;
	claim_state: string;
	idempotency_key: string;
}

/** Every local dispatch row for a thread (optionally one event type), oldest first. */
function rowsFor(threadId: string, eventType?: string): DispatchRow[] {
	return (
		db
			.query(
				"SELECT id, payload, claim_state, idempotency_key FROM durable_work WHERE kind = 'dispatch_message' AND target_site_id = 'local' AND json_extract(payload, '$.thread_id') = ? ORDER BY created_at, rowid",
			)
			.all(threadId) as Array<{
			id: string;
			payload: string;
			claim_state: string;
			idempotency_key: string;
		}>
	)
		.map((row) => {
			const payload = JSON.parse(row.payload) as Omit<
				DispatchRow,
				"id" | "claim_state" | "idempotency_key"
			>;
			return {
				id: row.id,
				message_id: payload.message_id,
				thread_id: payload.thread_id,
				event_type: payload.event_type,
				event_payload: payload.event_payload,
				connection_id: payload.connection_id ?? null,
				claim_state: row.claim_state,
				idempotency_key: row.idempotency_key,
			};
		})
		.filter((row) => eventType === undefined || row.event_type === eventType);
}

function stateOf(messageId: string): string | undefined {
	const row = db
		.query(
			"SELECT claim_state FROM durable_work WHERE kind = 'dispatch_message' AND json_extract(payload, '$.message_id') = ?",
		)
		.get(messageId) as { claim_state: string } | null;
	return row?.claim_state;
}

/** Seed a client tool call row directly, for aged/processing fixtures. */
function seedClientCall(opts: {
	threadId: string;
	state: "pending" | "processing";
	createdAt: string;
	claimedAt?: string | null;
	connectionId?: string;
	payload?: Record<string, unknown>;
}): string {
	const id = randomUUID();
	db.run(
		`INSERT INTO durable_work (id, target_site_id, kind, payload, idempotency_key, claim_state, claimed_at, attempt_count, created_at)
		 VALUES (?, 'local', 'dispatch_message', ?, ?, ?, ?, 0, ?)`,
		[
			id,
			JSON.stringify({
				message_id: id,
				thread_id: opts.threadId,
				event_type: CLIENT_TOOL_CALL,
				event_payload: JSON.stringify(
					opts.payload ?? { call_id: `call-${id}`, tool_name: "search", arguments: {} },
				),
				connection_id: opts.connectionId ?? "conn",
			}),
			`client-tool-call:${id}`,
			opts.state,
			opts.state === "processing" ? (opts.claimedAt ?? opts.createdAt) : null,
			opts.createdAt,
		],
	);
	return id;
}

const toolPayload = { call_id: "call-456", tool_name: "search", arguments: { query: "test" } };
const hoursAgo = (h: number) => new Date(Date.now() - h * 3600_000).toISOString();

describe("dispatch storage", () => {
	it("has no legacy dispatch_queue table after applySchema", () => {
		expect(
			db.query("SELECT name FROM sqlite_master WHERE type='table' AND name='dispatch_queue'").all(),
		).toEqual([]);
	});
});

describe("enqueueMessage", () => {
	it("writes a pending local dispatch_message keyed on the message id", () => {
		const msgId = randomUUID();
		const threadId = randomUUID();
		enqueueMessage(db, msgId, threadId);
		const [row] = rowsFor(threadId);
		expect(row?.message_id).toBe(msgId);
		expect(row?.event_type).toBe("user_message");
		expect(row?.claim_state).toBe("pending");
		expect(row?.idempotency_key).toBe(msgId);
	});

	it("is idempotent — a duplicate message id is one row", () => {
		const msgId = randomUUID();
		const threadId = randomUUID();
		enqueueMessage(db, msgId, threadId);
		enqueueMessage(db, msgId, threadId);
		expect(rowsFor(threadId)).toHaveLength(1);
	});

	it("keeps the consumed idempotency fence", () => {
		const threadId = randomUUID();
		const messageId = randomUUID();
		enqueueMessage(db, messageId, threadId);
		acknowledgeBatch(db, claimPending(db, threadId, "host-1"));
		expect(stateOf(messageId)).toBe("consumed");
		enqueueMessage(db, messageId, threadId);
		expect(rowsFor(threadId)).toHaveLength(1);
	});
});

describe("hasPending", () => {
	it("tracks pending executor rows only", () => {
		const threadId = randomUUID();
		expect(hasPending(db, threadId)).toBe(false);
		enqueueMessage(db, randomUUID(), threadId);
		expect(hasPending(db, threadId)).toBe(true);
		claimPending(db, threadId, "host-1");
		expect(hasPending(db, threadId)).toBe(false);
	});

	// Regression: a pending client_tool_call row must NOT make hasPending true,
	// because claimPending skips them. Otherwise the executor drain loop spins.
	it("returns false when only pending entry is a client_tool_call (drain-loop spin regression)", () => {
		const threadId = randomUUID();
		enqueueClientToolCall(db, threadId, toolPayload, "ws-conn-1");
		expect(hasPending(db, threadId)).toBe(false);
		enqueueMessage(db, randomUUID(), threadId);
		expect(hasPending(db, threadId)).toBe(true);
	});
});

describe("tool results held for an outstanding client call (#947)", () => {
	it("are neither pending nor claimable until the last call settles", () => {
		const threadId = randomUUID();
		const call = enqueueClientToolCall(db, threadId, toolPayload, "conn");
		enqueueToolResult(db, threadId, "sibling");
		expect(hasPending(db, threadId)).toBe(false);
		expect(claimPending(db, threadId, "host-1")).toEqual([]);

		acknowledgeClientToolCall(db, call);
		expect(hasPending(db, threadId)).toBe(true);
		expect(claimPending(db, threadId, "host-1")).toHaveLength(1);
	});

	it("go with a user message, which never waits", () => {
		const threadId = randomUUID();
		enqueueClientToolCall(db, threadId, toolPayload, "conn");
		enqueueToolResult(db, threadId, "sibling");
		enqueueMessage(db, randomUUID(), threadId);
		expect(hasPending(db, threadId)).toBe(true);
		expect(claimPending(db, threadId, "host-1")).toHaveLength(2);
	});

	for (const owner of ["inlineOwned", "relayOwned"] as const) {
		it(`are not held by a call with its own awaiter (${owner})`, () => {
			const threadId = randomUUID();
			enqueueClientToolCall(db, threadId, toolPayload, "conn", { [owner]: true });
			enqueueToolResult(db, threadId, "foreground");
			expect(hasPendingClientToolCalls(db, threadId)).toBe(false);
			expect(hasPending(db, threadId)).toBe(true);
		});
	}

	it("cancelQueuedWork retires only that thread's messages and tool_result wakes", () => {
		const threadId = randomUUID();
		const other = randomUUID();
		for (const id of [threadId, other]) {
			enqueueToolResult(db, id, "a");
			enqueueMessage(db, randomUUID(), id);
		}
		enqueueNotification(db, threadId, { type: "cache_warm_poke" });
		expect(cancelQueuedWork(db, threadId)).toEqual({ queued: 1, claimed: 0, cancelled: [] });
		expect(claimPending(db, threadId, "host-1")).toEqual([]);
		expect(claimPending(db, other, "host-1")).toHaveLength(2);
	});

	it("cancelQueuedWork retires claims, so a late release cannot bring them back (#978, #993)", () => {
		const threadId = randomUUID();
		const other = randomUUID();
		for (const id of [threadId, other]) enqueueToolResult(db, id, "a");
		enqueueMessage(db, randomUUID(), threadId);
		const note = enqueueNotification(db, threadId, { type: "proactive", content: "steer" });
		expect(claimPending(db, threadId, "host-1")).toHaveLength(3);
		claimPending(db, other, "host-1");

		expect(cancelQueuedWork(db, threadId)).toEqual({ queued: 0, claimed: 1, cancelled: [] });
		// Only the notification returns to the queue, and it wakes nothing.
		expect(resetProcessingDurableDispatchForThread(db, threadId)).toBe(1);
		expect(hasPending(db, threadId)).toBe(false);
		expect(listThreadsWithPendingDispatch(db)).toEqual([]);
		expect(claimPending(db, threadId, "host-1")).toEqual([]);
		expect(cancelQueuedWork(db, threadId)).toEqual({ queued: 0, claimed: 0, cancelled: [] });

		// A poke leaves it for a turn that can act on it; a message takes it.
		enqueueNotification(db, threadId, { type: "cache_warm_poke" });
		const poke = claimPending(db, threadId, "host-1");
		expect(poke).toHaveLength(1);
		acknowledgeBatch(db, poke);
		const later = randomUUID();
		enqueueMessage(db, later, threadId);
		expect(claimPending(db, threadId, "host-1").map((e) => e.message_id)).toEqual([note, later]);
		// Released by that later turn, it is ordinary queued work again.
		resetProcessingDurableDispatchForThread(db, threadId);
		expect(listThreadsWithPendingDispatch(db)).toEqual([threadId]);
		expect(resetProcessingDurableDispatchForThread(db, other)).toBe(1);
	});
});

describe("claimPending", () => {
	it("claims pending rows for one thread under claim tokens", () => {
		const thread1 = randomUUID();
		const thread2 = randomUUID();
		const msg1 = randomUUID();
		const msg2 = randomUUID();
		const other = randomUUID();
		enqueueMessage(db, msg1, thread1);
		enqueueMessage(db, msg2, thread1);
		enqueueMessage(db, other, thread2);

		const claimed = claimPending(db, thread1, "host-1");
		expect(claimed.map((r) => r.message_id).sort()).toEqual([msg1, msg2].sort());
		for (const entry of claimed) {
			expect(entry.status).toBe("processing");
			expect(entry.claimed_by).toBe("host-1");
			expect(entry.durable_claim_token).toBeTruthy();
		}
		expect(rowsFor(thread1).map((r) => r.claim_state)).toEqual(["processing", "processing"]);
		expect(stateOf(other)).toBe("pending");
		expect(claimPending(db, randomUUID(), "host-1")).toEqual([]);
	});

	it("skips client_tool_call entries and claims user messages and notifications", () => {
		const threadId = randomUUID();
		const userMsgId = randomUUID();
		enqueueMessage(db, userMsgId, threadId);
		enqueueNotification(db, threadId, { type: "advisory" });
		const callId = enqueueClientToolCall(db, threadId, toolPayload, "ws-conn-123");

		const claimed = claimPending(db, threadId, "host-1");
		expect(claimed.map((c) => c.event_type).sort()).toEqual(["notification", "user_message"]);
		expect(getClientToolCallStatus(db, callId)).toBe("pending");
	});
});

describe("acknowledgeBatch", () => {
	it("consumes claimed entries under their claim tokens", () => {
		const threadId = randomUUID();
		enqueueMessage(db, randomUUID(), threadId);
		enqueueMessage(db, randomUUID(), threadId);
		acknowledgeBatch(db, claimPending(db, threadId, "host-1"));
		expect(rowsFor(threadId).map((r) => r.claim_state)).toEqual(["consumed", "consumed"]);
	});

	it("consumes in-flight executor rows by bare message id", () => {
		const threadId = randomUUID();
		const msg1 = randomUUID();
		const msg2 = randomUUID();
		enqueueMessage(db, msg1, threadId);
		enqueueMessage(db, msg2, threadId);
		claimPending(db, threadId, "host-1");
		acknowledgeBatch(db, [msg1]);
		expect(stateOf(msg1)).toBe("consumed");
		expect(stateOf(msg2)).toBe("processing");
	});
});

describe("resetProcessingDurableDispatchForThread", () => {
	it("only resets the given thread's executor claims, never client tool calls", () => {
		const thread1 = randomUUID();
		const thread2 = randomUUID();
		const msg1 = randomUUID();
		const msg2 = randomUUID();
		enqueueMessage(db, msg1, thread1);
		enqueueMessage(db, msg2, thread2);
		const callId = enqueueClientToolCall(db, thread1, toolPayload, "conn-1");
		updateClaimedBy(db, callId, "conn-1");
		claimPending(db, thread1, "host-1");
		claimPending(db, thread2, "host-1");

		expect(resetProcessingDurableDispatchForThread(db, thread1)).toBe(1);
		expect(stateOf(msg1)).toBe("pending");
		expect(stateOf(msg2)).toBe("processing");
		expect(getClientToolCallStatus(db, callId)).toBe("processing");
	});
});

describe("enqueueNotification", () => {
	it("writes a pending notification row with its payload", () => {
		const threadId = randomUUID();
		const payload = { type: "task_complete", task_id: "abc", task_name: "Daily summary" };
		const entryId = enqueueNotification(db, threadId, payload);
		const [row] = rowsFor(threadId);
		expect(row?.message_id).toBe(entryId);
		expect(row?.event_type).toBe("notification");
		expect(row?.claim_state).toBe("pending");
		expect(row?.idempotency_key).toBe(`notify:${entryId}`);
		expect(JSON.parse(row?.event_payload ?? "{}")).toEqual(payload);
		expect(hasPending(db, threadId)).toBe(true);
	});

	it("uses the sender-derived key verbatim so duplicate wakeups share one row", () => {
		const threadId = randomUUID();
		const key = `notify:${randomUUID()}`;
		const first = enqueueNotification(db, threadId, { type: "relay-notify" }, key);
		const second = enqueueNotification(db, threadId, { type: "dispatch-notify" }, key);
		expect(second).toBe(first);
		expect(rowsFor(threadId).map((r) => r.idempotency_key)).toEqual([key]);
	});
});

describe("enqueueClientToolCall", () => {
	it("writes a pending row whose id is the entry id and whose payload carries connection_id", () => {
		const threadId = randomUUID();
		const entryId = enqueueClientToolCall(db, threadId, toolPayload, "ws-conn-123");
		const [row] = rowsFor(threadId);
		expect(row?.id).toBe(entryId);
		expect(row?.message_id).toBe(entryId);
		expect(row?.event_type).toBe(CLIENT_TOOL_CALL);
		expect(row?.connection_id).toBe("ws-conn-123");
		expect(row?.claim_state).toBe("pending");
		expect(row?.idempotency_key).toBe(`client-tool-call:${entryId}`);
		expect(JSON.parse(row?.event_payload ?? "{}")).toEqual(toolPayload);

		const entry = findClientToolCallEntry(db, entryId);
		expect(entry?.status).toBe("pending");
		expect(entry?.claimed_by).toBe("ws-conn-123");
		expect(entry?.thread_id).toBe(threadId);
		expect(findClientToolCallEntry(db, randomUUID())).toBeNull();
		expect(getClientToolCallStatus(db, randomUUID())).toBeNull();
	});
});

describe("enqueueToolResult", () => {
	it("writes a pending tool_result row", () => {
		const threadId = randomUUID();
		const entryId = enqueueToolResult(db, threadId, "call-789");
		const [row] = rowsFor(threadId);
		expect(row?.message_id).toBe(entryId);
		expect(row?.event_type).toBe(TOOL_RESULT);
		expect(row?.idempotency_key).toBe(`tool-result:${threadId}:call-789`);
		expect(JSON.parse(row?.event_payload ?? "{}")).toEqual({ call_id: "call-789" });
	});

	// R-UD9 / AC.7c — re-driving the same (thread_id, call_id) is a no-op.
	it("is idempotent on (thread_id, call_id)", () => {
		const threadId = randomUUID();
		const firstId = enqueueToolResult(db, threadId, "call-dup");
		expect(enqueueToolResult(db, threadId, "call-dup")).toBe(firstId);
		expect(rowsFor(threadId, TOOL_RESULT)).toHaveLength(1);
	});

	it("distinguishes different call_ids and different threads", () => {
		const threadA = randomUUID();
		const threadB = randomUUID();
		const a1 = enqueueToolResult(db, threadA, "call-1");
		const a2 = enqueueToolResult(db, threadA, "call-2");
		const b1 = enqueueToolResult(db, threadB, "call-1");
		expect(new Set([a1, a2, b1]).size).toBe(3);
	});
});

describe("client tool call lifecycle", () => {
	it("acknowledges an in-flight call exactly once", () => {
		const threadId = randomUUID();
		const entryId = enqueueClientToolCall(db, threadId, toolPayload, "conn");
		acknowledgeClientToolCall(db, entryId);
		expect(getClientToolCallStatus(db, entryId)).toBe("acknowledged");
		acknowledgeClientToolCall(db, entryId);
		expect(getClientToolCallStatus(db, entryId)).toBe("acknowledged");
		expect(stateOf(entryId)).toBe("consumed");
		expect(hasPendingClientToolCalls(db, threadId)).toBe(false);
	});

	it("expireClientToolCallIfInFlight wins only against an in-flight call", () => {
		const threadId = randomUUID();
		const acked = enqueueClientToolCall(db, threadId, toolPayload, "conn");
		acknowledgeClientToolCall(db, acked);
		expect(expireClientToolCallIfInFlight(db, acked)).toBe(false);
		expect(getClientToolCallStatus(db, acked)).toBe("acknowledged");

		const live = enqueueClientToolCall(db, threadId, { ...toolPayload, call_id: "c2" }, "conn");
		expect(expireClientToolCallIfInFlight(db, live)).toBe(true);
		expect(getClientToolCallStatus(db, live)).toBe("expired");
		expect(expireClientToolCallIfInFlight(db, live)).toBe(false);
		// An expired call cannot be acknowledged afterwards.
		acknowledgeClientToolCall(db, live);
		expect(getClientToolCallStatus(db, live)).toBe("expired");
	});

	it("hasExpiredClientToolCall matches the expired call by thread, call ID, and owner", () => {
		const threadId = randomUUID();
		const entryId = enqueueClientToolCall(db, threadId, toolPayload, "conn");
		expect(hasExpiredClientToolCall(db, threadId, "call-456", "conn")).toBe(false);
		updateClaimedBy(db, entryId, "owner");
		expireClientToolCallIfInFlight(db, entryId);
		expect(hasExpiredClientToolCall(db, threadId, "call-456", "owner")).toBe(true);
		expect(hasExpiredClientToolCall(db, threadId, "call-456", "conn")).toBe(false);
		expect(hasExpiredClientToolCall(db, threadId, "other", "owner")).toBe(false);
		expect(hasExpiredClientToolCall(db, randomUUID(), "call-456", "owner")).toBe(false);
	});

	it("hasPendingClientToolCalls covers pending and processing", () => {
		const threadId = randomUUID();
		expect(hasPendingClientToolCalls(db, threadId)).toBe(false);
		enqueueMessage(db, randomUUID(), threadId);
		expect(hasPendingClientToolCalls(db, threadId)).toBe(false);
		const entryId = enqueueClientToolCall(db, threadId, toolPayload, "conn");
		expect(hasPendingClientToolCalls(db, threadId)).toBe(true);
		updateClaimedBy(db, entryId, "conn");
		expect(hasPendingClientToolCalls(db, threadId)).toBe(true);
		expect(listThreadsWithPendingClientToolCalls(db)).toEqual([threadId]);
	});

	it("getPendingClientToolCalls returns in-flight calls oldest first", () => {
		const threadId = randomUUID();
		const id1 = enqueueClientToolCall(db, threadId, toolPayload, "conn");
		const id2 = enqueueClientToolCall(db, threadId, { ...toolPayload, call_id: "c2" }, "conn");
		const id3 = enqueueClientToolCall(db, threadId, { ...toolPayload, call_id: "c3" }, "conn");
		acknowledgeClientToolCall(db, id1);
		const calls = getPendingClientToolCalls(db, threadId);
		expect(calls.map((c) => c.message_id)).toEqual([id2, id3]);
		expect(JSON.parse(calls[0]?.event_payload ?? "{}").call_id).toBe("c2");
		expect(getPendingClientToolCalls(db, randomUUID())).toEqual([]);
	});

	it("updateClaimedBy rebinds the connection and marks the call sent", () => {
		const threadId = randomUUID();
		const entryId = enqueueClientToolCall(db, threadId, toolPayload, "ws-conn-123");
		updateClaimedBy(db, entryId, "ws-conn-456");
		const entry = findClientToolCallEntry(db, entryId);
		expect(entry?.claimed_by).toBe("ws-conn-456");
		expect(entry?.status).toBe("processing");
		// A settled call is never resurrected.
		acknowledgeClientToolCall(db, entryId);
		updateClaimedBy(db, entryId, "ws-conn-789");
		expect(findClientToolCallEntry(db, entryId)?.status).toBe("acknowledged");
	});

	it("tracks per-connection admission state (#315)", () => {
		const threadId = randomUUID();
		const sent = enqueueClientToolCall(db, threadId, toolPayload, "conn-a");
		const queued = enqueueClientToolCall(db, threadId, { ...toolPayload, call_id: "q" }, "");
		updateClaimedBy(db, sent, "conn-a");
		assignQueuedClientToolCallConnection(db, queued, "conn-a");
		// Binding a queued call does not send it.
		expect(getClientToolCallStatus(db, queued)).toBe("pending");
		expect(countProcessingClientToolCallsForConnection(db, "conn-a")).toBe(1);
		expect(listQueuedClientToolCallsForConnection(db, "conn-a").map((e) => e.message_id)).toEqual([
			queued,
		]);
		expect(hasInFlightClientToolCallsForConnection(db, "conn-a")).toBe(true);
		expect(hasInFlightClientToolCallsForConnection(db, "conn-b")).toBe(false);
		// assign never touches a sent call.
		assignQueuedClientToolCallConnection(db, sent, "conn-b");
		expect(findClientToolCallEntry(db, sent)?.claimed_by).toBe("conn-a");
	});
});

describe("expireClientToolCalls", () => {
	it("expires old entries but not recent ones", () => {
		const threadId = randomUUID();
		const oldId = seedClientCall({ threadId, state: "pending", createdAt: hoursAgo(2) });
		const recentId = enqueueClientToolCall(db, threadId, toolPayload, "conn");
		const expired = expireClientToolCalls(db, 3600_000);
		expect(expired.map((e) => e.message_id)).toEqual([oldId]);
		expect(expired[0]?.claimed_by).toBe("conn");
		expect(getClientToolCallStatus(db, oldId)).toBe("expired");
		expect(getClientToolCallStatus(db, recentId)).toBe("pending");
	});

	it("ages a processing row from its dispatch stamp, not its enqueue time (#315)", () => {
		const threadId = randomUUID();
		const queuedThenSent = seedClientCall({
			threadId,
			state: "processing",
			createdAt: hoursAgo(2),
			claimedAt: new Date().toISOString(),
		});
		const staleSent = seedClientCall({ threadId, state: "processing", createdAt: hoursAgo(2) });
		const expired = expireClientToolCalls(db, 3600_000);
		expect(expired.map((e) => e.message_id)).toEqual([staleSent]);
		expect(getClientToolCallStatus(db, queuedThenSent)).toBe("processing");
	});

	it("does not expire entries for threads in the exclusion set", () => {
		const liveThread = randomUUID();
		const deadThread = randomUUID();
		const liveId = seedClientCall({
			threadId: liveThread,
			state: "processing",
			createdAt: hoursAgo(2),
		});
		const deadId = seedClientCall({
			threadId: deadThread,
			state: "processing",
			createdAt: hoursAgo(2),
		});
		const expired = expireClientToolCalls(db, 3600_000, undefined, [liveThread]);
		expect(expired.map((e) => e.thread_id)).toEqual([deadThread]);
		expect(getClientToolCallStatus(db, liveId)).toBe("processing");
		expect(getClientToolCallStatus(db, deadId)).toBe("expired");
	});

	it("spares a child thread's call while its parent's session is live (#295)", () => {
		const parentThread = randomUUID();
		const childThread = randomUUID();
		const strayThread = randomUUID();
		const oldTime = hoursAgo(2);
		db.run(
			"INSERT INTO threads (id, user_id, interface, host_origin, created_at, last_message_at, modified_at, deleted, parent_thread_id) VALUES (?, 'u', 'aux', 'local', ?, ?, ?, 0, ?)",
			[childThread, oldTime, oldTime, oldTime, parentThread],
		);
		const childId = seedClientCall({
			threadId: childThread,
			state: "processing",
			createdAt: oldTime,
		});
		const strayId = seedClientCall({
			threadId: strayThread,
			state: "processing",
			createdAt: oldTime,
		});
		const expired = expireClientToolCalls(db, 3600_000, undefined, [parentThread], [parentThread]);
		expect(expired.map((e) => e.message_id)).toEqual([strayId]);
		expect(getClientToolCallStatus(db, childId)).toBe("processing");
	});

	it("a live session spares only bound calls; a restart restarts the clock (#947)", () => {
		const threadId = randomUUID();
		const cutOff = seedClientCall({ threadId, state: "processing", createdAt: hoursAgo(2) });
		resetProcessingClientToolCalls(db);
		const bound = seedClientCall({ threadId, state: "processing", createdAt: hoursAgo(2) });
		const scan = (awaited: string[] = []) =>
			expireClientToolCalls(db, 3600_000, undefined, [threadId], [threadId], awaited).map(
				(e) => e.message_id,
			);
		// Sent two hours ago, but its satellite has only been gone since the restart.
		expect(scan()).toEqual([]);

		db.run("UPDATE durable_work SET payload = json_set(payload, '$.unbound_at', ?) WHERE id = ?", [
			hoursAgo(2),
			cutOff,
		]);
		// A running loop times its own calls.
		expect(scan([threadId])).toEqual([]);
		expect(scan()).toEqual([cutOff]);
		expect(getClientToolCallStatus(db, bound)).toBe("processing");
	});

	it("spares a call its in-process awaiter still times, after the loop ended its turn", () => {
		const threadId = randomUUID();
		const awaited = seedClientCall({ threadId, state: "processing", createdAt: hoursAgo(2) });
		const abandoned = seedClientCall({ threadId, state: "processing", createdAt: hoursAgo(2) });
		const expired = expireClientToolCalls(db, 3600_000, undefined, [], [], [], [awaited]);
		expect(expired.map((e) => e.message_id)).toEqual([abandoned]);
		expect(getClientToolCallStatus(db, awaited)).toBe("processing");
	});

	it("expires only entries for the specified thread", () => {
		const thread1 = randomUUID();
		const thread2 = randomUUID();
		seedClientCall({ threadId: thread1, state: "pending", createdAt: hoursAgo(2) });
		const oldId2 = seedClientCall({ threadId: thread2, state: "pending", createdAt: hoursAgo(2) });
		const expired = expireClientToolCalls(db, 3600_000, thread1);
		expect(expired.map((e) => e.thread_id)).toEqual([thread1]);
		expect(getClientToolCallStatus(db, oldId2)).toBe("pending");
		expect(hasPendingClientToolCalls(db, thread1)).toBe(false);
	});
});

describe("cancelClientToolCalls", () => {
	it("expires every in-flight call for one thread regardless of age", () => {
		const thread1 = randomUUID();
		const thread2 = randomUUID();
		enqueueClientToolCall(db, thread1, toolPayload, "conn");
		enqueueClientToolCall(db, thread1, { ...toolPayload, call_id: "c2" }, "conn");
		const other = enqueueClientToolCall(db, thread2, toolPayload, "conn");
		expect(cancelClientToolCalls(db, thread1)).toBe(2);
		expect(getPendingClientToolCalls(db, thread1)).toEqual([]);
		expect(getClientToolCallStatus(db, other)).toBe("pending");
		expect(cancelClientToolCalls(db, randomUUID())).toBe(0);
	});

	it("with queuedBefore, expires only calls queued before it (#1077)", () => {
		const thread = randomUUID();
		const old = enqueueClientToolCall(db, thread, toolPayload, "conn");
		db.run("UPDATE durable_work SET created_at = ? WHERE id = ?", [
			"2026-01-01T00:00:00.000Z",
			old,
		]);
		const fresh = enqueueClientToolCall(db, thread, { ...toolPayload, call_id: "c2" }, "conn");
		expect(cancelClientToolCalls(db, thread, "2026-06-01T00:00:00.000Z")).toBe(1);
		expect(getPendingClientToolCalls(db, thread)).toHaveLength(1);
		expect(getClientToolCallStatus(db, fresh)).toBe("pending");
	});
});

describe("a forwarded stop's cutoff (#1077)", () => {
	const CUTOFF = "2026-06-01T00:00:00.000Z";
	const callFor = (thread: string, callId: string, seq: number, at?: string) => {
		const id = enqueueClientToolCall(db, thread, { ...toolPayload, call_id: callId }, "conn");
		db.run(
			"UPDATE durable_work SET payload = json_set(payload, '$.turn_messages', json(?)) WHERE id = ?",
			[JSON.stringify([{ client_id: "c", client_seq: seq }]), id],
		);
		if (at) db.run("UPDATE durable_work SET created_at = ? WHERE id = ?", [at, id]);
	};

	it("a turn waits only on client calls queued before the cutoff", () => {
		const thread = randomUUID();
		callFor(thread, "new", 2);
		expect(hasPendingClientToolCalls(db, thread)).toBe(true);
		expect(hasPendingClientToolCalls(db, thread, CUTOFF)).toBe(false);
	});

	it("the waiting turn's messages come only from calls queued before the cutoff", () => {
		const thread = randomUUID();
		callFor(thread, "old", 1, "2026-01-01T00:00:00.000Z");
		callFor(thread, "new", 2);
		expect(findWaitingTurnMessages(db, thread, CUTOFF)).toEqual([
			{ client_id: "c", client_seq: 1 },
		]);
		expect(findWaitingTurnMessages(db, thread)).toHaveLength(2);
	});
});

describe("expireClientToolCallsForConnection", () => {
	it("expires pending and processing calls bound to the given connection", () => {
		const thread1 = randomUUID();
		const thread2 = randomUUID();
		const payload = { call_id: "call-1", tool_name: "boundless_edit", arguments: {} };
		const pendingId = enqueueClientToolCall(db, thread1, { ...payload, call_id: "p" }, "dying");
		const processingId = enqueueClientToolCall(db, thread1, { ...payload, call_id: "q" }, "dying");
		updateClaimedBy(db, processingId, "dying");
		const otherId = enqueueClientToolCall(db, thread2, { ...payload, call_id: "r" }, "live");

		const expired = expireClientToolCallsForConnection(db, "dying");
		expect(expired.map((e) => e.message_id).sort()).toEqual([pendingId, processingId].sort());
		expect(getClientToolCallStatus(db, pendingId)).toBe("expired");
		expect(getClientToolCallStatus(db, processingId)).toBe("expired");
		expect(getClientToolCallStatus(db, otherId)).toBe("pending");
		expect(hasPendingClientToolCalls(db, thread1)).toBe(false);
		expect(hasPendingClientToolCalls(db, thread2)).toBe(true);
		expect(expireClientToolCallsForConnection(db, "ws-conn-empty")).toHaveLength(0);
	});

	it("expires an archived aux thread's call when its parent loses the session (#968)", () => {
		const now = new Date().toISOString();
		db.run(
			"INSERT INTO threads (id, user_id, interface, host_origin, created_at, last_message_at, modified_at, deleted, parent_thread_id) VALUES ('archived-aux', 'u', 'aux', 'local', ?1, ?1, ?1, 1, 'parent')",
			[now],
		);
		const payload = { call_id: "call-1", tool_name: "boundless_edit", arguments: {} };
		const id = enqueueClientToolCall(db, "archived-aux", payload, "conn");
		const expired = expireClientToolCallsForConnection(db, "conn", "parent");
		expect(expired.map((e) => e.message_id)).toEqual([id]);
	});
});

describe("boot recovery for client tool calls", () => {
	it("returns every in-flight call to pending and unbound before the generic reset", () => {
		const threadId = randomUUID();
		const userMsgId = randomUUID();
		enqueueMessage(db, userMsgId, threadId);
		claimPending(db, threadId, "host-1");
		const sent = enqueueClientToolCall(db, threadId, toolPayload, "ws-conn-old");
		updateClaimedBy(db, sent, "ws-conn-old");
		const queued = enqueueClientToolCall(db, threadId, { ...toolPayload, call_id: "q" }, "bound");

		expect(resetProcessingClientToolCalls(db)).toBe(2);
		expect(findClientToolCallEntry(db, sent)).toMatchObject({
			status: "pending",
			claimed_by: null,
		});
		// A queued call was bound to a connection that is just as dead.
		expect(findClientToolCallEntry(db, queued)?.claimed_by).toBeNull();
		// The executor claim is left for resetProcessingDurableWork.
		expect(stateOf(userMsgId)).toBe("processing");
		expect(resetProcessingDurableWork(db, "local")).toBe(1);
		expect(stateOf(userMsgId)).toBe("pending");

		// A reconnecting client takes the call over.
		updateClaimedBy(db, sent, "ws-conn-new");
		expect(findClientToolCallEntry(db, sent)).toMatchObject({
			status: "processing",
			claimed_by: "ws-conn-new",
		});
	});

	it("expires queued and sent scheduler-owned calls instead of replaying them after restart", () => {
		const threadId = randomUUID();
		const sent = enqueueClientToolCall(db, threadId, toolPayload, "old", { inlineOwned: true });
		updateClaimedBy(db, sent, "old");
		const queued = enqueueClientToolCall(db, threadId, { ...toolPayload, call_id: "q" }, "old", {
			inlineOwned: true,
		});
		expect(resetProcessingClientToolCalls(db)).toBe(0);
		expect(findClientToolCallEntry(db, sent)).toMatchObject({
			status: "expired",
			inline_owned: true,
		});
		expect(getClientToolCallStatus(db, queued)).toBe("expired");
	});

	it("expires awaited calls v0.0.350 queued without the owner flag (#947)", () => {
		const threadId = randomUUID();
		const background = enqueueClientToolCall(
			db,
			threadId,
			{ ...toolPayload, call_id: `yard-client-${randomUUID()}` },
			"old",
		);
		updateClaimedBy(db, background, "old");
		enqueueToolResult(db, threadId, "foreground");
		expect(hasPending(db, threadId)).toBe(false);
		expect(resetProcessingClientToolCalls(db)).toBe(0);
		expect(getClientToolCallStatus(db, background)).toBe("expired");
		expect(hasPending(db, threadId)).toBe(true);
	});

	it("listThreadsWithPendingDispatch covers every pending dispatch row", () => {
		const a = randomUUID();
		const b = randomUUID();
		const c = randomUUID();
		enqueueMessage(db, randomUUID(), a);
		enqueueClientToolCall(db, b, toolPayload, "conn");
		enqueueMessage(db, randomUUID(), c);
		claimPending(db, c, "host-1");
		expect(listThreadsWithPendingDispatch(db).sort()).toEqual([a, b].sort());
	});

	describe("wakes no dispatch can claim (#1071)", () => {
		const now = new Date().toISOString();
		function thread(id: string, agentId: string | null) {
			db.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, created_at, last_message_at, modified_at, deleted, agent_id) VALUES (?, 'u', 'aux', 'h', 0, ?, ?, ?, 0, ?)",
				[id, now, now, now, agentId],
			);
		}
		function seed(threadId: string, metadata: string | null) {
			db.run(
				"INSERT INTO messages (id, thread_id, role, content, created_at, modified_at, host_origin, deleted, metadata) VALUES (?, ?, 'user', 'go', ?, ?, 'h', 0, ?)",
				[randomUUID(), threadId, now, now, metadata],
			);
		}
		const stateOfKey = (key: string) =>
			(
				db.query("SELECT claim_state FROM durable_work WHERE idempotency_key = ?").get(key) as {
					claim_state: string;
				}
			).claim_state;

		it("retires only a foreground aux thread's client-result wakes, and lists no such thread", () => {
			thread("fg", "agent");
			seed("fg", null);
			thread("bg", "agent");
			seed("bg", JSON.stringify({ background_parent: { thread_id: "main", call_id: "p" } }));
			thread("main", null);
			enqueueToolResult(db, "fg", "old");
			enqueueToolResult(db, "bg", "old");
			enqueueToolResult(db, "main", "old");
			enqueueToolResult(db, "unsynced", "old");
			enqueueNotification(db, "fg", { type: "note" }, "fg-note");

			expect(listThreadsWithPendingDispatch(db).sort()).toEqual(["bg", "main", "unsynced"]);
			expect(retireUnclaimableAuxToolResults(db)).toBe(1);
			expect(stateOfKey("tool-result:fg:old")).toBe("consumed");
			expect(stateOfKey("tool-result:bg:old")).toBe("pending");
			expect(stateOfKey("tool-result:main:old")).toBe("pending");
			expect(stateOfKey("tool-result:unsynced:old")).toBe("pending");
			expect(stateOfKey("fg-note")).toBe("pending");
			expect(retireUnclaimableAuxToolResults(db)).toBe(0);
		});

		it("reads past malformed message metadata on an aux thread", () => {
			thread("fg", "agent");
			seed("fg", "{not json");
			thread("bg", "agent");
			seed("bg", "{not json");
			seed("bg", JSON.stringify({ background_parent: { thread_id: "main", call_id: "p" } }));
			thread("main", null);
			for (const id of ["fg", "bg", "main"]) enqueueToolResult(db, id, "old");

			expect(listThreadsWithPendingDispatch(db).sort()).toEqual(["bg", "main"]);
			expect(retireUnclaimableAuxToolResults(db)).toBe(1);
			expect(stateOfKey("tool-result:fg:old")).toBe("consumed");
			expect(stateOfKey("tool-result:bg:old")).toBe("pending");
		});
	});
});

// #76 — tool backgrounding. A tool that returns a DeferredToolResult gets a
// placeholder tool_result written by the loop; when its background work lands,
// resolveDeferredToolResult swaps the placeholder content for the real result
// and re-wakes the loop through the same enqueueToolResult path the WS
// client-tool track uses.
describe("resolveDeferredToolResult", () => {
	const siteId = "test-site";

	function insertPlaceholder(
		threadId: string,
		callId: string,
		content = "[Background: running]",
		opts: { deleted?: number; role?: string; createdAt?: string } = {},
	): string {
		const id = randomUUID();
		const now = opts.createdAt ?? new Date().toISOString();
		db.run(
			`INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin, deleted, exit_code, metadata)
			 VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, NULL, NULL)`,
			[
				id,
				threadId,
				opts.role ?? "tool_result",
				content,
				callId,
				now,
				now,
				siteId,
				opts.deleted ?? 0,
			],
		);
		return id;
	}

	function contentOf(id: string): { content: string; exit_code: number | null } {
		return db.query("SELECT content, exit_code FROM messages WHERE id = ?").get(id) as {
			content: string;
			exit_code: number | null;
		};
	}

	it("swaps the placeholder content for the real result and enqueues a re-wake", () => {
		const threadId = randomUUID();
		const callId = "call-bg-1";
		const placeholderId = insertPlaceholder(threadId, callId);

		resolveDeferredToolResult(db, threadId, callId, "aux found 3 files", false, siteId);

		const row = contentOf(placeholderId);
		expect(row.content).toBe("aux found 3 files");
		expect(row.exit_code).toBe(0);

		const pending = rowsFor(threadId, TOOL_RESULT).filter(
			(r) => r.claim_state === "pending" && r.event_payload === JSON.stringify({ call_id: callId }),
		);
		expect(pending).toHaveLength(1);
	});

	it("marks exit_code 1 when the background work failed", () => {
		const threadId = randomUUID();
		const callId = "call-bg-err";
		const placeholderId = insertPlaceholder(threadId, callId);

		resolveDeferredToolResult(db, threadId, callId, "Error: aux blew up", true, siteId);

		const row = contentOf(placeholderId);
		expect(row.content).toBe("Error: aux blew up");
		expect(row.exit_code).toBe(1);
	});

	// Race: background work can finish before the loop has persisted the
	// placeholder. The enqueue must still happen so the loop wakes and reads
	// whatever it wrote on its own iteration — dropping it would stall the thread.
	it("still enqueues the re-wake when no placeholder exists yet", () => {
		const threadId = randomUUID();
		const callId = "call-bg-race";

		resolveDeferredToolResult(db, threadId, callId, "result arrived early", false, siteId);

		expect(rowsFor(threadId, TOOL_RESULT).filter((r) => r.claim_state === "pending")).toHaveLength(
			1,
		);
	});

	// call_ids are reused across turns (boundless emits call_1, call_2, … every
	// turn), so the newest row for a given (thread, call_id) is the live one.
	it("resolves the most recent placeholder when a call_id was reused", () => {
		const threadId = randomUUID();
		const callId = "call_1";
		const oldId = insertPlaceholder(threadId, callId, "[old turn placeholder]", {
			createdAt: "2026-01-01T00:00:00.000Z",
		});
		const newId = insertPlaceholder(threadId, callId, "[current turn placeholder]", {
			createdAt: "2026-06-01T00:00:00.000Z",
		});

		resolveDeferredToolResult(db, threadId, callId, "fresh result", false, siteId);

		expect(contentOf(newId).content).toBe("fresh result");
		expect(contentOf(oldId).content).toBe("[old turn placeholder]");
	});

	it("ignores soft-deleted placeholders", () => {
		const threadId = randomUUID();
		const callId = "call-bg-deleted";
		const deletedId = insertPlaceholder(threadId, callId, "[tombstoned]", { deleted: 1 });

		resolveDeferredToolResult(db, threadId, callId, "should not land here", false, siteId);

		expect(contentOf(deletedId).content).toBe("[tombstoned]");
	});

	it("does not touch rows of other roles that share the tool_name", () => {
		const threadId = randomUUID();
		const callId = "call-bg-role";
		const toolCallId = insertPlaceholder(threadId, callId, "[the tool_call row]", {
			role: "tool_call",
		});

		resolveDeferredToolResult(db, threadId, callId, "real result", false, siteId);

		expect(contentOf(toolCallId).content).toBe("[the tool_call row]");
	});

	it("scopes resolution to the owning thread", () => {
		const threadA = randomUUID();
		const threadB = randomUUID();
		const callId = "call-shared";
		const aId = insertPlaceholder(threadA, callId, "[thread A placeholder]");
		const bId = insertPlaceholder(threadB, callId, "[thread B placeholder]");

		resolveDeferredToolResult(db, threadA, callId, "A's result", false, siteId);

		expect(contentOf(aId).content).toBe("A's result");
		expect(contentOf(bId).content).toBe("[thread B placeholder]");
	});

	// The re-wake rides enqueueToolResult, which is idempotent on
	// (thread_id, call_id) while a prior re-drive is still in flight.
	it("is idempotent on repeat resolution while the re-wake is still pending", () => {
		const threadId = randomUUID();
		const callId = "call-bg-dup";
		insertPlaceholder(threadId, callId);

		resolveDeferredToolResult(db, threadId, callId, "first", false, siteId);
		resolveDeferredToolResult(db, threadId, callId, "second", false, siteId);

		expect(rowsFor(threadId, TOOL_RESULT).filter((r) => r.claim_state === "pending")).toHaveLength(
			1,
		);
	});

	it("routes the placeholder update through the change-log outbox", () => {
		const threadId = randomUUID();
		const callId = "call-bg-sync";
		const placeholderId = insertPlaceholder(threadId, callId);
		const before = db.query("SELECT COUNT(*) AS c FROM change_log").get() as { c: number };

		resolveDeferredToolResult(db, threadId, callId, "synced result", false, siteId);

		const after = db.query("SELECT COUNT(*) AS c FROM change_log").get() as { c: number };
		expect(after.c).toBeGreaterThan(before.c);
		const entry = db
			.query(
				"SELECT table_name, row_id FROM change_log WHERE row_id = ? ORDER BY rowid DESC LIMIT 1",
			)
			.get(placeholderId) as { table_name: string; row_id: string } | null;
		expect(entry?.table_name).toBe("messages");
	});

	// #220: resolution stamps proof-of-delivery on the row itself so the
	// dispatcher's clobber guard keys on "was the result delivered" instead of
	// "was the in-flight marker present" (which has been observed missing).
	it("stamps background_delivered and drops the in-flight marker on resolution", () => {
		const threadId = randomUUID();
		const callId = "call-bg-stamp";
		const placeholderId = insertPlaceholder(threadId, callId);
		db.run("UPDATE messages SET metadata = ? WHERE id = ?", [
			JSON.stringify({ background: true, aux_thread: "child-1" }),
			placeholderId,
		]);

		resolveDeferredToolResult(db, threadId, callId, "done", false, siteId);

		const row = db.query("SELECT metadata FROM messages WHERE id = ?").get(placeholderId) as {
			metadata: string;
		};
		const meta = JSON.parse(row.metadata) as Record<string, unknown>;
		expect(meta.background_delivered).toBe(true);
		expect(meta.background).toBeUndefined();
		expect(meta.aux_thread).toBe("child-1");
	});

	// #220 defect 1 (observed live 2026-08-24, two placeholders in one batch):
	// a placeholder that MISSED its `background` stamp entirely (metadata NULL)
	// must still read as undelivered before resolution and delivered after —
	// the fail-safe direction is to deliver.
	it("treats an unstamped placeholder as undelivered, then delivered after resolution", () => {
		const threadId = randomUUID();
		const callId = "call-bg-nostamp";
		const placeholderId = insertPlaceholder(threadId, callId); // metadata NULL — the missing-stamp shape

		expect(findBackgroundPlaceholderDeliveryState(db, threadId, callId)).toEqual({
			id: placeholderId,
			delivered: false,
		});

		resolveDeferredToolResult(db, threadId, callId, "recovered result", false, siteId);

		expect(findBackgroundPlaceholderDeliveryState(db, threadId, callId)?.delivered).toBe(true);
		expect(contentOf(placeholderId).content).toBe("recovered result");
	});

	it("reports no delivery state when no placeholder row exists", () => {
		expect(findBackgroundPlaceholderDeliveryState(db, randomUUID(), "call-none")).toBeNull();
	});

	// #950: a parent may reuse a call ID, so each result names the errand it belongs to.
	describe("with an owner", () => {
		const callId = "call_1";
		const SEEDED = "2026-03-01T00:00:00.000Z";
		const place = (threadId: string, createdAt: string, metadata: object | null) => {
			const id = insertPlaceholder(threadId, callId, `[at ${createdAt}]`, { createdAt });
			if (metadata)
				db.run("UPDATE messages SET metadata = ? WHERE id = ?", [JSON.stringify(metadata), id]);
			return id;
		};
		const resolveAux = (threadId: string, auxThread: string, content: string) =>
			resolveDeferredToolResult(
				db,
				threadId,
				callId,
				content,
				false,
				siteId,
				undefined,
				undefined,
				{
					owner: { auxThread, since: SEEDED },
				},
			);

		it("writes to its own placeholder, not a newer one with the same call ID", () => {
			const threadId = randomUUID();
			const first = place(threadId, "2026-03-01T00:00:01.000Z", {
				background: true,
				aux_thread: "a",
			});
			const second = place(threadId, "2026-03-01T00:00:02.000Z", {
				background: true,
				aux_thread: "b",
			});
			resolveAux(threadId, "a", "from a");
			expect(contentOf(first).content).toBe("from a");
			expect(contentOf(second).content).toStartWith("[at");
			const state = (auxThread: string) =>
				findBackgroundPlaceholderDeliveryState(db, threadId, callId, { auxThread, since: SEEDED });
			expect(state("a")).toEqual({ id: first, delivered: true });
			expect(state("b")).toEqual({ id: second, delivered: false });
			expect(state("c")).toBeNull();
		});

		it("uses an unlabelled row only when it was stored after the errand began", () => {
			const threadId = randomUUID();
			const earlier = place(threadId, "2026-02-01T00:00:00.000Z", null);
			resolveAux(threadId, "a", "must not land");
			expect(contentOf(earlier).content).toStartWith("[at");
			const own = place(threadId, "2026-03-01T00:00:01.000Z", { background: true });
			const later = place(threadId, "2026-03-01T00:00:02.000Z", null);
			resolveAux(threadId, "a", "from a");
			expect(contentOf(own).content).toBe("from a");
			expect(contentOf(later).content).toStartWith("[at");
		});

		it("wakes the thread again when the call ID's earlier wake was already used", () => {
			const threadId = randomUUID();
			place(threadId, "2026-03-01T00:00:01.000Z", { background: true, aux_thread: "a" });
			resolveAux(threadId, "a", "from a");
			acknowledgeBatch(db, claimPending(db, threadId, siteId));
			place(threadId, "2026-03-01T00:00:02.000Z", { background: true, aux_thread: "b" });
			resolveAux(threadId, "b", "from b");
			expect(hasPending(db, threadId)).toBe(true);
			acknowledgeBatch(db, claimPending(db, threadId, siteId));
			// A repeat of a delivery already made adds nothing.
			resolveAux(threadId, "b", "from b");
			expect(hasPending(db, threadId)).toBe(false);
		});

		it("never writes to an unlabelled row that is not this errand's placeholder (#955)", () => {
			const threadId = randomUUID();
			const foreground = place(threadId, "2026-03-01T00:00:01.000Z", null);
			db.run("UPDATE messages SET content = 'threads: aux-a' WHERE id = ?", [foreground]);
			resolveAux(threadId, "aux-a", "from a");
			expect(contentOf(foreground).content).toBe("threads: aux-a");
			const lostMetadata = place(threadId, "2026-03-01T00:00:02.000Z", null);
			db.run("UPDATE messages SET content = ? WHERE id = ?", [
				"Auxiliary agent 'w' queued on thread aux-b — running in background. Result will arrive when complete.",
				lostMetadata,
			]);
			resolveAux(threadId, "aux-b", "from b");
			expect(contentOf(lostMetadata).content).toBe("from b");
			expect(
				findBackgroundPlaceholderDeliveryState(db, threadId, callId, {
					auxThread: "aux-b",
					since: SEEDED,
				})?.delivered,
			).toBe(true);
		});

		describe("when the result is early (#955)", () => {
			const take = (threadId: string) =>
				takeEarlyBackgroundResult(db, threadId, callId, { aux_thread: threadId });

			it("turns the held notification into one tool_result wake", () => {
				const threadId = randomUUID();
				expect(take(threadId)).toBeNull();
				resolveAux(threadId, threadId, "early");
				resolveAux(threadId, threadId, "early");
				expect(take(threadId)?.content).toBe("early");
				expect(claimPending(db, threadId, siteId).map((e) => e.event_type)).toEqual([TOOL_RESULT]);
			});

			it("does not repeat a result another loop already took", () => {
				const threadId = randomUUID();
				resolveAux(threadId, threadId, "early");
				acknowledgeBatch(db, claimPending(db, threadId, siteId));
				expect(take(threadId)?.content).toContain("already delivered");
				expect(hasPending(db, threadId)).toBe(false);
			});

			it("stores the result without a wake once the thread is cancelled", () => {
				const threadId = randomUUID();
				resolveAux(threadId, threadId, "early");
				expect(cancelQueuedWork(db, threadId)).toEqual({ queued: 0, claimed: 0, cancelled: [] });
				expect(take(threadId)?.content).toBe("early");
				expect(hasPending(db, threadId)).toBe(false);
			});

			it("keeps the held result when storing the placeholder rolls back", () => {
				const threadId = randomUUID();
				resolveAux(threadId, threadId, "early");
				expect(() =>
					withTx(db, () => {
						expect(take(threadId)?.content).toBe("early");
						throw new Error("insert failed");
					}),
				).toThrow("insert failed");
				const claimed = claimPending(db, threadId, siteId);
				expect(claimed.map((e) => e.event_type)).toEqual(["notification"]);
				expect(claimed[0]?.event_payload).toContain("early");
			});

			it("keeps background results, and nothing else, unclaimable until every scheduled run ends", () => {
				const threadId = randomUUID();
				const releases = [holdBackgroundWakes(db, threadId), holdBackgroundWakes(db, threadId)];
				resolveAux(threadId, threadId, "early");
				expect(hasPending(db, threadId)).toBe(false);
				expect(claimPending(db, threadId, siteId)).toEqual([]);

				// A user message and a foreground call's result still run at once.
				enqueueMessage(db, randomUUID(), threadId);
				enqueueToolResult(db, threadId, "foreground");
				expect(hasPending(db, threadId)).toBe(true);
				expect(claimPending(db, threadId, siteId).map((e) => e.event_type)).toEqual([
					"user_message",
					TOOL_RESULT,
				]);

				// Taken by the run: its wake waits as well.
				expect(take(threadId)?.content).toBe("early");
				releases[0]?.();
				releases[0]?.();
				expect(hasPending(db, threadId)).toBe(false);
				releases[1]?.();
				expect(hasPending(db, threadId)).toBe(true);
				expect(claimPending(db, threadId, siteId).map((e) => e.event_type)).toEqual([TOOL_RESULT]);
			});

			it("holds a cancelled background tool's error without a wake", () => {
				const threadId = randomUUID();
				resolveDeferredToolResult(
					db,
					threadId,
					callId,
					"stopped",
					true,
					siteId,
					undefined,
					undefined,
					{
						owner: { executionId: threadId },
						wake: false,
					},
				);
				expect(hasPending(db, threadId)).toBe(false);
				const early = takeEarlyBackgroundResult(db, threadId, callId, {
					background_tool: { execution_id: threadId },
				});
				expect(early).toMatchObject({ content: "stopped", exitCode: 1 });
				expect(hasPending(db, threadId)).toBe(false);
			});
		});

		it("marks only a live background tool's wake as one a finished aux must act on", () => {
			const wake = (interrupted: boolean) => {
				const threadId = randomUUID();
				place(threadId, SEEDED, { background: true, background_tool: { execution_id: "bg-1" } });
				resolveDeferredToolResult(db, threadId, callId, "x", false, siteId, undefined, undefined, {
					owner: { executionId: "bg-1" },
					interrupted,
				});
				return claimPending(db, threadId, siteId).map(isBackgroundToolWake);
			};
			expect(wake(false)).toEqual([true]);
			expect(wake(true)).toEqual([false]);
		});
	});

	it("stores neither the result nor an event when the wake cannot be queued", () => {
		const threadId = randomUUID();
		const placeholderId = insertPlaceholder(threadId, "call-atomic");
		const bus = new TypedEventEmitter();
		let events = 0;
		bus.on("changelog:written", () => events++);
		bus.on("background:count", () => events++);
		setChangelogEventBus(bus);
		db.run(
			"CREATE TRIGGER no_wake BEFORE INSERT ON durable_work BEGIN SELECT RAISE(ABORT, 'spool down'); END",
		);
		try {
			expect(() =>
				resolveDeferredToolResult(db, threadId, "call-atomic", "result", false, siteId, bus),
			).toThrow("spool down");
			expect(contentOf(placeholderId).content).toBe("[Background: running]");
			expect(events).toBe(0);
			db.run("DROP TRIGGER no_wake");
			const wakeAtEvent: boolean[] = [];
			bus.on("changelog:written", () =>
				wakeAtEvent.push(!db.inTransaction && hasPending(db, threadId)),
			);
			resolveDeferredToolResult(db, threadId, "call-atomic", "result", false, siteId, bus);
			expect(wakeAtEvent).toEqual([true]);
		} finally {
			setChangelogEventBus(null);
		}
	});
});
// #201 — a NESTED (aux) loop resolves client tools inline and keeps running, so
// nothing will ever claim the re-wake `enqueueToolResult` queued. Left pending it
// becomes a phantom wakeup that crash recovery re-dispatches on the next boot.
describe("acknowledgeToolResultForCall", () => {
	const statesFor = (threadId: string) => rowsFor(threadId, TOOL_RESULT).map((r) => r.claim_state);

	it("retires the pending tool_result wakeup for the call only", () => {
		const threadId = randomUUID();
		const otherThread = randomUUID();
		enqueueToolResult(db, threadId, "call-1");
		enqueueToolResult(db, threadId, "call-2");
		enqueueToolResult(db, otherThread, "call-1");
		enqueueClientToolCall(
			db,
			threadId,
			{ call_id: "call-1", tool_name: "boundless_read", arguments: {} },
			"conn-1",
		);

		acknowledgeToolResultForCall(db, threadId, "call-1");
		acknowledgeToolResultForCall(db, threadId, "call-1");

		const byCall = new Map(
			rowsFor(threadId, TOOL_RESULT).map((r) => [
				(JSON.parse(r.event_payload ?? "{}") as { call_id: string }).call_id,
				r.claim_state,
			]),
		);
		expect(byCall.get("call-1")).toBe("consumed");
		expect(byCall.get("call-2")).toBe("pending");
		expect(statesFor(otherThread)).toEqual(["pending"]);
		expect(rowsFor(threadId, CLIENT_TOOL_CALL).map((r) => r.claim_state)).toEqual(["pending"]);
	});

	// The inline resolver calls this unconditionally, including on paths where no
	// entry was ever queued (e.g. no live session), so it must not throw.
	it("is a no-op when no matching entry exists", () => {
		const threadId = randomUUID();
		expect(() => acknowledgeToolResultForCall(db, threadId, "never")).not.toThrow();
		expect(statesFor(threadId)).toEqual([]);
	});

	it("leaves no pending wakeups behind an aux loop that resolves inline (#253)", () => {
		const threadId = randomUUID();
		for (let i = 0; i < 5; i++) {
			enqueueToolResult(db, threadId, `call_${i}`);
			acknowledgeToolResultForCall(db, threadId, `call_${i}`);
		}
		expect(statesFor(threadId).every((state) => state === "consumed")).toBe(true);
		expect(hasPending(db, threadId)).toBe(false);
	});
});

describe("claimPendingNotifications (#294)", () => {
	it("claims only notification entries and leaves tool_result and user rows pending", () => {
		const threadId = randomUUID();
		const userMsg = randomUUID();
		enqueueMessage(db, userMsg, threadId);
		enqueueToolResult(db, threadId, "call-1");
		const notifId = enqueueNotification(db, threadId, { type: "proactive", content: "steer" });

		const claimed = claimPendingNotifications(db, threadId, "host-1");
		expect(claimed.map((e) => e.message_id)).toEqual([notifId]);
		expect(claimed[0]?.durable_work_id).toBeTruthy();
		for (const row of rowsFor(threadId)) {
			expect(row.claim_state).toBe(row.message_id === notifId ? "processing" : "pending");
		}
		acknowledgeBatch(db, claimed);
		expect(claimPendingNotifications(db, threadId, "host-1")).toHaveLength(0);
	});
});

describe("keepUnwrittenNotification (#960)", () => {
	it("rides along with the next wake but never wakes, resets or outruns held tool results", () => {
		const threadId = randomUUID();
		const kept = enqueueNotification(db, threadId, { type: "proactive", content: "steer" });
		const [first] = claimPending(db, threadId, "host-1");
		if (!first) throw new Error("nothing claimed");
		keepUnwrittenNotification(db, first);

		expect(resetProcessingDurableDispatchForThread(db, threadId)).toBe(0);
		expect(hasPending(db, threadId)).toBe(false);
		expect(claimPending(db, threadId, "host-1")).toEqual([]);

		// A tool result still held for another client call does not start a turn either (#947).
		const call = enqueueClientToolCall(
			db,
			threadId,
			{ call_id: "c2", tool_name: "t", arguments: {} },
			"conn",
		);
		enqueueToolResult(db, threadId, "c1");
		expect(claimPending(db, threadId, "host-1")).toEqual([]);
		acknowledgeClientToolCall(db, call);

		const claimed = claimPending(db, threadId, "host-1");
		expect(claimed.map((e) => e.event_type)).toEqual(["notification", TOOL_RESULT]);
		expect(claimed[0]?.message_id).toBe(kept);
		// The new claim owns the row; the earlier token is dead.
		acknowledgeBatch(db, [first]);
		expect(rowsFor(threadId).find((r) => r.message_id === kept)?.claim_state).toBe("processing");
		// Claimed again, it is an ordinary claim, so a yield returns it.
		expect(resetProcessingDurableDispatchForThread(db, threadId)).toBe(2);
	});

	it("is returned to pending by boot recovery, on a new connection with nothing in memory", () => {
		const threadId = randomUUID();
		enqueueNotification(db, threadId, { type: "proactive", content: "steer" });
		for (const entry of claimPending(db, threadId, "host-1")) keepUnwrittenNotification(db, entry);

		// The kept ids belong to the connection, so the next process has none.
		db.close();
		db = createDatabase(dbPath);
		applySchema(db);
		expect(unwrittenNotificationIds(db, threadId)).toBe("[]");
		expect(hasPending(db, threadId)).toBe(false);

		resetProcessingDurableWork(db, "local");
		expect(listThreadsWithPendingDispatch(db)).toContain(threadId);
		const claimed = claimPending(db, threadId, "host-1");
		expect(claimed.map((e) => JSON.parse(e.event_payload ?? "").content)).toEqual(["steer"]);
	});

	function keep(threadId: string, content: string): string {
		const id = enqueueNotification(db, threadId, { type: "proactive", content });
		for (const entry of claimPending(db, threadId, "host-1")) keepUnwrittenNotification(db, entry);
		return id;
	}

	it("claims kept and pending rows oldest first, whatever their state (#962)", () => {
		const threadId = randomUUID();
		const ids = [keep(threadId, "a"), keep(threadId, "b")];
		for (const content of ["c", "d"])
			ids.push(enqueueNotification(db, threadId, { type: "proactive", content }));
		// Equal times fall back to insertion order; "c" is older than all of them.
		db.run("UPDATE durable_work SET created_at = '2026-01-02T00:00:00.000Z'");
		db.run(
			"UPDATE durable_work SET created_at = '2026-01-01T00:00:00.000Z' WHERE json_extract(payload, '$.message_id') = ?",
			[ids[2] as string],
		);
		expect(claimPending(db, threadId, "host-1").map((e) => e.message_id)).toEqual(
			[2, 0, 1, 3].map((i) => ids[i] as string),
		);
	});

	it("keeps a kept background result held while a scheduled run is live (#955, #962)", () => {
		const threadId = randomUUID();
		enqueueNotification(db, threadId, { type: "background_result" }, "background-result:aux-1");
		for (const entry of claimPending(db, threadId, "host-1")) keepUnwrittenNotification(db, entry);
		const release = holdBackgroundWakes(db, threadId);
		enqueueMessage(db, "m1", threadId);
		expect(claimPending(db, threadId, "host-1").map((e) => e.message_id)).toEqual(["m1"]);
		release();
		enqueueMessage(db, "m2", threadId);
		expect(claimPending(db, threadId, "host-1")).toHaveLength(2);
	});

	it("leaves a kept row for the next real turn when only cache-warm pokes woke the thread (#962)", () => {
		const threadId = randomUUID();
		const kept = keep(threadId, "steer");
		const poke = enqueueNotification(db, threadId, { type: "cache_warm_poke" });
		expect(claimPending(db, threadId, "host-1").map((e) => e.message_id)).toEqual([poke]);
		enqueueMessage(db, "m1", threadId);
		expect(claimPending(db, threadId, "host-1").map((e) => e.message_id)).toEqual([kept, "m1"]);
	});

	it("never visits consumed rows to look for an outstanding client call (#966)", () => {
		const threadId = randomUUID();
		acknowledgeClientToolCall(db, enqueueClientToolCall(db, threadId, toolPayload, "conn"));
		const reads = (fn: () => unknown): string[] => {
			const selects: string[] = [];
			const query = db.query.bind(db);
			db.query = ((sql: string) => {
				if (/^\s*select/i.test(sql) && sql.includes("durable_work")) selects.push(sql);
				return query(sql);
			}) as typeof db.query;
			fn();
			db.query = query;
			return selects.flatMap((sql) =>
				(db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail: string }>)
					.map((step) => step.detail)
					.filter((detail) => detail.includes("durable_work")),
			);
		};
		// Both indexes hold only rows in one in-flight state.
		const pending = expect.stringContaining("USING INDEX idx_durable_work_claimable");
		const processing = expect.stringContaining("USING INDEX idx_durable_work_processing");
		expect(reads(() => hasPendingClientToolCalls(db, threadId))).toEqual([pending, processing]);

		enqueueToolResult(db, threadId, "c1");
		// #1085: a held notification's link check probes its wake row by primary key only.
		const wakeProbe = expect.stringMatching(
			/^SEARCH w USING INDEX sqlite_autoindex_durable_work_1 \(id=\?\)$/,
		);
		expect(reads(() => hasPending(db, threadId))).toEqual([
			pending,
			wakeProbe,
			pending,
			processing,
		]);
		expect(reads(() => claimPending(db, threadId, "host-1"))).toEqual([
			pending,
			wakeProbe,
			pending,
			processing,
		]);
	});

	it("finds pending and kept rows through an index (#962)", () => {
		const threadId = randomUUID();
		keep(threadId, "steer");
		enqueueMessage(db, "m1", threadId);
		const selects: string[] = [];
		const query = db.query.bind(db);
		db.query = ((sql: string) => {
			if (/^\s*select/i.test(sql) && sql.includes("durable_work")) selects.push(sql);
			return query(sql);
		}) as typeof db.query;
		expect(claimPending(db, threadId, "host-1")).toHaveLength(2);
		db.query = query;

		const plan = selects.flatMap((sql) =>
			(db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail: string }>).map(
				(step) => step.detail,
			),
		);
		const reads = plan.filter((detail) => detail.includes("durable_work"));
		// #1085: each select's held-notification check probes a wake row by primary key only.
		const wakeProbe = expect.stringMatching(
			/^SEARCH w USING INDEX sqlite_autoindex_durable_work_1 \(id=\?\)$/,
		);
		expect(reads).toEqual([
			expect.stringContaining("USING INDEX idx_durable_work_claimable"),
			wakeProbe,
			expect.stringMatching(/USING INDEX sqlite_autoindex_durable_work_1 \(id=\?\)/),
			wakeProbe,
		]);
	});
});
