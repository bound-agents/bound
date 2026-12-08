import { describe, expect, it } from "bun:test";
import {
	coerceElicitationField,
	type ElicitationRequestedSchema,
	elicitationEnumOptions,
	validateElicitationContent,
} from "../mcp-elicitation";

describe("elicitationEnumOptions", () => {
	it("reads oneOf, enum + enumNames, and multi-select items", () => {
		expect(
			elicitationEnumOptions({
				type: "string",
				oneOf: [{ const: "a", title: "A" }, { const: "b" }],
			}),
		).toEqual([
			{ value: "a", label: "A" },
			{ value: "b", label: "b" },
		]);
		expect(elicitationEnumOptions({ type: "string", enum: ["x", "y"], enumNames: ["X"] })).toEqual([
			{ value: "x", label: "X" },
			{ value: "y", label: "y" },
		]);
		expect(
			elicitationEnumOptions({ type: "array", items: { anyOf: [{ const: "p", title: "P" }] } }),
		).toEqual([{ value: "p", label: "P" }]);
		expect(elicitationEnumOptions({ type: "array", items: { enum: ["q"] } })).toEqual([
			{ value: "q", label: "q" },
		]);
		expect(elicitationEnumOptions({ type: "array" })).toEqual([]);
		expect(elicitationEnumOptions({ type: "string" })).toEqual([]);
	});
});

describe("coerceElicitationField", () => {
	it("coerces booleans", () => {
		expect(coerceElicitationField({ type: "boolean" }, "Yes")).toEqual({ ok: true, value: true });
		expect(coerceElicitationField({ type: "boolean" }, "0")).toEqual({ ok: true, value: false });
		expect(coerceElicitationField({ type: "boolean" }, "maybe").ok).toBe(false);
	});

	it("coerces numbers and integers with bounds", () => {
		expect(coerceElicitationField({ type: "number" }, "1.5")).toEqual({ ok: true, value: 1.5 });
		expect(coerceElicitationField({ type: "number" }, "")).toMatchObject({ ok: false });
		expect(coerceElicitationField({ type: "integer" }, "1.5")).toMatchObject({
			error: "expected an integer",
		});
		expect(coerceElicitationField({ type: "integer", minimum: 2 }, "1")).toMatchObject({
			error: "must be >= 2",
		});
		expect(coerceElicitationField({ type: "integer", maximum: 2 }, "3")).toMatchObject({
			error: "must be <= 2",
		});
	});

	it("coerces multi-select lists and strings", () => {
		const multi = { type: "array" as const, items: { enum: ["a", "b"] }, minItems: 1, maxItems: 1 };
		expect(coerceElicitationField(multi, "a")).toEqual({ ok: true, value: ["a"] });
		expect(coerceElicitationField(multi, "")).toMatchObject({ error: "choose at least 1" });
		expect(coerceElicitationField(multi, "a, b")).toMatchObject({ error: "choose at most 1" });
		expect(coerceElicitationField(multi, "c")).toMatchObject({ ok: false });
		expect(coerceElicitationField({ type: "string", enum: ["a"] }, "z")).toMatchObject({
			ok: false,
		});
		expect(coerceElicitationField({ type: "string", maxLength: 2 }, "abc")).toMatchObject({
			ok: false,
		});
		expect(coerceElicitationField({ type: "string" }, " hi ")).toEqual({ ok: true, value: " hi " });
	});
});

describe("validateElicitationContent", () => {
	const schema: ElicitationRequestedSchema = {
		type: "object",
		properties: {
			name: { type: "string" },
			ok: { type: "boolean" },
			n: { type: "number" },
			tags: { type: "array", items: { enum: ["a"] } },
		},
		required: ["name"],
	};

	it("rejects non-objects, missing required fields, and mistyped values", () => {
		expect(validateElicitationContent(schema, null)).toMatchObject({ ok: false });
		expect(validateElicitationContent(schema, [])).toMatchObject({ ok: false });
		expect(validateElicitationContent(schema, {})).toEqual({ ok: false, error: "name: required" });
		expect(validateElicitationContent(schema, { name: 1 })).toMatchObject({ ok: false });
		expect(validateElicitationContent(schema, { name: "x", ok: "y" })).toMatchObject({
			ok: false,
		});
		expect(validateElicitationContent(schema, { name: "x", n: "1" })).toMatchObject({ ok: false });
		expect(validateElicitationContent(schema, { name: "x", tags: [1] })).toMatchObject({
			ok: false,
		});
	});

	it("returns known fields and drops unknown ones", () => {
		expect(
			validateElicitationContent(schema, { name: "x", ok: true, n: 2, tags: ["a"], junk: 1 }),
		).toEqual({ ok: true, value: { name: "x", ok: true, n: 2, tags: ["a"] } });
	});
});
