import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { MainAgentLoop, RelayProcessor } from "@bound/agent";
import type { AppContext } from "@bound/core";
import {
	applyMetricsSchema,
	applySchema,
	claimPending,
	enqueueClientToolCall,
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
		enqueueClientToolCall(
			sessionDb,
			THREAD,
			{ call_id: "call-l", tool_name: "boundless_read", arguments: {} },
			"conn-x",
		);
		session.handler.message(
			session.sws,
			JSON.stringify({ type: "tool:result", call_id: "call-l", thread_id: THREAD, content: "ok" }),
		);
		await new Promise((r) => setTimeout(r, 10));
		expect(session.loopStarts).toEqual([["tool_result"]]);
	});
});
