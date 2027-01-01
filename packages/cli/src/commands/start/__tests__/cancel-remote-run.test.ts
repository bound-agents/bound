/**
 * #1077: a stop sent to host A reaches a turn that runs on host B. Each host runs
 * `initServer` with its real cancel route, `ThreadExecutor` and `RelayProcessor`;
 * only the loops are fakes. Durable work moves between the two databases through
 * `pump`, which stands in for the sync spool.
 */
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { BackgroundToolManager, RelayProcessor } from "@bound/agent";
import {
	applyMetricsSchema,
	applySchema,
	createExternalWakeStopRequest,
	enqueueMessage,
	hasPending,
	insertDurableWork,
	insertRow,
	LOCAL_WORK_TARGET,
	readExternalWakeTurn,
} from "@bound/core";
import { type LLMBackend, ModelRouter } from "@bound/llm";
import { TypedEventEmitter } from "@bound/shared";
import { createThreadCancelForwarder, initServer } from "../server.js";

const A = "site-a";
const B = "site-b";
const THREAD = "remote-thread";
const CLIENT = "web-client";
const logger = { debug() {}, info() {}, warn() {}, error() {} };

interface Run {
	threadId: string;
	signal: AbortSignal;
	finish(): void;
}

interface Host {
	siteId: string;
	db: Database;
	bus: TypedEventEmitter;
	runs: Run[];
	server: Awaited<ReturnType<typeof initServer>>;
	processor: RelayProcessor;
	stop(): Promise<void>;
}

async function until(condition: () => boolean, message: string): Promise<void> {
	for (let i = 0; i < 800 && !condition(); i++) await new Promise((r) => setTimeout(r, 5));
	if (!condition()) throw new Error(`timed out: ${message}`);
}

function seed(db: Database, options: { bStale?: boolean }): void {
	const fresh = new Date().toISOString();
	const stale = new Date(Date.now() - 24 * 60 * 60_000).toISOString();
	for (const [siteId, name] of [
		[A, "host-a"],
		[B, "host-b"],
	] as const) {
		const at = siteId === B && options.bStale ? stale : fresh;
		db.run(
			"INSERT INTO hosts (site_id, host_name, version, platforms, work_spool_capable, online_at, modified_at, deleted) VALUES (?, ?, '0.0.385', '[]', 1, ?, ?, 0)",
			[siteId, name, at, at],
		);
	}
	insertRow(
		db,
		"threads",
		{
			id: THREAD,
			user_id: "operator",
			interface: "web",
			host_origin: "host-b",
			created_at: fresh,
			modified_at: fresh,
			last_message_at: fresh,
			deleted: 0,
		},
		A,
	);
}

/** The thread's latest turn ran on `siteId`: what a turn on that host records. */
function recordTurnOn(db: Database, siteId: string): void {
	db.run(
		"INSERT INTO turns (id, thread_id, model_id, tokens_in, tokens_out, created_at, host_origin, deleted) VALUES (?, ?, 'm', 1, 1, ?, ?, 0)",
		[randomUUID(), THREAD, new Date().toISOString(), siteId],
	);
}

async function startHost(
	siteId: string,
	options: { bStale?: boolean; forwardTimeoutMs?: number } = {},
): Promise<Host> {
	const db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	// Startup stores the site ID before the server exists (#1084).
	db.run("INSERT INTO host_meta (key, value) VALUES ('site_id', ?)", [siteId]);
	seed(db, options);
	const bus = new TypedEventEmitter();
	const backgroundTools = new BackgroundToolManager({ db, siteId, eventBus: bus });
	backgroundTools.attachThreadCancellation();
	const runs: Run[] = [];
	const factory = Object.assign(
		(config: { threadId: string; abortSignal?: AbortSignal }) => ({
			run: () =>
				new Promise<Record<string, unknown>>((resolve) => {
					if (!config.abortSignal) throw new Error("the run got no abort signal");
					runs.push({
						threadId: config.threadId,
						signal: config.abortSignal,
						finish: () => resolve({ messagesCreated: 0, toolCallsMade: 0 }),
					});
				}),
		}),
		{ backgroundTools },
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
		siteId,
		hostName: siteId === A ? "host-a" : "host-b",
	};
	const processor = new RelayProcessor(
		db,
		siteId,
		new Map(),
		new ModelRouter(new Map([["m", { capabilities: () => ({}) } as LLMBackend]]), "m"),
		logger,
		bus,
		appContext as never,
		undefined,
		factory as never,
	);
	const server = await initServer({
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
		executorTimers: { setTimeout: () => 0, clearTimeout: () => {} },
		...(options.forwardTimeoutMs !== undefined && {
			threadCancelForwardTimeoutMs: options.forwardTimeoutMs,
		}),
	} as never);
	const handle = processor.start(10);
	return {
		siteId,
		db,
		bus,
		runs,
		server,
		processor,
		async stop() {
			handle.stop();
			backgroundTools.shutdown();
			server.threadExecutor.beginDrain();
			for (const run of runs) run.finish();
			await server.threadExecutor.waitForIdle(1_000);
			server.handleMessageTracker.stopWatchdog?.();
			server.stopScanIntervals();
			server.stopLeaderElections();
			await server.webServer?.stop();
			db.close();
		},
	};
}

/** Move pending rows addressed to `target` from one host's spool to the other's. */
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

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
	for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function cluster(options: { forwardTimeoutMs?: number } = {}) {
	const a = await startHost(A, options);
	const b = await startHost(B);
	cleanups.push(
		() => b.stop(),
		() => a.stop(),
	);
	recordTurnOn(a.db, B);
	const timer = setInterval(() => {
		pump(a.db, b.db, B);
		pump(b.db, a.db, A);
	}, 5);
	cleanups.push(() => clearInterval(timer));
	return { a, b };
}

/** A user message from `client`, numbered `seq`, queued on `host` (#993). */
function send(host: Host, seq: number, client = CLIENT): string {
	const now = new Date().toISOString();
	const id = randomUUID();
	insertRow(
		host.db,
		"messages",
		{
			id,
			thread_id: THREAD,
			role: "user",
			content: `message ${seq}`,
			host_origin: "host-b",
			created_at: now,
			modified_at: now,
			deleted: 0,
		},
		host.siteId,
	);
	enqueueMessage(host.db, id, THREAD, { client_id: client, client_seq: seq });
	host.bus.emit("notify:enqueued", { thread_id: THREAD });
	return id;
}

async function cancel(host: Host, lastSeq?: number): Promise<Record<string, unknown>> {
	const res = await fetch(
		`http://localhost:${host.server.webServer?.port()}/api/status/cancel/${THREAD}`,
		{
			method: "POST",
			headers: { "content-type": "application/json" },
			...(lastSeq !== undefined && {
				body: JSON.stringify({ client_id: CLIENT, last_seq: lastSeq }),
			}),
		},
	);
	expect(res.status).toBe(200);
	return (await res.json()) as Record<string, unknown>;
}

const notices = (host: Host) =>
	(
		host.db
			.query(
				"SELECT COUNT(*) AS n FROM messages WHERE thread_id = ? AND content LIKE 'Agent cancelled by user%'",
			)
			.get(THREAD) as { n: number }
	).n;

describe("a stop reaches a turn on another host (#1077)", () => {
	it("ends a turn that runs on host B, and says so only after B confirms", async () => {
		const { a, b } = await cluster();
		send(b, 1);
		await until(() => b.runs.length === 1, "B's turn started");
		const result = await cancel(a, 1);
		expect(b.runs[0]?.signal.aborted).toBe(true);
		expect(result.run_stopped).toBe(true);
		expect(result.stopped).toContain("run");
		expect(result.hosts).toEqual([
			{ site_id: B, host: "host-b", status: "answered", run_stopped: true, stopped: ["run"] },
		]);
		// B stopped it with its own local cancel, which leaves its own notice (#1057).
		expect(notices(b)).toBe(1);
		// It names the host that acted, as the `hosts` table does (#1084).
		const notice = b.db
			.query(
				"SELECT content, host_origin FROM messages WHERE thread_id = ? AND content LIKE 'Agent cancelled by user%'",
			)
			.get(THREAD);
		expect(notice).toEqual({
			content: "Agent cancelled by user on host host-b",
			host_origin: "host-b",
		});
		expect(a.runs).toHaveLength(0);
	}, 20_000);

	it("retires the message before the stop and keeps the one after it", async () => {
		const { a, b } = await cluster();
		send(b, 1);
		await until(() => b.runs.length === 1, "turn 1 started");
		// B handled message 2 before the forwarded stop, which was sent after message 1.
		send(b, 2);
		const result = await cancel(a, 1);
		expect(result.run_stopped).toBe(true);
		expect(b.runs[0]?.signal.aborted).toBe(true);
		b.runs[0]?.finish();
		await until(() => b.runs.length === 2, "turn 2 started");
		expect(b.runs[1]?.signal.aborted).toBe(false);
	}, 20_000);

	it("retires work it covers that B is handed only after the stop", async () => {
		const { a, b } = await cluster();
		const result = await cancel(a, 3);
		expect(result.hosts).toEqual([
			{ site_id: B, host: "host-b", status: "answered", run_stopped: false, stopped: [] },
		]);
		expect(result.run_stopped).toBe(false);
		// B stopped and retired nothing, so it leaves no notice: A's own notice already says it.
		expect(notices(b)).toBe(0);
		send(b, 3);
		expect(hasPending(b.db, THREAD)).toBe(false);
		send(b, 4);
		expect(hasPending(b.db, THREAD)).toBe(true);
	}, 20_000);

	it("does not claim the turn stopped when B cannot be reached", async () => {
		const a = await startHost(A, { bStale: true });
		cleanups.push(() => a.stop());
		recordTurnOn(a.db, B);
		const result = await cancel(a, 1);
		expect(result.run_stopped).toBe(false);
		expect(result.hosts).toEqual([{ site_id: B, host: "host-b", status: "unreachable" }]);
		// Nothing is queued for B: a late delivery must not stop a later turn.
		expect(a.db.query("SELECT 1 FROM durable_work WHERE kind = 'thread_cancel'").get()).toBeNull();
	}, 20_000);

	it("does not claim the turn stopped when B does not answer in time", async () => {
		const a = await startHost(A, { forwardTimeoutMs: 300 });
		cleanups.push(() => a.stop());
		recordTurnOn(a.db, B);
		const result = await cancel(a, 1);
		expect(result.run_stopped).toBe(false);
		expect(result.hosts).toEqual([{ site_id: B, host: "host-b", status: "no_answer" }]);
	}, 20_000);

	it("does not claim the turn stopped when B runs a version without support", async () => {
		const a = await startHost(A);
		cleanups.push(() => a.stop());
		recordTurnOn(a.db, B);
		// What an older host's relay processor answers for a kind it does not know (#745).
		const older = setInterval(() => {
			const rows = a.db
				.query(
					"SELECT id FROM durable_work WHERE target_site_id = ? AND kind = 'thread_cancel' AND claim_state = 'pending'",
				)
				.all(B) as Array<{ id: string }>;
			for (const { id } of rows) {
				a.db.run("DELETE FROM durable_work WHERE id = ?", [id]);
				insertDurableWork(a.db, {
					id: randomUUID(),
					target_site_id: A,
					kind: "error",
					payload: JSON.stringify({
						error:
							"host host-b does not support relay kind thread_cancel (version 0.0.300); upgrade it",
						retriable: false,
					}),
					idempotency_key: `response:${id}`,
					ref_id: id,
					source_site: B,
					expires_at: new Date(Date.now() + 60_000).toISOString(),
				});
			}
		}, 5);
		cleanups.push(() => clearInterval(older));
		const result = await cancel(a, 1);
		expect(result.run_stopped).toBe(false);
		expect(result.hosts).toEqual([{ site_id: B, host: "host-b", status: "unsupported" }]);
	}, 20_000);
});

describe("a forwarded stop on the host that runs the turn (#1077)", () => {
	const deliver = (b: Host, payload: Record<string, unknown>): string => {
		const id = randomUUID();
		insertDurableWork(b.db, {
			id,
			target_site_id: B,
			kind: "thread_cancel",
			payload: JSON.stringify(payload),
			idempotency_key: id,
			source_site: A,
			expires_at: new Date(Date.now() + 60_000).toISOString(),
			received_at: new Date().toISOString(),
		});
		b.bus.emit("relay:inbox", { ref_id: id, kind: "thread_cancel" });
		return id;
	};
	const answer = async (b: Host, id: string): Promise<Record<string, unknown>> => {
		let row: { payload: string } | null = null;
		await until(() => {
			row = b.db
				.query("SELECT payload FROM durable_work WHERE ref_id = ? AND kind = 'result'")
				.get(id) as { payload: string } | null;
			return row !== null;
		}, "B answered");
		return JSON.parse(JSON.parse((row as unknown as { payload: string }).payload).stdout);
	};

	it("is applied once when delivered twice, and is never forwarded again", async () => {
		const b = await startHost(B);
		cleanups.push(() => b.stop());
		// B would forward a stop of its own to A: a turn of the thread ran there.
		recordTurnOn(b.db, A);
		send(b, 1);
		await until(() => b.runs.length === 1, "B's turn started");
		const payload = {
			cancel_id: "cancel-1",
			thread_id: THREAD,
			boundary: { client_id: CLIENT, last_seq: 1 },
			deadline: new Date(Date.now() + 60_000).toISOString(),
		};
		const first = await answer(b, deliver(b, payload));
		const second = await answer(b, deliver(b, payload));
		expect(first).toMatchObject({ status: "applied", run_stopped: true, stopped: ["run"] });
		expect(second).toEqual(first);
		expect(b.runs[0]?.signal.aborted).toBe(true);
		expect(notices(b)).toBe(1);
		expect(
			b.db
				.query("SELECT 1 FROM durable_work WHERE kind = 'thread_cancel' AND target_site_id = ?")
				.get(A),
		).toBeNull();
	}, 20_000);

	it("does nothing once its deadline has passed, so it cannot stop a later turn", async () => {
		const b = await startHost(B);
		cleanups.push(() => b.stop());
		send(b, 1);
		await until(() => b.runs.length === 1, "B's turn started");
		const result = await answer(
			b,
			deliver(b, {
				cancel_id: "late",
				thread_id: THREAD,
				deadline: new Date(Date.now() - 1_000).toISOString(),
			}),
		);
		expect(result).toEqual({ status: "expired" });
		expect(b.runs[0]?.signal.aborted).toBe(false);
		expect(notices(b)).toBe(0);
	}, 20_000);

	// Without a boundary the receiver decides by time, on its own clock (#1077).
	const boundaryless = (offsetMs: number, cancelId: string) => {
		const issued = Date.now() + offsetMs;
		return {
			cancel_id: cancelId,
			thread_id: THREAD,
			issued_at: new Date(issued).toISOString(),
			deadline: new Date(issued + 15_000).toISOString(),
		};
	};

	it("stops the turn when the sender's clock is fast", async () => {
		const b = await startHost(B);
		cleanups.push(() => b.stop());
		send(b, 1);
		await until(() => b.runs.length === 1, "B's turn started");
		// The sender's issued_at is a minute ahead: B caps it at its own now.
		const result = await answer(b, deliver(b, boundaryless(60_000, "fast")));
		expect(result).toEqual({ status: "applied", run_stopped: true, stopped: ["run"] });
		expect(b.runs[0]?.signal.aborted).toBe(true);
		expect(notices(b)).toBe(1);
	}, 20_000);

	it("spares a turn that began after issued_at and says a turn still runs", async () => {
		const b = await startHost(B);
		cleanups.push(() => b.stop());
		send(b, 1);
		await until(() => b.runs.length === 1, "B's turn started");
		// The sender's clock is 5 s slow, so by B's clock the turn began after the stop.
		const result = await answer(b, deliver(b, boundaryless(-5_000, "slow")));
		expect(result).toEqual({
			status: "applied",
			run_stopped: false,
			run_spared: true,
			stopped: [],
		});
		expect(b.runs[0]?.signal.aborted).toBe(false);
		expect(notices(b)).toBe(0);
	}, 20_000);

	it("expires early when the sender's clock is slow by more than the window", async () => {
		const b = await startHost(B);
		cleanups.push(() => b.stop());
		send(b, 1);
		await until(() => b.runs.length === 1, "B's turn started");
		const result = await answer(b, deliver(b, boundaryless(-20_000, "very-slow")));
		expect(result).toEqual({ status: "expired" });
		expect(b.runs[0]?.signal.aborted).toBe(false);
		expect(notices(b)).toBe(0);
	}, 20_000);

	it("spares a newer turn another client started after a bounded stop was issued", async () => {
		const b = await startHost(B);
		cleanups.push(() => b.stop());
		// The stop covers CLIENT's message 1; the running turn took only another client's message.
		const issued = Date.now() - 2_000;
		send(b, 1, "other-client");
		await until(() => b.runs.length === 1, "B's turn started");
		const result = await answer(
			b,
			deliver(b, {
				cancel_id: "bounded-late",
				thread_id: THREAD,
				boundary: { client_id: CLIENT, last_seq: 1 },
				issued_at: new Date(issued).toISOString(),
				deadline: new Date(issued + 15_000).toISOString(),
			}),
		);
		expect(result).toMatchObject({ status: "applied", run_stopped: false, run_spared: true });
		expect(b.runs[0]?.signal.aborted).toBe(false);
		expect(notices(b)).toBe(0);
	}, 20_000);

	it("a spared run does not leave a covered message queued behind it", async () => {
		const b = await startHost(B);
		cleanups.push(() => b.stop());
		const seen: unknown[] = [];
		b.bus.on("messages:cancelled", (event) => seen.push(event));
		const issued = Date.now() - 2_000;
		send(b, 1, "other-client");
		await until(() => b.runs.length === 1, "B's turn started");
		// CLIENT's message 1, which the stop covers, waits behind the spared run.
		send(b, 1);
		send(b, 5, "other-client");
		const result = await answer(
			b,
			deliver(b, {
				cancel_id: "bounded-queued",
				thread_id: THREAD,
				boundary: { client_id: CLIENT, last_seq: 1 },
				issued_at: new Date(issued).toISOString(),
				deadline: new Date(issued + 15_000).toISOString(),
			}),
		);
		expect(result).toMatchObject({ status: "applied", run_stopped: false, run_spared: true });
		expect(b.runs[0]?.signal.aborted).toBe(false);
		expect(seen).toEqual([{ thread_id: THREAD, messages: [{ client_id: CLIENT, client_seq: 1 }] }]);
		// The other client's message may be newer than the stop: it stays.
		expect(hasPending(b.db, THREAD)).toBe(true);
	}, 20_000);

	it("a bounded stop keeps another client's message queued after it was issued", async () => {
		const b = await startHost(B);
		cleanups.push(() => b.stop());
		const seen: Array<{ messages: unknown[] }> = [];
		b.bus.on("messages:cancelled", (event) => seen.push(event));
		send(b, 1);
		await until(() => b.runs.length === 1, "B's turn started");
		send(b, 3, "other-client");
		await new Promise((r) => setTimeout(r, 20));
		const issued = Date.now();
		// Queued on B after the stop was issued, but before it arrives.
		send(b, 5, "other-client");
		const result = await answer(
			b,
			deliver(b, {
				cancel_id: "bounded-other-client",
				thread_id: THREAD,
				boundary: { client_id: CLIENT, last_seq: 9 },
				issued_at: new Date(issued).toISOString(),
				deadline: new Date(issued + 15_000).toISOString(),
			}),
		);
		expect(result).toMatchObject({ status: "applied", run_stopped: true });
		expect(b.runs[0]?.signal.aborted).toBe(true);
		const cancelled = seen.flatMap((event) => event.messages);
		expect(cancelled).toContainEqual({ client_id: "other-client", client_seq: 3 });
		expect(cancelled).not.toContainEqual({ client_id: "other-client", client_seq: 5 });
		b.runs[0]?.finish();
		await until(() => b.runs.length === 2, "the newer message started a turn");
		expect(b.runs[1]?.signal.aborted).toBe(false);
	}, 20_000);

	it("writes no notice when it finds nothing to stop or retire", async () => {
		const b = await startHost(B);
		cleanups.push(() => b.stop());
		const result = await answer(b, deliver(b, boundaryless(0, "noop")));
		expect(result).toEqual({ status: "applied", run_stopped: false, stopped: [] });
		expect(notices(b)).toBe(0);
	}, 20_000);

	it("stops a turn that took a covered message even when the sender's clock is slow", async () => {
		const b = await startHost(B);
		cleanups.push(() => b.stop());
		send(b, 1);
		await until(() => b.runs.length === 1, "B's turn started");
		const issued = Date.now() - 5_000;
		const result = await answer(
			b,
			deliver(b, {
				cancel_id: "bounded-slow",
				thread_id: THREAD,
				boundary: { client_id: CLIENT, last_seq: 1 },
				issued_at: new Date(issued).toISOString(),
				deadline: new Date(issued + 15_000).toISOString(),
			}),
		);
		expect(result).toMatchObject({ status: "applied", run_stopped: true, stopped: ["run"] });
		expect(b.runs[0]?.signal.aborted).toBe(true);
	}, 20_000);

	it("is served while the receiver drains for a restart", async () => {
		const b = await startHost(B);
		cleanups.push(() => b.stop());
		send(b, 1);
		await until(() => b.runs.length === 1, "B's turn started");
		b.processor.pauseRemoteClaims();
		const result = await answer(
			b,
			deliver(b, {
				cancel_id: "draining",
				thread_id: THREAD,
				boundary: { client_id: CLIENT, last_seq: 1 },
				deadline: new Date(Date.now() + 15_000).toISOString(),
			}),
		);
		expect(result).toMatchObject({ status: "applied", run_stopped: true });
		expect(b.runs[0]?.signal.aborted).toBe(true);
	}, 20_000);

	it("on redelivery after a restart, retires only what was queued before the stop", async () => {
		// A restarted receiver has forgotten the cancel_id, so the stop is applied again.
		const b = await startHost(B);
		cleanups.push(() => b.stop());
		const issued = Date.now() - 5_000;
		const older = randomUUID();
		const newer = randomUUID();
		enqueueMessage(b.db, older, THREAD);
		b.db.run(
			"UPDATE durable_work SET created_at = ? WHERE json_extract(payload, '$.message_id') = ?",
			[new Date(issued - 5_000).toISOString(), older],
		);
		enqueueMessage(b.db, newer, THREAD);
		const stateOf = (messageId: string) =>
			(
				b.db
					.query(
						"SELECT claim_state FROM durable_work WHERE kind = 'dispatch_message' AND json_extract(payload, '$.message_id') = ?",
					)
					.get(messageId) as { claim_state: string }
			).claim_state;
		const result = await answer(
			b,
			deliver(b, {
				cancel_id: "redelivered",
				thread_id: THREAD,
				issued_at: new Date(issued).toISOString(),
				deadline: new Date(issued + 15_000).toISOString(),
			}),
		);
		expect(result).toMatchObject({ status: "applied" });
		expect(stateOf(older)).toBe("consumed");
		expect(stateOf(newer)).not.toBe("consumed");
	}, 20_000);
});

// Piece 13 step 7 (R-ET73): a stop for one external wake, sent only to its route host.
describe("a thread stop scoped to one external wake", () => {
	const C = "site-c";
	/** A's view: the latest turn ran on B, and C holds a client session on the thread. */
	const starter = () => {
		const db = new Database(":memory:");
		applySchema(db);
		applyMetricsSchema(db);
		seed(db, {});
		const now = new Date().toISOString();
		db.run(
			"INSERT INTO hosts (site_id, host_name, version, platforms, work_spool_capable, online_at, modified_at, deleted) VALUES (?, 'host-c', '0.0.385', '[]', 1, ?, ?, 0)",
			[C, now, now],
		);
		db.run(
			"INSERT INTO client_sessions (id, connection_id, thread_id, site_id, created_at, deleted, modified_at) VALUES ('s1', 'c1', ?, ?, ?, 0, ?)",
			[THREAD, C, now, now],
		);
		recordTurnOn(db, B);
		cleanups.push(() => db.close());
		return db;
	};
	const sent = (db: Database) =>
		(
			db
				.query(
					"SELECT target_site_id, payload FROM durable_work WHERE kind = 'thread_cancel' ORDER BY target_site_id",
				)
				.all() as Array<{ target_site_id: string; payload: string }>
		).map((row) => ({ target: row.target_site_id, payload: JSON.parse(row.payload) }));

	it("without a scope, its candidates and payload are as before", async () => {
		const db = starter();
		const forward = createThreadCancelForwarder(
			{ db, siteId: A, optionalConfig: {}, logger } as never,
			{ timeoutMs: 200 },
		);
		const reports = await forward(THREAD);
		expect(reports.map((r) => r.site_id).sort()).toEqual([B, C]);
		const rows = sent(db);
		expect(rows.map((r) => r.target)).toEqual([B, C]);
		for (const row of rows) {
			expect(Object.keys(row.payload).sort()).toEqual([
				"cancel_id",
				"deadline",
				"issued_at",
				"thread_id",
			]);
		}
	}, 20_000);

	it("with a scope, asks only the wake's host and names the wake", async () => {
		const db = starter();
		const forward = createThreadCancelForwarder(
			{ db, siteId: A, optionalConfig: {}, logger } as never,
			{ timeoutMs: 200 },
		);
		const reports = await forward(THREAD, undefined, { wakeId: "w1", targetSiteId: C });
		expect(reports).toEqual([{ site_id: C, host: "host-c", status: "no_answer" }]);
		const rows = sent(db);
		expect(rows.map((r) => r.target)).toEqual([C]);
		expect(rows[0]?.payload).toMatchObject({ thread_id: THREAD, wake_id: "w1" });
	}, 20_000);

	it("with a scope only if not started, the payload carries only_if_unstarted", async () => {
		const db = starter();
		const forward = createThreadCancelForwarder(
			{ db, siteId: A, optionalConfig: {}, logger } as never,
			{ timeoutMs: 200 },
		);
		await forward(THREAD, undefined, { wakeId: "w1", targetSiteId: C, onlyIfUnstarted: true });
		await forward(THREAD, undefined, { wakeId: "w2", targetSiteId: C });
		// Both rows go to C, so find each by its wake, not by row order.
		const byWake = (w: string) => sent(db).find((r) => r.payload.wake_id === w)?.payload;
		expect(byWake("w1")).toMatchObject({ wake_id: "w1", only_if_unstarted: true });
		expect(byWake("w2")).toMatchObject({ wake_id: "w2" });
		expect(byWake("w2")).not.toHaveProperty("only_if_unstarted");
	}, 20_000);

	it("with a scope, a host holding only a client session is not asked", async () => {
		const db = starter();
		const forward = createThreadCancelForwarder(
			{ db, siteId: A, optionalConfig: {}, logger } as never,
			{ timeoutMs: 200 },
		);
		const reports = await forward(THREAD, undefined, { wakeId: "w1", targetSiteId: B });
		expect(reports).toEqual([{ site_id: B, host: "host-b", status: "no_answer" }]);
		expect(sent(db).map((r) => r.target)).toEqual([B]);
	}, 20_000);

	it("a scoped stop to an unreachable host writes nothing and is reported unreachable", async () => {
		const db = starter();
		const stale = new Date(Date.now() - 24 * 60 * 60_000).toISOString();
		db.run("UPDATE hosts SET online_at = ?, modified_at = ? WHERE site_id = ?", [stale, stale, C]);
		const forward = createThreadCancelForwarder(
			{ db, siteId: A, optionalConfig: {}, logger } as never,
			{ timeoutMs: 200 },
		);
		const reports = await forward(THREAD, undefined, { wakeId: "w1", targetSiteId: C });
		expect(reports).toEqual([{ site_id: C, host: "host-c", status: "unreachable" }]);
		expect(sent(db)).toEqual([]);
	}, 20_000);

	for (const self of [A, LOCAL_WORK_TARGET]) {
		it(`a scoped stop whose target is this host (${self === A ? "own site" : "LOCAL_WORK_TARGET"}) is applied in process`, async () => {
			const db = starter();
			const local: Array<{ wakeId: string; threadId: string }> = [];
			const forward = createThreadCancelForwarder(
				{ db, siteId: A, optionalConfig: {}, logger } as never,
				{
					timeoutMs: 200,
					stopOwnExternalWake: async (wakeId, threadId) => {
						local.push({ wakeId, threadId });
						return { status: "applied", run_stopped: true, stopped: [wakeId] };
					},
				},
			);
			const reports = await forward(THREAD, undefined, { wakeId: "w1", targetSiteId: self });
			expect(reports).toEqual([
				expect.objectContaining({ site_id: self, status: "answered", run_stopped: true }),
			]);
			expect(local).toEqual([{ wakeId: "w1", threadId: THREAD }]);
			expect(sent(db)).toEqual([]);
			const requestStop = createExternalWakeStopRequest(forward as never);
			expect(await requestStop({ threadId: THREAD, routeSiteId: self, wakeId: "w1" })).toBe(true);
		}, 20_000);
	}

	it("a scoped stop to this host that the route side does not confirm is failed", async () => {
		const db = starter();
		const forward = createThreadCancelForwarder(
			{ db, siteId: A, optionalConfig: {}, logger } as never,
			{
				timeoutMs: 200,
				stopOwnExternalWake: async () => ({ status: "failed", error: "no provider" }),
			},
		);
		const reports = await forward(THREAD, undefined, { wakeId: "w1", targetSiteId: A });
		expect(reports).toEqual([expect.objectContaining({ site_id: A, status: "failed" })]);
	}, 20_000);

	it("through createExternalWakeStopRequest, the route host records the stop and confirms it", async () => {
		const { a, b } = await cluster();
		send(b, 1);
		await until(() => b.runs.length === 1, "B's turn started");
		const forward = createThreadCancelForwarder(
			{ db: a.db, siteId: A, optionalConfig: {}, logger } as never,
			{},
		);
		const requestStop = createExternalWakeStopRequest(forward as never);
		expect(await requestStop({ threadId: THREAD, routeSiteId: B, wakeId: "w1" })).toBe(true);
		expect(readExternalWakeTurn(b.db, "w1")).toMatchObject({ state: "refused", source_site: A });
		// The other turn on the thread keeps running, and B wrote no stop notice.
		expect(b.runs[0]?.signal.aborted).toBe(false);
		expect(notices(b)).toBe(0);
	}, 20_000);
});
