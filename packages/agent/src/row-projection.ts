import type { Database } from "bun:sqlite";
import type { Message } from "@bound/shared";
import { resolveOffloadPointer } from "./offload-recovery";
import { EXACT_BODY_NOTE } from "./progressive-fidelity/tier-allocation";
import type { ReadCaller } from "./task-ownership";
import { TOOL_RESULT_OFFLOAD_THRESHOLD } from "./tool-result-offload";

/**
 * Shared cold/warm Stage 1.5 projection. Never changes a persisted row. `caller`
 * carries the identity the thread's `query` tool runs with, beyond the thread.
 */
export function projectToolResultRows(
	rows: ReadonlyArray<Message>,
	db?: Database,
	caller: Omit<ReadCaller, "threadId"> = {},
): Message[] {
	return rows.map((msg) => {
		if (msg.role !== "tool_result") return msg;
		if (msg.content.length > TOOL_RESULT_OFFLOAD_THRESHOLD) {
			return {
				...msg,
				content: `[Tool result truncated: ${msg.content.length} characters exceeded the ${TOOL_RESULT_OFFLOAD_THRESHOLD} char limit]
Original output was too large for the context window. If you need the full content, use: query "SELECT json_quote(substr(content, 1, 4000)) AS body_json FROM messages WHERE id = '${msg.id}'" (${EXACT_BODY_NOTE})`,
			};
		}
		const resolved = db
			? resolveOffloadPointer(db, msg.content, { ...caller, threadId: msg.thread_id })
			: null;
		return resolved ? { ...msg, content: resolved.content } : msg;
	});
}

/**
 * The live append's view of a just-persisted result: the same offload-pointer
 * resolution {@link projectToolResultRows} applies on later turns, so the bytes the
 * model sees this turn are the bytes a warm or cold rebuild sends (#895).
 */
export function projectLiveToolResult(db: Database, content: string, caller: ReadCaller): string {
	return resolveOffloadPointer(db, content, caller)?.content ?? content;
}
