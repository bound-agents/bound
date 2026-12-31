/**
 * Read-only SQL enforcement and execution for the `query` tool. Pure over a
 * `bun:sqlite` handle so the same code runs in the query worker
 * (`query-worker.ts`) and in tests. Nothing here touches the daemon's
 * writable connection.
 */
import { Database, type Statement } from "bun:sqlite";
import { USER_OWNED_FILE_PREFIXES } from "@bound/shared/file-ownership";
import { formatQueryTsv, QUERY_RESULT_METADATA_KEY } from "@bound/shared/query-result";

const MAX_ROWS = 1000;
const MAX_OUTPUT_BYTES = 1_048_576; // 1MB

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

/**
 * Tables a user-scoped caller may not read because their contents derive from
 * every user's rows: per-row and per-bucket content hashes, which confirm a
 * guess, the index samples `ANALYZE` stores on a STAT3/STAT4 build, daily usage
 * totals, and the ids and times of replicated rows.
 */
const SCOPED_FORBIDDEN_TABLES: ReadonlySet<string> = new Set([
	"row_state_hashes",
	"table_bucket_digests",
	"sqlite_stat3",
	"sqlite_stat4",
	"daily_summary",
	"snapshot_applied_rows",
	"row_hash_equivalences",
	"file_arrivals",
	"message_edits",
]);

/**
 * Table-valued functions a user-scoped caller may not call: they compile SQL
 * text built at run time, which the checks on the caller's own SQL never see.
 */
const SCOPED_FORBIDDEN_FUNCTIONS = ["bytecode", "tables_used"] as const;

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

// ── #843 conversation scope, #865 file ownership ───────────────────────────

/**
 * Rows a user-scoped caller may read from each table that carries
 * conversation text or user-owned files, as a predicate over `<schema>.<table>`. `owned` is the
 * caller's live and deleted thread ids. Every other table stays readable:
 * semantic memory (and its FTS5 index and shadow tables) is shared by design,
 * `change_log` and `durable_work` are refused for everyone, and the remaining
 * tables hold configuration, metrics, or identifiers rather than message text.
 */
const CONVERSATION_TABLE_SCOPES: ReadonlyArray<
	readonly [string, (owned: string, users: string, schema: string) => string]
> = [
	["threads", (_owned, users) => `user_id IN (${users})`],
	["messages", (owned) => `thread_id IN (${owned})`],
	["turns", (owned) => `thread_id IN (${owned})`],
	["tasks", (owned, users) => `owner_user_id IN (${users}) OR thread_id IN (${owned})`],
	["advisories", (owned) => `thread_id IN (${owned})`],
	// A handle is visible through its owning task, scoped like `tasks`. A handle
	// with no task, or whose task records no owner, counts as system-owned.
	[
		"connector_handles",
		(owned, users, schema) =>
			`task_id IN (SELECT id FROM ${schema}.tasks WHERE owner_user_id IN (${users}) OR (owner_user_id IS NOT NULL AND thread_id IN (${owned})))`,
	],
	// `created_by IN` is NULL for an unowned row, which hides it unless its path is shared.
	[
		"files",
		(_owned, users) =>
			`created_by IN (${users}) OR NOT (${USER_OWNED_FILE_PREFIXES.map((prefix) => `path GLOB ${sqlString(`${prefix}*`)}`).join(" OR ")})`,
	],
];

export const CONVERSATION_TABLES: ReadonlySet<string> = new Set(
	CONVERSATION_TABLE_SCOPES.map(([table]) => table),
);

/**
 * The identities a user-scoped `query` caller acts for (#843). Absent on a job:
 * the caller is operator-authorized and reads the whole database.
 */
export interface ConversationScope {
	userIds: readonly string[];
}

function sqlString(value: string): string {
	return `'${value.replaceAll("'", "''")}'`;
}

function sqlName(name: string): string {
	return `"${name.replaceAll('"', '""')}"`;
}

/** Whether `sql` could name `identifier`. String and comment matches count too. */
function mentions(sql: string, identifier: string): boolean {
	return new RegExp(`\\b${identifier}\\b`, "i").test(sql);
}

interface StoreIndex {
	name: string;
	columns: Array<{ name: string; desc: number }>;
}

/**
 * The source table's indexes, each cut to its leading columns that `sql`
 * mentions, without the ones another index already covers. Partial indexes are
 * mirrored without their predicate, which only makes them usable more often.
 */
function mirroredIndexes(roDb: Database, table: string, sql: string): StoreIndex[] {
	const found: StoreIndex[] = [];
	const indexes = roDb
		.query("SELECT name FROM main.sqlite_schema WHERE type = 'index' AND tbl_name = ?")
		.all(table) as Array<{ name: string }>;
	for (const { name } of indexes) {
		const keys = roDb
			.query(
				`SELECT name, "desc" FROM pragma_index_xinfo(?, 'main') WHERE "key" = 1 ORDER BY seqno`,
			)
			.all(name) as Array<{ name: string | null; desc: number }>;
		const columns: StoreIndex["columns"] = [];
		for (const key of keys) {
			if (key.name === null || !mentions(sql, key.name)) break;
			columns.push({ name: key.name, desc: key.desc });
		}
		// SQLite reserves the `sqlite_` prefix of an automatic index.
		if (columns.length > 0) found.push({ name: name.replace(/^sqlite_/, ""), columns });
	}
	const covers = (a: StoreIndex, b: StoreIndex) =>
		b.columns.every((c, i) => c.name === a.columns[i]?.name && c.desc === a.columns[i]?.desc);
	return found.filter(
		(index, i) =>
			!found.some(
				(other, j) =>
					i !== j && covers(other, index) && (other.columns.length > index.columns.length || j < i),
			),
	);
}

/**
 * Shadow each scoped table the caller's SQL names with a connection-local TEMP
 * view that cannot reach another user's rows.
 *
 * A view that filters the real table is not enough. SQLite does not promise to
 * apply a view's WHERE before the outer query's expressions: it may flatten the
 * view or push outer terms into it, and `MATERIALIZED` is documented as a
 * non-binding hint. An expression that runs on a hidden row can report its value
 * in an error message.
 *
 * So the ownership filter runs first, as its own statement holding none of the
 * caller's SQL. It stores the rowids of the caller's rows, plus the indexed
 * columns the SQL mentions, in a TEMP table. The view selects from that table
 * and fetches every other column with a scalar subquery on the stored rowid, so
 * every row the caller's expressions see comes from the store. One transaction
 * covers the fill and the caller's statement, so both read the same snapshot.
 *
 * Unqualified names resolve to `temp` first, so the caller's SQL reads the
 * views; `validateSecretReads` refuses any read of the `main` copies. The
 * attachment's name is random per statement. A running statement can discover
 * it (`pragma_database_list`), but table names are resolved when a statement is
 * compiled, so the caller's SQL, fixed before the name exists, cannot use it.
 * `bytecode()` and `tables_used()` compile SQL at run time and are refused.
 */
function installConversationScope(
	roDb: Database,
	filename: string,
	scope: ConversationScope,
	schema: string,
	sql: string,
): void {
	const present = new Set(
		(
			roDb.query("SELECT name FROM main.sqlite_schema WHERE type = 'table'").all() as Array<{
				name: string;
			}>
		).map((row) => row.name),
	);
	// A table left out here has no view, so naming it reaches `main` and is refused.
	// Without `threads` no row can be attributed to the caller: define no views.
	const named = present.has("threads")
		? CONVERSATION_TABLE_SCOPES.filter(([table]) => present.has(table) && mentions(sql, table))
		: [];
	if (named.length === 0) return;
	const users = scope.userIds.map(sqlString).join(", ") || "NULL";
	const owned = `SELECT id FROM ${schema}.threads WHERE user_id IN (${users})`;
	roDb.exec("PRAGMA query_only = OFF");
	try {
		roDb.run(`ATTACH DATABASE ? AS ${schema}`, [filename]);
		roDb.exec("BEGIN");
		for (const [table, where] of named) {
			const store = `${schema}_${table}`;
			const columns = roDb
				.query("SELECT name, type FROM pragma_table_info(?, 'main') ORDER BY cid")
				.all(table) as Array<{ name: string; type: string }>;
			const indexes = mirroredIndexes(roDb, table, sql);
			const indexed = new Set(indexes.flatMap((index) => index.columns.map((c) => c.name)));
			const stored = columns.filter((column) => indexed.has(column.name));
			const storeColumns = [
				"source_rowid INTEGER PRIMARY KEY",
				...stored.map((c) => `${sqlName(c.name)} ${c.type}`),
			];
			const sourceColumns = ["rowid", ...stored.map((c) => sqlName(c.name))];
			const ownedRows = `SELECT ${sourceColumns.join(", ")} FROM ${schema}.${table} WHERE ${where(owned, users, schema)}`;
			roDb.exec(`CREATE TEMP TABLE ${store} (${storeColumns.join(", ")})`);
			roDb.exec(`INSERT INTO temp.${store} ${ownedRows}`);
			for (const index of indexes) {
				const keys = index.columns.map((c) => `${sqlName(c.name)}${c.desc ? " DESC" : ""}`);
				roDb.exec(`CREATE INDEX temp.${sqlName(index.name)} ON ${store} (${keys.join(", ")})`);
			}
			const selected = columns.map(({ name }) => {
				const column = sqlName(name);
				return indexed.has(name)
					? `store.${column}`
					: `(SELECT source.${column} FROM ${schema}.${table} AS source WHERE source.rowid = store.source_rowid) AS ${column}`;
			});
			roDb.exec(
				`CREATE TEMP VIEW ${table} AS SELECT ${selected.join(", ")} FROM temp.${store} AS store`,
			);
		}
	} finally {
		roDb.exec("PRAGMA query_only = ON");
	}
}

/** Roll back the views and stores, then detach. Throws when the connection cannot be restored. */
function removeConversationScope(roDb: Database, schema: string): void {
	if (roDb.inTransaction) roDb.exec("ROLLBACK");
	const attached = roDb.query("SELECT 1 FROM pragma_database_list WHERE name = ?").get(schema);
	if (attached) roDb.exec(`DETACH DATABASE ${schema}`);
}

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
	p4: string | null;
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
 * The `SCOPED_FORBIDDEN_FUNCTIONS` entry `program` opens, if any. `VOpen` names
 * its virtual table only by address, so compare it with the address each
 * function compiles to on this connection. Quoting, schema prefixes, and the
 * same word in a string therefore make no difference.
 */
function forbiddenFunction(roDb: Database, program: ExplainRow[]): string | undefined {
	const opened = (rows: ExplainRow[]) =>
		rows.filter((op) => op.opcode === "VOpen").map((op) => op.p4);
	const used = new Set(opened(program));
	if (used.size === 0) return undefined;
	return SCOPED_FORBIDDEN_FUNCTIONS.find((name) => {
		if (!roDb.query("SELECT 1 FROM pragma_module_list WHERE name = ?").get(name)) return false;
		using probe = roDb.prepare(`EXPLAIN SELECT * FROM main.${name}('SELECT 1')`);
		return opened(probe.all() as ExplainRow[]).some((table) => used.has(table));
	});
}

/**
 * Reject a statement whose compiled program reads a forbidden table or a secret
 * column (R-CS4). Resolution runs on the VDBE program (`EXPLAIN`), so aliases,
 * `SELECT *`, views, CTEs, and subqueries are all covered: every row read is an
 * `OpenRead` on a b-tree root page plus `Column` on that cursor.
 */
function validateSecretReads(
	roDb: Database,
	sql: string,
	compiled: string,
	scoped = false,
): Validation {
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

	const refused = scoped ? forbiddenFunction(roDb, program) : undefined;
	if (refused) {
		return { ok: false, message: `permission denied: ${refused}() is not available` };
	}

	const cursors = new Map<number, RootPageObject>();
	for (const op of program) {
		if (op.opcode !== "OpenRead" && op.opcode !== "ReopenIdx") continue;
		// p3 is the database index: 0 = main. Only `main` holds synced tables.
		if (Number(op.p3) !== 0) continue;
		const object = rootPages.get(Number(op.p2));
		if (!object) continue;
		if (
			FORBIDDEN_TABLES.has(object.table) ||
			(scoped && SCOPED_FORBIDDEN_TABLES.has(object.table))
		) {
			return { ok: false, message: `permission denied: table ${object.table} is not readable` };
		}
		// A scoped caller reaches conversation rows only through the TEMP views,
		// which read the per-statement attachment (p3 != 0), never `main`.
		if (scoped && CONVERSATION_TABLES.has(object.table)) {
			return {
				ok: false,
				message: `permission denied: main.${object.table} is not readable; ${object.table} is limited to ${object.table === "files" ? "your own files and the shared workspace" : "your own conversations"}, so name it without a schema prefix`,
			};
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
	/** Present for a user-scoped caller (#843); absent means operator-authorized. */
	scope?: ConversationScope;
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
 * `MAX_ROWS` rows without rewriting the SQL. With a `scope`, conversation
 * tables read only the caller's rows (#843); that needs a file-backed handle.
 * Statement errors come back as `Error: ...` text. Throws only when a scope
 * cannot be torn down, so the caller must discard the handle.
 */
export function runReadOnlyQuery(
	roDb: Database,
	sql: string,
	scope?: ConversationScope,
): QueryOutcome {
	if (!scope) return executeReadOnly(roDb, sql, false);
	const filename = roDb.filename;
	if (!filename || filename === ":memory:") {
		return {
			content: "Error: a query limited to your own conversations needs a file-backed database",
		};
	}
	const schema = `conversation_scope_${crypto.randomUUID().replaceAll("-", "")}`;
	try {
		installConversationScope(roDb, filename, scope, schema, sql);
		return executeReadOnly(roDb, sql, true);
	} catch (error) {
		return { content: `Error: Query error: ${errorText(error)}` };
	} finally {
		removeConversationScope(roDb, schema);
	}
}

function executeReadOnly(roDb: Database, sql: string, scoped: boolean): QueryOutcome {
	let stmt: Statement | undefined;
	try {
		stmt = roDb.prepare(sql);
		const statementCheck = validateStatement(stmt, sql);
		if (!statementCheck.ok) return { content: `Error: ${statementCheck.message}` };
		const secretCheck = validateSecretReads(roDb, sql, stmt.toString(), scoped);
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
