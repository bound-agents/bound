import type { Database } from "bun:sqlite";
import { getOne, queryBuilder } from "../../query-builder";

/**
 * A live system-producer binding row that names a task as its backing event
 * task: `webhooks`, `checks`, `rss_feeds` (each with its pre-created delivery
 * thread) or `connector_handles` (no thread column).
 */
export type SystemProducerBinding =
	{ kind: "webhook" | "check" | "rss"; threadId: string } | { kind: "connector"; threadId: null };

/**
 * Returns the live system-producer binding whose `task_id` is the given task,
 * or `null`. Only the producers themselves (webhook registration, check
 * creation, RSS feed creation, connector attach) write these rows, so a match
 * is provenance for the task that does not depend on any execution thread the
 * scheduler later minted for it.
 */
export function findSystemProducerBindingForTask(
	db: Database,
	taskId: string,
): SystemProducerBinding | null {
	for (const kind of ["webhook", "check", "rss"] as const) {
		const table = kind === "webhook" ? "webhooks" : kind === "check" ? "checks" : "rss_feeds";
		const row = getOne(
			db,
			queryBuilder
				.selectFrom(table)
				.select("thread_id")
				.where("task_id", "=", taskId)
				.where("deleted", "=", 0),
		);
		if (row) return { kind, threadId: row.thread_id };
	}
	const handle = getOne(
		db,
		queryBuilder
			.selectFrom("connector_handles")
			.select("id")
			.where("task_id", "=", taskId)
			.where("deleted", "=", 0),
	);
	return handle ? { kind: "connector", threadId: null } : null;
}
