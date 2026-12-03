/**
 * Flatten transcript items into pre-wrapped display lines for the fullscreen
 * viewport (#322). Each item renders once through Ink's `renderToString` at
 * the viewport width; the result is cached against the item's data object and
 * a props signature, so a new message or a live Yard tick re-renders only the
 * item that changed. A width change misses every cache entry and re-wraps the
 * whole transcript at the new width (the anchor in viewport.ts keeps the
 * reader's place).
 */

import { renderToString } from "ink";
import type React from "react";
import type { TranscriptLine } from "./viewport";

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
}

export type RenderLines = (element: React.ReactElement, columns: number) => string[];

export interface TranscriptLineCache {
	get(ref: object): { signature: string; columns: number; lines: string[] } | undefined;
	set(ref: object, entry: { signature: string; columns: number; lines: string[] }): void;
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

export function buildTranscriptLines(
	sources: readonly TranscriptLineSource[],
	columns: number,
	cache: TranscriptLineCache,
	renderLines: RenderLines = renderElementLines,
): TranscriptLine[] {
	const out: TranscriptLine[] = [];
	for (const source of sources) {
		let entry = cache.get(source.cacheRef);
		if (!entry || entry.signature !== source.signature || entry.columns !== columns) {
			entry = {
				signature: source.signature,
				columns,
				lines: renderLines(source.render(), columns),
			};
			cache.set(source.cacheRef, entry);
		}
		// A row that renders nothing (a suppressed tool_call) carries no margin
		// either, matching the default transcript's zero-height rows.
		if (entry.lines.length === 0) continue;
		for (let i = 0; i < source.marginTop; i++) out.push({ itemKey: source.key, text: "" });
		for (const text of entry.lines) out.push({ itemKey: source.key, text });
		for (let i = 0; i < source.marginBottom; i++) out.push({ itemKey: source.key, text: "" });
	}
	return out;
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
