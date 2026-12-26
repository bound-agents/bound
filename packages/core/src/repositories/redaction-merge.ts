import type { Database } from "bun:sqlite";
import type { SyncedTableName } from "@bound/shared";
import { type RawBuilder, sql } from "kysely";
import { getOne, queryBuilder } from "../query-builder";
import { REDACTED_CONTENT } from "./messages";

/** The column that holds the marker once a row of `table` is redacted. */
export function redactedTextColumn(table: SyncedTableName): "content" | "value" {
	return table === "semantic_memory" ? "value" : "content";
}

/**
 * The full stored row of a table that can be redacted, for merging it with a
 * redaction (#914). `onlyRedacted` avoids loading text that cannot matter.
 */
export function findRowForRedactionMerge(
	db: Database,
	table: SyncedTableName,
	id: string,
	onlyRedacted: boolean,
): Record<string, unknown> | null {
	const filter = onlyRedacted
		? sql` AND ${sql.ref(redactedTextColumn(table))} = ${REDACTED_CONTENT}`
		: sql``;
	const query: RawBuilder<Record<string, unknown>> =
		sql`SELECT * FROM ${sql.table(table)} WHERE id = ${id}${filter}`;
	return getOne(db, { compile: () => query.compile(queryBuilder) });
}
