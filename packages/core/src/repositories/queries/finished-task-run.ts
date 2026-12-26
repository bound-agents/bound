import type { Database } from "bun:sqlite";
import { getOne, queryBuilder } from "../../query-builder";

/**
 * When the run of `taskId` that began at `since` wrote its final reply, or null
 * if it did not get that far. Only a run's last step writes an `assistant` row,
 * so it finished iff that is its newest row. The newest turn must also belong
 * to the task: another loop can reply in the same thread.
 */
export function findFinishedTaskRunAt(
	db: Database,
	run: { taskId: string; threadId: string; siteId: string; since: string },
): string | null {
	const turn = getOne(
		db,
		queryBuilder
			.selectFrom("turns")
			.select("task_id")
			.where("thread_id", "=", run.threadId)
			.where("created_at", ">=", run.since)
			.orderBy("created_at", "desc")
			.limit(1),
	);
	if (turn?.task_id !== run.taskId) return null;
	const message = getOne(
		db,
		queryBuilder
			.selectFrom("messages")
			.select(["role", "created_at"])
			.where("thread_id", "=", run.threadId)
			.where("host_origin", "=", run.siteId)
			.where("role", "in", ["assistant", "tool_call", "tool_result"])
			.where("deleted", "=", 0)
			.where("created_at", ">=", run.since)
			.orderBy("created_at", "desc")
			.limit(1),
	);
	return message?.role === "assistant" ? message.created_at : null;
}
