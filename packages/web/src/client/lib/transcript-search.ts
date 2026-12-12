/**
 * In-thread transcript search (#631). Browser find misses collapsed tool
 * groups and reasoning, so the search runs over the persisted rows instead:
 * message text, reasoning, tool inputs, and tool results.
 *
 * A hit is one display item, or one tool_use inside a tool group, so
 * prev/next can jump to (and auto-expand) the exact tool row that matched.
 */

import { type DisplayItem, type GroupableMessage, parseContentBlocks } from "./message-grouping";
import { parseToolResultContent } from "./tool-result-content";

export interface SearchHit {
	/** Display-item key the hit lives in. */
	key: string;
	/** The matching tool_use inside a tool group, or null for the item itself. */
	toolUseId: string | null;
}

interface ResultLike {
	content: string;
}

function blockText(content: string): string {
	const blocks = parseContentBlocks(content);
	if (blocks.length === 0) return content;
	const parts: string[] = [];
	for (const b of blocks) {
		if (b.type === "text" && typeof b.text === "string") parts.push(b.text);
		else if (b.type === "thinking" && typeof b.thinking === "string") parts.push(b.thinking);
	}
	return parts.join("\n");
}

function resultText(result: ResultLike | undefined, toolName: string): string {
	if (!result) return "";
	const display = parseToolResultContent(result.content, toolName);
	return display.parts.map((p) => (p.kind === "text" ? p.text : "")).join("\n");
}

function inputText(input: unknown): string {
	if (input === null || input === undefined) return "";
	if (typeof input === "string") return input;
	try {
		return JSON.stringify(input);
	} catch {
		return "";
	}
}

/** Case-insensitive substring test with a pre-lowered needle. */
function has(haystack: string, needle: string): boolean {
	return haystack.toLowerCase().includes(needle);
}

/** Every search hit for `query` across `items`, in transcript order. */
export function findTranscriptHits<M extends GroupableMessage>(
	items: readonly DisplayItem<M>[],
	resultsByToolUseId: Readonly<Record<string, ResultLike>>,
	query: string,
): SearchHit[] {
	const needle = query.trim().toLowerCase();
	if (!needle) return [];
	const hits: SearchHit[] = [];
	for (const item of items) {
		if (item.kind === "message") {
			if (has(blockText(item.msg.content), needle)) hits.push({ key: item.key, toolUseId: null });
			continue;
		}
		// Tool group: framing text/reasoning first, then each tool_use row.
		let framed = false;
		for (const msg of item.messages) {
			for (const block of parseContentBlocks(msg.content)) {
				if (block.type === "tool_use") {
					const id = typeof block.id === "string" ? block.id : "";
					const name = typeof block.name === "string" ? block.name : "";
					const text = `${name}\n${inputText(block.input)}\n${resultText(resultsByToolUseId[id], name)}`;
					if (id && has(text, needle)) hits.push({ key: item.key, toolUseId: id });
				} else if (!framed) {
					const text =
						block.type === "text" && typeof block.text === "string"
							? block.text
							: block.type === "thinking" && typeof block.thinking === "string"
								? block.thinking
								: "";
					if (text && has(text, needle)) {
						hits.push({ key: item.key, toolUseId: null });
						framed = true;
					}
				}
			}
		}
	}
	return hits;
}

/** Wrap a hit index into `[0, count)`; 0 when there are no hits. */
export function wrapHitIndex(index: number, count: number): number {
	if (count <= 0) return 0;
	return ((index % count) + count) % count;
}

/**
 * Whether a keydown should open the transcript search: Ctrl/Cmd+F anywhere,
 * or `/` when focus is not in a text field (the composer keeps its slash).
 */
export function isSearchShortcut(event: {
	key: string;
	ctrlKey?: boolean;
	metaKey?: boolean;
	altKey?: boolean;
	target?: EventTarget | null;
}): boolean {
	if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === "f") {
		return true;
	}
	if (event.key !== "/" || event.ctrlKey || event.metaKey || event.altKey) return false;
	const el = event.target as HTMLElement | null;
	if (!el || typeof el !== "object") return true;
	const tag = (el.tagName ?? "").toUpperCase();
	if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return false;
	return !el.isContentEditable;
}
