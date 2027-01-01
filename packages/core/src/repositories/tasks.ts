import type { Database } from "bun:sqlite";
import type { Task } from "@bound/shared";
import { type NotNull, sql } from "kysely";
import { getAll, getOne, queryBuilder } from "../query-builder";
import { indexExists } from "../schema";

/** `SELECT *` over `tasks`, typed as the shared `Task` domain row (narrower unions than the schema's TEXT columns). */
function selectTaskRows() {
	return queryBuilder.selectFrom("tasks").selectAll().$castTo<Task>();
}

export function findTaskById(db: Database, id: string): Task | null {
	return getOne(db, selectTaskRows().where("id", "=", id));
}

export function findActiveTaskById(db: Database, id: string): Task | null {
	return getOne(db, selectTaskRows().where("id", "=", id).where("deleted", "=", 0));
}

export function findTaskExistenceById(
	db: Database,
	id: string,
): { id: string; deleted: number } | null {
	return getOne(
		db,
		queryBuilder
			.selectFrom("tasks")
			.select(["id", "deleted"])
			.where("id", "=", id)
			.$narrowType<{ deleted: NotNull }>(),
	);
}

export function findTaskIdAndStatusById(
	db: Database,
	id: string,
): { id: string; status: string } | null {
	return getOne(db, queryBuilder.selectFrom("tasks").select(["id", "status"]).where("id", "=", id));
}

export function findTaskClaimById(
	db: Database,
	id: string,
): {
	claimed_by: string | null;
	lease_id: string | null;
	status: string;
	deleted: number;
} | null {
	return getOne(
		db,
		queryBuilder
			.selectFrom("tasks")
			.select(["claimed_by", "lease_id", "status", "deleted"])
			.where("id", "=", id)
			.$narrowType<{ deleted: NotNull }>(),
	);
}

export function findTaskIdById(db: Database, id: string): { id: string } | null {
	return getOne(db, queryBuilder.selectFrom("tasks").select("id").where("id", "=", id));
}

export function findTaskClaimedAtById(
	db: Database,
	id: string,
): { claimed_at: string | null } | null {
	return getOne(db, queryBuilder.selectFrom("tasks").select("claimed_at").where("id", "=", id));
}

export function findActiveTaskPayloadById(
	db: Database,
	id: string,
): { payload: string | null } | null {
	return getOne(
		db,
		queryBuilder
			.selectFrom("tasks")
			.select("payload")
			.where("id", "=", id)
			.where("deleted", "=", 0),
	);
}

export function findTaskRunTimestampsById(
	db: Database,
	id: string,
): { last_run_at: string | null; created_at: string } | null {
	return getOne(
		db,
		queryBuilder.selectFrom("tasks").select(["last_run_at", "created_at"]).where("id", "=", id),
	);
}

export function listActiveTasks(db: Database, status?: string): Task[] {
	return getAll(
		db,
		selectTaskRows()
			.where("deleted", "=", 0)
			.$if(Boolean(status), (qb) => qb.where("status", "=", status as string))
			.orderBy("created_at", "desc"),
	);
}

/** Live tasks `siteId` has claimed or is running, oldest claim first. */
export function listTasksHeldBySite(db: Database, siteId: string): Task[] {
	return getAll(
		db,
		selectTaskRows()
			.where("status", "in", ["claimed", "running"])
			.where("claimed_by", "=", siteId)
			.where("deleted", "=", 0)
			.orderBy("claimed_at", "asc"),
	);
}

export function listDuePendingTasks(db: Database, now: string): Task[] {
	return getAll(
		db,
		selectTaskRows()
			.where("status", "=", "pending")
			.where("deleted", "=", 0)
			.where("next_run_at", "<=", now)
			.orderBy("next_run_at", "asc"),
	);
}

export function countRunningTasks(db: Database): { count: number } | null {
	return getOne(
		db,
		queryBuilder
			.selectFrom("tasks")
			.select((eb) => eb.fn.countAll<number>().as("count"))
			.where("status", "=", "running")
			.where("deleted", "=", 0),
	);
}

/**
 * Pending, live deferred resume tasks that a usage-limit park (#387) scheduled
 * for `threadId`. Park tasks are marked by `"reason":"rate_limit_park"` in
 * their deferred `trigger_spec` JSON.
 */
export function listPendingRateLimitParkTasksForThread(
	db: Database,
	threadId: string,
): Array<{ id: string; trigger_spec: string; model_hint: string | null; created_at: string }> {
	return getAll(
		db,
		queryBuilder
			.selectFrom("tasks")
			.select(["id", "trigger_spec", "model_hint", "created_at"])
			.where("thread_id", "=", threadId)
			.where("type", "=", "deferred")
			.where("status", "=", "pending")
			.where("deleted", "=", 0)
			.where("trigger_spec", "like", '%"reason":"rate_limit_park"%'),
	);
}

/** How many of a thread's newest usage-limit resumes a run looks at. */
const RECENT_RESUMES = 3;

/**
 * How many of a thread's newest messages are read for park messages while
 * idx_messages_parks is missing (#1050). A seek on idx_messages_thread, so the
 * cost does not grow with the thread.
 */
export const RECENT_PARK_MESSAGES_WITHOUT_INDEX = 500;

/** Whether the thread holds the scheduler's wakeup for `taskId`, at or after `since`. */
function hasTaskWakeup(db: Database, threadId: string, taskId: string, since: string): boolean {
	const woken = sql<
		string | null
	>`CASE WHEN json_valid(metadata) AND json_extract(metadata, '$.source') = 'scheduler' THEN json_extract(metadata, '$.task_id') END`;
	return (
		getOne(
			db,
			queryBuilder
				.selectFrom("messages")
				.select("id")
				.where("thread_id", "=", threadId)
				.where("created_at", ">=", since)
				.where("role", "=", "developer")
				.where(woken, "=", taskId)
				.limit(1),
		) !== null
	);
}

/**
 * The newest usage-limit resumes for `threadId`, in any state (#983). `status` is
 * null for one known only from the message that its park left: a snapshot brings
 * messages before tasks (#989). `woke` is true once the thread holds a wakeup for
 * the resume, so its run has begun; it is not looked up for one that has ended.
 *
 * The resumes are picked before any wakeup is looked up, so the cost does not
 * grow with the number of past parks. Park messages are found with
 * idx_messages_parks. Until a large database has built it, which can wait for
 * `boundctl db build-indexes` (#991), only the thread's newest
 * {@link RECENT_PARK_MESSAGES_WITHOUT_INDEX} messages are read for them: reading
 * the whole thread was the #989 cost (#1050).
 */
export function listRecentRateLimitParkTasksForThread(
	db: Database,
	threadId: string,
): Array<{ id: string; status: string | null; woke: boolean }> {
	const tasks = getAll(
		db,
		queryBuilder
			.selectFrom("tasks")
			.select(["id", "status", "created_at"])
			.where("thread_id", "=", threadId)
			.where("type", "=", "deferred")
			.where("trigger_spec", "like", '%"reason":"rate_limit_park"%')
			.orderBy("created_at", "desc")
			.limit(RECENT_RESUMES),
	);
	const resumeId = sql<string>`CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.resume_task_id') END`;
	const parks = indexExists(db, "idx_messages_parks")
		? getAll(
				db,
				queryBuilder
					.selectFrom("messages")
					.select([resumeId.as("id"), "created_at"])
					.where("thread_id", "=", threadId)
					// Spelled as in idx_messages_parks, so the planner can use it.
					.where(sql<boolean>`role = 'developer' AND instr(metadata, '"resume_task_id"') > 0`)
					.where(resumeId, "is not", null)
					.orderBy("created_at", "desc")
					.limit(RECENT_RESUMES),
			)
		: getAll(
				db,
				queryBuilder
					.selectFrom((eb) =>
						eb
							.selectFrom("messages")
							.select(["role", "metadata", "created_at"])
							.where("thread_id", "=", threadId)
							.orderBy("created_at", "desc")
							.limit(RECENT_PARK_MESSAGES_WITHOUT_INDEX)
							.as("recent"),
					)
					.select([resumeId.as("id"), "created_at"])
					.where(sql<boolean>`role = 'developer' AND instr(metadata, '"resume_task_id"') > 0`)
					.where(resumeId, "is not", null)
					.orderBy("created_at", "desc")
					.limit(RECENT_RESUMES),
			);
	const unsynced = parks.filter(({ id }) => findTaskIdById(db, id) === null);
	return [...tasks, ...unsynced.map((park) => ({ ...park, status: null }))]
		.sort((x, y) => (x.created_at < y.created_at ? 1 : x.created_at > y.created_at ? -1 : 0))
		.slice(0, RECENT_RESUMES)
		.map(({ id, status, created_at }) => ({
			id,
			status,
			woke:
				status !== "completed" &&
				status !== "cancelled" &&
				hasTaskWakeup(db, threadId, id, created_at),
		}));
}

/**
 * Usage-limit resumes not completed or cancelled here whose thread row this host
 * does not have (#974). They may have ended where the thread is.
 */
export function listRateLimitParkTasksWithoutThread(db: Database): Array<
	Pick<Task, "id" | "thread_id" | "next_run_at" | "claimed_by"> & {
		status: string;
		consecutive_failures: number | null;
	}
> {
	return getAll(
		db,
		queryBuilder
			.selectFrom("tasks")
			.select(["id", "thread_id", "next_run_at", "status", "claimed_by", "consecutive_failures"])
			.where("type", "=", "deferred")
			.where("status", "in", ["pending", "claimed", "running", "failed"])
			.where("deleted", "=", 0)
			.where("trigger_spec", "like", '%"reason":"rate_limit_park"%')
			.where("thread_id", "is not", null)
			.where((eb) =>
				eb.not(
					eb.exists(
						eb
							.selectFrom("threads")
							.select("threads.id")
							.whereRef("threads.id", "=", "tasks.thread_id"),
					),
				),
			),
	);
}

export function findRunningTaskIdForThread(db: Database, threadId: string): { id: string } | null {
	return getOne(
		db,
		queryBuilder
			.selectFrom("tasks")
			.select("id")
			.where("thread_id", "=", threadId)
			.where("status", "=", "running")
			.where("deleted", "=", 0)
			.limit(1),
	);
}

/**
 * The host holding the running task of `threadId`, with the task's last heartbeat (#1094).
 * Null when no task of the thread is running or none names its claiming host.
 */
export function findRunningTaskClaimForThread(
	db: Database,
	threadId: string,
): { claimed_by: string; heartbeat_at: string | null } | null {
	const row = getOne(
		db,
		queryBuilder
			.selectFrom("tasks")
			.select(["claimed_by", "heartbeat_at"])
			.where("thread_id", "=", threadId)
			.where("status", "=", "running")
			.where("deleted", "=", 0)
			.where("claimed_by", "is not", null)
			.orderBy("heartbeat_at", "desc")
			.limit(1),
	);
	if (!row?.claimed_by) return null;
	return { claimed_by: row.claimed_by, heartbeat_at: row.heartbeat_at ?? null };
}

/** Most recently created task's type/no_history/system_prompt_addition for `threadId` — used to inherit those settings for a follow-up wakeup on the same thread. */
export function findLatestTaskSettingsForThread(
	db: Database,
	threadId: string,
): {
	id: string;
	type: string;
	no_history: number;
	system_prompt_addition: string | null;
} | null {
	return getOne(
		db,
		queryBuilder
			.selectFrom("tasks")
			.select(["id", "type", "no_history", "system_prompt_addition"])
			.where("thread_id", "=", threadId)
			.where("deleted", "=", 0)
			.orderBy("created_at", "desc")
			.limit(1)
			.$narrowType<{ no_history: NotNull }>(),
	);
}

export function listActiveTasksWithPayload(
	db: Database,
): { id: string; payload: string; thread_id: string | null }[] {
	return getAll(
		db,
		queryBuilder
			.selectFrom("tasks")
			.select(["id", "payload", "thread_id"])
			.where("deleted", "=", 0)
			.where("payload", "is not", null)
			.$narrowType<{ payload: NotNull }>(),
	);
}

/** Legacy tool-scheduled event trigger shape (`{"type":"event","event":<key>}`), stored before #343. */
function legacyEventTriggerSpec(key: string): string {
	return JSON.stringify({ type: "event", event: key });
}

/**
 * Live event tasks whose trigger matches `key` in either stored form: the raw
 * key every producer writes, or the legacy JSON shape the `task` tool wrote
 * before #343, so pre-existing rows still fire. Restricted to `statuses`.
 */
export function listEventTasksByTrigger(
	db: Database,
	key: string,
	statuses: readonly string[],
): Task[] {
	if (statuses.length === 0) return [];
	return getAll(
		db,
		selectTaskRows()
			.where("type", "=", "event")
			.where("deleted", "=", 0)
			.where("status", "in", [...statuses])
			.where("trigger_spec", "in", [key, legacyEventTriggerSpec(key)]),
	);
}

/**
 * The live `advisory:*` event task bound to `threadId`, shaped as a passive
 * intake binding: `name` is the stored trigger spec so the stale-intake sweep
 * can re-emit it as the wakeup key.
 */
export function findActiveAdvisoryEventTaskByThreadId(
	db: Database,
	threadId: string,
): { id: string; name: string; task_id: string } | null {
	const row = getOne(
		db,
		queryBuilder
			.selectFrom("tasks")
			.select(["id", "trigger_spec"])
			.where("thread_id", "=", threadId)
			.where("type", "=", "event")
			.where("deleted", "=", 0)
			.where("status", "!=", "cancelled")
			.where((eb) =>
				eb.or([
					eb("trigger_spec", "like", "advisory:%"),
					eb("trigger_spec", "like", '{"type":"event","event":"advisory:%'),
				]),
			)
			.limit(1),
	);
	return row ? { id: row.id, name: row.trigger_spec, task_id: row.id } : null;
}
