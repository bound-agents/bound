/**
 * Drag-to-select and clipboard copy for fullscreen mode (#395).
 *
 * Fullscreen turns on mouse reporting, so the terminal's own click-and-drag
 * selection only works behind a bypass modifier. This module supplies the
 * app-side replacement: map mouse cells onto transcript lines, normalize a
 * drag in either direction, pull plain text out of the selected span (ANSI
 * styling and decorative gutters removed), paint the span on the visible
 * rows, and put the text on the clipboard.
 *
 * Columns are terminal CELLS, not string indices: a wide CJK glyph or emoji
 * occupies two cells, and SGR escapes occupy none.
 */

import { spawn } from "node:child_process";
import type { TranscriptLine } from "./viewport";

// ── ANSI-aware cell model ───────────────────────────────────────────────

// CSI (SGR and friends), OSC (hyperlinks, titles), and two-byte escapes.
// biome-ignore lint/suspicious/noControlCharactersInRegex: matches terminal escape sequences, which start with ESC
const ANSI_RE = /\u001B\[[0-?]*[ -/]*[@-~]|\u001B\][\s\S]*?(?:\u0007|\u001B\\)|\u001B[@-Z\\-_]/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: matches terminal escape sequences, which start with ESC
const SGR_RE = /^\u001B\[[0-9;:]*m$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: matches terminal escape sequences, which start with ESC
const SGR_RESET_RE = /^\u001B\[0*m$/;

/** Remove every terminal escape sequence, leaving the visible text. */
export function stripAnsi(text: string): string {
	return text.includes("\u001B") ? text.replace(ANSI_RE, "") : text;
}

function isWide(cp: number): boolean {
	return (
		(cp >= 0x1100 && cp <= 0x115f) ||
		(cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
		(cp >= 0xac00 && cp <= 0xd7a3) ||
		(cp >= 0xf900 && cp <= 0xfaff) ||
		(cp >= 0xfe30 && cp <= 0xfe4f) ||
		(cp >= 0xff00 && cp <= 0xff60) ||
		(cp >= 0xffe0 && cp <= 0xffe6) ||
		(cp >= 0x1f300 && cp <= 0x1f64f) ||
		(cp >= 0x1f900 && cp <= 0x1f9ff) ||
		(cp >= 0x20000 && cp <= 0x3fffd)
	);
}

/** Terminal cells occupied by one code point (0 for controls and combining marks). */
function cellWidth(cp: number): number {
	if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) return 0;
	if (
		(cp >= 0x300 && cp <= 0x36f) ||
		(cp >= 0x200b && cp <= 0x200f) ||
		(cp >= 0xfe00 && cp <= 0xfe0f) ||
		cp === 0x20e3
	) {
		return 0;
	}
	return isWide(cp) ? 2 : 1;
}

/** Visible width of a plain (escape-free) string, in cells. */
export function plainCellWidth(plain: string): number {
	let width = 0;
	for (const ch of plain) width += cellWidth(ch.codePointAt(0) ?? 0);
	return width;
}

/** The characters of `plain` whose starting cell lies in `[start, end)`. */
export function sliceCells(plain: string, start: number, end: number): string {
	let col = 0;
	let out = "";
	for (const ch of plain) {
		if (col >= end) break;
		if (col >= start) out += ch;
		col += cellWidth(ch.codePointAt(0) ?? 0);
	}
	return out;
}

/**
 * Cell offset of every UTF-16 index in `plain`, plus one trailing entry for
 * `plain.length`. Both halves of a surrogate pair map to the pair's cell.
 */
export function cellOffsets(plain: string): number[] {
	const offsets: number[] = [];
	let col = 0;
	for (const ch of plain) {
		for (let i = 0; i < ch.length; i++) offsets.push(col);
		col += cellWidth(ch.codePointAt(0) ?? 0);
	}
	offsets.push(col);
	return offsets;
}

// ── Highlighting ────────────────────────────────────────────────────────

type HighlightStyle = "selection" | "match" | "active";

export interface HighlightRange {
	/** First highlighted cell. */
	start: number;
	/** One past the last highlighted cell. */
	end: number;
	style: HighlightStyle;
}

const HIGHLIGHT_SGR: Record<HighlightStyle, string> = {
	selection: "\u001B[7m",
	match: "\u001B[30;43m",
	active: "\u001B[30;105m",
};

/**
 * Paint cell ranges onto a styled line without disturbing the styling
 * outside them. Ranges must not overlap. Inside a range, an embedded SGR
 * (which may reset) is followed by the highlight again; on leaving a range,
 * the line's own SGR state since its last reset is replayed.
 */
export function applyHighlights(text: string, ranges: readonly HighlightRange[]): string {
	if (ranges.length === 0) return text;
	const sorted = [...ranges].filter((r) => r.end > r.start).sort((a, b) => a.start - b.start);
	if (sorted.length === 0) return text;
	const tokens = text.split(new RegExp(`(${ANSI_RE.source})`, "g"));
	let out = "";
	let col = 0;
	let carried = "";
	let rangeIndex = 0;
	let open: HighlightRange | null = null;
	const close = () => {
		if (!open) return;
		out += `\u001B[0m${carried}`;
		open = null;
	};
	for (const token of tokens) {
		if (token.length === 0) continue;
		if (token.startsWith("\u001B")) {
			out += token;
			if (SGR_RE.test(token)) {
				carried = SGR_RESET_RE.test(token) ? "" : carried + token;
				if (open) out += HIGHLIGHT_SGR[open.style];
			}
			continue;
		}
		for (const ch of token) {
			const width = cellWidth(ch.codePointAt(0) ?? 0);
			if (open && col >= open.end) close();
			while (rangeIndex < sorted.length && sorted[rangeIndex].end <= col) rangeIndex++;
			const next = sorted[rangeIndex];
			if (!open && next && col >= next.start && col < next.end) {
				open = next;
				out += HIGHLIGHT_SGR[next.style];
			}
			out += ch;
			col += width;
		}
	}
	// A range past the line end (selection to end-of-row) closes here.
	close();
	return out;
}

// ── Selection model ─────────────────────────────────────────────────────

export interface SelectionPoint {
	/** Absolute transcript line index. */
	line: number;
	/** Cell column inside that line (0-based). */
	col: number;
}

export interface Selection {
	/** Where the drag started. */
	anchor: SelectionPoint;
	/** Where the pointer is now. */
	focus: SelectionPoint;
}

export interface ViewportCellQuery {
	/** Absolute transcript line shown on the viewport's first row. */
	top: number;
	/** Viewport height in rows. */
	height: number;
	/** Transcript length in lines. */
	totalLines: number;
	/** 1-based terminal column from the mouse report. */
	x: number;
	/** 1-based terminal row from the mouse report. */
	y: number;
	/** Screen row (1-based) the viewport starts on. Defaults to 1. */
	originRow?: number;
	/** Clamp a point outside the viewport onto its edge instead of returning null. */
	clamp?: boolean;
}

/**
 * Map a mouse cell to a transcript point. Returns null for a cell outside
 * the viewport (the chrome, or the blank rows under a short transcript)
 * unless `clamp` is set, in which case it pins to the nearest row.
 */
export function viewportCellToPoint(query: ViewportCellQuery): SelectionPoint | null {
	const { top, height, totalLines, x, y, originRow = 1, clamp = false } = query;
	if (totalLines <= 0 || height <= 0) return null;
	let row = y - originRow;
	const lastRow = Math.min(height, totalLines - top) - 1;
	if (lastRow < 0) return null;
	if (row < 0 || row > lastRow) {
		if (!clamp) return null;
		row = Math.max(0, Math.min(lastRow, row));
	}
	return { line: top + row, col: Math.max(0, x - 1) };
}

function comparePoints(a: SelectionPoint, b: SelectionPoint): number {
	return a.line !== b.line ? a.line - b.line : a.col - b.col;
}

/** Order a drag's endpoints so `start` precedes `end` (reverse drags flip). */
export function normalizeSelection(selection: Selection): {
	start: SelectionPoint;
	end: SelectionPoint;
} {
	return comparePoints(selection.anchor, selection.focus) <= 0
		? { start: selection.anchor, end: selection.focus }
		: { start: selection.focus, end: selection.anchor };
}

/** A press without movement: a click, not a selection. */
export function isSelectionEmpty(selection: Selection): boolean {
	return comparePoints(selection.anchor, selection.focus) === 0;
}

/**
 * Cells selected on `line`, or null when the line is outside the selection.
 * The end cell under the pointer is included; middle lines run to the row end.
 */
export function selectionRangeOnLine(
	selection: Selection,
	line: number,
): { start: number; end: number } | null {
	if (isSelectionEmpty(selection)) return null;
	const { start, end } = normalizeSelection(selection);
	if (line < start.line || line > end.line) return null;
	const from = line === start.line ? start.col : 0;
	const to = line === end.line ? end.col + 1 : Number.POSITIVE_INFINITY;
	return to > from ? { start: from, end: to } : null;
}

// A message gutter (`│ you`), a blockquote bar, or the left edge of a boxed card.
const LEFT_GUTTER_RE = /^\s*[│┃▌▎]\s?/;
// The right edge of a boxed card.
const RIGHT_BORDER_RE = /\s?[│┃]\s*$/;
// Rows that are only box drawing (card tops and bottoms) carry no text.
const BORDER_ONLY_RE = /^[\s─━═╭╮╰╯┌┐└┘├┤┬┴┼│┃]+$/;

/** Cells of decorative chrome at each end of a plain line: [left, right]. */
function decorativeEdges(plain: string): [number, number] {
	const left = LEFT_GUTTER_RE.exec(plain);
	if (!left) return [0, 0];
	const leftCells = plainCellWidth(left[0]);
	const isBox = /^\s*[│┃]/.test(plain);
	const right = isBox ? RIGHT_BORDER_RE.exec(plain.slice(left[0].length)) : null;
	return [leftCells, right ? plainCellWidth(right[0]) : 0];
}

// ── Raw message alignment ───────────────────────────────────────────────

const RAW_SEARCH_WINDOW = 512;
const INLINE_SYNTAX_CHARS = new Set(["*", "_", "`", "~", "[", "]", "#", ">"]);

interface AlignedLine {
	/** Visual body text (gutters stripped, trailing whitespace trimmed). */
	body: string;
	/** Start cell of `body` on the full visual line (`left` gutter width). */
	bodyStartCell: number;
	/** Cell offset for every UTF-16 code unit in `body`. */
	cellOffsets: number[];
	/** Raw string index for each UTF-16 code unit in `body`, or -1 for leading spaces. */
	rawIndices: number[];
	/** First matched raw index on this line. */
	rawStart: number;
	/** Exclusive raw end index after the last matched char on this line. */
	rawEnd: number;
}

/**
 * Skip a markdown link destination `](url)` or a single inline syntax char
 * (`*`, `_`, `` ` ``, `~`, `#`, `>`, `[`, `]`) in `raw` at `pos`. Returns the
 * advanced index, or `-1` if `raw[pos]` is not skippable markdown syntax.
 */
function skipMarkdownSyntax(raw: string, pos: number): number {
	const ch = raw[pos];
	if (!ch) return -1;
	if (ch === "]" && raw[pos + 1] === "(") {
		const close = raw.indexOf(")", pos + 2);
		if (close !== -1 && close - pos <= 256) return close + 1;
	}
	if (INLINE_SYNTAX_CHARS.has(ch)) return pos + 1;
	return -1;
}

/**
 * Try to align one rendered visual line (`body`) against `raw` starting at or
 * after `searchFrom` (within `RAW_SEARCH_WINDOW`). Returns null when the line
 * is non-body chrome (e.g. a message header or divider) or cannot be matched.
 */
function matchLineInRaw(
	body: string,
	bodyStartCell: number,
	raw: string,
	searchFrom: number,
): AlignedLine | null {
	const trimmed = body.trimStart();
	if (trimmed.length === 0) return null;
	const leading = body.length - trimmed.length;
	const limit = Math.min(raw.length, searchFrom + RAW_SEARCH_WINDOW);
	const first = trimmed[0];

	for (let start = searchFrom; start < limit; start++) {
		const rc = raw[start];
		const firstMatches =
			rc === first ||
			(first === "•" && (rc === "-" || rc === "*" || rc === "+")) ||
			(first === " " && /\s/.test(rc));
		if (!firstMatches) continue;

		let vi = 0;
		let ri = start;
		const matchedIndices = new Array<number>(trimmed.length).fill(-1);
		let syntaxBudget = 64;
		let ok = true;

		while (vi < trimmed.length) {
			if (ri >= raw.length) {
				ok = false;
				break;
			}
			const vc = trimmed[vi];
			const cur = raw[ri];

			if (cur === vc) {
				matchedIndices[vi] = ri;
				vi++;
				ri++;
				continue;
			}
			if (vc === " " && (cur === " " || cur === "\t" || cur === "\r" || cur === "\n")) {
				matchedIndices[vi] = ri;
				vi++;
				// Collapse consecutive spaces/tabs or a single soft newline in raw.
				while (ri < raw.length && (raw[ri] === " " || raw[ri] === "\t")) ri++;
				if (ri < raw.length && raw[ri] === "\r") ri++;
				if (ri < raw.length && raw[ri] === "\n") ri++;
				while (ri < raw.length && (raw[ri] === " " || raw[ri] === "\t")) ri++;
				continue;
			}
			if (vi === 0 && vc === "•" && (cur === "-" || cur === "*" || cur === "+")) {
				matchedIndices[vi] = ri;
				vi++;
				ri++;
				continue;
			}
			if (syntaxBudget > 0) {
				const nextRi = skipMarkdownSyntax(raw, ri);
				if (nextRi !== -1) {
					syntaxBudget--;
					ri = nextRi;
					continue;
				}
			}
			ok = false;
			break;
		}

		if (ok) {
			const rawIndices = new Array<number>(body.length).fill(-1);
			for (let i = 0; i < trimmed.length; i++) rawIndices[leading + i] = matchedIndices[i];
			return {
				body,
				bodyStartCell,
				cellOffsets: cellOffsets(body),
				rawIndices,
				rawStart: matchedIndices[0],
				rawEnd: ri,
			};
		}
	}
	return null;
}

/** Map a visual line's `[fromCell, toCell)` selection to `[rawStart, rawEnd)` in `raw`. */
function lineSelectionToRawSpan(
	aligned: AlignedLine,
	fromCell: number,
	toCell: number,
): [number, number] | null {
	const relFrom = Math.max(0, fromCell - aligned.bodyStartCell);
	const relTo = Math.max(0, toCell - aligned.bodyStartCell);
	if (relTo <= relFrom) return null;

	let firstIdx = -1;
	let lastIdx = -1;
	for (let i = 0; i < aligned.body.length; i++) {
		const cell = aligned.cellOffsets[i];
		const rawIdx = aligned.rawIndices[i];
		if (rawIdx < 0) continue;
		if (cell >= relFrom && cell < relTo) {
			if (firstIdx === -1) firstIdx = rawIdx;
			lastIdx = rawIdx;
		}
	}
	if (firstIdx === -1) return null;
	// Advance past the full code point at lastIdx (handles surrogate pairs).
	const cp = aligned.body.codePointAt(aligned.rawIndices.lastIndexOf(lastIdx));
	const step = cp !== undefined && cp > 0xffff ? 2 : 1;
	return [firstIdx, Math.min(aligned.rawEnd, lastIdx + step)];
}

function extractVisualLines(
	lines: readonly TranscriptLine[],
	selection: Selection,
	firstLine: number,
	lastLine: number,
): string {
	const out: string[] = [];
	for (let index = firstLine; index <= lastLine; index++) {
		const range = selectionRangeOnLine(selection, index);
		if (!range) continue;
		const plain = stripAnsi(lines[index].text);
		if (BORDER_ONLY_RE.test(plain)) continue;
		const width = plainCellWidth(plain);
		const [left, right] = decorativeEdges(plain);
		const from = Math.max(range.start, left);
		const to = Math.min(range.end, width - right);
		out.push(to > from ? sliceCells(plain, from, to).trimEnd() : "");
	}
	while (out.length > 0 && out[0] === "") out.shift();
	while (out.length > 0 && out[out.length - 1] === "") out.pop();
	return out.join("\n");
}

function extractItemSelection(
	lines: readonly TranscriptLine[],
	selection: Selection,
	runStart: number,
	runEnd: number,
	rawText: string | undefined,
): string {
	if (!rawText) return extractVisualLines(lines, selection, runStart, runEnd);

	// Walk the whole item from its first line in `lines` so alignment stays
	// monotonically anchored even when words repeat in a long message.
	const itemKey = lines[runStart].itemKey;
	let itemFirst = runStart;
	while (itemFirst > 0 && lines[itemFirst - 1].itemKey === itemKey) itemFirst--;
	let itemLast = runEnd;
	while (itemLast + 1 < lines.length && lines[itemLast + 1].itemKey === itemKey) itemLast++;

	let cursor = 0;
	let spanStart = -1;
	let spanEnd = -1;
	for (let index = itemFirst; index <= itemLast; index++) {
		const plain = stripAnsi(lines[index].text);
		if (BORDER_ONLY_RE.test(plain)) continue;
		const width = plainCellWidth(plain);
		const [left, right] = decorativeEdges(plain);
		const body = sliceCells(plain, left, width - right).trimEnd();
		const aligned = matchLineInRaw(body, left, rawText, cursor);
		if (!aligned) continue;
		cursor = aligned.rawEnd;

		if (index < runStart || index > runEnd) continue;
		const range = selectionRangeOnLine(selection, index);
		if (!range) continue;
		const from = Math.max(range.start, left);
		const to = Math.min(range.end, width - right);
		const span = lineSelectionToRawSpan(aligned, from, to);
		if (!span) continue;
		if (spanStart === -1) spanStart = span[0];
		spanEnd = span[1];
	}

	if (spanStart === -1 || spanEnd <= spanStart) {
		return extractVisualLines(lines, selection, runStart, runEnd);
	}
	return rawText.slice(spanStart, spanEnd);
}

/**
 * The plain text a selection covers. When `rawTextByItem` provides the source
 * message text for a selected item, aligns the visual selection back to the
 * raw message so soft-wrap line breaks are never copied as literal newlines
 * while real line breaks and raw content are preserved. Falls back to visual
 * line extraction (escapes and gutters stripped) for items without raw text.
 */
export function extractSelectionText(
	lines: readonly TranscriptLine[],
	selection: Selection,
	rawTextByItem?: ReadonlyMap<string, string>,
): string {
	if (isSelectionEmpty(selection)) return "";
	const { start, end } = normalizeSelection(selection);
	const first = Math.max(0, start.line);
	const last = Math.min(end.line, lines.length - 1);
	if (first > last) return "";

	if (!rawTextByItem || rawTextByItem.size === 0) {
		return extractVisualLines(lines, selection, first, last);
	}

	const parts: string[] = [];
	let runStart = first;
	while (runStart <= last) {
		const key = lines[runStart].itemKey;
		let runEnd = runStart;
		while (runEnd + 1 <= last && lines[runEnd + 1].itemKey === key) runEnd++;
		const chunk = extractItemSelection(lines, selection, runStart, runEnd, rawTextByItem.get(key));
		if (chunk.length > 0) parts.push(chunk);
		runStart = runEnd + 1;
	}
	return parts.join("\n\n");
}

// ── Clipboard ───────────────────────────────────────────────────────────

/**
 * Base64 payload ceiling for OSC 52. Terminals cap the sequence (xterm and
 * tmux at roughly 100 KB); past it the write is ignored, so the native
 * fallback carries larger copies alone.
 */
export const OSC52_MAX_ENCODED = 100_000;

type Env = Record<string, string | undefined>;

/**
 * OSC 52 "set clipboard" sequence for `text`. Inside tmux or GNU screen the
 * sequence is wrapped in that multiplexer's DCS passthrough so it reaches the
 * outer terminal (tmux additionally needs `allow-passthrough on` or
 * `set-clipboard on`). Returns null when the payload exceeds the cap.
 */
export function osc52Sequence(text: string, env: Env = process.env): string | null {
	const encoded = Buffer.from(text, "utf8").toString("base64");
	if (encoded.length > OSC52_MAX_ENCODED) return null;
	const seq = `\u001B]52;c;${encoded}\u0007`;
	if (env.TMUX) return `\u001BPtmux;${seq.replaceAll("\u001B", "\u001B\u001B")}\u001B\\`;
	if (env.STY || env.TERM?.startsWith("screen")) return `\u001BP${seq}\u001B\\`;
	return seq;
}

/** Native clipboard writers to try, in order, for the platform. */
export function nativeClipboardCommands(
	platform: NodeJS.Platform = process.platform,
	env: Env = process.env,
): Array<[string, string[]]> {
	if (platform === "darwin") return [["pbcopy", []]];
	if (platform === "win32") return [["clip.exe", []]];
	const commands: Array<[string, string[]]> = [];
	if (env.WSL_DISTRO_NAME) commands.push(["clip.exe", []]);
	if (env.WAYLAND_DISPLAY) commands.push(["wl-copy", []]);
	if (env.DISPLAY) {
		commands.push(["xclip", ["-selection", "clipboard"]]);
		commands.push(["xsel", ["--clipboard", "--input"]]);
	}
	return commands;
}

/** Run `cmd` with `input` on stdin; resolves true on a clean exit. */
type ClipboardCommandRunner = (cmd: string, args: string[], input: string) => Promise<boolean>;

const defaultClipboardRunner: ClipboardCommandRunner = (cmd, args, input) =>
	new Promise((resolve) => {
		let settled = false;
		const finish = (ok: boolean) => {
			if (settled) return;
			settled = true;
			resolve(ok);
		};
		try {
			const child = spawn(cmd, args, { stdio: ["pipe", "ignore", "ignore"], timeout: 5_000 });
			child.on("error", () => finish(false));
			child.on("close", (code) => finish(code === 0));
			child.stdin?.on("error", () => finish(false));
			child.stdin?.end(input);
		} catch {
			finish(false);
		}
	});

interface CopyOptions {
	/** Terminal writer for the OSC 52 sequence (the Ink stdout). */
	writeTerminal?: (data: string) => void;
	env?: Env;
	platform?: NodeJS.Platform;
	run?: ClipboardCommandRunner;
}

interface CopyResult {
	/** OSC 52 was written (the terminal may still ignore it). */
	osc52: boolean;
	/** The native command that accepted the text, if any. */
	native: string | null;
}

export type CopyToClipboard = (text: string, options?: CopyOptions) => Promise<CopyResult>;

/**
 * Copy over OSC 52 (works through SSH when the terminal honors it) AND the
 * first native clipboard command that succeeds (covers terminals that ignore
 * OSC 52, such as Terminal.app). Both run: neither reports whether the other
 * landed.
 */
export const copyToClipboard: CopyToClipboard = async (text, options = {}) => {
	const env = options.env ?? process.env;
	let osc52 = false;
	const seq = options.writeTerminal ? osc52Sequence(text, env) : null;
	if (seq && options.writeTerminal) {
		try {
			options.writeTerminal(seq);
			osc52 = true;
		} catch {
			osc52 = false;
		}
	}
	const run = options.run ?? defaultClipboardRunner;
	for (const [cmd, args] of nativeClipboardCommands(options.platform, env)) {
		if (await run(cmd, args, text)) return { osc52, native: cmd };
	}
	return { osc52, native: null };
};
