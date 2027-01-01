import { describe, expect, it } from "bun:test";
import { LLMRefusalError } from "../model-declined";
import { LLMError } from "../types";
import { mapError } from "./errors";

/** A minimal stand-in for the AI SDK's APICallError shape. */
function apiCallError(opts: {
	message: string;
	statusCode?: number;
	responseBody?: string;
	responseHeaders?: Record<string, string>;
}): Error {
	const err = new Error(opts.message);
	Object.assign(err, {
		statusCode: opts.statusCode,
		responseBody: opts.responseBody,
		responseHeaders: opts.responseHeaders,
	});
	return err;
}

describe("mapError", () => {
	it("names the retention-policy cause on an account-scoped model rejection (#681)", () => {
		const err = apiCallError({
			message: "Bad Request",
			statusCode: 400,
			responseBody: JSON.stringify({
				message: "data retention mode 'default' is not available for this model",
			}),
		});
		const msg = mapError(err, "bedrock").message;
		expect(msg).toContain("data retention mode 'default' is not available for this model");
		expect(msg).toContain("effective data-retention policy");
		expect(msg).toContain("review the data-retention setting on that account or project");
		expect(msg).toContain("keep retention disabled and use another route");
		// No per-request override is implied.
		expect(msg).not.toMatch(/per-request|request field|set .*mode/i);
	});

	it("adds no retention guidance to an unrelated ValidationException", () => {
		const err = apiCallError({
			message: "Bad Request",
			statusCode: 400,
			responseBody: JSON.stringify({ message: "Malformed input request: messages.0 is invalid" }),
		});
		const msg = mapError(err, "bedrock").message;
		expect(msg).toContain("Malformed input request");
		expect(msg).not.toContain("data-retention");
	});

	it("surfaces the APICallError responseBody detail across the wire", () => {
		// The Codex backend returns 400 with the actual reason in responseBody,
		// while .message is only the bare status text. Without lifting the body,
		// a remote inference failure reaching the requesting host reads just
		// "Bad Request" — the operator has to dig through the executing host's
		// logs. The mapped message must carry the detail.
		const err = apiCallError({
			message: "Bad Request",
			statusCode: 400,
			responseBody: '{"detail":"Store must be set to false"}',
		});
		const mapped = mapError(err, "chatgpt-oauth");
		expect(mapped).toBeInstanceOf(LLMError);
		expect(mapped.statusCode).toBe(400);
		expect(mapped.message).toContain("Store must be set to false");
		expect(mapped.message).toContain("chatgpt-oauth request failed");
	});

	it("lifts a nested {error:{message}} envelope from the responseBody", () => {
		const err = apiCallError({
			message: "Bad Request",
			statusCode: 400,
			responseBody: '{"error":{"message":"Unsupported parameter: temperature"}}',
		});
		expect(mapError(err, "p").message).toContain("Unsupported parameter: temperature");
	});

	it("falls back to the raw responseBody when it is not JSON", () => {
		const err = apiCallError({
			message: "Bad Gateway",
			statusCode: 502,
			responseBody: "upstream connect error or disconnect/reset before headers",
		});
		expect(mapError(err, "p").message).toContain("upstream connect error");
	});

	it("does not duplicate the detail when it already appears in the base message", () => {
		const err = apiCallError({
			message: "Store must be set to false",
			statusCode: 400,
			responseBody: '{"detail":"Store must be set to false"}',
		});
		const msg = mapError(err, "p").message;
		// The phrase should appear exactly once (base message already had it).
		expect(msg.match(/Store must be set to false/g)).toHaveLength(1);
	});
	it("unwraps a RetryError's lastError to recover the status and detail", () => {
		const inner = apiCallError({
			message: "Bad Request",
			statusCode: 400,
			responseBody: '{"detail":"Store must be set to false"}',
		});
		const retryError = new Error("retry budget exhausted");
		Object.assign(retryError, { lastError: inner });
		const mapped = mapError(retryError, "p");
		expect(mapped.statusCode).toBe(400);
		expect(mapped.message).toContain("Store must be set to false");
	});

	it("handles an error with no responseBody without appending noise", () => {
		const err = apiCallError({ message: "Service Unavailable", statusCode: 503 });
		const msg = mapError(err, "p").message;
		expect(msg).toBe("p request failed: Service Unavailable");
	});
});

/** The AI SDK's failed-2xx shape: statusCode 200, no body, explanation on `.cause`. */
function failedSuccessfulResponse(cause: unknown): Error {
	const err = apiCallError({ message: "Failed to process successful response", statusCode: 200 });
	Object.assign(err, { cause });
	return err;
}

function coded(message: string, code: string, cause?: unknown): Error {
	const err = new Error(message, cause === undefined ? undefined : { cause });
	Object.assign(err, { code });
	return err;
}

function named(name: string, message: string, cause?: unknown): Error {
	const err = new Error(message, cause === undefined ? undefined : { cause });
	err.name = name;
	return err;
}

describe("mapError — APICallError.cause on a failed 2xx response (#371)", () => {
	it("appends a coded socket cause", () => {
		const result = mapError(
			failedSuccessfulResponse(coded("socket hang up", "ECONNRESET")),
			"github-copilot",
		);
		expect(result.statusCode).toBe(200);
		expect(result.message).toBe(
			"github-copilot request failed: Failed to process successful response — ECONNRESET: socket hang up",
		);
	});

	it("unwraps a nested undici cause chain", () => {
		const cause = named("TypeError", "terminated", coded("other side closed", "UND_ERR_SOCKET"));
		const msg = mapError(failedSuccessfulResponse(cause), "p").message;
		expect(msg).toBe(
			"p request failed: Failed to process successful response — TypeError: terminated ← UND_ERR_SOCKET: other side closed",
		);
	});

	it("stops after three cause links", () => {
		const chain = coded(
			"one",
			"E_ONE",
			coded("two", "E_TWO", coded("three", "E_THREE", coded("four", "E_FOUR"))),
		);
		const msg = mapError(failedSuccessfulResponse(chain), "p").message;
		expect(msg).toContain("E_THREE: three");
		expect(msg).not.toContain("E_FOUR");
	});

	it("names a TypeValidationError without dumping the offending value", () => {
		const secret = JSON.stringify({ choices: [{ delta: { content: "prompt text here" } }] });
		const cause = named(
			"AI_TypeValidationError",
			`Type validation failed: Value: ${secret}.\nError message: expected string, received number`,
		);
		const msg = mapError(failedSuccessfulResponse(cause), "p").message;
		expect(msg).toContain(
			"AI_TypeValidationError: Type validation failed: Error message: expected string",
		);
		expect(msg).not.toContain("prompt text here");
	});

	it("strips the raw text from a JSONParseError", () => {
		const cause = named(
			"AI_JSONParseError",
			"JSON parsing failed: Text: {not json at all.\nError message: Unexpected token",
		);
		const msg = mapError(failedSuccessfulResponse(cause), "p").message;
		expect(msg).toContain(
			"AI_JSONParseError: JSON parsing failed: Error message: Unexpected token",
		);
		expect(msg).not.toContain("not json at all");
	});

	it("cuts a JSONParseError payload that itself contains a period-newline", () => {
		const cause = named(
			"AI_JSONParseError",
			'JSON parsing failed: Text: data: {"t":"The secret plan.\nStep two SECRET-PROMPT-TEXT here"}.\nError message: Unexpected token',
		);
		const msg = mapError(failedSuccessfulResponse(cause), "p").message;
		expect(msg).toBe(
			"p request failed: Failed to process successful response — AI_JSONParseError: JSON parsing failed: Error message: Unexpected token",
		);
		expect(msg).not.toContain("SECRET");
		expect(msg).not.toContain("secret plan");
	});

	it("drops a TypeValidationError payload with no Error message separator", () => {
		const cause = named(
			"AI_TypeValidationError",
			'Type validation failed: Value: {"a":"no terminator SECRET"}',
		);
		const msg = mapError(failedSuccessfulResponse(cause), "p").message;
		expect(msg).toBe(
			"p request failed: Failed to process successful response — AI_TypeValidationError: Type validation failed:",
		);
		expect(msg).not.toContain("SECRET");
	});

	it("bounds a long cause message", () => {
		const msg = mapError(failedSuccessfulResponse(new Error("x".repeat(5000))), "p").message;
		expect(msg.length).toBeLessThan(400);
		expect(msg).toContain("…");
	});

	it("prefers the responseBody detail over the cause", () => {
		const err = apiCallError({
			message: "Bad Request",
			statusCode: 400,
			responseBody: '{"detail":"Store must be set to false"}',
		});
		Object.assign(err, { cause: coded("socket hang up", "ECONNRESET") });
		const msg = mapError(err, "p").message;
		expect(msg).toContain("Store must be set to false");
		expect(msg).not.toContain("ECONNRESET");
	});

	it("does not repeat a cause already in the base message", () => {
		const err = new Error("fetch failed", { cause: new Error("fetch failed") });
		expect(mapError(err, "p").message).toBe("p request failed: fetch failed");
	});

	it("reads the cause through a RetryError's lastError", () => {
		const retry = Object.assign(new Error("Failed after 3 attempts"), {
			lastError: failedSuccessfulResponse(coded("broken pipe", "EPIPE")),
		});
		const result = mapError(retry, "p");
		expect(result.statusCode).toBe(200);
		expect(result.message).toContain("EPIPE: broken pipe");
	});

	it("handles a string cause", () => {
		const msg = mapError(failedSuccessfulResponse("stream closed early"), "p").message;
		expect(msg).toContain("— stream closed early");
	});
});

describe("mapError — Gemini Interactions API safety blocks (R-RT15)", () => {
	// The Gemini Interactions API surfaces a safety block as an HTTP 400 whose
	// JSON body carries an error `code` naming the block. Unlike a 200-shaped
	// refusal, this arrives on the AI SDK error path, so mapError is the only
	// place the raw 400 body is still visible before router error handling runs.
	// A safety-coded 400 must become an LLMRefusalError (a refusal, not a route
	// failure); any other 400 stays a plain LLMError that the route-failure path backs off.

	it("classifies a safety-coded 400 as an LLMRefusalError, not a route failure", () => {
		const err = apiCallError({
			message: "Bad Request",
			statusCode: 400,
			responseBody: '{"error":{"code":"safety","message":"Blocked by safety filter"}}',
		});
		const mapped = mapError(err, "gemini");
		expect(mapped).toBeInstanceOf(LLMRefusalError);
		const refusal = mapped as LLMRefusalError;
		expect(refusal.statusCode).toBe(400);
		expect(refusal.outcome.kind).toBe("model-declined");
		expect(refusal.outcome.vendor).toBe("google");
		expect(refusal.outcome.category).toBe("safety");
		expect(refusal.outcome.raw_reason).toBe("safety");
		expect(refusal.outcome.substitutable).toBe(true);
	});

	it("classifies each recognized safety code (jailbreak, prohibited_content, blocklist)", () => {
		for (const code of ["jailbreak", "prohibited_content", "blocklist"]) {
			const err = apiCallError({
				message: "Bad Request",
				statusCode: 400,
				responseBody: JSON.stringify({ error: { code, message: "blocked" } }),
			});
			const mapped = mapError(err, "gemini");
			expect(mapped).toBeInstanceOf(LLMRefusalError);
			expect((mapped as LLMRefusalError).outcome.category).toBe(code);
		}
	});

	it("reads a top-level `code` field as well as a nested error.code", () => {
		const err = apiCallError({
			message: "Bad Request",
			statusCode: 400,
			responseBody: '{"code":"prohibited_content","message":"blocked"}',
		});
		const mapped = mapError(err, "gemini");
		expect(mapped).toBeInstanceOf(LLMRefusalError);
		expect((mapped as LLMRefusalError).outcome.category).toBe("prohibited_content");
	});

	it("leaves a 400 WITHOUT a safety code as a plain LLMError route failure", () => {
		// R-RT15: a malformed-request 400 (e.g. invalid argument) is a genuine
		// route failure. It must NOT become an LLMRefusalError, so the route-failure
		// path still backs off the route and the normal 400 path applies.
		const err = apiCallError({
			message: "Bad Request",
			statusCode: 400,
			responseBody: '{"error":{"code":"invalid_argument","message":"bad field"}}',
		});
		const mapped = mapError(err, "gemini");
		expect(mapped).toBeInstanceOf(LLMError);
		expect(mapped).not.toBeInstanceOf(LLMRefusalError);
		expect(mapped.statusCode).toBe(400);
	});

	it("leaves a 400 with no parseable body as a plain LLMError", () => {
		const err = apiCallError({
			message: "Bad Request",
			statusCode: 400,
			responseBody: "not json at all",
		});
		const mapped = mapError(err, "gemini");
		expect(mapped).toBeInstanceOf(LLMError);
		expect(mapped).not.toBeInstanceOf(LLMRefusalError);
	});

	it("does not classify a non-400 status even if the body carries a safety code", () => {
		// The Interactions safety block is specifically a 400. A 500 that happens
		// to echo a safety-looking code is a server fault (route failure).
		const err = apiCallError({
			message: "Server Error",
			statusCode: 500,
			responseBody: '{"error":{"code":"safety"}}',
		});
		const mapped = mapError(err, "gemini");
		expect(mapped).toBeInstanceOf(LLMError);
		expect(mapped).not.toBeInstanceOf(LLMRefusalError);
	});
});

describe("mapError — OpenAI HTTP 400 refusals (#1067)", () => {
	const CYBER =
		"This content was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request.";

	it("classifies a 400 flagged for cybersecurity risk as a substitutable refusal", () => {
		const err = apiCallError({
			message: "Bad Request",
			statusCode: 400,
			responseBody: JSON.stringify({ error: { message: CYBER, type: "invalid_request_error" } }),
		});
		const mapped = mapError(err, "chatgpt-oauth");
		expect(mapped).toBeInstanceOf(LLMRefusalError);
		const { outcome } = mapped as LLMRefusalError;
		expect(mapped.statusCode).toBe(400);
		expect(outcome).toMatchObject({
			kind: "model-declined",
			vendor: "openai",
			category: "cyber",
			substitutable: true,
			explanation: CYBER,
		});
	});

	it("reads the flagged text from a `detail` body too", () => {
		const err = apiCallError({
			message: "Bad Request",
			statusCode: 400,
			responseBody: JSON.stringify({ detail: CYBER }),
		});
		expect(mapError(err, "chatgpt-oauth")).toBeInstanceOf(LLMRefusalError);
	});

	it("prefers a policy error code over the message", () => {
		const err = apiCallError({
			message: "Bad Request",
			statusCode: 400,
			responseBody: JSON.stringify({
				error: { code: "content_policy_violation", message: "Request rejected." },
			}),
		});
		const mapped = mapError(err, "openai");
		expect(mapped).toBeInstanceOf(LLMRefusalError);
		expect((mapped as LLMRefusalError).outcome).toMatchObject({
			category: "content_policy_violation",
			raw_reason: "content_policy_violation",
		});
	});

	it("leaves a malformed-request 400 a plain LLMError", () => {
		const err = apiCallError({
			message: "Bad Request",
			statusCode: 400,
			responseBody: JSON.stringify({ detail: "Unsupported parameter: temperature" }),
		});
		const mapped = mapError(err, "chatgpt-oauth");
		expect(mapped).not.toBeInstanceOf(LLMRefusalError);
		expect(mapped.statusCode).toBe(400);
	});

	it("does not classify flagged text on a non-400 status", () => {
		const err = apiCallError({
			message: "Server Error",
			statusCode: 500,
			responseBody: JSON.stringify({ error: { message: CYBER } }),
		});
		expect(mapError(err, "chatgpt-oauth")).not.toBeInstanceOf(LLMRefusalError);
	});
});

describe("mapError usage-limit reset times (#265)", () => {
	const NOW = Date.parse("2026-11-25T12:00:00Z");
	const realNow = Date.now;
	function withNow<T>(fn: () => T): T {
		Date.now = () => NOW;
		try {
			return fn();
		} finally {
			Date.now = realNow;
		}
	}

	it("surfaces a Codex usage_limit_reached resets_at body as resetsAt + retryAfterMs", () => {
		const resetsAt = Math.floor(NOW / 1000) + 3600;
		const mapped = withNow(() =>
			mapError(
				apiCallError({
					message: "Too Many Requests",
					statusCode: 429,
					responseBody: JSON.stringify({
						error: {
							type: "usage_limit_reached",
							message: "The usage limit has been reached",
							resets_at: resetsAt,
						},
					}),
				}),
				"chatgpt-oauth",
			),
		);
		expect(mapped.resetsAt).toBe(resetsAt * 1000);
		expect(mapped.retryAfterMs).toBe(3_600_000);
		expect(mapped.message).toContain("resets at 2026-11-25T13:00:00.000Z");
	});

	it("reads resets_in_seconds when no absolute reset is present", () => {
		const mapped = withNow(() =>
			mapError(
				apiCallError({
					message: "Too Many Requests",
					statusCode: 429,
					responseBody: JSON.stringify({ error: { resets_in_seconds: 120 } }),
				}),
				"chatgpt-oauth",
			),
		);
		expect(mapped.resetsAt).toBe(NOW + 120_000);
		expect(mapped.retryAfterMs).toBe(120_000);
	});

	it("reads an anthropic-ratelimit-*-reset header", () => {
		const mapped = withNow(() =>
			mapError(
				apiCallError({
					message: "rate_limit_error",
					statusCode: 429,
					responseHeaders: { "anthropic-ratelimit-requests-reset": "2026-11-25T12:05:00Z" },
				}),
				"anthropic",
			),
		);
		expect(mapped.resetsAt).toBe(Date.parse("2026-11-25T12:05:00Z"));
		expect(mapped.retryAfterMs).toBe(300_000);
	});

	it("parses a z.AI-style 'reset at <timestamp>' quota message", () => {
		const mapped = withNow(() =>
			mapError(
				apiCallError({
					message: "Too Many Requests",
					statusCode: 429,
					responseBody: JSON.stringify({
						error: {
							code: "1308",
							message:
								"Usage limit reached for 5 hour. Your limit will reset at 2026-11-25 14:30:00",
						},
					}),
				}),
				"zai",
			),
		);
		expect(mapped.resetsAt).toBeDefined();
		expect(mapped.retryAfterMs).toBeGreaterThan(0);
	});

	const OPENCODE_GO_SAMPLE =
		"OpenCode Go usage limit reached (5-hour, resets in 4h 21m). To keep going now, turn on Extra Usage or upgrade to Go Plus at https://opencode.ai/console/wrk_01KQ5ECSXE0944B5GMB9ERNDD7/go.";
	const FOUR_H_21M = (4 * 60 + 21) * 60_000;

	it("parses OpenCode Go's relative 'resets in 4h 21m' from the response body", () => {
		const mapped = withNow(() =>
			mapError(
				apiCallError({
					message: OPENCODE_GO_SAMPLE,
					statusCode: 429,
					responseBody: JSON.stringify({
						type: "error",
						error: { type: "usage_limit", message: OPENCODE_GO_SAMPLE },
					}),
				}),
				"ai-sdk",
			),
		);
		expect(mapped.resetsAt).toBe(NOW + FOUR_H_21M);
		expect(mapped.retryAfterMs).toBe(FOUR_H_21M);
	});

	it("parses the relative reset from the message through the 'Failed after 3 attempts' RetryError", () => {
		// The advisory sample: the reset phrase is on the last APICallError's
		// message, with no parseable response body.
		const inner = apiCallError({ message: OPENCODE_GO_SAMPLE, statusCode: 429 });
		const retryError = new Error(
			`Failed after 3 attempts. Last error: AI_APICallError: ${OPENCODE_GO_SAMPLE}`,
		);
		Object.assign(retryError, { lastError: inner });
		const mapped = withNow(() => mapError(retryError, "ai-sdk"));
		expect(mapped.statusCode).toBe(429);
		expect(mapped.resetsAt).toBe(NOW + FOUR_H_21M);
		expect(mapped.message).toContain("usage limit resets at 2026-11-25T16:21:00.000Z");
	});

	it("parses the relative reset from a bare RetryError message with no lastError", () => {
		const retryError = new Error(
			`Failed after 3 attempts. Last error: AI_APICallError: ${OPENCODE_GO_SAMPLE}`,
		);
		const mapped = withNow(() => mapError(retryError, "ai-sdk"));
		expect(mapped.resetsAt).toBe(NOW + FOUR_H_21M);
	});

	const OPENCODE_GO_WEEKLY_SAMPLE =
		"OpenCode Go usage limit reached (weekly, resets in 1d 1h). To keep going now, turn on Extra Usage or upgrade to Go Plus at https://opencode.ai/console/wrk_01KQ5ECSXE0944B5GMB9ERNDD7/go.";
	const ONE_D_1H = 25 * 3_600_000;

	it("parses OpenCode Go's weekly 'resets in 1d 1h' through the RetryError lastError (#454)", () => {
		const inner = apiCallError({ message: OPENCODE_GO_WEEKLY_SAMPLE, statusCode: 429 });
		const retryError = new Error(
			`Failed after 3 attempts. Last error: AI_APICallError: ${OPENCODE_GO_WEEKLY_SAMPLE}`,
		);
		Object.assign(retryError, { lastError: inner });
		const mapped = withNow(() => mapError(retryError, "ai-sdk"));
		expect(mapped.statusCode).toBe(429);
		expect(mapped.resetsAt).toBe(NOW + ONE_D_1H);
		expect(mapped.retryAfterMs).toBe(ONE_D_1H);
		expect(mapped.message).toContain(
			`usage limit resets at ${new Date(NOW + ONE_D_1H).toISOString()}`,
		);
	});

	it("parses OpenCode Go's weekly reset from a bare RetryError message (#454)", () => {
		const retryError = new Error(
			`Failed after 3 attempts. Last error: AI_APICallError: ${OPENCODE_GO_WEEKLY_SAMPLE}`,
		);
		const mapped = withNow(() => mapError(retryError, "ai-sdk"));
		expect(mapped.resetsAt).toBe(NOW + ONE_D_1H);
	});

	it("parses OpenCode Go's weekly reset from the response body (#454)", () => {
		const mapped = withNow(() =>
			mapError(
				apiCallError({
					message: "Too Many Requests",
					statusCode: 429,
					responseBody: JSON.stringify({
						type: "error",
						error: { type: "usage_limit", message: OPENCODE_GO_WEEKLY_SAMPLE },
					}),
				}),
				"ai-sdk",
			),
		);
		expect(mapped.resetsAt).toBe(NOW + ONE_D_1H);
	});

	it.each([
		["resets in 21m", 21 * 60_000],
		["resets in 2d 3h", (2 * 24 + 3) * 3_600_000],
		["resets in 45s", 45_000],
		["resets in 1h", 3_600_000],
		["resets in 1h30m", 90 * 60_000],
		["will reset in 2 hours 5 minutes", 125 * 60_000],
		["Resets in 3 days", 3 * 24 * 3_600_000],
		// Day units (#454): OpenCode Go's weekly cap phrases its reset in days.
		["resets in 3d", 3 * 24 * 3_600_000],
		["resets in 1d 1h", 25 * 3_600_000],
		["resets in 2d 5h 30m", ((2 * 24 + 5) * 60 + 30) * 60_000],
		["resets in 1d 15m", (24 * 60 + 15) * 60_000],
		["resets in 1d 2h 3m 4s", (((24 + 2) * 60 + 3) * 60 + 4) * 1000],
		["resets in 1d1h", 25 * 3_600_000],
		["resets in 1 day 2 hours", 26 * 3_600_000],
	])("parses relative reset phrasing %p", (phrase, expectedMs) => {
		const mapped = withNow(() =>
			mapError(
				apiCallError({
					message: "Too Many Requests",
					statusCode: 429,
					responseBody: JSON.stringify({ error: { message: `Usage limit reached (${phrase}).` } }),
				}),
				"ai-sdk",
			),
		);
		expect(mapped.resetsAt).toBe(NOW + expectedMs);
	});

	it("ignores 'resets in' with no duration", () => {
		const mapped = withNow(() =>
			mapError(
				apiCallError({
					message: "Usage limit reached, resets in a while",
					statusCode: 429,
				}),
				"ai-sdk",
			),
		);
		expect(mapped.resetsAt).toBeUndefined();
	});

	it("keeps an explicit Retry-After over a parsed reset time", () => {
		const mapped = withNow(() =>
			mapError(
				apiCallError({
					message: "Too Many Requests",
					statusCode: 429,
					responseHeaders: { "retry-after": "30" },
					responseBody: JSON.stringify({ error: { resets_in_seconds: 9000 } }),
				}),
				"chatgpt-oauth",
			),
		);
		expect(mapped.retryAfterMs).toBe(30_000);
		expect(mapped.resetsAt).toBe(NOW + 9_000_000);
	});

	describe("only a usage limit mentions its reset in the message (#976)", () => {
		const headers = {
			"anthropic-ratelimit-requests-reset": "2026-11-25T12:05:00Z",
			"x-ratelimit-reset-tokens": "6m0s",
		};
		const map = (message: string, statusCode?: number, responseHeaders = {}) =>
			withNow(() => mapError(apiCallError({ message, statusCode, responseHeaders }), "p"));

		it.each([
			["Unauthorized", 401],
			["Internal Server Error", 500],
			["socket hang up", undefined],
		])("leaves it out of %p (%p)", (message, statusCode) => {
			const mapped = map(message, statusCode, headers);
			expect(mapped.message).toBe(`p request failed: ${message}`);
			// The time the headers gave stays available to callers.
			expect(mapped.resetsAt).toBe(NOW + 6 * 60_000);
		});

		it.each([402, 429, 529])("keeps it on a %p", (statusCode) => {
			expect(map("Too Many Requests", statusCode, headers).message).toBe(
				"p request failed: Too Many Requests (usage limit resets at 2026-11-25T12:06:00.000Z)",
			);
		});

		it.each(["Usage limit reached", "Rate limit reached", "Monthly quota exceeded"])(
			"keeps it on %p sent without a status",
			(message) => {
				expect(map(`${message}, resets in 5m`).message).toContain(
					"(usage limit resets at 2026-11-25T12:05:00.000Z)",
				);
			},
		);
	});

	describe("without a status, only the limit's opening states the reset (#1014)", () => {
		const resetOf = (err: Error) => {
			const { resetsAt, statusCode } = withNow(() => mapError(err, "p"));
			expect(statusCode).toBeUndefined();
			return resetsAt === undefined ? undefined : resetsAt - NOW;
		};

		it.each([
			'Rate limit exceeded for tool "resets in 20d"',
			"Usage limit reached for tool 'x, resets in 20d'",
			"Too many requests: `quota resets at 2026-12-25 12:00:00`",
			'LLMError: p request failed: Rate limit exceeded for tool "resets in 20d"',
			'Failed after 3 attempts. Last error: Rate limit exceeded for tool "resets in 20d"',
			'Failed after 3 attempts. Last error: AI_APICallError: Throttled "resets in 20d"',
		])("ignores a quoted one: %s", (message) => {
			expect(resetOf(new Error(message))).toBeUndefined();
		});

		it.each([
			[OPENCODE_GO_SAMPLE, FOUR_H_21M],
			['Usage limit reached, resets in 2h, tool "resets in 20d"', 7_200_000],
			["Usage limit reached for 5 hour. Your limit will reset at 2026-11-25T14:00:00Z", 7_200_000],
			["Limit reached, resets in 2h", 7_200_000],
			// No listed opening: the agent loop goes by the wording, so the reset stays.
			["Sorry, you've exceeded your weekly rate limit. It resets in 2h", 7_200_000],
			['{"message":"Usage limit reached, resets in 2h"}', 7_200_000],
		])("keeps the provider's own: %s", (message, expected) => {
			expect(resetOf(new Error(message))).toBe(expected);
		});

		it("reads the opening and the fields of a body the same way", () => {
			const message = 'Rate limit exceeded for tool "resets in 20d"';
			const withBody = (fields: Record<string, unknown>) =>
				resetOf(
					apiCallError({
						message,
						responseBody: JSON.stringify({ error: { message, ...fields } }),
					}),
				);
			expect(withBody({})).toBeUndefined();
			expect(withBody({ resets_in_seconds: 60 })).toBe(60_000);
			expect(withBody({ message: "Rate limit exceeded, resets in 2h" })).toBe(7_200_000);
		});

		it("still reads the whole message beside a limit status or code", () => {
			const message = 'Rate limit reached for "gpt-6", resets in 2h';
			for (const fields of [{ statusCode: 429 }, { code: "rate_limit_exceeded" }]) {
				const err = Object.assign(new Error(message), fields);
				expect(withNow(() => mapError(err, "p")).resetsAt).toBe(NOW + 7_200_000);
			}
		});
	});

	describe("without a status or a listed opening, a quoted reset is ignored (#1015)", () => {
		const resetOf = (err: Error) => {
			const { resetsAt } = withNow(() => mapError(err, "p"));
			return resetsAt === undefined ? undefined : resetsAt - NOW;
		};
		const body = (value: unknown) =>
			apiCallError({ message: "Refused", responseBody: JSON.stringify(value) });

		it.each([
			'Limit reached for tool "resets in 20d"',
			"Limit reached for tool 'resets in 20d'",
			"Limit reached for tool 'it's quota, resets in 20d'",
			"Limit reached for tool `resets in 20d`",
			"Limit reached for tool \u201cresets in 20d\u201d",
			"Limit reached for tool \u2018resets in 20d\u2019",
			"Limit reached for tool \u00abresets in 20d\u00bb",
			'Limit reached for tool "a \\"b\\" resets in 20d"',
			'Limit reached for tool "resets in 20d',
			'LLMError: p request failed: Limit reached for tool "resets in 20d"',
			'{"message":"Limit reached for tool \\"resets in 20d\\""}',
			"Tool 'usage limit reached, resets in 4h' not found",
			'Upstream error: {"message":"Limit reached for tool \\"resets in 20d\\""}',
		])("ignores it in a message: %s", (message) => {
			expect(resetOf(new Error(message))).toBeUndefined();
		});

		it.each([
			'Limit reached for "gpt-6", resets in 2h',
			'Limit reached for tool "resets in 20d", resets in 2h',
			"Sorry, you've exceeded your weekly rate limit. It resets in 2h",
			"Your users' usage limit is reached, resets in 2h",
			"weekly limit hit, resets in 2h",
			`{"error":{"message":"Sorry, you've hit the weekly limit. It resets in 2h"}}`,
			'Upstream error: {"error":{"message":"Sorry, weekly limit hit, resets in 2h"}}',
			"Error code: 429 - {'error': {'message': 'Slow down. The rate limit resets in 2h', 'code': 1}}",
			'"Sorry, weekly limit hit, resets in 2h"',
		])("keeps the provider's own: %s", (message) => {
			expect(resetOf(new Error(message))).toBe(7_200_000);
		});

		it("reads a body the same way, and its reset fields always", () => {
			const message = 'Limit reached for tool "resets in 20d"';
			expect(resetOf(body({ error: { message } }))).toBeUndefined();
			expect(resetOf(body({ error: { message, resets_in_seconds: 60 } }))).toBe(60_000);
			expect(resetOf(body({ error: { message: "Limit reached", detail: "Resets in 2h" } }))).toBe(
				7_200_000,
			);
			// Deeper than the fields are searched.
			expect(resetOf(body({ a: { b: { c: { d: { e: "Limit reached, resets in 2h" } } } } }))).toBe(
				7_200_000,
			);
		});

		it("still counts it beside a limit status", () => {
			const err = apiCallError({
				message: 'Rate limit exceeded for tool "resets in 20d"',
				statusCode: 429,
			});
			expect(resetOf(err)).toBe(20 * 24 * 3_600_000);
		});
	});

	it("leaves resetsAt undefined when the provider sends nothing", () => {
		const mapped = mapError(
			apiCallError({ message: "Internal Server Error", statusCode: 500 }),
			"zai",
		);
		expect(mapped.resetsAt).toBeUndefined();
	});
});

describe("LLMError native cause", () => {
	it("preserves originalError as the native Error cause", () => {
		const original = Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
		const err = new LLMError("p request failed", "p", undefined, original);
		expect(err.cause).toBe(original);
		expect(err.originalError).toBe(original);
	});

	it("sets no cause when there is no originalError", () => {
		const err = new LLMError("p request failed", "p", 500);
		expect(err.cause).toBeUndefined();
		expect(Object.hasOwn(err, "cause")).toBe(false);
	});

	it("carries the wrapped error as cause through mapError", () => {
		const original = failedSuccessfulResponse(coded("broken pipe", "EPIPE"));
		const mapped = mapError(original, "p");
		expect(mapped.cause).toBe(mapped.originalError);
		expect(mapped.cause).toBeDefined();
	});
});
