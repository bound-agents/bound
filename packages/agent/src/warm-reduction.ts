/**
 * Warm-path halves of the shared warm/cold reduction contract (#483, #484).
 *
 * Cold assembly projects persisted rows through Stage 5b content
 * substitution and Stage 7 tiering. A warm turn reuses that projection and
 * appends delta rows; these helpers make the appended delta obey the same
 * capability policy and report the warm turn's reductions in the same
 * `ContextReductionReport` vocabulary cold uses.
 */

import type { Database } from "bun:sqlite";
import type { BackendCapabilities, LLMMessage } from "@bound/llm";
import type { ContextReductionReport } from "@bound/shared";
import {
	createInlineImageBudget,
	type InlineImageBudget,
	substituteUnsupportedBlocks,
} from "./content-substitution";
import { getMessageSourceId, recordMessageSourceId } from "./source-locator";
import type { ReadCaller } from "./task-ownership";

/**
 * Charge images already inline in the carried (cached) prefix against the
 * request-wide budget, so a warm delta cannot push the aggregate past the
 * provider's request-body limit that cold assembly enforces across history.
 */
function chargeCarriedImages(budget: InlineImageBudget, carried: ReadonlyArray<LLMMessage>): void {
	for (const msg of carried) {
		if (!Array.isArray(msg.content)) continue;
		for (const block of msg.content as unknown as Array<Record<string, unknown>>) {
			if (block?.type !== "image") continue;
			const source = block.source as { type?: string; data?: unknown } | undefined;
			if (source?.type === "base64" && typeof source.data === "string") {
				budget.admitted++;
				budget.remainingBytes -= source.data.length;
			}
		}
	}
}

/**
 * Apply cold Stage 5b's capability policy to warm DELTA messages only. Carried
 * messages were substituted when first projected and are never re-substituted
 * (repeated lossy substitution would drift cached bytes). Walks newest-first
 * like cold so the newest images win the shared budget. Substituted messages
 * keep their source-row locator.
 */
export function substituteWarmDelta(params: {
	delta: LLMMessage[];
	carried: ReadonlyArray<LLMMessage>;
	targetCapabilities: BackendCapabilities | undefined;
	db: Database;
	caller: ReadCaller;
}): { messages: LLMMessage[]; substituted: number } {
	const { delta, carried, targetCapabilities, db, caller } = params;
	if (!targetCapabilities || delta.length === 0) return { messages: delta, substituted: 0 };
	// Only a request without any carried images can use cold's single-image
	// exception. A warm turn cannot admit that exception a second time.
	const imageBudget = createInlineImageBudget();
	chargeCarriedImages(imageBudget, carried);
	const out = delta.slice();
	let substituted = 0;
	for (let i = delta.length - 1; i >= 0; i--) {
		const msg = delta[i];
		const next = substituteUnsupportedBlocks({ msg, targetCapabilities, db, caller, imageBudget });
		if (next !== msg) {
			substituted++;
			recordMessageSourceId(next, getMessageSourceId(msg));
		}
		out[i] = next;
	}
	return { messages: out, substituted };
}

export function buildWarmReductionReport(params: {
	cachedReduction: ContextReductionReport | undefined;
	storedMessageCount: number;
	deltaMessages: number;
	deltaSubstituted: number;
	stubbedToolResults: number;
	thinkingStripped: number;
	effectiveTarget: number;
	fixedCostTokens: number;
}): ContextReductionReport {
	const cold = params.cachedReduction;
	const exceptions = [...(cold?.exceptions ?? [])];
	const compacted = params.stubbedToolResults > 0 || params.thinkingStripped > 0;
	return {
		path: "warm",
		reason: compacted ? "warm-compacted" : "warm-under-target",
		retrievedRows: (cold?.retrievedRows ?? 0) + params.deltaMessages,
		retrievalCapOmitted: cold?.retrievalCapOmitted ?? 0,
		...(cold?.tiers ? { tiers: cold.tiers } : {}),
		...(cold?.summaryState ? { summaryState: cold.summaryState } : {}),
		warm: {
			stubbedToolResults: params.stubbedToolResults,
			thinkingStripped: params.thinkingStripped,
			deltaMessages: params.deltaMessages,
			deltaSubstituted: params.deltaSubstituted,
		},
		fixedCostTokens: params.fixedCostTokens,
		effectiveTarget: params.effectiveTarget,
		exceptions,
	};
}
