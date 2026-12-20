/**
 * Display projection of a tool_use block's `input` (#464, #463).
 *
 * The web UI used to dump `JSON.stringify(input, null, 2)` into a <pre>. This
 * turns the input into labelled fields instead: short scalars render inline,
 * multi-line strings render as preformatted text, and values with a known
 * language render as highlighted code — `query` SQL as `sql`, shell commands
 * as `bash`, written file content by its extension, nested objects as `json`.
 * The collapsed-row preview follows the TUI's `summarizeToolArgs`: the one
 * argument that identifies the call (command, path, SQL) instead of a blob.
 */
import { isShellDisplayToolName, shellLangForTool } from "@bound/shared/shell-output";

type ToolInputField =
	| { key: string; kind: "scalar"; value: string; tone: "string" | "number" | "boolean" | "null" }
	| { key: string; kind: "text"; value: string }
	| { key: string; kind: "code"; value: string; lang: string };

export interface FormattedToolInput {
	fields: ToolInputField[];
	/** Set when the input is not a key/value object (a bare string, an array). */
	raw: string | null;
}

type ToolKind = "shell" | "query" | "read" | "write" | "edit" | "search" | "other";

function classifyTool(name: string): ToolKind {
	if (name === "query") return "query";
	if (isShellDisplayToolName(name)) return "shell";
	if (name === "read" || name.endsWith("_read")) return "read";
	if (name === "write" || name.endsWith("_write")) return "write";
	if (name === "edit" || name.endsWith("_edit")) return "edit";
	if (name === "search" || name.endsWith("_search")) return "search";
	return "other";
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function targetPath(input: Record<string, unknown>): string | null {
	if (typeof input.file_path === "string") return input.file_path;
	if (typeof input.path === "string") return input.path;
	return null;
}

/** The lowercased file extension of `path` (its highlight language hint), or null. */
export function langFromPath(path: string | null): string | null {
	if (!path) return null;
	const base = path.split(/[\\/]/).pop() ?? "";
	const dot = base.lastIndexOf(".");
	return dot > 0 ? base.slice(dot + 1).toLowerCase() : null;
}

/** The language a string-valued field highlights as, or null for plain text. */
function codeLangFor(
	kind: ToolKind,
	name: string,
	key: string,
	input: Record<string, unknown>,
): string | null {
	if (kind === "query" && key === "sql") return "sql";
	if (kind === "shell" && key === "command") return shellLangForTool(name);
	if (kind === "write" && key === "content") return langFromPath(targetPath(input));
	return null;
}

function fieldFor(
	kind: ToolKind,
	name: string,
	key: string,
	value: unknown,
	input: Record<string, unknown>,
) {
	if (typeof value === "string") {
		const lang = codeLangFor(kind, name, key, input);
		if (lang) return { key, kind: "code", value, lang } as const;
		if (value.includes("\n")) return { key, kind: "text", value } as const;
		return { key, kind: "scalar", value, tone: "string" } as const;
	}
	if (value === null || value === undefined) {
		return { key, kind: "scalar", value: "null", tone: "null" } as const;
	}
	if (typeof value === "number" || typeof value === "bigint") {
		return { key, kind: "scalar", value: String(value), tone: "number" } as const;
	}
	if (typeof value === "boolean") {
		return { key, kind: "scalar", value: String(value), tone: "boolean" } as const;
	}
	return { key, kind: "code", value: JSON.stringify(value, null, 2), lang: "json" } as const;
}

export function formatToolInput(name: string, input: unknown): FormattedToolInput {
	if (input === null || input === undefined) return { fields: [], raw: null };
	if (typeof input === "string") return { fields: [], raw: input };
	if (!isRecord(input)) return { fields: [], raw: JSON.stringify(input, null, 2) };
	const kind = classifyTool(name);
	const fields: ToolInputField[] = Object.entries(input).map(([key, value]) =>
		fieldFor(kind, name, key, value, input),
	);
	return { fields, raw: null };
}

const PREVIEW_MAX = 80;

function clip(text: string): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length <= PREVIEW_MAX ? flat : `${flat.slice(0, PREVIEW_MAX - 3)}…`;
}

/** One-line summary for a collapsed tool row. */
export function previewToolInput(name: string, input: unknown): string {
	if (input === null || input === undefined) return "";
	if (typeof input === "string") return clip(input);
	if (!isRecord(input)) return clip(JSON.stringify(input));
	const kind = classifyTool(name);
	if (kind === "query" && typeof input.sql === "string") return clip(input.sql);
	if (kind === "shell" && typeof input.command === "string") return clip(input.command);
	if (kind === "search" && typeof input.pattern === "string") return clip(input.pattern);
	if (kind === "read" || kind === "write" || kind === "edit") {
		const path = targetPath(input);
		if (path) return clip(path);
	}
	return clip(
		Object.entries(input)
			.map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`)
			.join(" "),
	);
}
