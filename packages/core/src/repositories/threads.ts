import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import type { Thread } from "@bound/shared";
import { getAll, getOne, queryBuilder } from "../query-builder";
import { isRedacted } from "./messages";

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

/** Live threads (id and owner) whose `last_message_at` precedes `cutoffIso`. */
export function listLiveThreadIdsOlderThan(
	db: Database,
	cutoffIso: string,
): Array<{ id: string; user_id: string }> {
	return getAll(
		db,
		queryBuilder
			.selectFrom("threads")
			.select(["id", "user_id"])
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

/** Above this many redactions a mark is one digest, so it cannot bloat the thread row. */
const MAX_LISTED_REDACTIONS = 256;
const digest = (text: string, length: number) =>
	createHash("sha256").update(text).digest("hex").slice(0, length);

/**
 * Identifies which messages up to `through` are redacted (#909); null for none.
 * A summary records this for its input, so any host can tell that a message it
 * was built from has been redacted since, whichever write arrived last.
 *
 * The mark lists a short digest per message, so a host that has not yet received
 * every redaction can see that the summary already reflects the ones it has.
 * `inherited` is the mark of a summary the new one extends: its redactions still
 * hold even if their rows have not arrived here.
 */
export function readRedactionMark(
	db: Database,
	threadId: string,
	through: string | null,
	inherited: string | null = null,
): string | null {
	if (through === null) return null;
	const ids = getAll(
		db,
		queryBuilder
			.selectFrom("messages")
			.select("id")
			.where("thread_id", "=", threadId)
			.where("created_at", "<=", through)
			.where(isRedacted),
	).map((row) => digest(row.id, 12));
	// A single-digest mark cannot be extended. Dropping it can only cause a rebuild.
	if (inherited && !inherited.startsWith("#")) ids.push(...inherited.split(","));
	if (ids.length === 0) return null;
	const listed = [...new Set(ids)].sort();
	const mark = listed.join(",");
	return listed.length > MAX_LISTED_REDACTIONS ? `#${digest(mark, 32)}` : mark;
}

/** Whether `recorded` includes every redaction in `current`. */
function coversRedactions(recorded: string | null, current: string | null): boolean {
	if (current === null || recorded === current) return true;
	if (recorded === null || recorded.startsWith("#") || current.startsWith("#")) return false;
	const known = new Set(recorded.split(","));
	return current.split(",").every((id) => known.has(id));
}

/**
 * `summary_coverage` of a thread whose outdated summary, ending at `through`, sync
 * dropped (#914). The host that wrote it may also have stored a title and facts from
 * the same text; `clearStaleSummary` checks those and removes the mark.
 *
 * It lists no redactions, so every build with {@link isStoredSummaryUsable} finds it
 * outdated. It has no `v`, so none takes it for the coverage of a stored summary.
 */
export const outdatedSummaryMark = (through: string | null): string =>
	JSON.stringify({ outdated: true, throughCreatedAt: through });

/** Where the dropped summary ended if `coverage` is an {@link outdatedSummaryMark}, else null. */
export function readOutdatedSummaryMark(coverage: string | null | undefined): string | null {
	try {
		const mark = coverage ? JSON.parse(coverage) : null;
		return mark?.outdated === true && typeof mark.throughCreatedAt === "string"
			? mark.throughCreatedAt
			: null;
	} catch {
		return null;
	}
}

type StoredSummary = Pick<Thread, "id" | "summary_through"> & { summary_coverage?: string | null };

/** Where a stored summary's input ends, and the redactions that input already reflected. */
export function readSummaryInput(thread: Omit<StoredSummary, "id">): {
	through: string | null;
	redactions: string | null;
} {
	let coverage: { throughCreatedAt?: unknown; redactions?: unknown } | null = null;
	try {
		coverage = thread.summary_coverage ? JSON.parse(thread.summary_coverage) : null;
	} catch {
		// Unreadable coverage records no redactions, so any redaction rejects the summary.
	}
	// Sync reads coverage written by other hosts, so a wrong type must not throw.
	const { throughCreatedAt, redactions } = coverage ?? {};
	return {
		through: typeof throughCreatedAt === "string" ? throughCreatedAt : thread.summary_through,
		redactions: typeof redactions === "string" ? redactions : null,
	};
}

/** False when a message the stored summary covers was redacted after the summary read it. */
export function isStoredSummaryUsable(db: Database, thread: StoredSummary): boolean {
	const { through, redactions } = readSummaryInput(thread);
	return coversRedactions(redactions, readRedactionMark(db, thread.id, through));
}

/** Whether the thread exists without a summary, so pieces of one must not be written to it (#914). */
export function isStoredSummaryAbsent(db: Database, id: string): boolean {
	const thread = getOne(
		db,
		queryBuilder.selectFrom("threads").select("summary").where("id", "=", id),
	);
	return thread !== null && thread.summary === null;
}

/** The thread's summary; null when it may repeat redacted text. */
export function findThreadSummaryById(db: Database, id: string): { summary: string | null } | null {
	const thread = findThreadSummaryStateById(db, id);
	return thread && { summary: thread.summary };
}

/** Summary, cursor and coverage; all null when the summary may repeat redacted text. */
export function findThreadSummaryStateById(
	db: Database,
	id: string,
): {
	summary: string | null;
	summary_through: string | null;
	summary_coverage: string | null;
	last_message_at: string | null;
} | null {
	const thread = getOne(
		db,
		queryBuilder
			.selectFrom("threads")
			.select(["summary", "summary_through", "summary_coverage", "last_message_at"])
			.where("id", "=", id),
	);
	if (!thread || isStoredSummaryUsable(db, { id, ...thread })) return thread;
	return { ...thread, summary: null, summary_through: null, summary_coverage: null };
}

/**
 * `thread` without its summary columns when the summary may repeat redacted text
 * (#914). For rows read whole, such as API responses; stored rows are unchanged.
 */
export function withoutStaleSummary<T extends StoredSummary & { summary: string | null }>(
	db: Database,
	thread: T,
): T {
	if (thread.summary === null || isStoredSummaryUsable(db, thread)) return thread;
	return {
		...thread,
		summary: null,
		summary_through: null,
		summary_model_id: null,
		summary_coverage: null,
	};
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

/** One link up the ancestry chain. An archived aux thread keeps its parent, whose session serves it (#968). */
export function findThreadParentIdById(
	db: Database,
	id: string,
): { parent_thread_id: string | null } | null {
	return getOne(
		db,
		queryBuilder.selectFrom("threads").select("parent_thread_id").where("id", "=", id),
	);
}

/**
 * The owning aux identity, or null for a main-agent thread.
 *
 * Behavioral code identifies aux threads by `agent_id IS NOT NULL`, never by the
 * `interface` tag (#201) — `interface='aux'` is descriptive only.
 *
 * Archived threads count too: work can still be queued for one, and it must not
 * run in the main loop because the thread looks like a main one (#968).
 */
export function findThreadAgentIdById(
	db: Database,
	id: string,
): { agent_id: string | null } | null {
	return getOne(db, queryBuilder.selectFrom("threads").select("agent_id").where("id", "=", id));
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
