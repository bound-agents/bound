import type { Database } from "bun:sqlite";
import type { Thread } from "@bound/shared";
import { getAll, getOne, queryBuilder } from "../query-builder";

/**
 * `SELECT *` over `threads`, narrowed to the `Thread` domain shape: the DDL
 * admits NULL in `color` and `deleted`, which `Thread` declares non-null.
 */
function selectThreadRow() {
	return queryBuilder
		.selectFrom("threads")
		.selectAll()
		.$narrowType<{ color: number; deleted: number }>();
}

export function findThreadById(db: Database, id: string): Thread | null {
	return getOne(db, selectThreadRow().where("id", "=", id));
}

export function findLiveThreadById(db: Database, id: string): Thread | null {
	return getOne(db, selectThreadRow().where("id", "=", id).where("deleted", "=", 0));
}

export function findThreadIdById(db: Database, id: string): { id: string } | null {
	return getOne(db, queryBuilder.selectFrom("threads").select("id").where("id", "=", id));
}

export function findLiveThreadIdById(db: Database, id: string): { id: string } | null {
	return getOne(
		db,
		queryBuilder.selectFrom("threads").select("id").where("id", "=", id).where("deleted", "=", 0),
	);
}

/** Live thread IDs whose `last_message_at` precedes `cutoffIso`. */
export function listLiveThreadIdsOlderThan(db: Database, cutoffIso: string): Array<{ id: string }> {
	return getAll(
		db,
		queryBuilder
			.selectFrom("threads")
			.select("id")
			.where("last_message_at", "<", cutoffIso)
			.where("deleted", "=", 0),
	);
}

export function findThreadUserAndInterfaceById(
	db: Database,
	id: string,
): { user_id: string; interface: string } | null {
	return getOne(
		db,
		queryBuilder.selectFrom("threads").select(["user_id", "interface"]).where("id", "=", id),
	);
}

/** The user a thread belongs to, or null without a known thread. Owns the files its tools store (#865). */
export function findThreadOwnerId(db: Database, id: string | null | undefined): string | null {
	return id ? (findThreadUserAndInterfaceById(db, id)?.user_id ?? null) : null;
}

export function findThreadSummaryById(db: Database, id: string): { summary: string | null } | null {
	return getOne(db, queryBuilder.selectFrom("threads").select("summary").where("id", "=", id));
}

export function findThreadSummaryStateById(
	db: Database,
	id: string,
): {
	summary: string | null;
	summary_through: string | null;
	summary_coverage: string | null;
	last_message_at: string | null;
} | null {
	return getOne(
		db,
		queryBuilder
			.selectFrom("threads")
			.select(["summary", "summary_through", "summary_coverage", "last_message_at"])
			.where("id", "=", id),
	);
}

export function findThreadTitleById(db: Database, id: string): Pick<Thread, "title"> | null {
	return getOne(db, queryBuilder.selectFrom("threads").select("title").where("id", "=", id));
}

export function findThreadCreatedAtById(db: Database, id: string): { created_at: string } | null {
	return getOne(db, queryBuilder.selectFrom("threads").select("created_at").where("id", "=", id));
}

export function findThreadModelHintById(
	db: Database,
	id: string,
): { model_hint: string | null } | null {
	return getOne(db, queryBuilder.selectFrom("threads").select("model_hint").where("id", "=", id));
}

/**
 * Color of the most recently created live thread whose interface is in
 * `interfaces`. The thread-color cycle anchors on this, so it must be scoped
 * to the surfaces that actually receive a cycled color: system threads (aux,
 * rss, connectors, checks, scheduler, webhook) all store color 0 and would
 * otherwise pin the next user thread to color 1. Empty `interfaces` matches
 * nothing.
 */
export function findLatestThreadColorForInterfaces(
	db: Database,
	interfaces: readonly string[],
): { color: number } | null {
	if (interfaces.length === 0) return null;
	return getOne(
		db,
		queryBuilder
			.selectFrom("threads")
			.select("color")
			.where("deleted", "=", 0)
			.where("interface", "in", [...interfaces])
			.orderBy("created_at", "desc")
			.limit(1)
			.$narrowType<{ color: number }>(),
	);
}

/** One link up the ancestry chain (live rows only). */
export function findThreadParentIdById(
	db: Database,
	id: string,
): { parent_thread_id: string | null } | null {
	return getOne(
		db,
		queryBuilder
			.selectFrom("threads")
			.select("parent_thread_id")
			.where("id", "=", id)
			.where("deleted", "=", 0),
	);
}

/**
 * The owning aux identity, or null for a main-agent thread.
 *
 * Behavioral code identifies aux threads by `agent_id IS NOT NULL`, never by the
 * `interface` tag (#201) — `interface='aux'` is descriptive only.
 */
export function findThreadAgentIdById(
	db: Database,
	id: string,
): { agent_id: string | null } | null {
	return getOne(
		db,
		queryBuilder
			.selectFrom("threads")
			.select("agent_id")
			.where("id", "=", id)
			.where("deleted", "=", 0),
	);
}

/** One live child thread of a parent, with its aux identity's name when it has one. */
export interface ChildThreadRow {
	id: string;
	title: string | null;
	agent_id: string | null;
	agent_name: string | null;
	created_at: string;
	last_message_at: string;
}

/**
 * Live threads whose `parent_thread_id` is `parentThreadId`, oldest first.
 * Aux child threads carry their identity's name (from `agents`) so a UI can
 * label them without a second lookup (#418).
 */
export function listChildThreadsByParentId(db: Database, parentThreadId: string): ChildThreadRow[] {
	return getAll(
		db,
		queryBuilder
			.selectFrom("threads as t")
			.leftJoin("agents as a", "a.id", "t.agent_id")
			.select([
				"t.id as id",
				"t.title as title",
				"t.agent_id as agent_id",
				"a.name as agent_name",
				"t.created_at as created_at",
				"t.last_message_at as last_message_at",
			])
			.where("t.parent_thread_id", "=", parentThreadId)
			.where("t.deleted", "=", 0)
			.orderBy("t.created_at", "asc")
			.orderBy("t.id", "asc"),
	);
}
