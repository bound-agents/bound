import { describe, expect, it } from "bun:test";
import { isRouteFault, isUnsendableRequest, namesRetentionMode } from "../route-fault";
import { LLMError } from "../types";

/** The rule `/v1/responses` and the relay executor share (#1000, #1003). */
const status = (code: number, wordingIgnored?: boolean) =>
	new LLMError("No", "test", code, undefined, undefined, undefined, wordingIgnored);
const named = (name: string, fields: Record<string, unknown> = {}) =>
	Object.assign(new Error("x"), { name, ...fields });

describe("isRouteFault", () => {
	it.each([
		[401, true],
		[402, true],
		[403, true],
		[429, true],
		[500, true],
		[503, true],
		[529, true],
		[400, false],
		[404, false],
		[413, false],
		[422, false],
	])("a %i: %p", (code, expected) => {
		expect(isRouteFault(status(code), "server")).toBe(expected);
	});

	it("ignores a 500 the SDK made up for a stream error", () => {
		expect(isRouteFault(status(500, true), "server")).toBe(false);
	});

	it("counts an account that cannot serve the model, whatever the status", () => {
		expect(isRouteFault(status(400), "model_unavailable")).toBe(true);
	});

	it("finds a connection code in the cause chain", () => {
		const error = new Error("x", { cause: Object.assign(new Error("y"), { code: "ECONNRESET" }) });
		expect(isRouteFault(error, "transport")).toBe(true);
	});

	it.each([
		["Error: getaddrinfo ENOTFOUND provider.invalid", true],
		["LLMError: anthropic request failed: Cannot connect to API: refused", true],
		["Remote inference timed out before-response (host h, stream s)", true],
		["AWS credential refresh failed (no network fault detected)", true],
		["certificate has expired", true],
		["Tool getaddrinfo ENOTFOUND not found", false],
		["x.map is not a function", false],
	])("by wording, '%s': %p", (message, expected) => {
		expect(isRouteFault(new Error(message), "server")).toBe(expected);
	});

	it("ignores wording the provider may only be quoting", () => {
		const quoted = new LLMError(
			"certificate has expired",
			"test",
			undefined,
			undefined,
			undefined,
			undefined,
			true,
		);
		expect(isRouteFault(quoted, "server")).toBe(false);
	});
});

describe("isUnsendableRequest", () => {
	it.each([
		["the SDK's error", new Error("x", { cause: named("AI_InvalidPromptError") }), true],
		["a backend setting", named("AI_InvalidArgumentError", { argument: "region" }), false],
		["a relayed text", new Error("LLMError: Invalid prompt: empty"), true],
		["a provider's status", new LLMError("Invalid prompt: empty", "test", 400), false],
		["any other error", new Error("boom"), false],
	])("%s", (_name, error, expected) => {
		expect(isUnsendableRequest(error)).toBe(expected);
	});
});

it("namesRetentionMode finds the wording anywhere in a request", () => {
	expect(namesRetentionMode([{ a: ["Data Retention Mode 'x'"] }])).toBe(true);
	expect(namesRetentionMode([{ a: ["retention"] }])).toBe(false);
});
