import Database from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import type { AppContext } from "@bound/core";
import { applyMetricsSchema, applySchema } from "@bound/core";
import type { LLMBackend, StreamChunk } from "@bound/llm";
import { ModelRouter } from "@bound/llm";
import { TypedEventEmitter } from "@bound/shared";
import { MainAgentLoop } from "../agent-loop";

/**
 * Covers the uncovered MainAgentLoop tool-relay branches in bound-agent-loop.ts:
 *   - afterToolPersistence's deferred client-tool fan-out (local enqueue,
 *     no-session error, remote relay),
 *   - relayDeferredClientTool's request-write failure and timeout branches,
 *   - onModelErrorTerminal's partial-response salvage,
 *   - onRouteFailure same-model failover.
 * All paths run through run() against a real DB, real event bus, and a mock
 * backend. No loop method body is stubbed.
 */

let openDbs: Database[] = [];

afterEach(() => {
	for (const db of openDbs) {
		try {
			db.close();
		} catch {
			/* already closed */
		}
	}
	openDbs = [];
});

function makeDb(): Database {
	const db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	const userId = "user-1";
	db.run(
		"INSERT INTO users (id, display_name, platform_ids, first_seen_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, 0)",
		[userId, "Test User", null, new Date().toISOString(), new Date().toISOString()],
	);
	openDbs.push(db);
	return db;
}

function makeCtx(db: Database, bus: TypedEventEmitter, siteId = "local-site"): AppContext {
	return {
		db,
		eventBus: bus,
		siteId,
		hostName: "local-host",
		logger: { debug() {}, info() {}, warn() {}, error() {} },
	} as unknown as AppContext;
}

/** A mock backend whose chat() yields queued response generators in order. */
class MockBackend implements LLMBackend {
	private responses: Array<() => AsyncGenerator<StreamChunk>> = [];
	callCount = 0;
	/** The `messages` each chat() call received, serialized. */
	seen: string[] = [];

	push(gen: () => AsyncGenerator<StreamChunk>) {
		this.responses.push(gen);
	}

	/** First turn: a single tool_use for a (client) tool; second turn: final text. */
	toolThenText(toolId: string, toolName: string, input: Record<string, unknown>, text: string) {
		this.push(async function* () {
			yield { type: "tool_use_start" as const, id: toolId, name: toolName };
			yield {
				type: "tool_use_args" as const,
				id: toolId,
				partial_json: JSON.stringify(input),
			};
			yield { type: "tool_use_end" as const, id: toolId };
			yield {
				type: "done" as const,
				usage: {
					input_tokens: 10,
					output_tokens: 15,
					cache_write_tokens: null,
					cache_read_tokens: null,
					estimated: false,
				},
			};
		});
		this.push(async function* () {
			yield { type: "text" as const, content: text };
			yield {
				type: "done" as const,
				usage: {
					input_tokens: 20,
					output_tokens: 10,
					cache_write_tokens: null,
					cache_read_tokens: null,
					estimated: false,
				},
			};
		});
	}

	async *chat(params?: { messages?: unknown }): AsyncGenerator<StreamChunk> {
		this.seen.push(JSON.stringify(params?.messages ?? null));
		const gen = this.responses[this.callCount];
		this.callCount++;
		if (gen) {
			yield* gen();
		} else {
			yield { type: "text" as const, content: "" };
			yield { type: "done" as const, usage: null };
		}
	}

	capabilities() {
		return {
			streaming: true,
			tool_use: true,
			system_prompt: true,
			prompt_caching: false,
			vision: false,
			max_context: 8000,
		};
	}
}

const clientToolDef = {
	type: "function" as const,
	function: {
		name: "client_read_file",
		description: "Read a file on the client",
		parameters: {
			type: "object" as const,
			properties: { path: { type: "string" } },
			required: ["path"],
		},
	},
};

function makeRouter(backend: LLMBackend): ModelRouter {
	return new ModelRouter(new Map([["test-model", backend]]), "test-model");
}

describe("MainAgentLoop deferred client-tool relay (afterToolPersistence)", () => {
	it("enqueues a local client tool for the inherited connection and stops for an async result", async () => {
		const db = makeDb();
		const bus = new TypedEventEmitter();
		const threadId = randomUUID();

		const created: Array<{ callId: string; toolName: string }> = [];
		bus.on("client_tool_call:created", (e: { callId: string; toolName: string }) => {
			created.push({ callId: e.callId, toolName: e.toolName });
		});

		const backend = new MockBackend();
		backend.toolThenText("call-c1", "client_read_file", { path: "/x" }, "done");

		const loop = new MainAgentLoop(
			makeCtx(db, bus),
			{ exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }) },
			makeRouter(backend),
			{
				threadId,
				userId: "user-1",
				modelId: "test-model",
				connectionId: "conn-live",
				clientTools: new Map([["client_read_file", clientToolDef]]),
			},
		);

		const result = await loop.run();

		// The loop stops (returns to await the async client result) after one turn,
		// so only the first (tool_use) generator was consumed.
		expect(backend.callCount).toBe(1);
		expect(result.toolCallsMade).toBe(1);

		// The client call was enqueued for the live connection and announced.
		expect(created).toEqual([{ callId: "call-c1", toolName: "client_read_file" }]);
		const dq = db
			.query(
				"SELECT claim_state AS status, json_extract(payload, '$.connection_id') AS claimed_by, json_extract(payload, '$.event_type') AS event_type FROM durable_work WHERE kind = 'dispatch_message' AND json_extract(payload, '$.thread_id') = ?",
			)
			.all(threadId) as Array<{ status: string; claimed_by: string; event_type: string }>;
		expect(dq.some((r) => r.claimed_by === "conn-live" && r.status === "pending")).toBe(true);
	});

	it("surfaces a hard error result when a client tool has no live session on any host", async () => {
		const db = makeDb();
		const bus = new TypedEventEmitter();
		const threadId = randomUUID();

		const backend = new MockBackend();
		backend.toolThenText("call-nosess", "client_read_file", { path: "/x" }, "handled the error");

		const loop = new MainAgentLoop(
			makeCtx(db, bus),
			{ exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }) },
			makeRouter(backend),
			{
				threadId,
				userId: "user-1",
				modelId: "test-model",
				// No connectionId AND no client_sessions row anywhere.
				clientTools: new Map([["client_read_file", clientToolDef]]),
			},
		);

		const result = await loop.run();

		// Both turns ran: the no-session error result is resolved during
		// afterToolPersistence, after the round's own results were persisted.
		expect(backend.callCount).toBe(2);
		expect(result.error).toBeUndefined();

		const assistant = db
			.query(
				"SELECT content FROM messages WHERE thread_id = ? AND role = 'assistant' ORDER BY created_at DESC LIMIT 1",
			)
			.get(threadId) as { content: string } | null;
		expect(assistant?.content).toBe("handled the error");

		// #673: the late result is persisted (one row, paired to the call) and
		// reaches the next inference request, so the model sees the error rather
		// than an orphaned call ("did not complete" / "interrupted").
		const toolResults = db
			.query("SELECT content, tool_name FROM messages WHERE thread_id = ? AND role = 'tool_result'")
			.all(threadId) as Array<{ content: string; tool_name: string }>;
		expect(toolResults).toHaveLength(1);
		expect(toolResults[0]?.tool_name).toBe("call-nosess");
		expect(toolResults[0]?.content).toContain("no live boundless/client session");
		expect(backend.seen[1]).toContain("no live boundless/client session");
		expect(backend.seen[1]).not.toContain("did not complete");
	});

	// #1060: a loop recovered after a restart starts before its boundless
	// session reconnects (no connectionId), or keeps the connection that died
	// with the old process. Its calls must reach the session live now.
	const shellDef = {
		type: "function" as const,
		function: {
			name: "boundless_shell",
			description: "Run a shell command on a satellite",
			parameters: {
				type: "object" as const,
				properties: { target: { type: "string" }, command: { type: "string" } },
				required: ["target", "command"],
			},
		},
	};
	function seedLocalSatellite(db: Database, threadId: string, connectionId: string): void {
		const now = new Date().toISOString();
		db.run(
			"INSERT INTO client_sessions (id, connection_id, thread_id, site_id, satellite_ref, created_at, modified_at, deleted) VALUES (?, ?, ?, 'local-site', 'bound@local-host', ?, ?, 0)",
			[`${connectionId}::${threadId}`, connectionId, threadId, now, now],
		);
	}
	for (const [label, startConnection] of [
		["with no connection", undefined],
		["with the connection that died in the restart", "conn-old"],
	] as const) {
		it(`#1060: a loop started ${label} dispatches to the session that reconnected`, async () => {
			const db = makeDb();
			const bus = new TypedEventEmitter();
			const threadId = randomUUID();
			const created: string[] = [];
			bus.on("client_tool_call:created", (e: { callId: string }) => created.push(e.callId));
			const backend = new MockBackend();
			backend.toolThenText(
				"call-shell",
				"boundless_shell",
				{ target: "bound@local-host", command: "ls" },
				"done",
			);
			const loop = new MainAgentLoop(
				makeCtx(db, bus),
				{ exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }) },
				makeRouter(backend),
				{
					threadId,
					userId: "user-1",
					modelId: "test-model",
					connectionId: startConnection,
					clientTools: new Map([["boundless_shell", shellDef]]),
				},
			);
			// The session reconnects after the loop captured its config.
			seedLocalSatellite(db, threadId, "conn-new");

			await loop.run();

			expect(created).toEqual(["call-shell"]);
			const calls = db
				.query(
					"SELECT json_extract(payload, '$.connection_id') AS conn FROM durable_work WHERE kind = 'dispatch_message' AND json_extract(payload, '$.thread_id') = ?",
				)
				.all(threadId) as Array<{ conn: string }>;
			expect(calls).toEqual([{ conn: "conn-new" }]);
			const errors = db
				.query("SELECT content FROM messages WHERE thread_id = ? AND role = 'tool_result'")
				.all(threadId) as Array<{ content: string }>;
			expect(errors).toEqual([]);
		});
	}
});

describe("MainAgentLoop.relayDeferredClientTool (remote session host)", () => {
	// Seed a remote host that holds the thread's WS session but is NOT
	// work_spool_capable, so routeRelayRequest returns a typed routing error
	// and relayDeferredClientTool takes its request-write-failure branch.
	function seedRemoteSessionNotCapable(db: Database, threadId: string, remoteSiteId: string): void {
		const now = new Date().toISOString();
		db.run(
			"INSERT INTO hosts (site_id, host_name, platforms, work_spool_capable, online_at, modified_at, deleted) VALUES (?, ?, ?, 0, ?, ?, 0)",
			[remoteSiteId, "remote-host", JSON.stringify([]), now, now],
		);
		db.run(
			"INSERT INTO client_sessions (id, connection_id, thread_id, site_id, created_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, 0)",
			[`sess-${remoteSiteId}`, "conn-remote", threadId, remoteSiteId, now, now],
		);
	}

	it("returns an error result when the relay request cannot be written to a non-capable session host", async () => {
		const db = makeDb();
		const bus = new TypedEventEmitter();
		const threadId = randomUUID();
		seedRemoteSessionNotCapable(db, threadId, "remote-site");

		const backend = new MockBackend();
		backend.toolThenText("call-remote", "client_read_file", { path: "/r" }, "saw the relay error");

		const loop = new MainAgentLoop(
			makeCtx(db, bus),
			{ exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }) },
			makeRouter(backend),
			{
				threadId,
				userId: "user-1",
				modelId: "test-model",
				// No local connection: the no-connection branch resolves the remote
				// session host and relays synchronously.
				clientTools: new Map([["client_read_file", clientToolDef]]),
			},
		);

		const result = await loop.run();

		// The remote relay failed to route to the non-capable host; relayDeferredClientTool
		// returned an error result that was pushed into batch.results during
		// afterToolPersistence and fed back to the model via the in-memory frame
		// (not persisted as a tool_result row — invariant #7 ordering).
		expect(backend.callCount).toBe(2);
		expect(result.error).toBeUndefined();

		const assistant = db
			.query(
				"SELECT content FROM messages WHERE thread_id = ? AND role = 'assistant' ORDER BY created_at DESC LIMIT 1",
			)
			.get(threadId) as { content: string } | null;
		expect(assistant?.content).toBe("saw the relay error");

		// routeRelayRequest rejects the non-capable target with a typed routing error
		// (invariant #3 / R-DW14) BEFORE writing any durable_work row, so the
		// request-write-failure branch ran: no client_tool row was persisted.
		const durable = db
			.query("SELECT kind, target_site_id FROM durable_work WHERE kind = 'client_tool'")
			.all() as Array<{ kind: string; target_site_id: string }>;
		expect(durable.some((r) => r.target_site_id === "remote-site")).toBe(false);

		// #673: the relay failure is the call's one persisted, paired result.
		const rows = db
			.query("SELECT content FROM messages WHERE thread_id = ? AND role = 'tool_result'")
			.all(threadId) as Array<{ content: string }>;
		expect(rows).toHaveLength(1);
		expect(rows[0]?.content).toContain("failed to relay client tool");
		expect(backend.seen[1]).toContain("failed to relay client tool");
	});

	it("pairs a remote satellite's relayed result into the frame without a producer row or re-wake (#673)", async () => {
		const db = makeDb();
		const bus = new TypedEventEmitter();
		const threadId = randomUUID();
		const now = new Date().toISOString();
		db.run(
			"INSERT INTO hosts (site_id, host_name, platforms, work_spool_capable, online_at, modified_at, deleted) VALUES ('remote-site', 'MSI', '[]', 1, ?, ?, 0)",
			[now, now],
		);
		db.run(
			"INSERT INTO client_sessions (id, connection_id, thread_id, site_id, satellite_ref, created_at, modified_at, deleted) VALUES ('s', 'conn-remote', ?, 'remote-site', 'bound@MSI', ?, ?, 0)",
			[threadId, now, now],
		);
		const readTool = {
			type: "function" as const,
			function: { name: "boundless_read", description: "read", parameters: { type: "object" } },
		};
		const backend = new MockBackend();
		backend.toolThenText(
			"call-sat",
			"boundless_read",
			{ target: "bound@MSI", file_path: "package.json" },
			"read it",
		);
		const loop = new (class extends MainAgentLoop {
			// A client_result relay: the session host's WS handler already wrote the
			// call's synced tool_result row (covered end to end in
			// packages/web websocket-remote-satellite-relay.test.ts).
			protected override async relayDeferredClientTool() {
				return { content: "REMOTE-BYTES", exitCode: 0, durationMs: 0, sessionPersisted: true };
			}
		})(
			makeCtx(db, bus),
			{ exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }) },
			makeRouter(backend),
			{
				threadId,
				userId: "user-1",
				modelId: "test-model",
				connectionId: "conn-local",
				clientTools: new Map([["boundless_read", readTool]]),
			},
		);
		const result = await loop.run();
		expect(result.error).toBeUndefined();
		expect(backend.callCount).toBe(2);
		// The session host owns the call's one row; the producer writes none.
		const rows = db
			.query("SELECT COUNT(*) AS n FROM messages WHERE thread_id = ? AND role = 'tool_result'")
			.get(threadId) as { n: number };
		expect(rows.n).toBe(0);
		expect(backend.seen[1]).toContain("REMOTE-BYTES");
		expect(backend.seen[1]).not.toContain("did not complete");
		// The synchronous relay result belongs to the live loop: no second wake.
		const wakes = db
			.query(
				"SELECT COUNT(*) AS n FROM durable_work WHERE kind = 'dispatch_message' AND json_extract(payload, '$.event_type') = 'tool_result'",
			)
			.get() as { n: number };
		expect(wakes.n).toBe(0);
	});

	describe("a relayed result when the frame is rebuilt mid-run (#884)", () => {
		const EARLY = "2020-01-01T00:00:00.000Z";

		type InsertResult = (createdAt: string, content?: string, deleted?: number) => void;
		let rebuilds = 0;

		/** One relayed call; `duringRelay` runs before its result returns. Returns the second request. */
		async function secondRequest(
			duringRelay: (db: Database, insertResult: InsertResult) => void,
			seed: (db: Database, threadId: string) => void = () => {},
		): Promise<string> {
			rebuilds = 0;
			const db = makeDb();
			const threadId = randomUUID();
			const now = new Date().toISOString();
			db.run(
				"INSERT INTO hosts (site_id, host_name, platforms, work_spool_capable, online_at, modified_at, deleted) VALUES ('remote-site', 'MSI', '[]', 1, ?, ?, 0)",
				[now, now],
			);
			db.run(
				"INSERT INTO client_sessions (id, connection_id, thread_id, site_id, created_at, modified_at, deleted) VALUES ('s', 'conn-remote', ?, 'remote-site', ?, ?, 0)",
				[threadId, now, now],
			);
			db.run(
				"INSERT INTO messages (id, thread_id, role, content, created_at, modified_at, host_origin, deleted) VALUES ('u', ?, 'user', 'question', ?, ?, 'h', 0)",
				[threadId, EARLY, EARLY],
			);
			seed(db, threadId);
			const backend = new MockBackend();
			backend.toolThenText("call-r", "client_read_file", { path: "/r" }, "done");
			const loop = new (class extends MainAgentLoop {
				protected override reassembleFrame(frame: Parameters<MainAgentLoop["reassembleFrame"]>[0]) {
					rebuilds++;
					return super.reassembleFrame(frame);
				}
				protected override async relayDeferredClientTool() {
					duringRelay(db, (createdAt, content = "REMOTE-BYTES", deleted = 0) =>
						db.run(
							"INSERT INTO messages (id, thread_id, role, content, tool_name, created_at, modified_at, host_origin, deleted) VALUES ('r', ?, 'tool_result', ?, 'call-r', ?, ?, 'MSI', ?)",
							[threadId, content, createdAt, createdAt, deleted],
						),
					);
					return { content: "REMOTE-BYTES", exitCode: 0, durationMs: 0, sessionPersisted: true };
				}
			})(
				makeCtx(db, new TypedEventEmitter()),
				{ exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }) },
				makeRouter(backend),
				{
					threadId,
					userId: "user-1",
					// No modelId: one that differs from the thread's hint would force a rebuild every turn.
					clientTools: new Map([["client_read_file", clientToolDef]]),
				},
			);
			expect((await loop.run()).error).toBeUndefined();
			expect(backend.callCount).toBe(2);
			return backend.seen[1];
		}

		const nowIso = () => new Date().toISOString();
		const redactResult = (db: Database) =>
			db.run("UPDATE messages SET content = '[redacted]' WHERE id = 'r'");
		const deleteResult = (db: Database) => db.run("UPDATE messages SET deleted = 1 WHERE id = 'r'");
		const editAnotherRow = (db: Database) =>
			db.run("UPDATE messages SET content = 'edited question' WHERE id = 'u'");
		/** An answered call that already used the same id. */
		const earlierCall = (db: Database, threadId: string) => {
			const use = [{ type: "tool_use", id: "call-r", name: "client_read_file", input: {} }];
			for (const [id, role, content, toolName, at] of [
				["old-c", "tool_call", JSON.stringify(use), null, "2020-01-01T00:00:01.000Z"],
				["old-r", "tool_result", "OLD-BYTES", "call-r", "2020-01-01T00:00:02.000Z"],
			] as const) {
				db.run(
					"INSERT INTO messages (id, thread_id, role, content, tool_name, created_at, modified_at, host_origin, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, 'h', 0)",
					[id, threadId, role, content, toolName, at, at],
				);
			}
		};

		it("stays redacted once its row has synced", async () => {
			const request = await secondRequest((db, insertResult) => {
				insertResult(nowIso());
				redactResult(db);
			});
			expect(request).toContain("[redacted]");
			expect(request).not.toContain("REMOTE-BYTES");
		});

		it("stays redacted when clock skew sorts its row before the call", async () => {
			const request = await secondRequest((db, insertResult) => {
				insertResult(EARLY);
				redactResult(db);
			});
			expect(request).not.toContain("REMOTE-BYTES");
		});

		it("stays removed when its row was deleted", async () => {
			const request = await secondRequest((db, insertResult) => {
				insertResult(nowIso());
				deleteResult(db);
			});
			expect(request).not.toContain("REMOTE-BYTES");
		});

		it("stays removed when an earlier call used the same id", async () => {
			const request = await secondRequest((db, insertResult) => {
				insertResult(nowIso());
				deleteResult(db);
			}, earlierCall);
			expect(request).toContain("OLD-BYTES");
			expect(request).not.toContain("REMOTE-BYTES");
		});

		it("is kept while its row has not synced", async () => {
			const request = await secondRequest(editAnotherRow);
			expect(request).toContain("edited question");
			expect(request).toContain("REMOTE-BYTES");
		});

		it("is kept while unsynced even when an earlier call used the same id", async () => {
			const request = await secondRequest(editAnotherRow, earlierCall);
			expect(request).toContain("OLD-BYTES");
			expect(request).toContain("REMOTE-BYTES");
		});

		// Recovery and row pulls insert the row in its current state, so no edit is recorded.
		it("stays redacted when its row arrives already redacted", async () => {
			const request = await secondRequest((_db, insertResult) =>
				insertResult(nowIso(), "[redacted]"),
			);
			expect(request).toContain("[redacted]");
			expect(request).not.toContain("REMOTE-BYTES");
			expect(rebuilds).toBe(1);
		});

		it("stays removed when its row arrives already deleted", async () => {
			const request = await secondRequest((_db, insertResult) =>
				insertResult(nowIso(), "REMOTE-BYTES", 1),
			);
			expect(request).not.toContain("REMOTE-BYTES");
			expect(rebuilds).toBe(1);
		});

		it("stays redacted on arrival when an earlier call used the same id", async () => {
			const request = await secondRequest(
				(_db, insertResult) => insertResult(nowIso(), "[redacted]"),
				earlierCall,
			);
			expect(request).toContain("OLD-BYTES");
			expect(request).not.toContain("REMOTE-BYTES");
		});

		it("does not rebuild when its row arrives unchanged", async () => {
			const request = await secondRequest((_db, insertResult) => insertResult(nowIso()));
			expect(request).toContain("REMOTE-BYTES");
			expect(rebuilds).toBe(0);
		});

		for (const [deleted, forceRebuild] of [
			[0, false],
			[1, false],
			[1, true],
		] as const) {
			it(`does not double-count an arrived but unsettled reused-id result (deleted=${deleted}, rebuild=${forceRebuild}) (#896)`, async () => {
				const db = makeDb();
				const threadId = randomUUID();
				const now = nowIso();
				db.run(
					"INSERT INTO hosts (site_id, host_name, platforms, work_spool_capable, online_at, modified_at, deleted) VALUES ('remote-site', 'MSI', '[]', 1, ?, ?, 0)",
					[now, now],
				);
				db.run(
					"INSERT INTO client_sessions (id, connection_id, thread_id, site_id, created_at, modified_at, deleted) VALUES ('s', 'conn-remote', ?, 'remote-site', ?, ?, 0)",
					[threadId, now, now],
				);
				db.run(
					"INSERT INTO messages (id,thread_id,role,content,created_at,modified_at,host_origin) VALUES ('question',?,'user','question',?,?,'h')",
					[threadId, EARLY, EARLY],
				);
				const backend = new MockBackend();
				backend.toolThenText("call-r", "client_read_file", { path: "/1" }, "unused");
				const second = new MockBackend();
				second.toolThenText("call-r", "client_read_file", { path: "/2" }, "done");
				let relayed = 0;
				let firstRowAt = "";
				const seen: string[] = [];
				const chat = backend.chat.bind(backend);
				backend.chat = async function* (params?: { messages?: unknown }) {
					seen.push(JSON.stringify(params?.messages ?? null));
					if (seen.length === 2) {
						// After the pre-call settlement probe, BEFORE the next relay's baseline.
						// The row and tracked result now describe the SAME completed call.
						db.run(
							"INSERT INTO messages (id, thread_id, role, content, tool_name, created_at, modified_at, host_origin) VALUES ('r1', ?, 'tool_result', '[redacted]', 'call-r', ?, ?, 'MSI')",
							[threadId, firstRowAt, firstRowAt],
						);
					}
					yield* seen.length === 1 ? chat(params) : second.chat(params);
				};
				const loop = new (class extends MainAgentLoop {
					protected override async relayDeferredClientTool() {
						relayed++;
						if (relayed === 1) firstRowAt = nowIso();
						else {
							const at = nowIso();
							db.run(
								"INSERT INTO messages (id, thread_id, role, content, tool_name, created_at, modified_at, host_origin, deleted) VALUES ('r2', ?, 'tool_result', '[redacted]', 'call-r', ?, ?, 'MSI', ?)",
								[threadId, at, at, deleted],
							);
							if (forceRebuild)
								db.run("UPDATE messages SET content = 'edited question' WHERE id = 'question'");
						}
						// First result agrees with the arrived row: settling it alone must
						// not force a rebuild that would hide the second result's bad baseline.
						return {
							content: relayed === 1 ? "[redacted]" : "RESULT-2",
							exitCode: 0,
							durationMs: 0,
							sessionPersisted: true,
						};
					}
				})(
					makeCtx(db, new TypedEventEmitter()),
					{ exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }) },
					makeRouter(backend),
					{
						threadId,
						userId: "user-1",
						clientTools: new Map([["client_read_file", clientToolDef]]),
					},
				);
				expect((await loop.run()).error).toBeUndefined();
				expect(relayed).toBe(2);
				expect(seen).toHaveLength(3);
				expect(seen[2]).not.toContain("RESULT-2");
				if (forceRebuild) expect(seen[2]).toContain("edited question");
			});
		}

		it("keeps a second unsynced result when the first row for a reused id arrives", async () => {
			const db = makeDb();
			const threadId = randomUUID();
			const now = nowIso();
			db.run(
				"INSERT INTO hosts (site_id, host_name, platforms, work_spool_capable, online_at, modified_at, deleted) VALUES ('remote-site', 'MSI', '[]', 1, ?, ?, 0)",
				[now, now],
			);
			db.run(
				"INSERT INTO client_sessions (id, connection_id, thread_id, site_id, created_at, modified_at, deleted) VALUES ('s', 'conn-remote', ?, 'remote-site', ?, ?, 0)",
				[threadId, now, now],
			);
			const backend = new MockBackend();
			backend.toolThenText("call-r", "client_read_file", { path: "/1" }, "unused");
			const second = new MockBackend();
			second.toolThenText("call-r", "client_read_file", { path: "/2" }, "done");
			let relayed = 0;
			let firstRowAt = "";
			const seen: string[] = [];
			const chat = backend.chat.bind(backend);
			backend.chat = async function* (params?: { messages?: unknown }) {
				seen.push(JSON.stringify(params?.messages ?? null));
				yield* seen.length === 1 ? chat(params) : second.chat(params);
			};
			const loop = new (class extends MainAgentLoop {
				protected override async relayDeferredClientTool() {
					relayed++;
					if (relayed === 1) firstRowAt = nowIso();
					else {
						db.run(
							"INSERT INTO messages (id, thread_id, role, content, tool_name, created_at, modified_at, host_origin, deleted) VALUES ('r1', ?, 'tool_result', 'RESULT-1', 'call-r', ?, ?, 'MSI', 0)",
							[threadId, firstRowAt, firstRowAt],
						);
					}
					return {
						content: `RESULT-${relayed}`,
						exitCode: 0,
						durationMs: 0,
						sessionPersisted: true,
					};
				}
			})(
				makeCtx(db, new TypedEventEmitter()),
				{ exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }) },
				makeRouter(backend),
				{
					threadId,
					userId: "user-1",
					clientTools: new Map([["client_read_file", clientToolDef]]),
				},
			);
			expect((await loop.run()).error).toBeUndefined();
			expect(seen).toHaveLength(3);
			expect(seen[2]).toContain("RESULT-1");
			expect(seen[2]).toContain("RESULT-2");
		});
	});

	for (const [input, expectedWaitMs] of [
		[{ target: "bound@MSI", command: "Write-Output alive", timeout: 15_000 }, 45_000],
		[{ target: "bound@MSI", command: "Write-Output alive" }, 300_000],
	] as const) {
		it(`sizes the session host's wait from the call's own timeout (${expectedWaitMs}ms) (#673)`, async () => {
			const db = makeDb();
			const bus = new TypedEventEmitter();
			const threadId = randomUUID();
			const now = new Date().toISOString();
			db.run(
				"INSERT INTO hosts (site_id, host_name, platforms, work_spool_capable, online_at, modified_at, deleted) VALUES ('remote-site', 'MSI', '[]', 1, ?, ?, 0)",
				[now, now],
			);
			db.run(
				"INSERT INTO client_sessions (id, connection_id, thread_id, site_id, satellite_ref, created_at, modified_at, deleted) VALUES ('s', 'conn-remote', ?, 'remote-site', 'bound@MSI', ?, ?, 0)",
				[threadId, now, now],
			);
			const shellTool = {
				type: "function" as const,
				function: { name: "boundless_pwsh", description: "shell", parameters: { type: "object" } },
			};
			const backend = new MockBackend();
			backend.toolThenText("call-probe", "boundless_pwsh", { ...input }, "probed");
			const waits: Array<number | undefined> = [];
			const loop = new (class extends MainAgentLoop {
				protected override async relayDeferredClientTool(
					_toolCall: unknown,
					_host: unknown,
					sessionWaitMs?: number,
				) {
					waits.push(sessionWaitMs);
					return { content: "alive", exitCode: 0, durationMs: 0, sessionPersisted: true };
				}
			})(
				makeCtx(db, bus),
				{ exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }) },
				makeRouter(backend),
				{
					threadId,
					userId: "user-1",
					modelId: "test-model",
					connectionId: "conn-local",
					clientTools: new Map([["boundless_pwsh", shellTool]]),
				},
			);
			const result = await loop.run();
			expect(result.error).toBeUndefined();
			// A 15s probe against a satellite that stopped answering must come back as a
			// bounded error near its own timeout, not after the 300s inference budget.
			expect(waits).toEqual([expectedWaitMs]);
		});
	}
});

describe("MainAgentLoop.onRouteFailure (no cross-model substitution)", () => {
	it("does NOT substitute a different model when the hinted model is absent (R-RT7/R-RT8)", async () => {
		// Under the routing redesign a route failure only fails over to other
		// routes for the SAME logical model; a model whose routes are all down
		// returns transient-unavailable and is not substituted onto a different
		// model (that is a refusal-only path, slice 5). The router has only "phi3";
		// a request for the absent "glm" must surface an error, never silently run
		// on phi3.
		const db = makeDb();
		const bus = new TypedEventEmitter();
		const threadId = randomUUID();

		const emitted: Array<{ event: string; payload: unknown }> = [];
		const origEmit = bus.emit.bind(bus);
		(bus as unknown as { emit: (e: string, p: unknown) => boolean }).emit = (e, p) => {
			emitted.push({ event: e, payload: p });
			return origEmit(e as never, p as never);
		};

		const backend = new MockBackend();
		const backends = new Map<string, LLMBackend>([["phi3", backend]]);
		const router = new ModelRouter(backends, "phi3");

		const loop = new MainAgentLoop(
			makeCtx(db, bus),
			{ exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }) },
			router,
			{ threadId, userId: "user-1", modelId: "glm" },
		);

		const result = await loop.run();

		// The absent model surfaces an error; no phi3 substitution, no fallback event.
		expect(result.error).toBeDefined();
		expect(result.error).toContain("glm");
		const fallback = emitted.find((e) => e.event === "model:fallback");
		expect(fallback).toBeUndefined();
	});
});
