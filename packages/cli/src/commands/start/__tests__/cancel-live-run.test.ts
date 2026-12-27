/**
 * #987: `POST /api/status/cancel/:threadId` stops the run that is live on the
 * thread on this host, whether an ordinary turn, a platform intake turn or a
 * background aux run. Each case goes through `initServer`, its real cancel
 * route, `ThreadExecutor` and a real `RelayProcessor`; only the loops are fakes.
 * Deadlines and backoffs run on a manual clock.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { BackgroundToolManager, RelayProcessor } from "@bound/agent";
import {
	applyMetricsSchema,
	applySchema,
	enqueueMessage,
	enqueueNotification,
	hasPending,
	insertRow,
	resetProcessingDurableDispatchForThread,
	startThreadRun,
	UNWATCHED_RUN_DEADLINE_MS,
} from "@bound/core";
import { type LLMBackend, ModelRouter } from "@bound/llm";
import { TypedEventEmitter } from "@bound/shared";
import { initServer } from "../server.js";

const SITE = "cancel-site";
const THREAD = "cancelled-thread";
const PARENT = "parent-thread";
const AGENT = "agent-1";
const CALL = "call-1";
const logger = { debug() {}, info() {}, warn() {}, error() {} };

interface LiveRun {
	threadId: string;
	signal: AbortSignal;
	finish(result?: Record<string, unknown>): void;
	fail(error: Error): void;
}

async function until(condition: () => boolean, message: string): Promise<void> {
	for (let i = 0; i < 800 && !condition(); i++) await new Promise((r) => setTimeout(r, 5));
	if (!condition()) throw new Error(`timed out: ${message}`);
}

function manualTimers() {
	let now = 0;
	let nextId = 0;
	const timers = new Map<number, { due: number; callback: () => void }>();
	return {
		setTimeout(callback: () => void, delayMs: number) {
			timers.set(++nextId, { due: now + delayMs, callback });
			return nextId;
		},
		clearTimeout(handle: unknown) {
			timers.delete(handle as number);
		},
		/** Fire what is due, and say how many timers that was. */
		advance(ms: number): number {
			now += ms;
			const due = [...timers].filter(([, timer]) => timer.due <= now);
			for (const [id, timer] of due) {
				timers.delete(id);
				timer.callback();
			}
			return due.length;
		},
	};
}

describe("cancelling a thread stops its live run (#987)", () => {
	let db: Database;
	let bus: TypedEventEmitter;
	let server: Awaited<ReturnType<typeof initServer>>;
	let processor: RelayProcessor;
	let backgroundTools: BackgroundToolManager;
	let timers: ReturnType<typeof manualTimers>;
	let runs: LiveRun[];
	let statuses: string[];
	let auxCompleted: number;

	const insert = (table: "threads" | "messages" | "agents", row: Record<string, unknown>) => {
		const now = new Date().toISOString();
		insertRow(db, table, { created_at: now, modified_at: now, deleted: 0, ...row }, SITE);
	};
	const addThread = (id: string, agentId: string | null = null) =>
		insert("threads", {
			id,
			user_id: "operator",
			interface: "web",
			host_origin: "h",
			last_message_at: new Date().toISOString(),
			agent_id: agentId,
		});
	const addMessage = (threadId: string, row: Record<string, unknown> = {}): string => {
		const id = randomUUID();
		insert("messages", {
			id,
			thread_id: threadId,
			role: "user",
			content: "hi",
			host_origin: "h",
			...row,
		});
		return id;
	};
	const live = (n: number, threadId = THREAD): LiveRun =>
		runs.filter((r) => r.threadId === threadId)[n - 1] as LiveRun;
	const started = (n: number, threadId = THREAD) =>
		until(() => live(n, threadId) !== undefined, `run ${n} on ${threadId} started`);
	const stopped = () =>
		until(() => !server.threadExecutor.isActive(THREAD), "the thread released its lock");

	const cancel = async (threadId = THREAD): Promise<Record<string, unknown>> => {
		const res = await fetch(
			`http://localhost:${server.webServer?.port()}/api/status/cancel/${threadId}`,
			{ method: "POST" },
		);
		expect(res.status).toBe(200);
		return (await res.json()) as Record<string, unknown>;
	};

	const intake = (messageId = addMessage(THREAD)): Promise<void> =>
		(processor as unknown as { runLocalThreadLoop(r: unknown): Promise<void> }).runLocalThreadLoop({
			threadId: THREAD,
			messageId,
			userId: "platform:discord",
			platform: "discord",
		});

	/** What a crash and boot do to a claim: whatever is not acknowledged runs again. */
	const wouldRunAfterRestart = (): boolean => {
		resetProcessingDurableDispatchForThread(db, THREAD);
		return hasPending(db, THREAD);
	};

	const boot = async () => {
		const hold = (threadId: string, signal: AbortSignal | undefined) =>
			new Promise<Record<string, unknown>>((resolve, reject) => {
				if (!signal) throw new Error("the run got no abort signal");
				runs.push({
					threadId,
					signal,
					finish: (result = {}) => resolve({ messagesCreated: 0, toolCallsMade: 0, ...result }),
					fail: reject,
				});
			});
		const factory = Object.assign(
			(config: { threadId: string; abortSignal?: AbortSignal }) => ({
				run: () => hold(config.threadId, config.abortSignal),
			}),
			{
				backgroundTools,
				createAuxLoopRunner:
					({ abortSignal }: { abortSignal?: AbortSignal }) =>
					({ threadId }: { threadId: string }) =>
						hold(threadId, abortSignal),
			},
		);
		const appContext = {
			db,
			config: {
				modelBackends: { backends: [], default: "m" },
				allowlist: { default_web_user: "operator", users: { operator: { display_name: "Op" } } },
			},
			optionalConfig: {},
			eventBus: bus,
			logger,
			siteId: SITE,
			hostName: "h",
		};
		processor = new RelayProcessor(
			db,
			SITE,
			new Map(),
			new ModelRouter(new Map([["m", { capabilities: () => ({}) } as LLMBackend]]), "m"),
			logger,
			bus,
			appContext as never,
			undefined,
			new Map(),
			factory as never,
		);
		server = await initServer({
			appContext,
			modelRouter: {
				getDefaultId: () => "m",
				getCacheTtl: () => undefined,
				getCacheWarmConfig: () => undefined,
				listBackends: () => [],
			},
			agentLoopFactory: factory,
			clusterFsObj: null,
			relayProcessor: processor,
			oauthMcpBridge: null,
			getMcpAppAccessToken: null,
			ports: { webPort: 0, syncPort: 0, webHost: "localhost", syncHost: "localhost" },
			executorTimers: timers,
		} as never);
	};

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		applyMetricsSchema(db);
		bus = new TypedEventEmitter();
		timers = manualTimers();
		backgroundTools = new BackgroundToolManager({ db, siteId: SITE, eventBus: bus });
		backgroundTools.attachThreadCancellation();
		runs = [];
		statuses = [];
		auxCompleted = 0;
		bus.on("status:forward", ({ thread_id, status }) => {
			if (thread_id === THREAD) statuses.push(status);
		});
		bus.on("aux:completed", () => auxCompleted++);
	});

	afterEach(async () => {
		backgroundTools.shutdown();
		server.threadExecutor.beginDrain();
		for (const run of runs) run.finish();
		await server.threadExecutor.waitForIdle(1_000);
		server.handleMessageTracker.stopWatchdog?.();
		server.stopScanIntervals();
		server.stopLeaderElections();
		await server.webServer?.stop();
		db.close();
	});

	describe("a platform intake turn", () => {
		beforeEach(async () => {
			addThread(THREAD);
			await boot();
		});

		it("is aborted, and the thread is idle once it has stopped", async () => {
			const done = intake();
			await started(1);
			expect(await cancel()).toEqual({
				cancelled: true,
				thread_id: THREAD,
				run_stopped: true,
				stopped: ["run"],
			});
			expect(live(1).signal.aborted).toBe(true);
			expect(statuses).toEqual(["thinking"]);
			live(1).finish();
			await done;
			expect(statuses).toEqual(["thinking", "idle"]);
			expect(runs).toHaveLength(1);
		});

		it("does not run again after a restart that comes before it has stopped", async () => {
			void intake();
			await started(1);
			await cancel();
			expect(wouldRunAfterRestart()).toBe(false);
		});

		for (const [name, end] of [
			["yields", (run: LiveRun) => run.finish({ yielded: true })],
			["throws", (run: LiveRun) => run.fail(new Error("aborted"))],
		] as const) {
			it(`does not run its message again when it ${name}, but runs a later one`, async () => {
				const done = intake();
				await started(1);
				await cancel();
				void intake();
				end(live(1));
				await started(2);
				expect(live(2).signal.aborted).toBe(false);
				live(2).finish();
				await done;
				await stopped();
				expect(runs).toHaveLength(2);
				expect(wouldRunAfterRestart()).toBe(false);
				expect(statuses.at(-1)).toBe("idle");
			});
		}

		it("does not run again when the cancel could not be written at first", async () => {
			const done = intake();
			await started(1);
			db.run(
				"CREATE TRIGGER refuse_ack BEFORE UPDATE ON durable_work WHEN NEW.claim_state NOT IN ('pending', 'processing') BEGIN SELECT RAISE(ABORT, 'disk full'); END",
			);
			await cancel();
			db.run("DROP TRIGGER refuse_ack");
			live(1).finish({ yielded: true });
			await done;
			expect(hasPending(db, THREAD)).toBe(false);
			expect(timers.advance(250)).toBe(1);
			await until(
				() =>
					db
						.query("SELECT 1 FROM durable_work WHERE claim_state IN ('pending', 'processing')")
						.get() === null,
				"the message was acknowledged",
			);
			expect(runs).toHaveLength(1);
		});

		it("leaves a scheduled run on the same thread alone", async () => {
			const scheduled = startThreadRun(db, bus, THREAD);
			const done = intake();
			await started(1);
			await cancel();
			live(1).finish();
			await done;
			expect(statuses).toEqual(["thinking"]);
			scheduled.end();
			expect(statuses).toEqual(["thinking", "idle"]);
		});
	});

	describe("a background aux run", () => {
		const parentResults = () =>
			db
				.query(
					"SELECT content, exit_code FROM messages WHERE thread_id = ? AND role = 'tool_result'",
				)
				.all(PARENT) as Array<{ content: string; exit_code: number | null }>;
		const cancelledResult = [
			{ content: "Error: background auxiliary invocation was cancelled by the user", exit_code: 1 },
		];

		const dispatchAux = async () => {
			addThread(PARENT);
			addThread(THREAD, AGENT);
			insert("agents", { id: AGENT, name: "worker", persona: "p" });
			await boot();
			// As in production, the seed is stored first: an older placeholder is not this aux's (#950).
			const seed = addMessage(THREAD, {
				content: "do the errand",
				metadata: JSON.stringify({ background_parent: { thread_id: PARENT, call_id: CALL } }),
			});
			addMessage(PARENT, {
				role: "tool_result",
				content: "queued",
				tool_name: CALL,
				metadata: JSON.stringify({ background: 1 }),
			});
			enqueueMessage(db, seed, THREAD);
			bus.emit("notify:enqueued", { thread_id: THREAD });
			await started(1);
		};

		it("is aborted and gives its parent one result, before a slow runner has stopped", async () => {
			await dispatchAux();
			expect((await cancel()).run_stopped).toBe(true);
			expect(live(1).signal.aborted).toBe(true);
			expect(parentResults()).toEqual(cancelledResult);
			expect(wouldRunAfterRestart()).toBe(false);
			expect(statuses).toEqual(["thinking"]);
			await started(1, PARENT);
			expect(live(1, PARENT).signal.aborted).toBe(false);
			live(1, PARENT).finish();
			live(1).finish({ summary: "finished anyway" });
			await stopped();
			expect(statuses).toEqual(["thinking", "idle"]);
			expect(parentResults()).toEqual(cancelledResult);
			expect(auxCompleted).toBe(1);
			expect(runs).toHaveLength(2);
		});

		it("reports once when the runner throws, and when it is cancelled twice", async () => {
			await dispatchAux();
			await cancel();
			await cancel();
			live(1).fail(new Error("aborted"));
			await stopped();
			expect(parentResults()).toEqual(cancelledResult);
			expect(auxCompleted).toBe(1);
		});

		it("is not retried or reported as timed out when its deadline passes after the cancel", async () => {
			await dispatchAux();
			await cancel();
			expect(timers.advance(UNWATCHED_RUN_DEADLINE_MS)).toBe(1);
			live(1).finish({ summary: "late" });
			await stopped();
			expect(parentResults()).toEqual(cancelledResult);
			expect(runs.filter((r) => r.threadId === THREAD)).toHaveLength(1);
			const seed = db.query("SELECT metadata FROM messages WHERE content = 'do the errand'").get();
			expect(JSON.stringify(seed)).not.toContain("background_timeout_attempts");
		});

		it("keeps running when its parent is cancelled", async () => {
			await dispatchAux();
			expect((await cancel(PARENT)).run_stopped).toBe(false);
			expect(live(1).signal.aborted).toBe(false);
			live(1).finish({ summary: "done" });
			await stopped();
			expect(parentResults()).toEqual([{ content: "done", exit_code: 0 }]);
		});
	});

	it("still aborts an ordinary turn", async () => {
		addThread(THREAD);
		await boot();
		enqueueMessage(db, addMessage(THREAD), THREAD);
		bus.emit("notify:enqueued", { thread_id: THREAD });
		await started(1);
		expect((await cancel()).run_stopped).toBe(true);
		expect(live(1).signal.aborted).toBe(true);
		live(1).finish();
		await stopped();
		expect(wouldRunAfterRestart()).toBe(false);
		expect(statuses).toEqual(["thinking", "idle"]);
	});

	it("counts a background tool it stopped, but not one on another thread", async () => {
		addThread(THREAD);
		addThread(PARENT);
		await boot();
		let signal: AbortSignal | undefined;
		backgroundTools.start({
			threadId: THREAD,
			callId: CALL,
			toolName: "bms_bash",
			run: (s) => {
				signal = s;
				return new Promise(() => {});
			},
		});
		await until(() => signal !== undefined, "the tool started");
		expect((await cancel(PARENT)).run_stopped).toBe(false);
		expect(signal?.aborted).toBe(false);
		expect((await cancel()).run_stopped).toBe(true);
		expect(signal?.aborted).toBe(true);
		expect((await cancel()).run_stopped).toBe(false);
	});

	it("says so when no run is live on this host", async () => {
		addThread(THREAD);
		await boot();
		startThreadRun(db, bus, THREAD).thinking();
		expect(await cancel()).toEqual({
			cancelled: true,
			thread_id: THREAD,
			run_stopped: false,
			stopped: [],
		});
		expect(statuses).toEqual(["thinking"]);
	});

	describe("work queued before the cancel (#993)", () => {
		const send = (content = "hi"): string => {
			const id = addMessage(THREAD, { content });
			enqueueMessage(db, id, THREAD);
			bus.emit("notify:enqueued", { thread_id: THREAD });
			return id;
		};
		const note = (content: string) => {
			enqueueNotification(db, THREAD, { type: "proactive", content });
			bus.emit("notify:enqueued", { thread_id: THREAD });
		};
		const stored = (content: string) =>
			db
				.query("SELECT 1 FROM messages WHERE thread_id = ? AND content LIKE ? AND deleted = 0")
				.all(THREAD, `%${content}%`).length;
		const refuse = (name: string, condition: string) =>
			db.run(
				`CREATE TRIGGER ${name} BEFORE UPDATE ON durable_work WHEN ${condition} BEGIN SELECT RAISE(ABORT, 'disk full'); END`,
			);
		const turns = () => runs.filter((r) => r.threadId === THREAD).length;
		/** Let everything already due run. Backoffs are on the manual clock. */
		const settle = async () => {
			for (let i = 0; i < 30; i++) await new Promise((r) => setTimeout(r, 0));
		};
		const begin = async () => {
			addThread(THREAD);
			await boot();
		};
		/** A message sent after the cancel runs exactly one more turn. */
		const laterMessageRuns = async () => {
			const before = turns();
			send("later");
			await started(before + 1);
			live(before + 1).finish();
			await stopped();
			await settle();
			expect(turns()).toBe(before + 1);
		};

		for (const kind of ["an ordinary", "an intake"] as const) {
			it(`a message queued behind ${kind} run starts no turn and stays in the thread`, async () => {
				await begin();
				if (kind === "an intake") void intake();
				else send();
				await started(1);
				send("queued behind");
				await cancel();
				live(1).finish();
				await stopped();
				await settle();
				expect(turns()).toBe(1);
				expect(stored("queued behind")).toBe(1);
				await laterMessageRuns();
			});
		}

		it("a claimed message does not run again when the cancelled ordinary turn yields", async () => {
			await begin();
			send();
			await started(1);
			send("queued behind");
			await cancel();
			live(1).finish({ yielded: true });
			await stopped();
			await settle();
			expect(turns()).toBe(1);
			expect(statuses.at(-1)).toBe("idle");
			await laterMessageRuns();
		});

		it("a message sent after the cancel runs once the cancelled run has stopped", async () => {
			await begin();
			send();
			await started(1);
			await cancel();
			send("later");
			live(1).finish();
			await started(2);
			live(2).finish();
			await stopped();
			expect(turns()).toBe(2);
		});

		it("neither a claimed nor a queued message runs after a restart", async () => {
			await begin();
			send();
			await started(1);
			send("queued behind");
			await cancel();
			expect(wouldRunAfterRestart()).toBe(false);
			send("later");
			expect(wouldRunAfterRestart()).toBe(true);
		});

		it("a message waiting out a backoff starts no turn when its timer fires", async () => {
			await begin();
			refuse("no_claim", "NEW.claim_state = 'processing'");
			send("backing off");
			await settle();
			const result = await cancel();
			db.run("DROP TRIGGER no_claim");
			expect(timers.advance(250)).toBe(1);
			await settle();
			expect(turns()).toBe(0);
			expect(stored("backing off")).toBe(1);
			expect(result.run_stopped).toBe(false);
			expect(result.stopped).toEqual(["queued_work"]);
			await laterMessageRuns();
		});

		it("a queued notification waits for the next turn, also across a restart", async () => {
			await begin();
			send();
			await started(1);
			note("PING");
			await cancel();
			live(1).finish();
			await stopped();
			await settle();
			expect(turns()).toBe(1);
			expect(wouldRunAfterRestart()).toBe(false);
			expect(stored("PING")).toBe(0);
			await laterMessageRuns();
			expect(stored("PING")).toBe(1);
			expect(db.query("SELECT 1 FROM durable_work WHERE claim_state != 'consumed'").all()).toEqual(
				[],
			);
		});

		it("an errand that never started is dropped, and its parent is told once", async () => {
			addThread(PARENT);
			addThread(THREAD, AGENT);
			insert("agents", { id: AGENT, name: "worker", persona: "p" });
			await boot();
			const seed = addMessage(THREAD, {
				metadata: JSON.stringify({ background_parent: { thread_id: PARENT, call_id: CALL } }),
			});
			addMessage(PARENT, {
				role: "tool_result",
				content: "queued",
				tool_name: CALL,
				metadata: JSON.stringify({ background: 1 }),
			});
			refuse("no_claim", `NEW.claim_state = 'processing' AND NEW.payload LIKE '%${THREAD}%'`);
			enqueueMessage(db, seed, THREAD);
			bus.emit("notify:enqueued", { thread_id: THREAD });
			await settle();
			await cancel();
			await cancel();
			db.run("DROP TRIGGER no_claim");
			timers.advance(250);
			await started(1, PARENT);
			await settle();
			expect(turns()).toBe(0);
			expect(auxCompleted).toBe(1);
			expect(
				db
					.query("SELECT content FROM messages WHERE thread_id = ? AND role = 'tool_result'")
					.all(PARENT),
			).toEqual([{ content: "Error: background auxiliary invocation was cancelled by the user" }]);
		});

		for (const [what, trigger, step] of [
			[
				"its notice",
				"CREATE TRIGGER refuse_write BEFORE INSERT ON messages WHEN NEW.role = 'developer' BEGIN SELECT RAISE(ABORT, 'disk full'); END",
				"notice",
			],
			[
				"the queued work",
				"CREATE TRIGGER refuse_write BEFORE UPDATE ON durable_work BEGIN SELECT RAISE(ABORT, 'disk full'); END",
				"queued_work",
			],
		] as const) {
			it(`aborts the run and reports it when ${what} cannot be written`, async () => {
				await begin();
				send();
				await started(1);
				db.run(trigger);
				const res = await fetch(
					`http://localhost:${server.webServer?.port()}/api/status/cancel/${THREAD}`,
					{ method: "POST" },
				);
				db.run("DROP TRIGGER refuse_write");
				expect(live(1).signal.aborted).toBe(true);
				expect(await res.json()).toMatchObject({ run_stopped: true, failed_steps: [step] });
			});
		}
	});
});
