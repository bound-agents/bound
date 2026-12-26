/**
 * `clearStaleSummary` and `readSummaryInput` as v0.0.349 shipped them, to test
 * what a host that has not upgraded makes of a row written by this build (#914).
 * Do not update this copy. Its two queries are inlined because core no longer has them (#917).
 */
import type { Database } from "bun:sqlite";
import {
	findFirstMessageIdByThreadAndRole,
	findMessageById,
	findThreadById,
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
		const first = db
			.query(
				"SELECT created_at FROM messages WHERE thread_id = ? AND content = '[redacted]' ORDER BY created_at LIMIT 1",
			)
			.get(threadId) as { created_at: string } | null;
		if (first === null) return;
		const facts = db
			.query(
				"SELECT id, key, agent_id, deleted FROM semantic_memory WHERE key >= ? AND key < ? AND source = ? AND modified_at >= ? AND (deleted = 0 OR value != '[redacted]')",
			)
			.all(
				`thread_${threadId}_fact_`,
				`thread_${threadId}_fact\``,
				threadId,
				first.created_at,
			) as Array<{ id: string; key: string; agent_id: string | null; deleted: number | null }>;
		for (const memory of facts) {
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
