/**
 * Display projection for shell tool results (#534).
 *
 * Shell tools persist a model-facing body the agent reads verbatim:
 * `boundless_shell` (and the retired `boundless_bash` / `boundless_pwsh` / `boundless_cmd`) emit
 * `Exit code: N\nstdout:\n…\nstderr:\n…` (optionally preceded by sandbox /
 * guard note lines), and `bms_bash` merges non-empty stdout and stderr with a
 * `Command completed successfully` / `Exit code: N` placeholder for silent
 * runs. The dispatch layer then appends `[duration: N.NNNs]`. None of that
 * chrome helps an operator reading a transcript, so the TUI and web UI both
 * render through this projection: the LLM-facing contract stays unchanged.
 */

import { isShellToolName, legacyShellKind, type ShellKind, shellKindLang } from "./shell-tool.js";
import { splitToolGuardNotes, type ToolGuardVerdict } from "./tool-guard.js";

export function isShellDisplayToolName(name: string): boolean {
	return name === "bash" || name === "bms_bash" || isShellToolName(name);
}

/**
 * Highlighter language for a shell tool's `command` argument. A retired name
 * carries its shell; `boundless_shell` uses `kind` when the caller knows the
 * satellite's shell, else bash.
 */
export function shellLangForTool(name: string, kind?: ShellKind): "bash" | "powershell" | "bat" {
	return shellKindLang(kind ?? legacyShellKind(name) ?? "posix");
}

const DURATION_TAIL_RE = /(?:^|\n)\[duration: (\d+(?:\.\d+)?)s\]\s*$/;

/**
 * Split the dispatch-appended `[duration: N.NNNs]` marker off a flattened
 * result body (plain-string `\n\n` suffix, or the trailing text block of a
 * `ContentBlock[]` joined with `\n`).
 */
export function splitToolDurationText(text: string): { text: string; durationMs: number | null } {
	const match = DURATION_TAIL_RE.exec(text);
	if (!match) return { text, durationMs: null };
	return {
		text: text.slice(0, match.index).replace(/\s+$/, ""),
		durationMs: Math.round(Number(match[1]) * 1000),
	};
}

export interface ShellOutputDisplay {
	/** Leading `[sandbox]` and other non-guard note lines, if any. */
	notes: string;
	/** Advisory tool-guard verdicts (#581) split out of the leading note lines. */
	guards: ToolGuardVerdict[];
	stdout: string;
	/** Empty when the command wrote nothing to stderr (or the stream is unknown). */
	stderr: string;
	/** Parsed from the body; null when the body carries no exit code. */
	exitCode: number | null;
}

const STDERR_MARK = "\nstderr:";
const SILENT_EXIT_RE = /^Exit code: (-?\d+)$/;

function lastStderrMark(text: string): number {
	let j = text.lastIndexOf(STDERR_MARK);
	while (j !== -1) {
		const after = j + STDERR_MARK.length;
		if (after === text.length || text[after] === "\n") return j;
		j = j === 0 ? -1 : text.lastIndexOf(STDERR_MARK, j - 1);
	}
	return -1;
}

function headerAt(text: string, h: number): { code: string; body: number } | null {
	if (!text.startsWith("Exit code: ", h)) return null;
	const cs = h + 11;
	let k = cs;
	if (text[k] === "-") k++;
	const d0 = k;
	while (k < text.length && text.charCodeAt(k) >= 48 && text.charCodeAt(k) <= 57) k++;
	if (k === d0 || !text.startsWith("\nstdout:\n", k)) return null;
	return { code: text.slice(cs, k), body: k + 9 };
}

function matchLabeled(
	text: string,
): [string | undefined, string, string, string | undefined] | null {
	const j = lastStderrMark(text);
	if (j === -1) return null;
	const build = (
		notes: string | undefined,
		hd: { code: string; body: number },
	): [string | undefined, string, string, string | undefined] => [
		notes,
		hd.code,
		text.slice(hd.body, j),
		j + STDERR_MARK.length < text.length ? text.slice(j + STDERR_MARK.length + 1) : undefined,
	];
	for (let i = text.indexOf("\n"); i !== -1 && i + 1 <= j; i = text.indexOf("\n", i + 1)) {
		const hd = headerAt(text, i + 1);
		if (hd && hd.body <= j) return build(text.slice(0, i), hd);
	}
	const hd = headerAt(text, 0);
	return hd && hd.body <= j ? build(undefined, hd) : null;
}

function trimBlankEdges(text: string): string {
	return text.replace(/^(?:[ \t]*\n)+/, "").trimEnd();
}

/** Project a shell result body (duration already stripped) into display streams. */
export function parseShellOutput(text: string): ShellOutputDisplay {
	const labeled = matchLabeled(text);
	if (labeled) {
		const [notes, code, stdout, stderr] = labeled;
		const { guards, rest } = splitToolGuardNotes(trimBlankEdges(notes ?? ""));
		return {
			notes: rest,
			guards,
			stdout: trimBlankEdges(stdout),
			stderr: trimBlankEdges(stderr ?? ""),
			exitCode: Number(code),
		};
	}
	const trimmed = text.trim();
	if (trimmed === "Command completed successfully") {
		return { notes: "", guards: [], stdout: "", stderr: "", exitCode: 0 };
	}
	const silent = SILENT_EXIT_RE.exec(trimmed);
	if (silent) return { notes: "", guards: [], stdout: "", stderr: "", exitCode: Number(silent[1]) };
	return { notes: "", guards: [], stdout: trimBlankEdges(text), stderr: "", exitCode: null };
}
