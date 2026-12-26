import type { Database } from "bun:sqlite";
import { PASSIVE_INTAKE_KINDS } from "@bound/shared";
import { sql } from "kysely";
import { getAll, queryBuilder } from "../../query-builder";

/**
 * Ids of live event tasks whose thread has pending intake on this host, oldest
 * intake first. Intake rows never sync, so no other host can deliver them.
 */
export function listEventTaskIdsWithPendingIntake(db: Database): string[] {
	return getAll(
		db,
		queryBuilder
			.selectFrom("tasks")
			.innerJoin("durable_work", "durable_work.ref_id", "tasks.thread_id")
			.select("tasks.id")
			.where("tasks.type", "=", "event")
			.where("tasks.deleted", "=", 0)
			.where("tasks.status", "in", ["pending", "claimed", "running"])
			.where("durable_work.kind", "in", PASSIVE_INTAKE_KINDS)
			.where("durable_work.claim_state", "=", "pending")
			.groupBy("tasks.id")
			.orderBy(sql`MIN(COALESCE(durable_work.received_at, durable_work.created_at))`, "asc"),
	).map((row) => row.id);
}
