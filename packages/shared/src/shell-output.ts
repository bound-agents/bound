/**
 * Display projection for shell tool results (#534).
 *
 * Shell tools persist a model-facing body the agent reads verbatim:
 * `boundless_bash` / `boundless_pwsh` / `boundless_cmd` emit
 * `Exit code: N\nstdout:\n…\nstderr:\n…` (optionally preceded by sandbox /
 * guard note lines), and `bms_bash` merges non-empty stdout and stderr with a
 * `Command completed successfully` / `Exit code: N` placeholder for silent
 * runs. The dispatch layer then appends `[duration: N.NNNs]`. None of that
 * chrome helps an operator reading a transcript, so the TUI and web UI both
 * render through this projection: the LLM-facing contract stays unchanged.
 */

import { splitToolGuardNotes, type ToolGuardVerdict } from "./tool-guard.js";

/** Shell tool names across the sandbox (`bms_bash`) and boundless host shells. */
const SHELL_TOOL_RE = /^(?:bash|bms_bash|boundless_(?:bash|sh|zsh|pwsh|powershell|cmd))$/;

export function isShellDisplayToolName(name: string): boolean {
	return SHELL_TOOL_RE.test(name);
}

/** Highlighter language for a shell tool's `command` argument. */
export function shellLangForTool(name: string): "bash" | "powershell" | "bat" {
	if (/_(?:pwsh|powershell)$/.test(name)) return "powershell";
	if (name.endsWith("_cmd")) return "bat";
	return "bash";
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

const LABELED_RE =
	/^(?:([\s\S]*?)\n)?Exit code: (-?\d+)\nstdout:\n([\s\S]*)\nstderr:(?:\n([\s\S]*))?$/;
const SILENT_EXIT_RE = /^Exit code: (-?\d+)$/;

function trimBlankEdges(text: string): string {
	return text.replace(/^(?:[ \t]*\n)+/, "").replace(/\s+$/, "");
}

/** Project a shell result body (duration already stripped) into display streams. */
export function parseShellOutput(text: string): ShellOutputDisplay {
	const labeled = LABELED_RE.exec(text);
	if (labeled) {
		const { guards, rest } = splitToolGuardNotes(trimBlankEdges(labeled[1] ?? ""));
		return {
			notes: rest,
			guards,
			stdout: trimBlankEdges(labeled[3]),
			stderr: trimBlankEdges(labeled[4] ?? ""),
			exitCode: Number(labeled[2]),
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
