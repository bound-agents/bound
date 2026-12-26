import type { Database } from "bun:sqlite";
import type { SyncedTableName } from "@bound/shared";
import { type RawBuilder, sql } from "kysely";
import { getOne, queryBuilder } from "../query-builder";
import { REDACTED_CONTENT } from "./messages";

/**
 * The full stored row of a table with a `content` column, for merging it with a
 * redaction (#914). `onlyRedacted` avoids loading text that cannot matter.
 */
export function findRowForRedactionMerge(
	db: Database,
	table: SyncedTableName,
	id: string,
	onlyRedacted: boolean,
): Record<string, unknown> | null {
	const filter = onlyRedacted ? sql` AND content = ${REDACTED_CONTENT}` : sql``;
	const query: RawBuilder<Record<string, unknown>> =
		sql`SELECT * FROM ${sql.table(table)} WHERE id = ${id}${filter}`;
	return getOne(db, { compile: () => query.compile(queryBuilder) });
}
