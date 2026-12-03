import { describe, expect, it } from "bun:test";
import { Text } from "ink";
import type React from "react";
import {
	buildTranscriptLines,
	createTranscriptLineCache,
	renderElementLines,
	stripGraphicsEscapes,
	type TranscriptLineSource,
} from "../tui/util/transcript-lines";
import {
	maxScrollTop,
	PINNED_VIEWPORT,
	resolveViewportTop,
	scrollViewport,
	type TranscriptLine,
	viewportAtTop,
	viewportWindow,
} from "../tui/util/viewport";

/** `perItem` lines for each key, in order. */
function linesFor(spec: Array<[string, number]>): TranscriptLine[] {
	const out: TranscriptLine[] = [];
	for (const [key, count] of spec) {
		for (let i = 0; i < count; i++) out.push({ itemKey: key, text: `${key}:${i}` });
	}
	return out;
}

describe("viewport scroll and follow", () => {
	const lines = linesFor([
		["a", 10],
		["b", 10],
		["c", 10],
	]);

	it("pinned follows the bottom", () => {
		const win = viewportWindow(PINNED_VIEWPORT, lines, 8);
		expect(win.top).toBe(22);
		expect(win.visible.map((l) => l.text)).toEqual(lines.slice(22).map((l) => l.text));
		expect(win.pinned).toBe(true);
		expect(win.linesBelow).toBe(0);
	});

	it("scrolling up detaches and back down re-pins", () => {
		const up = scrollViewport(PINNED_VIEWPORT, lines, 8, -3);
		expect(up.pinned).toBe(false);
		expect(resolveViewportTop(up, lines, 8)).toBe(19);
		expect(viewportWindow(up, lines, 8).linesBelow).toBe(3);
		const down = scrollViewport(up, lines, 8, 3);
		expect(down.pinned).toBe(true);
	});

	it("clamps at the top", () => {
		const state = scrollViewport(PINNED_VIEWPORT, lines, 8, -1000);
		expect(resolveViewportTop(state, lines, 8)).toBe(0);
	});

	it("short transcripts are always pinned", () => {
		const short = linesFor([["a", 3]]);
		expect(maxScrollTop(short.length, 10)).toBe(0);
		expect(scrollViewport(PINNED_VIEWPORT, short, 10, -3).pinned).toBe(true);
	});

	it("detached view stays put while new output appends", () => {
		const state = viewportAtTop(lines, 8, 5);
		const grown = [...lines, ...linesFor([["d", 20]])];
		expect(resolveViewportTop(state, grown, 8)).toBe(5);
		// The pinned view would have jumped to the new bottom instead.
		expect(resolveViewportTop(PINNED_VIEWPORT, grown, 8)).toBe(42);
	});

	it("keeps its place when an item above grows in place (live Yard card)", () => {
		const state = viewportAtTop(lines, 8, 12); // b:2
		const grown = linesFor([
			["a", 16],
			["b", 10],
			["c", 10],
		]);
		const top = resolveViewportTop(state, grown, 8);
		expect(grown[top].text).toBe("b:2");
	});

	it("re-anchors proportionally when a resize re-wraps the anchored item", () => {
		const state = viewportAtTop(lines, 8, 15); // b:5 of 10
		// Narrower terminal: every item wraps to twice as many lines.
		const rewrapped = linesFor([
			["a", 20],
			["b", 20],
			["c", 20],
		]);
		const top = resolveViewportTop(state, rewrapped, 8);
		expect(rewrapped[top].text).toBe("b:10");
	});

	it("falls back to the absolute line when the anchored item disappears", () => {
		const state = viewportAtTop(lines, 8, 12);
		const without = linesFor([
			["a", 10],
			["c", 10],
			["d", 10],
		]);
		expect(resolveViewportTop(state, without, 8)).toBe(12);
	});

	it("re-pins when a resize shrinks the transcript under the viewport", () => {
		const state = viewportAtTop(lines, 8, 5);
		const shrunk = linesFor([["a", 4]]);
		expect(viewportWindow(state, shrunk, 8).pinned).toBe(true);
	});
});

describe("buildTranscriptLines", () => {
	const fakeRender = (calls: string[]) => (el: React.ReactElement, columns: number) => {
		const text = (el.props as { children: string }).children;
		calls.push(`${text}@${columns}`);
		return text.length === 0 ? [] : text.split("|");
	};
	const source = (
		key: string,
		ref: object,
		text: string,
		extra: Partial<TranscriptLineSource> = {},
	): TranscriptLineSource => ({
		key,
		cacheRef: ref,
		signature: "",
		marginTop: 0,
		marginBottom: 1,
		render: () => <Text>{text}</Text>,
		...extra,
	});

	it("flattens items with margins and tags each line with its item key", () => {
		const calls: string[] = [];
		const lines = buildTranscriptLines(
			[source("a", {}, "x|y", { marginTop: 1 }), source("b", {}, "z")],
			40,
			createTranscriptLineCache(),
			fakeRender(calls),
		);
		expect(lines).toEqual([
			{ itemKey: "a", text: "" },
			{ itemKey: "a", text: "x" },
			{ itemKey: "a", text: "y" },
			{ itemKey: "a", text: "" },
			{ itemKey: "b", text: "z" },
			{ itemKey: "b", text: "" },
		]);
	});

	it("drops empty renders and their margins", () => {
		const lines = buildTranscriptLines(
			[source("a", {}, "", { marginTop: 1 }), source("b", {}, "z", { marginBottom: 0 })],
			40,
			createTranscriptLineCache(),
			fakeRender([]),
		);
		expect(lines).toEqual([{ itemKey: "b", text: "z" }]);
	});

	it("re-renders only changed items, and everything on a width change", () => {
		const calls: string[] = [];
		const cache = createTranscriptLineCache();
		const a = {};
		const b = {};
		const render = fakeRender(calls);
		buildTranscriptLines([source("a", a, "A"), source("b", b, "B")], 40, cache, render);
		buildTranscriptLines(
			[source("a", a, "A"), source("b", b, "B2", { signature: "running" })],
			40,
			cache,
			render,
		);
		buildTranscriptLines(
			[source("a", a, "A"), source("b", b, "B2", { signature: "running" })],
			30,
			cache,
			render,
		);
		expect(calls).toEqual(["A@40", "B@40", "B2@40", "A@30", "B2@30"]);
	});

	it("wraps real Ink output at the requested width", () => {
		const lines = renderElementLines(<Text>alpha beta gamma delta</Text>, 11);
		expect(lines.length).toBeGreaterThan(1);
		for (const line of lines) expect(line.length).toBeLessThanOrEqual(11);
	});

	it("strips terminal-graphics payloads but keeps the row", () => {
		expect(stripGraphicsEscapes("a\u001B_Gf=100;AAAA\u001B\\b")).toBe("ab");
		expect(stripGraphicsEscapes("\u001B]1337;File=inline=1:AAAA\u0007x")).toBe("x");
		expect(stripGraphicsEscapes("\u001B[31mred\u001B[39m")).toBe("\u001B[31mred\u001B[39m");
	});
});
