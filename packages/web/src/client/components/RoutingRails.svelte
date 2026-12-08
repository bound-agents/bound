<script lang="ts">
	import type { ModelRoutingInfo } from "@bound/client";
	import { onMount } from "svelte";
	import { layoutRoutingRails, type RailRoute, type RailState } from "../lib/routing-rails";

	// Routing Rails (#501): the top layer of Network › Model routing. Logical
	// models fan into their priority-ordered routes; the serving route carries a
	// pulse and a thrown switch when failover bypasses higher-priority routes.
	// Selecting a model or route hands focus to the controls underneath.

	interface Props {
		models: ModelRoutingInfo[];
		routeLabel?: (routeId: string) => string;
		hostOnline?: (siteId: string) => boolean | undefined;
		selectedModel?: string | null;
		selectedRoute?: string | null;
		/** Mounted inside a model detail pane: tighter chrome, no outer margin. */
		embedded?: boolean;
		onSelectModel?: (logicalModel: string) => void;
		onSelectRoute?: (logicalModel: string, routeId: string) => void;
	}

	let {
		models,
		routeLabel,
		hostOnline,
		selectedModel = null,
		selectedRoute = null,
		embedded = false,
		onSelectModel,
		onSelectRoute,
	}: Props = $props();

	let narrow = $state(false);
	let reducedMotion = $state(false);

	onMount(() => {
		if (typeof window.matchMedia !== "function") return;
		const narrowQ = window.matchMedia("(max-width: 640px)");
		const motionQ = window.matchMedia("(prefers-reduced-motion: reduce)");
		const sync = () => {
			narrow = narrowQ.matches;
			reducedMotion = motionQ.matches;
		};
		sync();
		narrowQ.addEventListener?.("change", sync);
		motionQ.addEventListener?.("change", sync);
		return () => {
			narrowQ.removeEventListener?.("change", sync);
			motionQ.removeEventListener?.("change", sync);
		};
	});

	const layout = $derived(layoutRoutingRails(models, { narrow, routeLabel, hostOnline }));

	const STATE_COLOR: Record<RailState, string> = {
		healthy: "var(--ok)",
		degraded: "var(--warn)",
		unknown: "var(--idle)",
		drained: "var(--ink-4)",
		offline: "var(--err)",
	};

	const STATE_LABEL: Record<RailState, string> = {
		healthy: "Healthy",
		degraded: "Backing off",
		unknown: "Unknown",
		drained: "Drained",
		offline: "Host offline",
	};

	function railStroke(r: RailRoute): string {
		if (r.chosen) return STATE_COLOR[r.state];
		if (r.state === "drained" || r.state === "offline") return STATE_COLOR[r.state];
		return "var(--rule)";
	}

	/** Angle of the switch blade at a junction pointing toward `r`. */
	function bladeAngle(jx: number, jy: number, r: RailRoute | undefined): number {
		if (!r) return 0;
		const dx = Math.max(1, r.x - jx);
		const dy = r.y + r.h / 2 - jy;
		return (Math.atan2(dy, dx) * 180) / Math.PI;
	}

	function activate(e: KeyboardEvent, fn: () => void): void {
		if (e.key === "Enter" || e.key === " ") {
			e.preventDefault();
			fn();
		}
	}
</script>

<div class="rails" class:narrow class:embedded>
	<div class="compass-bar">
		<div class="kicker">Routing Rails</div>
		<div class="legend">
			{#each ["healthy", "degraded", "unknown", "drained", "offline"] as const as s (s)}
				<span class="leg-item">
					<span class="leg-sq" style="background: {STATE_COLOR[s]}"></span>
					{STATE_LABEL[s]}
				</span>
			{/each}
		</div>
	</div>

	{#if layout.models.length === 0}
		<p class="muted">No models are advertised in this cluster yet.</p>
	{:else}
		<svg
			class="rails-svg"
			viewBox="0 0 {layout.width} {layout.height}"
			width={layout.width}
			preserveAspectRatio="xMinYMin meet"
			role="group"
			aria-label="Model routing rails"
		>
			{#each layout.models as m (m.model.logical_model)}
				{@const chosen = m.chosenIndex === null ? undefined : m.routes[m.chosenIndex]}
				<g
					class="model-block"
					data-model={m.model.logical_model}
					class:failover={m.failover}
					class:dimmed={selectedModel !== null && selectedModel !== m.model.logical_model}
				>
					<!-- Feed rail into the junction -->
					<path
						d={m.feed}
						class="rail feed"
						stroke={chosen ? STATE_COLOR[chosen.state] : "var(--ink-4)"}
					/>

					<!-- Branch rails, bypassed/drained routes dashed -->
					{#each m.routes as r (r.route.route_id)}
						<path
							d={r.path}
							class="rail branch"
							class:chosen={r.chosen}
							class:bypassed={r.bypassed}
							data-route-rail={r.route.route_id}
							stroke={railStroke(r)}
							stroke-dasharray={r.state === "drained" || r.state === "offline" || r.bypassed
								? "6 5"
								: undefined}
						/>
					{/each}

					<!-- Junction + switch blade, thrown toward the serving route on failover -->
					<g transform="translate({m.junction.x} {m.junction.y})">
						<circle r="5" fill="var(--paper)" stroke="var(--ink)" stroke-width="1.5" />
						{#if chosen}
							<line
								class="blade"
								class:throw={m.failover && !reducedMotion}
								x1="0"
								y1="0"
								x2="20"
								y2="0"
								stroke="var(--ink)"
								stroke-width="3"
								stroke-linecap="round"
								style="--from: {bladeAngle(
									m.junction.x,
									m.junction.y,
									m.routes[0],
								)}deg; --to: {bladeAngle(m.junction.x, m.junction.y, chosen)}deg"
							/>
						{/if}
					</g>

					<!-- Active-route pulse along feed + chosen branch -->
					{#if chosen && !reducedMotion}
						<circle r="4" class="pulse" fill={STATE_COLOR[chosen.state]}>
							<animateMotion dur="2.4s" repeatCount="indefinite" path="{m.feed} {chosen.path}" />
						</circle>
					{/if}

					<!-- Model station -->
					<g
						class="node model-node"
						class:selected={selectedModel === m.model.logical_model && selectedRoute === null}
						role="button"
						tabindex="0"
						aria-label="Focus {m.model.display_name} route controls"
						aria-pressed={selectedModel === m.model.logical_model}
						onclick={() => onSelectModel?.(m.model.logical_model)}
						onkeydown={(e) => activate(e, () => onSelectModel?.(m.model.logical_model))}
					>
						<title>{m.model.display_name}</title>
						<rect x={m.x} y={m.y} width={m.w} height={m.h} class="node-box" />
						<rect x={m.x} y={m.y} width="4" height={m.h} fill="var(--ink)" />
						<text x={m.x + 14} y={m.y + m.h / 2 + 4} class="node-label model-label">{m.label}</text>
						{#if m.failover}
							<text x={m.x + m.w - 10} y={m.y + m.h / 2 + 4} text-anchor="end" class="failover-tag"
								>FAILOVER</text
							>
						{/if}
					</g>

					{#if m.routes.length === 0}
						<text
							x={layout.narrow ? m.junction.x + 24 : m.junction.x + 30}
							y={layout.narrow ? m.y + m.h + 30 : m.junction.y + 4}
							class="muted-text">No routes</text
						>
					{/if}

					<!-- Route stops -->
					{#each m.routes as r (r.route.route_id)}
						<g
							class="node route-node state-{r.state}"
							class:chosen={r.chosen}
							class:selected={selectedRoute === r.route.route_id}
							data-route={r.route.route_id}
							role="button"
							tabindex="0"
							aria-label="Route {r.priority}: {r.label}, {STATE_LABEL[r.state]}{r.chosen
								? ', serving'
								: ''}"
							aria-pressed={selectedRoute === r.route.route_id}
							onclick={() => onSelectRoute?.(m.model.logical_model, r.route.route_id)}
							onkeydown={(e) =>
								activate(e, () => onSelectRoute?.(m.model.logical_model, r.route.route_id))}
						>
							<title>{r.label} · {STATE_LABEL[r.state]}</title>
							<rect x={r.x} y={r.y} width={r.w} height={r.h} class="node-box" />
							<text x={r.x + 12} y={r.y + r.h / 2 + 4} class="priority">{r.priority}</text>
							<circle
								class="health-dot-svg"
								cx={r.x + 34}
								cy={r.y + r.h / 2}
								r="5"
								fill={STATE_COLOR[r.state]}
							/>
							<text x={r.x + 48} y={r.y + r.h / 2 + 4} class="node-label route-label"
								>{r.label}</text
							>
							{#if r.state === "drained" || r.state === "offline"}
								<text x={r.x + r.w - 10} y={r.y + r.h / 2 + 4} text-anchor="end" class="state-tag"
									>{r.state === "drained" ? "DRAINED" : "OFFLINE"}</text
								>
							{/if}
						</g>
					{/each}
				</g>
			{/each}
		</svg>
	{/if}
</div>

<style>
	.rails {
		background: var(--paper);
		border: 1px solid var(--rule-soft);
		padding: 18px 24px 20px;
		margin-top: 12px;
		overflow: hidden;
	}

	.rails.embedded {
		background: var(--paper-2);
		padding: 12px 14px 14px;
		margin-top: 12px;
	}

	.rails.embedded .compass-bar {
		margin-bottom: 6px;
		padding-bottom: 8px;
	}

	.compass-bar {
		display: flex;
		flex-wrap: wrap;
		gap: 8px 16px;
		align-items: center;
		justify-content: space-between;
		margin-bottom: 10px;
		padding-bottom: 10px;
		border-bottom: 1px solid var(--rule-soft);
	}

	.kicker {
		font-size: 11px;
		font-weight: 600;
		letter-spacing: 0.16em;
		text-transform: uppercase;
		color: var(--ink-3);
	}

	.legend {
		display: flex;
		flex-wrap: wrap;
		gap: 6px 14px;
		align-items: center;
	}

	.leg-item {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		font-size: 10px;
		color: var(--ink-3);
		letter-spacing: 0.14em;
		text-transform: uppercase;
	}

	.leg-sq {
		width: 9px;
		height: 9px;
	}

	.muted {
		color: var(--ink-3);
		font-size: var(--text-sm);
	}

	.rails-svg {
		display: block;
		max-width: 100%;
		height: auto;
	}

	.rails.narrow {
		padding: 14px 12px 16px;
	}

	.rails.narrow .rails-svg {
		width: 100%;
	}

	.rail {
		fill: none;
		stroke-width: 2;
		stroke-linecap: round;
	}

	.rail.feed,
	.rail.branch.chosen {
		stroke-width: 3.5;
	}

	.model-block.dimmed {
		opacity: 0.55;
	}

	.node {
		cursor: pointer;
		outline: none;
	}

	.node-box {
		fill: var(--paper-2);
		stroke: var(--rule-soft);
		stroke-width: 1;
	}

	.node:hover:not(.selected) .node-box {
		stroke: var(--ink-3);
	}

	.node.selected .node-box,
	.node:focus-visible .node-box {
		stroke: var(--accent);
		stroke-width: 2;
	}

	/* Selection grammar shared with SettingsModelsView rows: accent wash + vermilion label. */
	.node.selected .node-box {
		fill: var(--accent-wash);
	}

	.node.selected .node-label {
		fill: var(--accent-2);
	}

	.route-node.chosen .node-box {
		stroke: var(--ink);
	}

	.route-node.state-drained,
	.route-node.state-offline {
		opacity: 0.7;
	}

	.route-node.state-drained .route-label,
	.route-node.state-offline .route-label {
		text-decoration: line-through;
	}

	.node-label {
		fill: var(--ink);
		font-size: 13px;
	}

	.model-label {
		font-family: var(--font-display);
		font-weight: 600;
	}

	.route-label {
		font-family: var(--font-mono);
		font-size: 12px;
	}

	.priority {
		fill: var(--ink-3);
		font-family: var(--font-body);
		font-variant-numeric: tabular-nums;
		font-size: 11px;
	}

	.failover-tag,
	.state-tag {
		font-family: var(--font-body);
		font-size: 9px;
		letter-spacing: 0.14em;
		fill: var(--ink-3);
	}

	.failover-tag {
		fill: var(--warn);
	}

	.muted-text {
		fill: var(--ink-4);
		font-size: 12px;
	}

	.blade {
		transform-origin: 0 0;
		transform: rotate(var(--to));
	}

	.blade.throw {
		animation: switch-throw 0.7s ease-out 0.2s both;
	}

	@keyframes switch-throw {
		from {
			transform: rotate(var(--from));
		}
		to {
			transform: rotate(var(--to));
		}
	}

	@media (prefers-reduced-motion: reduce) {
		.blade.throw {
			animation: none;
		}
		.pulse {
			display: none;
		}
	}
</style>
