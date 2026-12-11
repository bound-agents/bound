import type { YardExecutionEvent, YardExecutionNode } from "@bound/shared";
import {
	readYardExecutionSnapshot,
	type YardExecutionSnapshot,
} from "@bound/shared/yard-execution-snapshot";
import { parseLeadingJsonValue } from "@bound/shared/yard-format";

type YardNodePhase = "unknown" | "started" | "completed" | "failed" | "settled";

interface YardNodeDetail {
	[key: string]: unknown;
	program?: string;
	args?: string;
	prompt?: string;
	instructions?: string;
	schema?: string;
	result?: string;
	hint?: string;
}

export interface YardNodeState {
	id: string;
	parentId: string | null;
	node: YardExecutionNode;
	phase: YardNodePhase;
	seq: number;
	startSeq: number;
	summary?: string;
	startedAt?: string;
	finishedAt?: string;
	detail?: YardNodeDetail;
	/** Static container construct; lifecycle events bind only to leaf effects. */
	construct?: "all" | "sequence";
	/** Previous effect in the source-level execution chain. */
	executionParentId?: string | null;
	/** Canonical effect identity, kept separate from the display-oriented node label. */
	effectKey?: string;
	/** Runtime event id bound to this stable topology node. */
	runtimeId?: string;
	/** Bounded runtime preview of the effect's arguments or inference request. */
	inputPreview?: string;
	/** Bounded runtime preview of the effect's resolved value. */
	resultPreview?: string;
	/** Child thread an `aux` effect ran on. */
	threadId?: string;
}

export interface YardTreeSnapshot {
	traceId: string;
	runId: string;
	phase: "started" | "completed" | "failed";
	inputPreview?: string;
	programPreview?: string;
	resultPreview?: string;
	summary?: string;
	toolCallId?: string;
	startedAt?: string;
	finishedAt?: string;
	nodes: YardNodeState[];
}

export interface YardExecutionState {
	live: Map<string, YardTreeSnapshot>;
	completed: YardTreeSnapshot[];
	seenTerminalRoots: Set<string>;
	/** Events that raced ahead of their root-start event, keyed by trace. */
	pending: Map<string, YardExecutionEvent[]>;
}

export const EMPTY_YARD_STATE: YardExecutionState = {
	live: new Map(),
	completed: [],
	seenTerminalRoots: new Set(),
	pending: new Map(),
};

function snapshotNodes(nodes: Map<string, YardNodeState>): YardNodeState[] {
	return [...nodes.values()].sort((a, b) => a.startSeq - b.startSeq).map((node) => ({ ...node }));
}

function isTreeRoot(node: YardNodeState): boolean {
	return node.node.kind === "run" && node.parentId === null;
}

/**
 * Static topology numbers its nodes 1..N in program order while runtime events
 * carry the run-wide `event.seq`, so the two numberings collide (#476). A
 * runtime-only effect in a tree that has a static plan is anchored just after
 * the latest static node already bound to a runtime event, inside the open
 * interval to the next static position: unbound later steps stay after it.
 */
function runtimeStartSeq(ordered: YardNodeState[], seq: number): number {
	const staticNodes = ordered.filter((node) => node.effectKey !== undefined && !isTreeRoot(node));
	if (staticNodes.length === 0) return seq;
	const anchor = staticNodes
		.filter((node) => node.runtimeId !== undefined)
		.reduce((max, node) => Math.max(max, node.startSeq), 0);
	return anchor + 1 - 1 / (seq + 1);
}

function isRootEvent(event: YardExecutionEvent): boolean {
	return event.node.kind === "run" && event.node_id === event.run_id && event.parent_id === null;
}

function effectKeyFor(node: YardExecutionNode): string {
	switch (node.kind) {
		case "tool": {
			const aux = node.name.match(/^aux:\s*(.+)$/);
			return aux ? `aux:${aux[1]}` : `tool:${node.name}`;
		}
		case "inference":
			return `inference:${node.model}`;
		case "decision":
			return `decision:${node.model}`;
		case "run":
			return `run:${node.depth}`;
		case "all":
		case "sequence":
			return node.kind;
	}
}

/** Matches canonical identities, never presentation labels such as `aux: reviewer`. */
export function effectMatches(
	node: YardNodeState,
	event: Pick<YardExecutionEvent, "node">,
): boolean {
	const staticKey = node.effectKey ?? effectKeyFor(node.node);
	const runtimeKey = effectKeyFor(event.node);
	return (
		(staticKey === runtimeKey ||
			staticKey === "inference:infer (dynamic)" ||
			(staticKey === "decision:decide (dynamic)" && event.node.kind === "decision")) &&
		(node.construct === undefined || runtimeKey === node.construct)
	);
}

/** Per-effect runtime payload previews; a later event never erases an earlier fact. */
function runtimeFacts(
	event: YardExecutionEvent,
	existing: YardNodeState | undefined,
): Pick<YardNodeState, "inputPreview" | "resultPreview" | "threadId"> {
	const inputPreview = existing?.inputPreview ?? event.input_preview;
	const resultPreview = event.result_preview ?? existing?.resultPreview;
	// Read structurally: the field is optional on the wire and absent from older daemons.
	const threadId = (event as { aux_thread_id?: string }).aux_thread_id ?? existing?.threadId;
	return {
		...(inputPreview !== undefined && { inputPreview }),
		...(resultPreview !== undefined && { resultPreview }),
		...(threadId !== undefined && { threadId }),
	};
}

function fold(
	tree: YardTreeSnapshot | undefined,
	event: YardExecutionEvent,
	root: boolean,
): YardTreeSnapshot {
	const sourceTree =
		root && !tree && event.program_preview
			? extractYardProgramTopology(event.program_preview, event.run_id)
			: (tree?.nodes ?? []);
	const nodes = new Map<string, YardNodeState>(sourceTree.map((node) => [node.id, node]));
	const ordered = [...nodes.values()].sort((a, b) => a.startSeq - b.startSeq);
	const existingByRuntimeId = ordered.find((node) => node.runtimeId === event.node_id);
	// Runtime parent ids bind a child to the corresponding static region. When the
	// source contains identical effects, a static node may only be claimed once.
	const mappedParent = ordered.find((node) => node.runtimeId === event.parent_id)?.id;
	const candidates =
		mappedParent && nodes.get(mappedParent)?.construct
			? ordered.filter((node) => node.parentId === mappedParent)
			: ordered;
	const matched =
		existingByRuntimeId ?? candidates.find((node) => !node.runtimeId && effectMatches(node, event));
	const targetId = matched?.id ?? event.node_id;
	const existing = nodes.get(targetId);
	const rootId = ordered.find((node) => node.node.kind === "run" && node.parentId === null)?.id;
	// Dynamic descendants remain attached to their known runtime/static parent.
	const parentId = matched ? matched.parentId : (mappedParent ?? rootId ?? event.parent_id);
	if (!existing || event.seq > existing.seq || (matched && !existing.runtimeId)) {
		nodes.set(targetId, {
			id: targetId,
			parentId,
			node: existing?.node ?? event.node,
			phase: event.phase,
			seq: event.seq,
			startSeq: existing?.startSeq ?? runtimeStartSeq(ordered, event.seq),
			summary: event.summary ?? existing?.summary,
			startedAt: existing?.startedAt ?? event.started_at,
			finishedAt: event.finished_at ?? existing?.finishedAt,
			detail: existing?.detail,
			construct: existing?.construct,
			effectKey: existing?.effectKey,
			executionParentId: existing?.executionParentId,
			runtimeId: event.node_id,
			...runtimeFacts(event, existing),
		});
	} else if (event.seq < existing.seq) {
		nodes.set(targetId, {
			...existing,
			startSeq:
				existing.effectKey === undefined
					? Math.min(existing.startSeq, runtimeStartSeq(ordered, event.seq))
					: existing.startSeq,
			startedAt: existing.startedAt ?? event.started_at,
			...runtimeFacts(event, existing),
		});
	}
	return {
		traceId: event.trace_id,
		runId: root ? event.run_id : (tree?.runId ?? event.run_id),
		phase: root ? event.phase : (tree?.phase ?? "started"),
		inputPreview: root ? (event.input_preview ?? tree?.inputPreview) : tree?.inputPreview,
		programPreview: root ? (event.program_preview ?? tree?.programPreview) : tree?.programPreview,
		resultPreview: root ? (event.result_preview ?? tree?.resultPreview) : tree?.resultPreview,
		summary: root ? event.summary : tree?.summary,
		toolCallId: event.tool_call_id ?? tree?.toolCallId,
		startedAt: (root ? event.started_at : undefined) ?? tree?.startedAt,
		finishedAt: (root ? event.finished_at : undefined) ?? tree?.finishedAt,
		nodes: snapshotNodes(nodes),
	};
}
/** Folds the lifecycle stream into root execution trees, buffering out-of-order leaves by trace. */
export function reduceYardExecution(
	state: YardExecutionState,
	event: YardExecutionEvent,
): YardExecutionState {
	const key = event.trace_id;
	const root = isRootEvent(event);

	if (state.seenTerminalRoots.has(key)) {
		const completedIndex = state.completed.findIndex((tree) => tree.traceId === key);
		const completed = state.completed[completedIndex];
		const terminalRoot = completed?.nodes.find((node) => node.id === completed.runId);
		if (!completed || !terminalRoot || event.seq >= terminalRoot.seq) return state;

		const folded = fold(completed, event, false);
		const tree = root
			? {
					...folded,
					phase: completed.phase,
					inputPreview: event.input_preview ?? completed.inputPreview,
					programPreview: event.program_preview ?? completed.programPreview,
					summary: event.summary ?? completed.summary,
					startedAt: event.started_at ?? completed.startedAt,
					finishedAt: completed.finishedAt,
				}
			: folded;
		const nextCompleted = [...state.completed];
		nextCompleted[completedIndex] = tree;
		return { ...state, completed: nextCompleted };
	}

	const prior = state.live.get(key);
	if (!prior && !root) {
		const pending = new Map(state.pending);
		const events = pending.get(key) ?? [];
		if (events.some((queued) => queued.node_id === event.node_id && queued.seq >= event.seq))
			return state;
		pending.set(key, [...events, event]);
		return { ...state, pending };
	}

	let tree = fold(prior, event, root);
	const pending = new Map(state.pending);
	if (root && !prior) {
		const queued = pending.get(key) ?? [];
		pending.delete(key);
		for (const queuedEvent of queued.sort((a, b) => a.seq - b.seq)) {
			tree = fold(tree, queuedEvent, false);
		}
	}

	const nextLive = new Map(state.live);
	if (root && event.phase !== "started") {
		nextLive.delete(key);
		const seenTerminalRoots = new Set(state.seenTerminalRoots);
		seenTerminalRoots.add(key);
		return { live: nextLive, completed: [...state.completed, tree], seenTerminalRoots, pending };
	}
	nextLive.set(key, tree);
	return { ...state, live: nextLive, pending };
}

export interface YardMessageLike {
	id?: string;
	role: string;
	content: string;
	tool_name?: string | null;
	created_at?: string;
	/** tool_result metadata (JSON string or object); carries `yard_execution` (#539). */
	metadata?: string | Record<string, unknown> | null;
	/** tool_result exit status; non-zero marks a failed legacy run (#564). */
	exit_code?: number | null;
}

type ToolUse = { id?: unknown; name?: unknown; input?: unknown };
type YardResult = { trace_id?: unknown; result?: unknown; usage?: unknown };

function parseJson(value: string): unknown {
	return parseLeadingJsonValue(value)?.value;
}

/**
 * A deliberately non-evaluating, tolerant extractor for Yard's generator DSL.
 * It recognizes literal effect constructors only; expressions it cannot prove are
 * represented by an Unknown dynamic region rather than pretending they ran.
 */
export function extractYardProgramTopology(
	program: string | undefined,
	runId: string,
): YardNodeState[] {
	const root: YardNodeState = {
		id: `${runId}:root`,
		parentId: null,
		node: { kind: "run", depth: 0 },
		phase: "unknown",
		seq: 0,
		startSeq: 0,
		executionParentId: null,
		detail: program ? { program } : undefined,
		effectKey: effectKeyFor({ kind: "run", depth: 0 }),
	};
	if (!program) return [root];
	type Call = {
		kind: string;
		start: number;
		end: number;
		open: number;
		args: string[];
		id: string;
		node: YardExecutionNode;
		detail?: YardNodeDetail;
	};
	const skipString = (source: string, index: number): number => {
		const quote = source[index];
		for (let i = index + 1; i < source.length; i++) {
			if (source[i] === "\\") {
				i++;
				continue;
			}
			if (quote === "`" && source[i] === "$" && source[i + 1] === "{") {
				i = balanced(source, i + 1, "{", "}");
				continue;
			}
			if (source[i] === quote) return i;
		}
		return source.length - 1;
	};
	const skipComment = (source: string, index: number): number => {
		if (source[index + 1] === "/") {
			const end = source.indexOf("\n", index + 2);
			return end < 0 ? source.length - 1 : end;
		}
		if (source[index + 1] === "*") {
			const end = source.indexOf("*/", index + 2);
			return end < 0 ? source.length - 1 : end + 1;
		}
		return index;
	};
	const balanced = (source: string, open: number, opening: string, closing: string): number => {
		let depth = 0;
		for (let i = open; i < source.length; i++) {
			const char = source[i];
			if (char === '"' || char === "'" || char === "`") {
				i = skipString(source, i);
				continue;
			}
			if (char === "/" && (source[i + 1] === "/" || source[i + 1] === "*")) {
				i = skipComment(source, i);
				continue;
			}
			if (char === opening) depth++;
			else if (char === closing && --depth === 0) return i;
		}
		return source.length - 1;
	};
	const splitTopLevel = (source: string): string[] => {
		const values: string[] = [];
		let start = 0;
		const pairs: Record<string, string> = { "(": ")", "{": "}", "[": "]" };
		for (let i = 0; i < source.length; i++) {
			const char = source[i];
			if (char === '"' || char === "'" || char === "`") {
				i = skipString(source, i);
				continue;
			}
			if (char === "/" && (source[i + 1] === "/" || source[i + 1] === "*")) {
				i = skipComment(source, i);
				continue;
			}
			if (pairs[char]) {
				i = balanced(source, i, char, pairs[char]);
				continue;
			}
			if (char === ",") {
				values.push(source.slice(start, i).trim());
				start = i + 1;
			}
		}
		values.push(source.slice(start).trim());
		return values;
	};
	const stringValue = (value: string | undefined): string | undefined => {
		if (!value || !['"', "'", "`"].includes(value[0] ?? "")) return undefined;
		const end = skipString(value, 0);
		return end === value.length - 1 ? value.slice(1, -1) : undefined;
	};
	const property = (object: string, name: string): string | undefined => {
		const body = object.trim();
		if (!body.startsWith("{") || !body.endsWith("}")) return undefined;
		for (const entry of splitTopLevel(body.slice(1, -1))) {
			const colon = entry.indexOf(":");
			if (colon >= 0 && entry.slice(0, colon).trim() === name) return entry.slice(colon + 1).trim();
		}
		return undefined;
	};
	const calls: Call[] = [];
	let sequence = 0;
	for (let i = 0; i < program.length; i++) {
		const char = program[i];
		if (char === '"' || char === "'" || char === "`") {
			i = skipString(program, i);
			continue;
		}
		if (char === "/" && (program[i + 1] === "/" || program[i + 1] === "*")) {
			i = skipComment(program, i);
			continue;
		}
		const match = program.slice(i).match(/^(tool|infer|decide|aux|all|sequence|yard)\s*\(/);
		if (!match || (i > 0 && /[\w$]/.test(program[i - 1] ?? ""))) continue;
		const kind = match[1] ?? "";
		const open = i + match[0].length - 1;
		const end = balanced(program, open, "(", ")");
		const args = splitTopLevel(program.slice(open + 1, end));
		const literal = stringValue(args[0]);
		const options = args[1];
		const detail =
			kind === "tool"
				? { args: options?.trim().startsWith("{") ? options : "dynamic" }
				: kind === "infer"
					? {
							prompt: stringValue(property(options ?? "", "prompt")) ?? "dynamic",
							schema: property(options ?? "", "schema") ?? "dynamic",
						}
					: kind === "decide"
						? { input: property(options ?? "", "questions") ?? "dynamic" }
						: kind === "aux"
							? { instructions: stringValue(args[1]) ?? "dynamic" }
							: undefined;
		const node =
			kind === "tool"
				? ({ kind: "tool", name: literal ?? "tool (dynamic)" } as const)
				: kind === "infer"
					? ({ kind: "inference", model: literal ?? "infer (dynamic)" } as const)
					: kind === "decide"
						? ({ kind: "decision", model: literal ?? "decide (dynamic)" } as const)
						: kind === "aux"
							? ({ kind: "tool", name: literal ? `aux: ${literal}` : "aux (dynamic)" } as const)
							: kind === "yard"
								? ({ kind: "run", depth: 1 } as const)
								: ({ kind: kind as "all" | "sequence" } as const);
		calls.push({
			kind,
			start: i,
			open,
			end,
			args,
			id: `${runId}:static:${++sequence}`,
			node,
			detail,
		});
		i = open;
	}
	// Preserve offsets while hiding comments, strings, templates, and regex literals from
	// the lightweight discovery passes below. Calls are scanned separately above.
	const lexical = (() => {
		const chars = program.split("");
		const hide = (from: number, to: number) => {
			for (let i = from; i <= to; i++) if (chars[i] !== "\n") chars[i] = " ";
		};
		for (let i = 0; i < program.length; i++) {
			if (['"', "'", "`"].includes(program[i] ?? "")) {
				const end = skipString(program, i);
				hide(i, end);
				i = end;
				continue;
			}
			if (program[i] === "/" && (program[i + 1] === "/" || program[i + 1] === "*")) {
				const end = skipComment(program, i);
				hide(i, end);
				i = end;
				continue;
			}
			if (program[i] === "/") {
				const before = program.slice(0, i).trimEnd().at(-1);
				if (!before || "=(:,[!{;".includes(before)) {
					let end = i + 1;
					for (; end < program.length; end++) {
						if (program[end] === "\\") {
							end++;
							continue;
						}
						if (program[end] === "/") break;
					}
					hide(i, end);
					i = end;
				}
			}
		}
		return chars.join("");
	})();
	const containers = new Set(["all", "sequence"]);
	const assignmentSources = new Map<
		string,
		Array<{ source: string; start: number; scopeStart: number; scopeEnd: number }>
	>();
	const assignmentPattern = /\bconst\s+([A-Za-z_$][\w$]*)\s*=/g;
	const scopeFor = (position: number) => {
		const opening = lexical.lastIndexOf("{", position);
		return {
			scopeStart: opening,
			scopeEnd: opening < 0 ? lexical.length : balanced(lexical, opening, "{", "}"),
		};
	};
	for (const match of lexical.matchAll(assignmentPattern)) {
		const name = match[1];
		if (!name || match.index === undefined) continue;
		const start = match.index + match[0].length;
		const valueStart = start + (program.slice(start).search(/\S/) || 0);
		const end =
			program[valueStart] === "["
				? balanced(program, valueStart, "[", "]") + 1
				: (() => {
						let cursor = valueStart;
						for (; cursor < program.length; cursor++)
							if (program[cursor] === ";" || program[cursor] === "\n") break;
						return cursor;
					})();
		const scope = scopeFor(match.index);
		const bindings = assignmentSources.get(name) ?? [];
		bindings.push({ source: program.slice(start, end), start, ...scope });
		assignmentSources.set(name, bindings);
	}
	const callAt = (position: number) => calls.find((call) => call.start === position);
	const firstPosition = (source: string, base: number) => {
		const offset = source.search(/\S/);
		return offset < 0 ? -1 : base + offset;
	};
	const callsInArray = (source: string, base: number): Call[] | undefined => {
		const trimmed = source.trim();
		if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return undefined;
		const opening = source.indexOf("[");
		const closing = source.lastIndexOf("]");
		const body = source.slice(opening + 1, closing);
		if (/\.map\s*\(|\.flatMap\s*\(|\.filter\s*\(|\.reduce\s*\(|\.\.\./.test(body)) return undefined;
		const start = base + opening;
		const end = base + closing;
		const candidates = calls.filter(
			(call) =>
				call.start > start &&
				call.end < end &&
				["tool", "infer", "decide", "aux", "all", "sequence", "yard"].includes(call.kind),
		);
		return candidates.filter(
			(call) =>
				!candidates.some(
					(other) => other !== call && other.start < call.start && other.end >= call.end,
				),
		);
	};
	const dynamicCall = (parent: Call): Call => ({
		kind: "dynamic",
		start: parent.end,
		open: parent.end,
		end: parent.end,
		args: [],
		id: `${parent.id}:dynamic`,
		node: { kind: "tool", name: "Dynamic effect region" },
	});
	const adopted = new Map<string, Call[]>();
	for (const container of calls.filter((call) => containers.has(call.kind))) {
		const argument = container.args[0] ?? "";
		const argumentBase = container.open + 1;
		let members = callsInArray(argument, argumentBase);
		if (!members && /^[A-Za-z_$][\w$]*$/.test(argument.trim())) {
			const assigned = assignmentSources
				.get(argument.trim())
				?.filter(
					(binding) =>
						binding.start < container.start &&
						binding.scopeStart <= container.start &&
						binding.scopeEnd >= container.start,
				)
				.at(-1);
			if (assigned) members = callsInArray(assigned.source, assigned.start);
		}
		adopted.set(container.id, members ?? [dynamicCall(container)]);
	}
	const resolvedYield = (expression: string, base: number): Call | undefined => {
		let value = expression.trim();
		let valueBase = base + expression.indexOf(value);
		while (value.startsWith("(") && value.endsWith(")")) {
			value = value.slice(1, -1).trim();
			valueBase = base + expression.indexOf(value);
		}
		const position = firstPosition(value, valueBase);
		const direct = callAt(position);
		if (direct) return direct;
		if (!/^[A-Za-z_$][\w$]*$/.test(value)) return undefined;
		const assigned = assignmentSources
			.get(value)
			?.filter(
				(binding) => binding.start < base && binding.scopeStart <= base && binding.scopeEnd >= base,
			)
			.at(-1);
		return assigned ? callAt(firstPosition(assigned.source, assigned.start)) : undefined;
	};
	const yielded: Call[] = [];
	const yieldRegions = new Map<string, Call>();
	const controlFor = (position: number): { key: string; label: string } | undefined => {
		const before = lexical.slice(0, position);
		const controls: Array<[RegExp, string]> = [
			[/\b(if|else)\b/g, "Conditional"],
			[/\b(for|while)\b/g, "Loop"],
			[/\b(try|catch|finally)\b/g, "Try"],
		];
		for (const [pattern, label] of controls) {
			const matches = [...before.matchAll(pattern)];
			const last = matches.at(-1);
			if (last?.index !== undefined) {
				const open = lexical.indexOf("{", last.index);
				const close = open < 0 ? -1 : balanced(lexical, open, "{", "}");
				if (open >= 0 && close >= position) {
					const key =
						label === "Conditional"
							? `${label}:${before.lastIndexOf("if", last.index)}`
							: `${label}:${last.index}`;
					return { key, label };
				}
			}
		}
		return undefined;
	};
	for (const match of lexical.matchAll(/\byield\b/g)) {
		if (match.index === undefined) continue;
		let start = match.index + match[0].length;
		while (/\s/.test(lexical[start] ?? "")) start++;
		let end = start;
		for (; end < lexical.length; end++) if (lexical[end] === ";" || lexical[end] === "\n") break;
		const resolved = resolvedYield(program.slice(start, end), start) ?? {
			kind: "dynamic",
			start,
			open: start,
			end,
			args: [],
			id: `${runId}:dynamic:${match.index}`,
			node: { kind: "tool", name: "Dynamic effect region" } as const,
		};
		const control = controlFor(match.index);
		if (!control) {
			yielded.push(resolved);
			continue;
		}
		let region = yieldRegions.get(control.key);
		if (!region) {
			region = {
				kind: "dynamic",
				start: match.index,
				open: match.index,
				end: match.index,
				args: [],
				id: `${runId}:region:${control.key}`,
				node: { kind: "tool", name: `${control.label} (dynamic)` },
			};
			yieldRegions.set(control.key, region);
			yielded.push(region);
		}
		const members = adopted.get(region.id) ?? [];
		members.push(resolved);
		adopted.set(region.id, members);
	}
	const included = new Map<string, Call>();
	const include = (call: Call) => {
		if (included.has(call.id)) return;
		included.set(call.id, call);
		for (const child of adopted.get(call.id) ?? []) include(child);
	};
	for (const call of yielded) include(call);
	const selected = [...included.values()];
	const parentFor = (call: Call) =>
		[...adopted.entries()]
			.map(([id, members]) => ({ id, members }))
			.find(({ members }) => members.some((member) => member.id === call.id))?.id;
	const executionParents = new Map<string, string | null>();
	let previous = root.id;
	for (const call of yielded) {
		executionParents.set(call.id, previous);
		previous = call.id;
	}
	for (const container of selected.filter((call) => containers.has(call.kind))) {
		const members = adopted.get(container.id) ?? [];
		if (container.kind === "sequence") {
			let prior: string | null = null;
			for (const member of members) {
				executionParents.set(member.id, prior);
				prior = member.id;
			}
		} else for (const member of members) executionParents.set(member.id, null);
	}
	const nodes = [
		root,
		...selected.map((call, index) => {
			const parentId = parentFor(call) ?? root.id;
			return {
				id: call.id,
				parentId,
				node: call.node,
				detail: call.detail,
				construct: containers.has(call.kind) ? (call.kind as "all" | "sequence") : undefined,
				phase: "unknown" as const,
				seq: index + 1,
				startSeq: index + 1,
				effectKey: effectKeyFor(call.node),
				executionParentId: executionParents.get(call.id) ?? null,
			};
		}),
	];
	if (selected.length === 0 && /\byield\b/.test(lexical))
		nodes.push({
			id: `${runId}:dynamic`,
			parentId: root.id,
			node: { kind: "tool", name: "Dynamic effect region" },
			phase: "unknown",
			seq: 1,
			startSeq: 1,
			effectKey: effectKeyFor({ kind: "tool", name: "Dynamic effect region" }),
			executionParentId: root.id,
		});
	return nodes;
}
/**
 * Runtime nodes from a persisted `metadata.yard_execution` snapshot (#539). A
 * node that never reported a terminal event (e.g. an abandoned branch) is
 * `settled`: the run ended, so it is not still running.
 */
function nodesFromSnapshot(snapshot: YardExecutionSnapshot): YardNodeState[] {
	return snapshot.nodes.map((node) => ({
		id: node.id,
		parentId: node.parent_id,
		node: node.node,
		phase: node.phase === "started" ? "settled" : node.phase,
		seq: node.seq,
		startSeq: node.start_seq,
		runtimeId: node.id,
		...(node.summary !== undefined && { summary: node.summary }),
		...(node.started_at !== undefined && { startedAt: node.started_at }),
		...(node.finished_at !== undefined && { finishedAt: node.finished_at }),
		...(node.input_preview !== undefined && { inputPreview: node.input_preview }),
		...(node.result_preview !== undefined && { resultPreview: node.result_preview }),
		...(node.aux_thread_id !== undefined && { threadId: node.aux_thread_id }),
	}));
}

function usageElapsedMs(result: YardResult | undefined): number | undefined {
	const usage = result?.usage;
	if (typeof usage !== "object" || usage === null) return undefined;
	const elapsed = (usage as { elapsed_ms?: unknown }).elapsed_ms;
	return typeof elapsed === "number" && Number.isFinite(elapsed) && elapsed >= 0
		? elapsed
		: undefined;
}

/**
 * Failure message for a legacy (pre-#539) Yard tool_result, or `null` when the
 * run succeeded. A failed root run persisted `Error: …` content; the row's
 * non-zero `exit_code` is the same signal when the dispatcher recorded one.
 */
function legacyFailureMessage(message: YardMessageLike): string | null {
	const content = message.content.trimStart();
	const exitFailed = typeof message.exit_code === "number" && message.exit_code !== 0;
	if (!content.startsWith("Error:") && !exitFailed) return null;
	const text = content.replace(/^Error:\s*/, "").trim();
	return (text.length > 0 ? text : "Yard run failed").slice(0, 500);
}

/**
 * Rebuilds completed runs from durable rows. The persisted runtime snapshot on
 * the tool_result's metadata (#539) is authoritative; rows written before it
 * existed fall back to static program topology, timed by `usage.elapsed_ms`.
 */
export function reconstructCompletedYardExecutions(
	messages: YardMessageLike[],
): YardTreeSnapshot[] {
	const results = new Map<string, YardMessageLike>();
	for (const message of messages)
		if (message.role === "tool_result" && message.tool_name)
			results.set(message.tool_name, message);
	const completed: YardTreeSnapshot[] = [];
	for (const message of messages) {
		if (message.role !== "tool_call") continue;
		const blocks = parseJson(message.content);
		if (!Array.isArray(blocks)) continue;
		for (const block of blocks as ToolUse[]) {
			if (block?.name !== "yard" || typeof block.id !== "string") continue;
			const resultMessage = results.get(block.id);
			if (!resultMessage) continue;
			const parsedResult = parseLeadingJsonValue(resultMessage.content);
			const result = parsedResult?.value as YardResult | undefined;
			const snapshot = readYardExecutionSnapshot(resultMessage.metadata);
			const traceId =
				snapshot?.trace_id ?? (typeof result?.trace_id === "string" ? result.trace_id : block.id);
			const input = block.input as { program?: unknown } | undefined;
			const programPreview = typeof input?.program === "string" ? input.program : undefined;
			const resultPreview = parsedResult?.tail
				? resultMessage.content
				: result?.result === undefined
					? resultMessage.content
					: JSON.stringify(result.result);
			if (snapshot) {
				const root = snapshot.nodes.find((node) => node.id === snapshot.run_id);
				completed.push({
					traceId,
					runId: snapshot.run_id,
					phase: snapshot.phase,
					programPreview,
					...(root?.input_preview !== undefined && { inputPreview: root.input_preview }),
					resultPreview,
					...(snapshot.summary !== undefined && { summary: snapshot.summary }),
					toolCallId: block.id,
					startedAt: snapshot.started_at ?? message.created_at,
					finishedAt: snapshot.finished_at ?? resultMessage.created_at,
					nodes: nodesFromSnapshot(snapshot),
				});
				continue;
			}
			// Legacy row: the tool_call and tool_result persist together after the
			// run returns, so their created_at gap is not the run's duration.
			const elapsedMs = usageElapsedMs(result);
			const finishedMs = resultMessage.created_at ? Date.parse(resultMessage.created_at) : NaN;
			const startedAt =
				elapsedMs !== undefined && Number.isFinite(finishedMs)
					? new Date(finishedMs - elapsedMs).toISOString()
					: message.created_at;
			// Without a snapshot, the error content and exit status are the only
			// record that the run failed (#564); which effect failed stays unknown.
			const failure = legacyFailureMessage(resultMessage);
			completed.push({
				traceId,
				runId: traceId,
				phase: failure === null ? "completed" : "failed",
				programPreview,
				resultPreview,
				...(failure !== null && { summary: failure }),
				toolCallId: block.id,
				startedAt,
				finishedAt: resultMessage.created_at,
				nodes: extractYardProgramTopology(programPreview, traceId).map((node) => {
					const isRoot = node.node.kind === "run" && node.parentId === null;
					if (failure !== null && isRoot) {
						return { ...node, phase: "failed" as const, summary: failure };
					}
					// A durable result proves the run settled, not which effects succeeded.
					return { ...node, phase: "settled" as const };
				}),
			});
		}
	}
	return completed;
}

/**
 * Replaces an incomplete live replay with program-derived stable ids, carrying the
 * lifecycle state over by effect identity. This makes an arriving persisted program
 * improve a live card without making nodes jump to new runtime ids.
 */
function enrichLiveTopology(tree: YardTreeSnapshot, program: string): YardTreeSnapshot {
	const staticNodes = extractYardProgramTopology(program, tree.runId);
	const nodes = new Map(staticNodes.map((node) => [node.id, node]));
	const runtimeToStatic = new Map<string, string>();
	for (const runtime of tree.nodes) {
		const target =
			(runtime.node.kind === "run" && runtime.parentId === null
				? staticNodes.find((node) => node.node.kind === "run" && node.parentId === null)
				: staticNodes.find(
						(node) => node.phase === "unknown" && effectMatches(node, { node: runtime.node }),
					)) ?? undefined;
		if (!target) continue;
		runtimeToStatic.set(runtime.id, target.id);
		nodes.set(target.id, {
			...target,
			phase: runtime.phase,
			seq: runtime.seq,
			startSeq: target.startSeq,
			summary: runtime.summary ?? target.summary,
			startedAt: runtime.startedAt,
			finishedAt: runtime.finishedAt,
			runtimeId: runtime.runtimeId,
		});
	}
	// Preserve dynamic runtime regions the tolerant extractor cannot prove statically.
	for (const runtime of tree.nodes) {
		if (runtimeToStatic.has(runtime.id)) continue;
		nodes.set(runtime.id, {
			...runtime,
			parentId: runtime.parentId
				? (runtimeToStatic.get(runtime.parentId) ?? `${tree.runId}:root`)
				: null,
		});
	}
	return {
		...tree,
		programPreview: program,
		nodes: snapshotNodes(nodes),
	};
}

function hasRuntimeEffects(tree: YardTreeSnapshot): boolean {
	return tree.nodes.some(
		(node) => node.runtimeId !== undefined && !(node.node.kind === "run" && node.parentId === null),
	);
}

/** Message-derived terminal topology supersedes transient trace state for that run. */
export function reconcileYardExecutions(
	state: YardExecutionState,
	messages: YardMessageLike[],
): YardExecutionState {
	// A run's start time is the live root's `started_at`, not the persisted
	// tool_call's `created_at`; keep it so the run-start anchor stays put (#365).
	const priorStart = new Map<string, string>();
	// Runtime lifecycle is the truth about which effects ran; the durable program
	// only proves the run settled. Keep observed runtime nodes when we have them.
	const priorRuntime = new Map<string, YardTreeSnapshot>();
	for (const tree of [...state.completed, ...state.live.values()]) {
		if (tree.startedAt) priorStart.set(tree.traceId, tree.startedAt);
		if (hasRuntimeEffects(tree)) priorRuntime.set(tree.traceId, tree);
	}
	const reconstructed = reconstructCompletedYardExecutions(messages).map((tree) => {
		const startedAt = priorStart.get(tree.traceId);
		const runtime = priorRuntime.get(tree.traceId);
		const merged = runtime
			? {
					...tree,
					phase: runtime.phase === "failed" ? ("failed" as const) : tree.phase,
					finishedAt: runtime.finishedAt ?? tree.finishedAt,
					inputPreview: runtime.inputPreview ?? tree.inputPreview,
					nodes: runtime.nodes,
				}
			: tree;
		return startedAt && startedAt !== merged.startedAt ? { ...merged, startedAt } : merged;
	});
	const programsByCallId = new Map<string, string>();
	for (const message of messages) {
		if (message.role !== "tool_call") continue;
		const blocks = parseJson(message.content);
		if (!Array.isArray(blocks)) continue;
		for (const block of blocks as ToolUse[]) {
			const input = block.input as { program?: unknown } | undefined;
			if (
				block.name === "yard" &&
				typeof block.id === "string" &&
				typeof input?.program === "string"
			)
				programsByCallId.set(block.id, input.program);
		}
	}
	const traceIds = new Set(reconstructed.map((tree) => tree.traceId));
	const live = new Map(state.live);
	let changed = false;
	for (const [traceId, tree] of state.live) {
		if (traceIds.has(traceId)) {
			live.delete(traceId);
			changed = true;
			continue;
		}
		const program = tree.toolCallId ? programsByCallId.get(tree.toolCallId) : undefined;
		if (!program || tree.programPreview === program) continue;
		live.set(traceId, enrichLiveTopology(tree, program));
		changed = true;
	}
	if (reconstructed.length === 0 && !changed) return state;

	return {
		...state,
		live,
		completed: [...state.completed.filter((tree) => !traceIds.has(tree.traceId)), ...reconstructed],
		seenTerminalRoots: new Set([...state.seenTerminalRoots, ...traceIds]),
	};
}
