import type { Database } from "bun:sqlite";
import { type SyncedTableName, TABLE_REDUCER_MAP } from "@bound/shared";
import { sql } from "kysely";
import { getPkColumn, validateColumnName } from "../../change-log";
import { getAll, getAllExactIntegers, queryBuilder } from "../../query-builder";

export const RECOVERY_PAGE_LIMIT = 32;
export const RECOVERY_PAGE_BYTES = 4 * 1024 * 1024;

export class RecoverySchemaMismatch extends Error {
	constructor(readonly table: SyncedTableName) {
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

/** A page is bounded by row count and projected bytes; a large row travels alone. */
export function readRecoveryRowPage(
	db: Database,
	table: SyncedTableName,
	columns: readonly string[],
	after: string | undefined,
	limit: number,
	byteBudget = RECOVERY_PAGE_BYTES,
): { rows: Array<Record<string, unknown>>; complete: boolean; oversized: boolean } {
	validateRecoveryPageLimit(limit);
	if (!Number.isSafeInteger(byteBudget) || byteBudget < 1 || byteBudget > RECOVERY_PAGE_BYTES) {
		throw new Error("Invalid recovery transfer page byte budget");
	}
	return db.transaction(() => {
		const { key, pk, source, range, candidateCount, take } = recoveryPagePrefix(
			db,
			table,
			columns,
			after,
			limit,
			byteBudget,
		);
		const oversized = take === 0 && candidateCount > 0;
		const count = oversized ? 1 : take;
		const complete = count === candidateCount && count < limit;
		if (!count) return { rows: [], complete, oversized };
		const projection = sql.join(
			columns.map((column) => {
				const ref = sql.ref(column);
				return sql`${recoveryField(table, column, key)} AS ${ref}`;
			}),
		);
		const page = sql<Record<string, unknown>>`SELECT ${projection} FROM ${source}${range}
			ORDER BY ${pk} ASC LIMIT ${count}`;
		return {
			rows: getAllExactIntegers(db, { compile: () => page.compile(queryBuilder) }),
			complete,
			oversized,
		};
	})();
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
): { rows: Array<Record<string, unknown>>; complete: boolean; oversizedKey?: string } {
	validateRecoveryPageLimit(limit);
	if (!db.inTransaction) throw new Error("Recovery verification requires a read transaction");
	const { key, pk, source, range, candidateCount, take } = recoveryPagePrefix(
		db,
		table,
		columns,
		after,
		limit,
		byteBudget,
	);
	const complete = take === candidateCount && take < limit;
	if (take === 0) {
		if (!candidateCount) return { rows: [], complete: true };
		const seek = sql<{
			v0: unknown;
		}>`SELECT CASE WHEN typeof(${pk}) = 'text' THEN CAST(${pk} AS BLOB) END AS v0
			FROM ${source}${range} ORDER BY ${pk} ASC LIMIT 1`;
		const candidate = getAll(db, { compile: () => seek.compile(queryBuilder) })[0];
		if (!(candidate?.v0 instanceof Uint8Array))
			throw new Error("Invalid recovery verification key");
		const oversizedKey = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
			candidate.v0,
		);
		return { rows: [], oversizedKey, complete: candidateCount === 1 && candidateCount < limit };
	}
	// Recovery column names cannot contain digits. Keep projection aliases separate
	// from base names so SQLite never sorts the CASE/CAST result instead of the PK.
	const aliases = columns.map((_, index) => `v${index}`);
	const projection = sql.join(
		columns.map((column, index) => {
			const value = recoveryField(table, column, key);
			// Pass TEXT through as raw UTF-8; tag unsupported BLOB rather than
			// confusing it with TEXT or materializing its body.
			return sql`CASE typeof(${value}) WHEN 'text' THEN CAST(${value} AS BLOB)
			WHEN 'blob' THEN 'unsupported blob' ELSE ${value} END AS ${sql.id(aliases[index])}`;
		}),
	);
	const page = sql<Record<string, unknown>>`SELECT ${projection}
		FROM ${source}${range} ORDER BY ${pk} ASC LIMIT ${take}`;
	const values = getAllExactIntegers(db, { compile: () => page.compile(queryBuilder) });
	const rows = values.map((row) =>
		Object.fromEntries(columns.map((column, index) => [column, row[aliases[index]]])),
	);
	return { rows, complete };
}

export function readRecoveryVerificationCell(
	db: Database,
	table: SyncedTableName,
	key: string,
	column: string,
): { type: string; value: unknown } {
	if (!db.inTransaction) throw new Error("Recovery verification requires a read transaction");
	validateColumnName(column);
	const { pk, source } = recoveryProjection(table, [column]);
	const ref = sql.ref(column);
	const cell = sql<{ type: string; value: unknown }>`SELECT typeof(${ref}) AS type,
		CASE typeof(${ref}) WHEN 'text' THEN octet_length(${ref}) WHEN 'blob' THEN NULL ELSE ${ref} END AS value
		FROM ${source} WHERE ${pk} = ${key}`;
	const row = getAllExactIntegers(db, { compile: () => cell.compile(queryBuilder) })[0];
	if (!row) throw new Error("Recovery verification row not found");
	return row;
}

export function readRecoveryVerificationRange(
	db: Database,
	table: SyncedTableName,
	key: string,
	column: string,
	offset: number,
	length: number,
): Uint8Array {
	if (!db.inTransaction) throw new Error("Recovery verification requires a read transaction");
	validateColumnName(column);
	if (
		!Number.isSafeInteger(offset) ||
		offset < 0 ||
		!Number.isSafeInteger(length) ||
		length < 1 ||
		length > RECOVERY_PAGE_BYTES
	) {
		throw new Error("Invalid recovery verification range");
	}
	const { pk, source } = recoveryProjection(table, [column]);
	const ref = sql.ref(column);
	const chunk = sql<{
		bytes: Uint8Array;
	}>`SELECT substr(CAST(${ref} AS BLOB), ${offset + 1}, ${length}) AS bytes
		FROM ${source} WHERE ${pk} = ${key}`;
	const row = getAll(db, { compile: () => chunk.compile(queryBuilder) })[0];
	if (row?.bytes.byteLength !== length) throw new Error("Incomplete recovery verification range");
	return row.bytes;
}

function recoveryField(table: SyncedTableName, column: string, key: string) {
	validateColumnName(column);
	const ref = sql.ref(column);
	return table === "messages" && column !== "role" && column !== key
		? sql`CASE WHEN role = 'system' THEN NULL ELSE ${ref} END`
		: ref;
}

function recoveryPagePrefix(
	db: Database,
	table: SyncedTableName,
	columns: readonly string[],
	after: string | undefined,
	limit: number,
	byteBudget: number,
) {
	const key = recoveryPrimaryKey(table);
	const pk = sql.ref(`${table}.${key}`);
	const source = sql.table(table);
	const range = recoveryRange(pk, after);
	const size = sql.join(
		columns.map((column) => {
			validateColumnName(column);
			return sql`coalesce(octet_length(${sql.ref(column)}), 0)`;
		}),
		sql` + `,
	);
	// Legacy system rows consume a keyset position, but their body is never read.
	const bytes =
		table === "messages"
			? sql`CASE WHEN role = 'system' THEN coalesce(octet_length(${pk}), 0) + octet_length(role) ELSE ${size} END`
			: size;
	const sizes = sql<{ bytes: number }>`SELECT ${bytes} AS bytes
		FROM ${source}${range} ORDER BY ${pk} ASC LIMIT ${limit}`;
	const candidates = getAll(db, { compile: () => sizes.compile(queryBuilder) });
	let take = 0;
	let used = 0;
	for (const candidate of candidates) {
		if (used + candidate.bytes > byteBudget) break;
		used += candidate.bytes;
		take++;
	}
	return { key, pk, source, range, candidateCount: candidates.length, take };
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
