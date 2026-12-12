import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { AuxAgentLoop, RelayProcessor } from "@bound/agent";
import {
	applyMetricsSchema,
	applySchema,
	enqueueClientToolCall,
	getClientToolCallStatus,
	insertRow,
} from "@bound/core";
import type { ChatParams, LLMBackend } from "@bound/llm";
import { ModelRouter } from "@bound/llm";
import { TypedEventEmitter } from "@bound/shared";
import { createWebSocketHandler } from "../websocket";

// Per-session admission for inherited client tool calls (#315), driven through
// the real WS handler on Bun.serve with a real WebSocket client. Aux threads
// share their parent's session; the cap bounds how many of their calls the
// client runs at once, and the parent's own calls bypass it.

const SITE_ID = "session-host";
const USER_ID = "test-user";
const PARENT = "parent-thread";
const TOOL = "boundless_bash";

type Frame = Record<string, unknown>;

class TestClient {
	readonly frames: Frame[] = [];
	private constructor(readonly ws: WebSocket) {}

	static async connect(url: string): Promise<TestClient> {
		const ws = new WebSocket(url);
		const client = new TestClient(ws);
		ws.addEventListener("message", (ev) => {
			try {
				client.frames.push(JSON.parse(String(ev.data)) as Frame);
			} catch {
				// not part of this protocol
			}
		});
		await new Promise<void>((resolve, reject) => {
			ws.addEventListener("open", () => resolve(), { once: true });
			ws.addEventListener("error", () => reject(new Error("ws error")), { once: true });
		});
		return client;
	}

	send(frame: Frame): void {
		this.ws.send(JSON.stringify(frame));
	}

	toolCalls(): string[] {
		return this.frames.filter((f) => f.type === "tool:call").map((f) => String(f.call_id));
	}

	toolCancels(): string[] {
		return this.frames.filter((f) => f.type === "tool:cancel").map((f) => String(f.call_id));
	}

	close(): void {
		try {
			this.ws.close();
		} catch {
			// already closing
		}
	}
}

async function until(predicate: () => boolean, description: string, timeoutMs = 3000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await Bun.sleep(5);
	}
	throw new Error(`timed out waiting for ${description}`);
}

function seedThread(db: Database, id: string, parentThreadId: string | null): void {
	const now = new Date().toISOString();
	insertRow(
		db,
		"threads",
		{
			id,
			user_id: USER_ID,
			interface: "web",
			host_origin: "localhost:3000",
			color: 0,
			title: "t",
			summary: null,
			summary_through: null,
			summary_model_id: null,
			extracted_through: null,
			created_at: now,
			last_message_at: now,
			modified_at: now,
			model_hint: null,
			parent_thread_id: parentThreadId,
			deleted: 0,
		},
		SITE_ID,
	);
}

function seedUser(db: Database): void {
	const now = new Date().toISOString();
	insertRow(
		db,
		"users",
		{
			id: USER_ID,
			display_name: "Tester",
			first_seen_at: now,
			modified_at: now,
			deleted: 0,
			platform_ids: null,
		},
		SITE_ID,
	);
}

function startServer(cap: number) {
	const db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	seedUser(db);
	const eventBus = new TypedEventEmitter();
	const handler = createWebSocketHandler({
		eventBus,
		db,
		siteId: SITE_ID,
		defaultUserId: USER_ID,
		hostOrigin: "localhost:3000",
		maxInflightClientToolsPerSession: cap,
	});
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch(req, srv) {
			if (srv.upgrade(req)) return undefined;
			return new Response("no upgrade", { status: 400 });
		},
		websocket: {
			open: (ws) => handler.open(ws),
			message: (ws, message) => handler.message(ws, message),
			close: (ws) => handler.close(ws),
		},
	});
	return {
		url: `ws://127.0.0.1:${server.port}`,
		db,
		eventBus,
		handler,
		stop() {
			handler.cleanup();
			server.stop(true);
			db.close();
		},
	};
}

type Server = ReturnType<typeof startServer>;

const stops: Array<() => void> = [];
afterEach(() => {
	for (const stop of stops.splice(0).reverse()) stop();
});

async function setup(cap: number, auxCount: number): Promise<{ srv: Server; client: TestClient }> {
	const srv = startServer(cap);
	stops.push(() => srv.stop());
	seedThread(srv.db, PARENT, null);
	for (let i = 1; i <= auxCount; i++) seedThread(srv.db, `aux-${i}`, PARENT);
	const client = await TestClient.connect(srv.url);
	stops.push(() => client.close());
	client.send({
		type: "session:configure",
		tools: [
			{
				type: "function",
				function: { name: TOOL, description: "d", parameters: { type: "object" } },
			},
		],
	});
	client.send({ type: "thread:subscribe", thread_id: PARENT });
	await Bun.sleep(20);
	return { srv, client };
}

/** What an aux (or parent) loop does to hand a client tool to the WS layer. */
function createCall(srv: Server, threadId: string, callId: string): string {
	const entryId = enqueueClientToolCall(
		srv.db,
		threadId,
		{ call_id: callId, tool_name: TOOL, arguments: {} },
		"",
	);
	srv.eventBus.emit("client_tool_call:created", {
		threadId,
		callId,
		entryId,
		toolName: TOOL,
		arguments: {},
	});
	return entryId;
}

function toolResults(
	db: Database,
	threadId: string,
): Array<{ content: string; tool_name: string }> {
	return db
		.query("SELECT content, tool_name FROM messages WHERE thread_id = ? AND role = 'tool_result'")
		.all(threadId) as Array<{ content: string; tool_name: string }>;
}

class ProbeAuxLoop extends AuxAgentLoop {
	abortNow(): void {
		this.aborted = true;
	}
	runDeferred(call: { id: string; name: string; input: Record<string, unknown> }) {
		const frame = { messages: [] } as never;
		const batch = {
			results: [],
			deferred: [{ toolCall: call }],
		} as never;
		return this.afterToolPersistence({} as never, frame, batch);
	}
}

const logger = { debug() {}, info() {}, warn() {}, error() {} };

describe("per-session client tool admission (#315)", () => {
	it("sends at most the cap, admits one more per completion in FIFO order, and writes one result each", async () => {
		const { srv, client } = await setup(2, 5);
		for (let i = 1; i <= 5; i++) createCall(srv, `aux-${i}`, `c${i}`);

		await until(() => client.toolCalls().length >= 2, "two tool:call frames");
		await Bun.sleep(40);
		expect(client.toolCalls()).toEqual(["c1", "c2"]);

		client.send({ type: "tool:result", call_id: "c1", thread_id: "aux-1", content: "one" });
		await until(() => client.toolCalls().length >= 3, "third tool:call");
		await Bun.sleep(40);
		expect(client.toolCalls()).toEqual(["c1", "c2", "c3"]);

		const remaining: Array<[string, string]> = [
			["c2", "aux-2"],
			["c3", "aux-3"],
			["c4", "aux-4"],
			["c5", "aux-5"],
		];
		for (const [callId, threadId] of remaining) {
			await until(() => client.toolCalls().includes(callId), `${callId} dispatched`);
			client.send({ type: "tool:result", call_id: callId, thread_id: threadId, content: callId });
		}
		await until(() => toolResults(srv.db, "aux-5").length === 1, "last result persisted");

		expect(client.toolCalls()).toEqual(["c1", "c2", "c3", "c4", "c5"]);
		for (let i = 1; i <= 5; i++) {
			expect(toolResults(srv.db, `aux-${i}`)).toHaveLength(1);
		}
	});

	it("sends the parent thread's own call immediately while the cap is full", async () => {
		const { srv, client } = await setup(2, 3);
		createCall(srv, "aux-1", "c1");
		createCall(srv, "aux-2", "c2");
		const queued = createCall(srv, "aux-3", "c3");
		createCall(srv, PARENT, "parent-call");

		await until(() => client.toolCalls().includes("parent-call"), "parent tool:call");
		await Bun.sleep(40);
		expect(client.toolCalls()).toEqual(["c1", "c2", "parent-call"]);
		expect(getClientToolCallStatus(srv.db, queued)).toBe("pending");
	});

	it("aborting an aux whose call is queued writes one aborted result, sends no frame for it, and frees the queue", async () => {
		const { srv, client } = await setup(1, 3);
		createCall(srv, "aux-1", "c1");
		await until(() => client.toolCalls().includes("c1"), "c1 dispatched");

		const connectionId = srv.handler.registry.getConnectionForTool("aux-2", TOOL);
		const loop = new ProbeAuxLoop(
			{ db: srv.db, siteId: SITE_ID, hostName: "host", logger, eventBus: srv.eventBus } as never,
			{} as never,
			{} as never,
			{ threadId: "aux-2", userId: USER_ID, connectionId },
		);
		// No hosts row: the daemon's satellite ref falls back to its site id (#547).
		const run = loop.runDeferred({
			id: "c2",
			name: TOOL,
			input: { target: `boundless@${SITE_ID}` },
		});
		createCall(srv, "aux-3", "c3");
		await Bun.sleep(40);
		expect(client.toolCalls()).toEqual(["c1"]);

		loop.abortNow();
		await run;

		const aborted = toolResults(srv.db, "aux-2");
		expect(aborted).toHaveLength(1);
		expect(aborted[0].content).toContain("aux loop was aborted");

		client.send({ type: "tool:result", call_id: "c1", thread_id: "aux-1", content: "done" });
		await until(() => client.toolCalls().includes("c3"), "c3 admitted");
		await Bun.sleep(40);
		expect(client.toolCalls()).toEqual(["c1", "c3"]);
		expect(client.toolCancels()).not.toContain("c2");
	});

	it("fails every queued call with one session-reset result when the connection closes", async () => {
		const { srv, client } = await setup(1, 3);
		createCall(srv, "aux-1", "c1");
		createCall(srv, "aux-2", "c2");
		createCall(srv, "aux-3", "c3");
		await until(() => client.toolCalls().includes("c1"), "c1 dispatched");
		await Bun.sleep(30);
		expect(client.toolCalls()).toEqual(["c1"]);

		client.close();
		await until(
			() => [1, 2, 3].every((i) => toolResults(srv.db, `aux-${i}`).length > 0),
			"session-reset results",
		);
		await Bun.sleep(30);
		for (let i = 1; i <= 3; i++) {
			const rows = toolResults(srv.db, `aux-${i}`);
			expect(rows).toHaveLength(1);
			expect(rows[0].content).toContain("session_reset");
		}
		expect(client.toolCancels()).toEqual([]);
	});

	it("queues a relayed aux call behind a local one under one cap without burning its timeout", async () => {
		const { srv, client } = await setup(1, 2);
		createCall(srv, "aux-1", "local-call");
		await until(() => client.toolCalls().includes("local-call"), "local call dispatched");

		const backend: LLMBackend = {
			async *chat(_params: ChatParams) {},
			capabilities: () => ({
				streaming: true,
				tool_use: true,
				system_prompt: true,
				prompt_caching: false,
				vision: false,
				max_context: 4096,
			}),
		} as unknown as LLMBackend;
		const processor = new RelayProcessor(
			srv.db,
			SITE_ID,
			new Map(),
			new ModelRouter(new Map([["mock", backend]]), "mock"),
			logger as never,
			srv.eventBus,
		);
		processor.setWsRegistry(srv.handler.registry);

		const now = new Date();
		srv.db
			.prepare(
				"INSERT OR IGNORE INTO hosts (site_id, host_name, online_at, modified_at, deleted, work_spool_capable) VALUES (?, ?, ?, ?, 0, 1)",
			)
			.run("producer", "producer-host", now.toISOString(), now.toISOString());
		srv.db.run(
			`INSERT INTO durable_work (id, target_site_id, source_site, kind, ref_id, idempotency_key, payload, expires_at, received_at, claim_state, attempt_count, created_at)
			 VALUES (?, ?, 'producer', 'client_tool', NULL, ?, ?, ?, ?, 'pending', 0, ?)`,
			[
				"relay-req",
				SITE_ID,
				"relay-req",
				JSON.stringify({
					thread_id: "aux-2",
					call_id: "relayed-call",
					tool_name: TOOL,
					args: {},
					timeout_ms: 200,
				}),
				new Date(now.getTime() + 60_000).toISOString(),
				now.toISOString(),
				now.toISOString(),
			],
		);
		const handle = processor.start(10);
		stops.push(() => handle.stop());

		const relayedEntry = () =>
			srv.db
				.query(
					"SELECT CASE WHEN claim_state = 'consumed' THEN CASE WHEN last_error = 'client_tool_call expired' THEN 'expired' ELSE 'acknowledged' END ELSE claim_state END AS status FROM durable_work WHERE json_extract(payload, '$.thread_id') = 'aux-2' AND kind = 'dispatch_message' AND json_extract(payload, '$.event_type') = 'client_tool_call'",
				)
				.get() as { status: string } | null;
		await until(() => relayedEntry() !== null, "relayed call enqueued");

		// Queued well past its 200ms execution budget: still pending, not timed out.
		await Bun.sleep(500);
		expect(relayedEntry()?.status).toBe("pending");
		expect(client.toolCalls()).toEqual(["local-call"]);

		client.send({ type: "tool:result", call_id: "local-call", thread_id: "aux-1", content: "x" });
		await until(() => client.toolCalls().includes("relayed-call"), "relayed call admitted");
		client.send({
			type: "tool:result",
			call_id: "relayed-call",
			thread_id: "aux-2",
			content: "ok",
		});

		const responses = () =>
			srv.db.query("SELECT kind FROM durable_work WHERE ref_id = 'relay-req'").all() as Array<{
				kind: string;
			}>;
		await until(() => responses().length > 0, "relay response");
		expect(responses().map((r) => r.kind)).toEqual(["client_result"]);
	});
});
