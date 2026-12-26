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
} from "@bound/core";
import type { LLMBackend, StreamChunk } from "@bound/llm";
import { ModelRouter } from "@bound/llm";
import { createClusterFs } from "@bound/sandbox";
import { TypedEventEmitter } from "@bound/shared";
import { createAgentLoopFactory } from "../agent-factory.js";
import { initServer } from "../server.js";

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
				user_id: "operator",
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

async function startNode(db: Database, backend: LLMBackend) {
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
	const router = new ModelRouter(new Map([[MODEL, backend]]), MODEL);
	let reports = 0;
	eventBus.on("aux:completed", () => reports++);
	const agentLoopFactory = createAgentLoopFactory(
		appContext,
		router,
		undefined,
		createClusterFs({ db, siteId: SITE }),
	);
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
		received,
		connect,
		answer,
		quiet,
		reports: () => reports,
		backgroundTools: agentLoopFactory.backgroundTools,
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

/** The aux starts a command with `background: true`, then reports without waiting for it. */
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

async function reportWithCommandRunning() {
	const backend = new BackgroundCommandBackend();
	const node = await startNode(makeDb(), backend);
	const ws = await node.connect("bound");
	enqueueMessage(node.db, "seed", AUX);
	node.eventBus.emit("notify:enqueued", { thread_id: AUX });
	await waitFor(() => node.reports() === 1 && node.received.length === 1, "aux reported");
	await node.quiet();
	expect(backend.auxTurns).toHaveLength(2);
	const finish = () =>
		ws.send(
			JSON.stringify({
				type: "tool:result",
				call_id: node.received[0],
				thread_id: AUX,
				content: "tests passed",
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

describe("a background command that outlives its aux's report (#950)", () => {
	it("wakes the aux with its result, without a second report", async () => {
		const node = await reportWithCommandRunning();
		node.finish();
		await waitFor(() => commandResult(node.db).includes("tests passed"), "result stored");
		await node.quiet();
		expect(node.backend.auxTurns).toHaveLength(3);
		expect(node.backend.auxTurns[2]).toContain("tests passed");
		expect(node.reports()).toBe(1);
		expect(parentResult(node.db).content).toBe("report-2");
	}, 20_000);

	it("stores a restart error without running the finished aux", async () => {
		const node = await reportWithCommandRunning();
		const db = Database.deserialize(node.db.serialize());
		node.finish();
		await waitFor(() => commandResult(node.db).includes("tests passed"), "first server settled");
		await node.quiet();
		resetProcessingClientToolCalls(db);
		resetProcessingDurableWork(db, "local");
		const backend = new ScriptedBackend(false);
		const restarted = await startNode(db, backend);
		expect(restarted.backgroundTools.reapOrphans()).toBe(1);
		await restarted.quiet();
		expect(commandResult(db)).toContain("interrupted");
		expect(backend.auxTurns).toHaveLength(0);
		expect(parentResult(db).content).toBe("report-2");
	}, 20_000);
});
