<script lang="ts">
	import type { Snippet } from "svelte";

	interface Props {
		children: Snippet;
		pad?: string;
		/** Disable the max-width/center container (used by split-pane views that should fill the width) */
		flush?: boolean;
		/**
		 * Embedded under a tab shell: tighter top padding so the panel toolbar
		 * sits directly under the shell's navigator instead of a second page band.
		 */
		embedded?: boolean;
	}

	let { children, pad, flush = false, embedded = false }: Props = $props();

	const padding = $derived(pad ?? (embedded ? "16px 36px 28px" : "28px 36px"));
</script>

<main class="page" class:embedded>
	{#if flush}
		{@render children()}
	{:else}
		<div class="page-inner" style="--page-pad: {padding}">
			{@render children()}
		</div>
	{/if}
</main>

<style>
	.page {
		flex: 1;
		overflow-y: auto;
		min-height: 0;
		position: relative;
		z-index: 2;
	}

	.page-inner {
		max-width: 1280px;
		margin: 0 auto;
		padding: var(--page-pad, 28px 36px);
	}

	@media (max-width: 640px) {
		.page-inner {
			padding: 18px 14px;
		}
		.page.embedded .page-inner {
			padding: 12px 14px 18px;
		}
	}
</style>
