import { describe, expect, it } from "bun:test";
import { LLMError } from "@bound/llm";
import { classifyRouteError, isRouteFailure, isTransientLLMError } from "../error-classification";

// Live text from #1079: the request was signed, the host slept, and AWS saw an old signature.
const EXPIRED =
	"bedrock request failed: Signature expired: 20261228T051757Z is now earlier than 20261228T052325Z (20261228T052825Z - 5 min.)";
const NOT_YET_CURRENT =
	"bedrock request failed: Signature not yet current: 20261228T053825Z is still later than 20261228T053325Z (20261228T052825Z + 5 min.)";

describe("signature-age rejections (#1079)", () => {
	for (const [label, message] of [
		["expired", EXPIRED],
		["not yet current", NOT_YET_CURRENT],
	] as const) {
		it(`a 403 "Signature ${label}" is retried as transient and is not an auth failure`, () => {
			const error = new LLMError(message, "bedrock", 403);
			expect(isTransientLLMError(error)).toBe(true);
			expect(classifyRouteError(error)).toBe("transport");
			expect(isRouteFailure(error)).toBe(true);
		});
	}

	it("finds the wording on a wrapped cause", () => {
		const cause = Object.assign(new Error("Signature expired: 20261228T051757Z is now earlier"), {
			statusCode: 403,
		});
		const error = new LLMError("bedrock request failed: Forbidden", "bedrock", 403, cause);
		expect(classifyRouteError(error)).toBe("transport");
	});

	it("an expired session token still classifies as auth", () => {
		const error = new LLMError(
			"bedrock request failed: ExpiredTokenException: The security token included in the request is expired",
			"bedrock",
			403,
		);
		expect(isTransientLLMError(error)).toBe(false);
		expect(classifyRouteError(error)).toBe("auth");
	});

	it("ignores signature wording that only repeats model output", () => {
		const error = new LLMError(EXPIRED, "bedrock", 403, undefined, undefined, undefined, true);
		expect(classifyRouteError(error)).toBe("auth");
	});

	it("ignores signature wording on a 5xx or a 2xx body failure", () => {
		expect(classifyRouteError(new LLMError(EXPIRED, "bedrock", 500))).toBe("server");
	});

	it("ignores an error without a status that only mentions the phrase", () => {
		const error = new Error('Type validation failed: Value: "Signature expired, sign in again"');
		expect(classifyRouteError(error)).toBe("server");
	});
});
