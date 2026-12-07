/**
 * Shared utility for stripping thinking/redacted_thinking blocks from tool_call
 * message content, and the warm-path equivalent of cold-path Stage 1.7
 * history compaction.
 *
 * The cold path (context-assembly.ts Stage 1.7) operates on the DB Message[]
 * shape (with .id) and rewrites the entire context from scratch on each
 * cold rebuild. The warm path (agent-loop.ts) operates on the cached
 * LLMMessage[] (no .id) and is incremental: each warm turn appends a few
 * delta messages on top of the previous turn's stored array.
 *
 * Keeping the compaction logic in one place ensures warm and cold paths
 * produce byte-identical compacted content for the same input, eliminating
 * the cliff where cold reassembly invalidates the provider's prefix cache
 * after the warm path has been running for a while.
 */

import type { LLMMessage } from "@bound/llm";
import { countContentTokens, isOffloadPointer } from "@bound/shared";
import { EXACT_BODY_NOTE } from "./progressive-fidelity/tier-allocation";
import { getMessageSourceId } from "./source-locator";

/**
 * Strip thinking/redacted_thinking blocks from a tool_call message's content.
 * Returns the original content unchanged if:
 * - Content is not valid JSON
 * - Content is not an array
 * - No thinking blocks are present
 * - Stripping would remove ALL blocks (preserves at least one non-thinking block)
 *
 * Idempotent: calling on already-stripped content is a no-op (fast path via
 * substring check before JSON.parse).
 */
export function stripThinkingFromToolCall(content: string): string {
	if (!hasStrippableThinking(content)) return content;

	try {
		const parsed = JSON.parse(content);
		if (!Array.isArray(parsed) || parsed.length === 0) return content;

		const kept = parsed.filter(
			(b: { type?: string }) => b && b.type !== "thinking" && b.type !== "redacted_thinking",
		);

		// Only rewrite if we actually dropped something AND at least one block remains.
		// If ALL blocks were thinking (shouldn't happen in practice — tool_calls always
		// have a tool_use block), preserve the original to avoid sending empty content.
		if (kept.length > 0 && kept.length < parsed.length) {
			return JSON.stringify(kept);
		}
	} catch {
		// Not valid JSON — leave as-is. Old rows may store plain strings.
	}

	return content;
}

/**
 * Returns true if the content likely contains thinking blocks that can be
 * stripped. Uses cheap substring checks to avoid unnecessary JSON.parse
 * on already-compact messages. False positives are harmless (just trigger
 * a parse that finds nothing to strip); false negatives are impossible
 * since any JSON array containing a thinking or redacted_thinking block
 * must include one of these literal type-value substrings.
 */
export function hasStrippableThinking(content: string): boolean {
	return content.includes('"thinking"') || content.includes('"redacted_thinking"');
}

/**
 * Threshold above which a tool_result message is replaced by a stub. Below
 * this size the tool_result is kept intact — the savings would not justify
 * losing the model's direct view of the result. Used by both cold-path
 * Stage 1.7 in context-assembly.ts and warm-path compactStoredMessagesInPlace.
 */
const COLD_COMPACTION_THRESHOLD = 500;

const WARM_STUB_PREFIX = "[Tool result truncated for inline display";

/**
 * Default recent-window size for compaction, scaled to the backend's context
 * window. Roughly one preserved message per 2.5K tokens of window, clamped to
 * [4, 20]. Examples: 16K → 6, 32K → 12, 49K → 19, 200K → 20.
 *
 * Used by both cold-path Stage 1.7 and warm-path compactStoredMessagesInPlace
 * — the formula is part of the warm/cold parity contract, so keep it in one
 * place to prevent silent divergence.
 */
export function computeRecentWindow(contextWindow: number): number {
	return Math.max(4, Math.min(20, Math.floor(contextWindow / 2500)));
}

export interface CompactStoredMessagesOptions {
	/**
	 * Number of trailing messages to preserve intact (the "recent window").
	 * Older messages are eligible for tool_result truncation and (when over
	 * budget) thinking-block stripping.
	 */
	recentWindow: number;
	/**
	 * Backend context window (tokens). Retained on the options shape for
	 * parity with the cold path's signature even though the warm-path
	 * threshold below is now supplied directly in tokens rather than derived
	 * from this value.
	 */
	contextWindow: number;
	/**
	 * The per-thread adaptive truncation target (tokens), resolved by the
	 * agent loop via `resolveAdaptiveTruncationTarget`. This IS the
	 * thinking-strip threshold — no ratio multiplication needed, since the
	 * target is already expressed in tokens (`contextWindow - maxOutputTokens`,
	 * divided by the measured inflation EMA).
	 */
	truncationTargetTokens: number;
	/**
	 * Optional pre-computed sum of `countContentTokens(msg.content)` over
	 * `messages` BEFORE compaction. The agent loop's warm-path budget gate
	 * computes this immediately before calling us, so passing it here
	 * skips the redundant full-array tokenization pass we'd otherwise need
	 * to gate Step 2 (thinking-strip).
	 */
	precomputedEstimate?: number;
	/**
	 * #482: thread scope for stub recovery queries. A stub always names the
	 * thread; when the exact source row id is known it names that row too.
	 */
	threadId?: string;
}

export interface CompactStoredMessagesResult {
	/** True if any message content was mutated. */
	compacted: boolean;
	/**
	 * Approximate tokens removed by this compaction pass. Caller can
	 * subtract from its pre-compaction estimate to re-check the warm-path
	 * budget without re-summing the whole array.
	 */
	tokensSaved: number;
	/** #483: tool_results replaced by recovery stubs this pass. */
	stubbedToolResults: number;
	/** #483: tool_calls whose thinking blocks were stripped this pass. */
	thinkingStripped: number;
}

/**
 * Mutate `messages` in place to apply warm-path equivalent of cold-path
 * Stage 1.7 history compaction. Returns whether any content changed and an
 * approximate token-savings estimate for the caller's budget re-check.
 *
 * Two operations, in fixed order:
 *  1. Replace `tool_result` content older than the recent window and longer
 *     than COLD_COMPACTION_THRESHOLD with a fixed-format stub. Stub references
 *     `tool_use_id` so the agent can recover full content via `query` against
 *     the messages table. tool_results without a tool_use_id are left alone
 *     (no recovery path → stub would be a dead end).
 *  2. If the post-step-1 token estimate still exceeds
 *     `truncationTargetTokens`, walk older `tool_call` messages and strip
 *     thinking blocks. Stops as soon as the estimate falls below the
 *     threshold.
 *
 * Idempotent: a second call on already-compacted content produces no further
 * changes. This is critical — the warm path may compact the same array
 * across multiple turns, and any byte drift would invalidate the provider's
 * cached prefix.
 */
export function compactStoredMessagesInPlace(
	messages: LLMMessage[],
	opts: CompactStoredMessagesOptions,
): CompactStoredMessagesResult {
	let compacted = false;
	let tokensSaved = 0;
	let stubbedToolResults = 0;
	let thinkingStripped = 0;

	// Anchor the compaction boundary to the index of the LAST user message.
	// This is critical for prefix-cache stability: without it, the boundary
	// `messages.length - recentWindow` slides forward by 2 every warm turn
	// as new assistant + tool_result messages append, which mutates a
	// previously-preserved tool_result's bytes and busts the provider's
	// cached prefix.
	//
	// Anchoring to lastUserIdx keeps the boundary STABLE for every LLM round
	// inside a single user request. Tool_results between an old user message
	// and the most recent one get stubbed once and stay stubbed; tool_results
	// after the most recent user message are in-flight and stay intact.
	// The boundary only moves when the user sends a new message — at which
	// point a one-time cache invalidation is the natural break point anyway.
	//
	// Fallback: if no user message exists (rare — task wakeups before any
	// human turn), fall back to the original sliding boundary so we still
	// compact in degenerate cases.
	let lastUserIdx = -1;
	for (let i = messages.length - 1; i >= 0; i--) {
		if (messages[i].role === "user") {
			lastUserIdx = i;
			break;
		}
	}
	const compactionBoundary =
		lastUserIdx >= 0 ? lastUserIdx : Math.max(0, messages.length - opts.recentWindow);

	// Step 1: tool_result truncation.
	for (let i = 0; i < compactionBoundary; i++) {
		const msg = messages[i];
		if (msg.role !== "tool_result") continue;
		if (typeof msg.content !== "string") continue;
		if (msg.content.length <= COLD_COMPACTION_THRESHOLD) continue;
		// Already a stub: never re-stub (idempotence keeps cached bytes stable).
		if (msg.content.startsWith(WARM_STUB_PREFIX)) continue;
		// #482: an offload pointer (or its resolved form) IS the recovery path —
		// stubbing it would point at a row that holds only the pointer.
		if (isOffloadPointer(msg.content)) continue;
		// Recovery requires tool_use_id. Without it the stub is a dead end.
		if (!msg.tool_use_id) continue;

		const beforeTokens = countContentTokens(msg.content);
		const originalLength = msg.content.length;
		msg.content = warmToolResultStub(
			msg.tool_use_id,
			originalLength,
			msg.content,
			opts.threadId,
			getMessageSourceId(msg),
		);
		tokensSaved += beforeTokens - countContentTokens(msg.content);
		stubbedToolResults++;
		compacted = true;
	}

	// Step 2: thinking strip if still over threshold.
	const thinkingThreshold = opts.truncationTargetTokens;
	// Reuse caller's pre-computed sum when available (warm-path budget gate
	// already tokenized the array). Apply Step 1 savings to get the
	// post-step-1 estimate without re-summing.
	let estimate: number;
	if (opts.precomputedEstimate !== undefined) {
		estimate = opts.precomputedEstimate - tokensSaved;
	} else {
		estimate = 0;
		for (const msg of messages) {
			estimate += countContentTokens(msg.content);
		}
	}
	if (estimate > thinkingThreshold) {
		for (let i = 0; i < compactionBoundary; i++) {
			if (estimate <= thinkingThreshold) break;
			const msg = messages[i];
			if (msg.role !== "tool_call") continue;
			if (typeof msg.content !== "string") continue;
			if (!hasStrippableThinking(msg.content)) continue;

			const before = countContentTokens(msg.content);
			const stripped = stripThinkingFromToolCall(msg.content);
			if (stripped === msg.content) continue;
			msg.content = stripped;
			const after = countContentTokens(msg.content);
			estimate -= before - after;
			tokensSaved += before - after;
			thinkingStripped++;
			compacted = true;
		}
	}

	return { compacted, tokensSaved, stubbedToolResults, thinkingStripped };
}

/**
 * Stub format for compacted tool_results on the warm path. Warm storage is
 * `LLMMessage[]` (no DB id field), so the exact source row id comes from the
 * source-locator registry when the message was projected from a row (#482).
 * A `call_id` (persisted in `tool_name`) can repeat across turns, so:
 *
 *   - known row id → `WHERE id = '<row id>'` (exact historical result);
 *   - otherwise    → thread-scoped `tool_name` lookup listing every match by
 *                    `created_at`, so the agent picks the historical row
 *                    rather than silently getting the newest reuse.
 *
 * Bodies page through `substr` (4,000 chars per page) so payloads beyond the
 * query tool's output cap remain recoverable, and are wrapped in `json_quote`
 * so tabs/newlines in the body cannot collide with the query tool's TSV framing.
 *
 * Format is stable: same inputs always produce the same string, so repeated
 * warm compaction never drifts the cached prefix. Includes a short preview of
 * the original content as an at-a-glance reminder.
 */
function warmToolResultStub(
	toolUseId: string,
	originalLength: number,
	original: string,
	threadId: string | undefined,
	sourceId: string | undefined,
): string {
	const preview = original.slice(0, 200).trimEnd();
	const scope = threadId ? `thread_id = '${threadId}' AND ` : "";
	const recovery = sourceId
		? `query "SELECT json_quote(substr(content, 1, 4000)) AS body_json FROM messages WHERE ${scope}id = '${sourceId}'"`
		: `query "SELECT id, created_at, json_quote(substr(content, 1, 4000)) AS body_json FROM messages WHERE ${scope}role = 'tool_result' AND tool_name = '${toolUseId}' ORDER BY created_at" (call ids can repeat across turns — pick the row matching this point in history)`;
	return `${WARM_STUB_PREFIX} — ${originalLength} chars stored. Full content (${EXACT_BODY_NOTE}): ${recovery}]\n${preview}`;
}
