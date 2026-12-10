/**
 * Pretty-printing for `boundless_processes` list results (#571). The tool
 * returns a JSON body for the agent; the TUI renders it as an aligned table.
 */

export interface ProcessListRow {
	pid: number;
	elapsed: string;
	command: string;
	args: string;
	descendant: boolean;
}

export interface ProcessList {
	total: number;
	truncated: boolean;
	rows: ProcessListRow[];
}

/** Parse a `boundless_processes` list body; null for anything else (kill results, errors). */
export function parseProcessList(text: string): ProcessList | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text.trim());
	} catch {
		return null;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
	const body = parsed as { total?: unknown; truncated?: unknown; processes?: unknown };
	if (!Array.isArray(body.processes)) return null;
	const rows: ProcessListRow[] = [];
	for (const raw of body.processes) {
		if (typeof raw !== "object" || raw === null) return null;
		const p = raw as Record<string, unknown>;
		if (typeof p.pid !== "number") return null;
		rows.push({
			pid: p.pid,
			elapsed: typeof p.elapsed === "string" ? p.elapsed : "",
			command: typeof p.command === "string" ? p.command : "",
			args: typeof p.args === "string" ? p.args : "",
			descendant: p.is_session_descendant === true,
		});
	}
	return {
		total: typeof body.total === "number" ? body.total : rows.length,
		truncated: body.truncated === true,
		rows,
	};
}

/** One table line split into muted chrome columns and the primary command text. */
export interface ProcessTableLine {
	pid: string;
	elapsed: string;
	command: string;
	descendant: boolean;
}

export const PROCESS_SESSION_BADGE = "◆";

/**
 * Align PID (right) and ELAPSED (right) columns and clip the command line so
 * the whole row fits `width` columns. Layout: `PID  ELAPSED  ◆ command`.
 */
export function formatProcessTable(
	list: ProcessList,
	width: number,
): { header: ProcessTableLine; lines: ProcessTableLine[] } {
	const pidWidth = Math.max(3, ...list.rows.map((r) => String(r.pid).length));
	const elapsedWidth = Math.max(7, ...list.rows.map((r) => r.elapsed.length));
	// pid + 2 spaces + elapsed + 2 spaces + badge + space.
	const commandWidth = Math.max(8, width - pidWidth - elapsedWidth - 6);
	const clip = (text: string): string =>
		text.length <= commandWidth ? text : `${text.slice(0, commandWidth - 1)}…`;
	return {
		header: {
			pid: "PID".padStart(pidWidth),
			elapsed: "ELAPSED".padStart(elapsedWidth),
			command: "COMMAND",
			descendant: false,
		},
		lines: list.rows.map((r) => ({
			pid: String(r.pid).padStart(pidWidth),
			elapsed: r.elapsed.padStart(elapsedWidth),
			command: clip((r.args || r.command).replace(/\s+/g, " ").trim()),
			descendant: r.descendant,
		})),
	};
}

/** `3 processes · 1 session-owned` (+ `· showing N` when the tool hit its limit). */
export function summarizeProcessList(list: ProcessList): string {
	const session = list.rows.filter((r) => r.descendant).length;
	const parts = [`${list.total} ${list.total === 1 ? "process" : "processes"}`];
	if (session > 0) parts.push(`${session} session-owned`);
	if (list.truncated) parts.push(`showing ${list.rows.length}`);
	return parts.join(" · ");
}
