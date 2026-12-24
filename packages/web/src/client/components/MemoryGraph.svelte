<script lang="ts">
	import type {
		MemoryCurationMeta,
		MemoryEntry,
		MemoryGraphNode,
		MemoryGraphResponse,
		ThreadListEntry,
	} from "@bound/client";
	import { Search } from "lucide-svelte";
	import { onMount } from "svelte";
	import { client } from "../lib/bound";
	import {
		buildEgoGraph,
		buildGraphIndex,
		buildSchematic,
		buildSearchIndex,
		clusterCenter,
		type EgoNode,
		indexBySource,
		interchangePath,
		layoutMacro,
		searchIndex,
		shortLabel,
		type Tier,
		tierOf,
	} from "../lib/memory-schematic";
	import { getLineCssVar } from "../lib/metro-lines";
	import { fetchCached, peekCache } from "../lib/swr-cache";
	import LoadingState from "./LoadingState.svelte";
	import TextInput from "./TextInput.svelte";

	// Lazy-load MemoryCurator so Markdown + Shiki do not load on initial System Map paint (#257).
	const loadMemoryCurator = () => import("./MemoryCurator.svelte");

	// Memory Graph (#498): a bounded two-level schematic instead of a pannable
	// canvas. Macro = pinned trunk + namespace cluster stations joined by
	// bundled interchange lines. Micro = a 1–2 hop ego-graph around one entry
	// with the #469 curator (Markdown viewer + edit/pin/tier/edges/prune) below.
	interface Props {
		/** Thread hovered on the System Map; its pinned rules and clusters light up. */
		selectedThreadId?: string | null;
		/** Title of the hovered thread, for the "Memories from ..." callout. */
		hoveredThreadTitle?: string | null;
		hoveredThreadColor?: number | null;
		/** Threads, used to resolve `source` -> line color. */
		threads?: ThreadListEntry[];
		/** Navigate helper (source-thread button). */
		onNavigate?: (route: string) => void;
	}

	let {
		selectedThreadId,
		hoveredThreadTitle,
		hoveredThreadColor,
		threads = [],
		onNavigate,
	}: Props = $props();

	const TIER_LABEL: Record<Tier, string> = {
		pinned: "PINNED",
		summary: "SUMMARY",
		default: "DEFAULT",
		detail: "DETAIL",
	};
	const TIER_R: Record<Tier, number> = { pinned: 10, summary: 8.5, default: 7, detail: 5.5 };
	const MIX_W = 96;
	const NARROW_QUERY = "(max-width: 640px)";
	const SKELETON_CHIPS = [118, 152, 96, 134, 108];
	const SKELETON_HUBS = Array.from({ length: 10 }, (_, i) => i);

	type Focus = { kind: "cluster"; id: string } | { kind: "node"; key: string } | null;

	// Replace the snapshot wholesale rather than creating reactive proxies for graph rows.
	// Hydrate synchronously from the SWR cache so navigating back paints immediately.
	const cachedGraph = peekCache<MemoryGraphResponse>("memory:graph");
	const cachedMeta = peekCache<MemoryCurationMeta>("memory:meta");
	let graph = $state.raw<MemoryGraphResponse | null>(cachedGraph ?? null);
	let meta = $state<MemoryCurationMeta | null>(cachedMeta ?? null);
	let loading = $state(!cachedGraph);
	let error = $state<string | null>(null);
	let narrow = $state(false);
	let focus = $state<Focus>(null);
	/** Cluster the Micro view was entered from (kept while walking its ego-graph). */
	let contextClusterId = $state<string | null>(null);
	let hoveredHub = $state<string | null>(null);
	let query = $state("");
	let notice = $state<string | null>(null);
	let pruneError = $state<string | null>(null);
	let prunePrefix = $state("");
	let pruning = $state(false);

	async function load(silent = false, force = false): Promise<void> {
		try {
			if (!silent && !graph) loading = true;
			error = null;
			graph = await fetchCached("memory:graph", () => client.getMemoryGraph(), { force });
		} catch (e) {
			if (!graph) error = e instanceof Error ? e.message : "Failed to load memory graph";
		} finally {
			loading = false;
		}
	}

	async function loadMeta(force = false): Promise<void> {
		try {
			meta = await fetchCached("memory:meta", () => client.getMemoryMeta(), {
				staleTimeMs: 60_000,
				force,
			});
		} catch {
			if (!meta) meta = null;
		}
	}

	async function refresh(): Promise<void> {
		await Promise.all([load(true, true), loadMeta(true)]);
	}

	onMount(() => {
		void load();
		void loadMeta();
		const mq = typeof window.matchMedia === "function" ? window.matchMedia(NARROW_QUERY) : null;
		if (!mq) return;
		narrow = mq.matches;
		const onChange = (e: MediaQueryListEvent) => {
			narrow = e.matches;
		};
		mq.addEventListener?.("change", onChange);
		return () => mq.removeEventListener?.("change", onChange);
	});

	const threadColorMap = $derived(new Map(threads.map((t) => [t.id, t.color] as const)));
	const nodes = $derived(graph?.nodes ?? []);
	const edges = $derived(graph?.edges ?? []);
	const graphIndex = $derived(buildGraphIndex(nodes, edges));
	const nodeByKey = $derived(graphIndex.byKey);
	const schematic = $derived(buildSchematic(nodes, edges));
	const bySource = $derived(indexBySource(nodes, schematic));
	const totalNodes = $derived(graph?.totalNodes ?? nodes.length);
	const totalEdges = $derived(graph?.totalEdges ?? edges.length);
	const partial = $derived(nodes.length < totalNodes || edges.length < totalEdges);
	const searchable = $derived(partial ? [] : buildSearchIndex(nodes));
	const clusterById = $derived(new Map(schematic.clusters.map((c) => [c.id, c] as const)));
	const macro = $derived(layoutMacro(schematic.clusters, narrow));
	const maxWeight = $derived(Math.max(1, ...schematic.interchanges.map((i) => i.weight)));

	function lineColor(n: MemoryGraphNode | undefined): string {
		if (!n?.source) return "var(--ink-2)";
		const c = threadColorMap.get(n.source);
		return c != null ? getLineCssVar(c) : "var(--ink-2)";
	}

	// Thread hover filtering (#257): pinned rules and clusters the thread wrote,
	// read from the per-source index so hover never scans every node.
	const threadActive = $derived(Boolean(selectedThreadId));
	const footprint = $derived(selectedThreadId ? bySource.get(selectedThreadId) : undefined);
	const touchedPinned = $derived(footprint?.pinnedKeys ?? new Set<string>());
	const touchedClusters = $derived(footprint?.clusterCounts ?? new Map<string, number>());
	const hoveredCount = $derived(footprint?.total ?? 0);
	const hoveredThreadColorCss = $derived(
		hoveredThreadColor != null ? getLineCssVar(hoveredThreadColor) : null,
	);

	// Pinned budget strip, in ContextBar's bar grammar: one segment per entry
	// against the count cap, the remainder as free space.
	const pinnedCap = $derived(Math.max(meta?.pinned.count_cap ?? 0, schematic.pinned.length, 1));
	const pinnedFreePct = $derived(Math.max(0, 100 - (schematic.pinned.length / pinnedCap) * 100));

	const searchQuery = $derived(query.trim());
	let searchResult = $state.raw<{ query: string; entries: MemoryEntry[]; failed?: boolean } | null>(
		null,
	);
	const currentSearch = $derived(searchResult?.query === searchQuery ? searchResult : null);
	const searchHits = $derived(
		partial ? (currentSearch?.entries ?? []) : searchIndex(searchable, searchQuery),
	);

	$effect(() => {
		const q = searchQuery;
		searchResult = null;
		if (!partial || !q) return;
		let active = true;
		const timer = setTimeout(() => {
			void client.listMemory({ q, limit: 12 }).then(
				({ entries }) => {
					if (active) searchResult = { query: q, entries };
				},
				() => {
					if (active) searchResult = { query: q, entries: [], failed: true };
				},
			);
		}, 150);
		return () => {
			active = false;
			clearTimeout(timer);
		};
	});

	// Micro level.
	const focusKey = $derived.by<string | null>(() => {
		if (!focus) return null;
		if (focus.kind === "node") return focus.key;
		const c = clusterById.get(focus.id);
		return c ? clusterCenter(c, nodes, edges, graphIndex) : null;
	});
	const focusCluster = $derived.by(() => {
		if (focus?.kind === "cluster") return clusterById.get(focus.id) ?? null;
		if (contextClusterId) return clusterById.get(contextClusterId) ?? null;
		const id = focusKey ? schematic.clusterOf.get(focusKey) : undefined;
		return id ? (clusterById.get(id) ?? null) : null;
	});
	const ego = $derived(
		focusKey && nodeByKey.has(focusKey)
			? buildEgoGraph(
					focusKey,
					nodes,
					edges,
					narrow,
					focus?.kind === "cluster" ? (focusCluster?.keys ?? []) : [],
					graphIndex,
				)
			: null,
	);
	const egoPos = $derived(new Map((ego?.nodes ?? []).map((n) => [n.key, n] as const)));
	const focusNode = $derived(focusKey ? (nodeByKey.get(focusKey) ?? null) : null);

	$effect(() => {
		prunePrefix = focusCluster?.prefix ?? "";
	});

	function openCluster(id: string): void {
		notice = null;
		pruneError = null;
		contextClusterId = id;
		focus = { kind: "cluster", id };
	}

	function openNode(key: string): void {
		notice = null;
		pruneError = null;
		if (focus === null) contextClusterId = schematic.clusterOf.get(key) ?? null;
		focus = { kind: "node", key };
		query = "";
	}

	function backToOverview(): void {
		focus = null;
		contextClusterId = null;
		pruneError = null;
	}

	function activateKey(e: KeyboardEvent, fn: () => void): void {
		if (e.key === "Enter" || e.key === " ") {
			e.preventDefault();
			fn();
		}
	}

	function onSearchKeydown(e: KeyboardEvent): void {
		if (e.key === "Enter" && searchHits.length > 0) {
			e.preventDefault();
			openNode(searchHits[0].key);
		} else if (e.key === "Escape") {
			query = "";
		}
	}

	function onDeleted(note: string): void {
		notice = note;
		if (contextClusterId) focus = { kind: "cluster", id: contextClusterId };
		else backToOverview();
	}

	async function prune(): Promise<void> {
		const prefix = prunePrefix.trim();
		if (!prefix) return;
		if (!confirm(`Delete every memory whose key starts with "${prefix}"?`)) return;
		pruning = true;
		pruneError = null;
		try {
			const result = await client.forgetMemoryPrefix(prefix);
			notice = `Deleted ${result.deleted} entr${result.deleted === 1 ? "y" : "ies"} under "${prefix}".`;
			backToOverview();
			await refresh();
		} catch (err) {
			pruneError = err instanceof Error ? err.message : "Failed to prune prefix.";
		} finally {
			pruning = false;
		}
	}

	function mixWidths(c: {
		tierMix: { summary: number; default: number; detail: number };
		count: number;
	}) {
		const total = Math.max(1, c.count);
		const s = (c.tierMix.summary / total) * MIX_W;
		const d = (c.tierMix.default / total) * MIX_W;
		const x = (c.tierMix.detail / total) * MIX_W;
		return { s, d, x };
	}

	function egoLabel(n: EgoNode): string {
		return shortLabel(n.key, narrow ? 22 : 26);
	}
</script>

<div class="memory-graph" class:narrow>
	<div class="header">
		<div class="header-title">
			<h2 class="title">Memory</h2>
			{#if !loading && !error && nodes.length > 0}
				<span class="header-meta mono tnum">
					{#if partial}
						Partial graph: {nodes.length} of {totalNodes} memories · {edges.length} of {totalEdges} edges
					{:else}
						{nodes.length} memories · {edges.length} edges · {schematic.clusters.length} clusters · {schematic
							.interchanges.length} links
					{/if}
				</span>
			{/if}
		</div>
		<div class="spacer"></div>
		<div class="search-wrap">
			<TextInput
				type="search"
				size="sm"
				mono
				fullWidth
				inputClass="search"
				placeholder="Find a memory"
				ariaLabel="Search memory graph"
				bind:value={query}
				onkeydown={onSearchKeydown}
			>
				{#snippet icon()}
					<Search size={12} />
				{/snippet}
			</TextInput>
			{#if searchHits.length > 0}
				<ul class="search-hits" role="listbox" aria-label="Search results">
					{#each searchHits as hit (hit.key)}
						<li>
							<button
								type="button"
								class="search-hit"
								data-key={hit.key}
								onclick={() => openNode(hit.key)}
							>
								<span class="hit-tier tier-{tierOf(hit)}">{TIER_LABEL[tierOf(hit)]}</span>
								<span class="hit-key mono">{hit.key}</span>
							</button>
						</li>
					{/each}
				</ul>
			{:else if partial && searchQuery}
				<p class="search-hits search-status" role="status">
					{currentSearch?.failed
						? "Memory search failed."
						: currentSearch
							? "No matching memories."
							: "Searching all memories…"}
				</p>
			{/if}
		</div>
	</div>

	{#if hoveredThreadTitle && selectedThreadId && hoveredThreadColorCss}
		<div class="hover-callout">
			<span class="hover-dot" style="background: {hoveredThreadColorCss}"></span>
			<span class="kicker">Memories from</span>
			<span class="hover-title">{hoveredThreadTitle}</span>
			<span class="mono tnum">{hoveredCount}</span>
		</div>
	{/if}

	{#if notice}
		<div class="ok" role="status">{notice}</div>
	{/if}

	{#if loading}
		<div class="loading-shell" role="status" aria-live="polite" aria-busy="true">
			<div class="loading-bar-row">
				<div class="loading-rail" aria-hidden="true"></div>
				<span class="loading-text">Loading memory graph…</span>
			</div>
			<section class="trunk" aria-hidden="true">
				<div class="trunk-head">
					<span class="kicker">Pinned memories</span>
					<span class="skel-inline w-16"></span>
				</div>
				<div class="budget-strip skel-strip"></div>
				<div class="pin-chips">
					{#each SKELETON_CHIPS as w, i (i)}
						<span class="skel-chip" style:width="{w}px" style:--delay="{i * 60}ms"></span>
					{/each}
				</div>
			</section>
			<section class="stations" aria-hidden="true">
				<div class="trunk-head">
					<span class="kicker">Memory clusters</span>
					<span class="skel-inline w-20"></span>
				</div>
				<div class="skel-hub-grid">
					{#each SKELETON_HUBS as i (i)}
						<div class="skel-hub" style:--delay="{i * 50}ms">
							<span class="skel-circle"></span>
							<span class="skel-inline w-20"></span>
							<span class="skel-inline w-12"></span>
						</div>
					{/each}
				</div>
			</section>
		</div>
	{:else if error}
		<div class="center-state">
			<p>{error}</p>
			<button onclick={() => load()}>Retry</button>
		</div>
	{:else if nodes.length === 0}
		<div class="center-state"><p>No memories yet.</p></div>
	{:else if !focus || !focusKey}
		<!-- Macro level -->
		<section class="trunk" aria-label="Pinned memories">
			<div class="trunk-head">
				<div class="head-left">
					<span class="kicker">Pinned memories</span>
					<span class="head-sub">Always loaded in context</span>
				</div>
				<span class="budget-label mono tnum" class:over={schematic.pinned.length >= pinnedCap}>
					pinned {schematic.pinned.length}/{pinnedCap}
				</span>
			</div>
			<div class="budget-strip" title="Pinned entries / count cap">
				{#each schematic.pinned as p (p.key)}
					<div
						class="bar-segment"
						style="flex-basis: {100 / pinnedCap}%; background: {lineColor(p)};"
						title={p.key}
					></div>
				{/each}
				{#if pinnedFreePct > 0}
					<div class="bar-segment free" style="flex-basis: {pinnedFreePct}%;"></div>
				{/if}
			</div>
			{#if schematic.pinned.length === 0}
				<p class="state">No pinned entries.</p>
			{:else}
				<div class="pin-chips">
					{#each schematic.pinned as p (p.key)}
						<button
							type="button"
							class="pin-chip"
							class:touched={threadActive && touchedPinned.has(p.key)}
							class:dimmed={threadActive && !touchedPinned.has(p.key)}
							data-key={p.key}
							title="Inspect {p.key}"
							onclick={() => openNode(p.key)}
						>
							<span class="pin-dot" style="background: {lineColor(p)}"></span>
							<span class="mono">{p.key}</span>
							<span class="pin-arrow" aria-hidden="true">›</span>
						</button>
					{/each}
				</div>
			{/if}
		</section>

		<section class="stations" aria-label="Memory clusters">
			<div class="trunk-head stations-head">
				<div class="head-left">
					<span class="kicker">Memory clusters</span>
					<span class="mono tnum hint">
						{schematic.clusters.length}
						{schematic.clusters.length === 1 ? "cluster" : "clusters"}
					</span>
				</div>
				<div class="legend" aria-hidden="true">
					<span><i class="sw mix-summary"></i>Summary</span>
					<span><i class="sw mix-default"></i>Default</span>
					<span><i class="sw mix-detail"></i>Detail</span>
				</div>
			</div>
			{#if schematic.clusters.length === 0}
				<p class="state">Every memory is pinned.</p>
			{:else}
				<svg
					class="cluster-map"
					class:has-hover={hoveredHub !== null}
					viewBox="0 0 {macro.width} {macro.height}"
					width="100%"
					preserveAspectRatio="xMidYMin meet"
					role="group"
					aria-label="Memory clusters"
				>
					<g class="interchanges" fill="none">
						{#each schematic.interchanges as line (`${line.a}|${line.b}`)}
							{@const a = macro.hubs.get(line.a)}
							{@const b = macro.hubs.get(line.b)}
							{#if a && b}
								{@const lit =
									hoveredHub === line.a ||
									hoveredHub === line.b ||
									(threadActive && touchedClusters.has(line.a) && touchedClusters.has(line.b))}
								<path
									class="interchange"
									class:lit
									data-a={line.a}
									data-b={line.b}
									data-weight={line.weight}
									d={interchangePath(a, b)}
									stroke="var(--ink)"
									stroke-width={1 + 5 * (line.weight / maxWeight)}
									stroke-linecap="round"
								>
									<title>{line.weight} edge(s) · mostly {line.relation}</title>
								</path>
							{/if}
						{/each}
					</g>
					{#each schematic.clusters as c (c.id)}
						{@const h = macro.hubs.get(c.id)}
						{#if h}
							{@const mix = mixWidths(c)}
							{@const touched = touchedClusters.get(c.id)}
							<g
								class="hub"
								class:hovered={hoveredHub === c.id}
								class:touched={threadActive && touched != null}
								class:dimmed={threadActive && touched == null}
								role="button"
								tabindex="0"
								aria-label="{c.label}: {c.count} memories"
								data-cluster={c.id}
								onclick={() => openCluster(c.id)}
								onkeydown={(e) => activateKey(e, () => openCluster(c.id))}
								onpointerenter={() => (hoveredHub = c.id)}
								onpointerleave={() => {
									if (hoveredHub === c.id) hoveredHub = null;
								}}
							>
								<rect
									class="hit"
									x={h.x - macro.cellW / 2 + 6}
									y={h.y - 38}
									width={macro.cellW - 12}
									height={macro.cellH - 12}
									rx="4"
								/>
								<circle class="station" cx={h.x} cy={h.y} r={h.r} />
								<circle class="station-core" cx={h.x} cy={h.y} r={Math.max(3, h.r * 0.38)} />
								<text class="hub-label" x={h.x} y={h.y + h.r + 16} text-anchor="middle">
									{shortLabel(c.label, narrow ? 20 : 24)}
								</text>
								<text class="hub-count tnum" x={h.x} y={h.y + h.r + 30} text-anchor="middle">
									{c.count}{touched != null ? ` · ${touched} from thread` : ""}
								</text>
								<g transform="translate({h.x - MIX_W / 2} {h.y + h.r + 36})">
									<rect class="mix-summary" x="0" y="0" width={mix.s} height="5" />
									<rect class="mix-default" x={mix.s} y="0" width={mix.d} height="5" />
									<rect class="mix-detail" x={mix.s + mix.d} y="0" width={mix.x} height="5" />
								</g>
								<title
									>{c.label}: {c.tierMix.summary} summary · {c.tierMix.default} default · {c.tierMix
										.detail} detail</title
								>
							</g>
						{/if}
					{/each}
				</svg>
				<p class="map-footnote">
					Hover a cluster to highlight cross-cluster links; click any cluster or pinned memory to
					inspect.
				</p>
			{/if}
		</section>
	{:else}
		<!-- Micro level -->
		<nav class="crumbs" aria-label="Memory graph level">
			<button type="button" class="back" onclick={backToOverview}>← Overview</button>
			{#if focusCluster}
				<span class="crumb-sep">/</span>
				<button
					type="button"
					class="crumb"
					class:current={focus.kind === "cluster"}
					onclick={() => focusCluster && openCluster(focusCluster.id)}
				>
					{focusCluster.label}
					<span class="mono tnum">{focusCluster.count}</span>
				</button>
			{/if}
			{#if focus.kind === "node"}
				<span class="crumb-sep">/</span>
				<span class="crumb current mono">{focus.key}</span>
			{/if}
		</nav>

		{#if ego}
			<section class="stations" aria-label="Local neighborhood graph">
				<div class="trunk-head stations-head">
					<div class="head-left">
						<span class="kicker">Local neighborhood</span>
						<span class="mono tnum hint">
							{ego.nodes.length} shown{ego.hidden > 0
								? ` · ${ego.hidden} more within two hops`
								: ""}
						</span>
					</div>
					<span class="head-sub">Click any node to re-center</span>
				</div>
				<svg
					class="ego-map"
					viewBox="0 0 {ego.width} {ego.height}"
					width="100%"
					preserveAspectRatio="xMidYMin meet"
					role="group"
					aria-label="Local interchange around {ego.center}"
				>
					<g class="ego-edges">
						{#each ego.edges as e (`${e.source}|${e.target}|${e.relation}`)}
							{@const a = egoPos.get(e.source)}
							{@const b = egoPos.get(e.target)}
							{#if a && b}
								<line
									class="ego-edge"
									class:extra={!e.labeled}
									x1={a.x}
									y1={a.y}
									x2={b.x}
									y2={b.y}
								/>
								{#if e.labeled}
									<text
										class="rel-label"
										x={(a.x + b.x) / 2}
										y={(a.y + b.y) / 2 - 3}
										text-anchor="middle"
									>
										{e.relation}
									</text>
								{/if}
							{/if}
						{/each}
					</g>
					{#each ego.nodes as n (n.key)}
						{@const isCenter = n.key === ego.center}
						<g
							class="ego-node tier-{n.tier}"
							class:center={isCenter}
							class:touched={threadActive && nodeByKey.get(n.key)?.source === selectedThreadId}
							role="button"
							tabindex="0"
							aria-label="{n.key} ({n.tier})"
							data-key={n.key}
							data-hop={n.hop}
							onclick={() => openNode(n.key)}
							onkeydown={(e) => activateKey(e, () => openNode(n.key))}
						>
							<!-- 52 units tall: >= 44px even when the 360-unit stack renders at 320px wide. -->
							<rect class="hit" x={n.x - 80} y={n.y - 26} width="160" height="52" rx="4" />
							<circle
								cx={n.x}
								cy={n.y}
								r={TIER_R[n.tier] * (isCenter ? 1.5 : 1)}
								fill={lineColor(nodeByKey.get(n.key))}
							/>
							<text
								class="node-label"
								x={n.x}
								y={n.y + TIER_R[n.tier] * (isCenter ? 1.5 : 1) + 13}
								text-anchor="middle"
							>
								{egoLabel(n)}
							</text>
							<title>{n.key}</title>
						</g>
					{/each}
				</svg>
			</section>
		{:else}
			<p class="state">This memory is outside the graph overview.</p>
		{/if}
		<section class="curation" aria-label="Memory curation">
			{#if focusNode?.source}
				<button
					type="button"
					class="source-btn"
					onclick={() => onNavigate?.(`/line/${focusNode?.source}`)}
				>
					<span class="kicker">Source ↗</span>
					<span class="source-title">{focusNode.sourceThreadTitle ?? focusNode.source}</span>
				</button>
			{/if}
			{#if focusKey}
				{#await loadMemoryCurator()}
					<LoadingState label="Loading memory editor…" variant="bar" />
				{:then mod}
					{@const MemoryCurator = mod.default}
					<MemoryCurator
						entryKey={focusKey}
						{meta}
						onChanged={refresh}
						onSelect={openNode}
						{onDeleted}
					/>
				{/await}
			{/if}
			<div class="prune">
				<span class="kicker">Prefix prune</span>
				<input
					class="mono"
					type="text"
					placeholder="Key prefix"
					aria-label="Prune prefix"
					bind:value={prunePrefix}
				/>
				<button
					type="button"
					class="danger"
					disabled={!prunePrefix.trim() || pruning}
					onclick={prune}
				>
					Forget prefix
				</button>
				{#if pruneError}<span class="err" role="alert">{pruneError}</span>{/if}
			</div>
		</section>
	{/if}
</div>

<style>
	.memory-graph {
		display: flex;
		flex-direction: column;
		gap: 12px;
		height: 100%;
		padding: 18px 22px;
		background: var(--paper);
		overflow-y: auto;
		overflow-x: hidden;
	}
	.header {
		display: flex;
		align-items: center;
		flex-wrap: wrap;
		gap: 10px 14px;
	}
	.header-title {
		display: flex;
		align-items: baseline;
		flex-wrap: wrap;
		gap: 4px 12px;
	}
	.header-meta {
		font-size: 11px;
		color: var(--ink-3);
	}
	.kicker {
		font-size: 10.5px;
		font-weight: 600;
		letter-spacing: 0.16em;
		text-transform: uppercase;
		color: var(--ink-3);
	}
	.title {
		margin: 0;
		font-family: var(--font-header);
		font-size: 28px;
		font-weight: 700;
		letter-spacing: -0.02em;
		color: var(--ink);
	}
	.spacer {
		flex: 1;
	}
	.search-wrap {
		position: relative;
		min-width: 240px;
	}
	.search-hits {
		position: absolute;
		z-index: 5;
		top: 100%;
		right: 0;
		left: 0;
		margin: 2px 0 0;
		padding: 0;
		list-style: none;
		background: var(--paper);
		border: 1px solid var(--rule-soft);
		box-shadow: 0 6px 18px rgba(26, 24, 20, 0.12);
	}
	.search-status {
		padding: 6px 8px;
		font-size: 12px;
	}
	.search-hit {
		display: flex;
		gap: 8px;
		align-items: center;
		width: 100%;
		padding: 6px 8px;
		background: transparent;
		border: none;
		border-bottom: 1px solid var(--rule-faint);
		color: var(--ink);
		text-align: left;
		cursor: pointer;
		font-size: 12px;
	}
	.search-hit:hover,
	.search-hit:focus-visible {
		background: var(--accent-wash);
	}
	.hit-key {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.hit-tier {
		font-size: 10px;
		color: var(--ink-3);
		flex-shrink: 0;
	}
	.hit-tier.tier-pinned {
		color: var(--accent);
	}
	.hover-callout {
		display: flex;
		align-items: center;
		gap: 8px;
		padding: 6px 10px;
		border: 1px solid var(--rule-soft);
		background: var(--paper-2);
		font-size: 12px;
		align-self: flex-start;
	}
	.hover-dot {
		width: 10px;
		height: 10px;
		border-radius: 50%;
	}
	.hover-title {
		font-weight: 600;
		color: var(--ink);
	}
	.trunk,
	.stations,
	.curation {
		border: 1px solid var(--rule-soft);
		background: var(--paper-2);
		padding: 12px 14px;
	}
	.trunk-head {
		display: flex;
		justify-content: space-between;
		align-items: baseline;
		flex-wrap: wrap;
		gap: 6px 12px;
		margin-bottom: 8px;
	}
	.stations-head {
		padding-bottom: 8px;
		border-bottom: 1px solid var(--rule-faint);
	}
	.head-left {
		display: flex;
		align-items: baseline;
		flex-wrap: wrap;
		gap: 4px 10px;
	}
	.head-sub {
		font-size: 11px;
		color: var(--ink-3);
	}
	.budget-label,
	.hint {
		font-size: 11px;
		color: var(--ink-3);
	}
	.over {
		color: var(--accent);
	}
	/* Same bar grammar as ContextBar: segments over a paper-3 free remainder. */
	.budget-strip {
		display: flex;
		height: 10px;
		border: 1px solid var(--rule-soft);
		background: var(--paper-3);
		margin-bottom: 10px;
	}
	.bar-segment {
		min-width: 2px;
		opacity: 0.85;
		border-right: 1px solid rgba(255, 255, 255, 0.15);
		transition: flex-basis 0.3s ease;
	}
	.bar-segment.free {
		opacity: 1;
		border-right: none;
		background: var(--paper-3);
	}
	.pin-chips {
		display: flex;
		flex-wrap: wrap;
		gap: 6px;
	}
	.pin-chip {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		max-width: 100%;
		padding: 4px 9px;
		border: 1px solid var(--rule-soft);
		background: var(--paper);
		color: var(--ink);
		font-size: 12px;
		cursor: pointer;
		transition:
			border-color 0.12s ease,
			background 0.12s ease,
			opacity 0.18s ease;
	}
	.pin-chip:hover,
	.pin-chip:focus-visible {
		border-color: var(--accent);
		background: var(--accent-wash);
		outline: none;
	}
	.pin-chip .mono {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.pin-arrow {
		color: var(--ink-4);
		font-size: 13px;
		line-height: 1;
		flex-shrink: 0;
		transition: color 0.12s ease;
	}
	.pin-chip:hover .pin-arrow,
	.pin-chip.touched .pin-arrow {
		color: var(--accent);
	}
	.pin-chip.touched {
		border-color: var(--accent);
		background: var(--accent-wash);
		box-shadow: 0 0 0 1px var(--accent);
	}
	.pin-chip.dimmed,
	.hub.dimmed {
		opacity: 0.25;
	}
	.pin-dot {
		width: 8px;
		height: 8px;
		border-radius: 50%;
		flex-shrink: 0;
	}
	.cluster-map,
	.ego-map {
		display: block;
		height: auto;
		overflow: visible;
	}
	.interchange {
		opacity: 0.2;
		transition: opacity 0.18s ease;
	}
	.cluster-map.has-hover .interchange:not(.lit) {
		opacity: 0.08;
	}
	.interchange.lit {
		opacity: 0.7;
		stroke: var(--accent);
	}
	.hub,
	.ego-node {
		cursor: pointer;
		outline: none;
		transition: opacity 0.18s ease;
	}
	.hit {
		fill: transparent;
		stroke: transparent;
		stroke-width: 1;
		transition:
			fill 0.12s ease,
			stroke 0.12s ease;
	}
	.hub:hover .hit,
	.hub:focus-visible .hit,
	.ego-node:hover .hit,
	.ego-node:focus-visible .hit {
		fill: var(--accent-wash);
		stroke: color-mix(in srgb, var(--accent) 40%, transparent);
	}
	.station {
		fill: var(--paper);
		stroke: var(--ink);
		stroke-width: 2.5;
		transition: stroke 0.12s ease;
	}
	.station-core {
		fill: var(--ink);
		transition: fill 0.12s ease;
	}
	.hub:hover .station,
	.hub:focus-visible .station,
	.hub.hovered .station {
		stroke: var(--accent);
	}
	.hub:hover .station-core,
	.hub:focus-visible .station-core,
	.hub.hovered .station-core {
		fill: var(--accent);
	}
	.hub.touched .station {
		stroke: var(--accent);
		stroke-width: 4;
	}
	.hub-label,
	.node-label {
		font-family: var(--font-mono);
		font-size: 11px;
		fill: var(--ink);
		paint-order: stroke;
		stroke: var(--paper-2);
		stroke-width: 3.5;
		stroke-linejoin: round;
		pointer-events: none;
	}
	.hub-count {
		font-family: var(--font-body);
		font-size: 10px;
		fill: var(--ink-3);
		paint-order: stroke;
		stroke: var(--paper-2);
		stroke-width: 3;
		stroke-linejoin: round;
		pointer-events: none;
	}
	.mix-summary {
		fill: var(--ink);
		background: var(--ink);
	}
	.mix-default {
		fill: var(--ink-3);
		background: var(--ink-3);
	}
	.mix-detail {
		fill: var(--rule-soft);
		background: var(--rule-soft);
	}
	.legend {
		display: flex;
		align-items: center;
		flex-wrap: wrap;
		gap: 10px;
		font-size: 10px;
		letter-spacing: 0.12em;
		text-transform: uppercase;
		color: var(--ink-3);
	}
	.sw {
		display: inline-block;
		width: 10px;
		height: 6px;
		margin-right: 4px;
		vertical-align: middle;
	}
	.map-footnote {
		margin: 8px 0 0;
		font-size: 11px;
		color: var(--ink-3);
	}
	.crumbs {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 6px;
		font-size: 13px;
	}
	.back,
	.crumb {
		padding: 4px 10px;
		border: 1px solid var(--rule-soft);
		background: var(--paper-2);
		color: var(--ink);
		cursor: pointer;
		font-size: 12px;
	}
	.crumb.current {
		border-color: var(--ink);
	}
	span.crumb {
		cursor: default;
		overflow-wrap: anywhere;
	}
	.crumb-sep {
		color: var(--ink-4);
	}
	.ego-edge {
		stroke: var(--ink);
		stroke-width: 1.2;
		opacity: 0.45;
	}
	.ego-edge.extra {
		stroke-dasharray: 3 4;
		opacity: 0.25;
	}
	.rel-label {
		font-family: var(--font-mono);
		font-size: 9.5px;
		fill: var(--ink-3);
		paint-order: stroke;
		stroke: var(--paper);
		stroke-width: 3;
		pointer-events: none;
	}
	.ego-node circle {
		stroke: var(--paper);
		stroke-width: 1.5;
	}
	.ego-node.tier-pinned circle {
		stroke: var(--accent);
		stroke-width: 2.5;
	}
	.ego-node.center circle {
		stroke: var(--ink);
		stroke-width: 3;
	}
	.ego-node.center .node-label {
		font-weight: 700;
	}
	.ego-node.touched circle {
		stroke: var(--accent);
		stroke-width: 3;
	}
	.source-btn {
		display: flex;
		flex-direction: column;
		gap: 2px;
		width: 100%;
		margin-bottom: 12px;
		padding: 8px 10px;
		border: 1px solid var(--rule-soft);
		background: var(--paper);
		color: var(--ink);
		text-align: left;
		cursor: pointer;
	}
	.source-title {
		font-size: 13px;
		font-weight: 600;
	}
	.prune {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 8px;
		padding-top: 10px;
		border-top: 1px solid var(--rule-soft);
	}
	.prune input {
		font-size: 13px;
		padding: 5px 8px;
		border: 1px solid var(--rule-soft);
		background: var(--paper);
		color: var(--ink);
	}
	.danger {
		padding: 5px 10px;
		border: 1px solid var(--accent);
		background: transparent;
		color: var(--accent);
		cursor: pointer;
		font-size: 12px;
	}
	.danger:disabled {
		opacity: 0.4;
		cursor: default;
	}
	.ok {
		color: var(--ink-2);
		font-size: 13px;
	}
	.err {
		color: var(--accent);
		font-size: 13px;
	}
	.state {
		color: var(--ink-3);
		font-size: 13px;
		margin: 0;
	}
	.center-state {
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		gap: 10px;
		min-height: 240px;
		color: var(--ink-3);
		font-size: 13px;
	}
	.center-state p {
		margin: 0;
	}
	.loading-shell {
		display: flex;
		flex-direction: column;
		gap: 12px;
	}
	.loading-bar-row {
		display: flex;
		align-items: center;
		gap: 10px;
	}
	.loading-rail {
		width: 56px;
		height: 2px;
		background: var(--paper-3);
		position: relative;
		overflow: hidden;
		flex-shrink: 0;
	}
	.loading-rail::after {
		content: "";
		position: absolute;
		top: 0;
		left: -40%;
		width: 40%;
		height: 100%;
		background: var(--accent);
		animation: mg-slide 1.2s ease-in-out infinite;
	}
	.loading-text {
		font-family: var(--font-mono);
		font-size: 12px;
		color: var(--ink-3);
	}
	.skel-strip {
		animation: mg-pulse 1.4s ease-in-out infinite;
	}
	.skel-chip,
	.skel-inline,
	.skel-circle {
		display: inline-block;
		background: var(--paper-3);
		animation: mg-pulse 1.4s ease-in-out var(--delay, 0ms) infinite;
	}
	.skel-chip {
		height: 26px;
		border: 1px solid var(--rule-soft);
	}
	.skel-inline {
		height: 10px;
		border-radius: 2px;
	}
	.skel-inline.w-12 {
		width: 48px;
	}
	.skel-inline.w-16 {
		width: 68px;
	}
	.skel-inline.w-20 {
		width: 84px;
	}
	.skel-hub-grid {
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(140px, 1fr));
		gap: 20px 12px;
		padding: 18px 8px 10px;
	}
	.skel-hub {
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: 8px;
	}
	.skel-circle {
		width: 34px;
		height: 34px;
		border-radius: 50%;
	}
	@keyframes mg-slide {
		0% {
			left: -40%;
		}
		100% {
			left: 100%;
		}
	}
	@keyframes mg-pulse {
		0%,
		100% {
			opacity: 0.45;
		}
		50% {
			opacity: 1;
		}
	}
	@media (prefers-reduced-motion: reduce) {
		.loading-rail::after {
			animation: none;
			left: 30%;
		}
		.skel-strip,
		.skel-chip,
		.skel-inline,
		.skel-circle {
			animation: none;
		}
	}
	@keyframes pulse {
		0%,
		100% {
			opacity: 0.25;
		}
		50% {
			opacity: 1;
		}
	}

	/* Phone: everything stacks; every control is at least a 44px tap target. */
	@media (max-width: 640px) {
		.memory-graph {
			padding: 12px;
		}
		.search-wrap {
			min-width: 0;
			width: 100%;
		}
		.search,
		.search-hit,
		.pin-chip,
		.back,
		.crumb,
		.prune input,
		.danger,
		.center-state button {
			min-height: 44px;
		}
		.pin-chip {
			width: 100%;
		}
		.prune input {
			flex: 1;
		}
	}

	@media (prefers-reduced-motion: reduce) {
		.bar-segment,
		.pin-chip,
		.interchange,
		.hub,
		.ego-node {
			transition: none;
		}
	}
</style>
