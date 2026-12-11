import type { YardNodeState, YardTreeSnapshot } from "./yard-execution";

/**
 * A truthful, renderable view of one Yard run: a structured stage tree built from
 * the runtime lifecycle (`YardNodeState.runtimeId`), with the static program
 * topology used only as a pending plan while the run is live or as a settled
 * reconstruction when no runtime events were observed (a reloaded page).
 */
type YardTimelineKind =
	"run" | "all" | "sequence" | "aux" | "infer" | "decide" | "tool" | "dynamic";

export type YardTimelineStatus =
	"pending" | "running" | "ok" | "error" | "cancelled" | "settled" | "skipped";

interface YardTimelineSection {
	key: string;
	label: string;
	value: string;
}

export interface YardTimelineNode {
	id: string;
	kind: YardTimelineKind;
	label: string;
	/** Secondary label: the agent name for aux, the model for infer/decide, the tool name for tool. */
	detailLabel?: string;
	status: YardTimelineStatus;
	startedAt?: string;
	finishedAt?: string;
	durationMs?: number;
	/** Child thread an aux effect ran on, for a direct `#/line/<id>` link. */
	threadId?: string;
	/** One-based position among the children of a sequence. */
	ordinal?: number;
	/** True when the node is bound to an observed runtime lifecycle event. */
	observed: boolean;
	summary?: string;
	sections: YardTimelineSection[];
	children: YardTimelineNode[];
}

export interface YardTimeline {
	root: YardTimelineNode;
	/** True when the stage tree comes from the program only (no runtime events seen). */
	reconstructed: boolean;
	durationMs?: number;
	/** Every node id in render order, for expand-all. */
	ids: string[];
}

const DYNAMIC = /dynamic effect region/i;
const CANCELLED = /\b(abort|aborted|cancel(?:led|ed)?|deadline)\b/i;

function kindOf(node: YardNodeState): YardTimelineKind {
	if (node.construct) return node.construct;
	switch (node.node.kind) {
		case "run":
			return "run";
		case "inference":
			return "infer";
		case "decision":
			return "decide";
		case "all":
		case "sequence":
			return node.node.kind;
		case "tool": {
			const name = node.node.name;
			if (DYNAMIC.test(name)) return "dynamic";
			return /^aux:/.test(name) ? "aux" : "tool";
		}
	}
}

function labelsOf(
	node: YardNodeState,
	kind: YardTimelineKind,
): { label: string; detailLabel?: string } {
	switch (kind) {
		case "run":
			return node.node.kind === "run" && node.node.depth > 0
				? { label: "Nested Yard", detailLabel: `depth ${node.node.depth}` }
				: { label: "Yard run" };
		case "all":
			return { label: "All", detailLabel: "parallel" };
		case "sequence":
			return { label: "Sequence", detailLabel: "in order" };
		case "dynamic":
			return { label: "Dynamic region", detailLabel: "resolved at runtime" };
		case "aux":
			return {
				label: "aux",
				detailLabel: node.node.kind === "tool" ? node.node.name.replace(/^aux:\s*/, "") : undefined,
			};
		case "infer":
			return { label: "infer", detailLabel: node.node.kind === "inference" ? node.node.model : "" };
		case "decide":
			return { label: "decide", detailLabel: node.node.kind === "decision" ? node.node.model : "" };
		case "tool":
			return { label: "tool", detailLabel: node.node.kind === "tool" ? node.node.name : "" };
	}
}

function durationBetween(
	startedAt: string | undefined,
	finishedAt: string | undefined,
	nowMs?: number,
): number | undefined {
	const start = startedAt ? Date.parse(startedAt) : Number.NaN;
	if (Number.isNaN(start)) return undefined;
	const end = finishedAt ? Date.parse(finishedAt) : (nowMs ?? Number.NaN);
	if (Number.isNaN(end)) return undefined;
	return Math.max(0, end - start);
}

export function formatDuration(ms: number | undefined): string {
	if (ms === undefined) return "";
	if (ms < 1000) return `${Math.round(ms)}ms`;
	const seconds = ms / 1000;
	if (seconds < 60) return `${seconds < 10 ? seconds.toFixed(1) : Math.round(seconds)}s`;
	const minutes = Math.floor(seconds / 60);
	const rest = Math.round(seconds % 60);
	return rest ? `${minutes}m ${rest}s` : `${minutes}m`;
}

const SECTION_LABELS: Record<string, string> = {
	program: "Program",
	instructions: "Instructions",
	prompt: "Prompt",
	args: "Arguments",
	schema: "Schema",
	input: "Input",
	result: "Result",
	error: "Error",
	summary: "Summary",
};

function stringify(value: unknown): string {
	return typeof value === "string" ? value : JSON.stringify(value, null, 2);
}

function sectionsOf(node: YardNodeState, kind: YardTimelineKind): YardTimelineSection[] {
	const sections: YardTimelineSection[] = [];
	const seen = new Set<string>();
	const push = (key: string, value: unknown) => {
		if (value === undefined || value === null || seen.has(key)) return;
		const text = stringify(value);
		if (text === "") return;
		seen.add(key);
		sections.push({ key, label: SECTION_LABELS[key] ?? key, value: text });
	};
	// Static literals carry full instructions/prompts; the runtime preview is bounded.
	if (node.detail && kind !== "run") {
		for (const [key, value] of Object.entries(node.detail)) {
			if (key === "hint" || key === "program") continue;
			// Runtime arguments are what actually ran; the static literal is only a guess.
			if (key === "args" && node.inputPreview !== undefined) continue;
			push(key, value);
		}
	}
	if (kind !== "run") push(kind === "tool" ? "args" : "input", node.inputPreview);
	push("result", node.resultPreview);
	if (node.summary) push(node.phase === "failed" ? "error" : "summary", node.summary);
	return sections;
}

function rawStatus(node: YardNodeState, tree: YardTreeSnapshot): YardTimelineStatus {
	switch (node.phase) {
		case "started":
			// A terminal run can't still be running a child; its terminal event was lost.
			if (tree.phase === "started") return "running";
			return tree.phase === "failed" ? "cancelled" : "settled";
		case "completed":
			return "ok";
		case "failed":
			return node.summary && CANCELLED.test(node.summary) ? "cancelled" : "error";
		case "settled":
			return "settled";
		default:
			return tree.phase === "started" ? "pending" : "skipped";
	}
}

function aggregate(own: YardTimelineStatus, children: YardTimelineNode[]): YardTimelineStatus {
	if (!children.length || (own !== "pending" && own !== "skipped" && own !== "settled")) return own;
	const statuses = children.map((child) => child.status);
	if (statuses.includes("error")) return "error";
	if (statuses.includes("running")) return "running";
	if (statuses.includes("cancelled")) return "cancelled";
	if (statuses.every((status) => status === "ok" || status === "skipped"))
		return statuses.includes("ok") ? "ok" : own;
	if (statuses.includes("ok") && statuses.includes("pending")) return "running";
	return own;
}

/** Builds the stage tree for a Yard run. `nowMs` drives live durations of running nodes. */
export function buildYardTimeline(tree: YardTreeSnapshot, nowMs?: number): YardTimeline {
	const ordered = [...tree.nodes].sort(
		(a, b) => a.startSeq - b.startSeq || a.id.localeCompare(b.id),
	);
	const byId = new Map(ordered.map((node) => [node.id, node]));
	const rootState =
		ordered.find((node) => node.node.kind === "run" && node.parentId === null) ?? ordered[0];
	const observedEffects = ordered.some(
		(node) => node.runtimeId !== undefined && node !== rootState,
	);
	const terminal = tree.phase !== "started";
	// Once a run has ended, unbound static guesses never ran: drop them instead of
	// rendering a plan that disagrees with what actually executed.
	const hideUnbound = terminal && observedEffects;
	const reconstructed = !observedEffects && ordered.every((node) => node.phase === "settled");

	const childrenOf = new Map<string, YardNodeState[]>();
	for (const node of ordered) {
		if (node === rootState) continue;
		const parent =
			node.parentId && byId.has(node.parentId) ? node.parentId : (rootState?.id ?? null);
		if (!parent) continue;
		childrenOf.set(parent, [...(childrenOf.get(parent) ?? []), node]);
	}

	const ids: string[] = [];
	const build = (node: YardNodeState, ordinal?: number): YardTimelineNode | null => {
		const kind = kindOf(node);
		const kids = childrenOf.get(node.id) ?? [];
		const children: YardTimelineNode[] = [];
		for (const kid of kids) {
			const built = build(kid, kind === "sequence" ? children.length + 1 : undefined);
			if (built) children.push(built);
		}
		const observed = node.runtimeId !== undefined || node.phase === "settled";
		if (node !== rootState && hideUnbound && node.runtimeId === undefined && !children.length)
			return null;
		// A dynamic placeholder whose region has produced runtime children is redundant.
		if (kind === "dynamic" && node.runtimeId === undefined && observedEffects && !children.length)
			return null;
		const status = aggregate(rawStatus(node, tree), children);
		const startedAt = node.startedAt ?? children.find((child) => child.startedAt)?.startedAt;
		const finishedAt =
			node.finishedAt ??
			(status === "running" || status === "pending"
				? undefined
				: [...children].reverse().find((child) => child.finishedAt)?.finishedAt);
		ids.push(node.id);
		return {
			id: node.id,
			kind,
			...labelsOf(node, kind),
			status,
			startedAt,
			finishedAt,
			durationMs: durationBetween(startedAt, finishedAt, status === "running" ? nowMs : undefined),
			...(node.threadId ? { threadId: node.threadId } : {}),
			...(ordinal !== undefined ? { ordinal } : {}),
			observed,
			...(node.summary ? { summary: node.summary } : {}),
			sections: sectionsOf(node, kind),
			children,
		};
	};

	const fallbackRoot: YardNodeState = {
		id: `${tree.runId}:root`,
		parentId: null,
		node: { kind: "run", depth: 0 },
		phase: "unknown",
		seq: 0,
		startSeq: 0,
	};
	const built = build(rootState ?? fallbackRoot) as YardTimelineNode;
	const root: YardTimelineNode = {
		...built,
		status:
			tree.phase === "started"
				? "running"
				: tree.phase === "failed"
					? "error"
					: reconstructed
						? "settled"
						: "ok",
		startedAt: tree.startedAt ?? built.startedAt,
		finishedAt: tree.finishedAt ?? built.finishedAt,
	};
	const durationMs = durationBetween(
		root.startedAt,
		root.finishedAt,
		tree.phase === "started" ? nowMs : undefined,
	);
	return { root: { ...root, durationMs }, reconstructed, durationMs, ids };
}

export interface YardProgress {
	total: number;
	settled: number;
	failed: number;
	running: number;
}

const STEP_KINDS: ReadonlySet<YardTimelineKind> = new Set(["aux", "infer", "tool"]);

/**
 * Counts the execution steps the timeline renders (#477): the root run,
 * `all()` / `sequence()` containers, nested runs, and dynamic placeholders are
 * structure, not steps, and hidden placeholders are absent from the timeline.
 */
export function yardProgress(timeline: YardTimeline): YardProgress {
	const progress: YardProgress = { total: 0, settled: 0, failed: 0, running: 0 };
	const visit = (node: YardTimelineNode) => {
		if (STEP_KINDS.has(node.kind)) {
			progress.total += 1;
			if (node.status === "running") progress.running += 1;
			else if (node.status !== "pending") progress.settled += 1;
			if (node.status === "error" || node.status === "cancelled") progress.failed += 1;
		}
		for (const child of node.children) visit(child);
	};
	visit(timeline.root);
	return progress;
}
