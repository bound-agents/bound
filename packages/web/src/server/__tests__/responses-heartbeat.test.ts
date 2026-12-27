import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { applyMetricsSchema, applySchema } from "@bound/core";
import type { BackendCapabilities, BackendConfig, LLMBackend, StreamChunk } from "@bound/llm";
import { AnthropicDriver, LLMError, ModelRouter } from "@bound/llm";
import { TypedEventEmitter } from "@bound/shared";
import { createResponsesRoutes, SseEmitter } from "../routes/responses";

// #997: every driver sends a heartbeat before it contacts the provider. These
// tests run the real route over a real Anthropic driver with a scripted fetch,
// so the heartbeat arrives the way it does in production.

const SITE_ID = "site-test";
const CAPS: BackendCapabilities = {
	streaming: true,
	tool_use: true,
	system_prompt: true,
	prompt_caching: false,
	vision: false,
	extended_thinking: false,
	max_context: 128_000,
};
const RETENTION = "data retention mode 'default' is not available for this model";

const frame = (data: { type: string } & Record<string, unknown>) =>
	`event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`;
const START = frame({
	type: "message_start",
	message: {
		id: "msg_1",
		type: "message",
		role: "assistant",
		model: "m1",
		content: [],
		stop_reason: null,
		usage: { input_tokens: 10, output_tokens: 1 },
	},
});
const block = (content_block: Record<string, unknown>, delta: Record<string, unknown>) =>
	frame({ type: "content_block_start", index: 0, content_block }) +
	frame({ type: "content_block_delta", index: 0, delta });
const TEXT = block({ type: "text", text: "" }, { type: "text_delta", text: "partial" });
const THINKING = block(
	{ type: "thinking", thinking: "", signature: "" },
	{ type: "thinking_delta", thinking: "partial" },
);
const TOOL = block(
	{ type: "tool_use", id: "call_1", name: "partial", input: {} },
	{ type: "input_json_delta", partial_json: "{" },
);
const END =
	frame({ type: "content_block_stop", index: 0 }) +
	frame({
		type: "message_delta",
		delta: { stop_reason: "end_turn" },
		usage: { output_tokens: 7 },
	}) +
	frame({ type: "message_stop" });
const errorFrame = (type: string, message: string) =>
	frame({ type: "error", error: { type, message } });

const sse = (body: string) => () =>
	new Response(body, { headers: { "content-type": "text/event-stream" } });
const ok = sse(START + TEXT + END);
const fail =
	(status: number, message = "No", headers: Record<string, string> = {}) =>
	() =>
		Response.json(
			{ type: "error", error: { type: "api_error", message } },
			{ status, headers: { ...headers } },
		);

/** A real driver whose n-th provider call gets the n-th reply; the last one repeats. */
function driver(...replies: Array<() => Response>) {
	const state = { calls: 0 };
	const backend = new AnthropicDriver({
		apiKey: "test",
		model: "m1",
		contextWindow: 128_000,
		fetch: (async () =>
			replies[Math.min(state.calls++, replies.length - 1)]()) as unknown as typeof fetch,
	});
	return { backend, state };
}

function routerOf(...backends: LLMBackend[]): ModelRouter {
	const ids = backends.map((_, i) => `route-${i}`);
	return new ModelRouter(
		new Map(backends.map((b, i) => [ids[i], b])),
		"route-0",
		new Map(ids.map((id) => [id, CAPS])),
		new Map<string, BackendConfig>(
			ids.map((id) => [id, { id, provider: "anthropic", model: "m1", logicalModel: "m1" }]),
		),
	);
}

let db: Database;
let delays: number[];
let onWait: (() => void) | undefined;
let timers: ReturnType<typeof spyOn>;
const realSetTimeout = globalThis.setTimeout;
const bus = new TypedEventEmitter();

beforeEach(() => {
	db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	delays = [];
	onWait = undefined;
	// Every timer fires at once; `delays` keeps the retry waits that were asked for.
	timers = spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms = 0) => {
		if (ms >= 1_000) {
			delays.push(ms);
			onWait?.();
		}
		return realSetTimeout(run, 0);
	}) as unknown as typeof setTimeout);
});
afterEach(() => {
	timers.mockRestore();
	db.close();
});

function post(router: ModelRouter, extra: Record<string, unknown> = {}, signal?: AbortSignal) {
	return createResponsesRoutes(db, router, bus, SITE_ID).request("/", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ input: "hi", model: "m1", ...extra }),
		signal,
	});
}

const usageRows = () =>
	db
		.query<{ status: string; model_id: string; tokens_in: number }, []>(
			"SELECT status, model_id, tokens_in FROM api_usage",
		)
		.all();
const count = (text: string, part: string) => text.split(part).length - 1;

describe("a local driver's heartbeat (#997)", () => {
	it.each([503, 429])("does not stop the retry after a %i", async (status) => {
		const { backend, state } = driver(fail(status), ok);
		const res = await post(routerOf(backend));
		expect(state.calls).toBe(2);
		expect(res.status).toBe(200);
		expect(count(await res.text(), "partial")).toBe(1);
		expect(usageRows()).toMatchObject([{ status: "ok", tokens_in: 10 }]);
	});

	it("stops after two retries and records the request once", async () => {
		const { backend, state } = driver(fail(503));
		const res = await post(routerOf(backend));
		expect(state.calls).toBe(3);
		expect(res.status).toBe(502);
		expect(usageRows()).toMatchObject([{ status: "error", tokens_in: 0 }]);
	});

	it("retries an error frame that comes before any output", async () => {
		const { backend, state } = driver(
			sse(START + errorFrame("overloaded_error", "Overloaded")),
			ok,
		);
		const res = await post(routerOf(backend));
		expect(state.calls).toBe(2);
		expect(count(await res.text(), "partial")).toBe(1);
	});

	it("streams only the successful attempt", async () => {
		const { backend, state } = driver(fail(503), ok);
		const res = await post(routerOf(backend), { stream: true });
		const text = await res.text();
		expect(state.calls).toBe(2);
		expect(count(text, "event: response.created")).toBe(1);
		expect(count(text, "event: response.output_text.delta")).toBe(1);
		expect(count(text, "event: response.completed")).toBe(1);
		expect(text).not.toContain("response.failed");
	});

	it.each([
		["text", TEXT],
		["thinking", THINKING],
		["a tool call", TOOL],
	])("leaves %s as output that prevents a retry", async (_name, output) => {
		const { backend, state } = driver(
			sse(START + output + errorFrame("overloaded_error", "Overloaded")),
			ok,
		);
		const res = await post(routerOf(backend), { stream: true });
		const text = await res.text();
		expect(text).toContain("partial");
		expect(text).toContain("event: response.failed");
		expect(text).not.toContain("event: response.completed");
		expect(state.calls).toBe(1);
	});

	it("does not stop the failover to another route", async () => {
		const bad = driver(fail(400, RETENTION));
		const good = driver(ok);
		const router = routerOf(bad.backend, good.backend);
		const res = await post(router);
		expect(res.status).toBe(200);
		expect([bad.state.calls, good.state.calls]).toEqual([1, 1]);
		expect(router.getRouteHealthState("route-0").status).toBe("backoff");
		expect(usageRows()).toMatchObject([{ status: "ok", model_id: "route-1" }]);
	});

	it.each([
		["text", TEXT],
		["thinking", THINKING],
		["a tool call", TOOL],
	])("leaves %s as output that prevents the failover", async (_name, output) => {
		const bad = driver(sse(START + output + errorFrame("invalid_request_error", RETENTION)));
		const good = driver(ok);
		const res = await post(routerOf(bad.backend, good.backend), { stream: true });
		expect(await res.text()).toContain("event: response.failed");
		expect(good.state.calls).toBe(0);
	});

	it("does not end the keepalive of a streaming response", async () => {
		let tick: (() => Promise<void>) | undefined;
		const intervals = spyOn(globalThis, "setInterval").mockImplementation(((
			run: () => Promise<void>,
		) => {
			tick = run;
			return 0;
		}) as unknown as typeof setInterval);
		const events: string[] = [];
		const inProgress = () => events.filter((e) => e === "response.in_progress").length;
		const seen: number[] = [];
		const emitter = new SseEmitter(
			{ writeSSE: async ({ event }) => void events.push(event ?? "") },
			"m1",
			{ tools: [], toolChoice: "auto", parallelToolCalls: true },
		);
		try {
			await emitter.run(
				(async function* (): AsyncIterable<StreamChunk> {
					yield { type: "heartbeat" };
					await tick?.();
					seen.push(inProgress());
					yield { type: "text", content: "x" };
					await tick?.();
					seen.push(inProgress());
				})(),
			);
		} finally {
			intervals.mockRestore();
		}
		expect(seen).toEqual([2, 2]);
	});
});

describe("a retry that must not happen (#997)", () => {
	it("sends one request for a half-open trial and counts one failure", async () => {
		const { backend, state } = driver(fail(503));
		const router = routerOf(backend);
		router.recordRouteFailure("route-0", { errorKind: "rate_limit", retryAfterMs: 0 });
		expect(router.getRouteHealthState("route-0").status).toBe("half_open");
		await post(router);
		expect(state.calls).toBe(1);
		expect(router.getRouteHealthState("route-0")).toMatchObject({
			status: "backoff",
			consecutive_failures: 2,
		});
	});

	it("stops when another request cools the route down during the wait", async () => {
		const { backend, state } = driver(fail(503), ok);
		const router = routerOf(backend);
		onWait = () => router.recordRouteFailure("route-0", { errorKind: "server" });
		const res = await post(router);
		expect(delays).toHaveLength(1);
		expect(state.calls).toBe(1);
		expect(res.status).toBe(502);
	});

	it("stops when the client disconnects during the wait", async () => {
		const { backend, state } = driver(fail(503), ok);
		const client = new AbortController();
		onWait = () => queueMicrotask(() => client.abort());
		await post(routerOf(backend), {}, client.signal);
		expect(delays).toHaveLength(1);
		expect(state.calls).toBe(1);
		expect(usageRows()).toMatchObject([{ status: "aborted" }]);
	});
});

describe("the status of a failed non-streaming request (#997)", () => {
	const SECRET = "Limit reached for organization org-secret";

	it.each([
		["a short stated wait", { "retry-after": "5" }, "5", 3],
		["a long stated wait", { "retry-after": "3600" }, "3600", 1],
		["no stated wait", {}, null, 3],
	])("is 429 for a rate limit with %s", async (_name, headers, retryAfter, calls) => {
		const { backend, state } = driver(fail(429, SECRET, headers as Record<string, string>));
		const res = await post(routerOf(backend));
		expect(res.status).toBe(429);
		expect(res.headers.get("retry-after")).toBe(retryAfter);
		expect(state.calls).toBe(calls);
		const text = await res.text();
		expect(JSON.parse(text).error).toMatchObject({
			type: "rate_limit_error",
			code: "rate_limit_exceeded",
		});
		expect(text).not.toContain("org-secret");
		expect(text).not.toContain("anthropic");
	});

	it.each([
		[413, "Request too large", 413, "invalid_request_error"],
		[413, "Prompt is too long", 400, "invalid_request_error"],
		[401, "Bad key", 502, "server_error"],
		[400, "Bad request", 502, "server_error"],
	])("maps an upstream %i (%s) to %i", async (status, message, expected, type) => {
		const { backend, state } = driver(fail(status, message));
		const res = await post(routerOf(backend));
		expect(res.status).toBe(expected);
		expect((await res.json()).error.type).toBe(type);
		expect(state.calls).toBe(1);
	});

	it("is 400 for a prompt that only the error code calls too long", async () => {
		const { backend } = driver(() =>
			Response.json(
				{ type: "error", error: { type: "context_length_exceeded", message: "No" } },
				{ status: 400 },
			),
		);
		expect((await post(routerOf(backend))).status).toBe(400);
	});
});

describe("a relayed heartbeat (#997)", () => {
	const requests = () =>
		db
			.query<{ stream_id: string; target_site_id: string }, []>(
				"SELECT stream_id, target_site_id FROM durable_work WHERE kind = 'inference' ORDER BY rowid",
			)
			.all();

	async function request(index: number) {
		const deadline = Date.now() + 5_000;
		while (requests().length <= index) {
			if (Date.now() > deadline) throw new Error(`no relay request ${index}`);
			await new Promise((resolve) => realSetTimeout(resolve, 5));
		}
		return requests()[index];
	}

	function write(streamId: string, source: string, kind: string, seq: number, payload: unknown) {
		const now = new Date().toISOString();
		db.run(
			`INSERT INTO durable_work (id, target_site_id, kind, payload, idempotency_key, claim_state, attempt_count, created_at, expires_at, received_at, stream_id, source_site)
			 VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?, ?, ?)`,
			[
				`${streamId}-${kind}-${seq}`,
				SITE_ID,
				kind,
				JSON.stringify(payload),
				`stream:${streamId}:${kind}:${seq}`,
				now,
				new Date(Date.now() + 300_000).toISOString(),
				now,
				streamId,
				source,
			],
		);
		bus.emit("relay:inbox", { stream_id: streamId, kind });
	}

	/** Run a real driver on the peer and send every chunk, the heartbeat included. */
	async function serve(index: number, backend: LLMBackend) {
		const { stream_id, target_site_id } = await request(index);
		let seq = 0;
		try {
			for await (const chunk of backend.chat({
				model: "m1",
				messages: [{ role: "user", content: "hi" }],
			})) {
				write(stream_id, target_site_id, "stream_chunk", seq, { seq, chunks: [chunk] });
				seq++;
				// Let the route read the chunk before the next one arrives.
				await new Promise((resolve) => realSetTimeout(resolve, 5));
			}
			write(stream_id, target_site_id, "stream_end", seq, { seq, chunks: [] });
		} catch (error) {
			const { message, provider, statusCode, retryAfterMs } = error as LLMError;
			expect(error).toBeInstanceOf(LLMError);
			write(stream_id, target_site_id, "error", seq, {
				error: message,
				retriable: false,
				provider,
				status_code: statusCode,
				retry_after_ms: retryAfterMs,
			});
		}
		return target_site_id;
	}

	function remoteRouter(...peers: string[]): ModelRouter {
		const now = new Date().toISOString();
		for (const peer of peers) {
			const model = { id: "m1", route_id: `${peer}:a:m1`, logical_model: "m1", capabilities: CAPS };
			db.run(
				"INSERT INTO hosts (site_id, host_name, models, deleted, online_at, modified_at, work_spool_capable) VALUES (?, ?, ?, 0, ?, ?, 1)",
				[peer, `${peer}.local`, JSON.stringify([model]), now, now],
			);
		}
		const router = new ModelRouter(new Map(), "other");
		router.addDynamicBackend("other", driver(ok).backend, CAPS);
		return router;
	}

	it("does not stop the retry", async () => {
		const { backend } = driver(fail(503), ok);
		const pending = post(remoteRouter("peer-a"));
		await serve(0, backend);
		await serve(1, backend);
		const res = await pending;
		expect(res.status).toBe(200);
		expect(count(await res.text(), "partial")).toBe(1);
	});

	it("does not stop the failover", async () => {
		const pending = post(remoteRouter("peer-a", "peer-b"));
		expect(await serve(0, driver(fail(400, RETENTION)).backend)).toBe("peer-a");
		expect(await serve(1, driver(ok).backend)).toBe("peer-b");
		expect((await pending).status).toBe(200);
	});

	it("leaves output that prevents a retry", async () => {
		const { backend } = driver(sse(START + TEXT + errorFrame("overloaded_error", "Overloaded")));
		const pending = post(remoteRouter("peer-a"));
		await serve(0, backend);
		expect((await pending).status).toBe(502);
		expect(requests()).toHaveLength(1);
	});

	it("keeps the 429 and its stated wait", async () => {
		const { backend } = driver(fail(429, "No", { "retry-after": "3600" }));
		const pending = post(remoteRouter("peer-a"));
		await serve(0, backend);
		const res = await pending;
		expect(res.status).toBe(429);
		expect(res.headers.get("retry-after")).toBe("3600");
	});
});
