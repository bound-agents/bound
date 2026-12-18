/**
 * Flatten transcript items into pre-wrapped display lines for the fullscreen
 * viewport (#322). Each item renders once through Ink's `renderToString` at
 * the viewport width; the result — already run through the viewport's line
 * preparation (image markers lifted, graphics escapes dropped) — is cached
 * against the item's data object and a props signature, so a new message or a
 * live Yard tick re-renders and re-prepares only the item that changed. A
 * width change misses every cache entry and re-wraps the whole transcript at
 * the new width (the anchor in viewport.ts keeps the reader's place).
 *
 * The transcript is split into a committed history and a live tail (#535):
 * `createSplitTranscriptBuilder` re-flattens the committed part only when its
 * sources or the width change, so a spinner frame or a streamed delta costs
 * work proportional to the live items, not to the conversation length.
 */

import { renderToString } from "ink";
import type React from "react";
import type { TranscriptLine, TranscriptLineImage } from "./viewport";

/** An item rendered through Ink and cached per (cacheRef, signature, columns). */
export interface TranscriptLineSource {
	/** Stable item key — becomes `TranscriptLine.itemKey`. */
	key: string;
	/** Identity the cache is keyed on (the message or snapshot object). */
	cacheRef: object;
	/** Everything else that changes the rendering (activity summary, meta, running flag). */
	signature: string;
	marginTop: number;
	marginBottom: number;
	render: () => React.ReactElement;
	/**
	 * Rows formatted directly as strings, uncached, and placed above the cached
	 * render — for rows that change every frame (a spinner glyph, an elapsed
	 * counter) and are cheap to format, so a frame tick never re-enters Ink's
	 * renderToString for the item's frame-independent body (#535).
	 */
	prefix?: (columns: number) => string[];
	/**
	 * One animated header row (spinner glyph, elapsed counter) placed above the
	 * prefix and the cached render. The line carries the formatter as
	 * `TranscriptLine.live`, and the viewport row that shows it owns the
	 * spinner-clock subscription, so a tick re-renders that one leaf row instead
	 * of rebuilding the transcript or re-rendering the view (#761). The line's
	 * `text` is the row at frame 0, for search, selection, and copy.
	 *
	 * The formatter must depend only on `cacheRef`, `columns`, and `frame`: the
	 * row is cached per (cacheRef, columns) and keeps its identity across
	 * signature changes and live-tail rebuilds, so the viewport row's memo holds
	 * and only spinner ticks repaint it (#793).
	 */
	liveRow?: (frame: number, columns: number) => string;
}

export type RenderLines = (element: React.ReactElement, columns: number) => string[];

/** A rendered row after viewport preparation, before it is tagged with its item key. */
interface PreparedLine {
	text: string;
	images?: TranscriptLineImage[];
	live?: (frame: number) => string;
}

export type PrepareLine = (text: string) => PreparedLine;

const identityPrepare: PrepareLine = (text) => ({ text });

interface CacheEntry {
	signature: string;
	columns: number;
	lines: PreparedLine[];
	/** The `liveRow` header at `columns`, identity-stable across signature changes (#793). */
	head?: PreparedLine;
}

export interface TranscriptLineCache {
	get(ref: object): CacheEntry | undefined;
	set(ref: object, entry: CacheEntry): void;
}

export function createTranscriptLineCache(): TranscriptLineCache {
	return new WeakMap();
}

/** Render to wrapped lines. Trailing blank rows are dropped; an empty render yields none. */
export const renderElementLines: RenderLines = (element, columns) => {
	const output = renderToString(element, { columns: Math.max(1, columns) });
	const lines = output.split("\n");
	while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop();
	return lines;
};

function sourceLines(
	source: TranscriptLineSource,
	columns: number,
	cache: TranscriptLineCache,
	renderLines: RenderLines,
	prepare: PrepareLine,
): PreparedLine[] {
	let entry = cache.get(source.cacheRef);
	if (!entry || entry.signature !== source.signature || entry.columns !== columns) {
		const prior = entry;
		entry = {
			signature: source.signature,
			columns,
			lines: renderLines(source.render(), columns).map(prepare),
		};
		if (prior?.head && prior.columns === columns) entry.head = prior.head;
		cache.set(source.cacheRef, entry);
	}
	if (!source.prefix && !source.liveRow) return entry.lines;
	const head: PreparedLine[] = [];
	const liveRow = source.liveRow;
	if (liveRow) {
		entry.head ??= {
			text: prepare(liveRow(0, columns)).text,
			live: (frame) => prepare(liveRow(frame, columns)).text,
		};
		head.push(entry.head);
	}
	if (source.prefix) head.push(...source.prefix(columns).map(prepare));
	return [...head, ...entry.lines];
}

function toTranscriptLine(itemKey: string, line: PreparedLine): TranscriptLine {
	const out: TranscriptLine = { itemKey, text: line.text };
	if (line.images && line.images.length > 0) out.images = line.images;
	if (line.live) out.live = line.live;
	return out;
}

export function buildTranscriptLines(
	sources: readonly TranscriptLineSource[],
	columns: number,
	cache: TranscriptLineCache,
	renderLines: RenderLines = renderElementLines,
	prepare: PrepareLine = identityPrepare,
): TranscriptLine[] {
	const out: TranscriptLine[] = [];
	for (const source of sources) {
		const lines = sourceLines(source, columns, cache, renderLines, prepare);
		// A row that renders nothing (a suppressed tool_call) carries no margin
		// either, matching the default transcript's zero-height rows.
		if (lines.length === 0) continue;
		for (let i = 0; i < source.marginTop; i++) out.push({ itemKey: source.key, text: "" });
		for (const line of lines) out.push(toTranscriptLine(source.key, line));
		for (let i = 0; i < source.marginBottom; i++) out.push({ itemKey: source.key, text: "" });
	}
	return out;
}

export interface SplitTranscript {
	/** Committed lines followed by live lines — what the viewport shows. */
	lines: TranscriptLine[];
	/** The committed prefix; identity-stable across live-only rebuilds. */
	committed: TranscriptLine[];
}

export const EMPTY_SPLIT_TRANSCRIPT: SplitTranscript = { lines: [], committed: [] };

export interface SplitTranscriptBuilder {
	build(
		committedSources: readonly TranscriptLineSource[],
		liveSources: readonly TranscriptLineSource[],
		columns: number,
	): SplitTranscript;
}

/**
 * Flatten committed history and live tail separately. The committed lines are
 * rebuilt only when `committedSources` (by identity) or `columns` change;
 * every other call re-flattens the live sources alone and appends them.
 */
export function createSplitTranscriptBuilder(
	options: { cache?: TranscriptLineCache; renderLines?: RenderLines; prepare?: PrepareLine } = {},
): SplitTranscriptBuilder {
	const cache = options.cache ?? createTranscriptLineCache();
	const renderLines = options.renderLines ?? renderElementLines;
	const prepare = options.prepare ?? identityPrepare;
	let last: {
		sources: readonly TranscriptLineSource[];
		columns: number;
		lines: TranscriptLine[];
	} | null = null;
	return {
		build(committedSources, liveSources, columns) {
			if (!last || last.sources !== committedSources || last.columns !== columns) {
				last = {
					sources: committedSources,
					columns,
					lines: buildTranscriptLines(committedSources, columns, cache, renderLines, prepare),
				};
			}
			const committed = last.lines;
			if (liveSources.length === 0) return { lines: committed, committed };
			const live = buildTranscriptLines(liveSources, columns, cache, renderLines, prepare);
			return { lines: live.length === 0 ? committed : committed.concat(live), committed };
		},
	};
}

// Kitty APC (`ESC _ G … ESC \`) and iTerm OSC 1337 (`ESC ] 1337 … BEL|ESC \`).
// biome-ignore lint/suspicious/noControlCharactersInRegex: matches terminal escape sequences, which start with ESC
const GRAPHICS_ESCAPE_RE = /\u001B_G[\s\S]*?\u001B\\|\u001B\]1337;[\s\S]*?(?:\u0007|\u001B\\)/g;

/**
 * Drop terminal-graphics payloads from a viewport line. The viewport repaints
 * every frame, so an inline image escape would re-blit (and stack) on each
 * keystroke; fullscreen keeps the reserved rows and the `[image …]` caption.
 */
export function stripGraphicsEscapes(text: string): string {
	return text.includes("\u001B_G") || text.includes("\u001B]1337;")
		? text.replace(GRAPHICS_ESCAPE_RE, "")
		: text;
}
