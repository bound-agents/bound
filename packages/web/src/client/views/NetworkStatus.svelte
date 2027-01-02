<script lang="ts">
	import { onDestroy, onMount } from "svelte";
	import LineBadge from "../components/LineBadge.svelte";
	import Page from "../components/Page.svelte";
	import SectionHeader from "../components/SectionHeader.svelte";
	import StatusChip from "../components/StatusChip.svelte";
	import TicketTab from "../components/TicketTab.svelte";
	import TopologyDiagram from "../components/TopologyDiagram.svelte";
	import { client } from "../lib/bound";
	import { buildModelLabels, compareLabels, parseRouteId } from "../lib/model-labels";
	import { groupByProvider, startsExpanded } from "../lib/network-capabilities";
	import { fetchCached, peekCache } from "../lib/swr-cache";
	import { pausedRecovery, recoveryReason, type SyncRecoveryInfo } from "../lib/sync-recovery";

	/** Mounted inside a tab shell: render a compact panel toolbar, not page chrome. */
	let { embedded = false }: { embedded?: boolean } = $props();

	interface HostInfo {
		site_id: string;
		host_name: string;
		version: string | null;
		sync_url: string | null;
		online_at: string | null;
		models: string | null;
		mcp_tools: string | null;
		modified_at: string;
		/** #430: booted sync crypto suite; null/absent when the host advertises none. */
		crypto_suite?: string | null;
		/** #430: peer site ids this host holds a pre-shared key for; null/absent when unknown. */
		psk_peers?: string[] | null;
	}

	interface SyncStateInfo {
		peer_site_id: string;
		last_received: string;
		last_sent: string;
		last_sync_at: string | null;
		sync_errors: number;
	}

	interface NetworkData {
		hosts: HostInfo[];
		hub: { siteId: string; hostName: string } | null;
		syncState: SyncStateInfo[];
		/** #1125: host-local recovery state; absent on older servers. */
		syncRecovery?: SyncRecoveryInfo[];
		localSiteId: string;
	}

	const ONLINE_THRESHOLD_MS = 5 * 60 * 1000;

	const cachedNetwork = peekCache<NetworkData>("network");
	let networkData: NetworkData | null = $state(cachedNetwork ?? null);
	let loading = $state(!cachedNetwork);
	let error = $state<string | null>(null);

	let pollInterval: ReturnType<typeof setInterval> | null = null;

	async function loadNetwork(force = false): Promise<void> {
		try {
			networkData = (await fetchCached("network", () => client.getNetwork(), {
				force,
			})) as unknown as NetworkData;
			error = null;
		} catch (err) {
			console.error("Failed to load network status:", err);
			error = "Failed to load network status";
		}
		loading = false;
	}

	onMount(() => {
		loadNetwork();
		pollInterval = setInterval(() => void loadNetwork(true), 10000);
	});

	onDestroy(() => {
		if (pollInterval !== null) clearInterval(pollInterval);
	});

	function isLocal(host: HostInfo): boolean {
		return networkData?.localSiteId === host.site_id;
	}

	function isOnline(host: HostInfo): boolean {
		if (isLocal(host)) return true;
		const ts = host.modified_at ?? host.online_at;
		if (!ts) return false;
		return Date.now() - new Date(ts).getTime() < ONLINE_THRESHOLD_MS;
	}

	function relativeTime(iso: string | null): string {
		if (!iso) return "never";
		const diff = Date.now() - new Date(iso).getTime();
		const mins = Math.floor(diff / 60_000);
		if (mins < 1) return "just now";
		if (mins < 60) return `${mins}m ago`;
		const hours = Math.floor(mins / 60);
		if (hours < 24) return `${hours}h ago`;
		return `${Math.floor(hours / 24)}d ago`;
	}

	function getSyncForPeer(peerSiteId: string): SyncStateInfo | null {
		if (!networkData) return null;
		return networkData.syncState.find((s) => s.peer_site_id === peerSiteId) ?? null;
	}

	/** `paused`: connected, but outbound replay is held for sync recovery (#1125). */
	type SyncHealth = "healthy" | "degraded" | "paused" | "unreachable" | "unknown";

	const SYNC_DEGRADED_MS = 5 * 60 * 1000;
	const SYNC_UNREACHABLE_MS = 10 * 60 * 1000;

	/** Wall-clock prefix of an HLC (`YYYY-MM-DDTHH:MM:SS.sssZ_<counter>_<site>`) or bare ISO time. */
	function hlcWallClockMs(value: string | null | undefined): number | null {
		if (!value) return null;
		const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)(?:_|$)/.exec(value);
		if (!match) return null;
		const ms = Date.parse(match[1]);
		return Number.isFinite(ms) ? ms : null;
	}

	/**
	 * `last_sync_at` advances on outbound sends and ACKs, so it stays fresh while
	 * inbound sync is frozen. When the peer's own heartbeat row is also stale,
	 * an old `last_received` cursor means nothing is arriving from that peer.
	 */
	function inboundStall(s: SyncStateInfo, host?: HostInfo): "degraded" | "unreachable" | null {
		if (!host || isOnline(host)) return null;
		const receivedMs = hlcWallClockMs(s.last_received);
		if (receivedMs === null) return null;
		const age = Date.now() - receivedMs;
		if (age > SYNC_UNREACHABLE_MS) return "unreachable";
		if (age > SYNC_DEGRADED_MS) return "degraded";
		return null;
	}

	const HEALTH_SEVERITY: Record<SyncHealth, number> = {
		unknown: 0,
		healthy: 1,
		degraded: 2,
		paused: 3,
		unreachable: 4,
	};

	function computeSyncHealth(s: SyncStateInfo | null, host?: HostInfo): SyncHealth {
		const health = linkHealth(s, host);
		if (!host || health === "unreachable") return health;
		return pausedRecovery(networkData?.syncRecovery, host.site_id) ? "paused" : health;
	}

	function linkHealth(s: SyncStateInfo | null, host?: HostInfo): SyncHealth {
		if (s?.last_sync_at) {
			const lastSyncMs = Date.now() - new Date(s.last_sync_at).getTime();
			let health: SyncHealth;
			if (lastSyncMs > SYNC_UNREACHABLE_MS) health = "unreachable";
			else if (s.sync_errors > 0) health = "degraded";
			else if (lastSyncMs < SYNC_DEGRADED_MS) health = "healthy";
			else health = "degraded";
			const stall = inboundStall(s, host);
			return stall !== null && HEALTH_SEVERITY[stall] > HEALTH_SEVERITY[health] ? stall : health;
		}
		if (host) {
			const ts = host.modified_at ?? host.online_at;
			if (ts) {
				const age = Date.now() - new Date(ts).getTime();
				if (age < ONLINE_THRESHOLD_MS) return "healthy";
				if (age < 10 * 60 * 1000) return "degraded";
				return "unreachable";
			}
		}
		return "unknown";
	}

	function parseModels(modelsStr: string | null): string[] {
		if (!modelsStr) return [];
		try {
			const parsed = JSON.parse(modelsStr);
			if (!Array.isArray(parsed)) return [];
			const labels = parsed.map((entry: unknown) => {
				if (typeof entry === "string") return entry;
				const e = entry as { id?: string; route_id?: string; provider_model_id?: string };
				const route = e.route_id ? parseRouteId(e.route_id) : null;
				if (route && e.provider_model_id) return `${route.provider}:${e.provider_model_id}`;
				return buildModelLabels([]).routeLabel(e.route_id ?? e.id ?? "unknown");
			});
			return labels.sort(compareLabels);
		} catch {
			return [];
		}
	}

	function parseMcpTools(toolsStr: string | null): string[] {
		if (!toolsStr) return [];
		try {
			const parsed = JSON.parse(toolsStr);
			if (!Array.isArray(parsed)) return [];
			return parsed as string[];
		} catch {
			return [];
		}
	}

	function peerName(siteId: string): string {
		return networkData?.hosts.find((h) => h.site_id === siteId)?.host_name ?? siteId.slice(0, 10);
	}

	/** PSK peers a host advertises, as host names; null when it advertises nothing. */
	function pskPeerNames(host: HostInfo): string[] | null {
		if (!Array.isArray(host.psk_peers)) return null;
		return host.psk_peers.map(peerName).sort((a, b) => a.localeCompare(b));
	}

	/**
	 * PSK state of the local node's session with a peer, from the local host's
	 * own advertisement. "unknown" when the local host publishes no status.
	 */
	function localPskState(peerSiteId: string): "on" | "off" | "unknown" {
		const local = networkData?.hosts.find((h) => h.site_id === networkData?.localSiteId);
		if (!local || !Array.isArray(local.psk_peers)) return "unknown";
		return local.psk_peers.includes(peerSiteId) ? "on" : "off";
	}

	const syncHealthMap = $derived.by(() => {
		const map = new Map<string, SyncHealth>();
		if (!networkData) return map;
		for (const host of networkData.hosts) {
			if (isLocal(host)) {
				map.set(host.site_id, "healthy");
				continue;
			}
			const s = getSyncForPeer(host.site_id);
			map.set(host.site_id, computeSyncHealth(s, host));
		}
		return map;
	});

	interface MeshRow {
		id: string;
		peer: string;
		sent: string;
		received: string;
		lastSync: string;
		errors: number;
		psk: "on" | "off" | "unknown";
	}

	const syncMeshRows = $derived.by<MeshRow[]>(() => {
		const nd = networkData;
		if (!nd) return [];
		return nd.syncState
			.map((sync: SyncStateInfo): MeshRow => {
				const hostEntry = nd.hosts.find((h) => h.site_id === sync.peer_site_id);
				return {
					id: sync.peer_site_id,
					peer: hostEntry?.host_name ?? sync.peer_site_id.slice(0, 10),
					sent: sync.last_sent,
					received: sync.last_received,
					lastSync: relativeTime(sync.last_sync_at),
					errors: sync.sync_errors,
					psk: localPskState(sync.peer_site_id),
				};
			})
			.sort((a: MeshRow, b: MeshRow) => a.peer.localeCompare(b.peer));
	});
</script>

<Page {embedded}>
	{#snippet children()}
		<SectionHeader
			compact={embedded}
			subtitle="Hosts and sync mesh"
			title={embedded ? "Topology & hosts" : "Network"}
		>
			{#snippet actions()}
				<TicketTab>
					{#snippet children()}Auto-refresh 10s{/snippet}
				</TicketTab>
			{/snippet}
		</SectionHeader>

		{#if loading}
			<div class="state">
				<p>Scanning network…</p>
			</div>
		{:else if error && !networkData}
			<div class="state err">
				<p>{error}</p>
			</div>
		{:else if networkData}
			{#if error}
				<p class="poll-warning" role="alert">{error} — showing last known state.</p>
			{/if}
			<TopologyDiagram
				hosts={networkData.hosts}
				hub={networkData.hub}
				syncHealth={syncHealthMap}
				localSiteId={networkData.localSiteId}
			/>

			<div class="host-grid">
				{#each networkData.hosts as host, idx (host.site_id)}
					{@const online = isOnline(host)}
					{@const isHub = networkData.hub?.siteId === host.site_id}
					{@const syncState = getSyncForPeer(host.site_id)}
					{@const health = isLocal(host) ? "healthy" : computeSyncHealth(syncState, host)}
					{@const recovery = isLocal(host)
						? null
						: pausedRecovery(networkData.syncRecovery, host.site_id)}
					{@const models = parseModels(host.models)}
					{@const mcpTools = parseMcpTools(host.mcp_tools)}
					{@const pskNames = pskPeerNames(host)}
					{@const stateColor = !online
						? "var(--err)"
						: health === "healthy"
							? "var(--ok)"
							: health === "degraded" || health === "paused"
								? "var(--warn)"
								: health === "unreachable"
									? "var(--err)"
									: "var(--ink-3)"}
					<div class="host-card">
						<div class="band" style="background: {stateColor}"></div>
						<div class="card-body">
							<div class="card-top">
								<LineBadge lineIndex={idx + 2} size="compact" />
								<div class="card-title">
									<h3 title={host.host_name}>{host.host_name}</h3>
									<div class="site-id mono">{host.site_id.slice(0, 12)}</div>
								</div>
								<div class="card-right">
									{#if isHub}
										<span class="hub-badge">HUB</span>
									{/if}
									<StatusChip status={online ? "online" : "offline"} />
								</div>
							</div>

							<div class="fields">
								{#if host.version}
									<div class="row">
										<span class="kicker">Version</span>
										<span class="mono">{host.version}</span>
									</div>
								{/if}
								<div class="row">
									<span class="kicker">Last seen</span>
									<span class="val tnum">{relativeTime(host.modified_at)}</span>
								</div>
								<div class="row">
									<span class="kicker">Sync</span>
									<span class="val sync-health" style="color: {stateColor}">
										{health === "paused" ? "CONNECTED, REPLICATION PAUSED" : health.toUpperCase()}
									</span>
								</div>
								{#if recovery}
									<div class="row">
										<span class="kicker">Recovery</span>
										<span class="val sync-recovery" style="color: var(--warn)">
											{recoveryReason(recovery)}
										</span>
									</div>
								{/if}
								<div class="row">
									<span class="kicker">Errors (24h)</span>
									<span
										class="val tnum"
										style="color: {syncState && syncState.sync_errors > 0
											? 'var(--err)'
											: 'var(--ink-2)'}"
									>
										{syncState?.sync_errors ?? 0}
									</span>
								</div>
								<div class="row">
									<span class="kicker">Crypto</span>
									<span class="mono crypto-suite">{host.crypto_suite ?? "unknown"}</span>
								</div>
								<div class="row">
									<span class="kicker">PSK peers</span>
									<span class="val psk-peers" title={pskNames?.join(", ") ?? ""}>
										{pskNames === null
											? "unknown"
											: pskNames.length === 0
												? "none"
												: pskNames.join(", ")}
									</span>
								</div>
							</div>

							{#if models.length > 0 || mcpTools.length > 0}
								<div class="capabilities">
									{#if models.length > 0}
										<details class="cap cap-models" open={startsExpanded(models.length)}>
											<summary>
												<span class="cap-caret" aria-hidden="true">▸</span>
												<span class="kicker">Models</span>
												<span class="cap-count tnum">{models.length}</span>
											</summary>
											{#each groupByProvider(models) as group (group.name)}
												<div class="cap-group">
													{#if group.name}
														<div class="cap-provider">
															<span class="mono">{group.name}</span>
															<span class="cap-provider-count tnum">{group.items.length}</span>
														</div>
													{/if}
													<div class="pills">
														{#each group.items as m}
															<span class="pill" title={group.name ? `${group.name}:${m}` : m}
																>{m}</span
															>
														{/each}
													</div>
												</div>
											{/each}
										</details>
									{/if}
									{#if mcpTools.length > 0}
										<details class="cap cap-mcp" open={startsExpanded(mcpTools.length)}>
											<summary>
												<span class="cap-caret" aria-hidden="true">▸</span>
												<span class="kicker">MCP servers</span>
												<span class="cap-count tnum">{mcpTools.length}</span>
											</summary>
											<div class="cap-group">
												<div class="pills">
													{#each [...mcpTools].sort((a, b) => a.localeCompare(b)) as t}
														<span class="pill pill-outline" title={t}>{t}</span>
													{/each}
												</div>
											</div>
										</details>
									{/if}
								</div>
							{/if}
						</div>
					</div>
				{/each}
			</div>

			{#if syncMeshRows.length > 0}
				<div class="mesh">
					<div class="mesh-header">
						<h2 class="mesh-title">Sync Mesh</h2>
						<span class="mesh-sub kicker">Peer → Peer Replication</span>
					</div>
					<div class="mesh-columns">
						<span>Peer</span>
						<span>Sent</span>
						<span>Received</span>
						<span>Last Sync</span>
						<span>PSK</span>
						<span class="right">Errors</span>
					</div>
					{#each syncMeshRows as row (row.id)}
						<div class="mesh-row">
							<span class="peer">{row.peer}</span>
							<span class="mono tnum">{row.sent?.toString().slice(0, 10) ?? "—"}</span>
							<span class="mono tnum">{row.received?.toString().slice(0, 10) ?? "—"}</span>
							<span class="tnum">{row.lastSync}</span>
							<span
								class="mesh-psk"
								style="color: {row.psk === 'on' ? 'var(--ok)' : 'var(--ink-3)'}"
							>
								{row.psk.toUpperCase()}
							</span>
							<span
								class="tnum right"
								style="color: {row.errors > 0 ? 'var(--err)' : 'var(--ink-3)'}"
							>
								{row.errors}
							</span>
						</div>
					{/each}
				</div>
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

	.host-grid {
		margin-top: 28px;
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(300px, 1fr));
		gap: 16px;
	}

	.host-card {
		background: var(--paper);
		border: 1px solid var(--rule-soft);
		position: relative;
		overflow: hidden;
	}

	.band {
		height: 6px;
	}

	.card-body {
		padding: 16px 18px 14px;
	}

	.card-top {
		display: flex;
		align-items: center;
		gap: 10px;
		margin-bottom: 10px;
	}

	.card-title {
		flex: 1;
		min-width: 0;
	}

	.card-title h3 {
		margin: 0;
		font-family: var(--font-display);
		font-size: 17px;
		font-weight: 600;
		letter-spacing: -0.01em;
		color: var(--ink);
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.site-id {
		font-family: var(--font-mono);
		font-size: 10.5px;
		color: var(--ink-4);
		letter-spacing: 0.08em;
		margin-top: 1px;
	}

	.card-right {
		display: flex;
		flex-direction: column;
		gap: 4px;
		align-items: flex-end;
	}

	.hub-badge {
		font-family: var(--font-body);
		font-size: 9.5px;
		font-weight: 600;
		letter-spacing: 0.22em;
		color: var(--paper);
		background: var(--ink);
		padding: 2px 6px;
	}

	.fields {
		border-top: 1px solid var(--rule-faint);
		padding-top: 12px;
		display: flex;
		flex-direction: column;
	}

	.row {
		display: flex;
		justify-content: space-between;
		align-items: center;
		padding: 4px 0;
	}

	.kicker {
		font-size: 11px;
		font-weight: 600;
		letter-spacing: 0.16em;
		text-transform: uppercase;
		color: var(--ink-4);
	}

	.mono {
		font-family: var(--font-mono);
		font-variant-numeric: tabular-nums;
		font-size: 12px;
		color: var(--ink);
	}

	.val {
		font-size: 13px;
		color: var(--ink);
	}

	.sync-health {
		font-size: 12px;
		font-weight: 600;
		letter-spacing: 0.08em;
	}

	.psk-peers {
		max-width: 60%;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		text-align: right;
	}

	.capabilities {
		margin-top: 12px;
		border-top: 1px solid var(--rule-faint);
	}

	.cap {
		border-bottom: 1px solid var(--rule-faint);
	}

	.cap summary {
		display: flex;
		align-items: center;
		gap: 8px;
		padding: 8px 0;
		cursor: pointer;
		list-style: none;
	}

	.cap summary::-webkit-details-marker {
		display: none;
	}

	.cap-caret {
		font-size: 10px;
		color: var(--ink-3);
		transition: transform 0.15s ease;
	}

	.cap[open] .cap-caret {
		transform: rotate(90deg);
	}

	.cap-count {
		margin-left: auto;
		font-size: 12px;
		font-weight: 600;
		color: var(--ink-2);
	}

	.cap-group {
		padding: 0 0 10px;
	}

	.cap-provider {
		display: flex;
		align-items: baseline;
		gap: 6px;
		margin-bottom: 4px;
	}

	.cap-provider .mono {
		font-size: 11px;
		color: var(--ink-2);
	}

	.cap-provider-count {
		font-size: 11px;
		color: var(--ink-4);
	}

	.pills {
		display: flex;
		flex-wrap: wrap;
		gap: 4px;
	}

	.pill {
		display: inline-block;
		max-width: 100%;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		vertical-align: middle;
		padding: 3px 7px;
		background: var(--paper-3);
		font-family: var(--font-mono);
		font-size: 10.5px;
		color: var(--ink-2);
	}

	.pill-outline {
		background: transparent;
		border: 1px solid var(--rule-soft);
		color: var(--ink-3);
	}

	.mesh {
		margin-top: 36px;
		overflow-x: auto;
		-webkit-overflow-scrolling: touch;
	}

	.mesh-columns,
	.mesh-row {
		min-width: 640px;
	}

	.mesh-header {
		display: flex;
		align-items: baseline;
		justify-content: space-between;
		margin-bottom: 12px;
		padding-bottom: 8px;
		border-bottom: 1px solid var(--ink);
	}

	.mesh-title {
		margin: 0;
		font-family: var(--font-display);
		font-size: 20px;
		font-weight: 600;
		color: var(--ink);
	}

	.mesh-sub {
		font-size: 11px;
		color: var(--ink-3);
	}

	.mesh-columns {
		display: grid;
		grid-template-columns: 1fr 120px 120px 120px 70px 90px;
		gap: 14px;
		padding: 10px 0;
		border-bottom: 1px solid var(--rule-soft);
		font-size: 11px;
		font-weight: 600;
		letter-spacing: 0.14em;
		text-transform: uppercase;
		color: var(--ink-3);
	}

	.right {
		text-align: right;
	}

	.mesh-row {
		display: grid;
		grid-template-columns: 1fr 120px 120px 120px 70px 90px;
		gap: 14px;
		padding: 14px 0;
		border-bottom: 1px solid var(--rule-faint);
		align-items: center;
	}

	.peer {
		font-family: var(--font-display);
		font-size: 13.5px;
		font-weight: 500;
		color: var(--ink);
	}

	.poll-warning {
		margin: 0 0 12px;
		font-size: 12px;
		color: var(--warn);
	}
</style>
