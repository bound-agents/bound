import type { LLMMessage } from "@bound/llm";

/** A token source that calculates a count only when the boundary scan reaches a message. */
export type HistoryTokenCounter = (message: LLMMessage, index: number) => number;

/**
 * Find the same history slice boundary used by binary and tiered truncation.
 * Token accounting remains with each caller: counts may be precomputed or
 * calculated lazily by the caller-provided counter.
 */
export function findHistoryBoundary(
	historyMessages: ReadonlyArray<LLMMessage>,
	tokenCounts: ReadonlyArray<number> | HistoryTokenCounter,
	historyBudget: number,
): number {
	const n = historyMessages.length;
	let accumulatedTokens = 0;
	let sliceStart = n;
	for (let i = n - 1; i >= 0; i--) {
		const msgTokens =
			typeof tokenCounts === "function" ? tokenCounts(historyMessages[i], i) : tokenCounts[i];
		if (accumulatedTokens + msgTokens > historyBudget) break;
		accumulatedTokens += msgTokens;
		sliceStart = i;
	}

	sliceStart = Math.min(sliceStart, Math.max(0, n - 2));
	const preAdvanceStart = sliceStart;
	while (sliceStart < n && historyMessages[sliceStart].role !== "user") sliceStart++;

	if (sliceStart >= n) {
		for (let i = n - 1; i >= 0; i--) {
			if (historyMessages[i].role === "user") return i;
		}
		sliceStart = preAdvanceStart;
		while (sliceStart < n && historyMessages[sliceStart].role === "tool_result") sliceStart++;
	}
	return sliceStart;
}

/**
 * #1090: the start of the current turn when the latest `user` message is a
 * stale anchor, or -1. The anchor is stale only when its turn has ended: a
 * finished `assistant` reply (no tool call after it) is followed by a
 * `developer` wakeup. The latest such wakeup starts the current turn. A
 * notification or loop-guard warning during an active turn follows a
 * `tool_result`, not a finished reply, so it leaves the anchor live.
 * `skipTrailingDevelopers` ignores the trailing developer run (the volatile
 * tail on an assembled frame).
 */
export function findStaleAnchorTurnStart(
	messages: ReadonlyArray<LLMMessage>,
	skipTrailingDevelopers = false,
): number {
	let end = messages.length;
	if (skipTrailingDevelopers) while (end > 0 && messages[end - 1].role === "developer") end--;
	for (let i = end - 1; i > 0; i--) {
		const role = messages[i].role;
		if (role === "user") return -1;
		if (role !== "developer") continue;
		let j = i - 1;
		while (j >= 0 && messages[j].role === "developer") j--;
		if (j < 0 || messages[j].role !== "assistant") continue;
		for (let k = j - 1; k >= 0; k--) if (messages[k].role === "user") return i;
		return -1;
	}
	return -1;
}

/** Whether a retained history suffix has a provider-legal opening message. */
export function isWireLegalHistoryOpener(
	historyMessages: ReadonlyArray<LLMMessage>,
	sliceStart: number,
): boolean {
	const message = historyMessages[sliceStart];
	return (
		message === undefined ||
		message.role === "user" ||
		message.role === "developer" ||
		message.role === "system" ||
		message.role === "assistant" ||
		message.role === "tool_call"
	);
}
