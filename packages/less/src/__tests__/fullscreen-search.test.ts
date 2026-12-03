import { describe, expect, it } from "bun:test";
import {
	cycleMatch,
	findSearchMatches,
	firstMatchAtOrAfter,
	formatMatchCount,
	groupMatchesByLine,
	highlightSearchLine,
	viewportForMatch,
} from "../tui/util/fullscreen-search";
import { stripAnsi } from "../tui/util/fullscreen-selection";
import { resolveViewportTop, type TranscriptLine } from "../tui/util/viewport";

const lines = (texts: string[]): TranscriptLine[] =>
	texts.map((text, i) => ({ itemKey: `item-${i}`, text }));

describe("findSearchMatches", () => {
	it("matches case-insensitively over ANSI-stripped text, in cells", () => {
		const found = findSearchMatches(
			lines(["\u001B[32m│\u001B[39m Hello \u001B[1mWORLD\u001B[22m", "nothing", "world world"]),
			"world",
		);
		expect(found).toEqual([
			{ line: 0, start: 8, end: 13 },
			{ line: 2, start: 0, end: 5 },
			{ line: 2, start: 6, end: 11 },
		]);
	});

	it("reports wide-glyph positions in cells", () => {
		expect(findSearchMatches(lines(["漢字abc"]), "ABC")).toEqual([{ line: 0, start: 4, end: 7 }]);
	});

	it("returns nothing for an empty query", () => {
		expect(findSearchMatches(lines(["abc"]), "")).toEqual([]);
	});

	it("does not overlap matches", () => {
		expect(findSearchMatches(lines(["aaaa"]), "aa")).toHaveLength(2);
	});
});

describe("match cycling", () => {
	it("wraps next and previous", () => {
		expect(cycleMatch(0, 3, 1)).toBe(1);
		expect(cycleMatch(2, 3, 1)).toBe(0);
		expect(cycleMatch(0, 3, -1)).toBe(2);
		expect(cycleMatch(-1, 3, -1)).toBe(2);
		expect(cycleMatch(0, 0, 1)).toBe(-1);
	});

	it("starts from the first match at or after the viewport top", () => {
		const matches = findSearchMatches(lines(["x", "", "x", "", "x"]), "x");
		expect(firstMatchAtOrAfter(matches, 1)).toBe(1);
		expect(firstMatchAtOrAfter(matches, 5)).toBe(0);
		expect(firstMatchAtOrAfter([], 0)).toBe(-1);
	});

	it("formats N/M", () => {
		expect(formatMatchCount(1, 4)).toBe("2/4");
		expect(formatMatchCount(-1, 0)).toBe("0/0");
	});
});

describe("viewportForMatch", () => {
	const transcript = lines(Array.from({ length: 100 }, (_, i) => `row ${i}`));

	it("scrolls the match a third of the way into the viewport", () => {
		const state = viewportForMatch(transcript, 9, { line: 40, start: 0, end: 3 });
		expect(state.pinned).toBe(false);
		expect(resolveViewportTop(state, transcript, 9)).toBe(37);
	});

	it("pins when the match sits on the last page", () => {
		expect(viewportForMatch(transcript, 10, { line: 98, start: 0, end: 3 }).pinned).toBe(true);
	});

	it("clamps at the top", () => {
		const state = viewportForMatch(transcript, 10, { line: 1, start: 0, end: 3 });
		expect(resolveViewportTop(state, transcript, 10)).toBe(0);
	});
});

describe("highlightSearchLine", () => {
	it("styles the active match distinctly from the others", () => {
		const transcript = lines(["foo bar foo"]);
		const matches = findSearchMatches(transcript, "foo");
		const byLine = groupMatchesByLine(matches);
		const out = highlightSearchLine(transcript[0].text, byLine.get(0) ?? [], 1);
		expect(stripAnsi(out)).toBe("foo bar foo");
		expect(out).toBe("\u001B[30;43mfoo\u001B[0m bar \u001B[30;105mfoo\u001B[0m");
	});
});
