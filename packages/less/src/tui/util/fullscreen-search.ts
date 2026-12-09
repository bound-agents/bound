/**
 * In-transcript search for fullscreen mode (#397).
 *
 * Matching runs over the viewport's wrapped display lines with escapes
 * stripped, case-insensitively. Matches are reported in terminal cells so
 * the highlight pass (`applyHighlights`) can paint them over the styled
 * line. A match never spans a wrapped row boundary: the viewport only knows
 * display rows, and a row is what the reader sees.
 */

import {
	applyHighlights,
	cellOffsets,
	type HighlightRange,
	stripAnsi,
} from "./fullscreen-selection";
import { type TranscriptLine, type ViewportState, viewportAtTop } from "./viewport";

export interface SearchMatch {
	/** Absolute transcript line index. */
	line: number;
	/** First matched cell. */
	start: number;
	/** One past the last matched cell. */
	end: number;
}

/** Lowercase per UTF-16 unit, keeping the length (and so the index map) intact. */
function foldCase(text: string): string {
	let out = "";
	for (const ch of text) {
		const lower = ch.toLowerCase();
		out += lower.length === ch.length ? lower : ch;
	}
	return out;
}

/**
 * Every non-overlapping, case-insensitive occurrence of `query`, in transcript
 * order, scanning from line `from` on (the live tail after an already-scanned
 * committed prefix, #535). Returned line indices are absolute.
 */
export function findSearchMatches(
	lines: readonly TranscriptLine[],
	query: string,
	from = 0,
): SearchMatch[] {
	const needle = foldCase(query);
	if (needle.length === 0) return [];
	const matches: SearchMatch[] = [];
	for (let index = Math.max(0, from); index < lines.length; index++) {
		const plain = stripAnsi(lines[index].text);
		const haystack = foldCase(plain);
		let at = haystack.indexOf(needle);
		if (at < 0) continue;
		const offsets = cellOffsets(plain);
		while (at >= 0) {
			matches.push({ line: index, start: offsets[at], end: offsets[at + needle.length] });
			at = haystack.indexOf(needle, at + needle.length);
		}
	}
	return matches;
}

/** Matches grouped by line, for the per-row highlight pass. */
export function groupMatchesByLine(
	matches: readonly SearchMatch[],
): Map<number, Array<{ match: SearchMatch; index: number }>> {
	const byLine = new Map<number, Array<{ match: SearchMatch; index: number }>>();
	matches.forEach((match, index) => {
		const list = byLine.get(match.line) ?? [];
		list.push({ match, index });
		byLine.set(match.line, list);
	});
	return byLine;
}

/** Next (`1`) or previous (`-1`) match index, wrapping. -1 when there are none. */
export function cycleMatch(current: number, total: number, direction: 1 | -1): number {
	if (total <= 0) return -1;
	if (current < 0) return direction === 1 ? 0 : total - 1;
	return (current + direction + total) % total;
}

/** First match on or after `line`, wrapping to the first match. -1 when empty. */
export function firstMatchAtOrAfter(matches: readonly SearchMatch[], line: number): number {
	if (matches.length === 0) return -1;
	const index = matches.findIndex((m) => m.line >= line);
	return Math.max(index, 0);
}

/**
 * Viewport that brings `match` into view a third of the way down, so the
 * lines leading into it stay visible. A match on the last page pins.
 */
export function viewportForMatch(
	lines: readonly TranscriptLine[],
	height: number,
	match: SearchMatch,
): ViewportState {
	return viewportAtTop(lines, height, match.line - Math.floor(Math.max(1, height) / 3));
}

/** Highlight ranges for one line's matches; `activeIndex` gets the distinct style. */
export function searchHighlightRanges(
	lineMatches: ReadonlyArray<{ match: SearchMatch; index: number }>,
	activeIndex: number,
): HighlightRange[] {
	return lineMatches.map(({ match, index }) => ({
		start: match.start,
		end: match.end,
		style: index === activeIndex ? "active" : "match",
	}));
}

/** Paint a line's matches onto its styled text. */
export function highlightSearchLine(
	text: string,
	lineMatches: ReadonlyArray<{ match: SearchMatch; index: number }>,
	activeIndex: number,
): string {
	return applyHighlights(text, searchHighlightRanges(lineMatches, activeIndex));
}

/** `3/12`, or `0/0` with no matches. */
export function formatMatchCount(activeIndex: number, total: number): string {
	return total === 0 ? "0/0" : `${activeIndex + 1}/${total}`;
}
