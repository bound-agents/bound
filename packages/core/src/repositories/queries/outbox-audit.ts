import type { Database } from "bun:sqlite";
import type { SyncedTableName } from "@bound/shared";
import { type RawBuilder, sql } from "kysely";
import { getPkColumn } from "../../change-log";
import { getAll, getOne, queryBuilder } from "../../query-builder";

function onSqlite<T>(query: RawBuilder<T>) {
	return { compile: () => query.compile(queryBuilder) };
}

/** One bounded visit to the table, including rows that fail the audit predicates. */
export function prepareOutboxAuditPages(db: Database, table: SyncedTableName) {
	const tableExists = onSqlite(sql<{ hit: number }>`
		SELECT 1 AS hit FROM sqlite_master WHERE type = 'table' AND name = ${table}`);
	if (!getOne(db, tableExists)) return null;

	const source = sql.table(table);
	const pkColumn = getPkColumn(table);
	const pk = sql.ref(pkColumn);
	const qualifiedPk = sql.ref(`${table}.${pkColumn}`);
	const qualifiedModifiedAt = sql.ref(`${table}.modified_at`);
	const end = getOne(
		db,
		onSqlite(sql<{ n: number | null }>`SELECT MAX(rowid) AS n FROM ${source}`),
	)?.n;
	return {
		end,
		page: (after: number, endRowid: number) =>
			getOne(
				db,
				onSqlite(sql<{ n: number | null }>`SELECT MAX(rowid) AS n FROM (SELECT rowid FROM ${source}
			 WHERE rowid > ${after} AND rowid <= ${endRowid} ORDER BY rowid LIMIT 256)`),
			),
		candidates: (after: number, through: number, lower: string, upper: string, limit: number) =>
			getAll(
				db,
				onSqlite(sql<{ row_id: string; modified_at: string }>`SELECT ${pk} AS row_id, modified_at
			 FROM ${source} NOT INDEXED
			 WHERE rowid > ${after} AND rowid <= ${through}
			   AND modified_at >= ${lower} AND modified_at <= ${upper}
			   AND NOT EXISTS (
			     SELECT 1 FROM snapshot_applied_rows s
			     WHERE s.table_name = ${table} AND s.row_id = CAST(${qualifiedPk} AS TEXT)
			       AND s.modified_at IS ${qualifiedModifiedAt}
			   ) ORDER BY rowid LIMIT ${limit}`),
			),
	};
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
