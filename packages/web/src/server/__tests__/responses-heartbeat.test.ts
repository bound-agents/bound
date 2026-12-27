import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { applyMetricsSchema, applySchema } from "@bound/core";
import type { BackendCapabilities, BackendConfig, LLMBackend, StreamChunk } from "@bound/llm";
import {
	AnthropicDriver,
	BedrockDriver,
	ChatGptOAuthDriver,
	createLoggingFetch,
	GitHubCopilotDriver,
	type LLMError,
	ModelRouter,
	OpenAICompatibleDriver,
} from "@bound/llm";
import { type Logger, TypedEventEmitter } from "@bound/shared";
import { llmErrorRelayMetadata } from "../../../../agent/src/relay-processor";
import {
	createResponsesRoutes,
	inputToMessages,
	SseEmitter,
	waitForRetry,
} from "../routes/responses";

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
function driver(...replies: Array<() => Response | Promise<Response>>) {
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
/** The retry waits the route asked for. No other timer in the process is counted (#1004). */
let delays: number[];
let onWait: (() => void) | undefined;
const wait: typeof waitForRetry = (ms, signal) => {
	delays.push(ms);
	onWait?.();
	return waitForRetry(0, signal);
};
const bus = new TypedEventEmitter();

beforeEach(() => {
	db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	delays = [];
	onWait = undefined;
});
afterEach(() => {
	db.close();
});

const routes = (router: ModelRouter, logger?: Logger) =>
	createResponsesRoutes(db, router, bus, SITE_ID, logger, undefined, undefined, undefined, wait);

function post(router: ModelRouter, extra: Record<string, unknown> = {}, signal?: AbortSignal) {
	return routes(router).request("/", {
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
/** Put a route past its backoff, so the next request is its trial. */
const halfOpen = (router: ModelRouter, key = "route-0") => {
	router.recordRouteFailure(key, { errorKind: "rate_limit", retryAfterMs: 0 });
	expect(router.getRouteHealthState(key).status).toBe("half_open");
};
const BUSY = { status: "half_open", trial_in_flight: true };
const FREE = { status: "half_open", trial_in_flight: false };
/** Another request takes the route's trial while this one is still running. */
const claimElsewhere = (router: ModelRouter, key = "route-0") => {
	halfOpen(router, key);
	expect(router.canTrialRoute(key, { coldOrNewThread: true, claim: true })).toBe(true);
};
const fileInput = (mediaType: string) => [
	{
		role: "user" as const,
		content: [
			{ type: "input_text", text: "read" },
			{ type: "input_file", filename: "f", file_data: `data:${mediaType};base64,YSxi` },
		],
	},
];

const compatible = (baseUrl: string, fetchImpl?: typeof fetch) =>
	new OpenAICompatibleDriver({
		apiKey: "test",
		model: "m1",
		contextWindow: 128_000,
		baseUrl,
		...(fetchImpl && { fetch: fetchImpl }),
	});
/** A real driver whose 200 stream opens with an error frame. */
const errorStream = (message: string) =>
	compatible("http://127.0.0.1:1/v1", (async () =>
		sse(
			`data: ${JSON.stringify({ error: { message, type: "invalid_request_error", code: null } })}\n\n`,
		)()) as unknown as typeof fetch);
/** Caller text a provider may repeat, in the words of a connection or credential failure. */
const QUOTES = [
	'Tool "timed out" not found',
	"Tool http2 not found",
	"Tool fetch failed not found",
	"getaddrinfo ENOTFOUND is not a tool",
	"certificate has expired is not a tool",
];
/** A real `copilot-auto` driver whose session request gets this status. */
const copilotAuto = (status: number) =>
	new GitHubCopilotDriver({
		tokenManager: {
			getAccessToken: async () => "token",
			forceRefresh: async () => false,
		} as never,
		model: "auto",
		contextWindow: 128_000,
		account: { chatEnabled: true, apiEndpoint: "https://api.individual.githubcopilot.com" },
		fetch: (async () =>
			new Response("usage limit reached, request timed out", {
				status,
			})) as unknown as typeof fetch,
	});
const COPILOT = [
	[400, false],
	[401, true],
	[429, true],
	[503, true],
] as const;
/** The Responses SDK gives an error code it does not know, such as this one, a 500. */
const badImage = () =>
	new ChatGptOAuthDriver({
		model: "m1",
		contextWindow: 128_000,
		tokenManager: { getAccessToken: async () => "t", getAccountId: async () => "a" } as never,
		fetch: (async () =>
			sse(
				`data: ${JSON.stringify({ type: "error", sequence_number: 0, code: "image_parse_error", message: "Bad image", param: null })}\n\n`,
			)()) as unknown as typeof fetch,
	});

const CONNECTIONS = [
	"refused",
	"dns",
	"tls",
	"reset",
	"reset after the headers",
	"header deadline",
] as const;
/** Run with a real driver over a connection that really fails this way. */
async function withConnection(
	kind: (typeof CONNECTIONS)[number],
	run: (backend: LLMBackend) => Promise<void>,
) {
	const HEAD =
		"HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ntransfer-encoding: chunked\r\n\r\n5\r\n: hi\n\r\n";
	const server = Bun.listen({
		port: 0,
		hostname: "127.0.0.1",
		socket: {
			data(socket) {
				if (kind === "reset") socket.terminate();
				else if (kind === "tls") socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
				else if (kind === "reset after the headers") {
					socket.write(HEAD);
					setTimeout(() => socket.terminate(), 20);
				}
			},
		},
	});
	const origin = `127.0.0.1:${server.port}`;
	if (kind === "refused") server.stop(true);
	const quiet = { isLevelEnabled: () => false } as unknown as Parameters<
		typeof createLoggingFetch
	>[0];
	try {
		await run(
			kind === "header deadline"
				? compatible(`http://${origin}/v1`, createLoggingFetch(quiet, "m", 50))
				: kind === "dns"
					? // What fetch raises for an unknown name, without asking a resolver (#1003).
						compatible("http://bound-test.invalid/v1", (() =>
							Promise.reject(
								Object.assign(new TypeError("getaddrinfo ENOTFOUND bound-test.invalid"), {
									code: "ENOTFOUND",
									errno: -3008,
									syscall: "getaddrinfo",
								}),
							)) as unknown as typeof fetch)
					: compatible(`${kind === "tls" ? "https" : "http"}://${origin}/v1`),
		);
	} finally {
		server.stop(true);
	}
}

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

	it("counts only the retry wait, not another long timer (#1004)", async () => {
		const { backend, state } = driver(() => {
			clearTimeout(setTimeout(() => {}, 60_000));
			return fail(503)();
		}, ok);
		await post(routerOf(backend));
		expect(delays).toHaveLength(1);
		expect(state.calls).toBe(2);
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

	it("sends one request for a trial even when another request restores the route (#1000)", async () => {
		let router: ModelRouter | undefined;
		const { backend, state } = driver(() => {
			router?.recordRouteSuccess("route-0");
			return fail(503)();
		});
		router = routerOf(backend);
		halfOpen(router);
		await post(router);
		expect(state.calls).toBe(1);
	});

	it("stops when another request's trial starts during the wait (#1000)", async () => {
		const { backend, state } = driver(fail(503), ok);
		const router = routerOf(backend);
		onWait = () => {
			halfOpen(router);
			router.canTrialRoute("route-0", { coldOrNewThread: true, claim: true });
		};
		await post(router);
		expect(delays).toHaveLength(1);
		expect(state.calls).toBe(1);
	});

	it("leaves another request's trial claimed when the client disconnects (#1000)", async () => {
		const { backend } = driver(fail(503), ok);
		const router = routerOf(backend);
		const client = new AbortController();
		onWait = () => {
			halfOpen(router);
			router.canTrialRoute("route-0", { coldOrNewThread: true, claim: true });
			queueMicrotask(() => client.abort());
		};
		await post(router, {}, client.signal);
		expect(router.getRouteHealthState("route-0")).toMatchObject(BUSY);
	});
});

describe("local route health (#1000)", () => {
	const health = (router: ModelRouter) => router.getRouteHealthState("route-0");

	it("restores a route whose trial succeeds", async () => {
		const router = routerOf(driver(ok).backend);
		halfOpen(router);
		expect((await post(router)).status).toBe(200);
		expect(health(router).status).toBe("healthy");
	});

	it("frees the trial when the client disconnects", async () => {
		const client = new AbortController();
		const router = routerOf(
			driver(() => {
				client.abort();
				return fail(503)();
			}).backend,
		);
		halfOpen(router);
		await post(router, {}, client.signal);
		expect(health(router)).toMatchObject(FREE);
	});

	it.each([false, true])("counts a failed request once (stream: %p)", async (stream) => {
		const { backend, state } = driver(fail(503));
		const router = routerOf(backend);
		await (await post(router, { stream })).text();
		expect(state.calls).toBe(3);
		expect(health(router)).toMatchObject({
			status: "backoff",
			consecutive_failures: 1,
			last_error_kind: "server",
		});
		const next = await post(router);
		expect(state.calls).toBe(3);
		expect(next.status).toBe(503);
		expect(Number(next.headers.get("retry-after"))).toBeWithin(25, 31);
	});

	it("holds a rate-limited route until the stated reset", async () => {
		const router = routerOf(driver(fail(429, "No", { "retry-after": "3600" })).backend);
		await post(router);
		expect(health(router)).toMatchObject({ status: "backoff", reset_backed: true });
	});

	it("does not count a failure that a retry recovers from", async () => {
		const router = routerOf(driver(fail(503), ok).backend);
		await post(router);
		expect(health(router).status).toBe("healthy");
	});

	it("does not count a disconnect during the wait", async () => {
		const router = routerOf(driver(fail(503)).backend);
		const client = new AbortController();
		onWait = () => queueMicrotask(() => client.abort());
		await post(router, {}, client.signal);
		expect(health(router).status).toBe("healthy");
	});

	it.each([
		[400, "Bad request"],
		[400, "Prompt is too long"],
		[404, "No such tool"],
		[413, "Too large"],
	])("does not blame a healthy route for a %i (%s)", async (status, message) => {
		const router = routerOf(driver(fail(status, message)).backend);
		await post(router);
		expect(health(router).status).toBe("healthy");
	});

	it.each([
		{ max_output_tokens: -1 },
		{ input: [{ type: "function_call_output", call_id: "c", output: "x" }] },
	])("does not blame a healthy route for a request that was never sent: %j", async (extra) => {
		const { backend, state } = driver(ok);
		const router = routerOf(backend);
		const res = await post(router, extra);
		expect(state.calls).toBe(0);
		expect(health(router).status).toBe("healthy");
		expect(res.status).toBe(400);
	});

	it.each([
		["backs off after a 401 when no refresh works", false, "backoff"],
		["keeps the route when a refresh works", true, "healthy"],
	])("%s", async (_name, refreshed, expected) => {
		const { backend } = driver(fail(401, "Bad key"), ok);
		const refreshAuth = mock(async () => refreshed);
		const router = routerOf(Object.assign(backend, { refreshAuth }));
		await post(router);
		expect(refreshAuth).toHaveBeenCalledTimes(1);
		expect(health(router).status).toBe(expected);
	});

	describe("a rejected credential (#1003)", () => {
		const setup = (refresh: () => Promise<boolean>, ...replies: Parameters<typeof driver>) => {
			const { backend, state } = driver(...replies);
			const refreshAuth = mock(refresh);
			return {
				state,
				refreshAuth,
				router: routerOf(Object.assign(backend, { refreshAuth })),
			};
		};
		const works = async () => true;

		it.each([401, 403])("is replaced after a %i and the request sent once more", async (status) => {
			const { router, state, refreshAuth } = setup(works, fail(status), ok);
			expect((await post(router)).status).toBe(200);
			expect(state.calls).toBe(2);
			expect(refreshAuth).toHaveBeenCalledTimes(1);
			expect(health(router).status).toBe("healthy");
		});

		it("pauses the route when the new credential is rejected too", async () => {
			const { router, state, refreshAuth } = setup(works, fail(401));
			expect((await post(router)).status).toBe(502);
			expect(state.calls).toBe(2);
			expect(refreshAuth).toHaveBeenCalledTimes(1);
			expect(health(router)).toMatchObject({ status: "backoff", consecutive_failures: 1 });
		});

		it("is replaced once for requests rejected together", async () => {
			const replies = [...Array.from({ length: 5 }, () => fail(401)), ok];
			const { router, state, refreshAuth } = setup(works, ...replies);
			const all = await Promise.all(Array.from({ length: 5 }, () => post(router)));
			expect(all.map((res) => res.status)).toEqual([200, 200, 200, 200, 200]);
			expect(refreshAuth).toHaveBeenCalledTimes(1);
			expect(state.calls).toBe(10);
		});

		it("does not wait past the deadline for a refresh", async () => {
			const { router, state } = setup(() => new Promise(() => {}), fail(401));
			// Only the refresh deadline fires early. If it were never set, the request would hang.
			const realSetTimeout = globalThis.setTimeout;
			const timers = spyOn(globalThis, "setTimeout").mockImplementation(((
				run: () => void,
				ms = 0,
			) => realSetTimeout(run, ms === 30_000 ? 0 : ms)) as unknown as typeof setTimeout);
			try {
				expect((await post(router)).status).toBe(502);
			} finally {
				timers.mockRestore();
			}
			expect(delays).toEqual([]);
			expect(state.calls).toBe(1);
			expect(health(router).status).toBe("backoff");
		});

		it("stops when the client disconnects during a refresh", async () => {
			const client = new AbortController();
			const { router, state } = setup(async () => {
				client.abort();
				return true;
			}, fail(401));
			await post(router, {}, client.signal);
			expect(state.calls).toBe(1);
			expect(health(router).status).toBe("healthy");
			expect(usageRows()).toMatchObject([{ status: "aborted" }]);
		});

		it("is replaced during a trial, which then restores the route", async () => {
			const { router, state } = setup(works, fail(401), ok);
			halfOpen(router);
			expect((await post(router)).status).toBe(200);
			expect(state.calls).toBe(2);
			expect(health(router).status).toBe("healthy");
		});

		it.each([401, 503])("counts a trial once when the second call gets a %i", async (status) => {
			const { router, state, refreshAuth } = setup(works, fail(401), fail(status));
			halfOpen(router);
			expect((await post(router)).status).toBe(502);
			expect(state.calls).toBe(2);
			expect(refreshAuth).toHaveBeenCalledTimes(1);
			expect(health(router)).toMatchObject({ status: "backoff", consecutive_failures: 2 });
		});

		it("is not used for a second call once another request has the trial", async () => {
			let router: ModelRouter | undefined;
			const made = setup(
				async () => {
					if (router) claimElsewhere(router);
					return true;
				},
				fail(401),
				ok,
			);
			router = made.router;
			halfOpen(router);
			expect((await post(router)).status).toBe(502);
			expect(made.state.calls).toBe(1);
			expect(health(router)).toMatchObject(BUSY);
		});

		it("does not send the request again after output", async () => {
			const { router, state } = setup(
				works,
				sse(START + TEXT + errorFrame("authentication_error", "expired")),
				ok,
			);
			await post(router);
			expect(state.calls).toBe(1);
		});
	});

	it("does not blame a reloaded backend for the old one's failure (#1003)", async () => {
		const { router, pending, reply } = await inFlight();
		router.reload({
			default: "route-0",
			backends: [
				{
					id: "route-0",
					provider: "openai-compatible",
					model: "m1",
					baseUrl: "http://127.0.0.1:1/v1",
					apiKey: "test",
					contextWindow: 128_000,
				},
			],
		});
		reply.resolve(fail(400, RETENTION)());
		await pending;
		expect(health(router).status).toBe("healthy");
	});

	describe("a request that no provider saw", () => {
		let calls = 0;
		const noFetch = (async () => {
			calls++;
			return ok();
		}) as unknown as typeof fetch;
		const base = { model: "m1", contextWindow: 128_000, fetch: noFetch };
		const drivers = {
			anthropic: () => new AnthropicDriver({ ...base, apiKey: "test" }),
			bedrock: () => new BedrockDriver({ ...base, region: "us-east-1" }),
			compatible: () =>
				new OpenAICompatibleDriver({ ...base, apiKey: "test", baseUrl: "http://127.0.0.1:1/v1" }),
			chatgpt: () => new ChatGptOAuthDriver({ ...base, tokenManager: {} as never }),
		};

		it.each([
			["anthropic", "text/csv"],
			["bedrock", "application/zip"],
			["compatible", "application/zip"],
			["chatgpt", "application/zip"],
			["chatgpt", "audio/wav"],
		] as const)("is a 400 and does not pause the %s route: %s", async (name, mediaType) => {
			calls = 0;
			const router = routerOf(drivers[name]());
			const res = await post(router, { input: fileInput(mediaType) });
			expect(calls).toBe(0);
			expect(health(router).status).toBe("healthy");
			expect(res.status).toBe(400);
			expect((await res.json()).error.type).toBe("invalid_request_error");
		});

		it("frees the trial it held", async () => {
			const router = routerOf(drivers.anthropic());
			halfOpen(router);
			await post(router, { input: fileInput("text/csv") });
			expect(health(router)).toMatchObject(FREE);
		});
	});

	it.each([
		["an unknown error", new Error("boom"), "healthy"],
		["a type error", new TypeError("x.map is not a function"), "healthy"],
		[
			"a refused connection",
			Object.assign(new Error("Unable to connect. Is the computer able to access the url?"), {
				code: "ConnectionRefused",
			}),
			"backoff",
		],
		["an expired certificate", new Error("certificate has expired"), "backoff"],
		["a failed credential", new Error("AWS credential refresh failed (x)"), "backoff"],
	])("after %s without a status (%s) leaves the route %s", async (_name, error, expected) => {
		const { backend } = driver(() => Promise.reject(error));
		const router = routerOf(backend);
		expect((await post(router)).status).toBe(502);
		expect(health(router).status).toBe(expected);
	});

	it.each(CONNECTIONS)("pauses the route after a real connection failure: %s", async (kind) => {
		await withConnection(kind, async (backend) => {
			const router = routerOf(backend);
			expect((await post(router)).status).toBe(502);
			expect(health(router).status).toBe("backoff");
		});
	});

	it.each(QUOTES)("does not pause for a stream error that says: %s", async (message) => {
		const router = routerOf(errorStream(message));
		await post(router);
		expect(health(router).status).toBe("healthy");
		halfOpen(router);
		await post(router);
		expect(health(router)).toMatchObject(FREE);
	});

	it.each(COPILOT)(
		"after a %i from the Copilot auto session, pauses: %p",
		async (status, pauses) => {
			const router = routerOf(copilotAuto(status));
			await post(router);
			expect(health(router).status).toBe(pauses ? "backoff" : "healthy");
		},
	);

	it("does not pause for an error code the SDK turns into a 500", async () => {
		const router = routerOf(badImage());
		await post(router);
		expect(health(router).status).toBe("healthy");
	});

	it.each([
		[
			"tool_choice",
			{
				tools: [{ type: "function", name: "a" }],
				tool_choice: { type: "function", name: RETENTION },
			},
		],
		["reasoning.effort", { reasoning: { effort: RETENTION } }],
		[
			"escaped tool arguments",
			{
				input: [
					{ role: "user", content: "hi" },
					{
						type: "function_call",
						call_id: "c",
						name: "a",
						arguments: JSON.stringify({ x: RETENTION }).replaceAll(" ", "\\u0020"),
					},
					{ type: "function_call_output", call_id: "c", output: "x" },
				],
			},
		],
	])("does not pause a route whose provider quotes the caller's %s", async (_name, extra) => {
		const { backend, state } = driver(fail(400, `'${RETENTION}' is not valid`));
		const router = routerOf(backend);
		await post(router, extra);
		expect(state.calls).toBe(1);
		expect(health(router).status).toBe("healthy");
	});

	it("orders a failed retry by when it was sent (#1003)", async () => {
		const { backend } = driver(fail(503));
		const router = routerOf(backend);
		let between: ReturnType<ModelRouter["openRouteRequest"]> | undefined;
		onWait = () => {
			between ??= router.openRouteRequest({ keys: ["route-0"], backend });
		};
		await post(router);
		expect(health(router).status).toBe("backoff");
		// Sent before the call that failed last, so it proves nothing about the route now.
		between?.recordRouteSuccess("route-0");
		expect(health(router).status).toBe("backoff");
	});

	it("counts ten parallel failures as one", async () => {
		const router = routerOf(driver(fail(503)).backend);
		await Promise.all(Array.from({ length: 10 }, () => post(router)));
		expect(health(router)).toMatchObject({ status: "backoff", consecutive_failures: 1 });
	});

	/** A request whose provider call has started and answers when told to. */
	async function inFlight(prepare?: (router: ModelRouter) => void, signal?: AbortSignal) {
		const started = Promise.withResolvers<void>();
		const reply = Promise.withResolvers<Response>();
		const router = routerOf(
			driver(() => {
				started.resolve();
				return reply.promise;
			}).backend,
		);
		prepare?.(router);
		const pending = post(router, {}, signal);
		await started.promise;
		return { router, pending, reply };
	}

	it.each([
		["failure", fail(400, RETENTION)],
		["success", ok],
	])("leaves another request's trial alone after a late %s", async (_name, answer) => {
		const { router, pending, reply } = await inFlight();
		claimElsewhere(router);
		const trial = health(router);
		reply.resolve(answer());
		await pending;
		expect(health(router)).toBe(trial);
	});

	it.each([
		["failure", fail(503)],
		["success", ok],
		["rejected request", fail(400)],
	])("does not settle a newer trial after losing its own (%s)", async (_name, answer) => {
		const { router, pending, reply } = await inFlight(halfOpen);
		claimElsewhere(router);
		const trial = health(router);
		reply.resolve(answer());
		await pending;
		expect(health(router)).toBe(trial);
	});

	it("does not end a pause that began after the request", async () => {
		const { router, pending, reply } = await inFlight();
		router.recordRouteFailure("route-0", { errorKind: "rate_limit", retryAfterMs: 3_600_000 });
		reply.resolve(ok());
		expect((await pending).status).toBe(200);
		expect(health(router).status).toBe("backoff");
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

	it.each([
		[400, "Input is too long for requested model.", 400, "invalid_request_error"],
		[402, "Usage limit reached for org-secret", 429, "rate_limit_exceeded"],
		[429, "Limit reached for org-secret", 429, "rate_limit_exceeded"],
	])("maps an upstream %i (%s) to %i, or its code when streaming (#1000)", async (...args) => {
		const [status, message, expected, code] = args;
		const reply = () => routerOf(driver(fail(status, message)).backend);
		const res = await post(reply());
		expect(res.status).toBe(expected);
		const streamed = await (await post(reply(), { stream: true })).text();
		expect(streamed).toContain(`"code":"${code}"`);
		expect((await res.text()) + streamed).not.toContain("org-secret");
	});

	it.each([401, 403, 404, 500, 503])(
		"keeps the provider's text of a %i in the log only (#1000)",
		async (status) => {
			const error = mock((..._args: unknown[]) => {});
			const logger = { debug() {}, info() {}, warn() {}, error };
			for (const stream of [false, true]) {
				const router = routerOf(driver(fail(status, "Denied for org-secret")).backend);
				const res = await routes(router, logger).request("/", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ input: "hi", model: "m1", stream }),
				});
				const text = await res.text();
				expect(text).toContain("server_error");
				expect(text).not.toContain("org-secret");
			}
			expect(error).toHaveBeenCalledTimes(2);
			expect(JSON.stringify(error.mock.calls)).toContain("org-secret");
		},
	);

	it.each([401, 403, 500, 502])(
		"does not turn a %i into a 400 because its text names the context window (#1003)",
		async (status) => {
			const router = routerOf(
				driver(fail(status, "context window service failed for org-secret")).backend,
			);
			const res = await post(router);
			expect(res.status).toBe(502);
			expect(await res.text()).not.toContain("org-secret");
		},
	);

	it("keeps the reason a provider rejects the request (#1000)", async () => {
		const router = routerOf(driver(fail(400, "tools.0.name: too long")).backend);
		expect(await (await post(router)).text()).toContain("tools.0.name: too long");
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
			await new Promise((resolve) => setTimeout(resolve, 5));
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
	async function serve(index: number, backend: LLMBackend, messages = inputToMessages("hi")) {
		const { stream_id, target_site_id } = await request(index);
		let seq = 0;
		try {
			for await (const chunk of backend.chat({ messages })) {
				write(stream_id, target_site_id, "stream_chunk", seq, { seq, chunks: [chunk] });
				seq++;
				// Let the route read the chunk before the next one arrives.
				await new Promise((resolve) => setTimeout(resolve, 5));
			}
			write(stream_id, target_site_id, "stream_end", seq, { seq, chunks: [] });
		} catch (error) {
			// What the relay executor sends.
			write(stream_id, target_site_id, "error", seq, {
				error: String(error),
				retriable: true,
				...llmErrorRelayMetadata(error as LLMError),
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

	describe("route health (#1000)", () => {
		const A = "peer-a:a:m1";
		const B = "peer-b:a:m1";
		const trialRouter = (...peers: string[]) => {
			const router = remoteRouter(...peers);
			halfOpen(router, A);
			return router;
		};

		it("restores a route whose trial succeeds", async () => {
			const router = trialRouter("peer-a");
			const pending = post(router);
			await request(0);
			expect(router.getRouteHealthState(A)).toMatchObject(BUSY);
			await serve(0, driver(ok).backend);
			expect((await pending).status).toBe(200);
			expect(router.getRouteHealthState(A).status).toBe("healthy");
		});

		it("backs off a route whose trial fails, after one request", async () => {
			const router = trialRouter("peer-a");
			const pending = post(router);
			await serve(0, driver(fail(503)).backend);
			expect((await pending).status).toBe(502);
			expect(requests()).toHaveLength(1);
			expect(router.getRouteHealthState(A)).toMatchObject({
				status: "backoff",
				consecutive_failures: 2,
			});
		});

		it("frees the trial when the client disconnects", async () => {
			const router = trialRouter("peer-a");
			const client = new AbortController();
			const pending = post(router, {}, client.signal);
			await request(0);
			client.abort();
			await pending;
			expect(router.getRouteHealthState(A)).toMatchObject(FREE);
		});

		it("frees the trial after a request the provider calls too large", async () => {
			const router = trialRouter("peer-a");
			const pending = post(router);
			await serve(0, driver(fail(413)).backend);
			expect((await pending).status).toBe(413);
			expect(router.getRouteHealthState(A)).toMatchObject(FREE);
		});

		it("backs off a route whose trial times out", async () => {
			const router = trialRouter("peer-a");
			const realSetInterval = globalThis.setInterval;
			// The relay's deadlines are the only intervals this long.
			const intervals = spyOn(globalThis, "setInterval").mockImplementation(((
				run: () => void,
				ms = 0,
			) => realSetInterval(run, ms >= 60_000 ? 20 : ms)) as unknown as typeof setInterval);
			try {
				expect((await post(router)).status).toBe(502);
			} finally {
				intervals.mockRestore();
			}
			expect(router.getRouteHealthState(A).status).toBe("backoff");
		});

		it("does not leave the trial claimed when several routes could have served", async () => {
			const router = trialRouter("peer-a", "peer-b");
			const pending = post(router);
			await serve(0, driver(ok).backend);
			expect((await pending).status).toBe(200);
			expect(router.getRouteHealthState(A)).not.toMatchObject(BUSY);
		});

		describe("with several candidate hosts (#1003)", () => {
			/** An error without provider fields: the relay moves on, and older peers send no more. */
			async function failHost(index: number, error: string) {
				const { stream_id, target_site_id } = await request(index);
				write(stream_id, target_site_id, "error", 0, { error, retriable: true });
			}
			const UNREACHABLE = "Error: getaddrinfo ENOTFOUND provider.invalid";

			it("restores the route that served", async () => {
				const router = trialRouter("peer-a", "peer-b");
				const pending = post(router);
				const served = await serve(0, driver(ok).backend);
				expect((await pending).status).toBe(200);
				expect(router.getRouteHealthState(`${served}:a:m1`).status).toBe("healthy");
				expect(router.getRouteHealthState(A).status).toBe(
					served === "peer-a" ? "healthy" : "half_open",
				);
			});

			it("records the host that failed first and restores the one that served", async () => {
				const router = remoteRouter("peer-a", "peer-b");
				const pending = post(router);
				await failHost(0, UNREACHABLE);
				expect(await serve(1, driver(ok).backend)).toBe("peer-b");
				expect((await pending).status).toBe(200);
				expect(router.getRouteHealthState(A)).toMatchObject({
					status: "backoff",
					consecutive_failures: 1,
				});
				expect(router.getRouteHealthState(B).status).toBe("healthy");
			});

			it("backs off a trial host that failed before another one served", async () => {
				const router = trialRouter("peer-a", "peer-b");
				const pending = post(router);
				const first = await request(0);
				await failHost(0, UNREACHABLE);
				await serve(1, driver(ok).backend);
				expect((await pending).status).toBe(200);
				expect(router.getRouteHealthState(`${first.target_site_id}:a:m1`).status).toBe("backoff");
				expect(router.getRouteHealthState(A)).not.toMatchObject(BUSY);
			});

			it("records a host that timed out before another one served", async () => {
				const router = remoteRouter("peer-a", "peer-b");
				const realSetInterval = globalThis.setInterval;
				// Only the first host's deadlines are short: its request is the only one so far.
				const intervals = spyOn(globalThis, "setInterval").mockImplementation(((
					run: () => void,
					ms = 0,
				) =>
					realSetInterval(
						run,
						ms >= 60_000 && requests().length <= 1 ? 20 : ms,
					)) as unknown as typeof setInterval);
				try {
					const pending = post(router);
					await serve(1, driver(ok).backend);
					expect((await pending).status).toBe(200);
				} finally {
					intervals.mockRestore();
				}
				expect(router.getRouteHealthState(A).status).toBe("backoff");
				expect(router.getRouteHealthState(B).status).toBe("healthy");
			});

			it("does not blame a host that only lacks the model", async () => {
				const router = trialRouter("peer-a", "peer-b");
				const pending = post(router);
				await failHost(0, "Model not available on this host: m1");
				await serve(1, driver(ok).backend);
				expect((await pending).status).toBe(200);
				expect(router.getRouteHealthState(A).status).not.toBe("backoff");
				expect(router.getRouteHealthState(A)).not.toMatchObject(BUSY);
			});
		});

		it("counts a failed request once and only for the route that failed", async () => {
			const router = remoteRouter("peer-a", "peer-b");
			const { backend } = driver(fail(503));
			const pending = post(router);
			await serve(0, backend);
			await serve(1, backend);
			await serve(2, backend);
			expect((await pending).status).toBe(502);
			expect(router.getRouteHealthState(A)).toMatchObject({
				status: "backoff",
				consecutive_failures: 1,
			});
			expect(router.getRouteHealthState(B).status).toBe("healthy");
		});

		const reload = (router: ModelRouter) =>
			router.reload({
				default: "other",
				backends: [
					{
						id: "other",
						provider: "openai-compatible",
						model: "m2",
						baseUrl: "http://127.0.0.1:1/v1",
						apiKey: "test",
						contextWindow: 128_000,
					},
				],
			});

		it("does not count a relayed failure after a reload (#1003)", async () => {
			const router = remoteRouter("peer-a");
			const pending = post(router);
			await request(0);
			reload(router);
			await serve(0, driver(fail(401)).backend);
			expect((await pending).status).toBe(502);
			expect(router.getRouteHealthState(A).status).toBe("healthy");
		});

		it("counts a relayed retry sent after a reload (#1014)", async () => {
			const router = remoteRouter("peer-a");
			onWait = () => reload(router);
			const pending = post(router);
			await serve(0, driver(fail(503)).backend);
			await serve(1, driver(fail(401)).backend);
			expect((await pending).status).toBe(502);
			expect(router.getRouteHealthState(A)).toMatchObject({
				status: "backoff",
				last_error_kind: "auth",
			});
		});

		it("does not blame a healthy route for a bad request", async () => {
			const router = remoteRouter("peer-a");
			const pending = post(router);
			await serve(0, driver(fail(400)).backend);
			await pending;
			expect(router.getRouteHealthState(A).status).toBe("healthy");
		});

		it.each(CONNECTIONS)("pauses the route after a real connection failure: %s", async (kind) => {
			await withConnection(kind, async (backend) => {
				const router = remoteRouter("peer-a");
				const pending = post(router);
				await serve(0, backend);
				expect((await pending).status).toBe(502);
				expect(router.getRouteHealthState(A).status).toBe("backoff");
			});
		});

		it.each(QUOTES)("frees the trial after a stream error that says: %s", async (message) => {
			const router = trialRouter("peer-a");
			const pending = post(router);
			await serve(0, errorStream(message));
			await pending;
			expect(router.getRouteHealthState(A)).toMatchObject(FREE);
		});

		it.each(COPILOT)(
			"after a %i from the Copilot auto session, pauses: %p",
			async (status, pauses) => {
				const router = trialRouter("peer-a");
				const pending = post(router);
				await serve(0, copilotAuto(status));
				await pending;
				expect(router.getRouteHealthState(A)).toMatchObject(pauses ? { status: "backoff" } : FREE);
			},
		);

		it("does not pause for an error code the SDK turns into a 500", async () => {
			const router = trialRouter("peer-a");
			const pending = post(router);
			await serve(0, badImage());
			await pending;
			expect(router.getRouteHealthState(A)).toMatchObject(FREE);
		});

		it.each([
			["AWS credential refresh failed (no network fault detected)", "backoff"],
			["certificate has expired", "backoff"],
			["Model not available on this host: m1", "healthy"],
			["x.map is not a function", "healthy"],
		])("after the error '%s' leaves the route %s", async (message, expected) => {
			const router = remoteRouter("peer-a");
			const pending = post(router);
			await serve(0, driver(() => Promise.reject(new Error(message))).backend);
			await pending;
			expect(router.getRouteHealthState(A).status).toBe(expected);
		});

		it.each([
			["anthropic", "text/csv"],
			["bedrock", "application/zip"],
			["chatgpt", "audio/wav"],
		])("answers 400 and pauses nothing when %s cannot send %s", async (name, mediaType) => {
			const base = { model: "m1", contextWindow: 128_000 };
			const backend =
				name === "anthropic"
					? driver(ok).backend
					: name === "bedrock"
						? new BedrockDriver({ ...base, region: "us-east-1" })
						: new ChatGptOAuthDriver({ ...base, tokenManager: {} as never });
			const input = fileInput(mediaType);
			const router = remoteRouter("peer-a");
			const pending = post(router, { input });
			await serve(0, backend, inputToMessages(input));
			expect((await pending).status).toBe(400);
			expect(router.getRouteHealthState(A).status).toBe("healthy");
		});

		it("answers 400 for an unusable field", async () => {
			const router = remoteRouter("peer-a");
			const input = [{ type: "function_call_output", call_id: "c", output: "x" }];
			const pending = post(router, { input });
			await serve(0, driver(ok).backend, inputToMessages(input));
			expect((await pending).status).toBe(400);
			expect(router.getRouteHealthState(A).status).toBe("healthy");
		});

		it("counts parallel failures as one", async () => {
			const router = remoteRouter("peer-a");
			const { backend } = driver(fail(400, RETENTION));
			const pending = Array.from({ length: 10 }, () => post(router));
			await Promise.all(pending.map((_, index) => serve(index, backend)));
			await Promise.all(pending);
			expect(router.getRouteHealthState(A)).toMatchObject({ consecutive_failures: 1 });
		});

		it.each([
			["failure", fail(400, RETENTION)],
			["success", ok],
		])("leaves another request's trial alone after a late %s", async (_name, answer) => {
			const router = remoteRouter("peer-a");
			const pending = post(router);
			await request(0);
			claimElsewhere(router, A);
			const trial = router.getRouteHealthState(A);
			await serve(0, driver(answer).backend);
			await pending;
			expect(router.getRouteHealthState(A)).toBe(trial);
		});

		it("ends a pause when a request sent during it succeeds", async () => {
			const router = remoteRouter("peer-a");
			router.recordRouteFailure(A, { errorKind: "server" });
			const pending = post(router);
			await serve(0, driver(ok).backend);
			expect((await pending).status).toBe(200);
			expect(router.getRouteHealthState(A).status).toBe("healthy");
		});
	});
});
