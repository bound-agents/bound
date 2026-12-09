import { expect, test } from "bun:test";
import fc from "fast-check";
import {
	DurationParseError,
	durationMsSchema,
	durationStringSchema,
	parseDurationMs,
	parseIsoDurationMs,
} from "../durations";

function iso(ms: number): string {
	return `PT${Math.floor(ms / 1000)}.${String(ms % 1000).padStart(3, "0")}S`;
}

test("numeric, ISO, and Go duration spellings round-trip across the configured floor", () => {
	const ms = fc.oneof(
		fc.integer({ min: 0, max: 100_000_000 }),
		fc.constantFrom(0, 1, 999, 1000, 1001, 59_999, 60_000, 86_400_000),
	);
	fc.assert(
		fc.property(ms, fc.integer({ min: -1, max: 1 }), (n, delta) => {
			const floor = Math.max(0, n + delta);
			const go = `${Math.floor(n / 60_000)}m${n % 60_000}ms`;
			expect(parseDurationMs(go)).toBe(n);
			expect(parseDurationMs(iso(n))).toBe(n);
			const schema = durationMsSchema({ min: floor });
			for (const input of [n, iso(n)]) {
				const parsed = schema.safeParse(input);
				if (n >= floor) expect(parsed).toMatchObject({ success: true, data: n });
				else expect(parsed.success).toBe(false);
			}
			const preserved = durationStringSchema().safeParse(go);
			if (n > 0) expect(preserved).toMatchObject({ success: true, data: go });
			else expect(preserved.success).toBe(false);
		}),
		{ numRuns: 120 },
	);
});

test("Go-style decimal components are summed exactly before checking for whole milliseconds", () => {
	const component = fc.tuple(
		fc.integer({ min: 0, max: 9999 }),
		fc.constantFrom("h", "m", "s", "ms"),
	);
	const factors = { h: 3_600_000, m: 60_000, s: 1000, ms: 1 };
	fc.assert(
		fc.property(fc.array(component, { minLength: 1, maxLength: 6 }), (parts) => {
			const wire = parts
				.map(([n, unit]) => `${Math.floor(n / 1000)}.${String(n % 1000).padStart(3, "0")}${unit}`)
				.join("");
			const microseconds = parts.reduce((sum, [n, unit]) => sum + n * factors[unit], 0);
			if (microseconds % 1000 === 0) expect(parseDurationMs(wire)).toBe(microseconds / 1000);
			else expect(() => parseDurationMs(wire)).toThrow(DurationParseError);
		}),
		{ numRuns: 180 },
	);
});

test("ISO fractional and unsafe millisecond values cannot round into the accepted domain", () => {
	fc.assert(
		fc.property(
			fc.constantFrom(0, 1, 1_000_000, 9_007_199_254_740),
			fc.integer({ min: 1, max: 9 }),
			(sec, fraction) => {
				expect(() => parseIsoDurationMs(`PT${sec}.000${fraction}S`)).toThrow(DurationParseError);
			},
		),
		{ numRuns: 24 },
	);
	const max = Number.MAX_SAFE_INTEGER;
	// Use literal seconds/fraction here, avoiding Number division at the precision cliff.
	expect(parseIsoDurationMs("PT9007199254740.991S")).toBe(max);
	expect(parseDurationMs(`${max}ms`)).toBe(max);
	expect(() => parseIsoDurationMs("PT9007199254740.992S")).toThrow(DurationParseError);
	expect(() => parseDurationMs("9007199254740992ms")).toThrow(DurationParseError);
	expect(durationMsSchema().safeParse(max + 1).success).toBe(false);
});
