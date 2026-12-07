/**
 * #482: identity-keyed registry from an in-memory `LLMMessage` to the
 * persisted `messages.id` it was projected from.
 *
 * `LLMMessage` carries no row id, yet reduced history (warm stubs, middle
 * digest lines, ancient-range markers) must point back at the EXACT retained
 * row — a tool `call_id` can be reused across turns, so a `tool_name` lookup
 * alone can select a newer row with the same id. Both projection sites (cold
 * Stage 5/5b and the warm delta converter) record the source id here; reducers
 * read it back. A WeakMap keeps this free of lifetime management: the entry
 * disappears with the message object.
 */

import type { LLMMessage } from "@bound/llm";

const sourceIds = new WeakMap<LLMMessage, string>();

export function recordMessageSourceId(msg: LLMMessage, id: string | null | undefined): void {
	if (id) sourceIds.set(msg, id);
}

export function getMessageSourceId(msg: LLMMessage): string | undefined {
	return sourceIds.get(msg);
}
