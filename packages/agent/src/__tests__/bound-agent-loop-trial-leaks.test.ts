import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import type { AppContext } from "@bound/core";
import { applyMetricsSchema, applySchema, insertRow } from "@bound/core";
import type { BackendConfig, ChatParams, LLMBackend, StreamChunk } from "@bound/llm";
import { ModelRouter, makeRouteId } from "@bound/llm";
import { ROUTING_DEFAULT_FALLBACK_MODELS_KEY } from "@bound/shared";
import { MainAgentLoop } from "../agent-loop";

/**
 * Half-open trial-slot leak paths in the loop host (#361, R-RT12). A claimed
 * `trial_in_flight` slot that no exit settles or releases blocks every later
 * trial on that route forever, so each path that resolves with a claim and
 * then discards the resolution must release it.
 */

const SITE = "test-site-id";

const CAPS = {
	streaming: true,
	tool_use: true,
	system_prompt: true,
	prompt_caching: false,
	vision: false,
	max_context: 8000,
};

const USAGE = {
	input_tokens: 40,
	output_tokens: 7,
	cache_write_tokens: null,
	cache_read_tokens: null,
	estimated: false,
};

class TextBackend implements LLMBackend {
	calls = 0;
	constructor(private readonly text: string) {}
	async *chat(): AsyncGenerator<StreamChunk> {
		this.calls++;
		yield { type: "text" as const, content: this.text };
		yield { type: "done" as const, usage: USAGE };
	}
	capabilities() {
		return CAPS;
	}
}

class RefusingBackend implements LLMBackend {
	calls = 0;
	async *chat(): AsyncGenerator<StreamChunk> {
		this.calls++;
		yield {
			type: "done" as const,
			usage: USAGE,
			finish_reason: "content-filter" as const,
			declined: {
				kind: "model-declined" as const,
				vendor: "anthropic",
				category: "cyber",
				raw_reason: "refusal",
				explanation: "classifier declined",
				substitutable: true,
			},
		};
	}
	capabilities() {
		return CAPS;
	}
}

/** Aborts the loop's signal mid-stream, then throws the resulting AbortError. */
class AbortingBackend implements LLMBackend {
	calls = 0;
	constructor(private readonly controller: AbortController) {}
	// biome-ignore lint/correctness/useYield: aborts before the first yield
	async *chat(_params: ChatParams): AsyncGenerator<StreamChunk> {
		this.calls++;
		this.controller.abort();
		const err = new Error("aborted");
		err.name = "AbortError";
		throw err;
	}
	capabilities() {
		return CAPS;
	}
}

function makeRouter(
	backends: Record<string, LLMBackend>,
	logical: Record<string, string>,
	clock: () => number,
): ModelRouter {
	const map = new Map<string, LLMBackend>(Object.entries(backends));
	const configs = new Map<string, BackendConfig>(
		Object.keys(backends).map((id) => [
			id,
			{ id, provider: "openai-compatible", model: logical[id], logicalModel: logical[id] },
		]),
	);
	const identities = new Map(
		Object.keys(backends).map((id) => [
			id,
			{ routeId: makeRouteId(SITE, "openai-compatible", id), reasoningOrigin: `${SITE}:oc` },
		]),
	);
	return new ModelRouter(
		map,
		Object.keys(backends)[0],
		undefined,
		configs,
		undefined,
		clock,
		identities,
	);
}

describe("BoundAgentLoop half-open trial leak paths (#361)", () => {
	let db: Database;
	let threadId: string;
	let nowMs: number;

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		applyMetricsSchema(db);
		threadId = randomUUID();
		nowMs = 1_000_000_000;
	});
	afterEach(() => db.close());

	function halfOpen(router: ModelRouter, id: string) {
		router.recordRouteFailure(id, { errorKind: "server" });
		nowMs += 30_000; // expire the backoff window → half_open
		expect(router.getRouteHealthState(id)).toMatchObject({
			status: "half_open",
			trial_in_flight: false,
		});
	}

	function makeLoop(router: ModelRouter, modelId: string, abortSignal?: AbortSignal) {
		const ctx = {
			db,
			logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
			eventBus: { on: () => {}, off: () => {}, emit: () => {} },
			hostName: "test-host",
			siteId: SITE,
		} as unknown as AppContext;
		const sandbox = { exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }) };
		return new MainAgentLoop(ctx, sandbox, router, { threadId, userId: "u", modelId, abortSignal });
	}

	it("acquireSummaryBackend never claims a half-open trial when extraction skips chat()", () => {
		const backend = new TextBackend("summary");
		const router = makeRouter({ "route-a": backend }, { "route-a": "m1" }, () => nowMs);
		halfOpen(router, "route-a");
		const loop = makeLoop(router, "m1");

		const acquired = (
			loop as unknown as { acquireSummaryBackend(id: string): LLMBackend | null }
		).acquireSummaryBackend("m1");
		expect(acquired).not.toBeNull();
		// Extraction returned early (no new input): the slot is still free, so the
		// route can still be trialed by the next caller.
		expect(router.getRouteHealthState("route-a")).toMatchObject({
			status: "half_open",
			trial_in_flight: false,
		});
		// chat() created but never iterated must not claim either.
		acquired?.chat({ messages: [] } as unknown as ChatParams);
		expect(router.getRouteHealthState("route-a")).toMatchObject({ trial_in_flight: false });
		expect(router.canTrialRoute("route-a", { coldOrNewThread: true })).toBe(true);
	});

	it("acquireSummaryBackend claims lazily on a real chat() and settles the trial to healthy", async () => {
		const backend = new TextBackend("summary");
		const router = makeRouter({ "route-a": backend }, { "route-a": "m1" }, () => nowMs);
		halfOpen(router, "route-a");
		const loop = makeLoop(router, "m1");
		const acquired = (
			loop as unknown as { acquireSummaryBackend(id: string): LLMBackend | null }
		).acquireSummaryBackend("m1");

		const stream = acquired?.chat({ messages: [] } as unknown as ChatParams);
		if (!stream) throw new Error("no stream");
		const iterator = stream[Symbol.asyncIterator]();
		await iterator.next();
		// Mid-stream the slot is held by this summary turn.
		expect(router.getRouteHealthState("route-a")).toMatchObject({
			status: "half_open",
			trial_in_flight: true,
		});
		while (!(await iterator.next()).done) {}
		expect(backend.calls).toBe(1);
		expect(router.getRouteHealthState("route-a").status).toBe("healthy");
	});

	it("releases a half-open trial claimed by a refusal-walk candidate it then discards", async () => {
		// route-x serves the refused model m1 too; naming it as a fallback candidate
		// resolves it (claiming its half-open slot) and then discards it because m1
		// is already tried. The walk continues to m2.
		insertRow(
			db,
			"cluster_config",
			{
				key: ROUTING_DEFAULT_FALLBACK_MODELS_KEY,
				value: JSON.stringify(["route-x", "m2"]),
				modified_at: new Date().toISOString(),
			},
			SITE,
		);
		const refusing = new RefusingBackend();
		const sibling = new TextBackend("served by route-x");
		const substitute = new TextBackend("served by m2");
		const router = makeRouter(
			{ "route-a": refusing, "route-b": substitute, "route-x": sibling },
			{ "route-a": "m1", "route-b": "m2", "route-x": "m1" },
			() => nowMs,
		);
		halfOpen(router, "route-x");

		const result = await makeLoop(router, "route-a").run();

		expect(result.error).toBeUndefined();
		expect(refusing.calls).toBe(1);
		expect(sibling.calls).toBe(0);
		expect(substitute.calls).toBe(1);
		expect(router.getRouteHealthState("route-x")).toMatchObject({
			status: "half_open",
			trial_in_flight: false,
		});
	});

	it("releases the loop's claimed half-open trial when the run aborts mid-stream", async () => {
		const controller = new AbortController();
		const backend = new AbortingBackend(controller);
		const router = makeRouter({ "route-a": backend }, { "route-a": "m1" }, () => nowMs);
		halfOpen(router, "route-a");

		await makeLoop(router, "m1", controller.signal).run();

		expect(backend.calls).toBe(1);
		// The abort recorded neither success nor failure: still half_open, slot free.
		expect(router.getRouteHealthState("route-a")).toMatchObject({
			status: "half_open",
			trial_in_flight: false,
		});
	});
});
