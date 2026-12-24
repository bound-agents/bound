/**
 * Live in-flight tool calls for the chat view (#628).
 *
 * A tool_call row persists before its tool runs, so the persisted
 * `ToolCallCard` row is the in-flight card: this module tracks what the row
 * alone cannot know — when the call started running and its latest MCP
 * progress line — keyed by tool_use id. The card renders the running state
 * from it until the call's tool_result row lands, which settles the entry, so
 * one component carries the call from start to finish and nothing renders
 * twice.
 *
 * Progress arrives as `mcp:progress`; shell previews arrive as `tool:output`.
 */
import { appendShellTail, isShellDisplayToolName } from "@bound/shared/shell-output";

interface LiveToolActivity {
	id: string;
	name: string;
	/** Epoch ms the call started running. */
	startedAt: number;
	/** Latest MCP progress line (`3/10 · indexing`), when any. */
	progress: string | null;
	tail?: string;
}

export type LiveToolState = ReadonlyMap<string, LiveToolActivity>;

export const EMPTY_LIVE_TOOLS: LiveToolState = new Map();

/** Register calls that just started running; calls already tracked keep their start time. */
export function startLiveTools(
	state: LiveToolState,
	calls: ReadonlyArray<{ id: string; name: string }>,
	now: number,
): LiveToolState {
	const fresh = calls.filter((c) => c.id && !state.has(c.id));
	if (fresh.length === 0) return state;
	const next = new Map(state);
	for (const c of fresh) {
		next.set(c.id, { id: c.id, name: c.name, startedAt: now, progress: null });
	}
	return next;
}

export interface McpProgressUpdate {
	server?: string;
	tool?: string;
	progress?: number;
	total?: number;
	message?: string;
}

function progressLine(update: McpProgressUpdate): string {
	const count =
		typeof update.progress === "number"
			? typeof update.total === "number"
				? `${update.progress}/${update.total}`
				: String(update.progress)
			: "";
	return [count, update.message ?? ""].filter(Boolean).join(" · ");
}

/**
 * Attach an `mcp:progress` update to the newest running call it belongs to:
 * the call named for the tool, or the `<server>` omnibus command that runs it.
 */
export function applyLiveMcpProgress(
	state: LiveToolState,
	update: McpProgressUpdate,
): LiveToolState {
	let target: LiveToolActivity | null = null;
	for (const entry of state.values()) {
		const matches =
			entry.name === update.tool ||
			entry.name === update.server ||
			(update.server !== undefined && entry.name.endsWith(`_${update.tool}`));
		if (matches && (!target || entry.startedAt >= target.startedAt)) target = entry;
	}
	if (!target) return state;
	const line = progressLine(update);
	if (!line) return state;
	const next = new Map(state);
	next.set(target.id, { ...target, progress: line });
	return next;
}

export function applyLiveToolOutput(
	state: LiveToolState,
	callId: string,
	chunk: string,
): LiveToolState {
	const entry = state.get(callId);
	if (!entry || !isShellDisplayToolName(entry.name) || !chunk) return state;
	const next = new Map(state);
	next.set(callId, { ...entry, tail: appendShellTail(entry.tail ?? "", chunk) });
	return next;
}

/** Drop calls whose tool_result landed (or were cancelled). */
export function settleLiveTools(state: LiveToolState, ids: Iterable<string>): LiveToolState {
	let next: Map<string, LiveToolActivity> | null = null;
	for (const id of ids) {
		if (!state.has(id)) continue;
		next ??= new Map(state);
		next.delete(id);
	}
	return next ?? state;
}

/** `0.4s`, `12s`, `3m 04s`, `1h 02m` — the running card's elapsed clock. */
export function formatElapsed(ms: number): string {
	const safe = Math.max(0, ms);
	if (safe < 10_000) return `${(safe / 1000).toFixed(1)}s`;
	const total = Math.floor(safe / 1000);
	if (total < 60) return `${total}s`;
	const minutes = Math.floor(total / 60);
	if (minutes < 60) return `${minutes}m ${String(total % 60).padStart(2, "0")}s`;
	return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}
