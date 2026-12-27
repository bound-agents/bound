/**
 * Property tests for LLM error classification — the predicates that decide
 * whether a failed inference call is retried as a transport blip, escalated to
 * a backend-fallback path, or surfaced as a hard error.
 *
 * Each rule below cost a real incident to learn (intermittent bedrock-mantle
 * 5xx mid-stream, z.ai socket drops, the 35-min inactivity stall that must NOT
 * retry). The properties pin the status-code partition so a future edit can't
 * silently reclassify a whole HTTP class.
 *
 *   E1 4xx (except 429) is never transient — a malformed request fails
 *      identically on retry.
 *   E2 5xx is always transient — server faults clear on backoff.
 *   E3 429 is never "transient" (it routes through rate-limit logic instead).
 *   E4 Known transport-error message fragments are transient regardless of
 *      casing context, and the one-word "timeout" stall is NOT.
 *   R1 isRateLimitStatus fires on 429/529/402 for any message.
 *   R2 With no status, isRateLimitStatus fires on every isQuotaCapMessage, and
 *      not on ordinary text, even text that names a limit.
 */
import { describe, expect, it } from "bun:test";
import { LLMError } from "@bound/llm";
import fc from "fast-check";
import {
	classifyRouteError,
	isConnectionLevelError,
	isPayloadTooLargeError,
	isQuotaCapMessage,
	isRateLimitStatus,
	isRouteFailure,
	isTransientLLMError,
} from "./error-classification";

const err = (statusCode: number | undefined, message = "boom") =>
	new LLMError(message, "test-provider", statusCode);

describe("isTransientLLMError — status-code partition (E1–E3)", () => {
	it("treats 4xx (except 429) as non-transient", () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 400, max: 499 }).filter((c) => c !== 429),
				fc.string(),
				(statusCode, message) => {
					expect(isTransientLLMError(err(statusCode, message))).toBe(false);
				},
			),
		);
	});

	it("treats 5xx as transient", () => {
		fc.assert(
			fc.property(fc.integer({ min: 500, max: 599 }), fc.string(), (statusCode, message) => {
				expect(isTransientLLMError(err(statusCode, message))).toBe(true);
			}),
		);
	});

	it("never classifies 429 as transient (rate-limit logic owns it)", () => {
		fc.assert(
			fc.property(fc.string(), (message) => {
				expect(isTransientLLMError(err(429, message))).toBe(false);
			}),
		);
	});
});

describe("isTransientLLMError — message pattern matching (E4)", () => {
	const TRANSIENT_FRAGMENTS = [
		"http2",
		"ECONNRESET",
		"socket hang up",
		"socket connection was closed",
		"timed out",
		"ETIMEDOUT",
	];

	it("flags any message containing a known transient fragment (no status)", () => {
		fc.assert(
			fc.property(
				fc.constantFrom(...TRANSIENT_FRAGMENTS),
				fc.string(),
				fc.string(),
				(fragment, prefix, suffix) => {
					// Plain Error (no statusCode) so only the message path runs.
					const error = new Error(`${prefix}${fragment}${suffix}`);
					expect(isTransientLLMError(error)).toBe(true);
				},
			),
		);
	});

	it("does not treat the one-word inactivity 'timeout' stall as transient", () => {
		// "LLM response timeout" is the 35-min inactivity abort — a genuine stall,
		// deliberately distinct from the two-word "timed out" transport fault.
		expect(isTransientLLMError(new Error("LLM response timeout"))).toBe(false);
	});

	it("returns false for arbitrary messages with no transient fragment", () => {
		fc.assert(
			fc.property(fc.string(), (message) => {
				const hasFragment = TRANSIENT_FRAGMENTS.some((f) => message.includes(f));
				fc.pre(!hasFragment);
				expect(isTransientLLMError(new Error(message))).toBe(false);
			}),
		);
	});
});

describe("isRateLimitStatus (R1–R2)", () => {
	it("fires on 429/529/402 regardless of message", () => {
		fc.assert(
			fc.property(fc.constantFrom(429, 529, 402), fc.string(), (statusCode, message) => {
				expect(isRateLimitStatus(statusCode, message)).toBe(true);
			}),
		);
	});

	it("fires on every quota-cap message when status is absent", () => {
		fc.assert(
			fc.property(
				fc.constantFrom("quota", "usage limit", "billing", "weekly limit"),
				fc.string(),
				(cap, text) => {
					const message = `${text} ${cap} ${text}`;
					expect(isQuotaCapMessage(message)).toBe(true);
					expect(isRateLimitStatus(undefined, message)).toBe(true);
				},
			),
		);
	});

	it("does not fire on ordinary text when status is absent", () => {
		const words =
			"the tool returned an unexpected value token context limit reached connection reset requests accredited throttled_job";
		fc.assert(
			fc.property(fc.array(fc.constantFrom(...words.split(" "))), (text) => {
				expect(isRateLimitStatus(undefined, text.join(" "))).toBe(false);
			}),
		);
	});

	it("is false for non-rate-limit status codes whatever the message", () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 200, max: 599 }).filter((c) => c !== 429 && c !== 529 && c !== 402),
				fc.string(),
				(statusCode, message) => {
					expect(isRateLimitStatus(statusCode, message)).toBe(false);
				},
			),
		);
	});
});

describe("isQuotaCapMessage", () => {
	it("matches any message embedding a quota/billing keyword (case-insensitive)", () => {
		fc.assert(
			fc.property(
				fc.constantFrom("quota", "usage limit", "payment", "billing", "credit", "credits"),
				fc.string(),
				fc.string(),
				(keyword, prefix, suffix) => {
					// Pad with spaces so the \b word-boundary anchors fire even if the
					// random affixes are alphanumerics adjacent to the keyword.
					const message = `${prefix} ${keyword} ${suffix}`;
					expect(isQuotaCapMessage(message)).toBe(true);
				},
			),
		);
	});
});

describe("classifyRouteError (#285, R-RT11/R-RT13 partition)", () => {
	it("maps 429 / 529 / 402 and quota-cap messages to rate_limit", () => {
		expect(classifyRouteError(err(429))).toBe("rate_limit");
		expect(classifyRouteError(err(529))).toBe("rate_limit");
		expect(classifyRouteError(err(402))).toBe("rate_limit");
		expect(classifyRouteError(new Error("weekly usage limit reached"))).toBe("rate_limit");
	});

	it("maps 401 / 403 to auth", () => {
		expect(classifyRouteError(err(401))).toBe("auth");
		expect(classifyRouteError(err(403))).toBe("auth");
	});

	it("maps a non-refusal 400 to driver_bug", () => {
		expect(classifyRouteError(err(400, "malformed request"))).toBe("driver_bug");
	});

	it("maps Bedrock's data-retention model rejection to model_unavailable (#651)", () => {
		const message =
			"ai-sdk request failed: The model returned the following errors: data retention mode 'default' is not available for this model";
		expect(classifyRouteError(err(400, message))).toBe("model_unavailable");
		// Wrapped: the provider text sits on the cause chain only.
		const wrapped = new LLMError("Bad Request", "bedrock", 400, new Error(message));
		expect(classifyRouteError(wrapped)).toBe("model_unavailable");
		expect(isRouteFailure(err(400, message))).toBe(true);
		// An unrelated ValidationException stays a driver bug.
		expect(classifyRouteError(err(400, "ValidationException: messages: field required"))).toBe(
			"driver_bug",
		);
	});

	it("maps 5xx to server", () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 500, max: 599 }).filter((c) => c !== 529),
				(statusCode) => {
					expect(classifyRouteError(err(statusCode))).toBe("server");
				},
			),
		);
	});

	it("maps a status-less transient transport signature to transport", () => {
		expect(classifyRouteError(new Error("socket hang up"))).toBe("transport");
		expect(classifyRouteError(new Error("ECONNRESET while reading"))).toBe("transport");
	});

	it("maps a status-less non-transport error to server (still backs the route off)", () => {
		expect(classifyRouteError(new Error("something unexpected"))).toBe("server");
	});

	it("maps HTTP 413 to payload_too_large (status, wrapped LLMError, and status-less text)", () => {
		expect(classifyRouteError(err(413))).toBe("payload_too_large");
		expect(
			classifyRouteError(new LLMError("Request Entity Too Large", "github-copilot", 413)),
		).toBe("payload_too_large");
		const wrapped = new LLMError(
			"ai-sdk request failed",
			"github-copilot",
			undefined,
			new Error("Request Entity Too Large"),
		);
		expect(classifyRouteError(wrapped)).toBe("payload_too_large");
		expect(classifyRouteError(new Error("413 Payload Too Large"))).toBe("payload_too_large");
	});

	it("does not read 413 wording on an error with a different status", () => {
		expect(classifyRouteError(err(400, "payload too large"))).toBe("driver_bug");
		expect(isPayloadTooLargeError(err(500, "request entity too large"))).toBe(false);
	});

	it("treats a 413 as request-scoped, not a route failure (no failover)", () => {
		expect(isRouteFailure(err(413))).toBe(false);
		expect(isRouteFailure(err(400))).toBe(true);
		expect(isRouteFailure(err(429))).toBe(true);
	});

	it("maps an uncommon hard 4xx (404/422) to driver_bug", () => {
		expect(classifyRouteError(err(404))).toBe("driver_bug");
		expect(classifyRouteError(err(422))).toBe("driver_bug");
	});

	describe("failed 2xx read (#371)", () => {
		const failed2xx = (message: string, originalError?: Error) =>
			new LLMError(message, "test-provider", 200, originalError);
		const base = "p request failed: Failed to process successful response";

		it("maps a mid-stream socket drop to transport", () => {
			for (const detail of [
				"ECONNRESET: socket hang up",
				"EPIPE: broken pipe",
				"TypeError: terminated ← UND_ERR_SOCKET: other side closed",
				"ERR_STREAM_PREMATURE_CLOSE: Premature close",
				"TypeError: fetch failed",
			]) {
				expect(classifyRouteError(failed2xx(`${base} — ${detail}`))).toBe("transport");
			}
		});

		it("reads the termination off the original error's cause chain", () => {
			const original = new Error("Failed to process successful response", {
				cause: new TypeError("terminated"),
			});
			expect(classifyRouteError(failed2xx(base, original))).toBe("transport");
			const abort = new Error("Failed to process successful response", {
				cause: Object.assign(new Error("body read"), { name: "AbortError" }),
			});
			expect(classifyRouteError(failed2xx(base, abort))).toBe("transport");
		});

		it("keeps a schema or parse failure on a 2xx body as driver_bug", () => {
			expect(
				classifyRouteError(
					failed2xx(`${base} — AI_TypeValidationError: Type validation failed: Error message: x`),
				),
			).toBe("driver_bug");
			expect(classifyRouteError(failed2xx(base))).toBe("driver_bug");
		});

		it("ignores termination words inside an embedded Value:/Text: payload", () => {
			const payloadError = (name: string, message: string) =>
				Object.assign(new Error(message), { name });
			const causes = [
				payloadError(
					"AI_TypeValidationError",
					'Type validation failed: Value: {"delta":{"content":"the deploy was aborted"}}.\nError message: expected string, received number',
				),
				payloadError(
					"AI_JSONParseError",
					'JSON parsing failed: Text: data: {"t":"connection terminated"}.\nError message: Unexpected token',
				),
				// Name lost in transit: the message prefix alone still marks a payload link.
				new Error(
					'Type validation failed: Value: {"t":"the deploy was aborted, connection terminated"}.\nError message: x',
				),
				// A non-AI-SDK link carrying an embedded payload suffix.
				new Error('decode failed Value: {"t":"connection terminated"}'),
			];
			for (const cause of causes) {
				const original = new Error("Failed to process successful response", { cause });
				expect(classifyRouteError(failed2xx(base, original))).toBe("driver_bug");
			}
		});
	});
});

describe("isConnectionLevelError — cause traversal and payload boundaries", () => {
	const coded = (message: string, code: string, cause?: unknown) =>
		Object.assign(new Error(message, cause !== undefined ? { cause } : undefined), { code });
	const wrap = (depth: number, inner: unknown): unknown => {
		let current = inner;
		for (let i = 0; i < depth; i++) current = new Error(`wrapper ${i}`, { cause: current });
		return current;
	};

	it("reads a transport code through LLMError's native cause", () => {
		const err = new LLMError("p request failed", "p", undefined, coded("dns", "ENOTFOUND"));
		expect(isConnectionLevelError(err)).toBe(true);
		expect(classifyRouteError(err)).toBe("transport");
	});

	it("finds a transport code six links deep and no deeper", () => {
		expect(isConnectionLevelError(wrap(5, coded("refused", "ECONNREFUSED")))).toBe(true);
		expect(isConnectionLevelError(wrap(6, coded("refused", "ECONNREFUSED")))).toBe(false);
	});

	it("falls back to a legacy originalError link when cause is absent", () => {
		const legacy = Object.assign(new Error("p request failed"), {
			originalError: new Error("wrapped", { cause: coded("reset", "ECONNRESET") }),
		});
		expect(isConnectionLevelError(legacy)).toBe(true);
	});

	it("does not classify connection words inside model payloads as connection errors", () => {
		const named = (name: string, message: string) => Object.assign(new Error(message), { name });
		const lookalikes = [
			named(
				"AI_TypeValidationError",
				'Type validation failed: Value: {"t":"fetch failed: getaddrinfo ENOTFOUND"}.\nError message: x',
			),
			named(
				"AI_JSONParseError",
				'JSON parsing failed: Text: {"t":"ECONNREFUSED"}.\nError message: y',
			),
			// Name lost in transit: the prefix alone marks the boundary.
			new Error('Type validation failed: Value: {"t":"ECONNRESET fetch failed"}'),
			// A non-AI-SDK link with an embedded payload suffix.
			new Error('decode failed Value: {"t":"getaddrinfo ENOTFOUND api.example.com"}'),
			// A coded transport error behind a payload boundary is not reached.
			Object.assign(
				new Error("Type validation failed: Value: {}", { cause: coded("x", "ENOTFOUND") }),
				{
					name: "AI_TypeValidationError",
				},
			),
		];
		for (const lookalike of lookalikes) {
			const original = new Error("Failed to process successful response", { cause: lookalike });
			expect(isConnectionLevelError(original)).toBe(false);
			expect(
				isConnectionLevelError(new LLMError("p request failed", "p", undefined, original)),
			).toBe(false);
		}
	});
});
