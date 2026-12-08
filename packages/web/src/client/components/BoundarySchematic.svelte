<script lang="ts">
	import { onDestroy, onMount } from "svelte";
	import { client } from "../lib/bound";
	import {
		type BoundaryInputs,
		type BoundarySection,
		buildBoundaryZones,
		type ConduitId,
		classifyPulse,
		countRefreshes,
		LANDMARK_H,
		layoutBoundary,
		PULSE_CONDUITS,
		type PulseKind,
		SECTION_HASH,
		type Zone,
	} from "../lib/boundary-schematic";

	interface Props {
		active: BoundarySection;
		onselect: (section: BoundarySection) => void;
	}

	let { active, onselect }: Props = $props();

	const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";
	const PULSE_MS = 1400;
	const POLL_MS = 30000;

	let inputs = $state<BoundaryInputs>({
		mcpServers: null,
		bindings: null,
		vault: null,
		hosts: null,
	});
	let loaded = $state(false);
	let reducedMotion = $state(false);
	let pulses = $state<Array<{ id: number; conduit: ConduitId }>>([]);
	let pulseSeq = 0;
	let pollTimer: ReturnType<typeof setInterval> | null = null;
	const pulseTimers = new Set<ReturnType<typeof setTimeout>>();
	const mediaCleanups: Array<() => void> = [];

	const zones = $derived(buildBoundaryZones(inputs));
	// Below 640px the SVG is replaced by the tab strip, so only the wide layout renders.
	const layout = $derived(layoutBoundary(zones, false));
	const mcpNames = $derived(new Set((inputs.mcpServers ?? []).map((s) => s.name)));

	function pulse(kind: PulseKind): void {
		if (reducedMotion) return;
		for (const conduit of PULSE_CONDUITS[kind]) {
			const id = ++pulseSeq;
			pulses = [...pulses, { id, conduit }];
			const t = setTimeout(() => {
				pulseTimers.delete(t);
				pulses = pulses.filter((p) => p.id !== id);
			}, PULSE_MS);
			pulseTimers.add(t);
		}
	}

	async function load(): Promise<void> {
		const [mcp, bindings, vault, network] = await Promise.allSettled([
			client.listMcpServers<NonNullable<BoundaryInputs["mcpServers"]>[number]>(),
			client.listConnectorBindings(),
			client.listCredentials(),
			client.getNetwork(),
		]);
		const nextVault = vault.status === "fulfilled" ? vault.value : null;
		if (countRefreshes(inputs.vault?.credentials ?? null, nextVault?.credentials ?? null) > 0) {
			pulse("oauth");
		}
		inputs = {
			mcpServers: mcp.status === "fulfilled" ? mcp.value.servers : null,
			bindings: bindings.status === "fulfilled" ? bindings.value.bindings : null,
			vault: nextVault,
			hosts: network.status === "fulfilled" ? network.value.hosts : null,
		};
		loaded = true;
	}

	const onChallenges = (data: unknown) => {
		const kind = classifyPulse("mcp_challenges:updated", data, mcpNames);
		if (kind) pulse(kind);
		void load();
	};
	const onMessage = (data: unknown) => {
		const kind = classifyPulse("message:created", data, mcpNames);
		if (kind) pulse(kind);
	};

	function watchMedia(query: string, set: (v: boolean) => void): void {
		if (typeof window.matchMedia !== "function") return;
		const mq = window.matchMedia(query);
		set(mq.matches);
		const handler = (e: MediaQueryListEvent) => set(e.matches);
		mq.addEventListener?.("change", handler);
		mediaCleanups.push(() => mq.removeEventListener?.("change", handler));
	}

	onMount(() => {
		watchMedia(REDUCED_MOTION_QUERY, (v) => {
			reducedMotion = v;
			if (v) pulses = [];
		});
		void load();
		client.on("mcp_challenges:updated", onChallenges);
		client.on("message:created", onMessage);
		pollTimer = setInterval(() => void load(), POLL_MS);
	});

	onDestroy(() => {
		client.off("mcp_challenges:updated", onChallenges);
		client.off("message:created", onMessage);
		if (pollTimer !== null) clearInterval(pollTimer);
		for (const t of pulseTimers) clearTimeout(t);
		for (const c of mediaCleanups) c();
	});

	function keyActivate(e: KeyboardEvent, section: BoundarySection): void {
		if (e.key === "Enter" || e.key === " ") {
			e.preventDefault();
			onselect(section);
		}
	}

	const countText = (n: number | null) => (n === null ? "—" : String(n));

	// Execution Zones is informational: it summarizes per-host sandboxes and
	// jails but has no management panel of its own, so it never navigates and
	// never takes the active highlight.
	const INFORMATIONAL_ZONE = "execution";
	const navigable = (zone: Zone) => zone.id !== INFORMATIONAL_ZONE;

	// A zone frame is active only when every landmark it holds belongs to the
	// active section (the vault for credentials). The gateways zone mixes MCP
	// and connector landmarks, so its landmarks carry the highlight instead.
	const zoneActive = (zone: Zone) =>
		navigable(zone) &&
		zone.landmarks.length > 0 &&
		zone.landmarks.every((lm) => lm.section === active);

	const TABS: ReadonlyArray<{ id: BoundarySection; label: string; desc: string }> = [
		{ id: "mcp", label: "MCP Servers", desc: "Cluster tool inventory" },
		{ id: "connectors", label: "Platform connectors", desc: "Platform event subscriptions" },
		{ id: "credentials", label: "Credential vault", desc: "Encrypted cluster secrets" },
	];

	function tabCount(section: BoundarySection): number | null {
		const lms = zones
			.filter(navigable)
			.flatMap((z) => z.landmarks)
			.filter((lm) => lm.section === section);
		const primary = lms[0];
		if (!primary || lms.some((lm) => lm.count === null)) return null;
		// MCP spans the remote and host landmarks; the vault reports the store count.
		return section === "mcp" ? lms.reduce((sum, lm) => sum + (lm.count ?? 0), 0) : primary.count;
	}

	function selectTab(e: MouseEvent, section: BoundarySection): void {
		e.preventDefault();
		onselect(section);
	}
	const conduitPath = (id: ConduitId) => layout.conduits.find((c) => c.id === id)?.d ?? "";
</script>

<section class="boundary" aria-label="Interchanges navigator" data-loaded={loaded}>
	<svg
		class="boundary-svg"
		viewBox="0 0 {layout.width} {layout.height}"
		style:max-width="{layout.width}px"
		role="group"
		aria-label="External gateways, vault and policy gate, execution zones"
	>
		{#each layout.conduits as c (c.id)}
			<path class="conduit conduit-{c.id}" d={c.d} data-conduit={c.id} />
		{/each}
		{#each pulses as p (p.id)}
			<circle class="pulse" r="5" data-pulse={p.conduit}>
				<animateMotion dur="{PULSE_MS}ms" fill="freeze" path={conduitPath(p.conduit)} />
			</circle>
		{/each}

		{#each zones as zone (zone.id)}
			{@const zb = layout.zones.get(zone.id)}
			{@const interactive = navigable(zone)}
			{#if zb}
				{#if interactive}
					<g
						class="zone"
						class:active={zoneActive(zone)}
						data-zone={zone.id}
						role="button"
						tabindex="0"
						aria-label="{zone.label}: open {zone.section} panel"
						aria-current={zoneActive(zone) ? "true" : undefined}
						onclick={() => onselect(zone.section)}
						onkeydown={(e) => keyActivate(e, zone.section)}
					>
						<rect class="zone-frame" x={zb.x} y={zb.y} width={zb.w} height={zb.h} rx="6" />
						<text class="zone-label" x={zb.x + 12} y={zb.y + 26}>{zone.label}</text>
					</g>
				{:else}
					<g class="zone informational" data-zone={zone.id} role="group" aria-label={zone.label}>
						<rect class="zone-frame" x={zb.x} y={zb.y} width={zb.w} height={zb.h} rx="6" />
						<text class="zone-label" x={zb.x + 12} y={zb.y + 26}>{zone.label}</text>
						<text class="zone-note" x={zb.x + zb.w - 12} y={zb.y + 26} text-anchor="end"
							>read-only</text
						>
					</g>
				{/if}
				{#each zone.landmarks as lm (lm.id)}
					{@const lb = layout.landmarks.get(lm.id)}
					{#if lb}
						{#if interactive}
							{@const isActive = lm.section === active}
							<g
								class="landmark status-{lm.status}"
								class:active={isActive}
								data-landmark={lm.id}
								role="button"
								tabindex="0"
								aria-label="{lm.label}: {countText(lm.count)}, {lm.detail}"
								aria-current={isActive ? "true" : undefined}
								onclick={(e) => {
									e.stopPropagation();
									onselect(lm.section);
								}}
								onkeydown={(e) => keyActivate(e, lm.section)}
							>
								<rect class="lm-box" x={lb.x} y={lb.y} width={lb.w} height={LANDMARK_H} rx="4" />
								<circle class="lm-dot" cx={lb.x + 14} cy={lb.y + LANDMARK_H / 2} r="4" />
								<text class="lm-label" x={lb.x + 26} y={lb.y + 21}>{lm.label}</text>
								<text class="lm-detail" x={lb.x + 26} y={lb.y + 39}>{lm.detail}</text>
								<text class="lm-count" x={lb.x + lb.w - 12} y={lb.y + 33} text-anchor="end"
									>{countText(lm.count)}</text
								>
							</g>
						{:else}
							<g
								class="landmark informational status-{lm.status}"
								data-landmark={lm.id}
								role="img"
								aria-label="{lm.label}: {countText(lm.count)}, {lm.detail}"
							>
								<rect class="lm-box" x={lb.x} y={lb.y} width={lb.w} height={LANDMARK_H} rx="4" />
								<circle class="lm-dot" cx={lb.x + 14} cy={lb.y + LANDMARK_H / 2} r="4" />
								<text class="lm-label" x={lb.x + 26} y={lb.y + 21}>{lm.label}</text>
								<text class="lm-detail" x={lb.x + 26} y={lb.y + 39}>{lm.detail}</text>
								<text class="lm-count" x={lb.x + lb.w - 12} y={lb.y + 33} text-anchor="end"
									>{countText(lm.count)}</text
								>
							</g>
						{/if}
					{/if}
				{/each}
			{/if}
		{/each}
	</svg>

	<nav class="boundary-tabs" aria-label="Interchanges sections">
		{#each TABS as tab (tab.id)}
			{@const isActive = tab.id === active}
			{@const n = tabCount(tab.id)}
			<a
				class="boundary-tab"
				class:active={isActive}
				href={SECTION_HASH[tab.id]}
				data-tab={tab.id}
				aria-current={isActive ? "page" : undefined}
				onclick={(e) => selectTab(e, tab.id)}
			>
				<span class="tab-label">{tab.label}</span>
				<span class="tab-desc">{tab.desc}</span>
				<span class="tab-count tnum">{countText(n)}</span>
			</a>
		{/each}
	</nav>
</section>

<style>
	/* One surface: the schematic is the Interchanges navigator itself. */
	.boundary {
		flex-shrink: 0;
		padding: 10px 36px 8px;
		border-bottom: 1px solid var(--rule-soft);
		background: var(--paper-2);
		overflow-x: auto;
	}

	.boundary-svg {
		display: block;
		width: 100%;
		height: auto;
		max-height: 232px;
		margin: 0 auto;
		overflow: visible;
	}

	.conduit {
		fill: none;
		stroke: var(--rule-soft);
		stroke-width: 3;
	}

	.conduit-gateways-execution {
		stroke-dasharray: 6 5;
	}

	.pulse {
		fill: var(--accent);
	}

	.zone {
		outline: none;
	}

	.zone[role="button"] {
		cursor: pointer;
	}

	.zone-frame {
		fill: var(--paper);
		stroke: var(--rule-soft);
		stroke-width: 1.5;
	}

	.zone.informational .zone-frame {
		fill: transparent;
		stroke-dasharray: 5 4;
	}

	.zone.active .zone-frame {
		stroke: var(--accent);
		fill: var(--accent-wash);
	}

	.zone[role="button"]:focus-visible .zone-frame,
	.landmark[role="button"]:focus-visible .lm-box {
		stroke: var(--accent);
		stroke-width: 3;
	}

	.zone-label {
		font-family: var(--font-header);
		font-size: 14px;
		font-weight: 600;
		fill: var(--ink);
	}

	.zone-note {
		font-size: 10px;
		letter-spacing: 0.14em;
		text-transform: uppercase;
		fill: var(--ink-4);
	}

	.landmark {
		outline: none;
	}

	.landmark[role="button"] {
		cursor: pointer;
	}

	.lm-box {
		fill: var(--paper);
		stroke: var(--rule-soft);
	}

	.landmark.informational .lm-box {
		fill: var(--paper-2);
	}

	.landmark[role="button"]:hover:not(.active) .lm-box {
		stroke: var(--ink-3);
	}

	.landmark.active .lm-box {
		stroke: var(--accent);
		stroke-width: 2;
		fill: var(--accent-wash);
	}

	.lm-label {
		font-size: 13px;
		fill: var(--ink);
	}

	.landmark.active .lm-label {
		fill: var(--accent-2);
		font-weight: 600;
	}

	.lm-detail {
		font-size: 11px;
		fill: var(--ink-3);
	}

	.lm-count {
		font-family: var(--font-body);
		font-variant-numeric: tabular-nums;
		font-size: 18px;
		fill: var(--ink);
	}

	.lm-dot {
		fill: var(--ink-4);
	}

	.status-ok .lm-dot {
		fill: var(--accent);
	}

	.status-warn .lm-dot {
		fill: var(--warn);
	}

	.status-idle .lm-dot {
		fill: var(--paper-3);
		stroke: var(--ink-4);
	}

	/* Narrow fallback: a three-tab strip replaces the schematic. */
	.boundary-tabs {
		display: none;
	}

	.boundary-tab {
		flex: 1 1 0;
		min-width: 0;
		display: grid;
		grid-template-columns: 1fr auto;
		align-items: baseline;
		gap: 2px 8px;
		min-height: 44px;
		padding: 8px 12px;
		border-bottom: 3px solid transparent;
		color: var(--ink-2);
		text-decoration: none;
	}

	.boundary-tab + .boundary-tab {
		border-left: 1px solid var(--rule-faint);
	}

	.boundary-tab.active {
		background: var(--paper);
		border-bottom-color: var(--accent);
	}

	.tab-label {
		font-family: var(--font-display);
		font-size: 13px;
		font-weight: 600;
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}

	.boundary-tab.active .tab-label {
		color: var(--accent-2);
	}

	.tab-desc {
		display: none;
	}

	.tab-count {
		font-size: 12px;
		color: var(--ink-3);
	}

	@media (max-width: 640px) {
		.boundary {
			padding: 0;
			overflow-x: visible;
		}

		.boundary-svg {
			display: none;
		}

		.boundary-tabs {
			display: flex;
		}
	}

	@media (prefers-reduced-motion: reduce) {
		.pulse {
			display: none;
		}
	}
</style>
