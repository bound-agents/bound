import { describe, expect, it } from "bun:test";
import { LLMError } from "../types";
import { mapError } from "./errors";
import { withUsageLimitResets } from "./usage-limit-frames";

const DEPTH = 100_000;
/** JSON nested `DEPTH` levels deep around `inner`. */
const nest = (open: string, inner: string, close: string) =>
	open.repeat(DEPTH) + inner + close.repeat(DEPTH);
const deepObject = nest('{"a":', '"Limit reached, resets in 2h"', "}");
const deepArray = nest("[", '"Limit reached, resets in 2h"', "]");
const deepErrors = nest('{"error":', '"Limit reached"', "}");

describe("mapError never throws because of an error's shape (#1022)", () => {
	it.each([
		["objects", deepObject],
		["arrays", deepArray],
	])("reads a body or message of deeply nested %s", (_name, text) => {
		for (const err of [
			Object.assign(new Error("Refused"), { responseBody: text }),
			new Error(text),
		]) {
			const before = Date.now();
			const mapped = mapError(err, "p");
			expect(mapped).toBeInstanceOf(LLMError);
			expect(mapped.originalError).toBe(err);
			expect(Math.round(((mapped.resetsAt ?? 0) - before) / 60_000)).toBe(120);
		}
	});

	it.each([401, 429, 500])("keeps the status %d beside a deeply nested body", (statusCode) => {
		for (const responseBody of [deepObject, deepArray, deepErrors]) {
			const err = Object.assign(new Error("Refused"), { statusCode, responseBody });
			const mapped = mapError(err, "p");
			expect(mapped.statusCode).toBe(statusCode);
			expect(mapped.originalError).toBe(err);
			expect(mapped.message).toContain("Refused");
		}
	});

	it("reads a frame whose type, code or status is not text or a number", () => {
		for (const odd of [JSON.parse(deepArray), { toString: 1, valueOf: 1 }]) {
			for (const field of ["type", "code", "status"]) {
				const error = { message: "Usage limit reached, resets in 2h", [field]: odd };
				const err = Object.assign(new Error("Type validation failed"), { value: { error } });
				const mapped = mapError(err, "p");
				expect(mapped.statusCode).toBe(429);
				expect(mapped.originalError).toBe(err);
			}
		}
	});

	it("maps thrown values that cannot be printed or walked", () => {
		const cyclic: Record<string, unknown> = {};
		cyclic.error = { error: cyclic };
		const self: Record<string, unknown> = { text: "no reset" };
		self.self = self;
		const hostile = {
			status: 503,
			get message(): string {
				throw new Error("unreadable");
			},
		};
		for (const thrown of [
			JSON.parse(deepErrors),
			JSON.parse(deepArray),
			cyclic,
			Object.create(null),
			{ message: self },
			hostile,
		]) {
			const mapped = mapError(thrown, "p");
			expect(mapped).toBeInstanceOf(LLMError);
			expect(mapped.message).toStartWith("p request failed: ");
			expect(mapped.originalError).toBeInstanceOf(Error);
		}
		expect(mapError(hostile, "p").statusCode).toBe(503);
		// What cannot be printed is still there to inspect.
		expect(mapError(cyclic, "p").originalError?.message).toBe("[object Object]");
		const bare = Object.create(null);
		expect(mapError(bare, "p").originalError?.cause).toBe(bare);
	});

	it("maps an Error whose message is not text", () => {
		const err = Object.assign(new Error(), { message: { text: "x" }, responseBody: "Refused" });
		const mapped = mapError(err, "p");
		expect(mapped.message).toContain("Refused");
		expect(mapped.originalError).toBe(err);
	});

	it("passes on a stream frame that is nested too deeply to rewrite", async () => {
		const frame = `data: {"type":"error","error":{"type":${deepArray},"message":"x"}}\n\n`;
		const wrapped = withUsageLimitResets(
			(async () => new Response(frame)) as unknown as typeof fetch,
		);
		const response = await wrapped("https://provider.test");
		expect((await response.text()) === frame).toBe(true);
	});

	it("reads a message of deeply nested printed fields", () => {
		const err = new Error(`Limit reached ${"x':\u00ab".repeat(DEPTH)} resets in 20d`);
		const mapped = mapError(err, "p");
		expect(mapped.originalError).toBe(err);
		expect(mapped.resetsAt).toBeUndefined();
	});
});
