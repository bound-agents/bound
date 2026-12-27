/**
 * #969: an aux that hits a usage limit must not come back as the main agent. A
 * real parent turn starts the aux, the aux's only route is capped, and whatever
 * that stored is then made due on a host through the real scheduler. Aux threads
 * use their own model, so each turn that model serves ran on the aux thread.
 */

import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { Scheduler, scheduleRateLimitResume } from "@bound/agent";
import type { AppContext } from "@bound/core";
import {
	applyMetricsSchema,
	applySchema,
	enqueueMessage,
	hasPending,
	insertRow,
} from "@bound/core";
import type { BackendConfig, LLMBackend, StreamChunk } from "@bound/llm";
import { LLMError, ModelRouter } from "@bound/llm";
import { createClusterFs } from "@bound/sandbox";
import { TypedEventEmitter } from "@bound/shared";
import { createAgentLoopFactory } from "../agent-factory.js";
import { initServer } from "../server.js";

const OWNER = "owner-site";
const OTHER = "other-site";
const PARENT = "parent-thread";
const PERSONA = "PERSONA-OF-THE-WORKER";
const HOUR = 60 * 60_000;
const logger = { debug() {}, info() {}, warn() {}, error() {} };

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
	for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function until(done: () => boolean, what: string) {
	for (let i = 0; i < 800 && !done(); i++) await new Promise((r) => setTimeout(r, 10));
	if (!done()) throw new Error(`timed out: ${what}`);
}

const CAPABILITIES = {
	streaming: true,
	tool_use: true,
	system_prompt: true,
	prompt_caching: false,
	vision: false,
	max_context: 100_000,
};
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

type Mode = "background" | "foreground" | "yard" | "crowd";

/** Runs the aux in a settled `all()` and returns the entries. */
const YARD_PROGRAM = `function* main() {
	return yield all([aux("worker", "ERRAND")], { errors: "settled" });
}`;

/** One aux more than may run at once. */
const CROWD_PROGRAM = `function* main() {
	return yield all(Array.from({ length: 21 }, () => aux("worker", "ERRAND")), { errors: "settled" });
}`;

/** The parent: starts the aux once, then answers. */
class ParentModel implements LLMBackend {
	constructor(private readonly mode: Mode) {}
	async *chat(params?: unknown): AsyncGenerator<StreamChunk> {
		const request = JSON.stringify(params ?? null);
		if (request.includes('"name":"aux"') && !request.includes("ERRAND")) {
			const inYard = this.mode === "yard" || this.mode === "crowd";
			const name = inYard ? "yard" : "aux";
			const args =
				this.mode === "crowd"
					? { program: CROWD_PROGRAM, budget: { timeout_seconds: 60, concurrency: 21 } }
					: inYard
						? { program: YARD_PROGRAM }
						: {
								action: "invoke",
								name: "worker",
								instructions: "ERRAND",
								background: this.mode === "background",
							};
			yield { type: "tool_use_start", id: "call_1", name };
			yield { type: "tool_use_args", id: "call_1", partial_json: JSON.stringify(args) };
			yield { type: "tool_use_end", id: "call_1" };
		} else yield { type: "text", content: "ok" };
		yield DONE;
	}
	capabilities() {
		return CAPABILITIES;
	}
}

/** The aux thread's model. Records which agent each turn ran as. */
class AuxModel implements LLMBackend {
	turns: string[] = [];
	/** Holds every turn until it resolves. */
	gate: () => Promise<void> = async () => {};
	constructor(private readonly resetsAt?: number) {}
	async *chat(params?: unknown): AsyncGenerator<StreamChunk> {
		const request = JSON.stringify(params ?? null);
		const persona = request.includes(PERSONA) ? "worker" : "main persona";
		this.turns.push(request.includes('"name":"task"') ? `${persona}, main tools` : persona);
		await this.gate();
		if (this.resetsAt !== undefined)
			throw new LLMError("Usage limit reached", "p", 429, undefined, undefined, this.resetsAt);
		yield { type: "text", content: "resumed work" };
		yield DONE;
	}
	capabilities() {
		return CAPABILITIES;
	}
}

function makeDb(): Database {
	const db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	const now = new Date().toISOString();
	const times = { created_at: now, modified_at: now, deleted: 0 };
	for (const site of [OWNER, OTHER])
		db.run(
			"INSERT INTO hosts (site_id, host_name, platforms, work_spool_capable, online_at, modified_at, deleted) VALUES (?1, ?1, '[]', 1, ?2, ?2, 0)",
			[site, now],
		);
	insertRow(
		db,
		"users",
		{ id: "operator", display_name: "Op", first_seen_at: now, modified_at: now, deleted: 0 },
		OWNER,
	);
	insertRow(
		db,
		"agents",
		{
			id: "aux-agent",
			name: "worker",
			persona: PERSONA,
			tools: '["query"]',
			model_hint: "aux-model",
			...times,
		},
		OWNER,
	);
	insertRow(
		db,
		"threads",
		{
			id: PARENT,
			user_id: "operator",
			interface: "web",
			host_origin: OWNER,
			color: 0,
			title: "t",
			last_message_at: now,
			...times,
		},
		OWNER,
	);
	insertRow(
		db,
		"messages",
		{
			id: "go",
			thread_id: PARENT,
			role: "user",
			content: "GO",
			host_origin: OWNER,
			...times,
		},
		OWNER,
	);
	return db;
}

async function startHost(db: Database, siteId: string, parent: LLMBackend, aux: LLMBackend) {
	const eventBus = new TypedEventEmitter();
	const backend = (id: string) => ({
		id,
		provider: "openai-compatible",
		model: id,
		logicalModel: id,
		price_per_m_input: 0,
		price_per_m_output: 0,
		price_per_m_cache_read: 0,
		price_per_m_cache_write: 0,
	});
	const appContext = {
		db,
		config: {
			modelBackends: {
				backends: [backend("parent-model"), backend("aux-model")],
				default: "parent-model",
			},
			allowlist: { default_web_user: "operator", users: { operator: { display_name: "Op" } } },
		},
		optionalConfig: {},
		eventBus,
		logger,
		siteId,
		hostName: siteId,
	} as unknown as AppContext;
	const router = new ModelRouter(
		new Map([
			["parent-model", parent],
			["aux-model", aux],
		]),
		"parent-model",
		undefined,
		new Map(
			["parent-model", "aux-model"].map((id) => [id, backend(id) as unknown as BackendConfig]),
		),
	);
	let reports = 0;
	eventBus.on("aux:completed", () => reports++);
	const agentLoopFactory = createAgentLoopFactory(
		appContext,
		router,
		undefined,
		createClusterFs({ db, siteId }),
	);
	const server = await initServer({
		appContext,
		modelRouter: router,
		agentLoopFactory,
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
	} as never);
	const idle = () => server.threadExecutor.activeThreads.size === 0;
	cleanups.push(async () => {
		server.handleMessageTracker.stopWatchdog?.();
		server.stopScanIntervals();
		server.stopLeaderElections();
		await server.webServer?.stop();
		await until(idle, "executor drained");
		db.close();
	});
	return {
		eventBus,
		reports: () => reports,
		quiet: () =>
			until(
				() => idle() && !hasPending(db, PARENT) && !hasPending(db, auxThread(db)),
				"server quiet",
			),
		/** Run every stored task as if its time had come, and wait for it to settle. */
		runDueTasks: async () => {
			db.run("UPDATE tasks SET next_run_at = ? WHERE status = 'pending'", [
				new Date(Date.now() - 1000).toISOString(),
			]);
			const handle = new Scheduler(appContext, agentLoopFactory, { leaseVerifySettleMs: 0 }).start(
				10,
			);
			cleanups.push(async () => {
				handle.stop();
				await until(() => handle.activeTaskCount === 0, "scheduler drained");
			});
			const unsettled = db.query(
				"SELECT id FROM tasks WHERE status IN ('pending', 'claimed', 'running')",
			);
			await until(() => unsettled.get() === null && handle.activeTaskCount === 0, "tasks settled");
		},
	};
}

function auxThread(db: Database): string {
	return (
		(db.query("SELECT id FROM threads WHERE agent_id IS NOT NULL").get() as { id: string } | null)
			?.id ?? ""
	);
}

const toldParent = (db: Database) =>
	(
		db
			.query(
				"SELECT content FROM messages WHERE thread_id = ? AND role = 'tool_result' ORDER BY created_at, rowid",
			)
			.all(PARENT) as Array<{ content: string }>
	).map((row) => row.content.replace(/\s*\[duration: [^\]]*\]$/, ""));

/** The parent starts the aux, whose only route is capped (or works, without `resetsAt`). */
async function runErrand(mode: Mode, resetsAt?: number) {
	const db = makeDb();
	const aux = new AuxModel(resetsAt);
	const host = await startHost(db, OWNER, new ParentModel(mode), aux);
	enqueueMessage(db, "go", PARENT);
	host.eventBus.emit("notify:enqueued", { thread_id: PARENT });
	await until(() => host.reports() === 1, "aux reported");
	await host.quiet();
	expect(aux.turns).toEqual(["worker"]);
	return { db, host };
}

/** The database as `siteId` holds it, with that host the only one up. */
async function resumeOn(siteId: string, source: Database) {
	const db = Database.deserialize(source.serialize());
	if (siteId !== OWNER) db.run("DELETE FROM durable_work");
	db.run("DELETE FROM hosts WHERE site_id != ?", [siteId]);
	const aux = new AuxModel();
	const host = await startHost(db, siteId, new ParentModel("foreground"), aux);
	await host.runDueTasks();
	await host.quiet();
	return { db, aux, host };
}

describe("a failed errand the parent waits for (#973)", () => {
	const parentResult = (db: Database) =>
		db
			.query("SELECT exit_code FROM messages WHERE thread_id = ? AND role = 'tool_result'")
			.all(PARENT);

	it("has a failing exit code in the foreground, and its text reaches the parent", async () => {
		const { db } = await runErrand("foreground", Date.now() + HOUR);
		expect(toldParent(db)[0]).toContain("Usage limit reached");
		expect(parentResult(db)).toEqual([{ exit_code: 1 }]);
	}, 20_000);

	it("keeps exit code 0 for an errand that worked", async () => {
		const { db } = await runErrand("foreground");
		expect(toldParent(db)).toEqual(["resumed work"]);
		expect(parentResult(db)).toEqual([{ exit_code: 0 }]);
	}, 20_000);

	it("is a rejected entry of a settled Yard all(), with its text", async () => {
		const { db } = await runErrand("yard", Date.now() + HOUR);
		const [entry] = JSON.parse(toldParent(db)[0]).result;
		expect(entry.status).toBe("rejected");
		expect(JSON.stringify(entry.reason)).toContain("Usage limit reached");
	}, 20_000);

	it("is a fulfilled entry of a settled Yard all() when it worked", async () => {
		const { db } = await runErrand("yard");
		expect(JSON.parse(toldParent(db)[0]).result).toEqual([
			{ status: "fulfilled", value: "resumed work" },
		]);
	}, 20_000);

	it("says that an aux over the concurrent limit did not start, why and what to do (#974)", async () => {
		const db = makeDb();
		const aux = new AuxModel();
		const host = await startHost(db, OWNER, new ParentModel("crowd"), aux);
		// The first to report is the refused one: the rest wait for it.
		aux.gate = () => until(() => host.reports() >= 1, "one aux refused");
		enqueueMessage(db, "go", PARENT);
		host.eventBus.emit("notify:enqueued", { thread_id: PARENT });
		await until(() => host.reports() === 21, "all auxes reported");
		await host.quiet();
		expect(aux.turns).toHaveLength(20);
		const entries = JSON.parse(toldParent(db)[0]).result as Array<{ status: string }>;
		const refused = entries.filter((entry) => entry.status === "rejected");
		expect(entries).toHaveLength(21);
		expect(refused).toHaveLength(1);
		const text = JSON.stringify(refused);
		expect(text).toContain("did not start");
		expect(text).toMatch(/20 .*already running/);
		expect(text).toContain("Invoke it again");
		expect(text).not.toContain("completed");
	}, 20_000);
});

for (const mode of ["background", "foreground"] as const) {
	describe(`a ${mode} aux whose only route is usage-limited (#969)`, () => {
		it("fails to its parent once, with the reset time, and stores no resume", async () => {
			const resetsAt = Date.now() + HOUR;
			const { db, host } = await runErrand(mode, resetsAt);
			const told = toldParent(db);
			expect(told).toHaveLength(1);
			expect(told[0]).toContain("Usage limit reached");
			expect(told[0]).toContain(new Date(resetsAt).toISOString());
			expect(told[0]).toMatch(/errand failed|completed with error/);
			expect(host.reports()).toBe(1);
			expect(db.query("SELECT id FROM tasks").all()).toEqual([]);
		}, 20_000);

		for (const site of [OWNER, OTHER]) {
			it(`never runs again as the main agent on ${site}`, async () => {
				const { db } = await runErrand(mode, Date.now() + HOUR);
				const after = await resumeOn(site, db);
				expect(after.aux.turns).toEqual([]);
				expect(toldParent(after.db)).toEqual(toldParent(db));
			}, 20_000);

			it(`a resume an older build stored does nothing on ${site}`, async () => {
				const { db } = await runErrand(mode);
				const { taskId } = scheduleRateLimitResume(db, OWNER, {
					threadId: auxThread(db),
					model: "aux-model",
					modelHint: "aux-model",
					routeId: "aux-model",
					resetsAt: Date.now() + HOUR,
					attempt: 1,
				});
				const messages = "SELECT id FROM messages WHERE thread_id = ? ORDER BY id";
				const before = db.query(messages).all(auxThread(db));
				const after = await resumeOn(site, db);
				expect(after.aux.turns).toEqual([]);
				expect(after.db.query(messages).all(auxThread(db))).toEqual(before);
				expect(toldParent(after.db)).toEqual(["resumed work"]);
				expect(after.host.reports()).toBe(0);
				expect(
					after.db.query("SELECT status, next_run_at FROM tasks WHERE id = ?").get(taskId),
				).toEqual({ status: "failed", next_run_at: null });
			}, 20_000);
		}
	});
}
