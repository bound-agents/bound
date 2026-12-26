import type { Database } from "bun:sqlite";
import type { AgentFile } from "@bound/shared";
import { type NotNull, type SqlBool, sql } from "kysely";
import { getAll, getOne, queryBuilder } from "../query-builder";

/**
 * `AgentFile` treats `is_binary` and `deleted` as non-null; the schema declares
 * them nullable with a default, so full-row reads narrow them.
 */
const fullFileRows = () =>
	queryBuilder
		.selectFrom("files")
		.selectAll()
		.$narrowType<{ is_binary: NotNull; deleted: NotNull }>();

export function findFileById(db: Database, id: string): AgentFile | null {
	return getOne(db, fullFileRows().where("id", "=", id));
}

export function findFileByIdActive(db: Database, id: string): AgentFile | null {
	return getOne(db, fullFileRows().where("id", "=", id).where("deleted", "=", 0));
}

export function findFileByPathActive(db: Database, path: string): AgentFile | null {
	return getOne(db, fullFileRows().where("path", "=", path).where("deleted", "=", 0));
}

/** Read-back without a `deleted` filter (used by OCC pre-snapshot checks). */
export function findFileByPath(
	db: Database,
	path: string,
): Pick<AgentFile, "path" | "content" | "modified_at"> | null {
	return getOne(
		db,
		queryBuilder
			.selectFrom("files")
			.select(["path", "content", "modified_at"])
			.where("path", "=", path),
	);
}

/** Read-back without a `deleted` filter, including the `deleted` flag itself. */
export function findFileIdContentDeletedByPath(
	db: Database,
	path: string,
): Pick<AgentFile, "id" | "content" | "deleted" | "created_by"> | null {
	return getOne(
		db,
		queryBuilder
			.selectFrom("files")
			.select(["id", "content", "deleted", "created_by"])
			.where("path", "=", path)
			.$narrowType<{ deleted: NotNull }>(),
	);
}

/**
 * Tombstones redaction left for offloaded tool results (#909). Limited to that
 * directory: elsewhere a deleted file may just have held this text. The predicate
 * is literal so the planner can use `idx_files_redacted`.
 */
const redactedFiles = () =>
	queryBuilder
		.selectFrom("files")
		.select("path")
		.where(sql<SqlBool>`deleted = 1 AND content = '[redacted]'`)
		.where("path", ">=", "/home/user/.tool-results/")
		// "0" is the character after "/", so this bounds the prefix.
		.where("path", "<", "/home/user/.tool-results0");

export function listRedactedFilePaths(db: Database): string[] {
	return getAll(db, redactedFiles()).map((row) => row.path);
}

/** Whether the result stored at `path` was redacted and not stored again since. */
export function isRedactedFilePath(db: Database, path: string): boolean {
	return (
		getOne(db, redactedFiles().where("path", "=", path)) !== null &&
		findFileIdByPathActive(db, path) === null
	);
}

/** Like {@link findFileContentByPathActive} but also returns `id`, for callers that need to follow up with an update/delete keyed by row id. */
export function findFileIdContentByPathActive(
	db: Database,
	path: string,
): Pick<AgentFile, "id" | "content"> | null {
	return getOne(
		db,
		queryBuilder
			.selectFrom("files")
			.select(["id", "content"])
			.where("path", "=", path)
			.where("deleted", "=", 0),
	);
}

export function findFileContentByPathActive(
	db: Database,
	path: string,
): Pick<AgentFile, "content"> | null {
	return getOne(
		db,
		queryBuilder
			.selectFrom("files")
			.select("content")
			.where("path", "=", path)
			.where("deleted", "=", 0),
	);
}

export function findFileIdByPathActive(
	db: Database,
	path: string,
): Pick<AgentFile, "id" | "created_by"> | null {
	return getOne(
		db,
		queryBuilder
			.selectFrom("files")
			.select(["id", "created_by"])
			.where("path", "=", path)
			.where("deleted", "=", 0),
	);
}

/** Active row by id with the columns an ownership check needs (#865). */
export function findFileByIdForAccess(
	db: Database,
	id: string,
): Pick<AgentFile, "path" | "content" | "created_by"> | null {
	return getOne(
		db,
		queryBuilder
			.selectFrom("files")
			.select(["path", "content", "created_by"])
			.where("id", "=", id)
			.where("deleted", "=", 0),
	);
}

/** Owner of a row by id, deleted or not. */
export function findFileOwnerById(db: Database, id: string): Pick<AgentFile, "created_by"> | null {
	return getOne(db, queryBuilder.selectFrom("files").select("created_by").where("id", "=", id));
}

/** Path and owner of every active file whose path starts with `prefix`, case-sensitively. */
export function listFileOwnersByPathPrefix(
	db: Database,
	prefix: string,
): Array<Pick<AgentFile, "path" | "created_by">> {
	return getAll(
		db,
		queryBuilder
			.selectFrom("files")
			.select(["path", "created_by"])
			.where("path", ">=", prefix)
			.where("path", "<", `${prefix}\u{10FFFF}`)
			.where("deleted", "=", 0),
	);
}

/** Every active file, full rows, newest-created-first. Small-scale admin/debug listing — see {@link listWorkspaceFiles} for the bulk-hydration path. */
export function listFilesActiveByCreatedDesc(db: Database): AgentFile[] {
	return getAll(db, fullFileRows().where("deleted", "=", 0).orderBy("created_at", "desc"));
}

const workspaceFileRows = () =>
	queryBuilder
		.selectFrom("files")
		.select(["path", "content", "is_binary", "modified_at"])
		.where("deleted", "=", 0)
		.where("path", "not like", "/mnt/%")
		.$narrowType<{ is_binary: NotNull }>();

/** Active, non-mount files for full workspace hydration (`modified_at` restores each file's mtime). */
export function listWorkspaceFiles(
	db: Database,
): Array<Pick<AgentFile, "path" | "content" | "is_binary" | "modified_at">> {
	return getAll(db, workspaceFileRows());
}

/**
 * Non-mount paths whose row was stored or deleted on this host after `since`, in
 * that order, each once (#922). `file_arrivals` is kept by triggers on `files`.
 */
export function listFileArrivals(
	db: Database,
	since: number,
): Array<{ seq: number; path: string }> {
	return getAll(
		db,
		queryBuilder
			.selectFrom("file_arrivals")
			.select(["seq", "path"])
			.where("seq", ">", since)
			.where("path", "not like", "/mnt/%")
			.orderBy("seq"),
	);
}

/** Sequence number of the newest arrival, 0 when there is none. */
export function lastFileArrival(db: Database): number {
	const newest = queryBuilder
		.selectFrom("file_arrivals")
		.select("seq")
		.orderBy("seq", "desc")
		.limit(1);
	return getOne(db, newest)?.seq ?? 0;
}

/** Path + content of every active file whose path matches `pathPattern` (a SQL LIKE pattern) — bulk read for a directory-prefix listing. */
export function listFilePathContentByPrefixActive(
	db: Database,
	pathPattern: string,
): Array<Pick<AgentFile, "path" | "content">> {
	return getAll(
		db,
		queryBuilder
			.selectFrom("files")
			.select(["path", "content"])
			.where("path", "like", pathPattern)
			.where("deleted", "=", 0),
	);
}

/** Like {@link listFilePathContentByPrefixActive} plus `is_binary`, so callers can round-trip base64 binary bodies (skill snapshots). */
export function listFilePathContentBinaryByPrefixActive(
	db: Database,
	pathPattern: string,
): Array<Pick<AgentFile, "path" | "content" | "is_binary">> {
	return getAll(
		db,
		queryBuilder
			.selectFrom("files")
			.select(["path", "content", "is_binary"])
			.where("path", "like", pathPattern)
			.where("deleted", "=", 0)
			.$narrowType<{ is_binary: NotNull }>(),
	);
}

/** Like {@link listFilePathContentByPrefixActive} but returns id + size instead of content — for a directory listing that shouldn't pull full file bodies. */
export function listFileIdPathSizeByPrefixActive(
	db: Database,
	pathPattern: string,
): Array<Pick<AgentFile, "id" | "path" | "size_bytes">> {
	return getAll(
		db,
		queryBuilder
			.selectFrom("files")
			.select(["id", "path", "size_bytes"])
			.where("path", "like", pathPattern)
			.where("deleted", "=", 0),
	);
}

/** Tombstones that still retain bytes, without loading their content into memory. */
export function listFileTombstonesWithPayloadByPrefix(
	db: Database,
	pathPattern: string,
): Array<Pick<AgentFile, "id" | "path" | "modified_at">> {
	return getAll(
		db,
		queryBuilder
			.selectFrom("files")
			.select(["id", "path", "modified_at"])
			.where("path", "like", pathPattern)
			.where("deleted", "=", 1)
			.where((eb) => eb.or([eb("content", "is not", null), eb("size_bytes", "!=", 0)])),
	);
}
