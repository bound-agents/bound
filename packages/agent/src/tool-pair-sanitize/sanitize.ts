/**
 * Tool-pair sanitizer — see `index.ts` for the architectural
 * rationale. This file is the implementation; it should be read in
 * tandem with the property tests that pin its contract.
 */

import type { Message } from "@bound/shared";
import { extractToolUseIds } from "./helpers";

/**
 * The `tool_call` row that a result says it answers (#1016), or null. Rows stored by older
 * versions name none and are paired by order.
 */
export function answeredCall(row: Pick<Message, "role" | "metadata">): string | null {
	if (row.role !== "tool_result" || !row.metadata?.includes('"call_message"')) return null;
	try {
		const named = (JSON.parse(row.metadata) as { call_message?: unknown }).call_message;
		return typeof named === "string" ? named : null;
	} catch {
		return null;
	}
}

/**
 * True when `result` has an ID that this call declares but names another call. Only a reused ID
 * can do that. A synthetic call was made for the results that follow it, so it owns them.
 */
function answersAnother(
	result: Message,
	named: string | null,
	callId: string,
	toolUseIds: ReadonlyArray<string>,
): boolean {
	return (
		named !== null &&
		named !== callId &&
		!callId.startsWith("synthetic-") &&
		result.tool_name !== null &&
		toolUseIds.includes(result.tool_name)
	);
}

/**
 * True when `result` names a call that is not in the context and has an ID that this call does not
 * declare. While this call waits for its own results it must not take that one, which would then
 * have no call and make the request invalid (#1028).
 */
function isStray(
	result: Message,
	named: string | null,
	callIds: ReadonlySet<string>,
	toolUseIds: ReadonlyArray<string>,
): boolean {
	return (
		named !== null &&
		!callIds.has(named) &&
		result.tool_name !== null &&
		toolUseIds.length > 0 &&
		!toolUseIds.includes(result.tool_name)
	);
}

const resultKey = (callId: string, toolUseId: string | null) => `${callId}\0${toolUseId}`;

/**
 * Text of a filled-in result (#1061). The sanitizer only knows that no result row exists: the call
 * may have finished before a restart, never started, or still be running (a deferred client tool
 * whose turn the user followed up). It never says the call completed or failed.
 */
export const MISSING_RESULT_TEXT =
	"Tool execution result not recorded: the call may or may not have run, and may still be running. Check its effects before repeating it.";

export interface SanitizeToolPairsParams {
	messages: ReadonlyArray<Message>;
	/**
	 * Thread id used to populate the `thread_id` field on synthetic
	 * messages. Required because synthetic messages must be Message-
	 * shape compatible — they flow into downstream stages that may
	 * filter or join on `thread_id`.
	 */
	threadId: string;
	/**
	 * Wall-clock ISO string used as `created_at` / `modified_at` on
	 * synthetic messages. Defaults to `new Date().toISOString()` for
	 * production callers; tests inject a fixed value so property
	 * assertions can compare byte-equal output.
	 *
	 * Note: this only affects synthetic messages. Reordering of
	 * pre-existing messages preserves their original timestamps
	 * verbatim.
	 */
	nowIso?: string;
}

/**
 * Top-level entry point. Performs Pass 1 (reorder) followed by
 * Pass 2 (structural repair). Returns a new array; does not mutate
 * the input.
 *
 * **Determinism**: for fixed `(messages, threadId, nowIso)`, output
 * is byte-equal across calls.
 *
 * **Post-conditions** (pinned by property tests):
 *   - Every non-tool message present in the input remains in the
 *     output (preservation).
 *   - No `tool_result` in the output is orphaned: each `tool_use_id`
 *     is matched by a preceding `tool_call`'s `tool_use` block.
 *   - No `tool_call` in the output is unclosed: each `tool_use_id`
 *     in a `tool_call` has a following `tool_result` before the next
 *     non-tool message.
 *   - Idempotent: `sanitize(sanitize(x)) === sanitize(x)` byte-equal,
 *     given fixed `nowIso` and a deterministic synthetic-id seed
 *     (the second pass produces the same synthetic ids when its
 *     inputs are already wire-legal).
 */
export function sanitizeToolPairs(params: SanitizeToolPairsParams): Message[] {
	const reordered = reorderPass(params.messages);
	return repairPass(reordered, params.threadId, params.nowIso ?? new Date().toISOString());
}

/**
 * Pass 1 — reorder non-tool messages so each `tool_call` is
 * adjacent to its `tool_result`s.
 *
 * Multi-tool aware: a `tool_call` can carry N `tool_use` blocks; we
 * track which `tool_use_id`s are pending and only close the scan
 * when all are matched. We will scan past a subsequent `tool_call`
 * boundary to claim straggler results, but only those whose
 * `tool_use_id` is in OUR pending set.
 *
 * A result that names its call goes to that call. When calls share an ID, a call that has a
 * result of its own leaves unnamed ones to the others (#1016). For IDs used once, names change
 * nothing, so the output and any cached prefix stay the same.
 *
 * Assistant messages between a `tool_call` and its `tool_result` are
 * NOT reordered — they belong in their original position. Pass 2
 * handles the structural case where assistant text sits mid-pair.
 */
export function reorderPass(messages: ReadonlyArray<Message>): Message[] {
	const reordered: Message[] = [];
	const consumed = new Set<number>();

	// Precompute tool_result indices keyed by tool_name (tool_use_id), ascending.
	// This lets Phase 2 resolve straggler results past a tool_call boundary via a
	// keyed lookup instead of scanning to end-of-array for every tool_call — the
	// original O(n^2) hot path that pegged a CPU core for ~100s on threads with
	// thousands of tool_calls whose ids never matched (e.g. cross-provider
	// tool_use id synthesis leaving orphaned pairs).
	const resultIndicesByName = new Map<string, number[]>();
	// Results that name their call, by call and tool_use id, ascending.
	const ownResults = new Map<string, number[]>();
	const namedCalls: Array<string | null> = [];
	const toolUseIdsAt = new Map<number, string[]>();
	const declaredIds = new Set<string>();
	const reusedIds = new Set<string>();
	const callIds = new Set<string>();
	for (let k = 0; k < messages.length; k++) {
		const m = messages[k];
		const named = answeredCall(m);
		namedCalls.push(named);
		if (m.role === "tool_call") {
			const ids = extractToolUseIds(m.content);
			toolUseIdsAt.set(k, ids);
			callIds.add(m.id);
			for (const id of ids) (declaredIds.has(id) ? reusedIds : declaredIds).add(id);
		} else if (m.role === "tool_result" && m.tool_name) {
			const index = named === null ? resultIndicesByName : ownResults;
			const key = named === null ? m.tool_name : resultKey(named, m.tool_name);
			const arr = index.get(key);
			if (arr) arr.push(k);
			else index.set(key, [k]);
		}
	}
	// Which call each unnamed result of a reused ID answers (#896). Per ID, walk its calls (those with
	// no named result for it) and its unnamed results. A run of results answers the newest calls still
	// open, and older ones are passed over, so a result after a newer call is not given to an older
	// one. A later result with no open call answers the newest call passed over: rows from another
	// host can sort late, and no result may be lost while a call has none. The answered calls then
	// take the results in order. Only a result with no unanswered call before it has no owner; the
	// repair pass drops it as a repeat.
	const stepsById = new Map<string, Array<{ at: number; call: boolean }>>();
	for (let k = 0; k < messages.length; k++) {
		const m = messages[k];
		const ids =
			m.role === "tool_call"
				? [...new Set(toolUseIdsAt.get(k))].filter((id) => !ownResults.has(resultKey(m.id, id)))
				: m.role === "tool_result" && m.tool_name && namedCalls[k] === null
					? [m.tool_name]
					: [];
		for (const id of ids) {
			if (!reusedIds.has(id)) continue;
			const steps = stepsById.get(id);
			const step = { at: k, call: m.role === "tool_call" };
			if (steps) steps.push(step);
			else stepsById.set(id, [step]);
		}
	}
	const ownerOf = new Map<number, number>();
	const assigned = new Map<string, number>();
	for (const [id, steps] of stepsById) {
		let open: number[] = [];
		const passedOver: number[] = [];
		const answered: number[] = [];
		const results: number[] = [];
		for (let s = 0; s < steps.length; s++) {
			if (steps[s].call) {
				open.push(steps[s].at);
				continue;
			}
			let run = 1;
			while (s + run < steps.length && !steps[s + run].call) run++;
			const split = Math.max(0, open.length - run);
			for (const at of open.slice(0, split)) passedOver.push(at);
			const taken = open.slice(split);
			while (taken.length < run) {
				const at = passedOver.pop();
				if (at === undefined) break;
				taken.push(at);
			}
			for (let r = 0; r < taken.length; r++) {
				answered.push(taken[r]);
				results.push(steps[s + r].at);
			}
			open = [];
			s += run - 1;
		}
		answered.sort((a, b) => a - b);
		for (let r = 0; r < results.length; r++) {
			ownerOf.set(results[r], answered[r]);
			assigned.set(resultKey(String(answered[r]), id), results[r]);
		}
	}
	// Per-name cursor into the ascending index lists. Monotonic: the boundary
	// threshold only increases across the outer loop and `consumed` only grows,
	// so we never revisit an index we've advanced past. This keeps straggler
	// resolution O(n) total rather than O(n^2).
	const nameCursor = new Map<string, number>();
	const claimStraggler = (name: string, afterIndex: number): number | undefined => {
		const arr = resultIndicesByName.get(name);
		if (!arr) return undefined;
		let c = nameCursor.get(name) ?? 0;
		while (c < arr.length && (arr[c] <= afterIndex || consumed.has(arr[c]))) c++;
		nameCursor.set(name, c);
		return c < arr.length ? arr[c] : undefined;
	};

	for (let i = 0; i < messages.length; i++) {
		if (consumed.has(i)) continue;

		const msg = messages[i];
		if (msg.role !== "tool_call") {
			reordered.push(msg);
			continue;
		}

		const matchIndices: number[] = [];
		const nonToolMessages: Message[] = [];
		const nonToolIndices: number[] = [];

		const toolUseIds = toolUseIdsAt.get(i) ?? [];
		const pendingToolUseIds = new Set(toolUseIds);
		const ownResult = (id: string) =>
			ownResults.get(resultKey(msg.id, id))?.find((k) => k > i && !consumed.has(k));

		// Phase 1: linear scan from i+1 until the first subsequent `tool_call`
		// (the boundary) or an early break. Before the boundary we claim every
		// tool_result and hoist non-assistant, non-tool messages. This scan is
		// bounded by the gap to the next tool_call, so it is O(n) amortized
		// across the whole array. `boundaryIndex >= 0` means we stopped at a
		// subsequent tool_call with ids still pending (Phase 2 territory).
		let boundaryIndex = -1;
		for (let j = i + 1; j < messages.length; j++) {
			if (consumed.has(j)) continue;
			const jMsg = messages[j];
			if (jMsg.role === "tool_call") {
				if (pendingToolUseIds.size === 0) break;
				boundaryIndex = j;
				break;
			}
			if (jMsg.role === "tool_result") {
				if (answersAnother(jMsg, namedCalls[j], msg.id, toolUseIds)) continue;
				if (isStray(jMsg, namedCalls[j], callIds, toolUseIds)) continue;
				if (
					namedCalls[j] === null &&
					jMsg.tool_name &&
					reusedIds.has(jMsg.tool_name) &&
					ownResult(jMsg.tool_name) !== undefined
				)
					continue;
				const owner = ownerOf.get(j);
				if (owner !== undefined && owner !== i) continue;
				matchIndices.push(j);
				if (jMsg.tool_name) pendingToolUseIds.delete(jMsg.tool_name);
			} else {
				if (matchIndices.length > 0 && pendingToolUseIds.size === 0) break;
				// Only reorder system-shaped messages, NOT assistants.
				if (jMsg.role !== "assistant") {
					nonToolMessages.push(jMsg);
					nonToolIndices.push(j);
				}
			}
		}

		// Phase 2: crossed a tool_call boundary with ids still pending. The
		// original scanned the rest of the array claiming any tool_result whose
		// id was in our pending set (first match per id, in ascending order).
		// Resolve each pending id via the precomputed index instead, then sort
		// the claimed indices so emission stays in ascending array order —
		// byte-identical to the original's scan-order claim. Messages past the
		// boundary are never hoisted, matching the original's post-boundary
		// `continue`.
		if (boundaryIndex >= 0 && pendingToolUseIds.size > 0) {
			const stragglers: number[] = [];
			for (const id of pendingToolUseIds) {
				const own = ownResult(id);
				// A reused ID's unnamed result goes only to the call it was assigned to (#896).
				let unnamed: number | undefined;
				if (!reusedIds.has(id)) unnamed = claimStraggler(id, boundaryIndex);
				else if (own === undefined) unnamed = assigned.get(resultKey(String(i), id));
				const idx =
					own !== undefined && unnamed !== undefined ? Math.min(own, unnamed) : (own ?? unnamed);
				if (idx !== undefined) stragglers.push(idx);
			}
			stragglers.sort((a, b) => a - b);
			for (const idx of stragglers) matchIndices.push(idx);
		}

		if (matchIndices.length > 0) {
			for (const m of nonToolMessages) reordered.push(m);
			for (const idx of nonToolIndices) consumed.add(idx);
			for (const idx of matchIndices) consumed.add(idx);
			reordered.push(msg);
			for (const idx of matchIndices) reordered.push(messages[idx]);
		} else {
			for (const m of nonToolMessages) reordered.push(m);
			for (const idx of nonToolIndices) consumed.add(idx);
			reordered.push(msg);
		}
	}

	return reordered;
}

/**
 * Pass 2 — structural repair. Synthesize stubs for unclosed
 * `tool_call`s and orphaned `tool_result`s.
 *
 * State machine:
 *   - `activePendingIds` — tool_use_ids from the current open
 *     tool_call still awaiting their tool_result.
 *   - `inActiveToolCall` — boolean fallback flag for tool_calls
 *     whose content can't be parsed (legacy / synthetic).
 *   - `lastSyntheticToolCall` — when consecutive orphaned
 *     tool_results land for the same multi-tool call, we extend
 *     the prior synthetic tool_call's content rather than emit a
 *     new synthetic for each.
 */
function repairPass(messages: ReadonlyArray<Message>, threadId: string, nowIso: string): Message[] {
	const sanitized: Message[] = [];

	const activePendingIds = new Set<string>();
	let inActiveToolCall = false;
	let lastToolId = "";
	let lastToolUseIds: string[] = [];
	let prevSanitizedRole: string | null = null;
	let lastSyntheticToolCall: Message | null = null;
	// tool_use ids of the latest real tool_call that already have a result.
	// A second result for one of them (an aux timeout racing the real client
	// return, #278) is dropped: the first persisted result wins, and providers
	// reject a tool_use id with two tool_result blocks.
	const answeredIds = new Set<string>();
	// The same for every call so far, for results that name an earlier call (#1016).
	const answeredCalls = new Set<string>();
	const callIds = new Set(messages.filter((m) => m.role === "tool_call").map((m) => m.id));

	const makeSyntheticResults = (
		prefix: string,
		toolUseIds: string[],
		errContent: string,
	): Message[] => {
		if (toolUseIds.length === 0) {
			return [
				{
					id: `${prefix}-${lastToolId}`,
					thread_id: threadId,
					role: "tool_result",
					content: errContent,
					model_id: null,
					tool_name: null,
					created_at: nowIso,
					modified_at: nowIso,
					host_origin: "local",
					deleted: 0,
					exit_code: null,
					metadata: null,
				},
			];
		}
		return toolUseIds.map((tuId, idx) => ({
			id: `${prefix}-${lastToolId}-${idx}`,
			thread_id: threadId,
			role: "tool_result",
			content: errContent,
			model_id: null,
			tool_name: tuId,
			created_at: nowIso,
			modified_at: nowIso,
			host_origin: "local",
			deleted: 0,
			exit_code: null,
			metadata: null,
		}));
	};

	const flushPendingIds = (prefix: string, errContent: string): void => {
		if (activePendingIds.size > 0) {
			const remaining = [...activePendingIds];
			const results = makeSyntheticResults(prefix, remaining, errContent);
			for (const r of results) sanitized.push(r);
			activePendingIds.clear();
		}
	};

	for (const msg of messages) {
		if (msg.role === "tool_call") {
			flushPendingIds("synthetic", MISSING_RESULT_TEXT);
			inActiveToolCall = true;
			lastToolId = msg.id;
			lastToolUseIds = extractToolUseIds(msg.content);
			activePendingIds.clear();
			answeredIds.clear();
			for (const id of lastToolUseIds) activePendingIds.add(id);
			lastSyntheticToolCall = null;
			sanitized.push(msg);
			prevSanitizedRole = "tool_call";
			continue;
		}

		if (msg.role === "tool_result") {
			const named = answeredCall(msg);
			const foreign = answersAnother(msg, named, lastToolId, lastToolUseIds);
			if (foreign) {
				if (named !== null && answeredCalls.has(resultKey(named, msg.tool_name))) continue;
				// Its call is not here. Close the current one, then give the result a call of its own.
				for (const id of activePendingIds) answeredIds.add(id);
				flushPendingIds("synthetic", MISSING_RESULT_TEXT);
				inActiveToolCall = false;
				lastSyntheticToolCall = null;
			} else if (msg.tool_name && answeredIds.has(msg.tool_name)) continue;
			if (activePendingIds.size > 0 && isStray(msg, named, callIds, lastToolUseIds)) {
				for (const id of activePendingIds) answeredIds.add(id);
				flushPendingIds("synthetic", MISSING_RESULT_TEXT);
				inActiveToolCall = false;
			}
			if (!foreign && (activePendingIds.size > 0 || inActiveToolCall)) {
				if (msg.tool_name) {
					activePendingIds.delete(msg.tool_name);
					if (lastToolUseIds.includes(msg.tool_name)) {
						answeredIds.add(msg.tool_name);
						answeredCalls.add(resultKey(lastToolId, msg.tool_name));
					}
				}
				inActiveToolCall = false;
				sanitized.push(msg);
				prevSanitizedRole = "tool_result";
			} else if (prevSanitizedRole === "tool_result" && lastSyntheticToolCall) {
				// Consecutive orphans for the same multi-tool call: extend the
				// prior synthetic tool_call's content rather than emit a new
				// synthetic for each.
				const toolUseId = msg.tool_name || `synthetic-tc-${msg.id}`;
				try {
					const blocks = JSON.parse(lastSyntheticToolCall.content);
					if (Array.isArray(blocks) && !blocks.some((b: { id?: string }) => b.id === toolUseId)) {
						blocks.push({ type: "tool_use", id: toolUseId, name: "unknown", input: {} });
						lastSyntheticToolCall.content = JSON.stringify(blocks);
					}
				} catch {
					// Non-parseable synthetic content — shouldn't happen.
				}
				sanitized.push(msg);
				// prevSanitizedRole stays "tool_result"
			} else {
				// Orphan with no synthetic parent to extend. This INCLUDES an
				// orphan landing directly after a REAL, fully-closed tool pair
				// (prevSanitizedRole === "tool_result" but lastSyntheticToolCall
				// is null): pushing it bare violated post-condition T3, and the
				// Stage 5 annotator's fallback then stamped it with the last real
				// call's tool_use id — duplicate tool_result ids on the wire
				// (incident thread adb65d85, 2026-08-16). Synthesize a declaring
				// tool_call instead.
				const toolUseId = msg.tool_name || `synthetic-tc-${msg.id}`;
				const syntheticMsg: Message = {
					id: `synthetic-${msg.id}`,
					thread_id: threadId,
					role: "tool_call",
					content: JSON.stringify([
						{ type: "tool_use", id: toolUseId, name: "unknown", input: {} },
					]),
					model_id: null,
					tool_name: toolUseId,
					created_at: msg.created_at,
					modified_at: msg.modified_at,
					host_origin: msg.host_origin,
					deleted: 0,
					exit_code: null,
					metadata: null,
				};
				lastSyntheticToolCall = syntheticMsg;
				sanitized.push(syntheticMsg);
				sanitized.push(msg);
				prevSanitizedRole = "tool_result";
			}
			continue;
		}

		// Non-tool message — flush any remaining pending IDs first.
		if (inActiveToolCall) {
			const results = makeSyntheticResults("synthetic", lastToolUseIds, MISSING_RESULT_TEXT);
			for (const r of results) sanitized.push(r);
			activePendingIds.clear();
			inActiveToolCall = false;
		} else {
			flushPendingIds("synthetic", MISSING_RESULT_TEXT);
		}
		lastSyntheticToolCall = null;
		sanitized.push(msg);
		prevSanitizedRole = msg.role;
	}

	if (inActiveToolCall) {
		const results = makeSyntheticResults("synthetic-close", lastToolUseIds, MISSING_RESULT_TEXT);
		for (const r of results) sanitized.push(r);
	} else {
		flushPendingIds("synthetic-close", MISSING_RESULT_TEXT);
	}

	return sanitized;
}
