import { type Message, normalizeLang, prewarmHighlighter } from "@bound/shared";
import { langFromPath } from "../components/HighlightedCode";
import { parseMessageContent } from "./message-text";
import { classifyTool, toolTargetPath } from "./tool-names";

/**
 * Attach-time Shiki decision (#683). The transcript highlights code in fenced
 * blocks with a language tag, shell commands, query SQL, Yard programs, and
 * read/edit/write bodies of files with a known language. A history with none
 * of those renders identically without Shiki, so attach skips the prewarm
 * (Oniguruma WASM + grammars) and lazy init covers code that appears later.
 *
 * The check over-approximates: anything that might tokenize as a real
 * language counts, because a false positive only costs the old eager prewarm
 * while a false negative paints the first frame uncolored.
 */

/** Fence opener with an info string: up to any indent (list items nest deeper). */
const FENCE_WITH_INFO = /^[ \t>]*(?:`{3,}|~{3,})[ \t]*([^\s`]+)/gm;

function textNeedsHighlighting(text: string): boolean {
	for (const match of text.matchAll(FENCE_WITH_INFO)) {
		if (normalizeLang(match[1]) !== "plaintext") return true;
	}
	return false;
}

function toolUseNeedsHighlighting(
	name: string,
	input: Record<string, unknown> | undefined,
): boolean {
	const kind = classifyTool(name);
	if (kind === "shell" || kind === "query" || kind === "yard") return true;
	if (kind === "read" || kind === "edit" || kind === "write") {
		return normalizeLang(langFromPath(toolTargetPath(input))) !== "plaintext";
	}
	return false;
}

type BlockLite = { type?: string; text?: unknown; name?: unknown; input?: unknown };

/** True when rendering `messages` would tokenize any non-plaintext language. */
export function historyNeedsHighlighting(messages: readonly Message[]): boolean {
	for (const message of messages) {
		const content = typeof message.content === "string" ? message.content : "";
		const parsed = parseMessageContent<BlockLite>(content);
		if (typeof parsed === "string") {
			if (textNeedsHighlighting(parsed)) return true;
			continue;
		}
		for (const block of parsed) {
			if (!block || typeof block !== "object") continue;
			if (block.type === "text" && typeof block.text === "string") {
				if (textNeedsHighlighting(block.text)) return true;
			} else if (block.type === "tool_use" && typeof block.name === "string") {
				const input =
					block.input && typeof block.input === "object"
						? (block.input as Record<string, unknown>)
						: undefined;
				if (toolUseNeedsHighlighting(block.name, input)) return true;
			}
		}
	}
	return false;
}

/**
 * Start warming Shiki when the loaded history needs it; null otherwise. The
 * caller awaits the promise before the first frame so highlighted history
 * paints colored immediately.
 */
export function prewarmForHistory(messages: readonly Message[]): Promise<void> | null {
	return historyNeedsHighlighting(messages) ? prewarmHighlighter() : null;
}
