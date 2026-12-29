import type { Message } from "@bound/shared";
import { extractToolUseIds } from "../tool-pair-sanitize";
import { answeredCall } from "../tool-pair-sanitize/sanitize";

/** Marks a purge record whose results were paired by `pairResults`. Older records have no mark. */
export const ORDER_PAIRING = "order";

/** Which call each result answers, and the results of each call. */
export interface ResultPairs {
	callOf: Map<string, string>;
	resultsOf: Map<string, string[]>;
}

export interface CurrentResultPairs extends ResultPairs {
	/**
	 * The unnamed results that may answer one of `calls` because other calls share its ID. A purge at
	 * row index `purgedAt` ignores calls stored after it, so it never hides the results of later work.
	 */
	mayAnswer(calls: Iterable<string>, purgedAt?: number): string[];
}

function group(callOf: Map<string, string>): ResultPairs {
	const resultsOf = new Map<string, string[]>();
	for (const [result, call] of callOf) {
		const siblings = resultsOf.get(call);
		if (siblings) siblings.push(result);
		else resultsOf.set(call, [result]);
	}
	return { callOf, resultsOf };
}

/** A call that declares a reused ID, or an unnamed result with that ID. */
interface Step {
	id: string;
	at: number;
	/** `named`: a call with a result that names it, so an unnamed one is not expected to be its own. */
	kind: "call" | "named" | "result";
}

/**
 * The results among `steps` that may answer a call in `purged`, if each was stored after its call.
 *
 * While every call has at most one result, all calls so far are answered once there are as many
 * results as calls. Until then any result after a call may be its own. A result that comes when no
 * results as calls. Until then any result after a call may be its own. A result that comes when no
 * call is open shows that an earlier call was answered twice, or that a later call's result was
 * stored before that call. Then nothing before it is certain: every result before a purged call that
 * comes after such a result may be the purged call's own.
 */
function candidates(steps: ReadonlyArray<Step>, purged: ReadonlySet<string>): string[] {
	let open = 0;
	let surplus = -1;
	// The first surplus. Also one before every call: if it is the first call's, each later result may
	// be the next call's, stored before that call.
	let firstSurplus = -1;
	for (const [n, { kind }] of steps.entries()) {
		if (kind === "call") open++;
		else if (kind === "result" && open === 0) {
			surplus = n;
			if (firstSurplus < 0) firstSurplus = n;
		} else if (kind === "result") open--;
	}
	// Results before this index may have been stored before a purged call that they answer.
	let early = -1;
	if (firstSurplus >= 0) {
		for (const [n, { id, kind }] of steps.entries()) {
			if (kind === "call" && n > firstSurplus && purged.has(id)) early = n;
		}
	}
	const found: string[] = [];
	open = 0;
	let anyCall = false;
	let hiding = false;
	for (const [n, { id, kind }] of steps.entries()) {
		if (kind !== "result") {
			anyCall = true;
			if (kind === "call") open++;
			if (purged.has(id) && (kind === "call" || n < surplus)) hiding = true;
			continue;
		}
		// A result before every call with its ID may be anyone's.
		if (hiding || !anyCall || n < early) found.push(id);
		if (open > 0) open--;
		if (open === 0 && n >= surplus) hiding = false;
	}
	return found;
}

/**
 * Pairs each `tool_result` with at most one `tool_call`:
 *   1. A result that names its call (#1016) goes to that call, or to none if it is absent (#1028).
 *   2. An unnamed result whose ID several calls share goes to the nearest earlier call that is still
 *      open, else to the nearest earlier call with the ID, else to none. This is only a guess, so a
 *      purge of a call also hides `mayAnswer`.
 *   3. Any other result goes to the call that declares its ID, else to the nearest earlier call
 *      (rows that predate stored content blocks have no ID).
 */
export function pairResults(messages: ReadonlyArray<Message>): CurrentResultPairs {
	const useIdsOf = new Map<string, string[]>();
	const callByUseId = new Map<string, string>();
	const reused = new Set<string>();
	const hasNamedResult = new Set<string>();
	const key = (call: string, useId: string | null) => `${call}\0${useId}`;
	for (const m of messages) {
		const named = answeredCall(m);
		if (named !== null) hasNamedResult.add(key(named, m.tool_name));
		if (m.role !== "tool_call") continue;
		const useIds = [...new Set(extractToolUseIds(m.content))];
		useIdsOf.set(m.id, useIds);
		for (const useId of useIds) {
			if (callByUseId.has(useId)) reused.add(useId);
			callByUseId.set(useId, m.id);
		}
	}

	const callOf = new Map<string, string>();
	const stepsOf = new Map<string, Step[]>([...reused].map((useId) => [useId, []]));
	const openCalls = new Map<string, string[]>([...reused].map((useId) => [useId, []]));
	const latestByUseId = new Map<string, string>();
	let nearest: string | undefined;
	for (const [at, m] of messages.entries()) {
		if (m.role === "tool_call") {
			nearest = m.id;
			for (const useId of useIdsOf.get(m.id) ?? []) {
				latestByUseId.set(useId, m.id);
				const kind = hasNamedResult.has(key(m.id, useId)) ? "named" : "call";
				stepsOf.get(useId)?.push({ id: m.id, at, kind });
				if (kind === "call") openCalls.get(useId)?.push(m.id);
			}
			continue;
		}
		if (m.role !== "tool_result") continue;
		const named = answeredCall(m);
		let call: string | undefined;
		if (named !== null) call = useIdsOf.has(named) ? named : undefined;
		else if (m.tool_name && reused.has(m.tool_name)) {
			stepsOf.get(m.tool_name)?.push({ id: m.id, at, kind: "result" });
			call = openCalls.get(m.tool_name)?.pop() ?? latestByUseId.get(m.tool_name);
		} else call = (m.tool_name ? callByUseId.get(m.tool_name) : undefined) ?? nearest;
		if (call !== undefined) callOf.set(m.id, call);
	}

	const mayAnswer = (calls: Iterable<string>, purgedAt = messages.length): string[] => {
		const purged = new Set(calls);
		const useIds = new Set([...purged].flatMap((call) => useIdsOf.get(call) ?? []));
		return [...useIds].flatMap((useId) => {
			const steps = stepsOf.get(useId) ?? [];
			const later = steps.findIndex((step) => step.kind !== "result" && step.at > purgedAt);
			return candidates(later < 0 ? steps : steps.slice(0, later), purged);
		});
	};
	return { ...group(callOf), mayAnswer };
}

/**
 * The pairing before #1028, for purge records stored then: an unnamed result goes to the last call
 * that declares its ID, and a result whose ID no call declares goes to the nearest earlier call.
 */
export function pairResultsByLastCall(messages: ReadonlyArray<Message>): ResultPairs {
	const callIds = new Set<string>();
	const callByUseId = new Map<string, string>();
	for (const m of messages) {
		if (m.role !== "tool_call") continue;
		callIds.add(m.id);
		for (const useId of extractToolUseIds(m.content)) callByUseId.set(useId, m.id);
	}
	const callOf = new Map<string, string>();
	let nearest: string | undefined;
	for (const m of messages) {
		if (m.role === "tool_call") nearest = m.id;
		if (m.role !== "tool_result") continue;
		const declaring = m.tool_name ? callByUseId.get(m.tool_name) : undefined;
		const named = declaring === undefined ? null : answeredCall(m);
		if (named !== null && !callIds.has(named)) continue;
		const call = named ?? declaring ?? nearest;
		if (call !== undefined) callOf.set(m.id, call);
	}
	return group(callOf);
}
