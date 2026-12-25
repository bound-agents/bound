import type { Database } from "bun:sqlite";
import { type SyncedTableName, TABLE_REDUCER_MAP } from "@bound/shared";
import { sql } from "kysely";
import { getPkColumn, validateColumnName } from "../../change-log";
import { getAll, getAllExactIntegers, queryBuilder } from "../../query-builder";

export const RECOVERY_PAGE_LIMIT = 32;

export class RecoverySchemaMismatch extends Error {
	constructor(table: SyncedTableName) {
		super(`Missing or incomplete recovery table: ${table}`);
	}
}

export function prepareRecoveryTable(db: Database, table: SyncedTableName) {
	const pk = recoveryPrimaryKey(table);
	const info = sql<{ name: string; pk: number }>`SELECT name, pk FROM pragma_table_info(${table})`;
	const fields = getAll(db, { compile: () => info.compile(queryBuilder) });
	const columns = fields
		.map(({ name }) => name)
		// Local relevance hints do not participate in replication (invariant #1).
		.filter((name) => table !== "semantic_memory" || name !== "last_accessed_at")
		.sort();
	const primary = fields.filter((field) => field.pk > 0);
	if (
		primary.length !== 1 ||
		primary[0]?.name !== pk ||
		!columns.includes("deleted") ||
		!columns.includes("modified_at")
	) {
		throw new RecoverySchemaMismatch(table);
	}
	for (const column of columns) validateColumnName(column);
	return { pk, columns };
}

/** Bound visits as well as results; filter unsyncable rows after the indexed seek. */
export function readRecoveryRowPage(
	db: Database,
	table: SyncedTableName,
	columns: readonly string[],
	after: string | undefined,
	limit: number,
): Array<Record<string, unknown>> {
	validateRecoveryPageLimit(limit);
	const { pk, projection, source } = recoveryProjection(table, columns);
	const range = recoveryRange(pk, after);
	const page = sql<
		Record<string, unknown>
	>`SELECT ${projection} FROM ${source}${range} ORDER BY ${pk} ASC LIMIT ${limit}`;
	return getAllExactIntegers(db, { compile: () => page.compile(queryBuilder) });
}

/**
 * Bound the projected value bytes before loading row bodies into JS. The length
 * probe and payload query must see the same read view. octet_length on TEXT or
 * BLOB columns uses SQLite record metadata without loading overflow payloads.
 */
export function readRecoveryVerificationPage(
	db: Database,
	table: SyncedTableName,
	columns: readonly string[],
	after: string | undefined,
	limit: number,
	byteBudget: number,
): { rows: Array<Record<string, unknown>>; complete: boolean } {
	validateRecoveryPageLimit(limit);
	if (!db.inTransaction) throw new Error("Recovery verification requires a read transaction");
	const key = recoveryPrimaryKey(table);
	const pk = sql.ref(key);
	const source = sql.table(table);
	const range = recoveryRange(pk, after);
	const size = sql.join(
		columns.map((column) => {
			validateColumnName(column);
			return sql`coalesce(octet_length(${sql.ref(column)}), 0)`;
		}),
		sql` + `,
	);
	// Legacy system rows still consume a keyset position, but their body is never read.
	const bytes =
		table === "messages"
			? sql`CASE WHEN role = 'system' THEN coalesce(octet_length(${pk}), 0) + octet_length(role) ELSE ${size} END`
			: size;
	const sizes = sql<{
		bytes: number;
	}>`SELECT ${bytes} AS bytes FROM ${source}${range} ORDER BY ${pk} ASC LIMIT ${limit}`;
	const candidates = getAll(db, { compile: () => sizes.compile(queryBuilder) });
	let take = 0;
	let used = 0;
	for (const candidate of candidates) {
		if (used + candidate.bytes > byteBudget) {
			if (take === 0)
				throw new Error(`Recovery row exceeds verification page byte budget: ${table}`);
			break;
		}
		used += candidate.bytes;
		take++;
	}
	if (take === 0) return { rows: [], complete: true };
	const projection = sql.join(
		columns.map((column) => {
			const ref = sql.ref(column);
			return table === "messages" && column !== "role" && column !== key
				? sql`CASE WHEN role = 'system' THEN NULL ELSE ${ref} END AS ${ref}`
				: ref;
		}),
	);
	const page = sql<
		Record<string, unknown>
	>`SELECT ${projection} FROM ${source}${range} ORDER BY ${pk} ASC LIMIT ${take}`;
	return {
		rows: getAllExactIntegers(db, { compile: () => page.compile(queryBuilder) }),
		complete: take === candidates.length && take < limit,
	};
}

function recoveryRange(pk: ReturnType<typeof sql.ref>, after: string | undefined) {
	return after === undefined ? sql`` : sql` WHERE ${pk} > ${after}`;
}

function validateRecoveryPageLimit(limit: number) {
	if (!Number.isSafeInteger(limit) || limit < 1 || limit > RECOVERY_PAGE_LIMIT) {
		throw new Error("Invalid recovery page request");
	}
}

function recoveryPrimaryKey(table: SyncedTableName) {
	if (!Object.hasOwn(TABLE_REDUCER_MAP, table)) throw new Error("Unknown recovery table");
	validateColumnName(table);
	const pk = getPkColumn(table);
	validateColumnName(pk);
	return pk;
}

function recoveryProjection(table: SyncedTableName, columns: readonly string[]) {
	const pk = sql.ref(recoveryPrimaryKey(table));
	for (const column of columns) validateColumnName(column);
	return {
		pk,
		projection: sql.join(columns.map((column) => sql.ref(column))),
		source: sql.table(table),
	};
}

export function readRecoveryRow(
	db: Database,
	table: SyncedTableName,
	columns: readonly string[],
	key: string,
): Record<string, unknown> | null {
	const { pk, projection, source } = recoveryProjection(table, columns);
	const row = sql<
		Record<string, unknown>
	>`SELECT ${projection} FROM ${source} WHERE ${pk} = ${key}`;
	return getAllExactIntegers(db, { compile: () => row.compile(queryBuilder) })[0] ?? null;
}
