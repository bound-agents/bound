<script lang="ts">
	export interface SubNavItem {
		id: string;
		label: string;
		desc: string;
		hash: string;
	}

	interface Props {
		/** Accessible name for the strip, e.g. "Depot sections". */
		label: string;
		items: readonly SubNavItem[];
		active: string;
	}

	let { label, items, active }: Props = $props();
</script>

<nav class="sub-nav" aria-label={label}>
	{#each items as item}
		{@const isActive = active === item.id}
		<a
			class="sub-link"
			class:active={isActive}
			href={item.hash}
			title={item.desc}
			aria-current={isActive ? "page" : undefined}
		>
			<span class="sub-label">{item.label}</span>
			<span class="sub-desc">{item.desc}</span>
		</a>
	{/each}
</nav>

<style>
	.sub-nav {
		display: flex;
		flex-shrink: 0;
		border-bottom: 1px solid var(--rule-soft);
		background: var(--paper-2);
		overflow-x: auto;
		scrollbar-width: none;
		-webkit-overflow-scrolling: touch;
	}

	.sub-nav::-webkit-scrollbar {
		display: none;
	}

	.sub-link {
		position: relative;
		flex: 0 0 auto;
		display: flex;
		flex-direction: column;
		gap: 2px;
		padding: 10px 20px;
		border-right: 1px solid var(--rule-faint);
		border-bottom: 3px solid transparent;
		margin-bottom: -1px;
		color: var(--ink-2);
		text-decoration: none;
		transition: background 0.12s ease;
	}

	.sub-link:hover:not(.active) {
		background: rgba(26, 24, 20, 0.04);
	}

	.sub-link.active {
		background: var(--paper);
		border-bottom-color: var(--accent);
		color: var(--ink);
	}

	.sub-label {
		font-family: var(--font-display);
		font-size: 13px;
		font-weight: 600;
		letter-spacing: -0.005em;
	}

	.sub-link.active .sub-label {
		color: var(--accent-2);
	}

	.sub-desc {
		font-size: 11px;
		color: var(--ink-3);
		white-space: nowrap;
	}

	@media (max-width: 640px) {
		.sub-link {
			padding: 10px 14px;
		}
		.sub-desc {
			display: none;
		}
	}
</style>
