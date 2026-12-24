/**
 * Condensed reasoning cards (#653). Streamed and persisted thinking renders as
 * a `∴ thinking` card that shows a bounded tail; the full text opens in the
 * floating inspector pane. Display only: stored thinking blocks are never
 * rewritten.
 */
import { parseMessageContent } from "./message-text";
import { stripTerminalControlSequences } from "./terminal-control";

/** Body rows a thinking card shows, live and committed alike. */
export const THINKING_TAIL_ROWS = 4;

/** Rows a thinking card occupies: header plus at most {@link THINKING_TAIL_ROWS}. */
export function thinkingCardRows(view: ThinkingCardView): number {
	return 1 + view.rows;
}

/** Display text of one stored thinking block, or "" for encrypted/redacted ones. */
function thinkingBlockText(block: { type?: string; thinking?: unknown; text?: unknown }): string {
	if (block.type !== "thinking" && block.type !== "reasoning") return "";
	const raw =
		typeof block.thinking === "string"
			? block.thinking
			: typeof block.text === "string"
				? block.text
				: "";
	return stripTerminalControlSequences(raw).trim();
}

/** One segment of a persisted row in block order: a thinking run or a non-thinking block. */
export type ThinkingSegment<T> = { kind: "thinking"; text: string } | { kind: "block"; block: T };

/**
 * Split block content into contiguous thinking runs and the other blocks, in
 * order. Adjacent visible thinking blocks merge into one run; empty thinking
 * (provider replay state such as encrypted reasoning) produces no run and does
 * not break an adjacent run.
 */
export function segmentThinking<T extends { type?: string }>(blocks: T[]): ThinkingSegment<T>[] {
	const out: ThinkingSegment<T>[] = [];
	for (const block of blocks) {
		if (block.type === "thinking" || block.type === "reasoning") {
			const text = thinkingBlockText(block as { type?: string });
			if (text.length === 0) continue;
			const last = out[out.length - 1];
			if (last?.kind === "thinking") last.text = `${last.text}\n${text}`;
			else out.push({ kind: "thinking", text });
			continue;
		}
		out.push({ kind: "block", block });
	}
	return out;
}

/** Every visible thinking run of a persisted message's content, in block order. */
export function thinkingRuns(content: string): string[] {
	const blocks = parseMessageContent<{ type?: string }>(content);
	if (typeof blocks === "string") return [];
	return segmentThinking(blocks).flatMap((s) => (s.kind === "thinking" ? [s.text] : []));
}

export interface ThinkingCardView {
	/** The kept tail, already clamped to the row budget. */
	tail: string;
	/** Source lines of the whole reasoning text. */
	totalLines: number;
	/** Source lines dropped above the tail. */
	hiddenLines: number;
	/** Visual rows the tail occupies at the card width. */
	rows: number;
}

/**
 * The card's tail at `width` columns: the last source lines that fit in
 * `maxRows` visual rows. A single over-long line keeps its trailing rows.
 * Live and committed cards share this math so the handoff keeps its height.
 */
export function thinkingCardView(
	text: string,
	width: number,
	maxRows = THINKING_TAIL_ROWS,
): ThinkingCardView {
	const lines = text.split("\n");
	const cols = Math.max(1, width);
	const budget = Math.max(1, maxRows);
	const rowsOf = (line: string) => Math.max(1, Math.ceil([...line].length / cols));
	let rows = 0;
	let start = lines.length;
	while (start > 0) {
		const next = rowsOf(lines[start - 1]);
		if (rows + next > budget) break;
		rows += next;
		start--;
	}
	if (start === lines.length) {
		// The last line alone overflows the budget: keep its trailing rows.
		const chars = [...lines[lines.length - 1]];
		const keep = chars.slice(Math.max(0, chars.length - budget * cols)).join("");
		return {
			tail: keep,
			totalLines: lines.length,
			hiddenLines: lines.length - 1,
			rows: Math.min(budget, rowsOf(keep)),
		};
	}
	return {
		tail: lines.slice(start).join("\n"),
		totalLines: lines.length,
		hiddenLines: start,
		rows,
	};
}

/** Whether a committed card has more than it shows (the pane is worth opening). */
export function thinkingIsClipped(view: ThinkingCardView, text: string): boolean {
	return view.hiddenLines > 0 || view.tail.length < text.length;
}

/** `∴ thinking · N lines`, plus ` · inspect` when the pane has more to show. */
export function formatThinkingHeader(totalLines: number, inspectable: boolean): string {
	const count = `${totalLines} line${totalLines === 1 ? "" : "s"}`;
	return `∴ thinking · ${count}${inspectable ? " · inspect" : ""}`;
}
