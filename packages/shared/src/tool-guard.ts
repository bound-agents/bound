/**
 * Uniform representation for tool pre-execution guards (#581).
 *
 * Every guard that inspects a tool call before it runs — the boundless system
 * database guard (`db-guard`), the #170 shell complexity check, the shell
 * file-substitute nudge — reports through this one shape, so the agent reads
 * the same framing whichever guard fired and the boundless TUI and web UI can
 * render guard verdicts in their own distinct style instead of as raw errors.
 *
 * Wire format (model-facing text, persisted verbatim in tool results):
 *
 *     [guard:<id>] <blocked|advisory>: <summary>
 *     <detail line>
 *     <detail line>
 *
 * A `blocked` verdict is the whole body of an `isError` tool result: the call
 * did not run. An `advisory` verdict is a single header line prepended to an
 * otherwise normal result (shell guard notes precede `Exit code:`): the call
 * ran, and the guard only redirects toward a better tool.
 */

/** Guards that report through this format. */
export type ToolGuardId = "db-guard" | "shell-complexity" | "shell-file-substitute";

/** `blocked`: the call did not run. `advisory`: the call ran; the guard only nudges. */
export type ToolGuardAction = "blocked" | "advisory";

export interface ToolGuardVerdict {
	guard: ToolGuardId | (string & {});
	action: ToolGuardAction;
	/** One line: what the guard decided and why. */
	summary: string;
	/** Further guidance lines (blocked verdicts only; advisories are one line). */
	detail?: readonly string[];
}

/** Every guard header starts with this. */
export const TOOL_GUARD_PREFIX = "[guard:";

const GUARD_HEADER_RE = /^\[guard:([a-z][a-z0-9-]*)\] (blocked|advisory): (.+)$/;

/** Render a verdict in the wire format above. */
export function formatToolGuard(verdict: ToolGuardVerdict): string {
	const header = `${TOOL_GUARD_PREFIX}${verdict.guard}] ${verdict.action}: ${verdict.summary}`;
	const detail = verdict.detail ?? [];
	return detail.length > 0 ? [header, ...detail].join("\n") : header;
}

function parseHeader(line: string): Omit<ToolGuardVerdict, "detail"> | null {
	const match = GUARD_HEADER_RE.exec(line);
	if (!match) return null;
	return { guard: match[1], action: match[2] as ToolGuardAction, summary: match[3] };
}

/**
 * Parse a body that IS a guard verdict (its first line is a guard header).
 * Returns null for anything else, so callers can probe any tool result text.
 * Advisories are one line by contract: an advisory header followed by more
 * text is a note prepended to a normal result, not a verdict body.
 */
export function parseToolGuard(text: string): ToolGuardVerdict | null {
	const trimmed = text.replace(/^\s+/, "").replace(/\s+$/, "");
	if (!trimmed.startsWith(TOOL_GUARD_PREFIX)) return null;
	const [first, ...rest] = trimmed.split("\n");
	const header = parseHeader(first ?? "");
	if (!header) return null;
	const detail = rest.map((line) => line.replace(/\s+$/, "")).filter((line) => line !== "");
	if (header.action === "advisory" && detail.length > 0) return null;
	return detail.length > 0 ? { ...header, detail } : header;
}

/**
 * Split guard header lines out of a block of note lines (e.g. the notes that
 * precede a shell result's `Exit code:`). Non-guard lines keep their order in
 * `rest`.
 */
export function splitToolGuardNotes(notes: string): {
	guards: ToolGuardVerdict[];
	rest: string;
} {
	const guards: ToolGuardVerdict[] = [];
	const rest: string[] = [];
	for (const line of notes.split("\n")) {
		const header = parseHeader(line.replace(/\s+$/, ""));
		if (header) guards.push(header);
		else rest.push(line);
	}
	return { guards, rest: rest.join("\n").replace(/^\s+|\s+$/g, "") };
}

/** Short operator-facing label for a verdict (`db-guard · blocked`). */
export function toolGuardLabel(verdict: Pick<ToolGuardVerdict, "guard" | "action">): string {
	return `${verdict.guard} · ${verdict.action}`;
}
