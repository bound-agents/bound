import type { ThemedToken } from "@bound/shared";
import { tokens } from "../theme";
import { stripTerminalControlSequences } from "./terminal-control";

/**
 * Fullscreen layout manager (#417): floating-pane geometry, ANSI-safe
 * compositing of a pane over the dimmed transcript, and the focus stack that
 * decides which layer owns keyboard and mouse input.
 *
 * Fullscreen draws every frame as plain rows of text. A floating pane (the
 * Yard/aux inspector today) is therefore not a separate Ink subtree laid over
 * the transcript; it is rendered to rows here and spliced cell-by-cell into
 * the transcript's visible rows, which stay on screen, dimmed, around the
 * pane's border. All slicing measures terminal cells (wide CJK/emoji count as
 * two) and never cuts an escape sequence, so styling cannot bleed and columns
 * never drift.
 */

// ── Geometry ────────────────────────────────────────────────────────────

export interface FloatingPaneRect {
	/** Row (0-based) of the top border inside the base viewport. */
	top: number;
	/** Column (0-based) of the left border inside the base viewport. */
	left: number;
	/** Outer width including both borders. */
	width: number;
	/** Outer height including both borders. */
	height: number;
	/** Cells between the side borders (body + scrollbar rail). */
	innerWidth: number;
	/** Rows between the top and bottom borders. */
	innerHeight: number;
}

/**
 * Inset rect for a floating pane over a `columns` × `rows` viewport. Margins
 * grow with the terminal (up to 6 columns / 2 rows a side) so the backdrop
 * shows around the pane; small terminals shrink them to 1, then 0, so the
 * pane always keeps a usable body.
 */
export function floatingPaneRect(columns: number, rows: number): FloatingPaneRect {
	const cols = Math.max(4, Math.floor(columns));
	const lines = Math.max(3, Math.floor(rows));
	const marginX = cols >= 60 ? Math.min(6, Math.floor(cols / 16)) : cols >= 30 ? 1 : 0;
	const marginY = lines >= 16 ? Math.min(2, Math.floor(lines / 10)) : lines >= 8 ? 1 : 0;
	const width = cols - 2 * marginX;
	const height = lines - 2 * marginY;
	return {
		top: marginY,
		left: marginX,
		width,
		height,
		innerWidth: Math.max(1, width - 2),
		innerHeight: Math.max(1, height - 2),
	};
}
/** Cells available to pane content: the inner width minus the scrollbar rail. */
export function paneBodyWidth(rect: FloatingPaneRect): number {
	return Math.max(1, rect.innerWidth - 1);
}

/** Whether 1-based terminal cell (x, y) falls on the pane, border included (#444). */
export function floatingPaneContainsCell(rect: FloatingPaneRect, x: number, y: number): boolean {
	const col = x - 1;
	const row = y - 1;
	return (
		col >= rect.left &&
		col < rect.left + rect.width &&
		row >= rect.top &&
		row < rect.top + rect.height
	);
}

// ── ANSI-safe cell primitives ───────────────────────────────────────────

// CSI (SGR, cursor), OSC (hyperlinks, titles; BEL or ST terminated), and the
// remaining two-byte escapes. Sticky so it matches only at the probed index.
// biome-ignore lint/suspicious/noControlCharactersInRegex: matches terminal escape sequences, which start with ESC
const ESCAPE_RE = /\u001B\[[0-?]*[ -/]*[@-~]|\u001B\][\s\S]*?(?:\u0007|\u001B\\)|\u001B[@-_]/y;

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

type Piece = { escape: true; text: string } | { escape: false; text: string; width: number };

function pieces(text: string): Piece[] {
	const out: Piece[] = [];
	let i = 0;
	while (i < text.length) {
		const esc = text.indexOf("\u001B", i);
		const end = esc < 0 ? text.length : esc;
		if (end > i) {
			for (const { segment } of graphemes.segment(text.slice(i, end))) {
				out.push({ escape: false, text: segment, width: Bun.stringWidth(segment) });
			}
		}
		if (esc < 0) break;
		ESCAPE_RE.lastIndex = esc;
		const match = ESCAPE_RE.exec(text);
		if (match) {
			out.push({ escape: true, text: match[0] });
			i = esc + match[0].length;
		} else {
			// A lone ESC: drop it rather than let it eat the next character.
			i = esc + 1;
		}
	}
	return out;
}

/** Visible width in terminal cells; escape sequences count zero. */
export function cellWidth(text: string): number {
	let width = 0;
	for (const piece of pieces(text)) if (!piece.escape) width += piece.width;
	return width;
}

/**
 * Cut `text` to at most `width` cells. Every escape sequence is kept (zero
 * width), including those after the cut, so closing SGR/OSC 8 codes still
 * land; a wide character that would straddle the edge is dropped whole.
 */
function truncateCells(text: string, width: number): string {
	let used = 0;
	let out = "";
	let styled = false;
	let full = false;
	for (const piece of pieces(text)) {
		if (piece.escape) {
			out += piece.text;
			styled = true;
			continue;
		}
		if (full) continue;
		if (used + piece.width > width) {
			full = true;
			continue;
		}
		out += piece.text;
		used += piece.width;
	}
	return styled ? `${out}\u001B[0m` : out;
}

/** Exactly `width` cells: truncated, then space-padded. */
export function fitCells(text: string, width: number): string {
	const cut = truncateCells(text, Math.max(0, width));
	return cut + " ".repeat(Math.max(0, width - cellWidth(cut)));
}

/**
 * Cells `[start, end)` of plain (escape-free) text, always `end - start`
 * cells wide. A wide character crossing either edge becomes spaces so the
 * splice next to it stays aligned.
 */
function sliceCells(plain: string, start: number, end: number): string {
	let col = 0;
	let out = "";
	for (const { segment } of graphemes.segment(plain)) {
		const w = Bun.stringWidth(segment);
		const next = col + w;
		if (next <= start) {
			col = next;
			continue;
		}
		if (col >= end) break;
		if (col >= start && next <= end) out += segment;
		else out += " ".repeat(Math.min(next, end) - Math.max(col, start));
		col = next;
	}
	return out + " ".repeat(Math.max(0, end - start - cellWidth(out)));
}

// ── Styling ─────────────────────────────────────────────────────────────

const NAMED_FOREGROUND: Record<string, number> = {
	black: 30,
	red: 31,
	green: 32,
	yellow: 33,
	blue: 34,
	magenta: 35,
	cyan: 36,
	white: 37,
	gray: 90,
	grey: 90,
	blackBright: 90,
	redBright: 91,
	greenBright: 92,
	yellowBright: 93,
	blueBright: 94,
	magentaBright: 95,
	cyanBright: 96,
	whiteBright: 97,
};

function foregroundSgr(color: string | undefined): string | null {
	if (!color) return null;
	const named = NAMED_FOREGROUND[color];
	if (named !== undefined) return String(named);
	const hex = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})/i.exec(color);
	if (!hex) return null;
	return `38;2;${Number.parseInt(hex[1], 16)};${Number.parseInt(hex[2], 16)};${Number.parseInt(hex[3], 16)}`;
}

interface PaintStyle {
	color?: string;
	bold?: boolean;
	italic?: boolean;
	underline?: boolean;
	dim?: boolean;
}

/** Wrap `text` in SGR for `style`; colors are theme tokens (named) or shiki hex. */
export function paint(text: string, style: PaintStyle | string | undefined): string {
	if (text.length === 0) return text;
	const s: PaintStyle = typeof style === "string" ? { color: style } : (style ?? {});
	const codes: string[] = [];
	if (s.bold) codes.push("1");
	if (s.dim) codes.push("2");
	if (s.italic) codes.push("3");
	if (s.underline) codes.push("4");
	const fg = foregroundSgr(s.color);
	if (fg) codes.push(fg);
	return codes.length > 0 ? `\u001B[${codes.join(";")}m${text}\u001B[0m` : text;
}

const FONT_STYLE_ITALIC = 1;
const FONT_STYLE_BOLD = 2;
const FONT_STYLE_UNDERLINE = 4;

/** One pre-wrapped token row as an ANSI string (shiki colors and font styles kept). */
export function tokensToAnsi(row: readonly ThemedToken[]): string {
	return row
		.map((tok) =>
			paint(tok.content, {
				color: tok.color,
				italic: !!(tok.fontStyle && tok.fontStyle & FONT_STYLE_ITALIC),
				bold: !!(tok.fontStyle && tok.fontStyle & FONT_STYLE_BOLD),
				underline: !!(tok.fontStyle && tok.fontStyle & FONT_STYLE_UNDERLINE),
			}),
		)
		.join("");
}

/** A backdrop row: escapes stripped, then dimmed as one run. */
function dimBackdrop(plain: string): string {
	return plain.length > 0 ? `\u001B[2m${plain}\u001B[22m` : "";
}

// ── Pane rendering & compositing ────────────────────────────────────────

const BORDER = {
	topLeft: "╭",
	topRight: "╮",
	bottomLeft: "╰",
	bottomRight: "╯",
	horizontal: "─",
	vertical: "│",
} as const;

export interface FloatingPaneContent {
	/** Title-bar text (breadcrumb / context), drawn into the top border. */
	title: string;
	/** Visible body rows (ANSI allowed), at most `innerHeight`; fitted to {@link paneBodyWidth}. */
	body: readonly string[];
	/** One rail glyph per body row (see `renderScrollbar`), or null when everything fits. */
	scrollbar: readonly string[] | null;
	/** Key hints, drawn into the bottom border. */
	footer: string;
}

function borderRow(
	left: string,
	right: string,
	label: string,
	labelStyle: PaintStyle,
	width: number,
): string {
	const inner = Math.max(0, width - 2);
	// `─ label ─────` — the label sits one cell in from the corner.
	const room = Math.max(0, inner - 3);
	const text = label.length > 0 && room > 0 ? truncateCells(` ${label} `, room + 2) : "";
	const used = text.length > 0 ? 1 + cellWidth(text) : 0;
	const lead = text.length > 0 ? BORDER.horizontal : "";
	const fill = BORDER.horizontal.repeat(Math.max(0, inner - used));
	const border = tokens.floatingPaneBorder;
	return `${paint(left + lead, border)}${paint(text, labelStyle)}${paint(fill + right, border)}`;
}

/**
 * Rows for one floating pane: rounded border, the title in the top edge, a
 * body column plus the right-edge scrollbar rail (the same glyphs and
 * dimming as the outer transcript's), and key hints in the bottom edge.
 * Every row is exactly `rect.width` cells.
 */
export function renderFloatingPane(rect: FloatingPaneRect, content: FloatingPaneContent): string[] {
	const bodyWidth = paneBodyWidth(rect);
	const rows: string[] = [];
	rows.push(
		borderRow(
			BORDER.topLeft,
			BORDER.topRight,
			content.title,
			{ color: tokens.floatingPaneTitle, bold: true },
			rect.width,
		),
	);
	const side = paint(BORDER.vertical, tokens.floatingPaneBorder);
	for (let i = 0; i < rect.innerHeight; i++) {
		const body = fitCells(content.body[i] ?? "", bodyWidth);
		const rail = content.scrollbar?.[i];
		const railCell = rect.innerWidth > bodyWidth ? (rail ? `\u001B[2m${rail}\u001B[22m` : " ") : "";
		rows.push(`${side}${body}${railCell}${side}`);
	}
	rows.push(
		borderRow(
			BORDER.bottomLeft,
			BORDER.bottomRight,
			content.footer,
			{ color: tokens.floatingPaneHint },
			rect.width,
		),
	);
	return rows.slice(0, rect.height);
}

/**
 * Splice `pane` (from {@link renderFloatingPane}) over the base viewport
 * rows. Every output row is exactly `columns` cells: the base transcript,
 * stripped of its own styling and dimmed, fills everything the pane does not
 * cover, so the reader keeps their bearings behind the overlay.
 */
export function compositeFloatingPane(
	base: readonly string[],
	pane: readonly string[],
	rect: FloatingPaneRect,
	rows: number,
	columns: number,
): string[] {
	const out: string[] = [];
	for (let r = 0; r < rows; r++) {
		const plain = stripTerminalControlSequences(base[r] ?? "").replace(/\n/g, " ");
		const paneRow = r >= rect.top ? pane[r - rect.top] : undefined;
		if (paneRow === undefined) {
			out.push(dimBackdrop(sliceCells(plain, 0, columns)));
			continue;
		}
		const left = dimBackdrop(sliceCells(plain, 0, rect.left));
		const rightStart = rect.left + rect.width;
		const right = rightStart < columns ? dimBackdrop(sliceCells(plain, rightStart, columns)) : "";
		out.push(`${left}${paneRow}${right}`);
	}
	return out;
}

// ── Focus stack ─────────────────────────────────────────────────────────

/**
 * Input focus as a stack of layer ids, top last. The base transcript owns
 * input when the stack is empty; the top-most layer (a floating pane, or a
 * level inside one) owns keyboard and mouse/wheel input exclusively. `Esc`
 * pops one level.
 */
export type FocusStack = readonly string[];

export const BASE_FOCUS: FocusStack = [];

/** Push `layer` on top; re-pushing the current top is a no-op. */
export function pushFocus(stack: FocusStack, layer: string): FocusStack {
	return stack[stack.length - 1] === layer ? stack : [...stack, layer];
}

/** Drop the top layer (no-op at the base). */
export function popFocus(stack: FocusStack): FocusStack {
	return stack.length === 0 ? stack : stack.slice(0, -1);
}

/** The layer that owns input, or null for the base transcript. */
export function focusOwner(stack: FocusStack): string | null {
	return stack.length > 0 ? stack[stack.length - 1] : null;
}
