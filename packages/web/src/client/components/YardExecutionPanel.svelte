<script lang="ts">
	import { formatYardInspectorValue, formatYardValue } from "@bound/shared/yard-format";
	import { tick } from "svelte";
	import type { YardTreeSnapshot } from "../lib/yard-execution";
	import { layoutYardSchematic, type YardSchematicBox } from "../lib/yard-schematic";
	import {
		buildYardTimeline,
		formatDuration,
		type YardTimelineNode,
		type YardTimelineStatus,
		yardProgress,
	} from "../lib/yard-timeline";
	import YardCodeBlock from "./YardCodeBlock.svelte";

	const { tree }: { tree: YardTreeSnapshot } = $props();

	// Running durations tick once a second while the run is live; terminal runs
	// render fixed durations from their recorded timestamps.
	let nowMs = $state(Date.now());
	$effect(() => {
		if (tree.phase !== "started") return;
		nowMs = Date.now();
		const timer = setInterval(() => {
			nowMs = Date.now();
		}, 1000);
		return () => clearInterval(timer);
	});

	const timeline = $derived(buildYardTimeline(tree, nowMs));
	const heading = $derived(tree.phase === "started" ? "Yard execution" : `Yard ${tree.phase}`);
	const counts = $derived(yardProgress(timeline));
	const statusText = $derived(
		tree.phase === "started" ? "Running" : tree.phase === "failed" ? "Failed" : "Complete",
	);
	const result = $derived.by(() => {
		const raw = tree.resultPreview ?? tree.summary;
		return raw ? formatYardValue(raw) : null;
	});
	const program = $derived(
		tree.programPreview ??
			(tree.nodes.find((node) => node.node.kind === "run" && node.parentId === null)?.detail
				?.program as string | undefined),
	);
	const programLines = $derived(program ? program.split("\n").length : 0);

	let expanded = $state<Set<string>>(new Set());
	let announcedStatus = $state("");
	const progressStatus = $derived(
		`Yard execution${tree.phase === "started" ? "" : ` ${tree.phase}`}: ${counts.settled} of ${counts.total} nodes settled; ${counts.running} running; ${counts.failed} failed`,
	);
	$effect(() => {
		const status = progressStatus;
		const timer = setTimeout(() => {
			announcedStatus = status;
		}, 200);
		return () => clearTimeout(timer);
	});

	const detailId = (nodeId: string) => `yard-step-${tree.traceId}-${nodeId}`;
	function toggle(id: string) {
		const next = new Set(expanded);
		if (next.has(id)) next.delete(id);
		else next.add(id);
		expanded = next;
	}
	const allExpanded = $derived(
		timeline.ids.length > 0 && timeline.ids.every((id) => expanded.has(id)),
	);
	function toggleAll() {
		expanded = allExpanded ? new Set() : new Set(timeline.ids);
	}
	function formatSection(key: string, value: string) {
		return formatYardInspectorValue(value, key === "args" || key === "input" ? "args" : key);
	}

	const STATUS_LABEL: Record<YardTimelineStatus, string> = {
		pending: "Pending",
		running: "Running",
		ok: "Complete",
		error: "Failed",
		cancelled: "Cancelled",
		settled: "Settled",
		skipped: "Not run",
	};
	const KIND_ICON: Record<YardTimelineNode["kind"], string> = {
		run: "▣",
		all: "⫴",
		sequence: "⇢",
		aux: "◆",
		infer: "✦",
		decide: "◈",
		tool: "⚙",
		dynamic: "?",
	};
	function countLeaves(node: YardTimelineNode): { done: number; total: number } {
		let done = 0;
		let total = 0;
		for (const child of node.children) {
			if (child.children.length) {
				const inner = countLeaves(child);
				done += inner.done;
				total += inner.total;
			} else {
				total++;
				if (!["pending", "running"].includes(child.status)) done++;
			}
		}
		return { done, total };
	}

	// Schematic (#499): a series-parallel projection of the same runtime tree.
	// Below 640px parallel branches reflow vertically under their junction.
	let narrow = $state(false);
	$effect(() => {
		if (typeof matchMedia !== "function") return;
		const query = matchMedia("(max-width: 640px)");
		narrow = query.matches;
		const onChange = (event: { matches: boolean }) => {
			narrow = event.matches;
		};
		query.addEventListener?.("change", onChange);
		return () => query.removeEventListener?.("change", onChange);
	});
	const schematic = $derived(layoutYardSchematic(timeline.root, narrow ? "stacked" : "wide"));
	let selectedId = $state<string | null>(null);
	let panelEl = $state<HTMLElement | null>(null);

	function boxLabel(box: YardSchematicBox): string {
		const node = box.node;
		const name = node.detailLabel ? `${node.label} ${node.detailLabel}` : node.label;
		const branches = node.kind === "all" ? `, ${node.children.length} parallel branches` : "";
		const duration = node.durationMs !== undefined ? `, ${formatDuration(node.durationMs)}` : "";
		return `${name}${branches}: ${STATUS_LABEL[node.status]}${duration}. Show in inspector`;
	}
	function boxStyle(box: YardSchematicBox): string {
		const width = box.w === null ? `calc(100% - ${box.x}px)` : `${box.w}px`;
		return `left:${box.x}px;top:${box.y}px;width:${width};height:${box.h}px`;
	}
	async function focusStep(id: string) {
		selectedId = id;
		if (!expanded.has(id)) {
			const next = new Set(expanded);
			next.add(id);
			expanded = next;
		}
		await tick();
		const toggleEl = panelEl?.querySelector<HTMLElement>(
			`.yard-timeline .yard-step[data-node-id="${CSS.escape(id)}"] > .step-row > .step-toggle`,
		);
		if (!toggleEl) return;
		toggleEl.focus();
		toggleEl.scrollIntoView?.({ block: "nearest" });
	}
</script>

{#snippet step(node: YardTimelineNode)}
	{@const open = expanded.has(node.id)}
	{@const hasDetail = node.sections.length > 0 || Boolean(node.summary)}
	{@const container = node.kind === "all" || node.kind === "sequence" || node.kind === "run"}
	{@const leaves = container ? countLeaves(node) : null}
	<li
		class="yard-step kind-{node.kind} status-{node.status}"
		class:observed={node.observed}
		data-node-id={node.id}
		data-kind={node.kind}
		data-status={node.status}
	>
		<div class="step-row">
			<button
				type="button"
				class="step-toggle"
				aria-expanded={open}
				aria-controls={detailId(node.id)}
				onclick={() => toggle(node.id)}
			>
				<span class="caret" aria-hidden="true">{open ? "▾" : "▸"}</span>
				<span class="status-dot" aria-hidden="true"></span>
				{#if node.ordinal !== undefined}<span class="ordinal tnum">{node.ordinal}</span>{/if}
				<span class="kind-icon" aria-hidden="true">{KIND_ICON[node.kind]}</span>
				<span class="step-label">{node.label}</span>
				{#if node.detailLabel}<span class="step-detail-label mono">{node.detailLabel}</span>{/if}
				{#if node.kind === "all"}<span class="badge tnum">×{node.children.length}</span>{/if}
				{#if leaves && leaves.total && node.kind !== "run"}<span class="badge tnum"
						>{leaves.done}/{leaves.total}</span
					>{/if}
				<span class="spacer"></span>
				<span class="step-status" aria-label={`Status: ${STATUS_LABEL[node.status]}`}
					>{STATUS_LABEL[node.status]}</span
				>
				{#if node.durationMs !== undefined}<span class="badge duration tnum"
						>{formatDuration(node.durationMs)}</span
					>{/if}
			</button>
			{#if node.threadId}
				<a class="aux-link" href={`#/line/${node.threadId}`} title="Open the aux line"
					>open line ↗</a
				>
			{/if}
		</div>
		{#if open}
			<div class="step-detail" id={detailId(node.id)}>
				{#if !hasDetail}
					<p class="muted">
						{node.observed
							? "No payload was recorded for this step."
							: "This step has not reported runtime events."}
					</p>
				{/if}
				{#each node.sections as section (section.key)}
					{@const formatted = formatSection(section.key, section.value)}
					<div class="detail-field" data-section={section.key}>
						<div class="detail-heading">
							<strong>{section.label}</strong><span>{formatted.hint}</span>
						</div>
						<YardCodeBlock code={formatted.display} lang={formatted.lang} />
						{#if formatted.tail}<p class="detail-tail">{formatted.tail}</p>{/if}
					</div>
				{/each}
				{#if node.startedAt || node.finishedAt}
					<p class="timing mono">
						{#if node.startedAt}started {new Date(node.startedAt).toLocaleTimeString()}{/if}
						{#if node.finishedAt}· finished {new Date(node.finishedAt).toLocaleTimeString()}{/if}
					</p>
				{/if}
			</div>
		{/if}
		{#if node.children.length}
			<ol class="step-children" class:parallel={node.kind === "all"}>
				{#each node.children as child (child.id)}
					{@render step(child)}
				{/each}
			</ol>
		{/if}
	</li>
{/snippet}

<section
	class="yard-execution-panel {tree.phase}"
	aria-labelledby={`yard-title-${tree.traceId}`}
	data-trace-id={tree.traceId}
	bind:this={panelEl}
>
	<header>
		<div class="title-group">
			<span class="eyebrow" id={`yard-title-${tree.traceId}`}>{heading}</span>
			<span class="trace mono">trace {tree.traceId.slice(0, 8)}</span>
		</div>
		<div class="header-right">
			{#if timeline.durationMs !== undefined}<span class="elapsed mono"
					>{formatDuration(timeline.durationMs)}</span
				>{/if}
			<span class="phase-chip" aria-label={`Execution status: ${statusText}`}
				><span aria-hidden="true"></span>{statusText}</span
			>
		</div>
	</header>
	<div class="progress">
		<span>{counts.settled}/{counts.total} nodes settled</span>
		{#if counts.running}<span>{counts.running} running</span>{/if}
		{#if counts.failed}<span class="failure-count">{counts.failed} failed</span>{/if}
		{#if timeline.reconstructed}<span class="reconstructed"
				>reconstructed from program · per-step status not recorded</span
			>{/if}
		<span class="spacer"></span>
		<button type="button" class="link-button" onclick={toggleAll}
			>{allExpanded ? "Collapse all" : "Expand all"}</button
		>
	</div>
	<p class="sr-only" aria-live="polite" aria-atomic="true">{announcedStatus}</p>
	{#if schematic.boxes.length}
		<div class="yard-schematic-scroll">
			<div
				class="yard-schematic mode-{schematic.mode}"
				role="group"
				aria-label="Yard execution schematic"
				data-mode={schematic.mode}
				style={`height:${schematic.height}px;${schematic.width === null ? "" : `width:${schematic.width}px`}`}
			>
				<svg
					class="schematic-wires"
					width={schematic.width ?? "100%"}
					height={schematic.height}
					aria-hidden="true"
					focusable="false"
				>
					{#each schematic.edges as edge (edge.id)}
						<path
							class="wire role-{edge.role} status-{edge.status}"
							class:live={edge.live}
							d={edge.d}
							data-edge-id={edge.id}
						/>
					{/each}
					{#each schematic.markers as marker (marker.id)}
						<g class="settled-mark status-{marker.status}" data-marker-id={marker.id}>
							<path class="tick" d={marker.tick} />
							{#if marker.label}<text class="duration-mark" x={marker.x} y={marker.y}
									>{marker.label}</text
								>{/if}
						</g>
					{/each}
				</svg>
				{#each schematic.boxes as box (box.id)}
					<button
						type="button"
						class="schematic-node role-{box.role} kind-{box.node.kind} status-{box.node.status}"
						class:selected={selectedId === box.id}
						style={boxStyle(box)}
						data-schematic-id={box.id}
						data-status={box.node.status}
						aria-label={boxLabel(box)}
						aria-controls={detailId(box.id)}
						title={box.node.detailLabel ?? box.node.label}
						onclick={() => focusStep(box.id)}
					>
						<span class="status-dot" aria-hidden="true"></span>
						<span class="kind-icon" aria-hidden="true">{KIND_ICON[box.node.kind]}</span>
						{#if box.role === "step"}
							<span class="node-text" aria-hidden="true">
								<span class="node-name">{box.node.detailLabel || box.node.label}</span>
								<span class="node-meta"
									>{box.node.label} · {STATUS_LABEL[
										box.node.status
									]}{#if box.node.durationMs !== undefined}
										· {formatDuration(box.node.durationMs)}{/if}</span
								>
							</span>
						{:else if schematic.mode === "stacked"}
							<span class="node-meta mono" aria-hidden="true"
								>{box.node.label}{box.node.kind === "all" ? ` ×${box.node.children.length}` : ""} · {STATUS_LABEL[
									box.node.status
								]}</span
							>
						{/if}
					</button>
					{#if box.node.threadId}
						<a
							class="schematic-line-link mono"
							href={`#/line/${box.node.threadId}`}
							title="Open the aux line"
							aria-label={`Open line for ${box.node.detailLabel ?? box.node.label}`}
							style={box.w === null
								? `right:4px;top:${box.y + 4}px`
								: `left:${box.x + box.w - 46}px;top:${box.y + 4}px`}>open ↗</a
						>
					{/if}
				{/each}
			</div>
		</div>
	{/if}
	{#if program}
		<details class="yard-program">
			<summary
				><span class="result-title"
					><span class="disclosure-caret" aria-hidden="true">▸</span>Program</span
				><span class="result-hint">{programLines} {programLines === 1 ? "line" : "lines"}</span
				></summary
			>
			<YardCodeBlock
				code={formatYardInspectorValue(program, "program").display}
				lang="javascript"
			/>
		</details>
	{/if}
	<ol class="yard-timeline" aria-label="Yard execution steps">
		{#if timeline.root.children.length}
			{#each timeline.root.children as child (child.id)}
				{@render step(child)}
			{/each}
		{:else}
			<li class="empty muted">
				{tree.phase === "started" ? "Waiting for the first effect…" : "No effects were recorded."}
			</li>
		{/if}
	</ol>
	{#if result}
		<footer>
			<details>
				<summary
					><span class="result-title"
						><span class="disclosure-caret" aria-hidden="true">▸</span>Result</span
					><span class="result-hint">{result.hint}</span></summary
				>
				<YardCodeBlock code={result.display} lang={result.isJson ? "json" : "text"} />
				{#if result.tail}<p class="result-tail">{result.tail}</p>{/if}
			</details>
		</footer>
	{/if}
</section>

<style>
	.yard-execution-panel {
		--state: var(--idle);
		margin: 8px 0 20px;
		border: 1px solid var(--rule-soft);
		background: var(--paper);
		box-shadow: 3px 3px 0 color-mix(in srgb, var(--ink) 9%, transparent);
	}
	.yard-execution-panel.started {
		--state: var(--warn);
	}
	.yard-execution-panel.completed {
		--state: var(--ok);
	}
	.yard-execution-panel.failed {
		--state: var(--err);
	}
	header {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 12px;
		padding: 10px 12px;
		border-bottom: 1px solid var(--rule-soft);
		background: var(--paper-2);
	}
	.title-group,
	.header-right {
		display: flex;
		min-width: 0;
		align-items: baseline;
		gap: 8px;
	}
	.header-right {
		align-items: center;
		flex: 0 0 auto;
	}
	.eyebrow {
		font-size: 11px;
		font-weight: 750;
		letter-spacing: 0.09em;
		text-transform: uppercase;
	}
	.trace,
	.elapsed {
		overflow: hidden;
		color: var(--ink-2);
		font-size: 11px;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.phase-chip {
		display: inline-flex;
		flex: 0 0 auto;
		align-items: center;
		gap: 5px;
		padding: 3px 6px;
		border: 1px solid color-mix(in srgb, var(--state) 55%, var(--rule-soft));
		border-radius: 99px;
		background: color-mix(in srgb, var(--state) 10%, var(--paper));
		color: var(--state);
		font: 700 10px var(--font-body);
		letter-spacing: 0.04em;
		text-transform: uppercase;
	}
	.phase-chip span {
		width: 6px;
		height: 6px;
		border-radius: 50%;
		background: var(--state);
	}
	.started .phase-chip span {
		animation: pulse 1.2s ease-in-out infinite;
	}
	.progress {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 4px 12px;
		padding: 6px 12px;
		border-bottom: 1px solid var(--rule-soft);
		color: var(--ink-2);
		font: 10px var(--font-body);
		font-variant-numeric: tabular-nums;
	}
	.failure-count {
		color: var(--err);
	}
	.reconstructed {
		font-style: italic;
	}
	.spacer {
		flex: 1 1 auto;
	}
	.link-button {
		padding: 0;
		border: 0;
		background: none;
		color: var(--accent);
		cursor: pointer;
		font: inherit;
		text-decoration: underline;
	}
	.yard-program {
		border-bottom: 1px solid var(--rule-soft);
	}
	.yard-timeline,
	.step-children {
		margin: 0;
		padding: 0;
		list-style: none;
	}
	.yard-timeline {
		padding: 8px 12px 10px;
	}
	.step-children {
		margin-left: 10px;
		padding-left: 10px;
		border-left: 1px dashed var(--rule-soft);
	}
	.step-children.parallel {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
		gap: 6px;
		padding-top: 4px;
		border-left: 2px solid color-mix(in srgb, var(--line-4) 60%, var(--rule-soft));
	}
	.step-children.parallel > .yard-step {
		border: 1px solid var(--rule-soft);
		border-radius: 4px;
		background: var(--paper-2);
	}
	.yard-step {
		--step: var(--idle);
		margin: 2px 0;
	}
	.yard-step.status-running {
		--step: var(--warn);
	}
	.yard-step.status-ok {
		--step: var(--ok);
	}
	.yard-step.status-error {
		--step: var(--err);
	}
	.yard-step.status-cancelled {
		--step: var(--ink-2);
	}
	.yard-step.status-pending,
	.yard-step.status-skipped {
		opacity: 0.62;
	}
	.step-row {
		display: flex;
		align-items: center;
		gap: 6px;
	}
	.step-toggle {
		display: flex;
		flex: 1 1 auto;
		min-width: 0;
		align-items: center;
		gap: 6px;
		padding: 5px 6px;
		border: 0;
		border-radius: 3px;
		background: transparent;
		color: var(--ink);
		cursor: pointer;
		font: 12px/1.3 var(--font-body);
		text-align: left;
	}
	.step-toggle:hover {
		background: color-mix(in srgb, var(--step) 8%, transparent);
	}
	.step-toggle:focus-visible,
	.aux-link:focus-visible,
	.link-button:focus-visible {
		outline: 2px solid var(--accent);
		outline-offset: -2px;
	}
	.caret {
		width: 10px;
		color: var(--ink-2);
	}
	.status-dot {
		flex: 0 0 auto;
		width: 8px;
		height: 8px;
		border: 1px solid var(--step);
		border-radius: 50%;
		background: var(--step);
	}
	.status-pending .status-dot,
	.status-skipped .status-dot {
		background: transparent;
	}
	.status-running .status-dot {
		animation: pulse 1.2s ease-in-out infinite;
	}
	.ordinal {
		color: var(--ink-2);
		font-size: 10px;
	}
	.kind-icon {
		color: var(--ink-2);
	}
	.kind-aux .kind-icon {
		color: var(--line-7);
	}
	.kind-infer .kind-icon {
		color: var(--line-9);
	}
	.kind-decide .kind-icon {
		color: var(--line-4);
	}
	.kind-tool .kind-icon {
		color: var(--line-3);
	}
	.step-label {
		font-weight: 700;
	}
	.step-detail-label {
		overflow: hidden;
		min-width: 0;
		color: var(--ink-2);
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.badge {
		flex: 0 0 auto;
		padding: 1px 5px;
		border: 1px solid var(--rule-soft);
		border-radius: 99px;
		color: var(--ink-2);
		font-size: 10px;
	}
	.step-status {
		flex: 0 0 auto;
		color: var(--step);
		font-size: 10px;
		letter-spacing: 0.04em;
		text-transform: uppercase;
	}
	.aux-link {
		flex: 0 0 auto;
		padding: 2px 6px;
		border: 1px solid color-mix(in srgb, var(--line-7) 50%, var(--rule-soft));
		border-radius: 3px;
		color: var(--line-7);
		font-size: 10px;
		text-decoration: none;
	}
	.step-detail {
		margin: 2px 0 6px 22px;
		padding: 6px 8px;
		border-left: 2px solid var(--step);
		background: var(--paper-2);
		color: var(--ink-2);
		font: 11px/1.4 var(--font-body);
	}
	.muted {
		color: var(--ink-2);
		font: 11px var(--font-body);
	}
	.empty {
		padding: 6px;
	}
	.detail-field + .detail-field {
		margin-top: 8px;
	}
	.detail-heading {
		display: flex;
		align-items: baseline;
		justify-content: space-between;
		gap: 12px;
		margin-bottom: 4px;
		color: var(--ink);
		font-size: 10px;
		letter-spacing: 0.07em;
		text-transform: uppercase;
	}
	.detail-heading span {
		overflow: hidden;
		color: var(--ink-2);
		font-weight: 400;
		letter-spacing: 0;
		text-overflow: ellipsis;
		text-transform: none;
		white-space: nowrap;
	}
	.detail-tail,
	.result-tail {
		margin: 0;
		padding: 8px 12px;
		border: 1px solid var(--rule-soft);
		border-top: 0;
		color: var(--ink-2);
		font: 10px var(--font-body);
		font-variant-numeric: tabular-nums;
	}
	.timing {
		margin: 6px 0 0;
		font-size: 10px;
	}
	footer {
		padding: 0;
		border-top: 1px solid var(--rule-soft);
	}
	details {
		min-width: 0;
	}
	summary {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 12px;
		padding: 9px 12px;
		cursor: pointer;
		color: var(--ink-2);
		font: 700 10px var(--font-body);
		letter-spacing: 0.07em;
		list-style: none;
		text-transform: uppercase;
	}
	summary::-webkit-details-marker {
		display: none;
	}
	.result-title {
		display: inline-flex;
		align-items: center;
		gap: 5px;
	}
	.disclosure-caret {
		color: var(--state);
		font-size: 12px;
		line-height: 1;
		transition: transform 120ms ease;
	}
	details[open] > summary .disclosure-caret {
		transform: rotate(90deg);
	}
	summary:focus-visible {
		outline: 2px solid var(--accent);
		outline-offset: -2px;
	}
	.result-hint {
		overflow: hidden;
		font-weight: 400;
		letter-spacing: 0;
		text-overflow: ellipsis;
		text-transform: none;
		white-space: nowrap;
	}
	.sr-only {
		position: absolute;
		width: 1px;
		height: 1px;
		padding: 0;
		overflow: hidden;
		clip: rect(0, 0, 0, 0);
		white-space: nowrap;
		border: 0;
	}
	@keyframes pulse {
		50% {
			opacity: 0.35;
		}
	}
	.yard-schematic-scroll {
		max-height: 360px;
		overflow: auto;
		padding: 12px;
		border-bottom: 1px solid var(--rule-soft);
		background: var(--paper);
	}
	.yard-schematic {
		position: relative;
		min-width: 0;
	}
	.schematic-wires {
		position: absolute;
		inset: 0 auto auto 0;
		overflow: visible;
		pointer-events: none;
	}
	.wire {
		--wire: var(--rule);
		fill: none;
		stroke: var(--wire);
		stroke-width: 1.5;
		stroke-linecap: round;
	}
	.wire.status-ok,
	.wire.status-settled {
		--wire: color-mix(in srgb, var(--ok) 55%, var(--rule));
	}
	.wire.status-error {
		--wire: var(--err);
	}
	.wire.status-cancelled {
		--wire: var(--ink-3);
	}
	.wire.status-pending,
	.wire.status-skipped {
		stroke-dasharray: 3 4;
	}
	.wire.role-branch {
		stroke-width: 2;
	}
	.wire.live {
		--wire: var(--warn);
		stroke-dasharray: 6 8;
		animation: flow 1.1s linear infinite;
	}
	.settled-mark .tick {
		stroke: var(--ok);
		stroke-width: 2;
	}
	.settled-mark.status-error .tick {
		stroke: var(--err);
	}
	.settled-mark.status-cancelled .tick {
		stroke: var(--ink-3);
	}
	.duration-mark {
		fill: var(--ink-2);
		font: 9px var(--font-body);
		font-variant-numeric: tabular-nums;
	}
	.schematic-node {
		--step: var(--idle);
		position: absolute;
		display: flex;
		box-sizing: border-box;
		align-items: center;
		gap: 6px;
		min-width: 0;
		padding: 4px 8px;
		overflow: hidden;
		border: 1px solid color-mix(in srgb, var(--step) 45%, var(--rule-soft));
		border-radius: 4px;
		background: var(--paper-2);
		color: var(--ink);
		cursor: pointer;
		font: 11px/1.25 var(--font-body);
		text-align: left;
	}
	.schematic-node.status-running {
		--step: var(--warn);
	}
	.schematic-node.status-ok {
		--step: var(--ok);
	}
	.schematic-node.status-error {
		--step: var(--err);
	}
	.schematic-node.status-cancelled {
		--step: var(--ink-2);
	}
	.schematic-node.status-pending,
	.schematic-node.status-skipped {
		border-style: dashed;
		opacity: 0.62;
	}
	.schematic-node.role-junction {
		justify-content: center;
		gap: 4px;
		padding: 0;
		border-radius: 50%;
		background: var(--paper);
	}
	.schematic-node.role-junction .status-dot {
		display: none;
	}
	.mode-stacked .schematic-node.role-junction {
		justify-content: flex-start;
		padding: 0 8px;
		border-radius: 99px;
	}
	.mode-stacked .schematic-node.role-junction .status-dot {
		display: inline-block;
	}
	.schematic-node:hover {
		background: color-mix(in srgb, var(--step) 10%, var(--paper-2));
	}
	.schematic-node.selected {
		box-shadow: 0 0 0 2px color-mix(in srgb, var(--accent) 55%, transparent);
	}
	.schematic-node:focus-visible,
	.schematic-line-link:focus-visible {
		outline: 2px solid var(--accent);
		outline-offset: 1px;
	}
	.schematic-node.kind-aux .kind-icon {
		color: var(--line-7);
	}
	.schematic-node.kind-infer .kind-icon {
		color: var(--line-9);
	}
	.schematic-node.kind-decide .kind-icon {
		color: var(--line-4);
	}
	.schematic-node.kind-tool .kind-icon {
		color: var(--line-3);
	}
	.schematic-node.kind-all .kind-icon {
		color: var(--line-4);
	}
	.node-text {
		display: flex;
		flex: 1 1 auto;
		flex-direction: column;
		min-width: 0;
	}
	.node-name,
	.node-meta {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.node-name {
		font-weight: 700;
	}
	.node-meta {
		color: var(--ink-2);
		font-size: 9px;
	}
	.kind-aux .node-text {
		padding-right: 40px;
	}
	.schematic-line-link {
		position: absolute;
		padding: 0 4px;
		border: 1px solid color-mix(in srgb, var(--line-7) 50%, var(--rule-soft));
		border-radius: 3px;
		background: var(--paper);
		color: var(--line-7);
		font-size: 9px;
		line-height: 14px;
		text-decoration: none;
	}
	@keyframes pulse {
		50% {
			opacity: 0.35;
		}
	}
	@keyframes flow {
		to {
			stroke-dashoffset: -14;
		}
	}
	@media (max-width: 640px) {
		.trace {
			max-width: 86px;
		}
		.step-children.parallel {
			grid-template-columns: 1fr;
		}
		.yard-schematic-scroll {
			padding: 10px 8px;
		}
	}
	@media (prefers-reduced-motion: reduce) {
		.disclosure-caret {
			transition: none;
		}
		.status-running .status-dot,
		.started .phase-chip span,
		.wire.live {
			animation: none;
		}
	}
</style>
