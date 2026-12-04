import type { Message, ThemedToken } from "@bound/shared";
import { formatYardValue, parseLeadingJsonValue } from "@bound/shared/yard-format";
import { highlightLineToRows, wrapTokenRow } from "../components/HighlightedCode";
import type { AuxRun } from "../hooks/useAuxRuns";
import type {
	PersistedYardUsage,
	YardNodeSnapshot,
	YardTreeSnapshot,
} from "../hooks/useYardExecutions";
import { tokens } from "../theme";
import { extractFullText, parseMessageContent } from "./message-text";
import { stripTerminalControlSequences } from "./terminal-control";
import { formatDuration } from "./transcript";
import { expandTabs } from "./wrap";

/**
 * Pure model behind the fullscreen Yard/aux Inspector overlay (#406).
 *
 * The transcript cards compress: the program shows its head, effect rows clamp
 * to one line, aux results clip. The inspector is the return path for all of
 * it — a list of every Yard run, every effect inside it, and every aux
 * invocation dispatched from the thread, and a scrollable full-fidelity
 * detail for whichever one is selected (including the aux thread's own
 * messages, fetched live).
 */

/** One visual row of inspector detail: a pre-wrapped token run. */
export type InspectorRow = ThemedToken[];

export interface YardInspectorEntry {
	/** Stable key across rebuilds (trace id / node id / aux thread id). */
	key: string;
	kind: "yard" | "node" | "aux";
	/** Indent level in the list (Yard runs 0, effects 1+). */
	depth: number;
	glyph: string;
	color: string;
	/** One-line list label. */
	label: string;
	tree?: YardTreeSnapshot;
	/**
	 * The Yard's whole program: the `program` arg of the persisted `yard`
	 * tool_call row, or the lifecycle `program_preview` (truncated at 4,000
	 * chars) when that row is not in the transcript.
	 */
	program?: string;
	running?: boolean;
	node?: YardNodeSnapshot;
	/** The aux thread behind an `aux:<name>` effect or a standalone aux entry. */
	auxRun?: AuxRun;
}

export interface InspectableYard {
	tree: YardTreeSnapshot;
	running: boolean;
}

type Phase = "started" | "completed" | "failed";

export function phaseGlyph(phase: Phase): string {
	if (phase === "completed") return "✓";
	if (phase === "failed") return "✗";
	return "◌";
}

export function phaseColor(phase: Phase): string {
	if (phase === "completed") return tokens.phaseCompleted;
	if (phase === "failed") return tokens.phaseFailed;
	return tokens.yardRunning;
}

/** Aux identity behind an `aux:<name>` effect node, or null for other nodes. */
function auxNameOf(node: YardNodeSnapshot): string | null {
	if (node.node.kind !== "tool") return null;
	return node.node.name.startsWith("aux:") ? node.node.name.slice(4) : null;
}

/** Human label for an effect node: `aux · name`, `infer · model`, tool name, `run · depth N`. */
export function effectLabel(node: YardNodeSnapshot): string {
	switch (node.node.kind) {
		case "run":
			return `run · depth ${node.node.depth}`;
		case "inference":
			return `infer · ${node.node.model}`;
		case "tool": {
			const aux = auxNameOf(node);
			return aux !== null ? `aux · ${aux}` : node.node.name;
		}
	}
}

export function elapsedMs(started?: string, finished?: string, nowMs?: number): number | null {
	if (!started) return null;
	const start = Date.parse(started);
	const end = finished ? Date.parse(finished) : nowMs;
	if (end === undefined || !Number.isFinite(start) || !Number.isFinite(end)) return null;
	const ms = end - start;
	return ms >= 0 ? ms : null;
}

const LABEL_CLAMP = 120;

/** Collapse whitespace/newlines to one line and elide past `max` chars. */
export function oneLine(text: string, max = LABEL_CLAMP): string {
	const flat = stripTerminalControlSequences(text)
		.replace(/\s*[\r\n]+\s*/g, " ")
		.trim();
	return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

/** Depth-first node order from the tree root, children by dispatch order. */
function orderedNodes(tree: YardTreeSnapshot): Array<{ node: YardNodeSnapshot; depth: number }> {
	const childrenOf = new Map<string, YardNodeSnapshot[]>();
	for (const node of tree.nodes) {
		if (node.parentId === null) continue;
		const list = childrenOf.get(node.parentId);
		if (list) list.push(node);
		else childrenOf.set(node.parentId, [node]);
	}
	const out: Array<{ node: YardNodeSnapshot; depth: number }> = [];
	const seen = new Set<string>();
	const walk = (parentId: string, depth: number): void => {
		for (const child of childrenOf.get(parentId) ?? []) {
			if (seen.has(child.id)) continue;
			seen.add(child.id);
			out.push({ node: child, depth });
			walk(child.id, depth + 1);
		}
	};
	const root = tree.nodes.find((node) => node.parentId === null);
	if (root) {
		seen.add(root.id);
		walk(root.id, 1);
	}
	for (const node of tree.nodes) {
		if (!seen.has(node.id)) out.push({ node, depth: 1 });
	}
	return out;
}

type ToolUseLite = { type: string; id?: string; name?: string; input?: unknown };

/**
 * Full `yard` programs keyed by tool-call id, read from persisted tool_call
 * rows. The lifecycle stream only carries a 4,000-char `program_preview`; the
 * tool_call row holds the program exactly as the model sent it.
 */
export function yardProgramsByToolCall(messages: readonly Message[]): Map<string, string> {
	const programs = new Map<string, string>();
	for (const msg of messages) {
		if (msg.role !== "tool_call" || typeof msg.content !== "string") continue;
		if (!msg.content.includes('"yard"')) continue;
		const blocks = parseMessageContent<ToolUseLite>(msg.content);
		if (typeof blocks === "string") continue;
		for (const block of blocks) {
			if (block?.type !== "tool_use" || block.name !== "yard" || !block.id) continue;
			const input = block.input as { program?: unknown } | null | undefined;
			if (input && typeof input.program === "string") programs.set(block.id, input.program);
		}
	}
	return programs;
}

type ToolUseBlock = { id: string; name: string; input: unknown };

function toolUseBlocks(msg: Message): ToolUseBlock[] {
	if (msg.role !== "tool_call" || typeof msg.content !== "string") return [];
	const blocks = parseMessageContent<ToolUseLite>(msg.content);
	if (typeof blocks === "string") return [];
	return blocks.flatMap((block) =>
		block?.type === "tool_use" && typeof block.id === "string" && typeof block.name === "string"
			? [{ id: block.id, name: block.name, input: block.input }]
			: [],
	);
}

/** Persisted tool_result rows keyed by the tool_use id they answer (`tool_name`). */
function resultsByCallId(messages: readonly Message[]): Map<string, Message> {
	const results = new Map<string, Message>();
	for (const msg of messages) {
		if (msg.role === "tool_result" && msg.tool_name) results.set(msg.tool_name, msg);
	}
	return results;
}

function readMetadataBag(metadata: unknown): Record<string, unknown> | undefined {
	if (metadata == null) return undefined;
	let bag: unknown = metadata;
	if (typeof metadata === "string") {
		try {
			bag = JSON.parse(metadata);
		} catch {
			return undefined;
		}
	}
	return typeof bag === "object" && bag !== null && !Array.isArray(bag)
		? (bag as Record<string, unknown>)
		: undefined;
}

function readString(input: unknown, key: string): string | undefined {
	if (typeof input !== "object" || input === null) return undefined;
	const value = (input as Record<string, unknown>)[key];
	return typeof value === "string" ? value : undefined;
}

function resultText(msg: Message): string {
	if (typeof msg.content !== "string") return "";
	const text = extractFullText(msg);
	return text.length > 0 ? text : msg.content;
}

/**
 * Completed Yard runs rebuilt from persisted `yard` tool_call + tool_result
 * pairs (#415). A freshly attached thread saw none of its runs' lifecycle
 * events, so this is the inspector's only record of them. The result row's
 * `{ result, trace_id, usage }` JSON supplies the trace id; effects are not
 * persisted, so the tree holds only its root run node.
 */
export function reconstructPersistedYards(messages: readonly Message[]): YardTreeSnapshot[] {
	const results = resultsByCallId(messages);
	const trees: YardTreeSnapshot[] = [];
	for (const msg of messages) {
		for (const block of toolUseBlocks(msg)) {
			if (block.name !== "yard") continue;
			const result = results.get(block.id);
			if (!result) continue;
			const raw = resultText(result);
			const parsed = parseLeadingJsonValue(raw);
			const value = parsed?.value as
				{ trace_id?: unknown; result?: unknown; usage?: unknown } | undefined;
			const traceId = typeof value?.trace_id === "string" ? value.trace_id : block.id;
			const program = readString(block.input, "program");
			const input = (block.input as { input?: unknown } | null | undefined)?.input;
			const failed = (result.exit_code != null && result.exit_code !== 0) || /^\s*Error:/.test(raw);
			const phase = failed ? "failed" : "completed";
			// The tool_call and tool_result rows are written together after the
			// run returns (~ms apart), so their created_at gap is never the run's
			// duration (#416). `startedAt` keeps transcript ordering; durations
			// come only from `persistedUsage`.
			trees.push({
				traceId,
				runId: traceId,
				phase,
				...(program !== undefined ? { programPreview: program } : {}),
				...(input !== undefined ? { inputPreview: JSON.stringify(input) } : {}),
				resultPreview:
					value && typeof value === "object" && "result" in value && !parsed?.tail
						? JSON.stringify(value.result)
						: raw,
				toolCallId: block.id,
				startedAt: msg.created_at,
				finishedAt: result.created_at,
				persistedUsage: readYardUsage(value?.usage),
				nodes: [
					{
						id: traceId,
						parentId: null,
						node: { kind: "run", depth: 0 },
						phase,
						seq: 0,
						startSeq: 0,
					},
				],
			});
		}
	}
	return trees;
}

/**
 * Every Yard run the inspector lists: session lifecycle snapshots first, then
 * persisted runs no snapshot covers. A live/session tree wins a duplicate on
 * either its trace id or its invoking tool-call id.
 */
export function mergeInspectableYards(
	session: { live: readonly YardTreeSnapshot[]; completed: readonly YardTreeSnapshot[] },
	persisted: readonly YardTreeSnapshot[],
): InspectableYard[] {
	const sessionTrees = [...session.completed, ...session.live];
	const traceIds = new Set(sessionTrees.map((tree) => tree.traceId));
	const callIds = new Set(
		sessionTrees.flatMap((tree) => (tree.toolCallId ? [tree.toolCallId] : [])),
	);
	const historical = persisted.filter(
		(tree) => !traceIds.has(tree.traceId) && !(tree.toolCallId && callIds.has(tree.toolCallId)),
	);
	return [
		...historical.map((tree) => ({ tree, running: false })),
		...session.completed.map((tree) => ({ tree, running: false })),
		...session.live.map((tree) => ({ tree, running: true })),
	];
}

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const THREAD_TRAILER_RE = new RegExp(`\\bThread: (${UUID})\\s*$`, "i");
const QUEUED_RE = new RegExp(`\\bqueued on thread (${UUID})\\b`, "i");

/**
 * Aux invocations rebuilt from persisted `aux` (action=invoke) tool_call +
 * tool_result pairs (#415). The child thread comes from the result row's
 * `metadata.aux_thread`, falling back to the legacy `Thread: <uuid>` trailer
 * or background "queued on thread <uuid>" placeholder. A background
 * placeholder still carrying `metadata.background` is reported running.
 * Calls whose result names no thread (validation errors) are skipped.
 */
export function reconstructPersistedAuxRuns(messages: readonly Message[]): AuxRun[] {
	const results = resultsByCallId(messages);
	const runs: AuxRun[] = [];
	for (const msg of messages) {
		for (const block of toolUseBlocks(msg)) {
			if (block.name !== "aux" || readString(block.input, "action") !== "invoke") continue;
			const agentName = readString(block.input, "name");
			const result = results.get(block.id);
			if (!agentName || !result) continue;
			const bag = readMetadataBag(result.metadata);
			const text = resultText(result);
			const threadId =
				(typeof bag?.aux_thread === "string" ? bag.aux_thread : undefined) ??
				text.match(THREAD_TRAILER_RE)?.[1] ??
				text.match(QUEUED_RE)?.[1];
			if (!threadId) continue;
			const startedAt = Date.parse(msg.created_at);
			const finishedAt = Date.parse(result.created_at);
			const inFlight = bag?.background === true;
			runs.push({
				threadId,
				agentName,
				callId: block.id,
				background: (block.input as { background?: unknown }).background === true,
				startedAt: Number.isFinite(startedAt) ? startedAt : 0,
				...(!inFlight && Number.isFinite(finishedAt) ? { finishedAt } : {}),
				persisted: true,
			});
		}
	}
	return runs;
}

/**
 * Persisted aux runs plus this session's live ones, oldest first. A live run
 * wins a duplicate on its child thread id or invoking call id.
 */
export function mergeAuxRuns(
	live: readonly AuxRun[],
	persisted: readonly AuxRun[],
): readonly AuxRun[] {
	if (persisted.length === 0) return live;
	const threadIds = new Set(live.map((run) => run.threadId));
	const callIds = new Set(live.flatMap((run) => (run.callId ? [run.callId] : [])));
	const historical = persisted.filter(
		(run) => !threadIds.has(run.threadId) && !(run.callId && callIds.has(run.callId)),
	);
	return [...historical, ...live];
}

/** Finite, non-negative number from a usage field, else undefined. */
function readCount(bag: Record<string, unknown>, key: string): number | undefined {
	const value = bag[key];
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** The `usage` block of a persisted yard result, keeping only valid fields. */
function readYardUsage(usage: unknown): PersistedYardUsage {
	if (typeof usage !== "object" || usage === null || Array.isArray(usage)) return {};
	const bag = usage as Record<string, unknown>;
	const out: PersistedYardUsage = {};
	const elapsed = readCount(bag, "elapsed_ms");
	const tools = readCount(bag, "tool_calls");
	const infers = readCount(bag, "inference_calls");
	const tokensUsed = readCount(bag, "inference_tokens");
	if (elapsed !== undefined) out.elapsedMs = elapsed;
	if (tools !== undefined) out.toolCalls = tools;
	if (infers !== undefined) out.inferenceCalls = infers;
	if (tokensUsed !== undefined) out.inferenceTokens = tokensUsed;
	return out;
}

/**
 * A Yard's duration: the persisted `usage.elapsed_ms` for a rebuilt run (null
 * when absent — never the tool_call → tool_result row gap), else the
 * lifecycle span (live runs count to `nowMs`).
 */
function yardDurationMs(tree: YardTreeSnapshot, running: boolean, nowMs: number): number | null {
	if (tree.persistedUsage) return tree.persistedUsage.elapsedMs ?? null;
	return elapsedMs(tree.startedAt, running ? undefined : tree.finishedAt, nowMs);
}

function plural(count: number, noun: string): string {
	return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

/**
 * Effect counter for a Yard: `done/total effects` from lifecycle nodes; for a
 * rebuilt run with no nodes, the persisted `usage` counts (`10 tools, 1
 * infer`); null when neither exists, so no misleading `0/0` is shown.
 */
function yardEffectsSummary(tree: YardTreeSnapshot): string | null {
	const effects = tree.nodes.filter((node) => node.node.kind !== "run");
	if (effects.length > 0 || !tree.persistedUsage) {
		const done = effects.filter((node) => node.phase !== "started").length;
		return `${done}/${effects.length} effects`;
	}
	const { toolCalls, inferenceCalls } = tree.persistedUsage;
	if (toolCalls === undefined && inferenceCalls === undefined) return null;
	const parts: string[] = [];
	if (toolCalls !== undefined) parts.push(plural(toolCalls, "tool"));
	if (inferenceCalls !== undefined) parts.push(`${inferenceCalls} infer`);
	return parts.join(", ");
}

function yardSummaryLabel(tree: YardTreeSnapshot, running: boolean, nowMs: number): string {
	const ms = yardDurationMs(tree, running, nowMs);
	const effects = yardEffectsSummary(tree);
	return `Yard · ${running ? "running" : tree.phase}${effects !== null ? ` · ${effects}` : ""}${ms !== null ? ` · ${formatDuration(ms)}` : ""}`;
}

/**
 * Wall-clock span of a loaded aux thread: last message minus first. Null
 * with fewer than two messages or unparseable timestamps.
 */
export function auxThreadSpanMs(messages: readonly Message[] | null | undefined): number | null {
	if (!messages || messages.length < 2) return null;
	const first = Date.parse(messages[0].created_at);
	const last = Date.parse(messages[messages.length - 1].created_at);
	if (!Number.isFinite(first) || !Number.isFinite(last)) return null;
	const ms = last - first;
	return ms >= 0 ? ms : null;
}

/**
 * An aux run's duration. A live run counts its receipt instants (to `nowMs`
 * while running). A persisted run's tool rows carry no duration, so it is
 * the loaded thread's message span, or null before the thread loads (#416).
 */
function auxRunDurationMs(
	run: AuxRun,
	thread: AuxThreadState | undefined,
	nowMs: number,
): number | null {
	if (run.persisted) return auxThreadSpanMs(thread?.messages);
	return Math.max(0, (run.finishedAt ?? nowMs) - run.startedAt);
}

function auxRunLabel(run: AuxRun, nowMs: number, thread?: AuxThreadState): string {
	const ms = auxRunDurationMs(run, thread, nowMs);
	const status = run.finishedAt === undefined ? "running" : "done";
	return `aux · ${run.agentName} · ${status}${ms !== null ? ` · ${formatDuration(ms)}` : ""} · thread ${run.threadId.slice(0, 8)}${run.background ? " · background" : ""}`;
}

/**
 * An entry's header label with whatever the inspector has loaded since the
 * list was built: a persisted aux run gains its real duration once its
 * thread's messages arrive.
 */
export function inspectorEntryLabel(
	entry: YardInspectorEntry,
	thread: AuxThreadState | undefined,
	nowMs: number,
): string {
	if (entry.kind === "aux" && entry.auxRun) return auxRunLabel(entry.auxRun, nowMs, thread);
	return entry.label;
}

/**
 * Flatten Yard runs and aux invocations into the inspector list. Each Yard
 * run is followed by its effects (depth-indented); `aux:<name>` effects are
 * matched to the session's aux runs by agent name in dispatch order, so an
 * effect's entry carries the aux thread to fetch. Aux runs no Yard effect
 * claimed are listed after the Yards as standalone invocations. `programs`
 * (from {@link yardProgramsByToolCall}) supplies each Yard's full program by
 * tool-call id; a Yard without a persisted row falls back to its preview.
 */
export function buildYardInspectorEntries(
	yards: readonly InspectableYard[],
	auxRuns: readonly AuxRun[],
	nowMs: number,
	programs: ReadonlyMap<string, string> = new Map(),
): YardInspectorEntry[] {
	const entries: YardInspectorEntry[] = [];
	const claimed = new Set<string>();
	const claim = (name: string): AuxRun | undefined => {
		const run = auxRuns.find((r) => r.agentName === name && !claimed.has(r.threadId));
		if (run) claimed.add(run.threadId);
		return run;
	};
	for (const { tree, running } of yards) {
		const program =
			(tree.toolCallId ? programs.get(tree.toolCallId) : undefined) ?? tree.programPreview;
		const phase: Phase = running ? "started" : tree.phase;
		entries.push({
			key: `yard:${tree.traceId}`,
			kind: "yard",
			depth: 0,
			glyph: phaseGlyph(phase),
			color: phaseColor(phase),
			label: yardSummaryLabel(tree, running, nowMs),
			tree,
			...(program !== undefined ? { program } : {}),
			running,
		});
		for (const { node, depth } of orderedNodes(tree)) {
			const aux = auxNameOf(node);
			const auxRun = aux !== null ? claim(aux) : undefined;
			const nodeMs = elapsedMs(node.startedAt, node.finishedAt);
			const detail =
				node.phase === "failed" && node.summary
					? ` · ${oneLine(node.summary, 60)}`
					: node.summary
						? ` · ${oneLine(node.summary, 60)}`
						: "";
			entries.push({
				key: `node:${tree.traceId}:${node.id}`,
				kind: "node",
				depth,
				glyph: phaseGlyph(node.phase),
				color: phaseColor(node.phase),
				label: `${effectLabel(node)}${nodeMs !== null ? ` · ${formatDuration(nodeMs)}` : ""}${auxRun ? ` · thread ${auxRun.threadId.slice(0, 8)}` : ""}${detail}`,
				tree,
				running,
				node,
				...(auxRun ? { auxRun } : {}),
			});
		}
	}
	for (const run of auxRuns) {
		if (claimed.has(run.threadId)) continue;
		const phase: Phase = run.finishedAt === undefined ? "started" : "completed";
		entries.push({
			key: `aux:${run.threadId}`,
			kind: "aux",
			depth: 0,
			glyph: phaseGlyph(phase),
			color: phaseColor(phase),
			label: auxRunLabel(run, nowMs),
			auxRun: run,
		});
	}
	return entries;
}

// ── Detail rows ────────────────────────────────────────────────────────

function plainRows(text: string, width: number, color?: string): InspectorRow[] {
	return stripTerminalControlSequences(text)
		.split("\n")
		.flatMap((line) =>
			wrapTokenRow([{ content: expandTabs(line), offset: 0, ...(color ? { color } : {}) }], width),
		);
}

function codeRows(text: string, lang: string | undefined, width: number): InspectorRow[] {
	return stripTerminalControlSequences(text)
		.split("\n")
		.flatMap((line) => highlightLineToRows(expandTabs(line), lang, width));
}

function heading(title: string, width: number): InspectorRow[] {
	return [[], ...plainRows(`── ${title}`, width, tokens.yardStripe)];
}

/** Formatted payload rows: JSON/JS highlighted, everything else plain. */
function valueRows(raw: string, width: number): InspectorRow[] {
	const formatted = formatYardValue(raw);
	const lang = formatted.isJavaScript ? "javascript" : formatted.isJson ? "json" : undefined;
	const rows = lang ? codeRows(formatted.display, lang, width) : plainRows(raw, width);
	return formatted.tail ? [...rows, ...plainRows(formatted.tail, width)] : rows;
}

function messageTime(msg: Message): string {
	return msg.created_at.length >= 19 ? msg.created_at.slice(11, 19) : msg.created_at;
}

function messageColor(msg: Message): string {
	switch (msg.role) {
		case "user":
			return tokens.userMarker;
		case "assistant":
			return tokens.assistantMarker;
		case "tool_call":
			return tokens.toolRequestMarker;
		case "tool_result":
			return msg.exit_code != null && msg.exit_code !== 0
				? tokens.failureIndicator
				: tokens.successIndicator;
		default:
			return tokens.otherRoleMarker;
	}
}

export interface AuxThreadState {
	messages: readonly Message[] | null;
	error?: string;
	/**
	 * The thread's messages rendered through the transcript's `<MessageBlock>`
	 * pipeline (ANSI lines at the detail width, #417). Absent until the
	 * off-render pass finishes; the detail falls back to plain text meanwhile.
	 */
	renderedLines?: readonly string[];
}

function auxThreadRows(
	run: AuxRun,
	thread: AuxThreadState | undefined,
	width: number,
	nowMs: number,
): InspectorRow[] {
	const rows: InspectorRow[] = [];
	rows.push(...heading(`aux thread · ${run.agentName}`, width));
	rows.push(...plainRows(auxRunLabel(run, nowMs, thread), width));
	rows.push(...plainRows(`thread id: ${run.threadId}`, width));
	if (run.callId) rows.push(...plainRows(`call id: ${run.callId}`, width));
	if (!thread || (thread.messages === null && !thread.error)) {
		rows.push(...plainRows("loading aux thread messages…", width, tokens.scrollIndicator));
		return rows;
	}
	if (thread.error) {
		rows.push(
			...plainRows(`could not load aux thread: ${thread.error}`, width, tokens.failureIndicator),
		);
		return rows;
	}
	const messages = thread.messages ?? [];
	rows.push(...plainRows(`${messages.length} message${messages.length === 1 ? "" : "s"}`, width));
	if (thread.renderedLines) {
		rows.push([]);
		// Pre-rendered ANSI lines ride as single uncolored tokens: their own
		// escapes carry the styling, and they are already wrapped to `width`.
		for (const line of thread.renderedLines) rows.push([{ content: line, offset: 0 }]);
		return rows;
	}
	for (const msg of messages) {
		rows.push([]);
		rows.push(...plainRows(`● ${msg.role} · ${messageTime(msg)}`, width, messageColor(msg)));
		const text = extractFullText(msg);
		rows.push(...plainRows(text.length > 0 ? text : "(empty)", width));
	}
	return rows;
}

function yardRows(
	tree: YardTreeSnapshot,
	program: string | undefined,
	running: boolean,
	width: number,
	nowMs: number,
): InspectorRow[] {
	const rows: InspectorRow[] = [];
	rows.push(...plainRows(yardSummaryLabel(tree, running, nowMs), width, tokens.yardStripe));
	const usage = tree.persistedUsage;
	if (usage?.inferenceTokens !== undefined && usage.inferenceTokens > 0) {
		rows.push(...plainRows(`${usage.inferenceTokens} inference tokens`, width));
	}
	rows.push(...plainRows(`trace ${tree.traceId} · run ${tree.runId}`, width));
	if (tree.toolCallId) rows.push(...plainRows(`tool call ${tree.toolCallId}`, width));
	if (program) {
		rows.push(...heading("program", width));
		rows.push(...codeRows(program, "javascript", width));
	}
	if (tree.inputPreview) {
		rows.push(...heading("input", width));
		rows.push(...valueRows(tree.inputPreview, width));
	}
	rows.push(...heading("effects", width));
	for (const { node, depth } of orderedNodes(tree)) {
		const nodeMs = elapsedMs(node.startedAt, node.finishedAt);
		rows.push([
			{ content: "  ".repeat(Math.max(0, depth - 1)), offset: 0 },
			{ content: `${phaseGlyph(node.phase)} `, offset: 0, color: phaseColor(node.phase) },
			...wrapTokenRow(
				[
					{
						content: `${effectLabel(node)}${nodeMs !== null ? ` · ${formatDuration(nodeMs)}` : ""}${node.summary ? ` · ${oneLine(node.summary, 200)}` : ""}`,
						offset: 0,
					},
				],
				Number.POSITIVE_INFINITY,
			)[0],
		]);
	}
	if (tree.resultPreview) {
		rows.push(...heading("result", width));
		rows.push(...valueRows(tree.resultPreview, width));
	}
	if (tree.summary) {
		rows.push(...heading("summary", width));
		rows.push(...plainRows(tree.summary, width));
	}
	return rows;
}

function nodeRows(
	entry: YardInspectorEntry,
	width: number,
	thread: AuxThreadState | undefined,
	nowMs: number,
): InspectorRow[] {
	const node = entry.node as YardNodeSnapshot;
	const rows: InspectorRow[] = [];
	const ms = elapsedMs(
		node.startedAt,
		node.finishedAt,
		node.phase === "started" ? nowMs : undefined,
	);
	rows.push(
		...plainRows(
			`${phaseGlyph(node.phase)} ${effectLabel(node)} · ${node.phase === "started" ? "running" : node.phase}${ms !== null ? ` · ${formatDuration(ms)}` : ""}`,
			width,
			phaseColor(node.phase),
		),
	);
	rows.push(...plainRows(`node ${node.id} · Yard trace ${entry.tree?.traceId ?? "?"}`, width));
	if (node.startedAt) rows.push(...plainRows(`started ${node.startedAt}`, width));
	if (node.finishedAt) rows.push(...plainRows(`finished ${node.finishedAt}`, width));
	if (node.inputPreview) {
		rows.push(...heading(auxNameOf(node) !== null ? "instructions / args" : "args", width));
		rows.push(...valueRows(node.inputPreview, width));
	} else if (node.node.kind !== "run") {
		rows.push(...heading("args", width));
		rows.push(
			...plainRows(
				auxNameOf(node) !== null
					? "lifecycle events never carry arguments; the aux instructions are the first user message of the aux thread below"
					: "lifecycle events never carry arguments; see the program above for what this effect was asked",
				width,
				tokens.scrollIndicator,
			),
		);
	}
	if (node.phase === "failed" && node.summary) {
		rows.push(...heading("error", width));
		rows.push(...plainRows(node.summary, width, tokens.phaseFailed));
	} else if (node.summary) {
		rows.push(...heading("summary", width));
		rows.push(...plainRows(node.summary, width));
	}
	if (node.resultPreview) {
		rows.push(...heading("output", width));
		rows.push(...valueRows(node.resultPreview, width));
	}
	if (entry.auxRun) rows.push(...auxThreadRows(entry.auxRun, thread, width, nowMs));
	else if (auxNameOf(node) !== null) {
		rows.push(...heading("aux thread", width));
		rows.push(
			...plainRows(
				"no aux:started event seen this session for this effect — its thread can be opened with /attach",
				width,
				tokens.scrollIndicator,
			),
		);
	}
	return rows;
}

/** Full-fidelity detail rows for one entry, wrapped to `width`. */
export function buildYardInspectorDetailRows(
	entry: YardInspectorEntry,
	width: number,
	thread: AuxThreadState | undefined,
	nowMs: number,
): InspectorRow[] {
	const w = Math.max(10, width);
	if (entry.kind === "yard" && entry.tree)
		return yardRows(
			entry.tree,
			entry.program ?? entry.tree.programPreview,
			entry.running === true,
			w,
			nowMs,
		);
	if (entry.kind === "node" && entry.node) return nodeRows(entry, w, thread, nowMs);
	if (entry.auxRun) return auxThreadRows(entry.auxRun, thread, w, nowMs);
	return plainRows("(nothing to inspect)", w);
}
