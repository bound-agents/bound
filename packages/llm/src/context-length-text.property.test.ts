import { describe, expect, it } from "bun:test";
import fc from "fast-check";
import { isContextLengthText, namesWindowThenExceed } from "./usage-limit";

/** The single pattern used before #1025. Its fifth part read a line again and again. */
const OLD_PATTERN =
	/\bprompt is too long\b|\bmaximum context length\b|\bcontext_length_exceeded\b|\binput is too long\b|\bcontext window\b.*\bexceed|\bexceed(?:s|ed|ing)?\s+(?:(?:the|this|that|your|its|our|a)\s+(?:model['\u2019]s\s+)?)?context window\b/i;

const SAMPLES: Array<[string, boolean]> = [
	["prompt is too long: 1206928 tokens > 1000000 maximum", true],
	["This model's maximum context length is 128000 tokens.", true],
	["context_length_exceeded", true],
	["Input is too long for requested model.", true],
	["Your input exceeds the context window of this model. Please adjust your input.", true],
	["You exceeded your model\u2019s context window", true],
	["context window exceeded", true],
	["The Context Window of 128k was EXCEEDED", true],
	["context window, context window: exceeding it", true],
	["exceed; context window; exceed", true],
	["Rate limit exceeded for the 1M context window", false],
	["context window\nexceeded", false],
	["context window\u2028exceeded", false],
	["context window\ncontext window exceeded", true],
	["context windows exceeded", false],
	["context window unexceeded", false],
	["mycontext window exceeded", false],
	["You exceeded your context window quota", true],
	["Usage limit reached, resets in 2h", false],
];

describe("isContextLengthText (#1025)", () => {
	it.each(SAMPLES)("reads %j as before", (text, expected) => {
		expect(OLD_PATTERN.test(text)).toBe(expected);
		expect(isContextLengthText(text)).toBe(expected);
	});

	it("matches the same random text as the old pattern", () => {
		const word = fc.constantFrom(
			...["context window", "context", "window", "exceed", "exceeds", "exceeded", "exceeding"],
			...["the", "this", "your", "a", "model's", "model\u2019s", "prompt is too long", "input is"],
			...["too long", "maximum context length", "context_length_exceeded", "CONTEXT WINDOW"],
			...["Exceed", "x", "_", "1", "-", ".", "\u00e9", "\u017f", "\u212a"],
		);
		// Mostly spaces, so that whole phrases form often.
		const gap = fc.constantFrom(" ", " ", " ", " ", "", "  ", "\t", "\n", "\r", "\u2028", "\u2029");
		const seen = { matched: 0, unmatched: 0 };
		fc.assert(
			fc.property(fc.array(fc.tuple(word, gap), { maxLength: 12 }), (parts) => {
				const text = parts.flat().join("");
				const expected = OLD_PATTERN.test(text);
				seen[expected ? "matched" : "unmatched"]++;
				expect(isContextLengthText(text)).toBe(expected);
			}),
			{ numRuns: 20_000 },
		);
		expect(Math.min(seen.matched, seen.unmatched)).toBeGreaterThan(2_000);
	});

	it.each(["context window ", "context window\n", "exceed ", "exceed the ", "exceed\t", "a "])(
		"reads each character of repeated %j once",
		(part) => {
			for (const count of [1_000, 10_000]) {
				const text = part.repeat(count);
				const work = { steps: 0 };
				expect(namesWindowThenExceed(text, work)).toBe(false);
				expect(work.steps).toBe(text.length);
			}
		},
	);

	it("takes time in proportion to repeated text", () => {
		// The fastest of several runs, so that a busy machine does not decide.
		const fastest = (text: string) => {
			const times = Array.from({ length: 5 }, () => {
				const start = performance.now();
				isContextLengthText(text);
				return performance.now() - start;
			});
			return Math.min(...times);
		};
		const text = "context window ";
		fastest(text.repeat(1_000));
		// Twenty times the text took four hundred times as long.
		expect(fastest(text.repeat(20_000)) / fastest(text.repeat(1_000))).toBeLessThan(100);
	});
});
