import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { applySchema, createDatabase } from "@bound/core";
import { TypedEventEmitter } from "@bound/shared";
import type { ServerWebSocket } from "bun";
import { createWebSocketHandler } from "../websocket";

// Mock WebSocket class for testing
class MockWebSocket {
	readyState = 1;
	messages: unknown[] = [];

	send(message: string | Buffer) {
		this.messages.push(typeof message === "string" ? JSON.parse(message) : message);
	}

	getSentMessages() {
		return this.messages;
	}

	clearMessages() {
		this.messages = [];
	}

	close() {
		this.readyState = 3;
	}
}

describe("WebSocket Reconnect and Expiry (AC7.1-AC7.3)", () => {
	let db: Database;
	let eventBus: TypedEventEmitter;
	let handler: ReturnType<typeof createWebSocketHandler>;
	const siteId = "test-site-id";
	let threadId: string;

	beforeEach(async () => {
		db = createDatabase(":memory:");
		applySchema(db);
		eventBus = new TypedEventEmitter();
		handler = createWebSocketHandler({
			eventBus,
			db,
			siteId,
			defaultUserId: "test-user",
			hostOrigin: "localhost:3000",
		});

		// Create a test thread using raw insert with all required fields
		threadId = randomUUID();
		const now = new Date().toISOString();
		db.prepare(
			`INSERT INTO threads
			 (id, user_id, interface, host_origin, last_message_at, created_at, modified_at, deleted)
			 VALUES (?, ?, ?, ?, ?, ?, ?, 0)`,
		).run(threadId, "test-user", "web", "localhost:3000", now, now, now);
	});

	afterEach(() => {
		handler.cleanup();
	});

	describe("AC7.1: Reconnect re-delivery", () => {
		it("does not re-deliver tool calls when tool name doesn't match", () => {
			// Create a pending client tool call entry with a specific tool name
			const callId = "call-1";
			const toolName = "test_tool";
			const now = new Date().toISOString();
			const entryId = randomUUID();

			db.prepare(
				`INSERT INTO durable_work (id, target_site_id, kind, payload, idempotency_key, claim_state, attempt_count, created_at)
				 VALUES (?1, 'local', 'dispatch_message', json_object('message_id', ?1, 'thread_id', ?2, 'event_type', 'client_tool_call', 'event_payload', ?3, 'connection_id', ?4), 'client-tool-call:' || ?1, 'pending', 0, COALESCE(?5, ?6))`,
			).run(
				entryId,
				threadId,
				JSON.stringify({
					call_id: callId,
					tool_name: toolName,
					arguments: { arg1: "value" },
				}),
				"old-connection-id",
				now,
				now,
			);

			// Client configures different tools
			const ws = new MockWebSocket() as unknown as ServerWebSocket<unknown>;
			handler.open(ws);

			const configMsg = JSON.stringify({
				type: "session:configure",
				tools: [
					{
						type: "function",
						function: {
							name: "different_tool",
							description: "A different tool",
							parameters: { type: "object" },
						},
					},
				],
			});

			handler.message(ws, configMsg);

			// Subscribe to the thread
			const subscribeMsg = JSON.stringify({
				type: "thread:subscribe",
				thread_id: threadId,
			});

			handler.message(ws, subscribeMsg);

			// Get the sent messages
			const sentMessages = (ws as unknown as MockWebSocket).getSentMessages();

			// Should NOT have received the tool:call (tool name doesn't match)
			const toolCallMsg = sentMessages.find((msg: any) => msg.type === "tool:call");
			expect(toolCallMsg).toBeUndefined();

			// The entry should still be pending (not re-delivered)
			const entry = db
				.prepare(
					`SELECT CASE WHEN claim_state = 'consumed' THEN CASE WHEN last_error = 'client_tool_call expired' THEN 'expired' ELSE 'acknowledged' END ELSE claim_state END AS status FROM durable_work WHERE id = ? AND kind = 'dispatch_message' AND json_extract(payload, '$.event_type') = 'client_tool_call'`,
				)
				.get(entryId) as { status: string };
			expect(entry.status).toBe("pending");
		});
	});

	describe("AC7.2: claimed_by update on reconnect", () => {
		it("updates claimed_by to new connection_id when re-delivering", () => {
			// Create a pending client tool call entry
			const callId = "call-1";
			const toolName = "test_tool";
			const now = new Date().toISOString();
			const entryId = randomUUID();
			const oldConnectionId = "old-conn-id";

			db.prepare(
				`INSERT INTO durable_work (id, target_site_id, kind, payload, idempotency_key, claim_state, attempt_count, created_at)
				 VALUES (?1, 'local', 'dispatch_message', json_object('message_id', ?1, 'thread_id', ?2, 'event_type', 'client_tool_call', 'event_payload', ?3, 'connection_id', ?4), 'client-tool-call:' || ?1, 'pending', 0, COALESCE(?5, ?6))`,
			).run(
				entryId,
				threadId,
				JSON.stringify({
					call_id: callId,
					tool_name: toolName,
					arguments: { arg1: "value" },
				}),
				oldConnectionId,
				now,
				now,
			);

			// Client reconnects and configures tools
			const ws = new MockWebSocket() as unknown as ServerWebSocket<unknown>;
			handler.open(ws);

			const configMsg = JSON.stringify({
				type: "session:configure",
				tools: [
					{
						type: "function",
						function: {
							name: toolName,
							description: "A test tool",
							parameters: { type: "object" },
						},
					},
				],
			});

			handler.message(ws, configMsg);

			// Subscribe to the thread
			const subscribeMsg = JSON.stringify({
				type: "thread:subscribe",
				thread_id: threadId,
			});

			handler.message(ws, subscribeMsg);

			// Get the sent messages to extract the new connection ID
			const sentMessages = (ws as unknown as MockWebSocket).getSentMessages();
			const toolCallMsg = sentMessages.find((msg: any) => msg.type === "tool:call");
			expect(toolCallMsg).toBeDefined();

			// Verify the entry's claimed_by was updated
			// The claimed_by should be updated to the new connection ID
			const updatedEntry = db
				.prepare(
					`SELECT json_extract(payload, '$.connection_id') AS claimed_by, CASE WHEN claim_state = 'consumed' THEN CASE WHEN last_error = 'client_tool_call expired' THEN 'expired' ELSE 'acknowledged' END ELSE claim_state END AS status FROM durable_work WHERE id = ? AND kind = 'dispatch_message' AND json_extract(payload, '$.event_type') = 'client_tool_call'`,
				)
				.get(entryId) as { claimed_by: string; status: string };

			// claimed_by should have been updated and status should be 'processing'
			expect(updatedEntry.claimed_by).not.toBe(oldConnectionId);
			expect(updatedEntry.status).toBe("processing");
		});
	});

	describe("AC7.1 + AC7.2: Reconnect after disconnect", () => {
		it("reaps a live connection's claimed call on close; reconnect does not re-deliver it", () => {
			// Create a pending client tool call entry
			const callId = "call-1";
			const toolName = "test_tool";
			const now = new Date().toISOString();
			const entryId = randomUUID();

			db.prepare(
				`INSERT INTO durable_work (id, target_site_id, kind, payload, idempotency_key, claim_state, attempt_count, created_at)
				 VALUES (?1, 'local', 'dispatch_message', json_object('message_id', ?1, 'thread_id', ?2, 'event_type', 'client_tool_call', 'event_payload', ?3, 'connection_id', ?4), 'client-tool-call:' || ?1, 'pending', 0, COALESCE(?5, ?6))`,
			).run(
				entryId,
				threadId,
				JSON.stringify({
					call_id: callId,
					tool_name: toolName,
					arguments: { arg1: "value" },
				}),
				"old-connection-id",
				now,
				now,
			);

			// First connection
			const ws1 = new MockWebSocket() as unknown as ServerWebSocket<unknown>;
			handler.open(ws1);

			const configMsg = JSON.stringify({
				type: "session:configure",
				tools: [
					{
						type: "function",
						function: {
							name: toolName,
							description: "A test tool",
							parameters: { type: "object" },
						},
					},
				],
			});

			handler.message(ws1, configMsg);

			// Subscribe
			const subscribeMsg = JSON.stringify({
				type: "thread:subscribe",
				thread_id: threadId,
			});

			handler.message(ws1, subscribeMsg);

			// The orphaned call (left by a non-live prior connection) is the
			// legitimate resume case: ws1 picks it up on subscribe. This is the
			// real half of AC7.1/AC7.2 and must keep working.
			const messages1 = (ws1 as unknown as MockWebSocket).getSentMessages();
			const toolCall1 = messages1.find((msg: any) => msg.type === "tool:call");
			expect(toolCall1).toBeDefined();
			expect(toolCall1?.call_id).toBe(callId);

			// Re-delivery claimed the call to ws1 (claimed_by + processing).
			const claimed = db
				.prepare(
					"SELECT CASE WHEN claim_state = 'consumed' THEN CASE WHEN last_error = 'client_tool_call expired' THEN 'expired' ELSE 'acknowledged' END ELSE claim_state END AS status, json_extract(payload, '$.connection_id') AS claimed_by FROM durable_work WHERE id = ?",
				)
				.get(entryId) as { status: string; claimed_by: string };
			expect(claimed.status).toBe("processing");

			// Disconnect. A closing connection can never return the result for a
			// call it was handling, so close() reaps it: the row goes terminal and
			// a session_reset error tool_result is synthesized to wake the loop.
			// Letting a reconnect re-claim the orphan instead would defeat the TTL
			// expiry scan (the call would look live-owned forever) and wedge the
			// thread at one-message-per-turn — the bug e921a9cc fixed.
			handler.close(ws1);

			const reaped = db
				.prepare(
					"SELECT CASE WHEN claim_state = 'consumed' THEN CASE WHEN last_error = 'client_tool_call expired' THEN 'expired' ELSE 'acknowledged' END ELSE claim_state END AS status FROM durable_work WHERE id = ?",
				)
				.get(entryId) as { status: string };
			expect(reaped.status).toBe("expired");

			const errorResult = db
				.prepare(
					"SELECT content FROM messages WHERE thread_id = ? AND role = 'tool_result' AND tool_name = ?",
				)
				.get(threadId, callId) as { content: string } | null;
			expect(errorResult?.content).toContain("session_reset");

			// Reconnect with a new connection and re-subscribe.
			const ws2 = new MockWebSocket() as unknown as ServerWebSocket<unknown>;
			handler.open(ws2);
			handler.message(ws2, configMsg);
			handler.message(ws2, subscribeMsg);

			// The reaped call must NOT be re-delivered — it's terminally resolved.
			// Re-delivering it would double-deliver a call the agent loop already
			// saw fail.
			const messages2 = (ws2 as unknown as MockWebSocket).getSentMessages();
			const toolCall2 = messages2.find((msg: any) => msg.type === "tool:call");
			expect(toolCall2).toBeUndefined();
		});
	});

	describe("liveness sweep (dead-client detection)", () => {
		// Set up a live connection holding an in-flight (processing) client tool
		// call, optionally heartbeating. Returns the ws + the dispatch entryId.
		function setupInFlightConnection(opts: { heartbeat: boolean }): {
			ws: ServerWebSocket<unknown>;
			entryId: string;
		} {
			const callId = `call-${randomUUID()}`;
			const toolName = "test_tool";
			const now = new Date().toISOString();
			const entryId = randomUUID();
			db.prepare(
				`INSERT INTO durable_work (id, target_site_id, kind, payload, idempotency_key, claim_state, attempt_count, created_at)
				 VALUES (?1, 'local', 'dispatch_message', json_object('message_id', ?1, 'thread_id', ?2, 'event_type', 'client_tool_call', 'event_payload', ?3, 'connection_id', ?4), 'client-tool-call:' || ?1, 'pending', 0, COALESCE(?5, ?6))`,
			).run(
				entryId,
				threadId,
				JSON.stringify({ call_id: callId, tool_name: toolName, arguments: {} }),
				"old-connection-id",
				now,
				now,
			);
			const ws = new MockWebSocket() as unknown as ServerWebSocket<unknown>;
			handler.open(ws);
			handler.message(
				ws,
				JSON.stringify({
					type: "session:configure",
					tools: [
						{
							type: "function",
							function: { name: toolName, description: "t", parameters: { type: "object" } },
						},
					],
				}),
			);
			// subscribe re-claims the orphan to this live connection (→ processing)
			handler.message(ws, JSON.stringify({ type: "thread:subscribe", thread_id: threadId }));
			if (opts.heartbeat) {
				handler.message(ws, JSON.stringify({ type: "ping" }));
			}
			return { ws, entryId };
		}

		it("force-closes a heartbeating connection gone silent while holding an in-flight call", () => {
			const { ws, entryId } = setupInFlightConnection({ heartbeat: true });
			// Now far past the staleness window → wedged.
			const closed = handler.sweepUnresponsiveConnections(45_000, Date.now() + 120_000);
			expect(closed).toBe(1);
			const messages = (ws as unknown as MockWebSocket).getSentMessages();
			expect(
				messages.filter((msg) => (msg as { type: string }).type === "tool:cancel"),
			).toMatchObject([{ thread_id: threadId, reason: "session_reset" }]);
			expect(
				messages.filter((msg) => (msg as { type: string }).type === "session:evicted"),
			).toHaveLength(0);
			// The in-flight call was reaped (terminal 'expired').
			const row = db
				.prepare(
					"SELECT CASE WHEN claim_state = 'consumed' THEN CASE WHEN last_error = 'client_tool_call expired' THEN 'expired' ELSE 'acknowledged' END ELSE claim_state END AS status FROM durable_work WHERE id = ?",
				)
				.get(entryId) as { status: string };
			expect(row.status).toBe("expired");
		});

		it("spares a connection that never heartbeated (older client / web UI)", () => {
			const { entryId } = setupInFlightConnection({ heartbeat: false });
			const closed = handler.sweepUnresponsiveConnections(45_000, Date.now() + 120_000);
			expect(closed).toBe(0);
			const row = db
				.prepare(
					"SELECT CASE WHEN claim_state = 'consumed' THEN CASE WHEN last_error = 'client_tool_call expired' THEN 'expired' ELSE 'acknowledged' END ELSE claim_state END AS status FROM durable_work WHERE id = ?",
				)
				.get(entryId) as { status: string };
			expect(row.status).toBe("processing");
		});

		it("spares a heartbeating connection that was seen recently (healthy long tool)", () => {
			const { entryId } = setupInFlightConnection({ heartbeat: true });
			// Default nowMs = Date.now(): the heartbeat we just sent is fresh.
			const closed = handler.sweepUnresponsiveConnections(45_000);
			expect(closed).toBe(0);
			const row = db
				.prepare(
					"SELECT CASE WHEN claim_state = 'consumed' THEN CASE WHEN last_error = 'client_tool_call expired' THEN 'expired' ELSE 'acknowledged' END ELSE claim_state END AS status FROM durable_work WHERE id = ?",
				)
				.get(entryId) as { status: string };
			expect(row.status).toBe("processing");
		});

		it("spares a stale heartbeating connection holding no in-flight call", () => {
			// Heartbeat + subscribe, but no in-flight client tool call.
			const ws = new MockWebSocket() as unknown as ServerWebSocket<unknown>;
			handler.open(ws);
			handler.message(ws, JSON.stringify({ type: "thread:subscribe", thread_id: threadId }));
			handler.message(ws, JSON.stringify({ type: "ping" }));
			const closed = handler.sweepUnresponsiveConnections(45_000, Date.now() + 120_000);
			expect(closed).toBe(0);
		});
	});
});
