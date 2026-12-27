import type { Database } from "bun:sqlite";
import { getAll, queryBuilder } from "../query-builder";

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
