<script lang="ts">
	import { onMount } from "svelte";
	import { client } from "../lib/bound";
	import { navigateTo } from "../lib/router";
	import {
		buildSignalFlow,
		type SignalFlow,
		type SignalNode,
		type SignalNodeId,
		signalNodeHash,
	} from "../lib/signal-flow";

	interface Props {
		/** Section the Timetable is showing; its node is marked current. */
		active?: SignalNodeId;
	}

	let { active }: Props = $props();

	const EMPTY = { tasks: [], webhooks: [], rssFeeds: [], connectors: [], checks: [] };
	// The schematic is the Timetable navigator, so it renders before data lands;
	// counts read "—" until the first load settles.
	let flow = $state<SignalFlow>(buildSignalFlow({ ...EMPTY, nowMs: Date.now() }));
	let loaded = $state(false);

	// Fixed schematic geometry (viewBox units): three columns, bounded rows.
	const W = 720;
	const NODE_W = 168;
	const NODE_H = 40;
	const COL_X = [8, 276, 544] as const;
	const SOURCE_Y = [8, 58, 108, 158];
	const FILTER_Y = [40, 126];
	const FIRING_Y = 83;
	const H = 206;

	onMount(() => {
		void load();
	});

	async function load(): Promise<void> {
		// Best-effort: a failed endpoint contributes an empty category.
		const [tasks, webhooks, rssFeeds, connectors, checks] = await Promise.allSettled([
			client.listTasks(),
			client.listWebhooks(),
			client.listRssFeeds(),
			client.listConnectorBindings(),
			client.listChecks(),
		]);
		const value = <T,>(r: PromiseSettledResult<T>, fallback: T): T =>
			r.status === "fulfilled" && r.value ? r.value : fallback;
		flow = buildSignalFlow({
			tasks: value(tasks, []),
			webhooks: value(webhooks, []),
			rssFeeds: value(rssFeeds, []),
			connectors: value(connectors, { bindings: [] }).bindings ?? [],
			checks: value(checks, []),
			nowMs: Date.now(),
		});
		loaded = true;
	}

	function position(id: SignalNodeId): { x: number; y: number } {
		const src = ["cron", "webhooks", "rss", "connectors"].indexOf(id);
		if (src !== -1) return { x: COL_X[0], y: SOURCE_Y[src] };
		if (id === "prechecks") return { x: COL_X[1], y: FILTER_Y[0] };
		if (id === "direct") return { x: COL_X[1], y: FILTER_Y[1] };
		return { x: COL_X[2], y: FIRING_Y };
	}

	function edgePath(from: SignalNodeId, to: SignalNodeId): string {
		const a = position(from);
		const b = position(to);
		const x1 = a.x + NODE_W;
		const y1 = a.y + NODE_H / 2;
		const x2 = b.x;
		const y2 = b.y + NODE_H / 2;
		const mid = (x1 + x2) / 2;
		return `M${x1},${y1} C${mid},${y1} ${mid},${y2} ${x2},${y2}`;
	}

	function counts(node: SignalNode): string {
		if (!loaded) return "—";
		const parts = [`${node.active} active`];
		if (node.paused > 0) parts.push(`${node.paused} paused`);
		return parts.join(" · ");
	}

	function open(id: SignalNodeId): void {
		navigateTo(signalNodeHash(id));
	}

	function onKey(event: KeyboardEvent, id: SignalNodeId): void {
		if (event.key === "Enter" || event.key === " ") {
			event.preventDefault();
			open(id);
		}
	}

	const allNodes = $derived([...flow.sources, ...flow.filters, flow.firing]);
	// The active lane: edges touching the current node carry the accent.
	const onLane = (from: SignalNodeId, to: SignalNodeId) =>
		active !== undefined && (from === active || to === active);
</script>

<section class="signal-flow" aria-label="Timetable navigator" data-loaded={loaded}>
	<div class="columns" aria-hidden="true">
		<span>Event sources</span><span>Pre-checks &amp; filters</span><span>Firing lines</span>
	</div>
	<svg class="flow-svg" viewBox="0 0 {W} {H}" role="group" aria-label="Signal flow schematic">
		{#each flow.edges as edge (`${edge.from}-${edge.to}`)}
			<path
				class="edge"
				class:dashed={edge.from === "cron" && edge.to === "prechecks"}
				class:lane={onLane(edge.from, edge.to)}
				d={edgePath(edge.from, edge.to)}
			/>
			{#if edge.pulses > 0}
				<circle class="pulse" r="3.5" data-edge={`${edge.from}-${edge.to}`}>
					<animateMotion dur="2.4s" repeatCount="indefinite" path={edgePath(edge.from, edge.to)} />
				</circle>
			{/if}
		{/each}
		{#each allNodes as node (node.id)}
			{@const p = position(node.id)}
			<g
				class="node"
				class:current={active === node.id}
				data-node={node.id}
				aria-current={active === node.id ? "page" : undefined}
				role="button"
				tabindex="0"
				aria-label="{node.label}: {counts(node)}, {node.pulses} recent"
				onclick={() => open(node.id)}
				onkeydown={(e) => onKey(e, node.id)}
			>
				<rect x={p.x} y={p.y} width={NODE_W} height={NODE_H} rx="3" />
				<text class="label" x={p.x + 10} y={p.y + 16}>{node.label}</text>
				<text class="meta" x={p.x + 10} y={p.y + 31}>
					{node.id === "firing" && loaded
						? `${flow.targets.threads} threads · ${flow.targets.tasks} tasks`
						: counts(node)}
				</text>
				{#if node.pulses > 0}
					<text class="pulses" x={p.x + NODE_W - 10} y={p.y + 16} text-anchor="end"
						>{node.pulses}↯</text
					>
				{/if}
			</g>
		{/each}
	</svg>

	<ol class="flow-strip">
		{#each allNodes as node (node.id)}
			<li>
				<button
					class="strip-node"
					class:current={active === node.id}
					data-strip-node={node.id}
					aria-current={active === node.id ? "page" : undefined}
					onclick={() => open(node.id)}
				>
					<span class="label">{node.label}</span>
					<span class="meta">{counts(node)}</span>
					{#if node.pulses > 0}<span class="pulses">{node.pulses} recent</span>{/if}
				</button>
			</li>
		{/each}
	</ol>
</section>

<style>
	/* One surface: the signal flow is the Timetable navigator itself. */
	.signal-flow {
		flex-shrink: 0;
		padding: 10px 36px 8px;
		border-bottom: 1px solid var(--rule-soft);
		background: var(--paper-2);
	}

	.columns {
		display: grid;
		grid-template-columns: repeat(3, 1fr);
		max-width: 720px;
		margin: 0 auto;
		font-size: 10px;
		font-weight: 600;
		letter-spacing: 0.16em;
		text-transform: uppercase;
		color: var(--ink-3);
	}

	.flow-svg {
		display: block;
		width: 100%;
		max-width: 720px;
		height: auto;
		margin: 0 auto;
	}

	.edge {
		fill: none;
		stroke: var(--rule);
		stroke-width: 1.5;
	}

	.edge.lane {
		stroke: var(--accent);
		stroke-width: 2;
	}

	.edge.dashed {
		stroke-dasharray: 4 3;
	}

	.pulse {
		fill: var(--accent);
	}

	.node {
		cursor: pointer;
	}

	.node rect {
		fill: var(--paper);
		stroke: var(--ink-3);
		stroke-width: 1;
	}

	.node:hover:not(.current) rect {
		stroke: var(--ink-2);
	}

	.node.current rect,
	.node:focus-visible rect {
		stroke: var(--accent);
		stroke-width: 2;
	}

	.node.current rect {
		fill: var(--accent-wash);
	}

	.node.current .label {
		fill: var(--accent-2);
	}

	.node:focus {
		outline: none;
	}

	.node .label {
		font-family: var(--font-display);
		font-size: 12px;
		font-weight: 600;
		fill: var(--ink);
	}

	.node .meta {
		font-family: var(--font-body);
		font-variant-numeric: tabular-nums;
		font-size: 10px;
		fill: var(--ink-3);
	}

	.node .pulses {
		font-family: var(--font-body);
		font-variant-numeric: tabular-nums;
		font-size: 10px;
		fill: var(--accent);
	}

	.flow-strip {
		display: none;
		list-style: none;
		margin: 0;
		padding: 0;
	}

	.strip-node {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 4px 10px;
		width: 100%;
		min-height: 44px;
		padding: 8px 12px;
		background: var(--paper-2);
		border: 1px solid var(--rule-soft);
		border-left: 3px solid var(--ink-3);
		color: var(--ink);
		font: inherit;
		text-align: left;
		cursor: pointer;
	}

	.strip-node.current {
		border-left-color: var(--accent);
		background: var(--accent-wash);
	}

	.strip-node.current .label {
		color: var(--accent-2);
	}

	.strip-node .label {
		font-family: var(--font-display);
		font-weight: 600;
		font-size: 13px;
	}

	.strip-node .meta,
	.strip-node .pulses {
		font-family: var(--font-body);
		font-variant-numeric: tabular-nums;
		font-size: 11px;
		color: var(--ink-3);
	}

	.strip-node .pulses {
		color: var(--accent);
	}

	.flow-strip li + li {
		margin-top: 4px;
	}

	@media (max-width: 640px) {
		.signal-flow {
			padding: 8px 14px;
		}

		.flow-svg,
		.columns {
			display: none;
		}

		.flow-strip {
			display: block;
		}
	}

	@media (prefers-reduced-motion: reduce) {
		.pulse {
			display: none;
		}
	}
</style>
