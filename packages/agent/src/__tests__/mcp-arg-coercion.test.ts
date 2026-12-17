import { describe, expect, it } from "bun:test";
import { coerceArgsFromSchema, mergeRepeatedFlags } from "../mcp-arg-coercion";

const schema = {
	type: "object" as const,
	properties: {
		elements: { type: "string" },
		label: { type: "string" },
		count: { type: "number" },
		tags: { type: "array" },
		options: { type: "object" },
		mode: { enum: ["Fast", "Slow"] },
		flag: { type: "boolean" },
	},
};

describe("coerceArgsFromSchema (#781)", () => {
	it("passes a single JSON-array value to a string prop verbatim", () => {
		const elements = '[{"type":"cameraUpdate","width":400,"height":300,"x":0,"y":0}]';
		expect(coerceArgsFromSchema({ elements }, schema)).toEqual({ elements });
	});

	it("passes a single JSON-object value to a string prop verbatim", () => {
		const elements = '{"type":"rectangle","x":0}';
		expect(coerceArgsFromSchema({ elements }, schema)).toEqual({ elements });
	});

	it("passes one-element and empty JSON arrays to a string prop verbatim", () => {
		expect(coerceArgsFromSchema({ label: '["only"]' }, schema)).toEqual({ label: '["only"]' });
		expect(coerceArgsFromSchema({ label: "[]" }, schema)).toEqual({ label: "[]" });
	});

	it("keeps last-wins for repeated scalar flags", () => {
		expect(
			coerceArgsFromSchema(
				{
					label: ["a", "b"],
					count: ["5", "10"],
					flag: ["false", "true"],
					mode: ["fast", "slow"],
					options: ["{}", '{"a":1}'],
				},
				schema,
			),
		).toEqual({ label: "b", count: 10, flag: true, mode: "Slow", options: { a: 1 } });
	});

	it("gives a repeated string flag its last value verbatim even when that value is JSON", () => {
		expect(coerceArgsFromSchema({ label: ["x", "[1,2]"] }, schema)).toEqual({ label: "[1,2]" });
	});

	it("collects repeated array flags in command-line order", () => {
		expect(coerceArgsFromSchema({ tags: ["a", "b", "c"] }, schema)).toEqual({
			tags: ["a", "b", "c"],
		});
		expect(coerceArgsFromSchema({ tags: ['["x"]', "y"] }, schema)).toEqual({
			tags: ['["x"]', "y"],
		});
	});

	it("keeps object, number, boolean, enum and array coercion for single values", () => {
		expect(
			coerceArgsFromSchema(
				{ options: '{"k":"v"}', count: "3", flag: "false", mode: "slow", tags: '["a","b"]' },
				schema,
			),
		).toEqual({ options: { k: "v" }, count: 3, flag: false, mode: "Slow", tags: ["a", "b"] });
		expect(coerceArgsFromSchema({ tags: "only" }, schema)).toEqual({ tags: ["only"] });
	});

	it("leaves arrays that are not flag values untouched", () => {
		expect(coerceArgsFromSchema({ tags: [1, 2], label: [1] }, schema)).toEqual({
			tags: [1, 2],
			label: [1],
		});
	});
});

describe("mergeRepeatedFlags (#781)", () => {
	it("overlays repeated values as arrays and keeps the positional subcommand", () => {
		expect(
			mergeRepeatedFlags(
				{ subcommand: "s", tag: "b", q: "x" },
				{ tag: ["a", "b"], subcommand: ["p", "s"] },
			),
		).toEqual({ subcommand: "s", tag: ["a", "b"], q: "x" });
	});

	it("returns the flag values unchanged without repeated flags", () => {
		expect(mergeRepeatedFlags({ subcommand: "s", q: "x" }, undefined)).toEqual({
			subcommand: "s",
			q: "x",
		});
	});

	it("keeps a repeated __proto__ flag as an own property", () => {
		const merged = mergeRepeatedFlags({}, JSON.parse('{"__proto__":["a","b"]}'));
		expect(Object.getPrototypeOf(merged)).toBe(Object.prototype);
		expect(Object.hasOwn(merged, "__proto__")).toBe(true);
	});
});
