/**
 * Shared tool-call/tool-result pairing for a persisted message transcript.
 *
 * Both session resume (ACP replay) and attach need to know which dispatched
 * tool calls ever received a result. The id lives in different places depending
 * on the row: `tool_use` blocks inside a `tool_call` row's LlmContentBlock[]
 * JSON carry the real id (the `tool_name` column on those rows is empty), while
 * `tool_result` rows carry the matching id in their `tool_name` column. A
 * tool_use id with no result row in its round was dispatched but never completed — an
 * interrupted turn.
 */

import type { ContentBlock as LlmContentBlock } from "@bound/llm";
import type { Message } from "@bound/shared";

/**
 * Parse a persisted message's `content` as the LlmContentBlock[] JSON the agent
 * loop writes. Returns null when the content is empty, not JSON, not an array,
 * or contains a non-block element (so callers can fall back to legacy fields).
 */
export function parseContentBlocks(content: string): LlmContentBlock[] | null {
	if (!content) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(content);
	} catch {
		return null;
	}
	if (!Array.isArray(parsed)) return null;
	if (
		!parsed.every(
			(b) => b && typeof b === "object" && typeof (b as { type?: unknown }).type === "string",
		)
	) {
		return null;
	}
	return parsed as LlmContentBlock[];
}

export interface ToolCallPairing {
	/** Matching tool-use ids, indexed by their originating tool_call message id. */
	resolvedByCall: Map<string, Set<string>>;
	/** Tool-use ids dispatched but never completed (interrupted turns), in order. */
	unpairedIds: string[];
}

/**
 * Pair within each persisted tool round: results follow their tool_call row,
 * and providers may reuse the same id in a later round. The history window
 * may begin with a result whose originating call is not in the window.
 */
export function collectToolCallPairing(messages: readonly Message[]): ToolCallPairing {
	const calls: { ids: string[]; resolved: Set<string> }[] = [];
	const resolvedByCall = new Map<string, Set<string>>();
	for (const msg of messages) {
		if (msg.role === "tool_call") {
			const blocks = parseContentBlocks(msg.content);
			const ids = blocks
				? blocks.flatMap((block) => (block.type === "tool_use" ? [block.id] : []))
				: msg.tool_name
					? [msg.tool_name]
					: [];
			const resolved = new Set<string>();
			resolvedByCall.set(msg.id, resolved);
			calls.push({ ids, resolved });
		} else if (msg.role === "tool_result" && msg.tool_name) {
			const call = calls.at(-1);
			if (call?.ids.includes(msg.tool_name)) call.resolved.add(msg.tool_name);
		}
	}
	return {
		resolvedByCall,
		unpairedIds: calls.flatMap(({ ids, resolved }) => ids.filter((id) => !resolved.has(id))),
	};
}
