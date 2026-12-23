/**
 * Read-only SQL enforcement and execution for the `query` tool. Pure over a
 * `bun:sqlite` handle so the same code runs in the query worker
 * (`query-worker.ts`) and in tests. Nothing here touches the daemon's
 * writable connection.
 */
import { Database, type Statement } from "bun:sqlite";
import { formatQueryTsv, QUERY_RESULT_METADATA_KEY } from "@bound/shared/query-result";

export const MAX_ROWS = 1000;
export const MAX_OUTPUT_BYTES = 1_048_576; // 1MB

/**
 * PRAGMAs whose parenthesized `PRAGMA name(arg)` form is an inspection call.
 * Every other pragma treats `name(arg)` as setter syntax (e.g.
 * `locking_mode(EXCLUSIVE)`, `wal_autocheckpoint(10)`), and those setters
 * report `sqlite3_stmt_readonly() == true` with a result row, so they would
 * pass the statement-level checks below.
 */
const PARENTHESIZED_INSPECTION_PRAGMAS: ReadonlySet<string> = new Set([
	"table_info",
	"table_xinfo",
	"table_list",
	"index_info",
	"index_xinfo",
	"index_list",
	"foreign_key_list",
	"foreign_key_check",
	"integrity_check",
	"quick_check",
	"database_list",
	"compile_options",
	"function_list",
	"module_list",
	"collation_list",
	"pragma_list",
]);

/** Leading whitespace, `-- line` comments, and `/* block *\/` comments. */
const LEADING_TRIVIA = /^(?:\s+|--[^\n]*(?:\n|$)|\/\*[\s\S]*?(?:\*\/|$))+/;

function stripLeadingTrivia(sql: string): string {
	return sql.replace(LEADING_TRIVIA, "");
}

/**
 * `PRAGMA journal_mode` with no argument only reports the current mode, but
 * SQLite marks it non-readonly. The `=` and parenthesized setter forms are
 * rejected before this check runs.
 */
const JOURNAL_MODE_HEAD = /^PRAGMA\s+(?:[A-Za-z_]\w*\s*\.\s*)?journal_mode/i;
const JM_BOUNDARY = 1;
const JM_DASH = 2;
const JM_LINE = 4;
const JM_SLASH = 8;
const JM_BLOCK = 16;
const JM_STAR = 32;

function isJournalModeTriviaTail(s: string): boolean {
	let st = JM_BOUNDARY;
	for (const c of s) {
		let next = 0;
		if (st & (JM_BOUNDARY | JM_LINE)) {
			if (c === ";" || /\s/.test(c)) next |= JM_BOUNDARY;
			else if (c === "-") next |= JM_DASH;
			else if (c === "/") next |= JM_SLASH;
		}
		if (st & JM_LINE && c !== "\n") next |= JM_LINE;
		if (st & JM_DASH && c === "-") next |= JM_LINE;
		if (st & JM_SLASH && c === "*") next |= JM_BLOCK;
		if (st & JM_BLOCK) {
			next |= JM_BLOCK;
			if (c === "*") next |= JM_STAR;
		}
		if (st & JM_STAR && c === "/") next |= JM_BOUNDARY;
		if (next === 0) return false;
		st = next;
	}
	return (st & (JM_BOUNDARY | JM_LINE)) !== 0;
}

function isJournalModeInspection(sql: string): boolean {
	const head = JOURNAL_MODE_HEAD.exec(sql);
	return head !== null && isJournalModeTriviaTail(sql.slice(head[0].length));
}

const PRAGMA_CALL = /^PRAGMA\s+(?:[A-Za-z_]\w*\s*\.\s*)?([A-Za-z_]\w*)\s*\(/i;

type Validation = { ok: true } | { ok: false; message: string };

function validatePragmaSyntax(sql: string): Validation {
	if (!/^PRAGMA\b/i.test(sql)) return { ok: true };
	if (sql.includes("=")) {
		return {
			ok: false,
			message: "PRAGMA assignment (=) is not permitted; read-only form only",
		};
	}
	if (sql.includes("(")) {
		const match = sql.match(PRAGMA_CALL);
		const name = match?.[1]?.toLowerCase();
		if (!name || !PARENTHESIZED_INSPECTION_PRAGMAS.has(name)) {
			return {
				ok: false,
				message: "parenthesized PRAGMA form is only permitted for inspection pragmas",
			};
		}
	}
	return { ok: true };
}

function validateStatement(stmt: Statement, sql: string): Validation {
	const compiled = stmt.toString();
	if (stripLeadingTrivia(sql.slice(compiled.length)) !== "") {
		return { ok: false, message: "multiple SQL statements are not allowed" };
	}
	if (stmt.columnNames.length === 0) {
		return {
			ok: false,
			message: "only read-only queries and read-only PRAGMAs that return rows are allowed",
		};
	}
	if (!stmt.readonly && !isJournalModeInspection(compiled)) {
		return { ok: false, message: "statement is not read-only" };
	}
	return { ok: true };
}

// ── R-CS4 secret-read guard ─────────────────────────────────────────────────

/** Tables the agent may not read at all (R-CS4). */
const FORBIDDEN_TABLES: ReadonlySet<string> = new Set(["change_log", "durable_work"]);

/** Secret columns the agent may not read (R-CS4). Other columns stay readable. */
const SECRET_COLUMNS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
	["credentials", new Set(["ciphertext", "nonce"])],
	["webhooks", new Set(["secret"])],
]);

/**
 * Virtual tables that expose raw database pages or page-level storage, which
 * would read secret bytes around the column checks below (R-CS4).
 */
const FORBIDDEN_VIRTUAL_TABLES = /\b(?:sqlite_dbpage|dbstat)\b/i;
const RAW_PAGE_DENIED =
	"permission denied: raw page virtual tables (sqlite_dbpage, dbstat) are not readable";

interface RootPageObject {
	/** The table the b-tree belongs to (an index maps to its table). */
	table: string;
	/** Column name at each storage position of the b-tree (null = rowid/expr). */
	columns: Array<string | null>;
}

interface ExplainRow {
	opcode: string;
	p1: number;
	p2: number;
	p3: number;
}

/**
 * Map every `main` b-tree root page to its owning table and the column at each
 * storage position, so `OpenRead`/`Column` opcodes can be resolved to
 * `table.column` reads.
 */
function loadRootPageMap(roDb: Database): Map<number, RootPageObject> {
	const map = new Map<number, RootPageObject>();
	const objects = roDb
		.query(
			"SELECT type, name, tbl_name, rootpage FROM main.sqlite_schema WHERE type IN ('table', 'index') AND rootpage > 0",
		)
		.all() as Array<{ type: string; name: string; tbl_name: string; rootpage: number }>;
	for (const object of objects) {
		const pragma = object.type === "table" ? "table_xinfo" : "index_xinfo";
		const rows = roDb.query(`SELECT * FROM pragma_${pragma}(?)`).all(object.name) as Array<{
			name: string | null;
			cid?: number;
			seqno?: number;
		}>;
		const columns = rows.map((row) => row.name ?? null);
		map.set(Number(object.rootpage), { table: object.tbl_name.toLowerCase(), columns });
	}
	return map;
}

/**
 * Reject a statement whose compiled program reads a forbidden table or a secret
 * column (R-CS4). Resolution runs on the VDBE program (`EXPLAIN`), so aliases,
 * `SELECT *`, views, CTEs, and subqueries are all covered: every row read is an
 * `OpenRead` on a b-tree root page plus `Column` on that cursor.
 */
function validateSecretReads(roDb: Database, sql: string, compiled: string): Validation {
	if (FORBIDDEN_VIRTUAL_TABLES.test(sql)) return { ok: false, message: RAW_PAGE_DENIED };
	// PRAGMAs and the caller's own EXPLAIN never read row data.
	if (/^(?:PRAGMA|EXPLAIN)\b/i.test(compiled)) return { ok: true };

	const rootPages = loadRootPageMap(roDb);
	let program: ExplainRow[];
	const explain = roDb.prepare(`EXPLAIN ${compiled}`);
	try {
		program = explain.all() as ExplainRow[];
	} finally {
		explain.finalize();
	}

	const cursors = new Map<number, RootPageObject>();
	for (const op of program) {
		if (op.opcode !== "OpenRead" && op.opcode !== "ReopenIdx") continue;
		// p3 is the database index: 0 = main. Only `main` holds synced tables.
		if (Number(op.p3) !== 0) continue;
		const object = rootPages.get(Number(op.p2));
		if (!object) continue;
		if (FORBIDDEN_TABLES.has(object.table)) {
			return { ok: false, message: `permission denied: table ${object.table} is not readable` };
		}
		if (SECRET_COLUMNS.has(object.table)) cursors.set(Number(op.p1), object);
	}
	if (cursors.size === 0) return { ok: true };

	for (const op of program) {
		if (op.opcode !== "Column") continue;
		const object = cursors.get(Number(op.p1));
		if (!object) continue;
		const column = object.columns[Number(op.p2)];
		const secrets = SECRET_COLUMNS.get(object.table);
		if (column && secrets?.has(column.toLowerCase())) {
			return {
				ok: false,
				message: `permission denied: column ${object.table}.${column} is not readable; select non-secret columns explicitly`,
			};
		}
	}
	return { ok: true };
}

// ── Execution ───────────────────────────────────────────────────────────────

/**
 * Where the worker reads from. A file-backed database is opened by path with
 * SQLITE_OPEN_READONLY (sees committed WAL state); an in-memory database is
 * shipped as a `serialize()` snapshot and opened with
 * SQLITE_DESERIALIZE_READONLY.
 */
export type QuerySource =
	{ kind: "file"; filename: string } | { kind: "snapshot"; bytes: Uint8Array };

/** What the tool returns: TSV (or an `Error: ...` line) plus the #666 sidecar. */
export interface QueryOutcome {
	content: string;
	metadata?: Record<string, unknown>;
}

/** Message the main thread posts to a query worker. */
export interface QueryJobMessage {
	id: number;
	source: QuerySource;
	sql: string;
}

/** A query worker's reply to one `QueryJobMessage`. */
export interface QueryReplyMessage extends QueryOutcome {
	id: number;
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * Checks that need no database: trivia stripping, the empty query, PRAGMA
 * setter syntax, and raw-page virtual tables. Run on the caller's thread so an
 * obviously rejected statement never waits for a worker.
 */
export function precheckQuery(
	raw: string,
): { ok: true; sql: string } | { ok: false; error: string } {
	const sql = stripLeadingTrivia(raw.trim());
	if (sql === "") return { ok: false, error: "Error: no SQL query provided" };
	const pragmaCheck = validatePragmaSyntax(sql);
	if (!pragmaCheck.ok) return { ok: false, error: `Error: ${pragmaCheck.message}` };
	if (FORBIDDEN_VIRTUAL_TABLES.test(sql)) return { ok: false, error: `Error: ${RAW_PAGE_DENIED}` };
	return { ok: true, sql };
}

/** Open a read-only, `query_only`, untrusted-schema handle onto `source`. */
export function openReadOnlySource(source: QuerySource): Database {
	const roDb =
		source.kind === "file"
			? new Database(source.filename, { readonly: true })
			: Database.deserialize(source.bytes, { readonly: true });
	roDb.exec("PRAGMA query_only = ON; PRAGMA trusted_schema = OFF;");
	roDb.exec("PRAGMA busy_timeout = 5000;");
	return roDb;
}

function formatTsv(results: Array<Record<string, unknown>>, rowCapped: boolean): QueryOutcome {
	if (results.length === 0) return { content: "" };
	const columns = Object.keys(results[0]);
	const { text, metadata } = formatQueryTsv(
		columns,
		results.map((row) => columns.map((col) => row[col])),
		rowCapped ? { rowCap: MAX_ROWS } : {},
	);
	let output = text;
	if (output.length > MAX_OUTPUT_BYTES) {
		output = output.slice(0, MAX_OUTPUT_BYTES);
		output += "\n[output truncated at 1MB]\n";
	}
	// The sidecar (#666) keeps NULL, numbers, and embedded tabs/newlines
	// recoverable for clients; its `chars` stops matching once text is cut.
	return { content: output, metadata: { [QUERY_RESULT_METADATA_KEY]: metadata } };
}

/**
 * Validate and run one prechecked statement on a read-only handle, stopping at
 * `MAX_ROWS` rows without rewriting the SQL. Never throws.
 */
export function runReadOnlyQuery(roDb: Database, sql: string): QueryOutcome {
	let stmt: Statement | undefined;
	try {
		stmt = roDb.prepare(sql);
		const statementCheck = validateStatement(stmt, sql);
		if (!statementCheck.ok) return { content: `Error: ${statementCheck.message}` };
		const secretCheck = validateSecretReads(roDb, sql, stmt.toString());
		if (!secretCheck.ok) return { content: `Error: ${secretCheck.message}` };

		const results: Array<Record<string, unknown>> = [];
		let rowCapped = false;
		for (const row of stmt.iterate() as Iterable<Record<string, unknown>>) {
			if (results.length >= MAX_ROWS) {
				rowCapped = true;
				break;
			}
			results.push(row);
		}
		return formatTsv(results, rowCapped);
	} catch (error) {
		return { content: `Error: Query error: ${errorText(error)}` };
	} finally {
		stmt?.finalize();
	}
}
