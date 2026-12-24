import { describe, expect, it, spyOn } from "bun:test";
import { z } from "zod";
import { attachEventLoopLabel, eventLoopOperations, withEventLoopLabel } from "../event-loop-label";
import { parseJsonSafe, parseJsonUntyped } from "../parse-json";

const schema = z.object({ name: z.string(), count: z.number() });

describe("parseJsonSafe", () => {
	it("returns the typed value for valid JSON matching the schema", () => {
		const result = parseJsonSafe(schema, '{"name":"polaris","count":3}');
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.value).toEqual({ name: "polaris", count: 3 });
		}
	});

	it("reports a JSON parse failure with the context label", () => {
		const result = parseJsonSafe(schema, "{not json", "tool_call");
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toContain("JSON parse failed (tool_call)");
		}
	});

	it("omits the parenthetical when no context is given", () => {
		const result = parseJsonSafe(schema, "{not json");
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toStartWith("JSON parse failed:");
			expect(result.error).not.toContain("(");
		}
	});

	it("reports a validation failure for well-formed JSON that violates the schema", () => {
		const result = parseJsonSafe(schema, '{"name":"x","count":"not-a-number"}', "payload");
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toContain("Validation failed (payload)");
		}
	});
});

describe("parseJsonUntyped", () => {
	it("returns the parsed value without a schema", () => {
		const result = parseJsonUntyped('{"a":[1,2,3]}');
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.value).toEqual({ a: [1, 2, 3] });
		}
	});

	it("labels large parses and restores the enclosing label on success and failure", () => {
		const label = new BigInt64Array(new SharedArrayBuffer(8));
		const detach = attachEventLoopLabel(label);
		const parse = JSON.parse;
		const observed: bigint[] = [];
		const spy = spyOn(JSON, "parse").mockImplementation((...args) => {
			observed.push(Atomics.load(label, 0));
			return parse(...args);
		});
		const value = "x".repeat(64 * 1024 - 2);
		const large = JSON.stringify(value);
		const prefix = 0xabcdef02n;
		const query = (BigInt(eventLoopOperations.query) << 33n) | prefix;
		const json = (BigInt(eventLoopOperations["json.parse"]) << 33n) | prefix;
		try {
			withEventLoopLabel(
				"query",
				() => {
					const valid = parseJsonUntyped(large);
					const afterSuccess = Atomics.load(label, 0);
					const invalid = parseJsonUntyped(`${large}!`);
					const afterFailure = Atomics.load(label, 0);
					const small = parseJsonUntyped("42");
					expect(valid).toEqual({ ok: true, value });
					expect(invalid.ok).toBe(false);
					expect(small).toEqual({ ok: true, value: 42 });
					expect(afterSuccess).toBe(query);
					expect(afterFailure).toBe(query);
				},
				"abcdef01",
			);
			expect(observed).toEqual([json, json, query]);
			expect(Atomics.load(label, 0)).toBe(0n);
		} finally {
			spy.mockRestore();
			detach();
		}
	});

	it("reports a parse failure with the context label", () => {
		const result = parseJsonUntyped("<<<", "relay-payload");
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toContain("JSON parse failed (relay-payload)");
		}
	});

	it("omits the parenthetical when no context is given", () => {
		const result = parseJsonUntyped("<<<");
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toStartWith("JSON parse failed:");
		}
	});
});
