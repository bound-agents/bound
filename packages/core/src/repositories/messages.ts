import type { Database } from "bun:sqlite";
import { type Message, type MessageRole, YARD_CLIENT_CALL_ID_PREFIX } from "@bound/shared";
import { type SqlBool, sql } from "kysely";
import {
	chunkKeys,
	getAll,
	getAllUncached,
	getOne,
	queryBuilder,
	withRows,
} from "../query-builder";

/** What redaction leaves in `messages.content`. */
export const REDACTED_CONTENT = "[redacted]";

/** Spelled as a literal so the planner can use the partial `idx_messages_redacted`. */
export const isRedacted = sql<SqlBool>`content = '[redacted]'`;

/** Threads holding a redacted message. Scans `messages` unless `idx_messages_redacted` exists. */
export function listThreadIdsWithRedactions(db: Database): string[] {
	return getAll(
		db,
		queryBuilder.selectFrom("messages").select("thread_id").distinct().where(isRedacted),
	).map((row) => row.thread_id);
}

/**
 * `SELECT *` over `messages`, narrowed to the `Message` domain shape: `role` is
 * the `MessageRole` union and `deleted` is declared non-null on `Message`.
 */
function selectMessageRow() {
	return queryBuilder
		.selectFrom("messages")
		.selectAll()
		.$narrowType<{ role: MessageRole; deleted: number }>();
}

export function findMessageById(db: Database, id: string): Message | null {
	return getOne(db, selectMessageRow().where("id", "=", id));
}

/** The oldest live request carrying the pre-stable-ID introspect correlation. */
export function findIntrospectRequestByCorrelationId(
	db: Database,
	threadId: string,
	correlationId: string,
): { id: string } | null {
	return getOne(
		db,
		queryBuilder
			.selectFrom("messages")
			.select("id")
			.where("thread_id", "=", threadId)
			.where("role", "=", "developer")
			.where("deleted", "=", 0)
			// Legacy IDs were random UUIDv4; do not adopt another dispatch's stable UUIDv5.
			.where(sql`substr(id, 15, 1)`, "=", "4")
			.where(
				sql`CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.introspect_id') END`,
				"=",
				correlationId,
			)
			.orderBy("created_at", "asc")
			.orderBy("id", "asc")
			.limit(1),
	);
}

/**
 * Map each given message row id to the HIGHEST `change_log` HLC recorded for it
 * (its latest write — insert or edit). Rows with no change_log entry (e.g. a
 * locally-originated row whose changelog batch hasn't flushed, or a non-synced
 * test row) are absent from the map. Used by the delegation segmenter to decide
 * which rows are confirmed-synced to a consumer: a row is range-coverable only
 * if its latest HLC is <= the consumer's confirmed watermark (R-UD6). Reading
 * `change_log` here keeps this single cross-table read in the repository layer
 * rather than inlined in feature code.
 */
export function getLatestChangeLogHlcForRows(
	db: Database,
	rowIds: readonly string[],
): Map<string, string> {
	const out = new Map<string, string>();
	if (rowIds.length === 0) return out;
	// Chunk to stay well under SQLite's parameter limit for very long threads.
	const CHUNK = 500;
	for (let i = 0; i < rowIds.length; i += CHUNK) {
		const chunk = rowIds.slice(i, i + CHUNK);
		const rows = getAll(
			db,
			queryBuilder
				.selectFrom("change_log")
				.select((eb) => ["row_id", eb.fn.max("hlc").as("hlc")])
				.where("table_name", "=", "messages")
				.where("row_id", "in", chunk)
				.groupBy("row_id"),
		);
		for (const r of rows) out.set(r.row_id, r.hlc);
	}
	return out;
}

/** Columns whose value decides what a range renders, or whether it counts the row. */
const RANGE_IMAGE_COLUMNS = [
	"thread_id",
	"role",
	"content",
	"model_id",
	"tool_name",
	"created_at",
	"modified_at",
	"host_origin",
	"metadata",
] as const;

/**
 * The rows whose CURRENT version a peer at `watermark` has confirmed (R-UD6).
 *
 * The latest `change_log` HLC alone does not say this: recovery and row pulls
 * replace a row from the hub without logging it, so the HLC still names the
 * older version. Both leave a `snapshot_applied_rows` marker (never pruned)
 * holding the version they wrote. While the marker matches the row, the row
 * counts only if its latest logged image is the same one, as after a reseed of
 * identical rows or a local edit that landed on the same timestamp.
 *
 * With `prunedIsConfirmed`, a row with neither a log entry nor a matching marker
 * counts too: pruning drops an entry only once every tracked peer confirmed it.
 */
export function listConfirmedMessageIds(
	db: Database,
	rowIds: readonly string[],
	watermark: string,
	options?: { prunedIsConfirmed?: boolean },
): Set<string> {
	const hlcs = getLatestChangeLogHlcForRows(db, rowIds);
	const confirmed = new Set(
		rowIds.filter((id) => {
			const hlc = hlcs.get(id);
			return hlc === undefined ? options?.prunedIsConfirmed === true : hlc <= watermark;
		}),
	);
	const supplied = chunkKeys([...confirmed]).flatMap((chunk) =>
		getAllUncached(
			db,
			queryBuilder
				.selectFrom("snapshot_applied_rows as s")
				.innerJoin("messages as m", "m.id", "s.row_id")
				.select("m.id")
				.where("s.table_name", "=", "messages")
				.where("s.row_id", "in", chunk)
				.where(sql<SqlBool>`s.modified_at IS m.modified_at`),
		),
	);
	if (supplied.length === 0) return confirmed;

	const sameImage = sql<SqlBool>`${sql.join(
		RANGE_IMAGE_COLUMNS.map(
			(column) =>
				sql`json_extract(c.row_data, ${sql.lit(`$.${column}`)}) IS ${sql.ref(`m.${column}`)}`,
		),
		sql` AND `,
	)}`;
	const logged = new Set(
		chunkKeys(supplied.flatMap(({ id }) => hlcs.get(id) ?? [])).flatMap((chunk) =>
			getAllUncached(
				db,
				queryBuilder
					.selectFrom("change_log as c")
					.innerJoin("messages as m", "m.id", "c.row_id")
					.select("m.id")
					.where("c.hlc", "in", chunk)
					.where(sameImage)
					.where(
						sql<SqlBool>`coalesce(json_extract(c.row_data, '$.deleted'), 0) = coalesce(m.deleted, 0)`,
					),
			).map(({ id }) => id),
		),
	);
	for (const { id } of supplied) if (!logged.has(id)) confirmed.delete(id);
	return confirmed;
}

/**
 * Deleted rows of a thread created at or before `createdAt`, oldest first.
 *
 * `deleted` and `created_at` are stored after `content`, so reading them from the
 * table would walk overflow pages. Subtracting the live index from the full one
 * is index-only; the table is read for the ids of deleted rows alone.
 */
export function listDeletedMessagesThrough(
	db: Database,
	threadId: string,
	createdAt: string,
): Array<{ id: string; created_at: string }> {
	const rowId = sql<number>`rowid`;
	const through = queryBuilder
		.selectFrom("messages")
		.select(["created_at", rowId.as("rid")])
		.where("thread_id", "=", threadId)
		.where("created_at", "<=", createdAt);
	return getAll(
		db,
		queryBuilder
			.selectFrom(through.except(through.where("deleted", "=", sql<number>`0`)).as("d"))
			.innerJoin("messages as m", (join) => join.on(sql<SqlBool>`m.rowid = d.rid`))
			.select(["m.id", "d.created_at"])
			.orderBy("d.created_at", "asc"),
		threadId,
	);
}

/** The columns a user row's `<user-message>` envelope renders from, for rows that carry metadata. */
export function listUserMessageEnvelopeInputs(
	db: Database,
	rowIds: readonly string[],
): Array<{ id: string; created_at: string; metadata: string | null }> {
	return chunkKeys([...rowIds]).flatMap((chunk) =>
		getAll(
			db,
			queryBuilder
				.selectFrom("messages")
				.select(["id", "created_at", "metadata"])
				.where("id", "in", chunk)
				.where("role", "=", "user")
				.where("metadata", "is not", null),
		),
	);
}

export function listMessagesByThread(db: Database, threadId: string): Message[] {
	return getAll(
		db,
		selectMessageRow()
			.where("thread_id", "=", threadId)
			.where("deleted", "=", 0)
			.orderBy("created_at", "asc"),
		threadId,
	);
}

/** The thread's live purge records, whose content lists the purged message IDs (R-ET107). */
export function listLivePurgeRecordsByThread(
	db: Database,
	threadId: string,
): Array<{ id: string; content: string }> {
	return getAll(
		db,
		queryBuilder
			.selectFrom("messages")
			.select(["id", "content"])
			.where("thread_id", "=", threadId)
			.where("role", "=", "purge")
			.where("deleted", "=", 0),
		threadId,
	);
}

export function findLiveMessageByIdAndThread(
	db: Database,
	id: string,
	threadId: string,
): Message | null {
	return getOne(
		db,
		selectMessageRow()
			.where("id", "=", id)
			.where("thread_id", "=", threadId)
			.where("deleted", "=", 0),
	);
}

export function countLiveMessagesByThread(db: Database, threadId: string): number {
	const row = getOne(
		db,
		queryBuilder
			.selectFrom("messages")
			.select((eb) => eb.fn.countAll<number>().as("count"))
			.where("thread_id", "=", threadId)
			.where("deleted", "=", 0),
	);
	return row?.count ?? 0;
}

/**
 * Count live background (deferred, #76) tool calls in flight on a thread.
 *
 * A deferred tool's placeholder `tool_result` carries `metadata.background =
 * true`; `resolveDeferredToolResult` strips the key when the real result lands.
 * So the count of rows still carrying it IS the in-flight count — derived from
 * state, never tallied, which is what lets a reconnecting client resync instead
 * of drifting.
 */
export function countBackgroundToolCallsByThread(db: Database, threadId: string): number {
	const row = getOne(
		db,
		queryBuilder
			.selectFrom("messages")
			.select((eb) => eb.fn.countAll<number>().as("count"))
			.where("thread_id", "=", threadId)
			.where("role", "=", "tool_result")
			.where("deleted", "=", 0)
			.where(sql`json_extract(metadata, '$.background')`, "=", 1),
	);
	return row?.count ?? 0;
}

export function countLiveAssistantMessagesByThread(db: Database, threadId: string): number {
	const row = getOne(
		db,
		queryBuilder
			.selectFrom("messages")
			.select((eb) => eb.fn.countAll<number>().as("count"))
			.where("thread_id", "=", threadId)
			.where("role", "=", "assistant")
			.where("deleted", "=", 0),
	);
	return row?.count ?? 0;
}

export function countAssistantMessages(db: Database): number {
	const row = getOne(
		db,
		queryBuilder
			.selectFrom("messages")
			.select((eb) => eb.fn.countAll<number>().as("count"))
			.where("role", "=", "assistant"),
	);
	return row?.count ?? 0;
}

/** Newest N live messages for a thread, returned in chronological (ASC) order. */
export function listLiveMessagesByThreadNewestFirst(
	db: Database,
	threadId: string,
	limit: number,
): Message[] {
	return getAll(
		db,
		queryBuilder
			.selectFrom(
				selectMessageRow()
					.where("thread_id", "=", threadId)
					.where("deleted", "=", 0)
					.orderBy("created_at", "desc")
					.limit(limit)
					.as("sub"),
			)
			.selectAll()
			.orderBy("created_at", "asc"),
	);
}

export function findFirstMessageContentByThreadAndRole(
	db: Database,
	threadId: string,
	role: string,
): { content: string } | null {
	return getOne(
		db,
		queryBuilder
			.selectFrom("messages")
			.select("content")
			.where("thread_id", "=", threadId)
			.where("role", "=", role)
			.orderBy("created_at")
			.limit(1),
	);
}

/** Id of the message {@link findFirstMessageContentByThreadAndRole} reads. */
export function findFirstMessageIdByThreadAndRole(
	db: Database,
	threadId: string,
	role: string,
): string | null {
	const row = getOne(
		db,
		queryBuilder
			.selectFrom("messages")
			.select("id")
			.where("thread_id", "=", threadId)
			.where("role", "=", role)
			.orderBy("created_at")
			.limit(1),
	);
	return row?.id ?? null;
}

interface SummaryDeltaRow {
	id: string;
	role: string;
	content: string;
	created_at: string;
}

/**
 * #480: summary-extraction delta. Live rows strictly after the composite
 * `(created_at, id)` cursor, in that deterministic order. The `id` tiebreak
 * keeps equal-timestamp rows distinguishable: a row sharing the cursor's
 * timestamp but sorting after its id is still delivered. A null cursor reads
 * the whole live thread. Deleted rows never enter summary input.
 *
 * Rows are read newest first until `enough` returns true, so rebuilding the
 * summary of a long thread reads only what fits its prompt (#909). Content is
 * cut to what that prompt can show: nothing for other roles, and the start of a
 * tool result.
 */
export function listSummaryDeltaByThread(
	db: Database,
	threadId: string,
	cursor: { createdAt: string; id: string } | null,
	enough: (row: SummaryDeltaRow) => boolean = () => false,
): SummaryDeltaRow[] {
	let q = queryBuilder
		.selectFrom("messages")
		.select([
			"id",
			"role",
			sql<string>`CASE WHEN role IN ('user', 'assistant', 'tool_call') THEN content WHEN role = 'tool_result' THEN substr(content, 1, 1000) ELSE '' END`.as(
				"content",
			),
			"created_at",
		])
		.where("thread_id", "=", threadId)
		.where("deleted", "=", 0);
	if (cursor) {
		const { createdAt, id } = cursor;
		q = q.where((eb) =>
			eb.or([
				eb("created_at", ">", createdAt),
				eb.and([eb("created_at", "=", createdAt), eb("id", ">", id)]),
			]),
		);
	}
	return withRows(
		db,
		q.orderBy("created_at", "desc").orderBy("id", "desc"),
		(rows) => {
			const read: SummaryDeltaRow[] = [];
			for (const row of rows) {
				read.push(row);
				if (enough(row)) break;
			}
			return read.reverse();
		},
		threadId,
	);
}

/** Live rows per role in the same window, without their content. */
export function countSummaryDeltaByRole(
	db: Database,
	threadId: string,
	cursor: { createdAt: string; id: string } | null,
): Map<string, number> {
	let q = queryBuilder
		.selectFrom("messages")
		.select((eb) => ["role", eb.fn.countAll<number>().as("count")])
		.where("thread_id", "=", threadId)
		.where("deleted", "=", 0)
		.groupBy("role");
	if (cursor) {
		const { createdAt, id } = cursor;
		q = q.where((eb) =>
			eb.or([
				eb("created_at", ">", createdAt),
				eb.and([eb("created_at", "=", createdAt), eb("id", ">", id)]),
			]),
		);
	}
	return new Map(getAll(db, q, threadId).map((row) => [row.role, row.count]));
}

/** #480: count of live rows after the summary cursor (same predicate as {@link listSummaryDeltaByThread}). */
export function countSummaryDeltaByThread(
	db: Database,
	threadId: string,
	cursor: { createdAt: string; id: string } | null,
): number {
	let q = queryBuilder
		.selectFrom("messages")
		.select((eb) => eb.fn.countAll<number>().as("count"))
		.where("thread_id", "=", threadId)
		.where("deleted", "=", 0);
	if (cursor) {
		const { createdAt, id } = cursor;
		q = q.where((eb) =>
			eb.or([
				eb("created_at", ">", createdAt),
				eb.and([eb("created_at", "=", createdAt), eb("id", ">", id)]),
			]),
		);
	}
	return getOne(db, q, threadId)?.count ?? 0;
}

/** The newest live user row, ties broken like the history projection. */
export function findLatestLiveUserMessageByThread(
	db: Database,
	threadId: string,
): { content: string; created_at: string } | null {
	return getOne(
		db,
		queryBuilder
			.selectFrom("messages")
			.select(["content", "created_at"])
			.where("thread_id", "=", threadId)
			.where("deleted", "=", 0)
			.where("role", "=", "user")
			.orderBy("created_at", "desc")
			.orderBy(sql`rowid`, "desc")
			.limit(1),
	);
}

export function listRecentLiveMessageContentByThread(
	db: Database,
	threadId: string,
	limit: number,
): Array<{ content: string }> {
	return getAll(
		db,
		queryBuilder
			.selectFrom("messages")
			.select("content")
			.where("thread_id", "=", threadId)
			.where("deleted", "=", 0)
			.orderBy("created_at", "desc")
			.limit(limit),
		threadId,
	);
}

export function findLatestLiveAssistantMessageCreatedAtByThread(
	db: Database,
	threadId: string,
): { created_at: string } | null {
	return getOne(db, latestLiveCreatedAt(threadId).where("role", "=", "assistant"));
}

export function findFirstLiveUserMessageByThreadSince(
	db: Database,
	threadId: string,
	since: string,
): { id: string; content: string; role: "user" } | null {
	return getOne(
		db,
		queryBuilder
			.selectFrom("messages")
			.select(["id", "content", "role"])
			.where("thread_id", "=", threadId)
			.where("role", "=", "user")
			.where("deleted", "=", 0)
			.where("created_at", ">", since)
			.orderBy("created_at", "asc")
			.limit(1)
			.$narrowType<{ role: "user" }>(),
	);
}

export function findLatestLiveMessageCreatedAtByThread(
	db: Database,
	threadId: string,
): { created_at: string } | null {
	return getOne(db, latestLiveCreatedAt(threadId));
}

/** Newest live `created_at` on a thread; callers add a `role` filter as needed. */
function latestLiveCreatedAt(threadId: string) {
	return queryBuilder
		.selectFrom("messages")
		.select("created_at")
		.where("thread_id", "=", threadId)
		.where("deleted", "=", 0)
		.orderBy("created_at", "desc")
		.limit(1);
}

/**
 * Live user-role rows a main agent dispatched into this thread, oldest first:
 * the aux errand seeds (`metadata.sender_role = "main"`, see the aux tool's
 * invoke). Malformed metadata never matches (and never throws).
 */
export function listLiveMainSenderUserMessagesByThread(
	db: Database,
	threadId: string,
): Array<{ id: string; content: string; created_at: string }> {
	return getAll(
		db,
		liveMainSenderUserMessages(threadId)
			.select(["id", "content", "created_at"])
			.orderBy("created_at", "asc")
			.orderBy("id", "asc"),
	);
}

/** Ids of those rows within the {@link listSummaryDeltaByThread} window, without their content. */
export function listLiveMainSenderUserMessageIdsByThread(
	db: Database,
	threadId: string,
	cursor: { createdAt: string; id: string } | null,
): Array<{ id: string }> {
	let q = liveMainSenderUserMessages(threadId).select("id");
	if (cursor) {
		const { createdAt, id } = cursor;
		q = q.where((eb) =>
			eb.or([
				eb("created_at", ">", createdAt),
				eb.and([eb("created_at", "=", createdAt), eb("id", ">", id)]),
			]),
		);
	}
	return getAll(db, q.orderBy("created_at", "asc").orderBy("id", "asc"));
}

function liveMainSenderUserMessages(threadId: string) {
	return queryBuilder
		.selectFrom("messages")
		.where("thread_id", "=", threadId)
		.where("deleted", "=", 0)
		.where("role", "=", "user")
		.where(
			sql<number>`CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.sender_role') = 'main' ELSE 0 END`,
			"=",
			1,
		);
}

/**
 * Columns the delta/projection readers select. They omit `exit_code` (and the
 * projections omit `deleted`) yet are typed `Message[]`, so those readers keep a
 * `$castTo<Message>()`. `metadata` is read for user rows only: it feeds the
 * `<user-message>` envelope, and other roles' bags (MCP app bindings, call
 * lists) can be large and are never rendered. A tool result gives only the call it
 * names, which decides its place in the context (#1016).
 */
const MESSAGE_PROJECTION_COLUMNS = [
	"id",
	"thread_id",
	"role",
	"content",
	"model_id",
	"tool_name",
	"created_at",
	"modified_at",
	"host_origin",
	sql<string | null>`CASE WHEN role = 'user' THEN metadata
		WHEN role = 'tool_result' AND json_valid(metadata) AND json_extract(metadata, '$.background_placeholder') IS NOT NULL
			AND json_extract(metadata, '$.call_message') IS NOT NULL
		THEN json_object('call_message', json_extract(metadata, '$.call_message'),
			'background_placeholder', json_extract(metadata, '$.background_placeholder'),
			'background_delivered_at', json_extract(metadata, '$.background_delivered_at'))
		WHEN role = 'tool_result' AND json_valid(metadata) AND json_extract(metadata, '$.background_placeholder') IS NOT NULL
		THEN json_object('background_placeholder', json_extract(metadata, '$.background_placeholder'),
			'background_delivered_at', json_extract(metadata, '$.background_delivered_at'))
		WHEN role = 'tool_result' AND json_valid(metadata) AND json_extract(metadata, '$.call_message') IS NOT NULL
		THEN json_object('call_message', json_extract(metadata, '$.call_message')) END`.as("metadata"),
] as const;

export function listLiveMessageDeltaByThreadSince(
	db: Database,
	threadId: string,
	since: string,
): Message[] {
	return getAll(
		db,
		queryBuilder
			.selectFrom("messages")
			.select([...MESSAGE_PROJECTION_COLUMNS, "deleted"])
			.where("thread_id", "=", threadId)
			.where("deleted", "=", 0)
			.where("created_at", ">", since)
			.orderBy("created_at", "asc")
			.orderBy(sql`rowid`, "asc")
			.$castTo<Message>(),
		threadId,
	);
}

/** The history a cached context was built from, as cheap facts to compare later (#884). */
export interface ThreadHistoryMark {
	/** `created_at` of the newest live row; `""` for an empty thread. */
	lastMessageCreatedAt: string;
	/** Live rows at or before that instant. */
	liveCount: number;
	/** Newest `message_edits.seq` recorded for the thread. */
	editSeq: number;
}

export function readThreadHistoryMark(db: Database, threadId: string): ThreadHistoryMark {
	const lastMessageCreatedAt =
		findLatestLiveMessageCreatedAtByThread(db, threadId)?.created_at ?? "";
	return {
		lastMessageCreatedAt,
		liveCount: countLiveMessagesThrough(db, threadId, lastMessageCreatedAt),
		editSeq: findLatestMessageEditSeq(db, threadId),
	};
}

/** Newest `message_edits.seq` recorded for the thread; 0 when no message was edited. */
export function findLatestMessageEditSeq(db: Database, threadId: string): number {
	const edit = getOne(
		db,
		queryBuilder
			.selectFrom("message_edits")
			.select("seq")
			.where("thread_id", "=", threadId)
			.orderBy("seq", "desc")
			.limit(1),
	);
	return edit?.seq ?? 0;
}

/**
 * True when every row at or before the mark is as it was: none was edited or
 * removed (`message_edits`), and none arrived late or in the mark's own
 * millisecond (a higher count). Changes to newer rows do not matter; the delta
 * read picks those up.
 */
export function isThreadHistoryUnchanged(
	db: Database,
	threadId: string,
	mark: ThreadHistoryMark,
): boolean {
	return (
		!hasMessageEditSince(db, threadId, mark.editSeq, mark.lastMessageCreatedAt) &&
		countLiveMessagesThrough(db, threadId, mark.lastMessageCreatedAt) === mark.liveCount
	);
}

/** Whether a message was edited after `editSeq`, optionally only rows created by `through`. */
export function hasMessageEditSince(
	db: Database,
	threadId: string,
	editSeq: number,
	through?: string,
): boolean {
	let q = queryBuilder
		.selectFrom("message_edits")
		.select("seq")
		.where("thread_id", "=", threadId)
		.where("seq", ">", editSeq)
		.limit(1);
	if (through !== undefined) q = q.where("created_at", "<=", through);
	return getOne(db, q) !== null;
}

/**
 * #1099: ids of the messages edited after `editSeq`, optionally only rows created
 * by `through`. The warm path accepts an edit only when it can name every row.
 */
export function listMessageEditIdsSince(
	db: Database,
	threadId: string,
	editSeq: number,
	through?: string,
): string[] {
	let q = queryBuilder
		.selectFrom("message_edits")
		.select("message_id")
		.where("thread_id", "=", threadId)
		.where("seq", ">", editSeq);
	if (through !== undefined) q = q.where("created_at", "<=", through);
	return getAll(db, q.orderBy("seq", "asc")).map((r) => r.message_id);
}

/**
 * #1099: no row at or before the mark arrived late or was removed. Edits are
 * checked separately by the caller, which may accept some of them.
 */
export function isThreadRowCountUnchanged(
	db: Database,
	threadId: string,
	mark: ThreadHistoryMark,
): boolean {
	return countLiveMessagesThrough(db, threadId, mark.lastMessageCreatedAt) === mark.liveCount;
}

/** Reads only the partial live index, never message rows; `deleted = 0` must stay a literal. */
function countLiveMessagesThrough(db: Database, threadId: string, through: string): number {
	const row = getOne(
		db,
		queryBuilder
			.selectFrom("messages")
			.select((eb) => eb.fn.countAll<number>().as("count"))
			.where("thread_id", "=", threadId)
			.where("deleted", "=", sql<number>`0`)
			.where("created_at", "<=", through),
	);
	return row?.count ?? 0;
}

export function listLiveMessageProjectionByThreadNewestFirst(
	db: Database,
	threadId: string,
	limit: number,
): Message[] {
	return getAll(
		db,
		queryBuilder
			.selectFrom("messages")
			.select(MESSAGE_PROJECTION_COLUMNS)
			.where("thread_id", "=", threadId)
			.where("deleted", "=", 0)
			.orderBy("created_at", "desc")
			.orderBy(sql`rowid`, "desc")
			.limit(limit)
			.$castTo<Message>(),
		threadId,
	);
}

// Bound the expensive point reads even if the thread starts with a run of Yard rows.
const MAX_PREFIX_YARD_SKIPS = 64;

/** Oldest live prefix matching the already Yard-filtered assembled source IDs. */
export function listLiveMessageProjectionPrefix(
	db: Database,
	threadId: string,
	sourceIds: readonly (string | undefined)[],
	byteLimit: number,
): Message[] {
	if (sourceIds.length === 0) return [];
	const rowId = sql<number>`rowid`;
	// The partial live index supplies the predicate and order. Reading a table
	// column after content (even tool_name) can traverse its overflow pages.
	const candidates = queryBuilder
		.selectFrom("messages")
		.select(["id", rowId.as("rid"), "role", sql<number>`octet_length(content)`.as("bytes")])
		.where("thread_id", "=", threadId)
		.where("deleted", "=", sql<number>`0`)
		.orderBy("created_at", "asc")
		.orderBy(rowId, "asc")
		.limit(sourceIds.length + MAX_PREFIX_YARD_SKIPS);
	const ids = withRows(
		db,
		candidates,
		(rows) => {
			const ids: number[] = [];
			let bytes = 0;
			let skipped = 0;
			for (const candidate of rows) {
				const expected = sourceIds[ids.length];
				if (candidate.id !== expected) {
					// Known matching IDs were already filtered by assembly. When an ID
					// differs or is unavailable, only a tool result could be Yard bookkeeping.
					if (candidate.role === "tool_result") {
						if (skipped === MAX_PREFIX_YARD_SKIPS) break;
						const row = getOne(
							db,
							queryBuilder
								.selectFrom("messages")
								.select("tool_name")
								.where(rowId, "=", candidate.rid),
							threadId,
						);
						if (row?.tool_name?.startsWith(YARD_CLIENT_CALL_ID_PREFIX)) {
							skipped++;
							continue;
						}
					}
					if (expected !== undefined) break;
				}
				bytes += candidate.bytes;
				if (bytes > byteLimit) break;
				ids.push(candidate.rid);
				if (ids.length === sourceIds.length) break;
			}
			return ids;
		},
		threadId,
	);
	return chunkKeys(ids).flatMap((chunk) =>
		getAll(
			db,
			queryBuilder
				.selectFrom("messages")
				.select(MESSAGE_PROJECTION_COLUMNS)
				.where(rowId, "in", chunk)
				.orderBy("created_at", "asc")
				.orderBy(rowId, "asc")
				.$castTo<Message>(),
		),
	);
}

/**
 * Live, non-Yard rows of a thread created exactly at `createdAt`, counted up to
 * `limit`. Only a tool result needs a read past `content`, for its Yard marker.
 */
export function countLiveMessageProjectionAt(
	db: Database,
	threadId: string,
	createdAt: string,
	limit: number,
): number {
	const rowId = sql<number>`rowid`;
	return withRows(
		db,
		queryBuilder
			.selectFrom("messages")
			.select([rowId.as("rid"), "role"])
			.where("thread_id", "=", threadId)
			.where("deleted", "=", sql<number>`0`)
			.where("created_at", "=", createdAt),
		(rows) => {
			let count = 0;
			for (const { rid, role } of rows) {
				if (role === "tool_result") {
					const row = getOne(
						db,
						queryBuilder.selectFrom("messages").select("tool_name").where(rowId, "=", rid),
						threadId,
					);
					if (row?.tool_name?.startsWith(YARD_CLIENT_CALL_ID_PREFIX)) continue;
				}
				if (++count >= limit) break;
			}
			return count;
		},
		threadId,
	);
}

/** A legacy receiver discards live rows beyond its newest-first window. No content is read. */
export function exceedsLiveMessageProjectionLimit(
	db: Database,
	threadId: string,
	limit: number,
): boolean {
	return (
		getOne(
			db,
			queryBuilder
				.selectFrom("messages")
				.select(sql<number>`1`.as("present"))
				.where("thread_id", "=", threadId)
				.where("deleted", "=", sql<number>`0`)
				.orderBy("created_at", "desc")
				.orderBy(sql`rowid`, "desc")
				.limit(1)
				.offset(limit),
			threadId,
		) !== null
	);
}

/** Range named by a delegation `range` segment, as the receiver resolves it. */
export interface LiveMessageProjectionRange {
	anchorCreatedAt: string;
	count: number;
}

// UTF-8 byte order (SQLite BINARY) and UTF-16 unit order (JS `<=`) agree when
// one side is ASCII: the first differing character decides both comparisons.
function isAscii(value: string): boolean {
	for (let i = 0; i < value.length; i++) if (value.charCodeAt(i) > 0x7f) return false;
	return true;
}

/**
 * The rows a range pointer names, read up to the last returned row only.
 *
 * Same result as taking the newest `windowLimit` live rows, reversing them to
 * (created_at, rowid) ASC, dropping `skip` rows and rows whose `created_at` is
 * after the anchor (JS string order), then keeping the first `count`. A short
 * result therefore holds every match in the window. Neither the window bound
 * nor the anchor filter reads `content`, and the partial live index supplies
 * the order, so rows after the range are never visited.
 */
export function listLiveMessageProjectionRange(
	db: Database,
	threadId: string,
	{ anchorCreatedAt, count }: LiveMessageProjectionRange,
	windowLimit: number,
	skip: (row: Message) => boolean,
): Message[] {
	if (count <= 0) return [];
	const rowId = sql<number>`rowid`;
	// One read snapshot: a concurrent insert must not move the window between reads.
	return db.transaction(() => {
		// Index-only: the oldest row of the newest-first window, if the window is full.
		const start = getOne(
			db,
			queryBuilder
				.selectFrom("messages")
				.select(["created_at", rowId.as("rid")])
				.where("thread_id", "=", threadId)
				.where("deleted", "=", sql<number>`0`)
				.orderBy("created_at", "desc")
				.orderBy(rowId, "desc")
				.limit(1)
				.offset(windowLimit - 1),
			threadId,
		);
		let query = queryBuilder
			.selectFrom("messages")
			.select(MESSAGE_PROJECTION_COLUMNS)
			.where("thread_id", "=", threadId)
			.where("deleted", "=", sql<number>`0`);
		if (isAscii(anchorCreatedAt)) query = query.where("created_at", "<=", anchorCreatedAt);
		if (start) {
			query = query
				.where("created_at", ">=", start.created_at)
				.where(sql<SqlBool>`(created_at, rowid) >= (${start.created_at}, ${start.rid})`);
		}
		return withRows(
			db,
			query.orderBy("created_at", "asc").orderBy(rowId, "asc").$castTo<Message>(),
			(rows) => {
				const out: Message[] = [];
				for (const row of rows) {
					// Repeat the anchor test in JS: it is the authority for non-ASCII anchors.
					if (skip(row) || !(row.created_at <= anchorCreatedAt)) continue;
					out.push(row);
					if (out.length === count) break;
				}
				return out;
			},
			threadId,
		);
	})();
}

/**
 * `metadata` when it is valid JSON, else NULL. `json_extract` on it never raises, whatever
 * order SQLite evaluates the surrounding test in (#936).
 */
const VALID_METADATA = sql`CASE WHEN json_valid(messages.metadata) THEN messages.metadata END`;

/** The run a row names: its own `agent_run` marker, or for a tool result, its call's (#936). */
const ROW_RUN_ID = sql<string | null>`coalesce(
	json_extract(${VALID_METADATA}, '$.agent_run.id'),
	(SELECT json_extract(CASE WHEN json_valid(c.metadata) THEN c.metadata END, '$.agent_run.id')
		FROM messages c WHERE c.id = json_extract(${VALID_METADATA}, '$.call_message'))
)`;

/**
 * A scheduler wakeup row. True or false, never NULL, for any metadata (NULL, not JSON,
 * not an object), so `NOT` of it keeps every other row (#936).
 */
const IS_SCHEDULER_WAKEUP = sql<SqlBool>`(role = 'developer'
	AND json_extract(${VALID_METADATA}, '$.source') IS 'scheduler')`;

/** Identity of the run a no-history assembly loads (#936). */
export interface RunRowIdentity {
	/** `agent_run.id` the run stamps on its replies and tool calls. */
	runId?: string;
	/** The run's own scheduler wakeup row. */
	wakeupMessageId?: string;
	/** For an intake turn, the claimed intake message that started it. Ignored with a wakeup. */
	intakeMessageId?: string;
}

/**
 * Live rows of one task run, or of one intake turn on a task's thread.
 *
 * Without an anchor row, the clock decides: rows written at or after `since` and not edited
 * before it. An earlier run's row can be dated past `since` when the thread holds a
 * future-dated message (#917), but its `modified_at` keeps the time it was written.
 *
 * A scheduled run is named by its wakeup row and the `agent_run.id` its loop stamps; given
 * both, its wakeup and rows naming its run (an `agent_run` marker, or a tool result whose
 * call has one) are chosen by that identity, whatever their clocks say (#936), and other
 * scheduler wakeups and rows naming another run are left out. Rows that name no run fall
 * back to the clock as described at the filter below.
 *
 * An intake turn (`intakeMessageId`) keeps every row the clock keeps, rows naming another
 * run included: the user may be answering a task's report or an earlier turn. It only adds
 * its own intake message and rows naming its run that a skewed clock dates before `since`.
 *
 * Rows naming the run are written by the loop on this host through `insertMessageRow`,
 * which dates them after every row already in the thread, the anchor included, so they lie
 * in the indexed window from the earlier of `since` and the anchor's `created_at`. Only a
 * result of one of the run's calls can come from another host (a relayed client result) and
 * be dated earlier; those are found by scanning the thread's tool results, which happens
 * only when the run has made a call.
 */
export function listLiveMessageProjectionByThreadSince(
	db: Database,
	threadId: string,
	since: string,
	run: RunRowIdentity = {},
): Message[] {
	const wakeupId = run.wakeupMessageId ?? null;
	const intakeId = wakeupId === null ? (run.intakeMessageId ?? null) : null;
	const anchorId = wakeupId ?? intakeId;
	const runId = anchorId === null ? null : (run.runId ?? null);
	const clock = sql<SqlBool>`(messages.created_at >= ${since}
		AND (messages.modified_at IS NULL OR messages.modified_at >= ${since}))`;
	const floor = sql`min(${since}, coalesce((SELECT created_at FROM messages WHERE id = ${anchorId}), ${since}))`;
	// Rows naming the run, which all lie in the window (see above); a result's call is one.
	const runCalls = sql`SELECT id FROM messages WHERE thread_id = ${threadId} AND created_at >= ${floor}
		AND instr(metadata, ${runId}) > 0`;
	const candidates = sql<SqlBool>`rowid IN (
		SELECT rowid FROM messages WHERE thread_id = ${threadId} AND created_at >= ${floor}
		UNION ALL
		SELECT rowid FROM messages WHERE id = ${anchorId} AND thread_id = ${threadId}
		UNION ALL
		SELECT rowid FROM messages r WHERE EXISTS (${runCalls})
			AND r.thread_id = ${threadId} AND r.role = 'tool_result'
			AND instr(r.metadata, '"call_message"') > 0
			AND json_extract(CASE WHEN json_valid(r.metadata) THEN r.metadata END, '$.call_message')
				IN (${runCalls}))`;
	const filter =
		anchorId === null
			? sql<SqlBool>`messages.created_at >= ${since} AND ${clock}`
			: intakeId !== null
				? sql<SqlBool>`${candidates} AND (id = ${intakeId}
					OR coalesce(${ROW_RUN_ID} = ${runId}, 0)
					OR ${clock})`
				: sql<SqlBool>`${candidates} AND (id = ${wakeupId}
					OR coalesce(${ROW_RUN_ID} = ${runId}, 0)
					OR (${runId} IS NULL OR ${ROW_RUN_ID} IS NULL)
						AND NOT ${IS_SCHEDULER_WAKEUP}
						-- A row from the wakeup's host is dated by insertMessageRow after every row
						-- stored there before it, so created_at alone orders it against the wakeup,
						-- even when the wakeup was pushed past a future-dated row. Its modified_at
						-- stays on that host's clock and may be earlier than the wakeup's created_at.
						-- A row from another host is timed against since.
						AND coalesce(
							(SELECT CASE WHEN w.host_origin = messages.host_origin
									AND json_extract(CASE WHEN json_valid(w.metadata) THEN w.metadata END, '$.source') IS 'scheduler'
								THEN messages.created_at >= w.created_at END
								FROM messages w WHERE w.id = ${wakeupId}),
							${clock}))`;
	return getAll(
		db,
		queryBuilder
			.selectFrom("messages")
			.select(MESSAGE_PROJECTION_COLUMNS)
			.where("thread_id", "=", threadId)
			.where("deleted", "=", 0)
			.where(filter)
			.orderBy("created_at", "asc")
			.orderBy(sql`rowid`, "asc")
			.$castTo<Message>(),
		threadId,
	);
}

/**
 * Read a client tool's persisted result for one `(thread_id, call_id)`.
 *
 * The WS layer persists a client tool result as a `tool_result` row with
 * `tool_name = call_id` (host-parity with the native dispatch return), so this
 * is the durable handoff a caller polls when it dispatched a client tool and
 * needs the answer inline rather than via a loop re-wake. Newest row wins:
 * `call_id`s are only unique within a turn, not across a thread's lifetime.
 * `callMessage` limits it to results that name that call, or that name none when null (#1021).
 */
export function findToolResultByThreadAndCallId(
	db: Database,
	threadId: string,
	callId: string,
	callMessage?: string | null,
): { content: string; exit_code: number | null } | null {
	let q = latestLiveToolResult(threadId, callId).select(["content", "exit_code"]);
	if (callMessage !== undefined) q = q.where(namesCall(callMessage));
	return getOne(db, q);
}

/**
 * `tool_call` rows a caller that is not a loop stored under `scope` (its turn or
 * session), newest first (#1089). MCP request IDs restart in each session, so a
 * call ID is only looked up among these.
 */
export function listInlineToolCallRows(
	db: Database,
	threadId: string,
	scope: string,
): Array<{ id: string; content: string }> {
	return getAll(
		db,
		queryBuilder
			.selectFrom("messages")
			.select(["id", "content"])
			.where("thread_id", "=", threadId)
			.where("role", "=", "tool_call")
			.where("deleted", "=", 0)
			.where(
				sql<boolean>`CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.inline_scope') END = ${scope}`,
			)
			.orderBy("created_at", "desc"),
	);
}

/** The `tool_call` row that a result names is `callMessage`, or it names none when null (#1016). */
function namesCall(callMessage: string | null) {
	return sql<boolean>`CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.call_message') END IS ${callMessage}`;
}

/**
 * The newest live result of `callId` that names the client call row `callRow`, or that names
 * none when `callRow` is null (#1016). A call ID can be reused, so the ID alone is not enough.
 */
export function findToolResultByCallRow(
	db: Database,
	threadId: string,
	callId: string,
	callRow: string | null,
): { content: string; exit_code: number | null } | null {
	return getOne(
		db,
		latestLiveToolResult(threadId, callId)
			.select(["content", "exit_code"])
			.where(sql<boolean>`json_extract(metadata, '$.call_row') IS ${callRow}`),
	);
}

/**
 * Producer-side `tool_result` rows for relayed client tool calls whose wait
 * ended without a verdict (#788). The row carries
 * `metadata.relay_client_pending.await_id`: the relay request id a late
 * `client_result`/`error` response correlates by. Oldest first; optionally
 * scoped to one thread.
 */
export function listRelayPendingClientToolResults(
	db: Database,
	threadId?: string,
): Array<{
	id: string;
	thread_id: string;
	tool_name: string;
	metadata: string;
	await_id: string;
}> {
	let q = queryBuilder
		.selectFrom("messages")
		.select([
			"id",
			"thread_id",
			sql<string>`tool_name`.as("tool_name"),
			sql<string>`metadata`.as("metadata"),
			sql<string>`json_extract(metadata, '$.relay_client_pending.await_id')`.as("await_id"),
		])
		.where("role", "=", "tool_result")
		.where("deleted", "=", 0)
		.where(sql<boolean>`json_extract(metadata, '$.relay_client_pending.await_id') IS NOT NULL`);
	if (threadId !== undefined) q = q.where("thread_id", "=", threadId);
	return getAll(db, q.orderBy("created_at", "asc"));
}

/**
 * Newest live `tool_result` row id + verdict for `(thread, call_id)`. With `callMessage`, rows
 * that name another call are left out (#1016).
 */
export function findLatestToolResultRowByCallId(
	db: Database,
	threadId: string,
	callId: string,
	callMessage?: string,
): { id: string; content: string; exit_code: number | null } | null {
	let q = latestLiveToolResult(threadId, callId).select(["id", "content", "exit_code"]);
	if (callMessage !== undefined)
		q = q.where(
			sql<boolean>`coalesce(json_extract(metadata, '$.call_message'), ${callMessage}) = ${callMessage}`,
		);
	return getOne(db, q);
}

/**
 * #76: durable correlation for a dispatcher-owned background aux invocation.
 *
 * A background `aux.invoke` stamps `metadata.background_parent` (parent thread
 * id + placeholder call_id) on the child thread's seed message. Server dispatch
 * reads it back to decide ownership: a seed WITH the correlation marks the
 * thread as dispatcher-owned (run an AuxAgentLoop, resolve the parent's
 * placeholder on completion); a seed without it belongs to a foreground nested
 * loop and must never be claimed by the dispatcher.
 */
export function findBackgroundAuxSeed(
	db: Database,
	threadId: string,
): {
	seedMessageId: string;
	/** Site that dispatched the errand (#967). */
	hostOrigin: string;
	parentThreadId: string;
	parentCallId: string;
	/** When the errand was seeded; its placeholder is never older. */
	seededAt: string;
	instructions: string;
	timeoutAttempts: number;
	/** The invocation's reasoning effort, when the caller set one. */
	effort?: string;
	/** The parent has the report although no placeholder shows it (#955). */
	reported?: boolean;
} | null {
	const row = getOne(
		db,
		queryBuilder
			.selectFrom("messages")
			.select([
				"id",
				"content",
				"created_at",
				"host_origin",
				sql<string>`json_extract(metadata, '$.background_parent.thread_id')`.as("parent_thread_id"),
				sql<string>`json_extract(metadata, '$.background_parent.call_id')`.as("parent_call_id"),
				sql<unknown>`json_extract(metadata, '$.background_timeout_attempts')`.as(
					"timeout_attempts",
				),
				sql<unknown>`json_extract(metadata, '$.effort')`.as("effort"),
				sql<unknown>`json_extract(metadata, '$.background_reported')`.as("reported"),
			])
			.where("thread_id", "=", threadId)
			.where("role", "=", "user")
			.where("deleted", "=", 0)
			.where(sql`json_extract(metadata, '$.background_parent.call_id')`, "is not", null)
			.orderBy("created_at", "asc")
			.limit(1),
	);
	if (!row) return null;
	const timeoutAttempts = row.timeout_attempts;
	return {
		seedMessageId: row.id,
		hostOrigin: row.host_origin,
		parentThreadId: row.parent_thread_id,
		parentCallId: row.parent_call_id,
		seededAt: row.created_at,
		instructions: row.content,
		timeoutAttempts:
			typeof timeoutAttempts === "number" &&
			Number.isSafeInteger(timeoutAttempts) &&
			timeoutAttempts > 0
				? timeoutAttempts
				: 0,
		...(typeof row.effort === "string" && row.effort.length > 0 && { effort: row.effort }),
		...(row.reported === 1 && { reported: true }),
	};
}

/** #1082: a foreground aux errand this host started whose parent never stored its result. */
export interface UnsettledForegroundAuxSeed {
	seedMessageId: string;
	auxThreadId: string;
	parentThreadId: string;
	parentCallId: string;
	agentName: string;
	seededAt: string;
	/** The report the errand finished with, when it finished before the restart. */
	report?: { content: string; isError: boolean };
}

/**
 * #1082: foreground aux errands this site started that a restart may have cut off.
 *
 * `aux` stamps `foreground_parent` on the seed of a foreground errand it may recover. Boot
 * recovery settles each one it handles: it gives the seed `background_parent` when it hands
 * the errand to the background path, or `foreground_settled` when the parent already stored
 * a result or nothing may run. Every other seed is listed, oldest first; the caller checks
 * the parent with {@link hasForegroundAuxParentResult}.
 *
 * Runs at every start, so it reads from `threads`: one scan of the aux threads and, for each,
 * a correlated lookup of its first live user message through a `messages(thread_id, ...)`
 * index. A correlated subquery always runs inside the outer loop, so the planner cannot
 * turn the read into a scan of `messages`. The cost follows the number of aux threads.
 */
export function listUnsettledForegroundAuxSeeds(
	db: Database,
	siteId: string,
): UnsettledForegroundAuxSeed[] {
	const rows = getAll(
		db,
		queryBuilder
			.selectFrom("threads as t")
			.select([
				"t.id as thread_id",
				sql<string | null>`(SELECT json_array(m.id, m.created_at, m.host_origin, m.metadata)
					FROM messages m
					WHERE m.thread_id = t.id AND m.deleted = 0 AND m.role = 'user'
					ORDER BY m.created_at LIMIT 1)`.as("seed"),
			])
			.where("t.agent_id", "is not", null)
			.where("t.deleted", "=", 0),
	);
	const seeds: UnsettledForegroundAuxSeed[] = [];
	for (const row of rows) {
		if (!row.seed || !row.seed.includes('"foreground_parent')) continue;
		const seed = parseForegroundSeed(row.thread_id, row.seed, siteId);
		if (seed) seeds.push(seed);
	}
	return seeds.sort((a, b) => (a.seededAt < b.seededAt ? -1 : a.seededAt > b.seededAt ? 1 : 0));
}

function parseForegroundSeed(
	auxThreadId: string,
	seedJson: string,
	siteId: string,
): UnsettledForegroundAuxSeed | null {
	let meta: Record<string, unknown>;
	let id: unknown;
	let createdAt: unknown;
	try {
		const [seedId, seededAt, hostOrigin, metadata] = JSON.parse(seedJson) as unknown[];
		if (hostOrigin !== siteId || typeof metadata !== "string") return null;
		const parsed = JSON.parse(metadata) as unknown;
		if (!parsed || typeof parsed !== "object") return null;
		meta = parsed as Record<string, unknown>;
		id = seedId;
		createdAt = seededAt;
	} catch {
		// Unreadable metadata names no errand.
		return null;
	}
	const parent = meta.foreground_parent as
		{ thread_id?: unknown; call_id?: unknown; agent_name?: unknown } | undefined;
	if (
		typeof id !== "string" ||
		typeof createdAt !== "string" ||
		!parent ||
		typeof parent.thread_id !== "string" ||
		typeof parent.call_id !== "string" ||
		meta.foreground_settled !== undefined ||
		(meta.background_parent as { call_id?: unknown } | undefined)?.call_id != null
	)
		return null;
	const stored = meta.foreground_report as { content?: unknown; is_error?: unknown } | undefined;
	return {
		seedMessageId: id,
		auxThreadId,
		parentThreadId: parent.thread_id,
		parentCallId: parent.call_id,
		agentName: typeof parent.agent_name === "string" ? parent.agent_name : "auxiliary agent",
		seededAt: createdAt,
		...(stored &&
			typeof stored.content === "string" && {
				report: { content: stored.content, isError: stored.is_error === true },
			}),
	};
}

/**
 * #1082: whether a foreground errand's parent stored a result for it: a `tool_result` on the
 * parent, stored no earlier than the seed, that answers the invoking call ID or names the aux
 * thread. Deleted rows count, so a purged call is never run again, and so does a row without
 * `aux_thread` (a thrown runner error is stored without it). A later call that reused the ID
 * also counts: that only errs toward not running the errand twice. Reads the parent's rows
 * after the seed through `idx_messages_thread`.
 */
export function hasForegroundAuxParentResult(
	db: Database,
	seed: Pick<
		UnsettledForegroundAuxSeed,
		"parentThreadId" | "parentCallId" | "auxThreadId" | "seededAt"
	>,
): boolean {
	const auxThread = sql<
		string | null
	>`CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.aux_thread') END`;
	const row = getOne(
		db,
		queryBuilder
			.selectFrom("messages")
			.select("id")
			.where("thread_id", "=", seed.parentThreadId)
			.where("created_at", ">=", seed.seededAt)
			.where("role", "=", "tool_result")
			.where((eb) =>
				eb.or([eb("tool_name", "=", seed.parentCallId), eb(auxThread, "=", seed.auxThreadId)]),
			)
			.limit(1),
	);
	return row !== null;
}

/**
 * Whose placeholder a deferred result belongs to (#950). A parent may reuse a
 * call ID, so `(thread, call_id)` alone can name another errand's row.
 */
export type BackgroundPlaceholderOwner =
	{ auxThread: string; /** When the errand was seeded. */ since: string } | { executionId: string };

/**
 * Text of a background aux's placeholder. {@link selectBackgroundPlaceholder}
 * recognises stored rows by it, v0.0.351's included: if the wording changes,
 * keep matching the old one there.
 */
export function auxPlaceholderText(agentName: string, auxThreadId: string): string {
	return `Auxiliary agent '${agentName}' queued on thread ${auxThreadId} — running in background. Result will arrive when complete.`;
}

/**
 * The live `tool_result` rows that can be `owner`'s placeholder, best first.
 *
 * An aux row that carries no owner at all (written before `aux_thread` was
 * recorded, or one that lost its metadata, #220) is accepted only if it was
 * stored after the errand began, oldest first, and is a placeholder: it carries
 * a background marker or its text announces this errand. A foreground call that
 * reused the ID has neither (#955). A row labelled for another errand never
 * matches. Without an owner, the newest row wins.
 */
function selectBackgroundPlaceholder(
	threadId: string,
	callId: string,
	owner?: BackgroundPlaceholderOwner,
) {
	if (!owner) return latestLiveToolResult(threadId, callId);
	const rows = liveToolResults(threadId, callId).limit(1);
	const executionId = sql<string | null>`json_extract(metadata, '$.background_tool.execution_id')`;
	if ("executionId" in owner) return rows.where(executionId, "=", owner.executionId);
	const auxThread = sql<string | null>`json_extract(metadata, '$.aux_thread')`;
	return rows
		.where((eb) =>
			eb.or([
				eb(auxThread, "=", owner.auxThread),
				eb.and([
					eb(auxThread, "is", null),
					eb(executionId, "is", null),
					eb("created_at", ">=", owner.since),
					eb.or([
						eb(sql`json_extract(metadata, '$.background')`, "=", 1),
						eb(sql`json_extract(metadata, '$.background_delivered')`, "=", 1),
						eb("content", "like", auxPlaceholderText("%", owner.auxThread)),
					]),
				]),
			]),
		)
		.orderBy(sql`json_extract(metadata, '$.aux_thread') IS NULL`, "asc")
		.orderBy("created_at", "asc");
}

/**
 * #76: the placeholder row for (thread, call_id) IF it still carries the
 * `background` metadata marker — i.e. the deferred call is still unresolved.
 * `resolveDeferredToolResult` drops the marker on resolution, so this guards a
 * completed aux thread's spurious re-wake from clobbering a delivered result.
 */
export function findUnresolvedBackgroundPlaceholder(
	db: Database,
	threadId: string,
	callId: string,
	owner?: BackgroundPlaceholderOwner,
): { id: string } | null {
	return getOne(
		db,
		selectBackgroundPlaceholder(threadId, callId, owner)
			.select("id")
			.where(sql`json_extract(metadata, '$.background')`, "=", 1),
	);
}

/**
 * #220: delivery state of `owner`'s background placeholder for (thread, call_id),
 * or of the newest one when no owner is given.
 *
 * `resolveDeferredToolResult` stamps `background_delivered` when it lands the
 * real result on the placeholder, so delivery is provable from the row itself.
 * The dispatcher's clobber guard keys on THIS marker — not on the in-flight
 * `background` marker — because the in-flight stamp has been observed missing
 * (#220 defect 1), and requiring it inverted the guard into dropping the only
 * delivery. Legacy placeholders resolved before the marker existed read as
 * undelivered; the fail-safe direction is to deliver.
 */
export function findBackgroundPlaceholderDeliveryState(
	db: Database,
	threadId: string,
	callId: string,
	owner?: BackgroundPlaceholderOwner,
): { id: string; delivered: boolean } | null {
	const row = getOne(
		db,
		selectBackgroundPlaceholder(threadId, callId, owner).select([
			"id",
			sql<number | null>`json_extract(metadata, '$.background_delivered')`.as("delivered"),
		]),
	);
	if (!row) return null;
	return { id: row.id, delivered: row.delivered === 1 };
}

/**
 * #384: unresolved background TOOL placeholders (bms_bash / client tools run by
 * the dispatcher-owned background runner) written by this host. A placeholder
 * carries `metadata.background = true` plus `metadata.background_tool` (the
 * execution id). Only the host that started the execution can finish it, so a
 * row still unresolved after that host restarts is an orphan to reap.
 */
export function listUnresolvedBackgroundToolPlaceholders(
	db: Database,
	hostOrigin: string,
): Array<{
	id: string;
	thread_id: string;
	call_id: string;
	execution_id: string;
	created_at: string;
}> {
	return getAll(
		db,
		queryBuilder
			.selectFrom("messages")
			.select([
				"id",
				"thread_id",
				sql<string>`tool_name`.as("call_id"),
				sql<string>`json_extract(metadata, '$.background_tool.execution_id')`.as("execution_id"),
				"created_at",
			])
			.where("role", "=", "tool_result")
			.where("deleted", "=", 0)
			.where("host_origin", "=", hostOrigin)
			.where(sql`json_extract(metadata, '$.background')`, "=", 1)
			.where(sql`json_extract(metadata, '$.background_tool.execution_id')`, "is not", null),
	);
}

/** Start of the developer notice the cancel route stores on a thread its user cancelled. */
export const THREAD_CANCEL_NOTICE_PREFIX = "Agent cancelled by user";

/** `metadata` of a thread-cancel notice: the site ID of the host whose cancel route stored it. */
export function threadCancelNoticeMetadata(siteId: string): string {
	return JSON.stringify({ thread_cancel: { site_id: siteId } });
}

/**
 * `created_at` of the newest thread-cancel notice that this site's cancel route stored on a
 * thread, or null (#1057). The notice is stored after the route stops the thread's work, in its
 * own write, so it can be durable when a background tool's cancellation result is not.
 *
 * A cancel stops only runs on the host that serves it, and a peer's notice carries the peer's
 * clock, so only notices whose metadata names `siteId` count. `host_origin` holds the host name,
 * which changes when a container is replaced, so it does not identify this host. A notice
 * without the site ID is not counted, and the reap then wakes the thread as it did before.
 */
export function findLatestThreadCancelNoticeAt(
	db: Database,
	threadId: string,
	siteId: string,
): string | null {
	const row = getOne(
		db,
		queryBuilder
			.selectFrom("messages")
			.select(sql<string | null>`MAX(created_at)`.as("at"))
			.where("thread_id", "=", threadId)
			.where("role", "=", "developer")
			.where("deleted", "=", 0)
			.where("content", "like", `${THREAD_CANCEL_NOTICE_PREFIX}%`)
			// CASE keeps json_extract off malformed metadata, which would throw at boot.
			.where(
				sql`CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.thread_cancel.site_id') END`,
				"=",
				siteId,
			),
	);
	return row?.at ?? null;
}

/**
 * Execution ids of the background tools still running for a thread (#998). A claim calls this
 * under the write lock. The literals match idx_messages_background_placeholders, which holds
 * only unresolved placeholders, and `+` keeps SQLite from reading the whole thread instead.
 */
export function listRunningBackgroundExecutions(db: Database, threadId: string): string[] {
	return getAll(
		db,
		queryBuilder
			.selectFrom("messages")
			.select(sql<string>`json_extract(metadata, '$.background_tool.execution_id')`.as("id"))
			.where(sql<boolean>`deleted = 0 AND role = 'tool_result'`)
			.where(sql<boolean>`json_extract(metadata, '$.background') = 1`)
			.where(sql<boolean>`json_extract(metadata, '$.background_tool.execution_id') IS NOT NULL`)
			.where(sql<boolean>`+thread_id = ${threadId}`),
	).map((row) => row.id);
}

/** Includes tombstones because sync notifications describe the row just applied. */
export function findMessageForSyncBroadcast<T>(db: Database, id: string): T | null {
	return getOne(
		db,
		queryBuilder.selectFrom("messages").selectAll().where("id", "=", id).$castTo<T>(),
	);
}

/**
 * Newest live `tool_result` row for `(thread, call_id)` — the WS layer stores a
 * client tool's `call_id` in `tool_name`. Callers choose the columns.
 */
function latestLiveToolResult(threadId: string, callId: string) {
	return liveToolResults(threadId, callId).orderBy("created_at", "desc").limit(1);
}

function liveToolResults(threadId: string, callId: string) {
	return queryBuilder
		.selectFrom("messages")
		.where("thread_id", "=", threadId)
		.where("role", "=", "tool_result")
		.where("tool_name", "=", callId)
		.where("deleted", "=", 0);
}

/**
 * The `tool_result` rows stored for a call id, deleted ones included (#884), that name the call
 * `callMessage`, or that name none when it is null (#1021).
 */
export function countToolResultRows(
	db: Database,
	threadId: string,
	callId: string,
	callMessage: string | null,
): number {
	const row = getOne(
		db,
		queryBuilder
			.selectFrom("messages")
			.select((eb) => eb.fn.countAll<number>().as("count"))
			.where("thread_id", "=", threadId)
			.where("role", "=", "tool_result")
			.where("tool_name", "=", callId)
			.where(namesCall(callMessage)),
	);
	return row?.count ?? 0;
}
