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
	} from "../lib/boundary-schematic";

	interface Props {
		active: BoundarySection;
		onselect: (section: BoundarySection) => void;
	}

	let { active, onselect }: Props = $props();

	const NARROW_QUERY = "(max-width: 640px)";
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
	let narrow = $state(false);
	let reducedMotion = $state(false);
	let pulses = $state<Array<{ id: number; conduit: ConduitId }>>([]);
	let pulseSeq = 0;
	let pollTimer: ReturnType<typeof setInterval> | null = null;
	const pulseTimers = new Set<ReturnType<typeof setTimeout>>();
	const mediaCleanups: Array<() => void> = [];

	const zones = $derived(buildBoundaryZones(inputs));
	const layout = $derived(layoutBoundary(zones, narrow));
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
	const conduitPath = (id: ConduitId) => layout.conduits.find((c) => c.id === id)?.d ?? "";
</script>

<section
	class="boundary"
	class:narrow
	aria-label="Boundary and vault schematic"
	data-loaded={loaded}
>
	<svg
		class="boundary-svg"
		viewBox="0 0 {layout.width} {layout.height}"
		width={narrow ? "100%" : undefined}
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
			{#if zb}
				<g
					class="zone"
					class:active={zone.section === active}
					data-zone={zone.id}
					role="button"
					tabindex="0"
					aria-label="{zone.label}: open {zone.section} panel"
					onclick={() => onselect(zone.section)}
					onkeydown={(e) => keyActivate(e, zone.section)}
				>
					<rect class="zone-frame" x={zb.x} y={zb.y} width={zb.w} height={zb.h} rx="6" />
					<text class="zone-label" x={zb.x + 12} y={zb.y + 26}>{zone.label}</text>
				</g>
				{#each zone.landmarks as lm (lm.id)}
					{@const lb = layout.landmarks.get(lm.id)}
					{#if lb}
						<g
							class="landmark status-{lm.status}"
							class:active={lm.section === active}
							data-landmark={lm.id}
							role="button"
							tabindex="0"
							aria-label="{lm.label}: {countText(lm.count)}, {lm.detail}"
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
					{/if}
				{/each}
			{/if}
		{/each}
	</svg>
</section>

<style>
	.boundary {
		padding: 16px 36px 4px;
		border-bottom: 1px solid var(--rule-soft);
		background: var(--paper);
		overflow-x: auto;
	}

	.boundary-svg {
		display: block;
		width: 100%;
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
		cursor: pointer;
		outline: none;
	}

	.zone-frame {
		fill: var(--paper-2);
		stroke: var(--rule-soft);
		stroke-width: 1.5;
	}

	.zone.active .zone-frame {
		stroke: var(--accent);
		fill: var(--accent-wash);
	}

	.zone:focus-visible .zone-frame,
	.landmark:focus-visible .lm-box {
		stroke: var(--accent);
		stroke-width: 3;
	}

	.zone-label {
		font-family: var(--font-header);
		font-size: 14px;
		font-weight: 600;
		fill: var(--ink);
	}

	.landmark {
		cursor: pointer;
		outline: none;
	}

	.lm-box {
		fill: var(--paper);
		stroke: var(--rule-soft);
	}

	.landmark:hover .lm-box,
	.landmark.active .lm-box {
		stroke: var(--accent);
	}

	.lm-label {
		font-size: 13px;
		fill: var(--ink);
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

	@media (max-width: 640px) {
		.boundary {
			padding: 12px 0 4px;
			overflow-x: visible;
		}
	}

	@media (prefers-reduced-motion: reduce) {
		.pulse {
			display: none;
		}
	}
</style>
