import type { Database } from "bun:sqlite";
import type { SyncedTableName } from "@bound/shared";
import { type RawBuilder, sql } from "kysely";
import {
	CONSISTENCY_TABLES,
	getPkColumn,
	SYNCED_TABLE_NAMES,
	validateColumnName,
} from "../../change-log";
import { getAll, getOne, queryBuilder } from "../../query-builder";
import { bucketSqlExpression, TABLE_DIGEST_BUCKET_COUNT } from "../../row-buckets";
import { getHostMetaValue } from "../host-meta";

function onSqlite<T>(query: RawBuilder<T>) {
	return { compile: () => query.compile(queryBuilder) };
}

const PAGE_SIZE = 32;

type AuditRow = { row_id: string; modified_at: string; snapshot: number };
type AuditCursor = { bucket: number; pk: string } | { rowid: number };
type AuditPage = { rows: AuditRow[]; visited: number; next: AuditCursor | null };
const CURSORS_KEY = "outbox_audit_cursors_v1";
const RECENT_PASS_KEY = "outbox_audit_recent_pass_v1";

/** Local proof that the cadence timestamp belongs to a pass that ran all recent seeks. */
export function readOutboxAuditRecentPass(db: Database): string | null {
	return getHostMetaValue(db, RECENT_PASS_KEY);
}

export function saveOutboxAuditRecentPass(db: Database, startedAt: string): void {
	db.run("INSERT OR REPLACE INTO host_meta (key, value) VALUES (?, ?)", [
		RECENT_PASS_KEY,
		startedAt,
	]);
}

/** Commit progress only after a complete leased pass. Never sync scan positions. */
export function saveOutboxAuditCursors(
	db: Database,
	cursors: Partial<Record<SyncedTableName, AuditCursor>>,
): void {
	db.run("INSERT OR REPLACE INTO host_meta (key, value) VALUES (?, ?)", [
		CURSORS_KEY,
		JSON.stringify(cursors),
	]);
}

export function readOutboxAuditCursors(
	db: Database,
): Partial<Record<SyncedTableName, AuditCursor>> {
	const raw = getHostMetaValue(db, CURSORS_KEY);
	if (!raw) return {};
	try {
		const parsed = JSON.parse(raw) as Record<string, unknown> | null;
		const cursors: Partial<Record<SyncedTableName, AuditCursor>> = {};
		for (const table of SYNCED_TABLE_NAMES) {
			const cursor = parsed?.[table];
			if (!cursor || typeof cursor !== "object") continue;
			if (
				"bucket" in cursor &&
				typeof cursor.bucket === "number" &&
				Number.isInteger(cursor.bucket) &&
				cursor.bucket >= 0 &&
				cursor.bucket < TABLE_DIGEST_BUCKET_COUNT &&
				"pk" in cursor &&
				typeof cursor.pk === "string"
			) {
				cursors[table] = { bucket: cursor.bucket, pk: cursor.pk };
			} else if (
				"rowid" in cursor &&
				typeof cursor.rowid === "number" &&
				Number.isSafeInteger(cursor.rowid)
			) {
				cursors[table] = { rowid: cursor.rowid };
			}
		}
		return cursors;
	} catch {
		return {};
	}
}

function readAuditPage<T>(
	db: Database,
	table: SyncedTableName,
	lower: string,
	upper: string,
	page: RawBuilder<T>,
	order = sql``,
) {
	return getAll(
		db,
		onSqlite(sql<AuditRow & T>`WITH page AS MATERIALIZED (${page})
		SELECT page.*, CASE WHEN page.modified_at BETWEEN ${lower} AND ${upper} THEN EXISTS (
			SELECT 1 FROM snapshot_applied_rows s WHERE s.table_name = ${table}
			AND s.row_id = CAST(page.row_id AS TEXT) AND s.modified_at IS page.modified_at
		) ELSE 0 END AS snapshot FROM page ${order}`),
	);
}

/** Visit at most one index-ordered page, before filtering on modified_at or snapshot provenance. */
export function readRecentOutboxAuditPage(
	db: Database,
	table: SyncedTableName,
	seekLower: string,
	evidenceLower: string,
	upper: string,
): Pick<AuditPage, "rows" | "visited"> | null {
	if (seekLower > upper) return null;
	const createdAtPage = (source: "messages" | "turns", index: string) => {
		validateColumnName(source);
		validateColumnName(index);
		return sql`SELECT id AS row_id, modified_at FROM ${sql.table(source)} INDEXED BY ${sql.ref(index)}
			WHERE created_at BETWEEN ${seekLower} AND ${upper}
			ORDER BY created_at DESC LIMIT ${PAGE_SIZE}`;
	};
	let page: RawBuilder<unknown>;
	switch (table) {
		case "messages":
			// This index can be installed by the deferred startup worker. Recheck each pass.
			if (
				!getOne(
					db,
					onSqlite(sql`SELECT 1 FROM sqlite_master
				WHERE type = 'index' AND name = 'idx_messages_created_host'`),
				)
			)
				return null;
			page = createdAtPage(table, "idx_messages_created_host");
			break;
		case "turns":
			page = createdAtPage(table, "idx_turns_created_at");
			break;
		case "files":
			page = sql`SELECT id AS row_id, modified_at FROM files INDEXED BY idx_files_modified
				WHERE deleted = 0 AND modified_at BETWEEN ${seekLower} AND ${upper}
				ORDER BY modified_at DESC LIMIT ${PAGE_SIZE}`;
			break;
		default:
			return null;
	}
	const rows = readAuditPage(db, table, evidenceLower, upper, page);
	return {
		rows: rows.filter((row) => row.modified_at >= evidenceLower && row.modified_at <= upper),
		visited: rows.length,
	};
}

/** Keyset pages over audit metadata, never over a projected payload. */
export function prepareOutboxAuditPages(
	db: Database,
	table: SyncedTableName,
	lower: string,
	upper: string,
	after?: AuditCursor,
): Generator<AuditPage> | null {
	validateColumnName(table);
	const tableExists = onSqlite(sql<{ hit: number }>`
		SELECT 1 AS hit FROM sqlite_master WHERE type = 'table' AND name = ${table}`);
	if (!getOne(db, tableExists)) return null;

	const pkColumn = getPkColumn(table);
	validateColumnName(pkColumn);
	return auditPages(db, table, pkColumn, lower, upper, after);
}

function* auditPages(
	db: Database,
	table: SyncedTableName,
	pkColumn: string,
	lower: string,
	upper: string,
	after?: AuditCursor,
): Generator<AuditPage> {
	if (lower > upper) return;
	const source = sql.table(table);
	const pk = sql.ref(pkColumn);
	// LIMIT applies to visits, not to matches. A page of snapshot rows or old
	// timestamps cannot turn a single statement into a whole-table scan.
	const finishPage = <T>(page: RawBuilder<T>, order: RawBuilder<unknown>) =>
		readAuditPage(db, table, lower, upper, page, sql`ORDER BY ${order}`);

	if (table === "semantic_memory") {
		// This index includes tombstones. Seek separately within a timestamp and
		// past it so even arbitrarily large timestamp ties stay page-bounded.
		let time = lower;
		let rowid = Number.MAX_SAFE_INTEGER;
		for (;;) {
			let rows = finishPage(
				sql<{ cursor: number }>`SELECT rowid AS cursor, ${pk} AS row_id, modified_at
				FROM ${source} INDEXED BY idx_memory_modified WHERE modified_at = ${time} AND rowid < ${rowid}
				ORDER BY rowid DESC LIMIT ${PAGE_SIZE}`,
				sql`modified_at ASC, cursor DESC`,
			);
			if (rows.length === 0) {
				rows = finishPage(
					sql<{ cursor: number }>`SELECT rowid AS cursor, ${pk} AS row_id, modified_at
					FROM ${source} INDEXED BY idx_memory_modified WHERE modified_at > ${time} AND modified_at <= ${upper}
					ORDER BY modified_at ASC, rowid DESC LIMIT ${PAGE_SIZE}`,
					sql`modified_at ASC, cursor DESC`,
				);
			}
			const last = rows.at(-1);
			if (!last) return;
			time = last.modified_at;
			rowid = last.cursor;
			yield { rows, visited: rows.length, next: null };
		}
	}

	// Rotation still covers old updates and tombstones that a recent time seek misses.
	if (CONSISTENCY_TABLES.includes(table)) {
		const bucket = sql.raw(bucketSqlExpression(pkColumn));
		const name = `idx_${table}_digest_bucket`;
		validateColumnName(name);
		const index = sql.ref(name);
		let cursor = after && "bucket" in after ? after : undefined;
		for (;;) {
			let rows = cursor
				? finishPage(
						sql<{ bucket: number }>`SELECT ${bucket} AS bucket, ${pk} AS row_id, modified_at
						FROM ${source} INDEXED BY ${index} WHERE ${bucket} = ${cursor.bucket} AND ${pk} < ${cursor.pk}
						ORDER BY ${pk} DESC LIMIT ${PAGE_SIZE}`,
						sql`bucket DESC, row_id DESC`,
					)
				: [];
			if (rows.length === 0) {
				rows = finishPage(
					sql<{ bucket: number }>`SELECT ${bucket} AS bucket, ${pk} AS row_id, modified_at
					FROM ${source} INDEXED BY ${index} WHERE ${bucket} < ${cursor?.bucket ?? TABLE_DIGEST_BUCKET_COUNT}
					ORDER BY ${bucket} DESC, ${pk} DESC LIMIT ${PAGE_SIZE}`,
					sql`bucket DESC, row_id DESC`,
				);
			}
			const last = rows.at(-1);
			if (!last) return;
			cursor = { bucket: last.bucket, pk: last.row_id };
			yield {
				rows: rows.filter((row) => row.modified_at >= lower && row.modified_at <= upper),
				visited: rows.length,
				next: cursor,
			};
		}
	}

	// No covering index. Descending rowids avoid chasing new appends; a
	// cursor is a comparison key, not a reference to a row that must still exist.
	let rowid = after && "rowid" in after ? after.rowid : null;
	for (;;) {
		const before = rowid === null ? sql`` : sql`WHERE rowid < ${rowid}`;
		const rows = finishPage(
			sql<{ cursor: number }>`SELECT rowid AS cursor, ${pk} AS row_id, modified_at
			FROM ${source} ${before} ORDER BY rowid DESC LIMIT ${PAGE_SIZE}`,
			sql`cursor DESC`,
		);
		const last = rows.at(-1);
		if (!last) return;
		rowid = last.cursor;
		yield {
			rows: rows.filter((row) => row.modified_at >= lower && row.modified_at <= upper),
			visited: rows.length,
			next: { rowid },
		};
	}
}

export function prepareOutboxAuditEvidence(db: Database) {
	return (table: SyncedTableName, rowId: string) =>
		getOne(
			db,
			queryBuilder
				.selectFrom("change_log")
				.select(sql<number>`1`.as("hit"))
				.where("table_name", "=", table)
				.where("row_id", "=", rowId)
				.limit(1),
		);
}
