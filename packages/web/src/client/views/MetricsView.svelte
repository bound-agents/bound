<script lang="ts">
	import { onDestroy, onMount } from "svelte";
	import type { MetricsResponse } from "../../server/routes/metrics";
	import CacheHitTimeline from "../components/CacheHitTimeline.svelte";
	import CostTimeline from "../components/CostTimeline.svelte";
	import DataTable from "../components/DataTable.svelte";
	import DateRangeBar from "../components/DateRangeBar.svelte";
	import LatencyBarChart from "../components/LatencyBarChart.svelte";
	import MetroCard from "../components/MetroCard.svelte";
	import MiniMetricChart from "../components/MiniMetricChart.svelte";
	import Page from "../components/Page.svelte";
	import SectionHeader from "../components/SectionHeader.svelte";
	import TokenBarChart from "../components/TokenBarChart.svelte";
	import { client } from "../lib/bound";
	import { formatRelativeTime } from "../lib/format-time";
	import { MetricsStore, providerRows } from "../lib/metrics-store";
	import { buildModelLabels, type ModelLabels } from "../lib/model-labels";
	import { fetchCached, peekCache, setCache } from "../lib/swr-cache";

	const store = new MetricsStore();

	const cachedMetrics = peekCache<MetricsResponse>("metrics:latest");
	const cachedRouting =
		peekCache<Awaited<ReturnType<typeof client.getRoutingModels>>>("routing:models");

	let from = $state(new Date(Date.now() - 24 * 3600_000).toISOString());
	let to = $state(new Date().toISOString());

	let pollInterval: ReturnType<typeof setInterval> | null = null;

	// Svelte $state bindings synced after each load()
	let data: MetricsResponse | null = $state(cachedMetrics ?? null);
	let initialLoading = $state(false);
	let refreshing = $state(false);
	let error: string | null = $state(null);
	let labels: ModelLabels = $state(buildModelLabels(cachedRouting?.models ?? []));
	const routeLabel = (id: string): string => labels.routeLabel(id);

	async function loadLabels(): Promise<void> {
		try {
			labels = buildModelLabels(
				(await fetchCached("routing:models", () => client.getRoutingModels())).models,
			);
		} catch {
			// Older servers without the routing API keep raw ids.
		}
	}

	function syncState(): void {
		if (store.state.data !== null) {
			data = store.state.data;
			setCache("metrics:latest", store.state.data);
		}
		initialLoading = store.state.initialLoading && data === null;
		refreshing = store.state.refreshing || (store.state.initialLoading && data !== null);
		error = store.state.error;
	}

	// Computed properties — totals are now sourced directly from
	// `data.tokens.totals` (the metrics route aggregates all four token classes
	// server-side). The headline number sums the four token classes so cache
	// traffic is not hidden from the operator on cache-heavy workloads.
	const tokensIn = $derived(data?.tokens.totals.tokens_in ?? 0);
	const tokensOut = $derived(data?.tokens.totals.tokens_out ?? 0);
	const totalCacheRead = $derived(data?.tokens.totals.cache_read ?? 0);
	const totalCacheWrite = $derived(data?.tokens.totals.cache_write ?? 0);
	const totalTokens = $derived(tokensIn + tokensOut + totalCacheRead + totalCacheWrite);

	async function loadMetrics(): Promise<void> {
		// store.load() synchronously sets refreshing/initialLoading before awaiting fetch.
		// We start it, sync the in-flight flags, then await completion and sync the result.
		const promise = store.load(from, to);
		syncState();
		await promise;
		syncState();
	}

	function handleRangeChange(newFrom: string, newTo: string): void {
		from = newFrom;
		to = newTo;
		loadMetrics();
	}

	function dateRangeIncludesNow(): boolean {
		const now = new Date();
		const toTime = new Date(to).getTime();
		// Consider "now" included if the range ends within 1 minute of now
		return toTime > now.getTime() - 60000;
	}

	onMount(() => {
		loadMetrics();
		void loadLabels();

		// Only poll when range includes "now"
		pollInterval = setInterval(() => {
			if (dateRangeIncludesNow()) {
				// Slide the whole window forward so a preset keeps its duration.
				const span = new Date(to).getTime() - new Date(from).getTime();
				const now = Date.now();
				to = new Date(now).toISOString();
				from = new Date(now - span).toISOString();
				loadMetrics();
			}
		}, 30000);
	});

	onDestroy(() => {
		if (pollInterval !== null) clearInterval(pollInterval);
	});

	// Column definitions for relay cycles table. Rows stay RAW (numbers,
	// booleans, ISO timestamps) so sortable columns sort on real values; the
	// per-column `format` projects them for display only.
	const relayCycleColumns = [
		{ key: "peer_site_id", label: "Peer", width: "1fr", mono: true, sortable: true },
		{ key: "direction", label: "Direction", width: "100px", sortable: true },
		{ key: "kind", label: "Kind", width: "100px", sortable: true },
		{
			key: "latency_ms",
			label: "Latency",
			width: "100px",
			mono: true,
			sortable: true,
			format: (v: unknown) => (v !== null && v !== undefined ? `${v}ms` : "—"),
		},
		{
			key: "success",
			label: "Status",
			width: "80px",
			sortable: true,
			format: (v: unknown) => (v ? "OK" : "FAIL"),
		},
		{
			key: "created_at",
			label: "Time",
			width: "140px",
			sortable: true,
			format: (v: unknown) => formatRelativeTime(String(v)),
		},
	];

	const pct = (v: unknown): string => `${(Number(v) * 100).toFixed(1)}%`;
	const providerColumns = [
		{ key: "provider", label: "Provider", width: "1fr", mono: true, sortable: true },
		{
			key: "turns",
			label: "Turns",
			width: "90px",
			mono: true,
			sortable: true,
			format: (v: unknown) => Number(v).toLocaleString(),
		},
		{ key: "turn_share", label: "Turn %", width: "80px", mono: true, sortable: true, format: pct },
		{
			key: "tokens",
			label: "Tokens",
			width: "120px",
			mono: true,
			sortable: true,
			format: (v: unknown) => Number(v).toLocaleString(),
		},
		{
			key: "cost_usd",
			label: "Cost",
			width: "100px",
			mono: true,
			sortable: true,
			format: (v: unknown) => `$${Number(v).toFixed(4)}`,
		},
		{ key: "cost_share", label: "Cost %", width: "80px", mono: true, sortable: true, format: pct },
		{ key: "errors", label: "Errors", width: "70px", mono: true, sortable: true },
	];

	// Older servers omit `byProvider`; the table is hidden rather than empty.
	const providerTableRows = $derived(
		providerRows(data?.tokens.byProvider ?? []) as unknown as Record<string, unknown>[],
	);

	function providerRowAccent(row: Record<string, unknown>): string | null {
		return Number(row.errors) > 0 ? "var(--warn)" : null;
	}

	const relayCycleRows = $derived(
		(data?.relay.recentCycles ?? []) as unknown as Record<string, unknown>[],
	);

	// Per-kind relay breakdown (#457). Streaming kinds carry cumulative LLM
	// generation time, so they are labelled apart from RPC/control kinds.
	// Older servers omit `byKind`; the table hides.
	const latencyMs = (v: unknown): string =>
		v !== null && v !== undefined ? `${Math.round(Number(v)).toLocaleString()}ms` : "—";
	const relayKindColumns = [
		{ key: "kind", label: "Kind", width: "1fr", mono: true, sortable: true },
		{
			key: "streaming",
			label: "Measures",
			width: "110px",
			sortable: true,
			format: (v: unknown) => (v ? "Streaming" : "RPC"),
		},
		{
			key: "cycles",
			label: "Cycles",
			width: "80px",
			mono: true,
			sortable: true,
			format: (v: unknown) => Number(v).toLocaleString(),
		},
		{ key: "samples", label: "Samples", width: "80px", mono: true, sortable: true },
		{
			key: "avg_latency_ms",
			label: "Avg",
			width: "100px",
			mono: true,
			sortable: true,
			format: latencyMs,
		},
		{
			key: "p95_latency_ms",
			label: "P95",
			width: "100px",
			mono: true,
			sortable: true,
			format: latencyMs,
		},
		{ key: "failure_count", label: "Failed", width: "70px", mono: true, sortable: true },
	];
	const relayKindRows = $derived(
		(data?.relay.byKind ?? []) as unknown as Record<string, unknown>[],
	);
	function relayKindRowAccent(row: Record<string, unknown>): string | null {
		if (Number(row.failure_count) > 0) return "var(--warn)";
		return row.streaming ? "var(--line-5)" : null;
	}
	const relayP95 = $derived(data?.relay.totals.p95_latency_ms ?? null);

	// Fallback attribution (#394). Older servers omit it; the section hides.
	const fallback = $derived(data?.tokens.fallbackAttribution ?? null);
	const fallbackByModel = $derived.by(() => {
		const out: Record<string, { turns: number; cost_usd: number; total_cost_usd: number }> = {};
		for (const m of data?.tokens.byModel ?? []) {
			if ((m.substituted_turns ?? 0) > 0) {
				out[m.model_id] = {
					turns: m.substituted_turns,
					cost_usd: m.substituted_cost_usd ?? 0,
					total_cost_usd: m.cost_usd,
				};
			}
		}
		return out;
	});
	const fallbackTableRows = $derived(
		(fallback?.byRequestedModel ?? []).map((r) => ({
			requested: routeLabel(r.requested_model),
			served: routeLabel(r.model_id),
			turns: r.turn_count,
			tokens: r.tokens,
			cost_usd: r.cost_usd,
		})) as unknown as Record<string, unknown>[],
	);
	const fallbackColumns = [
		{ key: "requested", label: "Requested", mono: true, sortable: true },
		{ key: "served", label: "Served by", mono: true, sortable: true },
		{ key: "turns", label: "Turns", width: "80px", mono: true, sortable: true },
		{
			key: "tokens",
			label: "Tokens",
			width: "110px",
			mono: true,
			sortable: true,
			format: (v: unknown) => Number(v).toLocaleString(),
		},
		{
			key: "cost_usd",
			label: "Cost",
			width: "100px",
			mono: true,
			sortable: true,
			format: (v: unknown) => `$${Number(v).toFixed(4)}`,
		},
	];
	const fallbackTurnPct = $derived(
		fallback && data && data.tokens.totals.turn_count > 0
			? (fallback.substituted_turns / data.tokens.totals.turn_count) * 100
			: 0,
	);

	// Row accent function for relay cycles
	function relayRowAccent(row: Record<string, unknown>): string | null {
		if (row.success === false) return "var(--err)";
		if (row.expired === true) return "var(--warn)";
		return null;
	}

	// Format helpers for mini-chart axis/tooltip labels
	const formatPctAxis = (v: number): string => `${(v * 100).toFixed(0)}%`;
	const formatPctTooltip = (v: number): string => `${(v * 100).toFixed(1)}%`;
</script>

<Page>
	{#snippet children()}
		<SectionHeader number={7} subtitle="Performance Analytics" title="Metrics" />

		<DateRangeBar {from} {to} onRangeChange={handleRangeChange} disabled={initialLoading} />

		{#if initialLoading}
			<div class="state">
				<p>Loading metrics…</p>
			</div>
		{:else if error && !data}
			<div class="state err">
				<p>{error}</p>
			</div>
		{:else if data}
			{#if error}
				<div class="refresh-error">
					<p>{error}</p>
				</div>
			{/if}
			{#if refreshing}
				<div class="refresh-indicator" aria-live="polite">
					<span class="refresh-dot"></span> Refreshing…
				</div>
			{/if}
			{#if data.tokens.totals.turn_count === 0 && data.relay.totals.total_cycles === 0}
				<div class="state">
					<p>No data in the selected range.</p>
				</div>
			{:else}
				<SectionHeader number={1} subtitle="Cost observability" title="Tokens" />

				{#if data.tokens.totals.turn_count === 0}
					<div class="state">
						<p>No turns recorded in the selected range.</p>
					</div>
				{:else}
					<div class="metrics-cards">
						<MetroCard accentColor="var(--line-3)">
							{#snippet children()}
								<span class="metric-label">Total Tokens</span>
								<span class="metric-value">{totalTokens.toLocaleString()}</span>
								<div class="token-breakdown">
									<div class="token-row">
										<span class="token-row-label token-row-input">↑ Input</span>
										<span class="token-row-value mono tnum">{tokensIn.toLocaleString()}</span>
									</div>
									<div class="token-row">
										<span class="token-row-label token-row-output">↓ Output</span>
										<span class="token-row-value mono tnum">{tokensOut.toLocaleString()}</span>
									</div>
									<div class="token-row">
										<span class="token-row-label token-row-cache-read">⟲ Cache read</span>
										<span class="token-row-value mono tnum">{totalCacheRead.toLocaleString()}</span>
									</div>
									<div class="token-row">
										<span class="token-row-label token-row-cache-write">⟳ Cache write</span>
										<span class="token-row-value mono tnum">{totalCacheWrite.toLocaleString()}</span
										>
									</div>
								</div>
							{/snippet}
						</MetroCard>

						<MetroCard accentColor="var(--line-0)">
							{#snippet children()}
								<span class="metric-label">Total Cost</span>
								<span class="metric-value">${data.tokens.totals.cost_usd.toFixed(4)}</span>
							{/snippet}
						</MetroCard>

						<MetroCard accentColor="var(--line-5)">
							{#snippet children()}
								<span class="metric-label">Turn Count</span>
								<span class="metric-value">{data.tokens.totals.turn_count.toLocaleString()}</span>
							{/snippet}
						</MetroCard>
					</div>
					<TokenBarChart data={data.tokens.byModel} labelFor={routeLabel} />
					<CostTimeline
						data={data.tokens.costByModelTimeline}
						labelFor={routeLabel}
						{fallbackByModel}
					/>

					{#if fallback && fallback.substituted_turns > 0}
						<div class="table-caption fallback-summary">
							Fallback substitutions: {fallback.substituted_turns.toLocaleString()} turns ({fallbackTurnPct.toFixed(
								1,
							)}%) · {fallback.substituted_tokens.toLocaleString()} tokens · ${fallback.substituted_cost_usd.toFixed(
								4,
							)}
						</div>
						<div class="provider-table fallback-table">
							<DataTable columns={fallbackColumns} rows={fallbackTableRows} sortable={true} />
						</div>
					{/if}
					{#if providerTableRows.length > 0}
						<div class="table-caption">By provider</div>
						<div class="provider-table">
							<DataTable
								columns={providerColumns}
								rows={providerTableRows}
								sortable={true}
								rowAccent={providerRowAccent}
							/>
						</div>
					{/if}
				{/if}

				<SectionHeader number={2} subtitle="This host only" title="Relay Performance" />

				{#if data.relay.totals.total_cycles === 0}
					<div class="state">
						<p>No relay cycles recorded in the selected range.</p>
					</div>
				{:else}
					<div class="metrics-cards">
						<MetroCard
							accentColor={data.relay.totals.success_rate >= 0.95
								? "var(--ok)"
								: data.relay.totals.success_rate >= 0.8
									? "var(--warn)"
									: "var(--err)"}
						>
							{#snippet children()}
								<span class="metric-label">Success Rate</span>
								<span class="metric-value"
									>{(data.relay.totals.success_rate * 100).toFixed(1)}%</span
								>
							{/snippet}
						</MetroCard>

						<MetroCard accentColor="var(--line-3)">
							{#snippet children()}
								<div class="relay-latency-card">
									<span class="metric-label">Relay RPC Latency</span>
									<span class="metric-value"
										>{Math.round(data.relay.totals.avg_latency_ms).toLocaleString()}ms</span
									>
									{#if relayP95 !== null}
										<span class="metric-sub mono tnum"
											>P95 {Math.round(relayP95).toLocaleString()}ms</span
										>
									{/if}
									<span class="metric-sub"
										>Avg dispatch/RPC latency · excludes streaming inference (stream flushes)</span
									>
								</div>
							{/snippet}
						</MetroCard>

						<MetroCard
							accentColor={data.relay.totals.expired_count > 0 ? "var(--warn)" : "var(--ok)"}
						>
							{#snippet children()}
								<span class="metric-label">Expired Count</span>
								<span class="metric-value">{data.relay.totals.expired_count}</span>
							{/snippet}
						</MetroCard>
					</div>

					<LatencyBarChart data={data.relay.byHost} />

					{#if relayKindRows.length > 0}
						<div class="table-caption relay-kind-caption">
							By kind · Streaming rows (stream_chunk, stream_end) record cumulative LLM generation
							time per flush, not relay transport latency
						</div>
						<div class="relay-kind-table">
							<DataTable
								columns={relayKindColumns}
								rows={relayKindRows}
								sortable={true}
								rowAccent={relayKindRowAccent}
							/>
						</div>
					{/if}

					<!-- The server returns at most the latest 50 cycles; label the
					     window so the table isn't mistaken for the full range. -->
					<div class="relay-table-caption">
						{#if data.relay.totals.total_cycles > relayCycleRows.length}
							Latest {relayCycleRows.length} of {data.relay.totals.total_cycles.toLocaleString()} cycles
							in range
						{:else}
							{relayCycleRows.length} cycle{relayCycleRows.length === 1 ? "" : "s"} in range
						{/if}
					</div>
					<div class="relay-table-scroll">
						<DataTable
							columns={relayCycleColumns}
							rows={relayCycleRows}
							sortable={true}
							rowAccent={relayRowAccent}
						/>
					</div>
				{/if}

				<SectionHeader
					number={3}
					subtitle="Context Pipeline Performance"
					title="Context Assembly"
				/>

				{#if data.context.totals.total_turns_with_debug === 0}
					<div class="state">
						<p>No context data in the selected range.</p>
					</div>
				{:else}
					<div class="metrics-cards">
						<MetroCard
							accentColor={data.context.totals.last_cache_hit_rate >= 0.8
								? "var(--ok)"
								: data.context.totals.last_cache_hit_rate >= 0.5
									? "var(--warn)"
									: "var(--err)"}
						>
							{#snippet children()}
								<span class="metric-label">Cache Hit Rate</span>
								<span class="metric-value"
									>{(data.context.totals.last_cache_hit_rate * 100).toFixed(1)}%</span
								>
								<span class="metric-unit">last turn</span>
							{/snippet}
						</MetroCard>

						<MetroCard
							accentColor={data.context.totals.budget_pressure_count === 0
								? "var(--ok)"
								: "var(--warn)"}
						>
							{#snippet children()}
								<span class="metric-label">Budget Pressure</span>
								<span class="metric-value">{data.context.totals.budget_pressure_count}</span>
								<span class="metric-unit">turns</span>
							{/snippet}
						</MetroCard>

						<MetroCard accentColor="var(--line-3)">
							{#snippet children()}
								<span class="metric-label">Avg Truncation</span>
								<span class="metric-value"
									>{data.context.totals.avg_truncated_messages.toFixed(1)}</span
								>
								<span class="metric-unit">msgs</span>
							{/snippet}
						</MetroCard>

						<MetroCard accentColor={totalCacheRead > 0 ? "var(--ok)" : "var(--idle)"}>
							{#snippet children()}
								<span class="metric-label">Cache Tokens</span>
								<span class="metric-value"
									>{(totalCacheRead + totalCacheWrite).toLocaleString()}</span
								>
								<div class="token-breakdown">
									<div class="token-row">
										<span class="token-row-label token-row-cache-read">↑ Read</span>
										<span class="token-row-value mono tnum">{totalCacheRead.toLocaleString()}</span>
									</div>
									<div class="token-row">
										<span class="token-row-label token-row-cache-write">↓ Write</span>
										<span class="token-row-value mono tnum">{totalCacheWrite.toLocaleString()}</span
										>
									</div>
								</div>
							{/snippet}
						</MetroCard>
					</div>

					<CacheHitTimeline data={data.context.timeline} />

					<div class="sparkline-row">
						<div class="sparkline-item">
							<MiniMetricChart
								title="Budget pressure (% of turns)"
								color="var(--line-1)"
								yMin={0}
								yMax={1}
								formatValue={formatPctTooltip}
								formatAxis={formatPctAxis}
								data={data.context.timeline.map((d) => ({
									date: d.date,
									value: d.budget_pressure_pct,
								}))}
							/>
						</div>

						<div class="sparkline-item">
							<MiniMetricChart
								title="Context utilization (avg % of window)"
								color="var(--line-3)"
								yMin={0}
								yMax={1}
								formatValue={formatPctTooltip}
								formatAxis={formatPctAxis}
								data={data.context.timeline.map((d) => ({
									date: d.date,
									value: d.avg_context_utilization,
								}))}
							/>
						</div>
					</div>
				{/if}
			{/if}
		{/if}
	{/snippet}
</Page>

<style>
	.state {
		padding: 40px 16px;
		text-align: center;
		color: var(--ink-3);
		font-style: italic;
	}

	.state.err {
		color: var(--err);
	}

	.metrics-cards {
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(200px, 1fr));
		gap: 16px;
		margin: 16px 0;
	}

	.metric-label {
		display: block;
		font-size: 12px;
		color: var(--ink-3);
		margin-bottom: 8px;
		text-transform: uppercase;
		letter-spacing: 0.5px;
	}

	.metric-value {
		display: block;
		font-size: 24px;
		font-weight: 600;
		color: var(--ink);
	}

	.metric-sub {
		display: block;
		font-size: 11px;
		color: var(--ink-3);
		margin-top: 4px;
	}

	.metric-unit {
		display: block;
		font-size: 11px;
		color: var(--ink-3);
		margin-top: 4px;
		text-transform: capitalize;
	}

	.token-breakdown {
		display: flex;
		flex-direction: column;
		gap: 2px;
		margin-top: 8px;
		font-size: 12px;
	}

	.token-row {
		display: flex;
		justify-content: space-between;
		align-items: baseline;
		gap: 8px;
	}

	.token-row-label {
		color: var(--ink-3);
	}

	.token-row-input {
		color: var(--line-3);
	}

	.token-row-output {
		color: var(--line-0);
	}

	.token-row-cache-read {
		color: var(--ok);
	}

	.token-row-cache-write {
		color: var(--warn);
	}

	.token-row-value {
		color: var(--ink);
		font-variant-numeric: tabular-nums;
	}

	.sparkline-row {
		display: grid;
		grid-template-columns: 1fr 1fr;
		gap: 16px;
		margin: 16px 0;
		padding: 8px;
		background: var(--paper);
		border: 1px solid var(--rule-soft);
		border-radius: 8px;
	}

	.sparkline-item {
		display: flex;
		flex-direction: column;
		min-width: 0; /* allow shrink within grid track */
	}

	.table-caption,
	.relay-table-caption {
		font-size: 11px;
		color: var(--ink-3);
		font-family: var(--font-body);
		font-variant-numeric: tabular-nums;
		font-variant-numeric: tabular-nums;
		margin: 12px 0 6px;
	}

	.provider-table,
	.relay-kind-table,
	.relay-table-scroll {
		max-height: 400px;
		overflow-y: auto;
		border: 1px solid var(--rule-soft);
		border-radius: 8px;
	}

	.refresh-indicator {
		display: flex;
		align-items: center;
		gap: 6px;
		font-size: 12px;
		color: var(--ink-3);
		padding: 4px 12px;
		margin-bottom: 8px;
	}

	.refresh-dot {
		width: 6px;
		height: 6px;
		border-radius: 50%;
		background: var(--line-3);
		animation: pulse 1.2s ease-in-out infinite;
	}

	@keyframes pulse {
		0%,
		100% {
			opacity: 0.4;
		}
		50% {
			opacity: 1;
		}
	}

	.refresh-error {
		padding: 8px 12px;
		margin-bottom: 8px;
		font-size: 12px;
		color: var(--err);
		background: color-mix(in srgb, var(--err) 8%, transparent);
		border: 1px solid color-mix(in srgb, var(--err) 20%, transparent);
		border-radius: 4px;
	}

	@media (max-width: 960px) {
		.metrics-cards {
			grid-template-columns: 1fr;
		}

		.sparkline-row {
			grid-template-columns: 1fr;
		}
	}
</style>
