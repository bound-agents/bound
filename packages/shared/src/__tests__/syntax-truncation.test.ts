import { beforeAll, describe, expect, test } from "bun:test";
import { capToolResultContent, MAX_TOOL_RESULT_BYTES } from "../strings";
import {
	getHighlighter,
	highlightToHtml,
	highlightToTokens,
	SYNTAX_THEME,
	TRUNCATION_MARKER_LINE,
} from "../syntax";

// #716: a Yard preview cuts the middle out of a long value and leaves a marker
// line between head and tail. The marker must not inherit the color of the
// construct the cut landed in, and the tail must resume that construct's color.

const MARKER = "… truncated 8723 chars …";

let commentColor: string | undefined;
let stringColor: string | undefined;
/** `id` as a nested key, from the uncut text. */
let nestedKeyColor: string | undefined;

beforeAll(async () => {
	await getHighlighter();
	commentColor = highlightToTokens("/* x */", "javascript")[0]?.[0]?.color;
	const ref = highlightToTokens('{"items":[{"name":"abcdef"},{"id":2}]}', "json")[0] ?? [];
	stringColor = ref.find((t) => t.content.includes("abcdef"))?.color;
	nestedKeyColor = ref.find((t) => t.content === "id")?.color;
});

describe("middle-cut highlighting (#716)", () => {
	test("matches only whole marker lines", () => {
		expect(TRUNCATION_MARKER_LINE.test(MARKER)).toBe(true);
		expect(TRUNCATION_MARKER_LINE.test(`"${MARKER}"`)).toBe(false);
	});

	test("recognizes the tool-result cap's marker line", () => {
		const capped = capToolResultContent("y".repeat(MAX_TOOL_RESULT_BYTES + 100));
		const markerLine = capped.split("\n")[1] ?? "";
		expect(TRUNCATION_MARKER_LINE.test(markerLine)).toBe(true);
		expect(TRUNCATION_MARKER_LINE.test(`"${markerLine}"`)).toBe(false);
	});

	test("a tool-result cap inside a JSON string: marker gets the comment style, tail resumes the string", () => {
		const code = capToolResultContent(`{"a":"${"x".repeat(MAX_TOOL_RESULT_BYTES)}"}`);
		const lines = highlightToTokens(code, "json");
		expect(lines).toHaveLength(3);
		const marker = lines[1] ?? [];
		expect(marker.length).toBeGreaterThan(0);
		expect(marker.every((t) => t.color === commentColor)).toBe(true);
		const tail = lines[2] ?? [];
		expect(tail.find((t) => t.content.startsWith("x"))?.color).toBe(stringColor);
	});

	test("a cut inside a JSON string: marker gets the comment style, tail resumes the string", () => {
		const code = `{"items":[{"name":"abc\n${MARKER}\ndef"},{"id":2}]}`;
		const lines = highlightToTokens(code, "json");
		expect(lines).toHaveLength(3);

		const marker = lines[1] ?? [];
		expect(marker.map((t) => t.content).join("")).toBe(MARKER);
		expect(marker.every((t) => t.color === commentColor)).toBe(true);
		expect(commentColor).not.toBe(stringColor);

		const tail = lines[2] ?? [];
		// The tail opens mid-string: `def` keeps the string color, and the
		// grammar closes the string at `"` so `id` is a key again.
		expect(tail.find((t) => t.content.startsWith("def"))?.color).toBe(stringColor);
		expect(tail.find((t) => t.content === "id")?.color).toBe(nestedKeyColor);
	});

	test("token offsets stay absolute across segments", () => {
		const code = `{"a":"x\n${MARKER}\ny"}`;
		const lines = highlightToTokens(code, "json");
		for (const row of lines) {
			for (const token of row) {
				expect(code.slice(token.offset, token.offset + token.content.length)).toBe(token.content);
			}
		}
	});

	test("HTML output styles the marker as a comment", async () => {
		const html = await highlightToHtml(`{"a":"x\n${MARKER}\ny"}`, "json");
		expect(html).toMatch(new RegExp(`<span style="color:${commentColor}[^"]*">${MARKER}</span>`));
	});

	test("code without a marker tokenizes unchanged", async () => {
		const code = '{"a":"x"}';
		const h = await getHighlighter();
		expect(highlightToTokens(code, "json")).toEqual(
			h.codeToTokens(code, { lang: "json", theme: SYNTAX_THEME }).tokens,
		);
	});
});
