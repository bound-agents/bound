/**
 * Behavioral coverage for the three `server.ts` paths the single-node and
 * fully-configured boot fixtures do not reach, driven by calling `initServer`
 * directly with crafted deps against a real in-memory DB:
 *
 *   1. Background aux dispatch (`runBackgroundAuxThread`, #76/#220): a seeded
 *      background placeholder + pending dispatch entry, driven through a fake
 *      `agentLoopFactory.createAuxLoopRunner`, delivers the aux result onto the
 *      parent's placeholder row and re-drives the parent via `notify:enqueued`.
 *      Also the spurious-re-wake guard, the missing-stamp fail-safe, the
 *      missing-agent and missing-runner error paths.
 *
 *   2. The event-listener wiring (`notify:enqueued` → handleThread, the
 *      client-tool expiry scan) — emitted on the real eventBus and asserted via
 *      observable DB / handler effects.
 *
 *   3. The platform MCP leader-election adapter (`mcpLeaderAdapter`
 *      connect/disconnect): a platforms.json with one zero-token connector makes
 *      `initServer` build the adapter and `PlatformLeaderElection.start()` claim
 *      leadership, firing `connect()`; `stopLeaderElections()` fires
 *      `disconnect()`. Asserted against the leader-key row and the registry
 *      lifecycle.
 *
 * initServer is driven directly (not a full `startNode`) so the aux loop runner
 * and the platform setup can be fakes — the real factory needs a live sandbox +
 * model backend, and a real Discord connector needs a token. Every server,
 * interval, and leader election started here is stopped in afterEach via the
 * ServerResult handles (webServer.stop, stopLeaderElections, threadExecutor
 * drain) so nothing leaks into sibling files under the combined commit-hook run.
 */

import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	assembleContext,
	dispatchAwaitableClientTool,
	formatNotification,
	frozenClock,
	registerRunningAuxLoop,
} from "@bound/agent";
import {
	applyMetricsSchema,
	applySchema,
	createDatabase,
	enqueueMessage,
	enqueueNotification,
	enqueueToolResult,
	findBackgroundAuxSeed,
	findBackgroundPlaceholderDeliveryState,
	hasPending,
	insertDurableWork,
	insertMessage,
	insertRow,
	readMessageMetadata,
	resetProcessingDurableDispatchForThread,
	resolveDeferredToolResult,
	startThreadRun,
	ThreadExecutor,
} from "@bound/core";
import { HLC_ZERO, TypedEventEmitter } from "@bound/shared";
import { cleanupTmpDir } from "@bound/shared/test-utils";
import {
	createMcpAppProxyRelay,
	createRemotePlatformRequest,
	createRouteHealthRelay,
	initServer,
} from "../server.js";

// ---------------------------------------------------------------------------
// Minimal fakes
// ---------------------------------------------------------------------------

function silentLogger() {
	return {
		debug: () => {},
		info: () => {},
		warn: () => {},
		error: () => {},
	};
}

/**
 * A relay-processor stub capturing which wiring setters `initServer` called.
 * All four are no-op sinks — `initServer` only ever calls them, never reads back.
 */
function makeRelayProcessor() {
	const calls = {
		setAgentLoopFactory: 0,
		setThreadExecutor: 0,
		setWsRegistry: 0,
		setPlatformMcpRegistry: 0,
	};
	return {
		calls,
		setAgentLoopFactory: () => {
			calls.setAgentLoopFactory++;
		},
		setThreadExecutor: () => {
			calls.setThreadExecutor++;
		},
		setWsRegistry: () => {
			calls.setWsRegistry++;
		},
		setPlatformMcpRegistry: () => {
			calls.setPlatformMcpRegistry++;
		},
	};
}

/** A model router stub exposing only the methods the warm-poke/notify paths read. */
function makeModelRouter() {
	return {
		getDefaultId: () => "fake",
		getCacheTtl: () => undefined,
		getCacheWarmConfig: () => undefined,
		listBackends: () => [],
	};
}

type AppContextLike = {
	db: Database;
	config: {
		modelBackends: { backends: Array<Record<string, unknown>>; default: string };
		allowlist: { default_web_user: string };
	};
	optionalConfig: Record<string, { ok: boolean; value?: unknown }>;
	eventBus: TypedEventEmitter;
	logger: ReturnType<typeof silentLogger>;
	siteId: string;
	hostName: string;
};

function makeAppContext(
	db: Database,
	siteId: string,
	optionalConfig: AppContextLike["optionalConfig"] = {},
	warmingEnabled = false,
): AppContextLike {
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
						...(warmingEnabled ? { cache_warming: { enabled: true, max_pokes: 1 } } : {}),
					},
				],
				default: "fake",
			},
			allowlist: { default_web_user: "operator" },
		},
		optionalConfig,
		eventBus: new TypedEventEmitter(),
		logger: silentLogger(),
		siteId,
		hostName: "test-host",
	};
}

/** Build the ServerDeps `initServer` consumes from a crafted appContext + factory. */
function makeDeps(appContext: AppContextLike, agentLoopFactory: any, relayProcessor: any): any {
	return {
		appContext,
		modelRouter: makeModelRouter(),
		agentLoopFactory,
		keyManager: undefined,
		keyring: undefined,
		hubSiteId: undefined,
		clusterFsObj: null,
		relayProcessor,
		oauthMcpBridge: null,
		getMcpAppAccessToken: null,
		ports: { webPort: 0, syncPort: 0, webHost: "localhost", syncHost: "localhost" },
	};
}

// ---------------------------------------------------------------------------
// Row seeding helpers
// ---------------------------------------------------------------------------

function seedThread(
	db: Database,
	siteId: string,
	id: string,
	iface: string,
	userId: string,
	agentId?: string,
) {
	const now = new Date().toISOString();
	insertRow(
		db,
		"threads",
		{
			id,
			user_id: userId,
			interface: iface,
			host_origin: "test-host",
			title: null,
			summary: null,
			created_at: now,
			last_message_at: now,
			modified_at: now,
			deleted: 0,
			agent_id: agentId ?? null,
		},
		siteId,
	);
}

/**
 * Seed the parent's background placeholder (a tool_result row carrying the
 * in-flight `background` marker), the aux thread's seed user message (carrying
 * the `background_parent` correlation), and the aux thread's pending dispatch
 * entry so `claimPending` inside `runBackgroundAuxThread` returns a work item.
 */
function seedBackgroundAux(
	db: Database,
	siteId: string,
	opts: {
		parentThreadId: string;
		auxThreadId: string;
		callId: string;
		agentId: string;
		stampInFlight?: boolean;
	},
) {
	const now = new Date().toISOString();
	// Parent placeholder tool_result row.
	insertRow(
		db,
		"messages",
		{
			id: randomUUID(),
			thread_id: opts.parentThreadId,
			role: "tool_result",
			content: `Auxiliary agent 'worker' queued on thread ${opts.auxThreadId} — running in background. Result will arrive when complete.`,
			model_id: null,
			tool_name: opts.callId,
			created_at: now,
			modified_at: now,
			host_origin: "test-host",
			deleted: 0,
			exit_code: null,
			metadata: opts.stampInFlight === false ? null : JSON.stringify({ background: 1 }),
		},
		siteId,
	);
	// Aux thread seed user message carrying the parent correlation.
	const seedMsgId = randomUUID();
	insertRow(
		db,
		"messages",
		{
			id: seedMsgId,
			thread_id: opts.auxThreadId,
			role: "user",
			content: "do the aux errand",
			model_id: null,
			tool_name: null,
			created_at: now,
			modified_at: now,
			host_origin: "test-host",
			deleted: 0,
			exit_code: null,
			metadata: JSON.stringify({
				background_parent: { thread_id: opts.parentThreadId, call_id: opts.callId },
			}),
		},
		siteId,
	);
	// Pending dispatch for the aux thread so claimPending yields it.
	enqueueMessage(db, seedMsgId, opts.auxThreadId);
}

function seedAgent(db: Database, siteId: string, id: string) {
	const now = new Date().toISOString();
	insertRow(
		db,
		"agents",
		{
			id,
			name: "aux-identity",
			persona: "You are a focused auxiliary worker.",
			tools: null,
			model_hint: null,
			created_at: now,
			modified_at: now,
			deleted: 0,
		},
		siteId,
	);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("initServer — background aux dispatch (#76/#220)", () => {
	let tmpDir: string;
	let db: Database;
	let siteId: string;
	let result: any;

	beforeEach(() => {
		tmpDir = mkdtempSync(join(tmpdir(), "server-aux-"));
		db = createDatabase(join(tmpDir, "t.db"));
		applySchema(db);
		siteId = randomUUID();
	});

	afterEach(async () => {
		result?.handleMessageTracker?.stopWatchdog?.();
		result?.stopScanIntervals?.();
		result?.stopLeaderElections?.();
		await result?.webServer?.stop?.();
		await result?.syncServer?.stop?.();
		result = undefined;
		db.close();
		cleanupTmpDir(tmpDir);
	});

	it("runs interactive turns without an executor deadline even when one is configured for background aux", async () => {
		const threadId = randomUUID();
		const messageId = randomUUID();
		const now = new Date().toISOString();
		seedThread(db, siteId, threadId, "web", "operator");
		insertRow(
			db,
			"messages",
			{
				id: messageId,
				thread_id: threadId,
				role: "user",
				content: "run the task",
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

		let loopSignal: AbortSignal | undefined;
		let loopCalls = 0;
		const agentLoopFactory = (config: { abortSignal?: AbortSignal }) => ({
			run: async () => {
				loopCalls++;
				loopSignal = config.abortSignal;
				// Outlive the 25ms background-aux deadline: an interactive turn must
				// not inherit it (its stall guard is the inactivity watchdog).
				await new Promise((resolve) => setTimeout(resolve, 100));
				return { messagesCreated: 1, toolCallsMade: 0, filesChanged: 0, outcome: "completed" };
			},
		});

		const appContext = makeAppContext(db, siteId);
		result = await initServer({
			...makeDeps(appContext, agentLoopFactory, makeRelayProcessor()),
			backgroundAuxRunTimeoutMs: 25,
		});
		const executor = result.threadExecutor;
		const policies: unknown[] = [];
		const realExecute = executor.execute.bind(executor);
		executor.execute = (...args: Parameters<typeof executor.execute>) => {
			policies.push(args[4]);
			return realExecute(...args);
		};
		enqueueMessage(db, messageId, threadId);
		appContext.eventBus.emit("notify:enqueued", { thread_id: threadId });

		for (
			let i = 0;
			i < 100 && (loopCalls < 1 || hasPending(db, threadId) || executor.isActive(threadId));
			i++
		) {
			await new Promise((resolve) => setTimeout(resolve, 25));
		}

		expect(loopCalls).toBe(1);
		expect(loopSignal?.aborted).toBe(false);
		expect(hasPending(db, threadId)).toBe(false);
		expect(policies.length).toBeGreaterThan(0);
		for (const policy of policies) {
			expect((policy as { runTimeoutMs?: number } | undefined)?.runTimeoutMs).toBeUndefined();
		}
	});

	it("does not deliver a late background result after timeout and retries the aux dispatch", async () => {
		const parentThreadId = randomUUID();
		const auxThreadId = randomUUID();
		const agentId = randomUUID();
		const callId = `call_${randomUUID().slice(0, 8)}`;
		seedThread(db, siteId, parentThreadId, "web", "operator");
		seedThread(db, siteId, auxThreadId, "web", "operator", agentId);
		seedAgent(db, siteId, agentId);

		let runnerCalls = 0;
		let activeRunners = 0;
		let maxActiveRunners = 0;
		let completionEvents = 0;
		const agentLoopFactory = {
			createAuxLoopRunner:
				({ abortSignal }: { abortSignal: AbortSignal }) =>
				async () => {
					runnerCalls++;
					activeRunners++;
					maxActiveRunners = Math.max(maxActiveRunners, activeRunners);
					try {
						if (runnerCalls === 1) {
							await new Promise<void>((resolve) => {
								if (abortSignal.aborted) {
									resolve();
								} else {
									abortSignal.addEventListener("abort", resolve, { once: true });
								}
							});
							return { summary: "late result", error: undefined };
						}
						return { summary: "retried result", error: undefined };
					} finally {
						activeRunners--;
					}
				},
		};

		const appContext = makeAppContext(db, siteId);
		appContext.eventBus.on("aux:completed", () => completionEvents++);
		result = await initServer({
			...makeDeps(appContext, agentLoopFactory, makeRelayProcessor()),
			backgroundAuxRunTimeoutMs: 25,
		});
		seedBackgroundAux(db, siteId, { parentThreadId, auxThreadId, callId, agentId });
		appContext.eventBus.emit("notify:enqueued", { thread_id: auxThreadId });

		let placeholder = findBackgroundPlaceholderDeliveryState(db, parentThreadId, callId);
		for (let i = 0; i < 100 && (runnerCalls < 2 || !placeholder?.delivered); i++) {
			await new Promise((resolve) => setTimeout(resolve, 25));
			placeholder = findBackgroundPlaceholderDeliveryState(db, parentThreadId, callId);
		}

		expect(runnerCalls).toBe(2);
		expect(maxActiveRunners).toBe(1);
		expect(completionEvents).toBe(1);
		expect(placeholder?.delivered).toBe(true);
		const parentRow = db
			.query(
				"SELECT content FROM messages WHERE thread_id = ? AND tool_name = ? AND role = 'tool_result'",
			)
			.get(parentThreadId, callId) as { content: string } | null;
		expect(parentRow?.content).toBe("retried result");
	});

	it("resolves the parent once and stops dispatching after repeated aux timeouts", async () => {
		const parentThreadId = randomUUID();
		const auxThreadId = randomUUID();
		const agentId = randomUUID();
		const callId = `call_${randomUUID().slice(0, 8)}`;
		seedThread(db, siteId, parentThreadId, "web", "operator");
		seedThread(db, siteId, auxThreadId, "web", "operator", agentId);
		seedAgent(db, siteId, agentId);

		let runnerCalls = 0;
		let activeRunners = 0;
		let maxActiveRunners = 0;
		let completionEvents = 0;
		let timeoutReports = 0;
		const agentLoopFactory = {
			createAuxLoopRunner:
				({ abortSignal }: { abortSignal: AbortSignal }) =>
				async () => {
					runnerCalls++;
					activeRunners++;
					maxActiveRunners = Math.max(maxActiveRunners, activeRunners);
					try {
						await new Promise<void>((resolve) => {
							if (abortSignal.aborted) resolve();
							else abortSignal.addEventListener("abort", resolve, { once: true });
						});
						return { summary: "late result", error: undefined };
					} finally {
						activeRunners--;
					}
				},
		};

		const appContext = makeAppContext(db, siteId);
		appContext.logger.error = (message: string) => {
			if (message.includes("Background auxiliary invocation timed out")) timeoutReports++;
		};
		appContext.eventBus.on("aux:completed", () => completionEvents++);
		result = await initServer({
			...makeDeps(appContext, agentLoopFactory, makeRelayProcessor()),
			backgroundAuxRunTimeoutMs: 25,
		});
		seedBackgroundAux(db, siteId, { parentThreadId, auxThreadId, callId, agentId });
		appContext.eventBus.emit("notify:enqueued", { thread_id: auxThreadId });

		let placeholder = findBackgroundPlaceholderDeliveryState(db, parentThreadId, callId);
		for (
			let i = 0;
			i < 200 && (!placeholder?.delivered || result.threadExecutor.isActive(auxThreadId));
			i++
		) {
			await new Promise((resolve) => setTimeout(resolve, 10));
			placeholder = findBackgroundPlaceholderDeliveryState(db, parentThreadId, callId);
		}

		expect(runnerCalls).toBe(2);
		expect(maxActiveRunners).toBe(1);
		expect(timeoutReports).toBe(2);
		expect(completionEvents).toBe(1);
		expect(placeholder?.delivered).toBe(true);
		const parentRow = db
			.query(
				"SELECT content, exit_code FROM messages WHERE thread_id = ? AND tool_name = ? AND role = 'tool_result'",
			)
			.get(parentThreadId, callId) as { content: string; exit_code: number } | null;
		expect(parentRow?.content).toBe(
			"Error: background auxiliary invocation timed out after 2 attempts",
		);
		expect(parentRow?.exit_code).toBe(1);
		expect(findBackgroundAuxSeed(db, auxThreadId)?.timeoutAttempts).toBe(2);
		expect(hasPending(db, auxThreadId)).toBe(false);

		await new Promise((resolve) => setTimeout(resolve, 75));
		expect(runnerCalls).toBe(2);
		expect(result.threadExecutor.isActive(auxThreadId)).toBe(false);
	});

	it("reports a stuck background aux owner while retaining its thread lock", async () => {
		const parentThreadId = randomUUID();
		const auxThreadId = randomUUID();
		const agentId = randomUUID();
		const callId = `call_${randomUUID().slice(0, 8)}`;
		seedThread(db, siteId, parentThreadId, "web", "operator");
		seedThread(db, siteId, auxThreadId, "web", "operator", agentId);
		seedAgent(db, siteId, agentId);

		let runnerCalls = 0;
		let activeRunners = 0;
		let maxActiveRunners = 0;
		let completionEvents = 0;
		let started!: () => void;
		const startedPromise = new Promise<void>((resolve) => {
			started = resolve;
		});
		let releaseCallback!: () => void;
		const reportedTimeouts: Array<{
			message: string;
			context?: Record<string, unknown>;
		}> = [];
		const agentLoopFactory = {
			createAuxLoopRunner: () => async () => {
				runnerCalls++;
				activeRunners++;
				maxActiveRunners = Math.max(maxActiveRunners, activeRunners);
				try {
					if (runnerCalls === 1) {
						await new Promise<void>((resolve) => {
							releaseCallback = resolve;
							started();
						});
						return { summary: "late result", error: undefined };
					}
					return { summary: "recovered result", error: undefined };
				} finally {
					activeRunners--;
				}
			},
		};

		const appContext = makeAppContext(db, siteId);
		appContext.logger.error = (...args: unknown[]) => {
			const [message, context] = args;
			if (
				typeof message === "string" &&
				message.includes("Background auxiliary invocation timed out")
			) {
				reportedTimeouts.push({
					message,
					context:
						typeof context === "object" && context !== null
							? (context as Record<string, unknown>)
							: undefined,
				});
			}
		};
		appContext.eventBus.on("aux:completed", () => completionEvents++);
		result = await initServer({
			...makeDeps(appContext, agentLoopFactory, makeRelayProcessor()),
			backgroundAuxRunTimeoutMs: 25,
		});
		seedBackgroundAux(db, siteId, { parentThreadId, auxThreadId, callId, agentId });
		appContext.eventBus.emit("notify:enqueued", { thread_id: auxThreadId });

		await startedPromise;
		for (let i = 0; i < 100 && reportedTimeouts.length === 0; i++) {
			await new Promise((resolve) => setTimeout(resolve, 10));
		}

		expect(reportedTimeouts).toHaveLength(1);
		expect(reportedTimeouts[0]?.context).toMatchObject({
			threadId: auxThreadId,
			agentId,
			parentThreadId,
			parentCallId: callId,
			timeoutAttempts: 1,
			maxTimeoutAttempts: 2,
		});
		expect(String(reportedTimeouts[0]?.context?.recovery)).toContain("Restart the host");
		expect(result.threadExecutor.isActive(auxThreadId)).toBe(true);
		expect(result.threadExecutor.activeThreads.has(auxThreadId)).toBe(true);

		appContext.eventBus.emit("notify:enqueued", { thread_id: auxThreadId });
		await new Promise((resolve) => setTimeout(resolve, 75));
		expect(runnerCalls).toBe(1);
		expect(activeRunners).toBe(1);
		expect(maxActiveRunners).toBe(1);

		releaseCallback();
		let placeholder = findBackgroundPlaceholderDeliveryState(db, parentThreadId, callId);
		for (
			let i = 0;
			i < 100 && (!placeholder?.delivered || result.threadExecutor.isActive(auxThreadId));
			i++
		) {
			await new Promise((resolve) => setTimeout(resolve, 10));
			placeholder = findBackgroundPlaceholderDeliveryState(db, parentThreadId, callId);
		}

		expect(runnerCalls).toBe(2);
		expect(maxActiveRunners).toBe(1);
		expect(completionEvents).toBe(1);
		expect(placeholder?.delivered).toBe(true);
		expect(result.threadExecutor.isActive(auxThreadId)).toBe(false);
	});

	/**
	 * Drive a background aux thread end to end: the fake aux runner returns a
	 * summary, and the dispatcher must land it on the parent's placeholder row
	 * (content + background_delivered stamp) and emit notify:enqueued to re-drive
	 * the parent. We trigger the run by emitting notify:enqueued for the AUX
	 * thread (the same wake channel handleThread listens on) after wiring a
	 * background seed — but handleThread routes background-owned aux threads into
	 * runBackgroundAuxThread via the seed correlation.
	 */
	it("delivers the aux runner's summary onto the parent placeholder and re-drives the parent", async () => {
		const parentThreadId = randomUUID();
		const auxThreadId = randomUUID();
		const agentId = randomUUID();
		const callId = `call_${randomUUID().slice(0, 8)}`;

		seedThread(db, siteId, parentThreadId, "web", "operator");
		seedThread(db, siteId, auxThreadId, "web", "operator", agentId);
		seedAgent(db, siteId, agentId);
		seedBackgroundAux(db, siteId, { parentThreadId, auxThreadId, callId, agentId });

		let runnerCalled = false;
		let seenInstructions = "";
		const agentLoopFactory = {
			createAuxLoopRunner: () => async (cfg: { instructions: string }) => {
				runnerCalled = true;
				seenInstructions = cfg.instructions;
				return { summary: "aux errand complete: 3 files scanned", error: undefined };
			},
		};

		const appContext = makeAppContext(db, siteId);
		result = await initServer(makeDeps(appContext, agentLoopFactory, makeRelayProcessor()));

		// `finishParent` emits notify:enqueued for the parent after resolving the
		// placeholder (the #220 strand fix). We assert the durable observable effect
		// of that re-drive — resolveDeferredToolResult calls enqueueToolResult, which
		// writes a tool_result dispatch row keyed tool-result:<thread>:<callId> —
		// rather than racing the synchronous event dispatch.

		// Wake the aux thread. handleThread sees the seed's background_parent
		// correlation and routes to runBackgroundAuxThread.
		appContext.eventBus.emit("notify:enqueued", { thread_id: auxThreadId });
		for (let i = 0; i < 40 && !runnerCalled; i++) {
			await new Promise((r) => setTimeout(r, 25));
		}
		// Let the resolution + re-drive settle after the runner resolves.
		await new Promise((r) => setTimeout(r, 50));

		expect(runnerCalled).toBe(true);
		expect(seenInstructions).toBe("do the aux errand");

		// Parent placeholder now carries the delivered result + stamp.
		const placeholder = findBackgroundPlaceholderDeliveryState(db, parentThreadId, callId);
		expect(placeholder).not.toBeNull();
		expect(placeholder?.delivered).toBe(true);
		const parentRow = db
			.query(
				"SELECT content, exit_code FROM messages WHERE thread_id = ? AND tool_name = ? AND role = 'tool_result'",
			)
			.get(parentThreadId, callId) as { content: string; exit_code: number } | null;
		expect(parentRow?.content).toBe("aux errand complete: 3 files scanned");
		expect(parentRow?.exit_code).toBe(0);

		// The parent thread was re-driven: a tool_result dispatch row for the
		// parent's (thread, call_id) now exists (enqueueToolResult, via
		// resolveDeferredToolResult inside finishParent).
		const reDrive = db
			.query("SELECT id FROM durable_work WHERE kind = 'dispatch_message' AND idempotency_key = ?")
			.get(`tool-result:${parentThreadId}:${callId}`) as { id: string } | null;
		expect(reDrive).not.toBeNull();
	});

	it("writes a notification claimed with the errand into the aux thread before its loop runs (#957)", async () => {
		const parentThreadId = randomUUID();
		const auxThreadId = randomUUID();
		const agentId = randomUUID();
		const callId = `call_${randomUUID().slice(0, 8)}`;
		seedThread(db, siteId, parentThreadId, "web", "operator");
		seedThread(db, siteId, auxThreadId, "web", "operator", agentId);
		seedAgent(db, siteId, agentId);
		seedBackgroundAux(db, siteId, { parentThreadId, auxThreadId, callId, agentId });
		const payload = { type: "proactive", content: "steer left" };
		enqueueNotification(db, auxThreadId, payload);

		const developerRows = () =>
			(
				db
					.query("SELECT content FROM messages WHERE thread_id = ? AND role = 'developer'")
					.all(auxThreadId) as Array<{ content: string }>
			).map((row) => row.content);
		const seen: string[][] = [];
		const agentLoopFactory = {
			createAuxLoopRunner: () => async () => {
				seen.push(developerRows());
				return { summary: "done", error: undefined };
			},
		};
		result = await initServer(
			makeDeps(makeAppContext(db, siteId), agentLoopFactory, makeRelayProcessor()),
		);
		for (
			let i = 0;
			i < 100 && (seen.length === 0 || result.threadExecutor.isActive(auxThreadId));
			i++
		) {
			await new Promise((resolve) => setTimeout(resolve, 10));
		}

		expect(seen).toEqual([[formatNotification(payload)]]);
		expect(developerRows()).toEqual([formatNotification(payload)]);
		expect(hasPending(db, auxThreadId)).toBe(false);
	});

	it("hands a background aux run a closed external-turn hook (null minimum) and delivers its native report (#1085 S5f)", async () => {
		const parentThreadId = randomUUID();
		const auxThreadId = randomUUID();
		const agentId = randomUUID();
		const callId = `call_${randomUUID().slice(0, 8)}`;
		seedThread(db, siteId, parentThreadId, "web", "operator");
		seedThread(db, siteId, auxThreadId, "web", "operator", agentId);
		seedAgent(db, siteId, agentId);
		seedBackgroundAux(db, siteId, { parentThreadId, auxThreadId, callId, agentId });
		const hooks: Array<{ admits(): boolean; pathSupported(s: string): boolean } | undefined> = [];
		const agentLoopFactory = {
			createAuxLoopRunner:
				() =>
				async (params: {
					externalTurn?: { admits(): boolean; pathSupported(s: string): boolean };
				}) => {
					hooks.push(params.externalTurn);
					return { summary: "native report", error: undefined };
				},
		};
		result = await initServer({
			...makeDeps(makeAppContext(db, siteId), agentLoopFactory, makeRelayProcessor()),
			externalWakeMinVersion: null,
		});
		let placeholder = findBackgroundPlaceholderDeliveryState(db, parentThreadId, callId);
		for (let i = 0; i < 100 && !placeholder?.delivered; i++) {
			await new Promise((resolve) => setTimeout(resolve, 10));
			placeholder = findBackgroundPlaceholderDeliveryState(db, parentThreadId, callId);
		}
		expect(hooks).toHaveLength(1);
		expect(hooks[0]?.admits()).toBe(false);
		expect(hooks[0]?.pathSupported(siteId)).toBe(false);
		expect(placeholder?.delivered).toBe(true);
		const rows = db.query("SELECT COUNT(*) AS c FROM external_wake_sends").get() as { c: number };
		expect(rows.c).toBe(0);
	});

	it("a released background run stores and acknowledges nothing; a restart finds its claims and seed again (#1085 S5f)", async () => {
		const parentThreadId = randomUUID();
		const auxThreadId = randomUUID();
		const agentId = randomUUID();
		const callId = `call_${randomUUID().slice(0, 8)}`;
		seedThread(db, siteId, parentThreadId, "web", "operator");
		seedThread(db, siteId, auxThreadId, "web", "operator", agentId);
		seedAgent(db, siteId, agentId);
		seedBackgroundAux(db, siteId, { parentThreadId, auxThreadId, callId, agentId });
		let runs = 0;
		const agentLoopFactory = {
			createAuxLoopRunner: () => async () => {
				runs++;
				return {
					summary: "",
					error: undefined,
					externalTurnEnd: { externalTurn: { kind: "released", take: null } },
				};
			},
		};
		result = await initServer(
			makeDeps(makeAppContext(db, siteId), agentLoopFactory, makeRelayProcessor()),
		);
		const state = () =>
			db
				.query(
					"SELECT claim_state FROM durable_work WHERE json_extract(payload, '$.thread_id') = ?",
				)
				.all(auxThreadId) as Array<{ claim_state: string }>;
		for (let i = 0; i < 100 && runs === 0; i++) await new Promise((r) => setTimeout(r, 10));
		// Long enough for any same-process rerun to have started.
		await new Promise((r) => setTimeout(r, 300));
		expect(runs).toBe(1);
		expect(findBackgroundPlaceholderDeliveryState(db, parentThreadId, callId)?.delivered).toBe(
			false,
		);
		expect(state().map((r) => r.claim_state)).toEqual(["processing"]);
		// A restart's recovery returns the claim, and the seed is claimed again.
		expect(resetProcessingDurableDispatchForThread(db, auxThreadId)).toBe(1);
		expect(hasPending(db, auxThreadId)).toBe(true);
	});

	it("marks the parent placeholder as an error when the aux runner returns an error", async () => {
		const parentThreadId = randomUUID();
		const auxThreadId = randomUUID();
		const agentId = randomUUID();
		const callId = `call_${randomUUID().slice(0, 8)}`;

		seedThread(db, siteId, parentThreadId, "web", "operator");
		seedThread(db, siteId, auxThreadId, "web", "operator", agentId);
		seedAgent(db, siteId, agentId);
		seedBackgroundAux(db, siteId, { parentThreadId, auxThreadId, callId, agentId });

		const agentLoopFactory = {
			createAuxLoopRunner: () => async () => ({
				summary: "",
				error: "model refused the errand",
			}),
		};

		const appContext = makeAppContext(db, siteId);
		result = await initServer(makeDeps(appContext, agentLoopFactory, makeRelayProcessor()));

		appContext.eventBus.emit("notify:enqueued", { thread_id: auxThreadId });
		await new Promise((r) => setTimeout(r, 150));

		const parentRow = db
			.query(
				"SELECT content, exit_code FROM messages WHERE thread_id = ? AND tool_name = ? AND role = 'tool_result'",
			)
			.get(parentThreadId, callId) as { content: string; exit_code: number } | null;
		expect(parentRow?.content).toContain("model refused the errand");
		expect(parentRow?.exit_code).toBe(1);
	});

	it("delivers anyway when the placeholder is missing its in-flight background stamp (#220 fail-safe)", async () => {
		const parentThreadId = randomUUID();
		const auxThreadId = randomUUID();
		const agentId = randomUUID();
		const callId = `call_${randomUUID().slice(0, 8)}`;

		seedThread(db, siteId, parentThreadId, "web", "operator");
		seedThread(db, siteId, auxThreadId, "web", "operator", agentId);
		seedAgent(db, siteId, agentId);
		// stampInFlight: false — placeholder exists but never got its `background`
		// marker. The dispatcher must still deliver (fail-safe toward delivery).
		seedBackgroundAux(db, siteId, {
			parentThreadId,
			auxThreadId,
			callId,
			agentId,
			stampInFlight: false,
		});

		const agentLoopFactory = {
			createAuxLoopRunner: () => async () => ({ summary: "delivered despite missing stamp" }),
		};

		const appContext = makeAppContext(db, siteId);
		result = await initServer(makeDeps(appContext, agentLoopFactory, makeRelayProcessor()));

		appContext.eventBus.emit("notify:enqueued", { thread_id: auxThreadId });
		await new Promise((r) => setTimeout(r, 150));

		const parentRow = db
			.query(
				"SELECT content FROM messages WHERE thread_id = ? AND tool_name = ? AND role = 'tool_result'",
			)
			.get(parentThreadId, callId) as { content: string } | null;
		expect(parentRow?.content).toBe("delivered despite missing stamp");
	});

	it("errors the parent placeholder when the aux agent identity is not found", async () => {
		const parentThreadId = randomUUID();
		const auxThreadId = randomUUID();
		const callId = `call_${randomUUID().slice(0, 8)}`;
		const missingAgentId = randomUUID();

		seedThread(db, siteId, parentThreadId, "web", "operator");
		seedThread(db, siteId, auxThreadId, "web", "operator", missingAgentId);
		// No seedAgent — the agent row is absent.
		seedBackgroundAux(db, siteId, {
			parentThreadId,
			auxThreadId,
			callId,
			agentId: missingAgentId,
		});

		let runnerCalled = false;
		const agentLoopFactory = {
			createAuxLoopRunner: () => async () => {
				runnerCalled = true;
				return { summary: "should not run" };
			},
		};

		const appContext = makeAppContext(db, siteId);
		result = await initServer(makeDeps(appContext, agentLoopFactory, makeRelayProcessor()));

		appContext.eventBus.emit("notify:enqueued", { thread_id: auxThreadId });
		await new Promise((r) => setTimeout(r, 150));

		expect(runnerCalled).toBe(false);
		const parentRow = db
			.query(
				"SELECT content, exit_code FROM messages WHERE thread_id = ? AND tool_name = ? AND role = 'tool_result'",
			)
			.get(parentThreadId, callId) as { content: string; exit_code: number } | null;
		expect(parentRow?.content).toContain("not found");
		expect(parentRow?.exit_code).toBe(1);
	});

	it("errors the parent placeholder when the factory cannot build an aux runner", async () => {
		const parentThreadId = randomUUID();
		const auxThreadId = randomUUID();
		const agentId = randomUUID();
		const callId = `call_${randomUUID().slice(0, 8)}`;

		seedThread(db, siteId, parentThreadId, "web", "operator");
		seedThread(db, siteId, auxThreadId, "web", "operator", agentId);
		seedAgent(db, siteId, agentId);
		seedBackgroundAux(db, siteId, { parentThreadId, auxThreadId, callId, agentId });

		// createAuxLoopRunner returns undefined → the "cannot construct" branch.
		const agentLoopFactory = {
			createAuxLoopRunner: () => undefined,
		};

		const appContext = makeAppContext(db, siteId);
		result = await initServer(makeDeps(appContext, agentLoopFactory, makeRelayProcessor()));

		appContext.eventBus.emit("notify:enqueued", { thread_id: auxThreadId });
		await new Promise((r) => setTimeout(r, 150));

		const parentRow = db
			.query(
				"SELECT content, exit_code FROM messages WHERE thread_id = ? AND tool_name = ? AND role = 'tool_result'",
			)
			.get(parentThreadId, callId) as { content: string; exit_code: number } | null;
		expect(parentRow?.content).toContain("cannot construct auxiliary loops");
		expect(parentRow?.exit_code).toBe(1);
	});

	it("does not clobber an already-delivered placeholder on a spurious re-wake", async () => {
		const parentThreadId = randomUUID();
		const auxThreadId = randomUUID();
		const agentId = randomUUID();
		const callId = `call_${randomUUID().slice(0, 8)}`;

		seedThread(db, siteId, parentThreadId, "web", "operator");
		seedThread(db, siteId, auxThreadId, "web", "operator", agentId);
		seedAgent(db, siteId, agentId);

		// Placeholder is ALREADY delivered (background_delivered stamp present,
		// in-flight marker dropped) — this is the spurious-re-wake condition.
		const now = new Date().toISOString();
		insertRow(
			db,
			"messages",
			{
				id: randomUUID(),
				thread_id: parentThreadId,
				role: "tool_result",
				content: "original delivered result",
				model_id: null,
				tool_name: callId,
				created_at: now,
				modified_at: now,
				host_origin: "test-host",
				deleted: 0,
				exit_code: 0,
				metadata: JSON.stringify({ background_delivered: true }),
			},
			siteId,
		);
		const seedMsgId = randomUUID();
		insertRow(
			db,
			"messages",
			{
				id: seedMsgId,
				thread_id: auxThreadId,
				role: "user",
				content: "re-wake errand",
				model_id: null,
				tool_name: null,
				created_at: now,
				modified_at: now,
				host_origin: "test-host",
				deleted: 0,
				exit_code: null,
				metadata: JSON.stringify({
					background_parent: { thread_id: parentThreadId, call_id: callId },
				}),
			},
			siteId,
		);
		enqueueMessage(db, seedMsgId, auxThreadId);

		let runnerCalls = 0;
		const agentLoopFactory = {
			createAuxLoopRunner: () => async () => {
				runnerCalls++;
				return { summary: "second result — must not land" };
			},
		};

		const appContext = makeAppContext(db, siteId);
		result = await initServer(makeDeps(appContext, agentLoopFactory, makeRelayProcessor()));

		appContext.eventBus.emit("notify:enqueued", { thread_id: auxThreadId });
		await new Promise((r) => setTimeout(r, 150));

		// The finished errand does not run again (#950).
		expect(runnerCalls).toBe(0);
		expect(hasPending(db, auxThreadId)).toBe(false);
		// The originally-delivered result is untouched by the re-wake.
		const parentRow = db
			.query(
				"SELECT content FROM messages WHERE thread_id = ? AND tool_name = ? AND role = 'tool_result'",
			)
			.get(parentThreadId, callId) as { content: string } | null;
		expect(parentRow?.content).toBe("original delivered result");
		// And the delivered stamp survives.
		const meta = (() => {
			const row = db
				.query(
					"SELECT id FROM messages WHERE thread_id = ? AND tool_name = ? AND role = 'tool_result'",
				)
				.get(parentThreadId, callId) as { id: string } | null;
			return row ? readMessageMetadata(db, row.id) : null;
		})();
		expect(meta?.background_delivered).toBe(true);
	});

	describe("thread status (#985)", () => {
		type Runner = (abortSignal: AbortSignal) => Promise<{ summary: string; error?: string }>;
		const ok = { summary: "done" };
		let ids: { parentThreadId: string; auxThreadId: string; callId: string; agentId: string };
		let statuses: Array<[string, string]>;
		let appContext: AppContextLike;
		let runs: number;

		async function until(condition: () => boolean): Promise<void> {
			for (let i = 0; i < 200 && !condition(); i++) {
				await new Promise((resolve) => setTimeout(resolve, 10));
			}
			expect(condition()).toBe(true);
		}

		/** Boot, then queue the errand and wake its thread. */
		async function dispatch(runner: Runner, backgroundAuxRunTimeoutMs?: number): Promise<void> {
			const factory = {
				createAuxLoopRunner:
					({ abortSignal }: { abortSignal: AbortSignal }) =>
					() => {
						runs++;
						return runner(abortSignal);
					},
			};
			result = await initServer({
				...makeDeps(appContext, factory, makeRelayProcessor()),
				backgroundAuxRunTimeoutMs,
			});
			seedBackgroundAux(db, siteId, ids);
			appContext.eventBus.emit("notify:enqueued", { thread_id: ids.auxThreadId });
		}

		/** A runner that stays live until `finish` is called. */
		function heldRunner(): { runner: Runner; finish: () => void } {
			let finish = () => {};
			const held = new Promise<void>((resolve) => {
				finish = resolve;
			});
			return { runner: () => held.then(() => ok), finish: () => finish() };
		}

		const aux = () => statuses.filter(([id]) => id === ids.auxThreadId).map(([, s]) => s);
		const settled = () => runs > 0 && !result.threadExecutor.isActive(ids.auxThreadId);

		beforeEach(() => {
			ids = {
				parentThreadId: randomUUID(),
				auxThreadId: randomUUID(),
				callId: `call_${randomUUID().slice(0, 8)}`,
				agentId: randomUUID(),
			};
			seedThread(db, siteId, ids.parentThreadId, "web", "operator");
			seedThread(db, siteId, ids.auxThreadId, "web", "operator", ids.agentId);
			seedAgent(db, siteId, ids.agentId);
			appContext = makeAppContext(db, siteId);
			statuses = [];
			runs = 0;
			appContext.eventBus.on("status:forward", (p) => statuses.push([p.thread_id, p.status]));
		});

		it("shows only the aux thread as busy while its errand runs", async () => {
			const { runner, finish } = heldRunner();
			await dispatch(runner);
			await until(() => runs === 1);
			// Nothing is reported for the parent, so its prompts and cancels are unaffected.
			expect(statuses).toEqual([[ids.auxThreadId, "thinking"]]);
			finish();
			await until(settled);
			expect(aux()).toEqual(["thinking", "idle"]);
		});

		it("stays busy when another run on the thread ends first", async () => {
			const { runner, finish } = heldRunner();
			await dispatch(runner);
			await until(() => runs === 1);
			const other = startThreadRun(db, appContext.eventBus, ids.auxThreadId);
			other.end();
			expect(aux()).toEqual(["thinking"]);
			finish();
			await until(settled);
			expect(aux()).toEqual(["thinking", "idle"]);
		});

		it("leaves the idle to another run that ends last", async () => {
			const { runner, finish } = heldRunner();
			await dispatch(runner);
			await until(() => runs === 1);
			const other = startThreadRun(db, appContext.eventBus, ids.auxThreadId);
			finish();
			await until(settled);
			expect(aux()).toEqual(["thinking"]);
			other.end();
			expect(aux()).toEqual(["thinking", "idle"]);
		});

		for (const [name, runner] of [
			[
				"throws",
				async () => {
					throw new Error("runner failed");
				},
			],
			["returns an error", async () => ({ summary: "", error: "runner failed" })],
		] as Array<[string, Runner]>) {
			it(`goes idle when the errand ${name}`, async () => {
				await dispatch(runner);
				await until(settled);
				expect(aux()).toEqual(["thinking", "idle"]);
			});
		}

		it("does not stay busy when the agent's tool list cannot be read", async () => {
			db.run("UPDATE agents SET tools = 'not json' WHERE id = ?", [ids.agentId]);
			await dispatch(async () => ok);
			await until(
				() =>
					findBackgroundPlaceholderDeliveryState(db, ids.parentThreadId, ids.callId)?.delivered ===
						true && !result.threadExecutor.isActive(ids.auxThreadId),
			);
			expect(runs).toBe(0);
			expect(aux().at(-1)).not.toBe("thinking");
		});

		it("goes idle after each timed-out attempt", async () => {
			await dispatch(async (signal) => {
				await new Promise<void>((resolve) =>
					signal.addEventListener("abort", () => resolve(), { once: true }),
				);
				return ok;
			}, 25);
			await until(() => runs === 2 && settled());
			expect(aux()).toEqual(["thinking", "idle", "thinking", "idle"]);
		});

		it("stays busy until a runner that outlives a drain and stop settles", async () => {
			const { runner, finish } = heldRunner();
			await dispatch(runner);
			await until(() => runs === 1);
			result.threadExecutor.beginDrain();
			result.threadExecutor.stop();
			expect(aux()).toEqual(["thinking"]);
			finish();
			await until(settled);
			expect(aux()).toEqual(["thinking", "idle"]);
		});

		it("reports nothing when the errand never starts", async () => {
			db.run("UPDATE agents SET deleted = 1 WHERE id = ?", [ids.agentId]);
			await dispatch(async () => ok);
			await until(
				() =>
					findBackgroundPlaceholderDeliveryState(db, ids.parentThreadId, ids.callId)?.delivered ===
					true,
			);
			expect(runs).toBe(0);
			expect(aux()).toEqual([]);
		});
	});
});

describe("initServer — event listener wiring", () => {
	let tmpDir: string;
	let db: Database;
	let siteId: string;
	let result: any;

	beforeEach(() => {
		tmpDir = mkdtempSync(join(tmpdir(), "server-events-"));
		db = createDatabase(join(tmpDir, "t.db"));
		applySchema(db);
		siteId = randomUUID();
	});

	afterEach(async () => {
		result?.handleMessageTracker?.stopWatchdog?.();
		result?.stopScanIntervals?.();
		result?.stopLeaderElections?.();
		await result?.webServer?.stop?.();
		await result?.syncServer?.stop?.();
		result = undefined;
		db.close();
		cleanupTmpDir(tmpDir);
	});

	it("drives handleThread on notify:enqueued (no pending work is a safe no-op)", async () => {
		const threadId = randomUUID();
		seedThread(db, siteId, threadId, "web", "operator");

		const appContext = makeAppContext(db, siteId);
		const agentLoopFactory = { createAuxLoopRunner: () => undefined };
		result = await initServer(makeDeps(appContext, agentLoopFactory, makeRelayProcessor()));

		// A non-background thread with nothing pending: handleThread claims
		// nothing and returns without touching the thread. We assert it does not
		// throw and leaves the executor idle.
		appContext.eventBus.emit("notify:enqueued", { thread_id: threadId });
		await new Promise((r) => setTimeout(r, 50));

		expect(result.threadExecutor.isActive(threadId)).toBe(false);
	});
});

describe("initServer — platform leader-election adapter", () => {
	let tmpDir: string;
	let db: Database;
	let siteId: string;
	let result: any;

	beforeEach(() => {
		tmpDir = mkdtempSync(join(tmpdir(), "server-leader-"));
		db = createDatabase(join(tmpDir, "t.db"));
		applySchema(db);
		siteId = randomUUID();
		// Register this host so leader-election ownership reads resolve.
		const now = new Date().toISOString();
		insertRow(
			db,
			"hosts",
			{
				site_id: siteId,
				host_name: "test-host",
				online_at: now,
				modified_at: now,
				deleted: 0,
				work_spool_capable: 1,
			},
			siteId,
		);
	});

	afterEach(async () => {
		result?.handleMessageTracker?.stopWatchdog?.();
		result?.stopScanIntervals?.();
		result?.stopLeaderElections?.();
		await result?.webServer?.stop?.();
		await result?.syncServer?.stop?.();
		result = undefined;
		db.close();
		cleanupTmpDir(tmpDir);
	});

	it("claims platform leadership and builds the MCP registry when a connector is configured", async () => {
		// platforms.json with one Discord connector. No real token is needed: the
		// adapter's connect() imports setupDiscordServers, which fails to build a
		// live client and is swallowed per-connector; what we assert is that the
		// leader-election claimed the seat (connect ran) and the registry exists.
		const platformsConfig = {
			connectors: [
				{
					platform: "discord",
					token: "not-a-real-token",
					allowed_users: [],
					leadership: "auto",
					failover_threshold_ms: 30_000,
				},
			],
		};
		const appContext = makeAppContext(db, siteId, {
			platforms: { ok: true, value: platformsConfig },
		});
		const agentLoopFactory = { createAuxLoopRunner: () => undefined };
		result = await initServer(makeDeps(appContext, agentLoopFactory, makeRelayProcessor()));

		// The platform MCP registry was constructed.
		expect(result.platformMcpRegistry).not.toBeNull();

		// Leadership was claimed: the leader key names this site.
		const leaderRow = db
			.query("SELECT value FROM cluster_config WHERE key = 'platform_leader:mcp-platforms'")
			.get() as { value: string } | null;
		expect(leaderRow?.value).toBe(siteId);
	});

	it("#900: applyPlatformsConfig applies allowed_users and reports restart-only changes", async () => {
		const booted = {
			platform: "discord",
			token: "not-a-real-token",
			allowed_users: ["1"],
			leadership: "auto" as const,
			failover_threshold_ms: 30_000,
		};
		const appContext = makeAppContext(db, siteId, {
			platforms: { ok: true, value: { connectors: [booted] } },
		});
		const agentLoopFactory = { createAuxLoopRunner: () => undefined };
		result = await initServer(makeDeps(appContext, agentLoopFactory, makeRelayProcessor()));

		expect(
			result.applyPlatformsConfig({ connectors: [{ ...booted, allowed_users: ["2"] }] }),
		).toEqual({ restartRequired: [] });
		// The applied allowed_users is now the running baseline; only the token differs.
		expect(
			result.applyPlatformsConfig({
				connectors: [{ ...booted, token: "rotated", allowed_users: ["2"] }],
			}),
		).toEqual({ restartRequired: ["discord.token"] });
	});

	it("#900: a reload logs no live update without a live connector and warns when Discord empties", async () => {
		const booted = {
			platform: "discord",
			token: "not-a-real-token",
			allowed_users: ["1"],
			leadership: "auto" as const,
			failover_threshold_ms: 30_000,
		};
		const appContext = makeAppContext(db, siteId, {
			platforms: { ok: true, value: { connectors: [booted] } },
		});
		const infos: string[] = [];
		const warns: string[] = [];
		appContext.logger = {
			...silentLogger(),
			info: (msg: string) => {
				infos.push(msg);
			},
			warn: (msg: string) => {
				warns.push(msg);
			},
		};
		const agentLoopFactory = { createAuxLoopRunner: () => undefined };
		// The fake token never logs in, so no Discord connector is live here.
		result = await initServer(makeDeps(appContext, agentLoopFactory, makeRelayProcessor()));

		result.applyPlatformsConfig({ connectors: [{ ...booted, allowed_users: [] }] });
		expect(infos).not.toContain("[platforms] Applied allowed_users to live connectors");
		expect(infos.some((m) => m.startsWith("[platforms] Recorded allowed_users"))).toBe(true);
		expect(warns).toContain(
			"[platforms] Discord allowed_users is now empty: every user can message the bot",
		);

		// Empty to non-empty, and empty to empty, do not warn.
		warns.length = 0;
		result.applyPlatformsConfig({ connectors: [{ ...booted, allowed_users: ["2"] }] });
		result.applyPlatformsConfig({ connectors: [{ ...booted, allowed_users: [] }] });
		result.applyPlatformsConfig({ connectors: [{ ...booted, allowed_users: [] }] });
		expect(
			warns.filter((m) => m.startsWith("[platforms] Discord allowed_users is now empty")),
		).toHaveLength(1);
	});

	// #900 connect-window: a reload that lands while connect() awaits the
	// Discord login or Telegram getMe must reach the connector that then starts.
	describe("#900: reloads during connect and across leadership changes", () => {
		const rival = "rival-site";
		const seat = "platform_leader:mcp-platforms";

		async function waitUntil(check: () => boolean, label: string, timeoutMs = 5_000) {
			const deadline = Date.now() + timeoutMs;
			while (!check()) {
				if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
				await new Promise((r) => setTimeout(r, 5));
			}
		}

		/** A dead rival holds the seat, so this host promotes on its first staleness check. */
		function seatRival(): void {
			const old = new Date(Date.now() - 3_600_000).toISOString();
			db.run(
				"INSERT INTO hosts (site_id, host_name, online_at, modified_at, deleted, work_spool_capable) VALUES (?, 'rival', ?, ?, 0, 1) ON CONFLICT(site_id) DO NOTHING",
				[rival, old, old],
			);
			db.run(
				"INSERT INTO cluster_config (key, value, modified_at, deleted) VALUES (?, ?, ?, 0) ON CONFLICT(key) DO UPDATE SET value = excluded.value, deleted = 0",
				[seat, rival, new Date().toISOString()],
			);
		}

		function deferred<T = void>() {
			let resolve!: (value: T) => void;
			let reject!: (err: unknown) => void;
			const promise = new Promise<T>((res, rej) => {
				resolve = res;
				reject = rej;
			});
			return { promise, resolve, reject };
		}

		function connectorConfig(platform: string, allowed: string[]) {
			return {
				platform,
				token: "123:not-a-real-token",
				allowed_users: allowed,
				leadership: "auto" as const,
				failover_threshold_ms: 90,
			};
		}

		async function boot(platformClients: Record<string, unknown>, connector: unknown) {
			seatRival();
			const appContext = makeAppContext(db, siteId, {
				platforms: { ok: true, value: { connectors: [connector] } },
			});
			const agentLoopFactory = { createAuxLoopRunner: () => undefined };
			result = await initServer({
				...makeDeps(appContext, agentLoopFactory, makeRelayProcessor()),
				platformClients,
				platformLeaderElection: { hostHeartbeatIntervalMs: 30 },
			});
			return appContext;
		}

		it("Discord: a connector that goes live enforces the latest reloaded allowed_users", async () => {
			type Handler = (...args: unknown[]) => Promise<void> | void;
			const clients: Array<{ handlers: Map<string, Handler[]> }> = [];
			const logins: Array<() => Promise<void>> = [];
			const discordClientFactory = async () => {
				const handlers = new Map<string, Handler[]>();
				const client = {
					handlers,
					on(event: string, handler: Handler) {
						handlers.set(event, [...(handlers.get(event) ?? []), handler]);
						return client;
					},
					login: () => {
						const next = logins.shift();
						if (!next) throw new Error("unexpected login");
						return next();
					},
					destroy: async () => {},
				};
				clients.push(client);
				return client;
			};
			// Returns whether the newest connector admitted an event-routed command.
			const admits = async (userId: string): Promise<boolean> => {
				const client = clients.at(-1);
				let admitted = false;
				const interaction = {
					id: randomUUID(),
					user: { id: userId, username: userId, displayName: null },
					channelId: "ch-1",
					isChatInputCommand: () => true,
					isContextMenuCommand: () => false,
					commandName: "ask",
					options: { data: [] },
					deferReply: async () => {
						admitted = true;
					},
					editReply: async () => ({}),
					reply: async () => ({}),
				};
				for (const handler of client?.handlers.get("interactionCreate") ?? []) {
					await handler(interaction);
				}
				return admitted;
			};
			const booted = connectorConfig("discord", ["1"]);
			const reload = (allowed: string[]) =>
				result.applyPlatformsConfig({ connectors: [{ ...booted, allowed_users: allowed }] });

			// 1. The first connect fails; a reload lands before the retry.
			logins.push(async () => {
				throw new Error("An invalid token was provided.");
			});
			await boot({ discordClientFactory }, booted);
			await waitUntil(() => clients.length === 1 && logins.length === 0, "first login");
			await waitUntil(
				() =>
					db.query(`SELECT value FROM cluster_config WHERE key = '${seat}'`).get() !== null &&
					(
						db.query(`SELECT value FROM cluster_config WHERE key = '${seat}'`).get() as {
							value: string;
						}
					).value === siteId,
				"first claim",
			);
			reload(["2"]);

			// 2. Leadership is lost and regained; this connect's login is held while
			// two more reloads land.
			const held = deferred();
			logins.push(() => held.promise);
			seatRival();
			await waitUntil(() => clients.length === 2, "second login");
			reload(["3"]);
			reload(["4"]);
			held.resolve();
			await waitUntil(
				() => result.platformMcpRegistry.getServerNames().includes("discord"),
				"discord registered",
			);
			expect(await admits("1")).toBe(false);
			expect(await admits("2")).toBe(false);
			expect(await admits("3")).toBe(false);
			expect(await admits("4")).toBe(true);

			// 3. A reload reaches the gate of the server connect() created.
			reload(["1"]);
			expect(await admits("1")).toBe(true);
			expect(await admits("4")).toBe(false);

			// 4. Leadership regained after that reload starts on the reloaded list.
			logins.push(async () => {});
			seatRival();
			await waitUntil(() => clients.length === 3, "third login");
			await waitUntil(
				() => result.platformMcpRegistry.getServerNames().includes("discord"),
				"discord re-registered",
			);
			expect(await admits("1")).toBe(true);
			expect(await admits("4")).toBe(false);
		});

		it("Telegram: a connector that goes live enforces the latest reloaded allowed_users", async () => {
			const { createMockTelegramApi, messageUpdate } =
				await import("../../../../../platforms/src/__tests__/telegram-test-helpers.js");
			const mock = createMockTelegramApi();
			const getMes: Array<() => Promise<unknown>> = [];
			const bot = { id: 999, is_bot: true, first_name: "Bound", username: "bound_bot" };
			mock.on("getMe", () => {
				const next = getMes.shift();
				if (!next) throw new Error("unexpected getMe");
				return next();
			});
			const replies = () =>
				mock
					.callsTo("sendMessage")
					.map((call: { params: Record<string, unknown> }) => String(call.params.chat_id));
			// A private /model command is answered only when the sender passes the gate.
			const admits = async (userId: number): Promise<boolean> => {
				const before = mock.callsTo("getUpdates").length;
				const repliesBefore = replies().length;
				mock.pushUpdates([messageUpdate({ from_id: userId, text: "/model" })]);
				// The loop polls again only after it has handled the pushed update.
				await waitUntil(() => mock.callsTo("getUpdates").length > before, "update handled", 2_000);
				await new Promise((r) => setTimeout(r, 20));
				return replies().slice(repliesBefore).includes(String(userId));
			};
			const booted = connectorConfig("telegram", ["1"]);
			const reload = (allowed: string[]) =>
				result.applyPlatformsConfig({ connectors: [{ ...booted, allowed_users: allowed }] });

			getMes.push(async () => {
				throw new Error("Unauthorized");
			});
			await boot({ telegramApiFactory: () => mock.api }, booted);
			await waitUntil(() => mock.callsTo("getMe").length === 1, "first getMe");
			await waitUntil(
				() =>
					(
						db.query(`SELECT value FROM cluster_config WHERE key = '${seat}'`).get() as {
							value: string;
						} | null
					)?.value === siteId,
				"first claim",
			);
			reload(["2"]);

			const held = deferred<unknown>();
			getMes.push(() => held.promise);
			seatRival();
			await waitUntil(() => mock.callsTo("getMe").length === 2, "second getMe");
			reload(["3"]);
			reload(["4"]);
			held.resolve(bot);
			await waitUntil(
				() => result.platformMcpRegistry.getServerNames().includes("telegram"),
				"telegram registered",
			);
			expect(await admits(1)).toBe(false);
			expect(await admits(3)).toBe(false);
			expect(await admits(4)).toBe(true);

			reload(["1"]);
			expect(await admits(1)).toBe(true);

			getMes.push(async () => bot);
			seatRival();
			await waitUntil(() => mock.callsTo("getMe").length === 3, "third getMe");
			await waitUntil(
				() => result.platformMcpRegistry.getServerNames().includes("telegram"),
				"telegram re-registered",
			);
			const repliesBefore = replies().length;
			expect(await admits(4)).toBe(false);
			expect(replies().length).toBe(repliesBefore);
			expect(await admits(1)).toBe(true);
		});
	});

	it("skips leader election but still builds the registry when zero connectors are configured", async () => {
		const appContext = makeAppContext(db, siteId, {
			platforms: { ok: true, value: { connectors: [] } },
		});
		const agentLoopFactory = { createAuxLoopRunner: () => undefined };
		result = await initServer(makeDeps(appContext, agentLoopFactory, makeRelayProcessor()));

		expect(result.platformMcpRegistry).not.toBeNull();
		// No platform leader key was written (the "no connectors" branch).
		const leaderRow = db
			.query("SELECT value FROM cluster_config WHERE key = 'platform_leader:mcp-platforms'")
			.get() as { value: string } | null;
		expect(leaderRow).toBeNull();
	});

	it("clears an mcp-platforms seat this host still holds when no connectors are configured (R-ET59)", async () => {
		db.run(
			"INSERT INTO cluster_config (key, value, modified_at, deleted) VALUES ('platform_leader:mcp-platforms', ?, ?, 0)",
			[siteId, new Date().toISOString()],
		);
		const appContext = makeAppContext(db, siteId, {
			platforms: { ok: true, value: { connectors: [] } },
		});
		const agentLoopFactory = { createAuxLoopRunner: () => undefined };
		result = await initServer(makeDeps(appContext, agentLoopFactory, makeRelayProcessor()));
		const row = db
			.query(
				"SELECT value, deleted FROM cluster_config WHERE key = 'platform_leader:mcp-platforms'",
			)
			.get() as { value: string; deleted: number } | null;
		expect(row).toEqual({ value: siteId, deleted: 1 });
		// Reconcile returns without waiting on any drain and leaves the RSS seat alone.
		await result.reconcileLeaderCandidacy();
		const rss = db
			.query("SELECT value, deleted FROM cluster_config WHERE key = 'platform_leader:rss'")
			.get() as { value: string; deleted: number } | null;
		expect(rss).toEqual({ value: siteId, deleted: 0 });
	});

	it("leaves another host's mcp-platforms seat when no connectors are configured", async () => {
		db.run(
			"INSERT INTO cluster_config (key, value, modified_at, deleted) VALUES ('platform_leader:mcp-platforms', 'other-host', ?, 0)",
			[new Date().toISOString()],
		);
		const appContext = makeAppContext(db, siteId, {
			platforms: { ok: true, value: { connectors: [] } },
		});
		const agentLoopFactory = { createAuxLoopRunner: () => undefined };
		result = await initServer(makeDeps(appContext, agentLoopFactory, makeRelayProcessor()));
		const row = db
			.query(
				"SELECT value, deleted FROM cluster_config WHERE key = 'platform_leader:mcp-platforms'",
			)
			.get() as { value: string; deleted: number } | null;
		expect(row).toEqual({ value: "other-host", deleted: 0 });
	});

	it("starts the RSS poller leader election regardless of platforms config", async () => {
		// No platforms.json at all — the RSS block still runs its own leader
		// election (platform_leader:rss), proving the RSS poller wiring is reached.
		const appContext = makeAppContext(db, siteId, {});
		const agentLoopFactory = { createAuxLoopRunner: () => undefined };
		result = await initServer(makeDeps(appContext, agentLoopFactory, makeRelayProcessor()));

		const rssLeader = db
			.query("SELECT value FROM cluster_config WHERE key = 'platform_leader:rss'")
			.get() as { value: string } | null;
		expect(rssLeader?.value).toBe(siteId);

		// stopLeaderElections tears the RSS election down (idempotent).
		result.stopLeaderElections();
		result.stopLeaderElections();
	});
});

// ---------------------------------------------------------------------------
// handleThread main dispatch — the core non-background turn-driving path
// ---------------------------------------------------------------------------

describe("initServer — handleThread main dispatch (non-background turn)", () => {
	let tmpDir: string;
	let db: Database;
	let siteId: string;
	let result: any;

	beforeEach(() => {
		tmpDir = mkdtempSync(join(tmpdir(), "server-dispatch-"));
		db = createDatabase(join(tmpDir, "t.db"));
		applySchema(db);
		siteId = randomUUID();
	});

	afterEach(async () => {
		result?.handleMessageTracker?.stopWatchdog?.();
		result?.stopScanIntervals?.();
		result?.stopLeaderElections?.();
		await result?.webServer?.stop?.();
		await result?.syncServer?.stop?.();
		result = undefined;
		db.close();
		cleanupTmpDir(tmpDir);
	});

	/**
	 * Seed a non-background web thread with a pending user_message, then wake it.
	 * The fake agentLoopFactory runs a loop that resolves to a terminal text
	 * result. We assert the loop ran (the core dispatch path executed), the turn
	 * opened and closed, and the batch was acknowledged (the dispatch entry
	 * is no longer pending).
	 */
	it("opens a turn, runs the local loop, and acknowledges the batch for a pending user message", async () => {
		const threadId = randomUUID();
		const userId = "operator";
		seedThread(db, siteId, threadId, "web", userId);

		const now = new Date().toISOString();
		const userMsgId = randomUUID();
		insertRow(
			db,
			"messages",
			{
				id: userMsgId,
				thread_id: threadId,
				role: "user",
				content: "please run a turn",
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
		enqueueMessage(db, userMsgId, threadId);

		let loopRan = false;
		let seenThreadId = "";
		let seenModelId = "";
		// agentLoopFactory is called by runLocalAgentLoop as (config) => MainAgentLoop.
		const agentLoopFactory = (config: { threadId: string; modelId: string }) => ({
			run: async () => {
				loopRan = true;
				seenThreadId = config.threadId;
				seenModelId = config.modelId;
				return {
					messagesCreated: 1,
					toolCallsMade: 0,
					yielded: false,
					error: undefined,
				};
			},
		});
		// createAuxLoopRunner is on the same factory object (a MainAgentLoop factory
		// also exposes the aux-runner builder). Attach it so the dep shape matches.
		(agentLoopFactory as any).createAuxLoopRunner = () => undefined;

		// A model router that reports a usable default and a local backend so the
		// onComplete title-generation branch and the runFn model resolution run.
		const modelRouter = {
			getDefaultId: () => "fake",
			getDefault: () => ({ id: "fake" }),
			listBackends: () => [],
			getCacheTtl: () => undefined,
			getCacheWarmConfig: () => undefined,
		};

		const appContext = makeAppContext(db, siteId);
		result = await initServer({
			...makeDeps(appContext, agentLoopFactory, makeRelayProcessor()),
			modelRouter,
		});

		appContext.eventBus.emit("notify:enqueued", { thread_id: threadId });
		for (let i = 0; i < 40 && !loopRan; i++) {
			await new Promise((r) => setTimeout(r, 25));
		}
		// Let acknowledgeBatch + turn close settle.
		await new Promise((r) => setTimeout(r, 50));

		expect(loopRan).toBe(true);
		expect(seenThreadId).toBe(threadId);
		// A hintless web thread carries the symbolic default, never the router's
		// local backend id, so resolveModel applies the cluster default role.
		expect(seenModelId).toBe("default");

		// The claimed user_message was acknowledged: no pending dispatch entry
		// remains for this thread.
		const pending = db
			.query(
				"SELECT COUNT(*) AS c FROM durable_work WHERE kind = 'dispatch_message' AND json_extract(payload, '$.thread_id') = ? AND claim_state = 'pending'",
			)
			.get(threadId) as { c: number };
		expect(pending.c).toBe(0);

		// The executor released the thread (no longer active).
		expect(result.threadExecutor.isActive(threadId)).toBe(false);
	});

	/**
	 * When the loop yields (cooperative cancellation / re-batch), handleThread
	 * must leave the claimed entry re-batchable rather than acknowledging it.
	 * We assert the loop ran and the thread settled idle; the yield branch
	 * (result.yielded → return { yielded, claimedIds }) is the path under test.
	 */
	it("handles a yielded loop result without acknowledging the batch", async () => {
		const threadId = randomUUID();
		seedThread(db, siteId, threadId, "web", "operator");

		const now = new Date().toISOString();
		const userMsgId = randomUUID();
		insertRow(
			db,
			"messages",
			{
				id: userMsgId,
				thread_id: threadId,
				role: "user",
				content: "yielding turn",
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
		enqueueMessage(db, userMsgId, threadId);

		// The executor re-drives runFn after a yield (resetProcessingForThread +
		// continue while hasPending stays true). A mock that yields forever would
		// spin the drain loop indefinitely, so yield once then complete normally;
		// the completed pass acknowledges the batch and the thread settles idle.
		let loopRan = false;
		let calls = 0;
		const agentLoopFactory: any = () => ({
			run: async () => {
				loopRan = true;
				calls++;
				return {
					messagesCreated: 0,
					toolCallsMade: 0,
					yielded: calls === 1,
					error: undefined,
				};
			},
		});
		agentLoopFactory.createAuxLoopRunner = () => undefined;

		const modelRouter = {
			getDefaultId: () => "fake",
			getDefault: () => ({ id: "fake" }),
			listBackends: () => [],
			getCacheTtl: () => undefined,
			getCacheWarmConfig: () => undefined,
		};

		const appContext = makeAppContext(db, siteId);
		result = await initServer({
			...makeDeps(appContext, agentLoopFactory, makeRelayProcessor()),
			modelRouter,
		});

		appContext.eventBus.emit("notify:enqueued", { thread_id: threadId });
		for (let i = 0; i < 40 && !loopRan; i++) {
			await new Promise((r) => setTimeout(r, 25));
		}
		await new Promise((r) => setTimeout(r, 50));

		expect(loopRan).toBe(true);
		// The thread is no longer held by the executor after the yield return.
		expect(result.threadExecutor.isActive(threadId)).toBe(false);
	});

	/**
	 * A loop that throws drives the catch arm of the runFn: acknowledgeBatch in
	 * the error path, closeTurn("error"), and the logged error. We assert the
	 * batch is still acknowledged (the error path acks to avoid a stuck entry).
	 */
	it("acknowledges the batch and closes the turn with error when the loop throws", async () => {
		const threadId = randomUUID();
		seedThread(db, siteId, threadId, "web", "operator");

		const now = new Date().toISOString();
		const userMsgId = randomUUID();
		insertRow(
			db,
			"messages",
			{
				id: userMsgId,
				thread_id: threadId,
				role: "user",
				content: "throwing turn",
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
		enqueueMessage(db, userMsgId, threadId);

		let loopRan = false;
		const agentLoopFactory: any = () => ({
			run: async () => {
				loopRan = true;
				throw new Error("inference exploded");
			},
		});
		agentLoopFactory.createAuxLoopRunner = () => undefined;

		const modelRouter = {
			getDefaultId: () => "fake",
			getDefault: () => ({ id: "fake" }),
			listBackends: () => [],
			getCacheTtl: () => undefined,
			getCacheWarmConfig: () => undefined,
		};

		const appContext = makeAppContext(db, siteId);
		// Listen before initServer: boot recovery may dispatch the pending entry.
		const statuses: string[] = [];
		appContext.eventBus.on("status:forward", (p: { thread_id: string; status: string }) => {
			if (p.thread_id === threadId) statuses.push(p.status);
		});
		result = await initServer({
			...makeDeps(appContext, agentLoopFactory, makeRelayProcessor()),
			modelRouter,
		});

		appContext.eventBus.emit("notify:enqueued", { thread_id: threadId });
		for (let i = 0; i < 40 && !loopRan; i++) {
			await new Promise((r) => setTimeout(r, 25));
		}
		await new Promise((r) => setTimeout(r, 50));

		expect(loopRan).toBe(true);
		// A thrown turn still reports idle, so live clients and the subscribe-time
		// status seed (#694) do not show the thread busy forever.
		expect(statuses).toEqual(["thinking", "idle"]);
		// Error path still acknowledges so the entry is not stuck pending.
		const pending = db
			.query(
				"SELECT COUNT(*) AS c FROM durable_work WHERE kind = 'dispatch_message' AND json_extract(payload, '$.thread_id') = ? AND claim_state = 'pending'",
			)
			.get(threadId) as { c: number };
		expect(pending.c).toBe(0);
		expect(result.threadExecutor.isActive(threadId)).toBe(false);
	});

	/**
	 * message:created enqueues a user message AND triggers handleThread. This
	 * exercises the message:created listener's enqueue + dispatch arm (distinct
	 * from the notify:enqueued path above).
	 */
	it("enqueues and dispatches on message:created for a user message", async () => {
		const threadId = randomUUID();
		seedThread(db, siteId, threadId, "web", "operator");

		let loopRan = false;
		const agentLoopFactory: any = () => ({
			run: async () => {
				loopRan = true;
				return { messagesCreated: 1, toolCallsMade: 0, yielded: false, error: undefined };
			},
		});
		agentLoopFactory.createAuxLoopRunner = () => undefined;

		const modelRouter = {
			getDefaultId: () => "fake",
			getDefault: () => ({ id: "fake" }),
			listBackends: () => [],
			getCacheTtl: () => undefined,
			getCacheWarmConfig: () => undefined,
		};

		const appContext = makeAppContext(db, siteId);
		result = await initServer({
			...makeDeps(appContext, agentLoopFactory, makeRelayProcessor()),
			modelRouter,
		});

		// Insert the row first (the handler enqueues by id, does not create it).
		const now = new Date().toISOString();
		const userMsgId = randomUUID();
		insertRow(
			db,
			"messages",
			{
				id: userMsgId,
				thread_id: threadId,
				role: "user",
				content: "created-event turn",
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

		appContext.eventBus.emit("message:created", {
			message: { id: userMsgId, role: "user" },
			thread_id: threadId,
			trace_context: undefined,
		});
		for (let i = 0; i < 40 && !loopRan; i++) {
			await new Promise((r) => setTimeout(r, 25));
		}
		await new Promise((r) => setTimeout(r, 50));

		expect(loopRan).toBe(true);
		const pending = db
			.query(
				"SELECT COUNT(*) AS c FROM durable_work WHERE kind = 'dispatch_message' AND json_extract(payload, '$.thread_id') = ? AND claim_state = 'pending'",
			)
			.get(threadId) as { c: number };
		expect(pending.c).toBe(0);
	});
});

describe("initServer — a notification that could not be written (#960)", () => {
	let tmpDir: string;
	let db: Database;
	let siteId: string;
	let result: any;

	beforeEach(() => {
		tmpDir = mkdtempSync(join(tmpdir(), "server-unwritten-"));
		db = createDatabase(join(tmpDir, "t.db"));
		applySchema(db);
		siteId = randomUUID();
	});

	afterEach(async () => {
		result?.handleMessageTracker?.stopWatchdog?.();
		result?.stopScanIntervals?.();
		result?.stopLeaderElections?.();
		await result?.webServer?.stop?.();
		await result?.syncServer?.stop?.();
		result = undefined;
		db.close();
		cleanupTmpDir(tmpDir);
	});

	for (const path of ["handleThread", "background aux"] as const) {
		for (const fault of ["none", "loop throws", "boundary read throws"] as const) {
			it(`${path} retries it once at the next turn (later fault: ${fault})`, async () => {
				const threadId = randomUUID();
				if (path === "background aux") {
					const parentThreadId = randomUUID();
					const agentId = randomUUID();
					seedThread(db, siteId, parentThreadId, "web", "operator");
					seedThread(db, siteId, threadId, "web", "operator", agentId);
					seedAgent(db, siteId, agentId);
					seedBackgroundAux(db, siteId, {
						parentThreadId,
						auxThreadId: threadId,
						callId: "call-1",
						agentId,
					});
				} else {
					seedThread(db, siteId, threadId, "web", "operator");
				}
				const note = (content: string) => ({ type: "proactive", content });
				for (const content of ["A", "B"]) enqueueNotification(db, threadId, note(content));
				db.run(
					"CREATE TRIGGER no_b BEFORE INSERT ON messages WHEN NEW.role = 'developer' AND NEW.content LIKE '%B' BEGIN SELECT RAISE(ABORT, 'disk full'); END",
				);

				const rows = () =>
					(
						db
							.query(
								"SELECT content FROM messages WHERE thread_id = ? AND role = 'developer' ORDER BY created_at",
							)
							.all(threadId) as Array<{ content: string }>
					).map((row) => row.content);
				const states = () =>
					(
						db
							.query(
								"SELECT claim_state FROM durable_work WHERE json_extract(payload, '$.thread_id') = ? AND json_extract(payload, '$.event_type') = 'notification' ORDER BY created_at, rowid",
							)
							.all(threadId) as Array<{ claim_state: string }>
					).map((row) => row.claim_state);

				let runs = 0;
				const run = async () => {
					runs++;
					if (runs === 1 && fault === "loop throws") throw new Error("loop failed");
					return { summary: "done", messagesCreated: 1, toolCallsMade: 0, yielded: false };
				};
				const agentLoopFactory: any = (config: { threadId: string }) => ({
					run: async () =>
						config.threadId === threadId ? run() : { messagesCreated: 0, toolCallsMade: 0 },
				});
				agentLoopFactory.createAuxLoopRunner = () => run;

				const appContext = makeAppContext(db, siteId);
				let armed = false;
				let faults = 0;
				if (fault === "boundary read throws") {
					appContext.logger.error = ((message: string) => {
						if (message.startsWith("[notify] Failed to inject")) armed = true;
					}) as typeof appContext.logger.error;
					const query = db.query.bind(db);
					db.query = ((sql: string) => {
						if (armed && sql.startsWith('select * from "messages" where "id" =')) {
							armed = false;
							faults++;
							throw new Error("disk I/O error");
						}
						return query(sql);
					}) as typeof db.query;
				}
				const settle = async (count: number) => {
					for (
						let i = 0;
						i < 200 &&
						(states().filter((s) => s === "consumed").length < count ||
							result.threadExecutor.isActive(threadId));
						i++
					)
						await new Promise((resolve) => setTimeout(resolve, 10));
				};
				// Boot recovery dispatches the pending rows.
				result = await initServer(makeDeps(appContext, agentLoopFactory, makeRelayProcessor()));
				await settle(1);
				await new Promise((resolve) => setTimeout(resolve, 30));
				expect(states()).toEqual(["consumed", "processing"]);
				expect(faults).toBe(fault === "boundary read throws" ? 1 : 0);
				expect(runs).toBe(1);
				// The kept claim is not unfinished work, so the turn's span is closed.
				expect(result.handleMessageTracker.listOpenTurns()).not.toContain(threadId);

				db.run("DROP TRIGGER no_b");
				enqueueNotification(db, threadId, note("C"));
				appContext.eventBus.emit("notify:enqueued", { thread_id: threadId });
				await settle(3);
				expect(states()).toEqual(["consumed", "consumed", "consumed"]);
				expect(rows()).toEqual(["A", "B", "C"].map((c) => formatNotification(note(c))));
				expect(runs).toBe(2);
			});
		}
	}

	it("does not repeat a finished background errand for a notification it still cannot write", async () => {
		const [parentThreadId, auxThreadId, agentId] = [randomUUID(), randomUUID(), randomUUID()];
		seedThread(db, siteId, parentThreadId, "web", "operator");
		seedThread(db, siteId, auxThreadId, "web", "operator", agentId);
		seedAgent(db, siteId, agentId);
		seedBackgroundAux(db, siteId, { parentThreadId, auxThreadId, callId: "call-1", agentId });
		let runs = 0;
		const agentLoopFactory: any = () => ({
			run: async () => ({ messagesCreated: 0, toolCallsMade: 0 }),
		});
		agentLoopFactory.createAuxLoopRunner = () => async () => {
			runs++;
			return { summary: "done" };
		};
		const appContext = makeAppContext(db, siteId);
		result = await initServer(makeDeps(appContext, agentLoopFactory, makeRelayProcessor()));
		const idle = async () => {
			for (
				let i = 0;
				i < 200 && (hasPending(db, auxThreadId) || result.threadExecutor.isActive(auxThreadId));
				i++
			)
				await new Promise((resolve) => setTimeout(resolve, 10));
		};
		await idle();
		expect(runs).toBe(1);

		db.run(
			"CREATE TRIGGER no_developer BEFORE INSERT ON messages WHEN NEW.role = 'developer' BEGIN SELECT RAISE(ABORT, 'disk full'); END",
		);
		enqueueNotification(db, auxThreadId, { type: "proactive", content: "one more thing" });
		appContext.eventBus.emit("notify:enqueued", { thread_id: auxThreadId });
		await idle();
		expect(runs).toBe(1);
	});

	describe("a turn with nothing to read (#962)", () => {
		const note = { type: "proactive", content: "steer" };
		let threadId: string;
		let configs: Array<{ noTools?: boolean }>;
		let titleCalls: number;
		let appContext: AppContextLike;

		const refuse = (when: string) =>
			db.run(
				`CREATE TRIGGER refuse BEFORE INSERT ON messages WHEN NEW.role = 'developer' AND ${when} BEGIN SELECT RAISE(ABORT, 'disk full'); END`,
			);
		const states = () =>
			(
				db
					.query(
						"SELECT claim_state FROM durable_work WHERE json_extract(payload, '$.event_type') = 'notification' ORDER BY created_at, rowid",
					)
					.all() as Array<{ claim_state: string }>
			).map((row) => row.claim_state);
		const delivered = () =>
			(
				db
					.query("SELECT content FROM messages WHERE thread_id = ? AND role = 'developer'")
					.all(threadId) as Array<{ content: string }>
			).map((row) => row.content);
		const wake = async () => {
			appContext.eventBus.emit("notify:enqueued", { thread_id: threadId });
			for (
				let i = 0;
				i < 200 && (hasPending(db, threadId) || result.threadExecutor.isActive(threadId));
				i++
			)
				await new Promise((resolve) => setTimeout(resolve, 10));
			await new Promise((resolve) => setTimeout(resolve, 30));
		};

		beforeEach(async () => {
			threadId = randomUUID();
			configs = [];
			titleCalls = 0;
			seedThread(db, siteId, threadId, "web", "operator");
			appContext = makeAppContext(db, siteId);
			const factory = (config: { noTools?: boolean }) => ({
				run: async () => {
					configs.push(config);
					return { messagesCreated: 1, toolCallsMade: 0 };
				},
			});
			result = await initServer({
				...makeDeps(appContext, factory, makeRelayProcessor()),
				modelRouter: {
					...makeModelRouter(),
					listBackends: () => [{ id: "fake" }],
					getDefault: () => ({
						chat: async function* () {
							titleCalls++;
							yield { type: "text", content: "A title" };
						},
					}),
				},
			});
		});

		it("makes no title call, and the next real turn still generates the title (#966)", async () => {
			insertMessage(
				db,
				{ threadId, role: "user", content: "how do webhooks work", hostOrigin: "test-host" },
				siteId,
			);
			const title = () =>
				(
					db.query("SELECT title FROM threads WHERE id = ?").get(threadId) as {
						title: string | null;
					}
				).title;
			refuse("1");
			enqueueNotification(db, threadId, note);
			await wake();
			// A wake that finds nothing to claim is no turn either.
			await wake();
			expect(configs).toHaveLength(0);
			expect({ titleCalls, title: title() }).toEqual({ titleCalls: 0, title: null });

			enqueueMessage(db, randomUUID(), threadId);
			await wake();
			expect(configs).toHaveLength(1);
			expect({ titleCalls, title: title() }).toEqual({ titleCalls: 1, title: "A title" });
		});

		it("is skipped, and the notification is retried at the next turn", async () => {
			refuse("1");
			enqueueNotification(db, threadId, note);
			await wake();
			expect(configs).toHaveLength(0);
			expect(states()).toEqual(["processing"]);
			expect(result.handleMessageTracker.listOpenTurns()).not.toContain(threadId);

			db.run("DROP TRIGGER refuse");
			enqueueMessage(db, randomUUID(), threadId);
			await wake();
			expect(configs).toHaveLength(1);
			expect(delivered()).toEqual([formatNotification(note)]);
			expect(states()).toEqual(["consumed"]);
		});

		for (const [name, enqueue] of [
			["user message", () => enqueueMessage(db, randomUUID(), threadId)],
			["tool result", () => enqueueToolResult(db, threadId, "call-1")],
			[
				"stored notification",
				() => enqueueNotification(db, threadId, { type: "proactive", content: "other" }),
			],
		] as Array<[string, () => unknown]>) {
			it(`still runs for a ${name} claimed with the unwritten notification`, async () => {
				refuse("NEW.content LIKE '%steer'");
				enqueueNotification(db, threadId, note);
				enqueue();
				await wake();
				expect(configs).toHaveLength(1);
				expect(configs[0]?.noTools).toBe(false);
				expect(states()[0]).toBe("processing");
			});
		}

		it("does not run for a cache-warm poke it could not write, and drops the poke", async () => {
			refuse("1");
			enqueueNotification(db, threadId, { type: "cache_warm_poke" });
			await wake();
			expect(configs).toHaveLength(0);
			expect(states()).toEqual(["consumed"]);
		});

		for (const when of ["before", "with"] as const) {
			it(`gives a poke no tools when an unwritten notification was claimed ${when} it`, async () => {
				refuse("NEW.content LIKE '%steer'");
				enqueueNotification(db, threadId, note);
				if (when === "before") await wake();
				const earlier = configs.length;
				enqueueNotification(db, threadId, { type: "cache_warm_poke" });
				await wake();
				expect(configs.slice(earlier).map((config) => config.noTools)).toEqual([true]);
				expect(states()).toEqual(["processing", "consumed"]);
			});
		}
	});

	for (const finished of [false, true]) {
		it(`retries a ${finished ? "finished" : "new"} background errand's check after a read error (#962)`, async () => {
			const [parentThreadId, auxThreadId, agentId] = [randomUUID(), randomUUID(), randomUUID()];
			seedThread(db, siteId, parentThreadId, "web", "operator");
			seedThread(db, siteId, auxThreadId, "web", "operator", agentId);
			seedAgent(db, siteId, agentId);
			seedBackgroundAux(db, siteId, { parentThreadId, auxThreadId, callId: "call-1", agentId });
			if (finished)
				resolveDeferredToolResult(db, parentThreadId, "call-1", "done earlier", false, siteId);

			let runs = 0;
			const agentLoopFactory: any = () => ({
				run: async () => ({ messagesCreated: 0, toolCallsMade: 0 }),
			});
			agentLoopFactory.createAuxLoopRunner = () => async () => {
				runs++;
				return { summary: "done now" };
			};
			let faults = 0;
			const query = db.query.bind(db);
			db.query = ((sql: string) => {
				// The first read of the parent's placeholder is the hasReported() check.
				if (faults === 0 && sql.includes("$.aux_thread") && sql.startsWith("select")) {
					faults++;
					throw new Error("disk I/O error");
				}
				return query(sql);
			}) as typeof db.query;
			const appContext = makeAppContext(db, siteId);
			result = await initServer(makeDeps(appContext, agentLoopFactory, makeRelayProcessor()));
			for (
				let i = 0;
				i < 200 &&
				(faults === 0 ||
					hasPending(db, auxThreadId) ||
					result.threadExecutor.isActive(auxThreadId));
				i++
			)
				await new Promise((resolve) => setTimeout(resolve, 10));
			await new Promise((resolve) => setTimeout(resolve, 30));

			expect(faults).toBe(1);
			expect(runs).toBe(finished ? 0 : 1);
			const reports = db
				.query("SELECT content FROM messages WHERE thread_id = ? AND role = 'tool_result'")
				.all(parentThreadId);
			expect(reports).toEqual([{ content: finished ? "done earlier" : "done now" }]);
		});
	}
});

// ---------------------------------------------------------------------------
// Client-tool expiry scan (the EXPIRY_SCAN_INTERVAL_MS body)
// ---------------------------------------------------------------------------

describe("initServer — client-tool expiry scan", () => {
	let tmpDir: string;
	let db: Database;
	let siteId: string;
	let result: any;

	beforeEach(() => {
		tmpDir = mkdtempSync(join(tmpdir(), "server-expiry-"));
		db = createDatabase(join(tmpDir, "t.db"));
		applySchema(db);
		siteId = randomUUID();
	});

	afterEach(async () => {
		result?.handleMessageTracker?.stopWatchdog?.();
		result?.stopScanIntervals?.();
		result?.stopLeaderElections?.();
		await result?.webServer?.stop?.();
		await result?.syncServer?.stop?.();
		result = undefined;
		db.close();
		cleanupTmpDir(tmpDir);
	});

	/**
	 * Seed a client_tool_call dispatch entry whose created_at is well past the
	 * 5-minute TTL, with no live client session, then drive the expiry scan on a
	 * short injected interval. The scan must flip the entry to 'expired' and
	 * inject a `developer`-role interruption notice into the thread.
	 */
	it("expires a stale client tool call and injects a developer interruption notice", async () => {
		const threadId = randomUUID();
		seedThread(db, siteId, threadId, "web", "operator");

		// A client tool call created 10 minutes ago (TTL is 5m) with no live
		// session, so it is eligible for expiry.
		const staleAt = new Date(Date.now() - 10 * 60 * 1000).toISOString();
		db.prepare(
			`INSERT INTO durable_work (id, target_site_id, kind, payload, idempotency_key, claim_state, attempt_count, created_at)
			 VALUES (?1, 'local', 'dispatch_message', json_object('message_id', ?1, 'thread_id', ?2, 'event_type', 'client_tool_call', 'event_payload', ?3, 'connection_id', ?4), 'client-tool-call:' || ?1, 'pending', 0, COALESCE(?5, ?6))`,
		).run(
			randomUUID(),
			threadId,
			JSON.stringify({ call_id: "c1", tool_name: "read", arguments: {} }),
			"dead-connection",
			staleAt,
			staleAt,
		);

		const agentLoopFactory: any = () => ({
			run: async () => ({ messagesCreated: 0, toolCallsMade: 0, yielded: false }),
		});
		agentLoopFactory.createAuxLoopRunner = () => undefined;

		const appContext = makeAppContext(db, siteId);
		result = await initServer({
			...makeDeps(appContext, agentLoopFactory, makeRelayProcessor()),
			scanIntervals: { expiryScanIntervalMs: 20 },
		});

		// Wait for the scan to fire at least once and flip the entry.
		let expiredRow: { status: string } | null = null;
		for (let i = 0; i < 60; i++) {
			await new Promise((r) => setTimeout(r, 25));
			expiredRow = db
				.query(
					"SELECT CASE WHEN claim_state = 'consumed' THEN CASE WHEN last_error = 'client_tool_call expired' THEN 'expired' ELSE 'acknowledged' END ELSE claim_state END AS status FROM durable_work WHERE kind = 'dispatch_message' AND json_extract(payload, '$.thread_id') = ? AND json_extract(payload, '$.event_type') = 'client_tool_call'",
				)
				.get(threadId) as { status: string } | null;
			if (expiredRow?.status === "expired") break;
		}
		expect(expiredRow?.status).toBe("expired");

		// A developer-role interruption notice landed on the thread.
		const notice = db
			.query(
				"SELECT content FROM messages WHERE thread_id = ? AND role = 'developer' ORDER BY created_at DESC LIMIT 1",
			)
			.get(threadId) as { content: string } | null;
		expect(notice?.content).toContain("Client tool call expired");
	});

	/**
	 * A client tool call whose thread still has a LIVE session must NOT be
	 * reaped — the TTL clock excludes live-session threads. We register a live
	 * client session for the thread and assert the stale entry survives.
	 */
	it("does not expire a stale call whose thread still has a live client session", async () => {
		const threadId = randomUUID();
		seedThread(db, siteId, threadId, "web", "operator");

		// getClientSessions derives `live` from the JOINed hosts row
		// (h.modified_at ?? h.online_at within CLIENT_SESSION_HOST_STALE_MS = 5m).
		// Bind the session to a REMOTE peer site: the web server's startup
		// reapStaleClientSessions only reaps rows whose site_id is THIS host and
		// whose connection is not in the live WS set ("Remote-host sessions are
		// never touched"). A local session with no real WS connection would be
		// swept at boot, so model a live session held by a peer host instead.
		const now = new Date().toISOString();
		const peerSiteId = randomUUID();
		insertRow(
			db,
			"hosts",
			{
				site_id: peerSiteId,
				host_name: "peer-host",
				work_spool_capable: 0,
				online_at: now,
				modified_at: now,
				deleted: 0,
			},
			peerSiteId,
		);
		insertRow(
			db,
			"client_sessions",
			{
				id: randomUUID(),
				connection_id: "live-conn",
				thread_id: threadId,
				site_id: peerSiteId,
				created_at: now,
				modified_at: now,
				deleted: 0,
			},
			peerSiteId,
		);

		const staleAt = new Date(Date.now() - 10 * 60 * 1000).toISOString();
		db.prepare(
			`INSERT INTO durable_work (id, target_site_id, kind, payload, idempotency_key, claim_state, attempt_count, created_at)
			 VALUES (?1, 'local', 'dispatch_message', json_object('message_id', ?1, 'thread_id', ?2, 'event_type', 'client_tool_call', 'event_payload', ?3, 'connection_id', ?4), 'client-tool-call:' || ?1, 'pending', 0, COALESCE(?5, ?6))`,
		).run(
			randomUUID(),
			threadId,
			JSON.stringify({ call_id: "c2", tool_name: "read", arguments: {} }),
			"live-conn",
			staleAt,
			staleAt,
		);

		const agentLoopFactory: any = () => ({
			run: async () => ({ messagesCreated: 0, toolCallsMade: 0, yielded: false }),
		});
		agentLoopFactory.createAuxLoopRunner = () => undefined;

		const appContext = makeAppContext(db, siteId);
		result = await initServer({
			...makeDeps(appContext, agentLoopFactory, makeRelayProcessor()),
			scanIntervals: { expiryScanIntervalMs: 20 },
		});

		// Give the scan several chances to run.

		// Give the scan several chances to run.
		await new Promise((r) => setTimeout(r, 200));

		const row = db
			.query(
				"SELECT CASE WHEN claim_state = 'consumed' THEN CASE WHEN last_error = 'client_tool_call expired' THEN 'expired' ELSE 'acknowledged' END ELSE claim_state END AS status FROM durable_work WHERE kind = 'dispatch_message' AND json_extract(payload, '$.thread_id') = ? AND json_extract(payload, '$.event_type') = 'client_tool_call'",
			)
			.get(threadId) as { status: string } | null;
		// Still pending: the live session shielded it from the TTL reap.
		expect(row?.status).toBe("pending");
	});

	/**
	 * #295: an aux thread's call relayed here from another host waits under its
	 * parent's live session, and the relay wait owns its expiry at the call's
	 * own timeout. The aux thread has no session of its own and no aux loop runs
	 * on this host, so only the children-of-live-session exclusion keeps the
	 * 5-minute TTL sweep from reaping it.
	 */
	it("does not expire a stale call on a child thread of a live-session parent", async () => {
		const now = new Date().toISOString();
		const parentThreadId = randomUUID();
		seedThread(db, siteId, parentThreadId, "boundless", "operator");
		const childThreadId = randomUUID();
		insertRow(
			db,
			"threads",
			{
				id: childThreadId,
				user_id: "operator",
				interface: "web",
				host_origin: "test-host",
				title: null,
				summary: null,
				created_at: now,
				last_message_at: now,
				modified_at: now,
				deleted: 0,
				parent_thread_id: parentThreadId,
			},
			siteId,
		);
		const peerSiteId = randomUUID();
		insertRow(
			db,
			"hosts",
			{
				site_id: peerSiteId,
				host_name: "peer-host",
				work_spool_capable: 0,
				online_at: now,
				modified_at: now,
				deleted: 0,
			},
			peerSiteId,
		);
		insertRow(
			db,
			"client_sessions",
			{
				id: randomUUID(),
				connection_id: "live-conn",
				thread_id: parentThreadId,
				site_id: peerSiteId,
				created_at: now,
				modified_at: now,
				deleted: 0,
			},
			peerSiteId,
		);

		const staleAt = new Date(Date.now() - 10 * 60 * 1000).toISOString();
		db.prepare(
			`INSERT INTO durable_work (id, target_site_id, kind, payload, idempotency_key, claim_state, attempt_count, created_at)
			 VALUES (?1, 'local', 'dispatch_message', json_object('message_id', ?1, 'thread_id', ?2, 'event_type', 'client_tool_call', 'event_payload', ?3, 'connection_id', ?4), 'client-tool-call:' || ?1, 'pending', 0, COALESCE(?5, ?6))`,
		).run(
			randomUUID(),
			childThreadId,
			JSON.stringify({ call_id: "c-child", tool_name: "boundless_bash", arguments: {} }),
			"live-conn",
			staleAt,
			staleAt,
		);

		const agentLoopFactory: any = () => ({
			run: async () => ({ messagesCreated: 0, toolCallsMade: 0, yielded: false }),
		});
		agentLoopFactory.createAuxLoopRunner = () => undefined;

		const appContext = makeAppContext(db, siteId);
		result = await initServer({
			...makeDeps(appContext, agentLoopFactory, makeRelayProcessor()),
			scanIntervals: { expiryScanIntervalMs: 20 },
		});

		await new Promise((r) => setTimeout(r, 200));
		const row = db
			.query(
				"SELECT CASE WHEN claim_state = 'consumed' THEN CASE WHEN last_error = 'client_tool_call expired' THEN 'expired' ELSE 'acknowledged' END ELSE claim_state END AS status FROM durable_work WHERE kind = 'dispatch_message' AND json_extract(payload, '$.thread_id') = ? AND json_extract(payload, '$.event_type') = 'client_tool_call'",
			)
			.get(childThreadId) as { status: string } | null;
		expect(row?.status).toBe("pending");
	});

	/**
	 * #278: a running aux loop owns its client-tool wait, sized from the call's
	 * own timeout. Its thread has no client session, so only the running-aux
	 * exclusion keeps the 5-minute TTL sweep from reaping a call the aux is
	 * still waiting on. Releasing the aux re-arms the sweep, which proves the
	 * scan was firing the whole time.
	 */
	it("does not expire a running aux loop's call older than the TTL", async () => {
		const threadId = randomUUID();
		seedThread(db, siteId, threadId, "web", "operator");

		const staleAt = new Date(Date.now() - 10 * 60 * 1000).toISOString();
		db.prepare(
			`INSERT INTO durable_work (id, target_site_id, kind, payload, idempotency_key, claim_state, attempt_count, created_at)
			 VALUES (?1, 'local', 'dispatch_message', json_object('message_id', ?1, 'thread_id', ?2, 'event_type', 'client_tool_call', 'event_payload', ?3, 'connection_id', ?4), 'client-tool-call:' || ?1, 'pending', 0, COALESCE(?5, ?6))`,
		).run(
			randomUUID(),
			threadId,
			JSON.stringify({ call_id: "c-aux", tool_name: "boundless_bash", arguments: {} }),
			"some-connection",
			staleAt,
			staleAt,
		);

		const release = registerRunningAuxLoop(threadId);
		try {
			const agentLoopFactory: any = () => ({
				run: async () => ({ messagesCreated: 0, toolCallsMade: 0, yielded: false }),
			});
			agentLoopFactory.createAuxLoopRunner = () => undefined;

			const appContext = makeAppContext(db, siteId);
			result = await initServer({
				...makeDeps(appContext, agentLoopFactory, makeRelayProcessor()),
				scanIntervals: { expiryScanIntervalMs: 20 },
			});

			await new Promise((r) => setTimeout(r, 200));
			const spared = db
				.query(
					"SELECT CASE WHEN claim_state = 'consumed' THEN CASE WHEN last_error = 'client_tool_call expired' THEN 'expired' ELSE 'acknowledged' END ELSE claim_state END AS status FROM durable_work WHERE kind = 'dispatch_message' AND json_extract(payload, '$.thread_id') = ? AND json_extract(payload, '$.event_type') = 'client_tool_call'",
				)
				.get(threadId) as { status: string } | null;
			expect(spared?.status).toBe("pending");
		} finally {
			release();
		}

		let row: { status: string } | null = null;
		for (let i = 0; i < 60; i++) {
			await new Promise((r) => setTimeout(r, 25));
			row = db
				.query(
					"SELECT CASE WHEN claim_state = 'consumed' THEN CASE WHEN last_error = 'client_tool_call expired' THEN 'expired' ELSE 'acknowledged' END ELSE claim_state END AS status FROM durable_work WHERE kind = 'dispatch_message' AND json_extract(payload, '$.thread_id') = ? AND json_extract(payload, '$.event_type') = 'client_tool_call'",
				)
				.get(threadId) as { status: string } | null;
			if (row?.status === "expired") break;
		}
		expect(row?.status).toBe("expired");
	});

	/**
	 * A call an in-process awaiter is timing (a background tool run, a yard call)
	 * has no session and no running aux loop once its thread's loop ends its
	 * turn; only the awaited-entry exemption keeps the scan off it. A second
	 * stale call on the same thread proves the scan was firing.
	 */
	it("does not expire a call an in-process awaiter is still timing", async () => {
		const threadId = randomUUID();
		seedThread(db, siteId, threadId, "web", "operator");
		const staleAt = new Date(Date.now() - 10 * 60 * 1000).toISOString();
		const abandonedId = randomUUID();
		db.prepare(
			`INSERT INTO durable_work (id, target_site_id, kind, payload, idempotency_key, claim_state, attempt_count, created_at)
			 VALUES (?1, 'local', 'dispatch_message', json_object('message_id', ?1, 'thread_id', ?2, 'event_type', 'client_tool_call', 'event_payload', ?3, 'connection_id', ?4), 'client-tool-call:' || ?1, 'pending', 0, ?5)`,
		).run(
			abandonedId,
			threadId,
			JSON.stringify({ call_id: "c-abandoned", tool_name: "read", arguments: {} }),
			"dead-connection",
			staleAt,
		);

		const agentLoopFactory: any = () => ({
			run: async () => ({ messagesCreated: 0, toolCallsMade: 0, yielded: false }),
		});
		agentLoopFactory.createAuxLoopRunner = () => undefined;
		const appContext = makeAppContext(db, siteId);
		result = await initServer({
			...makeDeps(appContext, agentLoopFactory, makeRelayProcessor()),
			scanIntervals: { expiryScanIntervalMs: 20 },
		});

		const status = (id: string) =>
			(
				db
					.query(
						"SELECT CASE WHEN claim_state = 'consumed' THEN CASE WHEN last_error = 'client_tool_call expired' THEN 'expired' ELSE 'acknowledged' END ELSE claim_state END AS status FROM durable_work WHERE id = ?",
					)
					.get(id) as { status: string } | null
			)?.status;
		let awaitedId = "";
		let statusWhileAwaited: string | undefined;
		appContext.eventBus.on("client_tool_call:created", (event) => {
			awaitedId = event.entryId;
			// Backdate past the TTL, then let the scan run several times.
			db.prepare("UPDATE durable_work SET created_at = ? WHERE id = ?").run(staleAt, event.entryId);
			setTimeout(() => {
				statusWhileAwaited = status(event.entryId);
			}, 250);
		});
		const answer = await dispatchAwaitableClientTool({
			db,
			eventBus: appContext.eventBus,
			siteId,
			threadId,
			toolName: "read",
			args: {},
			connectionId: "awaited-conn",
			timeoutMs: 400,
		});
		expect(answer).toBeNull();
		expect(awaitedId).not.toBe("");
		expect(statusWhileAwaited).toBe("pending");
		expect(status(abandonedId)).toBe("expired");
	});
});

// ---------------------------------------------------------------------------
// Cache-warming warm-poke driver (the warmingEnabled interval body)
// ---------------------------------------------------------------------------

describe("initServer — warm-poke driver", () => {
	let tmpDir: string;
	let db: Database;
	let siteId: string;
	let result: any;

	beforeEach(() => {
		tmpDir = mkdtempSync(join(tmpdir(), "server-warmpoke-"));
		db = createDatabase(join(tmpDir, "t.db"));
		applySchema(db);
		// The warm-poke driver reads the `turns` table (predictCacheState +
		// selectWarmPokeTargets). applySchema alone doesn't create it; the metrics
		// schema does.
		applyMetricsSchema(db);
		siteId = randomUUID();
	});

	afterEach(async () => {
		result?.handleMessageTracker?.stopWatchdog?.();
		result?.stopScanIntervals?.();
		result?.stopLeaderElections?.();
		await result?.webServer?.stop?.();
		await result?.syncServer?.stop?.();
		result = undefined;
		db.close();
		cleanupTmpDir(tmpDir);
	});

	/**
	 * With a backend that opts into cache_warming, the warm-poke driver starts.
	 * We seed a recently-active thread whose prompt cache is near expiry so
	 * selectWarmPokeTargets returns it, give the model router a warm config +
	 * TTL so resolvePokePolicy yields a policy, and drive the scan on a short
	 * interval. The driver must enqueue a `cache_warm_poke` notification for the
	 * target thread.
	 */
	it("enqueues a cache_warm_poke notification for a warm-eligible active thread", async () => {
		const threadId = randomUUID();
		seedThread(db, siteId, threadId, "web", "operator");

		// selectWarmPokeTargets needs: (A) a real user message inside the 24h
		// active window to make the thread a candidate; (B) a `turns` row with
		// cache activity whose age puts predictCacheState at "warm" (age < ttl 5m)
		// AND clears the just-in-time gate (age >= ttl - scanInterval, where the
		// selection scanInterval is the overridden 2s driver interval). A turn
		// aged ttl - 3s is ~ttl - 1s at the first 2s scan: inside [ttl - 2s, ttl).
		const recent = new Date(Date.now() - 30 * 1000).toISOString();
		const turnAt = new Date(Date.now() - (5 * 60 * 1000 - 3000)).toISOString();
		insertRow(
			db,
			"messages",
			{
				id: randomUUID(),
				thread_id: threadId,
				role: "user",
				content: "last real user turn",
				model_id: null,
				tool_name: null,
				created_at: recent,
				modified_at: recent,
				host_origin: "test-host",
				deleted: 0,
				exit_code: null,
				metadata: null,
			},
			siteId,
		);
		// A turns row just under 5m old with a cache read so predictCacheState reports warm
		// (cache activity present, age < 5m TTL) and the thread is poke-eligible.
		db.prepare(
			`INSERT INTO turns (id, thread_id, model_id, tokens_in, tokens_out, tokens_cache_read, tokens_cache_write, created_at)
			 VALUES (?, ?, 'fake', 100, 50, 80, 0, ?)`,
		).run(randomUUID(), threadId, turnAt);

		const agentLoopFactory: any = () => ({
			run: async () => ({ messagesCreated: 0, toolCallsMade: 0, yielded: false }),
		});
		agentLoopFactory.createAuxLoopRunner = () => undefined;

		// Router reports a warm config and TTL so resolvePokePolicy returns a
		// non-null policy (enabled + cacheable).
		const modelRouter = {
			getDefaultId: () => "fake",
			getDefault: () => ({ id: "fake" }),
			listBackends: () => [],
			getCacheTtl: () => "5m",
			getCacheWarmConfig: () => ({ enabled: true, maxPokes: 3 }),
		};

		// warmingEnabled is read from config.modelBackends — pass a backend that
		// opts in via the makeAppContext warmingEnabled flag.
		const appContext = makeAppContext(db, siteId, {}, true);
		result = await initServer({
			...makeDeps(appContext, agentLoopFactory, makeRelayProcessor()),
			modelRouter,
			scanIntervals: { warmPokeScanIntervalMs: 2000 },
		});

		// The driver enqueues a `cache_warm_poke` notification and immediately
		// drives handleThread, which consumes (acks + deletes) the transient
		// dispatch notification row and injects a durable developer-role
		// `[cache-warm-poke]` marker message. Assert on that persistent marker —
		// the queue row is gone by the time we poll.
		let pokeCount = 0;
		for (let i = 0; i < 160; i++) {
			await new Promise((r) => setTimeout(r, 25));
			const row = db
				.query(
					"SELECT COUNT(*) AS c FROM messages WHERE thread_id = ? AND role = 'developer' AND deleted = 0 AND content LIKE '[cache-warm-poke]%'",
				)
				.get(threadId) as { c: number };
			pokeCount = row?.c ?? 0;
			if (pokeCount > 0) break;
		}
		expect(pokeCount).toBeGreaterThan(0);
	});

	/**
	 * When no backend opts into cache_warming, the warm-poke driver never starts
	 * — no poke notification is ever enqueued even for an active thread. This is
	 * the `warmingEnabled === false` short-circuit.
	 */
	it("never pokes when no backend opts into cache_warming", async () => {
		const threadId = randomUUID();
		seedThread(db, siteId, threadId, "web", "operator");

		const agentLoopFactory: any = () => ({
			run: async () => ({ messagesCreated: 0, toolCallsMade: 0, yielded: false }),
		});
		agentLoopFactory.createAuxLoopRunner = () => undefined;

		// warmingEnabled flag omitted → no backend opts in.
		const appContext = makeAppContext(db, siteId);
		result = await initServer({
			...makeDeps(appContext, agentLoopFactory, makeRelayProcessor()),
			scanIntervals: { warmPokeScanIntervalMs: 20 },
		});

		await new Promise((r) => setTimeout(r, 150));

		const poke = db
			.query(
				"SELECT COUNT(*) AS c FROM durable_work WHERE kind = 'dispatch_message' AND claim_state IN ('pending', 'processing') AND payload LIKE '%cache_warm_poke%'",
			)
			.get() as { c: number };
		expect(poke.c).toBe(0);
	});

	describe("auxiliary threads (#965)", () => {
		const note = { type: "proactive", content: "one more thing" };
		let auxThreadId: string;
		let parentThreadId: string;
		let auxRuns: number;
		let mainRuns: Array<{ threadId: string; noTools?: boolean }>;
		let blockAux: Promise<void> | undefined;
		let appContext: AppContextLike;

		/** A turn that is warm now and close enough to expiry for the first scan, 2s from boot. */
		const seedWarmTurn = (threadId: string) =>
			db
				.prepare(
					`INSERT INTO turns (id, thread_id, model_id, tokens_in, tokens_out, tokens_cache_read, tokens_cache_write, created_at)
					 VALUES (?, ?, 'fake', 100, 50, 80, 0, ?)`,
				)
				.run(randomUUID(), threadId, new Date(Date.now() - (5 * 60 * 1000 - 3000)).toISOString());
		const seedUserMessage = (threadId: string) => {
			const now = new Date().toISOString();
			insertRow(
				db,
				"messages",
				{
					id: randomUUID(),
					thread_id: threadId,
					role: "user",
					content: "hello",
					created_at: now,
					modified_at: now,
					host_origin: "test-host",
					deleted: 0,
				},
				siteId,
			);
		};
		const developerRows = (threadId: string) =>
			(
				db
					.query("SELECT content FROM messages WHERE thread_id = ? AND role = 'developer'")
					.all(threadId) as Array<{ content: string }>
			).map((row) => row.content);
		const notificationStates = () =>
			(
				db
					.query(
						"SELECT claim_state FROM durable_work WHERE json_extract(payload, '$.thread_id') = ? AND json_extract(payload, '$.event_type') = 'notification' ORDER BY created_at, rowid",
					)
					.all(auxThreadId) as Array<{ claim_state: string }>
			).map((row) => row.claim_state);
		const until = async (done: () => boolean) => {
			for (let i = 0; i < 400 && !done(); i++)
				await new Promise((resolve) => setTimeout(resolve, 10));
			expect(done()).toBe(true);
		};
		const auxIdle = () =>
			until(() => !hasPending(db, auxThreadId) && !result.threadExecutor.isActive(auxThreadId));
		const wakeAux = async () => {
			appContext.eventBus.emit("notify:enqueued", { thread_id: auxThreadId });
			await auxIdle();
		};
		const seedAux = (background: boolean) => {
			const agentId = randomUUID();
			seedThread(db, siteId, parentThreadId, "web", "operator");
			seedThread(db, siteId, auxThreadId, "web", "operator", agentId);
			seedAgent(db, siteId, agentId);
			if (background)
				seedBackgroundAux(db, siteId, { parentThreadId, auxThreadId, callId: "call-1", agentId });
			else seedUserMessage(auxThreadId);
		};
		const boot = async (warming: boolean) => {
			const agentLoopFactory: any = (config: { threadId: string; noTools?: boolean }) => ({
				run: async () => {
					mainRuns.push(config);
					return { messagesCreated: 0, toolCallsMade: 0, yielded: false };
				},
			});
			agentLoopFactory.createAuxLoopRunner = () => async () => {
				auxRuns++;
				await blockAux;
				return { summary: `report ${auxRuns}` };
			};
			appContext = makeAppContext(db, siteId, {}, warming);
			result = await initServer({
				...makeDeps(appContext, agentLoopFactory, makeRelayProcessor()),
				modelRouter: {
					getDefaultId: () => "fake",
					getDefault: () => ({ id: "fake" }),
					listBackends: () => [],
					getCacheTtl: () => "5m",
					getCacheWarmConfig: () => ({ enabled: true, maxPokes: 3 }),
				},
				scanIntervals: { warmPokeScanIntervalMs: 2000 },
			});
		};

		beforeEach(() => {
			auxThreadId = randomUUID();
			parentThreadId = randomUUID();
			auxRuns = 0;
			mainRuns = [];
			blockAux = undefined;
		});

		for (const kind of ["finished background", "running background", "foreground"] as const) {
			it(`the driver pokes a main thread but not a ${kind} aux`, async () => {
				// The main thread is due in the same scan, so its poke proves the scan ran.
				const mainThreadId = randomUUID();
				seedThread(db, siteId, mainThreadId, "web", "operator");
				seedUserMessage(mainThreadId);
				seedAux(kind !== "foreground");
				let release = () => {};
				if (kind === "running background")
					blockAux = new Promise((resolve) => {
						release = resolve;
					});
				for (const id of [mainThreadId, auxThreadId]) seedWarmTurn(id);
				await boot(true);
				if (kind !== "foreground") await until(() => auxRuns === 1);
				if (kind === "finished background") await auxIdle();

				await until(() => mainRuns.some((run) => run.threadId === mainThreadId));
				const pokesQueued = notificationStates().length;
				release();
				if (kind !== "foreground") await auxIdle();

				expect({ auxRuns, pokesQueued, developerRows: developerRows(auxThreadId) }).toEqual({
					auxRuns: kind === "foreground" ? 0 : 1,
					pokesQueued: 0,
					developerRows: [],
				});
				expect(mainRuns.filter((run) => run.threadId === auxThreadId)).toEqual([]);
				expect(
					mainRuns.filter((run) => run.threadId === mainThreadId).map((run) => run.noTools),
				).toEqual([true]);
			});
		}

		// Pokes an older version queued before the upgrade.
		it("a queued poke does not rerun a finished background errand", async () => {
			seedAux(true);
			await boot(false);
			await auxIdle();
			enqueueNotification(db, auxThreadId, { type: "cache_warm_poke" });
			await wakeAux();
			expect(auxRuns).toBe(1);
			expect(notificationStates()).toEqual(["consumed"]);
			expect(developerRows(auxThreadId)).toEqual([]);
		});

		it("a queued poke does not start an errand another host is running", async () => {
			seedAux(true);
			// The seed replicates to every host, but only the errand's own host has its dispatch.
			db.run("DELETE FROM durable_work");
			await boot(false);
			enqueueNotification(db, auxThreadId, { type: "cache_warm_poke" });
			await wakeAux();
			expect(auxRuns).toBe(0);
			expect(notificationStates()).toEqual(["consumed"]);
			expect(findBackgroundPlaceholderDeliveryState(db, parentThreadId, "call-1")?.delivered).toBe(
				false,
			);
		});

		it("a poke claimed with the seed or a real notification is dropped, and the rest still runs", async () => {
			seedAux(true);
			enqueueNotification(db, auxThreadId, { type: "cache_warm_poke" });
			await boot(false);
			await auxIdle();
			expect(auxRuns).toBe(1);
			expect(developerRows(auxThreadId)).toEqual([]);

			enqueueNotification(db, auxThreadId, { type: "cache_warm_poke" });
			enqueueNotification(db, auxThreadId, note);
			await wakeAux();
			expect(auxRuns).toBe(2);
			expect(developerRows(auxThreadId)).toEqual([formatNotification(note)]);
			expect(notificationStates()).toEqual(["consumed", "consumed", "consumed"]);
		});
	});
});

// ---------------------------------------------------------------------------
// Exported pure/adapter builders: formatNotification, createRemotePlatformRequest,
// createMcpAppProxyRelay
// ---------------------------------------------------------------------------

describe("formatNotification", () => {
	it("formats a task_complete payload with task name and result", () => {
		const out = formatNotification({
			type: "task_complete",
			task_name: "nightly backup",
			result: "3 files",
		});
		expect(out).toBe('[notification] Task "nightly backup" completed. Result: 3 files');
	});

	it("falls back to success when task_complete carries no result", () => {
		const out = formatNotification({ type: "task_complete", task_name: "x" });
		expect(out).toContain("Result: success");
	});

	it("formats an advisory_created payload with title and detail", () => {
		const out = formatNotification({
			type: "advisory_created",
			title: "disk low",
			detail: "8% free",
		});
		expect(out).toBe("[notification] New advisory: disk low. 8% free");
	});

	it("marks a proactive payload as agent-authored and unverified", () => {
		const out = formatNotification({ type: "proactive", content: "I think X is broken" });
		expect(out).toContain("agent-authored summary, unverified");
		expect(out).toContain("I think X is broken");
	});

	it("marks an introspect payload with its source thread and unverified framing", () => {
		const out = formatNotification({
			type: "introspect",
			source_thread: "thread-7",
			content: "state summary",
		});
		expect(out).toContain("introspect request from thread thread-7");
		expect(out).toContain("agent-authored framing, unverified");
	});

	it("emits the warm-poke marker for a cache_warm_poke payload", () => {
		const out = formatNotification({ type: "cache_warm_poke" });
		expect(out).toContain("automated cache-warming turn");
	});

	it("JSON-stringifies an unknown payload type", () => {
		const out = formatNotification({ type: "mystery", a: 1 });
		expect(out).toContain("[notification]");
		expect(out).toContain('"mystery"');
	});
});

describe("createRemotePlatformRequest", () => {
	let tmpDir: string;
	let db: Database;
	let siteId: string;

	beforeEach(() => {
		tmpDir = mkdtempSync(join(tmpdir(), "server-remotereq-"));
		db = createDatabase(join(tmpDir, "t.db"));
		applySchema(db);
		siteId = randomUUID();
	});

	afterEach(() => {
		db.close();
		cleanupTmpDir(tmpDir);
	});

	/**
	 * With no fresh remote host advertising the requested platform server, the
	 * builder's returned function throws a descriptive error immediately rather
	 * than waiting out a relay timeout. This is the `!targetSiteId` guard.
	 */
	it("throws a descriptive error when no fresh remote host advertises the platform", async () => {
		const fn = createRemotePlatformRequest({
			db,
			siteId,
			eventBus: new TypedEventEmitter(),
			optionalConfig: {},
		} as any);
		await expect(fn("discord", "tools/list", {})).rejects.toThrow(
			/No fresh remote host found for platform server 'discord'/,
		);
	});
});

describe("createMcpAppProxyRelay", () => {
	let tmpDir: string;
	let db: Database;
	let siteId: string;

	beforeEach(() => {
		tmpDir = mkdtempSync(join(tmpdir(), "server-mcpproxy-"));
		db = createDatabase(join(tmpDir, "t.db"));
		applySchema(db);
		siteId = randomUUID();
	});

	afterEach(() => {
		db.close();
		cleanupTmpDir(tmpDir);
	});

	/**
	 * Routing an mcp_app_proxy request to an owner site that does not advertise
	 * work-spool capability is a typed routing error (R-DW14). The builder's
	 * returned function surfaces it as a thrown error. This drives the
	 * routeRelayRequest error branch of the proxy relay.
	 */
	it("throws when the owner site cannot be routed to", async () => {
		const fn = createMcpAppProxyRelay({
			db,
			siteId,
			eventBus: new TypedEventEmitter(),
			optionalConfig: {},
		} as any);
		// Unknown owner site with no work-spool-capable host row → routing error.
		await expect(
			fn(randomUUID(), {
				server_name: "appsrv",
				method: "tools/call",
				headers: {},
				body_base64: "",
			}),
		).rejects.toThrow();
	});
});

describe("createRouteHealthRelay", () => {
	let tmpDir: string;
	let db: Database;
	let siteId: string;

	beforeEach(() => {
		tmpDir = mkdtempSync(join(tmpdir(), "server-routehealth-"));
		db = createDatabase(join(tmpDir, "t.db"));
		applySchema(db);
		siteId = randomUUID();
	});

	afterEach(() => {
		db.close();
		cleanupTmpDir(tmpDir);
	});

	it("throws (caller reports unknown) when the peer cannot be routed to", async () => {
		const fn = createRouteHealthRelay({ db, siteId, optionalConfig: {} } as any);
		await expect(fn(randomUUID(), 200)).rejects.toThrow();
	});

	it("throws when a routable peer does not answer within the bound", async () => {
		const peer = randomUUID();
		const now = new Date().toISOString();
		db.run(
			"INSERT INTO hosts (site_id, host_name, online_at, modified_at, deleted, work_spool_capable) VALUES (?, 'peer', ?, ?, 0, 1)",
			[peer, now, now],
		);
		const fn = createRouteHealthRelay({ db, siteId, optionalConfig: {} } as any);
		const started = Date.now();
		await expect(fn(peer, 150)).rejects.toThrow(/Timeout/);
		expect(Date.now() - started).toBeLessThan(2_000);
		const row = db
			.query("SELECT kind, target_site_id FROM durable_work WHERE kind = 'route_health'")
			.get() as { kind: string; target_site_id: string } | null;
		expect(row?.target_site_id).toBe(peer);
	});

	it("consumes a reply that lands after the foreground wait and hands it to onLateReply", async () => {
		const peer = randomUUID();
		const now = new Date().toISOString();
		db.run(
			"INSERT INTO hosts (site_id, host_name, online_at, modified_at, deleted, work_spool_capable) VALUES (?, 'peer', ?, ?, 0, 1)",
			[peer, now, now],
		);
		const fn = createRouteHealthRelay({ db, siteId, optionalConfig: {} } as any, {
			lateReplyWindowMs: 5_000,
			latePollIntervalMs: 10,
		});
		const late: unknown[] = [];
		await expect(fn(peer, 100, { onLateReply: (s) => late.push(s) })).rejects.toThrow(/Timeout/);
		const req = db
			.query("SELECT id, expires_at, created_at FROM durable_work WHERE kind = 'route_health'")
			.get() as { id: string; expires_at: string; created_at: string };
		// The request stays answerable for the late-reply window, not just the wait.
		expect(Date.parse(req.expires_at) - Date.parse(req.created_at)).toBeGreaterThanOrEqual(4_900);
		const snapshot = {
			routes: [{ route_id: `${peer}:p:m`, status: "healthy", next_trial_in_ms: null }],
		};
		const responseId = `result-${req.id}`;
		insertDurableWork(db, {
			id: responseId,
			target_site_id: siteId,
			kind: "result",
			payload: JSON.stringify({
				stdout: JSON.stringify(snapshot),
				stderr: "",
				exit_code: 0,
				execution_ms: 1,
			}),
			idempotency_key: `response:${req.id}`,
			ref_id: req.id,
			source_site: peer,
			expires_at: new Date(Date.now() + 60_000).toISOString(),
		});
		const deadline = Date.now() + 2_000;
		while (late.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
		expect(late).toEqual([snapshot]);
		const row = db.query("SELECT claim_state FROM durable_work WHERE id = ?").get(responseId) as {
			claim_state: string;
		} | null;
		expect(row?.claim_state).toBe("consumed");
	});
});

// ---------------------------------------------------------------------------
// handleThread — trace-context parsing, boot recovery, and re-trigger
// ---------------------------------------------------------------------------

describe("initServer — handleThread trace/recovery paths", () => {
	let tmpDir: string;
	let db: Database;
	let siteId: string;
	let result: any;

	beforeEach(() => {
		tmpDir = mkdtempSync(join(tmpdir(), "server-tracerec-"));
		db = createDatabase(join(tmpDir, "t.db"));
		applySchema(db);
		siteId = randomUUID();
	});

	afterEach(async () => {
		result?.handleMessageTracker?.stopWatchdog?.();
		result?.stopScanIntervals?.();
		result?.stopLeaderElections?.();
		await result?.webServer?.stop?.();
		await result?.syncServer?.stop?.();
		result = undefined;
		db.close();
		cleanupTmpDir(tmpDir);
	});

	function seedPendingUser(threadId: string, content: string): string {
		const now = new Date().toISOString();
		const userMsgId = randomUUID();
		insertRow(
			db,
			"messages",
			{
				id: userMsgId,
				thread_id: threadId,
				role: "user",
				content,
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
		enqueueMessage(db, userMsgId, threadId);
		return userMsgId;
	}

	function mainLoopFactory(onRun: () => void): any {
		const f: any = () => ({
			run: async () => {
				onRun();
				return { messagesCreated: 1, toolCallsMade: 0, yielded: false, error: undefined };
			},
		});
		f.createAuxLoopRunner = () => undefined;
		return f;
	}

	const localBackendRouter = {
		getDefaultId: () => "fake",
		getDefault: () => ({ id: "fake" }),
		// A non-empty backend list drives the onComplete title-generation branch.
		listBackends: () => [{ id: "fake" }],
		getCacheTtl: () => undefined,
		getCacheWarmConfig: () => undefined,
	};

	/**
	 * message:created carrying a `trace_context` JSON string drives the
	 * extractTraceContext branch (server.ts ~968) rather than the undefined arm.
	 * The loop still runs and the batch is acknowledged; the trace parse is a
	 * side computation that must not break dispatch.
	 */
	it("parses a trace_context carrier on message:created and still runs the loop", async () => {
		const threadId = randomUUID();
		seedThread(db, siteId, threadId, "web", "operator");
		const userMsgId = seedPendingUser(threadId, "traced turn");

		let loopRan = false;
		const appContext = makeAppContext(db, siteId);
		result = await initServer({
			...makeDeps(
				appContext,
				mainLoopFactory(() => {
					loopRan = true;
				}),
				makeRelayProcessor(),
			),
			modelRouter: localBackendRouter,
		});

		// A W3C traceparent, serialized as the JSON carrier handleThread parses.
		const traceContext = JSON.stringify({
			traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01",
		});
		appContext.eventBus.emit("message:created", {
			message: { id: userMsgId, role: "user" },
			thread_id: threadId,
			trace_context: traceContext,
		});
		for (let i = 0; i < 40 && !loopRan; i++) {
			await new Promise((r) => setTimeout(r, 25));
		}
		await new Promise((r) => setTimeout(r, 50));

		expect(loopRan).toBe(true);
		const pending = db
			.query(
				"SELECT COUNT(*) AS c FROM durable_work WHERE kind = 'dispatch_message' AND json_extract(payload, '$.thread_id') = ? AND claim_state = 'pending'",
			)
			.get(threadId) as { c: number };
		expect(pending.c).toBe(0);
	});

	/**
	 * A malformed (non-JSON) trace_context must be swallowed by the inner
	 * try/catch (server.ts ~970-974) and fall through to an empty carrier — the
	 * loop still runs. This drives the catch arm of the trace parse.
	 */
	it("tolerates a malformed trace_context carrier without failing dispatch", async () => {
		const threadId = randomUUID();
		seedThread(db, siteId, threadId, "web", "operator");
		const userMsgId = seedPendingUser(threadId, "bad-trace turn");

		let loopRan = false;
		const appContext = makeAppContext(db, siteId);
		result = await initServer({
			...makeDeps(
				appContext,
				mainLoopFactory(() => {
					loopRan = true;
				}),
				makeRelayProcessor(),
			),
			modelRouter: localBackendRouter,
		});

		appContext.eventBus.emit("message:created", {
			message: { id: userMsgId, role: "user" },
			thread_id: threadId,
			trace_context: "}{ not json",
		});
		for (let i = 0; i < 40 && !loopRan; i++) {
			await new Promise((r) => setTimeout(r, 25));
		}
		await new Promise((r) => setTimeout(r, 50));

		expect(loopRan).toBe(true);
	});

	/**
	 * initServer's boot-recovery block (server.ts ~1294-1305) scans
	 * the local dispatch spool for threads with pending entries and re-dispatches each.
	 * Seeding a pending user message BEFORE initServer runs (no event emitted)
	 * drives that recovery dispatch: the loop runs purely from the boot scan.
	 */
	it("re-dispatches a thread with pending entries at boot (crash recovery)", async () => {
		const threadId = randomUUID();
		seedThread(db, siteId, threadId, "web", "operator");
		seedPendingUser(threadId, "recovered turn");

		let loopRan = false;
		const appContext = makeAppContext(db, siteId);
		// Do NOT emit any event — the only trigger is the boot-recovery scan.
		result = await initServer({
			...makeDeps(
				appContext,
				mainLoopFactory(() => {
					loopRan = true;
				}),
				makeRelayProcessor(),
			),
			modelRouter: localBackendRouter,
		});

		for (let i = 0; i < 40 && !loopRan; i++) {
			await new Promise((r) => setTimeout(r, 25));
		}
		await new Promise((r) => setTimeout(r, 50));

		expect(loopRan).toBe(true);
		const pending = db
			.query(
				"SELECT COUNT(*) AS c FROM durable_work WHERE kind = 'dispatch_message' AND json_extract(payload, '$.thread_id') = ? AND claim_state = 'pending'",
			)
			.get(threadId) as { c: number };
		expect(pending.c).toBe(0);
	});

	/**
	 * A tool_result message for a thread with ANOTHER client tool call still
	 * pending must NOT resume the loop — the barrier (server.ts ~1243-1247)
	 * returns early until the last outstanding call acks. We seed one pending
	 * client_tool_call, then fire a tool_result; the loop must stay unrun.
	 */
	it("defers resume on a tool_result while another client tool call is still pending", async () => {
		const threadId = randomUUID();
		seedThread(db, siteId, threadId, "web", "operator");

		// An outstanding (un-acked) client tool call keeps the barrier closed.
		const now = new Date().toISOString();
		db.prepare(
			`INSERT INTO durable_work (id, target_site_id, kind, payload, idempotency_key, claim_state, attempt_count, created_at)
			 VALUES (?1, 'local', 'dispatch_message', json_object('message_id', ?1, 'thread_id', ?2, 'event_type', 'client_tool_call', 'event_payload', ?3, 'connection_id', ?4), 'client-tool-call:' || ?1, 'pending', 0, COALESCE(?5, ?6))`,
		).run(
			randomUUID(),
			threadId,
			JSON.stringify({ call_id: "still-open", tool_name: "read", arguments: {} }),
			"live-conn",
			now,
			now,
		);

		let loopRan = false;
		const appContext = makeAppContext(db, siteId);
		result = await initServer({
			...makeDeps(
				appContext,
				mainLoopFactory(() => {
					loopRan = true;
				}),
				makeRelayProcessor(),
			),
			modelRouter: localBackendRouter,
		});

		appContext.eventBus.emit("message:created", {
			message: { id: randomUUID(), role: "tool_result" },
			thread_id: threadId,
			trace_context: undefined,
		});
		await new Promise((r) => setTimeout(r, 150));

		// Barrier held: no resume while the sibling call is outstanding.
		expect(loopRan).toBe(false);
		expect(result.threadExecutor.isActive(threadId)).toBe(false);
	});

	/**
	 * With a non-empty backend list AND a getDefault() that returns a real
	 * LLMBackend (an async-generator `chat`), the onComplete hook's
	 * generateThreadTitle path (server.ts ~1184-1200) runs to completion and
	 * writes a title. We assert the title lands — proving the title-gen branch
	 * and its resolving `.then` callback ran, not just the enter-branch guard.
	 */
	it("generates and stores a thread title in the onComplete hook", async () => {
		const threadId = randomUUID();
		seedThread(db, siteId, threadId, "web", "operator");
		seedPendingUser(threadId, "how do I configure a webhook");

		let loopRan = false;
		// A getDefault() backend whose chat() yields a one-chunk title. The
		// onComplete hook calls generateThreadTitle(db, threadId, this backend).
		const titleBackend = {
			id: "fake",
			chat: async function* () {
				yield { type: "text", content: "Configuring a webhook" };
			},
		};
		const router = {
			getDefaultId: () => "fake",
			getDefault: () => titleBackend,
			listBackends: () => [{ id: "fake" }],
			getCacheTtl: () => undefined,
			getCacheWarmConfig: () => undefined,
		};

		const appContext = makeAppContext(db, siteId);
		result = await initServer({
			...makeDeps(
				appContext,
				mainLoopFactory(() => {
					loopRan = true;
				}),
				makeRelayProcessor(),
			),
			modelRouter: router,
		});

		appContext.eventBus.emit("notify:enqueued", { thread_id: threadId });
		for (let i = 0; i < 40 && !loopRan; i++) {
			await new Promise((r) => setTimeout(r, 25));
		}

		// Title generation is fire-and-forget off onComplete; poll for the write.
		let title: string | null = null;
		for (let i = 0; i < 60; i++) {
			await new Promise((r) => setTimeout(r, 25));
			const row = db.query("SELECT title FROM threads WHERE id = ?").get(threadId) as {
				title: string | null;
			} | null;
			if (row?.title) {
				title = row.title;
				break;
			}
		}
		expect(title).toBe("Configuring a webhook");
	});
});

// ---------------------------------------------------------------------------
// Platform leader connect() — connector:handle_synced activation + remote
// tool discovery (the fully-configured platforms branch)
// ---------------------------------------------------------------------------

describe("initServer — platform connector:handle_synced + remote discovery", () => {
	let tmpDir: string;
	let db: Database;
	let siteId: string;
	let result: any;

	beforeEach(() => {
		tmpDir = mkdtempSync(join(tmpdir(), "server-handlesync-"));
		db = createDatabase(join(tmpDir, "t.db"));
		applySchema(db);
		siteId = randomUUID();
		const now = new Date().toISOString();
		insertRow(
			db,
			"hosts",
			{
				site_id: siteId,
				host_name: "test-host",
				online_at: now,
				modified_at: now,
				deleted: 0,
				work_spool_capable: 1,
			},
			siteId,
		);
	});

	afterEach(async () => {
		result?.handleMessageTracker?.stopWatchdog?.();
		result?.stopScanIntervals?.();
		result?.stopLeaderElections?.();
		await result?.webServer?.stop?.();
		await result?.syncServer?.stop?.();
		result = undefined;
		db.close();
		cleanupTmpDir(tmpDir);
	});

	const connectorsConfig = {
		connectors: [
			{
				platform: "discord",
				token: "not-a-real-token",
				allowed_users: [],
				leadership: "auto",
				failover_threshold_ms: 30_000,
			},
		],
	};

	/**
	 * When platforms are configured and this host claims leadership, connect()
	 * registers a `connector:handle_synced` listener (server.ts ~1545) and the
	 * fully-configured branch also wires a SECOND handle_synced listener for
	 * remote-tool re-discovery (server.ts ~1679). Emitting the event after boot
	 * drives both listeners. With an unknown handle_id, getConnectorHandle
	 * returns null and the activation listener is a safe no-op; the discovery
	 * listener fires discoverRemoteTools (no-op without fresh remote platforms).
	 * We assert the registry is live and the emit does not throw/wedge dispatch.
	 */
	it("registers handle_synced listeners on leadership and tolerates an unknown handle", async () => {
		const appContext = makeAppContext(db, siteId, {
			platforms: { ok: true, value: connectorsConfig },
		});
		const agentLoopFactory = { createAuxLoopRunner: () => undefined };
		result = await initServer(makeDeps(appContext, agentLoopFactory, makeRelayProcessor()));

		expect(result.platformMcpRegistry).not.toBeNull();

		// Leadership claimed → connect() ran → listeners registered. Emit the
		// event with a handle id that has no connector_handles row.
		let threw = false;
		try {
			appContext.eventBus.emit("connector:handle_synced", { handle_id: randomUUID() });
			await new Promise((r) => setTimeout(r, 100));
		} catch {
			threw = true;
		}
		expect(threw).toBe(false);

		// Registry still reports its (empty) server-name set — not torn down.
		expect(Array.isArray(result.platformMcpRegistry.getServerNames())).toBe(true);
	});

	/**
	 * The relay processor's setPlatformMcpRegistry is wired in the
	 * fully-configured branch (server.ts ~1618). We assert it was called,
	 * proving the branch past leader-election ran (relay wiring, connector tool
	 * creation, remote-discovery setup all live below it).
	 */
	it("wires the platform MCP registry into the relay processor", async () => {
		const relayProcessor = makeRelayProcessor();
		const appContext = makeAppContext(db, siteId, {
			platforms: { ok: true, value: connectorsConfig },
		});
		const agentLoopFactory = { createAuxLoopRunner: () => undefined };
		result = await initServer(makeDeps(appContext, agentLoopFactory, relayProcessor));

		expect(relayProcessor.calls.setPlatformMcpRegistry).toBeGreaterThan(0);
	});

	it("omits not-ready local backends from /api/models", async () => {
		const appContext = makeAppContext(db, siteId);
		appContext.config.modelBackends.backends.push({
			id: "unready-model",
			provider: "bedrock",
			price_per_m_input: 0,
			price_per_m_output: 0,
			price_per_m_cache_read: 0,
			price_per_m_cache_write: 0,
		});
		const deps = makeDeps(
			appContext,
			{ createAuxLoopRunner: () => undefined },
			makeRelayProcessor(),
		);
		deps.modelRouter.isNotReady = (id: string) => id === "unready-model";
		result = await initServer(deps);

		const res = await fetch(`http://localhost:${result.webServer.port()}/api/status/models`);
		expect(res.status).toBe(200);
		const body = (await res.json()) as { models: Array<{ id: string }> };
		const ids = body.models.map((m) => m.id);
		expect(ids).toContain("fake");
		expect(ids).not.toContain("unready-model");
	});
});

// ---------------------------------------------------------------------------
// #1085 S5f: a background aux run's external turn, through the real server path
// ---------------------------------------------------------------------------

describe("initServer — background aux external turn (#1085 S5f)", () => {
	const ROUTE_ID = "route:antigravity:m";
	let tmpDir: string;
	let db: Database;
	let siteId: string;
	let result: any;
	let stopAnswering: (() => void) | undefined;

	beforeEach(() => {
		tmpDir = mkdtempSync(join(tmpdir(), "server-aux-ext-"));
		db = createDatabase(join(tmpDir, "t.db"));
		applySchema(db);
		applyMetricsSchema(db);
		siteId = randomUUID();
		db.run(
			"INSERT INTO hosts (site_id, host_name, version, modified_at, deleted, work_spool_capable) VALUES ('route', 'route', '0.0.391', ?, 0, 1)",
			[new Date().toISOString()],
		);
	});

	afterEach(async () => {
		stopAnswering?.();
		stopAnswering = undefined;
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

	type Hook = {
		admits(): boolean;
		resume?(): Promise<unknown>;
		run(input: unknown): Promise<{ kind: string; take: string | null; wakeId?: string | null }>;
	};

	function seedErrand() {
		const parentThreadId = randomUUID();
		const auxThreadId = randomUUID();
		const agentId = randomUUID();
		const callId = `call_${randomUUID().slice(0, 8)}`;
		seedThread(db, siteId, parentThreadId, "web", "operator");
		seedThread(db, siteId, auxThreadId, "web", "operator", agentId);
		seedAgent(db, siteId, agentId);
		seedBackgroundAux(db, siteId, { parentThreadId, auxThreadId, callId, agentId });
		const seed = findBackgroundAuxSeed(db, auxThreadId);
		if (!seed) throw new Error("no seed");
		return { parentThreadId, auxThreadId, agentId, callId, seedId: seed.seedMessageId };
	}

	/** The loop's side of the hook: one external attempt on the seeded route host. */
	function runHook(
		hook: Hook,
		auxThreadId: string,
		agentId: string,
		callers: unknown[] = [],
	): ReturnType<Hook["run"]> {
		return hook.run({
			resolution: {},
			routeId: ROUTE_ID,
			routeSiteId: "route",
			redirected: false,
			redirectedFrom: undefined,
			assemble: (caller: Record<string, unknown>) => {
				callers.push(caller);
				const nowMs = Date.now();
				return {
					...caller,
					assembled: assembleContext({
						db,
						threadId: auxThreadId,
						userId: "operator",
						currentModel: "m",
						hostName: "h",
						siteId,
						clock: frozenClock(nowMs),
						withParts: true,
					}),
					threadId: auxThreadId,
					model: "m",
					routeId: ROUTE_ID,
					routeHostSiteId: "route",
					agent: { kind: "aux", id: agentId },
					tools: [{ name: "memory" }],
					nowMs,
					confirmedWatermark: HLC_ZERO,
				};
			},
		});
	}

	const wakes = () =>
		db
			.query("SELECT wake_id, state, outcome_taken_at FROM external_wake_sends ORDER BY rowid")
			.all() as Array<{ wake_id: string; state: string; outcome_taken_at: string | null }>;

	/** The route host: runs each queued wake and answers with a synced final message. */
	function answerEachWake(auxThreadId: string, onWake?: (index: number) => void): void {
		const done = new Set<string>();
		let stopped = false;
		let n = 0;
		void (async () => {
			while (!stopped) {
				for (const w of wakes()) {
					if (done.has(w.wake_id)) continue;
					done.add(w.wake_id);
					onWake?.(n);
					++n;
					const final = insertMessage(
						db,
						{
							threadId: auxThreadId,
							role: "assistant",
							content: `external report ${n}`,
							hostOrigin: "route",
						},
						"route",
					);
					db.run("UPDATE external_wake_sends SET state = 'accepted' WHERE wake_id = ?", [
						w.wake_id,
					]);
					insertDurableWork(db, {
						id: `answer-${w.wake_id}`,
						target_site_id: siteId,
						kind: "result",
						payload: JSON.stringify({
							wake_id: w.wake_id,
							turn_id: `turn-${n}`,
							status: "ok",
							final_message_id: final,
						}),
						idempotency_key: `response:answer-${w.wake_id}`,
						ref_id: w.wake_id,
						source_site: "route",
					});
				}
				await new Promise((r) => setTimeout(r, 5));
			}
		})();
		stopAnswering = () => {
			stopped = true;
		};
	}

	const developerRows = (threadId: string) =>
		(
			db
				.query("SELECT content FROM messages WHERE thread_id = ? AND role = 'developer'")
				.all(threadId) as Array<{ content: string }>
		).map((r) => r.content);

	const parentReport = (parentThreadId: string, callId: string) =>
		db
			.query(
				"SELECT content FROM messages WHERE thread_id = ? AND tool_name = ? AND role = 'tool_result'",
			)
			.get(parentThreadId, callId) as { content: string } | null;

	async function waitUntil(condition: () => boolean, ms = 3_000): Promise<void> {
		const end = Date.now() + ms;
		while (!condition()) {
			if (Date.now() > end) throw new Error("waitUntil timed out");
			await new Promise((r) => setTimeout(r, 10));
		}
	}

	it("with an injected minimum: one wake per delivered notification, the report and its take in one write", async () => {
		const callers: Array<Record<string, unknown>> = [];
		const developerAtAssemble: number[] = [];
		let e!: ReturnType<typeof seedErrand>;
		const agentLoopFactory = {
			createAuxLoopRunner: () => async (params: { externalTurn?: Hook }) => {
				const hook = params.externalTurn;
				if (!hook?.admits()) return { summary: "not admitted" };
				expect(await hook.resume?.()).toBeNull();
				const r = await runHook(hook, e.auxThreadId, e.agentId, {
					push: (c: Record<string, unknown>) => {
						developerAtAssemble.push(developerRows(e.auxThreadId).length);
						return callers.push(c);
					},
				} as never);
				return {
					summary: "external report 2",
					externalTurnEnd: { externalTurn: { kind: r.kind, take: r.take } },
				};
			},
		};
		const appContext = makeAppContext(db, siteId);
		// The forwarder is attached once the web server is up: seed after boot.
		result = await initServer({
			...makeDeps(appContext, agentLoopFactory, makeRelayProcessor()),
			externalWakeMinVersion: "0.0.1",
		});
		e = seedErrand();
		// Effort from the invocation; read scope from the native caller fs (thread user only).
		db.run("UPDATE messages SET metadata = json_set(metadata, '$.effort', 'low') WHERE id = ?", [
			e.seedId,
		]);
		enqueueNotification(db, e.auxThreadId, { type: "proactive", content: "before the wake" });
		answerEachWake(e.auxThreadId, (index) => {
			// Arrives while the first wake runs on the route host.
			if (index === 0) {
				enqueueNotification(db, e.auxThreadId, { type: "proactive", content: "during the turn" });
			}
		});
		appContext.eventBus.emit("notify:enqueued", { thread_id: e.auxThreadId });
		await waitUntil(
			() =>
				findBackgroundPlaceholderDeliveryState(db, e.parentThreadId, e.callId)?.delivered === true,
		);
		expect(parentReport(e.parentThreadId, e.callId)?.content).toBe("external report 2");
		const sent = wakes();
		expect(sent).toHaveLength(2);
		// The first wake's context already held the notification queued before it.
		expect(developerAtAssemble[0]).toBe(1);
		expect(developerRows(e.auxThreadId)).toEqual([
			expect.stringContaining("before the wake"),
			expect.stringContaining("during the turn"),
		]);
		expect(callers[0]).toMatchObject({
			triggers: [{ message_id: e.seedId }],
			thinkingLevel: "low",
			fileReadScope: ["operator"],
			ownerUserId: "operator",
		});
		expect((callers[1]?.triggers as unknown[])?.length).toBe(1);
		// Both outcomes are taken: the first by the second queue, the second with the report.
		for (const w of sent) expect(w.outcome_taken_at).not.toBeNull();
		expect(hasPending(db, e.auxThreadId)).toBe(false);
	});

	it("the real executor timeout neither counts an attempt nor retries an external run; its end is the report", async () => {
		const e = seedErrand();
		let runs = 0;
		const timeouts: string[] = [];
		const agentLoopFactory = {
			createAuxLoopRunner:
				({ abortSignal }: { abortSignal: AbortSignal }) =>
				async (params: { externalTurn?: Hook }) => {
					runs++;
					const hook = params.externalTurn;
					if (!hook) return { summary: "no hook" };
					// The run hands its turn to the hook: a wake is queued and never answered.
					const r = await runHook(hook, e.auxThreadId, e.agentId);
					await new Promise<void>((resolve) => {
						if (abortSignal.aborted) resolve();
						else abortSignal.addEventListener("abort", () => resolve(), { once: true });
					});
					expect(r.kind).not.toBe("redirect");
					return {
						summary: "(no response)",
						error: "External turn timed out; it may have run on the route host",
						externalTurnEnd: { externalTurn: { kind: "timed_out", take: null }, mayHaveRun: true },
					};
				},
		};
		const appContext = makeAppContext(db, siteId);
		appContext.logger.error = (message: string) => {
			if (message.includes("Background auxiliary invocation timed out")) timeouts.push(message);
		};
		result = await initServer({
			...makeDeps(appContext, agentLoopFactory, makeRelayProcessor()),
			backgroundAuxRunTimeoutMs: 25,
			externalWakeMinVersion: "0.0.1",
		});
		await waitUntil(
			() =>
				findBackgroundPlaceholderDeliveryState(db, e.parentThreadId, e.callId)?.delivered === true,
		);
		// Long enough for a retry to have started.
		await new Promise((r) => setTimeout(r, 150));
		expect(runs).toBe(1);
		expect(timeouts).toEqual([]);
		expect(findBackgroundAuxSeed(db, e.auxThreadId)?.timeoutAttempts).toBe(0);
		expect(parentReport(e.parentThreadId, e.callId)?.content).toBe(
			"Auxiliary agent errand failed: External turn timed out; it may have run on the route host",
		);
		expect(hasPending(db, e.auxThreadId)).toBe(false);
	});

	it("a user's cancel reports the cancel once, acknowledges the claim and takes the stopped wake", async () => {
		const e = seedErrand();
		let started!: () => void;
		const running = new Promise<void>((r) => {
			started = r;
		});
		let runs = 0;
		const agentLoopFactory = {
			createAuxLoopRunner:
				({ abortSignal }: { abortSignal: AbortSignal }) =>
				async (params: { externalTurn?: Hook }) => {
					runs++;
					const hook = params.externalTurn;
					if (!hook) return { summary: "no hook" };
					const run = runHook(hook, e.auxThreadId, e.agentId);
					await waitUntil(() => wakes().length === 1);
					started();
					const r = await run;
					return {
						summary: "(no response)",
						error: "auxiliary agent loop was aborted: external turn stopped",
						aborted: abortSignal.aborted,
						mayHaveRun: true,
						externalTurnEnd: { externalTurn: { kind: r.kind, take: r.take }, mayHaveRun: true },
					};
				},
		};
		result = await initServer({
			...makeDeps(makeAppContext(db, siteId), agentLoopFactory, makeRelayProcessor()),
			externalWakeMinVersion: "0.0.1",
		});
		await running;
		expect(result.threadExecutor.cancel(e.auxThreadId)).toBe(true);
		await waitUntil(() => !result.threadExecutor.isActive(e.auxThreadId));
		expect(runs).toBe(1);
		expect(parentReport(e.parentThreadId, e.callId)?.content).toBe(
			"Error: background auxiliary invocation was cancelled by the user",
		);
		const [w] = wakes();
		// A queued wake that never left settles stopped at once, and the run took it.
		expect(w?.state).toBe("stopped");
		expect(w?.outcome_taken_at).not.toBeNull();
		expect(hasPending(db, e.auxThreadId)).toBe(false);
	});

	it("a drain releases the external wait: no report, no ack, no failed turn, the record left for the restart", async () => {
		const e = seedErrand();
		let outcome: { kind: string } | undefined;
		const agentLoopFactory = {
			createAuxLoopRunner: () => async (params: { externalTurn?: Hook }) => {
				const hook = params.externalTurn;
				if (!hook) return { summary: "no hook" };
				const r = await runHook(hook, e.auxThreadId, e.agentId);
				outcome = r;
				return {
					summary: "",
					// As the real aux loop reports a released end: aborted, with its reason.
					error: "auxiliary agent loop was aborted: external turn released",
					externalTurnEnd: { externalTurn: { kind: r.kind, take: r.take } },
				};
			},
		};
		const appContext = makeAppContext(db, siteId);
		// What the run hands the executor: an error there fails the turn (#1002).
		const returned: Array<Record<string, unknown>> = [];
		const proto = ThreadExecutor.prototype as unknown as {
			execute: (
				threadId: string,
				runFn: (...a: unknown[]) => Promise<unknown>,
				...rest: unknown[]
			) => unknown;
		};
		const execute = proto.execute;
		proto.execute = function (threadId, runFn, ...rest) {
			return execute.call(
				this,
				threadId,
				async (...a: unknown[]) => {
					const r = (await runFn(...a)) as Record<string, unknown>;
					if (threadId === e.auxThreadId) returned.push(r);
					return r;
				},
				...rest,
			);
		};
		try {
			result = await initServer({
				...makeDeps(appContext, agentLoopFactory, makeRelayProcessor()),
				externalWakeMinVersion: "0.0.1",
			});
			await waitUntil(() => wakes().length === 1);
			result.externalTurnDeps.drain();
			await waitUntil(() => outcome !== undefined);
			await waitUntil(() => !result.threadExecutor.isActive(e.auxThreadId));
		} finally {
			proto.execute = execute;
		}
		expect(outcome?.kind).toBe("released");
		expect(findBackgroundPlaceholderDeliveryState(db, e.parentThreadId, e.callId)?.delivered).toBe(
			false,
		);
		expect(wakes()[0]?.outcome_taken_at).toBeNull();
		expect(
			db
				.query(
					"SELECT claim_state FROM durable_work WHERE kind = 'dispatch_message' AND json_extract(payload, '$.thread_id') = ?",
				)
				.all(e.auxThreadId),
		).toEqual([{ claim_state: "processing" }]);
		// The run resumes after the restart: it is not a failed turn (no #1002 failure prompt).
		expect(returned).toEqual([{}]);
	});

	it("a result that stands down for a running background tool is taken, so that tool's wake runs fresh", async () => {
		const e = seedErrand();
		const resumedOnSecond: unknown[] = [];
		let runs = 0;
		const agentLoopFactory = {
			createAuxLoopRunner: () => async (params: { externalTurn?: Hook }) => {
				const hook = params.externalTurn;
				if (!hook) return { summary: "no hook" };
				runs++;
				if (runs === 1) {
					const r = await runHook(hook, e.auxThreadId, e.agentId);
					// A background tool of this aux finished while its external turn ran.
					insertDurableWork(db, {
						id: randomUUID(),
						target_site_id: "local",
						kind: "dispatch_message",
						payload: JSON.stringify({
							message_id: randomUUID(),
							thread_id: e.auxThreadId,
							event_type: "tool_result",
							event_payload: JSON.stringify({
								call_id: "bg-call",
								background: true,
								background_tool: true,
								execution_id: "bg-1",
							}),
						}),
						idempotency_key: `bg-wake-${e.auxThreadId}`,
					});
					return {
						summary: "external report 1",
						externalTurnEnd: { externalTurn: { kind: r.kind, take: r.take } },
					};
				}
				resumedOnSecond.push(await hook.resume?.());
				return { summary: "final report" };
			},
		};
		const appContext = makeAppContext(db, siteId);
		result = await initServer({
			...makeDeps(appContext, agentLoopFactory, makeRelayProcessor()),
			externalWakeMinVersion: "0.0.1",
		});
		answerEachWake(e.auxThreadId);
		appContext.eventBus.emit("notify:enqueued", { thread_id: e.auxThreadId });
		await waitUntil(
			() =>
				findBackgroundPlaceholderDeliveryState(db, e.parentThreadId, e.callId)?.delivered === true,
		);
		expect(runs).toBe(2);
		// The stood-down result was taken with the kept text: nothing to resume.
		expect(resumedOnSecond).toEqual([null]);
		const [w] = wakes();
		expect(w?.outcome_taken_at).not.toBeNull();
		expect(parentReport(e.parentThreadId, e.callId)?.content).toBe(
			"external report 1\n\nfinal report",
		);
	});
});
