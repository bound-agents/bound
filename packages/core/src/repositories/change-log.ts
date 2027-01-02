import type { Database } from "bun:sqlite";
import { getAll, getOne, queryBuilder } from "../query-builder";

/** Single-table reads for the local, unsynced `change_log` table. */
export function getChangeLogHorizon(db: Database): string | null {
	const row = getOne(
		db,
		queryBuilder
			.selectFrom("change_log")
			.select((eb) => eb.fn.min<string | null>("timestamp").as("horizon")),
	);
	return row?.horizon ?? null;
}

export function countChangeLogEntries(db: Database): number {
	const row = getOne(
		db,
		queryBuilder.selectFrom("change_log").select((eb) => eb.fn.countAll<number>().as("count")),
	);
	return row?.count ?? 0;
}

export function getChangeLogHlcAtOffset(db: Database, offset: number): string | null {
	const row = getOne(
		db,
		queryBuilder
			.selectFrom("change_log")
			.select("hlc")
			.orderBy("hlc", "desc")
			.limit(1)
			.offset(offset),
	);
	return row?.hlc ?? null;
}

export interface ChangeLogRestoreRow {
	table_name: string;
	row_id: string;
	timestamp: string;
	row_data: string | null;
}

export function listChangeLogRowsAffectedAfter(
	db: Database,
	timestamp: string,
): Array<Pick<ChangeLogRestoreRow, "table_name" | "row_id">> {
	return getAll(
		db,
		queryBuilder
			.selectFrom("change_log")
			.select(["table_name", "row_id"])
			.distinct()
			.where("timestamp", ">", timestamp)
			.orderBy("table_name")
			.orderBy("row_id"),
	);
}

export function findLatestChangeLogRowAtOrBefore(
	db: Database,
	tableName: string,
	rowId: string,
	timestamp: string,
): ChangeLogRestoreRow | null {
	return getOne(
		db,
		queryBuilder
			.selectFrom("change_log")
			.select(["table_name", "row_id", "timestamp", "row_data"])
			.where("table_name", "=", tableName)
			.where("row_id", "=", rowId)
			.where("timestamp", "<=", timestamp)
			.orderBy("hlc", "desc")
			.limit(1),
	);
}

/** The caller picks the row type `T`, so the builder's inferred row is widened to it. */
export function findChangeLogEntryByHlc<T>(db: Database, hlc: string): T | null {
	return getOne(
		db,
		queryBuilder
			.selectFrom("change_log")
			.select(["hlc", "table_name", "row_id", "site_id", "timestamp", "row_data"])
			.where("hlc", "=", hlc),
	) as T | null;
}

/**
 * The oldest `change_log` entry this host authored for one row that sits past
 * a peer-acknowledged watermark — i.e. a local write the peer has not yet
 * confirmed. The `hlc > afterHlc` predicate rides the HLC primary key, so the
 * scan is bounded to the unacked tail rather than the whole log.
 */
export function findOldestUnackedLocalChangeForRow(
	db: Database,
	tableName: string,
	rowId: string,
	siteId: string,
	afterHlc: string,
): { hlc: string; timestamp: string } | null {
	return getOne(
		db,
		queryBuilder
			.selectFrom("change_log")
			.select(["hlc", "timestamp"])
			.where("hlc", ">", afterHlc)
			.where("table_name", "=", tableName)
			.where("row_id", "=", rowId)
			.where("site_id", "=", siteId)
			.orderBy("hlc", "asc")
			.limit(1),
	);
}

/** The newest `change_log` entry for one row past `afterHlc`, from any author. */
export function findLatestChangeForRowAfterHlc(
	db: Database,
	tableName: string,
	rowId: string,
	afterHlc: string,
): { hlc: string; site_id: string; row_data: string } | null {
	return getOne(
		db,
		queryBuilder
			.selectFrom("change_log")
			.select(["hlc", "site_id", "row_data"])
			.where("table_name", "=", tableName)
			.where("row_id", "=", rowId)
			.where("hlc", ">", afterHlc)
			.orderBy("hlc", "desc")
			.limit(1),
	);
}

/**
 * Page through missed `change_log` entries after `afterHlc` with echo
 * suppression (`site_id != excludeSiteId`), ordered by HLC ascending.
 */
export function listChangeLogEntriesAfterHlcForPeer<T>(
	db: Database,
	afterHlc: string,
	excludeSiteId: string,
	limit: number,
): T[] {
	return getAll(
		db,
		queryBuilder
			.selectFrom("change_log")
			.select(["hlc", "table_name", "row_id", "site_id", "timestamp", "row_data"])
			.where("hlc", ">", afterHlc)
			.where("site_id", "!=", excludeSiteId)
			.orderBy("hlc", "asc")
			.limit(limit),
	) as T[];
}

/**
 * The row as the entry before `beforeHlc` logged it, from any author: the state an
 * erasure listener compares a write against (#1085 R-ET112). Rides the
 * `(table_name, row_id, hlc)` index.
 */
export function findChangeForRowBeforeHlc(
	db: Database,
	tableName: string,
	rowId: string,
	beforeHlc: string,
): { row_data: string } | null {
	return getOne(
		db,
		queryBuilder
			.selectFrom("change_log")
			.select(["row_data"])
			.where("table_name", "=", tableName)
			.where("row_id", "=", rowId)
			.where("hlc", "<", beforeHlc)
			.orderBy("hlc", "desc")
			.limit(1),
	);
}
