import { expect, it } from "bun:test";
import fc from "fast-check";
import { compareCursors } from "../cursor-order.js";

const numeric = fc.oneof(
	fc.bigInt({ min: -(1n << 63n), max: (1n << 63n) - 1n }),
	fc.constantFrom(-1n, 0n, 1n, 2n, 10n, 1400000000000000000n, 1400000000000000001n),
);
const cursor = fc.oneof(
	numeric.map(String),
	fc.constantFrom("", "00", "+1", "0x10", "__proto__", "10a", "-", ":", "|", "é", "e\u0301"),
	fc.integer({ min: 0, max: 1_000_000 }).map((ms) => new Date(ms).toISOString()),
	fc.string({ maxLength: 16 }),
);

it("orders arbitrary cursor triples, including ties that must compare alike to every third cursor", () => {
	fc.assert(
		fc.property(cursor, cursor, cursor, (a, b, c) => {
			const ab = Math.sign(compareCursors(a, b));
			const bc = Math.sign(compareCursors(b, c));
			const ac = Math.sign(compareCursors(a, c));
			expect(compareCursors(a, a)).toBe(0);
			expect(ab + Math.sign(compareCursors(b, a))).toBe(0);
			if (ab < 0 && bc < 0) expect(ac).toBeLessThan(0);
			if (ab === 0) expect(ac).toBe(bc);
		}),
		{
			numRuns: 600,
			examples: [
				["2", "10", "10a"],
				["0", "", "-"],
			],
		},
	);
});

it("compares numeric values exactly and orders canonical UTC timestamps chronologically", () => {
	fc.assert(
		fc.property(numeric, numeric, (a, b) => {
			expect(Math.sign(compareCursors(String(a), String(b)))).toBe(a < b ? -1 : a > b ? 1 : 0);
		}),
		{ numRuns: 120 },
	);
	fc.assert(
		fc.property(fc.integer(), fc.integer(), (a, b) => {
			const cursorAt = (ms: number) => new Date(Date.UTC(2026, 0, 1) + ms).toISOString();
			expect(Math.sign(compareCursors(cursorAt(a), cursorAt(b)))).toBe(Math.sign(a - b));
		}),
		{ numRuns: 120 },
	);
});
