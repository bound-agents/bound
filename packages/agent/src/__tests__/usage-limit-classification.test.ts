import { describe, expect, it } from "bun:test";
import { ChatGptOAuthDriver, type LLMBackend, LLMError, OpenAICompatibleDriver } from "@bound/llm";
import { classifyRouteError, isQuotaCapMessage, isTransientLLMError } from "@bound/loop";
import { mapError } from "../../../llm/src/bridge/errors";
import { RouteHealth } from "../../../llm/src/route-health";
import { decideRateLimitPark } from "../rate-limit-park";
import { llmErrorRelayMetadata } from "../relay-processor";
import { remoteInferenceError } from "../relay-stream$";

// #979: usage limits reported inside a stream. Unless a test calls mapError
// itself, its error comes from a real driver reading an SSE response, so the
// status is the one the SDK assigns.

const HOUR = 3_600_000;
const resetSeconds = Math.floor(Date.now() / 1000) + 2 * 3600;
const RESETS_AT = resetSeconds * 1000;

type Options = { headers?: Record<string, string>; pieces?: number };

function sseFetch(events: unknown[], { headers = {}, pieces = 1 }: Options): typeof fetch {
	const text = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
	const bytes = new TextEncoder().encode(text);
	const size = Math.ceil(bytes.length / pieces);
	return (async () =>
		new Response(
			new ReadableStream({
				start(controller) {
					for (let i = 0; i < bytes.length; i += size) {
						controller.enqueue(bytes.slice(i, i + size));
					}
					controller.close();
				},
			}),
			{ headers: { "content-type": "text/event-stream", ...headers } },
		)) as unknown as typeof fetch;
}

async function failure(driver: LLMBackend): Promise<LLMError> {
	try {
		for await (const _ of driver.chat({ messages: [{ role: "user", content: "hello" }] })) {
			// Drain until the stream error surfaces.
		}
	} catch (error) {
		if (error instanceof LLMError) return error;
		throw error;
	}
	throw new Error("the stream ended without an error");
}

const codex = (events: unknown[], options: Options = {}) =>
	failure(
		new ChatGptOAuthDriver({
			tokenManager: {
				getAccessToken: async () => ({ accessToken: "test", accountId: "test" }),
			} as never,
			model: "gpt-6-astra",
			contextWindow: 128_000,
			fetch: sseFetch(events, options),
		}),
	);

const compatible = (error: Record<string, unknown>) =>
	failure(
		new OpenAICompatibleDriver({
			baseUrl: "https://provider.test/v1",
			apiKey: "test",
			model: "test",
			contextWindow: 128_000,
			fetch: sseFetch([{ error }], {}),
		} as never),
	);

const limit = {
	type: "usage_limit_reached",
	message: "The usage limit has been reached",
	resets_at: resetSeconds,
};
const created = { type: "response.created", response: { id: "r", created_at: 1, model: "m" } };
const output = [
	created,
	{ type: "response.output_item.added", output_index: 0, item: { type: "message", id: "i" } },
	{ type: "response.output_text.delta", item_id: "i", delta: "Größe 😀" },
];
const flat = { code: limit.type, message: limit.message, resets_at: resetSeconds };

const frames: Array<[string, unknown[]]> = [
	["a nested error before output", [{ type: "error", sequence_number: 1, error: limit }]],
	["a flat error before output", [{ type: "error", sequence_number: 1, ...flat }]],
	[
		"response.failed",
		[created, { type: "response.failed", sequence_number: 1, response: { error: flat } }],
	],
	["an error after output", [...output, { type: "error", sequence_number: 9, error: limit }]],
	["a frame the SDK cannot validate", [{ type: "error", error: limit }]],
	[
		"a code beside a type the SDK reads as a 400",
		[
			{
				type: "error",
				sequence_number: 1,
				error: { ...limit, type: "invalid_request_error", code: limit.type },
			},
		],
	],
];

describe("a usage_limit_reached stream error (#979)", () => {
	it.each(frames)("is a rate limit that keeps its reset: %s", async (_name, events) => {
		const error = await codex(events);
		expect(classifyRouteError(error)).toBe("rate_limit");
		expect(error.resetsAt).toBe(RESETS_AT);
		expect(error.message).toContain(new Date(RESETS_AT).toISOString());
		expect(isTransientLLMError(error)).toBe(false);
	});

	it("keeps the reset when the frame arrives in small pieces", async () => {
		const events = [...output, { type: "error", sequence_number: 9, error: limit }];
		expect((await codex(events, { pieces: 200 })).resetsAt).toBe(RESETS_AT);
	});

	it("reads resets_in_seconds", async () => {
		const { resets_at: _, ...rest } = limit;
		const before = Date.now();
		const error = await codex([
			{ type: "error", sequence_number: 1, error: { ...rest, resets_in_seconds: 7200 } },
		]);
		expect(error.resetsAt).toBeGreaterThanOrEqual(before + 2 * HOUR);
		expect(error.resetsAt).toBeLessThan(before + 2 * HOUR + 60_000);
	});

	it("prefers the limit's own reset to a per-minute window header", async () => {
		const error = await codex([{ type: "error", sequence_number: 1, error: limit }], {
			headers: { "x-ratelimit-reset-tokens": "6m0s" },
		});
		expect(error.resetsAt).toBe(RESETS_AT);
	});

	it("backs off and parks until the reset, also when relayed", async () => {
		const local = await codex([{ type: "error", sequence_number: 1, error: limit }]);
		const relayed = remoteInferenceError({
			error: String(local),
			...llmErrorRelayMetadata(local),
		});
		for (const error of [local, relayed]) {
			const now = Date.now();
			expect(decideRateLimitPark(error, now)).toMatchObject({ kind: "park", resetsAt: RESETS_AT });
			const health = new RouteHealth(() => now);
			health.recordFailure("route", {
				errorKind: classifyRouteError(error),
				retryAfterMs: (error as LLMError).retryAfterMs,
			});
			const state = health.getState("route");
			if (state.status !== "backoff") throw new Error("expected a backoff");
			expect(state.reset_backed).toBe(true);
			expect(Math.abs(state.next_trial_at - RESETS_AT)).toBeLessThan(5_000);
		}
	});
});

describe("limits sent without a status (#979)", () => {
	it.each([
		["insufficient_quota as a code", { message: "Request refused", code: "insufficient_quota" }],
		["insufficient_quota as text", { message: "insufficient_quota" }],
		["weekly limit hit", { message: "weekly limit hit" }],
		["Throttled", { message: "Throttled" }],
	])("%s is a rate limit", async (_name, frame) => {
		const error = await compatible(frame);
		expect((error.originalError as { statusCode?: number }).statusCode).toBeUndefined();
		expect(classifyRouteError(error)).toBe("rate_limit");

		const reset = await compatible({ ...frame, message: `${frame.message}, resets in 2h` });
		expect(classifyRouteError(reset)).toBe("rate_limit");
		expect(Math.abs((reset.resetsAt ?? 0) - Date.now() - 2 * HOUR)).toBeLessThan(5_000);
		expect(reset.message).toContain("usage limit resets at");
	});

	it("does not park a throttle that gives no reset, and backs off 30 s", async () => {
		const error = await compatible({ message: "Throttled" });
		expect(decideRateLimitPark(error, Date.now())).toEqual({
			kind: "terminal",
			reason: "unknown_reset",
		});
		expect(isQuotaCapMessage(error.message)).toBe(false);
		const health = new RouteHealth(() => 0);
		health.recordFailure("route", {
			errorKind: classifyRouteError(error),
			retryAfterMs: error.retryAfterMs,
		});
		expect(health.getState("route")).toMatchObject({ status: "backoff", next_trial_at: 30_000 });
	});

	it("treats a quota code as a cap, not a brief throttle", async () => {
		const error = await compatible({ message: "Request refused", code: "insufficient_quota" });
		expect(isQuotaCapMessage(error.message)).toBe(true);
	});

	it.each([
		"You have reached your usage limits, resets in 2h",
		"Session limit reached, resets in 2h",
		"Limit reached, resets in 2h",
		"quota_exceeded, resets in 2h",
		"UsageLimitReached, resets in 2h",
		"credits_exhausted, resets in 2h",
	])("parks and backs off until the reset: %s", (message) => {
		const now = Date.now();
		const error = mapError(new Error(message), "p");
		expect(error.statusCode).toBeUndefined();
		expect(classifyRouteError(error)).toBe("rate_limit");
		expect(error.message).toContain("usage limit resets at");
		expect(decideRateLimitPark(error, now)).toMatchObject({
			kind: "park",
			resetsAt: error.resetsAt,
		});
		const health = new RouteHealth(() => now);
		health.recordFailure("route", {
			errorKind: classifyRouteError(error),
			retryAfterMs: error.retryAfterMs,
		});
		const state = health.getState("route");
		if (state.status !== "backoff") throw new Error("expected a backoff");
		expect(Math.abs(state.next_trial_at - now - 2 * HOUR)).toBeLessThan(5_000);
	});

	it("reads 'limit reached' as a limit when only the error carries the reset", () => {
		const error = new LLMError("Limit reached", "p", undefined, undefined, HOUR, RESETS_AT);
		expect(classifyRouteError(error)).toBe("rate_limit");
		expect(decideRateLimitPark(error, Date.now())).toMatchObject({ kind: "park" });
	});

	it("reads 'usage limits' as a cap without a reset", () => {
		const error = mapError(new Error("You have reached your usage limits"), "p");
		expect(classifyRouteError(error)).toBe("rate_limit");
		expect(isQuotaCapMessage(error.message)).toBe(true);
	});

	it("keeps Bedrock's ThrottlingException a rate limit", () => {
		const error = mapError(new Error("ThrottlingException: slow down"), "p");
		expect(classifyRouteError(error)).toBe("rate_limit");
	});
});

describe("other failures keep their class (#979)", () => {
	const headers = { "x-ratelimit-reset-tokens": "6m0s" };

	it.each(["Limit reached", "Context limit reached", "Bad tool name: throttled_job"])(
		"is not a rate limit without a status or reset: %s",
		(message) => {
			const error = mapError(new Error(message), "p");
			expect(classifyRouteError(error)).toBe("server");
			expect(decideRateLimitPark(error, Date.now())).toBeNull();
		},
	);

	it("an oversized prompt stays request-scoped beside limit wording and a reset", () => {
		const error = mapError(new Error("prompt is too long: token limit reached, resets in 2h"), "p");
		expect(classifyRouteError(error)).toBe("payload_too_large");
		expect(decideRateLimitPark(error, Date.now())).toBeNull();
	});

	it("a 500 that only carries rate-limit headers is a server error", async () => {
		const error = await codex(
			[{ type: "error", sequence_number: 1, code: "server_error", message: "Internal error" }],
			{ headers },
		);
		expect(error.statusCode).toBe(500);
		expect(classifyRouteError(error)).toBe("server");
		expect(decideRateLimitPark(error, Date.now())).toBeNull();
	});

	it("an oversized prompt stays request-scoped", async () => {
		const message = "This model has a maximum context length of 128000 tokens";
		const code = "context_length_exceeded";
		const stream = await codex([{ type: "error", sequence_number: 1, code, message }], { headers });
		expect(classifyRouteError(stream)).toBe("payload_too_large");
		const mixed = await compatible({ message: `${code}: over your daily limit`, code });
		expect(classifyRouteError(mixed)).toBe("payload_too_large");
	});

	it("an HTTP 413 with a rate-limit code stays request-scoped", async () => {
		const error = await failure(
			new OpenAICompatibleDriver({
				baseUrl: "https://provider.test/v1",
				apiKey: "test",
				model: "test",
				contextWindow: 128_000,
				fetch: (async () =>
					Response.json(
						{ error: { message: "Request too large", code: "rate_limit_exceeded" } },
						{ status: 413 },
					)) as unknown as typeof fetch,
			} as never),
		);
		expect(classifyRouteError(error)).toBe("payload_too_large");
	});

	it("limit words in a chunk that fails validation are not a limit", async () => {
		const error = await codex([
			{ type: "response.output_text.delta", item_id: 1, delta: "Throttled: weekly limit, quota" },
		]);
		expect(classifyRouteError(error)).toBe("server");
	});

	it("a dropped socket that only carries rate-limit headers is a transport error", () => {
		const socket = Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
		const error = new LLMError("p failed: socket hang up", "p", undefined, socket, HOUR, RESETS_AT);
		expect(classifyRouteError(error)).toBe("transport");
		expect(decideRateLimitPark(error, Date.now())).toBeNull();
	});
});
