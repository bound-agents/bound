/**
 * #1082: a foreground aux errand runs in a loop nested in its parent's turn. A
 * restart ends both. A first server is "killed" by copying its database while an
 * errand is mid-run; a second one boots from the copy. Both use the real
 * dispatcher, aux tool and aux loop, with a scripted model.
 */

import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import type { AppContext } from "@bound/core";
import {
	applyMetricsSchema,
	applySchema,
	enqueueMessage,
	insertRow,
	resetProcessingClientToolCalls,
	resetProcessingDurableWork,
	THREAD_CANCEL_NOTICE_PREFIX,
	threadCancelNoticeMetadata,
} from "@bound/core";
import type { LLMBackend, StreamChunk } from "@bound/llm";
import { ModelRouter } from "@bound/llm";
import { createClusterFs } from "@bound/sandbox";
import { BOUND_NAMESPACE, deterministicUUID, TypedEventEmitter } from "@bound/shared";
import { createAgentLoopFactory } from "../agent-factory.js";
import { initServer } from "../server.js";

const MODEL = "test-model";
const SITE = "laptop-site";
const PARENT = "parent-thread";
const AGENT = "aux-agent";
const PERSONA = "PERSONA-WORKER keeps notes";
const ERRANDS = ["ERRAND-A", "ERRAND-B"] as const;
type Errand = (typeof ERRANDS)[number];
const logger = { debug() {}, info() {}, warn() {}, error() {} };

async function waitFor(condition: () => boolean, message: string, timeoutMs = 5_000) {
	const deadline = Date.now() + timeoutMs;
	while (!condition()) {
		if (Date.now() >= deadline) throw new Error(`waitFor timed out: ${message}`);
		await new Promise((r) => setTimeout(r, 10));
	}
}

const done: StreamChunk = {
	type: "done",
	usage: {
		input_tokens: 1,
		output_tokens: 1,
		cache_write_tokens: null,
		cache_read_tokens: null,
		estimated: false,
	},
};

/**
 * The parent's first turn invokes the given errands in one batch. An errand in
 * `held` waits for `open()` before it reports.
 */
class ScriptedBackend implements LLMBackend {
	auxTurns: Array<{ errand: Errand; request: string }> = [];
	parentTurns = 0;
	held = new Set<Errand>();
	private release: () => void = () => {};
	private readonly gate = new Promise<void>((resolve) => {
		this.release = resolve;
	});
	constructor(private readonly invoke: Errand[]) {}

	open() {
		this.release();
	}

	async *chat(params?: { messages?: unknown; threadId?: string }): AsyncGenerator<StreamChunk> {
		const request = JSON.stringify(params ?? null);
		const errand = ERRANDS.find((e) => request.includes(e));
		if (params?.threadId === PARENT) {
			this.parentTurns++;
			if (this.parentTurns === 1) {
				for (const [i, e] of this.invoke.entries()) {
					const id = `invoke-${i}`;
					yield { type: "tool_use_start", id, name: "aux" };
					yield {
						type: "tool_use_args",
						id,
						partial_json: JSON.stringify({ action: "invoke", name: "worker", instructions: e }),
					};
					yield { type: "tool_use_end", id };
				}
				yield done;
				return;
			}
		} else if (params?.threadId && errand) {
			this.auxTurns.push({ errand, request });
			if (this.held.has(errand)) await this.gate;
			yield { type: "text", content: `report-${errand.slice(-1)}` };
			yield done;
			return;
		}
		yield { type: "text", content: "ok" };
		yield done;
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
			persona: PERSONA,
			tools: JSON.stringify(["memory"]),
			model_hint: null,
			created_at: now,
			modified_at: now,
			deleted: 0,
		},
		SITE,
	);
	insertRow(
		db,
		"threads",
		{
			id: PARENT,
			user_id: deterministicUUID(BOUND_NAMESPACE, "operator"),
			interface: "web",
			host_origin: "laptop",
			color: 0,
			title: "t",
			created_at: now,
			modified_at: now,
			last_message_at: now,
			deleted: 0,
		},
		SITE,
	);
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
	const duePending = () =>
		(
			db
				.query(
					"SELECT COUNT(*) AS c FROM durable_work WHERE kind = 'dispatch_message' AND claim_state = 'pending' AND json_extract(payload, '$.event_type') != 'client_tool_call' AND json_extract(payload, '$.after_cancel') IS NULL",
				)
				.get() as { c: number }
		).c;
	const quiet = () => waitFor(() => idle() && duePending() === 0, "server quiet");
	cleanups.push(async () => {
		server.handleMessageTracker.stopWatchdog?.();
		server.stopScanIntervals();
		server.stopLeaderElections();
		await web.stop();
		await waitFor(idle, "executor drained");
		db.close();
	});
	return { db, eventBus, quiet, server };
}

/** Developer rows on the parent that carry an errand's report. */
function parentReports(db: Database, errand: Errand): number {
	return (
		db
			.query(
				"SELECT COUNT(*) AS c FROM messages WHERE thread_id = ? AND role = 'developer' AND deleted = 0 AND content LIKE ?",
			)
			.get(PARENT, `%report-${errand.slice(-1)}%`) as { c: number }
	).c;
}

function auxThreadOf(db: Database, errand: Errand): string {
	const row = db
		.query("SELECT thread_id FROM messages WHERE role = 'user' AND content = ? AND deleted = 0")
		.get(errand) as { thread_id: string } | null;
	if (!row) throw new Error(`no aux thread for ${errand}`);
	return row.thread_id;
}

/**
 * Run the parent's turn until every errand in `held` is mid-run, and return the
 * database as a kill leaves it, after boot recovery.
 */
async function killMidBatch(invoke: Errand[], held: Errand[]): Promise<Database> {
	const backend = new ScriptedBackend(invoke);
	for (const e of held) backend.held.add(e);
	const node = await startNode(makeDb(), backend);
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
	await waitFor(
		() => held.every((e) => backend.auxTurns.some((t) => t.errand === e)),
		"held errands are running",
	);
	const db = Database.deserialize(node.db.serialize());
	// Let the first server finish on its own copy, so it can shut down.
	backend.open();
	await node.quiet();
	// Boot recovery, in the order initBootstrap runs it.
	resetProcessingClientToolCalls(db);
	resetProcessingDurableWork(db, "local");
	return db;
}

describe("a foreground aux after a restart (#1082)", () => {
	it("reruns an errand that was running, with its persona and tools, and reports once", async () => {
		const db = await killMidBatch(["ERRAND-A"], ["ERRAND-A"]);
		const backend = new ScriptedBackend([]);
		const node = await startNode(db, backend);
		await waitFor(() => parentReports(db, "ERRAND-A") > 0, "parent has the report");
		await node.quiet();
		expect(backend.auxTurns.map((t) => t.errand)).toEqual(["ERRAND-A"]);
		expect(parentReports(db, "ERRAND-A")).toBe(1);
		const request = backend.auxTurns[0]?.request ?? "";
		expect(request).toContain(PERSONA);
		// The identity's allowlist and the aux exclusions still apply (sandbox built-ins are always on).
		expect(request).toContain('"name":"memory"');
		expect(request).not.toContain('"name":"aux"');
		expect(request).not.toContain('"name":"task"');
		expect(request).not.toContain('"name":"notify"');
	}, 20_000);

	it("delivers a finished errand's stored report and reruns only the unfinished one", async () => {
		const db = await killMidBatch(["ERRAND-A", "ERRAND-B"], ["ERRAND-B"]);
		const backend = new ScriptedBackend([]);
		const node = await startNode(db, backend);
		await waitFor(
			() => parentReports(db, "ERRAND-A") > 0 && parentReports(db, "ERRAND-B") > 0,
			"parent has both reports",
		);
		await node.quiet();
		expect(backend.auxTurns.map((t) => t.errand)).toEqual(["ERRAND-B"]);
		expect(parentReports(db, "ERRAND-A")).toBe(1);
		expect(parentReports(db, "ERRAND-B")).toBe(1);
	}, 20_000);

	it("resumes nothing when the parent was cancelled", async () => {
		const db = await killMidBatch(["ERRAND-A"], ["ERRAND-A"]);
		const later = new Date(Date.now() + 1_000).toISOString();
		insertRow(
			db,
			"messages",
			{
				id: "cancel-notice",
				thread_id: PARENT,
				role: "developer",
				content: `${THREAD_CANCEL_NOTICE_PREFIX}.`,
				model_id: null,
				tool_name: null,
				created_at: later,
				modified_at: later,
				host_origin: "laptop",
				deleted: 0,
				exit_code: null,
				metadata: threadCancelNoticeMetadata(SITE),
			},
			SITE,
		);
		// The cancel also retired the parent's turn.
		db.run("UPDATE durable_work SET claim_state = 'consumed' WHERE kind = 'dispatch_message'");
		const backend = new ScriptedBackend([]);
		const node = await startNode(db, backend);
		await node.quiet();
		expect(backend.auxTurns).toEqual([]);
		expect(parentReports(db, "ERRAND-A")).toBe(0);
		auxThreadOf(db, "ERRAND-A");
	}, 20_000);

	it("resumes nothing after a stop forwarded from another host (#1077)", async () => {
		const backend = new ScriptedBackend(["ERRAND-A"]);
		backend.held.add("ERRAND-A");
		const first = await startNode(makeDb(), backend);
		const now = new Date().toISOString();
		insertRow(
			first.db,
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
		enqueueMessage(first.db, "go", PARENT);
		first.eventBus.emit("notify:enqueued", { thread_id: PARENT });
		await waitFor(() => backend.auxTurns.length > 0, "errand is running");
		const outcome = first.server.webServer?.cancelThread?.(PARENT, undefined, {
			forwarded: true,
			queuedBefore: new Date(Date.now() + 1).toISOString(),
		});
		expect(outcome).toMatchObject({ found: true, body: { run_stopped: true } });
		const db = Database.deserialize(first.db.serialize());
		backend.open();
		await first.quiet();
		resetProcessingClientToolCalls(db);
		resetProcessingDurableWork(db, "local");
		const after = new ScriptedBackend([]);
		const node = await startNode(db, after);
		await node.quiet();
		expect(after.auxTurns).toEqual([]);
		expect(parentReports(db, "ERRAND-A")).toBe(0);
	}, 20_000);

	it("runs nothing again after an errand the parent already stored", async () => {
		const db = await killMidBatch(["ERRAND-A"], []);
		const backend = new ScriptedBackend([]);
		const node = await startNode(db, backend);
		await node.quiet();
		expect(backend.auxTurns).toEqual([]);
		expect(parentReports(db, "ERRAND-A")).toBe(0);
	}, 20_000);
});
