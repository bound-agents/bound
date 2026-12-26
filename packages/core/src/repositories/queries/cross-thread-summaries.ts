import type { Database } from "bun:sqlite";
import type { NotNull } from "kysely";
import { queryBuilder, withRows } from "../../query-builder";
import { isStoredSummaryUsable } from "../threads";

/**
 * Cross-table read: sibling thread summaries for cross-thread injection (#178).
 * Distinct from `listRecentThreadsWithMessages` (which feeds the metadata-only
 * `buildCrossThreadDigest`): this query returns the summary *content* and
 * `summary_through`, filtered to threads whose summary was written within the
 * recency window.
 */

/** One sibling thread's summary content for cross-thread injection. */
export interface CrossThreadSummaryRow {
	id: string;
	title: string | null;
	summary: string;
	summary_through: string;
	last_message_at: string;
	/** The aux identity that ran the thread, or null for the main agent. */
	agent_id: string | null;
}

/**
 * The 5 most recently active live sibling threads (excluding `excludeThreadId`)
 * that have a non-null summary whose `summary_through` is at or after
 * `recencyCutoff` (an ISO-8601 timestamp). Ordered `last_message_at DESC LIMIT 5`.
 *
 * Threads with zero messages are excluded even if they carry a summary (same
 * gate as `listRecentThreadsWithMessages`), and so are summaries that may
 * repeat text redacted since they were written (#909).
 *
 * @param recencyCutoff ISO-8601 timestamp; only threads whose
 *   `summary_through >= recencyCutoff` are returned. Callers compute this
 *   as `now - 24h`.
 */
export function listCrossThreadSummaries(
	db: Database,
	userId: string,
	excludeThreadId: string,
	recencyCutoff: string,
): CrossThreadSummaryRow[] {
	return withRows(
		db,
		queryBuilder
			.selectFrom("threads")
			.select([
				"id",
				"title",
				"summary",
				"summary_through",
				"last_message_at",
				"agent_id",
				"summary_coverage",
			])
			.where("user_id", "=", userId)
			.where("id", "!=", excludeThreadId)
			.where("deleted", "=", 0)
			.where("summary", "is not", null)
			.where("summary_through", "is not", null)
			.where("summary_through", ">=", recencyCutoff)
			.where(({ exists, selectFrom, lit }) =>
				exists(
					selectFrom("messages")
						.select(lit(1).as("one"))
						.whereRef("messages.thread_id", "=", "threads.id"),
				),
			)
			.orderBy("last_message_at", "desc")
			.$narrowType<{ summary: NotNull; summary_through: NotNull }>(),
		(rows) => {
			const usable: CrossThreadSummaryRow[] = [];
			for (const { summary_coverage, ...row } of rows) {
				if (!isStoredSummaryUsable(db, { ...row, summary_coverage })) continue;
				usable.push(row);
				if (usable.length === 5) break;
			}
			return usable;
		},
	);
}
