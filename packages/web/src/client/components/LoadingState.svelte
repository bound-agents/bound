<script lang="ts">
	interface Props {
		/** Accessible and visible status label (e.g. "Loading MCP servers…"). */
		label?: string;
		/** Visual layout: "bar" for route/inline loads, "rows" for card lists, "table" for data tables. */
		variant?: "bar" | "rows" | "table";
		/** Number of placeholder rows for "rows" and "table" variants. */
		rows?: number;
	}

	let { label = "Loading…", variant = "rows", rows = 4 }: Props = $props();

	const indices = $derived(Array.from({ length: rows }, (_, i) => i));
</script>

<div class="loading-state variant-{variant}" role="status" aria-live="polite" aria-busy="true">
	{#if variant === "bar"}
		<div class="bar-wrap">
			<div class="loading-rail" aria-hidden="true"></div>
			<p class="loading-label">{label}</p>
		</div>
	{:else if variant === "table"}
		<div class="loading-header">
			<div class="loading-rail compact" aria-hidden="true"></div>
			<p class="loading-label">{label}</p>
		</div>
		<div class="skel-table" aria-hidden="true">
			<div class="skel-thead">
				<span class="skel-bar w-24"></span>
				<span class="skel-bar w-16"></span>
				<span class="skel-bar w-20"></span>
				<span class="skel-bar w-14"></span>
				<span class="skel-bar w-12"></span>
			</div>
			{#each indices as i (i)}
				<div class="skel-tr" style:--delay="{i * 70}ms">
					<span class="skel-bar w-32"></span>
					<span class="skel-bar w-16"></span>
					<span class="skel-bar w-24"></span>
					<span class="skel-bar w-14"></span>
					<span class="skel-bar w-12"></span>
				</div>
			{/each}
		</div>
	{:else}
		<div class="loading-header">
			<div class="loading-rail compact" aria-hidden="true"></div>
			<p class="loading-label">{label}</p>
		</div>
		<div class="skel-rows" aria-hidden="true">
			{#each indices as i (i)}
				<div class="skel-row" style:--delay="{i * 70}ms">
					<div class="skel-row-left">
						<span class="skel-bar" style:width="{108 + ((i * 37) % 72)}px"></span>
						<span class="skel-pill"></span>
					</div>
					<span class="skel-bar w-28"></span>
				</div>
			{/each}
		</div>
	{/if}
</div>

<style>
	.loading-state {
		display: flex;
		flex-direction: column;
		gap: 10px;
	}

	.bar-wrap {
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		gap: 12px;
		padding: 48px 24px;
	}

	.loading-header {
		display: flex;
		align-items: center;
		gap: 10px;
		padding: 2px 0;
	}

	.loading-rail {
		width: 120px;
		height: 2.5px;
		background: var(--paper-3);
		position: relative;
		overflow: hidden;
		flex-shrink: 0;
	}

	.loading-rail.compact {
		width: 56px;
		height: 2px;
	}

	.loading-rail::after {
		content: "";
		position: absolute;
		top: 0;
		left: -40%;
		width: 40%;
		height: 100%;
		background: var(--accent);
		animation: loading-slide 1.2s ease-in-out infinite;
	}

	.loading-label {
		margin: 0;
		font-size: 12px;
		font-family: var(--font-mono);
		color: var(--ink-3);
	}

	.skel-rows {
		display: flex;
		flex-direction: column;
		gap: 6px;
	}

	.skel-row {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 16px;
		padding: 13px 16px;
		background: var(--paper-2);
		border: 1px solid var(--rule-soft);
	}

	.skel-row-left {
		display: flex;
		align-items: center;
		gap: 10px;
	}

	.skel-table {
		border: 1px solid var(--rule-soft);
		background: var(--paper);
	}

	.skel-thead,
	.skel-tr {
		display: grid;
		grid-template-columns: 1.8fr 1fr 1.4fr 0.9fr 0.8fr;
		gap: 12px;
		align-items: center;
		padding: 10px 12px;
	}

	.skel-thead {
		background: var(--paper-2);
		border-bottom: 1px solid var(--rule-soft);
	}

	.skel-thead .skel-bar {
		height: 8px;
		opacity: 0.65;
	}

	.skel-tr + .skel-tr {
		border-top: 1px solid var(--rule-faint);
	}

	.skel-bar,
	.skel-pill {
		display: inline-block;
		height: 11px;
		border-radius: 2px;
		background: linear-gradient(
			90deg,
			var(--paper-3) 0%,
			color-mix(in srgb, var(--paper-3) 55%, var(--paper)) 50%,
			var(--paper-3) 100%
		);
		background-size: 200% 100%;
		animation: skel-shimmer 1.5s ease-in-out var(--delay, 0ms) infinite;
	}

	.skel-pill {
		width: 48px;
		height: 15px;
		opacity: 0.75;
	}

	.w-12 {
		width: 48px;
	}
	.w-14 {
		width: 56px;
	}
	.w-16 {
		width: 68px;
	}
	.w-20 {
		width: 84px;
	}
	.w-24 {
		width: 104px;
	}
	.w-28 {
		width: 118px;
	}
	.w-32 {
		width: 140px;
	}

	@keyframes loading-slide {
		0% {
			left: -40%;
		}
		100% {
			left: 100%;
		}
	}

	@keyframes skel-shimmer {
		0% {
			background-position: 200% 0;
		}
		100% {
			background-position: -200% 0;
		}
	}

	@media (prefers-reduced-motion: reduce) {
		.loading-rail::after {
			animation: none;
			left: 30%;
		}
		.skel-bar,
		.skel-pill {
			animation: none;
			background: var(--paper-3);
		}
	}
</style>
