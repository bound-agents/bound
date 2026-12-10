import type { Database } from "bun:sqlite";
import { getAll, queryBuilder } from "../../query-builder";

/**
 * Live threads originated on `hostOrigin` with zero messages whose `created_at`
 * AND `modified_at` both precede `cutoffIso`, oldest first, capped at `limit`
 * (#542, #550).
 *
 * Only the origin host may prune (#550): a peer can see a remote thread with
 * zero messages simply because that thread's messages have not replicated yet,
 * and tombstoning it there would delete live work. The origin host wrote every
 * message the thread has, so its own zero count is authoritative.
 *
 * A thread is excluded while anything still points at it:
 * - any `messages` row (soft-deleted rows included — the thread had content)
 * - a live `tasks` row bound via `thread_id`
 * - a live `webhooks`, `rss_feeds`, or `checks` binding
 * - a live `client_sessions` row (an attached client may write any moment)
 * - a live child thread (`parent_thread_id`)
 *
 * Synced tables carry no SQLite foreign keys (invariant #20), so these
 * exclusions are the only guard against tombstoning a thread out from under
 * a binding that still references it.
 */
export function listPrunableEmptyThreadIds(
	db: Database,
	cutoffIso: string,
	limit: number,
	hostOrigin: string,
): Array<{ id: string }> {
	return getAll(
		db,
		queryBuilder
			.selectFrom("threads as t")
			.select("t.id as id")
			.where("t.deleted", "=", 0)
			.where("t.host_origin", "=", hostOrigin)
			.where("t.created_at", "<", cutoffIso)
			.where("t.modified_at", "<", cutoffIso)
			.where(({ not, exists, selectFrom, lit, and }) =>
				and([
					not(
						exists(
							selectFrom("messages as m")
								.select(lit(1).as("one"))
								.whereRef("m.thread_id", "=", "t.id"),
						),
					),
					not(
						exists(
							selectFrom("tasks as k")
								.select(lit(1).as("one"))
								.whereRef("k.thread_id", "=", "t.id")
								.where("k.deleted", "=", 0),
						),
					),
					not(
						exists(
							selectFrom("webhooks as w")
								.select(lit(1).as("one"))
								.whereRef("w.thread_id", "=", "t.id")
								.where("w.deleted", "=", 0),
						),
					),
					not(
						exists(
							selectFrom("rss_feeds as r")
								.select(lit(1).as("one"))
								.whereRef("r.thread_id", "=", "t.id")
								.where("r.deleted", "=", 0),
						),
					),
					not(
						exists(
							selectFrom("checks as c")
								.select(lit(1).as("one"))
								.whereRef("c.thread_id", "=", "t.id")
								.where("c.deleted", "=", 0),
						),
					),
					not(
						exists(
							selectFrom("client_sessions as s")
								.select(lit(1).as("one"))
								.whereRef("s.thread_id", "=", "t.id")
								.where("s.deleted", "=", 0),
						),
					),
					not(
						exists(
							selectFrom("threads as child")
								.select(lit(1).as("one"))
								.whereRef("child.parent_thread_id", "=", "t.id")
								.where("child.deleted", "=", 0),
						),
					),
				]),
			)
			.orderBy("t.created_at", "asc")
			.orderBy("t.id", "asc")
			.limit(limit),
	);
}
