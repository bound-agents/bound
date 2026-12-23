/**
 * #702: a scheduler-fired, workspace-bound task runs its session's client tools
 * end to end, with no interactive user turn. Each case drives the real
 * `Scheduler`, `MainAgentLoop`, WS handler, and `resolveThreadClientTools`
 * wiring against a scripted model backend:
 *
 *   - local session: the workspace satellite is connected to the firing host's
 *     web server (`initServer`). The first turn sees the session tools and the
 *     firing retains its identity, prompt, and lease across the tool wait (#703).
 *   - remote session: the satellite lives on another live host. The firing
 *     host relays the call (`client_tool` durable work) and the result returns
 *     to the same scheduler run, which continues with it.
 *   - unbound control: a task with no workspace binding gets no session tools
 *     even while a workspace satellite is connected.
 *
 * Placement follows `tasks.requires`, not the workspace binding: in the remote
 * case the task is pinned to the firing host while the workspace is served
 * elsewhere, and the session host's scheduler never claims it.
 */

import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { type AgentLoopConfig, MainAgentLoop, RelayProcessor, Scheduler } from "@bound/agent";
import type { AppContext } from "@bound/core";
import {
	advertiseWorkspaceSession,
	applyMetricsSchema,
	applySchema,
	insertDurableWork,
	setTaskWorkspaceBinding,
} from "@bound/core";
import type { LLMBackend, StreamChunk } from "@bound/llm";
import { ModelRouter } from "@bound/llm";
import { TypedEventEmitter } from "@bound/shared";
import { createWebSocketHandler } from "@bound/web";
import type { ServerWebSocket } from "bun";
import { initServer, resolveThreadClientTools } from "../server.js";

const MODEL = "test-model";
const RESULT = "SATELLITE-BYTES-702";
const TASK_PROMPT = "Keep the scheduler's errand instructions across the workspace tool call.";
const LOCAL_SITE = "laptop-site";
const SESSION_SITE = "msi-site";

const READ_TOOL = {
	type: "function" as const,
	function: {
		name: "boundless_read",
		description: "read",
		parameters: { type: "object", properties: { target: { type: "string" } } },
	},
};

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const sandbox = { exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }) };

async function waitFor(condition: () => boolean, message: string, timeoutMs = 10_000) {
	const deadline = Date.now() + timeoutMs;
	while (!condition()) {
		if (Date.now() >= deadline) throw new Error(`waitFor timed out: ${message}`);
		await new Promise((r) => setTimeout(r, 10));
	}
}

/**
 * Calls `boundless_read` on `target` once, the first time it is offered the
 * tool, then answers in text. A request that carries the satellite's bytes
 * answers "read it", so a turn that saw the result is distinguishable.
 * Agent-loop turns always carry a `tools` key (possibly undefined when no
 * tools are offered); thread-summary and memory-extraction requests never do,
 * so `agentTurns` counts only inference the loop drove.
 */
class ScriptedBackend implements LLMBackend {
	requests: Array<{ tools: string[]; messages: string; system: string; agentTurn: boolean }> = [];
	private called = false;
	constructor(private readonly target: string) {}

	get agentTurns() {
		return this.requests.filter((r) => r.agentTurn);
	}

	async *chat(params?: {
		messages?: unknown;
		system?: string;
		tools?: Array<{ function: { name: string } }>;
	}): AsyncGenerator<StreamChunk> {
		const tools = (params?.tools ?? []).map((t) => t.function.name);
		const messages = JSON.stringify(params?.messages ?? null);
		this.requests.push({
			tools,
			messages,
			system: params?.system ?? "",
			agentTurn: params !== undefined && "tools" in params,
		});
		const sawResult = messages.includes(RESULT);
		if (!sawResult && !this.called && tools.includes("boundless_read")) {
			this.called = true;
			const id = `call-${randomUUID()}`;
			yield { type: "tool_use_start", id, name: "boundless_read" };
			yield {
				type: "tool_use_args",
				id,
				partial_json: JSON.stringify({ target: this.target, file_path: "package.json" }),
			};
			yield { type: "tool_use_end", id };
		} else {
			yield { type: "text", content: sawResult ? "read it" : "nothing to read" };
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
			max_context: 8000,
		};
	}
}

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

function makeAppContext(db: Database, siteId: string, hostName: string): AppContext {
	return {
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
		eventBus: new TypedEventEmitter(),
		logger,
		siteId,
		hostName,
	} as unknown as AppContext;
}

/** A due deferred task (system-owned) whose model hint is the scripted backend. */
function insertTask(
	db: Database,
	threadId: string,
	requires: string | null,
	id: string = randomUUID(),
	systemPromptAddition: string | null = null,
): string {
	const now = new Date().toISOString();
	const due = new Date(Date.now() - 60_000).toISOString();
	db.run(
		`INSERT INTO tasks (
			id, type, status, trigger_spec, payload, thread_id, next_run_at,
			run_count, no_history, inject_mode, require_success, alert_threshold,
			consecutive_failures, event_depth, no_quiescence, created_at, created_by,
			modified_at, deleted, requires, model_hint, owner_user_id, system_prompt_addition
		) VALUES (?, 'deferred', 'pending', '{"type":"deferred"}', 'read package.json', ?, ?,
			0, 0, 'results', 0, 5, 0, 0, 0, ?, 'system', ?, 0, ?, ?, 'system', ?)`,
		[id, threadId, due, now, now, requires, MODEL, systemPromptAddition],
	);
	return id;
}

function taskStatus(db: Database, taskId: string): string | undefined {
	return (
		db.query("SELECT status FROM tasks WHERE id = ?").get(taskId) as { status: string } | null
	)?.status;
}

function toolResultRows(db: Database, threadId: string) {
	return db
		.query(
			"SELECT id, content, metadata FROM messages WHERE thread_id = ? AND role = 'tool_result' AND deleted = 0",
		)
		.all(threadId) as Array<{ id: string; content: string; metadata: string | null }>;
}

function assistantTextCount(db: Database, threadId: string, text: string): number {
	const row = db
		.query(
			"SELECT COUNT(*) AS n FROM messages WHERE thread_id = ? AND role = 'assistant' AND content LIKE ? AND deleted = 0",
		)
		.get(threadId, `%${text}%`) as { n: number };
	return row.n;
}

/** client_tool / client_result rows still pending or claimed. */
function inFlightClientRelayRows(db: Database) {
	return db
		.query(
			"SELECT kind, claim_state FROM durable_work WHERE kind IN ('client_tool', 'client_result') AND claim_state IN ('pending', 'processing', 'transferring')",
		)
		.all() as Array<{ kind: string; claim_state: string }>;
}

/**
 * Give a duplicate continuation, replayed call, or late scheduler poll time to
 * surface before the exactly-once assertions run (many 10ms poll intervals).
 */
const settle = () => new Promise((r) => setTimeout(r, 300));

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
	for (const fn of cleanups.splice(0).reverse()) await fn();
});

// ---------------------------------------------------------------------------
// Local session and unbound control: one host, real initServer + WS socket.
// ---------------------------------------------------------------------------

interface LocalNode {
	db: Database;
	backend: ScriptedBackend;
	resolverCalls: string[];
	satelliteCalls: Array<Record<string, unknown>>;
	replyToToolCall(frame: Record<string, unknown>): void;
	disconnectSatellite(): void;
}

async function startLocalNode(): Promise<LocalNode> {
	const db = makeDb();
	seedHost(db, LOCAL_SITE, "laptop");
	const appContext = makeAppContext(db, LOCAL_SITE, "laptop");
	const backend = new ScriptedBackend("bound@laptop");
	const router = new ModelRouter(new Map([[MODEL, backend]]), MODEL);
	const agentLoopFactory = Object.assign(
		(config: AgentLoopConfig) => new MainAgentLoop(appContext, sandbox, router, config),
		{ createAuxLoopRunner: () => undefined },
	);
	const relayProcessor = {
		setAgentLoopFactory() {},
		setThreadExecutor() {},
		setWsRegistry() {},
		setPlatformMcpRegistry() {},
	};
	const server = await initServer({
		appContext,
		modelRouter: router,
		agentLoopFactory,
		keyManager: undefined,
		keyring: undefined,
		hubSiteId: undefined,
		clusterFsObj: null,
		relayProcessor,
		oauthMcpBridge: null,
		getMcpAppAccessToken: null,
		ports: { webPort: 0, syncPort: 0, webHost: "localhost", syncHost: "localhost" },
	} as never);
	cleanups.push(async () => {
		server.handleMessageTracker.stopWatchdog?.();
		server.stopScanIntervals();
		server.stopLeaderElections();
		await server.webServer?.stop();
		// Let an in-flight continuation settle before the DB closes.
		await waitFor(() => server.threadExecutor.activeThreads.size === 0, "executor drained");
		db.close();
	});
	const registry = server.webServer?.wsRegistry;
	if (!registry || !server.webServer) throw new Error("web server did not start");

	// Hold the reply until the test has sampled accounting while the tool is outstanding.
	const satelliteCalls: Array<Record<string, unknown>> = [];
	const ws = new WebSocket(`ws://localhost:${server.webServer.port()}/ws`);
	await new Promise<void>((resolve, reject) => {
		ws.onopen = () => resolve();
		ws.onerror = () => reject(new Error("satellite socket failed to open"));
	});
	cleanups.push(() => ws.close());
	ws.onmessage = (event) => {
		const frame = JSON.parse(String(event.data)) as Record<string, unknown>;
		if (frame.type === "tool:call") satelliteCalls.push(frame);
	};
	const replyToToolCall = (frame: Record<string, unknown>) => {
		ws.send(
			JSON.stringify({
				type: "tool:result",
				call_id: frame.call_id,
				thread_id: frame.thread_id,
				content: RESULT,
			}),
		);
	};
	ws.send(JSON.stringify({ type: "session:configure", tools: [READ_TOOL] }));
	ws.send(JSON.stringify({ type: "workspace:register", name: "bound" }));
	await waitFor(
		() =>
			db
				.query("SELECT 1 FROM cluster_config WHERE key LIKE 'workspace_session:%' AND deleted = 0")
				.get() !== null,
		"workspace advertised",
	);

	const resolverCalls: string[] = [];
	const scheduler = new Scheduler(
		appContext,
		(config) => new MainAgentLoop(appContext, sandbox, router, config),
		{
			clientToolResolver: (threadId) => {
				resolverCalls.push(threadId);
				return resolveThreadClientTools(registry, threadId);
			},
		},
	);
	const handle = scheduler.start(10);
	cleanups.push(async () => {
		handle.stop();
		ws.close();
		await waitFor(() => handle.activeTaskCount === 0, "scheduler drained");
	});

	return {
		db,
		backend,
		resolverCalls,
		satelliteCalls,
		replyToToolCall,
		disconnectSatellite: () => ws.close(),
	};
}

describe("scheduler-fired workspace tools end to end (#702)", () => {
	it("local session: the firing retains task identity and prompt and completes only after the tool wait (#703)", async () => {
		const node = await startLocalNode();
		const threadId = randomUUID();
		const taskId = insertTask(node.db, threadId, null, randomUUID(), TASK_PROMPT);
		setTaskWorkspaceBinding(node.db, taskId, "bound@laptop", LOCAL_SITE);

		const accounting = node.db.query<
			{ status: string; run_count: number; last_run_at: string | null; result: string | null },
			[string]
		>("SELECT status, run_count, last_run_at, result FROM tasks WHERE id = ?");
		await waitFor(() => node.satelliteCalls.length > 0, "satellite received the call");
		const duringWait = accounting.get(taskId);
		const call = node.satelliteCalls[0];
		if (!call) throw new Error("missing satellite call");
		node.replyToToolCall(call);
		await waitFor(() => assistantTextCount(node.db, threadId, "read it") > 0, "continuation ran");
		await waitFor(() => taskStatus(node.db, taskId) === "completed", "task completed");
		await settle();

		expect(node.resolverCalls).toContain(threadId);
		// The firing's first turn already carries the session tools.
		expect(node.backend.agentTurns[0]?.tools).toContain("boundless_read");
		expect(node.satelliteCalls).toHaveLength(1);
		expect(node.satelliteCalls[0]).toMatchObject({
			thread_id: threadId,
			tool_name: "boundless_read",
		});
		// The continuation saw the satellite's bytes and still had the tools.
		const continued = node.backend.agentTurns.find((r) => r.messages.includes(RESULT));
		expect(continued?.tools).toContain("boundless_read");
		const turns = node.db
			.query<{ task_id: string | null }, [string]>(
				"SELECT task_id FROM turns WHERE thread_id = ? AND deleted = 0",
			)
			.all(threadId);
		expect({
			turns,
			promptPresent: node.backend.agentTurns.map((r) =>
				`${r.system}\n${r.messages}`.includes(TASK_PROMPT),
			),
			duringWait,
		}).toEqual({
			turns: [{ task_id: taskId }, { task_id: taskId }],
			promptPresent: [true, true],
			duringWait: { status: "running", run_count: 0, last_run_at: null, result: null },
		});
		// Exactly once: one tool-call request, one continuation, one final answer.
		expect(node.backend.agentTurns).toHaveLength(2);
		expect(assistantTextCount(node.db, threadId, "read it")).toBe(1);
		expect(assistantTextCount(node.db, threadId, "nothing to read")).toBe(0);
		const rows = toolResultRows(node.db, threadId);
		expect(rows).toHaveLength(1);
		expect(rows[0]?.content).toContain(RESULT);
		expect(JSON.parse(rows[0]?.metadata ?? "{}")).toMatchObject({ target_host: "bound@laptop" });
		const completed = accounting.get(taskId);
		expect(completed).toMatchObject({
			status: "completed",
			run_count: 1,
			last_run_at: expect.any(String),
		});
		expect(JSON.parse(completed?.result ?? "null")).toMatchObject({
			toolCallsMade: 1,
			messagesCreated: 2,
		});
	}, 30_000);

	it("local session: disconnect settles the outstanding tool in the original firing", async () => {
		const node = await startLocalNode();
		const threadId = randomUUID();
		const taskId = insertTask(node.db, threadId, null, randomUUID(), TASK_PROMPT);
		setTaskWorkspaceBinding(node.db, taskId, "bound@laptop", LOCAL_SITE);

		await waitFor(() => node.satelliteCalls.length === 1, "satellite received the call");
		node.disconnectSatellite();
		await waitFor(
			() => taskStatus(node.db, taskId) === "completed",
			"task processed the disconnect",
		);
		await settle();

		const rows = toolResultRows(node.db, threadId);
		expect(rows).toHaveLength(1);
		expect(rows[0]?.content).toContain("client disconnected");
		expect(node.backend.agentTurns).toHaveLength(2);
		expect(node.backend.agentTurns[1]?.messages).toContain("client disconnected");
		expect(node.db.query("SELECT task_id FROM turns WHERE thread_id = ?").all(threadId)).toEqual([
			{ task_id: taskId },
			{ task_id: taskId },
		]);
	}, 30_000);

	// #805: a task with no workspace binding is offered the live satellites and
	// reaches the headless workspace by `target`, with no session prompts.
	it("unbound task: offered the live satellite, its targeted call runs there", async () => {
		const node = await startLocalNode();
		const threadId = randomUUID();
		const taskId = insertTask(node.db, threadId, null);

		await waitFor(() => node.satelliteCalls.length > 0, "satellite received the call");
		const call = node.satelliteCalls[0];
		if (!call) throw new Error("missing satellite call");
		node.replyToToolCall(call);
		await waitFor(() => assistantTextCount(node.db, threadId, "read it") > 0, "continuation ran");
		await waitFor(() => taskStatus(node.db, taskId) === "completed", "task completed");
		await settle();

		expect(node.resolverCalls).toContain(threadId);
		expect(node.backend.agentTurns[0]?.tools).toContain("boundless_read");
		expect(node.satelliteCalls).toHaveLength(1);
		expect(node.satelliteCalls[0]).toMatchObject({
			thread_id: threadId,
			tool_name: "boundless_read",
		});
		const rows = toolResultRows(node.db, threadId);
		expect(rows).toHaveLength(1);
		expect(rows[0]?.content).toContain(RESULT);
		expect(assistantTextCount(node.db, threadId, "read it")).toBe(1);
		expect(taskStatus(node.db, taskId)).toBe("completed");
	}, 30_000);

	// -------------------------------------------------------------------------
	// Remote session: the satellite is on another host. Two databases, a pump
	// standing in for the durable_work spool transport.
	// -------------------------------------------------------------------------

	/** Move pending durable rows addressed to `target` from one database to the other. */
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

	it("remote session: the call relays to the session host and its result reaches the same run; requires keeps placement", async () => {
		const producerDb = makeDb();
		const sessionDb = makeDb();
		cleanups.push(
			() => producerDb.close(),
			() => sessionDb.close(),
		);
		for (const db of [producerDb, sessionDb]) {
			seedHost(db, LOCAL_SITE, "laptop");
			seedHost(db, SESSION_SITE, "MSI");
		}

		// Session host: real WS handler + relay processor with a simulated
		// headless workspace satellite.
		const sessionBus = new TypedEventEmitter();
		const sessionHandler = createWebSocketHandler({
			eventBus: sessionBus,
			db: sessionDb,
			siteId: SESSION_SITE,
			defaultUserId: "operator",
		});
		cleanups.push(() => sessionHandler.cleanup());
		const frames: Array<Record<string, unknown>> = [];
		const socket = {
			readyState: 1,
			send(message: string) {
				frames.push(JSON.parse(message));
			},
		} as unknown as ServerWebSocket<unknown>;
		sessionHandler.open(socket);
		sessionHandler.message(
			socket,
			JSON.stringify({ type: "session:configure", tools: [READ_TOOL] }),
		);
		sessionHandler.message(socket, JSON.stringify({ type: "workspace:register", name: "bound" }));
		const processor = new RelayProcessor(
			sessionDb,
			SESSION_SITE,
			new Map(),
			new ModelRouter(new Map([[MODEL, new ScriptedBackend("unused")]]), MODEL),
			logger as never,
			sessionBus,
		);
		processor.setWsRegistry(sessionHandler.registry);
		const processorHandle = processor.start(10);
		cleanups.push(() => processorHandle.stop());

		// The session host's workspace advertisement, as synced to the producer.
		advertiseWorkspaceSession(producerDb, {
			siteId: SESSION_SITE,
			connectionId: "conn-msi",
			name: "bound",
			hostName: "MSI",
			clientTools: JSON.stringify([READ_TOOL]),
		});

		const answered = new Set<string>();
		const pumpTimer = setInterval(() => {
			pump(producerDb, sessionDb, SESSION_SITE);
			pump(sessionDb, producerDb, LOCAL_SITE);
			for (const frame of frames) {
				const callId = String(frame.call_id);
				if (frame.type !== "tool:call" || answered.has(callId)) continue;
				answered.add(callId);
				sessionHandler.message(
					socket,
					JSON.stringify({
						type: "tool:result",
						call_id: callId,
						thread_id: frame.thread_id,
						content: RESULT,
					}),
				);
			}
		}, 10);
		cleanups.push(() => clearInterval(pumpTimer));

		// The task is pinned to the producer; its workspace is served by MSI.
		const threadId = randomUUID();
		const requires = JSON.stringify({ host: "laptop" });
		const taskId = insertTask(producerDb, threadId, requires);
		setTaskWorkspaceBinding(producerDb, taskId, "bound@MSI", LOCAL_SITE);
		// The same synced rows on the session host, whose scheduler must not claim it.
		const sessionTaskId = insertTask(sessionDb, threadId, requires, taskId);
		setTaskWorkspaceBinding(sessionDb, taskId, "bound@MSI", LOCAL_SITE);
		const sessionLoops: AgentLoopConfig[] = [];
		const sessionScheduler = new Scheduler(
			makeAppContext(sessionDb, SESSION_SITE, "MSI"),
			(config) => {
				sessionLoops.push(config);
				throw new Error("the session host must not run a task pinned elsewhere");
			},
			{ clientToolResolver: (t) => resolveThreadClientTools(sessionHandler.registry, t) },
		);
		const sessionSchedulerHandle = sessionScheduler.start(10);
		cleanups.push(() => sessionSchedulerHandle.stop());

		// Producer: real scheduler + loop, no local connection for the satellite.
		const producerCtx = makeAppContext(producerDb, LOCAL_SITE, "laptop");
		const producerHandler = createWebSocketHandler({
			eventBus: producerCtx.eventBus,
			db: producerDb,
			siteId: LOCAL_SITE,
			defaultUserId: "operator",
		});
		cleanups.push(() => producerHandler.cleanup());
		const backend = new ScriptedBackend("bound@MSI");
		const router = new ModelRouter(new Map([[MODEL, backend]]), MODEL);
		const runs: AgentLoopConfig[] = [];
		const scheduler = new Scheduler(
			producerCtx,
			(config) => {
				runs.push(config);
				return new MainAgentLoop(producerCtx, sandbox, router, config);
			},
			{ clientToolResolver: (t) => resolveThreadClientTools(producerHandler.registry, t) },
		);
		const handle = scheduler.start(10);
		cleanups.push(() => handle.stop());

		await waitFor(() => taskStatus(producerDb, taskId) === "completed", "task completed", 15_000);
		await settle();

		// One run on the pinned host, with relay-only session tools.
		expect(runs).toHaveLength(1);
		expect(runs[0]?.connectionId).toBeUndefined();
		expect([...(runs[0]?.clientTools?.keys() ?? [])]).toEqual(["boundless_read"]);
		expect(backend.agentTurns[0]?.tools).toContain("boundless_read");
		// One dispatch reached the satellite: no replayed tool:call frames.
		expect(frames.filter((f) => f.type === "tool:call")).toHaveLength(1);
		expect(answered.size).toBe(1);
		// The same run continued with the satellite's bytes, exactly once.
		expect(backend.agentTurns).toHaveLength(2);
		expect(backend.agentTurns[1]?.messages).toContain(RESULT);
		expect(assistantTextCount(producerDb, threadId, "read it")).toBe(1);
		expect(assistantTextCount(producerDb, threadId, "nothing to read")).toBe(0);
		// The relay round trip left nothing in flight on either host.
		expect(inFlightClientRelayRows(producerDb)).toEqual([]);
		expect(inFlightClientRelayRows(sessionDb)).toEqual([]);
		// Exactly one tool_result row cluster-wide, written by the session host.
		expect(toolResultRows(producerDb, threadId)).toHaveLength(0);
		const sessionRows = toolResultRows(sessionDb, threadId);
		expect(sessionRows).toHaveLength(1);
		expect(JSON.parse(sessionRows[0]?.metadata ?? "{}")).toMatchObject({
			target_host: "bound@MSI",
		});
		// Placement: the session host never claimed the task.
		expect(sessionLoops).toHaveLength(0);
		expect(taskStatus(sessionDb, sessionTaskId)).toBe("pending");
	}, 30_000);
});
