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

export type ShellOutputStream = "stdout" | "stderr";

export interface ToolOutputEvent {
	thread_id: string;
	call_id: string;
	stream: ShellOutputStream;
	chunk: string;
}

export const SHELL_TAIL_CHARS = 4000;
export const SHELL_OUTPUT_INTERVAL_MS = 100;
export const SHELL_OUTPUT_WS_BUFFER_LIMIT = 64 * 1024;
export const SESSION_CAPABILITY_TOOL_OUTPUT = "tool-output";

function tailStart(text: string, limit: number): number {
	const start = Math.max(0, text.length - limit);
	const first = text.charCodeAt(start);
	return start > 0 && first >= 0xdc00 && first <= 0xdfff ? start + 1 : start;
}

/** Keep at most 4000 UTF-16 units and 12 lines (not counting the trailing newline). */
export function appendShellTail(tail: string, chunk: string): string {
	const start = tailStart(chunk, SHELL_TAIL_CHARS);
	const text = start > 0 ? chunk.slice(start) : tail + chunk;
	const floor = tailStart(text, SHELL_TAIL_CHARS);
	let lines = 1;
	for (let i = text.length - (text.endsWith("\n") ? 2 : 1); i >= floor; i--) {
		if (text[i] === "\n" && ++lines > 12) return text.slice(i + 1);
	}
	return text.slice(floor);
}

/** Strip terminal commands before truncation. Parser state, not escape text, crosses reads. */
function createTerminalFilter() {
	let mode: "text" | "esc" | "esc-intermediate" | "csi" | "osc" | "string" | "st" = "text";
	return (text: string): string => {
		let clean = "";
		for (let i = 0; i < text.length; i++) {
			const c = text.charCodeAt(i);
			if (mode === "osc" || mode === "string") {
				if (c === 0x9c || (mode === "osc" && c === 7)) mode = "text";
				else if (c === 27) mode = "st";
				continue;
			}
			if (mode === "st") {
				mode = c === 92 || c === 0x9c ? "text" : c === 27 ? "st" : "string";
				continue;
			}
			if (c === 27) {
				mode = "esc";
				continue;
			}
			if (mode === "csi" || mode === "esc-intermediate") {
				if (c >= (mode === "csi" ? 0x40 : 0x30) || c === 0x18 || c === 0x1a) mode = "text";
				continue;
			}
			if (mode === "esc") {
				if (c === 91) mode = "csi";
				else if (c === 93) mode = "osc";
				else if (c === 80 || c === 88 || c === 94 || c === 95) mode = "string";
				else mode = c >= 0x20 && c <= 0x2f ? "esc-intermediate" : "text";
				continue;
			}
			if (c === 0x9b) mode = "csi";
			else if (c === 0x9d) mode = "osc";
			else if (c === 0x90 || c === 0x98 || c === 0x9e || c === 0x9f) mode = "string";
			else if (c === 9 || c === 10 || (c >= 32 && (c < 127 || c > 159))) clean += text[i];
		}
		return clean;
	};
}

/** Defense at an inbound WS boundary: each frame must already be self-contained plain text. */
export function plainShellOutput(text: string): string {
	return createTerminalFilter()(text);
}

/** Lossy, bounded frame buffer; preserves observed pipe order for retained chunks. */
export function createShellOutputBuffer(emit: (stream: ShellOutputStream, chunk: string) => void) {
	const filters = { stdout: createTerminalFilter(), stderr: createTerminalFilter() };
	const pending: Array<{ stream: ShellOutputStream; chunk: string }> = [];
	let timer: ReturnType<typeof setTimeout> | undefined;
	let closed = false;
	const flush = () => {
		clearTimeout(timer);
		timer = undefined;
		for (const { stream, chunk } of pending.splice(0)) {
			try {
				emit(stream, chunk);
			} catch {
				// A preview consumer cannot fail or hold up the command.
			}
		}
	};
	return {
		write(stream: ShellOutputStream, text: string) {
			if (closed) return;
			// Limit temporary decoded/sanitized strings as well as retained text.
			for (let offset = 0; offset < text.length;) {
				let end = Math.min(offset + SHELL_TAIL_CHARS, text.length);
				const next = text.charCodeAt(end);
				if (next >= 0xdc00 && next <= 0xdfff) end++;
				const clean = filters[stream](text.slice(offset, end));
				offset = end;
				if (!clean) continue;
				const previous = pending.at(-1);
				if (previous?.stream === stream) previous.chunk = appendShellTail(previous.chunk, clean);
				else {
					if (pending.length === 4) pending.shift();
					pending.push({ stream, chunk: appendShellTail("", clean) });
				}
			}
			if (pending.length && timer === undefined)
				timer = setTimeout(flush, SHELL_OUTPUT_INTERVAL_MS);
		},
		close() {
			closed = true;
			flush();
		},
	};
}
