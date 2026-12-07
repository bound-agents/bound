import type { Database } from "bun:sqlite";
import { getOne, queryBuilder } from "../../query-builder";

/**
 * A live owner that prevents a thread from being archived:
 * - `webhook`: a live `webhooks` row whose `thread_id` points at the thread
 * - `rss`: a live `rss_feeds` row whose `thread_id` points at the thread
 * - `check`: a live `checks` row whose `thread_id` points at the thread
 * - `connector`: a live `connector_handles` row whose backing task points at the thread
 * - `task`: a live non-terminal `tasks` row (`pending` | `claimed` | `running`) bound to the thread
 */
export type ThreadArchiveBlocker =
	| { kind: "webhook"; label: string }
	| { kind: "rss"; label: string }
	| { kind: "check"; label: string }
	| { kind: "connector"; label: string }
	| { kind: "task"; label: string };

const ACTIVE_TASK_STATUSES = ["pending", "claimed", "running"] as const;

/**
 * Returns the live infrastructure binding or active task that owns `threadId`,
 * or `null` if the thread is safe to archive.
 *
 * Synced tables carry no SQLite foreign keys (invariant #20), so archiving a
 * thread out from under a live connector handle, webhook, RSS feed, or active
 * scheduled task leaves the binding pointing at a tombstone. The scheduler
 * refuses to run against a deleted thread and parks the task as `failed`,
 * silently darking the event stream.
 *
 * Live infrastructure bindings (`deleted = 0`) are checked first so callers get
 * the binding-level teardown instruction (delete webhook / delete RSS feed /
 * detach connector) rather than a generic active-task error. Completed, failed,
 * or cancelled tasks do not block archiving unless a live binding still
 * references the thread.
 */
export function findThreadArchiveBlocker(
	db: Database,
	threadId: string,
): ThreadArchiveBlocker | null {
	const webhook = getOne(
		db,
		queryBuilder
			.selectFrom("webhooks")
			.select("name")
			.where("thread_id", "=", threadId)
			.where("deleted", "=", 0),
	);
	if (webhook) return { kind: "webhook", label: webhook.name };

	const rssFeed = getOne(
		db,
		queryBuilder
			.selectFrom("rss_feeds")
			.select("name")
			.where("thread_id", "=", threadId)
			.where("deleted", "=", 0),
	);
	if (rssFeed) return { kind: "rss", label: rssFeed.name };

	const check = getOne(
		db,
		queryBuilder
			.selectFrom("checks")
			.select("name")
			.where("thread_id", "=", threadId)
			.where("deleted", "=", 0),
	);
	if (check) return { kind: "check", label: check.name };

	const connector = getOne(
		db,
		queryBuilder
			.selectFrom("connector_handles as h")
			.innerJoin("tasks as t", "t.id", "h.task_id")
			.select(["h.server_name", "h.event_name"])
			.where("t.thread_id", "=", threadId)
			.where("h.deleted", "=", 0)
			.where("t.deleted", "=", 0),
	);
	if (connector) {
		return { kind: "connector", label: `${connector.server_name}:${connector.event_name}` };
	}

	const task = getOne(
		db,
		queryBuilder
			.selectFrom("tasks")
			.select(["id", "type"])
			.where("thread_id", "=", threadId)
			.where("deleted", "=", 0)
			.where("status", "in", ACTIVE_TASK_STATUSES),
	);
	if (task) return { kind: "task", label: `${task.type}:${task.id}` };

	return null;
}
