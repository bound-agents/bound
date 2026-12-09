import { expect, test } from "bun:test";
import fc from "fast-check";
import { coerceArgsFromSchema } from "../mcp-arg-coercion";

const key = fc.constantFrom("0", "1", "-1", "", "__proto__", "constructor", '[a]="b"');
const object = fc.record({ nested: fc.array(fc.option(key, { nil: null }), { maxLength: 4 }) });

// Build expected values from structured inputs before encoding the wire shape.
const frame = fc.oneof(
	fc
		.constantFrom("0", "1", "-1")
		.map((wire) => ({ schema: { type: "number" }, wire, value: Number(wire) })),
	fc
		.boolean()
		.map((value) => ({ schema: { type: ["boolean", "null"] }, wire: String(value), value })),
	object.map((value) => ({ schema: { type: "object" }, wire: JSON.stringify(value), value })),
	object.map((value) => ({
		schema: { type: "object" },
		wire: JSON.stringify(["{}", JSON.stringify(value)]),
		value,
	})),
	fc
		.array(fc.option(key, { nil: null }), { maxLength: 4 })
		.map((value) => ({ schema: { type: "array" }, wire: JSON.stringify(value), value })),
	key.map((wire) => ({ schema: { type: "array" }, wire, value: [wire] })),
	fc
		.constantFrom("", " ", "Infinity", "1e400", "[")
		.map((wire) => ({ schema: { type: "number" }, wire, value: wire })),
	fc.constantFrom("red", "[").map((wire) => ({
		schema: { enum: [null, 0, "RED"] },
		wire,
		value: wire === "red" ? "RED" : wire,
	})),
);

test("MCP coerces declared string flags without rewriting typed or undeclared JSON", () => {
	fc.assert(
		fc.property(
			fc.array(fc.tuple(key, frame, fc.record({ value: fc.jsonValue() })), {
				minLength: 3,
				maxLength: 12,
			}),
			(steps) => {
				for (const [name, { schema, wire, value }, typed] of steps) {
					const args = JSON.parse(JSON.stringify({ [name]: wire, typed }));
					const inputSchema = JSON.parse(
						JSON.stringify({
							type: "object",
							properties: { [name]: schema, typed: { type: "object" } },
						}),
					);
					const out = coerceArgsFromSchema(args, inputSchema);
					expect(out[name]).toEqual(value);
					// Compare against the JSON-roundtripped input: JSON encodes -0 as 0.
					expect(out.typed).toEqual(args.typed);
					expect(Object.hasOwn(out, name)).toBe(true);
					expect(args[name]).toBe(wire);
					const undeclared = JSON.parse(JSON.stringify({ [name]: '["1"]' }));
					expect(coerceArgsFromSchema(undeclared, { type: "object", properties: {} })).toEqual(
						undeclared,
					);
				}
			},
		),
		{ numRuns: 60 },
	);
});
test("explicit empty array overrides a nonempty base without retaining nested values", () => {
	fc.assert(
		fc.property(fc.array(object, { minLength: 1, maxLength: 4 }), (base) => {
			const schema = { type: "object" as const, properties: { items: { type: "array" } } };
			const before = coerceArgsFromSchema({ items: JSON.stringify(base) }, schema);
			expect(before.items).toEqual(base);
			expect(coerceArgsFromSchema({ ...before, items: "[]" }, schema).items).toEqual([]);
			expect(before.items).toEqual(base);
		}),
		{ numRuns: 25 },
	);
});
