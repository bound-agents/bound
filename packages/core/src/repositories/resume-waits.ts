import type { Database } from "bun:sqlite";
import { sql } from "kysely";
import { getAll, getOne, queryBuilder, withRows } from "../query-builder";

/**
 * How long this host has seen a usage-limit resume wait for its thread row
 * (#974). Kept in the local, unsynced `local_flags`: a host without the thread
 * cannot know whether the resume already ended elsewhere, so it must not write
 * the synced task.
 */
const PREFIX = "resume_wait:";

/** Milliseconds waited, by task id. */
export function listResumeWaits(db: Database): Map<string, number> {
	const rows = getAll(
		db,
		queryBuilder
			.selectFrom("local_flags")
			.select(["key", "value"])
			.where("key", "like", `${PREFIX}%`),
	);
	return new Map(rows.map((row) => [row.key.slice(PREFIX.length), Number(row.value) || 0]));
}

export function setResumeWait(db: Database, taskId: string, waitedMs: number): void {
	db.run("INSERT OR REPLACE INTO local_flags (key, value, set_at) VALUES (?, ?, ?)", [
		`${PREFIX}${taskId}`,
		String(Math.round(waitedMs)),
		new Date().toISOString(),
	]);
}

export function deleteResumeWait(db: Database, taskId: string): void {
	db.run("DELETE FROM local_flags WHERE key = ?", [`${PREFIX}${taskId}`]);
}

export interface ResumeEvidenceRow {
	role: string;
	/** The start of a developer message, enough to recognise a status row. Empty for other roles. */
	head: string;
	/** 1 for the message that the resume's own park left. */
	parks: number;
	/** The task that this message is the scheduler's wakeup for. */
	wakeup: string | null;
	/** JSON of the `agent_run` marker (#983), or null when an older build wrote the row. */
	run: string | null;
}

/**
 * The message that a park left. Its metadata names the resume. Builds up to
 * v0.0.356 stored no ID, so without one the newest such message with the same
 * resume time is used.
 */
function findParkMessage(
	db: Database,
	threadId: string,
	since: string,
	resume: { taskId: string; at: string },
): { id: string; created_at: string } | null {
	const named = sql<
		string | null
	>`CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.resume_task_id') END`;
	const parks = queryBuilder
		.selectFrom("messages")
		.select(["id", "created_at"])
		.where("thread_id", "=", threadId)
		.where("created_at", ">=", since)
		.where("role", "=", "developer")
		.where("content", "like", "[Usage limit]%")
		.limit(1);
	return (
		getOne(db, parks.where(named, "=", resume.taskId).orderBy("created_at", "asc")) ??
		getOne(
			db,
			parks
				.where(named, "is", null)
				.where(sql<number>`instr(content, ${resume.at})`, ">", 0)
				.orderBy("created_at", "desc"),
		)
	);
}

/**
 * Pass `consume` the rows that can show how a usage-limit resume ended (#982),
 * oldest first: from its park message, or since `since` when that is missing.
 * Rows are read as they are consumed, so stopping early ends the read. Deleted
 * rows count: the turn they belong to still ran.
 */
export function readResumeEvidence<T>(
	db: Database,
	threadId: string,
	since: string,
	resume: { taskId: string; at: string },
	consume: (rows: Iterable<ResumeEvidenceRow>) => T,
): T {
	const park = findParkMessage(db, threadId, since, resume);
	return withRows(
		db,
		queryBuilder
			.selectFrom("messages")
			// Only developer rows need their text: tool calls can be long and many.
			.select([
				"role",
				sql<string>`CASE WHEN role = 'developer' THEN substr(content, 1, 40) ELSE '' END`.as(
					"head",
				),
				sql<number>`id = ${park?.id ?? ""}`.as("parks"),
				sql<
					string | null
				>`CASE WHEN role = 'developer' AND json_valid(metadata) AND json_extract(metadata, '$.source') = 'scheduler' THEN json_extract(metadata, '$.task_id') END`.as(
					"wakeup",
				),
				sql<
					string | null
				>`CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.agent_run') END`.as("run"),
			])
			.where("thread_id", "=", threadId)
			.where("created_at", ">=", park?.created_at ?? since)
			.where("role", "in", ["user", "assistant", "tool_call", "developer"])
			.orderBy("created_at", "asc")
			.orderBy("id", "asc"),
		consume,
	);
}
