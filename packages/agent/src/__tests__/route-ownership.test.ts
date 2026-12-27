import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import type { AppContext } from "@bound/core";
import { applyMetricsSchema, applySchema } from "@bound/core";
import type { BackendConfig, LLMBackend, StreamChunk } from "@bound/llm";
import { LLMError, ModelRouter } from "@bound/llm";
import { MainAgentLoop } from "../agent-loop";

/**
 * #1003: an agent turn's result counts against a route only if the turn still
 * owns it. These run the real loop over the real router.
 */

const CAPS = {
	streaming: true,
	tool_use: true,
	system_prompt: true,
	prompt_caching: false,
	vision: false,
	max_context: 8000,
};
const ROUTE = "route-a";
const FREE = { status: "half_open", trial_in_flight: false };
const BUSY = { status: "half_open", trial_in_flight: true };

const answer: StreamChunk[] = [
	{ type: "text", content: "hi" },
	{
		type: "done",
		usage: {
			input_tokens: 4,
			output_tokens: 1,
			cache_write_tokens: null,
			cache_read_tokens: null,
			estimated: false,
		},
	},
];
const rejected = (status: number) => new LLMError(`HTTP ${status}`, "test", status);

/** Answers each call when told to; `started` resolves once `expected` calls wait. */
class GatedBackend implements LLMBackend {
	calls = 0;
	readonly started = Promise.withResolvers<void>();
	readonly gate = Promise.withResolvers<void>();
	refreshAuth?: () => Promise<boolean>;
	constructor(
		private readonly result: (call: number) => Error | null,
		private readonly expected = 1,
	) {}
	async *chat(): AsyncGenerator<StreamChunk> {
		const call = this.calls++;
		if (this.calls === this.expected) this.started.resolve();
		await this.gate.promise;
		const error = this.result(call);
		if (error) throw error;
		yield* answer;
	}
	capabilities() {
		return CAPS;
	}
}

let db: Database;
let nowMs: number;
beforeEach(() => {
	db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	nowMs = 1_000_000_000;
});
afterEach(() => db.close());

const routerOf = (backend: LLMBackend) =>
	new ModelRouter(
		new Map([[ROUTE, backend]]),
		ROUTE,
		undefined,
		new Map<string, BackendConfig>([
			[ROUTE, { id: ROUTE, provider: "anthropic", model: "m1", logicalModel: "m1" }],
		]),
		undefined,
		() => nowMs,
	);

function turn(router: ModelRouter, abortSignal?: AbortSignal) {
	const quiet = { debug() {}, info() {}, warn() {}, error() {} };
	const ctx = {
		db,
		logger: quiet,
		eventBus: { on() {}, off() {}, emit() {} },
		hostName: "test-host",
		siteId: "test-site",
	} as unknown as AppContext;
	const sandbox = { exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }) };
	return new MainAgentLoop(ctx, sandbox, router, {
		threadId: randomUUID(),
		userId: "u",
		modelId: "m1",
		abortSignal,
	}).run();
}

const halfOpen = (router: ModelRouter) => {
	router.recordRouteFailure(ROUTE, { errorKind: "rate_limit", retryAfterMs: 0 });
	expect(router.getRouteHealthState(ROUTE)).toMatchObject(FREE);
};
const claimElsewhere = (router: ModelRouter) => {
	halfOpen(router);
	expect(router.canTrialRoute(ROUTE, { coldOrNewThread: true, claim: true })).toBe(true);
};
/** Replace every backend, as a config reload does. */
const reload = (router: ModelRouter) =>
	router.reload({
		default: ROUTE,
		backends: [
			{
				id: ROUTE,
				provider: "openai-compatible",
				model: "m1",
				baseUrl: "http://127.0.0.1:1/v1",
				apiKey: "test",
				contextWindow: 8000,
			},
		],
	});

describe("route ownership in the agent loop (#1003)", () => {
	const OUTCOMES = [
		["failure", rejected(400)],
		["success", null],
	] as const;

	it("counts turns that fail together once", async () => {
		const backend = new GatedBackend(() => rejected(400), 5);
		const router = routerOf(backend);
		const turns = Array.from({ length: 5 }, () => turn(router));
		await backend.started.promise;
		backend.gate.resolve();
		await Promise.all(turns);
		expect(router.getRouteHealthState(ROUTE)).toMatchObject({
			status: "backoff",
			consecutive_failures: 1,
		});
	});

	it("pauses the route after one failing turn and longer after each failed trial", async () => {
		const backend = new GatedBackend(() => rejected(400));
		backend.gate.resolve();
		const router = routerOf(backend);
		for (const [failures, waitMs] of [
			[1, 30_000],
			[2, 60_000],
			[3, 120_000],
		]) {
			await turn(router);
			expect(router.getRouteHealthState(ROUTE)).toMatchObject({
				status: "backoff",
				consecutive_failures: failures,
				next_trial_at: nowMs + waitMs,
			});
			nowMs += waitMs;
		}
	});

	it.each(OUTCOMES)("leaves another request's trial alone after a late %s", async (_n, result) => {
		const backend = new GatedBackend(() => result);
		const router = routerOf(backend);
		const pending = turn(router);
		await backend.started.promise;
		claimElsewhere(router);
		const trial = router.getRouteHealthState(ROUTE);
		backend.gate.resolve();
		await pending;
		expect(router.getRouteHealthState(ROUTE)).toBe(trial);
	});

	it.each(OUTCOMES)(
		"does not settle a newer trial after losing its own (%s)",
		async (_n, result) => {
			const backend = new GatedBackend(() => result);
			const router = routerOf(backend);
			halfOpen(router);
			const pending = turn(router);
			await backend.started.promise;
			expect(router.getRouteHealthState(ROUTE)).toMatchObject(BUSY);
			claimElsewhere(router);
			const trial = router.getRouteHealthState(ROUTE);
			backend.gate.resolve();
			await pending;
			expect(router.getRouteHealthState(ROUTE)).toBe(trial);
		},
	);

	it("does not free another request's trial when it is cancelled", async () => {
		const backend = new GatedBackend(() => null);
		const router = routerOf(backend);
		halfOpen(router);
		const cancel = new AbortController();
		const pending = turn(router, cancel.signal);
		await backend.started.promise;
		claimElsewhere(router);
		cancel.abort();
		backend.gate.resolve();
		await pending;
		expect(router.getRouteHealthState(ROUTE)).toMatchObject(BUSY);
	});

	it("does not end a pause that began after the request", async () => {
		const backend = new GatedBackend(() => null);
		const router = routerOf(backend);
		const pending = turn(router);
		await backend.started.promise;
		router.recordRouteFailure(ROUTE, { errorKind: "server" });
		backend.gate.resolve();
		await pending;
		expect(router.getRouteHealthState(ROUTE).status).toBe("backoff");
	});

	it.each([
		["success", null, "healthy"],
		["failure", rejected(400), "backoff"],
	] as const)("settles its own trial after a %s", async (_n, result, status) => {
		const backend = new GatedBackend(() => result);
		backend.gate.resolve();
		const router = routerOf(backend);
		halfOpen(router);
		await turn(router);
		expect(router.getRouteHealthState(ROUTE).status).toBe(status);
	});

	it("does not blame a reloaded backend for the old one's failure", async () => {
		const backend = new GatedBackend(() => rejected(400));
		const router = routerOf(backend);
		const pending = turn(router);
		await backend.started.promise;
		reload(router);
		backend.gate.resolve();
		await pending;
		expect(router.getRouteHealthState(ROUTE).status).toBe("healthy");
	});

	it.each([...OUTCOMES, ["abort", null]] as const)(
		"frees its trial when the backend is re-registered (%s)",
		async (name, result) => {
			const backend = new GatedBackend(() => result);
			const router = routerOf(backend);
			halfOpen(router);
			const cancel = new AbortController();
			const pending = turn(router, cancel.signal);
			await backend.started.promise;
			expect(router.getRouteHealthState(ROUTE)).toMatchObject(BUSY);
			const replacement = new GatedBackend(() => null);
			replacement.gate.resolve();
			router.addDynamicBackend(ROUTE, replacement, CAPS);
			if (name === "abort") cancel.abort();
			backend.gate.resolve();
			await pending;
			expect(router.getRouteHealthState(ROUTE)).toMatchObject(FREE);
		},
	);

	it("refreshes a rejected credential once for turns that fail together", async () => {
		const backend = new GatedBackend((call) => (call < 5 ? rejected(401) : null), 5);
		let refreshes = 0;
		backend.refreshAuth = async () => {
			refreshes++;
			return true;
		};
		const router = routerOf(backend);
		const turns = Array.from({ length: 5 }, () => turn(router));
		await backend.started.promise;
		backend.gate.resolve();
		await Promise.all(turns);
		expect(refreshes).toBe(1);
		expect(backend.calls).toBe(10);
		expect(router.getRouteHealthState(ROUTE).status).toBe("healthy");
	});

	it("stops waiting for a credential refresh when the turn is cancelled", async () => {
		const backend = new GatedBackend(() => rejected(401));
		const cancel = new AbortController();
		backend.refreshAuth = () => {
			queueMicrotask(() => cancel.abort());
			return new Promise(() => {});
		};
		backend.gate.resolve();
		const router = routerOf(backend);
		await turn(router, cancel.signal);
		expect(router.getRouteHealthState(ROUTE).status).toBe("healthy");
	});
});
