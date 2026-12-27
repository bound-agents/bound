/**
 * #993: a cancel goes over HTTP and messages over the WebSocket, so the daemon can
 * handle them in either order. These cases use the real server, cancel route,
 * WebSocket handler, `BoundClient` and `AcpSession`; only the loops are fakes.
 * Each arrival order is forced by holding one of the two, not by timing.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { BackgroundToolManager, RelayProcessor } from "@bound/agent";
import { BoundClient, type CancelResult } from "@bound/client";
import { applyMetricsSchema, applySchema, enqueueToolResult, insertRow } from "@bound/core";
import { type LLMBackend, ModelRouter } from "@bound/llm";
import { TypedEventEmitter } from "@bound/shared";
import { AcpSession, type AcpSessionDeps } from "../../../../../less/src/acp/session";
import { initServer } from "../server.js";

const SITE = "order-site";
const THREAD = "ordered-thread";
const logger = { debug() {}, info() {}, warn() {}, error() {} };

async function until(condition: () => boolean, message: string): Promise<void> {
	for (let i = 0; i < 400 && !condition(); i++) await new Promise((r) => setTimeout(r, 5));
	if (!condition()) throw new Error(`timed out: ${message}`);
}

describe("a cancel and the messages around it (#993)", () => {
	let db: Database;
	let bus: TypedEventEmitter;
	let server: Awaited<ReturnType<typeof initServer>>;
	let backgroundTools: BackgroundToolManager;
	let runs: Array<{ signal: AbortSignal; finish(): void }>;
	let clients: BoundClient[];
	let retries: Array<() => void>;

	beforeEach(async () => {
		db = new Database(":memory:");
		applySchema(db);
		applyMetricsSchema(db);
		bus = new TypedEventEmitter();
		backgroundTools = new BackgroundToolManager({ db, siteId: SITE, eventBus: bus });
		runs = [];
		clients = [];
		retries = [];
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
		const factory = Object.assign(
			({ abortSignal }: { abortSignal: AbortSignal }) => ({
				run: () =>
					new Promise<Record<string, unknown>>((resolve) => {
						runs.push({
							signal: abortSignal,
							finish: () => resolve({ messagesCreated: 0, toolCallsMade: 0 }),
						});
					}),
			}),
			{ backgroundTools },
		);
		server = await initServer({
			appContext: {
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
			},
			modelRouter: {
				getDefaultId: () => "m",
				getCacheTtl: () => undefined,
				getCacheWarmConfig: () => undefined,
				listBackends: () => [],
			},
			agentLoopFactory: factory,
			clusterFsObj: null,
			relayProcessor: new RelayProcessor(
				db,
				SITE,
				new Map(),
				new ModelRouter(new Map([["m", { capabilities: () => ({}) } as LLMBackend]]), "m"),
				logger,
				bus,
			),
			oauthMcpBridge: null,
			getMcpAppAccessToken: null,
			ports: { webPort: 0, syncPort: 0, webHost: "localhost", syncHost: "localhost" },
			executorTimers: {
				setTimeout: (callback: () => void) => retries.push(callback),
				clearTimeout: () => {},
			},
		} as never);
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

	const url = () => `http://localhost:${server.webServer?.port()}`;
	const connect = async (): Promise<BoundClient> => {
		const client = new BoundClient(url());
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
	const send = async (client: BoundClient, content: string) => {
		client.sendMessage(THREAD, content);
		await until(() => stored(content), `${content} was handled`);
	};
	const started = (n: number) => until(() => runs.length >= n, `run ${n} started`);
	const quiet = async () => {
		await until(() => !server.threadExecutor.isActive(THREAD), "the thread is free");
		for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
	};
	/** Send the cancel, but let the daemon see it only once `release` is called. */
	const heldCancel = (client: BoundClient) => {
		const gate = Promise.withResolvers<void>();
		const inner = client as unknown as { fetchOk(...args: unknown[]): Promise<Response> };
		const original = inner.fetchOk.bind(client);
		inner.fetchOk = async (...args) => {
			await gate.promise;
			return original(...args);
		};
		const result = client.cancelThread(THREAD);
		inner.fetchOk = original;
		return (): Promise<CancelResult> => {
			gate.resolve();
			return result;
		};
	};
	const legacyCancel = async () =>
		(await (
			await fetch(`${url()}/api/status/cancel/${THREAD}`, { method: "POST" })
		).json()) as CancelResult;
	const acp = async (client: BoundClient) => {
		const session = new AcpSession({
			sessionId: THREAD,
			cwd: "/work",
			hostname: "h",
			shell: { toolName: "boundless_bash" } as AcpSessionDeps["shell"],
			conn: {
				sessionUpdate: async () => {},
				requestPermission: () => new Promise(() => {}),
			},
			client,
			toolHandlers: new Map(),
			clientToolNames: new Set(),
			modelId: null,
			logger: logger as unknown as AcpSessionDeps["logger"],
		});
		client.on("thread:status", (data) => session.handleThreadStatus(data.active));
		const prompt = async (text: string) => {
			const outcomes: string[] = [];
			session.runPrompt(text).then(
				(response) => outcomes.push(response.stopReason),
				(error) => outcomes.push(String(error)),
			);
			await until(() => stored(text), `${text} was handled`);
			return outcomes;
		};
		return { session, prompt };
	};

	it("runs a message sent after the cancel that the daemon handled first", async () => {
		const client = await connect();
		await send(client, "first");
		await started(1);
		await send(client, "queued before");
		const release = heldCancel(client);
		await send(client, "sent after");
		const result = await release();
		expect(result.stopped).toEqual(["run", "queued_work"]);
		expect(runs[0]?.signal.aborted).toBe(true);
		runs[0]?.finish();
		await started(2);
		runs[1]?.finish();
		await quiet();
		expect(runs).toHaveLength(2);
	});

	it("does not stop a run that a later message has already started", async () => {
		const client = await connect();
		await send(client, "first");
		await started(1);
		const release = heldCancel(client);
		runs[0]?.finish();
		await quiet();
		await send(client, "sent after");
		await started(2);
		expect((await release()).run_stopped).toBe(false);
		expect(runs[1]?.signal.aborted).toBe(false);
	});

	it("starts no turn for a message sent before the cancel that arrives after it", async () => {
		const client = await connect();
		const inner = client as unknown as { sendWsMessage(msg: unknown): boolean };
		const original = inner.sendWsMessage.bind(client);
		let late: unknown;
		inner.sendWsMessage = (msg) => {
			late = msg;
			return true;
		};
		client.sendMessage(THREAD, "sent before");
		inner.sendWsMessage = original;
		await client.cancelThread(THREAD);
		original(late);
		await until(() => stored("sent before"), "the late message was stored");
		await quiet();
		expect(runs).toHaveLength(0);
		await send(client, "sent after");
		await started(1);
	});

	it("a cancel with no boundary never drops a client's message", async () => {
		const client = await connect();
		await send(client, "first");
		await started(1);
		await send(client, "maybe later");
		await legacyCancel();
		expect(runs[0]?.signal.aborted).toBe(true);
		runs[0]?.finish();
		await started(2);
	});

	it("another client's cancel drops what the daemon queued before it, and nothing after", async () => {
		const [client, other] = [await connect(), await connect()];
		await send(client, "first");
		await started(1);
		await send(client, "queued before");
		const result = await other.cancelThread(THREAD);
		expect(result.stopped).toEqual(["run", "queued_work"]);
		runs[0]?.finish();
		await quiet();
		expect(runs).toHaveLength(1);
		await send(client, "after");
		await started(2);
	});

	it("keeps a message from a client that does not number its messages", async () => {
		const client = await connect();
		await send(client, "first");
		await started(1);
		(client as unknown as { sendWsMessage(msg: unknown): boolean }).sendWsMessage({
			type: "message:send",
			thread_id: THREAD,
			content: "old client",
		});
		await until(() => stored("old client"), "stored");
		await client.cancelThread(THREAD);
		runs[0]?.finish();
		await started(2);
	});

	it("does not call a dropped tool result a message", async () => {
		const client = await connect();
		await send(client, "first");
		await started(1);
		enqueueToolResult(db, THREAD, "c1");
		expect((await client.cancelThread(THREAD)).stopped).toEqual(["run"]);
	});

	it("answers an ACP prompt queued behind another client's run when that client cancels", async () => {
		const [web, editor] = [await connect(), await connect()];
		await send(web, "web run");
		await started(1);
		const { prompt } = await acp(editor);
		const outcomes = await prompt("acp queued");
		await web.cancelThread(THREAD);
		await until(() => outcomes.length > 0, "the prompt was answered");
		runs[0]?.finish();
		await quiet();
		expect(outcomes).toEqual(["cancelled"]);
		expect(runs).toHaveLength(1);
		const next = await prompt("acp next");
		await started(2);
		runs[1]?.finish();
		await until(() => next.length > 0, "the next prompt was answered");
		expect(next).toEqual(["end_turn"]);
	});

	it("answers an ACP prompt that waits out a backoff when another client cancels", async () => {
		const [web, editor] = [await connect(), await connect()];
		db.run(
			"CREATE TRIGGER no_claim BEFORE UPDATE ON durable_work WHEN NEW.claim_state = 'processing' BEGIN SELECT RAISE(ABORT, 'disk full'); END",
		);
		const { prompt } = await acp(editor);
		const outcomes = await prompt("acp waiting");
		await until(() => retries.length > 0, "a retry is scheduled");
		await web.cancelThread(THREAD);
		db.run("DROP TRIGGER no_claim");
		await until(() => outcomes.length > 0, "the prompt was answered");
		expect(outcomes).toEqual(["cancelled"]);
	});

	it("answers it after a reconnect when the connection was down during the cancel", async () => {
		const [web, editor] = [await connect(), await connect()];
		await send(web, "web run");
		await started(1);
		const { prompt } = await acp(editor);
		const outcomes = await prompt("acp queued");
		editor.disconnect();
		await web.cancelThread(THREAD);
		expect(outcomes).toEqual([]);
		editor.connect();
		editor.subscribe(THREAD);
		await until(() => outcomes.length > 0, "the prompt was answered");
		expect(outcomes).toEqual(["cancelled"]);
	});

	it("does not answer an ACP prompt sent after its own cancel", async () => {
		const editor = await connect();
		const { session, prompt } = await acp(editor);
		const first = await prompt("acp first");
		await started(1);
		const release = heldCancel(editor);
		const cancelling = session.cancel();
		const second = await prompt("acp second");
		await release();
		await cancelling;
		runs[0]?.finish();
		await started(2);
		expect(first).toEqual(["cancelled"]);
		runs[1]?.finish();
		await until(() => second.length > 0, "the second prompt was answered");
		expect(second).toEqual(["end_turn"]);
	});
});
