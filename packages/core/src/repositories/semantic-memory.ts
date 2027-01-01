import type { Database } from "bun:sqlite";
import { type SqlBool, sql } from "kysely";
import { chunkKeys, getAll, getAllUncached, getOne, queryBuilder } from "../query-builder";
import { listMissingDeferredIndexes } from "../schema";
import { REDACTED_CONTENT } from "./messages";

/** A memory whose text was read, and the version read. */
export interface MemoryVersion {
	id: string;
	modifiedAt: string;
}

/**
 * Whether redaction erased any of these memories after they were read (#909).
 * Ordinary edits and deletions do not count. A host without the permanent-row rule
 * (#914) can write an erased row again, so a changed row is also looked up in the
 * change log.
 */
export function wasAnyMemoryErased(db: Database, read: ReadonlyArray<MemoryVersion>): boolean {
	const versions = new Map(read.map((memory) => [memory.id, memory.modifiedAt]));
	for (const ids of chunkKeys([...versions.keys()])) {
		const rows = getAllUncached(
			db,
			queryBuilder
				.selectFrom("semantic_memory")
				.select([
					"id",
					"modified_at",
					sql<number>`(deleted = 1 AND value = ${REDACTED_CONTENT})`.as("erased"),
				])
				.where("id", "in", ids),
		);
		for (const row of rows) {
			const readAt = versions.get(row.id) ?? "";
			if (row.modified_at === readAt) continue;
			if (row.erased || wasErasedSince(db, row.id, readAt)) return true;
		}
	}
	return false;
}

function wasErasedSince(db: Database, id: string, readAt: string): boolean {
	// Without the index this scans the whole log, so erasure is assumed until it is
	// built (#1050). A bounded walk of recent entries is not safe: an erasure's local
	// hlc follows this host's clock, while `readAt` may come from a faster one.
	if (listMissingDeferredIndexes(db).includes("idx_change_log_entity_hlc")) return true;
	const entry = getOne(
		db,
		queryBuilder
			.selectFrom("change_log")
			.select("hlc")
			.where("table_name", "=", "semantic_memory")
			.where("row_id", "=", id)
			.where(sql<SqlBool>`json_extract(row_data, '$.deleted') = 1`)
			.where(sql<SqlBool>`json_extract(row_data, '$.value') = ${REDACTED_CONTENT}`)
			.where(sql<SqlBool>`json_extract(row_data, '$.modified_at') > ${readAt}`)
			.limit(1),
	);
	return entry !== null;
}

/** All active entry values (used for token-frequency analysis). */
export function listMemoryValues(db: Database): Array<{ value: string }> {
	return getAll(
		db,
		queryBuilder.selectFrom("semantic_memory").select("value").where("deleted", "=", 0),
	);
}

/** A memory row's value, tombstone and version by ID (piece 13 steps 5 and 8: repeated-source hashes). */
export function findMemoryValueById(
	db: Database,
	id: string,
): { value: string; deleted: number; modified_at: string } | null {
	return getOne(
		db,
		queryBuilder
			.selectFrom("semantic_memory")
			.select(["value", "modified_at", sql<number>`coalesce(deleted, 0)`.as("deleted")])
			.where("id", "=", id),
	);
}

/** Value of the live entry for a key in one namespace (null = main agent). */
export function findMemoryValueByKey(
	db: Database,
	key: string,
	agentId: string | null = null,
): { value: string } | null {
	const row = findActiveMemoryEntryByKey(db, key, agentId);
	return row && { value: row.value };
}

export function countMemoryByKeyPrefix(db: Database, keyPattern: string): number {
	const row = getOne(
		db,
		queryBuilder
			.selectFrom("semantic_memory")
			.select((eb) => eb.fn.countAll<number>().as("count"))
			.where("key", "like", keyPattern)
			.where("deleted", "=", 0),
	);
	return row?.count ?? 0;
}

/**
 * Where a write to `key` goes: the row to update, or null to insert one. `redacted`
 * means the key only has a redacted row, which never takes text again (#914). A
 * person or agent must then get an error; an automatic writer skips the key.
 * Update `row.id`, which need not be the ID derived from the key (#932).
 */
export function findMemoryWriteTarget(
	db: Database,
	key: string,
	agentId: string | null,
): { redacted: true } | { redacted: false; row: MemoryEntryRow | null } {
	const row = findMemoryEntryByKeyIncludingDeleted(db, key, agentId);
	if (row?.deleted === 1 && row.value === REDACTED_CONTENT) return { redacted: true };
	return { redacted: false, row };
}

/**
 * Seed facts (`thread_<id>_fact_<n>`) of a thread, with forgotten ones, whose rows
 * keep their text. Already erased rows are left out.
 */
export function listThreadFacts(
	db: Database,
	threadId: string,
): Array<{ id: string; key: string; agent_id: string | null; deleted: number | null }> {
	return getAll(
		db,
		queryBuilder
			.selectFrom("semantic_memory")
			.select(["id", "key", "agent_id", "deleted"])
			.where("key", ">=", `thread_${threadId}_fact_`)
			// "`" is the character after "_", so this bounds the prefix.
			.where("key", "<", `thread_${threadId}_fact\``)
			.where("source", "=", threadId)
			.where((eb) => eb.or([eb("deleted", "=", 0), eb("value", "!=", REDACTED_CONTENT)])),
	);
}

/** Active detail-tier entries ordered by most recently accessed. */
export function listDetailMemoryAccessOrder(
	db: Database,
): Array<{ id: string; key: string; last_accessed_at: string | null }> {
	return getAll(
		db,
		queryBuilder
			.selectFrom("semantic_memory")
			.select(["id", "key", "last_accessed_at"])
			.where("tier", "=", "detail")
			.where("deleted", "=", 0)
			.orderBy("last_accessed_at", "desc"),
	);
}

/** Distinct keys of active, non-internal entries modified after the baseline. */
export function listMemoryDeltaKeysSince(db: Database, baseline: string): Array<{ key: string }> {
	return getAll(
		db,
		queryBuilder
			.selectFrom("semantic_memory")
			.select("key")
			.distinct()
			.where("modified_at", ">", baseline)
			.where("deleted", "=", 0)
			.where("key", "not like", "_internal.%"),
	);
}

export function countActiveMemory(db: Database): number {
	const row = getOne(
		db,
		queryBuilder
			.selectFrom("semantic_memory")
			.select((eb) => eb.fn.countAll<number>().as("c"))
			.where("deleted", "=", 0),
	);
	return row?.c ?? 0;
}

/**
 * Ids of live entries whose key starts with `prefix` (exact prefix, not a
 * LIKE pattern, so `_` in the prefix is literal), bounded by `limit`.
 * Expressed as a key range so the `key` index serves it.
 */
export function listActiveMemoryIdsByKeyPrefix(
	db: Database,
	prefix: string,
	limit: number,
): Array<{ id: string; key: string }> {
	if (prefix.length === 0) return [];
	const upper = prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);
	return getAll(
		db,
		queryBuilder
			.selectFrom("semantic_memory")
			.select(["id", "key"])
			.where("key", ">=", prefix)
			.where("key", "<", upper)
			.where("deleted", "=", 0)
			.limit(limit),
	);
}

/** Full row shape returned by the operator curation finders. */
export interface MemoryEntryRow {
	id: string;
	key: string;
	value: string;
	tier: string | null;
	source: string | null;
	agent_id: string | null;
	created_at: string;
	modified_at: string;
	last_accessed_at: string | null;
	deleted: number | null;
}

const memoryEntryColumns = [
	"id",
	"key",
	"value",
	"tier",
	"source",
	"agent_id",
	"created_at",
	"modified_at",
	"last_accessed_at",
	"deleted",
] as const;

/** Filter for {@link listMemoryEntries}. `agentId` null = main namespace. */
export interface MemoryEntryFilter {
	agentId: string | null;
	tier?: string;
	/** Exact key prefix (literal, not a LIKE pattern). */
	prefix?: string;
	/** Case-insensitive substring matched against key and value. */
	query?: string;
	limit: number;
	offset: number;
}

function filteredMemory(filter: Omit<MemoryEntryFilter, "limit" | "offset">) {
	let q = queryBuilder
		.selectFrom("semantic_memory")
		.where("deleted", "=", 0)
		.where("agent_id", filter.agentId === null ? "is" : "=", filter.agentId);
	if (filter.tier) q = q.where("tier", "=", filter.tier);
	if (filter.prefix) {
		const prefix = filter.prefix;
		const upper =
			prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);
		q = q.where("key", ">=", prefix).where("key", "<", upper);
	}
	if (filter.query) {
		const needle = filter.query.toLowerCase();
		q = q.where((eb) =>
			eb.or([
				eb(eb.fn("instr", [eb.fn("lower", ["key"]), eb.val(needle)]), ">", 0),
				eb(eb.fn("instr", [eb.fn("lower", ["value"]), eb.val(needle)]), ">", 0),
			]),
		);
	}
	return q;
}

/**
 * Operator curation listing (#469): live entries in one namespace, filtered by
 * tier / literal key prefix / substring, newest-modified first, with the total
 * match count for pagination.
 */
export function listMemoryEntries(
	db: Database,
	filter: MemoryEntryFilter,
): { rows: MemoryEntryRow[]; total: number } {
	const rows = getAll(
		db,
		filteredMemory(filter)
			.select([...memoryEntryColumns])
			.orderBy("modified_at", "desc")
			.orderBy("key", "asc")
			.limit(filter.limit)
			.offset(filter.offset),
	) as MemoryEntryRow[];
	const count = getOne(
		db,
		filteredMemory(filter).select((eb) => eb.fn.countAll<number>().as("n")),
	);
	return { rows, total: count?.n ?? 0 };
}

/**
 * Entry for a key in one namespace: a live row if there is one, else a forgotten
 * row, else a redacted one. The newest wins among equals, then the lowest ID.
 */
export function findMemoryEntryByKeyIncludingDeleted(
	db: Database,
	key: string,
	agentId: string | null,
): MemoryEntryRow | null {
	return getOne(
		db,
		queryBuilder
			.selectFrom("semantic_memory")
			.select([...memoryEntryColumns])
			.where("key", "=", key)
			.where("agent_id", agentId === null ? "is" : "=", agentId)
			.orderBy(sql`deleted = 0`, "desc")
			.orderBy(sql`value = ${REDACTED_CONTENT}`)
			.orderBy("modified_at", "desc")
			.orderBy("id")
			.limit(1),
	) as MemoryEntryRow | null;
}

/** Live entry for a key in one namespace. */
export function findActiveMemoryEntryByKey(
	db: Database,
	key: string,
	agentId: string | null,
): MemoryEntryRow | null {
	const row = findMemoryEntryByKeyIncludingDeleted(db, key, agentId);
	return row && row.deleted === 0 ? row : null;
}

/** Live pinned entries in one namespace, excluding `excludeKeys` (system keys). */
export function countPinnedMemoryInNamespace(
	db: Database,
	agentId: string | null,
	excludeKeys: readonly string[] = [],
): number {
	let q = queryBuilder
		.selectFrom("semantic_memory")
		.select((eb) => eb.fn.countAll<number>().as("n"))
		.where("tier", "=", "pinned")
		.where("deleted", "=", 0)
		.where("agent_id", agentId === null ? "is" : "=", agentId);
	if (excludeKeys.length > 0) q = q.where("key", "not in", [...excludeKeys]);
	return getOne(db, q)?.n ?? 0;
}

/** Live entries in one namespace whose key starts with the literal `prefix`. */
export function listActiveMemoryByKeyPrefixInNamespace(
	db: Database,
	prefix: string,
	agentId: string | null,
): Array<{ id: string; key: string; tier: string | null }> {
	if (prefix.length === 0) return [];
	const upper = prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);
	return getAll(
		db,
		queryBuilder
			.selectFrom("semantic_memory")
			.select(["id", "key", "tier"])
			.where("key", ">=", prefix)
			.where("key", "<", upper)
			.where("deleted", "=", 0)
			.where("agent_id", agentId === null ? "is" : "=", agentId),
	);
}
