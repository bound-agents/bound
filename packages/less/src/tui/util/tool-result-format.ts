/**
 * Structured result and parameter formatters for the committed transcript
 * (#624): `query` TSV tables, the built-in `memory` / `task` / `advisory`
 * tools, and multi-argument tool parameters. Pure string functions so the
 * MessageBlock renderers stay thin and every formatter is unit-testable.
 */
import { stripTerminalControlSequences } from "./terminal-control";
import { expandTabs } from "./wrap";

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** Visible width in terminal cells (wide CJK/emoji count as two). */
function cells(text: string): number {
	return Bun.stringWidth(text);
}

/** Cut `text` to at most `width` cells, marking a cut with `…`. */
export function clipCells(text: string, width: number): string {
	if (width <= 0) return "";
	if (cells(text) <= width) return text;
	let out = "";
	let used = 0;
	for (const { segment } of graphemes.segment(text)) {
		const w = cells(segment);
		if (used + w > width - 1) break;
		out += segment;
		used += w;
	}
	return `${out}…`;
}

/** Pad `text` with spaces to exactly `width` cells (never truncates). */
function padCells(text: string, width: number): string {
	return text + " ".repeat(Math.max(0, width - cells(text)));
}

// ── query TSV tables ───────────────────────────────────────────────────────

export interface QueryTable {
	columns: string[];
	rows: string[][];
}

/** Parse the read-only `query` tool's tab-separated output; null for any other shape. */
export function parseQueryTable(lines: readonly string[]): QueryTable | null {
	const header = lines[0];
	if (header === undefined || header.trim() === "" || !header.includes("\t")) {
		// A single-column result has no tab; accept it only when rows follow.
		if (header === undefined || header.trim() === "" || lines.length < 2) return null;
	}
	const columns = header.split("\t").map((c) => stripTerminalControlSequences(c));
	const rows = lines
		.slice(1)
		.filter((line) => line.length > 0)
		.map((line) => line.split("\t").map((c) => stripTerminalControlSequences(c)));
	return { columns, rows };
}

export interface FormattedQueryTable {
	/** Column-header row, padded to the shared column widths. */
	header: string;
	/** Data rows, padded and clipped to the width budget. */
	rows: string[];
	/** Data rows beyond `maxRows` that were not formatted. */
	hidden: number;
	/** Columns dropped because the width budget could not fit them. */
	hiddenColumns: number;
}

/** Widest a single column may grow before it is clipped with `…`. */
const QUERY_COLUMN_MAX_CELLS = 40;
const QUERY_COLUMN_GAP = "  ";

/**
 * Align a query table into fixed-width columns within `width` cells. Columns
 * size to their widest shown cell (capped at {@link QUERY_COLUMN_MAX_CELLS});
 * columns that do not fit the budget at all are dropped from the right and
 * counted, and every row is clipped so it never soft-wraps.
 */
export function formatQueryTable(
	table: QueryTable,
	width: number,
	maxRows: number,
): FormattedQueryTable {
	const shown = table.rows.slice(0, Math.max(0, maxRows));
	const flat = (value: string | undefined) => expandTabs((value ?? "").replace(/\s+/g, " "));
	const widths = table.columns.map((column, ci) =>
		Math.min(
			QUERY_COLUMN_MAX_CELLS,
			Math.max(cells(flat(column)), ...shown.map((row) => cells(flat(row[ci])))),
		),
	);
	let used = 0;
	let fit = 0;
	for (const w of widths) {
		const need = (fit === 0 ? 0 : QUERY_COLUMN_GAP.length) + Math.max(1, w);
		if (fit > 0 && used + need > width) break;
		used += need;
		fit++;
	}
	const line = (values: readonly (string | undefined)[]) =>
		clipCells(
			widths
				.slice(0, fit)
				.map((w, ci) => padCells(clipCells(flat(values[ci]), w), w))
				.join(QUERY_COLUMN_GAP)
				.replace(/\s+$/, ""),
			Math.max(1, width),
		);
	return {
		header: line(table.columns),
		rows: shown.map(line),
		hidden: table.rows.length - shown.length,
		hiddenColumns: table.columns.length - fit,
	};
}

// ── memory / task / advisory ────────────────────────────────────────────────

interface StructuredResultItem {
	/** Primary label: memory key, advisory title, task id. */
	primary: string;
	/** Secondary text (value excerpt, advisory detail), rendered muted. */
	detail?: string;
	/** Short trailing metadata (`source · mod date`, status), rendered muted. */
	meta?: string;
	/** Nesting depth for graph traversals. */
	depth?: number;
}

export interface StructuredResult {
	/** One-line summary carried on the header after the tool name. */
	summary: string;
	items: StructuredResultItem[];
}

/** Tools with a structured result formatter. */
export function isStructuredResultTool(toolName: string | null | undefined): boolean {
	return toolName === "memory" || toolName === "task" || toolName === "advisory";
}

function parseMemoryResult(text: string): StructuredResult | null {
	const lines = text.split("\n");
	const head = lines[0] ?? "";
	const found = head.match(/^Found (\d+) memor(?:y|ies):$/);
	if (found) {
		const items = lines.slice(1).flatMap((line): StructuredResultItem[] => {
			const m = line.match(/^- (.+?): ([\s\S]*?)(?: \[([^\]]*)\])?$/);
			return m ? [{ primary: m[1], detail: m[2], meta: m[3]?.replace(", ", " · ") }] : [];
		});
		return {
			summary: `${found[1]} ${found[1] === "1" ? "memory" : "memories"}`,
			items,
		};
	}
	const traversal = head.match(/^Graph traversal from (.+?) \(depth=(\d+), (\d+) entries\):$/);
	if (traversal) {
		const items = lines.slice(1).flatMap((line): StructuredResultItem[] => {
			const m = line.match(/^( *)(.+?): ([\s\S]*?) \[depth (\d+), ([^\]]*)\]$/);
			return m
				? [
						{
							primary: m[2],
							detail: m[3],
							meta: m[5].replace(/, /g, " · "),
							depth: Number(m[4]),
						},
					]
				: [];
		});
		return { summary: `${traversal[3]} entries from ${traversal[1]}`, items };
	}
	const neighbors = head.match(/^Neighbors of (.+?) \((\d+) connections\):$/);
	if (neighbors) {
		const items = lines.slice(1).flatMap((line): StructuredResultItem[] => {
			const m = line.match(/^\s*(-->|<--) (.+?): ([\s\S]*?) \[([^\]]*)\]$/);
			return m
				? [{ primary: `${m[1] === "-->" ? "→" : "←"} ${m[2]}`, detail: m[3], meta: m[4] }]
				: [];
		});
		return { summary: `${neighbors[2]} connections of ${neighbors[1]}`, items };
	}
	const single = head.match(
		/^(Memory saved|Memory deleted|Edge created|No memories matched|No memories found with prefix|No connected entries found from|No neighbors found for|Deleted \d+ memories with prefix|Removed \d+ edge\(s\) between): ?(.*)$/,
	);
	if (single && lines.length === 1) {
		return { summary: single[1].toLowerCase(), items: [{ primary: single[2] }] };
	}
	return null;
}

function parseAdvisoryResult(text: string): StructuredResult | null {
	const trimmed = text.trim();
	if (trimmed === "No advisories found.") return { summary: "no advisories", items: [] };
	const action = trimmed.match(
		/^Advisory (created: (\S+)|(\S+) (approved|applied|dismissed|deferred)\.)$/,
	);
	if (action) {
		return action[2]
			? { summary: "created", items: [{ primary: action[2] }] }
			: { summary: action[4], items: [{ primary: action[3] }] };
	}
	const blocks = trimmed.split(/\n\n+/);
	const items: StructuredResultItem[] = [];
	for (const block of blocks) {
		const m = block.match(/^\[([^\]]+)\] (.+) \(([0-9a-f]{8})\)(?:\n {2}([\s\S]*))?$/);
		if (!m) return null;
		items.push({ primary: m[2], meta: `${m[1]} · ${m[3]}`, detail: m[4]?.replace(/\s+/g, " ") });
	}
	return items.length > 0
		? { summary: `${items.length} ${items.length === 1 ? "advisory" : "advisories"}`, items }
		: null;
}

function parseTaskResult(text: string): StructuredResult | null {
	const trimmed = text.trim();
	const updated = trimmed.match(/^Updated task (\S+) \((.*)\)$/);
	if (updated) return { summary: "updated", items: [{ primary: updated[1], meta: updated[2] }] };
	// Scheduling, listing, and cancellation return JSON objects/arrays.
	if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed);
	} catch {
		return null;
	}
	const rows = Array.isArray(parsed) ? parsed : [parsed];
	const items: StructuredResultItem[] = [];
	for (const row of rows) {
		if (row === null || typeof row !== "object") return null;
		const r = row as Record<string, unknown>;
		const id = r.task_id ?? r.id;
		if (typeof id !== "string") return null;
		const status = typeof r.status === "string" ? r.status : undefined;
		const next = typeof r.next_run_at === "string" ? `next ${r.next_run_at}` : undefined;
		const meta = [status, next].filter(Boolean).join(" · ") || undefined;
		const payload =
			typeof r.payload === "string"
				? r.payload
				: typeof r.message === "string"
					? r.message
					: undefined;
		items.push({ primary: id, detail: payload?.replace(/\s+/g, " "), meta });
	}
	if (items.length === 0) return { summary: "no tasks", items };
	return {
		summary: Array.isArray(parsed)
			? `${items.length} ${items.length === 1 ? "task" : "tasks"}`
			: (items[0].meta?.split(" · ")[0] ?? "task"),
		items,
	};
}

/** Parse a `memory` / `task` / `advisory` result body; null when the text is not a recognized shape. */
export function parseStructuredToolResult(
	toolName: string | null | undefined,
	text: string,
): StructuredResult | null {
	const clean = stripTerminalControlSequences(text);
	if (clean.startsWith("Error:")) return null;
	if (toolName === "memory") return parseMemoryResult(clean);
	if (toolName === "advisory") return parseAdvisoryResult(clean);
	if (toolName === "task") return parseTaskResult(clean);
	return null;
}

// ── formatted tool parameters (#464 parity) ─────────────────────────────────

export interface ToolParamRow {
	key: string;
	value: string;
}

/** Params a multi-argument call lists before its rows collapse to `… N more`. */
const TOOL_PARAM_MAX_ROWS = 8;

function paramValueText(value: unknown): string {
	if (typeof value === "string") return value;
	if (value === null || value === undefined) return String(value);
	if (typeof value === "number" || typeof value === "boolean") return String(value);
	return JSON.stringify(value);
}

/**
 * Key/value parameter rows for a multi-argument call, or null when the call
 * is simple enough to stay on one compact `⏵ name args` row: at most one
 * argument whose value is a single short line. Values are flattened to one
 * line (newlines become ` ⏎ `) and clipped so each row is one terminal row.
 */
export function formatToolParams(
	input: Record<string, unknown>,
	width: number,
): { rows: ToolParamRow[]; keyWidth: number; hidden: number } | null {
	const entries = Object.entries(input).filter(([, v]) => v !== undefined);
	if (entries.length === 0) return null;
	if (entries.length === 1) {
		const only = paramValueText(entries[0][1]);
		if (!only.includes("\n") && cells(only) <= Math.max(20, width - 20)) return null;
	}
	const shown = entries.slice(0, TOOL_PARAM_MAX_ROWS);
	const keyWidth = Math.min(16, Math.max(...shown.map(([k]) => cells(k))));
	const valueWidth = Math.max(8, width - keyWidth - 2);
	const rows = shown.map(([key, value]) => ({
		key: padCells(clipCells(stripTerminalControlSequences(key), keyWidth), keyWidth),
		value: clipCells(
			expandTabs(stripTerminalControlSequences(paramValueText(value))).replace(/\s*\n\s*/g, " ⏎ "),
			valueWidth,
		),
	}));
	return { rows, keyWidth, hidden: entries.length - shown.length };
}
