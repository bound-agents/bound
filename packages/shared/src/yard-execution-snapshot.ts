import type { YardExecutionEvent, YardExecutionNode } from "./types";

/**
 * Durable Yard execution snapshot (#539).
 *
 * The root `yard` invocation folds every lifecycle event its tree emits into
 * one node list and persists it on its `tool_result` row as
 * `metadata[YARD_EXECUTION_METADATA_KEY]`. The LLM-visible `content` is never
 * touched. Web and boundless hydrate completed runs from this contract, so a
 * reloaded, reattached, or cross-host client renders the real runtime graph.
 *
 * Browser-safe: no Node imports.
 */

export const YARD_EXECUTION_METADATA_KEY = "yard_execution";
export const YARD_EXECUTION_SNAPSHOT_VERSION = 1;

/** Default per-preview character budget for persisted node previews. */
export const YARD_SNAPSHOT_PREVIEW_CHARS = 1000;
/** Default total byte budget (UTF-8 of the serialized snapshot). */
export const YARD_SNAPSHOT_MAX_BYTES = 64 * 1024;

export type YardSnapshotPhase = "started" | "completed" | "failed";

/** Why a Yard tree was cancelled before it finished on its own (#558). */
export interface YardSnapshotCancellation {
	/** `deadline`: the root budget expired; `parent`: the dispatching turn was aborted. */
	source: "deadline" | "parent";
	reason: string;
	at: string;
}

export interface YardSnapshotNode {
	id: string;
	parent_id: string | null;
	/** Run the node belongs to (a nested `yard()` opens its own run). */
	run_id: string;
	node: YardExecutionNode;
	/** `started` means the node never reported a terminal event (e.g. an abandoned branch). */
	phase: YardSnapshotPhase;
	/** Tree-wide seq of the node's first lifecycle event: stable display order. */
	start_seq: number;
	/** Tree-wide seq of the node's latest lifecycle event. */
	seq: number;
	started_at?: string;
	finished_at?: string;
	summary?: string;
	input_preview?: string;
	result_preview?: string;
	aux_thread_id?: string;
}

export interface YardSnapshotTruncation {
	/** Previews were clamped to this many chars each. */
	preview_chars?: number;
	/** Previews were dropped entirely to fit the byte budget. */
	previews_dropped?: boolean;
	/** Nodes dropped from the tail (latest start_seq first) to fit the byte budget. */
	dropped_nodes?: number;
}

export interface YardExecutionSnapshot {
	version: typeof YARD_EXECUTION_SNAPSHOT_VERSION;
	trace_id: string;
	/** Tree-root run id (also the root node's id). */
	run_id: string;
	tool_call_id?: string;
	phase: "completed" | "failed";
	started_at?: string;
	finished_at?: string;
	summary?: string;
	/** Present when the tree was cancelled by its deadline or parent turn (#558). */
	cancellation?: YardSnapshotCancellation;
	/** Sorted by `start_seq`; parents always precede their children. */
	nodes: YardSnapshotNode[];
	truncated?: YardSnapshotTruncation;
}

/**
 * Incremental collector: the producer folds each emitted lifecycle event in.
 * A later event never erases an earlier fact (start time, previews, thread id).
 */
export class YardSnapshotCollector {
	private readonly nodes = new Map<string, YardSnapshotNode>();

	record(event: Omit<YardExecutionEvent, "thread_id" | "trace_id">): void {
		const existing = this.nodes.get(event.node_id);
		if (existing && event.seq <= existing.seq) return;
		const next: YardSnapshotNode = {
			id: event.node_id,
			parent_id: existing?.parent_id ?? event.parent_id,
			run_id: existing?.run_id ?? event.run_id,
			node: existing?.node ?? event.node,
			phase: event.phase,
			start_seq: existing?.start_seq ?? event.seq,
			seq: event.seq,
		};
		const startedAt = existing?.started_at ?? event.started_at;
		const finishedAt = event.finished_at ?? existing?.finished_at;
		const summary = event.summary ?? existing?.summary;
		const inputPreview = existing?.input_preview ?? event.input_preview;
		const resultPreview = event.result_preview ?? existing?.result_preview;
		const auxThreadId = event.aux_thread_id ?? existing?.aux_thread_id;
		if (startedAt !== undefined) next.started_at = startedAt;
		if (finishedAt !== undefined) next.finished_at = finishedAt;
		if (summary !== undefined) next.summary = summary;
		if (inputPreview !== undefined) next.input_preview = inputPreview;
		if (resultPreview !== undefined) next.result_preview = resultPreview;
		if (auxThreadId !== undefined) next.aux_thread_id = auxThreadId;
		this.nodes.set(event.node_id, next);
	}

	/** Nodes in display order (`start_seq`). */
	list(): YardSnapshotNode[] {
		return [...this.nodes.values()]
			.sort((a, b) => a.start_seq - b.start_seq)
			.map((node) => ({ ...node }));
	}
}

function clampText(text: string, max: number): string {
	if (text.length <= max) return text;
	// Own line, same shape as the Yard tool's middle cut, so highlighters
	// style it as a marker instead of continuing the cut construct (#716).
	const marker = `\n… truncated ${text.length - max} chars …`;
	return `${text.slice(0, Math.max(0, max - marker.length))}${marker}`;
}

function byteLength(value: unknown): number {
	return new TextEncoder().encode(JSON.stringify(value)).length;
}

const PREVIEW_FIELDS = ["summary", "input_preview", "result_preview"] as const;

export interface YardSnapshotBudget {
	previewChars?: number;
	maxBytes?: number;
}

/**
 * Fit a snapshot into an explicit budget, in three escalating steps:
 * 1. clamp every preview/summary to `previewChars`;
 * 2. if still over `maxBytes`, drop `input_preview` / `result_preview` (summaries stay);
 * 3. if still over, drop nodes from the tail (latest `start_seq` first); the
 *    tree root is never dropped and parents start before children, so the
 *    kept prefix stays a connected tree.
 * Every step taken is recorded in `truncated`.
 */
export function boundYardExecutionSnapshot(
	snapshot: YardExecutionSnapshot,
	budget: YardSnapshotBudget = {},
): YardExecutionSnapshot {
	const previewChars = budget.previewChars ?? YARD_SNAPSHOT_PREVIEW_CHARS;
	const maxBytes = budget.maxBytes ?? YARD_SNAPSHOT_MAX_BYTES;
	const truncated: YardSnapshotTruncation = { ...snapshot.truncated };

	let clamped = false;
	let nodes = snapshot.nodes.map((node) => {
		const copy: YardSnapshotNode = { ...node };
		for (const field of PREVIEW_FIELDS) {
			const value = copy[field];
			if (value !== undefined && value.length > previewChars) {
				copy[field] = clampText(value, previewChars);
				clamped = true;
			}
		}
		return copy;
	});
	if (clamped) truncated.preview_chars = previewChars;
	const summary =
		snapshot.summary !== undefined ? clampText(snapshot.summary, previewChars) : undefined;

	const assemble = (): YardExecutionSnapshot => {
		const out: YardExecutionSnapshot = { ...snapshot, nodes };
		if (summary !== undefined) out.summary = summary;
		if (Object.keys(truncated).length > 0) out.truncated = { ...truncated };
		else delete out.truncated;
		return out;
	};

	let out = assemble();
	if (byteLength(out) <= maxBytes) return out;

	nodes = nodes.map(({ input_preview: _input, result_preview: _result, ...rest }) => rest);
	truncated.previews_dropped = true;
	out = assemble();
	if (byteLength(out) <= maxBytes) return out;

	const total = nodes.length;
	const rootId = snapshot.run_id;
	// Binary-search the longest prefix that fits (the root always stays).
	let lo = 1;
	let hi = total;
	const ordered = [...nodes].sort((a, b) => {
		if (a.id === rootId) return -1;
		if (b.id === rootId) return 1;
		return a.start_seq - b.start_seq;
	});
	const fits = (count: number): boolean => {
		nodes = ordered.slice(0, count);
		truncated.dropped_nodes = total - count;
		return byteLength(assemble()) <= maxBytes;
	};
	while (lo < hi) {
		const mid = Math.ceil((lo + hi) / 2);
		if (fits(mid)) lo = mid;
		else hi = mid - 1;
	}
	fits(lo);
	if (truncated.dropped_nodes === 0) delete truncated.dropped_nodes;
	return assemble();
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optString(record: Record<string, unknown>, key: string): string | undefined {
	const value = record[key];
	return typeof value === "string" ? value : undefined;
}

function parseExecutionNode(raw: unknown): YardExecutionNode | null {
	if (!isRecord(raw)) return null;
	switch (raw.kind) {
		case "run":
			return typeof raw.depth === "number" ? { kind: "run", depth: raw.depth } : null;
		case "tool":
			return typeof raw.name === "string" ? { kind: "tool", name: raw.name } : null;
		case "inference":
			return typeof raw.model === "string" ? { kind: "inference", model: raw.model } : null;
		case "decision":
			return typeof raw.model === "string" ? { kind: "decision", model: raw.model } : null;
		case "all":
			return { kind: "all" };
		case "sequence":
			return { kind: "sequence" };
		default:
			return null;
	}
}

function parsePhase(value: unknown): YardSnapshotPhase | null {
	return value === "started" || value === "completed" || value === "failed" ? value : null;
}

function parseSnapshotNode(raw: unknown): YardSnapshotNode | null {
	if (!isRecord(raw)) return null;
	const node = parseExecutionNode(raw.node);
	const phase = parsePhase(raw.phase);
	if (
		!node ||
		!phase ||
		typeof raw.id !== "string" ||
		!(raw.parent_id === null || typeof raw.parent_id === "string") ||
		typeof raw.run_id !== "string" ||
		typeof raw.start_seq !== "number"
	) {
		return null;
	}
	const out: YardSnapshotNode = {
		id: raw.id,
		parent_id: raw.parent_id,
		run_id: raw.run_id,
		node,
		phase,
		start_seq: raw.start_seq,
		seq: typeof raw.seq === "number" ? raw.seq : raw.start_seq,
	};
	for (const key of [
		"started_at",
		"finished_at",
		"summary",
		"input_preview",
		"result_preview",
		"aux_thread_id",
	] as const) {
		const value = optString(raw, key);
		if (value !== undefined) out[key] = value;
	}
	return out;
}

/**
 * Read the snapshot from a tool_result row's metadata (a JSON string or an
 * object). Returns null for rows written before #539, unknown versions, or
 * malformed payloads; malformed individual nodes are skipped.
 */
export function readYardExecutionSnapshot(metadata: unknown): YardExecutionSnapshot | null {
	let bag: unknown = metadata;
	if (typeof bag === "string") {
		try {
			bag = JSON.parse(bag);
		} catch {
			return null;
		}
	}
	if (!isRecord(bag)) return null;
	const raw = bag[YARD_EXECUTION_METADATA_KEY];
	if (!isRecord(raw) || raw.version !== YARD_EXECUTION_SNAPSHOT_VERSION) return null;
	if (typeof raw.trace_id !== "string" || typeof raw.run_id !== "string") return null;
	if (raw.phase !== "completed" && raw.phase !== "failed") return null;
	if (!Array.isArray(raw.nodes)) return null;
	const nodes = raw.nodes
		.map(parseSnapshotNode)
		.filter((node): node is YardSnapshotNode => node !== null)
		.sort((a, b) => a.start_seq - b.start_seq);
	const out: YardExecutionSnapshot = {
		version: YARD_EXECUTION_SNAPSHOT_VERSION,
		trace_id: raw.trace_id,
		run_id: raw.run_id,
		phase: raw.phase,
		nodes,
	};
	for (const key of ["tool_call_id", "started_at", "finished_at", "summary"] as const) {
		const value = optString(raw, key);
		if (value !== undefined) out[key] = value;
	}
	if (isRecord(raw.cancellation)) {
		const c = raw.cancellation;
		if (
			(c.source === "deadline" || c.source === "parent") &&
			typeof c.reason === "string" &&
			typeof c.at === "string"
		) {
			out.cancellation = { source: c.source, reason: c.reason, at: c.at };
		}
	}
	if (isRecord(raw.truncated)) {
		const t = raw.truncated;
		const truncated: YardSnapshotTruncation = {};
		if (typeof t.preview_chars === "number") truncated.preview_chars = t.preview_chars;
		if (t.previews_dropped === true) truncated.previews_dropped = true;
		if (typeof t.dropped_nodes === "number") truncated.dropped_nodes = t.dropped_nodes;
		out.truncated = truncated;
	}
	return out;
}
