import { describe, expect, it } from "bun:test";
import {
	ChatGptOAuthDriver,
	type LLMBackend,
	LLMError,
	OpenAICompatibleDriver,
	OpenCodeGoDriver,
} from "@bound/llm";
import { classifyRouteError, isContextLengthExceededError } from "@bound/loop";
import { errorPayloadSchema } from "@bound/shared";
import { RouteHealth } from "../../../llm/src/route-health";
import { decideRateLimitPark } from "../rate-limit-park";
import { llmErrorRelayMetadata } from "../relay-processor";
import { remoteInferenceError } from "../relay-stream$";

// #984: errors in stream frames the SDK accepts. Every error comes from a real
// driver reading an HTTP 200 stream, and is checked locally and relayed.

const HOUR = 3_600_000;
const LIMIT = "Usage limit reached, resets in 2h";
const TOO_LONG = "This model's maximum context length is 8192 tokens";

function sse(frame: unknown): typeof fetch {
	return (async () =>
		new Response(`data: ${JSON.stringify(frame)}\n\n`, {
			headers: { "content-type": "text/event-stream" },
		})) as unknown as typeof fetch;
}

async function failure(driver: LLMBackend): Promise<LLMError> {
	try {
		for await (const _ of driver.chat({
			threadId: "thread",
			messages: [{ role: "user", content: "hello" }],
		})) {
			// Drain until the error surfaces.
		}
	} catch (error) {
		if (error instanceof LLMError) return error;
		throw error;
	}
	throw new Error("the stream ended without an error");
}

const compatible = (error: Record<string, unknown>) =>
	failure(
		new OpenAICompatibleDriver({
			baseUrl: "https://provider.test/v1",
			apiKey: "test",
			model: "test",
			contextWindow: 128_000,
			fetch: sse({ error }),
		} as never),
	);

const codex = (frame: unknown) =>
	failure(
		new ChatGptOAuthDriver({
			tokenManager: {
				getAccessToken: async () => ({ accessToken: "test", accountId: "test" }),
			} as never,
			model: "gpt-6-astra",
			contextWindow: 128_000,
			fetch: sse(frame),
		}),
	);

const openCodeGo = (message: string, protocol?: "responses") =>
	failure(
		new OpenCodeGoDriver({
			apiKey: "test",
			model: "glm-test",
			contextWindow: 128_000,
			baseUrl: "https://provider.test/v1",
			protocol,
			fetch: sse(
				// Without a type, the Responses schema rejects the frame.
				protocol
					? { type: "error", sequence_number: 1, error: { type: "usage_limit", message } }
					: { error: { message } },
			),
		}),
	);

/** The error as the requesting host rebuilds it from the wire. */
const relay = (error: LLMError) =>
	remoteInferenceError(
		errorPayloadSchema.parse(
			JSON.parse(
				JSON.stringify({ error: String(error), retriable: true, ...llmErrorRelayMetadata(error) }),
			),
		),
	);

function heldFor(error: unknown): number {
	const health = new RouteHealth(() => 0);
	health.recordFailure("route", {
		errorKind: classifyRouteError(error),
		retryAfterMs: (error as LLMError).retryAfterMs,
	});
	const state = health.getState("route");
	return state.status === "backoff" ? state.next_trial_at : 0;
}

function expectParked(error: LLMError, resetMs = 2 * HOUR) {
	for (const each of [error, relay(error)]) {
		expect(classifyRouteError(each)).toBe("rate_limit");
		expect(decideRateLimitPark(each, Date.now())).toMatchObject({ kind: "park" });
		expect(Math.abs(heldFor(each) - resetMs)).toBeLessThan(5_000);
	}
}

function expectOrdinary(error: LLMError, kind = "server") {
	for (const each of [error, relay(error)]) {
		expect(classifyRouteError(each)).toBe(kind as never);
		expect(isContextLengthExceededError(each)).toBe(false);
		expect(decideRateLimitPark(each, Date.now())).toBeNull();
		expect(heldFor(each)).toBe(30_000);
	}
}

const repeated = (text: string): string[] => [
	`Could not parse "${text}"`,
	`Could not parse ${JSON.stringify(JSON.stringify({ n: text }))}`,
	`Could not parse: ${text}`,
	`Could not parse '${text}`,
];

describe("repeated text in an accepted frame (#984)", () => {
	it.each([
		...repeated(LIMIT),
		...repeated("You have hit your weekly limits, resets in 2h"),
		...repeated("TooManyRequestsException, resets in 2h"),
		...repeated("GoUsageLimitError, resets in 2h"),
		...repeated("OpenCode Go usage limit reached (5-hour, resets in 4h 21m)"),
	])("is not a limit: %s", async (message) => {
		expectOrdinary(await compatible({ message }));
	});

	it.each([
		...repeated(TOO_LONG),
		...repeated("Your input exceeds the context window of this model"),
	])("is not an oversized prompt: %s", async (message) => {
		expectOrdinary(await compatible({ message }));
	});

	it.each(["type", "code"])("is not a limit when its %s rejects the request", async (field) => {
		expectOrdinary(await compatible({ message: LIMIT, [field]: "invalid_request_error" }));
	});

	it("is not an oversized prompt when the frame is classed as a 400", async () => {
		const message = `Could not parse "${TOO_LONG}"`;
		expectOrdinary(await compatible({ message, code: 400 }), "driver_bug");
		const error = { type: "invalid_request_error", message };
		expectOrdinary(await codex({ type: "error", sequence_number: 1, error }), "driver_bug");
	});
});

describe("a limit in an accepted frame (#984)", () => {
	it.each([
		LIMIT,
		"Usage limit exceeded, resets in 2h",
		"The usage limit has been reached, resets in 2h",
		"Usage limit reached for 5 hour (resets in 2h)",
		"Weekly usage limit reached. Resets in 2h",
		"5-hour usage limit reached, resets in 2h",
		"5-hour limit reached, resets in 2h",
		"Session limit reached, resets in 2h",
		"Monthly quota exceeded, resets in 2h",
		"You've hit your usage limit, resets in 2h",
		"You have exceeded your monthly quota, resets in 2h",
		"You exceeded your current quota, resets in 2h",
		"Quota exceeded for metric requests, resets in 2h",
		"insufficient_quota, resets in 2h",
		"Insufficient credits, resets in 2h",
		"Payment required, resets in 2h",
		"Billing hard limit has been reached, resets in 2h",
		"Rate limit exceeded, resets in 2h",
		"rate_limit_exceeded: resets in 2h",
		"rate_limit_error, resets in 2h",
		"429 rate limited, resets in 2h",
		"Too many requests, resets in 2h",
		"Throttled, resets in 2h",
		"ThrottlingException: resets in 2h",
	])("parks in the provider's own words: %s", async (message) => {
		expectParked(await compatible({ message }));
	});

	// Recorded from OpenCode Go, whose messages start with its own name.
	describe.each([undefined, "responses" as const])("from OpenCode Go, protocol %p", (protocol) => {
		const upgrade =
			". To keep going now, turn on Extra Usage or upgrade to Go Plus at https://opencode.ai/console/wrk_01KQ5ECSXE0944B5GMB9ERNDD7/go.";

		it.each(["", upgrade])("parks until the 5-hour limit resets: '%s'", async (rest) => {
			const message = `OpenCode Go usage limit reached (5-hour, resets in 4h 21m)${rest}`;
			expectParked(await openCodeGo(message, protocol), 4 * HOUR + 21 * 60_000);
		});

		it.each(["", upgrade])("holds the route for the weekly limit: '%s'", async (rest) => {
			const message = `OpenCode Go usage limit reached (weekly, resets in 1d 1h)${rest}`;
			const error = await openCodeGo(message, protocol);
			for (const each of [error, relay(error)]) {
				expect(classifyRouteError(each)).toBe("rate_limit");
				// 25 hours is past the longest wait a turn parks for.
				expect(decideRateLimitPark(each, Date.now())).toMatchObject({
					kind: "terminal",
					reason: "beyond_cap",
				});
				expect(Math.abs(heldFor(each) - 25 * HOUR)).toBeLessThan(5_000);
			}
		});
	});

	it.each([
		"You exceeded your context window quota, resets in 2h",
		"Rate limit: input exceeds the context window, resets in 2h",
	])("stays a limit when it names a context window: %s", async (message) => {
		expectParked(await compatible({ message }));
	});

	it.each(["usage_limit_reached", "rate_limit_exceeded"])(
		"with the code %s keeps a reset after a quoted name",
		async (code) => {
			expectParked(await compatible({ code, message: 'Limit reached for "gpt-6", resets in 2h' }));
		},
	);

	it.each([402, 429, 529])("counts by the status %i, whatever the wording", async (code) => {
		expectParked(await compatible({ code, message: 'Slow down: "resets in 2h"' }));
	});

	it.each([400, 500])("a throttle type decides over the code %i", async (code) => {
		expectParked(await compatible({ code, type: "rate_limit_error", message: LIMIT }));
	});

	it.each([401, 403])("the code %i stays auth beside a throttle type", async (code) => {
		const error = await compatible({ code, type: "rate_limit_error", message: LIMIT });
		for (const each of [error, relay(error)]) expect(classifyRouteError(each)).toBe("auth");
	});

	it("takes no reset from a quotation after an opening", async () => {
		const error = await compatible({ message: 'Too many requests at "the window resets in 2h"' });
		for (const each of [error, relay(error)]) {
			expect(classifyRouteError(each)).toBe("rate_limit");
			expect(decideRateLimitPark(each, Date.now())?.kind).toBe("terminal");
			expect(heldFor(each)).toBe(30_000);
		}
	});
});

describe("an oversized prompt in an accepted frame (#984)", () => {
	it.each([
		TOO_LONG,
		"This endpoint's maximum context length is 8192 tokens",
		"Requested token count exceeds the model's maximum context length of 8192 tokens",
		"This model has a maximum context length of 8192 tokens",
		"Your input exceeds the context window of this model",
		"prompt is too long: 210000 tokens > 200000 maximum",
		"The model returned the following errors: Input is too long for requested model.",
	])("is recognised by its opening, typed as an invalid request: %s", async (message) => {
		for (const type of [undefined, "invalid_request_error"]) {
			const error = await compatible({ message, type });
			for (const each of [error, relay(error)]) {
				expect(classifyRouteError(each)).toBe("payload_too_large");
			}
		}
	});
});

describe("a top-level limit code beside a nested error (#984)", () => {
	it.each([undefined, 400, 500])("decides in a rejected frame, status %p", async (status) => {
		for (const code of ["usage_limit_reached", "rate_limit_exceeded"]) {
			const error = { message: `Slow down for "gpt-6", resets in 2h` };
			expectParked(await codex({ type: "error", code, status, error }));
		}
	});
});

// A regression guard: only stream frames take a code from the top level.
it.each([
	[400, "driver_bug"],
	[401, "auth"],
	[500, "server"],
])("an HTTP %i with a top-level limit code keeps its status (#984)", async (status, kind) => {
	const body = { code: "usage_limit_reached", error: { message: LIMIT } };
	const error = await failure(
		new OpenAICompatibleDriver({
			baseUrl: "https://provider.test/v1",
			apiKey: "test",
			model: "test",
			contextWindow: 128_000,
			fetch: (async () => Response.json(body, { status })) as unknown as typeof fetch,
		} as never),
	);
	for (const each of [error, relay(error)]) expect(classifyRouteError(each)).toBe(kind as never);
});

describe("relay with older hosts (#984)", () => {
	const quoted = `Could not parse "${LIMIT}"`;

	it("an older requester still gets a payload it can read", async () => {
		const error = await compatible({ message: quoted });
		const { wording_ignored: ignored, ...older } = llmErrorRelayMetadata(error);
		expect(ignored).toBe(true);
		expect(older).toEqual({ provider: "ai-sdk" });
		// The older host reads the wording, as it did before.
		expect(classifyRouteError(remoteInferenceError({ error: String(error), ...older }))).toBe(
			"rate_limit",
		);
		// A recognised limit is a 429, which every version understands.
		expect(llmErrorRelayMetadata(await compatible({ message: LIMIT })).status_code).toBe(429);
	});

	it("an error from an older executor is classed by its wording, as before", () => {
		expect(classifyRouteError(remoteInferenceError({ error: LIMIT, provider: "p" }))).toBe(
			"rate_limit",
		);
	});
});
