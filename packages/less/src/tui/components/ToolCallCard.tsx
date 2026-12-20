import { getHighlighterSync } from "@bound/shared";
import { shellLangForTool } from "@bound/shared/shell-output";
import { Box, Text } from "ink";
import type React from "react";
import { tokens } from "../theme";
import { useSpinnerFrame } from "../util/frame-clock";
import { cellWidth, fitCells, paint, tokensToAnsi } from "../util/fullscreen-layout";
import { stripTerminalControlSequences } from "../util/terminal-control";
import { classifyTool, displayToolName } from "../util/tool-names";
import { toolNameStyle } from "../util/tool-target";
import { expandTabs, wrapLineAtWidth } from "../util/wrap";
import { Collapsible } from "./Collapsible";
import { highlightCodeLines } from "./HighlightedCode";
import { spinnerGlyph } from "./Spinner";

/**
 * Cap live stdout to avoid the dynamic area exceeding terminal height.
 * Counts VISUAL rows (after hard-wrap), not `\n`-split logical lines —
 * a single 100KB line wraps to ~hundreds of physical rows in a normal
 * terminal, blowing past terminal height under the legacy
 * `split("\n").length` check (#74).
 */
const MAX_STDOUT_ROWS = 15;

/**
 * Fixed-chrome rows in the dynamic (live) region that are NOT a tool card:
 * the rounded input frame (top border + content + bottom border = 3), the
 * status bar (1), and the action bar (1).
 */
const DYNAMIC_CHROME_ROWS = 5;

/**
 * Per-card overhead beyond the streamed stdout body, charged once per
 * in-flight tool: the spinner line, the Collapsible "Output" header, the
 * "showing last N lines" truncation note, and the card's marginBottom.
 */
const PER_CARD_CHROME_ROWS = 4;

/** One-row cushion for rounding and the occasional banner / ctrl-C hint. */
const SAFETY_ROWS = 1;

/**
 * Per-card stdout row budget that keeps the WHOLE dynamic region within the
 * terminal viewport.
 *
 * This is the load-bearing fix for the "pending indicator pushed up into
 * history" bug. When the live region's rendered height reaches `stdout.rows`,
 * Ink takes its `outputHeight >= rows` branch (ink/build/ink.js): it writes
 * `clearTerminal + fullStaticOutput + output` directly to stdout and BYPASSES
 * logUpdate, so logUpdate's internal `previousLineCount` goes stale. On the
 * next sub-viewport render logUpdate erases that stale (smaller) count instead
 * of the tall frame actually on screen — stranding the bottom rows, including
 * the in-flight `⠇ 6s bash` spinner card, permanently in scrollback.
 *
 * The static `MAX_STDOUT_ROWS = 15` cap (#74) only bounds a single tool's
 * output; it ignores fixed chrome and parallel in-flight tools, so a short
 * terminal or two streaming tools still overflow. Distributing the remaining
 * rows across the live in-flight tools keeps the live region under the
 * viewport so Ink never takes the stranding branch.
 *
 * Pure function of (terminal rows, in-flight count) so it stays unit-testable.
 */
export function computeStdoutRowBudget(termRows: number, numInFlight: number): number {
	// No cards in flight: nothing to distribute; report the legacy hard cap.
	if (numInFlight <= 0) return MAX_STDOUT_ROWS;
	const remaining =
		termRows - DYNAMIC_CHROME_ROWS - SAFETY_ROWS - numInFlight * PER_CARD_CHROME_ROWS;
	if (remaining <= 0) return 0;
	const perCard = Math.floor(remaining / numInFlight);
	return Math.max(0, Math.min(MAX_STDOUT_ROWS, perCard));
}

export interface ToolCallCardProps {
	toolName: string;
	startTime: number;
	stdout?: string;
	/**
	 * One-line summary of the call's arguments (`~/x.ts`, `bun test …`),
	 * produced by `summarizeToolArgs` upstream. With parallel call rows
	 * suppressed in the committed transcript, this is the only surface that
	 * says WHAT a running invocation is working on — without it, three
	 * parallel reads render as three identical anonymous spinners.
	 */
	argsSummary?: string;
	/**
	 * Live terminal column count from `useTerminalSize()` in the parent view.
	 * Used to wrap long single-line stdout (e.g., a JSON dump from `cat`)
	 * into deterministic visual rows so the truncation cap counts physical
	 * rows. Without this, one huge line counts as 1 logical line, escapes
	 * the cap, and lets the terminal's own soft-wrap blow out vertical space.
	 */
	terminalColumns: number;
	/**
	 * Maximum visual rows of streamed stdout this card may render. Defaults to
	 * the legacy hard cap; ChatView passes a tighter, parallelism-aware budget
	 * from `computeStdoutRowBudget` so the aggregate live region stays under the
	 * terminal viewport. A value <= 0 suppresses the stdout block entirely (the
	 * spinner line alone) — which keeps the card from stranding in scrollback on
	 * short terminals. See `computeStdoutRowBudget`.
	 */
	maxStdoutRows?: number;
	/** Optional spinner frame index for stateless fullscreen snapshots. */
	spinnerFrame?: number;
}

/**
 * Stdout tail → the card's display text: sanitized, tab-expanded, hard-wrapped
 * at `terminalColumns - 4`, and cut to the last `rowCap` visual rows (with a
 * truncation note). `undefined` when there is nothing to show.
 *
 * Works backwards from the end of the output and stops once it has one row
 * more than the cap, so a long tail costs O(rows shown), not O(output), per
 * repaint (#535). Sanitizing happens BEFORE wrapping — streamed stdout is the
 * one path that reaches the live region raw (committed results are stripped in
 * MessageBlock). Two distinct hazards, one observed derailment (2026-07-17
 * screenshot: a ghost spinner row stranded per 80ms tick):
 * - Raw \r / ANSI escapes: a carriage return inside the frame moves the
 *   cursor outside Ink's knowledge, so log-update under-erases and strands the
 *   frame's top rows in scrollback every repaint. strip…Sequences also
 *   normalizes \r→\n and drops color/cursor escapes (which char-count wrapping
 *   would otherwise slice mid-sequence, leaking a live half-escape).
 * - Tabs: wrapLineAtWidth counts \t as one char but the terminal renders up to
 *   8 columns — same gauge mismatch as 4b7d394e — so physical rows exceed
 *   counted rows and the row budget silently overflows the viewport.
 */
export function formatToolCardStdout(
	stdout: string | undefined,
	terminalColumns: number,
	maxStdoutRows: number = MAX_STDOUT_ROWS,
): string | undefined {
	const rowCap = Math.max(0, Math.min(MAX_STDOUT_ROWS, maxStdoutRows));
	if (!stdout || rowCap <= 0) return undefined;
	// Wrap budget: leave a couple cols for the Collapsible header/border and any
	// ancestor padding so visual rows don't trigger the terminal's own soft-wrap.
	const wrapColumn = Math.max(1, terminalColumns - 4);
	const logical = stripTerminalControlSequences(stdout).split("\n");
	const rows: string[] = [];
	for (let i = logical.length - 1; i >= 0 && rows.length <= rowCap; i--) {
		rows.unshift(...wrapLineAtWidth(expandTabs(logical[i]), wrapColumn));
	}
	if (rows.length > rowCap) {
		return `${rows.slice(-rowCap).join("\n")}\n... (showing last ${rowCap} lines)`;
	}
	return rows.join("\n");
}

/** The card's collapsible stdout block — frame-independent, so cacheable per output. */
export function ToolCallStdoutBody({ display }: { display: string }): React.ReactElement {
	return (
		<Collapsible header="Output" defaultOpen={true}>
			<Text>{display}</Text>
		</Collapsible>
	);
}

/**
 * The args summary flattened to ONE physical row. The spinner card's job is
 * identity ("which invocation is this"), not content — the committed ⏵ row
 * carries the full args. This is load-bearing, not cosmetic:
 * wrap="truncate-end" caps WIDTH but embedded newlines still produce physical
 * rows, and computeStdoutRowBudget reserves chrome assuming the spinner line is
 * ONE row. A multi-line summary (heredoc commit → ~30 lines) blows that
 * arithmetic, the dynamic region outgrows what Ink can repaint, and every
 * spinner tick strands a ghost copy of the card in scrollback (observed
 * 2026-07-17). Width is hard-truncated at a column budget too: with an
 * unconstrained flex row Ink measures the text at full width (one row) while
 * the terminal's autowrap folds it onto a second (observed 2026-07-18) — the
 * counted row and the physical row MUST agree.
 */
function toolCardArgsLine(
	toolName: string,
	argsSummary: string | undefined,
	terminalColumns: number,
): string | undefined {
	if (!argsSummary) return undefined;
	const firstLine = stripTerminalControlSequences(expandTabs(argsSummary.split("\n", 1)[0] ?? ""));
	const argsFirstLine = argsSummary.includes("\n") ? `${firstLine} …` : firstLine;
	const headerPrefixWidth =
		2 + // spinner glyph + space
		6 + // elapsed up to "9999s "
		displayToolName(toolName).length +
		1; // JSX leading space before the args
	const argsBudget = Math.max(8, terminalColumns - headerPrefixWidth);
	return argsFirstLine.length > argsBudget
		? `${argsFirstLine.slice(0, Math.max(1, argsBudget - 1))}…`
		: argsFirstLine;
}

/**
 * Highlighted args as one ANSI row, memoized: the args of a live call don't
 * change per frame, so the shiki pass runs once per (lang, text) (#535, #626).
 * Shell commands and `query` SQL get syntax colors like their committed
 * headers (#463, #534); every other summary stays muted chrome (#572).
 * Highlighted rows are only cached once shiki is warm: a cold call returns
 * uncolored tokens (#668), and caching them would keep that command text
 * uncolored for the life of the process.
 */
const argsAnsiCache = new Map<string, string>();
export function liveArgsAnsi(toolName: string, text: string): string {
	const kind = classifyTool(toolName);
	const lang = kind === "shell" ? shellLangForTool(toolName) : kind === "query" ? "sql" : null;
	const cacheKey = `${lang ?? ""}\u0000${text}`;
	let out = argsAnsiCache.get(cacheKey);
	if (out === undefined) {
		const row = lang ? (highlightCodeLines(text, lang)[0] ?? []) : [];
		out = row.length > 0 ? tokensToAnsi(row) : paint(text, { dim: true });
		if (lang && getHighlighterSync() === null) return out;
		if (argsAnsiCache.size >= 256) argsAnsiCache.clear();
		argsAnsiCache.set(cacheKey, out);
	}
	return out;
}

/**
 * The live header's chrome: a colored status glyph, the dim elapsed counter,
 * then the tool name in its host-locality style (`toolNameStyle`) — the same
 * name style the committed `✓ name` row uses, so the card doesn't change
 * color when it settles. Call state lives in the glyph, never the name.
 */
export function formatLiveHeaderChrome(
	frame: number,
	elapsedSeconds: number,
	label: string,
	local = true,
	state?: string,
): string {
	const glyph = paint(spinnerGlyph(frame), { color: tokens.toolRequestMarker, bold: true });
	const name = paint(label, toolNameStyle(local));
	const tail = state ? ` ${paint(state, { dim: true })}` : "";
	return `${glyph} ${paint(`${elapsedSeconds}s`, { dim: true })} ${name}${tail}`;
}

/**
 * The card's spinner header as one ANSI row for fullscreen snapshots: the
 * glyph and elapsed second change every frame, so this row is formatted
 * directly instead of re-entering Ink's renderToString per tick (#535).
 * The row is ALWAYS one physical row of at most `terminalColumns` cells —
 * computeStdoutRowBudget charges exactly one header row per card.
 */
export function formatToolCardHeader(options: {
	toolName: string;
	startTime: number;
	argsSummary?: string;
	terminalColumns: number;
	frame: number;
	now?: number;
	/**
	 * Whether the call runs on this client's host. In-flight cards are this
	 * client's own handler invocations, so they are local unless told otherwise.
	 */
	local?: boolean;
}): string {
	const elapsed = Math.max(0, Math.floor(((options.now ?? Date.now()) - options.startTime) / 1000));
	const label = stripTerminalControlSequences(displayToolName(options.toolName));
	const headPlain = `${spinnerGlyph(options.frame)} ${elapsed}s ${label}`;
	const columns = Math.max(1, options.terminalColumns);
	if (cellWidth(headPlain) > columns) return fitCells(headPlain, columns).trimEnd();
	const head = formatLiveHeaderChrome(options.frame, elapsed, label, options.local ?? true);
	const args = toolCardArgsLine(options.toolName, options.argsSummary, options.terminalColumns);
	if (!args) return head;
	// The truncate-end the Ink row applies when the header overflows the width.
	const room = columns - cellWidth(headPlain) - 1;
	if (room <= 0) return head;
	const shown =
		cellWidth(args) > room ? `${fitCells(args, Math.max(0, room - 1)).trimEnd()}…` : args;
	return `${head} ${liveArgsAnsi(options.toolName, shown)}`;
}

/**
 * Renders an in-flight tool call with spinner and optional stdout streaming.
 * - Spinner with display name and elapsed time
 * - If `stdout` provided: Collapsible with live stdout content, auto-expanded.
 *   Stdout is hard-wrapped at the terminal width and truncated to the last
 *   MAX_STDOUT_ROWS visual rows.
 */
export function ToolCallCard({
	toolName,
	startTime,
	stdout,
	argsSummary,
	terminalColumns,
	maxStdoutRows = MAX_STDOUT_ROWS,
	spinnerFrame,
}: ToolCallCardProps): React.ReactElement {
	// A cap of 0 means the dynamic region has no room for streamed output, so we
	// render the spinner line alone — see computeStdoutRowBudget for why that
	// prevents the card from stranding in scrollback.
	const stdoutDisplay = formatToolCardStdout(stdout, terminalColumns, maxStdoutRows);
	const clockFrame = useSpinnerFrame(spinnerFrame === undefined);
	const header = formatToolCardHeader({
		toolName,
		startTime,
		argsSummary,
		terminalColumns,
		frame: spinnerFrame ?? clockFrame,
	});

	return (
		<Box flexDirection="column">
			<Text wrap="truncate-end">{header}</Text>
			{stdoutDisplay !== undefined && <ToolCallStdoutBody display={stdoutDisplay} />}
		</Box>
	);
}
