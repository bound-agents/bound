import wrapAnsi from "wrap-ansi";
import { expandTabs } from "./wrap";

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/**
 * A run of text carrying a single visual style. Mirrors the inline styles
 * the Markdown renderer can emit (bold/italic/underline/strikethrough/dim
 * and a foreground color). A paragraph of parsed inline nodes flattens into
 * a sequence of these.
 */
export interface StyledRun {
	text: string;
	bold?: boolean;
	italic?: boolean;
	underline?: boolean;
	strikethrough?: boolean;
	dim?: boolean;
	color?: string;
	/**
	 * Target URL for a Markdown link. When set, the renderer wraps `text` in an
	 * OSC 8 hyperlink escape at draw time — NOT here. The escape bytes are
	 * deliberately kept out of `text` so the char-offset wrapping below measures
	 * only the visible label; a wrap boundary inside the escape sequence would
	 * otherwise split it and corrupt the link. When a link label wraps across
	 * lines, `sliceRuns` carries this href onto each slice, so each visual line
	 * emits its own (same-URL) hyperlink — which terminals coalesce.
	 */
	hyperlink?: string;
}

/**
 * Wrap a sequence of styled runs to `width` columns, returning an array of
 * visual lines (each a list of styled runs). Leading whitespace on every
 * continuation line (index ≥ 1) is elided per issue #130; the first line's
 * leading whitespace is preserved so intentional indentation survives.
 *
 * Break positions are computed by `wrap-ansi` over the concatenated PLAIN
 * text. ANSI styling is zero-width, so the break points of the plain text are
 * identical to those of the styled text — which lets us avoid emitting raw
 * SGR codes (and the chalk color-level detection that comes with them) and
 * instead re-apply styling by slicing the original runs at the wrap
 * boundaries. Ink then styles each sub-run natively via `<Text>`.
 *
 * The input is one logical line without ANSI escapes. Expand tabs before
 * measuring, and translate the wrapper's NFC offsets back to original text
 * offsets so canonical composition does not eat characters or shift styles.
 */
export function wrapStyledRuns(runs: StyledRun[], width: number): StyledRun[][] {
	const original = runs.map((run) => run.text).join("");
	if (original.length === 0) return [[]];
	if (width <= 0) return [runs];

	const expanded = original.includes("\t")
		? runs.map((run) => ({ ...run, text: expandTabs(run.text) }))
		: runs;
	const plain = expanded === runs ? original : expanded.map((run) => run.text).join("");
	const normalized = plain.normalize();
	const lineStrings = wrapAnsi(normalized, width, { hard: true, trim: false }).split("\n");
	let originalOffsets: Map<number, number> | undefined;
	if (plain !== normalized) {
		originalOffsets = new Map([[0, 0]]);
		let offset = 0;
		let originalOffset = 0;
		// wrap-ansi splits on ASCII spaces before segmenting graphemes; a
		// space followed by a combining mark can therefore be a wrap boundary.
		for (const word of plain.split(" ")) {
			for (const { segment } of graphemes.segment(word)) {
				offset += segment.normalize().length;
				originalOffset += segment.length;
				originalOffsets.set(offset, originalOffset);
			}
			if (originalOffset < plain.length) originalOffsets.set(++offset, ++originalOffset);
		}
	}

	const out: StyledRun[][] = [];
	let cursor = 0;
	for (let li = 0; li < lineStrings.length; li++) {
		let start = originalOffsets?.get(cursor) ?? cursor;
		cursor += lineStrings[li].length;
		const end = originalOffsets?.get(cursor) ?? cursor;
		// Elide leading whitespace on continuation lines (issue #130). The
		// first line keeps any leading whitespace (intentional indentation).
		if (li > 0) {
			while (start < end && (plain[start] === " " || plain[start] === "\t")) {
				start++;
			}
		}
		out.push(sliceRuns(expanded, start, end));
	}
	return out;
}

/**
 * Slice the run sequence to the half-open character range [start, end) in the
 * concatenated plain text, preserving each run's style on the overlapping
 * portion. Empty slices are dropped so a line carries only runs with content.
 */
function sliceRuns(runs: StyledRun[], start: number, end: number): StyledRun[] {
	const out: StyledRun[] = [];
	let pos = 0;
	for (const run of runs) {
		const runStart = pos;
		const runEnd = pos + run.text.length;
		pos = runEnd;
		// Intersect [runStart, runEnd) with [start, end).
		const from = Math.max(runStart, start);
		const to = Math.min(runEnd, end);
		if (from < to) {
			out.push({ ...run, text: run.text.slice(from - runStart, to - runStart) });
		}
		if (runEnd >= end) {
			break;
		}
	}
	return out;
}
