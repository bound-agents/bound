/**
 * #950: a background aux whose client call a restart cut off reruns once from
 * its seed and reports once. The old call settling later must not run the
 * errand again. A first server is "killed" by copying its database while the
 * call is on the satellite; a second one boots from the copy. Both use the real
 * dispatcher, WS handler and aux loop, with a scripted model.
 */

import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { type MainAgentLoop, Scheduler } from "@bound/agent";
import type { AppContext } from "@bound/core";
import {
	applyMetricsSchema,
	applySchema,
	enqueueMessage,
	enqueueNotification,
	enqueueToolResult,
	findBackgroundPlaceholderDeliveryState,
	getClientToolCallStatus,
	hasPending,
	insertRow,
	resetProcessingClientToolCalls,
	resetProcessingDurableWork,
	resolveDeferredToolResult,
} from "@bound/core";
import type { LLMBackend, StreamChunk } from "@bound/llm";
import { ModelRouter } from "@bound/llm";
import { createClusterFs } from "@bound/sandbox";
import {
	BOUND_NAMESPACE,
	deterministicUUID,
	MAX_TOOL_RESULT_BYTES,
	TypedEventEmitter,
} from "@bound/shared";
import { createAgentLoopFactory } from "../agent-factory.js";
import { initServer, resolveThreadClientTools } from "../server.js";

const MODEL = "test-model";
const SITE = "laptop-site";
const PARENT = "parent-thread";
const AUX = "aux-thread";
const AGENT = "aux-agent";
const PARENT_CALL = "parent-call";
const ERRAND = "AUX-ERRAND";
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
const logger = { debug() {}, info() {}, warn() {}, error() {} };

async function waitFor(condition: () => boolean, message: string, timeoutMs = 5_000) {
	const deadline = Date.now() + timeoutMs;
	while (!condition()) {
		if (Date.now() >= deadline) throw new Error(`waitFor timed out: ${message}`);
		await new Promise((r) => setTimeout(r, 10));
	}
}

/** Counts aux turns. The first one calls the satellite when `callFirst` is set. */
class ScriptedBackend implements LLMBackend {
	auxTurns: string[] = [];
	/** Awaited before each aux reply, so a test can hold an errand mid-run. */
	gate: Promise<void> | null = null;
	constructor(private readonly callFirst: boolean) {}

	async *chat(params?: { messages?: unknown }): AsyncGenerator<StreamChunk> {
		const messages = JSON.stringify(params?.messages ?? null);
		const auxTurn = params !== undefined && "tools" in params && messages.includes(ERRAND);
		if (auxTurn) this.auxTurns.push(messages);
		if (auxTurn && this.callFirst && this.auxTurns.length === 1) {
			yield { type: "tool_use_start", id: "old-call", name: "boundless_shell" };
			yield {
				type: "tool_use_args",
				id: "old-call",
				partial_json: JSON.stringify({ target: "bound@laptop", command: "deploy" }),
			};
			yield { type: "tool_use_end", id: "old-call" };
		} else {
			if (auxTurn) await this.gate;
			yield { type: "text", content: auxTurn ? `report-${this.auxTurns.length}` : "ok" };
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

/** A parent with a background placeholder, and the aux errand that will fill it. */
function makeDb(): Database {
	const db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	const now = new Date().toISOString();
	db.run(
		"INSERT INTO hosts (site_id, host_name, platforms, work_spool_capable, online_at, modified_at, deleted) VALUES (?, 'laptop', '[]', 1, ?, ?, 0)",
		[SITE, now, now],
	);
	insertRow(
		db,
		"agents",
		{
			id: AGENT,
			name: "worker",
			persona: "worker",
			tools: null,
			model_hint: null,
			created_at: now,
			modified_at: now,
			deleted: 0,
		},
		SITE,
	);
	for (const [id, agentId, parentId] of [
		[PARENT, null, null],
		[AUX, AGENT, PARENT],
	]) {
		insertRow(
			db,
			"threads",
			{
				id,
				// The host operator: users.id of allowlist.default_web_user.
				user_id: deterministicUUID(BOUND_NAMESPACE, "operator"),
				interface: agentId ? "aux" : "boundless",
				host_origin: "laptop",
				color: 0,
				title: "t",
				created_at: now,
				modified_at: now,
				last_message_at: now,
				deleted: 0,
				agent_id: agentId,
				parent_thread_id: parentId,
			},
			SITE,
		);
	}
	const message = (row: Record<string, unknown>) =>
		insertRow(
			db,
			"messages",
			{
				model_id: null,
				tool_name: null,
				created_at: now,
				modified_at: now,
				host_origin: "laptop",
				deleted: 0,
				exit_code: null,
				...row,
			},
			SITE,
		);
	message({
		id: "placeholder",
		thread_id: PARENT,
		role: "tool_result",
		content: "[running in background]",
		tool_name: PARENT_CALL,
		metadata: JSON.stringify({ background: true, aux_thread: AUX }),
	});
	message({
		id: "seed",
		thread_id: AUX,
		role: "user",
		content: ERRAND,
		metadata: JSON.stringify({ background_parent: { thread_id: PARENT, call_id: PARENT_CALL } }),
	});
	return db;
}

async function startNode(
	db: Database,
	backend: LLMBackend,
	opts: { noAuxRunner?: boolean; logger?: typeof logger } = {},
) {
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
		logger: opts.logger ?? logger,
		siteId: SITE,
		hostName: "laptop",
	} as unknown as AppContext;
	const router = new ModelRouter(new Map([[MODEL, backend]]), MODEL);
	let reports = 0;
	eventBus.on("aux:completed", () => reports++);
	const agentLoopFactory = createAgentLoopFactory(
		appContext,
		router,
		undefined,
		createClusterFs({ db, siteId: SITE }),
	);
	if (opts.noAuxRunner) agentLoopFactory.createAuxLoopRunner = undefined as never;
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
	} as never);
	const web = server.webServer;
	if (!web) throw new Error("web server did not start");
	const idle = () => server.threadExecutor.activeThreads.size === 0;
	cleanups.push(async () => {
		server.handleMessageTracker.stopWatchdog?.();
		server.stopScanIntervals();
		server.stopLeaderElections();
		await web.stop();
		await waitFor(idle, "executor drained");
		db.close();
	});

	const received: string[] = [];
	const sessions = () =>
		(db.query("SELECT COUNT(*) AS c FROM client_sessions WHERE deleted = 0").get() as { c: number })
			.c;
	const connect = async (name: "bound" | "other") => {
		const ws = new WebSocket(`ws://localhost:${web.port()}/ws`);
		ws.onmessage = (event) => {
			const frame = JSON.parse(String(event.data)) as { type: string; call_id: string };
			if (frame.type === "tool:call") received.push(frame.call_id);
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
		ws.send(JSON.stringify({ type: "thread:subscribe", thread_id: PARENT }));
		await waitFor(() => sessions() === before + 1, "session recorded");
		return ws;
	};
	const answer = (ws: WebSocket) =>
		ws.send(
			JSON.stringify({
				type: "tool:result",
				call_id: "old-call",
				thread_id: AUX,
				content: "deployed",
			}),
		);
	/** No turn is running or due on any thread; a premature run has recorded itself by then. */
	const duePending = () =>
		(
			db
				.query(
					"SELECT COUNT(*) AS c FROM durable_work WHERE kind = 'dispatch_message' AND claim_state = 'pending' AND json_extract(payload, '$.event_type') != 'client_tool_call'",
				)
				.get() as { c: number }
		).c;
	const quiet = () => waitFor(() => idle() && duePending() === 0, "server quiet");
	return {
		db,
		eventBus,
		router,
		received,
		connect,
		answer,
		quiet,
		idle,
		reports: () => reports,
		url: () => `http://localhost:${web.port()}`,
		backgroundTools: agentLoopFactory.backgroundTools,
		parentLocked: () => server.threadExecutor.isActive(PARENT),
		/** Fire one due task on the parent thread through the real scheduler. */
		schedule: (factory: ConstructorParameters<typeof Scheduler>[1] = agentLoopFactory) => {
			const past = new Date(Date.now() - 60_000).toISOString();
			db.run(
				`INSERT INTO tasks (id, type, status, trigger_spec, payload, thread_id, next_run_at, run_count,
					no_history, inject_mode, require_success, alert_threshold, consecutive_failures, event_depth,
					no_quiescence, created_at, created_by, modified_at, deleted, model_hint, owner_user_id)
				 VALUES ('task', 'deferred', 'pending', '{"type":"deferred"}', 'GO', ?1, ?2, 0,
					0, 'results', 0, 5, 0, 0, 0, ?2, 'system', ?2, 0, ?3, 'system')`,
				[PARENT, past, MODEL],
			);
			const scheduler = new Scheduler(appContext, factory, {
				clientToolResolver: (threadId) => resolveThreadClientTools(web.wsRegistry, threadId),
			});
			const handle = scheduler.start(10);
			cleanups.push(async () => {
				handle.stop();
				await waitFor(() => handle.activeTaskCount === 0, "scheduler drained");
			});
		},
		taskStatus: () =>
			(db.query("SELECT status FROM tasks WHERE id = 'task'").get() as { status: string }).status,
	};
}

function oldCall(db: Database): string {
	const row = db
		.query(
			"SELECT id FROM durable_work WHERE json_extract(payload, '$.event_type') = 'client_tool_call' AND json_extract(payload, '$.thread_id') = ?",
		)
		.get(AUX) as { id: string } | null;
	if (!row) throw new Error("the aux queued no client call");
	return row.id;
}

/** Run the errand until its call is on the satellite, and return the database as a kill leaves it. */
async function killMidCall(opts: { olderBuild: boolean }): Promise<Database> {
	const node = await startNode(makeDb(), new ScriptedBackend(true));
	const ws = await node.connect("bound");
	enqueueMessage(node.db, "seed", AUX);
	node.eventBus.emit("notify:enqueued", { thread_id: AUX });
	await waitFor(() => node.received.includes("old-call"), "satellite received the call");
	const db = Database.deserialize(node.db.serialize());
	// Let the first server finish on its own copy, so it can shut down.
	node.answer(ws);
	await node.quiet();

	// Older builds did not mark an aux's call as awaited.
	if (opts.olderBuild) {
		db.run(
			"UPDATE durable_work SET payload = json_remove(payload, '$.inline_owned') WHERE id = ?",
			[oldCall(db)],
		);
	}
	// Boot recovery, in the order initBootstrap runs it.
	resetProcessingClientToolCalls(db);
	resetProcessingDurableWork(db, "local");
	return db;
}

function parentResult(db: Database) {
	const row = db.query("SELECT content FROM messages WHERE id = 'placeholder'").get() as {
		content: string;
	};
	return {
		content: row.content,
		delivered: findBackgroundPlaceholderDeliveryState(db, PARENT, PARENT_CALL)?.delivered,
	};
}

/** Restart, and wait until the interrupted errand has rerun and reported. */
async function restartAndFinish(opts: { olderBuild: boolean }) {
	const db = await killMidCall(opts);
	const backend = new ScriptedBackend(false);
	const node = await startNode(db, backend);
	await waitFor(() => parentResult(db).delivered === true, "parent has its result");
	await node.quiet();
	expect(backend.auxTurns).toHaveLength(1);
	expect(node.reports()).toBe(1);
	expect(parentResult(db).content).toBe("report-1");
	return { ...node, backend };
}

function ageCall(db: Database, entryId: string) {
	const old = new Date(Date.now() - PAST_LIMIT_MS).toISOString();
	db.run(
		"UPDATE durable_work SET created_at = ?1, payload = json_set(payload, '$.unbound_at', ?1) WHERE id = ?2",
		[old, entryId],
	);
}

describe("a background aux after a restart (#950)", () => {
	it("a late answer to its old call does not run the finished errand again", async () => {
		const node = await restartAndFinish({ olderBuild: true });
		const ws = await node.connect("bound");
		await waitFor(() => node.received.includes("old-call"), "old call redelivered");
		node.answer(ws);
		await waitFor(
			() => getClientToolCallStatus(node.db, oldCall(node.db)) === "acknowledged",
			"late answer stored",
		);
		await node.quiet();
		expect(node.backend.auxTurns).toHaveLength(1);
		expect(node.reports()).toBe(1);
		expect(parentResult(node.db).content).toBe("report-1");
	}, 20_000);

	it("the expiry of its old call does not run the finished errand again", async () => {
		const node = await restartAndFinish({ olderBuild: true });
		// Another satellite serves the parent; the one holding the call never returns.
		await node.connect("other");
		ageCall(node.db, oldCall(node.db));
		await waitFor(
			() => getClientToolCallStatus(node.db, oldCall(node.db)) === "expired",
			"old call expired",
		);
		await node.quiet();
		expect(node.backend.auxTurns).toHaveLength(1);
		expect(node.reports()).toBe(1);
		expect(parentResult(node.db).content).toBe("report-1");
	}, 20_000);

	it("its old command is not sent to the returning satellite again", async () => {
		const node = await restartAndFinish({ olderBuild: false });
		expect(getClientToolCallStatus(node.db, oldCall(node.db))).toBe("expired");
		await node.connect("bound");
		await node.quiet();
		expect(node.received).toEqual([]);
		expect(node.backend.auxTurns).toHaveLength(1);
	}, 20_000);

	it("a late answer during the rerun leaves one run and one report", async () => {
		const db = await killMidCall({ olderBuild: true });
		const backend = new ScriptedBackend(false);
		let release = () => {};
		backend.gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const node = await startNode(db, backend);
		await waitFor(() => backend.auxTurns.length === 1, "errand rerunning");
		const ws = await node.connect("bound");
		await waitFor(() => node.received.includes("old-call"), "old call redelivered");
		node.answer(ws);
		await waitFor(
			() => getClientToolCallStatus(db, oldCall(db)) === "acknowledged",
			"late answer stored",
		);
		expect(parentResult(db).delivered).toBe(false);
		release();
		await waitFor(() => parentResult(db).delivered === true, "parent has its result");
		await node.quiet();
		expect(backend.auxTurns).toHaveLength(1);
		expect(node.reports()).toBe(1);
		expect(parentResult(db).content).toBe("report-1");
	}, 20_000);

	it("a notification to a finished aux thread still runs it, without a second report", async () => {
		const node = await restartAndFinish({ olderBuild: true });
		enqueueNotification(node.db, AUX, { type: "proactive", content: "PING", id: randomUUID() });
		node.eventBus.emit("notify:enqueued", { thread_id: AUX });
		await waitFor(() => node.backend.auxTurns.length === 2, "notified aux ran");
		await node.quiet();
		expect(node.backend.auxTurns).toHaveLength(2);
		expect(node.reports()).toBe(1);
		expect(parentResult(node.db).content).toBe("report-1");
	}, 20_000);
});

const DONE: StreamChunk = {
	type: "done",
	usage: {
		input_tokens: 1,
		output_tokens: 1,
		cache_write_tokens: null,
		cache_read_tokens: null,
		estimated: false,
	},
};

function toolCall(id: string, name: string, args: Record<string, unknown>): StreamChunk[] {
	return [
		{ type: "tool_use_start", id, name },
		{ type: "tool_use_args", id, partial_json: JSON.stringify(args) },
		{ type: "tool_use_end", id },
		DONE,
	];
}

/** `GO-n` makes the parent start background errand `ERRAND-n`, always as `call_1`. */
class ReusingParentBackend extends ScriptedBackend {
	auxRuns: string[] = [];
	parentTurns: string[] = [];
	/** Awaited before errand n replies. */
	beforeReport: (errand: string) => Promise<void> = async () => {};
	constructor() {
		super(false);
	}
	override async *chat(params?: {
		messages?: unknown;
		tools?: unknown;
	}): AsyncGenerator<StreamChunk> {
		const messages = JSON.stringify(params?.messages ?? null);
		const tools = JSON.stringify(params?.tools ?? []);
		if (tools.includes('"name":"aux"')) {
			this.parentTurns.push(messages);
			const n = messages.includes("GO-2") ? 2 : 1;
			if (!messages.includes(`ERRAND-${n}`)) {
				yield* toolCall("call_1", "aux", {
					action: "invoke",
					name: "worker",
					instructions: `ERRAND-${n}`,
					background: true,
				});
				return;
			}
		} else if (messages.includes("ERRAND-")) {
			const errand = messages.includes("ERRAND-2") ? "2" : "1";
			this.auxRuns.push(errand);
			await this.beforeReport(errand);
			yield { type: "text", content: `errand ${errand} done` };
			yield DONE;
			return;
		}
		yield { type: "text", content: "ok" };
		yield DONE;
	}
}

function placeholders(db: Database): string[] {
	const rows = db
		.query(
			"SELECT content FROM messages WHERE thread_id = ? AND role = 'tool_result' AND tool_name = 'call_1' ORDER BY created_at, rowid",
		)
		.all(PARENT) as { content: string }[];
	return rows.map((r) => r.content);
}

function auxThreadOf(db: Database, errand: string): string | undefined {
	const row = db
		.query("SELECT thread_id FROM messages WHERE role = 'user' AND content = ?")
		.get(errand) as { thread_id: string } | null;
	return row?.thread_id;
}

async function startReusingParent() {
	const backend = new ReusingParentBackend();
	const node = await startNode(makeDb(), backend);
	// Report only once the parent has stored the placeholder, as a real errand does.
	backend.beforeReport = (errand) =>
		waitFor(() => placeholders(node.db).length >= Number(errand), `placeholder ${errand}`);
	const say = (id: string, content: string) => {
		const now = new Date().toISOString();
		insertRow(
			node.db,
			"messages",
			{
				id,
				thread_id: PARENT,
				role: "user",
				content,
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
		enqueueMessage(node.db, id, PARENT);
		node.eventBus.emit("notify:enqueued", { thread_id: PARENT });
	};
	say("go-1", "GO-1");
	await waitFor(() => node.reports() === 1, "first errand reported");
	await node.quiet();
	expect(placeholders(node.db)).toEqual(["errand 1 done"]);
	return { ...node, backend, say };
}

describe("a parent that reuses a call ID for a second background aux (#950)", () => {
	it("runs the second errand and wakes the parent with its report", async () => {
		const node = await startReusingParent();
		node.say("go-2", "GO-2");
		await waitFor(() => auxThreadOf(node.db, "ERRAND-2") !== undefined, "second aux started");
		await node.quiet();
		expect(node.backend.auxRuns).toEqual(["1", "2"]);
		expect(placeholders(node.db)).toEqual(["errand 1 done", "errand 2 done"]);
		expect(node.reports()).toBe(2);
		expect(node.backend.parentTurns.at(-1)).toContain("errand 2 done");
	}, 20_000);

	it("a late wake of the first aux leaves the second errand's placeholder alone", async () => {
		const node = await startReusingParent();
		let release = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		const first = auxThreadOf(node.db, "ERRAND-1") as string;
		node.backend.beforeReport = (errand) => (errand === "2" ? held : Promise.resolve());
		node.say("go-2", "GO-2");
		await waitFor(() => placeholders(node.db).length === 2, "second placeholder stored");
		enqueueToolResult(node.db, first, "leftover");
		node.eventBus.emit("notify:enqueued", { thread_id: first });
		await waitFor(() => !hasPending(node.db, first), "late wake claimed");
		release();
		await node.quiet();
		expect(node.backend.auxRuns.filter((n) => n === "1")).toHaveLength(1);
		expect(placeholders(node.db)).toEqual(["errand 1 done", "errand 2 done"]);
		expect(node.reports()).toBe(2);
	}, 20_000);
});

/** The aux starts a command with `background: true`, then ends its turn without waiting for it. */
class BackgroundCommandBackend extends ScriptedBackend {
	constructor() {
		super(false);
	}
	override async *chat(params?: { messages?: unknown }): AsyncGenerator<StreamChunk> {
		const errand = JSON.stringify(params ?? null).includes(ERRAND);
		if (errand && this.auxTurns.length === 0) {
			this.auxTurns.push("start");
			yield* toolCall("bg_1", "boundless_shell", {
				target: "bound@laptop",
				command: "tests",
				background: true,
			});
			return;
		}
		yield* super.chat(params);
	}
}

/** The aux's second turn (`report-2`) has ended while its own command still runs. */
async function endTurnWithCommandRunning(db = makeDb()) {
	const backend = new BackgroundCommandBackend();
	const node = await startNode(db, backend);
	const ws = await node.connect("bound");
	enqueueMessage(node.db, "seed", AUX);
	node.eventBus.emit("notify:enqueued", { thread_id: AUX });
	await waitFor(
		() => backend.auxTurns.length === 2 && node.received.length === 1,
		"aux turn ended",
	);
	await node.quiet();
	const finish = (content = "tests passed", isError = false) =>
		ws.send(
			JSON.stringify({
				type: "tool:result",
				call_id: node.received[0],
				thread_id: AUX,
				content,
				...(isError ? { is_error: true } : {}),
			}),
		);
	return { ...node, backend, finish };
}

function commandResult(db: Database): string {
	const row = db
		.query(
			"SELECT content FROM messages WHERE thread_id = ? AND tool_name = 'bg_1' AND role = 'tool_result'",
		)
		.get(AUX) as { content: string };
	return row.content;
}

/** Copy the database as a kill leaves it, and let the first server settle on its own copy. */
async function killWithCommandRunning() {
	const node = await endTurnWithCommandRunning();
	const db = Database.deserialize(node.db.serialize());
	node.finish();
	await waitFor(() => parentResult(node.db).delivered === true, "first server settled");
	await node.quiet();
	resetProcessingClientToolCalls(db);
	resetProcessingDurableWork(db, "local");
	return db;
}

describe("an aux that ends a turn while its own background command runs (#1046)", () => {
	it("reports nothing until the command finishes, then delivers the final report", async () => {
		const node = await endTurnWithCommandRunning();
		expect(node.reports()).toBe(0);
		expect(parentResult(node.db).delivered).toBe(false);
		node.finish();
		await waitFor(() => parentResult(node.db).delivered === true, "parent has its result");
		await node.quiet();
		expect(node.backend.auxTurns).toHaveLength(3);
		expect(node.backend.auxTurns[2]).toContain("tests passed");
		// The turn that ended while the command ran may hold the real report (#1047).
		expect(parentResult(node.db).content).toBe("report-2\n\nreport-3");
		expect(node.reports()).toBe(1);
		expect(parentWakes(node.db)).toEqual(["tool_result"]);

		// A leftover wake of the finished errand still neither reruns nor reports it.
		enqueueToolResult(node.db, AUX, "leftover");
		node.eventBus.emit("notify:enqueued", { thread_id: AUX });
		await waitFor(() => !hasPending(node.db, AUX), "leftover claimed");
		await node.quiet();
		expect(node.backend.auxTurns).toHaveLength(3);
		expect(node.reports()).toBe(1);
		expect(parentResult(node.db).content).toBe("report-2\n\nreport-3");
	}, 20_000);

	it("delivers the final report when the command fails", async () => {
		const node = await endTurnWithCommandRunning();
		node.finish("tests failed", true);
		await waitFor(() => parentResult(node.db).delivered === true, "parent has its result");
		await node.quiet();
		expect(node.backend.auxTurns[2]).toContain("tests failed");
		expect(parentResult(node.db).content).toBe("report-2\n\nreport-3");
		expect(node.reports()).toBe(1);
	}, 20_000);

	it("delivers the final report when the command is cancelled", async () => {
		const node = await endTurnWithCommandRunning();
		const [execution] = node.backgroundTools.list(AUX);
		expect(node.backgroundTools.cancel(execution?.id ?? "", "cancelled")).toBe(true);
		await waitFor(() => parentResult(node.db).delivered === true, "parent has its result");
		await node.quiet();
		expect(node.backend.auxTurns[2]).toContain("cancelled");
		expect(parentResult(node.db).content).toBe("report-2\n\nreport-3");
		expect(node.reports()).toBe(1);
	}, 20_000);

	it("tells the parent when the operator cancels the aux thread", async () => {
		const node = await endTurnWithCommandRunning();
		// As at boot (start/index.ts): an operator cancel stops the thread's executions.
		const detach = node.backgroundTools.attachThreadCancellation();
		cleanups.push(() => {
			detach();
			node.backgroundTools.shutdown();
		});
		const response = await fetch(`${node.url()}/api/status/cancel/${AUX}`, { method: "POST" });
		expect(response.ok).toBe(true);
		await waitFor(() => parentResult(node.db).delivered === true, "parent has its result");
		await node.quiet();
		expect(parentResult(node.db).content).toContain("cancelled by the user");
		expect(parentResult(node.db).content).toStartWith("report-2\n\n");
		expect(node.backgroundTools.list(AUX)).toEqual([]);
		expect(node.backend.auxTurns).toHaveLength(2);
		expect(node.reports()).toBe(1);
	}, 20_000);

	it("caps the kept text and the combined report, keeping the final report whole (#1052)", async () => {
		const db = makeDb();
		// An earlier kept turn already holds nearly the whole cap, in 4-byte characters.
		const earlier = "😀".repeat((MAX_TOOL_RESULT_BYTES - 4) / 4);
		db.run("UPDATE messages SET metadata = ? WHERE id = 'seed'", [
			JSON.stringify({
				background_parent: { thread_id: PARENT, call_id: PARENT_CALL },
				background_stood_down: [{ key: "earlier", text: earlier }],
			}),
		]);
		const node = await endTurnWithCommandRunning(db);
		const kept = (
			JSON.parse(
				(db.query("SELECT metadata FROM messages WHERE id = 'seed'").get() as { metadata: string })
					.metadata,
			) as { background_stood_down: Array<{ text: string }> }
		).background_stood_down;
		const keptBytes = kept.reduce((n, t) => n + Buffer.byteLength(t.text, "utf8"), 0);
		expect(keptBytes).toBeLessThanOrEqual(MAX_TOOL_RESULT_BYTES);

		node.finish();
		await waitFor(() => parentResult(node.db).delivered === true, "parent has its result");
		await node.quiet();
		const report = parentResult(node.db).content;
		expect(Buffer.byteLength(report, "utf8")).toBeLessThanOrEqual(MAX_TOOL_RESULT_BYTES);
		expect(report).toStartWith("😀");
		expect(report).toEndWith("\n\nreport-3");
		expect(report).toContain("bytes of earlier turn text cut");
		expect(report).not.toMatch(
			/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/,
		);
		expect(node.reports()).toBe(1);
	}, 20_000);

	it("after a restart, runs the aux with the interruption and reports once", async () => {
		const db = await killWithCommandRunning();
		const backend = new ScriptedBackend(false);
		const restarted = await startNode(db, backend);
		expect(restarted.backgroundTools.reapOrphans()).toBe(1);
		await waitFor(() => parentResult(db).delivered === true, "parent has its result");
		await restarted.quiet();
		expect(commandResult(db)).toContain("interrupted");
		expect(backend.auxTurns).toHaveLength(1);
		expect(backend.auxTurns[0]).toContain("interrupted");
		expect(parentResult(db).content).toBe("report-2\n\nreport-1");
		expect(restarted.reports()).toBe(1);
	}, 20_000);

	it("after a restart, stores the error without running an aux that already reported", async () => {
		const db = await killWithCommandRunning();
		resolveDeferredToolResult(
			db,
			PARENT,
			PARENT_CALL,
			"earlier report",
			false,
			SITE,
			undefined,
			undefined,
			{
				owner: { auxThread: AUX, since: "" },
			},
		);
		const backend = new ScriptedBackend(false);
		const restarted = await startNode(db, backend);
		expect(restarted.backgroundTools.reapOrphans()).toBe(1);
		await restarted.quiet();
		expect(commandResult(db)).toContain("interrupted");
		expect(backend.auxTurns).toHaveLength(0);
		expect(parentResult(db).content).toBe("earlier report");
		expect(restarted.reports()).toBe(0);
	}, 20_000);
});

type Call = [id: string, name: string, args: Record<string, unknown>];
const BG = "BG-ERRAND";
const SLOW = "SLOW-ERRAND";
const REPORT = "bg-report";
const invoke = (instructions: string, background = false) => ({
	action: "invoke",
	name: "worker",
	instructions,
	...(background ? { background } : {}),
});

/** The parent makes `calls` in its first turn. Each errand waits for its gate. */
class EarlyFinishBackend extends ScriptedBackend {
	parentTurns: string[] = [];
	bgRuns = 0;
	slowStarted = false;
	bgGate: () => Promise<void> = async () => {};
	slowGate: () => Promise<void> = async () => {};
	/** Awaited before the parent's reply to its own tool results. */
	followUpGate: () => Promise<void> = async () => {};
	constructor(private readonly calls: Call[]) {
		super(false);
	}
	override async *chat(params?: {
		messages?: unknown;
		tools?: unknown;
	}): AsyncGenerator<StreamChunk> {
		const messages = JSON.stringify(params?.messages ?? null);
		const tools = JSON.stringify(params?.tools ?? []);
		if (tools.includes('"name":"aux"')) {
			this.parentTurns.push(messages);
			if (this.parentTurns.length === 1) {
				for (const call of this.calls)
					yield* toolCall(...call).filter((chunk) => chunk.type !== "done");
				yield DONE;
				return;
			}
			if (this.parentTurns.length === 2) await this.followUpGate();
		} else if (tools !== "[]" && messages.includes(SLOW)) {
			this.slowStarted = true;
			await this.slowGate();
			yield { type: "text", content: "slow done" };
			yield DONE;
			return;
		} else if (tools !== "[]" && messages.includes(BG)) {
			this.bgRuns++;
			await this.bgGate();
			yield { type: "text", content: REPORT };
			yield DONE;
			return;
		}
		yield { type: "text", content: "ok" };
		yield DONE;
	}
}

function say(node: Awaited<ReturnType<typeof startNode>>) {
	const now = new Date().toISOString();
	insertRow(
		node.db,
		"messages",
		{
			id: "go",
			thread_id: PARENT,
			role: "user",
			content: "GO",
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
	enqueueMessage(node.db, "go", PARENT);
	node.eventBus.emit("notify:enqueued", { thread_id: PARENT });
}

interface ParentRow {
	role: string;
	tool_name: string | null;
	content: string;
	metadata: string | null;
}
/** The parent's rows since `GO`, in thread order. */
function parentRows(db: Database): ParentRow[] {
	return db
		.query(
			"SELECT role, tool_name, content, metadata FROM messages WHERE thread_id = ? AND id NOT IN ('go', 'placeholder') ORDER BY created_at, rowid",
		)
		.all(PARENT) as ParentRow[];
}

/** Wakes the parent's loop claimed, apart from the user's own message. */
function parentWakes(db: Database): string[] {
	return (
		db
			.query(
				"SELECT json_extract(payload, '$.event_type') AS t FROM durable_work WHERE kind = 'dispatch_message' AND json_extract(payload, '$.thread_id') = ? AND json_extract(payload, '$.event_type') IN ('tool_result', 'notification') AND attempt_count > 0",
			)
			.all(PARENT) as { t: string }[]
	).map((row) => row.t);
}

const resultOf = (db: Database, callId: string) =>
	parentRows(db).filter((r) => r.role === "tool_result" && r.tool_name === callId);

function expectOneReport(db: Database, text: string) {
	expect(parentRows(db).filter((r) => r.content.includes(text))).toHaveLength(1);
	expect(parentWakes(db)).toHaveLength(1);
}

describe("background work that finishes before its placeholder is stored (#955)", () => {
	it("delivers an aux report while a slow sibling call is still running", async () => {
		const backend = new EarlyFinishBackend([
			["bg", "aux", invoke(BG, true)],
			["slow", "aux", invoke(SLOW)],
		]);
		const node = await startNode(makeDb(), backend);
		backend.slowGate = () =>
			waitFor(
				() =>
					node.db
						.query(
							"SELECT 1 FROM durable_work WHERE json_extract(payload, '$.thread_id') = ? AND claim_state = 'pending'",
						)
						.get(PARENT) !== null,
				"background aux finished first",
			);
		say(node);
		await waitFor(() => resultOf(node.db, "slow").length === 1, "turn stored");
		await node.quiet();
		const rows = parentRows(node.db);
		expect(rows.slice(0, 3).map((r) => [r.role, r.tool_name])).toEqual([
			["tool_call", null],
			["tool_result", "bg"],
			["tool_result", "slow"],
		]);
		expect(rows[1]?.content).toBe(REPORT);
		expect(rows[2]?.content).toContain("slow done");
		const metadata = JSON.parse(rows[1]?.metadata ?? '{"background":true}');
		expect(metadata.background).toBeUndefined();
		expect(metadata.background_delivered).toBe(true);
		expectOneReport(node.db, REPORT);
		expect(backend.bgRuns).toBe(1);
		expect(node.reports()).toBe(2); // the slow foreground aux also completes
		expect(backend.parentTurns.at(-1)).toContain(REPORT);
	}, 20_000);

	it("delivers the error of an aux that cannot start", async () => {
		const backend = new EarlyFinishBackend([["bg", "aux", invoke(BG, true)]]);
		const node = await startNode(makeDb(), backend, { noAuxRunner: true });
		say(node);
		await waitFor(() => node.reports() === 1 && resultOf(node.db, "bg").length === 1, "aux failed");
		await node.quiet();
		expect(resultOf(node.db, "bg")[0]?.content).toContain("cannot construct auxiliary loops");
		expectOneReport(node.db, "cannot construct auxiliary loops");
	}, 20_000);

	it("after a crash, reports once and leaves a foreground call that reuses the ID alone", async () => {
		const first = new EarlyFinishBackend([
			["call_1", "aux", invoke(BG, true)],
			["call_2", "aux", invoke(SLOW)],
		]);
		let release = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		first.bgGate = first.slowGate = () => held;
		const before = await startNode(makeDb(), first);
		say(before);
		await waitFor(() => first.bgRuns === 1 && first.slowStarted, "both errands running");
		const db = Database.deserialize(before.db.serialize());
		release();
		await waitFor(() => resultOf(before.db, "call_2").length === 1, "first server settled");
		await before.quiet();
		expect(parentRows(db)).toEqual([]);

		resetProcessingClientToolCalls(db);
		resetProcessingDurableWork(db, "local");
		const second = new EarlyFinishBackend([
			["call_1", "memory", { action: "search", key: "zebra" }],
		]);
		second.bgGate = () => waitFor(() => resultOf(db, "call_1").length === 1, "foreground result");
		const node = await startNode(db, second);
		// #1082: the foreground SLOW errand the crash cut off is recovered too: it reruns once and
		// reports once, after a notice that it is running again.
		const expectReports = () => {
			expect(parentRows(db).filter((r) => r.content.includes(REPORT))).toHaveLength(1);
			expect(parentRows(db).filter((r) => r.content.includes("slow done"))).toHaveLength(1);
			expect(parentRows(db).filter((r) => r.content.includes("running again"))).toHaveLength(1);
			expect(parentWakes(db)).toHaveLength(3);
		};
		await waitFor(() => node.reports() === 2, "both errands reported");
		await node.quiet();
		expect(second.bgRuns).toBe(1);
		expect(resultOf(db, "call_1")).toHaveLength(1);
		expect(resultOf(db, "call_1")[0]?.content).not.toContain(REPORT);
		expectReports();
		expect(second.parentTurns.join("\n")).toContain(REPORT);

		// The finished errand stays finished: a leftover wake neither reruns nor reports it.
		const aux = auxThreadOf(db, BG) as string;
		enqueueToolResult(db, aux, "leftover");
		node.eventBus.emit("notify:enqueued", { thread_id: aux });
		await waitFor(() => !hasPending(db, aux), "leftover claimed");
		await node.quiet();
		expect(second.bgRuns).toBe(1);
		expect(node.reports()).toBe(2);
		expectReports();
	}, 20_000);

	it("delivers a background command that outlasts the placeholder wait", async () => {
		const backend = new EarlyFinishBackend([
			["cmd", "boundless_shell", { target: "bound@laptop", command: "tests", background: true }],
			["slow", "aux", invoke(SLOW)],
		]);
		const node = await startNode(makeDb(), backend);
		Object.assign(node.backgroundTools, { placeholderWaitMs: 20 });
		const ws = await node.connect("bound");
		backend.slowGate = async () => {
			await waitFor(() => node.received.length === 1, "command sent");
			ws.send(
				JSON.stringify({
					type: "tool:result",
					call_id: node.received[0],
					thread_id: PARENT,
					content: "tests passed",
				}),
			);
			await waitFor(() => node.backgroundTools.list().length === 0, "command delivered");
		};
		say(node);
		await waitFor(() => resultOf(node.db, "slow").length === 1, "turn stored");
		await node.quiet();
		expect(resultOf(node.db, "cmd")[0]?.content).toContain("tests passed");
		expect(parentWakes(node.db)).toEqual(["tool_result"]);
	}, 20_000);

	it("delivers several early results of one turn, each once", async () => {
		const backend = new EarlyFinishBackend([
			["bg_a", "aux", invoke(BG, true)],
			["bg_b", "aux", invoke(BG, true)],
			["slow", "aux", invoke(SLOW)],
		]);
		const node = await startNode(makeDb(), backend);
		backend.slowGate = () => waitFor(() => node.reports() === 2, "both finished first");
		say(node);
		await waitFor(() => resultOf(node.db, "slow").length === 1, "turn stored");
		await node.quiet();
		expect(resultOf(node.db, "bg_a").map((r) => r.content)).toEqual([REPORT]);
		expect(resultOf(node.db, "bg_b").map((r) => r.content)).toEqual([REPORT]);
		expect(parentRows(node.db).filter((r) => r.content.includes(REPORT))).toHaveLength(2);
		expect(parentWakes(node.db)).toEqual(["tool_result", "tool_result"]);
		expect(backend.bgRuns).toBe(2);
	}, 20_000);

	it("delivers the error of an aux whose first model call fails", async () => {
		const backend = new EarlyFinishBackend([
			["bg", "aux", invoke(BG, true)],
			["slow", "aux", invoke(SLOW)],
		]);
		backend.bgGate = async () => {
			throw new Error("model exploded");
		};
		const node = await startNode(makeDb(), backend);
		let backedOff: boolean | undefined;
		// The failure backs off the only route, and the parent's next run would wait for it.
		// The sibling's success afterwards clears the backoff.
		backend.slowGate = async () => {
			await waitFor(() => node.reports() === 1, "aux failed first");
			backedOff = node.router.isRateLimited(MODEL);
		};
		say(node);
		await waitFor(() => resultOf(node.db, "slow").length === 1, "turn stored");
		await node.quiet();
		expect(backedOff).toBe(true);
		expect(resultOf(node.db, "bg")[0]?.content).toContain("model exploded");
		expectOneReport(node.db, "model exploded");
	}, 20_000);
});

describe("a scheduled parent whose background work finishes during its run (#955)", () => {
	/** Each sample is true if the dispatcher has run, or is running, a loop on the parent's thread. */
	function overlapProbe(node: Awaited<ReturnType<typeof startNode>>) {
		const samples: boolean[] = [];
		const sample = () => samples.push(node.parentLocked() || parentWakes(node.db).length > 0);
		return { samples, sample };
	}

	async function finishRun(
		node: Awaited<ReturnType<typeof startNode>>,
		backend: EarlyFinishBackend,
		samples: boolean[],
	) {
		await waitFor(() => node.taskStatus() === "completed", "task completed");
		await waitFor(() => parentWakes(node.db).length > 0, "parent woken");
		await node.quiet();
		expect(samples).toEqual([false, false]);
		expect(parentWakes(node.db)).toEqual(["tool_result"]);
		expect(parentRows(node.db).filter((r) => r.content.includes("was cut off"))).toEqual([]);
		// The calls, the reply to their results, and the wake.
		expect(backend.parentTurns).toHaveLength(3);
	}

	it("delivers an aux report once, after the run", async () => {
		const backend = new EarlyFinishBackend([
			["bg", "aux", invoke(BG, true)],
			["slow", "aux", invoke(SLOW)],
		]);
		const node = await startNode(makeDb(), backend);
		const probe = overlapProbe(node);
		backend.slowGate = async () => {
			await waitFor(() => node.reports() === 1, "background aux finished first");
			probe.sample();
		};
		backend.followUpGate = async () => {
			probe.sample();
		};
		node.schedule();
		await finishRun(node, backend, probe.samples);
		expect(resultOf(node.db, "bg").map((r) => r.content)).toEqual([REPORT]);
		expectOneReport(node.db, REPORT);
		expect(backend.bgRuns).toBe(1);
	}, 20_000);

	for (const [when, placeholderWaitMs] of [
		["before its placeholder is stored", 20],
		["just after its placeholder is stored", 60_000],
	] as const) {
		it(`delivers a background command that is delivered ${when} once, after the run`, async () => {
			const backend = new EarlyFinishBackend([
				["cmd", "boundless_shell", { target: "bound@laptop", command: "tests", background: true }],
				["slow", "aux", invoke(SLOW)],
			]);
			const node = await startNode(makeDb(), backend);
			Object.assign(node.backgroundTools, { placeholderWaitMs });
			const ws = await node.connect("bound");
			const probe = overlapProbe(node);
			const delivered = () =>
				waitFor(() => node.backgroundTools.list().length === 0, "command delivered");
			backend.slowGate = async () => {
				await waitFor(() => node.received.length === 1, "command sent");
				ws.send(
					JSON.stringify({
						type: "tool:result",
						call_id: node.received[0],
						thread_id: PARENT,
						content: "tests passed",
					}),
				);
				if (placeholderWaitMs === 20) await delivered();
				probe.sample();
			};
			backend.followUpGate = async () => {
				await delivered();
				probe.sample();
			};
			node.schedule();
			await finishRun(node, backend, probe.samples);
			expect(resultOf(node.db, "cmd")).toHaveLength(1);
			expect(resultOf(node.db, "cmd")[0]?.content).toContain("tests passed");
			expect(backend.parentTurns.at(-1)).toContain("tests passed");
		}, 20_000);
	}

	it("tells the parent once when the run dies before it stores the placeholder", async () => {
		const backend = new EarlyFinishBackend([]);
		backend.parentTurns.push("none"); // the scripted loop below replaces the first turn
		const node = await startNode(makeDb(), backend);
		let wakesMidRun: string[] | undefined;
		const dying = {
			run: async () => {
				for (const owner of [
					{ auxThread: "lost-aux", since: new Date().toISOString() },
					{ executionId: "bg-lost" },
				]) {
					resolveDeferredToolResult(
						node.db,
						PARENT,
						"lost",
						REPORT,
						false,
						SITE,
						undefined,
						undefined,
						{ owner },
					);
					node.eventBus.emit("notify:enqueued", { thread_id: PARENT });
				}
				await new Promise((resolve) => setTimeout(resolve, 0));
				wakesMidRun = parentWakes(node.db);
				throw new Error("run died");
			},
		} as unknown as MainAgentLoop;
		node.schedule(() => dying);
		await waitFor(() => parentWakes(node.db).length === 2, "parent told");
		await node.quiet();
		expect(wakesMidRun).toEqual([]);
		expect(parentWakes(node.db)).toEqual(["notification", "notification"]);
		expect(parentRows(node.db).filter((r) => r.content.includes(REPORT))).toHaveLength(1);
		const told = parentRows(node.db).filter((r) => r.content.includes("bg-lost"));
		expect(told).toHaveLength(1);
		expect(told[0]?.content).toContain("its output is not available");
	}, 20_000);
});

describe("a foreground aux thread with a leftover client-result wake (#1071)", () => {
	const FOREGROUND = "foreground-aux";

	function withForegroundAux(): Database {
		const db = makeDb();
		const now = new Date().toISOString();
		insertRow(
			db,
			"threads",
			{
				id: FOREGROUND,
				user_id: deterministicUUID(BOUND_NAMESPACE, "operator"),
				interface: "aux",
				host_origin: "laptop",
				color: 0,
				title: "t",
				created_at: now,
				modified_at: now,
				last_message_at: now,
				deleted: 0,
				agent_id: AGENT,
				parent_thread_id: PARENT,
			},
			SITE,
		);
		// A nested loop's seed names no parent call.
		insertRow(
			db,
			"messages",
			{
				id: "fg-seed",
				thread_id: FOREGROUND,
				role: "user",
				content: "FOREGROUND-ERRAND",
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
		// What a build before v0.0.352 could leave for an answered aux call.
		enqueueToolResult(db, FOREGROUND, "old-call");
		return db;
	}

	async function boot(db: Database) {
		const lines: string[] = [];
		const capture = { ...logger, info: (message: string) => lines.push(message) };
		const backend = new ScriptedBackend(false);
		const node = await startNode(db, backend, { logger: capture });
		// Not `quiet()`: an unclaimable row stays pending, which is the defect itself.
		await new Promise((resolve) => setTimeout(resolve, 300));
		await waitFor(node.idle, "executor idle");
		return { node, backend, lines };
	}

	const redispatched = (lines: string[]) =>
		lines.filter((l) => l.includes("Re-dispatching") && l.includes(FOREGROUND));

	it("is not re-dispatched on a second start, and no model is called", async () => {
		const first = await boot(withForegroundAux());
		expect(redispatched(first.lines)).toEqual([]);
		expect(first.lines.filter((l) => l.includes("Retired unclaimable aux"))).toHaveLength(1);
		const copy = Database.deserialize(first.node.db.serialize());
		const second = await boot(copy);
		expect(redispatched(second.lines)).toEqual([]);
		expect(second.lines.filter((l) => l.includes("Retired unclaimable aux"))).toEqual([]);
		expect(first.backend.auxTurns).toEqual([]);
		expect(second.backend.auxTurns).toEqual([]);
		const row = copy
			.query("SELECT claim_state, attempt_count FROM durable_work WHERE idempotency_key = ?")
			.get(`tool-result:${FOREGROUND}:old-call`) as { claim_state: string; attempt_count: number };
		expect(row).toEqual({ claim_state: "consumed", attempt_count: 0 });
	}, 20_000);
});
