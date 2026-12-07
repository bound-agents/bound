import type { Database } from "bun:sqlite";
import type { Check } from "@bound/shared";
import { getAll, getOne, queryBuilder } from "../query-builder";

/** Live (`deleted = 0`) check rows. */
function liveChecks() {
	return queryBuilder.selectFrom("checks").where("deleted", "=", 0);
}

/** The full live check row named `name`, or null. */
export function findCheckByName(db: Database, name: string): Check | null {
	return getOne(db, liveChecks().selectAll().where("name", "=", name).$castTo<Check>());
}

/** The full live check row with `id`, or null. */
export function findCheckById(db: Database, id: string): Check | null {
	return getOne(db, liveChecks().selectAll().where("id", "=", id).$castTo<Check>());
}

/**
 * All live checks, for the leader-gated runner's tick. Cadence is decided by
 * the runner against each row's persisted `last_run_at`, so this read is
 * unfiltered by time.
 */
export function listActiveChecks(db: Database): Check[] {
	return getAll(db, liveChecks().selectAll().$castTo<Check>().orderBy("name", "asc"));
}

/**
 * Finds the live check bound to a handler thread, or null. `check_intake`
 * rows are written with `ref_id = check.thread_id`; the stale-intake
 * reconciler uses this to classify undrained rows as recoverable (live
 * binding) or orphaned (check deleted — dead-letter).
 */
export function findActiveCheckByThreadId(
	db: Database,
	threadId: string,
): { id: string; name: string; task_id: string } | null {
	return getOne(
		db,
		liveChecks().select(["id", "name", "task_id"]).where("thread_id", "=", threadId),
	);
}

/**
 * Read-back that intentionally OMITS the `deleted = 0` filter — used by the
 * deterministic-id restore path, which must see a previously soft-deleted row.
 */
export function findCheckDeletedFlagById(db: Database, id: string): { deleted: number } | null {
	return getOne(db, queryBuilder.selectFrom("checks").select("deleted").where("id", "=", id));
}
