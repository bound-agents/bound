<script lang="ts">
	import { onDestroy, onMount } from "svelte";
	import { client } from "../lib/bound";
	import { navigateTo } from "../lib/router";
	import {
		buildSignalFlow,
		type SignalFlow,
		type SignalNode,
		type SignalNodeId,
		signalNodeHash,
	} from "../lib/signal-flow";
	import { fetchCached, peekCache } from "../lib/swr-cache";

	interface Props {
		/** Section the Timetable is showing; its node is marked current. */
		active?: SignalNodeId;
	}

	let { active }: Props = $props();

	const POLL_MS = 30_000;
	const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";
	const EMPTY = { tasks: [], webhooks: [], rssFeeds: [], connectors: [], checks: [] };

	const cachedTasks = peekCache<Awaited<ReturnType<typeof client.listTasks>>>("tasks");
	const cachedWebhooks = peekCache<Awaited<ReturnType<typeof client.listWebhooks>>>("webhooks");
	const cachedRss = peekCache<Awaited<ReturnType<typeof client.listRssFeeds>>>("rss-feeds");
	const cachedConnectors =
		peekCache<Awaited<ReturnType<typeof client.listConnectorBindings>>>("connectors:bindings");
	const cachedChecks = peekCache<Awaited<ReturnType<typeof client.listChecks>>>("checks");
	const hasCached =
		cachedTasks !== undefined ||
		cachedWebhooks !== undefined ||
		cachedRss !== undefined ||
		cachedConnectors !== undefined ||
		cachedChecks !== undefined;

	let flow = $state<SignalFlow>(
		buildSignalFlow({
			tasks: cachedTasks ?? EMPTY.tasks,
			webhooks: cachedWebhooks ?? EMPTY.webhooks,
			rssFeeds: cachedRss ?? EMPTY.rssFeeds,
			connectors: cachedConnectors?.bindings ?? EMPTY.connectors,
			checks: cachedChecks ?? EMPTY.checks,
			nowMs: Date.now(),
		}),
	);
	let loaded = $state(hasCached);
	let reducedMotion = $state(false);
	let pollTimer: ReturnType<typeof setInterval> | null = null;
	const mediaCleanups: Array<() => void> = [];

	// Fixed schematic geometry (viewBox units): 3 columns with generous headroom
	// matching BoundarySchematic's 1040-unit wide grid.
	const W = 1040;
	const H = 244;
	const NODE_W = 248;
	const NODE_H = 44;
	const COL_X = [12, 396, 780] as const;
	const COL_HEADER_Y = 18;
	const SOURCE_Y = [34, 86, 138, 190] as const;
	const FILTER_Y = [66, 158] as const;
	const FIRING_Y = 98;
	const FIRING_H = 72;

	onMount(() => {
		if (typeof window.matchMedia === "function") {
			const mq = window.matchMedia(REDUCED_MOTION_QUERY);
			reducedMotion = mq.matches;
			const onChange = (e: MediaQueryListEvent) => {
				reducedMotion = e.matches;
			};
			mq.addEventListener?.("change", onChange);
			mediaCleanups.push(() => mq.removeEventListener?.("change", onChange));
		}
		void load(false);
		pollTimer = setInterval(() => void load(true), POLL_MS);
	});

	onDestroy(() => {
		if (pollTimer !== null) clearInterval(pollTimer);
		for (const cleanup of mediaCleanups) cleanup();
	});
	async function load(force = false): Promise<void> {
		// Best-effort: a failed endpoint contributes an empty category.
		const [tasks, webhooks, rssFeeds, connectors, checks] = await Promise.allSettled([
			fetchCached("tasks", () => client.listTasks(), { force }),
			fetchCached("webhooks", () => client.listWebhooks(), { force }),
			fetchCached("rss-feeds", () => client.listRssFeeds(), { force }),
			fetchCached("connectors:bindings", () => client.listConnectorBindings(), { force }),
			fetchCached("checks", () => client.listChecks(), { force }),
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

	function position(id: SignalNodeId): { x: number; y: number; h: number } {
		const src = ["cron", "webhooks", "rss", "connectors"].indexOf(id);
		if (src !== -1) return { x: COL_X[0], y: SOURCE_Y[src] ?? SOURCE_Y[0], h: NODE_H };
		if (id === "prechecks") return { x: COL_X[1], y: FILTER_Y[0], h: NODE_H };
		if (id === "direct") return { x: COL_X[1], y: FILTER_Y[1], h: NODE_H };
		return { x: COL_X[2], y: FIRING_Y, h: FIRING_H };
	}

	function edgePath(from: SignalNodeId, to: SignalNodeId): string {
		const a = position(from);
		const b = position(to);
		const x1 = a.x + NODE_W;
		const y1 = a.y + a.h / 2;
		const x2 = b.x - 4;
		const y2 = b.y + b.h / 2;
		const mid = (x1 + x2) / 2;
		return `M${x1},${y1} C${mid},${y1} ${mid},${y2} ${x2},${y2}`;
	}

	function counts(node: SignalNode): string {
		if (!loaded) return "—";
		if (node.id === "firing") {
			return `${flow.targets.threads} threads · ${flow.targets.tasks} tasks`;
		}
		const parts = [`${node.active} active`];
		if (node.paused > 0) parts.push(`${node.paused} paused`);
		return parts.join(" · ");
	}

	function nodeStatus(node: SignalNode): "loading" | "recent" | "ok" | "warn" | "idle" {
		if (!loaded) return "loading";
		if (node.pulses > 0) return "recent";
		if (node.active > 0) return "ok";
		if (node.paused > 0) return "warn";
		return "idle";
	}

	function open(id: SignalNodeId): void {
		const hash = signalNodeHash(id);
		if (hash) navigateTo(hash);
	}

	function onKey(event: KeyboardEvent, id: SignalNodeId): void {
		if (event.key === "Enter" || event.key === " ") {
			event.preventDefault();
			open(id);
		}
	}

	const isNavigable = (id: SignalNodeId) => signalNodeHash(id) !== null;

	const allNodes = $derived([...flow.sources, ...flow.filters, flow.firing]);
	const totalActiveDrivers = $derived(
		flow.sources.reduce((sum, n) => sum + n.active, 0) + (flow.filters[0]?.active ?? 0),
	);
	const statusPill = $derived.by(() => {
		if (!loaded) return { text: "Checking drivers…", tone: "pending" as const };
		if (flow.firing.active > 0) {
			return {
				text: `${flow.firing.active} running`,
				tone: "ok" as const,
			};
		}
		if (flow.firing.pulses > 0) {
			return {
				text: `${flow.firing.pulses} recent · 15m`,
				tone: "recent" as const,
			};
		}
		return { text: "Quiet · 15m", tone: "idle" as const };
	});

	// The active lane: edges touching the current node carry the accent.
	const onLane = (from: SignalNodeId, to: SignalNodeId) =>
		active !== undefined && (from === active || to === active);
</script>

<section
	class="signal-flow"
	class:loading={!loaded}
	aria-label="Timetable navigator"
	aria-busy={!loaded}
	data-loaded={loaded}
>
	<div class="signal-inner">
		<div class="schematic-bar">
			<div class="bar-left">
				<span class="kicker">Signal Flow</span>
				{#if loaded}
					<span class="bar-meta tnum">
						{totalActiveDrivers} active · {flow.targets.tasks} tasks · {flow.targets.threads} threads
					</span>
				{:else}
					<span class="bar-meta">3 stages · 7 nodes</span>
				{/if}
				<span class="flow-pill tone-{statusPill.tone}">{statusPill.text}</span>
			</div>
			<div class="legend" aria-hidden="true">
				<span class="leg-item"><span class="leg-dot ok"></span>Active</span>
				<span class="leg-item"><span class="leg-dot recent"></span>Recent (15m)</span>
				<span class="leg-item"><span class="leg-dot warn"></span>Paused</span>
				<span class="leg-item"><span class="leg-dot idle"></span>Idle</span>
			</div>
		</div>

		<svg
			class="flow-svg"
			viewBox="0 0 {W} {H}"
			style:max-width="{W}px"
			role="group"
			aria-label="Signal flow schematic"
			shape-rendering="geometricPrecision"
		>
			<defs>
				<marker
					id="signal-arrow"
					viewBox="0 0 8 8"
					refX="6.5"
					refY="4"
					markerWidth="5"
					markerHeight="5"
					orient="auto"
				>
					<path d="M 1 1.5 L 7 4 L 1 6.5 z" class="edge-arrow" />
				</marker>
				<marker
					id="signal-arrow-lane"
					viewBox="0 0 8 8"
					refX="6.5"
					refY="4"
					markerWidth="5"
					markerHeight="5"
					orient="auto"
				>
					<path d="M 1 1.5 L 7 4 L 1 6.5 z" class="edge-arrow lane" />
				</marker>
			</defs>

			<!-- Stage column headers -->
			<text class="col-header" x={COL_X[0]} y={COL_HEADER_Y}>EVENT SOURCES</text>
			<text class="col-header" x={COL_X[1]} y={COL_HEADER_Y}>PRE-CHECKS &amp; FILTERS</text>
			<text class="col-header" x={COL_X[2]} y={COL_HEADER_Y}>FIRING LINES</text>

			{#each flow.edges as edge (`${edge.from}-${edge.to}`)}
				{@const lane = onLane(edge.from, edge.to)}
				{@const d = edgePath(edge.from, edge.to)}
				<path
					class="edge"
					class:dashed={edge.from === "cron" && edge.to === "prechecks"}
					class:lane
					{d}
					marker-end={lane ? "url(#signal-arrow-lane)" : "url(#signal-arrow)"}
				/>
				{#if edge.pulses > 0 && !reducedMotion}
					<circle class="pulse" r="4" data-edge={`${edge.from}-${edge.to}`}>
						<animateMotion dur="2.4s" repeatCount="indefinite" path={d} />
					</circle>
				{/if}
			{/each}

			{#each allNodes as node (node.id)}
				{@const p = position(node.id)}
				{@const status = nodeStatus(node)}
				{@const interactive = isNavigable(node.id)}
				{@const isCurrent = interactive && active === node.id}
				{#if interactive}
					<g
						class="node status-{status}"
						class:current={isCurrent}
						data-node={node.id}
						aria-current={isCurrent ? "page" : undefined}
						role="button"
						tabindex="0"
						aria-label={loaded
							? `${node.label}: ${counts(node)}, ${node.pulses} recent`
							: `${node.label}: loading`}
						onclick={() => open(node.id)}
						onkeydown={(e) => onKey(e, node.id)}
					>
						<title>
							{loaded
								? `Open ${node.label} (${counts(node)}${node.pulses > 0 ? ` · ${node.pulses} fired in last 15m` : ""})`
								: `Loading ${node.label}…`}
						</title>
						<rect class="node-box" x={p.x} y={p.y} width={NODE_W} height={p.h} rx="4" />
						<circle class="node-dot" cx={p.x + 14} cy={p.y + p.h / 2} r="4" />
						<text class="label" x={p.x + 26} y={p.y + 19}>{node.label}</text>
						{#if loaded}
							<text class="meta" x={p.x + 26} y={p.y + 34}>{counts(node)}</text>
							{#if node.pulses > 0}
								<text class="pulses" x={p.x + NODE_W - 24} y={p.y + 27} text-anchor="end">
									{node.pulses} / 15m
								</text>
							{/if}
						{:else}
							<rect class="sf-skeleton" x={p.x + 26} y={p.y + 26} width="112" height="8" rx="2" />
						{/if}
						<text class="node-arrow" x={p.x + NODE_W - 10} y={p.y + 27} text-anchor="end">
							{node.id === "connectors" ? "↗" : "›"}
						</text>
					</g>
				{:else}
					<g
						class="node informational status-{status}"
						class:firing={node.id === "firing"}
						data-node={node.id}
						role="img"
						aria-label={loaded
							? `${node.label}: ${counts(node)}, ${node.pulses} recent`
							: `${node.label}: loading`}
					>
						<title>
							{loaded
								? `${node.label} (${counts(node)}${node.pulses > 0 ? ` · ${node.pulses} fired in last 15m` : ""})`
								: `Loading ${node.label}…`}
						</title>
						<rect class="node-box" x={p.x} y={p.y} width={NODE_W} height={p.h} rx="4" />
						<circle
							class="node-dot"
							cx={p.x + 14}
							cy={p.y + (node.id === "firing" ? 22 : p.h / 2)}
							r="4"
						/>
						<text class="label" x={p.x + 26} y={p.y + (node.id === "firing" ? 25 : 19)}>
							{node.label}
						</text>
						{#if loaded}
							<text class="meta" x={p.x + 26} y={p.y + (node.id === "firing" ? 44 : 34)}>
								{counts(node)}
							</text>
							{#if node.id === "firing"}
								<text class="meta firing-live" x={p.x + 26} y={p.y + 60}>
									{node.active > 0 ? `${node.active} running now` : "none running"}
								</text>
							{/if}
							{#if node.pulses > 0}
								<text
									class="pulses"
									x={p.x + NODE_W - 12}
									y={p.y + (node.id === "firing" ? 25 : 27)}
									text-anchor="end">{node.pulses} / 15m</text
								>
							{/if}
						{:else}
							<rect
								class="sf-skeleton"
								x={p.x + 26}
								y={p.y + (node.id === "firing" ? 36 : 26)}
								width="112"
								height="8"
								rx="2"
							/>
							{#if node.id === "firing"}
								<rect class="sf-skeleton" x={p.x + 26} y={p.y + 52} width="78" height="8" rx="2" />
							{/if}
						{/if}
					</g>
				{/if}
			{/each}
		</svg>

		<ol class="flow-strip">
			{#each allNodes as node (node.id)}
				<li>
					{#if isNavigable(node.id)}
						<button
							class="strip-node status-{nodeStatus(node)}"
							class:current={active === node.id}
							data-strip-node={node.id}
							aria-current={active === node.id ? "page" : undefined}
							onclick={() => open(node.id)}
						>
							<span class="label">{node.label}</span>
							<span class="meta">{counts(node)}</span>
							{#if node.pulses > 0}<span class="pulses">{node.pulses} recent</span>{/if}
						</button>
					{:else}
						<div
							class="strip-node informational status-{nodeStatus(node)}"
							data-strip-node={node.id}
						>
							<span class="label">{node.label}</span>
							<span class="meta">{counts(node)}</span>
							{#if node.pulses > 0}<span class="pulses">{node.pulses} recent</span>{/if}
						</div>
					{/if}
				</li>
			{/each}
		</ol>
	</div>
</section>

<style>
	.signal-flow {
		flex-shrink: 0;
		padding: 12px 36px 14px;
		border-bottom: 1px solid var(--rule-soft);
		background: var(--paper-2);
	}

	.signal-inner {
		max-width: 1208px;
		margin: 0 auto;
	}

	.schematic-bar {
		display: flex;
		align-items: center;
		justify-content: space-between;
		flex-wrap: wrap;
		gap: 6px 16px;
		padding-bottom: 8px;
		margin-bottom: 8px;
		border-bottom: 1px solid var(--rule-faint);
	}

	.bar-left {
		display: flex;
		align-items: center;
		flex-wrap: wrap;
		gap: 8px 12px;
	}

	.kicker {
		font-size: 10.5px;
		font-weight: 600;
		letter-spacing: 0.16em;
		text-transform: uppercase;
		color: var(--ink-3);
	}

	.bar-meta {
		font-family: var(--font-mono);
		font-size: 11px;
		color: var(--ink-3);
	}

	.flow-pill {
		padding: 1px 6px;
		font-family: var(--font-mono);
		font-size: 10.5px;
		font-weight: 600;
		border: 1px solid var(--rule-soft);
	}

	.flow-pill.tone-ok {
		color: var(--ok);
		background: color-mix(in srgb, var(--ok) 10%, transparent);
		border-color: color-mix(in srgb, var(--ok) 35%, transparent);
	}

	.flow-pill.tone-recent {
		color: var(--accent-2);
		background: var(--accent-wash);
		border-color: color-mix(in srgb, var(--accent) 40%, transparent);
	}

	.flow-pill.tone-idle {
		color: var(--ink-3);
		background: var(--paper);
		border-color: var(--rule-soft);
	}

	.flow-pill.tone-pending {
		color: var(--ink-3);
		background: var(--paper-3);
		border-color: var(--rule-soft);
		animation: sf-pulse 1.4s ease-in-out infinite;
	}

	.legend {
		display: flex;
		align-items: center;
		flex-wrap: wrap;
		gap: 12px;
	}

	.leg-item {
		display: inline-flex;
		align-items: center;
		gap: 5px;
		font-size: 10px;
		letter-spacing: 0.12em;
		text-transform: uppercase;
		color: var(--ink-3);
	}

	.leg-dot {
		width: 7px;
		height: 7px;
		border-radius: 50%;
	}

	.leg-dot.ok {
		background: var(--ok);
	}

	.leg-dot.recent {
		background: var(--accent);
	}

	.leg-dot.warn {
		background: var(--warn);
	}

	.leg-dot.idle {
		background: var(--paper-3);
		border: 1px solid var(--ink-4);
	}

	.flow-svg {
		display: block;
		width: 100%;
		height: auto;
		max-height: 244px;
		margin: 0 auto;
		overflow: visible;
	}

	.col-header {
		font-family: var(--font-body);
		font-size: 10px;
		font-weight: 600;
		letter-spacing: 0.16em;
		fill: var(--ink-3);
	}

	.edge {
		fill: none;
		stroke: var(--rule);
		stroke-width: 2;
	}

	.edge.lane {
		stroke: var(--accent);
		stroke-width: 2.5;
	}

	.edge.dashed {
		stroke-dasharray: 5 4;
	}

	.edge-arrow {
		fill: var(--ink-3);
	}

	.edge-arrow.lane {
		fill: var(--accent);
	}

	.pulse {
		fill: var(--accent);
	}

	.node {
		outline: none;
	}

	.node[role="button"] {
		cursor: pointer;
	}

	.node .node-box {
		fill: var(--paper);
		stroke: var(--rule-soft);
		stroke-width: 1.25;
		transition: stroke 0.12s ease;
	}

	.node.informational .node-box {
		fill: var(--paper-2);
	}

	.node[role="button"]:hover:not(.current) .node-box {
		stroke: var(--ink);
	}

	.node:hover:not(.current) .node-box {
		stroke: var(--ink);
	}

	.node.current .node-box,
	.node:focus-visible .node-box {
		stroke: var(--accent);
		stroke-width: 2;
	}

	.node.current .node-box {
		fill: var(--accent-wash);
	}

	.node.current .label {
		fill: var(--accent-2);
	}

	.node .label {
		font-family: var(--font-display);
		font-size: 12.5px;
		font-weight: 600;
		fill: var(--ink);
	}

	.node .meta {
		font-family: var(--font-mono);
		font-variant-numeric: tabular-nums;
		font-size: 10.5px;
		fill: var(--ink-3);
	}

	.node .firing-live {
		fill: var(--ink-2);
	}

	.node .pulses {
		font-family: var(--font-mono);
		font-variant-numeric: tabular-nums;
		font-size: 11px;
		font-weight: 600;
		fill: var(--accent);
	}

	.node-arrow {
		font-size: 14px;
		fill: var(--ink-4);
		transition: fill 0.12s ease;
	}

	.node:hover .node-arrow,
	.node.current .node-arrow {
		fill: var(--accent);
	}

	.node-dot {
		fill: var(--ink-4);
	}

	.status-ok .node-dot {
		fill: var(--ok);
	}

	.status-recent .node-dot {
		fill: var(--accent);
	}

	.status-warn .node-dot {
		fill: var(--warn);
	}

	.status-idle .node-dot {
		fill: var(--paper-3);
		stroke: var(--ink-4);
	}

	.status-loading .node-dot {
		fill: var(--paper-3);
		stroke: var(--ink-4);
		animation: sf-pulse 1.4s ease-in-out infinite;
	}

	.sf-skeleton {
		fill: var(--paper-3);
		animation: sf-pulse 1.4s ease-in-out infinite;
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
		background: var(--paper);
		border: 1px solid var(--rule-soft);
		border-left: 3px solid var(--ink-3);
		color: var(--ink);
		font: inherit;
		text-align: left;
		cursor: pointer;
	}

	.strip-node.informational {
		background: var(--paper-2);
		border-left-color: var(--rule);
		cursor: default;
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
		font-family: var(--font-mono);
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

	@keyframes sf-pulse {
		0%,
		100% {
			opacity: 0.45;
		}
		50% {
			opacity: 1;
		}
	}

	@media (max-width: 640px) {
		.signal-flow {
			padding: 10px 14px 12px;
		}

		.flow-svg {
			display: none;
		}

		.flow-strip {
			display: block;
		}
	}

	@media (prefers-reduced-motion: reduce) {
		.flow-pill.tone-pending,
		.status-loading .node-dot,
		.sf-skeleton {
			animation: none;
		}
		.pulse {
			display: none;
		}
	}
</style>
