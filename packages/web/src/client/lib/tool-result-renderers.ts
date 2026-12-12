/**
 * Structured projections for common tool calls and results (#630), so the
 * web chat view can render them as diffs, highlighted code, and tables
 * instead of raw JSON or monochrome `<pre>` blocks:
 *
 * - `boundless_edit` / `bms_edit` inputs → per-hunk replacement views with a
 *   `+N / -M` stat (hashline anchors give the replaced range, `content` the
 *   new lines);
 * - `boundless_read` / `bms_read` results → `LINE:HASH|content` bodies split
 *   into line-numbered code sections (multi-path reads keep their
 *   `=== path ===` headers);
 * - `query` results → TSV tables;
 * - `boundless_processes` list results → PID / ELAPSED / COMMAND tables.
 *
 * Every parser returns null for input it does not recognize, so callers fall
 * back to the generic renderers.
 */

import { langFromPath } from "./tool-input-format";

// ---------------------------------------------------------------------------
// edit hunks
// ---------------------------------------------------------------------------

interface EditHunk {
	/** First replaced line, from the `start` anchor. */
	startLine: number;
	/** Last replaced line, from the `end` anchor. */
	endLine: number;
	/** Lines the hunk removes (the anchored range). */
	removed: number;
	/** Lines the hunk inserts. */
	added: number;
	/** Replacement text. */
	content: string;
}

export interface EditSummary {
	path: string | null;
	lang: string | null;
	hunks: EditHunk[];
	added: number;
	removed: number;
}

const ANCHOR_RE = /^(\d+):[0-9a-z]{4}$/i;

function anchorLine(value: unknown): number | null {
	if (typeof value !== "string") return null;
	const m = ANCHOR_RE.exec(value.trim());
	return m ? Number(m[1]) : null;
}

function countLines(text: string): number {
	if (text === "") return 0;
	return text.replace(/\n$/, "").split("\n").length;
}

function isEditTool(name: string): boolean {
	return name === "edit" || name.endsWith("_edit");
}

/** Summarize an edit tool's hashline hunks; null when the input is not that shape. */
export function summarizeEditInput(name: string, input: unknown): EditSummary | null {
	if (!isEditTool(name) || !input || typeof input !== "object" || Array.isArray(input)) {
		return null;
	}
	const record = input as Record<string, unknown>;
	let edits = record.edits;
	if (typeof edits === "string") {
		try {
			edits = JSON.parse(edits);
		} catch {
			return null;
		}
	}
	if (!Array.isArray(edits) || edits.length === 0) return null;
	const hunks: EditHunk[] = [];
	for (const raw of edits) {
		if (!raw || typeof raw !== "object") return null;
		const e = raw as Record<string, unknown>;
		const start = anchorLine(e.start);
		const end = anchorLine(e.end ?? e.start);
		if (start === null || end === null || typeof e.content !== "string") return null;
		const lo = Math.min(start, end);
		const hi = Math.max(start, end);
		hunks.push({
			startLine: lo,
			endLine: hi,
			removed: hi - lo + 1,
			added: countLines(e.content),
			content: e.content,
		});
	}
	const path =
		typeof record.file_path === "string"
			? record.file_path
			: typeof record.path === "string"
				? record.path
				: null;
	return {
		path,
		lang: langFromPath(path),
		hunks,
		added: hunks.reduce((n, h) => n + h.added, 0),
		removed: hunks.reduce((n, h) => n + h.removed, 0),
	};
}

/** `+N / -M` lines for a unified diff body; null when it carries no hunks. */
export function unifiedDiffStats(text: string): { added: number; removed: number } | null {
	if (!/^@@ .* @@/m.test(text)) return null;
	let added = 0;
	let removed = 0;
	for (const line of text.split("\n")) {
		if (line.startsWith("+++") || line.startsWith("---")) continue;
		if (line.startsWith("+")) added++;
		else if (line.startsWith("-")) removed++;
	}
	return { added, removed };
}

// ---------------------------------------------------------------------------
// read bodies
// ---------------------------------------------------------------------------

export interface ReadSection {
	path: string | null;
	lang: string | null;
	/** Line number of the first line; later lines count up contiguously. */
	startLine: number;
	lines: string[];
	/** Non-hashline text in the section (truncation notes, errors). */
	notes: string[];
}

const HASHLINE_RE = /^(\d+):([0-9a-z]{4})\|(.*)$/i;
const SECTION_RE = /^=== (.+) ===$/;

export function isReadTool(name: string): boolean {
	return name === "read" || name.endsWith("_read");
}

/**
 * Split a read result into line-numbered sections. Returns null unless at
 * least one hashline row exists, or when a section's numbering jumps (the
 * gutter is a contiguous counter).
 */
export function parseReadResult(text: string, fallbackPath: string | null): ReadSection[] | null {
	const sections: ReadSection[] = [];
	let current: ReadSection | null = null;
	let expected = 0;
	let sawLine = false;
	const open = (path: string | null): ReadSection => {
		const section: ReadSection = {
			path,
			lang: langFromPath(path),
			startLine: 0,
			lines: [],
			notes: [],
		};
		sections.push(section);
		return section;
	};
	for (const line of text.split("\n")) {
		const header = SECTION_RE.exec(line);
		if (header) {
			current = open(header[1]);
			continue;
		}
		const m = HASHLINE_RE.exec(line);
		if (m) {
			current ??= open(fallbackPath);
			const n = Number(m[1]);
			if (current.lines.length === 0) current.startLine = n;
			else if (n !== expected) return null;
			current.lines.push(m[3]);
			expected = n + 1;
			sawLine = true;
			continue;
		}
		if (line.trim() === "") continue;
		current ??= open(fallbackPath);
		current.notes.push(line);
	}
	return sawLine ? sections : null;
}

// ---------------------------------------------------------------------------
// tables
// ---------------------------------------------------------------------------

export interface ResultTable {
	columns: string[];
	rows: string[][];
	/** Trailing non-row text (e.g. `[output truncated at 1MB]`). */
	note: string | null;
	/** Right-align these column indexes (numeric columns). */
	numeric: number[];
}

function numericColumns(columns: string[], rows: string[][]): number[] {
	const out: number[] = [];
	for (let c = 0; c < columns.length; c++) {
		const values = rows.map((r) => r[c] ?? "").filter((v) => v !== "");
		if (values.length > 0 && values.every((v) => /^-?\d+(\.\d+)?$/.test(v))) out.push(c);
	}
	return out;
}

/** Parse `query` TSV output (header row + rows); null for errors and non-TSV text. */
export function parseTsvTable(text: string): ResultTable | null {
	const lines = text.replace(/\n+$/, "").split("\n");
	let note: string | null = null;
	const last = lines.at(-1) ?? "";
	if (/^\[output truncated/.test(last)) {
		note = last;
		lines.pop();
		while (lines.at(-1) === "") lines.pop();
	}
	if (lines.length < 2 || !lines[0].includes("\t")) return null;
	const columns = lines[0].split("\t");
	const rows = lines.slice(1).map((l) => l.split("\t"));
	if (rows.some((r) => r.length !== columns.length)) return null;
	return { columns, rows, note, numeric: numericColumns(columns, rows) };
}

/** Parse a `boundless_processes` list JSON body (#571); null for kill results and errors. */
export function parseProcessTable(text: string): ResultTable | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text.trim());
	} catch {
		return null;
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
	const body = parsed as { total?: unknown; truncated?: unknown; processes?: unknown };
	if (!Array.isArray(body.processes)) return null;
	const rows: string[][] = [];
	let owned = 0;
	for (const raw of body.processes) {
		if (!raw || typeof raw !== "object") return null;
		const p = raw as Record<string, unknown>;
		if (typeof p.pid !== "number") return null;
		const descendant = p.is_session_descendant === true;
		if (descendant) owned++;
		const command = typeof p.args === "string" && p.args ? p.args : String(p.command ?? "");
		rows.push([
			String(p.pid),
			typeof p.elapsed === "string" ? p.elapsed : "",
			`${descendant ? "◆ " : ""}${command.replace(/\s+/g, " ").trim()}`,
		]);
	}
	const total = typeof body.total === "number" ? body.total : rows.length;
	const parts = [`${total} ${total === 1 ? "process" : "processes"}`];
	if (owned > 0) parts.push(`${owned} session-owned`);
	if (body.truncated === true) parts.push(`showing ${rows.length}`);
	return { columns: ["PID", "ELAPSED", "COMMAND"], rows, note: parts.join(" · "), numeric: [0] };
}

/** Pick the table projection for a tool's text result, if any. */
export function tableForToolResult(name: string, text: string): ResultTable | null {
	if (name === "query") return parseTsvTable(text);
	if (name === "boundless_processes" || name.endsWith("_processes")) return parseProcessTable(text);
	return null;
}
