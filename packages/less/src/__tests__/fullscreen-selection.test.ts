import { describe, expect, it } from "bun:test";
import {
	applyHighlights,
	copyToClipboard,
	extractSelectionText,
	isSelectionEmpty,
	nativeClipboardCommands,
	normalizeSelection,
	OSC52_MAX_ENCODED,
	osc52Sequence,
	plainCellWidth,
	selectionRangeOnLine,
	sliceCells,
	stripAnsi,
	viewportCellToPoint,
} from "../tui/util/fullscreen-selection";
import type { TranscriptLine } from "../tui/util/viewport";

const line = (text: string, itemKey = "k"): TranscriptLine => ({ itemKey, text });
const green = (s: string) => `\u001B[32m${s}\u001B[39m`;

describe("cell model", () => {
	it("strips SGR and OSC escapes", () => {
		expect(stripAnsi(`${green("│")} hello \u001B[1mworld\u001B[22m`)).toBe("│ hello world");
		expect(stripAnsi("\u001B]8;;https://x\u0007link\u001B]8;;\u0007")).toBe("link");
	});

	it("counts wide glyphs as two cells and slices by cell", () => {
		expect(plainCellWidth("a漢b")).toBe(4);
		expect(sliceCells("a漢b", 1, 3)).toBe("漢");
		expect(sliceCells("abcdef", 2, 4)).toBe("cd");
	});
});

describe("viewportCellToPoint", () => {
	const base = { top: 10, height: 5, totalLines: 40 };

	it("maps 1-based mouse cells to absolute transcript points", () => {
		expect(viewportCellToPoint({ ...base, x: 1, y: 1 })).toEqual({ line: 10, col: 0 });
		expect(viewportCellToPoint({ ...base, x: 8, y: 3 })).toEqual({ line: 12, col: 7 });
	});

	it("rejects cells in the chrome unless clamping", () => {
		expect(viewportCellToPoint({ ...base, x: 1, y: 6 })).toBeNull();
		expect(viewportCellToPoint({ ...base, x: 3, y: 9, clamp: true })).toEqual({
			line: 14,
			col: 2,
		});
	});

	it("rejects the blank rows under a short transcript", () => {
		const short = { top: 0, height: 10, totalLines: 3 };
		expect(viewportCellToPoint({ ...short, x: 1, y: 5 })).toBeNull();
		expect(viewportCellToPoint({ ...short, x: 1, y: 5, clamp: true })).toEqual({
			line: 2,
			col: 0,
		});
	});
});

describe("selection math", () => {
	const forward = { anchor: { line: 1, col: 2 }, focus: { line: 3, col: 4 } };
	const reverse = { anchor: forward.focus, focus: forward.anchor };

	it("normalizes reverse drags to the same span", () => {
		expect(normalizeSelection(reverse)).toEqual(normalizeSelection(forward));
		expect(normalizeSelection(forward)).toEqual({ start: forward.anchor, end: forward.focus });
	});

	it("treats a press without movement as empty", () => {
		const click = { anchor: { line: 2, col: 2 }, focus: { line: 2, col: 2 } };
		expect(isSelectionEmpty(click)).toBe(true);
		expect(selectionRangeOnLine(click, 2)).toBeNull();
	});

	it("covers first, middle, and last lines inclusively", () => {
		expect(selectionRangeOnLine(reverse, 0)).toBeNull();
		expect(selectionRangeOnLine(reverse, 1)).toEqual({ start: 2, end: Number.POSITIVE_INFINITY });
		expect(selectionRangeOnLine(reverse, 2)).toEqual({ start: 0, end: Number.POSITIVE_INFINITY });
		expect(selectionRangeOnLine(reverse, 3)).toEqual({ start: 0, end: 5 });
		expect(selectionRangeOnLine(reverse, 4)).toBeNull();
	});
});

describe("extractSelectionText", () => {
	const lines = [
		line(`${green("│")} \u001B[1m${green("agent")}\u001B[22m`),
		line(`${green("│")} first line of text   `),
		line(`${green("│")} second \u001B[1mbold\u001B[22m line`),
		line(""),
		line("╭──────────╮"),
		line("│ boxed    │"),
		line("╰──────────╯"),
	];

	it("drops gutters, escapes, and trailing padding across lines", () => {
		const text = extractSelectionText(lines, {
			anchor: { line: 1, col: 0 },
			focus: { line: 2, col: 13 },
		});
		expect(text).toBe("first line of text\nsecond bold");
	});

	it("yields the same text for a reverse drag", () => {
		const forward = { anchor: { line: 1, col: 2 }, focus: { line: 2, col: 7 } };
		const reverse = { anchor: forward.focus, focus: forward.anchor };
		expect(extractSelectionText(lines, reverse)).toBe(extractSelectionText(lines, forward));
		expect(extractSelectionText(lines, forward)).toBe("first line of text\nsecond");
	});

	it("skips border-only rows and strips box edges", () => {
		const text = extractSelectionText(lines, {
			anchor: { line: 4, col: 0 },
			focus: { line: 6, col: 20 },
		});
		expect(text).toBe("boxed");
	});

	it("returns empty for a click", () => {
		expect(
			extractSelectionText(lines, { anchor: { line: 1, col: 3 }, focus: { line: 1, col: 3 } }),
		).toBe("");
	});

	it("copies raw message text without soft-wrap newlines when rawTextByItem is provided", () => {
		const raw = "The quick brown fox jumps over the lazy dog near the station.";
		const wrapped = [
			line(`${green("│")} \u001B[1m${green("agent")}\u001B[22m`, "m1"),
			line(`${green("│")} The quick brown fox`, "m1"),
			line(`${green("│")} jumps over the lazy`, "m1"),
			line(`${green("│")} dog near the station.`, "m1"),
		];
		const rawMap = new Map([["m1", raw]]);
		const text = extractSelectionText(
			wrapped,
			{ anchor: { line: 1, col: 0 }, focus: { line: 3, col: 30 } },
			rawMap,
		);
		expect(text).toBe(raw);
	});

	it("preserves real line breaks while stripping soft-wrap breaks in raw mode", () => {
		const raw = "First paragraph that wraps across two visual lines.\n\nSecond paragraph here.";
		const wrapped = [
			line(`${green("│")} First paragraph that wraps`, "m1"),
			line(`${green("│")} across two visual lines.`, "m1"),
			line(`${green("│")} `, "m1"),
			line(`${green("│")} Second paragraph here.`, "m1"),
		];
		const rawMap = new Map([["m1", raw]]);
		const text = extractSelectionText(
			wrapped,
			{ anchor: { line: 0, col: 0 }, focus: { line: 3, col: 30 } },
			rawMap,
		);
		expect(text).toBe(raw);
	});

	it("aligns selections through inline markdown syntax and partial-line bounds", () => {
		const raw = "Run `bun test` and check **bold** or [docs](https://example.com) now.";
		const wrapped = [
			line(`${green("│")} Run bun test and check`, "m1"),
			line(`${green("│")} bold or docs now.`, "m1"),
		];
		const rawMap = new Map([["m1", raw]]);
		const text = extractSelectionText(
			wrapped,
			{ anchor: { line: 0, col: 6 }, focus: { line: 1, col: 13 } },
			rawMap,
		);
		expect(text).toBe("bun test` and check **bold** or [docs");
	});
});

describe("applyHighlights", () => {
	it("paints a span and restores the line's styling after it", () => {
		const text = `${green("ab")}cd`;
		const out = applyHighlights(text, [{ start: 1, end: 3, style: "selection" }]);
		expect(stripAnsi(out)).toBe("abcd");
		// Highlight opens before "b", closes before "d", and replays nothing
		// once the green run has already been closed by its own SGR.
		expect(out).toBe("\u001B[32ma\u001B[7mb\u001B[39m\u001B[7mc\u001B[0m\u001B[32m\u001B[39md");
	});

	it("keeps a range open to the end of the row", () => {
		const out = applyHighlights("hello", [
			{ start: 2, end: Number.POSITIVE_INFINITY, style: "match" },
		]);
		expect(out).toBe("he\u001B[30;43mllo\u001B[0m");
	});

	it("is the identity with no ranges", () => {
		expect(applyHighlights(green("x"), [])).toBe(green("x"));
	});
});

describe("OSC 52", () => {
	it("encodes UTF-8 text as base64", () => {
		expect(osc52Sequence("hé", {})).toBe(
			`\u001B]52;c;${Buffer.from("hé").toString("base64")}\u0007`,
		);
	});

	it("wraps for tmux passthrough with doubled ESCs", () => {
		const seq = osc52Sequence("x", { TMUX: "/tmp/tmux-1/default,1,0", TERM: "screen" });
		expect(seq).toBe("\u001BPtmux;\u001B\u001B]52;c;eA==\u0007\u001B\\");
	});

	it("wraps for GNU screen", () => {
		expect(osc52Sequence("x", { STY: "123.pts" })).toBe("\u001BP\u001B]52;c;eA==\u0007\u001B\\");
	});

	it("refuses payloads past the cap", () => {
		expect(osc52Sequence("a".repeat(OSC52_MAX_ENCODED), {})).toBeNull();
	});
});

describe("copyToClipboard", () => {
	it("picks native writers per platform", () => {
		expect(nativeClipboardCommands("darwin", {})).toEqual([["pbcopy", []]]);
		expect(nativeClipboardCommands("win32", {})).toEqual([["clip.exe", []]]);
		expect(nativeClipboardCommands("linux", { WAYLAND_DISPLAY: "wayland-0" })).toEqual([
			["wl-copy", []],
		]);
		expect(nativeClipboardCommands("linux", { DISPLAY: ":0" }).map(([c]) => c)).toEqual([
			"xclip",
			"xsel",
		]);
		expect(nativeClipboardCommands("linux", { WSL_DISTRO_NAME: "Ubuntu" })[0][0]).toBe("clip.exe");
		expect(nativeClipboardCommands("linux", {})).toEqual([]);
	});

	it("writes OSC 52 and falls back through native commands until one succeeds", async () => {
		const writes: string[] = [];
		const calls: Array<[string, string[], string]> = [];
		const result = await copyToClipboard("copied", {
			writeTerminal: (data) => writes.push(data),
			env: { DISPLAY: ":0" },
			platform: "linux",
			run: async (cmd, args, input) => {
				calls.push([cmd, args, input]);
				return cmd === "xsel";
			},
		});
		expect(writes).toEqual([osc52Sequence("copied", {})]);
		expect(calls.map(([cmd]) => cmd)).toEqual(["xclip", "xsel"]);
		expect(calls[1][2]).toBe("copied");
		expect(result).toEqual({ osc52: true, native: "xsel" });
	});

	it("reports no native writer when every command fails", async () => {
		const result = await copyToClipboard("x", {
			env: {},
			platform: "darwin",
			run: async () => false,
		});
		expect(result).toEqual({ osc52: false, native: null });
	});
});
