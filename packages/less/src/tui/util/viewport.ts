/**
 * App-owned scrollable viewport for fullscreen mode (#322).
 *
 * The transcript is flattened into pre-wrapped display lines, each tagged with
 * the key of the transcript item it came from. Scroll position is stored as
 * an ANCHOR (item key + line offset inside that item) instead of an absolute
 * line index, so it survives anything that changes line counts above or
 * around it: new messages appending, a live Yard card growing in place, or a
 * terminal resize re-wrapping every item. The absolute top line is derived
 * from the anchor on every render.
 *
 * `pinned` means "follow the bottom": new output scrolls into view. Scrolling
 * up detaches; scrolling back to the last page re-pins.
 */

export interface TranscriptLine {
	/** Key of the transcript item this line belongs to. */
	itemKey: string;
	/** Display text, already wrapped to the viewport width (may carry SGR styling). */
	text: string;
	/**
	 * Inline images whose top-left cell sits on this line (#400). Fullscreen
	 * places them out of band (see fullscreen-images.ts); the text only holds
	 * the reserved blank rows and the caption.
	 */
	images?: readonly TranscriptLineImage[];
	/**
	 * Formatter for an animated row (a live card's spinner header, #761). The
	 * viewport row subscribes to the spinner clock and repaints itself from
	 * this; `text` holds the frame-0 row for search, selection, and copy.
	 */
	live?: (frame: number) => string;
}

export interface TranscriptLineImage {
	/** Preview-cache key (the `pv:` hash stamped into the image block). */
	hash: string;
	/** Visible cell (0-based) of the image's left edge on its first line. */
	col: number;
}

interface ViewportAnchor {
	itemKey: string;
	/** Line offset inside the item when the anchor was taken. */
	offset: number;
	/** The item's line count at that time — scales `offset` after a re-wrap. */
	itemLines: number;
	/** Absolute top line at that time — fallback when the item is gone. */
	top: number;
}

export type ViewportState = { pinned: true } | { pinned: false; anchor: ViewportAnchor };

export const PINNED_VIEWPORT: ViewportState = { pinned: true };

interface ItemSpan {
	start: number;
	count: number;
}

const spanCache = new WeakMap<readonly TranscriptLine[], Map<string, ItemSpan>>();

/** First line index and line count per item, memoized per lines array. */
function itemSpans(lines: readonly TranscriptLine[]): Map<string, ItemSpan> {
	const cached = spanCache.get(lines);
	if (cached) return cached;
	const spans = new Map<string, ItemSpan>();
	lines.forEach((line, index) => {
		const span = spans.get(line.itemKey);
		if (span) span.count++;
		else spans.set(line.itemKey, { start: index, count: 1 });
	});
	spanCache.set(lines, spans);
	return spans;
}

export function maxScrollTop(totalLines: number, height: number): number {
	return Math.max(0, totalLines - Math.max(1, height));
}

function clamp(value: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, value));
}

/** Absolute top line for `state` over the current lines. */
export function resolveViewportTop(
	state: ViewportState,
	lines: readonly TranscriptLine[],
	height: number,
): number {
	const max = maxScrollTop(lines.length, height);
	if (state.pinned) return max;
	const { anchor } = state;
	const span = itemSpans(lines).get(anchor.itemKey);
	if (!span) return clamp(anchor.top, 0, max);
	const scaled =
		anchor.itemLines > 0 && span.count !== anchor.itemLines
			? Math.round((anchor.offset * span.count) / anchor.itemLines)
			: anchor.offset;
	return clamp(span.start + clamp(scaled, 0, span.count - 1), 0, max);
}

/** Anchor for an absolute top line. */
function anchorAt(lines: readonly TranscriptLine[], top: number): ViewportAnchor {
	const line = lines[top];
	if (!line) return { itemKey: "", offset: 0, itemLines: 0, top };
	const span = itemSpans(lines).get(line.itemKey) ?? { start: top, count: 1 };
	return { itemKey: line.itemKey, offset: top - span.start, itemLines: span.count, top };
}

/** State showing `top` — pinned when `top` reaches the last page. */
export function viewportAtTop(
	lines: readonly TranscriptLine[],
	height: number,
	top: number,
): ViewportState {
	const max = maxScrollTop(lines.length, height);
	const next = clamp(top, 0, max);
	if (next >= max) return PINNED_VIEWPORT;
	return { pinned: false, anchor: anchorAt(lines, next) };
}

/** Scroll by `delta` lines (negative = toward the top). */
export function scrollViewport(
	state: ViewportState,
	lines: readonly TranscriptLine[],
	height: number,
	delta: number,
): ViewportState {
	if (delta === 0) return state;
	return viewportAtTop(lines, height, resolveViewportTop(state, lines, height) + delta);
}

/** Page size: one line of overlap so the reader keeps their place. */
export function pageSize(height: number): number {
	return Math.max(1, height - 1);
}

export interface ViewportWindow {
	top: number;
	visible: readonly TranscriptLine[];
	/** Lines below the window — non-zero only while detached. */
	linesBelow: number;
	pinned: boolean;
}

export function viewportWindow(
	state: ViewportState,
	lines: readonly TranscriptLine[],
	height: number,
): ViewportWindow {
	const rows = Math.max(1, height);
	const top = resolveViewportTop(state, lines, rows);
	const visible = lines.slice(top, top + rows);
	const linesBelow = Math.max(0, lines.length - (top + visible.length));
	return { top, visible, linesBelow, pinned: linesBelow === 0 };
}
