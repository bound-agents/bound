/**
 * Purge substitution. See `index.ts` for the architectural
 * rationale and post-condition contract.
 */

import type { Message } from "@bound/shared";
import {
	ORDER_PAIRING,
	pairResults,
	pairResultsByLastCall,
	type ResultPairs,
} from "./pair-results";

export interface SubstitutePurgedMessagesParams {
	messages: ReadonlyArray<Message>;
	/** Used as `thread_id` on the synthesized summary developer messages. */
	threadId: string;
}

interface PurgeGroup {
	ids: Set<string>;
	summary: string;
	/** Stored since #1028, when the tool and this stage began to pair unnamed results by order. */
	byOrder: boolean;
	/** Row index of the purge record. */
	at: number;
}

/**
 * Replace purge-targeted messages with summary developer stubs.
 * Pure function. Does not mutate input.
 */
export function substitutePurgedMessages(params: SubstitutePurgedMessagesParams): Message[] {
	const { messages, threadId } = params;

	// 1. Collect purge groups from `role: "purge"` messages. Malformed
	//    metadata is silently skipped (the row is still dropped below
	//    via `purgeMessageIds`).
	const purgeMessages = messages.filter((m) => m.role === "purge");
	const purgeIdToSummary = new Map<string, string>();
	const purgeGroups: PurgeGroup[] = [];
	for (const [at, purgeMsg] of messages.entries()) {
		if (purgeMsg.role !== "purge") continue;
		try {
			const purgeData = JSON.parse(purgeMsg.content);
			const targetIds: string[] = purgeData.target_ids ?? [];
			const summary: string = purgeData.summary ?? "Messages purged from conversation";
			if (targetIds.length > 0) {
				const group: PurgeGroup = {
					ids: new Set(targetIds),
					summary,
					byOrder: purgeData.pairing === ORDER_PAIRING,
					at,
				};
				purgeGroups.push(group);
				for (const id of targetIds) {
					purgeIdToSummary.set(id, summary);
				}
			}
		} catch {
			// Malformed purge metadata — skip silently.
		}
	}

	// 2. Pair tool results with their calls for symmetric expansion. The
	//    wire-protocol contract requires ALL halves of a pair purge
	//    together: a tool_call can carry N tool_use blocks and therefore
	//    own N tool_results. See `pairResults` for the rules.
	//
	//    A record stored before #1028 also keeps the rule of its time.
	//    What it hid must stay hidden, also where that rule took another
	//    call's result with a reused ID.
	const pairs = pairResults(messages);
	const olderPairs = purgeGroups.some((group) => !group.byOrder)
		? pairResultsByLastCall(messages)
		: null;

	// 3. Symmetric expansion — purging any member of a pair group drops
	//    the rest too: a purged tool_call takes ALL its results, and a
	//    purged tool_result takes its call (which takes the sibling
	//    results, completing the closure in this same pass). A purged
	//    call also takes every result that may be its own. The older
	//    rule sees only the listed rows, or it would spread from those.
	for (const group of purgeGroups) {
		const listed = [...group.ids];
		const close = ({ callOf, resultsOf }: ResultPairs, ids: string[]) => {
			for (const id of ids) {
				const call = callOf.get(id) ?? id;
				for (const member of [id, call, ...(resultsOf.get(call) ?? [])]) {
					if (group.ids.has(member)) continue;
					group.ids.add(member);
					purgeIdToSummary.set(member, group.summary);
				}
			}
		};
		if (!group.byOrder && olderPairs) close(olderPairs, listed);
		close(pairs, [...listed, ...pairs.mayAnswer(listed, group.at)]);
	}

	// 4. Walk messages and emit either the original or a summary
	//    stub at the first occurrence of each purge group.
	const output: Message[] = [];
	const processedPurgeGroups = new Set<number>();
	const purgeMessageIds = new Set(purgeMessages.map((m) => m.id));

	for (const msg of messages) {
		if (purgeMessageIds.has(msg.id)) continue; // drop the purge metadata rows

		// Use `.has()` not `.get() truthy` — an empty-string summary
		// is a valid (if uninformative) purge target and must still
		// drop the message. Pre-extraction, the inline check was
		// `if (purgedSummary)` which silently skipped the purge when
		// the agent passed `summary: ""`. fast-check property P3
		// surfaced this latent bug.
		if (purgeIdToSummary.has(msg.id)) {
			const groupIndex = purgeGroups.findIndex((g) => g.ids.has(msg.id));
			if (groupIndex !== -1 && !processedPurgeGroups.has(groupIndex)) {
				const group = purgeGroups[groupIndex];
				processedPurgeGroups.add(groupIndex);
				output.push({
					id: `purge-summary-${groupIndex}`,
					thread_id: threadId,
					role: "developer",
					content: `(purged ${group.ids.size} messages — agent-authored summary, unverified; verify against source tables before relying) ${group.summary}`,
					model_id: null,
					tool_name: null,
					created_at: msg.created_at,
					modified_at: msg.modified_at,
					host_origin: "local",
					deleted: 0,
					exit_code: null,
					metadata: null,
				});
			}
			continue; // skip the purged message (and subsequent group members)
		}

		output.push(msg);
	}

	return output;
}
