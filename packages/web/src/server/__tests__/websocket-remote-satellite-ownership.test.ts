import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { MainAgentLoop, RelayProcessor } from "@bound/agent";
import type { AppContext } from "@bound/core";
import {
	applyMetricsSchema,
	applySchema,
	claimPending,
	enqueueClientToolCall,
	expireClientToolCalls,
	hasPendingClientToolCalls,
	insertDurableWork,
} from "@bound/core";
import type { LLMBackend, StreamChunk } from "@bound/llm";
import { ModelRouter } from "@bound/llm";
import { TypedEventEmitter } from "@bound/shared";
import type { ServerWebSocket } from "bun";
import { createWebSocketHandler } from "../websocket";

// #783: the loop runs on the producer (host A) while the satellite and its WS
// session live on host B. Client results that land on B belong to A's relay
// awaiters. B must never start its own loop for them.

const PRODUCER = "producer-site";
const SESSION = "session-site";
const THREAD = "thread-783";

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const usage = {
	input_tokens: 1,
	output_tokens: 1,
	cache_write_tokens: null,
	cache_read_tokens: null,
	estimated: false,
};

function makeDb(): Database {
	const db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	return db;
}

function seedHost(db: Database, siteId: string, hostName: string): void {
	const now = new Date().toISOString();
	db.run(
		"INSERT INTO hosts (site_id, host_name, platforms, work_spool_capable, online_at, modified_at, deleted) VALUES (?, ?, '[]', 1, ?, ?, 0)",
		[siteId, hostName, now, now],
	);
}

class MockWebSocket {
	readyState = 1;
	messages: Array<Record<string, unknown>> = [];
	send(message: string) {
		this.messages.push(JSON.parse(message));
	}
}

const READ_TOOL = {
	type: "function" as const,
	function: {
		name: "boundless_read",
		description: "read",
		parameters: { type: "object", properties: { target: { type: "string" } } },
	},
};

/** Round 1: two parallel reads. Round 2: one read. Then a final reply. */
class TwoRoundBackend implements LLMBackend {
	seen: string[] = [];
	private turn = 0;
	async *chat(params?: { messages?: unknown }): AsyncGenerator<StreamChunk> {
		this.seen.push(JSON.stringify(params?.messages ?? null));
		const round = this.turn++;
		const calls = round === 0 ? ["call-a", "call-b"] : round === 1 ? ["call-c"] : [];
		for (const id of calls) {
			yield { type: "tool_use_start", id, name: "boundless_read" };
			yield {
				type: "tool_use_args",
				id,
				partial_json: JSON.stringify({ target: "bound@MSI", file_path: id }),
			};
			yield { type: "tool_use_end", id };
		}
		if (calls.length === 0) yield { type: "text", content: "FINAL-REPLY" };
		yield { type: "done", usage };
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

function pump(from: Database, to: Database, target: string): void {
	const rows = from
		.query("SELECT * FROM durable_work WHERE target_site_id = ? AND claim_state = 'pending'")
		.all(target) as Array<Record<string, string | null>>;
	for (const row of rows) {
		insertDurableWork(to, {
			id: String(row.id),
			target_site_id: target,
			kind: String(row.kind),
			payload: String(row.payload),
			idempotency_key: String(row.idempotency_key),
			expires_at: row.expires_at,
			ref_id: row.ref_id,
			source_site: row.source_site,
			received_at: new Date().toISOString(),
			stream_id: row.stream_id,
			trace_context: row.trace_context,
		});
		from.run("DELETE FROM durable_work WHERE id = ?", [row.id]);
	}
}

function toolResultWakes(db: Database): number {
	return (
		db
			.query(
				"SELECT COUNT(*) AS n FROM durable_work WHERE kind = 'dispatch_message' AND json_extract(payload, '$.event_type') = 'tool_result'",
			)
			.get() as { n: number }
	).n;
}

/**
 * The daemon's message:created dispatch decision (server.ts): a tool_result
 * with no outstanding client call drives `handleThread`, whose executor run
 * claims pending dispatch rows and starts a loop when it claims any. Record
 * every claim that would have started a loop on this host.
 */
function watchLoopStarts(bus: TypedEventEmitter, db: Database): string[][] {
	const starts: string[][] = [];
	bus.on("message:created", ({ message, thread_id }) => {
		if (message.role !== "tool_result") return;
		if (hasPendingClientToolCalls(db, thread_id)) return;
		queueMicrotask(() => {
			const claimed = claimPending(db, thread_id, SESSION);
			if (claimed.length > 0) starts.push(claimed.map((c) => c.event_type));
		});
	});
	return starts;
}

const cleanups: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanups.splice(0).reverse()) fn();
});

function startSessionHost(sessionDb: Database) {
	const bus = new TypedEventEmitter();
	const handler = createWebSocketHandler({
		eventBus: bus,
		db: sessionDb,
		siteId: SESSION,
		defaultUserId: "u",
	});
	cleanups.push(() => handler.cleanup());
	const ws = new MockWebSocket();
	const sws = ws as unknown as ServerWebSocket<unknown>;
	handler.open(sws);
	handler.message(sws, JSON.stringify({ type: "thread:subscribe", thread_id: THREAD }));
	handler.message(
		sws,
		JSON.stringify({
			type: "session:configure",
			tools: [READ_TOOL],
			satellite: { name: "bound", cwd: "/src/bound", os: "win32" },
		}),
	);
	const loopStarts = watchLoopStarts(bus, sessionDb);
	return { bus, handler, ws, sws, loopStarts };
}

describe("remote satellite results never start a loop on the session host (#783)", () => {
	it("only the producer's live loop advances through staggered parallel results and a second round", async () => {
		const producerDb = makeDb();
		const sessionDb = makeDb();
		cleanups.push(
			() => producerDb.close(),
			() => sessionDb.close(),
		);
		for (const db of [producerDb, sessionDb]) {
			seedHost(db, PRODUCER, "laptop");
			seedHost(db, SESSION, "MSI");
		}
		const now = new Date().toISOString();
		producerDb.run(
			"INSERT INTO users (id, display_name, platform_ids, first_seen_at, modified_at, deleted) VALUES ('u', 'U', NULL, ?, ?, 0)",
			[now, now],
		);
		producerDb.run(
			"INSERT INTO client_sessions (id, connection_id, thread_id, site_id, satellite_ref, created_at, modified_at, deleted) VALUES ('s', 'conn-msi', ?, ?, 'bound@MSI', ?, ?, 0)",
			[THREAD, SESSION, now, now],
		);

		const session = startSessionHost(sessionDb);
		// The session host serves no inference here: any loop it built would fail loudly.
		const sessionLoops: unknown[] = [];
		const processor = new RelayProcessor(
			sessionDb,
			SESSION,
			new Map(),
			new ModelRouter(new Map([["m", new TwoRoundBackend()]]), "m"),
			logger as never,
			session.bus,
			null,
			undefined,
			new Map(),
			(config) => {
				sessionLoops.push(config);
				throw new Error("the session host must not run a loop for this thread");
			},
		);
		processor.setWsRegistry(session.handler.registry);
		const handle = processor.start(10);
		cleanups.push(() => handle.stop());

		// Mocked side effect: the satellite runs each call; count executions per call.
		const executions = new Map<string, number>();
		const answer = (callId: string) =>
			session.handler.message(
				session.sws,
				JSON.stringify({
					type: "tool:result",
					call_id: callId,
					thread_id: THREAD,
					content: `BYTES-${callId}`,
				}),
			);
		let stagger = 0;
		const pumpTimer = setInterval(() => {
			pump(producerDb, sessionDb, SESSION);
			pump(sessionDb, producerDb, PRODUCER);
			for (const frame of session.ws.messages) {
				const callId = String(frame.call_id);
				if (frame.type !== "tool:call" || executions.has(callId)) continue;
				executions.set(callId, (executions.get(callId) ?? 0) + 1);
				// Stagger parallel results: each lands well after the previous one.
				const delay = stagger++ * 120;
				setTimeout(() => answer(callId), delay);
			}
		}, 10);
		cleanups.push(() => clearInterval(pumpTimer));

		const backend = new TwoRoundBackend();
		const ctx = {
			db: producerDb,
			eventBus: new TypedEventEmitter(),
			siteId: PRODUCER,
			hostName: "laptop",
			logger,
		} as unknown as AppContext;
		const loop = new MainAgentLoop(
			ctx,
			{ exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }) },
			new ModelRouter(new Map([["test-model", backend]]), "test-model"),
			{
				threadId: THREAD,
				userId: "u",
				modelId: "test-model",
				connectionId: "conn-local",
				clientTools: new Map([["boundless_read", READ_TOOL]]),
			},
		);
		const result = await loop.run();
		await new Promise((r) => setTimeout(r, 300));

		expect(result.error).toBeUndefined();
		// The producer advanced through both rounds with every result.
		expect(backend.seen).toHaveLength(3);
		for (const id of ["call-a", "call-b", "call-c"])
			expect(backend.seen[2]).toContain(`BYTES-${id}`);
		// Each side effect ran exactly once.
		expect(Object.fromEntries(executions)).toEqual({ "call-a": 1, "call-b": 1, "call-c": 1 });
		// Exactly one final reply cluster-wide, persisted by the producer.
		const finals = (db: Database) =>
			(
				db
					.query(
						"SELECT COUNT(*) AS n FROM messages WHERE thread_id = ? AND role = 'assistant' AND content LIKE '%FINAL-REPLY%' AND deleted = 0",
					)
					.get(THREAD) as { n: number }
			).n;
		expect(finals(producerDb)).toBe(1);
		expect(finals(sessionDb)).toBe(0);
		// No loop started on the session host, and it never queued a local wake.
		expect(session.loopStarts).toEqual([]);
		expect(sessionLoops).toHaveLength(0);
		expect(toolResultWakes(sessionDb)).toBe(0);
	}, 30_000);

	it("a relayed call reaped on the session host synthesizes its error without a local wake", () => {
		const sessionDb = makeDb();
		cleanups.push(() => sessionDb.close());
		seedHost(sessionDb, SESSION, "MSI");
		const session = startSessionHost(sessionDb);
		const entryId = enqueueClientToolCall(
			sessionDb,
			THREAD,
			{ call_id: "call-r", tool_name: "boundless_read", arguments: {} },
			"conn-x",
			{ relayOwned: true },
		);
		session.handler.emitToolCancel(
			[
				{
					message_id: entryId,
					claimed_by: "conn-x",
					event_payload: JSON.stringify({ call_id: "call-r" }),
					relay_owned: true,
				},
			],
			THREAD,
			"session_reset",
		);
		const rows = sessionDb
			.query("SELECT COUNT(*) AS n FROM messages WHERE thread_id = ? AND role = 'tool_result'")
			.get(THREAD) as { n: number };
		expect(rows.n).toBe(1);
		expect(toolResultWakes(sessionDb)).toBe(0);
	});

	it("a session-local call still wakes this host's loop: the host owning the loop continues", async () => {
		const sessionDb = makeDb();
		cleanups.push(() => sessionDb.close());
		seedHost(sessionDb, SESSION, "MSI");
		const session = startSessionHost(sessionDb);
		// The loop ran here and handed off (stopped awaiting): it owns continuation.
		const entryId = enqueueClientToolCall(
			sessionDb,
			THREAD,
			{ call_id: "call-l", tool_name: "boundless_read", arguments: {} },
			"unassigned",
		);
		session.bus.emit("client_tool_call:created", {
			threadId: THREAD,
			callId: "call-l",
			entryId,
			toolName: "boundless_read",
			arguments: {},
		});
		expect(session.ws.messages).toContainEqual(
			expect.objectContaining({ type: "tool:call", call_id: "call-l" }),
		);
		session.handler.message(
			session.sws,
			JSON.stringify({ type: "tool:result", call_id: "call-l", thread_id: THREAD, content: "ok" }),
		);
		await new Promise((r) => setTimeout(r, 10));
		expect(session.loopStarts).toEqual([["tool_result"]]);
	});
});

/** Scripted rounds: each entry is the call ids for that turn; an empty round replies FINAL-REPLY. */
class ScriptBackend implements LLMBackend {
	seen: string[] = [];
	private turn = 0;
	constructor(private readonly rounds: string[][]) {}
	async *chat(params?: { messages?: unknown }): AsyncGenerator<StreamChunk> {
		this.seen.push(JSON.stringify(params?.messages ?? null));
		const calls = this.rounds[this.turn++] ?? [];
		for (const id of calls) {
			yield { type: "tool_use_start", id, name: "boundless_read" };
			yield {
				type: "tool_use_args",
				id,
				partial_json: JSON.stringify({ target: "bound@MSI", file_path: id }),
			};
			yield { type: "tool_use_end", id };
		}
		if (calls.length === 0) yield { type: "text", content: "FINAL-REPLY" };
		yield { type: "done", usage };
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

/** A producer router with no local `test-model`: inference must relay to a peer. */
function remoteOnlyRouter(): ModelRouter {
	const stub: LLMBackend = {
		chat(): AsyncGenerator<StreamChunk> {
			throw new Error("producer must not run inference locally");
		},
		capabilities: () => ({
			streaming: true,
			tool_use: true,
			system_prompt: true,
			prompt_caching: false,
			vision: false,
			max_context: 200000,
		}),
	};
	return new ModelRouter(new Map([["_stub_default_", stub]]), "_stub_default_");
}

const finalReplies = (db: Database) =>
	(
		db
			.query(
				"SELECT COUNT(*) AS n FROM messages WHERE thread_id = ? AND role = 'assistant' AND content LIKE '%FINAL-REPLY%' AND deleted = 0",
			)
			.get(THREAD) as { n: number }
	).n;

/**
 * Two hosts joined by a mocked spool transfer (`pump`). The session host runs
 * the real WS handler and RelayProcessor; its loop factory throws, so any loop
 * it tried to build would fail loudly. `sessionBackend` serves inference
 * relayed to the session host. `hold` gates satellite answers.
 */
function twoHostCluster(sessionBackend: LLMBackend) {
	const producerDb = makeDb();
	const sessionDb = makeDb();
	cleanups.push(
		() => producerDb.close(),
		() => sessionDb.close(),
	);
	for (const db of [producerDb, sessionDb]) {
		seedHost(db, PRODUCER, "laptop");
		seedHost(db, SESSION, "MSI");
	}
	const now = new Date().toISOString();
	producerDb.run(
		"INSERT INTO users (id, display_name, platform_ids, first_seen_at, modified_at, deleted) VALUES ('u', 'U', NULL, ?, ?, 0)",
		[now, now],
	);
	producerDb.run(
		"INSERT INTO client_sessions (id, connection_id, thread_id, site_id, satellite_ref, created_at, modified_at, deleted) VALUES ('s', 'conn-msi', ?, ?, 'bound@MSI', ?, ?, 0)",
		[THREAD, SESSION, now, now],
	);
	// The thread's hint is re-read at each turn boundary; pin it so later rounds
	// keep resolving the same (remote) model instead of the local default.
	producerDb.run(
		"INSERT INTO threads (id, user_id, interface, host_origin, color, title, created_at, modified_at, last_message_at, deleted, model_hint) VALUES (?, 'u', 'cli', 'laptop', 0, 't', ?, ?, ?, 0, 'test-model')",
		[THREAD, now, now, now],
	);
	const session = startSessionHost(sessionDb);
	const sessionLoops: unknown[] = [];
	const processor = new RelayProcessor(
		sessionDb,
		SESSION,
		new Map(),
		new ModelRouter(
			new Map([["test-model", sessionBackend]]),
			"test-model",
			undefined,
			undefined,
			undefined,
			Date.now,
			new Map([
				[
					"test-model",
					{ routeId: "session-site:test-model", reasoningOrigin: "session-site:mock" },
				],
			]),
		),
		logger as never,
		session.bus,
		null,
		undefined,
		new Map(),
		(config) => {
			sessionLoops.push(config);
			throw new Error("the session host must not run a loop for this thread");
		},
	);
	processor.setWsRegistry(session.handler.registry);
	const handle = processor.start(10);
	cleanups.push(() => handle.stop());

	const executions = new Map<string, number>();
	const state = { hold: false, onCall: (_callId: string) => {} };
	const held: string[] = [];
	const answer = (callId: string) =>
		session.handler.message(
			session.sws,
			JSON.stringify({
				type: "tool:result",
				call_id: callId,
				thread_id: THREAD,
				content: `BYTES-${callId}`,
			}),
		);
	let stagger = 0;
	const pumpTimer = setInterval(() => {
		pump(producerDb, sessionDb, SESSION);
		pump(sessionDb, producerDb, PRODUCER);
		for (const frame of session.ws.messages) {
			const callId = String(frame.call_id);
			if (frame.type !== "tool:call" || executions.has(callId)) continue;
			executions.set(callId, 1);
			state.onCall(callId);
			if (state.hold) held.push(callId);
			else setTimeout(() => answer(callId), stagger++ * 120);
		}
	}, 10);
	cleanups.push(() => clearInterval(pumpTimer));
	const release = () => {
		state.hold = false;
		for (const callId of held.splice(0)) setTimeout(() => answer(callId), stagger++ * 120);
	};
	const producerCtx = () =>
		({
			db: producerDb,
			eventBus: new TypedEventEmitter(),
			siteId: PRODUCER,
			hostName: "laptop",
			logger,
		}) as unknown as AppContext;
	return {
		producerDb,
		sessionDb,
		session,
		sessionLoops,
		executions,
		state,
		release,
		producerCtx,
	};
}

async function waitUntil(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
	const start = Date.now();
	while (!predicate()) {
		if (Date.now() - start > timeoutMs) throw new Error("waitUntil timed out");
		await new Promise((r) => setTimeout(r, 10));
	}
}

describe("#783 ownership holds when the session host also serves inference, and across producer loss", () => {
	it("inference relayed to the session host never makes that host the loop owner", async () => {
		const sessionBackend = new ScriptBackend([["call-a", "call-b"], ["call-c"], []]);
		const c = twoHostCluster(sessionBackend);
		// The producer resolves `test-model` only through the session host's catalog.
		c.producerDb.run("UPDATE hosts SET models = ? WHERE site_id = ?", [
			JSON.stringify([
				{
					id: "test-model",
					// A RouteId lets the thread-sticky resolution on round 2 find this remote route again.
					route_id: "session-site:test-model",
					capabilities: {
						streaming: true,
						tool_use: true,
						system_prompt: true,
						prompt_caching: false,
						vision: false,
						max_context: 200000,
					},
				},
			]),
			SESSION,
		]);
		const router = remoteOnlyRouter();
		const loop = new MainAgentLoop(
			c.producerCtx(),
			{ exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }) },
			router,
			{
				threadId: THREAD,
				userId: "u",
				modelId: "test-model",
				connectionId: "conn-local",
				clientTools: new Map([["boundless_read", READ_TOOL]]),
			},
		);
		const result = await loop.run();

		expect(result.error).toBeUndefined();
		// Every inference round ran on the session host's backend via RELAY_STREAM.
		expect(sessionBackend.seen).toHaveLength(3);
		for (const id of ["call-a", "call-b", "call-c"])
			expect(sessionBackend.seen[2]).toContain(`BYTES-${id}`);
		expect(Object.fromEntries(c.executions)).toEqual({ "call-a": 1, "call-b": 1, "call-c": 1 });
		expect(finalReplies(c.producerDb)).toBe(1);
		expect(finalReplies(c.sessionDb)).toBe(0);
		expect(c.session.loopStarts).toEqual([]);
		expect(c.sessionLoops).toHaveLength(0);
		expect(toolResultWakes(c.sessionDb)).toBe(0);
	}, 30_000);

	it("results landing after the producer loop dies stay with the producer, and its recovery run finishes once", async () => {
		const c = twoHostCluster(new ScriptBackend([]));
		const abort = new AbortController();
		c.state.hold = true;
		// Producer loss: the loop dies while both parallel calls wait on the satellite.
		c.state.onCall = (callId) => {
			// The session admits one in-flight call at a time (#315): call-b waits behind call-a.
			if (callId === "call-a") abort.abort();
		};
		const producerBackend = new ScriptBackend([["call-a", "call-b"]]);
		const lost = new MainAgentLoop(
			c.producerCtx(),
			{ exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }) },
			new ModelRouter(new Map([["test-model", producerBackend]]), "test-model"),
			{
				threadId: THREAD,
				userId: "u",
				modelId: "test-model",
				connectionId: "conn-local",
				clientTools: new Map([["boundless_read", READ_TOOL]]),
				abortSignal: abort.signal,
			},
		);
		const lostRun = lost.run();
		await waitUntil(() => abort.signal.aborted);
		await lostRun;
		expect(abort.signal.aborted).toBe(true);
		expect(finalReplies(c.producerDb)).toBe(0);

		// The satellite answers only after the producer's loop is gone.
		c.release();
		const clientResults = () =>
			(
				c.producerDb
					.query("SELECT COUNT(*) AS n FROM durable_work WHERE kind = 'client_result'")
					.get() as { n: number }
			).n;
		await waitUntil(() => clientResults() === 2);
		await new Promise((r) => setTimeout(r, 300));

		// Both verdicts went back to the producer's spool; the session host neither
		// queued a wake nor claimed one, so it never adopted the orphaned thread.
		expect(Object.fromEntries(c.executions)).toEqual({ "call-a": 1, "call-b": 1 });
		expect(c.session.loopStarts).toEqual([]);
		expect(c.sessionLoops).toHaveLength(0);
		expect(toolResultWakes(c.sessionDb)).toBe(0);
		expect(finalReplies(c.sessionDb)).toBe(0);

		// Mocked sync: the session host's persisted tool_result rows reach the producer.
		const rows = c.sessionDb
			.query("SELECT * FROM messages WHERE thread_id = ? AND role = 'tool_result'")
			.all(THREAD) as Array<Record<string, unknown>>;
		expect(rows.map((r) => r.tool_name).sort()).toEqual(["call-a", "call-b"]);
		for (const row of rows) {
			const cols = Object.keys(row);
			c.producerDb.run(
				`INSERT INTO messages (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
				cols.map((k) => row[k]) as never,
			);
		}

		// Recovery: a fresh producer run (as after a restart) continues exactly once.
		const recoveryBackend = new ScriptBackend([[]]);
		const recovered = new MainAgentLoop(
			c.producerCtx(),
			{ exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }) },
			new ModelRouter(new Map([["test-model", recoveryBackend]]), "test-model"),
			{
				threadId: THREAD,
				userId: "u",
				modelId: "test-model",
				connectionId: "conn-local",
				clientTools: new Map([["boundless_read", READ_TOOL]]),
			},
		);
		const result = await recovered.run();
		await new Promise((r) => setTimeout(r, 100));
		expect(result.error).toBeUndefined();
		expect(recoveryBackend.seen).toHaveLength(1);
		// The aborted run closed both calls with producer placeholders; recovery
		// settles them from the late verdicts in place (#788), so the model sees
		// each call answered exactly once, with its real output, never re-dispatched.
		for (const id of ["call-a", "call-b"]) {
			const answered = recoveryBackend.seen[0].split(`\\"tool_use_id\\":\\"${id}\\"`).length - 1;
			const plain = recoveryBackend.seen[0].split(`"tool_use_id":"${id}"`).length - 1;
			expect(answered + plain).toBe(1);
			expect(recoveryBackend.seen[0]).toContain(`BYTES-${id}`);
		}
		expect(recoveryBackend.seen[0]).not.toContain("outcome is unknown");
		// The producer's own rows were rewritten, not joined by new ones.
		const producerRows = c.producerDb
			.query(
				"SELECT tool_name, exit_code, content FROM messages WHERE thread_id = ? AND role = 'tool_result' AND host_origin = ? ORDER BY tool_name",
			)
			.all(THREAD, PRODUCER) as Array<{ tool_name: string; exit_code: number; content: string }>;
		expect(producerRows.map((r) => [r.tool_name, r.exit_code])).toEqual([
			["call-a", 0],
			["call-b", 0],
		]);
		// Both late verdicts were consumed from the spool.
		expect(
			(
				c.producerDb
					.query(
						"SELECT COUNT(*) AS n FROM durable_work WHERE kind = 'client_result' AND claim_state = 'pending'",
					)
					.get() as { n: number }
			).n,
		).toBe(0);
		expect(Object.fromEntries(c.executions)).toEqual({ "call-a": 1, "call-b": 1 });
		expect(finalReplies(c.producerDb)).toBe(1);
		expect(finalReplies(c.sessionDb)).toBe(0);
		expect(c.session.loopStarts).toEqual([]);
		expect(c.sessionLoops).toHaveLength(0);
	}, 30_000);
});

describe("#787 a relayed call cancelled on the session host reaches the producer as an error", () => {
	const cancellations: Array<[string, (c: ReturnType<typeof twoHostCluster>) => void]> = [
		["session_reset", (c) => c.session.handler.close(c.session.sws)],
		[
			"dispatch_expired",
			(c) => {
				// The daemon's TTL sweep (server.ts): expire, then synthesize the result.
				const expired = expireClientToolCalls(c.sessionDb, -60_000);
				c.session.handler.emitToolCancel(expired, THREAD, "dispatch_expired");
			},
		],
	];
	for (const [reason, cancel] of cancellations) {
		it(`${reason}: one terminal error per call, no false success, no local wake`, async () => {
			const c = twoHostCluster(new ScriptBackend([]));
			c.state.hold = true;
			c.state.onCall = () => queueMicrotask(() => cancel(c));
			const producerBackend = new ScriptBackend([["call-a"], []]);
			const loop = new MainAgentLoop(
				c.producerCtx(),
				{ exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }) },
				new ModelRouter(new Map([["test-model", producerBackend]]), "test-model"),
				{
					threadId: THREAD,
					userId: "u",
					modelId: "test-model",
					connectionId: "conn-local",
					clientTools: new Map([["boundless_read", READ_TOOL]]),
				},
			);
			const result = await loop.run();
			await new Promise((r) => setTimeout(r, 100));

			expect(result.error).toBeUndefined();
			const verdicts = c.producerDb
				.query("SELECT payload FROM durable_work WHERE kind = 'client_result'")
				.all() as Array<{ payload: string }>;
			expect(verdicts).toHaveLength(1);
			const verdict = JSON.parse(verdicts[0].payload) as { is_error: boolean; content: string };
			expect(verdict.is_error).toBe(true);
			expect(verdict.content).toContain(reason);
			// The session host's synthesized row is the call's single, failed answer.
			const rows = c.sessionDb
				.query("SELECT exit_code FROM messages WHERE thread_id = ? AND role = 'tool_result'")
				.all(THREAD) as Array<{ exit_code: number | null }>;
			expect(rows).toEqual([{ exit_code: 1 }]);
			expect(Object.fromEntries(c.executions)).toEqual({ "call-a": 1 });
			// Later backend calls are post-reply summary/memory extraction.
			expect(producerBackend.seen.length).toBeGreaterThanOrEqual(2);
			expect(producerBackend.seen[1]).toContain(reason);
			expect(finalReplies(c.producerDb)).toBe(1);
			expect(c.session.loopStarts).toEqual([]);
			expect(c.sessionLoops).toHaveLength(0);
			expect(toolResultWakes(c.sessionDb)).toBe(0);
		}, 30_000);
	}

	it("a successful result persisted with no exit code still relays as success", async () => {
		const c = twoHostCluster(new ScriptBackend([]));
		const now = new Date().toISOString();
		c.sessionDb.run(
			"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin, deleted, exit_code, metadata) VALUES ('m-null', ?, 'tool_result', 'NULL-EXIT-OK', NULL, 'call-n', ?, ?, 'MSI', 0, NULL, NULL)",
			[THREAD, now, now],
		);
		const producerBackend = new ScriptBackend([["call-n"], []]);
		const loop = new MainAgentLoop(
			c.producerCtx(),
			{ exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }) },
			new ModelRouter(new Map([["test-model", producerBackend]]), "test-model"),
			{
				threadId: THREAD,
				userId: "u",
				modelId: "test-model",
				connectionId: "conn-local",
				clientTools: new Map([["boundless_read", READ_TOOL]]),
			},
		);
		await loop.run();
		const verdicts = c.producerDb
			.query("SELECT payload FROM durable_work WHERE kind = 'client_result'")
			.all() as Array<{ payload: string }>;
		expect(verdicts).toHaveLength(1);
		expect(JSON.parse(verdicts[0].payload)).toMatchObject({
			is_error: false,
			content: "NULL-EXIT-OK",
		});
	}, 30_000);
});
