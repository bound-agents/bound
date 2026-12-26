/**
 * `clearStaleSummary` and `readSummaryInput` as v0.0.349 shipped them, to test
 * what a host that has not upgraded makes of a row written by this build (#914).
 * Do not update this copy.
 */
import type { Database } from "bun:sqlite";
import {
	findFirstMessageIdByThreadAndRole,
	findFirstRedactedMessageCreatedAt,
	findMessageById,
	findThreadById,
	listThreadFactsWrittenSince,
	REDACTED_CONTENT,
	readRedactionMark,
	updateRow,
	withTx,
} from "@bound/core";
import type { Thread } from "@bound/shared";
import { cascadeDeleteEdges } from "../graph-queries";

const SUPERSEDE = { supersede: true };

function coversRedactions(recorded: string | null, current: string | null): boolean {
	if (current === null || recorded === current) return true;
	if (recorded === null || recorded.startsWith("#") || current.startsWith("#")) return false;
	const known = new Set(recorded.split(","));
	return current.split(",").every((id) => known.has(id));
}

function readSummaryInput(thread: Thread): { through: string | null; redactions: string | null } {
	let coverage: { throughCreatedAt?: string | null; redactions?: string | null } | null = null;
	try {
		coverage = thread.summary_coverage ? JSON.parse(thread.summary_coverage) : null;
	} catch {
		// Unreadable coverage records no redactions, so any redaction rejects the summary.
	}
	return {
		through: coverage?.throughCreatedAt ?? thread.summary_through,
		redactions: coverage?.redactions ?? null,
	};
}

function isStoredSummaryUsable(db: Database, thread: Thread): boolean {
	const { through, redactions } = readSummaryInput(thread);
	return coversRedactions(redactions, readRedactionMark(db, thread.id, through));
}

export function clearStaleSummaryV0349(db: Database, threadId: string, siteId: string): boolean {
	const thread: Thread | null = findThreadById(db, threadId);
	if (!thread || isStoredSummaryUsable(db, thread)) return false;
	withTx(db, () => {
		const titleFromRedacted = [
			findFirstMessageIdByThreadAndRole(db, threadId, "user"),
			findFirstMessageIdByThreadAndRole(db, threadId, "assistant"),
		].some((id) => id !== null && findMessageById(db, id)?.content === REDACTED_CONTENT);
		updateRow(
			db,
			"threads",
			threadId,
			{
				summary: null,
				summary_through: null,
				summary_model_id: null,
				summary_coverage: null,
				...(thread.title !== null && titleFromRedacted && { title: null }),
			},
			siteId,
			SUPERSEDE,
		);
		const since = findFirstRedactedMessageCreatedAt(db, threadId);
		if (since === null) return;
		for (const memory of listThreadFactsWrittenSince(db, threadId, since)) {
			updateRow(
				db,
				"semantic_memory",
				memory.id,
				{ value: REDACTED_CONTENT, deleted: 1 },
				siteId,
				SUPERSEDE,
			);
			if (memory.deleted !== 1) cascadeDeleteEdges(db, memory.key, siteId, memory.agent_id);
		}
	});
	return true;
}
