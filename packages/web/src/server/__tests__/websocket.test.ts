import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import type { Message } from "@bound/shared";
import { TypedEventEmitter } from "@bound/shared";
import type { ServerWebSocket } from "bun";
import { createWebSocketHandler } from "../websocket";

// Mock WebSocket class. The `session:capabilities` frame every open sends is
// recorded separately so message-count assertions see only replies.
class MockWebSocket {
	readyState = 1;
	messages: unknown[] = [];
	capabilityFrames: unknown[] = [];

	send(message: string | Buffer) {
		const parsed = typeof message === "string" ? JSON.parse(message) : message;
		const frameType = (parsed as { type?: unknown })?.type;
		if (frameType === "session:welcome") return;
		if (frameType === "session:capabilities") {
			this.capabilityFrames.push(parsed);
			return;
		}
		this.messages.push(parsed);
	}
}

function createMockDb(overrides?: {
	queryGet?: (sql: string) => unknown;
	prepareRun?: (sql: string) => void;
	prepareAll?: (sql: string) => unknown[];
}): Database {
	return {
		query: (_sql: string) => ({
			get: overrides?.queryGet ? () => overrides.queryGet?.(_sql) : () => ({ id: "thread-123" }),
			all: () => [],
		}),
		prepare: (_sql: string) => ({
			run: overrides?.prepareRun ? () => overrides.prepareRun?.(_sql) : () => {},
			all: overrides?.prepareAll ? () => overrides.prepareAll?.(_sql) : () => [],
		}),
	} as unknown as Database;
}

const RESULT_OWNER = "11111111-1111-4111-8111-111111111111";

function openResultOwner(handler: ReturnType<typeof createWebSocketHandler>) {
	const ws = new MockWebSocket() as unknown as ServerWebSocket<unknown>;
	const uuid = spyOn(crypto, "randomUUID").mockReturnValue(RESULT_OWNER);
	try {
		handler.open(ws);
	} finally {
		uuid.mockRestore();
	}
	return ws;
}

/** A dispatched client tool call row as `durable_work` stores it. */
function durableClientCall(at: string): Record<string, unknown> {
	return {
		id: "msg-1",
		payload: JSON.stringify({
			message_id: "msg-1",
			thread_id: "thread-123",
			event_type: "client_tool_call",
			event_payload: JSON.stringify({ call_id: "call-123" }),
			connection_id: RESULT_OWNER,
		}),
		claim_state: "processing",
		last_error: null,
		created_at: at,
		claimed_at: at,
		consumed_at: null,
	};
}

describe("ClientConnection type and WS message schemas", () => {
	let eventBus: TypedEventEmitter;
	let handler: ReturnType<typeof createWebSocketHandler>;

	beforeEach(() => {
		eventBus = new TypedEventEmitter();
		handler = createWebSocketHandler({ eventBus });
	});

	afterEach(() => {
		handler.cleanup();
	});

	describe("ClientConnection extended fields", () => {
		it("should persist clientTools across multiple messages", () => {
			const mockWs = new MockWebSocket() as unknown as ServerWebSocket<unknown>;
			handler.open(mockWs);

			// Send session:configure with tools
			const configMsg = JSON.stringify({
				type: "session:configure",
				tools: [
					{
						type: "function",
						function: {
							name: "test_tool",
							description: "A test tool",
							parameters: {
								type: "object",
								properties: {
									arg1: { type: "string" },
								},
							},
						},
					},
				],
			});

			handler.message(mockWs, configMsg);

			// Verify no error was sent (error handler tests in Task 2)
			expect((mockWs as unknown as MockWebSocket).messages).toHaveLength(0);

			// Send another message - tools should still be registered
			const subscribeMsg = JSON.stringify({
				type: "thread:subscribe",
				thread_id: "thread-1",
			});

			handler.message(mockWs, subscribeMsg);

			// No error should be sent - tools persist (subscribe still seeds thread:status)
			expect(
				(mockWs as unknown as MockWebSocket).messages.filter(
					(m) => (m as { type?: string }).type === "error",
				),
			).toHaveLength(0);
		});
	});

	// NOTE: per-type "accept valid X" schema tests removed — the discriminated-union
	// acceptance of every valid message type is guarded once by "should accept any
	// valid message type" below, and what each message DOES (store tools, register
	// subscription, persist, deliver) is guarded by the dispatch/registry tests.

	describe("client-session affinity rows", () => {
		it("does not record tool-less subscriptions as client sessions", async () => {
			const { applySchema, createDatabase } = await import("@bound/core");
			const db = createDatabase(":memory:");
			applySchema(db);
			const testEventBus = new TypedEventEmitter();
			const testHandler = createWebSocketHandler({
				eventBus: testEventBus,
				db,
				siteId: "site-a",
				defaultUserId: "test-user",
			});
			const mockWs = new MockWebSocket() as unknown as ServerWebSocket<unknown>;
			testHandler.open(mockWs);

			testHandler.message(
				mockWs,
				JSON.stringify({
					type: "thread:subscribe",
					thread_id: "thread-1",
				}),
			);

			const row = db
				.query("SELECT COUNT(*) as count FROM client_sessions WHERE thread_id = ? AND deleted = 0")
				.get("thread-1") as { count: number };
			expect(row.count).toBe(0);

			testHandler.cleanup();
			db.close();
		});

		it("records a session when tools are configured after subscribing", async () => {
			const { applySchema, createDatabase } = await import("@bound/core");
			const db = createDatabase(":memory:");
			applySchema(db);
			const testEventBus = new TypedEventEmitter();
			const testHandler = createWebSocketHandler({
				eventBus: testEventBus,
				db,
				siteId: "site-a",
				defaultUserId: "test-user",
			});
			const mockWs = new MockWebSocket() as unknown as ServerWebSocket<unknown>;
			testHandler.open(mockWs);

			testHandler.message(
				mockWs,
				JSON.stringify({
					type: "thread:subscribe",
					thread_id: "thread-1",
				}),
			);
			testHandler.message(
				mockWs,
				JSON.stringify({
					type: "session:configure",
					tools: [
						{
							type: "function",
							function: {
								name: "boundless_read",
								description: "Read a file",
								parameters: { type: "object" },
							},
						},
					],
				}),
			);

			let row = db
				.query(
					"SELECT COUNT(*) as count FROM client_sessions WHERE thread_id = ? AND site_id = ? AND deleted = 0",
				)
				.get("thread-1", "site-a") as { count: number };
			expect(row.count).toBe(1);

			testHandler.message(
				mockWs,
				JSON.stringify({
					type: "session:configure",
					tools: [],
				}),
			);

			row = db
				.query(
					"SELECT COUNT(*) as count FROM client_sessions WHERE thread_id = ? AND site_id = ? AND deleted = 0",
				)
				.get("thread-1", "site-a") as { count: number };
			expect(row.count).toBe(0);

			testHandler.cleanup();
			db.close();
		});
	});

	describe("message:send sender-identity metadata", () => {
		it("stamps user_id, user_name, and tz_offset onto the user message metadata bag", async () => {
			const { applySchema, createDatabase, insertRow } = await import("@bound/core");
			const db = createDatabase(":memory:");
			applySchema(db);
			const now = new Date().toISOString();
			insertRow(
				db,
				"users",
				{ id: "user-kara", display_name: "Kara", first_seen_at: now, modified_at: now, deleted: 0 },
				"site-a",
			);
			insertRow(
				db,
				"threads",
				{
					id: "thread-1",
					user_id: "user-kara",
					interface: "web",
					host_origin: "site-a",
					created_at: now,
					last_message_at: now,
					modified_at: now,
					deleted: 0,
				},
				"site-a",
			);

			const testEventBus = new TypedEventEmitter();
			const testHandler = createWebSocketHandler({
				eventBus: testEventBus,
				db,
				siteId: "site-a",
				defaultUserId: "user-kara",
				hostOrigin: "site-a",
			});
			const mockWs = new MockWebSocket() as unknown as ServerWebSocket<unknown>;
			testHandler.open(mockWs);
			testHandler.message(
				mockWs,
				JSON.stringify({ type: "thread:subscribe", thread_id: "thread-1" }),
			);
			testHandler.message(
				mockWs,
				JSON.stringify({
					type: "message:send",
					thread_id: "thread-1",
					content: "hello there",
					tz_offset: -420,
				}),
			);
			// handleMessageSend is async — let the insert flush.
			await new Promise((r) => setTimeout(r, 20));

			const row = db
				.query(
					"SELECT metadata FROM messages WHERE thread_id = ? AND role = 'user' AND deleted = 0",
				)
				.get("thread-1") as { metadata: string | null } | null;
			expect(row).not.toBeNull();
			const bag = JSON.parse(row?.metadata ?? "{}") as Record<string, unknown>;
			expect(bag.user_id).toBe("user-kara");
			expect(bag.user_name).toBe("Kara");
			expect(bag.tz_offset).toBe(-420);

			testHandler.cleanup();
			db.close();
		});
	});

	// Removed "accept valid tool:result" / "accept with is_error" — bare no-throw
	// acceptance duplicated by the discriminated-union test; the exit_code=0/1
	// handler tests below guard what a tool:result actually does.

	describe("WS message schemas - context:stage", () => {
		it("should accept valid context:stage with string content", () => {
			const mockWs = new MockWebSocket() as unknown as ServerWebSocket<unknown>;
			handler.open(mockWs);

			const msg = JSON.stringify({
				type: "context:stage",
				thread_id: "thread-123",
				content: "[task-board app] board updated: 5/8 done",
			});

			expect(() => {
				handler.message(mockWs, msg);
			}).not.toThrow();
		});

		it("should accept context:stage with block content", () => {
			const mockWs = new MockWebSocket() as unknown as ServerWebSocket<unknown>;
			handler.open(mockWs);

			const msg = JSON.stringify({
				type: "context:stage",
				thread_id: "thread-123",
				content: [{ type: "text", text: "staged context" }],
			});

			expect(() => {
				handler.message(mockWs, msg);
			}).not.toThrow();
		});

		it("should reject context:stage without required thread_id", () => {
			const mockWs = new MockWebSocket() as unknown as ServerWebSocket<unknown>;
			handler.open(mockWs);

			const msg = JSON.stringify({
				type: "context:stage",
				content: "no thread",
			});

			handler.message(mockWs, msg);

			const messages = (mockWs as unknown as MockWebSocket).messages as Array<{ type: string }>;
			expect(messages.some((m) => m.type === "error")).toBe(true);
		});
	});

	describe("Discriminated union schema validation", () => {
		it("should accept any valid message type", () => {
			const mockWs = new MockWebSocket() as unknown as ServerWebSocket<unknown>;
			handler.open(mockWs);

			const messageTypes = [
				{
					type: "session:configure",
					tools: [],
				},
				{
					type: "thread:subscribe",
					thread_id: "t1",
				},
				{
					type: "thread:unsubscribe",
					thread_id: "t1",
				},
				{
					type: "message:send",
					thread_id: "t1",
					content: "test",
				},
				{
					type: "tool:result",
					call_id: "c1",
					thread_id: "t1",
					content: "result",
				},
			];

			for (const msgType of messageTypes) {
				expect(() => {
					handler.message(mockWs, JSON.stringify(msgType));
				}).not.toThrow();
			}
		});
	});

	describe("session:capabilities advertisement", () => {
		it("sends one frozen-session-prompt capability frame on open", () => {
			const mockWs = new MockWebSocket();
			handler.open(mockWs as unknown as ServerWebSocket<unknown>);
			expect(mockWs.capabilityFrames).toEqual([
				{ type: "session:capabilities", capabilities: ["frozen-session-prompt", "tool-output"] },
			]);
			expect(mockWs.messages).toEqual([]);
		});
	});

	describe("Schema validation - invalid messages", () => {
		it("should reject message with unknown type field", () => {
			const mockWs = new MockWebSocket() as unknown as ServerWebSocket<unknown>;
			handler.open(mockWs);

			const msg = JSON.stringify({
				type: "unknown:type",
				data: "something",
			});

			handler.message(mockWs, msg);

			const messages = (mockWs as unknown as MockWebSocket).messages;
			expect(messages).toHaveLength(1);
			expect(messages[0]).toMatchObject({
				type: "error",
				code: "invalid_message",
			});
		});

		it("should reject message:send without required thread_id", () => {
			const mockWs = new MockWebSocket() as unknown as ServerWebSocket<unknown>;
			handler.open(mockWs);

			const msg = JSON.stringify({
				type: "message:send",
				content: "Hello",
			});

			handler.message(mockWs, msg);

			const messages = (mockWs as unknown as MockWebSocket).messages;
			expect(messages).toHaveLength(1);
			expect(messages[0]).toMatchObject({
				type: "error",
				code: "invalid_message",
			});
		});

		it("should reject tool:result without required fields", () => {
			const mockWs = new MockWebSocket() as unknown as ServerWebSocket<unknown>;
			handler.open(mockWs);

			const msg = JSON.stringify({
				type: "tool:result",
				call_id: "call-123",
				// missing thread_id and content
			});

			handler.message(mockWs, msg);

			const messages = (mockWs as unknown as MockWebSocket).messages;
			expect(messages).toHaveLength(1);
			expect(messages[0]).toMatchObject({
				type: "error",
				code: "invalid_message",
			});
		});
	});

	describe("Task 2: Message dispatcher and handlers", () => {
		it("should send error on malformed JSON without closing connection", () => {
			const mockWs = new MockWebSocket() as unknown as ServerWebSocket<unknown>;
			handler.open(mockWs);

			const invalidJson = "{invalid json}";
			handler.message(mockWs, invalidJson);

			const messages = (mockWs as unknown as MockWebSocket).messages;
			expect(messages).toHaveLength(1);
			expect(messages[0]).toMatchObject({
				type: "error",
				code: "invalid_json",
			});

			// Connection should still be open - send another valid message
			handler.message(
				mockWs,
				JSON.stringify({
					type: "thread:subscribe",
					thread_id: "thread-1",
				}),
			);

			// The subscribe should have succeeded (no new error)
			expect(messages.filter((m) => (m as { type?: string }).type === "error")).toHaveLength(1);
		});

		it("should send error on schema-invalid message without closing connection", () => {
			const mockWs = new MockWebSocket() as unknown as ServerWebSocket<unknown>;
			handler.open(mockWs);

			handler.message(
				mockWs,
				JSON.stringify({
					type: "message:send",
					content: "Hello", // missing required thread_id
				}),
			);

			const messages = (mockWs as unknown as MockWebSocket).messages;
			expect(messages).toHaveLength(1);
			expect(messages[0]).toMatchObject({
				type: "error",
				code: "invalid_message",
			});

			// Connection should still be open
			handler.message(
				mockWs,
				JSON.stringify({
					type: "thread:subscribe",
					thread_id: "thread-1",
				}),
			);

			// The subscribe should have succeeded (no new error)
			expect(messages.filter((m) => (m as { type?: string }).type === "error")).toHaveLength(1);
		});

		// Removed 4 "valid message produces no error" dispatcher tests
		// (session:configure store/clear, thread:subscribe/unsubscribe) — they only
		// asserted zero error frames, which the union acceptance test already covers.
		// What configure/subscribe actually DO (store/clear tools, register the
		// subscription) is guarded by the Task 1 registry and affinity tests below.
	});

	describe("Task 3: message:send WS handler", () => {
		it("AC1.1: should persist message and emit message:created event (happy path)", async () => {
			const { applySchema, createDatabase } = await import("@bound/core");

			// Create a real DB with schema
			const db = createDatabase(":memory:");
			applySchema(db);

			// Create a thread in the DB
			const threadId = "thread-ac1-1";
			const userId = "test-user";
			const now = new Date().toISOString();
			db.run(
				`INSERT INTO threads (id, user_id, interface, host_origin, title, created_at, last_message_at, modified_at, deleted)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				[threadId, userId, "web", "localhost:3000", "AC1.1 Test Thread", now, now, now, 0],
			);

			// Create event bus and handler
			const testEventBus = new TypedEventEmitter();
			const testHandler = createWebSocketHandler({
				eventBus: testEventBus,
				db,
				siteId: "test-site",
				defaultUserId: "test-user",
			});

			// Create mock WebSocket
			const mockWs = new MockWebSocket() as unknown as ServerWebSocket<unknown>;
			testHandler.open(mockWs);

			// Track emitted events
			let createdEventEmitted = false;
			let receivedMessage: Message | null = null;

			testEventBus.on("message:created", (data) => {
				createdEventEmitted = true;
				receivedMessage = data.message;
			});

			// Send message:send over WS
			testHandler.message(
				mockWs,
				JSON.stringify({
					type: "message:send",
					thread_id: threadId,
					content: "hello world",
				}),
			);

			// Allow async event emission to complete
			await new Promise((resolve) => setTimeout(resolve, 10));

			// Verify message was persisted to DB
			const persistedMessage = db
				.query("SELECT * FROM messages WHERE thread_id = ? AND role = 'user'")
				.get(threadId) as Message | null;

			expect(persistedMessage).toBeDefined();
			expect(persistedMessage.content).toBe("hello world");
			expect(persistedMessage.role).toBe("user");
			expect(persistedMessage.thread_id).toBe(threadId);

			// Verify message:created event was emitted
			expect(createdEventEmitted).toBe(true);
			expect(receivedMessage).toBeDefined();
			expect(receivedMessage.content).toBe("hello world");
			expect(receivedMessage.role).toBe("user");

			testHandler.cleanup();
		});

		it("should send handler_not_configured error when db is not provided", () => {
			const mockWs = new MockWebSocket() as unknown as ServerWebSocket<unknown>;
			handler.open(mockWs);

			handler.message(
				mockWs,
				JSON.stringify({
					type: "message:send",
					thread_id: "thread-123",
					content: "Hello",
				}),
			);

			const messages = (mockWs as unknown as MockWebSocket).messages;
			expect(messages).toHaveLength(1);
			expect(messages[0]).toMatchObject({
				type: "error",
				code: "handler_not_configured",
			});
		});

		it("should send error for empty content", () => {
			const eventBus = new TypedEventEmitter();
			const mockDb = createMockDb();

			const testHandler = createWebSocketHandler({
				eventBus,
				db: mockDb,
				siteId: "site-1",
				defaultUserId: "user-1",
			});

			const mockWs = new MockWebSocket() as unknown as ServerWebSocket<unknown>;
			testHandler.open(mockWs);

			// Empty content
			testHandler.message(
				mockWs,
				JSON.stringify({
					type: "message:send",
					thread_id: "thread-123",
					content: "",
				}),
			);

			const messages = (mockWs as unknown as MockWebSocket).messages;
			expect(messages.length).toBeGreaterThan(0);
			const lastMessage = messages[messages.length - 1] as Record<string, unknown>;
			expect(lastMessage.type).toBe("error");
			expect(lastMessage.code).toBe("invalid_content");

			testHandler.cleanup();
		});

		it("should send error for whitespace-only content", () => {
			const eventBus = new TypedEventEmitter();
			const mockDb = createMockDb();

			const testHandler = createWebSocketHandler({
				eventBus,
				db: mockDb,
				siteId: "site-1",
				defaultUserId: "user-1",
			});

			const mockWs = new MockWebSocket() as unknown as ServerWebSocket<unknown>;
			testHandler.open(mockWs);

			testHandler.message(
				mockWs,
				JSON.stringify({
					type: "message:send",
					thread_id: "thread-123",
					content: "   \n\t  ",
				}),
			);

			const messages = (mockWs as unknown as MockWebSocket).messages;
			expect(messages.length).toBeGreaterThan(0);
			const lastMessage = messages[messages.length - 1] as Record<string, unknown>;
			expect(lastMessage.type).toBe("error");

			testHandler.cleanup();
		});

		it("should send error for content exceeding 512KB limit", () => {
			const eventBus = new TypedEventEmitter();
			const mockDb = createMockDb();

			const testHandler = createWebSocketHandler({
				eventBus,
				db: mockDb,
				siteId: "site-1",
				defaultUserId: "user-1",
			});

			const mockWs = new MockWebSocket() as unknown as ServerWebSocket<unknown>;
			testHandler.open(mockWs);

			const tooLarge = "x".repeat(513 * 1024); // 513KB

			testHandler.message(
				mockWs,
				JSON.stringify({
					type: "message:send",
					thread_id: "thread-123",
					content: tooLarge,
				}),
			);

			const messages = (mockWs as unknown as MockWebSocket).messages;
			expect(messages.length).toBeGreaterThan(0);
			const lastMessage = messages[messages.length - 1] as Record<string, unknown>;
			expect(lastMessage.type).toBe("error");
			expect(lastMessage.code).toBe("content_too_large");

			testHandler.cleanup();
		});

		it("should send error for non-existent thread", () => {
			const eventBus = new TypedEventEmitter();
			const mockDb = createMockDb({ queryGet: () => null });

			const testHandler = createWebSocketHandler({
				eventBus,
				db: mockDb,
				siteId: "site-1",
				defaultUserId: "user-1",
			});

			const mockWs = new MockWebSocket() as unknown as ServerWebSocket<unknown>;
			testHandler.open(mockWs);

			testHandler.message(
				mockWs,
				JSON.stringify({
					type: "message:send",
					thread_id: "nonexistent-thread",
					content: "Hello",
				}),
			);

			const messages = (mockWs as unknown as MockWebSocket).messages;
			expect(messages.length).toBeGreaterThan(0);
			const lastMessage = messages[messages.length - 1] as Record<string, unknown>;
			expect(lastMessage.type).toBe("error");
			expect(lastMessage.code).toBe("thread_not_found");

			testHandler.cleanup();
		});
	});

	describe("Task 4: tool:result WS handler", () => {
		it("should send handler_not_configured error when db is not provided", () => {
			const mockWs = new MockWebSocket() as unknown as ServerWebSocket<unknown>;
			handler.open(mockWs);

			handler.message(
				mockWs,
				JSON.stringify({
					type: "tool:result",
					call_id: "call-123",
					thread_id: "thread-123",
					content: "Result",
				}),
			);

			const messages = (mockWs as unknown as MockWebSocket).messages;
			expect(messages).toHaveLength(1);
			expect(messages[0]).toMatchObject({
				type: "error",
				code: "handler_not_configured",
			});
		});

		it("should send error for unknown call_id", () => {
			const eventBus = new TypedEventEmitter();
			const mockDb = createMockDb({ queryGet: () => null });

			const testHandler = createWebSocketHandler({
				eventBus,
				db: mockDb,
				siteId: "site-1",
				defaultUserId: "user-1",
			});

			const mockWs = new MockWebSocket() as unknown as ServerWebSocket<unknown>;
			testHandler.open(mockWs);

			testHandler.message(
				mockWs,
				JSON.stringify({
					type: "tool:result",
					call_id: "unknown-call",
					thread_id: "thread-123",
					content: "Result",
				}),
			);

			const messages = (mockWs as unknown as MockWebSocket).messages;
			expect(messages.length).toBeGreaterThan(0);
			const lastMessage = messages[messages.length - 1] as Record<string, unknown>;
			expect(lastMessage.type).toBe("error");
			expect(lastMessage.code).toBe("unknown_call_id");
			expect(lastMessage.call_id).toBe("unknown-call");

			testHandler.cleanup();
		});

		it("should silently discard late tool:result for expired/canceled calls (AC3.4)", () => {
			const eventBus = new TypedEventEmitter();
			// The call expired before its result arrived.
			const mockDb = {
				query: (sql: string) => ({
					get: () => (sql.includes("'dead_letter'") ? { hit: 1 } : null),
					all: () => [],
				}),
				exec: () => {},
			} as unknown as Database;

			const testHandler = createWebSocketHandler({
				eventBus,
				db: mockDb,
				siteId: "site-1",
				defaultUserId: "user-1",
			});

			const mockWs = new MockWebSocket() as unknown as ServerWebSocket<unknown>;
			testHandler.open(mockWs);

			testHandler.message(
				mockWs,
				JSON.stringify({
					type: "tool:result",
					call_id: "call-123",
					thread_id: "thread-123",
					content: "Tool execution failed",
					is_error: true,
				}),
			);

			const messages = (mockWs as unknown as MockWebSocket).messages;
			// AC3.4: Late tool:result for canceled calls is silently discarded (no error response)
			expect(messages.length).toBe(0);

			testHandler.cleanup();
		});

		it("sets exit_code=0 when tool:result has no is_error flag (success path)", () => {
			const eventBus = new TypedEventEmitter();
			const recentTime = new Date().toISOString();

			const insertedMessages: Array<{ sql: string; values: unknown[] }> = [];

			const mockDb = {
				prepare: (_sql: string) => ({
					run: () => {},
				}),
				// Synced writes append to the changelog inside their own transaction.
				inTransaction: true,
				transaction: (fn: () => unknown) => {
					const run = () => {
						fn();
						return "mock-hlc";
					};
					return Object.assign(run, { immediate: run });
				},
				run: (sql: string, values: unknown[]) => {
					if (sql.includes("INSERT INTO messages")) {
						insertedMessages.push({ sql, values });
					}
					return { changes: 1 };
				},
				query: (sql: string) => ({
					get: (id: string) => (id === "msg-1" ? durableClientCall(recentTime) : null),
					all: () => (sql.includes("FROM durable_work") ? [durableClientCall(recentTime)] : []),
				}),
				exec: () => {},
			} as unknown as Database;

			const testHandler = createWebSocketHandler({
				eventBus,
				db: mockDb,
				siteId: "site-1",
				defaultUserId: "user-1",
			});

			const mockWs = openResultOwner(testHandler);

			testHandler.message(
				mockWs,
				JSON.stringify({
					type: "tool:result",
					call_id: "call-123",
					thread_id: "thread-123",
					content: "Edited file.ts: replaced 1 occurrence",
					// no is_error flag  success path
				}),
			);

			expect(insertedMessages).toHaveLength(1);
			const { sql, values } = insertedMessages[0];
			const colMatch = sql.match(/INSERT INTO messages \(([^)]+)\)/);
			const columns = colMatch?.[1].split(", ").map((c: string) => c.trim()) ?? [];
			const exitCodeIndex = columns.indexOf("exit_code");
			expect(exitCodeIndex).toBeGreaterThanOrEqual(0);
			expect(values[exitCodeIndex]).toBe(0);

			testHandler.cleanup();
		});

		it("accepts a late tool:result for a still-processing entry (no arrival-time TTL — regression: 5-min cutoff wedged long-running client tools)", () => {
			const eventBus = new TypedEventEmitter();
			// Entry dispatched 10 minutes ago but still 'processing' — nothing
			// expired it (live session spared it from the TTL sweep, connection
			// never closed). The old handler compared created_at against a fixed
			// 5-minute cutoff and silently discarded this result, leaving the row
			// wedged in 'processing' forever and the thread stalled.
			const oldTime = new Date(Date.now() - 10 * 60 * 1000).toISOString();

			const insertedMessages: Array<{ sql: string; values: unknown[] }> = [];
			let acknowledged = false;

			const mockDb = {
				prepare: (_sql: string) => ({
					get: () => null,
					run: () => {},
				}),
				// Synced writes append to the changelog inside their own transaction.
				inTransaction: true,
				transaction: (fn: () => unknown) => {
					const run = () => {
						fn();
						return "mock-hlc";
					};
					return Object.assign(run, { immediate: run });
				},
				run: (sql: string, values: unknown[]) => {
					if (sql.includes("INSERT INTO messages")) {
						insertedMessages.push({ sql, values });
					}
					if (sql.includes("claim_state = 'consumed'") && sql.includes("last_error = NULL")) {
						acknowledged = true;
					}
					return { changes: 1 };
				},
				query: (sql: string) => ({
					get: (id: string) => (id === "msg-1" ? durableClientCall(oldTime) : null),
					all: () => (sql.includes("FROM durable_work") ? [durableClientCall(oldTime)] : []),
				}),
				exec: () => {},
			} as unknown as Database;

			const testHandler = createWebSocketHandler({
				eventBus,
				db: mockDb,
				siteId: "site-1",
				defaultUserId: "user-1",
			});

			const mockWs = openResultOwner(testHandler);

			testHandler.message(
				mockWs,
				JSON.stringify({
					type: "tool:result",
					call_id: "call-123",
					thread_id: "thread-123",
					content: "Exit code: 137\nstdout:\n...",
					is_error: true,
				}),
			);

			// The late result is ACCEPTED: persisted as a tool_result message and
			// the dispatch entry acknowledged, so the loop's resume barrier clears.
			expect(insertedMessages).toHaveLength(1);
			expect(acknowledged).toBe(true);
			// No error frame back to the client.
			const errorFrames = (mockWs as unknown as MockWebSocket).messages.filter(
				(m) => (m as Record<string, unknown>).type === "error",
			);
			expect(errorFrames).toHaveLength(0);

			testHandler.cleanup();
		});

		it("sets exit_code=1 when tool:result has is_error=true (error path)", () => {
			const eventBus = new TypedEventEmitter();
			const recentTime = new Date().toISOString();

			const insertedMessages: Array<{ sql: string; values: unknown[] }> = [];

			const mockDb = {
				prepare: (_sql: string) => ({
					run: () => {},
				}),
				// Synced writes append to the changelog inside their own transaction.
				inTransaction: true,
				transaction: (fn: () => unknown) => {
					const run = () => {
						fn();
						return "mock-hlc";
					};
					return Object.assign(run, { immediate: run });
				},
				run: (sql: string, values: unknown[]) => {
					if (sql.includes("INSERT INTO messages")) {
						insertedMessages.push({ sql, values });
					}
					return { changes: 1 };
				},
				query: (sql: string) => ({
					get: (id: string) => (id === "msg-1" ? durableClientCall(recentTime) : null),
					all: () => (sql.includes("FROM durable_work") ? [durableClientCall(recentTime)] : []),
				}),
				exec: () => {},
			} as unknown as Database;

			const testHandler = createWebSocketHandler({
				eventBus,
				db: mockDb,
				siteId: "site-1",
				defaultUserId: "user-1",
			});

			const mockWs = openResultOwner(testHandler);

			testHandler.message(
				mockWs,
				JSON.stringify({
					type: "tool:result",
					call_id: "call-123",
					thread_id: "thread-123",
					content: "Error: File not found: missing.ts",
					is_error: true,
				}),
			);

			expect(insertedMessages).toHaveLength(1);
			const { sql, values } = insertedMessages[0];
			const colMatch = sql.match(/INSERT INTO messages \(([^)]+)\)/);
			const columns = colMatch?.[1].split(", ").map((c: string) => c.trim()) ?? [];
			const exitCodeIndex = columns.indexOf("exit_code");
			expect(exitCodeIndex).toBeGreaterThanOrEqual(0);
			expect(values[exitCodeIndex]).toBe(1);

			testHandler.cleanup();
		});
	});

	describe("Task 5: tool:call delivery to WS clients", () => {
		it("should deliver tool:call message to subscribed client with matching tool", () => {
			const eventBus = new TypedEventEmitter();
			const mockDb = createMockDb();

			const testHandler = createWebSocketHandler({
				eventBus,
				db: mockDb,
				siteId: "site-1",
				defaultUserId: "user-1",
			});

			const mockWs = new MockWebSocket() as unknown as ServerWebSocket<unknown>;
			testHandler.open(mockWs);

			// First, register tools on the connection
			testHandler.message(
				mockWs,
				JSON.stringify({
					type: "session:configure",
					tools: [
						{
							type: "function",
							function: {
								name: "my_tool",
								description: "A test tool",
								parameters: { type: "object" },
							},
						},
					],
				}),
			);

			// Subscribe to a thread
			testHandler.message(
				mockWs,
				JSON.stringify({
					type: "thread:subscribe",
					thread_id: "thread-123",
				}),
			);

			// Clear any previous messages
			(mockWs as unknown as MockWebSocket).messages = [];

			// Emit client_tool_call:created event
			eventBus.emit("client_tool_call:created", {
				threadId: "thread-123",
				callId: "call-456",
				entryId: "entry-789",
				toolName: "my_tool",
				arguments: { arg1: "value1" },
			});

			// Check that tool:call message was sent
			const messages = (mockWs as unknown as MockWebSocket).messages;
			expect(messages).toHaveLength(1);
			const toolCallMsg = messages[0] as Record<string, unknown>;
			expect(toolCallMsg.type).toBe("tool:call");
			expect(toolCallMsg.call_id).toBe("call-456");
			expect(toolCallMsg.thread_id).toBe("thread-123");
			expect(toolCallMsg.tool_name).toBe("my_tool");
			expect(toolCallMsg.arguments).toEqual({ arg1: "value1" });

			testHandler.cleanup();
		});

		it("should not deliver tool:call to client without matching tool", () => {
			const eventBus = new TypedEventEmitter();
			const mockDb = createMockDb();

			const testHandler = createWebSocketHandler({
				eventBus,
				db: mockDb,
				siteId: "site-1",
				defaultUserId: "user-1",
			});

			const mockWs = new MockWebSocket() as unknown as ServerWebSocket<unknown>;
			testHandler.open(mockWs);

			// Register different tools
			testHandler.message(
				mockWs,
				JSON.stringify({
					type: "session:configure",
					tools: [
						{
							type: "function",
							function: {
								name: "other_tool",
								description: "Another tool",
								parameters: { type: "object" },
							},
						},
					],
				}),
			);

			// Subscribe to thread
			testHandler.message(
				mockWs,
				JSON.stringify({
					type: "thread:subscribe",
					thread_id: "thread-123",
				}),
			);

			// Clear messages
			(mockWs as unknown as MockWebSocket).messages = [];

			// Emit tool call for tool we don't have
			eventBus.emit("client_tool_call:created", {
				threadId: "thread-123",
				callId: "call-456",
				entryId: "entry-789",
				toolName: "my_tool",
				arguments: { arg1: "value1" },
			});

			// No message should be sent
			const messages = (mockWs as unknown as MockWebSocket).messages;
			expect(messages).toHaveLength(0);

			testHandler.cleanup();
		});

		it("should not deliver tool:call to unsubscribed client", () => {
			const eventBus = new TypedEventEmitter();
			const mockDb = createMockDb();

			const testHandler = createWebSocketHandler({
				eventBus,
				db: mockDb,
				siteId: "site-1",
				defaultUserId: "user-1",
			});

			const mockWs = new MockWebSocket() as unknown as ServerWebSocket<unknown>;
			testHandler.open(mockWs);

			// Register tools but don't subscribe to the thread
			testHandler.message(
				mockWs,
				JSON.stringify({
					type: "session:configure",
					tools: [
						{
							type: "function",
							function: {
								name: "my_tool",
								description: "A test tool",
								parameters: { type: "object" },
							},
						},
					],
				}),
			);

			// Clear messages
			(mockWs as unknown as MockWebSocket).messages = [];

			// Emit tool call for thread we're not subscribed to
			eventBus.emit("client_tool_call:created", {
				threadId: "thread-123",
				callId: "call-456",
				entryId: "entry-789",
				toolName: "my_tool",
				arguments: { arg1: "value1" },
			});

			// No message should be sent
			const messages = (mockWs as unknown as MockWebSocket).messages;
			expect(messages).toHaveLength(0);

			testHandler.cleanup();
		});

		it("should deliver to only the first matching connection", () => {
			const eventBus = new TypedEventEmitter();
			const mockDb = createMockDb();

			const testHandler = createWebSocketHandler({
				eventBus,
				db: mockDb,
				siteId: "site-1",
				defaultUserId: "user-1",
			});

			// Create two connections with the same tool and subscription
			const mockWs1 = new MockWebSocket() as unknown as ServerWebSocket<unknown>;
			const mockWs2 = new MockWebSocket() as unknown as ServerWebSocket<unknown>;

			testHandler.open(mockWs1);
			testHandler.open(mockWs2);

			// Register tools on both
			for (const ws of [mockWs1, mockWs2]) {
				testHandler.message(
					ws,
					JSON.stringify({
						type: "session:configure",
						tools: [
							{
								type: "function",
								function: {
									name: "my_tool",
									description: "A test tool",
									parameters: { type: "object" },
								},
							},
						],
					}),
				);

				// Subscribe to same thread
				testHandler.message(
					ws,
					JSON.stringify({
						type: "thread:subscribe",
						thread_id: "thread-123",
					}),
				);
			}

			// Clear messages
			(mockWs1 as unknown as MockWebSocket).messages = [];
			(mockWs2 as unknown as MockWebSocket).messages = [];

			// Emit tool call
			eventBus.emit("client_tool_call:created", {
				threadId: "thread-123",
				callId: "call-456",
				entryId: "entry-789",
				toolName: "my_tool",
				arguments: { arg1: "value1" },
			});

			// Only one should receive the message
			const messages1 = (mockWs1 as unknown as MockWebSocket).messages;
			const messages2 = (mockWs2 as unknown as MockWebSocket).messages;

			expect(messages1.length + messages2.length).toBe(1);

			testHandler.cleanup();
		});
	});

	describe("Task 6: Event name migration and thread:status push", () => {
		it("should send file:updated instead of file_update", () => {
			const eventBus = new TypedEventEmitter();
			const testHandler = createWebSocketHandler({ eventBus });

			const mockWs = new MockWebSocket() as unknown as ServerWebSocket<unknown>;
			testHandler.open(mockWs);

			// Clear messages
			(mockWs as unknown as MockWebSocket).messages = [];

			// Emit file:changed event
			eventBus.emit("file:changed", {
				path: "/home/user/file.txt",
				operation: "created",
			});

			const messages = (mockWs as unknown as MockWebSocket).messages;
			expect(messages).toHaveLength(1);
			const fileMsg = messages[0] as Record<string, unknown>;
			expect(fileMsg.type).toBe("file:updated");

			testHandler.cleanup();
		});

		it("should push thread:status to subscribed clients", () => {
			const eventBus = new TypedEventEmitter();
			const testHandler = createWebSocketHandler({ eventBus });

			const mockWs = new MockWebSocket() as unknown as ServerWebSocket<unknown>;
			testHandler.open(mockWs);

			// Subscribe to thread
			testHandler.message(
				mockWs,
				JSON.stringify({
					type: "thread:subscribe",
					thread_id: "thread-123",
				}),
			);

			// Clear messages
			(mockWs as unknown as MockWebSocket).messages = [];

			// Emit status:forward event with thread_id
			eventBus.emit("status:forward", {
				thread_id: "thread-123",
				status: "running",
				detail: "claude-opus",
				tokens: 1234,
			});

			const messages = (mockWs as unknown as MockWebSocket).messages;
			expect(messages).toHaveLength(1);
			const statusMsg = messages[0] as Record<string, unknown>;
			expect(statusMsg.type).toBe("thread:status");
			expect(statusMsg.thread_id).toBe("thread-123");
			expect(statusMsg.active).toBe(true);
			expect(statusMsg.state).toBe("running");
			expect(statusMsg.tokens).toBe(1234);
			expect(statusMsg.model).toBe("claude-opus");

			testHandler.cleanup();
		});

		it("should not push thread:status to non-subscribed clients", () => {
			const eventBus = new TypedEventEmitter();
			const testHandler = createWebSocketHandler({ eventBus });

			const mockWs = new MockWebSocket() as unknown as ServerWebSocket<unknown>;
			testHandler.open(mockWs);

			// Subscribe to different thread
			testHandler.message(
				mockWs,
				JSON.stringify({
					type: "thread:subscribe",
					thread_id: "thread-456",
				}),
			);

			// Clear messages
			(mockWs as unknown as MockWebSocket).messages = [];

			// Emit status for different thread
			eventBus.emit("status:forward", {
				thread_id: "thread-123",
				status: "running",
				detail: "claude-opus",
				tokens: 1234,
			});

			const messages = (mockWs as unknown as MockWebSocket).messages;
			expect(messages).toHaveLength(0);

			testHandler.cleanup();
		});

		it("should verify event names in broadcast", () => {
			const eventBus = new TypedEventEmitter();
			const testHandler = createWebSocketHandler({ eventBus });

			const mockWs = new MockWebSocket() as unknown as ServerWebSocket<unknown>;
			testHandler.open(mockWs);

			// Subscribe to thread
			testHandler.message(
				mockWs,
				JSON.stringify({
					type: "thread:subscribe",
					thread_id: "thread-123",
				}),
			);

			// Clear messages
			(mockWs as unknown as MockWebSocket).messages = [];

			// Emit file:changed and verify
			eventBus.emit("file:changed", { path: "/test", operation: "created" });
			let messages = (mockWs as unknown as MockWebSocket).messages;
			expect(messages.length).toBeGreaterThan(0);
			expect((messages[0] as Record<string, unknown>).type).toBe("file:updated");

			// Emit changelog:written for mcp_auth_challenges and verify
			(mockWs as unknown as MockWebSocket).messages = [];
			eventBus.emit("changelog:written", {
				hlc: "2026-12-03T00:00:00.000Z_0000_s1",
				tableName: "mcp_auth_challenges",
				siteId: "s1",
			});
			messages = (mockWs as unknown as MockWebSocket).messages;
			expect(messages.length).toBeGreaterThan(0);
			expect((messages[0] as Record<string, unknown>).type).toBe("mcp_challenges:updated");

			// Other synced tables must not trigger mcp_challenges:updated
			(mockWs as unknown as MockWebSocket).messages = [];
			eventBus.emit("changelog:written", {
				hlc: "2026-12-03T00:00:01.000Z_0000_s1",
				tableName: "messages",
				siteId: "s1",
			});
			expect((mockWs as unknown as MockWebSocket).messages).toHaveLength(0);

			testHandler.cleanup();
		});
	});

	describe("MCP elicitations (#525)", () => {
		it("broadcasts mcp_elicitations:updated and probes thread subscribers", () => {
			const eventBus = new TypedEventEmitter();
			const handler = createWebSocketHandler({ eventBus });
			expect(handler.hasThreadSubscribers()).toBe(false);
			const mockWs = new MockWebSocket() as unknown as ServerWebSocket<unknown>;
			handler.open(mockWs);
			expect(handler.hasThreadSubscribers()).toBe(true);
			expect(handler.hasThreadSubscribers("thread-e")).toBe(false);
			handler.message(mockWs, JSON.stringify({ type: "thread:subscribe", thread_id: "thread-e" }));
			expect(handler.hasThreadSubscribers("thread-e")).toBe(true);

			(mockWs as unknown as MockWebSocket).messages = [];
			eventBus.emit("mcp:elicitation", { kind: "resolved", id: "e1", action: "decline" });
			const messages = (mockWs as unknown as MockWebSocket).messages as Array<
				Record<string, unknown>
			>;
			expect(messages).toEqual([
				{
					type: "mcp_elicitations:updated",
					data: { kind: "resolved", id: "e1", action: "decline" },
				},
			]);

			(mockWs as unknown as MockWebSocket).readyState = 3;
			expect(handler.hasThreadSubscribers("thread-e")).toBe(false);
			handler.cleanup();
			(mockWs as unknown as MockWebSocket).messages = [];
			eventBus.emit("mcp:elicitation", { kind: "resolved", id: "e2", action: "cancel" });
			expect((mockWs as unknown as MockWebSocket).messages).toHaveLength(0);
		});
	});

	describe("Task 1: Connection registry with client tool lookup", () => {
		it("should return client tools for subscribed connections", () => {
			const eventBus = new TypedEventEmitter();
			const handler = createWebSocketHandler({ eventBus });

			const mockWs = new MockWebSocket() as unknown as ServerWebSocket<unknown>;
			handler.open(mockWs);

			// Register tools
			handler.message(
				mockWs,
				JSON.stringify({
					type: "session:configure",
					tools: [
						{
							type: "function",
							function: {
								name: "test_tool",
								description: "A test tool",
								parameters: { type: "object" },
							},
						},
					],
				}),
			);

			// Subscribe to thread
			handler.message(
				mockWs,
				JSON.stringify({
					type: "thread:subscribe",
					thread_id: "thread-1",
				}),
			);

			// Query registry
			const tools = handler.registry.getClientToolsForThread("thread-1");
			expect(tools.size).toBe(1);
			expect(tools.has("test_tool")).toBe(true);

			handler.cleanup();
		});

		it("should return empty map when no connections subscribed", () => {
			const eventBus = new TypedEventEmitter();
			const handler = createWebSocketHandler({ eventBus });

			const tools = handler.registry.getClientToolsForThread("nonexistent-thread");
			expect(tools.size).toBe(0);

			handler.cleanup();
		});

		it("should evict earlier tool-bearing connection when new one subscribes to same thread", () => {
			const eventBus = new TypedEventEmitter();
			const handler = createWebSocketHandler({ eventBus });

			// Connection 1 with tool_a
			const mockWs1 = new MockWebSocket() as unknown as ServerWebSocket<unknown>;
			handler.open(mockWs1);

			handler.message(
				mockWs1,
				JSON.stringify({
					type: "session:configure",
					tools: [
						{
							type: "function",
							function: {
								name: "tool_a",
								description: "Tool A",
								parameters: { type: "object" },
							},
						},
					],
				}),
			);

			handler.message(
				mockWs1,
				JSON.stringify({
					type: "thread:subscribe",
					thread_id: "thread-1",
				}),
			);

			// Connection 2 with tool_b
			const mockWs2 = new MockWebSocket() as unknown as ServerWebSocket<unknown>;
			handler.open(mockWs2);

			handler.message(
				mockWs2,
				JSON.stringify({
					type: "session:configure",
					tools: [
						{
							type: "function",
							function: {
								name: "tool_b",
								description: "Tool B",
								parameters: { type: "object" },
							},
						},
					],
				}),
			);

			handler.message(
				mockWs2,
				JSON.stringify({
					type: "thread:subscribe",
					thread_id: "thread-1",
				}),
			);

			// Query registry  should have both tools
			const tools = handler.registry.getClientToolsForThread("thread-1");
			expect(tools.size).toBe(1);
			expect(tools.has("tool_a")).toBe(false);
			expect(tools.has("tool_b")).toBe(true);

			handler.cleanup();
		});

		it("should return connection ID for tool lookup", () => {
			const eventBus = new TypedEventEmitter();
			const handler = createWebSocketHandler({ eventBus });

			const mockWs = new MockWebSocket() as unknown as ServerWebSocket<unknown>;
			handler.open(mockWs);

			handler.message(
				mockWs,
				JSON.stringify({
					type: "session:configure",
					tools: [
						{
							type: "function",
							function: {
								name: "test_tool",
								description: "A test tool",
								parameters: { type: "object" },
							},
						},
					],
				}),
			);

			handler.message(
				mockWs,
				JSON.stringify({
					type: "thread:subscribe",
					thread_id: "thread-1",
				}),
			);

			// Query for connection ID
			const connectionId = handler.registry.getConnectionForTool("thread-1", "test_tool");
			expect(connectionId).toBeDefined();
			expect(typeof connectionId).toBe("string");

			handler.cleanup();
		});

		it("should return undefined for tool not in thread", () => {
			const eventBus = new TypedEventEmitter();
			const handler = createWebSocketHandler({ eventBus });

			const mockWs = new MockWebSocket() as unknown as ServerWebSocket<unknown>;
			handler.open(mockWs);

			handler.message(
				mockWs,
				JSON.stringify({
					type: "session:configure",
					tools: [
						{
							type: "function",
							function: {
								name: "tool_a",
								description: "Tool A",
								parameters: { type: "object" },
							},
						},
					],
				}),
			);

			handler.message(
				mockWs,
				JSON.stringify({
					type: "thread:subscribe",
					thread_id: "thread-1",
				}),
			);

			// Query for non-existent tool
			const connectionId = handler.registry.getConnectionForTool("thread-1", "nonexistent_tool");
			expect(connectionId).toBeUndefined();

			handler.cleanup();
		});

		it("should exclude connections not subscribed to thread", () => {
			const eventBus = new TypedEventEmitter();
			const handler = createWebSocketHandler({ eventBus });

			// Connection 1 subscribed to thread-1
			const mockWs1 = new MockWebSocket() as unknown as ServerWebSocket<unknown>;
			handler.open(mockWs1);

			handler.message(
				mockWs1,
				JSON.stringify({
					type: "session:configure",
					tools: [
						{
							type: "function",
							function: {
								name: "tool_a",
								description: "Tool A",
								parameters: { type: "object" },
							},
						},
					],
				}),
			);

			handler.message(
				mockWs1,
				JSON.stringify({
					type: "thread:subscribe",
					thread_id: "thread-1",
				}),
			);

			// Connection 2 with same tool but subscribed to thread-2
			const mockWs2 = new MockWebSocket() as unknown as ServerWebSocket<unknown>;
			handler.open(mockWs2);

			handler.message(
				mockWs2,
				JSON.stringify({
					type: "session:configure",
					tools: [
						{
							type: "function",
							function: {
								name: "tool_a",
								description: "Tool A",
								parameters: { type: "object" },
							},
						},
					],
				}),
			);

			handler.message(
				mockWs2,
				JSON.stringify({
					type: "thread:subscribe",
					thread_id: "thread-2",
				}),
			);

			// Query for thread-1  should only find tool_a from mockWs1
			const tools = handler.registry.getClientToolsForThread("thread-1");
			expect(tools.size).toBe(1);
			expect(tools.has("tool_a")).toBe(true);

			const connectionId = handler.registry.getConnectionForTool("thread-1", "tool_a");
			expect(connectionId).toBeDefined();

			handler.cleanup();
		});
	});

	describe("frozenSessionPrompt", () => {
		const FROZEN = '<git-context head="abc">frozen</git-context>';
		function send(
			handler: ReturnType<typeof createWebSocketHandler>,
			ws: ServerWebSocket<unknown>,
			msg: Record<string, unknown>,
		) {
			handler.message(ws, JSON.stringify(msg));
		}

		it("stores the frozen value per subscribed thread, separate from the addition", () => {
			const handler = createWebSocketHandler({ eventBus: new TypedEventEmitter() });
			const ws = new MockWebSocket() as unknown as ServerWebSocket<unknown>;
			handler.open(ws);
			send(handler, ws, { type: "thread:subscribe", thread_id: "t1" });
			send(handler, ws, {
				type: "session:configure",
				tools: [],
				systemPromptAddition: "varying",
				frozenSessionPrompt: FROZEN,
			});
			expect(handler.registry.getFrozenSessionPromptForThread("t1")).toBe(FROZEN);
			expect(handler.registry.getSystemPromptAdditionForThread("t1")).toBe("varying");
			// A later subscription inherits the session's frozen value.
			send(handler, ws, { type: "thread:subscribe", thread_id: "t2" });
			expect(handler.registry.getFrozenSessionPromptForThread("t2")).toBe(FROZEN);
			handler.cleanup();
		});

		it("clears the frozen value when a reconfigure omits it", () => {
			const handler = createWebSocketHandler({ eventBus: new TypedEventEmitter() });
			const ws = new MockWebSocket() as unknown as ServerWebSocket<unknown>;
			handler.open(ws);
			send(handler, ws, { type: "thread:subscribe", thread_id: "t1" });
			send(handler, ws, { type: "session:configure", tools: [], frozenSessionPrompt: FROZEN });
			send(handler, ws, { type: "session:configure", tools: [], systemPromptAddition: "v" });
			expect(handler.registry.getFrozenSessionPromptForThread("t1")).toBeUndefined();
			expect(handler.registry.getSystemPromptAdditionForThread("t1")).toBe("v");
			send(handler, ws, { type: "thread:subscribe", thread_id: "t3" });
			expect(handler.registry.getFrozenSessionPromptForThread("t3")).toBeUndefined();
			handler.cleanup();
		});

		it("replaces the frozen value on reconfigure and drops it on unsubscribe", () => {
			const handler = createWebSocketHandler({ eventBus: new TypedEventEmitter() });
			const ws = new MockWebSocket() as unknown as ServerWebSocket<unknown>;
			handler.open(ws);
			send(handler, ws, { type: "thread:subscribe", thread_id: "t1" });
			send(handler, ws, { type: "session:configure", tools: [], frozenSessionPrompt: FROZEN });
			send(handler, ws, { type: "session:configure", tools: [], frozenSessionPrompt: "next" });
			expect(handler.registry.getFrozenSessionPromptForThread("t1")).toBe("next");
			send(handler, ws, { type: "thread:unsubscribe", thread_id: "t1" });
			expect(handler.registry.getFrozenSessionPromptForThread("t1")).toBeUndefined();
			handler.cleanup();
		});

		it("drops the evicted session's frozen value when a newer tool session takes the thread", () => {
			const handler = createWebSocketHandler({ eventBus: new TypedEventEmitter() });
			const older = new MockWebSocket() as unknown as ServerWebSocket<unknown>;
			const newer = new MockWebSocket() as unknown as ServerWebSocket<unknown>;
			handler.open(older);
			handler.open(newer);
			const tool = {
				type: "function",
				function: { name: "boundless_read", description: "d", parameters: {} },
			};
			send(handler, older, { type: "thread:subscribe", thread_id: "t1" });
			send(handler, older, {
				type: "session:configure",
				tools: [tool],
				frozenSessionPrompt: FROZEN,
			});
			send(handler, newer, { type: "thread:subscribe", thread_id: "t1" });
			send(handler, newer, { type: "session:configure", tools: [tool] });
			expect(handler.registry.getFrozenSessionPromptForThread("t1")).toBeUndefined();
			handler.cleanup();
		});

		it("returns the frozen prompt with the connection that declared it", () => {
			const handler = createWebSocketHandler({ eventBus: new TypedEventEmitter() });
			const plain = new MockWebSocket() as unknown as ServerWebSocket<unknown>;
			const frozen = new MockWebSocket() as unknown as ServerWebSocket<unknown>;
			handler.open(plain);
			handler.open(frozen);
			send(handler, plain, { type: "thread:subscribe", thread_id: "t1" });
			send(handler, plain, { type: "session:configure", tools: [] });
			send(handler, frozen, { type: "thread:subscribe", thread_id: "t1" });
			send(handler, frozen, { type: "session:configure", tools: [], frozenSessionPrompt: FROZEN });
			const source = handler.registry.getFrozenSessionPromptSourceForThread?.("t1");
			expect(source?.prompt).toBe(FROZEN);
			expect(typeof source?.connectionId).toBe("string");
			expect(handler.registry.getFrozenSessionPromptForThread("t1")).toBe(FROZEN);
			// The plain session leaving does not change the prompt's source; the frozen one leaving clears it.
			send(handler, plain, { type: "thread:unsubscribe", thread_id: "t1" });
			expect(handler.registry.getFrozenSessionPromptSourceForThread?.("t1")).toEqual(source);
			send(handler, frozen, { type: "thread:unsubscribe", thread_id: "t1" });
			expect(handler.registry.getFrozenSessionPromptSourceForThread?.("t1")).toBeUndefined();
			handler.cleanup();
		});
	});

	describe("systemPromptAddition (AC2.1-AC2.7)", () => {
		it("AC2.1: should store systemPromptAddition per (connection, thread) pair", () => {
			const eventBus = new TypedEventEmitter();
			const handler = createWebSocketHandler({ eventBus });

			const mockWs = new MockWebSocket() as unknown as ServerWebSocket<unknown>;
			handler.open(mockWs);

			// Subscribe to thread first
			handler.message(
				mockWs,
				JSON.stringify({
					type: "thread:subscribe",
					thread_id: "thread-1",
				}),
			);

			// Send session:configure with systemPromptAddition
			handler.message(
				mockWs,
				JSON.stringify({
					type: "session:configure",
					tools: [],
					systemPromptAddition: "You are a coding assistant.",
				}),
			);

			// Query registry for the stored addition
			const addition = handler.registry.getSystemPromptAdditionForThread("thread-1");
			expect(addition).toBe("You are a coding assistant.");

			handler.cleanup();
		});

		it("AC2.3: thread:subscribe after session:configure inherits systemPromptAddition", () => {
			const eventBus = new TypedEventEmitter();
			const handler = createWebSocketHandler({ eventBus });

			const mockWs = new MockWebSocket() as unknown as ServerWebSocket<unknown>;
			handler.open(mockWs);

			// Send session:configure first
			handler.message(
				mockWs,
				JSON.stringify({
					type: "session:configure",
					tools: [],
					systemPromptAddition: "Test prompt",
				}),
			);

			// Then subscribe to a new thread
			handler.message(
				mockWs,
				JSON.stringify({
					type: "thread:subscribe",
					thread_id: "new-thread",
				}),
			);

			// The new thread should inherit the systemPromptAddition
			const addition = handler.registry.getSystemPromptAdditionForThread("new-thread");
			expect(addition).toBe("Test prompt");

			handler.cleanup();
		});

		it("AC2.4: re-sending session:configure replaces stored value", () => {
			const eventBus = new TypedEventEmitter();
			const handler = createWebSocketHandler({ eventBus });

			const mockWs = new MockWebSocket() as unknown as ServerWebSocket<unknown>;
			handler.open(mockWs);

			// Subscribe to thread
			handler.message(
				mockWs,
				JSON.stringify({
					type: "thread:subscribe",
					thread_id: "thread-1",
				}),
			);

			// First session:configure
			handler.message(
				mockWs,
				JSON.stringify({
					type: "session:configure",
					tools: [],
					systemPromptAddition: "First prompt",
				}),
			);

			let addition = handler.registry.getSystemPromptAdditionForThread("thread-1");
			expect(addition).toBe("First prompt");

			// Re-send with different value
			handler.message(
				mockWs,
				JSON.stringify({
					type: "session:configure",
					tools: [],
					systemPromptAddition: "Second prompt",
				}),
			);

			addition = handler.registry.getSystemPromptAdditionForThread("thread-1");
			expect(addition).toBe("Second prompt");

			handler.cleanup();
		});

		it("AC2.4: omitting systemPromptAddition field clears stored value", () => {
			const eventBus = new TypedEventEmitter();
			const handler = createWebSocketHandler({ eventBus });

			const mockWs = new MockWebSocket() as unknown as ServerWebSocket<unknown>;
			handler.open(mockWs);

			// Subscribe to thread
			handler.message(
				mockWs,
				JSON.stringify({
					type: "thread:subscribe",
					thread_id: "thread-1",
				}),
			);

			// Set a value first
			handler.message(
				mockWs,
				JSON.stringify({
					type: "session:configure",
					tools: [],
					systemPromptAddition: "Some prompt",
				}),
			);

			// Verify it's set
			let addition = handler.registry.getSystemPromptAdditionForThread("thread-1");
			expect(addition).toBe("Some prompt");

			// Send without field
			handler.message(
				mockWs,
				JSON.stringify({
					type: "session:configure",
					tools: [],
				}),
			);

			// Should be cleared
			addition = handler.registry.getSystemPromptAdditionForThread("thread-1");
			expect(addition).toBeUndefined();

			handler.cleanup();
		});

		it("AC2.5: thread:unsubscribe clears stored addition for that thread", () => {
			const eventBus = new TypedEventEmitter();
			const handler = createWebSocketHandler({ eventBus });

			const mockWs = new MockWebSocket() as unknown as ServerWebSocket<unknown>;
			handler.open(mockWs);

			// Subscribe and set
			handler.message(
				mockWs,
				JSON.stringify({
					type: "thread:subscribe",
					thread_id: "thread-1",
				}),
			);

			handler.message(
				mockWs,
				JSON.stringify({
					type: "session:configure",
					tools: [],
					systemPromptAddition: "Test",
				}),
			);

			let addition = handler.registry.getSystemPromptAdditionForThread("thread-1");
			expect(addition).toBe("Test");

			// Unsubscribe
			handler.message(
				mockWs,
				JSON.stringify({
					type: "thread:unsubscribe",
					thread_id: "thread-1",
				}),
			);

			// Should be cleared
			addition = handler.registry.getSystemPromptAdditionForThread("thread-1");
			expect(addition).toBeUndefined();

			handler.cleanup();
		});

		it("AC2.6: session:configure without systemPromptAddition field does not error", () => {
			const eventBus = new TypedEventEmitter();
			const handler = createWebSocketHandler({ eventBus });

			const mockWs = new MockWebSocket() as unknown as ServerWebSocket<unknown>;
			handler.open(mockWs);

			expect(() => {
				handler.message(
					mockWs,
					JSON.stringify({
						type: "session:configure",
						tools: [],
					}),
				);
			}).not.toThrow();

			// No error message should be sent
			expect((mockWs as unknown as MockWebSocket).messages).toHaveLength(0);

			handler.cleanup();
		});

		it("AC2.7: existing clients without systemPromptAddition field work unchanged", () => {
			const eventBus = new TypedEventEmitter();
			const handler = createWebSocketHandler({ eventBus });

			const mockWs = new MockWebSocket() as unknown as ServerWebSocket<unknown>;
			handler.open(mockWs);

			// Send session:configure with only tools (legacy behavior)
			expect(() => {
				handler.message(
					mockWs,
					JSON.stringify({
						type: "session:configure",
						tools: [
							{
								type: "function",
								function: {
									name: "my_tool",
									description: "A tool",
									parameters: { type: "object" },
								},
							},
						],
					}),
				);
			}).not.toThrow();

			// Should be able to subscribe normally
			expect(() => {
				handler.message(
					mockWs,
					JSON.stringify({
						type: "thread:subscribe",
						thread_id: "thread-1",
					}),
				);
			}).not.toThrow();

			// No error messages
			expect(
				(mockWs as unknown as MockWebSocket).messages.filter(
					(m) => (m as { type?: string }).type === "error",
				),
			).toHaveLength(0);

			handler.cleanup();
		});
	});

	describe("Protocol Extension  Content Widening (AC10)", () => {
		// Removed AC10.1/AC10.4 (bare no-throw acceptance of string-content tool:result)
		// — the discriminated-union test guards string-content acceptance; AC10.2/AC10.3
		// below guard the content-widening branch (block content accepted, tool_use/
		// thinking rejected), which is the behavior AC10 actually added.

		it("AC10.2: tool:result with ContentBlock[] accepts text, image, document blocks", () => {
			const mockWs = new MockWebSocket() as unknown as ServerWebSocket<unknown>;
			const eventBus = new TypedEventEmitter();
			const handler = createWebSocketHandler({ eventBus });
			handler.open(mockWs);

			// Should accept text block in array
			expect(() => {
				handler.message(
					mockWs,
					JSON.stringify({
						type: "tool:result",
						call_id: "call-456",
						thread_id: "thread-1",
						content: [{ type: "text", text: "result text" }],
					}),
				);
			}).not.toThrow();

			// Should accept image block
			expect(() => {
				handler.message(
					mockWs,
					JSON.stringify({
						type: "tool:result",
						call_id: "call-457",
						thread_id: "thread-1",
						content: [
							{
								type: "image",
								source: { type: "base64", media_type: "image/png", data: "iVBORw0K..." },
							},
						],
					}),
				);
			}).not.toThrow();

			// Should accept document block
			expect(() => {
				handler.message(
					mockWs,
					JSON.stringify({
						type: "tool:result",
						call_id: "call-458",
						thread_id: "thread-1",
						content: [
							{
								type: "document",
								source: { type: "file_ref", file_id: "file-1" },
								text_representation: "Document text here",
								title: "Report.pdf",
							},
						],
					}),
				);
			}).not.toThrow();

			handler.cleanup();
		});

		it("AC10.3: tool:result with invalid ContentBlock variants (tool_use, thinking) is rejected", () => {
			const mockWs = new MockWebSocket() as unknown as ServerWebSocket<unknown>;
			const eventBus = new TypedEventEmitter();
			const handler = createWebSocketHandler({ eventBus });
			handler.open(mockWs);

			// tool_use block should be rejected
			handler.message(
				mockWs,
				JSON.stringify({
					type: "tool:result",
					call_id: "call-789",
					thread_id: "thread-1",
					content: [
						{
							type: "tool_use",
							id: "x",
							name: "y",
							input: {},
						},
					],
				}),
			);

			const messages = (mockWs as unknown as MockWebSocket).messages;
			expect(messages.length).toBeGreaterThan(0);
			const msg = messages[0] as { type?: string; code?: string };
			expect(msg.type).toBe("error");
			expect(msg.code).toBe("invalid_message");

			// Clear messages and test thinking block rejection
			(mockWs as unknown as MockWebSocket).messages = [];
			handler.message(
				mockWs,
				JSON.stringify({
					type: "tool:result",
					call_id: "call-790",
					thread_id: "thread-1",
					content: [
						{
							type: "thinking",
							thinking: "internal thought",
						},
					],
				}),
			);

			const messages2 = (mockWs as unknown as MockWebSocket).messages;
			expect(messages2.length).toBeGreaterThan(0);
			const msg2 = messages2[0] as { type?: string; code?: string };
			expect(msg2.type).toBe("error");
			expect(msg2.code).toBe("invalid_message");

			handler.cleanup();
		});

		describe("AC3: tool:cancel protocol - event handling infrastructure", () => {
			// Removed AC3.1/AC3.2 (constructed a bare TypedEventEmitter and asserted
			// on()/emit() fire the listener — that guards @bound/shared's emitter, not
			// this handler) and AC3.3 (asserted getClientToolsForThread returns a Map —
			// a type-system guarantee). None can fail on a websocket-handler regression.

			it("AC3.5: emitToolCancel with empty entries does not throw", () => {
				const eventBus = new TypedEventEmitter();
				const handler = createWebSocketHandler({ eventBus });

				const mockWs = new MockWebSocket() as unknown as ServerWebSocket<unknown>;
				handler.open(mockWs);

				expect(() => {
					handler.emitToolCancel([], "thread-123", "thread_canceled");
				}).not.toThrow();

				handler.cleanup();
			});

			it("AC3.6: re-sending session:configure does not trigger tool:cancel", () => {
				const eventBus = new TypedEventEmitter();
				const handler = createWebSocketHandler({ eventBus });

				const mockWs = new MockWebSocket() as unknown as ServerWebSocket<unknown>;
				handler.open(mockWs);

				// First session:configure
				handler.message(
					mockWs,
					JSON.stringify({
						type: "session:configure",
						tools: [
							{
								type: "function",
								function: {
									name: "tool1",
									description: "Tool 1",
									parameters: { type: "object" },
								},
							},
						],
					}),
				);

				// Clear messages
				(mockWs as unknown as MockWebSocket).messages = [];

				// Re-send session:configure (should replace, not cancel)
				handler.message(
					mockWs,
					JSON.stringify({
						type: "session:configure",
						tools: [
							{
								type: "function",
								function: {
									name: "tool2",
									description: "Tool 2",
									parameters: { type: "object" },
								},
							},
						],
					}),
				);

				// Verify no cancel messages were sent
				const messages = (mockWs as unknown as MockWebSocket).messages;
				const cancelMessages = messages.filter(
					(msg) => (msg as Record<string, unknown>).type === "tool:cancel",
				);
				expect(cancelMessages).toHaveLength(0);

				handler.cleanup();
			});
		});
	});
});

describe("issue #189: single tool-bearing session per thread (eviction)", () => {
	async function makeDbHandler(siteId = "site-a") {
		const { applySchema, createDatabase } = await import("@bound/core");
		const db = createDatabase(":memory:");
		applySchema(db);
		const eventBus = new TypedEventEmitter();
		const handler = createWebSocketHandler({
			eventBus,
			db,
			siteId,
			defaultUserId: "test-user",
		});
		return { db, handler };
	}

	function openWs(handler: ReturnType<typeof createWebSocketHandler>) {
		const ws = new MockWebSocket() as unknown as ServerWebSocket<unknown>;
		handler.open(ws);
		return ws;
	}

	function configureTools(
		handler: ReturnType<typeof createWebSocketHandler>,
		ws: ServerWebSocket<unknown>,
		names: string[],
	) {
		handler.message(
			ws,
			JSON.stringify({
				type: "session:configure",
				tools: names.map((name) => ({
					type: "function",
					function: { name, description: name, parameters: { type: "object" } },
				})),
			}),
		);
	}

	function subscribe(
		handler: ReturnType<typeof createWebSocketHandler>,
		ws: ServerWebSocket<unknown>,
		threadId: string,
	) {
		handler.message(ws, JSON.stringify({ type: "thread:subscribe", thread_id: threadId }));
	}

	function sessionsFor(db: Database, threadId: string): number {
		const row = db
			.query("SELECT COUNT(*) as count FROM client_sessions WHERE thread_id = ? AND deleted = 0")
			.get(threadId) as { count: number };
		return row.count;
	}

	function evictedNotices(ws: ServerWebSocket<unknown>) {
		return (ws as unknown as MockWebSocket).messages.filter(
			(m) => (m as Record<string, unknown>).type === "session:evicted",
		);
	}

	it("evicts an existing tool-bearing connection when a new one configures tools (configure path)", async () => {
		const { db, handler } = await makeDbHandler();
		const ws1 = openWs(handler);
		subscribe(handler, ws1, "thread-1");
		configureTools(handler, ws1, ["boundless_read"]);
		expect(sessionsFor(db, "thread-1")).toBe(1);

		const ws2 = openWs(handler);
		subscribe(handler, ws2, "thread-1");
		configureTools(handler, ws2, ["boundless_read"]);

		// Only the most-recent tool provider keeps an affinity row.
		expect(sessionsFor(db, "thread-1")).toBe(1);
		// The older connection got an explicit eviction notice.
		const notices = evictedNotices(ws1);
		expect(notices).toHaveLength(1);
		expect((notices[0] as Record<string, unknown>).thread_id).toBe("thread-1");
		expect((notices[0] as Record<string, unknown>).reason).toBe("superseded_by_new_tool_session");
		// Dispatch resolves to a single connection (no first-match ambiguity).
		const tools = handler.registry.getClientToolsForThread("thread-1");
		expect(tools.size).toBe(1);
		expect(handler.registry.getConnectionForTool("thread-1", "boundless_read")).toBeDefined();

		handler.cleanup();
		db.close();
	});

	it("evicts the earlier tool-bearing connection when a tool-bearing connection subscribes (subscribe path)", async () => {
		const { db, handler } = await makeDbHandler();
		const ws1 = openWs(handler);
		subscribe(handler, ws1, "thread-1");
		configureTools(handler, ws1, ["boundless_read"]);
		expect(sessionsFor(db, "thread-1")).toBe(1);

		// New connection configures tools first, then subscribes  eviction must
		// fire on the subscribe path too.
		const ws2 = openWs(handler);
		configureTools(handler, ws2, ["boundless_read"]);
		subscribe(handler, ws2, "thread-1");

		expect(sessionsFor(db, "thread-1")).toBe(1);
		expect(evictedNotices(ws1)).toHaveLength(1);

		handler.cleanup();
		db.close();
	});

	it("does not evict a tool-less viewport (web UI stays subscribed)", async () => {
		const { db, handler } = await makeDbHandler();
		// Plain web UI viewport: subscribes, registers no tools.
		const viewer = openWs(handler);
		subscribe(handler, viewer, "thread-1");

		// Boundless attaches with tools.
		const boundless = openWs(handler);
		subscribe(handler, boundless, "thread-1");
		configureTools(handler, boundless, ["boundless_read"]);

		// The viewport is not a tool provider, so it is never evicted.
		expect(evictedNotices(viewer)).toHaveLength(0);
		// Only boundless holds an affinity row.
		expect(sessionsFor(db, "thread-1")).toBe(1);

		handler.cleanup();
		db.close();
	});

	it("leaves the evicted connection's other-thread subscriptions intact", async () => {
		const { db, handler } = await makeDbHandler();
		const ws1 = openWs(handler);
		subscribe(handler, ws1, "thread-1");
		subscribe(handler, ws1, "thread-2");
		configureTools(handler, ws1, ["boundless_read"]);
		expect(sessionsFor(db, "thread-1")).toBe(1);
		expect(sessionsFor(db, "thread-2")).toBe(1);

		// New tool-bearing connection takes over thread-1 only.
		const ws2 = openWs(handler);
		subscribe(handler, ws2, "thread-1");
		configureTools(handler, ws2, ["boundless_read"]);

		expect(sessionsFor(db, "thread-1")).toBe(1);
		// ws1 is evicted from thread-1 but keeps thread-2.
		expect(sessionsFor(db, "thread-2")).toBe(1);
		expect(handler.registry.getClientToolsForThread("thread-2").has("boundless_read")).toBe(true);
		expect(handler.registry.getClientToolsForThread("thread-1").size).toBe(1);

		handler.cleanup();
		db.close();
	});
});

describe("background count subscription seeds", () => {
	it("sends zero on subscribe so reconnect clears a stale client count", async () => {
		const { applySchema, createDatabase } = await import("@bound/core");
		const db = createDatabase(":memory:");
		applySchema(db);
		const eventBus = new TypedEventEmitter();
		const handler = createWebSocketHandler({
			eventBus,
			db,
			siteId: "site-a",
			defaultUserId: "test-user",
		});
		const ws = new MockWebSocket() as unknown as ServerWebSocket<unknown>;
		handler.open(ws);

		handler.message(ws, JSON.stringify({ type: "thread:subscribe", thread_id: "thread-idle" }));

		expect((ws as unknown as MockWebSocket).messages).toContainEqual({
			type: "background:count",
			thread_id: "thread-idle",
			count: 0,
		});

		handler.cleanup();
		db.close();
	});
});

describe("subscribe replays live thread state (#694)", () => {
	function setup() {
		const eventBus = new TypedEventEmitter();
		const handler = createWebSocketHandler({ eventBus });
		const open = () => {
			const ws = new MockWebSocket() as unknown as ServerWebSocket<unknown>;
			handler.open(ws);
			return ws;
		};
		const subscribe = (ws: ServerWebSocket<unknown>, threadId: string) =>
			handler.message(ws, JSON.stringify({ type: "thread:subscribe", thread_id: threadId }));
		const frames = (ws: ServerWebSocket<unknown>, type: string) =>
			(ws as unknown as MockWebSocket).messages.filter(
				(m) => (m as Record<string, unknown>).type === type,
			) as Record<string, unknown>[];
		return { eventBus, handler, open, subscribe, frames };
	}

	it("seeds the current non-idle thread:status to a client that attaches mid-turn", () => {
		const { eventBus, handler, open, subscribe, frames } = setup();
		eventBus.emit("status:forward", {
			thread_id: "t-1",
			status: "thinking",
			detail: "model-a",
			tokens: 42,
		});

		const late = open();
		subscribe(late, "t-1");

		expect(frames(late, "thread:status")).toEqual([
			{
				type: "thread:status",
				thread_id: "t-1",
				active: true,
				state: "thinking",
				tokens: 42,
				model: "model-a",
			},
		]);
		handler.cleanup();
	});

	it("seeds idle after the turn ends so a reconnecting client clears its spinner", () => {
		const { eventBus, handler, open, subscribe, frames } = setup();
		eventBus.emit("status:forward", { thread_id: "t-1", status: "thinking", tokens: 1 });
		eventBus.emit("status:forward", { thread_id: "t-1", status: "idle", tokens: 1 });

		const reconnected = open();
		subscribe(reconnected, "t-1");

		const seeded = frames(reconnected, "thread:status");
		expect(seeded).toHaveLength(1);
		expect(seeded[0]).toMatchObject({ thread_id: "t-1", active: false });
		handler.cleanup();
	});

	it("replays an in-flight background aux:started and drops it after aux:completed", () => {
		const { eventBus, handler, open, subscribe, frames } = setup();
		const started = {
			thread_id: "child-1",
			parent_thread_id: "t-1",
			agent_name: "scout",
			call_id: "call-1",
			background: true,
		};
		eventBus.emit("aux:started", started);

		const first = open();
		subscribe(first, "t-1");
		expect(frames(first, "aux:started")).toEqual([{ type: "aux:started", data: started }]);

		eventBus.emit("aux:completed", {
			thread_id: "child-1",
			parent_thread_id: "t-1",
			call_id: "call-1",
		});
		const second = open();
		subscribe(second, "t-1");
		expect(frames(second, "aux:started")).toHaveLength(0);
		handler.cleanup();
	});

	it("sends the full active aux set on subscribe, empty included (#1063)", () => {
		const { eventBus, handler, open, subscribe, frames } = setup();
		const idle = open();
		subscribe(idle, "t-1");
		expect(frames(idle, "aux:active")).toEqual([
			{ type: "aux:active", thread_id: "t-1", runs: [] },
		]);

		const started = {
			thread_id: "child-1",
			parent_thread_id: "t-1",
			agent_name: "scout",
			call_id: "call-1",
		};
		eventBus.emit("aux:started", started);
		const busy = open();
		subscribe(busy, "t-1");
		expect(frames(busy, "aux:active")).toEqual([
			{ type: "aux:active", thread_id: "t-1", runs: [started] },
		]);
		handler.cleanup();
	});
});
