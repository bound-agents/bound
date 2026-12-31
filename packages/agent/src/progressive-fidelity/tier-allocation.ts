/**
 * Tiered history truncation — the "telescope" model.
 *
 * Replaces the binary truncation cliff with a three-tier gradient:
 *   1. RECENT: full-resolution messages (backward-fill, same as before)
 *   2. MIDDLE: tool-cycle folded one-liners (mechanical compression)
 *   3. ANCIENT: thread summary + drop count (fixed-size marker)
 *
 * The system gracefully degrades to the original binary behavior when
 * the middle tier has nothing meaningful to contribute (too few messages
 * between recent and ancient, or budget too tight for the digest header).
 *
 * Property contracts (tested in __tests__/tier-allocation.property.test.ts):
 *   P1: Budget compliance — ancient + middle tokens fit `historyBudget` minus
 *       the recent tier. The recent tier itself may exceed `historyBudget`
 *       only through the reported exceptions (`recent-floor`,
 *       `recent-anchor-over-soft-budget`, `nonpositive-hard-ceiling`).
 *   P2: Exact coverage — ancientDropped + middleFolded + recentKept == input
 *       length, and the middle range [ancientDropped, ancientDropped +
 *       middleFolded) is exactly the source range of the rendered digest lines
 *       plus the skipped roles inside it (`middleSkipped`).
 *   P3: Wire-legal opener — preferred; when the hard ceiling forbids backing
 *       off a leading tool_result, `wireLegalOpener` is false and the
 *       `non-wire-legal-opener` exception is reported.
 *   P4: Recency — last input message always survives in recentMessages
 *   P5: Monotonicity — larger historyBudget never decreases recentKept
 *   P6: Determinism — same input → byte-identical output
 *   P7: Graceful degradation — when middle tier empty, same shape as binary
 *   P8: Chronological ordering — middle-tier digest lines in forward order
 */

import type { LLMMessage } from "@bound/llm";
import { countContentTokens } from "@bound/shared";
import {
	findHistoryBoundary,
	findStaleAnchorTurnStart,
	isWireLegalHistoryOpener,
} from "../history-boundary";
import {
	dedupeFoldedLines,
	type FoldedLine,
	foldMessages,
	listSkippedIndices,
} from "./tool-cycle-fold";

// Budget allocation ratios.
export const RECENT_RATIO = 0.65;
export const MIDDLE_RATIO = 0.3;
export const ANCIENT_RATIO = 0.05;

// Minimum number of folded lines for the middle tier to be worth rendering.
// Below this, the overhead of the header exceeds the value of the content.
const MIN_MIDDLE_LINES = 3;

export interface TieredHistoryParams {
	historyMessages: ReadonlyArray<LLMMessage>;
	/**
	 * Precomputed per-message token counts, aligned 1:1 with `historyMessages`.
	 * Supplied by context assembly (which computed them once, keyed by message
	 * identity) so this function does not re-tokenize the full history — the hot
	 * path that pegged a CPU core for ~100s on large cold rebuilds. When omitted
	 * (legacy callers / tests), counts are computed live via `countContentTokens`.
	 */
	historyTokenCounts?: ReadonlyArray<number>;
	historyBudget: number;
	threadId: string;
	threadSummary?: string;
	/**
	 * Hard ceiling (in tokens) for the recent tier — the physical headroom left
	 * for history after the fixed-cost sections (system prompt + volatile +
	 * tools) are subtracted from the actual context window.
	 *
	 * This is DISTINCT from `historyBudget`, which is the SOFT target
	 * (`contextWindow * truncationRatio` minus fixed costs) the recent/middle
	 * tiers size themselves against. The recent tier is anchored to the latest
	 * user message (the shared semantic boundary cache-point / compaction /
	 * summary all use), so within a single user turn the anchor never moves and
	 * the cache stays warm — even when an inner-loop tool run pushes the
	 * anchored slice modestly past the soft `historyBudget`. Trimming that slice
	 * every turn would mutate the ancient drop count and thrash the cache, which
	 * is precisely the rolling behavior the cache subsystem was redesigned to
	 * eliminate.
	 *
	 * The recent tier may therefore exceed `historyBudget` to preserve the
	 * semantic anchor. It may NOT exceed `recentHardCeiling` — a single user
	 * turn whose tool loop genuinely overflows the physical window has its
	 * older within-turn cycles folded into the middle tier (mechanical fold, no
	 * summarization). When the ceiling is non-positive (degenerate case: fixed
	 * costs alone already exceed the window), the clamp is disabled and the
	 * semantic anchor + ≥2-message floor win — there is no headroom to clamp
	 * into and forcing a step would only thrash. Omit to disable the clamp
	 * entirely (legacy behavior).
	 */
	recentHardCeiling?: number;
	/**
	 * Source locators aligned 1:1 with `historyMessages`: the persisted
	 * `messages.id` of each entry, or null for injected entries with no row
	 * (model-switch markers). Synthetic sanitizer/purge entries keep their
	 * synthetic ids and are labelled as such. When supplied, every middle digest
	 * line and the ancient marker carry locators that resolve to the exact
	 * retained source row (#482).
	 */
	historySourceIds?: ReadonlyArray<string | null>;
	/**
	 * Prompt-visible description of the thread summary's coverage state (#480):
	 * absent / stale / partial / failed / current. Rendered next to the summary
	 * so the ancient marker never presents a rolling synthesis as complete.
	 */
	summaryState?: string;
	/**
	 * Rows older than the retrieval load cap that never reached tier accounting
	 * (#483). Rendered in the ancient marker and counted in `olderOmitted`.
	 */
	olderOmittedCount?: number;
}

/** A budget/shape exception the tier allocator permitted instead of failing silently. */
type TierException =
	| "recent-floor"
	| "recent-anchor-over-soft-budget"
	| "nonpositive-hard-ceiling"
	| "non-wire-legal-opener"
	| "middle-below-min-lines"
	| "ancient-over-allocation";

export interface TieredHistoryResult {
	/** Developer-role message for the ancient tier (summary + retrieval hint). */
	ancientMarker: LLMMessage | null;
	/** Developer-role message for the middle tier (folded digest). */
	middleDigestMsg: LLMMessage | null;
	/** Full-resolution messages for the recent tier. Wire-legal opener preferred; see `wireLegalOpener`. */
	recentMessages: LLMMessage[];
	/**
	 * #1090: the user messages sent in full ahead of `recentMessages` when a
	 * stale-anchor clamp moved the recent tier past them: the consecutive run of
	 * user messages ending at the latest one when the run fits the budget, else the
	 * latest alone. Their tokens are reserved from the middle budget.
	 */
	pinnedUsers: LLMMessage[];
	/** The latest pinned user message (last of `pinnedUsers`), or null. */
	pinnedUser: LLMMessage | null;
	/** Messages completely dropped (ancient tier). */
	ancientDropped: number;
	/** Messages folded into the middle tier digest. */
	middleFolded: number;
	/** Messages kept at full resolution (recent tier). */
	recentKept: number;
	/** Token estimates per tier. */
	tierTokens: { ancient: number; middle: number; recent: number };
	/** Whether recentMessages opens with a wire-legal message. */
	wireLegalOpener: boolean;
	/** Skipped-role entries (developer/system/cache) inside the middle range, not rendered in the digest. */
	middleSkipped: number;
	/** Rows older than the load cap, passed through from params (never reached accounting). */
	olderOmitted: number;
	/** Exceptions the allocator permitted; empty when every tier honoured its budget. */
	exceptions: TierException[];
}

const SYNTHETIC_ID_PREFIXES = ["synthetic-", "purge-summary-"];

/** Short, thread-scoped locator for one source entry. */
export function formatSourceLocator(id: string | null | undefined): string {
	if (!id) return "{injected}";
	if (SYNTHETIC_ID_PREFIXES.some((p) => id.startsWith(p)) || id.includes("-orphan-")) {
		return "{synthetic}";
	}
	return `{m:${id.slice(0, 8)}}`;
}

const LOCATOR_TOKENS = Math.ceil(" {m:12345678}".length / 4);

/**
 * Compute tiered history truncation. Pure function — no I/O, no LLM calls.
 *
 * #1090: a stale-anchor fold is kept unless main's anchored path does better
 * on the same history: it opens the recent tier legally where the fold does
 * not, or it fits the physical ceiling where the fold does not.
 */
export function tieredHistoryTruncation(params: TieredHistoryParams): TieredHistoryResult {
	const folded = tieredHistoryTruncationOnce(params, true);
	if (findStaleAnchorTurnStart(params.historyMessages) < 0) return folded;
	const ceiling = params.recentHardCeiling ?? Number.POSITIVE_INFINITY;
	const tokenAt = (m: LLMMessage) => {
		const i = params.historyMessages.indexOf(m);
		return params.historyTokenCounts?.[i] ?? countContentTokens(m.content);
	};
	const fits = (r: TieredHistoryResult) =>
		r.pinnedUsers.reduce((s, m) => s + tokenAt(m), 0) +
			r.tierTokens.ancient +
			r.tierTokens.middle +
			r.tierTokens.recent <=
		ceiling;
	const foldedFits = fits(folded);
	if (foldedFits && folded.wireLegalOpener) return folded;
	const anchored = tieredHistoryTruncationOnce(params, false);
	const anchoredFits = fits(anchored);
	if (anchored.wireLegalOpener && !folded.wireLegalOpener) return anchored;
	if (anchoredFits && !foldedFits) return anchored;
	return folded;
}

function tieredHistoryTruncationOnce(
	params: TieredHistoryParams,
	allowStale: boolean,
): TieredHistoryResult {
	const {
		historyMessages,
		historyTokenCounts,
		historyBudget,
		threadId,
		threadSummary,
		recentHardCeiling: physicalCeiling,
		historySourceIds,
		summaryState,
	} = params;
	const olderOmitted = Math.max(0, params.olderOmittedCount ?? 0);
	// #1090: when the latest user message's turn has ended (a finished reply,
	// then a wakeup), that anchor is stale: keeping everything after it would
	// leave a cold rebuild over target every turn. Clamp against the soft budget
	// instead, never past the latest wakeup (the current turn's start), so the
	// tail folds once and the following warm turns have room to grow.
	const staleTurnStart = allowStale ? findStaleAnchorTurnStart(historyMessages) : -1;
	let latestUserIdx = -1;
	if (staleTurnStart >= 0) {
		for (let i = staleTurnStart - 1; i >= 0; i--) {
			if (historyMessages[i].role === "user") {
				latestUserIdx = i;
				break;
			}
		}
	}
	const tokenAt = (i: number) =>
		historyTokenCounts?.[i] ?? countContentTokens(historyMessages[i].content);
	// Consecutive user messages ending at the latest one are pinned together when
	// the run fits the budget and ceiling; otherwise only the latest is.
	let pinStart = latestUserIdx;
	let userTokens = latestUserIdx >= 0 ? tokenAt(latestUserIdx) : 0;
	if (latestUserIdx >= 0) {
		let runStart = latestUserIdx;
		let runTokens = userTokens;
		while (runStart > 0 && historyMessages[runStart - 1].role === "user") {
			runStart--;
			runTokens += tokenAt(runStart);
		}
		if (runTokens < Math.min(historyBudget, physicalCeiling ?? Number.POSITIVE_INFINITY)) {
			pinStart = runStart;
			userTokens = runTokens;
		}
	}
	const sourceIds =
		historySourceIds && historySourceIds.length === historyMessages.length
			? historySourceIds
			: undefined;
	// A stale anchor pins the user messages and sends the ancient marker, so
	// their tokens are reserved from the physical ceiling (the pin also from the
	// soft budget). The marker estimate counts every message as dropped, an upper
	// bound on the marker actually built. When the pin alone does not fit, keep
	// main's anchored behaviour.
	const markerReserve =
		staleTurnStart >= 0 && latestUserIdx >= 0
			? countContentTokens(
					buildAncientMarker({
						droppedCount: historyMessages.length,
						threadId,
						threadSummary,
						summaryState,
						olderOmitted,
						firstId: sourceIds?.[0],
						lastId: sourceIds?.at(-1),
					}),
				)
			: 0;
	const pinReserve = userTokens + markerReserve;
	const staleAnchor =
		staleTurnStart >= 0 &&
		latestUserIdx >= 0 &&
		physicalCeiling !== undefined &&
		physicalCeiling - pinReserve > 0 &&
		historyBudget - userTokens > 0;

	if (historyMessages.length === 0) {
		return {
			ancientMarker: null,
			middleDigestMsg: null,
			recentMessages: [],
			pinnedUsers: [],
			pinnedUser: null,
			ancientDropped: 0,
			middleFolded: 0,
			recentKept: 0,
			tierTokens: { ancient: 0, middle: 0, recent: 0 },
			wireLegalOpener: true,
			middleSkipped: 0,
			olderOmitted,
			exceptions: [],
		};
	}
	const exceptions: TierException[] = [];

	// Compute per-tier budgets.
	// The ratios are applied to historyBudget directly. The ancient marker's
	// token cost is accounted for by the 5% ancient allocation. Since the
	// marker is typically ~60-200 tokens, the 5% of any reasonable historyBudget
	// (minimum ~500 for truncation to fire meaningfully) covers it.
	// The total allocated (65% + 30% + 5% = 100%) stays within historyBudget.
	const recentBudget = Math.floor(historyBudget * RECENT_RATIO);
	const middleBudget = Math.floor(historyBudget * MIDDLE_RATIO);

	// Precompute per-message token counts and suffix sums once (O(n)).
	// `suffixTokens[i]` is the total token cost of messages[i..end); it gives
	// the recent-tier cost for any candidate slice start in O(1), reused by the
	// backward-fill, the physical-window clamp, and the final `recentTokens`.
	const n = historyMessages.length;
	// Reuse the caller's precomputed counts when provided (identity-cached, no
	// re-tokenization); fall back to a live count only when aligned counts are
	// absent (legacy callers / tests).
	const msgTokenCounts =
		historyTokenCounts && historyTokenCounts.length === n
			? historyTokenCounts
			: historyMessages.map((m) => countContentTokens(m.content));
	const suffixTokens = new Array<number>(n + 1);
	suffixTokens[n] = 0;
	for (let i = n - 1; i >= 0; i--) {
		suffixTokens[i] = msgTokenCounts[i] + suffixTokens[i + 1];
	}
	// The current wakeup turn is held whole (the recent tier never starts past
	// it, and it clamps against the soft budget) only while that turn, the
	// pinned user messages and the ancient marker fit the physical ceiling. When
	// they do not, the trim runs as for a live anchor, down to the floor, against
	// the ceiling minus the pin and marker.
	const physicalForRecent = staleAnchor ? (physicalCeiling as number) - pinReserve : undefined;
	const holdCurrentTurn =
		staleAnchor && suffixTokens[staleTurnStart] <= (physicalForRecent as number);
	const recentHardCeiling = !staleAnchor
		? physicalCeiling
		: holdCurrentTurn
			? Math.min(physicalForRecent as number, historyBudget - userTokens)
			: physicalForRecent;

	// --- RECENT TIER ---
	let recentSliceStart = findHistoryBoundary(historyMessages, msgTokenCounts, recentBudget);

	// Re-assert the ≥2-message floor AFTER the wire-legal advance. The advance
	// loop and the no-user fallback only move the slice start FORWARD; on a tail
	// that ends in a trailing user message — the "Continue"/"bump" pattern that
	// ends a long autonomous run, leaving the tail as
	// [..., tool_call, tool_result, user] — the advance lands on that lone
	// trailing user message and leaves recentKept = 1, below the floor. The
	// physical clamp below cannot recover it: the short trailing message already
	// fits the ceiling, so the clamp's overflow guard is false and the clamp is a
	// no-op (and on the clamp-disabled path the clamp never runs at all). Pull the
	// start back to the floor here, then prefer a wire-legal opener the same way
	// the clamp's back-off does — walking back off a leading tool_result onto its
	// preceding tool_call. Backing up only ADDS messages (decreases the index), so
	// it can never re-violate the floor, and it is a pure function of message
	// roles so the drop count stays byte-stable across cold rebuilds.
	const floorStart = Math.max(0, n - Math.min(2, n));
	if (recentSliceStart > floorStart) {
		recentSliceStart = floorStart;
		while (recentSliceStart > 0 && historyMessages[recentSliceStart].role === "tool_result") {
			recentSliceStart--;
		}
	}

	// Physical-window clamp — the authoritative recent-tier ceiling and the
	// fix for the budget-bypass failure mode. The semantic anchor above can
	// resolve far before the backward-fill boundary (the backward scan
	// re-anchors at the latest historical user message). On a long tool-only
	// run within a single user turn, that pulls the ENTIRE tail into the recent
	// tier at full resolution: without a ceiling the middle tier never fires
	// (remainingBudgetForMiddle clamped to 0) and total context grows unbounded
	// turn over turn (observed live: ~280k tokens against a 200k window).
	//
	// The clamp is deliberately gated on `recentHardCeiling` (the PHYSICAL
	// window headroom) — NOT `historyBudget` (the soft target). Within a user
	// turn the anchored slice may exceed the soft budget while still fitting the
	// window; trimming there would move the anchor every turn and thrash the
	// cache (the rolling behavior the cache subsystem was redesigned away from).
	// Only when a single user turn's tool loop overflows the physical window do
	// we step the anchor forward, folding the older within-turn cycles into the
	// middle tier (mechanical fold, no summarization). In the runaway regime the
	// cache is already cold, so the one-time anchor step costs nothing.
	//
	// When the ceiling is undefined or non-positive (fixed costs alone exceed
	// the window — a degenerate tiny-window case), the clamp is disabled: there
	// is no headroom to clamp into and forcing a step would only thrash. The
	// semantic anchor + ≥2-message floor win, matching the pre-clamp behavior
	// the byte-stability invariant relies on. The clamp force-trims from the
	// FRONT so dropped messages cascade into the middle/ancient tiers; the
	// step/back-off mechanics are documented inline below.
	//
	// TRIGGER vs TARGET. The clamp TRIGGERS on the physical ceiling (only step
	// the anchor when a user turn genuinely overflows the window) but TARGETS
	// `recentBudget` (the soft 65% allocation). Trimming all the way back to the
	// 65% target — rather than just under the physical ceiling — is what frees
	// the remaining ~35% for the middle tier to FOLD the shed tail. If we only
	// trimmed to the ceiling, `remainingBudgetForMiddle = max(0, historyBudget −
	// recentTokens)` would clamp to 0, the middle tier would starve, and the
	// shed messages would drop straight to the ancient tier (recall lost)
	// instead of folding into a compressed action log (recall kept). The
	// physical-ceiling trigger preserves the cache-warm semantic anchor in the
	// normal regime; the soft-budget target preserves recall in the overflow
	// regime.
	if (recentHardCeiling !== undefined && recentHardCeiling <= 0) {
		// Degenerate: fixed costs alone exceed the window. The clamp is disabled
		// (see above) and the recent tier keeps its semantic anchor + floor.
		exceptions.push("nonpositive-hard-ceiling");
	}
	if (recentHardCeiling !== undefined && recentHardCeiling > 0) {
		const minFloor = Math.min(2, n);
		// Absolute floor: recentSliceStart may never advance past `maxStart`, so
		// at least `minFloor` messages always survive in the recent tier.
		const maxStart = Math.max(
			0,
			holdCurrentTurn ? Math.min(n - minFloor, staleTurnStart) : n - minFloor,
		);
		const clampTarget = Math.min(recentBudget, recentHardCeiling);
		if (suffixTokens[recentSliceStart] > recentHardCeiling) {
			// Step forward one message at a time while over budget. `suffixTokens`
			// is monotonically decreasing in the start index, so single-stepping
			// converges to the target just as a multi-skip would. `maxStart` caps
			// the advance so at least `minFloor` messages always survive.
			while (recentSliceStart < maxStart && suffixTokens[recentSliceStart] > clampTarget) {
				recentSliceStart++;
			}
			// Prefer a wire-legal opener. A leading `tool_result` opens the recent
			// tier mid-tool-pair; walking backward lands on its preceding
			// `tool_call`. Back-off only DECREASES the index (adds messages), so it
			// can re-inflate the recent tier — only take it while the result still
			// fits the physical ceiling. If backing off to a clean opener would
			// breach the ceiling, keep the `tool_result` opener: it is NOT fatal
			// (the driver's conversation-start invariant prepends a synthetic user
			// message and wraps the orphan result), and the ceiling is the hard
			// constraint that prevents context runaway. `wireLegalOpener` below
			// reports which case occurred.
			//
			// History: the previous implementation stripped tool_results by
			// advancing FORWARD with no floor guard, which ran the start index off
			// the end on a trailing-tool_result tail, leaving recentKept = 0/1 with
			// an empty recent tier. On a thinking-heavy thread (inflation shrinks
			// the soft budget, so the clamp trims aggressively) that starved the
			// agent of its own recent work and drove a re-derivation loop.
			if (staleAnchor && historyMessages[recentSliceStart].role === "tool_result") {
				// #1090: never open on a result whose call was folded while a legal
				// opener exists. Step forward past the call's results, so the call and
				// its results fold together and the rebuild still gets under target.
				// With no legal opener up to `maxStart`, back off onto the call
				// against the physical ceiling minus the pin (as main's back-off, which
				// does not count the marker), so the back-off keeps a call with its result.
				let next = recentSliceStart + 1;
				while (next <= maxStart && historyMessages[next].role === "tool_result") next++;
				if (next <= maxStart) {
					recentSliceStart = next;
				} else {
					while (
						recentSliceStart > 0 &&
						historyMessages[recentSliceStart].role === "tool_result" &&
						suffixTokens[recentSliceStart - 1] <= (physicalCeiling as number) - userTokens
					) {
						recentSliceStart--;
					}
				}
			} else {
				while (
					recentSliceStart > 0 &&
					historyMessages[recentSliceStart].role === "tool_result" &&
					suffixTokens[recentSliceStart - 1] <= recentHardCeiling
				) {
					recentSliceStart--;
				}
			}
		}
	}

	const recentMessages = historyMessages.slice(recentSliceStart) as LLMMessage[];
	const recentKept = recentMessages.length;
	const recentTokens = suffixTokens[recentSliceStart];
	// #1090: the latest user message always reaches the model in full. When the
	// stale-anchor clamp moved the recent tier past it, pin the original message
	// object (attachments and redaction intact) ahead of the recent tier.
	const pinnedUsers = staleAnchor
		? historyMessages.slice(
				pinStart,
				Math.max(pinStart, Math.min(latestUserIdx + 1, recentSliceStart)),
			)
		: [];
	let pinnedTokens = 0;
	for (let i = pinStart; i < pinStart + pinnedUsers.length; i++) pinnedTokens += tokenAt(i);
	const pinnedUser = pinnedUsers.at(-1) ?? null;
	if (recentTokens > historyBudget) {
		// The recent tier is allowed past the SOFT budget in two documented
		// cases; report which one instead of claiming a budget fit.
		exceptions.push(recentKept <= 2 ? "recent-floor" : "recent-anchor-over-soft-budget");
	}

	// --- MIDDLE TIER ---
	// Fold messages in [0, recentSliceStart) and select the most recent suffix
	// of folded lines that fits the middle budget. The selected suffix defines
	// the middle source range EXACTLY: the boundary is the first kept line's
	// `sourceStart`, never a reconstruction from summed counts (#481 — skipped
	// developer/system/cache roles used to shift that reconstruction earlier
	// than the selected lines, re-folding rejected lines into the digest and
	// undercounting the ancient range). The digest renders the selected lines
	// themselves; nothing is re-folded.
	//
	// The effective middle budget is reduced when the floor branch forced the
	// recent tier to exceed its nominal 65% allocation (e.g., 2 messages each
	// larger than the entire budget). Without this check, the middle tier would
	// add tokens on top of an already-overbudget recent tier and blow past the
	// historyBudget ceiling that the caller expects us to respect.
	const middleZoneEnd = recentSliceStart;
	let middleFolded = 0;
	let middleTokens = 0;
	let middleSkipped = 0;
	let middleSliceStart = 0; // boundary between ancient and middle
	let middleDigestContent: string | null = null;
	const remainingBudgetForMiddle = Math.min(
		middleBudget,
		Math.max(0, historyBudget - recentTokens - pinnedTokens),
	);
	const locatorTokens = sourceIds ? LOCATOR_TOKENS : 0;

	if (middleZoneEnd > 0 && remainingBudgetForMiddle > 0) {
		const allFolded = foldMessages(historyMessages, 0, middleZoneEnd);

		if (allFolded.length >= MIN_MIDDLE_LINES) {
			// Walk folded lines from the END (most recent within middle zone)
			// backward, accumulating until budget minus header is exhausted.
			const headerTokens = Math.ceil(
				buildMiddleHeader(middleZoneEnd, 0, threadId, sourceIds !== undefined).length / 4,
			);
			let accumulatedFoldedTokens = headerTokens;
			let keepFromIdx = allFolded.length;
			for (let fi = allFolded.length - 1; fi >= 0; fi--) {
				const lineTokens = allFolded[fi].tokens + locatorTokens;
				if (accumulatedFoldedTokens + lineTokens > remainingBudgetForMiddle) break;
				accumulatedFoldedTokens += lineTokens;
				keepFromIdx = fi;
			}
			// Only cut at a group start: a suffix opening on a continuation line
			// would claim a tool-cycle group whose earlier lines were rejected.
			while (keepFromIdx < allFolded.length && !allFolded[keepFromIdx].groupStart) {
				keepFromIdx++;
			}

			// Render, then verify the RENDERED digest still fits. The chars/4 line
			// estimate above can undercount dense content badly (identifiers,
			// numbers, paths tokenize near 1 token per 2-3 chars), so the first
			// candidate may overflow. Shrinking one group at a time re-encoded the
			// whole multi-KB digest per step — hundreds of full tiktoken passes on a
			// long thread (#677: ~40 s cold AND warm, since each candidate's bytes
			// are distinct). Rendered size shrinks as the kept suffix shrinks, so
			// bisect over the candidate group starts for the largest suffix that
			// fits: ~log2(groups) renders instead of O(groups).
			const candidates: number[] = [];
			for (let idx = keepFromIdx; allFolded.length - idx >= MIN_MIDDLE_LINES; idx++) {
				if (allFolded[idx].groupStart) candidates.push(idx);
			}
			const renderAt = (fromIdx: number) => {
				const kept = allFolded.slice(fromIdx);
				const start = kept[0].sourceStart;
				const skipped = listSkippedIndices(historyMessages, start, middleZoneEnd).length;
				const content = buildMiddleDigest(
					kept,
					middleZoneEnd - start,
					skipped,
					threadId,
					sourceIds,
				);
				const tokens = countContentTokens(content);
				return { start, skipped, content, tokens, fits: tokens <= remainingBudgetForMiddle };
			};
			let chosen: ReturnType<typeof renderAt> | undefined;
			if (candidates.length > 0) {
				const first = renderAt(candidates[0]);
				if (first.fits) {
					chosen = first;
				} else {
					// Invariant: candidates[lo] does not fit; search (lo, hi].
					let lo = 0;
					let hi = candidates.length - 1;
					const last = hi > lo ? renderAt(candidates[hi]) : undefined;
					if (last?.fits) {
						chosen = last;
						while (hi - lo > 1) {
							const mid = (lo + hi) >> 1;
							const r = renderAt(candidates[mid]);
							if (r.fits) {
								hi = mid;
								chosen = r;
							} else {
								lo = mid;
							}
						}
					}
				}
			}
			if (chosen) {
				middleSliceStart = chosen.start;
				middleFolded = middleZoneEnd - chosen.start;
				middleSkipped = chosen.skipped;
				middleTokens = chosen.tokens;
				middleDigestContent = chosen.content;
			}
		}
		if (middleFolded === 0) exceptions.push("middle-below-min-lines");
	}

	// When the middle tier doesn't fire, ALL messages before recentSliceStart
	// are ancient (completely dropped). When it does fire, only messages before
	// middleSliceStart are ancient.
	const ancientDropped = middleFolded > 0 ? middleSliceStart : middleZoneEnd;

	// --- ANCIENT MARKER ---
	let ancientMarker: LLMMessage | null = null;
	let ancientTokens = 0;
	if (ancientDropped > 0 || middleFolded > 0 || olderOmitted > 0) {
		const ancientContent = buildAncientMarker({
			droppedCount: ancientDropped,
			threadId,
			threadSummary,
			summaryState,
			olderOmitted,
			firstId: ancientDropped > 0 ? sourceIds?.[0] : undefined,
			lastId: ancientDropped > 0 ? sourceIds?.[ancientDropped - 1] : undefined,
		});
		ancientMarker = { role: "developer", content: ancientContent };
		ancientTokens = countContentTokens(ancientContent);
		// The 5% ancient allocation is a sizing ratio, not a clamp: the marker
		// is fixed text plus the summary. Report an overrun instead of hiding it.
		if (ancientTokens > Math.floor(historyBudget * ANCIENT_RATIO)) {
			exceptions.push("ancient-over-allocation");
		}
	}

	// --- MIDDLE DIGEST MESSAGE ---
	const middleDigestMsg: LLMMessage | null =
		middleDigestContent !== null ? { role: "developer", content: middleDigestContent } : null;

	// Wire-legal opener check.
	const wireLegalOpener = isWireLegalHistoryOpener(historyMessages, recentSliceStart);
	if (!wireLegalOpener) exceptions.push("non-wire-legal-opener");

	return {
		ancientMarker,
		middleDigestMsg,
		recentMessages: [...recentMessages],
		pinnedUsers,
		pinnedUser,
		ancientDropped,
		middleFolded,
		recentKept,
		tierTokens: { ancient: ancientTokens, middle: middleTokens, recent: recentTokens },
		wireLegalOpener,
		middleSkipped,
		olderOmitted,
		exceptions,
	};
}

// ---------------------------------------------------------------------------
// Message formatting
// ---------------------------------------------------------------------------

/**
 * Bounded, paged recovery route over the thread's persisted rows. `{m:<prefix>}`
 * locators resolve with an `id LIKE '<prefix>%'` lookup scoped to the thread;
 * bodies page through `substr` so payloads beyond the query tool's size cap
 * stay recoverable chunk by chunk.
 */
function recoveryHint(threadId: string): string {
	return `Recover a {m:<prefix>} source with: query "SELECT id, role, created_at, length(content) AS chars, json_quote(substr(content, 1, 4000)) AS body_json FROM messages WHERE thread_id = '${threadId}' AND id LIKE '<prefix>%'" (${EXACT_BODY_NOTE}; a body that is itself an offload pointer names where the full payload was stored).`;
}

/**
 * #482: recovery bodies are read through `json_quote(...)` so the query tool's
 * TSV framing (tab/newline separators) cannot collide with tabs or newlines in
 * the stored content. Each page decodes as one JSON string literal; pages
 * concatenate to the exact stored text.
 */
export const EXACT_BODY_NOTE =
	"the body is a JSON string literal: JSON-decode it for the exact stored text; advance substr's start by 4000 to page longer bodies";

function buildMiddleHeader(
	messageCount: number,
	skippedCount: number,
	threadId: string,
	withLocators: boolean,
): string {
	// `[read] <path> lines A-B` action lines below are a MAP of what was already
	// examined, not the file contents — the bodies were dropped (they go stale as
	// files are edited). A re-read returns the CURRENT file; the historical read
	// output is the stored row the line's locator points at.
	const skipped =
		skippedCount > 0
			? ` ${skippedCount} developer/system entries in this range are not shown.`
			: "";
	const recovery = withLocators
		? recoveryHint(threadId)
		: `For full content: query "SELECT id, role, created_at, json_quote(substr(content, 1, 4000)) AS body_json FROM messages WHERE thread_id = '${threadId}' AND deleted = 0 ORDER BY created_at, id LIMIT 50 OFFSET 0" (page with OFFSET; ${EXACT_BODY_NOTE}).`;
	return `[Compressed history: ${messageCount} messages folded into lossy action summaries.${skipped} [read] lines are a map of prior reads, not file contents — read(<path>, offset, limit) shows the file as it is NOW, which may differ from the historical output. ${recovery}]`;
}

function buildMiddleDigest(
	foldedLines: FoldedLine[],
	messageCount: number,
	skippedCount: number,
	threadId: string,
	sourceIds: ReadonlyArray<string | null> | undefined,
): string {
	const header = buildMiddleHeader(messageCount, skippedCount, threadId, sourceIds !== undefined);
	// Collapse consecutive identical action lines (e.g. a tight re-read loop)
	// into one `… ×N` line before rendering. Pure + deterministic, so the digest
	// stays byte-stable across cold rebuilds. Each line carries the locator of
	// its group's first source row (a collapsed run carries its first and last).
	const body = dedupeFoldedLines(foldedLines.filter((line) => line.text.length > 0))
		.map((line) => {
			if (!sourceIds) return line.text;
			const first = formatSourceLocator(sourceIds[line.sourceStart]);
			const lastStartIdx = findLastGroupStart(foldedLines, line);
			const last =
				lastStartIdx !== line.sourceStart ? formatSourceLocator(sourceIds[lastStartIdx]) : null;
			return last && last !== first ? `${line.text} ${first}..${last}` : `${line.text} ${first}`;
		})
		.join("\n");
	return `${header}\n\n${body}`;
}

/** Source start of the LAST group merged into a (possibly collapsed) line. */
function findLastGroupStart(all: FoldedLine[], merged: FoldedLine): number {
	let last = merged.sourceStart;
	for (const l of all) {
		if (l.sourceStart >= merged.sourceStart && l.sourceEnd <= merged.sourceEnd) {
			last = Math.max(last, l.sourceStart);
		}
	}
	return last;
}

function buildAncientMarker(args: {
	droppedCount: number;
	threadId: string;
	threadSummary?: string;
	summaryState?: string;
	olderOmitted: number;
	firstId?: string | null;
	lastId?: string | null;
}): string {
	const { droppedCount, threadId, threadSummary, summaryState, olderOmitted, firstId, lastId } =
		args;
	const stateNote = summaryState ? ` (${summaryState})` : "";
	const summarySection = threadSummary
		? `\n\nRolling summary (lossy, not a complete record${stateNote}):\n${threadSummary}`
		: summaryState
			? `\n\nNo thread summary is available${stateNote}.`
			: "";
	const omitted =
		olderOmitted > 0
			? ` ${olderOmitted} older messages exceeded the history load cap and were not loaded.`
			: "";
	const range =
		firstId && lastId ? ` (${formatSourceLocator(firstId)}..${formatSourceLocator(lastId)})` : "";
	const recovery = `Page it: query "SELECT id, role, created_at, length(content) FROM messages WHERE thread_id='${threadId}' AND deleted=0 ORDER BY created_at, id LIMIT 100 OFFSET 0"; read one: query "SELECT json_quote(substr(content, 1, 4000)) AS body_json FROM messages WHERE thread_id='${threadId}' AND id LIKE '<prefix>%'" (${EXACT_BODY_NOTE}).`;

	if (droppedCount === 0) {
		// No ancient messages — the marker just introduces the middle tier.
		return `[Context note: Earlier messages were compressed to fit the context window; folded recent actions follow.${omitted} ${recovery}]${summarySection}`;
	}

	return `[Context note: ${droppedCount} earlier messages were truncated to fit the context window${range}; folded recent actions follow.${omitted} ${recovery}]${summarySection}`;
}
