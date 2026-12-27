import { describe, expect, it } from "bun:test";
import { stripQuotations } from "./usage-limit";

describe("stripQuotations (#1015, #1022)", () => {
	it.each([
		["quotes that never close", " 'a"],
		["curly quotes that never close", " \u2018a"],
		["escaped quotes", " '\\'a"],
		["quotes that close", " 'a' "],
		["quotes far from their closing mark", ` '${"a".repeat(2_100)}`],
		["double quotes", ' "a'],
		["nested printed fields", "x':\u00ab"],
		["nested fields and quotes", "x':\u00ab 'a"],
		["backslashes", "'\\\\"],
	])("reads a longer text in proportion: %s", (_name, part) => {
		const read = (length: number) => {
			const work = { steps: 0 };
			stripQuotations(part.repeat(Math.ceil(length / part.length)), work);
			return work.steps;
		};
		const small = read(20_000);
		const large = read(200_000);
		expect(small).toBeGreaterThan(10_000);
		// Ten times the text takes about ten times the work; it was up to a hundred times.
		expect(large / small).toBeLessThan(11);
		// Nine levels, each read once for its marks and at most twice for either single quote.
		expect(large).toBeLessThan(9 * 5 * 201_000);
	});

	it("drops single-quoted text of up to 2,000 characters", () => {
		for (const [open, close] of [
			["'", "'"],
			["\u2018", "\u2019"],
		]) {
			for (const char of ["a", "\u{1f600}"]) {
				const quoted = (length: number) => `x ${open}${char.repeat(length)}${close} y`;
				expect(stripQuotations(quoted(2_000))).toBe('x " y');
				expect(stripQuotations(quoted(2_001))).toBe(quoted(2_001));
			}
		}
		// An escaped character counts as one.
		expect(stripQuotations(`x '${"\\n".repeat(2_000)}' y`)).toBe('x " y');
	});

	it("reads the values of printed fields up to eight levels deep", () => {
		const nested = (levels: number) => `${"x':\u00ab".repeat(levels)}resets in 2h`;
		expect(stripQuotations(nested(8))).toContain("resets in 2h");
		expect(stripQuotations(nested(9))).not.toContain("resets in 2h");
	});

	it("reads JSON printed inside JSON", () => {
		let text = "Limit hit for 'resets in 20d', resets in 2h";
		for (let level = 0; level < 5; level++) text = JSON.stringify({ message: text });
		const stripped = stripQuotations(`Upstream: ${text}`);
		expect(stripped).toContain("resets in 2h");
		expect(stripped).not.toContain("20d");
	});
});
