import type { Database } from "bun:sqlite";
import { findThreadAgentIdById, listLiveMainSenderUserMessagesByThread } from "@bound/core";
import { countContentTokens } from "@bound/shared";
import { EXACT_BODY_NOTE, formatSourceLocator } from "./progressive-fidelity/tier-allocation";

/** Upper bound in UTF-16 code units; a smaller token budget can cut it earlier. */
export const ERRAND_PIN_MAX_CHARS = 32_000;

interface ErrandRow {
	id: string;
	content: string;
	created_at: string;
}

interface BuildErrandPinParams {
	threadId: string;
	errand: ErrandRow;
	previous?: ErrandRow;
	queryAvailable: boolean;
	tokenBudget: number;
}

function queryRoute(threadId: string, id: string): string {
	const literal = (s: string) => `'${s.replaceAll("'", "''")}'`;
	return `query: "SELECT json_quote(substr(content, 1, 4000)) AS body_json FROM messages WHERE thread_id = ${literal(threadId)} AND id = ${literal(id)} AND deleted = 0" (${EXACT_BODY_NOTE})`;
}

/** Fit the exact rendered bytes, including the header and optional recovery hint. */
export function buildErrandPin(
	params: BuildErrandPinParams,
): { content: string; tokens: number } | null {
	const { threadId, errand, previous, queryAvailable, tokenBudget } = params;
	if (tokenBudget <= 0) return null;
	const total = errand.content.length;
	const render = (end: number) => {
		const last = errand.content.charCodeAt(end - 1);
		const next = errand.content.charCodeAt(end);
		if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end--;
		const clipped = end < total;
		const header = `[Errand pinned: current instructions from the dispatching agent (${formatSourceLocator(errand.id)}, sent ${errand.created_at}). History around them was compressed.]`;
		const lines = [header, "", "<errand>", errand.content.slice(0, end), "</errand>"];
		if (clipped) {
			const recovery = queryAvailable
				? ` Recover the full text with ${queryRoute(threadId, errand.id)}.`
				: " No recovery tool is available in this turn.";
			lines.push("", `[Errand cut at ${end} of ${total} characters.${recovery}]`);
		}
		if (previous) {
			lines.push(
				"",
				`[Earlier errands were superseded by the one above: ${formatSourceLocator(previous.id)} was the most recent prior errand.]`,
			);
		}
		const content = lines.join("\n");
		return { content, tokens: countContentTokens(content) };
	};

	let hi = Math.min(total, ERRAND_PIN_MAX_CHARS);
	const full = render(hi);
	if (full.tokens <= tokenBudget) return full;
	let best = render(0);
	if (best.tokens > tokenBudget) return null;
	// Prefix token counts can fluctuate at merge boundaries. Keep only verified
	// candidates; we need a fitting prefix, not proof it is the longest possible.
	let lo = 0;
	while (hi - lo > 1) {
		const mid = (lo + hi) >> 1;
		const candidate = render(mid);
		if (candidate.tokens <= tokenBudget) {
			lo = mid;
			best = candidate;
		} else {
			hi = mid;
		}
	}
	return best;
}

/** Read the current errand even when Stage 1's history load cap omitted its row. */
export function loadCurrentErrand(db: Database, threadId: string) {
	if (!findThreadAgentIdById(db, threadId)?.agent_id) return null;
	const rows = listLiveMainSenderUserMessagesByThread(db, threadId);
	const errand = rows.at(-1);
	return errand ? { errand, previous: rows.at(-2) } : null;
}
