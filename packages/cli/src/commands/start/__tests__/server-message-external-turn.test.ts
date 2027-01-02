/**
 * #1085 S5g: a message turn's external-turn wiring through `initServer`: a closed gate (null
 * minimum) leaves a native turn untouched; with an injected minimum one wake is sent and answered;
 * a user's cancel (web route or forwarded from another host) reaches the route host scoped
 * to the waiting wake; a drain releases the wait (claims done once a wake left, kept for the
 * restart before); an external end the route host reported is not reported again (D9-3).
 */

import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assembleContext, frozenClock } from "@bound/agent";
import {
	applyMetricsSchema,
	applySchema,
	createDatabase,
	enqueueMessage,
	insertDurableWork,
	insertMessage,
	insertRow,
	ThreadExecutor,
} from "@bound/core";
import { HLC_ZERO, TypedEventEmitter } from "@bound/shared";
import { cleanupTmpDir } from "@bound/shared/test-utils";
import { initServer } from "../server.js";

const ROUTE_ID = "route:antigravity:m";

type Hook = {
	admits(): boolean;
	run(input: unknown): Promise<{ kind: string; take: string | null; wakeId?: string | null }>;
};

/** As `externalTurnLoopEnd` ends the loop for each outcome the tests reach. */
function loopEnd(kind: string, take: string | null) {
	const base = { messagesCreated: 0, toolCallsMade: 0, externalTurn: { kind, take } };
	if (kind === "result") return { ...base, outcome: "completed" };
	if (kind === "failed")
		return {
			...base,
			outcome: "model-failed",
			error: "External turn failed (stale)",
			mayHaveRun: true,
		};
	if (kind === "released")
		return { ...base, outcome: "aborted", abortReason: "external turn released" };
	return {
		...base,
		outcome: "aborted",
		error: `External turn ${kind}; it may have run on the route host`,
		abortReason: `external turn ${kind}`,
		mayHaveRun: true,
	};
}

describe("initServer — message external turn (#1085 S5g)", () => {
	let tmpDir: string;
	let db: Database;
	let siteId: string;
	let result: any;
	let consumer: any;
	let returned: Array<{ threadId: string; r: Record<string, unknown> }>;
	let execute: any;
	const proto = ThreadExecutor.prototype as any;

	beforeEach(() => {
		tmpDir = mkdtempSync(join(tmpdir(), "server-msg-ext-"));
		db = createDatabase(join(tmpDir, "t.db"));
		applySchema(db);
		applyMetricsSchema(db);
		siteId = randomUUID();
		db.run(
			"INSERT INTO hosts (site_id, host_name, version, modified_at, deleted, work_spool_capable) VALUES ('route', 'route', '0.0.391', ?, 0, 1)",
			[new Date().toISOString()],
		);
		consumer = undefined;
		returned = [];
		// What each run hands the executor: an error there fails the turn (#1002).
		execute = proto.execute;
		proto.execute = function (threadId: string, runFn: any, ...rest: unknown[]) {
			return execute.call(
				this,
				threadId,
				async (...a: unknown[]) => {
					const r = await runFn(...a);
					returned.push({ threadId, r });
					return r;
				},
				...rest,
			);
		};
	});

	afterEach(async () => {
		proto.execute = execute;
		result?.handleMessageTracker?.stopWatchdog?.();
		result?.stopScanIntervals?.();
		result?.stopLeaderElections?.();
		await result?.webServer?.stop?.();
		await result?.syncServer?.stop?.();
		for (let i = 0; i < 100 && result?.threadExecutor?.activeThreads.size > 0; i++) {
			await new Promise((r) => setTimeout(r, 10));
		}
		result = undefined;
		db.close();
		cleanupTmpDir(tmpDir);
	});

	const silent = { debug() {}, info() {}, warn() {}, error() {} };
	function appContext() {
		return {
			db,
			config: {
				modelBackends: {
					backends: [
						{
							id: "fake",
							provider: "openai-compatible",
							price_per_m_input: 0,
							price_per_m_output: 0,
							price_per_m_cache_read: 0,
							price_per_m_cache_write: 0,
						},
					],
					default: "fake",
				},
				allowlist: { default_web_user: "operator" },
			},
			optionalConfig: {},
			eventBus: new TypedEventEmitter(),
			logger: silent,
			siteId,
			hostName: "test-host",
		};
	}

	async function boot(agentLoopFactory: any, minVersion?: string | null) {
		agentLoopFactory.createAuxLoopRunner = () => undefined;
		const ctx = appContext();
		result = await initServer({
			appContext: ctx,
			modelRouter: {
				getDefaultId: () => "fake",
				getDefault: () => ({ id: "fake" }),
				listBackends: () => [],
				getCacheTtl: () => undefined,
				getCacheWarmConfig: () => undefined,
			},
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
				setThreadCancelConsumer(c: unknown) {
					consumer = c;
				},
			},
			oauthMcpBridge: null,
			getMcpAppAccessToken: null,
			ports: { webPort: 0, syncPort: 0, webHost: "localhost", syncHost: "localhost" },
			threadCancelForwardTimeoutMs: 50,
			...(minVersion !== undefined && { externalWakeMinVersion: minVersion }),
		} as any);
		return ctx;
	}

	function seedTurn(ctx: ReturnType<typeof appContext>, threadId = randomUUID()) {
		const now = new Date().toISOString();
		insertRow(
			db,
			"threads",
			{
				id: threadId,
				user_id: "operator",
				interface: "web",
				host_origin: "test-host",
				title: null,
				summary: null,
				created_at: now,
				last_message_at: now,
				modified_at: now,
				deleted: 0,
				agent_id: null,
			},
			siteId,
		);
		const messageId = randomUUID();
		insertRow(
			db,
			"messages",
			{
				id: messageId,
				thread_id: threadId,
				role: "user",
				content: "run a turn",
				model_id: null,
				tool_name: null,
				created_at: now,
				modified_at: now,
				host_origin: "test-host",
				deleted: 0,
				exit_code: null,
				metadata: null,
			},
			siteId,
		);
		enqueueMessage(db, messageId, threadId);
		ctx.eventBus.emit("notify:enqueued", { thread_id: threadId });
		return { threadId, messageId };
	}

	/** The loop's side: one external attempt on the seeded route host, ended as the loop does. */
	function externalLoop(opts: { onAssemble?: () => void; callers?: unknown[] } = {}) {
		const seen: Array<{ hook: boolean }> = [];
		const factory = (config: { threadId: string; externalTurn?: Hook }) => ({
			run: async () => {
				const hook = config.externalTurn;
				seen.push({ hook: hook !== undefined });
				if (!hook?.admits()) return { messagesCreated: 1, toolCallsMade: 0 };
				const threadId = config.threadId;
				const r = await hook.run({
					resolution: {},
					routeId: ROUTE_ID,
					routeSiteId: "route",
					redirected: false,
					redirectedFrom: undefined,
					assemble: (caller: Record<string, unknown>) => {
						opts.callers?.push(caller);
						opts.onAssemble?.();
						const nowMs = Date.now();
						return {
							...caller,
							assembled: assembleContext({
								db,
								threadId,
								userId: "operator",
								currentModel: "m",
								hostName: "h",
								siteId,
								clock: frozenClock(nowMs),
								withParts: true,
							}),
							threadId,
							model: "m",
							routeId: ROUTE_ID,
							routeHostSiteId: "route",
							agent: { kind: "main" },
							tools: [{ name: "memory" }],
							nowMs,
							confirmedWatermark: HLC_ZERO,
						};
					},
				});
				return loopEnd(r.kind, r.take);
			},
		});
		return { factory, seen };
	}

	const wakes = () =>
		db
			.query("SELECT wake_id, thread_id, state FROM external_wake_sends ORDER BY rowid")
			.all() as Array<{ wake_id: string; thread_id: string; state: string }>;

	const claims = (threadId: string) =>
		(
			db
				.query(
					"SELECT claim_state FROM durable_work WHERE kind = 'dispatch_message' AND json_extract(payload, '$.thread_id') = ?",
				)
				.all(threadId) as Array<{ claim_state: string }>
		).map((r) => r.claim_state);

	const cancels = () =>
		(
			db
				.query(
					"SELECT target_site_id, payload FROM durable_work WHERE kind = 'thread_cancel' ORDER BY rowid",
				)
				.all() as Array<{ target_site_id: string; payload: string }>
		).map((r) => ({ target: r.target_site_id, ...JSON.parse(r.payload) }));

	function answer(threadId: string, wakeId: string, status = "ok") {
		const final = insertMessage(
			db,
			{ threadId, role: "assistant", content: "routed reply", hostOrigin: "route" },
			"route",
		);
		db.run("UPDATE external_wake_sends SET state = 'accepted' WHERE wake_id = ?", [wakeId]);
		insertDurableWork(db, {
			id: `answer-${wakeId}`,
			target_site_id: siteId,
			kind: "result",
			payload: JSON.stringify({ wake_id: wakeId, turn_id: "t1", status, final_message_id: final }),
			idempotency_key: `response:answer-${wakeId}`,
			ref_id: wakeId,
			source_site: "route",
		});
	}

	function refuseStale(wakeId: string) {
		db.run("UPDATE external_wake_sends SET state = 'accepted' WHERE wake_id = ?", [wakeId]);
		insertDurableWork(db, {
			id: `refusal-${wakeId}`,
			target_site_id: siteId,
			kind: "error",
			payload: JSON.stringify({
				error: "stale",
				retriable: false,
				code: "external_wake_refused",
				reason: "stale",
			}),
			idempotency_key: `response:refusal-${wakeId}`,
			ref_id: wakeId,
			source_site: "route",
		});
	}

	async function until(cond: () => boolean, ms = 3000) {
		const end = Date.now() + ms;
		while (!cond()) {
			if (Date.now() > end) throw new Error("until timed out");
			await new Promise((r) => setTimeout(r, 10));
		}
	}

	const ended = (threadId: string) => () =>
		returned.some((x) => x.threadId === threadId) && !result.threadExecutor.isActive(threadId);

	it("with a closed gate (null minimum) a native turn gets no hook, reads no send record and sends none", async () => {
		const { factory, seen } = externalLoop();
		const reads: string[] = [];
		const query = db.query.bind(db);
		(db as any).query = (sql: string) => {
			if (sql.includes("external_wake_sends") && seen.length === 0) reads.push(sql);
			return query(sql);
		};
		const ctx = await boot(factory, null);
		reads.length = 0;
		const { threadId } = seedTurn(ctx);
		await until(ended(threadId));
		(db as any).query = query;
		expect(seen).toEqual([{ hook: false }]);
		expect(reads).toEqual([]);
		expect(wakes()).toEqual([]);
		expect(claims(threadId)).toEqual(["consumed"]);
		expect(returned.find((x) => x.threadId === threadId)?.r.error).toBeUndefined();
	});

	it("with an injected minimum sends one message wake and returns its result", async () => {
		const callers: Array<Record<string, unknown>> = [];
		const { factory } = externalLoop({ callers });
		const ctx = await boot(factory, "0.0.1");
		const { threadId, messageId } = seedTurn(ctx);
		await until(() => wakes().length === 1);
		answer(threadId, wakes()[0]?.wake_id as string);
		await until(ended(threadId));
		expect(wakes()).toHaveLength(1);
		expect(callers[0]).toMatchObject({ triggers: [{ message_id: messageId }], triggerCount: 1 });
		const r = returned.find((x) => x.threadId === threadId)?.r;
		expect(r?.error).toBeUndefined();
		expect(r?.outcome).toBe("completed");
		expect(claims(threadId)).toEqual(["consumed"]);
	});

	it("a user's cancel stops only the waiting wake, on its route host; another thread is untouched", async () => {
		const { factory } = externalLoop();
		const ctx = await boot(factory, "0.0.1");
		const { threadId } = seedTurn(ctx);
		await until(() => wakes().length === 1);
		const wakeId = wakes()[0]?.wake_id as string;
		const other = seedTurn(ctx);
		await until(() => wakes().length === 2);
		const otherWake = wakes()[1]?.wake_id as string;
		answer(other.threadId, otherWake);
		await until(ended(other.threadId));
		const res = await fetch(
			`http://localhost:${result.webServer?.port()}/api/status/cancel/${threadId}`,
			{ method: "POST" },
		);
		expect(res.status).toBe(200);
		expect(cancels()).toEqual([
			expect.objectContaining({ target: "route", thread_id: threadId, wake_id: wakeId }),
		]);
		answer(threadId, wakeId, "aborted");
		await until(ended(threadId));
		// The route host applied the user's stop: `aborted` with no reason, which turnEndOf
		// records `cancelled`, as a native cancel.
		const r = returned.find((x) => x.threadId === threadId)?.r;
		expect(r?.outcome).toBe("aborted");
		expect(r?.abortReason).toBeUndefined();
		expect(r?.error).toBeUndefined();
	});

	it("a cancel forwarded from another host also reaches the route host, scoped to the wake", async () => {
		const { factory } = externalLoop();
		const ctx = await boot(factory, "0.0.1");
		const { threadId } = seedTurn(ctx);
		await until(() => wakes().length === 1);
		const wakeId = wakes()[0]?.wake_id as string;
		expect(consumer).toBeDefined();
		consumer.cancel({ threadId, cutoff: Date.now() });
		await until(() => cancels().length === 1);
		expect(cancels()).toEqual([
			expect.objectContaining({ target: "route", thread_id: threadId, wake_id: wakeId }),
		]);
		answer(threadId, wakeId, "aborted");
		await until(ended(threadId));
		const r = returned.find((x) => x.threadId === threadId)?.r;
		expect(r?.outcome).toBe("aborted");
		expect(r?.abortReason).toBeUndefined();
		expect(r?.error).toBeUndefined();
	});

	it("a drain after the wake left releases the wait and finishes the claims: no second turn", async () => {
		const { factory } = externalLoop();
		const ctx = await boot(factory, "0.0.1");
		const { threadId } = seedTurn(ctx);
		await until(() => wakes().length === 1);
		result.externalTurnDeps.drain();
		await until(ended(threadId));
		expect(returned.find((x) => x.threadId === threadId)?.r).toEqual({});
		expect(wakes()[0]?.state).toBe("queued");
		expect(claims(threadId)).toEqual(["consumed"]);
	});

	it("a drain before any wake left releases the wait and keeps the claims for the restart", async () => {
		const { factory } = externalLoop({ onAssemble: () => result.externalTurnDeps.drain() });
		const ctx = await boot(factory, "0.0.1");
		const { threadId } = seedTurn(ctx);
		await until(ended(threadId));
		expect(returned.find((x) => x.threadId === threadId)?.r).toEqual({});
		expect(wakes()).toEqual([]);
		expect(claims(threadId)).toEqual(["processing"]);
	});

	it("an external turn that ended on its route host reports its end once, with no second notice (D9-3)", async () => {
		const { factory } = externalLoop();
		const ctx = await boot(factory, "0.0.1");
		const { threadId } = seedTurn(ctx);
		await until(() => wakes().length === 1);
		answer(threadId, wakes()[0]?.wake_id as string, "aborted");
		await until(ended(threadId));
		const r = returned.find((x) => x.threadId === threadId)?.r;
		expect(r?.claimedIds).toHaveLength(1);
		// The loop's own end is returned, marked as already told to the thread.
		expect(r?.outcome).toBe("aborted");
		expect(r?.error).toBe("External turn interrupted; it may have run on the route host");
		expect(r?.noticeAlreadyWritten).toBe(true);
		expect(claims(threadId)).toEqual(["consumed"]);
		expect(
			db
				.query("SELECT COUNT(*) AS n FROM messages WHERE thread_id = ? AND role = 'alert'")
				.get(threadId),
		).toEqual({ n: 0 });
		// One run: no retry of a turn whose notice the route host wrote.
		expect(returned.filter((x) => x.threadId === threadId)).toHaveLength(1);
	});

	it("a second stale wake is a failure reported here, not a silent completion", async () => {
		const { factory } = externalLoop();
		const ctx = await boot(factory, "0.0.1");
		const { threadId } = seedTurn(ctx);
		await until(() => wakes().length === 1);
		refuseStale(wakes()[0]?.wake_id as string);
		await until(() => wakes().length === 2);
		refuseStale(wakes()[1]?.wake_id as string);
		await until(ended(threadId));
		const r = returned.find((x) => x.threadId === threadId)?.r;
		// turnEndOf records this `failed`; nothing else wrote a notice.
		expect(r?.outcome).toBe("model-failed");
		expect(r?.error).toBe("External turn failed (stale)");
	});
});
