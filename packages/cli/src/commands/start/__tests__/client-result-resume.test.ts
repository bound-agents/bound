/**
 * #947: a client tool result must resume its thread once every result the turn
 * waits for has arrived, and only then. Each case drives the real result
 * delivery path: `initServer`, its WS handler and `ThreadExecutor`,
 * `MainAgentLoop`, and `BackgroundToolManager`, with a scripted model and a
 * satellite sockets the test answers by hand.
 */

import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import {
	type AgentLoopConfig,
	BackgroundToolManager,
	MainAgentLoop,
	type RegisteredTool,
	Scheduler,
} from "@bound/agent";
import type { AppContext } from "@bound/core";
import {
	applyMetricsSchema,
	applySchema,
	enqueueClientToolCall,
	enqueueNotification,
	enqueueToolResult,
	getClientToolCallStatus,
	hasPending,
	holdBackgroundWakes,
	insertRow,
	resetProcessingClientToolCalls,
	startThreadRun,
	updateClaimedBy,
} from "@bound/core";
import type { LLMBackend, StreamChunk } from "@bound/llm";
import { ModelRouter } from "@bound/llm";
import { BOUND_NAMESPACE, deterministicUUID, TypedEventEmitter } from "@bound/shared";
import { initServer } from "../server.js";

const MODEL = "test-model";
const SITE = "laptop-site";
const PAST_LIMIT_MS = 10 * 60_000; // the scan's limit is 5 minutes
const SHELL_TOOL = {
	type: "function" as const,
	function: {
		name: "boundless_shell",
		description: "shell",
		parameters: {
			type: "object",
			properties: {
				target: { type: "string" },
				command: { type: "string" },
				background: { type: "boolean" },
			},
		},
	},
};
const REGISTRY = new Map([
	["boundless_shell", { kind: "client", toolDefinition: SHELL_TOOL } as unknown as RegisteredTool],
]);
const logger = { debug() {}, info() {}, warn() {}, error() {} };
const sandbox = { exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }) };

async function waitFor(condition: () => boolean, message: string, timeoutMs = 4_000) {
	const deadline = Date.now() + timeoutMs;
	while (!condition()) {
		if (Date.now() >= deadline) throw new Error(`waitFor timed out: ${message}`);
		await new Promise((r) => setTimeout(r, 10));
	}
}

type SatelliteName = "bound" | "other";

interface Call {
	id: string;
	background?: boolean;
	on?: SatelliteName;
}

/** Put a call the old process had sent to a satellite into `db`. */
function seedSentCall(
	db: Database,
	threadId: string,
	id: string,
	opts: { on?: SatelliteName; inlineOwned?: boolean; callId?: string } = {},
): string {
	const entry = enqueueClientToolCall(
		db,
		threadId,
		{
			call_id: opts.callId ?? id,
			tool_name: "boundless_shell",
			arguments: { target: `${opts.on ?? "bound"}@laptop`, command: id },
		},
		"old",
		{ inlineOwned: opts.inlineOwned },
	);
	updateClaimedBy(db, entry, "old");
	return entry;
}

/** Move every clock a call can age from past the expiry limit. */
function ageCall(db: Database, entryId: string) {
	const old = new Date(Date.now() - PAST_LIMIT_MS).toISOString();
	db.run(
		`UPDATE durable_work SET created_at = ?1, claimed_at = CASE WHEN claimed_at IS NULL THEN NULL ELSE ?1 END,
		 payload = json_set(payload, '$.unbound_at', ?1) WHERE id = ?2`,
		[old, entryId],
	);
}

/** Wait until an expiry scan has run, by giving it a stale call on an unserved thread. */
async function scanRan(db: Database) {
	const stale = seedSentCall(db, randomUUID(), "sentinel", { inlineOwned: true });
	ageCall(db, stale);
	await waitFor(() => getClientToolCallStatus(db, stale) === "expired", "expiry scan ran");
}

/** The first agent turn issues `calls`; every later one answers in text. */
class ScriptedBackend implements LLMBackend {
	/** Serialized messages of each agent-loop turn (title/summary requests carry no `tools`). */
	turns: string[] = [];
	/** Awaited before each agent turn's reply, with the turn's number. */
	beforeReply: (turn: number) => void | Promise<void> = () => {};
	constructor(private readonly calls: Call[]) {}

	async *chat(params?: { messages?: unknown }): AsyncGenerator<StreamChunk> {
		const agentTurn = params !== undefined && "tools" in params;
		if (agentTurn) await this.beforeReply(this.turns.push(JSON.stringify(params.messages ?? null)));
		if (agentTurn && this.turns.length === 1 && this.calls.length > 0) {
			for (const { id, background, on } of this.calls) {
				yield { type: "tool_use_start", id, name: "boundless_shell" };
				yield {
					type: "tool_use_args",
					id,
					partial_json: JSON.stringify({
						target: `${on ?? "bound"}@laptop`,
						command: id,
						background,
					}),
				};
				yield { type: "tool_use_end", id };
			}
		} else {
			yield { type: "text", content: "done" };
		}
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
			max_context: 100_000,
		};
	}
}

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
	for (const fn of cleanups.splice(0).reverse()) await fn();
});

function makeDb(threadId: string): Database {
	const db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	const now = new Date().toISOString();
	db.run(
		"INSERT INTO hosts (site_id, host_name, platforms, work_spool_capable, online_at, modified_at, deleted) VALUES (?, 'laptop', '[]', 1, ?, ?, 0)",
		[SITE, now, now],
	);
	db.run(
		"INSERT INTO threads (id, user_id, interface, host_origin, color, title, created_at, modified_at, last_message_at, deleted) VALUES (?, ?, 'boundless', 'laptop', 0, 't', ?, ?, ?, 0)",
		// The host operator's thread: users.id of allowlist.default_web_user.
		[threadId, deterministicUUID(BOUND_NAMESPACE, "operator"), now, now, now],
	);
	return db;
}

async function startNode(calls: Call[], opts: { threadId?: string; db?: Database } = {}) {
	const threadId = opts.threadId ?? randomUUID();
	const db = opts.db ?? makeDb(threadId);
	const eventBus = new TypedEventEmitter();
	const appContext = {
		db,
		config: {
			modelBackends: {
				backends: [
					{
						id: MODEL,
						provider: "openai-compatible",
						price_per_m_input: 0,
						price_per_m_output: 0,
						price_per_m_cache_read: 0,
						price_per_m_cache_write: 0,
					},
				],
				default: MODEL,
			},
			allowlist: { default_web_user: "operator", users: { operator: { display_name: "Op" } } },
		},
		optionalConfig: {},
		eventBus,
		logger,
		siteId: SITE,
		hostName: "laptop",
	} as unknown as AppContext;
	const backend = new ScriptedBackend(calls);
	const router = new ModelRouter(new Map([[MODEL, backend]]), MODEL);
	const backgroundTools = new BackgroundToolManager({
		db,
		siteId: SITE,
		eventBus,
		placeholderPollMs: 5,
	});
	backgroundTools.attachThreadCancellation();
	const hooks: {
		/** Runs after a loop has yielded and before its thread claims again. */
		afterYield?: () => Promise<void>;
		/** Run when an ordinary or a scheduled loop has ended, before its result is used. */
		afterTurn?: () => void;
		afterTask?: () => void;
	} = {};
	const agentLoopFactory = Object.assign(
		(config: AgentLoopConfig) => {
			const loop = new MainAgentLoop(appContext, sandbox, router, {
				...config,
				toolRegistry: REGISTRY,
				backgroundTools,
			});
			const run = async () => {
				const result = await loop.run();
				if (result.yielded) await hooks.afterYield?.();
				hooks.afterTurn?.();
				return result;
			};
			return { run };
		},
		{ createAuxLoopRunner: () => undefined },
	);
	/** The executor's retries. They wait for `recovered`, so no test races a real backoff. */
	const heldRetries = new Map<number, () => void>();
	let nextRetry = 0;
	const server = await initServer({
		appContext,
		modelRouter: router,
		agentLoopFactory,
		keyManager: undefined,
		keyring: undefined,
		hubSiteId: undefined,
		clusterFsObj: null,
		relayProcessor: {
			setAgentLoopFactory() {},
			setThreadExecutor() {},
			setWsRegistry() {},
			setPlatformMcpRegistry() {},
		},
		oauthMcpBridge: null,
		getMcpAppAccessToken: null,
		ports: { webPort: 0, syncPort: 0, webHost: "localhost", syncHost: "localhost" },
		scanIntervals: { expiryScanIntervalMs: 20 },
		executorTimers: {
			setTimeout(callback: () => void) {
				heldRetries.set(++nextRetry, callback);
				return nextRetry;
			},
			clearTimeout(handle: unknown) {
				heldRetries.delete(handle as number);
			},
		},
	} as never);
	const web = server.webServer;
	if (!web) throw new Error("web server did not start");
	const idle = () => server.threadExecutor.activeThreads.size === 0;
	cleanups.push(async () => {
		backgroundTools.shutdown();
		server.handleMessageTracker.stopWatchdog?.();
		server.stopScanIntervals();
		server.stopLeaderElections();
		await web.stop();
		await waitFor(idle, "executor drained");
		db.close();
	});

	/** Delivered calls by command (the scripted call id), with the socket each arrived on. */
	const received = new Map<string, { callId: string; ws: WebSocket }>();
	const autoReply = new Set<string>();
	/** Every `thread:status` a satellite was sent: true while the thread is shown as running. */
	const statuses: boolean[] = [];
	let rejected = 0;
	const sendResult = (ws: WebSocket, callId: string, content: string) =>
		ws.send(JSON.stringify({ type: "tool:result", call_id: callId, thread_id: threadId, content }));
	const reply = (command: string) => {
		const call = received.get(command);
		if (!call) throw new Error(`no satellite received ${command}`);
		sendResult(call.ws, call.callId, `BYTES-${command}`);
	};
	const sessions = () =>
		(db.query("SELECT COUNT(*) AS c FROM client_sessions WHERE deleted = 0").get() as { c: number })
			.c;
	const connect = async (name: SatelliteName = "bound") => {
		const ws = new WebSocket(`ws://localhost:${web.port()}/ws`);
		ws.onmessage = (event) => {
			const frame = JSON.parse(String(event.data)) as {
				type: string;
				call_id: string;
				arguments: { command: string };
				active: boolean;
			};
			if (frame.type === "error") rejected++;
			if (frame.type === "thread:status") statuses.push(frame.active);
			if (frame.type !== "tool:call") return;
			received.set(frame.arguments.command, { callId: frame.call_id, ws });
			if (autoReply.has(frame.arguments.command)) reply(frame.arguments.command);
		};
		await new Promise<void>((resolve, reject) => {
			ws.onopen = () => resolve();
			ws.onerror = () => reject(new Error("satellite socket failed to open"));
		});
		cleanups.push(() => ws.close());
		const before = sessions();
		ws.send(
			JSON.stringify({
				type: "session:configure",
				tools: [SHELL_TOOL],
				satellite: { name, cwd: `/src/${name}`, os: "darwin" },
			}),
		);
		ws.send(JSON.stringify({ type: "thread:subscribe", thread_id: threadId }));
		await waitFor(() => sessions() === before + 1, "session recorded");
		return ws;
	};
	/**
	 * Wait until no turn is running or due. The executor takes its lock in the
	 * same tick a wake is emitted and `hasPending` stays true until the wake is
	 * claimed, so a premature or duplicate turn has recorded itself by then.
	 */
	const quiet = () => waitFor(() => idle() && !hasPending(db, threadId), "no turn running or due");
	/** Answer a call, then wait until its result is stored and every turn it started has ended. */
	const answer = async (command: string) => {
		reply(command);
		await waitFor(
			() =>
				db
					.query(
						"SELECT 1 FROM messages WHERE thread_id = ? AND tool_name = ? AND role = 'tool_result' AND content LIKE ?",
					)
					.get(threadId, command, `%BYTES-${command}%`) !== null,
			`result of ${command} stored`,
		);
		await quiet();
	};
	/** Wait until the server has handled every frame `ws` sent so far. */
	const flush = async (ws: WebSocket) => {
		const before = rejected;
		sendResult(ws, "no-such-call", "");
		await waitFor(() => rejected > before, "server answered the marker frame");
	};

	const sendUserMessage = () => {
		const id = randomUUID();
		const now = new Date().toISOString();
		insertRow(
			db,
			"messages",
			{
				id,
				thread_id: threadId,
				role: "user",
				content: "go",
				model_id: null,
				tool_name: null,
				created_at: now,
				modified_at: now,
				host_origin: "laptop",
				deleted: 0,
				exit_code: null,
				metadata: null,
			},
			SITE,
		);
		eventBus.emit("message:created", {
			message: { id, thread_id: threadId, role: "user", content: "go" } as never,
			thread_id: threadId,
		});
	};
	const cancel = async () => {
		const res = await fetch(`http://localhost:${web.port()}/api/status/cancel/${threadId}`, {
			method: "POST",
		});
		expect(res.status).toBe(200);
	};
	/** Let the executor retry until it has written what it could not write before, and any turn it started has ended. */
	const recovered = async () => {
		const { unsettled, retryTimers } = server.threadExecutor as unknown as Record<
			"unsettled" | "retryTimers",
			Map<string, unknown>
		>;
		await waitFor(() => {
			for (const [id, retry] of [...heldRetries]) {
				heldRetries.delete(id);
				retry();
			}
			return !unsettled.has(threadId) && !retryTimers.has(threadId);
		}, "executor recovered");
		await quiet();
	};
	/** Run the first turn until the satellite holds every call and the loop has ended. */
	const runFirstTurn = async () => {
		const first = await connect();
		if (calls.some((call) => call.on === "other")) await connect("other");
		sendUserMessage();
		await waitFor(() => received.size === calls.length, "satellite received every call");
		await waitFor(idle, "first loop ended");
		return first;
	};
	let scheduler: ReturnType<Scheduler["start"]> | undefined;
	/** Queue a due task on the thread and let the real scheduler run it. Resolves to its id. */
	const startTask = () => {
		const id = randomUUID();
		const now = new Date().toISOString();
		db.run(
			`INSERT INTO tasks (
				id, type, status, trigger_spec, payload, thread_id, next_run_at,
				run_count, no_history, inject_mode, require_success, alert_threshold,
				consecutive_failures, event_depth, no_quiescence, created_at, created_by,
				modified_at, deleted, model_hint, owner_user_id
			) VALUES (?, 'deferred', 'pending', '{"type":"deferred"}', 'scheduled work', ?, ?,
				0, 0, 'results', 0, 5, 0, 0, 0, ?, 'system', ?, 0, ?, 'system')`,
			[id, threadId, new Date(Date.now() - 60_000).toISOString(), now, now, MODEL],
		);
		if (!scheduler) {
			const handle = new Scheduler(
				appContext,
				(config) => {
					const loop = new MainAgentLoop(appContext, sandbox, router, config);
					const run = async () => {
						const result = await loop.run();
						hooks.afterTask?.();
						return result;
					};
					return { run } as unknown as MainAgentLoop;
				},
				{ leaseVerifySettleMs: 0 },
			).start(10);
			scheduler = handle;
			cleanups.push(async () => {
				handle.stop();
				await waitFor(() => handle.activeTaskCount === 0, "scheduler drained");
			});
		}
		return id;
	};
	const taskEnded = () => waitFor(() => scheduler?.activeTaskCount === 0, "scheduled run ended");
	/** What `GET /api/threads/:id/status` answers. */
	const statusApi = async () => {
		const res = await fetch(`http://localhost:${web.port()}/api/threads/${threadId}/status`);
		const { active, state } = (await res.json()) as { active: boolean; state: string | null };
		return { active, state };
	};
	return {
		db,
		threadId,
		backend,
		received,
		autoReply,
		reply,
		answer,
		quiet,
		flush,
		connect,
		runFirstTurn,
		sendUserMessage,
		cancel,
		recovered,
		eventBus,
		hooks,
		startTask,
		taskEnded,
		statusApi,
		executorIdle: () => waitFor(idle, "ordinary turn ended"),
		executor: server.threadExecutor,
		statuses,
		openTurns: () => server.handleMessageTracker.listOpenTurns(),
		retrying: () =>
			(server.threadExecutor as unknown as { retryTimers: Map<string, unknown> }).retryTimers.has(
				threadId,
			),
		port: web.port(),
	};
}

describe("client tool results resume the thread (#947)", () => {
	it("a foreground result resumes the turn while a background call is still running", async () => {
		const node = await startNode([{ id: "bg", background: true }, { id: "a" }]);
		await node.runFirstTurn();
		await node.answer("a");
		expect(node.backend.turns).toHaveLength(2);
		expect(node.backend.turns[1]).toContain("BYTES-a");

		// The background result later starts exactly one more turn.
		await node.answer("bg");
		expect(node.backend.turns).toHaveLength(3);
		expect(node.backend.turns[2]).toContain("BYTES-bg");
	}, 20_000);

	for (const order of [
		["a", "b"],
		["b", "a"],
	] as const) {
		it(`parallel results arriving ${order.join(" then ")} start one turn, after the last`, async () => {
			const node = await startNode([{ id: "a" }, { id: "bg", background: true }, { id: "b" }]);
			await node.runFirstTurn();
			await node.answer(order[0]);
			expect(node.backend.turns).toHaveLength(1);
			await node.answer(order[1]);
			expect(node.backend.turns).toHaveLength(2);
			expect(node.backend.turns[1]).toContain("BYTES-a");
			expect(node.backend.turns[1]).toContain("BYTES-b");
		}, 20_000);
	}

	it("a result landing before the loop has ended still waits for its sibling", async () => {
		const node = await startNode([{ id: "a" }, { id: "b" }]);
		node.autoReply.add("a");
		const first = await node.runFirstTurn();
		await node.flush(first);
		await node.quiet();
		expect(node.backend.turns).toHaveLength(1);
		await node.answer("b");
		expect(node.backend.turns).toHaveLength(2);
	}, 20_000);

	it("a background result waits for the outstanding foreground call, then joins its turn", async () => {
		const node = await startNode([{ id: "bg", background: true }, { id: "a" }]);
		await node.runFirstTurn();
		await node.answer("bg");
		expect(node.backend.turns).toHaveLength(1);
		await node.answer("a");
		expect(node.backend.turns).toHaveLength(2);
		expect(node.backend.turns[1]).toContain("BYTES-a");
		expect(node.backend.turns[1]).toContain("BYTES-bg");
	}, 20_000);

	it("a cancelled thread stays stopped, whatever its calls return", async () => {
		const node = await startNode([{ id: "a" }, { id: "bg", background: true }, { id: "b" }]);
		const ws = await node.runFirstTurn();
		await node.answer("a");
		await node.cancel();
		node.reply("b");
		node.reply("bg");
		await node.flush(ws);
		await node.quiet();
		expect(node.backend.turns).toHaveLength(1);
		// Nothing is left for a restart to resume either.
		expect(hasPending(node.db, node.threadId)).toBe(false);
	}, 20_000);

	it("after a restart the turn resumes once, when the outstanding call is answered", async () => {
		const threadId = randomUUID();
		const db = makeDb(threadId);
		// The old process stored one result, and died with a sibling and a
		// background call still on the satellite.
		enqueueToolResult(db, threadId, "a");
		seedSentCall(db, threadId, "b");
		seedSentCall(db, threadId, "bg", { inlineOwned: true });
		// v0.0.350 queued background calls without the flag.
		seedSentCall(db, threadId, "bg350", { callId: "yard-client-350" });
		resetProcessingClientToolCalls(db);

		const node = await startNode([], { threadId, db });
		await scanRan(db);
		await node.quiet();
		expect(node.backend.turns).toHaveLength(0);
		await node.connect();
		await waitFor(() => node.received.has("b"), "outstanding call redelivered");
		await node.answer("b");
		expect(node.backend.turns).toHaveLength(1);
		expect([...node.received.keys()]).toEqual(["b"]);
	}, 20_000);
	it("resumes the turn again when a later call reuses an answered call's ID (#1006)", async () => {
		const node = await startNode([{ id: "a" }]);
		await node.runFirstTurn();
		await node.answer("a");
		expect(node.backend.turns).toHaveLength(2);
		seedSentCall(node.db, node.threadId, "again", { callId: "a", on: "other" });
		resetProcessingClientToolCalls(node.db);
		await node.connect("other");
		await waitFor(() => node.received.has("again"), "second call delivered");
		node.reply("again");
		await waitFor(() => node.backend.turns.length === 3, "turn for the second result");
		node.reply("again");
		await node.flush(node.received.get("again")?.ws as WebSocket);
		await node.quiet();
		expect(node.backend.turns).toHaveLength(3);
	}, 20_000);

	it("a satellite that disconnects releases the results its call was holding", async () => {
		const node = await startNode([{ id: "a" }, { id: "b", on: "other" }]);
		await node.runFirstTurn();
		await node.answer("a");
		expect(node.backend.turns).toHaveLength(1);
		node.received.get("b")?.ws.close();
		await waitFor(() => node.backend.turns.length === 2, "turn after the disconnect");
		await node.quiet();
		expect(node.backend.turns).toHaveLength(2);
		expect(node.backend.turns[1]).toContain("BYTES-a");
		expect(node.backend.turns[1]).toContain("session_reset");
	}, 20_000);

	/** A restart with `a` stored and `b` out on a second satellite for longer than the limit. */
	const restartWithTwoSatellites = async () => {
		const threadId = randomUUID();
		const db = makeDb(threadId);
		enqueueToolResult(db, threadId, "a");
		const b = seedSentCall(db, threadId, "b", { on: "other" });
		ageCall(db, b);
		resetProcessingClientToolCalls(db);
		const node = await startNode([], { threadId, db });
		await node.connect("bound");
		return { node, db, b };
	};

	it("after a restart, a call whose satellite never returns expires although another is live", async () => {
		const { node, db, b } = await restartWithTwoSatellites();
		ageCall(db, b);
		await waitFor(() => node.backend.turns.length === 1, "turn after the lost call expired");
		await node.quiet();
		await scanRan(db);
		await node.quiet();
		expect(node.backend.turns).toHaveLength(1);
		expect(node.backend.turns[0]).toContain("dispatch_expired");
		// The satellite's late return must not run the expired call again.
		await node.flush(await node.connect("other"));
		expect(node.received.size).toBe(0);
	}, 20_000);

	describe("when a notification claimed with a held result cannot be written (#966)", () => {
		/** `a` is stored and held for `b`, and a notification that cannot be written wakes the thread. */
		const wakeWithUnwritableNote = async (
			prepare?: (db: Database) => void,
			calls: Call[] = [{ id: "a" }, { id: "b" }],
		) => {
			const node = await startNode(calls);
			await node.runFirstTurn();
			await node.answer("a");
			node.db.run(
				"CREATE TRIGGER refuse BEFORE INSERT ON messages WHEN NEW.role = 'developer' AND NEW.content LIKE '%steer' BEGIN SELECT RAISE(ABORT, 'disk full'); END",
			);
			prepare?.(node.db);
			enqueueNotification(node.db, node.threadId, { type: "proactive", content: "steer" });
			node.eventBus.emit("notify:enqueued", { thread_id: node.threadId });
			await node.quiet();
			return node;
		};
		const states = (db: Database, eventType: string) =>
			(
				db
					.query(
						"SELECT claim_state FROM durable_work WHERE json_extract(payload, '$.event_type') = ? ORDER BY created_at, rowid",
					)
					.all(eventType) as Array<{ claim_state: string }>
			).map((row) => row.claim_state);
		const refuseRelease = (db: Database) => {
			db.run(
				"CREATE TRIGGER no_release BEFORE UPDATE ON durable_work WHEN OLD.claim_state = 'processing' AND NEW.claim_state = 'pending' BEGIN SELECT RAISE(ABORT, 'disk full'); END",
			);
		};

		it("the result stays held, and the last result's turn reads everything", async () => {
			const node = await wakeWithUnwritableNote();
			expect(node.backend.turns).toHaveLength(1);
			expect(states(node.db, "tool_result")).toEqual(["pending"]);
			expect(states(node.db, "notification")).toEqual(["processing"]);

			node.db.run("DROP TRIGGER refuse");
			await node.answer("b");
			expect(node.backend.turns).toHaveLength(2);
			for (const text of ["BYTES-a", "BYTES-b", "steer"])
				expect(node.backend.turns[1]).toContain(text);
			expect(states(node.db, "notification")).toEqual(["consumed"]);
		}, 20_000);

		it("the last result still resumes the turn while the notification cannot be written", async () => {
			const node = await wakeWithUnwritableNote();
			await node.answer("b");
			expect(node.backend.turns).toHaveLength(2);
			expect(node.backend.turns[1]).toContain("BYTES-b");
			expect(states(node.db, "tool_result")).toEqual(["consumed", "consumed"]);
			expect(states(node.db, "notification")).toEqual(["processing"]);

			node.db.run("DROP TRIGGER refuse");
			node.sendUserMessage();
			await node.quiet();
			expect(node.backend.turns).toHaveLength(3);
			expect(node.backend.turns[2]?.split("steer")).toHaveLength(2);
			expect(states(node.db, "notification")).toEqual(["consumed"]);
		}, 20_000);

		it("a result that cannot be put back at once is not stranded", async () => {
			const node = await wakeWithUnwritableNote(refuseRelease);
			expect(node.backend.turns).toHaveLength(1);
			expect(states(node.db, "tool_result")).toEqual(["processing"]);

			node.db.run("DROP TRIGGER no_release");
			await node.recovered();
			expect(states(node.db, "tool_result")).toEqual(["pending"]);
			await node.answer("b");
			expect(node.backend.turns).toHaveLength(2);
			expect(node.backend.turns[1]).toContain("BYTES-a");
			expect(states(node.db, "tool_result")).toEqual(["consumed", "consumed"]);
		}, 20_000);

		it("a cancel stops the thread although the result could not be put back yet (#978)", async () => {
			const node = await wakeWithUnwritableNote(refuseRelease);
			expect(states(node.db, "tool_result")).toEqual(["processing"]);
			await node.cancel();

			node.db.run("DROP TRIGGER no_release");
			node.db.run("DROP TRIGGER refuse");
			await node.recovered();
			expect(node.backend.turns).toHaveLength(1);
			expect(states(node.db, "tool_result")).toEqual(["consumed"]);
			// The notification is still kept for the next turn.
			expect(states(node.db, "notification")).toEqual(["processing"]);

			node.sendUserMessage();
			await node.quiet();
			expect(node.backend.turns).toHaveLength(2);
			for (const text of ["BYTES-a", "steer"]) expect(node.backend.turns[1]).toContain(text);
			expect(states(node.db, "notification")).toEqual(["consumed"]);
		}, 20_000);

		it("a cancel retires a user message queued before the result could be put back (#993)", async () => {
			const node = await wakeWithUnwritableNote(refuseRelease);
			node.sendUserMessage();
			await node.cancel();
			expect(states(node.db, "user_message")).toEqual(["consumed", "consumed"]);

			node.db.run("DROP TRIGGER no_release");
			await node.recovered();
			expect(node.backend.turns).toHaveLength(1);

			node.sendUserMessage();
			await node.quiet();
			expect(node.backend.turns).toHaveLength(2);
			expect(node.backend.turns[1]).toContain("BYTES-a");
		}, 20_000);

		it("a result put back resumes the turn when the outstanding call expires (#978)", async () => {
			const node = await wakeWithUnwritableNote();
			const { id } = node.db
				.query(
					"SELECT id FROM durable_work WHERE json_extract(payload, '$.event_type') = 'client_tool_call' AND claim_state = 'processing'",
				)
				.get() as { id: string };
			// A live session exempts its own calls, so cut the call off from it.
			resetProcessingClientToolCalls(node.db);
			ageCall(node.db, id);
			await waitFor(() => node.backend.turns.length === 2, "turn after the call expired");
			await node.quiet();
			expect(node.backend.turns).toHaveLength(2);
			for (const text of ["BYTES-a", "dispatch_expired"])
				expect(node.backend.turns[1]).toContain(text);
		}, 20_000);

		it("a result put back does not resume the turn when the outstanding call is cancelled (#978)", async () => {
			const node = await wakeWithUnwritableNote();
			await node.cancel();
			await node.quiet();
			expect(node.backend.turns).toHaveLength(1);
			expect(states(node.db, "tool_result")).toEqual(["consumed"]);

			node.sendUserMessage();
			await node.quiet();
			expect(node.backend.turns).toHaveLength(2);
			expect(node.backend.turns[1]).toContain("BYTES-a");
		}, 20_000);

		it("a result put back resumes the turn when the outstanding call loses its session (#978)", async () => {
			const node = await wakeWithUnwritableNote(undefined, [{ id: "a" }, { id: "b", on: "other" }]);
			node.received.get("b")?.ws.close();
			await waitFor(() => node.backend.turns.length === 2, "turn after the disconnect");
			await node.quiet();
			expect(node.backend.turns).toHaveLength(2);
			for (const text of ["BYTES-a", "session_reset"])
				expect(node.backend.turns[1]).toContain(text);
		}, 20_000);

		it("a user message takes a result that was put back, and the last result still resumes (#978)", async () => {
			const node = await wakeWithUnwritableNote();
			node.sendUserMessage();
			await node.quiet();
			expect(node.backend.turns).toHaveLength(2);
			expect(node.backend.turns[1]).toContain("BYTES-a");
			expect(states(node.db, "tool_result")).toEqual(["consumed"]);

			await node.answer("b");
			expect(node.backend.turns).toHaveLength(3);
			expect(node.backend.turns[2]).toContain("BYTES-b");
			expect(states(node.db, "tool_result")).toEqual(["consumed", "consumed"]);
		}, 20_000);
	});

	describe("when a cancel follows a turn that yielded (#978)", () => {
		/** The turn that resumes for `a` is still waiting for the model when `bg` returns, so it yields. */
		const yieldForBackgroundResult = async (
			prepare: (node: Awaited<ReturnType<typeof startNode>>) => void,
		) => {
			const node = await startNode([{ id: "bg", background: true }, { id: "a" }]);
			const ws = await node.runFirstTurn();
			prepare(node);
			node.backend.beforeReply = async (turn) => {
				if (turn !== 2) return;
				node.reply("bg");
				await waitFor(() => hasPending(node.db, node.threadId), "background result queued");
			};
			node.reply("a");
			await waitFor(() => node.backend.turns.length === 2, "turn for the first result");
			return { node, ws };
		};
		const refuseRelease = (node: Awaited<ReturnType<typeof startNode>>) => {
			node.db.run(
				"CREATE TRIGGER no_release BEFORE UPDATE ON durable_work WHEN OLD.claim_state = 'processing' AND NEW.claim_state = 'pending' BEGIN SELECT RAISE(ABORT, 'disk full'); END",
			);
		};
		/** The next message runs one turn, which reads both results, and ends idle. */
		const nextTurnReadsBoth = async (
			node: Awaited<ReturnType<typeof startNode>>,
			ws: WebSocket,
		) => {
			node.sendUserMessage();
			await node.quiet();
			await node.flush(ws);
			expect(node.backend.turns).toHaveLength(3);
			for (const text of ["BYTES-a", "BYTES-bg"]) expect(node.backend.turns[2]).toContain(text);
			expect(node.statuses.at(-1)).toBe(false);
		};

		it("the thread reports idle once claims that could not be released are gone", async () => {
			const { node, ws } = await yieldForBackgroundResult(refuseRelease);
			await waitFor(node.retrying, "release refused");
			await node.cancel();
			await node.flush(ws);
			expect(node.statuses.at(-1)).toBe(true);

			node.db.run("DROP TRIGGER no_release");
			await node.recovered();
			await node.flush(ws);
			expect(node.backend.turns).toHaveLength(2);
			expect(node.statuses.at(-1)).toBe(false);
			expect(node.openTurns()).toEqual([]);
			await nextTurnReadsBoth(node, ws);
		}, 20_000);

		it("the thread reports idle when the cancel lands before the next claim", async () => {
			let cancelled = false;
			const { node, ws } = await yieldForBackgroundResult((n) => {
				n.hooks.afterYield = async () => {
					await n.cancel();
					cancelled = true;
				};
			});
			await waitFor(() => cancelled, "cancelled after the yield");
			await node.quiet();
			await node.flush(ws);
			expect(node.backend.turns).toHaveLength(2);
			expect(node.statuses.at(-1)).toBe(false);
			expect(node.openTurns()).toEqual([]);
			await nextTurnReadsBoth(node, ws);
		}, 20_000);

		it("a scheduled run live on the thread keeps its running status", async () => {
			const { node, ws } = await yieldForBackgroundResult(refuseRelease);
			await waitFor(node.retrying, "release refused");
			await node.cancel();
			// What the scheduler does around a run.
			const release = holdBackgroundWakes(node.db, node.threadId);
			const scheduled = startThreadRun(node.db, node.eventBus, node.threadId);
			scheduled.thinking();

			node.db.run("DROP TRIGGER no_release");
			await node.recovered();
			await node.flush(ws);
			expect(node.statuses.at(-1)).toBe(true);
			expect(node.openTurns()).toEqual([]);

			release();
			scheduled.end();
			await nextTurnReadsBoth(node, ws);
		}, 20_000);

		it("a scheduled run that ends before the next claim does not report idle (#981)", async () => {
			let during: boolean[] | undefined;
			const { node, ws } = await yieldForBackgroundResult((n) => {
				n.hooks.afterYield = async () => {
					n.hooks.afterYield = undefined;
					const satellite = n.received.get("a")?.ws as WebSocket;
					await n.flush(satellite);
					n.statuses.length = 0;
					n.startTask();
					await waitFor(() => n.backend.turns.length === 3, "scheduled run is live");
					await n.taskEnded();
					await n.flush(satellite);
					during = [...n.statuses];
				};
			});
			await waitFor(() => during !== undefined, "scheduled run ended after the yield");
			await node.quiet();
			await node.flush(ws);
			expect(during).not.toContain(false);
			expect(node.backend.turns).toHaveLength(4);
			expect(node.statuses.filter((active) => !active)).toHaveLength(1);
			expect(node.statuses.at(-1)).toBe(false);
		}, 20_000);

		for (const how of ["beginDrain", "stop"] as const) {
			it(`the thread reports idle when ${how} drops the retry it was waiting for (#981)`, async () => {
				const { node, ws } = await yieldForBackgroundResult(refuseRelease);
				await waitFor(node.retrying, "release refused");
				await node.flush(ws);
				expect(node.statuses.at(-1)).toBe(true);
				node.executor[how]();
				await node.flush(ws);
				expect(node.statuses.at(-1)).toBe(false);
			}, 20_000);
		}

		it("the thread reports idle when a turn yields into a drain (#981)", async () => {
			const { node, ws } = await yieldForBackgroundResult((n) => {
				n.hooks.afterYield = async () => n.executor.beginDrain();
			});
			await node.executorIdle();
			await node.flush(ws);
			expect(node.backend.turns).toHaveLength(2);
			expect(node.statuses.at(-1)).toBe(false);
		}, 20_000);
	});

	describe("when an ordinary turn and a scheduled run overlap (#981)", () => {
		/** Start both, in this order. Each waits for the model until it is released. */
		const overlap = async (order: "task first" | "turn first") => {
			const node = await startNode([]);
			const ws = await node.connect();
			const releases: Array<() => void> = [];
			node.backend.beforeReply = () => new Promise<void>((resolve) => releases.push(resolve));
			cleanups.push(() => {
				for (const release of releases) release();
			});
			let task = "";
			const starts = [
				() => {
					task = node.startTask();
				},
				node.sendUserMessage,
			];
			if (order === "turn first") starts.reverse();
			for (const [i, start] of starts.entries()) {
				start();
				await waitFor(() => releases.length === i + 1, `run ${i + 1} is waiting for the model`);
			}
			await node.flush(ws);
			node.statuses.length = 0;
			const [first, second] = releases as [() => void, () => void];
			const [releaseTask, releaseTurn] = order === "task first" ? [first, second] : [second, first];
			return {
				node,
				task,
				endTask: async () => {
					releaseTask();
					await node.taskEnded();
					await node.flush(ws);
				},
				releaseTurn,
				turnEnded: async () => {
					await node.executorIdle();
					await node.flush(ws);
				},
				connect: node.connect,
			};
		};
		type Overlap = Awaited<ReturnType<typeof overlap>>;

		const turnEndings: Record<string, (run: Overlap) => void | Promise<void>> = {
			completes: (run) => run.releaseTurn(),
			throws: (run) => {
				run.node.hooks.afterTurn = () => {
					throw new Error("turn failed");
				};
				run.releaseTurn();
			},
			"is cancelled": async (run) => {
				await run.node.cancel();
				run.releaseTurn();
			},
		};
		for (const order of ["task first", "turn first"] as const) {
			for (const [ending, end] of Object.entries(turnEndings)) {
				it(`${order}: a turn that ${ending} leaves the scheduled run's status`, async () => {
					const run = await overlap(order);
					await end(run);
					await run.turnEnded();
					expect(run.node.statuses).not.toContain(false);
					expect(await run.node.statusApi()).toEqual({ active: true, state: "thinking" });

					await run.endTask();
					expect(run.node.statuses).toEqual([false]);
					expect(await run.node.statusApi()).toEqual({ active: false, state: "idle" });
				}, 20_000);
			}
		}

		const taskEndings: Record<string, (run: Overlap) => void> = {
			completes: () => {},
			throws: (run) => {
				run.node.hooks.afterTask = () => {
					throw new Error("task failed");
				};
			},
			"was evicted": (run) => {
				run.node.db.run("UPDATE tasks SET status = 'failed', lease_id = NULL WHERE id = ?", [
					run.task,
				]);
			},
		};
		for (const [ending, prepare] of Object.entries(taskEndings)) {
			it(`a scheduled run that ${ending} leaves the turn's status`, async () => {
				const run = await overlap("turn first");
				prepare(run);
				await run.endTask();
				expect(run.node.statuses).not.toContain(false);
				expect(await run.node.statusApi()).toEqual({ active: true, state: "thinking" });
				// A client that subscribes now is told the thread is running.
				await run.connect("other");
				await waitFor(() => run.node.statuses.length > 0, "status seeded");
				expect(run.node.statuses).toEqual([true]);
				run.node.statuses.length = 0;

				run.releaseTurn();
				await run.turnEnded();
				await waitFor(() => run.node.statuses.length >= 2, "both clients told");
				expect(run.node.statuses).toEqual([false, false]);
				expect(await run.node.statusApi()).toEqual({ active: false, state: "idle" });
			}, 20_000);
		}
	});

	it("after a restart, a satellite has the full limit to return and then keeps its call", async () => {
		const { node, db, b } = await restartWithTwoSatellites();
		// The call was sent long before the restart; its wait starts at the restart.
		await scanRan(db);
		expect(getClientToolCallStatus(db, b)).toBe("pending");

		await node.connect("other");
		await waitFor(() => node.received.has("b"), "call redelivered");
		ageCall(db, b);
		await scanRan(db);
		expect(getClientToolCallStatus(db, b)).toBe("processing");
		expect(node.backend.turns).toHaveLength(0);

		await node.answer("b");
		expect(node.backend.turns).toHaveLength(1);
		expect(node.backend.turns[0]).toContain("BYTES-b");
	}, 20_000);
});
