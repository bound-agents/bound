/**
 * Targeted coverage for `initScheduler`'s modelRouter-gated resolver closures
 * (scheduler.ts 146-190) and the scheduler-start catch arm (203-205). The
 * sibling `scheduler-remote-platform-request.test.ts` deliberately boots with
 * `modelRouter = null`, which leaves every router-gated closure undefined and
 * sits the whole-suite function number at ~44%. This file boots `initScheduler`
 * with a REAL `ModelRouter` (a single OpenAI-compatible backend over a mock
 * `LLMBackend`) and drives each closure through genuine scheduler behavior:
 *
 *   - modelValidator (147-166): the scheduler's public `onEvent` claim path
 *     calls the validator with the effective model hint before claiming an
 *     event task. A known-good hint passes (the task is claimed → status
 *     'claimed'); an `unknown-model` hint fails PERMANENTLY (resolveModel
 *     reason === "unknown-model" → permanent: true) so the host declines the
 *     claim and the row stays 'pending'.
 *   - modelDefaultResolver (168), generateTitle
 *     (175-185): these fire inside `runTask` when the scheduler executes a
 *     claimed task. We drive one real deferred task to completion through a
 *     mock agent-loop factory (no live LLM for the loop itself) and assert the
 *     observable effects: the thread's model_hint-less run resolves the live
 *     default, and generateTitle writes a real title onto the thread row
 *     (generateThreadTitle calls the backend's `chat`, so the mock backend's
 *     reply becomes the title — proving the closure ran end to end, not a stub).
 *   - the scheduler-start catch arm (203-205): forcing `scheduler.start` to
 *     throw (a second start on an already-running scheduler throws
 *     "Scheduler already running") is not reachable from initScheduler, so we
 *     instead close the DB's event-bus registration path — the catch is driven
 *     by making `registerConnectorEventDelivery` throw via a poisoned eventBus.
 *
 * Built on a real AppContext + in-process DB and the real ModelRouter /
 * resolveModel / generateThreadTitle helpers — no stub that
 * echoes its input.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentLoopConfig, MainAgentLoop } from "@bound/agent";
import { resolveModel, Scheduler } from "@bound/agent";
import {
	type AppContext,
	createAppContext,
	DEFAULT_MODEL_HINT,
	insertRow,
	resolveEffectiveModelHint,
} from "@bound/core";
import type { LLMBackend, StreamChunk } from "@bound/llm";
import { ModelRouter } from "@bound/llm";
import { PlatformMcpRegistry } from "@bound/platforms";
import { ROUTING_MODEL_ROLES_KEY } from "@bound/shared";
import { cleanupTmpDir } from "@bound/shared/test-utils";
import { runInit } from "../../init.js";
import { initScheduler } from "../scheduler.js";

/** A real LLMBackend: one text turn. generateThreadTitle consumes `chat` and
 *  uses the emitted text as the title, so the reply is observable on the thread. */
class MockBackend implements LLMBackend {
	chatCalls = 0;
	constructor(private readonly reply: string) {}
	async *chat(): AsyncGenerator<StreamChunk> {
		this.chatCalls++;
		yield { type: "text" as const, content: this.reply };
		yield {
			type: "done" as const,
			usage: {
				input_tokens: 5,
				output_tokens: 3,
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
			max_context: 8000,
		};
	}
}

/** A no-op agent-loop factory whose `run` resolves immediately. The scheduler
 *  executes a claimed task through this, which reaches the default/tier
 *  resolvers (building the loop config) and the post-run generateTitle. */
function makeAgentLoopFactory(): (config: AgentLoopConfig) => MainAgentLoop {
	return (_config: AgentLoopConfig): MainAgentLoop =>
		({
			run: async () => {
				/* immediate no-op completion */
			},
		}) as unknown as MainAgentLoop;
}

const MODEL_ID = "mock-model";

describe("initScheduler — modelRouter-gated resolver closures", () => {
	let tempDir: string;
	let configDir: string;
	let appContext: AppContext;
	let router: ModelRouter;
	let backend: MockBackend;
	let schedulerHandle: { stop: () => void } | null = null;

	beforeEach(async () => {
		tempDir = mkdtempSync(join(tmpdir(), "bound-sched-resolvers-"));
		configDir = join(tempDir, "config");
		await runInit({ ollama: true, name: "sched-resolver-operator", configDir });
		appContext = await createAppContext(configDir, ":memory:");
		backend = new MockBackend("A concise generated title");
		// A real router with one backend and MODEL_ID as the default.
		router = new ModelRouter(new Map<string, LLMBackend>([[MODEL_ID, backend]]), MODEL_ID);
	});

	afterEach(async () => {
		schedulerHandle?.stop();
		schedulerHandle = null;
		await cleanupTmpDir(tempDir);
	});

	/** Boot the real scheduler with a non-null router; the resolver closures are
	 *  built and handed to the Scheduler. */
	function boot() {
		const result = initScheduler(appContext, makeAgentLoopFactory(), router, null);
		schedulerHandle = result.schedulerHandle;
		return result;
	}

	it("modelValidator claims an event task whose model hint resolves locally (147-166, ok arm)", () => {
		boot();
		// The default (MODEL_ID) is a live local backend, so modelValidator
		// returns { ok: true } and onEvent claims the matching pending event task.
		const taskId = crypto.randomUUID();
		const nowIso = new Date().toISOString();
		insertRow(
			appContext.db,
			"tasks",
			{
				id: taskId,
				type: "event",
				status: "pending",
				trigger_spec: "test:good-model",
				payload: null,
				created_at: nowIso,
				modified_at: nowIso,
				created_by: "system",
				thread_id: null,
				model_hint: MODEL_ID,
				run_count: 0,
			},
			appContext.siteId,
		);

		// onEvent is wired to the event bus through registerConnectorEventDelivery,
		// which fans `connector:event` payloads to scheduler.onEvent(trigger_key, …).
		// Fire that path with a trigger_key matching the task's trigger_spec.
		appContext.eventBus.emit(
			"connector:event" as never,
			{
				trigger_key: "test:good-model",
			} as never,
		);

		const row = appContext.db.query("SELECT status FROM tasks WHERE id = ?").get(taskId) as {
			status: string;
		} | null;
		// A good model resolves → the host claims the event task.
		expect(row?.status).toBe("claimed");
	});

	it("modelValidator declines an event task whose model is unknown cluster-wide (154-163, permanent)", () => {
		boot();
		// An unregistered model id: resolveModel returns kind:"error" with
		// reason "unknown-model" → modelValidator returns permanent: true, so
		// onEvent declines the claim and the row stays pending.
		const taskId = crypto.randomUUID();
		const nowIso = new Date().toISOString();
		insertRow(
			appContext.db,
			"tasks",
			{
				id: taskId,
				type: "event",
				status: "pending",
				trigger_spec: "test:unknown-model",
				payload: null,
				created_at: nowIso,
				modified_at: nowIso,
				created_by: "system",
				thread_id: null,
				model_hint: "no-such-model-anywhere",
				run_count: 0,
			},
			appContext.siteId,
		);

		appContext.eventBus.emit(
			"connector:event" as never,
			{
				trigger_key: "test:unknown-model",
			} as never,
		);

		const row = appContext.db.query("SELECT status FROM tasks WHERE id = ?").get(taskId) as {
			status: string;
		} | null;
		// The host declines: the task is left for a capable host.
		expect(row?.status).toBe("pending");
	});

	it("supplies no concrete default model to the scheduler", () => {
		const { resolvers } = boot();
		expect(resolvers).not.toBeNull();
		// Hintless tasks carry the symbolic default to resolveModel, which applies
		// the cluster default role; a local backend id here would bypass it.
		expect(resolvers && "modelDefaultResolver" in resolvers).toBe(false);
	});

	it("generateTitle writes a real title via generateThreadTitle (173-185)", async () => {
		const { resolvers } = boot();
		expect(resolvers?.generateTitle).toBeDefined();

		// Seed a thread with a user message so generateThreadTitle has content to
		// title. The closure calls modelRouter.getDefault() → generateThreadTitle →
		// backend.chat; the mock backend's reply becomes the persisted title.
		const threadId = crypto.randomUUID();
		const now = new Date().toISOString();
		insertRow(
			appContext.db,
			"threads",
			{
				id: threadId,
				user_id: crypto.randomUUID(),
				interface: "scheduler",
				host_origin: appContext.siteId,
				color: 0,
				title: null,
				summary: null,
				summary_through: null,
				summary_model_id: null,
				extracted_through: null,
				created_at: now,
				last_message_at: now,
				modified_at: now,
				deleted: 0,
				model_hint: null,
			},
			appContext.siteId,
		);
		insertRow(
			appContext.db,
			"messages",
			{
				id: crypto.randomUUID(),
				thread_id: threadId,
				role: "user",
				content: "How do I configure the relay timeout?",
				model_id: null,
				tool_name: null,
				created_at: now,
				modified_at: now,
				host_origin: appContext.siteId,
				deleted: 0,
			},
			appContext.siteId,
		);

		await resolvers?.generateTitle?.(threadId);

		// generateTitle ran end to end: the backend's chat was invoked and its reply
		// is now the thread's title (proving the closure is the real
		// generateThreadTitle call, not a stub).
		expect(backend.chatCalls).toBeGreaterThanOrEqual(1);
		const row = appContext.db.query("SELECT title FROM threads WHERE id = ?").get(threadId) as {
			title: string | null;
		} | null;
		expect(row?.title).toBe("A concise generated title");
	});

	it("swallows a scheduler-start failure and still returns (203-205)", () => {
		// Poison the eventBus so registerConnectorEventDelivery (called after
		// scheduler.start inside the guarded try) throws. initScheduler must
		// catch it, log, and still return a SchedulerResult — never propagate.
		const realOn = appContext.eventBus.on.bind(appContext.eventBus);
		let poisoned = false;
		appContext.eventBus.on = ((event: string, handler: (...a: unknown[]) => void) => {
			// Let the Scheduler constructor's own message:created registration
			// through; throw on the connector-delivery registration that follows
			// scheduler.start() so the catch arm (203-205) is exercised.
			if (poisoned) throw new Error("boom: connector event registration failed");
			if (event !== "message:created") poisoned = true;
			return realOn(event as never, handler as never);
		}) as typeof appContext.eventBus.on;

		let threw = false;
		let result: ReturnType<typeof initScheduler> | null = null;
		try {
			result = initScheduler(appContext, makeAgentLoopFactory(), router, null);
		} catch {
			threw = true;
		} finally {
			appContext.eventBus.on = realOn;
		}
		schedulerHandle = result?.schedulerHandle ?? null;
		expect(threw).toBe(false);
		expect(result).not.toBeNull();
	});
});

describe("initScheduler — platform resolver closures and scheduler-start catch", () => {
	let tempDir: string;
	let configDir: string;
	let appContext: AppContext;
	let registry: PlatformMcpRegistry;
	let schedulerHandle: { stop: () => void } | null = null;

	beforeEach(async () => {
		tempDir = mkdtempSync(join(tmpdir(), "bound-sched-platres-"));
		configDir = join(tempDir, "config");
		await runInit({ ollama: true, name: "sched-platres-operator", configDir });
		appContext = await createAppContext(configDir, ":memory:");
		registry = new PlatformMcpRegistry({
			db: appContext.db,
			siteId: appContext.siteId,
			eventBus: appContext.eventBus,
			logger: appContext.logger,
			pollIntervalSeconds: 0,
		});
	});

	afterEach(async () => {
		schedulerHandle?.stop();
		schedulerHandle = null;
		await cleanupTmpDir(tempDir);
	});

	it("exposes platform resolvers that reflect the live registry (210-214)", () => {
		// With a registry present, initScheduler builds the two platformMcpRegistry-
		// gated resolver closures (scheduler.ts 204-210) and hands them to the
		// Scheduler; they are only invoked from runTask when a claimed task executes,
		// so neither the model-resolver nor the remote-request test reaches them
		// without waiting out the scheduler's 30s poll. initScheduler now returns them
		// on SchedulerResult.resolvers (the same behavior-neutral exposure the model
		// resolvers already use), so drive them directly against the real registry.
		const result = initScheduler(
			appContext,
			makeAgentLoopFactory(),
			null, // platform resolvers are gated on the registry, not the model router
			registry,
		);
		schedulerHandle = result.schedulerHandle;
		expect(result.connectorTool).not.toBeNull();
		expect(result.resolvers?.platformToolResolver).toBeDefined();
		expect(result.resolvers?.platformInstructionsResolver).toBeDefined();

		const threadId = crypto.randomUUID();
		// platformToolResolver runs resolvePlatformToolsForThread against the real
		// (empty) registry: no scoped tools, so it returns the read-only platform
		// tool set plus the connector tool. The list is non-empty and contains the
		// connector tool — proving the closure ran, not a stub.
		const tools = result.resolvers?.platformToolResolver?.(threadId);
		expect(tools).toBeDefined();
		expect(tools?.some((t) => t.toolDefinition.function.name === "connector")).toBe(true);

		// platformInstructionsResolver calls registry.getInstructionsForThread: no
		// connector declares instructions for an unbound thread, so it resolves to
		// undefined (the arm still executed against the real registry).
		const instructions = result.resolvers?.platformInstructionsResolver?.(threadId);
		expect(instructions).toBeUndefined();
	});

	it("resolves workspace client tools through the WS registry (#697)", () => {
		const tools = new Map([
			[
				"boundless_read",
				{
					type: "function" as const,
					function: { name: "boundless_read", description: "read", parameters: {} },
				},
			],
		]);
		const wsRegistry = {
			getClientToolsForThread: () => tools,
			getConnectionForTool: (_t: string, name: string) =>
				name === "boundless_read" ? "conn-1" : undefined,
			getSystemPromptAdditionForThread: () => "session prompt",
			getFrozenSessionPromptForThread: () => "frozen",
		};
		const withoutRegistry = initScheduler(appContext, makeAgentLoopFactory(), null, null);
		withoutRegistry.schedulerHandle?.stop();
		expect(withoutRegistry.resolvers?.clientToolResolver).toBeUndefined();

		const result = initScheduler(appContext, makeAgentLoopFactory(), null, null, wsRegistry);
		schedulerHandle = result.schedulerHandle;
		const resolved = result.resolvers?.clientToolResolver?.(crypto.randomUUID());
		expect([...(resolved?.clientTools?.keys() ?? [])]).toEqual(["boundless_read"]);
		expect(resolved?.connectionId).toBe("conn-1");
		expect(resolved?.systemPromptAddition).toBe("session prompt");
		expect(resolved?.frozenSessionPrompt).toBe("frozen");
	});

	it("swallows a scheduler-start failure via connector:event registration throw (225-227)", () => {
		// The main try block ends with registerConnectorEventDelivery, which registers
		// a `connector:event` listener on the event bus (scheduler.ts 223). Poison
		// eventBus.on to throw ONLY on that event name so scheduler.start() and the
		// Scheduler constructor's own registrations succeed, but the final
		// registration inside the try throws — driving the catch arm (225-227).
		// initScheduler must swallow it and still return a SchedulerResult.
		const realOn = appContext.eventBus.on.bind(appContext.eventBus);
		appContext.eventBus.on = ((event: string, handler: (...a: unknown[]) => void) => {
			if (event === "connector:event") {
				throw new Error("boom: connector:event registration failed");
			}
			return realOn(event as never, handler as never);
		}) as typeof appContext.eventBus.on;

		let threw = false;
		let result: ReturnType<typeof initScheduler> | null = null;
		try {
			result = initScheduler(appContext, makeAgentLoopFactory(), null, null);
		} catch {
			threw = true;
		} finally {
			appContext.eventBus.on = realOn;
		}
		schedulerHandle = result?.schedulerHandle ?? null;
		expect(threw).toBe(false);
		expect(result).not.toBeNull();
	});
});

describe("initScheduler — hintless tasks follow the configured cluster default", () => {
	let tempDir: string;
	let appContext: AppContext;
	let router: ModelRouter;
	const stops: Array<{ stop: () => void } | null> = [];

	beforeEach(async () => {
		tempDir = mkdtempSync(join(tmpdir(), "bound-sched-cluster-default-"));
		const configDir = join(tempDir, "config");
		await runInit({ ollama: true, name: "sched-cluster-default-operator", configDir });
		appContext = await createAppContext(configDir, ":memory:");
		// Nova is this host's bootstrap default; Opus is also served locally.
		router = new ModelRouter(
			new Map<string, LLMBackend>([
				["nova", new MockBackend("nova title")],
				["opus", new MockBackend("opus title")],
			]),
			"nova",
		);
	});

	afterEach(async () => {
		for (const handle of stops.splice(0)) handle?.stop();
		await cleanupTmpDir(tempDir);
	});

	function setClusterDefault(target: string): void {
		insertRow(
			appContext.db,
			"cluster_config",
			{
				key: ROUTING_MODEL_ROLES_KEY,
				value: JSON.stringify({ default: target }),
				deleted: 0,
				modified_at: new Date().toISOString(),
			},
			appContext.siteId,
		);
	}

	function seed(opts: { taskHint: string | null; threadHint: string | null; withThread: boolean }) {
		const now = new Date().toISOString();
		const threadId = crypto.randomUUID();
		const taskId = crypto.randomUUID();
		// Scheduler firings run as the task's durable owner, which must be a live
		// user; the seeded execution thread belongs to that same owner.
		const ownerUserId = crypto.randomUUID();
		insertRow(
			appContext.db,
			"users",
			{
				id: ownerUserId,
				display_name: "Task Owner",
				platform_ids: null,
				first_seen_at: now,
				modified_at: now,
				deleted: 0,
			},
			appContext.siteId,
		);
		if (opts.withThread) {
			insertRow(
				appContext.db,
				"threads",
				{
					id: threadId,
					user_id: ownerUserId,
					interface: "scheduler",
					host_origin: appContext.siteId,
					color: 0,
					title: "seeded",
					summary: null,
					summary_through: null,
					summary_model_id: null,
					extracted_through: null,
					created_at: now,
					last_message_at: now,
					modified_at: now,
					deleted: 0,
					model_hint: opts.threadHint,
				},
				appContext.siteId,
			);
		}
		insertRow(
			appContext.db,
			"tasks",
			{
				id: taskId,
				type: "deferred",
				status: "pending",
				trigger_spec: '{"type":"deferred"}',
				payload: "do the thing",
				created_at: now,
				modified_at: now,
				created_by: "system",
				thread_id: threadId,
				owner_user_id: ownerUserId,
				model_hint: opts.taskHint,
				next_run_at: new Date(Date.now() - 60_000).toISOString(),
				run_count: 0,
			},
			appContext.siteId,
		);
		return { threadId, taskId };
	}

	/** Run one task through a Scheduler built from the production resolver set. */
	async function runWithProductionResolvers(): Promise<AgentLoopConfig> {
		const configs: AgentLoopConfig[] = [];
		const result = initScheduler(appContext, makeAgentLoopFactory(), router, null);
		stops.push(result.schedulerHandle);
		const scheduler = new Scheduler(
			appContext,
			(config: AgentLoopConfig) =>
				({
					run: async () => {
						configs.push(config);
						return { messagesCreated: 0, toolCallsMade: 0, filesChanged: 0 };
					},
				}) as unknown as MainAgentLoop,
			result.resolvers ?? {},
		);
		stops.push(scheduler.start(10));
		const deadline = Date.now() + 5000;
		while (configs.length === 0 && Date.now() < deadline) await Bun.sleep(10);
		expect(configs).toHaveLength(1);
		return configs[0] as AgentLoopConfig;
	}

	function resolvedModel(config: AgentLoopConfig): string {
		const res = resolveModel(config.modelId, router, appContext.db, appContext.siteId);
		expect(res.kind).toBe("local");
		return res.kind === "local" ? res.modelId : "";
	}

	for (const withThread of [true, false]) {
		it(`runs a hintless task on the cluster default, not the local backend default (thread row ${withThread ? "present" : "absent"})`, async () => {
			setClusterDefault("opus");
			const { threadId } = seed({ taskHint: null, threadHint: null, withThread });
			const config = await runWithProductionResolvers();
			expect(resolvedModel(config)).toBe("opus");
			// The turn-boundary refresh re-reads with the same symbolic fallback, so a
			// hintless task sees no hint change and keeps its cached turn state.
			expect(
				resolveEffectiveModelHint(appContext.db, threadId, DEFAULT_MODEL_HINT, config.taskId),
			).toBe(config.modelId ?? DEFAULT_MODEL_HINT);
			expect(resolvedModel(config)).toBe("opus");
		});
	}

	it("keeps an explicit task hint over the cluster default", async () => {
		setClusterDefault("opus");
		seed({ taskHint: "nova", threadHint: "opus", withThread: true });
		expect(resolvedModel(await runWithProductionResolvers())).toBe("nova");
	});

	it("keeps an explicit thread hint over the cluster default", async () => {
		setClusterDefault("opus");
		seed({ taskHint: null, threadHint: "nova", withThread: true });
		expect(resolvedModel(await runWithProductionResolvers())).toBe("nova");
	});

	it("uses the local bootstrap default when no cluster default is set", async () => {
		seed({ taskHint: null, threadHint: null, withThread: true });
		expect(resolvedModel(await runWithProductionResolvers())).toBe("nova");
	});
});
