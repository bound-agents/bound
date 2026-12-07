<script lang="ts">
	import { formatYardInspectorValue, formatYardValue } from "@bound/shared/yard-format";
	import type { YardTreeSnapshot } from "../lib/yard-execution";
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
				{#if node.ordinal !== undefined}<span class="ordinal mono">{node.ordinal}</span>{/if}
				<span class="kind-icon" aria-hidden="true">{KIND_ICON[node.kind]}</span>
				<span class="step-label">{node.label}</span>
				{#if node.detailLabel}<span class="step-detail-label mono">{node.detailLabel}</span>{/if}
				{#if node.kind === "all"}<span class="badge mono">×{node.children.length}</span>{/if}
				{#if leaves && leaves.total && node.kind !== "run"}<span class="badge mono"
						>{leaves.done}/{leaves.total}</span
					>{/if}
				<span class="spacer"></span>
				<span class="step-status" aria-label={`Status: ${STATUS_LABEL[node.status]}`}
					>{STATUS_LABEL[node.status]}</span
				>
				{#if node.durationMs !== undefined}<span class="badge duration mono"
						>{formatDuration(node.durationMs)}</span
					>{/if}
			</button>
			{#if node.threadId}
				<a class="aux-link mono" href={`#/line/${node.threadId}`} title="Open the aux line"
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
		font: 700 10px var(--font-mono);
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
		font: 10px var(--font-mono);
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
		font: 12px/1.3 var(--font-mono);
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
		font: 11px/1.4 var(--font-mono);
	}
	.muted {
		color: var(--ink-2);
		font: 11px var(--font-mono);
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
		font: 10px var(--font-mono);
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
		font: 700 10px var(--font-mono);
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
	@media (max-width: 640px) {
		.trace {
			max-width: 86px;
		}
		.step-children.parallel {
			grid-template-columns: 1fr;
		}
	}
	@media (prefers-reduced-motion: reduce) {
		.disclosure-caret {
			transition: none;
		}
		.status-running .status-dot,
		.started .phase-chip span {
			animation: none;
		}
	}
</style>
