import { describe, expect, it } from "bun:test";
import {
	isFollowRowClick,
	isPlainClick,
	linkAtColumn,
	renderScrollbar,
	SCROLLBAR_THUMB,
	SCROLLBAR_TRACK,
	SYNC_OUTPUT_BEGIN,
	SYNC_OUTPUT_END,
	scrollbarGeometry,
	wrapSynchronizedOutput,
	writeSynchronized,
} from "../tui/util/fullscreen";
import { osc8Link } from "../tui/util/osc8";

describe("scrollbar geometry (#398)", () => {
	it("draws nothing when the transcript fits", () => {
		expect(scrollbarGeometry(10, 10, 0)).toBeNull();
		expect(scrollbarGeometry(3, 10, 0)).toBeNull();
		expect(renderScrollbar(10, 10, 0)).toBeNull();
	});

	it("sizes the thumb proportionally to height / total", () => {
		expect(scrollbarGeometry(40, 10, 0)?.thumbSize).toBe(3); // round(100/40)
		expect(scrollbarGeometry(20, 10, 0)?.thumbSize).toBe(5);
		// Never smaller than one row, however long the transcript.
		expect(scrollbarGeometry(100_000, 10, 0)?.thumbSize).toBe(1);
	});

	it("slides the thumb from the first row to the last", () => {
		expect(scrollbarGeometry(40, 10, 0)?.thumbStart).toBe(0);
		expect(scrollbarGeometry(40, 10, 30)?.thumbStart).toBe(7);
		expect(scrollbarGeometry(40, 10, 15)?.thumbStart).toBe(4); // round(0.5 * 7)
		// Out-of-range tops clamp.
		expect(scrollbarGeometry(40, 10, 999)?.thumbStart).toBe(7);
		expect(scrollbarGeometry(40, 10, -5)?.thumbStart).toBe(0);
	});

	it("renders one glyph per viewport row", () => {
		const bar = renderScrollbar(40, 10, 30);
		expect(bar).toHaveLength(10);
		expect(bar?.slice(0, 7).every((g) => g === SCROLLBAR_TRACK)).toBe(true);
		expect(bar?.slice(7).every((g) => g === SCROLLBAR_THUMB)).toBe(true);
	});
});

describe("click targets (#398)", () => {
	it("treats press + release on one cell without motion as a plain click", () => {
		expect(isPlainClick({ x: 4, y: 2 }, { x: 4, y: 2 }, false)).toBe(true);
		expect(isPlainClick({ x: 4, y: 2 }, { x: 5, y: 2 }, false)).toBe(false);
		// Dragged away and back: a selection gesture, not a click.
		expect(isPlainClick({ x: 4, y: 2 }, { x: 4, y: 2 }, true)).toBe(false);
		expect(isPlainClick(null, { x: 4, y: 2 }, false)).toBe(false);
	});

	it("finds the follow row directly under the viewport, only while detached", () => {
		expect(isFollowRowClick(11, 10, false)).toBe(true);
		expect(isFollowRowClick(11, 10, true)).toBe(false);
		expect(isFollowRowClick(10, 10, false)).toBe(false);
		expect(isFollowRowClick(12, 10, false)).toBe(false);
	});

	it("returns the OSC 8 target under the clicked cell", () => {
		const line = `\u001B[36m│\u001B[39m see ${osc8Link("https://example.com/a", "the docs")} now`;
		// "│ see " is 6 cells; the label covers cells 6..13.
		expect(linkAtColumn(line, 6)).toBe("https://example.com/a");
		expect(linkAtColumn(line, 13)).toBe("https://example.com/a");
		expect(linkAtColumn(line, 14)).toBeNull();
		expect(linkAtColumn(line, 2)).toBeNull();
	});

	it("handles ESC-backslash terminated OSC 8 and file links", () => {
		const line = `\u001B]8;;file:///tmp/x.ts\u001B\\x.ts\u001B]8;;\u001B\\ edited`;
		expect(linkAtColumn(line, 0)).toBe("file:///tmp/x.ts");
		expect(linkAtColumn(line, 5)).toBeNull();
	});

	it("falls back to bare URLs in the visible text, trimming trailing punctuation", () => {
		const line = "\u001B[1mfetch\u001B[22m https://bound.dev/x?y=1. done";
		expect(linkAtColumn(line, 6)).toBe("https://bound.dev/x?y=1");
		expect(linkAtColumn(line, 28)).toBe("https://bound.dev/x?y=1");
		expect(linkAtColumn(line, 29)).toBeNull(); // the period
		expect(linkAtColumn(line, 0)).toBeNull();
	});

	it("counts wide characters as two cells", () => {
		const line = "日本 https://a.b/c";
		expect(linkAtColumn(line, 5)).toBe("https://a.b/c");
		expect(linkAtColumn(line, 1)).toBeNull();
	});
});

describe("DEC 2026 synchronized output (#398)", () => {
	it("brackets data on a TTY", () => {
		expect(wrapSynchronizedOutput("frame", true)).toBe(
			`${SYNC_OUTPUT_BEGIN}frame${SYNC_OUTPUT_END}`,
		);
		expect(SYNC_OUTPUT_BEGIN).toBe("\u001B[?2026h");
		expect(SYNC_OUTPUT_END).toBe("\u001B[?2026l");
	});

	it("passes data through untouched off a TTY, and never wraps nothing", () => {
		expect(wrapSynchronizedOutput("frame", false)).toBe("frame");
		expect(wrapSynchronizedOutput("", true)).toBe("");
	});

	it("writes one bracketed chunk, or nothing for empty data", () => {
		const tty: string[] = [];
		writeSynchronized({ isTTY: true, write: (d) => tty.push(d) }, "ops");
		writeSynchronized({ isTTY: true, write: (d) => tty.push(d) }, "");
		expect(tty).toEqual([`${SYNC_OUTPUT_BEGIN}ops${SYNC_OUTPUT_END}`]);
		const pipe: string[] = [];
		writeSynchronized({ write: (d) => pipe.push(d) }, "ops");
		expect(pipe).toEqual(["ops"]);
	});
});
