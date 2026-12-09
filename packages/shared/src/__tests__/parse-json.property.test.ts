import { expect, test } from "bun:test";
import fc from "fast-check";
import { z } from "zod";
import { platformsSchema } from "../config-schemas";
import { parseJsonSafe, parseJsonUntyped } from "../parse-json";

const key = fc.constantFrom("0", "1", "-1", "", "__proto__", `":{},[]`);
const schema = z.strictObject({ values: z.array(z.number()) });

test("untyped JSON preserves raw member semantics; typed JSON classifies syntax before shape", () => {
	const rawObject = fc
		.array(fc.tuple(key, fc.jsonValue()), { maxLength: 8 })
		.map(
			(entries) =>
				`{${entries.map(([k, v]) => `${JSON.stringify(k)}:${JSON.stringify(v)}`).join(",")}}`,
		);
	const frame = fc.oneof(
		rawObject,
		fc.json(),
		fc.array(fc.integer(), { maxLength: 6 }).map((values) => JSON.stringify({ values })),
	);
	fc.assert(
		fc.property(fc.array(frame, { minLength: 3, maxLength: 12 }), key, (frames, label) => {
			for (const wire of frames) {
				const expected = JSON.parse(wire);
				const untyped = parseJsonUntyped(wire, label);
				expect(untyped).toEqual({ ok: true, value: expected });
				if (expected !== null && typeof expected === "object") {
					if (untyped.ok)
						expect(Object.keys(untyped.value as object)).toEqual(Object.keys(expected));
				}
				const category = (name: string) => `${name}${label ? ` (${label})` : ""}:`;
				const typed = parseJsonSafe(schema, wire, label);
				const valid =
					expected !== null &&
					typeof expected === "object" &&
					!Array.isArray(expected) &&
					Object.keys(expected).length === 1 &&
					Array.isArray(expected.values) &&
					expected.values.every((v: unknown) => typeof v === "number" && Number.isFinite(v));
				if (valid) expect(typed).toEqual({ ok: true, value: expected });
				else if (!typed.ok) expect(typed.error).toStartWith(category("Validation failed"));
				else throw new Error("schema accepted an invalid shape");
				// Extra framing after any complete value is malformed (including after a number).
				for (const result of [
					parseJsonSafe(schema, `${wire} !`, label),
					parseJsonUntyped(`${wire} !`, label),
				]) {
					if (!result.ok) expect(result.error).toStartWith(category("JSON parse failed"));
					else throw new Error("accepted trailing framing");
				}
				// Failures must not change the reusable schema's interpretation of valid content.
				expect(parseJsonSafe(schema, '{"values":[1]}')).toEqual({
					ok: true,
					value: { values: [1] },
				});
			}
		}),
		{ numRuns: 60 },
	);
});

test("an explicit empty JSON array survives replacement of a nonempty config value", () => {
	fc.assert(
		fc.property(
			fc.array(fc.integer({ min: 1, max: 3600 }), { minLength: 1, maxLength: 6 }),
			(seconds) => {
				const connectors = seconds.map((s) => ({
					platform: "discord",
					failover_threshold_ms: `PT${s}S`,
				}));
				const base = parseJsonSafe(platformsSchema, JSON.stringify({ connectors }));
				const override = parseJsonSafe(platformsSchema, '{"connectors":[]}');
				expect(base.ok).toBe(true);
				if (base.ok)
					expect(base.value.connectors.map((c) => c.failover_threshold_ms)).toEqual(
						seconds.map((s) => s * 1000),
					);
				expect(override).toEqual({ ok: true, value: { connectors: [] } });
			},
		),
		{ numRuns: 30 },
	);
});
