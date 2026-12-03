/**
 * Opt-in fullscreen mode (`boundless --fullscreen`, #322): terminal-mode
 * control, SGR mouse parsing, scroll keybinds, and the exit summary.
 *
 * The default TUI writes committed history into the terminal's native
 * scrollback through Ink's `<Static>`. Fullscreen instead switches to the
 * alternate screen and owns scrolling itself: the transcript renders into an
 * app-managed viewport (see viewport.ts) that the mouse wheel and a small set
 * of keybinds move. Everything here is pure or takes an injected writer so it
 * unit-tests without a terminal.
 */

import type { Message } from "@bound/shared";
import { extractFullText } from "./message-text";
import {
	PINNED_VIEWPORT,
	pageSize,
	scrollViewport,
	type TranscriptLine,
	type ViewportState,
	viewportAtTop,
} from "./viewport";

/**
 * Enter the alternate screen, then enable button tracking (1000), button-motion
 * tracking for drag-to-select (1002, #395), and SGR (1006) encoding.
 */
export const ENTER_FULLSCREEN = "\u001B[?1049h\u001B[?1000h\u001B[?1002h\u001B[?1006h";
/** Reverse of {@link ENTER_FULLSCREEN}, in reverse order. */
export const EXIT_FULLSCREEN = "\u001B[?1006l\u001B[?1002l\u001B[?1000l\u001B[?1049l";

/** Lines moved per mouse-wheel tick. */
export const WHEEL_SCROLL_LINES = 3;

export type SgrMouseEvent =
	| { kind: "wheel"; direction: "up" | "down"; x: number; y: number }
	| { kind: "button"; button: number; x: number; y: number; release: boolean }
	/** Pointer motion with `button` held (bit 32 of the report; 3 = no button). */
	| { kind: "drag"; button: number; x: number; y: number };

// ESC is optional: some input paths hand the sequence over with the leading
// ESC already consumed (TextInput's legacy `[<` filter guards the same case).
// biome-ignore lint/suspicious/noControlCharactersInRegex: matches terminal escape sequences, which start with ESC
const SGR_MOUSE_RE = /^(?:\u001B)?\[<(\d+);(\d+);(\d+)([Mm])/;

/**
 * Parse every SGR mouse report (`ESC [ < b ; x ; y M|m`) in `input`. Returns
 * null unless the WHOLE string is mouse reports, so ordinary typing (and a
 * paste that happens to contain `[<`) never parses as mouse input.
 *
 * Wheel reports set bit 64 of the button code; the low two bits pick the
 * direction (0 up, 1 down). Motion reports (button-motion tracking, 1002)
 * set bit 32 and keep the held button in the low two bits. Modifier bits
 * (4 shift, 8 meta, 16 ctrl) are masked off so Shift+wheel still scrolls.
 */
export function parseSgrMouse(input: string): SgrMouseEvent[] | null {
	if (input.length === 0) return null;
	const events: SgrMouseEvent[] = [];
	let rest = input;
	while (rest.length > 0) {
		const match = SGR_MOUSE_RE.exec(rest);
		if (!match) return null;
		const code = Number(match[1]);
		const x = Number(match[2]);
		const y = Number(match[3]);
		const base = code & ~(4 | 8 | 16);
		if ((base & 64) !== 0 && (base & 3) <= 1) {
			events.push({ kind: "wheel", direction: (base & 3) === 0 ? "up" : "down", x, y });
		} else if ((base & 32) !== 0 && (base & 64) === 0) {
			events.push({ kind: "drag", button: base & 3, x, y });
		} else {
			events.push({ kind: "button", button: base, x, y, release: match[4] === "m" });
		}
		rest = rest.slice(match[0].length);
	}
	return events;
}

/** Net wheel movement in lines (negative = toward the top) for a parsed batch. */
export function wheelScrollDelta(events: readonly SgrMouseEvent[]): number {
	let delta = 0;
	for (const event of events) {
		if (event.kind !== "wheel") continue;
		delta += event.direction === "up" ? -WHEEL_SCROLL_LINES : WHEEL_SCROLL_LINES;
	}
	return delta;
}

/** The subset of Ink's `Key` the scroll keybinds read. */
export interface ScrollKeyLike {
	upArrow?: boolean;
	downArrow?: boolean;
	pageUp?: boolean;
	pageDown?: boolean;
	home?: boolean;
	end?: boolean;
	shift?: boolean;
	ctrl?: boolean;
	meta?: boolean;
}

export type ScrollAction =
	| { kind: "line"; delta: number }
	| { kind: "page"; direction: -1 | 1 }
	| { kind: "top" }
	| { kind: "bottom" };

/**
 * Map a keypress to a viewport scroll, or null when the key belongs to the
 * input. Only chords TextInput never uses for editing are claimed:
 * PgUp/PgDn, Shift/Ctrl+↑/↓ (plain ↑/↓ stay history recall), Home/End,
 * Ctrl+G (jump to bottom — works on macOS without End or Option-as-Meta),
 * and Alt+g / Alt+Shift+G (less/vim top/bottom).
 */
export function classifyScrollKey(input: string, key: ScrollKeyLike): ScrollAction | null {
	if (key.pageUp) return { kind: "page", direction: -1 };
	if (key.pageDown) return { kind: "page", direction: 1 };
	if (key.home) return { kind: "top" };
	if (key.end) return { kind: "bottom" };
	if (key.ctrl && !key.meta && (input === "g" || input === "G")) return { kind: "bottom" };
	if ((key.shift || key.ctrl) && key.upArrow) return { kind: "line", delta: -1 };
	if ((key.shift || key.ctrl) && key.downArrow) return { kind: "line", delta: 1 };
	if (key.meta && (input === "g" || input === "G")) {
		return input === "G" || key.shift ? { kind: "bottom" } : { kind: "top" };
	}
	return null;
}

/** Ctrl+F opens in-transcript search (#397). */
export function isSearchKey(input: string, key: ScrollKeyLike): boolean {
	return Boolean(key.ctrl) && !key.meta && input === "f";
}

/** Alt+y copies the last assistant message (#395). */
export function isYankKey(input: string, key: ScrollKeyLike): boolean {
	return Boolean(key.meta) && !key.ctrl && input === "y";
}

/**
 * Whether fullscreen owns this keypress — TextInput's `shouldIgnoreInput`
 * predicate in fullscreen mode, so a wheel tick or scroll chord never edits
 * the draft. Non-wheel mouse reports (clicks, drags) are claimed too: with
 * tracking on they would otherwise leak into the input as text. Ctrl+F
 * (search) and Alt+y (yank) belong to the viewport as well.
 */
export function isFullscreenReservedInput(input: string, key: ScrollKeyLike): boolean {
	return (
		parseSgrMouse(input) !== null ||
		classifyScrollKey(input, key) !== null ||
		isSearchKey(input, key) ||
		isYankKey(input, key)
	);
}

export interface FullscreenTerminalController {
	/** Write {@link ENTER_FULLSCREEN} once. Repeated calls are no-ops. */
	enter(): void;
	/** Write {@link EXIT_FULLSCREEN} if entered. Idempotent, so every exit path may call it. */
	restore(): void;
	readonly active: boolean;
}

/** Idempotent enter/restore pair over an injected writer. */
export function createFullscreenTerminalController(
	write: (data: string) => void,
): FullscreenTerminalController {
	let active = false;
	return {
		enter() {
			if (active) return;
			active = true;
			write(ENTER_FULLSCREEN);
		},
		restore() {
			if (!active) return;
			active = false;
			try {
				write(EXIT_FULLSCREEN);
			} catch {
				// Stream already closed during shutdown — nothing left to restore.
			}
		},
		get active() {
			return active;
		},
	};
}

const SUMMARY_PREVIEW_CHARS = 160;

function firstLine(text: string): string {
	const line = text
		.split("\n")
		.map((l) => l.trim())
		.find((l) => l.length > 0);
	if (!line) return "";
	return line.length > SUMMARY_PREVIEW_CHARS
		? `${line.slice(0, SUMMARY_PREVIEW_CHARS - 1)}…`
		: line;
}

/**
 * The few lines printed to the primary screen after fullscreen exits. The
 * alternate screen takes the transcript with it, so this is all that lands in
 * scrollback: counts, the last exchange, and how to get back.
 */
export function formatFullscreenExitSummary(
	threadId: string,
	messages: readonly Message[],
): string {
	let user = 0;
	let assistant = 0;
	let tools = 0;
	let lastUser: Message | undefined;
	let lastAssistant: Message | undefined;
	for (const m of messages) {
		if (m.role === "user") {
			user++;
			lastUser = m;
		} else if (m.role === "assistant") {
			assistant++;
			lastAssistant = m;
		} else if (m.role === "tool_call") {
			tools++;
		}
	}
	const lines = [
		`boundless · thread ${threadId} · ${user} user · ${assistant} agent · ${tools} tool calls`,
	];
	const userLine = lastUser ? firstLine(extractFullText(lastUser)) : "";
	const agentLine = lastAssistant ? firstLine(extractFullText(lastAssistant)) : "";
	if (userLine) lines.push(`  last you:   ${userLine}`);
	if (agentLine) lines.push(`  last agent: ${agentLine}`);
	lines.push(`  resume: boundless --attach ${threadId} --fullscreen`);
	return `${lines.join("\n")}\n`;
}

// Latest exit summary, refreshed by the fullscreen App as messages change and
// drained by boundless.tsx once Ink has unmounted and the primary screen is back.
let pendingExitSummary: string | null = null;

export function setFullscreenExitSummary(summary: string | null): void {
	pendingExitSummary = summary;
}

export function takeFullscreenExitSummary(): string | null {
	const summary = pendingExitSummary;
	pendingExitSummary = null;
	return summary;
}

/** Apply a keybind scroll to the viewport. */
export function applyScrollAction(
	state: ViewportState,
	action: ScrollAction,
	lines: readonly TranscriptLine[],
	height: number,
): ViewportState {
	switch (action.kind) {
		case "line":
			return scrollViewport(state, lines, height, action.delta);
		case "page":
			return scrollViewport(state, lines, height, action.direction * pageSize(height));
		case "top":
			return viewportAtTop(lines, height, 0);
		case "bottom":
			return PINNED_VIEWPORT;
	}
}

// Global SGR report matcher for stream splitting (no anchors, ESC required —
// a raw stdin chunk always carries it).
// biome-ignore lint/suspicious/noControlCharactersInRegex: matches terminal escape sequences, which start with ESC
const SGR_MOUSE_GLOBAL_RE = /\u001B\[<\d+;\d+;\d+[Mm]/g;
// A trailing fragment that can only be the start of a mouse report. A bare
// trailing ESC is NOT carried: it may be a real Escape keypress.
// biome-ignore lint/suspicious/noControlCharactersInRegex: matches terminal escape sequences, which start with ESC
const SGR_MOUSE_PARTIAL_RE = /\u001B\[<[\d;]*$/;

export interface SgrMouseSplit {
	/** Mouse reports found in the chunk, in order. */
	events: SgrMouseEvent[];
	/** Everything else, byte-for-byte, for the normal input path. */
	rest: string;
	/** Incomplete trailing report to prepend to the next chunk. */
	carry: string;
}

/**
 * Pull SGR mouse reports out of a raw stdin chunk. Ink 8 drops complete CSI
 * sequences that map to no key before `useInput` ever sees them, so wheel
 * reports have to be peeled off upstream of Ink (see fullscreen-stdin.ts).
 */
export function splitSgrMouseReports(chunk: string, carry = ""): SgrMouseSplit {
	let text = carry + chunk;
	let nextCarry = "";
	const partial = SGR_MOUSE_PARTIAL_RE.exec(text);
	if (partial) {
		nextCarry = partial[0];
		text = text.slice(0, partial.index);
	}
	const events: SgrMouseEvent[] = [];
	const rest = text.replace(SGR_MOUSE_GLOBAL_RE, (report) => {
		events.push(...(parseSgrMouse(report) ?? []));
		return "";
	});
	return { events, rest, carry: nextCarry };
}

type MouseListener = (events: readonly SgrMouseEvent[]) => void;
const mouseListeners = new Set<MouseListener>();

/** Subscribe to mouse reports peeled off stdin. Returns the unsubscribe. */
export function onFullscreenMouse(listener: MouseListener): () => void {
	mouseListeners.add(listener);
	return () => {
		mouseListeners.delete(listener);
	};
}

export function emitFullscreenMouse(events: readonly SgrMouseEvent[]): void {
	if (events.length === 0) return;
	for (const listener of mouseListeners) listener(events);
}
