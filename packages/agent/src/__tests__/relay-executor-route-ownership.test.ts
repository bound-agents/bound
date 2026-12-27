import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { randomUUID } from "node:crypto";
import type { AppContext } from "@bound/core";
import { applyMetricsSchema, applySchema } from "@bound/core";
import type { BackendConfig, LLMBackend, LLMMessage, StreamChunk } from "@bound/llm";
import { AnthropicDriver, LLMError, ModelRouter } from "@bound/llm";
import { TypedEventEmitter } from "@bound/shared";
import { MainAgentLoop } from "../agent-loop";
import { RelayProcessor } from "../relay-processor";
import { waitFor } from "./helpers";

/**
 * #1003: what a request served for a peer may do to this host's own route. These
 * run the real relay executor over the real router.
 */

const SITE = "exec-site";
const ROUTE = "route-a";
const CAPS = {
	streaming: true,
	tool_use: true,
	system_prompt: true,
	prompt_caching: false,
	vision: false,
	max_context: 8000,
};
const FREE = { status: "half_open", trial_in_flight: false };
const RETENTION = "data retention mode 'default' is not available for this model";
const quiet = { debug() {}, info() {}, warn() {}, error() {} };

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
const rejected = (status: number, message = `HTTP ${status}`) =>
	new LLMError(message, "test", status);

/** Every call waits until it is told its result. */
class HeldBackend implements LLMBackend {
	readonly calls: Array<(error: Error | null) => void> = [];
	refreshAuth?: () => Promise<boolean>;
	async *chat(): AsyncGenerator<StreamChunk> {
		const { promise, resolve } = Promise.withResolvers<Error | null>();
		this.calls.push(resolve);
		const error = await promise;
		if (error) throw error;
		yield* answer;
	}
	capabilities() {
		return CAPS;
	}
}

let db: Database;
let nowMs: number;
let stop: (() => void) | undefined;
beforeEach(() => {
	db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	nowMs = 1_000_000_000;
	stop = undefined;
});
afterEach(() => {
	stop?.();
	db.close();
});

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

function serve(router: ModelRouter) {
	const processor = new RelayProcessor(db, SITE, new Map(), router, quiet, new TypedEventEmitter());
	stop = processor.start(5).stop;
}

function insertWork(kind: string, payload: unknown, refId: string | null, streamId: string | null) {
	const id = randomUUID();
	const now = new Date().toISOString();
	db.run(
		`INSERT INTO durable_work (id, target_site_id, kind, payload, idempotency_key, ref_id, stream_id, claim_state, attempt_count, created_at, expires_at, source_site, received_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?, ?)`,
		[
			id,
			SITE,
			kind,
			JSON.stringify(payload),
			id,
			refId ?? id,
			streamId,
			now,
			new Date(Date.now() + 60_000).toISOString(),
			SITE,
			now,
		],
	);
	return id;
}

/** A peer's request, and a wait for the executor's final answer to it. */
function peerRequest(
	content: LLMMessage["content"] = "hello",
	extra: Record<string, unknown> = {},
) {
	const streamId = randomUUID();
	const id = insertWork(
		"inference",
		{
			threadId: "t-1",
			model: "m1",
			segments: [{ kind: "inline", message: { role: "user", content } }],
			nowMs: 0,
			timeout_ms: 5_000,
			...extra,
		},
		null,
		streamId,
	);
	const answered = () =>
		waitFor(
			() =>
				(
					db
						.query(
							"SELECT COUNT(*) AS n FROM durable_work WHERE (stream_id = ? AND kind = 'stream_end') OR (ref_id = ? AND kind = 'error')",
						)
						.get(streamId, id) as { n: number }
				).n > 0,
			{ message: "the executor did not answer" },
		);
	return { id, answered };
}

const called = (backend: HeldBackend, count: number) =>
	waitFor(() => backend.calls.length >= count, { message: `backend call ${count} never came` });

const claimElsewhere = (router: ModelRouter) => {
	router.recordRouteFailure(ROUTE, { errorKind: "rate_limit", retryAfterMs: 0 });
	expect(router.canTrialRoute(ROUTE, { coldOrNewThread: true, claim: true })).toBe(true);
	return router.getRouteHealthState(ROUTE);
};

describe("route ownership in the relay executor (#1003)", () => {
	const OUTCOMES = [
		["failure", rejected(503)],
		["success", null],
	] as const;

	it("counts peer requests that fail together once", async () => {
		const backend = new HeldBackend();
		const router = routerOf(backend);
		serve(router);
		const requests = Array.from({ length: 5 }, () => peerRequest());
		await called(backend, 5);
		for (const settle of backend.calls) settle(rejected(503));
		await Promise.all(requests.map((request) => request.answered()));
		expect(router.getRouteHealthState(ROUTE)).toMatchObject({
			status: "backoff",
			consecutive_failures: 1,
		});
	});

	it.each(OUTCOMES)("leaves a trial claimed here alone after a late %s", async (_n, result) => {
		const backend = new HeldBackend();
		const router = routerOf(backend);
		serve(router);
		const request = peerRequest();
		await called(backend, 1);
		const trial = claimElsewhere(router);
		backend.calls[0]?.(result);
		await request.answered();
		expect(router.getRouteHealthState(ROUTE)).toBe(trial);
	});

	it("does not end a pause that began after the request", async () => {
		const backend = new HeldBackend();
		const router = routerOf(backend);
		serve(router);
		const request = peerRequest();
		await called(backend, 1);
		router.recordRouteFailure(ROUTE, { errorKind: "server" });
		backend.calls[0]?.(null);
		await request.answered();
		expect(router.getRouteHealthState(ROUTE).status).toBe("backoff");
	});

	it("does not blame a replaced backend for the old one's failure", async () => {
		const backend = new HeldBackend();
		const router = routerOf(backend);
		serve(router);
		const request = peerRequest();
		await called(backend, 1);
		router.addDynamicBackend(ROUTE, new HeldBackend(), CAPS);
		backend.calls[0]?.(rejected(503));
		await request.answered();
		expect(router.getRouteHealthState(ROUTE).status).toBe("healthy");
	});

	it("pauses a broken route, and longer after each separate failure", async () => {
		const backend = new HeldBackend();
		const router = routerOf(backend);
		serve(router);
		for (const [failures, waitMs] of [
			[1, 30_000],
			[2, 60_000],
			[3, 120_000],
		]) {
			const request = peerRequest();
			await called(backend, failures);
			backend.calls[failures - 1]?.(rejected(503));
			await request.answered();
			expect(router.getRouteHealthState(ROUTE)).toMatchObject({
				status: "backoff",
				consecutive_failures: failures,
				next_trial_at: nowMs + waitMs,
			});
			nowMs += waitMs;
		}
		// The next peer request finds the route free to try, and its success ends the pause.
		expect(router.getRouteHealthState(ROUTE)).toMatchObject(FREE);
		const request = peerRequest();
		await called(backend, 4);
		backend.calls[3]?.(null);
		await request.answered();
		expect(router.getRouteHealthState(ROUTE).status).toBe("healthy");
	});

	it("lets an agent turn sent after a failed peer request end that pause", async () => {
		const backend = new HeldBackend();
		const router = routerOf(backend);
		serve(router);
		const request = peerRequest();
		await called(backend, 1);
		const ctx = {
			db,
			logger: quiet,
			eventBus: { on() {}, off() {}, emit() {} },
			hostName: "exec",
			siteId: SITE,
		} as unknown as AppContext;
		const sandbox = { exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }) };
		const turn = new MainAgentLoop(ctx, sandbox, router, {
			threadId: randomUUID(),
			userId: "u",
			modelId: "m1",
		}).run();
		await called(backend, 2);
		backend.calls[0]?.(rejected(503));
		await request.answered();
		expect(router.getRouteHealthState(ROUTE).status).toBe("backoff");
		backend.calls[1]?.(null);
		await turn;
		expect(router.getRouteHealthState(ROUTE).status).toBe("healthy");
	});
});

describe("a caller's bad request in the relay executor (#1003)", () => {
	const driver = (status: number, message: string) =>
		new AnthropicDriver({
			apiKey: "test",
			model: "m1",
			contextWindow: 128_000,
			fetch: (async () =>
				Response.json(
					{ type: "error", error: { type: "api_error", message } },
					{ status },
				)) as unknown as typeof fetch,
		});
	const csv = [
		{ type: "text", text: "read" },
		{
			type: "document",
			source: { type: "base64", media_type: "text/csv", data: "YSxi" },
			text_representation: "",
			title: "f",
		},
	] as LLMMessage["content"];

	it.each([
		["a 400", driver(400, "No"), "hello", "healthy"],
		["a 422", driver(422, "No"), "hello", "healthy"],
		["a file the SDK refuses to send", driver(503, "unreachable"), csv, "healthy"],
		["a 400 that quotes the request", driver(400, RETENTION), RETENTION, "healthy"],
		["an account that cannot serve the model", driver(400, RETENTION), "hello", "backoff"],
		["a 401", driver(401, "No"), "hello", "backoff"],
		["a 429", driver(429, "No"), "hello", "backoff"],
		["a 503", driver(503, "No"), "hello", "backoff"],
	] as const)("after %s", async (_name, backend, content, status) => {
		const router = routerOf(backend);
		serve(router);
		await peerRequest(content as LLMMessage["content"]).answered();
		expect(router.getRouteHealthState(ROUTE).status).toBe(status);
	});

	it.each([
		[400, "healthy"],
		[503, "backoff"],
	] as const)("after a decision that gets a %i, the route is %s", async (code, status) => {
		const backend = Object.assign(new HeldBackend(), {
			capabilities: () => ({ ...CAPS, modality: "decision" as const }),
			decide: async () => {
				throw rejected(code);
			},
		});
		const router = routerOf(backend);
		serve(router);
		await peerRequest("x", {
			segments: [],
			decision: { state: "s", questions: { ok: { type: "noul" } } },
		}).answered();
		expect(router.getRouteHealthState(ROUTE).status).toBe(status);
	});
});

describe("credential refresh in the relay executor (#1003)", () => {
	it("gives up on a refresh that hangs, and pauses the route", async () => {
		const backend = new HeldBackend();
		backend.refreshAuth = () => new Promise(() => {});
		const router = routerOf(backend);
		const realSetTimeout = globalThis.setTimeout;
		// The refresh deadline is the only timeout of exactly this length here.
		const timeouts = spyOn(globalThis, "setTimeout").mockImplementation(((
			run: () => void,
			ms = 0,
		) => realSetTimeout(run, ms === 30_000 ? 0 : ms)) as unknown as typeof setTimeout);
		try {
			serve(router);
			const request = peerRequest();
			await called(backend, 1);
			backend.calls[0]?.(rejected(401));
			await request.answered();
		} finally {
			timeouts.mockRestore();
		}
		expect(router.getRouteHealthState(ROUTE).status).toBe("backoff");
	});

	it("stops waiting when the peer cancels, and records nothing", async () => {
		const backend = new HeldBackend();
		let refreshing = false;
		backend.refreshAuth = () => {
			refreshing = true;
			return new Promise(() => {});
		};
		const router = routerOf(backend);
		serve(router);
		const request = peerRequest();
		await called(backend, 1);
		backend.calls[0]?.(rejected(401));
		await waitFor(() => refreshing, { message: "no refresh started" });
		insertWork("cancel", {}, request.id, null);
		await request.answered();
		expect(router.getRouteHealthState(ROUTE).status).toBe("healthy");
	});

	it("makes no second call when the peer cancels and the refresh then succeeds (#1014)", async () => {
		let calls = 0;
		let signal: AbortSignal | undefined;
		const refresh = Promise.withResolvers<boolean>();
		let refreshing = false;
		const backend: LLMBackend = {
			// biome-ignore lint/correctness/useYield: it fails before any output.
			async *chat(params) {
				calls++;
				signal = params.signal;
				throw rejected(401);
			},
			capabilities: () => CAPS,
			refreshAuth: () => {
				refreshing = true;
				return refresh.promise;
			},
		};
		const router = routerOf(backend);
		serve(router);
		const request = peerRequest();
		await waitFor(() => refreshing, { message: "no refresh started" });
		insertWork("cancel", {}, request.id, null);
		await waitFor(() => signal?.aborted === true, { message: "the cancel never arrived" });
		refresh.resolve(true);
		await request.answered();
		expect(calls).toBe(1);
		expect(router.getRouteHealthState(ROUTE).status).toBe("healthy");
	});

	it("shares one refresh between requests rejected together", async () => {
		const backend = new HeldBackend();
		let refreshes = 0;
		backend.refreshAuth = async () => {
			refreshes++;
			return true;
		};
		const router = routerOf(backend);
		serve(router);
		const requests = Array.from({ length: 3 }, () => peerRequest());
		await called(backend, 3);
		for (const settle of backend.calls.slice(0, 3)) settle(rejected(401));
		await called(backend, 6);
		for (const settle of backend.calls.slice(3)) settle(null);
		await Promise.all(requests.map((request) => request.answered()));
		expect(refreshes).toBe(1);
		expect(router.getRouteHealthState(ROUTE).status).toBe("healthy");
	});

	/** A backend whose n-th call gives the n-th result; the last one repeats. */
	function scripted(...results: Array<Error | StreamChunk[]>) {
		const state = { calls: 0, refreshes: 0 };
		const next = () => results[Math.min(state.calls++, results.length - 1)] ?? [];
		const backend: LLMBackend = {
			async *chat() {
				const result = next();
				yield { type: "heartbeat" };
				if (result instanceof Error) throw result;
				for (const chunk of result) {
					yield chunk;
					if (result.length === 1) throw rejected(401);
				}
			},
			capabilities: () => CAPS,
			refreshAuth: async () => {
				state.refreshes++;
				return true;
			},
		};
		return { backend, state, next };
	}
	const answers = () =>
		db
			.query<{ kind: string; payload: string }, []>(
				"SELECT kind, payload FROM durable_work WHERE kind IN ('stream_chunk', 'stream_end', 'error')",
			)
			.all();
	const texts = () =>
		answers()
			.map((row) => row.payload)
			.join("")
			.split('"content":"hi"').length - 1;

	it.each([401, 403])("sends the request once more after a %i", async (status) => {
		const { backend, state } = scripted(rejected(status), answer);
		const router = routerOf(backend);
		serve(router);
		await peerRequest().answered();
		expect(state).toEqual({ calls: 2, refreshes: 1 });
		expect(answers().some((row) => row.kind === "error")).toBe(false);
		expect(texts()).toBe(1);
		expect(router.getRouteHealthState(ROUTE).status).toBe("healthy");
	});

	it.each([401, 403])("pauses the route when the new credential gets a %i", async (status) => {
		const { backend, state } = scripted(rejected(status));
		const router = routerOf(backend);
		serve(router);
		await peerRequest().answered();
		expect(state).toEqual({ calls: 2, refreshes: 1 });
		expect(router.getRouteHealthState(ROUTE)).toMatchObject({
			status: "backoff",
			consecutive_failures: 1,
			last_error_kind: "auth",
		});
	});

	it("does not blame the route when the second call is a bad request", async () => {
		const { backend, state } = scripted(rejected(401), rejected(400));
		const router = routerOf(backend);
		serve(router);
		await peerRequest().answered();
		expect(state.calls).toBe(2);
		expect(router.getRouteHealthState(ROUTE).status).toBe("healthy");
	});

	it("does not send the request again after output", async () => {
		const { backend, state } = scripted([{ type: "text", content: "hi" }], answer);
		const router = routerOf(backend);
		serve(router);
		await peerRequest().answered();
		expect(state).toEqual({ calls: 1, refreshes: 1 });
		expect(router.getRouteHealthState(ROUTE).status).toBe("healthy");
	});

	it("restores a route whose pause has ended with the second call", async () => {
		const { backend, state } = scripted(rejected(401), answer);
		const router = routerOf(backend);
		router.recordRouteFailure(ROUTE, { errorKind: "auth" });
		nowMs += 30_000;
		expect(router.getRouteHealthState(ROUTE)).toMatchObject(FREE);
		serve(router);
		await peerRequest().answered();
		expect(state.calls).toBe(2);
		expect(router.getRouteHealthState(ROUTE).status).toBe("healthy");
	});

	it("does not send again while another request holds the trial", async () => {
		const { backend, state } = scripted(rejected(401), answer);
		const router = routerOf(backend);
		let trial: unknown;
		backend.refreshAuth = async () => {
			trial = claimElsewhere(router);
			return true;
		};
		serve(router);
		await peerRequest().answered();
		expect(state.calls).toBe(1);
		expect(router.getRouteHealthState(ROUTE)).toBe(trial as never);
	});

	it("sends a decision once more", async () => {
		const { backend, state, next } = scripted(rejected(401), answer);
		const router = routerOf(
			Object.assign(backend, {
				capabilities: () => ({ ...CAPS, modality: "decision" as const }),
				decide: async () => {
					const result = next();
					if (result instanceof Error) throw result;
					return {
						model: "m1",
						answers: {},
						usage: { input_tokens: 1, cache_read_tokens: null, cache_write_tokens: null },
					} as never;
				},
			}),
		);
		serve(router);
		await peerRequest("x", {
			segments: [],
			decision: { state: "s", questions: { ok: { type: "noul" } } },
		}).answered();
		expect(state).toEqual({ calls: 2, refreshes: 1 });
		expect(answers().some((row) => row.kind === "error")).toBe(false);
	});
});

describe("a usage limit without a status in the relay executor (#1003)", () => {
	it.each([
		["Usage limit reached (5-hour, resets in 4h)", true],
		["OpenCode Go usage limit reached, resets in 4h", true],
		["Tool 'usage limit reached, resets in 4h' not found", false],
		['Rate limit exceeded for tool "resets in 20d"', false],
	])("%s: pauses until the reset: %p", async (message, pauses) => {
		const backend = new AnthropicDriver({
			apiKey: "test",
			model: "m1",
			contextWindow: 128_000,
			fetch: (() => Promise.reject(new Error(message))) as unknown as typeof fetch,
		});
		const router = routerOf(backend);
		serve(router);
		await peerRequest().answered();
		expect(router.getRouteHealthState(ROUTE)).toMatchObject(
			pauses ? { status: "backoff", reset_backed: true } : { status: "healthy" },
		);
	});
});
