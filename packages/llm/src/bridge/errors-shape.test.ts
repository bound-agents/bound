import { describe, expect, it } from "bun:test";
import { inspect } from "node:util";
import { LLMError } from "../types";
import { mapError } from "./errors";
import { mapChunks } from "./stream";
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

function revoked(target: object): object {
	const { proxy, revoke } = Proxy.revocable(target, {});
	revoke();
	return proxy;
}

const thrownOf = (mapped: LLMError) => (mapped.originalError as { thrown?: unknown }).thrown;

describe("mapError never throws and keeps what was thrown (#1025)", () => {
	const trap = () => {
		throw new Error("trap");
	};
	const unreadable: Array<[string, object]> = [
		["a revoked proxy", revoked({})],
		["a revoked proxy of an error", revoked(new Error("x"))],
		["a revoked proxy of an LLMError", revoked(new LLMError("x", "p"))],
		["a throwing getPrototypeOf trap", new Proxy({}, { getPrototypeOf: trap })],
		["a throwing get trap", new Proxy(new Error("x"), { get: trap })],
		[
			"an error with a throwing message",
			Object.defineProperty(new Error("x"), "message", { get: trap }),
		],
	];

	it.each(unreadable)("maps %s", (_name, thrown) => {
		const mapped = mapError(thrown, "p");
		expect(mapped).toBeInstanceOf(LLMError);
		expect(mapped.message).toBe("p request failed: Unknown error");
		expect(thrownOf(mapped) === thrown).toBe(true);
		// Code that follows causes must not reach what it cannot read.
		expect(mapped.originalError?.cause).toBeUndefined();
	});

	it.each(unreadable)("maps %s from a stream's error part", async (_name, thrown) => {
		const parts = (async function* () {
			yield { type: "error", error: thrown };
		})();
		let caught: unknown;
		try {
			for await (const _ of mapChunks(parts as never, {} as never)) {
				// Drain until the error surfaces.
			}
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(LLMError);
		expect(thrownOf(caught as LLMError) === thrown).toBe(true);
	});

	it("keeps the status of an error whose message cannot be read", () => {
		const err = Object.assign(new Error("x"), { statusCode: 503 });
		Object.defineProperty(err, "message", { get: trap });
		expect(mapError(err, "p").statusCode).toBe(503);
	});

	it("keeps a thrown plain object without printing it", () => {
		const thrown = { message: "Refused", status: 503, request: { body: ["pri", "vate"].join("") } };
		const mapped = mapError(thrown, "p");
		expect(thrownOf(mapped)).toBe(thrown);
		expect(mapped.statusCode).toBe(503);
		expect(mapped.message).toBe("p request failed: HTTP 503: Refused");
		expect(mapped.originalError?.message).toBe("[object Object]");
		expect(mapped.originalError?.cause).toBeUndefined();
		expect(Object.keys(mapped.originalError ?? {})).toEqual([]);
		for (const printed of [inspect(mapped), Bun.inspect(mapped), JSON.stringify(mapped)]) {
			expect(printed).not.toContain("private");
		}
	});

	it("keeps an error that can be read as it is", () => {
		const err = new Error("Refused", { cause: { detail: "x" } });
		expect(mapError(err, "p").originalError).toBe(err);
		const own = new LLMError("x", "p");
		expect(mapError(own, "q")).toBe(own);
	});

	it("reads an invalid-request type in an array like the plain type", () => {
		const mapped = (field: string, value: unknown) => {
			const error = {
				message: "Usage limit reached, resets at 2099-01-01T00:00:00Z",
				[field]: value,
			};
			return mapError(
				Object.assign(new Error("Type validation failed"), { value: { error } }),
				"p",
			);
		};
		for (const field of ["type", "code"]) {
			const plain = mapped(field, "invalid_request_error");
			const wrapped = mapped(field, ["invalid_request_error"]);
			expect(wrapped.statusCode).toBeUndefined();
			expect(wrapped.message).toBe(plain.message);
			expect(wrapped.resetsAt).toBe(plain.resetsAt as number);
			expect(mapped(field, ["other"]).statusCode).toBe(429);
		}
	});
});
