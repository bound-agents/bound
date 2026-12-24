import { beforeAll, describe, expect, test } from "bun:test";
import { capToolResultContent, clipToolResultSourceLines, MAX_TOOL_RESULT_BYTES } from "../strings";
import {
	getHighlighter,
	highlightToHtml,
	highlightToTokens,
	SYNTAX_THEME,
	TRUNCATION_MARKER_LINE,
} from "../syntax";
import { fenceCaseSource, toolResultFenceCases } from "./tool-result-fence-fixtures";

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
	for (const fixture of toolResultFenceCases) {
		const [label, , , , prefix, crlf] = fixture;
		if (prefix === undefined) continue;
		test(`preserves the source prefix when clipping ${label}`, () => {
			const original = fenceCaseSource(fixture);
			const clipped = clipToolResultSourceLines(original);
			const marker = `${prefix}… ${original.length - 32} more ${original.length === 33 ? "line" : "lines"} · inspect${crlf ? "\r" : ""}`;
			const lines = clipped.split("\n");
			const index = lines.indexOf(marker);
			expect(index).toBeGreaterThanOrEqual(16);
			if (label.includes("opener removed")) expect(lines[index - 1]).toBe(original[16]);
			if (label === "list item introduced in the cut") expect(lines[index - 1]).toBe("10. ```js");
			if (label === "list closer removed") expect(lines[index + 1]).toBe("    ```");
			if (prefix === "") expect(lines.slice(16, -16)).toEqual([marker]);
		});
	}
	test("matches only whole marker lines", () => {
		expect(TRUNCATION_MARKER_LINE.test(MARKER)).toBe(true);
		expect(TRUNCATION_MARKER_LINE.test(`"${MARKER}"`)).toBe(false);
		const auxMarker = "… 1 more line · inspect";
		expect(TRUNCATION_MARKER_LINE.test(`    ${auxMarker}\r\n`)).toBe(true);
		for (const literal of [
			`> ${auxMarker}`,
			`    "${auxMarker}"`,
			`x ${auxMarker}`,
			`${auxMarker} x`,
		]) {
			expect(TRUNCATION_MARKER_LINE.test(literal)).toBe(false);
		}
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

	test.each(["\n", "\r\n"])("token offsets stay absolute across segments (%j)", (newline) => {
		const code = ['{"a":"x', MARKER, 'y"}'].join(newline);
		const lines = highlightToTokens(code, "json");
		for (const row of lines) {
			for (const token of row) {
				expect(code.slice(token.offset, token.offset + token.content.length)).toBe(token.content);
			}
		}
	});

	test("an aux cut in a bash heredoc keeps the marker out of the heredoc style", async () => {
		const original = [
			"cat <<'END'",
			...Array.from({ length: 36 }, () => "body"),
			"retained tail",
			"END",
			"echo done",
		];
		const code = clipToolResultSourceLines(original);
		const sourceLines = code.split("\n");
		const marker = sourceLines.findIndex((line) => TRUNCATION_MARKER_LINE.test(line));
		expect(marker).toBeGreaterThan(0);
		const actual = highlightToTokens(code, "bash");
		const full = highlightToTokens(original.join("\n"), "bash");
		expect(actual[marker]).toHaveLength(1);
		expect(actual[marker][0]?.color).toBe(commentColor);
		expect(actual.at(-3)?.[0]?.color).toBe(full.at(-3)?.[0]?.color);
		expect(actual.at(-3)?.[0]?.color).not.toBe(commentColor);
		expect(actual.at(-1)?.map(({ color }) => color)).toEqual(
			full.at(-1)?.map(({ color }) => color),
		);
		const html = await highlightToHtml(code, "bash");
		expect(html).toMatch(
			new RegExp(`<span style="color:${commentColor}[^"]*">${sourceLines[marker]}</span>`),
		);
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
