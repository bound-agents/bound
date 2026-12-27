import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { BOUND_TABLE_COLUMNS } from "./db-types";
import { DEFERRED_INDEXES, ensureDeferredIndexes, listMissingDeferredIndexes } from "./schema";

/** The FTS5 table's own storage (`semantic_memory_fts_data`, ...). */
const FTS_SHADOW_PREFIX = "semantic_memory_fts_";

/** Left in upgraded databases by retired features; no migration drops them. */
const RETIRED_TABLES: ReadonlySet<string> = new Set(["overlay_index"]);
const RETIRED_COLUMNS: ReadonlySet<string> = new Set(["hosts.overlay_root"]);

/**
 * How the tables and columns differ from the ones this build creates. Empty
 * when they match. Reads only, unlike `applySchema`.
 */
function listSchemaDifferences(db: Database): string[] {
	const columnsByTable = new Map<string, Set<string>>();
	// Raw read justification: reads SQLite's own schema catalog, not a Bound table.
	const rows = db
		.query<{ table_name: string; column_name: string }, []>(
			`SELECT m.name AS table_name, c.name AS column_name
			 FROM sqlite_master AS m JOIN pragma_table_info(m.name) AS c
			 WHERE m.type = 'table' AND m.name NOT LIKE 'sqlite\\_%' ESCAPE '\\'
			 ORDER BY m.name, c.cid`,
		)
		.all();
	for (const { table_name, column_name } of rows) {
		const columns = columnsByTable.get(table_name) ?? new Set<string>();
		columnsByTable.set(table_name, columns.add(column_name));
	}

	const differences: string[] = [];
	const expected = new Map<string, object>(Object.entries(BOUND_TABLE_COLUMNS));
	for (const [table, spec] of expected) {
		const columns = columnsByTable.get(table);
		if (!columns) {
			differences.push(`missing table ${table}`);
			continue;
		}
		for (const column of Object.keys(spec)) {
			if (!columns.has(column)) differences.push(`missing column ${table}.${column}`);
		}
		for (const column of columns) {
			const name = `${table}.${column}`;
			if (!(column in spec) && !RETIRED_COLUMNS.has(name)) {
				differences.push(`unknown column ${name}`);
			}
		}
	}
	for (const table of columnsByTable.keys()) {
		if (expected.has(table) || RETIRED_TABLES.has(table)) continue;
		if (table.startsWith(FTS_SHADOW_PREFIX)) continue;
		differences.push(`unknown table ${table}`);
	}
	return differences;
}

function requireDatabaseFile(dbPath: string): void {
	if (!existsSync(dbPath)) throw new Error(`no database at ${dbPath}`);
}

function openExisting(dbPath: string): Database {
	// Checked first for a clear message; `create: false` is what prevents a new file.
	requireDatabaseFile(dbPath);
	return new Database(dbPath, { readwrite: true, create: false });
}

/** Replace SQLite's bare open and lock errors with what to do about them. */
function explainReadError(dbPath: string, error: unknown): unknown {
	const code = (error as { code?: unknown } | null)?.code;
	if (typeof code !== "string") return error;
	if (code.startsWith("SQLITE_BUSY")) {
		return new Error(
			`cannot read ${dbPath}: another process has it locked, and an index build may be running. Try again when it finishes.`,
			{ cause: error },
		);
	}
	if (code.startsWith("SQLITE_CANTOPEN") || code.startsWith("SQLITE_READONLY")) {
		return new Error(
			`cannot read ${dbPath}: SQLite needs read access to the file and write access to its directory, where it keeps the -wal and -shm files. Run the command as the user that runs Bound.`,
			{ cause: error },
		);
	}
	return error;
}

function requireCurrentSchema(db: Database): void {
	const differences = listSchemaDifferences(db);
	if (differences.length === 0) return;
	const shown = differences.slice(0, 10).join(", ");
	const more = differences.length > 10 ? `, and ${differences.length - 10} more` : "";
	throw new Error(
		`the database schema does not match this version of Bound: ${shown}${more}. Nothing was changed. Use the boundctl from the release that last ran on this database, or start this release once so that it upgrades the database.`,
	);
}

/**
 * Names of the missing deferred indexes. Safe beside a running daemon.
 *
 * The connection is read-only, so it reads a WAL left by a crash without
 * checkpointing it. SQLite may still create or rebuild the -wal and -shm files.
 */
export function listMissingDeferredIndexesAt(dbPath: string): string[] {
	requireDatabaseFile(dbPath);
	try {
		using db = new Database(dbPath, { readonly: true });
		db.run("PRAGMA busy_timeout = 5000");
		requireCurrentSchema(db);
		return listMissingDeferredIndexes(db);
	} catch (error) {
		throw explainReadError(dbPath, error);
	}
}

/**
 * Shut out every other connection for as long as `db` stays open, or throw.
 *
 * Every connection that has read a WAL database keeps a shared lock on the file
 * until it closes, even when idle, so a running daemon always makes this fail.
 * The OS drops the lock when its holder dies, so unlike a pid it cannot be stale
 * or recycled. Containers on one kernel share these locks. Different machines
 * or VMs need not: a network filesystem, or a Docker Desktop bind mount.
 */
function lockOutOtherConnections(db: Database): void {
	try {
		db.run("PRAGMA busy_timeout = 0");
		// Before the first read, so the lock is taken when the WAL is opened.
		db.run("PRAGMA locking_mode = EXCLUSIVE");
		// Raw read justification: PRAGMA journal_mode reads SQLite file metadata.
		const mode = db.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()?.journal_mode;
		// Outside WAL an idle connection holds no lock, so the check proves nothing.
		if (mode !== "wal") {
			throw new Error(
				`the database is in ${mode ?? "an unknown"} journal mode, not WAL, so a running daemon cannot be ruled out. Start and stop Bound once, then try again.`,
			);
		}
		db.run("BEGIN EXCLUSIVE");
		db.run("COMMIT");
	} catch (error) {
		const code = (error as { code?: unknown } | null)?.code;
		if (typeof code === "string" && code.startsWith("SQLITE_BUSY")) {
			throw new Error(
				"another process has the database open. Stop Bound, and anything else that uses this data directory, then try again.",
				{ cause: error },
			);
		}
		throw error;
	}
}

export interface OfflineIndexBuildEvents {
	/** The lock is held and the schema matches; `missing` is about to be built. */
	onStart(missing: readonly string[]): void;
	onBuilding(name: string, table: string): void;
	onBuilt(name: string, ms: number): void;
	onFailed(name: string, ms: number, error: unknown): void;
}

/**
 * Build missing deferred indexes while no daemon runs (#991). Returns the names
 * still missing. One failure does not stop the others.
 *
 * Each `CREATE INDEX` is its own transaction, so an interruption loses at most
 * the index in progress, and the next open discards its partial pages.
 */
export function buildDeferredIndexesOffline(
	dbPath: string,
	events: OfflineIndexBuildEvents,
): string[] {
	using db = openExisting(dbPath);
	lockOutOtherConnections(db);
	requireCurrentSchema(db);
	const missing = new Set(listMissingDeferredIndexes(db));
	if (missing.size === 0) return [];
	events.onStart([...missing]);
	for (const index of DEFERRED_INDEXES) {
		if (!missing.has(index.name)) continue;
		events.onBuilding(index.name, index.table);
		const startedAt = performance.now();
		try {
			ensureDeferredIndexes(db, [index]);
			events.onBuilt(index.name, performance.now() - startedAt);
		} catch (error) {
			events.onFailed(index.name, performance.now() - startedAt, error);
		}
	}
	return listMissingDeferredIndexes(db);
}
