/**
 * Inspectable tool results (#625). A committed tool_result card clips its
 * body to a head/tail excerpt, and an oversized result is replaced by an
 * offload pointer. Both are dead ends in the transcript; this module decides
 * which results have more to show and loads the full body for the floating
 * inspector pane — lazily, so transcript rendering cost stays flat (#535).
 */
import { readFileSync } from "node:fs";
import type { ContentBlock } from "@bound/llm";
import type { Message } from "@bound/shared";
import { splitToolDurationText } from "@bound/shared/shell-output";
import { parseMessageContent } from "./message-text";
import { thinkingCardView, thinkingIsClipped, thinkingRuns } from "./thinking";
import { parseQueryTable } from "./tool-result-format";
import { textContentLines, withoutBoundlessProvenance } from "./transcript";
import { expandTabs, wrapLinesAtWidth } from "./wrap";

/** Columns a thinking card body loses to its indent (mirrors ThinkingCard). */
const THINKING_CARD_INDENT = 2;

/** Visual body rows a committed tool_result shows before it clips to head + tail. */
export const TOOL_RESULT_MAX_LINES = 32;
/** Rows kept from the start of a clipped body. */
export const TOOL_RESULT_HEAD_ROWS = 16;
/** Rows kept from the end of a clipped body. */
export const TOOL_RESULT_TAIL_ROWS = 16;

/** Query table rows shown under the compact query line (#624). */
export const QUERY_TABLE_MAX_ROWS = 8;
/** Structured built-in result items (`memory` / `task` / `advisory`) shown inline. */
export const STRUCTURED_RESULT_MAX_ITEMS = 12;

/** Muted affordance appended to a clipped/offloaded card's marker row. */
export const INSPECT_HINT = "inspect";

/** The operator facts of an offload pointer; null for any other text. */
export function parseOffloadStub(text: string): { chars: string; path: string | null } | null {
	const m = text.match(/^\[Tool result offloaded: (\d+) characters from "[^"]*"\]/);
	if (!m) return null;
	return {
		chars: Number(m[1]).toLocaleString("en-US"),
		path: text.match(/saved to:\s*(\S+)/)?.[1] ?? null,
	};
}

/** A tool_result's text body with provenance and the `[duration: …]` marker removed. */
export function toolResultText(message: Pick<Message, "content">): string {
	const parsed = parseMessageContent<ContentBlock>(message.content);
	const lines = textContentLines(withoutBoundlessProvenance(parsed));
	const split = splitToolDurationText(lines.join("\n"));
	return split.durationMs === null ? lines.join("\n") : textContentLines(split.text).join("\n");
}

export type ToolResultInspectTarget =
	| { kind: "offloaded"; path: string; chars: string }
	| { kind: "truncated"; text: string }
	| { kind: "thinking"; text: string };

/**
 * The full reasoning of an assistant or tool_call row whose condensed thinking
 * card (#653) clips, or null when every card already shows all of it. All
 * runs of the row join into one pane, separated by a blank line.
 */
export function thinkingInspectTarget(
	message: Pick<Message, "role" | "content">,
	columns: number,
): ToolResultInspectTarget | null {
	if (message.role !== "assistant" && message.role !== "tool_call") return null;
	const runs = thinkingRuns(message.content);
	if (runs.length === 0) return null;
	// Same card body width as MessageBlock: stripe content width minus the indent.
	const width = Math.max(1, Math.max(10, Math.max(20, columns - 1) - 2) - THINKING_CARD_INDENT);
	const clipped = runs.some((run) => thinkingIsClipped(thinkingCardView(run, width), run));
	return clipped ? { kind: "thinking", text: runs.join("\n\n") } : null;
}

/** Plain wrapped rows of the full reasoning for the inspector pane. */
export function thinkingInspectLines(text: string, columns: number): string[] {
	return wrapLinesAtWidth(
		text.split("\n").map((l) => expandTabs(l)),
		Math.max(1, columns),
	);
}

/**
 * What the inspector can show for a tool_result, or null when the inline
 * card already shows everything. `columns` is the transcript width: a body
 * clips by VISUAL rows (wrapped at the card's body width), so a few very
 * long lines are as inspectable as many short ones.
 */
export function toolResultInspectTarget(
	message: Pick<Message, "role" | "content">,
	columns: number,
	/** Originating tool name: query tables and structured results clip by row/item caps. */
	toolName?: string | null,
): ToolResultInspectTarget | null {
	if (message.role !== "tool_result") return null;
	const text = toolResultText(message);
	const offload = parseOffloadStub(text);
	if (offload) {
		return offload.path ? { kind: "offloaded", path: offload.path, chars: offload.chars } : null;
	}
	const lines = text.split("\n");
	if (lines.length > TOOL_RESULT_MAX_LINES) return { kind: "truncated", text };
	// Every query result with rows opens in the pane (#666): the inline table
	// flattens and clips cell values, the pane shows them whole and typed.
	if (toolName === "query" && (parseQueryTable(lines)?.rows.length ?? 0) > 0) {
		return { kind: "truncated", text };
	}
	// Same body budget as MessageBlock: stripe width − 6 for the generic body.
	const width = Math.max(10, Math.max(20, columns - 1) - 6);
	const rows = wrapLinesAtWidth(
		lines.map((l) => expandTabs(l)),
		width,
	).length;
	return rows > TOOL_RESULT_MAX_LINES ? { kind: "truncated", text } : null;
}

export type OffloadLoad =
	| { status: "loading" }
	| { status: "ready"; text: string; source: "local" | "daemon" }
	| { status: "missing"; reason: string };

export interface OffloadReaders {
	/** Host-local read (boundless shell offloads live in this host's tmpdir). */
	readLocal?: (path: string) => string;
	/** Daemon read (server VFS offloads, `/api/files/<path>`). */
	readDaemon?: (path: string) => Promise<string>;
}

/** Default host-local reader. */
export const readLocalOffload = (path: string): string => readFileSync(path, "utf-8");

/**
 * Load an offloaded result body. The host-local file wins (boundless shell
 * tools offload into this host's tmpdir); otherwise the daemon's file store is
 * asked (agent VFS offloads). A pruned/missing offload resolves to `missing`
 * with the reason — it never throws.
 */
export async function loadOffloadedResult(
	path: string,
	readers: OffloadReaders,
): Promise<OffloadLoad> {
	const failures: string[] = [];
	if (readers.readLocal) {
		try {
			return { status: "ready", text: readers.readLocal(path), source: "local" };
		} catch (err) {
			failures.push(err instanceof Error ? err.message : String(err));
		}
	}
	if (readers.readDaemon) {
		try {
			return { status: "ready", text: await readers.readDaemon(path), source: "daemon" };
		} catch (err) {
			failures.push(err instanceof Error ? err.message : String(err));
		}
	}
	return {
		status: "missing",
		reason:
			failures.length > 0 ? "offload file was pruned or is unreadable" : "no reader available",
	};
}

/** A tool_result message whose body is `text`, for re-rendering at full fidelity. */
export function withToolResultText<T extends Pick<Message, "content">>(
	message: T,
	text: string,
): T {
	return { ...message, content: text };
}
