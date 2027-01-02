import type { Database } from "bun:sqlite";
import { type SyncedTableName, TABLE_REDUCER_MAP } from "@bound/shared";
import { CONSISTENCY_TABLES, getPkColumn } from "./change-log";
import { getHostMetaValue, getSchemaMigrationFingerprint } from "./repositories/host-meta";
import { bucketSqlExpression } from "./row-buckets";

const SYNCED_TABLES = Object.keys(TABLE_REDUCER_MAP) as SyncedTableName[];

const IDENTIFIER = /^[a-z_][a-z0-9_]*$/;

/**
 * Columns `applySchema` puts after the bucket expression and PK in
 * `idx_<table>_digest_bucket`. Mirrors schema.ts: the index, its triggers, and
 * this list are derived from CONSISTENCY_TABLES, TABLE_PK_COLUMN, and
 * TABLE_REDUCER_MAP, none of which the schema fingerprint covers, so readiness
 * checks the built objects directly.
 */
function digestBucketCoveringColumns(table: SyncedTableName): string[] {
	if (table === "messages") return ["role", "modified_at"];
	return TABLE_REDUCER_MAP[table] === "credential-generation"
		? ["generation", "modified_at", "updated_by"]
		: ["modified_at"];
}

interface CatalogObject {
	tbl_name: string;
	sql: string | null;
}

/**
 * First index or trigger `applySchema` would create or rebuild, or null when
 * every digest-bucket index and invalidation trigger is in place.
 *
 * Missing DEFERRED_INDEXES are deliberately not checked: normal boot builds
 * them off-thread (`startDeferredIndexBuild`) without blocking startup, so
 * their absence does not warrant a full snapshot copy.
 */
function findMissingDerivedObject(db: Database): string | null {
	// Raw read justification: sqlite_master is SQLite's catalog, not a bound table.
	const rows = db
		.query("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE type IN ('index', 'trigger')")
		.all() as Array<{ type: string; name: string; tbl_name: string; sql: string | null }>;
	const indexes = new Map<string, CatalogObject>();
	const triggers = new Map<string, CatalogObject>();
	for (const row of rows) (row.type === "index" ? indexes : triggers).set(row.name, row);
	const trigger = (name: string, table: string): string | null => {
		const found = triggers.get(name);
		if (!found) return `the ${name} trigger is missing`;
		if (found.tbl_name !== table) return `the ${name} trigger is not on ${table}`;
		return null;
	};

	for (const table of SYNCED_TABLES) {
		const pk = getPkColumn(table);
		if (!IDENTIFIER.test(pk)) return `the primary key ${pk} of ${table} is invalid`;
		for (const operation of ["insert", "update", "delete"] as const) {
			const name = `rsh_inv_${table}_${operation}`;
			const missing = trigger(name, table);
			if (missing) return missing;
			// applySchema rebuilds an update trigger that predates OLD.<pk> invalidation.
			if (operation === "update" && !triggers.get(name)?.sql?.includes(`OLD.${pk}`)) {
				return `the ${name} trigger predates OLD.${pk} invalidation`;
			}
		}
		const missing = trigger(`rhe_inv_${table}_delete`, table);
		if (missing) return missing;
	}

	for (const table of CONSISTENCY_TABLES) {
		const pk = getPkColumn(table);
		const indexName = `idx_${table}_digest_bucket`;
		const index = indexes.get(indexName);
		if (!index) return `the ${indexName} index is missing`;
		if (index.tbl_name !== table) return `the ${indexName} index is not on ${table}`;
		if (!index.sql?.includes(bucketSqlExpression(pk))) {
			return `the ${indexName} index does not lead with the bucket expression over ${pk}`;
		}
		// Raw read justification: PRAGMA index_info has no query-builder form.
		const info = db.query(`PRAGMA index_info(${indexName})`).all() as Array<{
			name: string | null;
		}>;
		// index_info reports the leading expression column with a NULL name.
		const actual = info.map((column) => column.name ?? "<expr>").join(",");
		const expected = ["<expr>", pk, ...digestBucketCoveringColumns(table)].join(",");
		if (actual !== expected) {
			return `the ${indexName} index covers (${actual}), not (${expected})`;
		}
		for (const operation of ["insert", "update", "delete"] as const) {
			const missingTrigger = trigger(`tbd_inv_${table}_${operation}`, table);
			if (missingTrigger) return missingTrigger;
		}
	}
	return null;
}

/** Retired tables whose presence means a startup migration still has to drain and drop them. */
const LEGACY_MIGRATION_TABLES = ["relay_outbox", "relay_inbox", "dispatch_queue"] as const;

/**
 * Read-only check that opening `db` with a binary whose schema fingerprint is
 * `expectedFingerprint` migrates nothing (#1116). Returns null when the
 * database is current, or a one-line reason naming the first prerequisite it
 * fails: incremental auto_vacuum, a `host_meta.site_id`, the recorded schema
 * fingerprint, no legacy migration tables, a `row_state_hash_schemas`
 * column set matching every synced table, and every digest-bucket index and
 * invalidation trigger `applySchema` derives from the synced-table maps.
 * Never writes.
 */
export function findPendingSchemaMigration(
	db: Database,
	expectedFingerprint: string,
): string | null {
	// Raw read justification: PRAGMA auto_vacuum reads SQLite file metadata.
	const autoVacuum = db.query("PRAGMA auto_vacuum").get() as { auto_vacuum: number } | null;
	if (autoVacuum?.auto_vacuum !== 2) {
		return `auto_vacuum is ${autoVacuum?.auto_vacuum ?? "unreadable"}, not 2 (incremental)`;
	}
	// Raw read justification: sqlite_master is SQLite's catalog, not a bound table.
	const tableRows = db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all();
	const tables = new Set((tableRows as Array<{ name: string }>).map((row) => row.name));
	if (!tables.has("host_meta")) return "the host_meta table is missing";
	if (!getHostMetaValue(db, "site_id")) return "host_meta.site_id is not set";
	const recorded = getSchemaMigrationFingerprint(db);
	if (recorded === null) return "no schema migration fingerprint is recorded";
	if (recorded !== expectedFingerprint) {
		return `the recorded schema fingerprint ${recorded} differs from this binary's ${expectedFingerprint}`;
	}
	for (const legacy of LEGACY_MIGRATION_TABLES) {
		if (tables.has(legacy)) return `the legacy ${legacy} table is still present`;
	}
	if (!tables.has("row_state_hash_schemas")) return "the row_state_hash_schemas table is missing";
	// Raw read justification: local schema bookkeeping table written by applySchema's raw DDL.
	const schemaRows = db.query("SELECT table_name, columns FROM row_state_hash_schemas").all();
	const recordedColumns = new Map(
		(schemaRows as Array<{ table_name: string; columns: string }>).map((row) => [
			row.table_name,
			row.columns,
		]),
	);
	for (const table of SYNCED_TABLES) {
		if (!tables.has(table)) return `the synced table ${table} is missing`;
		if (!IDENTIFIER.test(table)) return `the synced table name ${table} is invalid`;
		// Raw read justification: PRAGMA table_info has no query-builder form.
		const info = db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
		const columns = info
			.map((column) => column.name)
			.sort()
			.join(",");
		if (recordedColumns.get(table) !== columns) {
			return `row_state_hash_schemas does not match the columns of ${table}`;
		}
	}
	return findMissingDerivedObject(db);
}
