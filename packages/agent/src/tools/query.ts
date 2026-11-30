import { Database, type Statement } from "bun:sqlite";
import { formatError } from "@bound/shared";
import { z } from "zod";
import type { RegisteredTool, ToolContext } from "../types.js";
import { defineToolSchema } from "./tool-schema";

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
const JOURNAL_MODE_INSPECTION =
	/^PRAGMA\s+(?:[A-Za-z_]\w*\s*\.\s*)?journal_mode(?:\s+|--[^\n]*|\/\*[\s\S]*?\*\/|;)*$/i;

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
	if (!stmt.readonly && !JOURNAL_MODE_INSPECTION.test(compiled)) {
		return { ok: false, message: "statement is not read-only" };
	}
	return { ok: true };
}

/**
 * Open a short-lived read-only handle onto the same database. File-backed
 * databases open with SQLITE_OPEN_READONLY (sees committed WAL state); an
 * in-memory database is snapshotted via SQLITE_DESERIALIZE_READONLY.
 */
function openReadOnly(db: Database): Database {
	const filename = db.filename;
	const roDb =
		filename && filename !== ":memory:"
			? new Database(filename, { readonly: true })
			: Database.deserialize(db.serialize(), { readonly: true });
	roDb.exec("PRAGMA query_only = ON; PRAGMA trusted_schema = OFF;");
	roDb.exec("PRAGMA busy_timeout = 5000;");
	return roDb;
}

function formatTsv(results: Array<Record<string, unknown>>): string {
	const lines: string[] = [];
	if (results.length > 0) {
		const columns = Object.keys(results[0]);
		lines.push(columns.join("\t"));
		for (const row of results) {
			const values = columns.map((col) => {
				const val = row[col];
				return val === null || val === undefined ? "" : String(val);
			});
			lines.push(values.join("\t"));
		}
	}

	let output = lines.join("\n") + (lines.length > 0 ? "\n" : "");
	if (output.length > MAX_OUTPUT_BYTES) {
		output = output.slice(0, MAX_OUTPUT_BYTES);
		output += "\n[output truncated at 1MB]\n";
	}
	return output;
}

const querySchema = z.object({
	sql: z
		.string()
		.describe(
			"A single read-only SQL statement: SELECT, WITH ... SELECT (including WITH RECURSIVE), EXPLAIN, VALUES, or a read-only PRAGMA",
		),
});

export function createQueryTool(ctx: ToolContext): RegisteredTool {
	const toolSchema = defineToolSchema(
		"query",
		"Execute one read-only SQL query (SELECT, WITH ... SELECT, EXPLAIN, VALUES) or read-only PRAGMA against the database on a read-only connection; returns TSV capped at 1000 rows",
		querySchema,
	);

	return {
		kind: "builtin",
		toolDefinition: toolSchema.definition,
		// Read-only: runs on a SQLITE_OPEN_READONLY / query_only connection.
		idempotent: true,
		readOnly: true,
		execute: async (raw: Record<string, unknown>) => {
			const parsed = toolSchema.safeParse(raw);
			if (!parsed.ok) return parsed.error;

			const sql = stripLeadingTrivia(parsed.value.sql.trim());
			if (sql === "") return "Error: no SQL query provided";

			const pragmaCheck = validatePragmaSyntax(sql);
			if (!pragmaCheck.ok) return `Error: ${pragmaCheck.message}`;

			let roDb: Database | undefined;
			let stmt: Statement | undefined;
			try {
				roDb = openReadOnly(ctx.db);
				stmt = roDb.prepare(sql);
				const statementCheck = validateStatement(stmt, sql);
				if (!statementCheck.ok) return `Error: ${statementCheck.message}`;

				const results: Array<Record<string, unknown>> = [];
				for (const row of stmt.iterate() as Iterable<Record<string, unknown>>) {
					results.push(row);
					if (results.length >= MAX_ROWS) break;
				}
				return formatTsv(results);
			} catch (error) {
				return `Error: Query error: ${formatError(error)}`;
			} finally {
				stmt?.finalize();
				roDb?.close();
			}
		},
	};
}
