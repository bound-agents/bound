import { describe, expect, it } from "bun:test";
import { LLMError } from "@bound/llm";
import {
	classifyRouteError,
	isContextLengthExceededError,
	isRouteFailure,
} from "./error-classification";

/**
 * #748: a prompt past the model's context window is request-scoped. Every
 * route for the model shares the window, so failing over only repeats the
 * rejection (Bedrock returns it as a 400, which read as a driver bug).
 */
describe("context-length rejections are request-scoped (#748)", () => {
	const messages = [
		"prompt is too long: 1206928 tokens > 1000000 maximum",
		"This model's maximum context length is 128000 tokens. However, your messages resulted in 130000 tokens.",
		"context_length_exceeded",
		"Input is too long for requested model.",
	];

	for (const message of messages) {
		it(`classifies "${message.slice(0, 40)}" as payload_too_large, not a route failure`, () => {
			const err = new LLMError(message, "bedrock", 400);
			expect(isContextLengthExceededError(err)).toBe(true);
			expect(classifyRouteError(err)).toBe("payload_too_large");
			expect(isRouteFailure(err)).toBe(false);
		});
	}

	it("reads the wording through a wrapped cause and with no status", () => {
		const wrapped = new LLMError(
			"ai-sdk request failed",
			"bedrock",
			undefined,
			new Error("ValidationException: prompt is too long: 210000 tokens > 200000 maximum"),
		);
		expect(classifyRouteError(wrapped)).toBe("payload_too_large");
		expect(isRouteFailure(new Error("context_length_exceeded"))).toBe(false);
	});

	it("leaves rate limits and other 400s as route failures", () => {
		expect(classifyRouteError(new LLMError("prompt is too long", "x", 429))).toBe("rate_limit");
		expect(isRouteFailure(new LLMError("prompt is too long", "x", 429))).toBe(true);
		expect(classifyRouteError(new LLMError("invalid tool schema", "x", 400))).toBe("driver_bug");
		expect(isContextLengthExceededError(new LLMError("prompt is too long", "x", 500))).toBe(false);
	});
});
