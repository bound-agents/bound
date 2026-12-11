import { formatYardValue } from "@bound/shared/yard-format";
import { Text } from "ink";
import type React from "react";
import type { YardTreeSnapshot } from "../hooks/useYardExecutions";
import { tokens } from "../theme";
import { formatDuration } from "../util/transcript";
import {
	effectLabel,
	elapsedMs,
	isYardStructure,
	oneLine,
	phaseColor,
	phaseGlyph,
} from "../util/yard-inspector";
import { HighlightedCodeBlock } from "./HighlightedCode";
import { StripeBox } from "./MessageBlock";

export interface YardExecutionCardProps {
	tree: YardTreeSnapshot;
	running?: boolean;
	/**
	 * Terminal width, threaded from ChatView like MessageBlock's
	 * `terminalColumns`. The wrapper NEEDS an explicit width: the previous
	 * rounded-border Box had none, so Yoga sized it to intrinsic content
	 * width and the terminal soft-wrapped the overflow at column 0 —
	 * shattering the border (screenshot regression, 2026-08-16). StripeBox's
	 * whole contract is that content wraps INSIDE the stripe when width is
	 * pinned.
	 */
	terminalColumns?: number;
	/**
	 * Fullscreen (#406): the Yard/aux Inspector overlay (Ctrl+O) can show the
	 * full program, every effect's args/output, and aux threads. The card
	 * then previews long sections (program head, payload head) with a
	 * `Ctrl+O to inspect` pointer instead of rendering them whole — nothing
	 * is a dead end because the inspector holds the untruncated text.
	 */
	inspectable?: boolean;
}

/** Program rows shown on an inspectable (fullscreen) card. */
const INSPECTABLE_PROGRAM_ROWS = 8;
/** Payload (input/result) rows shown on an inspectable (fullscreen) card. */
const INSPECTABLE_PAYLOAD_ROWS = 12;
const INSPECT_HINT = "Ctrl+O to inspect";

/**
 * Yard's lifecycle events carry previews up to 4,000 chars INCLUDING
 * newlines (yard.ts `preview()`). While `running`, the card redraws on every
 * event, so every preview and summary is clamped to one bounded line. A
 * COMPLETED card is stable, so it shows the full previews (the flat 160-char
 * elide hid the run's actual input and result). Leaf summaries stay clamped on both — the full values
 * live in the persisted yard tool_call/tool_result rows.
 */
const LINE_CLAMP = 160;

/**
 * Rows of generator source shown on the LIVE card. The program is the best
 * signal of what a run is doing while it works, but the live card sits in
 * Ink's dynamic region where height is a budget — show the head and elide
 * the rest; the committed card renders the full source.
 */
const LIVE_PROGRAM_ROWS = 6;

type NodeState = YardTreeSnapshot["nodes"][number];

/** Kind → label color, so tool / inference / decision / nested-run rows read apart. */
function kindColor(node: NodeState): string | undefined {
	switch (node.node.kind) {
		case "run":
		case "all":
		case "sequence":
			return tokens.nodeRun;
		case "tool":
			return tokens.nodeTool;
		case "inference":
			return tokens.nodeInference;
		case "decision":
			return tokens.nodeDecision;
	}
}

/**
 * Rendered with the same magnitude grading MessageBlock uses for tool
 * results — dim under 10s, yellow to a minute, red beyond — so the one slow
 * effect pops out of a wall of green rows without reading every number.
 */
function DurationFragment({ ms }: { ms: number }): React.ReactElement {
	const color =
		ms >= 60_000 ? tokens.durationCritical : ms >= 10_000 ? tokens.durationCaution : undefined;
	return color ? (
		<Text color={color}> · {formatDuration(ms)}</Text>
	) : (
		<Text dimColor> · {formatDuration(ms)}</Text>
	);
}

/** `✓3 ✗1 ◌2` status tally over effects (structure nodes excluded); zero buckets are omitted. */
function StatusTally({ nodes }: { nodes: readonly NodeState[] }): React.ReactElement | null {
	const counts = { completed: 0, failed: 0, started: 0 };
	for (const node of nodes) if (!isYardStructure(node)) counts[node.phase]++;
	const parts = (["completed", "failed", "started"] as const).filter((p) => counts[p] > 0);
	if (parts.length === 0) return null;
	return (
		<>
			{parts.map((phase) => (
				<Text key={phase} color={phaseColor(phase)}>
					{" "}
					{phaseGlyph(phase)}
					{counts[phase]}
				</Text>
			))}
		</>
	);
}

/**
 * Same-label leaf siblings at or above this count pack into ONE dense row
 * (`label ×N` + a per-member glyph cluster in dispatch order). Scatter-
 * gather fan-outs dispatch the same aux specialist across every partition;
 * one row per member wasted the horizontal axis and grew the card
 * vertically without adding information.
 */
const GROUP_THRESHOLD = 3;

type DisplayRow =
	| { key: string; kind: "node"; node: NodeState; prefix: string }
	| { key: string; kind: "wave"; nodes: NodeState[]; prefix: string }
	| { key: string; kind: "group"; nodes: NodeState[]; prefix: string }
	| { key: string; kind: "fail-detail"; node: NodeState; index: number; prefix: string }
	| { key: string; kind: "overflow"; count: number };

type Unit = { node: NodeState } | { group: NodeState[] } | { wave: NodeState[] };

/**
 * Split dispatch-ordered siblings into concurrency waves. A sibling joins the
 * current wave when it started while a wave member was still running —
 * either the member has no finish yet, or the sibling's start precedes the
 * member's finish. That is exactly what an `all([...])` (or any concurrent
 * fan-out) looks like on the lifecycle stream, and a `sequence` reads as
 * one-member waves, so the grouping is derived from runtime truth rather
 * than parsed out of the program.
 */
function splitWaves(children: readonly NodeState[]): NodeState[][] {
	const waves: NodeState[][] = [];
	let current: NodeState[] = [];
	let openUntil = Number.NEGATIVE_INFINITY;
	let stillRunning = false;
	for (const child of children) {
		const start = child.startedAt ? Date.parse(child.startedAt) : Number.NaN;
		const overlaps =
			current.length > 0 && (stillRunning || (Number.isFinite(start) && start < openUntil));
		if (!overlaps && current.length > 0) {
			waves.push(current);
			current = [];
			openUntil = Number.NEGATIVE_INFINITY;
			stillRunning = false;
		}
		current.push(child);
		if (child.finishedAt) {
			const end = Date.parse(child.finishedAt);
			if (Number.isFinite(end)) openUntil = Math.max(openUntil, end);
		} else if (child.phase === "started") {
			stillRunning = true;
		}
	}
	if (current.length > 0) waves.push(current);
	return waves;
}

/**
 * Flatten the execution tree into display rows via a depth-first walk from
 * the tree root. Each sibling list splits into concurrency waves: a
 * multi-member wave renders a `∥ parallel ×N` header with its members
 * indented beneath, a single-member wave renders its node directly. Inside a
 * wave, same-label leaves (the scatter-gather fan-out shape) pack into one
 * dense group row; failed members keep an indexed detail row so the dense
 * form never hides a failure reason. Nested yard() runs are interior nodes
 * whose subtrees indent beneath them. The tree ROOT run is the card header.
 *
 * Defensive: nodes whose parent chain never reaches the root (out-of-order
 * delivery edge cases) are appended flat at the end rather than dropped,
 * so the card never silently hides work.
 */
function flattenTree(tree: YardTreeSnapshot): DisplayRow[] {
	const childrenOf = new Map<string, NodeState[]>();
	for (const node of tree.nodes) {
		if (node.parentId === null) continue;
		const siblings = childrenOf.get(node.parentId);
		if (siblings) siblings.push(node);
		else childrenOf.set(node.parentId, [node]);
	}

	const rows: DisplayRow[] = [];
	const visited = new Set<string>();

	const groupUnits = (members: readonly NodeState[]): Unit[] => {
		const byLabel = new Map<string, NodeState[]>();
		for (const member of members) {
			if (childrenOf.has(member.id)) continue;
			const lbl = effectLabel(member);
			const group = byLabel.get(lbl);
			if (group) group.push(member);
			else byLabel.set(lbl, [member]);
		}
		const units: Unit[] = [];
		const placed = new Set<string>();
		for (const member of members) {
			const group = childrenOf.has(member.id) ? undefined : byLabel.get(effectLabel(member));
			if (group && group.length >= GROUP_THRESHOLD) {
				const lbl = effectLabel(member);
				if (!placed.has(lbl)) {
					placed.add(lbl);
					units.push({ group });
				}
			} else {
				units.push({ node: member });
			}
		}
		return units;
	};

	const emit = (units: readonly Unit[], indent: string): void => {
		units.forEach((unit, i) => {
			const last = i === units.length - 1;
			const branch = `${indent}${last ? "└─" : "├─"} `;
			const cont = `${indent}${last ? "   " : "│  "}`;
			if ("wave" in unit) {
				rows.push({
					key: `wave:${unit.wave[0].id}`,
					kind: "wave",
					nodes: unit.wave,
					prefix: branch,
				});
				emit(groupUnits(unit.wave), cont);
			} else if ("group" in unit) {
				for (const member of unit.group) visited.add(member.id);
				rows.push({
					key: `group:${unit.group[0].id}`,
					kind: "group",
					nodes: unit.group,
					prefix: branch,
				});
				unit.group.forEach((member, idx) => {
					if (member.phase === "failed" && member.summary) {
						rows.push({
							key: `fail:${member.id}`,
							kind: "fail-detail",
							node: member,
							index: idx + 1,
							prefix: cont,
						});
					}
				});
			} else {
				visited.add(unit.node.id);
				rows.push({ key: unit.node.id, kind: "node", node: unit.node, prefix: branch });
				walk(unit.node.id, cont);
			}
		});
	};

	const walk = (parentId: string, indent: string): void => {
		const children = (childrenOf.get(parentId) ?? []).filter((c) => !visited.has(c.id));
		for (const child of children) visited.add(child.id);
		const units = splitWaves(children).flatMap((wave): Unit[] =>
			wave.length === 1 ? [{ node: wave[0] }] : [{ wave }],
		);
		emit(units, indent);
	};

	const root = tree.nodes.find((node) => node.parentId === null);
	if (root) {
		visited.add(root.id);
		walk(root.id, "");
	}
	for (const node of tree.nodes) {
		if (!visited.has(node.id)) rows.push({ key: node.id, kind: "node", node, prefix: "" });
	}
	return rows;
}

/** min–max elapsed across members that have both instants, or null. */
function durationRange(nodes: readonly NodeState[]): string | null {
	const values = nodes
		.map((node) => elapsedMs(node.startedAt, node.finishedAt))
		.filter((ms): ms is number => ms !== null);
	if (values.length === 0) return null;
	const min = Math.min(...values);
	const max = Math.max(...values);
	return min === max ? formatDuration(max) : `${formatDuration(min)}–${formatDuration(max)}`;
}

/** Concise one-line outcome for a leaf row: error on failure, else summary or result head. */
function nodeDetail(node: NodeState): { text: string; failed: boolean } | null {
	if (node.phase === "failed") {
		return node.summary ? { text: oneLine(node.summary), failed: true } : null;
	}
	if (node.summary) return { text: oneLine(node.summary), failed: false };
	if (node.phase === "completed" && node.resultPreview) {
		return { text: `→ ${oneLine(node.resultPreview, 100)}`, failed: false };
	}
	return null;
}

/** Head of `text` capped at `rows` lines, plus how many lines were held back. */
function headLines(text: string, rows: number): { head: string; hidden: number } {
	const lines = text.split("\n");
	if (lines.length <= rows) return { head: text, hidden: 0 };
	return { head: lines.slice(0, rows).join("\n"), hidden: lines.length - rows };
}

/** `… +N more lines` elide line, pointing at the inspector when one exists. */
function moreHint(hidden: number, unit: string, inspectable: boolean): React.ReactElement {
	return (
		<Text dimColor>
			… +{hidden} more {unit}
			{inspectable ? ` · ${INSPECT_HINT}` : ""}
		</Text>
	);
}

/**
 * Renders a Yard execution tree as a transcript turn. Uses the SAME
 * StripeBox wrapper as message/alert blocks — a magenta left stripe with an
 * explicit width — so long previews wrap inside the stripe with the exact
 * wrapping semantics every other turn already has.
 *
 * Layout (#406): header (phase, effect count, duration, status tally), the
 * syntax-highlighted program, the input, a hierarchical execution view of
 * the runtime node tree (concurrency waves, nested runs, per-effect status,
 * duration, and one-line outcome), then the result.
 */
export function YardExecutionCard({
	tree,
	running = false,
	terminalColumns = 80,
	inspectable = false,
}: YardExecutionCardProps): React.ReactElement {
	const programLines = tree.programPreview ? tree.programPreview.split("\n") : [];
	// Program head budget: a live card keeps a short head; an inspectable
	// card previews a longer head and points at the inspector; any other
	// completed card renders it whole.
	const programRows = inspectable
		? INSPECTABLE_PROGRAM_ROWS
		: running
			? LIVE_PROGRAM_ROWS
			: Number.POSITIVE_INFINITY;
	const programShown = Math.min(programLines.length, programRows);
	const programHidden = programLines.length - programShown;
	const rows: DisplayRow[] = flattenTree(tree);
	const effects = tree.nodes.filter((node) => !isYardStructure(node));
	const effectCount = effects.length;
	// Mirrors MessageBlock's stripeWidth computation so Yard turns align
	// with every other turn in the transcript.
	const stripeWidth = Math.max(20, terminalColumns - 1);
	const codeWidth = Math.max(10, stripeWidth - 2);
	// Live card: one bounded line per preview (dynamic-region height safety).
	// Committed card: full text, hard-wrapped by Ink inside the stripe.
	const preview = (text: string): string => (running ? oneLine(text, LINE_CLAMP) : text);
	const previewWrap = running ? ("truncate-end" as const) : ("wrap" as const);
	const treeMs = running ? null : elapsedMs(tree.startedAt, tree.finishedAt);
	// Committed cards format payloads through the same formatter the web UI's
	// YardExecutionPanel uses (formatYardValue, #243), so a Yard result reads
	// identically in both surfaces. Formatting is best-effort, never a gate on
	// content: an unparseable preview falls back to raw wrapped text.
	const formattedInput = !running && tree.inputPreview ? formatYardValue(tree.inputPreview) : null;
	const formattedResult =
		!running && tree.resultPreview ? formatYardValue(tree.resultPreview) : null;
	const formatLang = (f: { isJson: boolean; isJavaScript?: boolean }): string =>
		f.isJavaScript ? "javascript" : f.isJson ? "json" : "text";
	const payload = (text: string): { head: string; hidden: number } =>
		inspectable ? headLines(text, INSPECTABLE_PAYLOAD_ROWS) : { head: text, hidden: 0 };

	const renderPayload = (
		label: string,
		raw: string,
		formatted: ReturnType<typeof formatYardValue> | null,
		labelColor?: string,
	): React.ReactElement => {
		const labelProps = labelColor ? { color: labelColor } : { dimColor: true };
		if (running || formatted === null || (!formatted.isJson && !formatted.isJavaScript)) {
			const { head, hidden } = running ? { head: raw, hidden: 0 } : payload(raw);
			return (
				<>
					<Text wrap={previewWrap}>
						<Text {...labelProps}>{label} · </Text>
						{preview(head)}
					</Text>
					{hidden > 0 ? moreHint(hidden, "lines", inspectable) : null}
				</>
			);
		}
		const { head, hidden } = payload(formatted.display);
		return (
			<>
				<Text {...labelProps}>
					{label} · {formatted.hint}
				</Text>
				<HighlightedCodeBlock code={head} lang={formatLang(formatted)} width={codeWidth} />
				{hidden > 0 ? moreHint(hidden, "lines", inspectable) : null}
				{formatted.tail ? <Text dimColor>{formatted.tail}</Text> : null}
			</>
		);
	};

	return (
		<StripeBox color={tokens.yardStripe} width={stripeWidth}>
			<Text wrap="truncate-end">
				<Text color={tokens.yardStripe} bold>
					Yard
				</Text>
				<Text dimColor> · </Text>
				<Text color={running ? tokens.yardRunning : phaseColor(tree.phase)}>
					{running ? "running" : tree.phase}
				</Text>
				<Text dimColor> · </Text>
				{effectCount} {effectCount === 1 ? "effect" : "effects"}
				{treeMs !== null ? <DurationFragment ms={treeMs} /> : null}
				<StatusTally nodes={effects} />
				{inspectable ? <Text dimColor> [{INSPECT_HINT}]</Text> : null}
			</Text>
			{programLines.length > 0 ? (
				<>
					<Text dimColor>program</Text>
					<HighlightedCodeBlock
						code={programLines.slice(0, programShown).join("\n")}
						lang="js"
						width={running && !inspectable ? undefined : codeWidth}
					/>
					{programHidden > 0 ? moreHint(programHidden, "lines", inspectable) : null}
				</>
			) : null}
			{tree.inputPreview ? renderPayload("input", tree.inputPreview, formattedInput) : null}
			{rows.length > 0 ? <Text dimColor>execution</Text> : null}
			{rows.map((row) => {
				if (row.kind === "overflow") {
					return (
						<Text key={row.key} dimColor>
							… +{row.count} more effects{inspectable ? ` · ${INSPECT_HINT}` : ""}
						</Text>
					);
				}
				if (row.kind === "wave") {
					const range = durationRange(row.nodes);
					return (
						<Text key={row.key} wrap="truncate-end">
							<Text dimColor>{row.prefix}</Text>
							<Text color={tokens.nodeRun}>∥ parallel ×{row.nodes.length}</Text>
							<StatusTally nodes={row.nodes} />
							{range ? <Text dimColor> · {range}</Text> : null}
						</Text>
					);
				}
				if (row.kind === "group") {
					const first = row.nodes[0];
					const range = durationRange(row.nodes);
					return (
						<Text key={row.key} wrap="truncate-end">
							<Text dimColor>{row.prefix}</Text>
							<Text color={kindColor(first)}>{effectLabel(first)}</Text>
							<Text dimColor> ×{row.nodes.length} </Text>
							{row.nodes.map((member) => (
								<Text key={member.id} color={phaseColor(member.phase)}>
									{phaseGlyph(member.phase)}
								</Text>
							))}
							{range ? <Text dimColor> · {range}</Text> : null}
						</Text>
					);
				}
				if (row.kind === "fail-detail") {
					return (
						<Text key={row.key} wrap="truncate-end">
							<Text dimColor>{row.prefix}</Text>
							<Text color={tokens.phaseFailed}>✗ #{row.index}</Text>
							<Text dimColor> · {oneLine(row.node.summary ?? "", LINE_CLAMP)}</Text>
						</Text>
					);
				}
				const ms = elapsedMs(row.node.startedAt, row.node.finishedAt);
				const detail = nodeDetail(row.node);
				return (
					<Text key={row.key} wrap="truncate-end">
						<Text dimColor>{row.prefix}</Text>
						<Text color={phaseColor(row.node.phase)}>{phaseGlyph(row.node.phase)}</Text>{" "}
						<Text color={row.node.phase === "failed" ? tokens.phaseFailed : kindColor(row.node)}>
							{effectLabel(row.node)}
						</Text>
						{ms !== null ? <DurationFragment ms={ms} /> : null}
						{detail ? (
							detail.failed ? (
								<Text color={tokens.phaseFailed}> · {detail.text}</Text>
							) : (
								<Text dimColor> · {detail.text}</Text>
							)
						) : null}
					</Text>
				);
			})}
			{!running && tree.resultPreview
				? renderPayload("result", tree.resultPreview, formattedResult, tokens.yardStripe)
				: null}
		</StripeBox>
	);
}
