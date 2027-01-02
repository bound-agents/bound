import type { Database } from "bun:sqlite";
import { getAll, getOne, queryBuilder } from "../../query-builder";

/**
 * Cross-table reads joining `rss_feeds` to the linked event `tasks` row.
 * Mirrors ./get-webhook-with-task.ts: the feed's custom prompt, model hint,
 * and `no_history` flag live on the task, so list/detail responses LEFT JOIN
 * tasks and surface them on the feed row.
 */

/**
 * Feed row decorated with its linked task's prompt/model_hint/no_history.
 * `no_history` is the raw INTEGER (0/1) from the task row — callers coerce to
 * a boolean.
 */
export interface RssFeedWithTaskRow {
	id: string;
	name: string;
	url: string;
	description: string | null;
	poll_interval_seconds: number;
	task_id: string | null;
	thread_id: string | null;
	created_at: string;
	modified_at: string;
	/** Poller's latest attempt (ISO 8601), or null before the first poll. */
	last_polled_at: string | null;
	/** Why the latest poll failed; null after a healthy poll. */
	last_error: string | null;
	/** task.system_prompt_addition (null when no task or unset). */
	prompt: string | null;
	/** task.model_hint (null when no task or unset). */
	model_hint: string | null;
	/** 1 when the linked task has no_history = 1, else 0. */
	no_history: number;
	/** task.last_run_at (ISO 8601, or null if the linked task has never run). */
	last_run_at: string | null;
}

/**
 * The shared SELECT projection. LEFT JOIN tasks so a feed with a soft-deleted
 * task still returns, with null prompt/model_hint and no_history coerced to 0.
 * `seen_guids` is deliberately not projected — it's poller-internal dedup
 * state, not part of the API response shape.
 */
function selectRssFeedWithTask() {
	return queryBuilder
		.selectFrom("rss_feeds as r")
		.leftJoin("tasks as t", (join) => join.onRef("t.id", "=", "r.task_id").on("t.deleted", "=", 0))
		.select((eb) => [
			"r.id",
			"r.name",
			"r.url",
			"r.description",
			"r.poll_interval_seconds",
			"r.task_id",
			"r.thread_id",
			"r.created_at",
			"r.modified_at",
			"r.last_polled_at",
			"r.last_error",
			"t.system_prompt_addition as prompt",
			"t.model_hint as model_hint",
			eb.case().when("t.no_history", "=", 1).then(1).else(0).end().as("no_history"),
			"t.last_run_at as last_run_at",
		]);
}

/** List all live feeds with their linked task fields, ordered `r.created_at DESC`. */
export function listRssFeedsWithTask(db: Database): RssFeedWithTaskRow[] {
	return getAll(
		db,
		selectRssFeedWithTask().where("r.deleted", "=", 0).orderBy("r.created_at", "desc"),
	);
}

/** Fetch a single live feed by id with its linked task fields, or null. */
export function getRssFeedWithTaskById(db: Database, id: string): RssFeedWithTaskRow | null {
	return getOne(db, selectRssFeedWithTask().where("r.id", "=", id).where("r.deleted", "=", 0));
}
