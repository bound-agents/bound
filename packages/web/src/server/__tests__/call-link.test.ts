import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { MainAgentLoop, RelayProcessor } from "@bound/agent";
import type { AppContext } from "@bound/core";
import {
	applyMetricsSchema,
	applySchema,
	expireClientToolCalls,
	insertDurableWork,
} from "@bound/core";
import type { LLMBackend, StreamChunk } from "@bound/llm";
import { ModelRouter } from "@bound/llm";
import { TypedEventEmitter } from "@bound/shared";
import type { ServerWebSocket } from "bun";
import { createWebSocketHandler } from "../websocket";

// Every result here is stored by production code: nothing writes `call_message` by hand (#1021).

const PRODUCER = "producer-site";
const SESSION = "session-site";
const THREAD = "thread-1021";
const CALL = "call_1";
const logger = { debug() {}, info() {}, warn() {}, error() {} };
const sandbox = { exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }) };

const tool = (name: string) => ({
	type: "function" as const,
	function: { name, description: "read", parameters: { type: "object", properties: {} } },
});
const TOOLS = [tool("client_read_file"), tool("boundless_read")];

type Seen = Array<{ role: string; content: unknown }>;

/** Calls `CALL` once per scripted input, then replies with text. */
class ReusingBackend implements LLMBackend {
	seen: Seen[] = [];
	private turn = 0;
	constructor(private readonly calls: Array<{ name: string; input: Record<string, unknown> }>) {}
	async *chat(params?: { messages?: unknown }): AsyncGenerator<StreamChunk> {
		this.seen.push(structuredClone(params?.messages ?? []) as Seen);
		const call = this.calls[this.turn++];
		if (call) {
			yield { type: "tool_use_start", id: CALL, name: call.name };
			yield { type: "tool_use_args", id: CALL, partial_json: JSON.stringify(call.input) };
			yield { type: "tool_use_end", id: CALL };
		} else yield { type: "text", content: "done" };
		yield {
			type: "done",
			usage: {
				input_tokens: 1,
				output_tokens: 1,
				cache_write_tokens: null,
				cache_read_tokens: null,
				estimated: false,
			},
		};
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

const read = (path: string) => ({ name: "client_read_file", input: { path } });

/** The calls and answers of one request, in order: `input-1`, `ANSWER-1`, ... */
const pairs = (messages: Seen) =>
	messages
		.filter((m) => m.role === "tool_call" || m.role === "tool_result")
		.map((m) => JSON.stringify(m.content).match(/input-\d|ANSWER-\d/)?.[0]);

let cleanups: Array<() => void> = [];
let producerDb: Database;

function makeDb(): Database {
	const db = new Database(":memory:");
	cleanups.push(() => db.close());
	applySchema(db);
	applyMetricsSchema(db);
	const now = new Date().toISOString();
	db.run(
		"INSERT INTO users (id, display_name, first_seen_at, modified_at, deleted) VALUES ('u', 'U', ?, ?, 0)",
		[now, now],
	);
	db.run(
		"INSERT INTO threads (id, user_id, interface, host_origin, color, title, created_at, modified_at, last_message_at, deleted) VALUES (?, 'u', 'web', 'h', 0, 't', ?, ?, ?, 0)",
		[THREAD, now, now, now],
	);
	for (const site of [PRODUCER, SESSION])
		db.run(
			"INSERT INTO hosts (site_id, host_name, platforms, work_spool_capable, online_at, modified_at, deleted) VALUES (?, ?, '[]', 1, ?, ?, 0)",
			[site, site, now, now],
		);
	return db;
}

beforeEach(() => {
	producerDb = makeDb();
});
afterEach(() => {
	for (const fn of cleanups.reverse()) fn();
	cleanups = [];
});

function connect(db: Database, siteId: string) {
	const bus = new TypedEventEmitter();
	const handler = createWebSocketHandler({ eventBus: bus, db, siteId, defaultUserId: "u" });
	cleanups.push(() => handler.cleanup());
	const frames: Array<Record<string, unknown>> = [];
	const ws = {
		readyState: 1,
		send: (text: string) => frames.push(JSON.parse(text)),
	} as unknown as ServerWebSocket<unknown>;
	const send = (frame: Record<string, unknown>) => handler.message(ws, JSON.stringify(frame));
	handler.open(ws);
	send({ type: "thread:subscribe", thread_id: THREAD });
	send({ type: "session:configure", tools: TOOLS });
	return {
		bus,
		handler,
		calls: () => frames.filter((frame) => frame.type === "tool:call"),
		answer: (frame: Record<string, unknown>, content: string) =>
			send({
				type: "tool:result",
				call_id: CALL,
				thread_id: THREAD,
				entry_id: frame.entry_id,
				content,
			}),
	};
}

const context = (db: Database, siteId: string, eventBus: TypedEventEmitter) =>
	({ db, siteId, eventBus, hostName: siteId, logger }) as unknown as AppContext;

function say(db: Database, id: string): void {
	const now = new Date().toISOString();
	db.run(
		"INSERT INTO messages (id, thread_id, role, content, created_at, modified_at, host_origin, deleted) VALUES (?, ?, 'user', ?, ?, ?, 'h', 0)",
		[id, THREAD, id, now, now],
	);
}

const callIds = (db: Database) =>
	(
		db.query("SELECT id FROM messages WHERE role = 'tool_call' ORDER BY rowid").all() as Array<{
			id: string;
		}>
	).map((row) => row.id);

/** The call each stored result names, keyed by its answer. */
const links = (db: Database) =>
	Object.fromEntries(
		(
			db
				.query("SELECT content, metadata FROM messages WHERE role = 'tool_result' ORDER BY rowid")
				.all() as Array<{ content: string; metadata: string | null }>
		).map((row) => [
			row.content.match(/ANSWER-\d/)?.[0] ?? "error",
			JSON.parse(row.metadata ?? "{}").call_message,
		]),
	);

describe("production code names the call of a stored result (#1021)", () => {
	function localLoop() {
		const session = connect(producerDb, PRODUCER);
		/** One run with its own script; returns its first request. */
		const run = async (...calls: ConstructorParameters<typeof ReusingBackend>[0]) => {
			const backend = new ReusingBackend(calls);
			const loop = new MainAgentLoop(
				context(producerDb, PRODUCER, session.bus),
				sandbox,
				new ModelRouter(new Map([["m", backend]]), "m"),
				{
					threadId: THREAD,
					userId: "u",
					connectionId: session.handler.registry.getConnectionForTool(THREAD, "client_read_file"),
					clientTools: new Map(TOOLS.map((t) => [t.function.name, t])),
				},
			);
			expect((await loop.run()).error).toBeUndefined();
			return backend.seen[0];
		};
		return { session, run };
	}

	it("keeps the answers of two client calls with one ID apart, last call answered first", async () => {
		const { session, run } = localLoop();
		say(producerDb, "first");
		await run(read("input-1"));
		say(producerDb, "second");
		await run(read("input-2"));
		const [first, second] = session.calls();
		session.answer(second, "ANSWER-2");
		session.answer(first, "ANSWER-1");

		const [a, b] = callIds(producerDb);
		expect(links(producerDb)).toEqual({ "ANSWER-1": a, "ANSWER-2": b });
		expect(pairs(await run())).toEqual(["input-1", "ANSWER-1", "input-2", "ANSWER-2"]);
	});

	it("names the call of a result that the loop itself stores", async () => {
		const { run } = localLoop();
		say(producerDb, "first");
		await run({ name: "boundless_read", input: { target: "gone@nowhere" } });
		expect(links(producerDb)).toEqual({ error: callIds(producerDb)[0] });
	});

	it("names the call that a cancelled client call answers", async () => {
		const { session, run } = localLoop();
		say(producerDb, "first");
		await run(read("input-1"));
		const expired = expireClientToolCalls(producerDb, -60_000);
		session.handler.emitToolCancel(expired, THREAD, "dispatch_expired");
		expect(links(producerDb)).toEqual({ error: callIds(producerDb)[0] });
	});

	it("relays two calls with one ID as two requests, and each stored answer names its call", async () => {
		const sessionDb = makeDb();
		const now = new Date().toISOString();
		producerDb.run(
			"INSERT INTO client_sessions (id, connection_id, thread_id, site_id, created_at, modified_at, deleted) VALUES ('s', 'c', ?, ?, ?, ?, 0)",
			[THREAD, SESSION, now, now],
		);
		const session = connect(sessionDb, SESSION);
		const processor = new RelayProcessor(
			sessionDb,
			SESSION,
			new Map(),
			{} as never,
			logger as never,
			session.bus,
		);
		processor.setWsRegistry(session.handler.registry);
		const bus = new TypedEventEmitter();
		const moved = new Set<string>();
		/** Carry new rows of one kind to the other host. */
		const carry = (from: Database, to: Database, kind: string, target: string) => {
			const rows = (
				from.query("SELECT * FROM durable_work WHERE kind = ?").all(kind) as Array<
					Record<string, string | null>
				>
			).filter((row) => !moved.has(String(row.id)));
			for (const row of rows) {
				moved.add(String(row.id));
				insertDurableWork(to, {
					id: String(row.id),
					target_site_id: target,
					kind,
					payload: String(row.payload),
					idempotency_key: String(row.idempotency_key),
					expires_at: row.expires_at,
					ref_id: row.ref_id,
					source_site: row.source_site,
				});
			}
			return rows;
		};
		let round = 0;
		/** Runs the call on the session host while the producer waits for it. */
		const runOnSessionHost = async () => {
			const [request] = carry(producerDb, sessionDb, "client_tool", SESSION);
			if (!request) throw new Error("the request was dropped as a repeat");
			await (
				processor as unknown as { handleClientTool(entry: unknown): Promise<unknown> }
			).handleClientTool({
				id: request.id,
				source_site_id: PRODUCER,
				kind: "client_tool",
				payload: request.payload,
			});
			session.answer(session.calls()[round++], `ANSWER-${round}`);
			let responses: unknown[] = [];
			for (let i = 0; i < 50 && responses.length === 0; i++) {
				await new Promise((resolve) => setImmediate(resolve));
				responses = carry(sessionDb, producerDb, "client_result", PRODUCER);
			}
			bus.emit("relay:inbox", { ref_id: String(request.id), kind: "client_result" } as never);
		};
		const loop = new (class extends MainAgentLoop {
			protected override async relayDeferredClientTool(
				...args: Parameters<MainAgentLoop["relayDeferredClientTool"]>
			) {
				const result = super.relayDeferredClientTool(...args);
				await runOnSessionHost();
				return result;
			}
		})(
			context(producerDb, PRODUCER, bus),
			sandbox,
			new ModelRouter(
				new Map([["m", new ReusingBackend([read("input-1"), read("input-2")])]]),
				"m",
			),
			{
				threadId: THREAD,
				userId: "u",
				clientTools: new Map(TOOLS.map((t) => [t.function.name, t])),
			},
		);
		say(producerDb, "first");
		expect((await loop.run()).error).toBeUndefined();

		const [a, b] = callIds(producerDb);
		expect(links(sessionDb)).toEqual({ "ANSWER-1": a, "ANSWER-2": b });
		const keys = producerDb
			.query(
				"SELECT idempotency_key AS k FROM durable_work WHERE kind = 'client_tool' ORDER BY rowid",
			)
			.all();
		expect(keys).toEqual([a, b].map((id) => ({ k: `client-tool:${THREAD}:${id}:${CALL}` })));
	});
});
