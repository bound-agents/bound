/**
 * #986: an ACP prompt ends when the turn that took its message ends, whatever else is
 * live on the thread. These cases use the real server, WebSocket handler, `BoundClient`
 * and `AcpSession`. The agent loops are fakes finished by hand, except where a test sets `loop`.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { BackgroundToolManager, MainAgentLoop, RelayProcessor } from "@bound/agent";
import { BoundClient } from "@bound/client";
import {
	applyMetricsSchema,
	applySchema,
	enqueueClientToolCall,
	enqueueMessage,
	enqueueNotification,
	enqueueToolResult,
	expireClientToolCalls,
	hasPending,
	insertRow,
	startThreadRun,
} from "@bound/core";
import { type LLMBackend, ModelRouter } from "@bound/llm";
import { TypedEventEmitter } from "@bound/shared";
import { AcpSession, type AcpSessionDeps } from "../../../../../less/src/acp/session";
import { initServer } from "../server.js";

const SITE = "frames-site";
const THREAD = "frames-thread";
const logger = { debug() {}, info() {}, warn() {}, error() {} };

async function until(condition: () => boolean, message: string): Promise<void> {
	for (let i = 0; i < 400 && !condition(); i++) await new Promise((r) => setTimeout(r, 5));
	if (!condition()) throw new Error(`timed out: ${message}`);
}

describe("an ACP prompt and the turn that took it (#986)", () => {
	let db: Database;
	let bus: TypedEventEmitter;
	let server: Awaited<ReturnType<typeof initServer>>;
	let processor: RelayProcessor;
	let backgroundTools: BackgroundToolManager;
	let runs: Array<{
		config: { onStreamChunk?: (chunk: unknown) => void };
		finish(result?: Record<string, unknown>): void;
		fail(error: Error): void;
	}>;
	let clients: BoundClient[];
	/** Builds the next loops, instead of the fakes. */
	let loop: ((config: never) => { run(): Promise<unknown> }) | undefined;
	/** Builds the runner of a background aux, instead of one that fails. */
	let auxRunner: (() => (() => Promise<unknown>) | undefined) | undefined;
	/** Delayed retries of the executor, run by hand. */
	let timers: Map<number, () => void>;

	const startServer = async () => {
		const factory = Object.assign(
			(config: never) =>
				loop?.(config) ?? {
					run: () =>
						new Promise<Record<string, unknown>>((resolve, reject) => {
							runs.push({
								config,
								finish: (result = {}) =>
									resolve({
										messagesCreated: 0,
										toolCallsMade: 0,
										outcome: "completed",
										...result,
									}),
								fail: reject,
							});
						}),
				},
			{
				backgroundTools,
				createAuxLoopRunner: () =>
					auxRunner ? auxRunner() : async () => ({ summary: "", error: "the aux model failed" }),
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
			factory as never,
		);
		return initServer({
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
			executorTimers: {
				setTimeout: (callback: () => void) => {
					const id = timers.size + 1;
					timers.set(id, callback);
					return id;
				},
				clearTimeout: (id: unknown) => timers.delete(id as number),
			},
		} as never);
	};

	beforeEach(async () => {
		db = new Database(":memory:");
		applySchema(db);
		applyMetricsSchema(db);
		bus = new TypedEventEmitter();
		backgroundTools = new BackgroundToolManager({ db, siteId: SITE, eventBus: bus });
		runs = [];
		clients = [];
		loop = undefined;
		auxRunner = undefined;
		timers = new Map();
		const now = new Date().toISOString();
		insertRow(
			db,
			"threads",
			{
				id: THREAD,
				user_id: "operator",
				interface: "web",
				host_origin: "h",
				created_at: now,
				modified_at: now,
				last_message_at: now,
				deleted: 0,
			},
			SITE,
		);
		server = await startServer();
	});

	afterEach(async () => {
		for (const client of clients) client.disconnect();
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

	const connect = async (): Promise<BoundClient> => {
		const client = new BoundClient(`http://localhost:${server.webServer?.port()}`);
		clients.push(client);
		let ready = false;
		client.on("thread:status", () => {
			ready = true;
		});
		client.connect();
		client.subscribe(THREAD);
		await until(() => ready, "subscribed");
		return client;
	};
	const stored = (content: string) =>
		db.query("SELECT 1 FROM messages WHERE role = 'user' AND content LIKE ?").all(`%${content}%`)
			.length === 1;
	const started = (n: number) => until(() => runs.length >= n, `run ${n} started`);
	const acp = (client: BoundClient) => {
		const statuses: boolean[] = [];
		const texts: string[] = [];
		const session = new AcpSession({
			sessionId: THREAD,
			cwd: "/work",
			hostname: "h",
			shell: { toolName: "boundless_bash" } as AcpSessionDeps["shell"],
			conn: {
				sessionUpdate: async ({ update }) => {
					if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text")
						texts.push(update.content.text);
				},
				requestPermission: () => new Promise(() => {}),
			},
			client,
			toolHandlers: new Map(),
			clientToolNames: new Set(),
			modelId: null,
			logger: logger as unknown as AcpSessionDeps["logger"],
		});
		client.on("thread:status", (data) => {
			session.handleThreadStatus(data.active);
			statuses.push(data.active);
		});
		client.on("stream:chunk", (data) => void session.handleStreamChunk(data.chunk, data.messages));
		client.on("message:created", (msg) => {
			if (msg.role === "alert") session.handleAlert(String(msg.content), msg.turn_messages);
		});
		const send = (text: string) => {
			const outcomes: string[] = [];
			session.runPrompt(text).then(
				(response) => outcomes.push(response.stopReason),
				(error) => outcomes.push(`error: ${error instanceof Error ? error.message : error}`),
			);
			return outcomes;
		};
		const prompt = async (text: string) => {
			const outcomes = send(text);
			await until(() => stored(text), `${text} was handled`);
			return outcomes;
		};
		/** Every frame the daemon has sent so far has been handled. */
		const synced = async () => {
			const seen = statuses.length;
			client.subscribe(THREAD);
			await until(() => statuses.length > seen, "the client caught up");
			await new Promise((r) => setTimeout(r, 0));
		};
		return { session, send, prompt, synced, texts, statuses };
	};
	const answered = (outcomes: string[]) => until(() => outcomes.length > 0, "the prompt ended");

	it("a scheduled run that finishes first does not end a queued prompt early", async () => {
		const { prompt, synced, statuses } = acp(await connect());
		// The prompt is stored but its turn has not started: its first claim fails.
		db.run(
			"CREATE TRIGGER no_claim BEFORE UPDATE ON durable_work WHEN NEW.claim_state = 'processing' BEGIN SELECT RAISE(ABORT, 'disk full'); END",
		);
		const outcomes = await prompt("mine");
		const scheduled = startThreadRun(db, bus, THREAD);
		scheduled.thinking();
		await until(() => statuses.includes(true), "the scheduled run shows");
		scheduled.end();
		await synced();
		expect(outcomes).toEqual([]);

		db.run("DROP TRIGGER no_claim");
		await until(() => timers.size === 1, "the retry waits");
		for (const retry of timers.values()) retry();
		await started(1);
		runs[0]?.finish();
		await answered(outcomes);
		expect(outcomes).toEqual(["end_turn"]);
	});

	it("a scheduled run that is still live does not hold a finished prompt", async () => {
		const { prompt } = acp(await connect());
		const scheduled = startThreadRun(db, bus, THREAD);
		scheduled.thinking();
		const outcomes = await prompt("mine");
		await started(1);
		runs[0]?.finish();
		await answered(outcomes);
		expect(outcomes).toEqual(["end_turn"]);
		scheduled.end();
	});

	it("rejects the prompt when its turn fails, by result or by throw", async () => {
		const { prompt } = acp(await connect());
		const first = await prompt("one");
		await started(1);
		runs[0]?.finish({ outcome: "model-failed", error: "no such model" });
		await answered(first);
		expect(first[0]).toContain("no such model");
		const second = await prompt("two");
		await started(2);
		runs[1]?.fail(new Error("loop broke"));
		await answered(second);
		expect(second[0]).toContain("loop broke");
	});

	for (const [name, end, expected] of [
		[
			"is refused",
			(run) => run.finish({ refusal: "Model safety filter stopped generation" }),
			"error: Model safety filter stopped generation",
		],
		["throws", (run) => run.fail(new Error("loop broke")), "error: loop broke"],
		[
			"stalls",
			(run) => run.finish({ outcome: "aborted", abortReason: "no agent activity" }),
			"error: no agent activity",
		],
		["completes", (run) => run.finish(), "end_turn"],
	] as Array<[string, (run: (typeof runs)[number]) => void, string]>) {
		it(`gives a prompt its result when the platform turn that took it ${name} (#1002)`, async () => {
			const { prompt } = acp(await connect());
			const intake = (
				processor as unknown as { runLocalThreadLoop(r: unknown): Promise<void> }
			).runLocalThreadLoop({
				threadId: THREAD,
				messageId: "from-platform",
				userId: "platform:discord",
				platform: "discord",
			});
			await started(1);
			const outcomes = await prompt("mine");
			runs[0]?.finish({ outcome: "yielded", yielded: true });
			await started(2);
			const run = runs[1];
			if (run) end(run);
			await answered(outcomes);
			await intake;
			expect(outcomes).toHaveLength(1);
			expect(outcomes[0]).toContain(expected);
			expect(runs).toHaveLength(2);
		});
	}

	const foreignAux = () => {
		db.run("UPDATE threads SET agent_id = 'agent-1' WHERE id = ?", [THREAD]);
		const now = new Date().toISOString();
		insertRow(
			db,
			"messages",
			{
				id: "seed",
				thread_id: THREAD,
				role: "user",
				content: "errand",
				created_at: now,
				modified_at: now,
				host_origin: "other-site",
				deleted: 0,
				metadata: JSON.stringify({ background_parent: { thread_id: "p", call_id: "c" } }),
			},
			SITE,
		);
	};
	const contents = (role: string) =>
		(
			db
				.query("SELECT content FROM messages WHERE thread_id = ? AND role = ?")
				.all(THREAD, role) as Array<{ content: string }>
		).map((row) => row.content);

	it("rejects a prompt on a background aux that another host runs", async () => {
		foreignAux();
		const { prompt } = acp(await connect());
		const outcomes = await prompt("mine");
		await answered(outcomes);
		expect(outcomes[0]).toContain("This auxiliary agent runs on host other-site");
		expect(runs).toHaveLength(0);
	});

	/** Runs the pending retries of the executor, once each. */
	const retry = async () => {
		await until(() => timers.size > 0, "a retry waits");
		const due = [...timers.values()];
		timers.clear();
		for (const run of due) run();
	};
	const refuseAck = (eventType: string) =>
		db.run(
			`CREATE TRIGGER no_ack BEFORE UPDATE ON durable_work WHEN NEW.claim_state = 'consumed' AND json_extract(NEW.payload, '$.event_type') = '${eventType}' BEGIN SELECT RAISE(ABORT, 'disk full'); END`,
		);

	for (const [name, eventType, enqueue] of [
		["tool result", "tool_result", () => enqueueToolResult(db, THREAD, "c9")],
		[
			"stored notification",
			"notification",
			() => enqueueNotification(db, THREAD, { type: "proactive", content: "news" }),
		],
	] as Array<[string, string, () => unknown]>) {
		it(`rejects it with the alert when a ${name} claimed after it cannot be acknowledged at first (#1002)`, async () => {
			foreignAux();
			const { prompt } = acp(await connect());
			// The first claim fails, so that the next one takes both, the prompt first.
			db.run(
				"CREATE TRIGGER no_claim BEFORE UPDATE ON durable_work WHEN NEW.claim_state = 'processing' BEGIN SELECT RAISE(ABORT, 'disk full'); END",
			);
			const outcomes = await prompt("mine");
			await until(() => timers.size > 0, "the claim failed");
			enqueue();
			db.run("DROP TRIGGER no_claim");
			refuseAck(eventType);
			await retry();
			await until(() => timers.size > 0, "the acknowledgement failed");
			expect(outcomes).toEqual([]);
			db.run("DROP TRIGGER no_ack");
			await retry();
			await answered(outcomes);
			expect(outcomes).toEqual([expect.stringContaining("runs on host other-site")]);
			expect(contents("alert")).toHaveLength(1);
			expect(contents("developer")).toHaveLength(eventType === "notification" ? 1 : 0);
			expect(runs).toHaveLength(0);
			expect(hasPending(db, THREAD)).toBe(false);
		});
	}

	it("rejects it with the alert when a notification claimed with it cannot be written, and writes that later, once (#1002)", async () => {
		foreignAux();
		const { prompt } = acp(await connect());
		db.run(
			"CREATE TRIGGER no_note BEFORE INSERT ON messages WHEN NEW.role = 'developer' BEGIN SELECT RAISE(ABORT, 'disk full'); END",
		);
		enqueueNotification(db, THREAD, { type: "proactive", content: "news" });
		const first = await prompt("one");
		await answered(first);
		expect(first).toEqual([expect.stringContaining("runs on host other-site")]);
		expect(contents("developer")).toEqual([]);
		db.run("DROP TRIGGER no_note");
		for (const text of ["two", "three"]) {
			const outcomes = await prompt(text);
			await answered(outcomes);
			expect(outcomes).toEqual([expect.stringContaining("runs on host other-site")]);
			expect(contents("developer")).toEqual([expect.stringContaining("news")]);
		}
		expect(first).toHaveLength(1);
	});

	/** The model call fails with an error that has no message, in the real loop. */
	it("rejects the prompt when the model call fails without a message (#1002)", async () => {
		const backend = {
			// biome-ignore lint/correctness/useYield: the call fails before any output
			async *chat() {
				throw new Error("");
			},
			capabilities: () => ({ streaming: true, tool_use: true, max_context: 8000 }),
		} as unknown as LLMBackend;
		let loops = 0;
		loop = (config) => {
			loops++;
			return new MainAgentLoop(
				{ db, logger, eventBus: bus, hostName: "h", siteId: SITE } as never,
				{ exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }) },
				new ModelRouter(new Map([["m", backend]]), "m"),
				config,
			);
		};
		const { prompt } = acp(await connect());
		const outcomes = await prompt("mine");
		await answered(outcomes);
		expect(outcomes).toEqual([expect.stringContaining("error: ")]);
		expect(loops).toBe(1);
	});

	it("rejects the prompt when its turn fails or throws without a message (#1002)", async () => {
		const { prompt } = acp(await connect());
		const first = await prompt("one");
		await started(1);
		runs[0]?.finish({ outcome: "model-failed", error: "" });
		await answered(first);
		expect(first).toEqual([expect.stringContaining("The turn failed without an error message.")]);
		const second = await prompt("two");
		await started(2);
		runs[1]?.fail(new TypeError(""));
		await answered(second);
		expect(second).toEqual([expect.stringContaining("TypeError")]);
		expect(runs).toHaveLength(2);
	});

	const backgroundAux = (withAgent = true) => {
		db.run("UPDATE threads SET agent_id = 'agent-1' WHERE id = ?", [THREAD]);
		const now = new Date().toISOString();
		const row = { created_at: now, modified_at: now, deleted: 0 };
		if (withAgent) {
			insertRow(db, "agents", { id: "agent-1", name: "a", persona: "p", ...row }, SITE);
		}
		const seed = {
			id: "seed",
			thread_id: THREAD,
			role: "user",
			content: "errand",
			host_origin: SITE,
			metadata: JSON.stringify({ background_parent: { thread_id: "p", call_id: "c" } }),
		};
		insertRow(db, "messages", { ...seed, ...row }, SITE);
	};

	it("rejects a prompt on a background aux whose runner throws", async () => {
		backgroundAux();
		auxRunner = () => async () => {
			throw new Error("the runner broke");
		};
		const { prompt } = acp(await connect());
		const outcomes = await prompt("mine");
		await answered(outcomes);
		expect(outcomes[0]).toContain("the runner broke");
	});

	it("rejects a prompt on a background aux whose agent is missing", async () => {
		backgroundAux(false);
		const { prompt } = acp(await connect());
		const outcomes = await prompt("mine");
		await answered(outcomes);
		expect(outcomes[0]).toContain("agent identity agent-1 not found");
	});

	it("rejects a prompt on a background aux when the host has no runner", async () => {
		backgroundAux();
		auxRunner = () => undefined;
		const { prompt } = acp(await connect());
		const outcomes = await prompt("mine");
		await answered(outcomes);
		expect(outcomes[0]).toContain("cannot construct auxiliary loops");
	});

	it("rejects a prompt on a background aux that fails without a message, and tells the parent (#1002)", async () => {
		backgroundAux();
		const now = new Date().toISOString();
		insertRow(
			db,
			"messages",
			{
				id: "placeholder",
				thread_id: "p",
				role: "tool_result",
				content: "[running]",
				tool_name: "c",
				metadata: JSON.stringify({ background: true, aux_thread: THREAD }),
				host_origin: SITE,
				created_at: now,
				modified_at: now,
				deleted: 0,
			},
			SITE,
		);
		auxRunner = () => async () => ({ summary: "half done", error: "" });
		const { prompt } = acp(await connect());
		const outcomes = await prompt("mine");
		await answered(outcomes);
		expect(outcomes).toEqual([expect.stringContaining("failed without an error message")]);
		expect(
			db.query("SELECT content, exit_code FROM messages WHERE id = 'placeholder'").get(),
		).toEqual({
			content: expect.stringContaining("errand failed: "),
			exit_code: 1,
		});
	});

	it("rejects a prompt on a background aux whose loop fails", async () => {
		backgroundAux();
		const { prompt } = acp(await connect());
		const outcomes = await prompt("mine");
		await answered(outcomes);
		expect(outcomes[0]).toContain("the aux model failed");
	});

	it("rejects the prompt with the refusal when a safety filter stops the reply", async () => {
		const backend = {
			async *chat() {
				yield {
					type: "done",
					usage: { input_tokens: 9, output_tokens: 0, estimated: false },
					finish_reason: "content-filter",
				};
			},
			capabilities: () => ({ streaming: true, tool_use: true, max_context: 8000 }),
		} as unknown as LLMBackend;
		const context = { db, logger, eventBus: bus, hostName: "h", siteId: SITE };
		const results: unknown[] = [];
		loop = (config) => {
			const real = new MainAgentLoop(
				context as never,
				{ exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }) },
				new ModelRouter(new Map([["m", backend]]), "m"),
				config,
			);
			return {
				run: async () => {
					const result = await real.run();
					results.push(result);
					return result;
				},
			};
		};
		const { prompt } = acp(await connect());
		const outcomes = await prompt("mine");
		await answered(outcomes);
		expect(outcomes[0]).toContain("Model safety filter stopped generation");
		// Nothing else that reads the result may take it for a failure and retry.
		expect(results).toEqual([expect.objectContaining({ outcome: "completed" })]);
		expect(results[0]).not.toHaveProperty("error");
	});

	it("lets a running prompt finish in a drain, and does not fail a queued one", async () => {
		const [first, second] = [await connect(), await connect()];
		const running = await acp(first).prompt("one");
		await started(1);
		const queued = acp(second);
		const waiting = await queued.prompt("two");
		server.threadExecutor.beginDrain();
		runs[0]?.finish();
		await answered(running);
		expect(running).toEqual(["end_turn"]);
		second.disconnect();
		second.connect();
		second.subscribe(THREAD);
		await until(() => second.connectionState === "connected", "connected");
		await queued.synced();
		expect(waiting).toEqual([]);
		expect(runs).toHaveLength(1);
	});

	it("ends a yielded prompt when the next claim finds nothing", async () => {
		const { prompt } = acp(await connect());
		const outcomes = await prompt("mine");
		await started(1);
		db.run("UPDATE durable_work SET claim_state = 'consumed'");
		runs[0]?.finish({ outcome: "yielded", yielded: true });
		await answered(outcomes);
		expect(outcomes).toEqual(["end_turn"]);
		expect(runs).toHaveLength(1);
	});

	it("answers cancelled when another client stops the turn", async () => {
		const [web, editor] = [await connect(), await connect()];
		const { prompt } = acp(editor);
		const outcomes = await prompt("mine");
		await started(1);
		await web.cancelThread(THREAD);
		runs[0]?.finish({ outcome: "aborted" });
		await answered(outcomes);
		expect(outcomes).toEqual(["cancelled"]);
	});

	it("ends the prompt when the turn is parked on a usage limit", async () => {
		const { prompt } = acp(await connect());
		const outcomes = await prompt("mine");
		await started(1);
		runs[0]?.finish({ outcome: "parked" });
		await answered(outcomes);
		expect(outcomes).toEqual(["end_turn"]);
	});

	it("keeps the prompt open across a yield, and ends it with the batch that took it", async () => {
		const [web, editor] = [await connect(), await connect()];
		const { prompt, synced } = acp(editor);
		const outcomes = await prompt("mine");
		await started(1);
		web.sendMessage(THREAD, "another");
		await until(() => stored("another"), "stored");
		runs[0]?.finish({ outcome: "yielded", yielded: true });
		await started(2);
		await synced();
		expect(outcomes).toEqual([]);
		runs[1]?.finish();
		await answered(outcomes);
		expect(outcomes).toEqual(["end_turn"]);
	});

	const toolCall = (options = {}) =>
		enqueueClientToolCall(
			db,
			THREAD,
			{ call_id: "c1", tool_name: "boundless_read", arguments: {} },
			"conn",
			options,
		);
	/** The client's result: the call is closed and its wake queued. */
	const answerCall = () => {
		db.run(
			"UPDATE durable_work SET claim_state = 'consumed' WHERE json_extract(payload, '$.event_type') = 'client_tool_call'",
		);
		enqueueToolResult(db, THREAD, "c1");
		bus.emit("notify:enqueued", { thread_id: THREAD });
	};

	it("keeps the prompt open while its turn waits for a client tool", async () => {
		const { prompt, synced } = acp(await connect());
		const outcomes = await prompt("mine");
		await started(1);
		toolCall();
		runs[0]?.finish();
		await until(() => !server.threadExecutor.isActive(THREAD), "suspended");
		await synced();
		expect(outcomes).toEqual([]);
		answerCall();
		await started(2);
		await synced();
		expect(outcomes).toEqual([]);
		runs[1]?.finish();
		await answered(outcomes);
		expect(outcomes).toEqual(["end_turn"]);
	});

	it("keeps the prompt open when the client answers before the run has ended", async () => {
		const { prompt, synced } = acp(await connect());
		const outcomes = await prompt("mine");
		await started(1);
		toolCall();
		answerCall();
		runs[0]?.finish();
		await started(2);
		await synced();
		expect(outcomes).toEqual([]);
		runs[1]?.finish();
		await answered(outcomes);
		expect(outcomes).toEqual(["end_turn"]);
	});

	it("ends a waiting prompt when the thread is cancelled, or its call is lost", async () => {
		const [web, editor] = [await connect(), await connect()];
		const { prompt } = acp(editor);
		const first = await prompt("one");
		await started(1);
		toolCall();
		runs[0]?.finish();
		await until(() => !server.threadExecutor.isActive(THREAD), "suspended");
		await web.cancelThread(THREAD);
		await answered(first);
		expect(first).toEqual(["cancelled"]);

		const second = await prompt("two");
		await started(2);
		toolCall();
		runs[1]?.finish();
		await until(() => !server.threadExecutor.isActive(THREAD), "suspended again");
		expireClientToolCalls(db, -60_000);
		bus.emit("notify:enqueued", { thread_id: THREAD });
		await answered(second);
		expect(second).toEqual(["end_turn"]);
	});

	const idle = () => until(() => !server.threadExecutor.isActive(THREAD), "no run is live");
	/** A notification started a turn, which now waits for a client tool. */
	const notifiedTurnWaits = async () => {
		enqueueNotification(db, THREAD, { type: "proactive", content: "news" });
		bus.emit("notify:enqueued", { thread_id: THREAD });
		await started(1);
		toolCall();
		runs[0]?.finish();
		await idle();
	};

	it("another run's client call does not hold a finished prompt", async () => {
		const { prompt } = acp(await connect());
		await notifiedTurnWaits();
		const outcomes = await prompt("mine");
		await started(2);
		runs[1]?.finish();
		await answered(outcomes);
		expect(outcomes).toEqual(["end_turn"]);
		answerCall();
		await started(3);
		runs[2]?.finish({ outcome: "model-failed", error: "late" });
		await idle();
		expect(outcomes).toEqual(["end_turn"]);
	});

	it("a call that a scheduled run awaits does not hold a finished prompt", async () => {
		const { prompt } = acp(await connect());
		toolCall({ inlineOwned: true });
		const outcomes = await prompt("mine");
		await started(1);
		runs[0]?.finish();
		await answered(outcomes);
		expect(outcomes).toEqual(["end_turn"]);
	});

	it("a prompt that waits for its client call neither holds nor joins a later one", async () => {
		const [first, second] = [acp(await connect()), acp(await connect())];
		const waiting = await first.prompt("one");
		await started(1);
		toolCall();
		runs[0]?.finish();
		await idle();
		const failing = await second.prompt("two");
		await started(2);
		runs[1]?.finish({ outcome: "model-failed", error: "only two" });
		await answered(failing);
		await idle();
		const finishing = await second.prompt("three");
		await started(3);
		runs[2]?.finish();
		await answered(finishing);
		expect(finishing).toEqual(["end_turn"]);
		await first.synced();
		expect(waiting).toEqual([]);
		answerCall();
		await started(4);
		await first.synced();
		expect(waiting).toEqual([]);
		runs[3]?.finish();
		await answered(waiting);
		expect(waiting).toEqual(["end_turn"]);
	});

	/** The daemon restarts on the same database while the editor is disconnected. */
	const restart = async (editor: BoundClient, whileDown = () => {}) => {
		editor.disconnect();
		server.threadExecutor.beginDrain();
		for (const run of runs) run.finish();
		await idle();
		server.handleMessageTracker.stopWatchdog?.();
		server.stopScanIntervals();
		server.stopLeaderElections();
		await server.webServer?.stop();
		whileDown();
		bus = new TypedEventEmitter();
		server = await startServer();
		Object.assign(editor, { wsUrl: `ws://localhost:${server.webServer?.port()}/ws` });
		editor.connect();
		editor.subscribe(THREAD);
	};
	const forget = (text: string) =>
		db.run(
			"DELETE FROM durable_work WHERE json_extract(payload, '$.message_id') IN (SELECT id FROM messages WHERE content LIKE ?)",
			[`%${text}%`],
		);

	it("a lost message does not join another turn that waits after a restart", async () => {
		const editor = await connect();
		const { prompt } = acp(editor);
		await notifiedTurnWaits();
		const outcomes = await prompt("lost");
		await started(2);
		await restart(editor, () => forget("lost"));
		await answered(outcomes);
		expect(outcomes[0]).toContain("no record of this message");
	});

	it("a lost message does not take the place of one from a platform", async () => {
		const editor = await connect();
		const { prompt } = acp(editor);
		const outcomes = await prompt("lost");
		await started(1);
		await restart(editor, () => {
			forget("lost");
			enqueueMessage(db, "from-platform", THREAD);
			db.run("UPDATE durable_work SET created_at = '2026-01-01T00:00:00.000Z'");
		});
		await answered(outcomes);
		expect(outcomes[0]).toContain("no record of this message");
	});

	it("a prompt whose turn waits for a client tool stays open across a restart", async () => {
		const editor = await connect();
		const { prompt } = acp(editor);
		const outcomes = await prompt("mine");
		await started(1);
		toolCall();
		runs[0]?.finish();
		await idle();
		await restart(editor);
		answerCall();
		await started(2);
		await until(() => editor.connectionState === "connected", "connected");
		expect(outcomes).toEqual([]);
		runs[1]?.finish();
		await answered(outcomes);
		expect(outcomes).toEqual(["end_turn"]);
	});

	it("rejects a prompt whose turn failed before a restart", async () => {
		const editor = await connect();
		const { prompt } = acp(editor);
		const outcomes = await prompt("mine");
		await started(1);
		editor.disconnect();
		runs[0]?.finish({ outcome: "model-failed", error: "went away" });
		await idle();
		await restart(editor);
		await answered(outcomes);
		expect(outcomes[0]).toContain("The turn that took this message failed");
	});

	it("reports after a reconnect what happened while the connection was down", async () => {
		const editor = await connect();
		const { prompt, synced } = acp(editor);
		const scheduled = startThreadRun(db, bus, THREAD);
		scheduled.thinking();
		const first = await prompt("one");
		await started(1);
		editor.disconnect();
		runs[0]?.finish({ outcome: "model-failed", error: "went away" });
		await until(() => !server.threadExecutor.isActive(THREAD), "the turn ended");
		editor.connect();
		editor.subscribe(THREAD);
		await answered(first);
		expect(first[0]).toContain("went away");

		const second = await prompt("two");
		await started(2);
		editor.disconnect();
		editor.connect();
		editor.subscribe(THREAD);
		await until(() => editor.connectionState === "connected", "connected");
		scheduled.end();
		await synced();
		expect(second).toEqual([]);
		runs[1]?.finish();
		await answered(second);
		expect(second).toEqual(["end_turn"]);
	});

	it("rejects a prompt whose message the daemon refused", async () => {
		const { send } = acp(await connect());
		const outcomes = send("x".repeat(3 * 1024 * 1024));
		await answered(outcomes);
		expect(outcomes[0]).toContain("Maximum content length");
	});

	it("a scheduled run's status does not end the hiding of a cancelled turn's text", async () => {
		const { session, prompt, texts, synced } = acp(await connect());
		await prompt("one");
		await started(1);
		await session.cancel();
		const second = await prompt("two");
		const scheduled = startThreadRun(db, bus, THREAD);
		scheduled.thinking();
		bus.emit("stream:chunk", { thread_id: THREAD, chunk: { type: "text", content: "stale" } });
		await synced();
		expect(texts.join("")).not.toContain("stale");
		runs[0]?.finish({ outcome: "aborted" });
		await started(2);
		bus.emit("stream:chunk", { thread_id: THREAD, chunk: { type: "text", content: "fresh" } });
		runs[1]?.finish();
		await answered(second);
		expect(second).toEqual(["end_turn"]);
		expect(texts.join("")).toContain("fresh");
		scheduled.end();
	});

	it("keeps the idle rule with a daemon that does not advertise turn frames", async () => {
		const client = await connect();
		client.handleWsMessage(JSON.stringify({ type: "session:capabilities", capabilities: [] }));
		const { prompt, synced } = acp(client);
		const scheduled = startThreadRun(db, bus, THREAD);
		scheduled.thinking();
		const outcomes = await prompt("mine");
		await started(1);
		runs[0]?.finish();
		await until(() => !server.threadExecutor.isActive(THREAD), "the turn ended");
		await synced();
		expect(outcomes).toEqual([]);
		scheduled.end();
		await answered(outcomes);
		expect(outcomes).toEqual(["end_turn"]);
	});

	/** A text chunk the run streams, as the real loop does. */
	const stream = (run: (typeof runs)[number] | undefined, content: string) =>
		run?.config.onStreamChunk?.({ type: "text", content });

	it("another run's text shows but does not save a failing prompt (#1002)", async () => {
		const { prompt, texts } = acp(await connect());
		enqueueNotification(db, THREAD, { type: "proactive", content: "news" });
		bus.emit("notify:enqueued", { thread_id: THREAD });
		await started(1);
		const outcomes = await prompt("mine");
		stream(runs[0], "about the news");
		runs[0]?.finish();
		await started(2);
		runs[1]?.finish({ outcome: "model-failed", error: "only mine failed" });
		await answered(outcomes);
		expect(outcomes).toEqual([expect.stringContaining("only mine failed")]);
		expect(texts.join("")).toContain("about the news");
	});

	it("rejects a prompt whose own turn fails after streaming text (#1002)", async () => {
		const { prompt, texts } = acp(await connect());
		const outcomes = await prompt("mine");
		await started(1);
		stream(runs[0], "half an answer");
		runs[0]?.finish({ outcome: "model-failed", error: "cut off" });
		await answered(outcomes);
		expect(outcomes).toEqual([expect.stringContaining("cut off")]);
		expect(texts.join("")).toContain("half an answer");
	});

	it("attributes output after a reconnect during the turn (#1002)", async () => {
		const editor = await connect();
		const { prompt, texts, synced } = acp(editor);
		const outcomes = await prompt("mine");
		await started(1);
		editor.disconnect();
		editor.connect();
		editor.subscribe(THREAD);
		await until(() => editor.connectionState === "connected", "connected");
		await synced();
		stream(runs[0], "after the reconnect");
		runs[0]?.finish({ outcome: "model-failed", error: "failed late" });
		await answered(outcomes);
		expect(outcomes).toEqual([expect.stringContaining("failed late")]);
		expect(texts.join("")).toContain("after the reconnect");
	});

	it("keeps today's rule for output that names no run, as from an older daemon (#1002)", async () => {
		const { prompt, texts } = acp(await connect());
		const outcomes = await prompt("mine");
		await started(1);
		bus.emit("stream:chunk", { thread_id: THREAD, chunk: { type: "text", content: "unnamed" } });
		await until(() => texts.join("").includes("unnamed"), "shown");
		runs[0]?.finish();
		await answered(outcomes);
		expect(outcomes).toEqual(["end_turn"]);
	});

	it("output of an overlapping run, also one relayed from another host, is not the prompt's (#1002)", async () => {
		const { prompt, texts } = acp(await connect());
		const outcomes = await prompt("mine");
		await started(1);
		// Another run on the thread, here or on a peer, names the messages it took.
		const other = [{ client_id: "another-client", client_seq: 7 }];
		bus.emit("stream:chunk", {
			thread_id: THREAD,
			chunk: { type: "text", content: "from the other run" },
			messages: other,
		});
		await until(() => texts.join("").includes("from the other run"), "shown");
		stream(runs[0], "mine so far");
		runs[0]?.finish({ outcome: "model-failed", error: "mine failed" });
		await answered(outcomes);
		expect(outcomes).toEqual([expect.stringContaining("mine failed")]);
	});
});
