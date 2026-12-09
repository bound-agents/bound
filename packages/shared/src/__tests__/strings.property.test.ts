import { expect, test } from "bun:test";
import fc from "fast-check";
import {
	appendToolDuration,
	capToolResultContent,
	MAX_TOOL_RESULT_BYTES,
	safeSlice,
	stripToolDuration,
} from "../strings";

const encoder = new TextEncoder();
const bytes = (s: string) => encoder.encode(s).length;
const char = fc.constantFrom("a", "é", "中", "😀", "\uD800", "\uDC00");

test("the cap preserves UTF-8 framing and reports the exact byte gap", () => {
	fc.assert(
		fc.property(
			char,
			char,
			fc.constantFrom(-1, 0, 1, 2, 3, 4, 5, 9, 9999),
			(left, right, slack) => {
				const half = MAX_TOOL_RESULT_BYTES / 2;
				const head = left.repeat(Math.floor(half / bytes(left)));
				const tail = right.repeat(Math.floor((half - 12) / bytes(right)));
				const input = `${head}${"x".repeat(MAX_TOOL_RESULT_BYTES - bytes(head) - bytes(tail) + slack)}${tail}`;
				const capped = capToolResultContent(input);
				if (slack <= 0) {
					expect(capped).toBe(input);
					return;
				}
				const parts = capped.split(/\n\.\.\. \[truncated (\d+) bytes from middle[^\n]*\n/);
				expect(parts).toHaveLength(3);
				const [prefix, removed, suffix] = parts;
				expect(input.startsWith(prefix)).toBe(true);
				expect(input.endsWith(suffix)).toBe(true);
				expect(bytes(input.slice(prefix.length, input.length - suffix.length))).toBe(
					Number(removed),
				);
				// An independently encoded slice must match the same window of the original byte stream.
				const encoded = Buffer.from(encoder.encode(input));
				expect(Buffer.from(encoder.encode(prefix)).equals(encoded.subarray(0, bytes(prefix)))).toBe(
					true,
				);
				expect(
					Buffer.from(encoder.encode(suffix)).equals(
						encoded.subarray(encoded.length - bytes(suffix)),
					),
				).toBe(true);
				expect(bytes(capped)).toBeLessThanOrEqual(MAX_TOOL_RESULT_BYTES);
				expect(capToolResultContent(capped)).toBe(capped);
			},
		),
		{ numRuns: 36 },
	);
});

test("safeSlice takes only whole code points inside the given code-unit interval", () => {
	fc.assert(
		fc.property(fc.array(char, { maxLength: 10 }), fc.nat(24), fc.nat(24), (parts, a, b) => {
			const source = parts.join("");
			const start = Math.min(a, b);
			const end = Math.max(a, b);
			let offset = 0;
			let expected = "";
			for (const point of source) {
				if (offset >= start && offset + point.length <= end) expected += point;
				offset += point.length;
			}
			expect(safeSlice(source, start, end)).toBe(expected);
		}),
		{ numRuns: 150 },
	);
});

test("duration annotations round-trip plain and canonical block payloads", () => {
	fc.assert(
		fc.property(
			fc.array(char, { maxLength: 16 }),
			fc.integer({ min: 0, max: 86_400_000 }),
			(chars, ms) => {
				const content = chars.join("");
				const blocks = JSON.stringify([{ type: "text", text: content }]);
				for (const input of [content, blocks])
					expect(stripToolDuration(appendToolDuration(input, ms))).toBe(input);
			},
		),
		{ numRuns: 60 },
	);
});
