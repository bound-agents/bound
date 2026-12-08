<script lang="ts">
	import type { Snippet } from "svelte";

	interface Props {
		title: string;
		subtitle?: string;
		number?: number;
		actions?: Snippet;
		/**
		 * Render as an inline panel toolbar instead of a page header: no Nº
		 * kicker, no display-size h1. Used when a view is embedded under a tab
		 * shell whose navigator already names the section.
		 */
		compact?: boolean;
	}

	let { title, subtitle, number, actions, compact = false }: Props = $props();

	const paddedNumber = $derived(number != null ? String(number).padStart(2, "0") : null);
</script>

{#if compact}
	<div class="section-header toolbar">
		<div class="header-content toolbar-content">
			<h2 class="toolbar-title">{title}</h2>
			{#if subtitle}
				<span class="toolbar-subtitle">{subtitle}</span>
			{/if}
		</div>
		{#if actions}
			<div class="actions">
				{@render actions()}
			</div>
		{/if}
	</div>
{:else}
	<div class="section-header">
		<div class="header-content">
			{#if paddedNumber || subtitle}
				<div class="kicker">
					{#if paddedNumber}
						<span class="number">Nº{paddedNumber}</span>
					{/if}
					{#if subtitle}
						<span class="subtitle">{subtitle}</span>
					{/if}
				</div>
			{/if}
			<h1 class="title">{title}</h1>
		</div>
		{#if actions}
			<div class="actions">
				{@render actions()}
			</div>
		{/if}
	</div>
{/if}

<style>
	.section-header {
		display: flex;
		align-items: flex-end;
		gap: 24px;
		margin-bottom: 20px;
	}

	.header-content {
		flex: 1;
		min-width: 0;
	}

	.kicker {
		font-size: 11px;
		font-weight: 600;
		letter-spacing: 0.16em;
		text-transform: uppercase;
		color: var(--ink-3);
		margin-bottom: 6px;
		display: inline-flex;
		align-items: baseline;
		gap: 10px;
	}

	.number {
		font-family: var(--font-body);
		font-variant-numeric: tabular-nums;
		font-size: 10.5px;
	}

	.subtitle {
		font-size: 11px;
		letter-spacing: 0.16em;
		color: var(--ink-3);
	}

	.title {
		margin: 0;
		font-family: var(--font-header);
		font-size: 38px;
		font-weight: 700;
		letter-spacing: -0.02em;
		line-height: 1.02;
		color: var(--ink);
	}

	.actions {
		display: flex;
		flex-wrap: wrap;
		gap: 8px;
		align-items: center;
		flex-shrink: 0;
	}

	/* Panel toolbar: one compact band that continues the shell's surface. */
	.section-header.toolbar {
		align-items: center;
		gap: 16px;
		margin-bottom: 16px;
		padding-bottom: 12px;
		border-bottom: 1px solid var(--rule-faint);
	}

	.toolbar-content {
		display: flex;
		align-items: baseline;
		flex-wrap: wrap;
		gap: 4px 12px;
	}

	.toolbar-title {
		margin: 0;
		font-family: var(--font-display);
		font-size: 15px;
		font-weight: 600;
		letter-spacing: -0.005em;
		color: var(--ink);
	}

	.toolbar-subtitle {
		font-size: 12px;
		color: var(--ink-3);
	}

	@media (max-width: 640px) {
		.section-header.toolbar {
			flex-wrap: wrap;
			gap: 10px;
		}
		.section-header.toolbar .actions {
			flex-shrink: 1;
		}
	}
</style>
