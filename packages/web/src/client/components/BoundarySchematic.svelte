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
	import { fetchCached, peekCache } from "../lib/swr-cache";

	interface Props {
		active: BoundarySection;
		onselect: (section: BoundarySection) => void;
	}

	let { active, onselect }: Props = $props();

	const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";
	const NARROW_QUERY = "(max-width: 640px)";
	const PULSE_MS = 1400;
	const POLL_MS = 30000;

	type BoundaryMcpResp = { servers: NonNullable<BoundaryInputs["mcpServers"]> };
	const cachedMcp = peekCache<BoundaryMcpResp>("mcp:servers");
	const cachedBindings =
		peekCache<Awaited<ReturnType<typeof client.listConnectorBindings>>>("connectors:bindings");
	const cachedVault = peekCache<Awaited<ReturnType<typeof client.listCredentials>>>("credentials");
	const cachedNet = peekCache<Awaited<ReturnType<typeof client.getNetwork>>>("network");
	const hasCached =
		cachedMcp !== undefined ||
		cachedBindings !== undefined ||
		cachedVault !== undefined ||
		cachedNet !== undefined;

	let inputs = $state<BoundaryInputs>({
		mcpServers: cachedMcp ? cachedMcp.servers : null,
		bindings: cachedBindings ? cachedBindings.bindings : null,
		vault: cachedVault ?? null,
		hosts: cachedNet ? cachedNet.hosts : null,
		clientSessions: cachedNet ? (cachedNet.clientSessions ?? null) : null,
	});
	let loaded = $state(hasCached);
	let narrow = $state(false);
	let reducedMotion = $state(false);
	let pulses = $state<Array<{ id: number; conduit: ConduitId }>>([]);
	let pulseSeq = 0;
	let pollTimer: ReturnType<typeof setInterval> | null = null;
	const pulseTimers = new Set<ReturnType<typeof setTimeout>>();
	const mediaCleanups: Array<() => void> = [];

	const zones = $derived(buildBoundaryZones(inputs));
	const layout = $derived(layoutBoundary(zones, narrow));
	const totalLandmarks = $derived(zones.reduce((sum, z) => sum + z.landmarks.length, 0));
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

	async function load(force = false): Promise<void> {
		const [mcp, bindings, vault, network] = await Promise.allSettled([
			fetchCached(
				"mcp:servers",
				() => client.listMcpServers<NonNullable<BoundaryInputs["mcpServers"]>[number]>(),
				{ force },
			),
			fetchCached("connectors:bindings", () => client.listConnectorBindings(), { force }),
			fetchCached("credentials", () => client.listCredentials(), { force }),
			fetchCached("network", () => client.getNetwork(), { force }),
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
			clientSessions:
				network.status === "fulfilled" ? (network.value.clientSessions ?? null) : null,
		};
		loaded = true;
	}

	const onChallenges = (data: unknown) => {
		const kind = classifyPulse("mcp_challenges:updated", data, mcpNames);
		if (kind) pulse(kind);
		void load(true);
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
		watchMedia(NARROW_QUERY, (v) => {
			narrow = v;
		});
		watchMedia(REDUCED_MOTION_QUERY, (v) => {
			reducedMotion = v;
			if (v) pulses = [];
		});
		void load();
		client.on("mcp_challenges:updated", onChallenges);
		client.on("message:created", onMessage);
		pollTimer = setInterval(() => void load(true), POLL_MS);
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

	const conduitPath = (id: ConduitId) => layout.conduits.find((c) => c.id === id)?.d ?? "";

	const vaultPillText = $derived.by(() => {
		if (!loaded) return "Checking vault…";
		if (!inputs.vault) return "Vault unavailable";
		if (!inputs.vault.vault_ready) return "Vault locked";
		return "XChaCha20-Poly1305";
	});

	const vaultPillWarn = $derived(loaded && inputs.vault !== null && !inputs.vault.vault_ready);
	const vaultPillLoading = $derived(!loaded);
</script>

<section
	class="boundary"
	class:loading={!loaded}
	aria-label="Boundary and Vault schematic"
	aria-busy={!loaded}
	data-loaded={loaded}
>
	<div class="boundary-inner">
		<div class="schematic-bar">
			<div class="bar-left">
				<span class="kicker">Boundary &amp; Vault</span>
				<span class="bar-meta tnum">{zones.length} zones · {totalLandmarks} landmarks</span>
				<span class="vault-pill" class:warn={vaultPillWarn} class:pending={vaultPillLoading}>
					{vaultPillText}
				</span>
			</div>
			<div class="legend" aria-hidden="true">
				<span class="leg-item"><span class="leg-dot ok"></span>Active</span>
				<span class="leg-item"><span class="leg-dot warn"></span>Attention</span>
				<span class="leg-item"><span class="leg-dot idle"></span>Idle</span>
			</div>
		</div>

		<svg
			class="boundary-svg"
			class:narrow
			viewBox="0 0 {layout.width} {layout.height}"
			style:max-width="{layout.width}px"
			role="group"
			aria-label="External gateways, vault and policy gate, execution zones"
			shape-rendering="geometricPrecision"
		>
			<defs>
				<marker
					id="boundary-arrow"
					viewBox="0 0 8 8"
					refX="6.5"
					refY="4"
					markerWidth="5.5"
					markerHeight="5.5"
					orient="auto-start-reverse"
				>
					<path d="M 1 1.5 L 7 4 L 1 6.5 z" class="conduit-arrow" />
				</marker>
			</defs>

			{#each layout.conduits as c (c.id)}
				<path
					class="conduit conduit-{c.id}"
					d={c.d}
					data-conduit={c.id}
					marker-end="url(#boundary-arrow)"
				/>
				{#if !reducedMotion && c.id !== "gateways-execution"}
					<path class="conduit-flow" d={c.d} />
				{/if}
				{#if !narrow}
					{#if c.id === "gateways-execution"}
						<g class="conduit-pill" transform="translate({c.labelX} {c.labelY})">
							<rect x="-80" y="-10" width="160" height="20" rx="2" class="pill-bg" />
							<text text-anchor="middle" y="3.5" class="conduit-label">{c.label}</text>
						</g>
					{:else}
						<text x={c.labelX} y={c.labelY} text-anchor="middle" class="conduit-label">
							{c.label}
						</text>
					{/if}
				{/if}
			{/each}

			{#each pulses as p (p.id)}
				<circle class="pulse" r="4.5" data-pulse={p.conduit}>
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
							<rect class="zone-frame" x={zb.x} y={zb.y} width={zb.w} height={zb.h} rx="5" />
							<rect class="zone-stripe" x={zb.x} y={zb.y} width={zb.w} height="3" rx="1" />
							<text class="zone-label" x={zb.x + 12} y={zb.y + 27}>{zone.label}</text>
							<text class="zone-note" x={zb.x + zb.w - 12} y={zb.y + 27} text-anchor="end">
								{zone.id === "vault" ? "replicated" : "ingress"}
							</text>
						</g>
					{:else}
						<g class="zone informational" data-zone={zone.id} role="group" aria-label={zone.label}>
							<rect class="zone-frame" x={zb.x} y={zb.y} width={zb.w} height={zb.h} rx="5" />
							<text class="zone-label" x={zb.x + 12} y={zb.y + 27}>{zone.label}</text>
							<text class="zone-note" x={zb.x + zb.w - 12} y={zb.y + 27} text-anchor="end">
								read-only
							</text>
						</g>
					{/if}
					{#each zone.landmarks as lm (lm.id)}
						{@const lb = layout.landmarks.get(lm.id)}
						{#if lb}
							{#if interactive}
								{@const isActive = lm.section === active}
								<g
									class="landmark status-{loaded ? lm.status : 'loading'}"
									class:active={isActive}
									data-landmark={lm.id}
									role="button"
									tabindex="0"
									aria-label={loaded
										? `${lm.label}: ${countText(lm.count)}, ${lm.detail}`
										: `${lm.label}: loading`}
									aria-current={isActive ? "true" : undefined}
									onclick={(e) => {
										e.stopPropagation();
										onselect(lm.section);
									}}
									onkeydown={(e) => keyActivate(e, lm.section)}
								>
									<title>
										{loaded
											? `Open ${lm.label} (${countText(lm.count)} · ${lm.detail})`
											: `Loading ${lm.label}…`}
									</title>
									<rect class="lm-box" x={lb.x} y={lb.y} width={lb.w} height={LANDMARK_H} rx="4" />
									<circle class="lm-dot" cx={lb.x + 14} cy={lb.y + LANDMARK_H / 2} r="4" />
									<text class="lm-label" x={lb.x + 26} y={lb.y + 21}>{lm.label}</text>
									{#if loaded}
										<text class="lm-detail" x={lb.x + 26} y={lb.y + 39}>{lm.detail}</text>
										<text class="lm-count" x={lb.x + lb.w - 22} y={lb.y + 33} text-anchor="end">
											{countText(lm.count)}
										</text>
									{:else}
										<rect
											class="lm-skeleton"
											x={lb.x + 26}
											y={lb.y + 31}
											width="86"
											height="8"
											rx="2"
										/>
										<rect
											class="lm-skeleton"
											x={lb.x + lb.w - 42}
											y={lb.y + 20}
											width="20"
											height="14"
											rx="2"
										/>
									{/if}
									<text class="lm-arrow" x={lb.x + lb.w - 10} y={lb.y + 31} text-anchor="end"
										>›</text
									>
								</g>
							{:else}
								<g
									class="landmark informational status-{loaded ? lm.status : 'loading'}"
									data-landmark={lm.id}
									role="img"
									aria-label={loaded
										? `${lm.label}: ${countText(lm.count)}, ${lm.detail}`
										: `${lm.label}: loading`}
								>
									<title>
										{loaded
											? `${lm.label}: ${countText(lm.count)} (${lm.detail})`
											: `Loading ${lm.label}…`}
									</title>
									<rect class="lm-box" x={lb.x} y={lb.y} width={lb.w} height={LANDMARK_H} rx="4" />
									<circle class="lm-dot" cx={lb.x + 14} cy={lb.y + LANDMARK_H / 2} r="4" />
									<text class="lm-label" x={lb.x + 26} y={lb.y + 21}>{lm.label}</text>
									{#if loaded}
										<text class="lm-detail" x={lb.x + 26} y={lb.y + 39}>{lm.detail}</text>
										<text class="lm-count" x={lb.x + lb.w - 12} y={lb.y + 33} text-anchor="end">
											{countText(lm.count)}
										</text>
									{:else}
										<rect
											class="lm-skeleton"
											x={lb.x + 26}
											y={lb.y + 31}
											width="86"
											height="8"
											rx="2"
										/>
										<rect
											class="lm-skeleton"
											x={lb.x + lb.w - 32}
											y={lb.y + 20}
											width="20"
											height="14"
											rx="2"
										/>
									{/if}
								</g>
							{/if}
						{/if}
					{/each}
				{/if}
			{/each}
		</svg>
	</div>
</section>

<style>
	.boundary {
		flex-shrink: 0;
		padding: 12px 36px 14px;
		border-bottom: 1px solid var(--rule-soft);
		background: var(--paper-2);
	}

	.boundary-inner {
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
		margin-bottom: 6px;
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

	.vault-pill {
		padding: 1px 6px;
		font-family: var(--font-mono);
		font-size: 10.5px;
		font-weight: 600;
		color: var(--ok);
		background: color-mix(in srgb, var(--ok) 10%, transparent);
		border: 1px solid color-mix(in srgb, var(--ok) 35%, transparent);
	}

	.vault-pill.warn {
		color: var(--warn);
		background: color-mix(in srgb, var(--warn) 10%, transparent);
		border-color: color-mix(in srgb, var(--warn) 40%, transparent);
	}

	.vault-pill.pending {
		color: var(--ink-3);
		background: var(--paper-3);
		border-color: var(--rule-soft);
		animation: lm-pulse 1.4s ease-in-out infinite;
	}

	.legend {
		display: flex;
		align-items: center;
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

	.leg-dot.warn {
		background: var(--warn);
	}

	.leg-dot.idle {
		background: var(--paper-3);
		border: 1px solid var(--ink-4);
	}

	.boundary-svg {
		display: block;
		width: 100%;
		height: auto;
		max-height: 256px;
		margin: 0 auto;
		overflow: visible;
	}

	.boundary-svg.narrow {
		max-height: none;
	}

	.conduit {
		fill: none;
		stroke: var(--rule-soft);
		stroke-width: 2.5;
	}

	.conduit-gateways-execution {
		stroke: var(--ink-4);
		stroke-width: 2;
		stroke-dasharray: 6 5;
	}

	.conduit-arrow {
		fill: var(--ink-3);
	}

	.conduit-flow {
		fill: none;
		stroke: var(--accent);
		stroke-width: 2;
		stroke-dasharray: 5 14;
		stroke-linecap: round;
		opacity: 0.65;
		animation: boundary-flow 2.4s linear infinite;
	}

	.pill-bg {
		fill: var(--paper);
		stroke: var(--rule-soft);
		stroke-width: 1;
	}

	.conduit-label {
		font-family: var(--font-mono);
		font-size: 9px;
		font-weight: 600;
		letter-spacing: 0.1em;
		fill: var(--ink-3);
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

	.zone-stripe {
		fill: var(--ink);
		opacity: 0.15;
	}

	.zone.active .zone-stripe {
		fill: var(--accent);
		opacity: 1;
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
		stroke-width: 2.5;
	}

	.zone-label {
		font-family: var(--font-header);
		font-size: 13.5px;
		font-weight: 700;
		fill: var(--ink);
	}

	.zone-note {
		font-family: var(--font-mono);
		font-size: 9.5px;
		letter-spacing: 0.12em;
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
		transition: stroke 0.12s ease;
	}

	.landmark.informational .lm-box {
		fill: var(--paper-2);
	}

	.landmark[role="button"]:hover:not(.active) .lm-box {
		stroke: var(--ink);
	}

	.landmark.active .lm-box {
		stroke: var(--accent);
		stroke-width: 2;
		fill: var(--accent-wash);
	}

	.lm-label {
		font-family: var(--font-display);
		font-size: 12.5px;
		font-weight: 600;
		fill: var(--ink);
	}

	.landmark.active .lm-label {
		fill: var(--accent-2);
	}

	.lm-detail {
		font-family: var(--font-mono);
		font-size: 10.5px;
		fill: var(--ink-3);
	}

	.lm-count {
		font-family: var(--font-mono);
		font-variant-numeric: tabular-nums;
		font-size: 16.5px;
		font-weight: 600;
		fill: var(--ink);
	}

	.lm-arrow {
		font-size: 15px;
		fill: var(--ink-4);
		transition: fill 0.12s ease;
	}

	.landmark[role="button"]:hover .lm-arrow,
	.landmark.active .lm-arrow {
		fill: var(--accent);
	}

	.lm-dot {
		fill: var(--ink-4);
	}

	.status-ok .lm-dot {
		fill: var(--ok);
	}

	.status-warn .lm-dot {
		fill: var(--warn);
	}

	.status-idle .lm-dot {
		fill: var(--paper-3);
		stroke: var(--ink-4);
	}

	.status-loading .lm-dot {
		fill: var(--paper-3);
		stroke: var(--ink-4);
		animation: lm-pulse 1.4s ease-in-out infinite;
	}

	.lm-skeleton {
		fill: var(--paper-3);
		animation: lm-pulse 1.4s ease-in-out infinite;
	}

	@keyframes lm-pulse {
		0%,
		100% {
			opacity: 0.45;
		}
		50% {
			opacity: 1;
		}
	}

	@keyframes boundary-flow {
		from {
			stroke-dashoffset: 38;
		}
		to {
			stroke-dashoffset: 0;
		}
	}

	@media (max-width: 640px) {
		.boundary {
			padding: 10px 14px 12px;
		}
	}

	@media (prefers-reduced-motion: reduce) {
		.conduit-flow,
		.vault-pill.pending,
		.status-loading .lm-dot,
		.lm-skeleton {
			animation: none;
		}
		.pulse {
			display: none;
		}
	}
</style>
