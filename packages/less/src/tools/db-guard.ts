import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import type { ShellComplexityDialect } from "@bound/shared";
import { createTreeSitterParser } from "@bound/shared";
import { formatToolGuard } from "@bound/shared/tool-guard";

/**
 * Guard against direct access to the bound system database from boundless
 * file and shell tools (#207, fail-closed per #580).
 *
 * Direct writes to the SQLite file bypass the change-log outbox, soft-deletion
 * semantics, and trigger maintenance (FTS shadow tables), so they can corrupt
 * sync state in ways that only surface later on another host. Reads are
 * merely a worse tool for the job — the `query` tool answers the same
 * questions against the live connection without racing the WAL.
 *
 * Detection is heuristic: the daemon's real dbPath is not threaded into the
 * session, so we match the conventional shapes instead:
 *
 *   - `bound.db` (plus `-wal` / `-shm` / `-journal` siblings) anywhere
 *   - any `.db` / `.sqlite` / `.sqlite3` file (plus WAL/SHM siblings) that
 *     sits under a directory named `data` — the layout `bound init` produces
 *
 * Both the lexical path and its symlink-resolved target are classified. The
 * guard fails CLOSED: a path whose resolution errors for any reason other than
 * "does not exist" counts as protected, and a shell command that names a
 * database shape but cannot be parsed is inspected token-by-token with no
 * exemptions. Only a positive "not a protected database" clears a call.
 *
 * A `.db` file elsewhere (a fixture in a repo, a game asset) stays untouched.
 * Every verdict reports through the shared tool-guard format (#581).
 */

/** `bound.db`, `bound.db-wal`, `bound.db-shm`, `bound.db-journal` — any casing. */
const BOUND_DB_RE = /^bound\.db(?:-wal|-shm|-journal)?$/i;

/** Generic SQLite shapes: x.db / x.sqlite / x.sqlite3 (+ -wal/-shm/-journal). */
const SQLITE_FILE_RE = /\.(?:db|sqlite3?)(?:-wal|-shm|-journal)?$/i;

/** SQLite command-line clients. */
const SQLITE_CLI_NAMES: ReadonlySet<string> = new Set([
	"sqlite",
	"sqlite3",
	"sqlite3.exe",
	"sqlite.exe",
	"litecli",
	"sqlite-utils",
]);

const DB_GUARD_RATIONALE =
	"Direct SQLite access bypasses the change-log outbox, soft-deletion semantics, and FTS triggers, and can silently corrupt sync state.";

const DB_GUARD_REMEDY =
	"Reads belong in the `query` tool; writes go through bound's helper functions (insertRow/updateRow/softDelete) or a script that reuses them.";

function lastSegment(path: string): string {
	const parts = path.split(/[\\/]/);
	return parts[parts.length - 1] ?? "";
}

function parentSegment(path: string): string {
	const parts = path.split(/[\\/]/).filter((p) => p !== "");
	return parts.length >= 2 ? (parts[parts.length - 2] ?? "") : "";
}

/** Lexical classification of an already-resolved path. */
function classifyResolved(resolved: string): boolean {
	const name = basename(resolved);
	if (BOUND_DB_RE.test(name) || BOUND_DB_RE.test(lastSegment(resolved))) return true;
	if (SQLITE_FILE_RE.test(name) || SQLITE_FILE_RE.test(lastSegment(resolved))) {
		// Split on both separators: a Windows-style token (`data\\agent.db`)
		// inspected on a POSIX host is one path component to node:path.
		return parentSegment(resolved).toLowerCase() === "data";
	}
	return false;
}

const INSPECTION_FAILED = Symbol("inspection-failed");

function isMissing(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException | undefined)?.code;
	return code === "ENOENT" || code === "ENOTDIR";
}

/**
 * Symlink-resolved target of `resolved`: the realpath when it exists, the
 * parent's realpath plus the basename when only the leaf is missing, null when
 * neither exists, INSPECTION_FAILED on any other resolution error.
 */
function realTarget(resolved: string): string | null | typeof INSPECTION_FAILED {
	try {
		return realpathSync.native(resolved);
	} catch (error) {
		if (!isMissing(error)) return INSPECTION_FAILED;
	}
	try {
		return resolve(realpathSync.native(dirname(resolved)), basename(resolved));
	} catch (error) {
		return isMissing(error) ? null : INSPECTION_FAILED;
	}
}

function expandHome(filePath: string): string {
	if (filePath === "~") return homedir();
	if (filePath.startsWith("~/") || filePath.startsWith("~\\")) {
		return resolve(homedir(), filePath.slice(2));
	}
	return filePath;
}

/**
 * True when the path looks like the bound system database (see module doc),
 * lexically or through a symlink. Fails closed: a path that cannot be
 * inspected (resolution errors other than "missing") counts as protected.
 */
export function isBoundDbPath(filePath: string, cwd: string): boolean {
	let resolved: string;
	try {
		resolved = resolve(cwd, expandHome(filePath));
	} catch {
		return true;
	}
	if (classifyResolved(resolved)) return true;
	const real = realTarget(resolved);
	if (real === INSPECTION_FAILED) return true;
	return real !== null && real !== resolved && classifyResolved(real);
}

/**
 * Write/edit/copy-target guard: returns the blocked guard verdict when the
 * target is (or cannot be cleared as not being) the system DB, null otherwise.
 * Callers return this as an isError result.
 */
export function checkDbWrite(toolName: string, filePath: string, cwd: string): string | null {
	if (!isBoundDbPath(filePath, cwd)) return null;
	return formatToolGuard({
		guard: "db-guard",
		action: "blocked",
		summary: `${toolName} refused to write to ${filePath}: it looks like the bound system database.`,
		detail: [DB_GUARD_RATIONALE, DB_GUARD_REMEDY],
	});
}

/**
 * Read/copy-source guard: returns an advisory verdict when the target is the
 * system DB, null otherwise. Callers append this to a successful result —
 * reading is not blocked, just redirected toward the better tool.
 */
export function checkDbRead(filePath: string, cwd: string): string | null {
	if (!isBoundDbPath(filePath, cwd)) return null;
	return formatToolGuard({
		guard: "db-guard",
		action: "advisory",
		summary: `${filePath} looks like the bound system database. Prefer the \`query\` tool — it reads the live connection instead of racing the WAL, and returns structured rows.`,
	});
}

// ---------------------------------------------------------------------------
// Shell command inspection
// ---------------------------------------------------------------------------

/** Cheap pre-filter: a command that matches none of these never touches a DB shape. */
const RAW_SQLITE_CLI_RE =
	/(?:^|[\s;|&()`=\\/])(?:sqlite3?|litecli|sqlite-utils)(?:\.exe)?(?=$|[\s;|&()`])/i;
const RAW_DB_FILE_RE = /(?:bound\.db|\.(?:db|sqlite3?))(?:-wal|-shm|-journal)?(?![\w.-])/i;
const RECOVERY_RESET_COMMAND_RE = /(?:^|[\s;|&()<>=])sync-recovery-reset(?=$|[\s;|&()<>=])/i;
const GUEST_LAYER_REMOVE_COMMAND_RE = /(?:^|[\s;|&()<>=])guest-layer\s+remove(?=$|[\s;|&()<>=])/i;

/**
 * Quotes and escapes removed, so `bound."db"` and `b\ound.db` still match.
 * Backslashes are bash escapes but Windows path separators, so non-bash
 * dialects keep them.
 */
function unquote(text: string, stripBackslashes = true): string {
	return text.replace(stripBackslashes ? /['"\\`]/g : /['"`]/g, "");
}

/** Pattern-search commands whose arguments are search text, not file targets. */
const SEARCH_COMMANDS: ReadonlySet<string> = new Set(["grep", "egrep", "fgrep", "rg", "ag", "ack"]);
const GIT_SEARCH_SUBCOMMANDS: ReadonlySet<string> = new Set(["grep", "log"]);

type CommandHit = { kind: "cli"; name: string } | { kind: "path"; path: string };

/**
 * Delimiters that separate paths inside one shell word: whitespace, shell
 * operators, quotes, commas. A quoted inline script argument
 * (`python3 -c "sqlite3.connect('data/bound.db')"`) reaches {@link tokenHit}
 * as one word, so it is split the same way {@link lexicalHits} splits a whole
 * command line.
 */
const WORD_DELIMITER_RE = /[\s;|&<>()$,'"`{}[\]]+/;

function tokenHit(token: string, cwd: string, stripBackslashes = true): CommandHit | null {
	const word = unquote(token, stripBackslashes).trim();
	if (word === "") return null;
	// CLI names match only a whole word: `import sqlite3` inside a script is not
	// a CLI invocation, while `/usr/bin/sqlite3` is.
	if (SQLITE_CLI_NAMES.has(lastSegment(word).toLowerCase())) return { kind: "cli", name: word };
	for (const part of word.split(WORD_DELIMITER_RE)) {
		// `--db=data/x.db`, `file:bound.db?mode=ro` → check every `=`/`:`/`?`-delimited piece.
		for (const piece of part.split(/[=?]|(?<=^file):/i)) {
			if (piece === "" || !RAW_DB_FILE_RE.test(piece)) continue;
			if (isBoundDbPath(piece, cwd)) return { kind: "path", path: piece };
		}
	}
	return null;
}

/** Fallback inspection: every whitespace/operator-delimited token, no exemptions. */
function lexicalHits(command: string, cwd: string, stripBackslashes: boolean): CommandHit | null {
	for (const token of unquote(command, stripBackslashes).split(/[\s;|&<>()$]+/)) {
		const hit = tokenHit(token, cwd, stripBackslashes);
		if (hit) return hit;
	}
	return null;
}

type BashParser = ReturnType<typeof createTreeSitterParser>;
type SyntaxNode = ReturnType<BashParser["parse"]>["rootNode"];

let bashParser: BashParser | undefined;

const ARGUMENT_NODE_TYPES: ReadonlySet<string> = new Set([
	"word",
	"string",
	"raw_string",
	"concatenation",
	"ansi_c_string",
	"simple_expansion",
	"expansion",
	"number",
]);

function isSearchInvocation(name: string, args: readonly SyntaxNode[]): boolean {
	const base = lastSegment(unquote(name)).toLowerCase();
	if (SEARCH_COMMANDS.has(base)) return true;
	if (base !== "git") return false;
	const sub = args.find((a) => !unquote(a.text).startsWith("-"));
	return sub ? GIT_SEARCH_SUBCOMMANDS.has(unquote(sub.text)) : false;
}

// A workflow nudge, not an authorization boundary. Inspect each invocation so
// search patterns, commit messages and plain output do not look like execution.
function invokesGuestLayerRemove(command: string, stripBackslashes: boolean): boolean {
	const matches = (text: string) =>
		/(?:^|[\s/\\])boundctl(?:\.exe)?\s+/i.test(text) && GUEST_LAYER_REMOVE_COMMAND_RE.test(text);
	if (!matches(unquote(command, stripBackslashes))) return false;
	try {
		bashParser ??= createTreeSitterParser("bash");
		const root = bashParser.parse(command).rootNode;
		if (!root.hasError) {
			const pending = [root];
			while (pending.length > 0) {
				const node = pending.pop()!;
				if (node.type === "command") {
					const name = node.childForFieldName("name");
					const args = node.namedChildren.filter(
						(child) => child.id !== name?.id && ARGUMENT_NODE_TYPES.has(child.type),
					);
					const base = lastSegment(unquote(name?.text ?? "", stripBackslashes)).toLowerCase();
					const sub = args.find((arg) => !unquote(arg.text).startsWith("-"));
					const textOnly =
						name &&
						(isSearchInvocation(name.text, args) ||
							base === "echo" ||
							base === "printf" ||
							(base === "git" && unquote(sub?.text ?? "") === "commit"));
					if (!textOnly && matches(unquote(node.text, stripBackslashes))) return true;
				}
				// Still inspect substitutions inside exempt commands.
				pending.push(...node.namedChildren);
			}
			return false;
		}
	} catch {
		// Retain a conservative lexical nudge for unsupported shell syntax.
	}
	return command.split(/[;|&\n]+/).some((part) => matches(unquote(part, stripBackslashes)));
}

/**
 * Structured bash inspection. Returns undefined when the command cannot be
 * parsed cleanly — the caller then falls back to {@link lexicalHits}.
 */
function bashHits(command: string, cwd: string): CommandHit | null | undefined {
	let root: SyntaxNode;
	try {
		bashParser ??= createTreeSitterParser("bash");
		root = bashParser.parse(command).rootNode;
	} catch {
		return undefined;
	}
	if (root.hasError) return undefined;
	try {
		const pending: SyntaxNode[] = [root];
		while (pending.length > 0) {
			const node = pending.pop();
			if (!node) break;
			if (node.type === "command") {
				const nameNode = node.childForFieldName("name");
				const args = node.namedChildren.filter(
					(c) => c.id !== nameNode?.id && ARGUMENT_NODE_TYPES.has(c.type),
				);
				if (nameNode) {
					const hit = tokenHit(nameNode.text, cwd);
					if (hit) return hit;
				}
				if (!nameNode || !isSearchInvocation(nameNode.text, args)) {
					for (const arg of args) {
						const hit = tokenHit(arg.text, cwd);
						if (hit) return hit;
					}
				}
			} else if (node.type === "file_redirect") {
				const destination = node.childForFieldName("destination");
				if (destination) {
					const hit = tokenHit(destination.text, cwd);
					if (hit) return hit;
				}
			} else if (node.type === "variable_assignment") {
				const value = node.childForFieldName("value");
				if (value) {
					const hit = tokenHit(value.text, cwd);
					if (hit) return hit;
				}
			}
			for (const child of node.namedChildren) pending.push(child);
		}
	} catch {
		return undefined;
	}
	return null;
}

export interface DbCommandCheckOptions {
	/** Tool name for the verdict text. */
	toolName?: string;
	/** Directory relative paths in the command resolve against. */
	cwd?: string;
	/** Parser dialect; anything but `bash` is inspected lexically. */
	dialect?: ShellComplexityDialect | null;
}

/**
 * Shell command guard: returns a blocked guard verdict when the command
 * invokes a SQLite CLI or targets a protected database path, null when it is
 * positively cleared. Fail-closed: a command that names a database shape but
 * cannot be parsed is inspected token-by-token with no search-command
 * exemptions, and any hit blocks it.
 */
export function checkDbCommand(
	command: string,
	options: DbCommandCheckOptions = {},
): string | null {
	const { toolName = "boundless_shell", cwd = process.cwd(), dialect = "bash" } = options;
	const bash = dialect === "bash";
	const normalized = unquote(command, bash);
	// Unlike a raw SQLite command, this operator route can write to bound.db
	// without naming the file. Keep it out of the shell tool on every platform.
	if (RECOVERY_RESET_COMMAND_RE.test(normalized)) {
		return formatToolGuard({
			guard: "db-guard",
			action: "blocked",
			summary: `${toolName} refused the sync recovery reset: run from an operator shell.`,
		});
	}
	if (invokesGuestLayerRemove(command, bash)) {
		return formatToolGuard({
			guard: "db-guard",
			action: "blocked",
			summary: `${toolName} refused guest-layer removal: run from an operator shell.`,
		});
	}
	if (!RAW_SQLITE_CLI_RE.test(normalized) && !RAW_DB_FILE_RE.test(normalized)) return null;

	let hit: CommandHit | null;
	let lexical = false;
	if (bash) {
		const structured = bashHits(command, cwd);
		if (structured === undefined) {
			lexical = true;
			hit = lexicalHits(command, cwd, true);
		} else {
			hit = structured;
		}
	} else {
		lexical = true;
		hit = lexicalHits(command, cwd, false);
	}
	if (!hit) return null;

	const what =
		hit.kind === "cli"
			? `it invokes the SQLite CLI (\`${hit.name}\`)`
			: `it targets ${hit.path}, which looks like the bound system database`;
	const detail = [DB_GUARD_RATIONALE, DB_GUARD_REMEDY];
	if (lexical) {
		detail.push(
			"The command could not be parsed structurally, so every token was checked; search for the file name with boundless_search instead of shell grep.",
		);
	}
	return formatToolGuard({
		guard: "db-guard",
		action: "blocked",
		summary: `${toolName} refused to run this command: ${what}.`,
		detail,
	});
}

// ---------------------------------------------------------------------------
// Shell file-substitute nudge
// ---------------------------------------------------------------------------

/**
 * Shell file-substitute patterns: commands that slice or patch files through
 * the shell when the file tools would do it without regenerating file text.
 * Each pattern names a clear read/edit idiom; plain commands (echo, ls, git,
 * bun test, `cat /tmp/x`, `cmd > /tmp/x.log`) never match.
 */
const SHELL_FILE_SUBSTITUTE_PATTERNS: readonly RegExp[] = [
	/\bsed\s+-n\b/,
	/\bsed\s+-i\b/,
	/\bperl\s+(?:-[^\s]+\s+)*(?:-\w*i\b|-0777\w*\b)/,
	/\bpython3?\s+(?:-\s*<<|-c\b)[\s\S]*(?:(?<!\bsys\.std(?:out|err))\.write\(|write_text\()/,
	// `>>?(?!>)` keeps the redirect token atomic: a plain `>{1,2}` can give
	// back its second `>` and slip the target past the temp-dir lookahead.
	/(?:^|[;&|]\s*)cat\s*>>?(?!>)\s*(?!\/tmp\/|\/private\/tmp\/|\/var\/folders\/|\/dev\/|\$TMPDIR\b|\$\{TMPDIR\}|\s)[^\s;|]+/m,
];

/** Advisory prepended to shell output when {@link checkShellFileSubstitute} fires. */
export const SHELL_FILE_SUBSTITUTE_HINT = formatToolGuard({
	guard: "shell-file-substitute",
	action: "advisory",
	summary:
		"Prefer boundless_read (supports paths[] + cwd), boundless_search (supports paths[] + cwd), boundless_edit, and boundless_write over shell sed/cat/python file slicing or patching — they keep LINE:HASH anchors in context without regenerating full file text.",
});

/**
 * Shell file-substitute nudge: returns a one-line advisory when the command
 * slices or patches files through sed/perl/python/cat, null otherwise.
 * Advisory only — the command still runs.
 */
export function checkShellFileSubstitute(command: string): string | null {
	return SHELL_FILE_SUBSTITUTE_PATTERNS.some((re) => re.test(command))
		? SHELL_FILE_SUBSTITUTE_HINT
		: null;
}
