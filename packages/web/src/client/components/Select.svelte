<script lang="ts">
	import type { Snippet } from "svelte";

	interface Props {
		value?: string;
		onchange?: (value: string) => void;
		ariaLabel?: string;
		id?: string;
		disabled?: boolean;
		size?: "sm" | "md";
		fullWidth?: boolean;
		mono?: boolean;
		children: Snippet;
	}

	let {
		value = $bindable(""),
		onchange,
		ariaLabel,
		id,
		disabled = false,
		size = "md",
		fullWidth = false,
		mono = false,
		children,
	}: Props = $props();
</script>

<span class="select-wrap" class:sm={size === "sm"} class:full={fullWidth} class:disabled>
	<select
		{id}
		aria-label={ariaLabel}
		{disabled}
		class:mono
		bind:value
		onchange={(e) => onchange?.((e.currentTarget as HTMLSelectElement).value)}
	>
		{@render children()}
	</select>
	<svg class="chevron" viewBox="0 0 12 12" aria-hidden="true">
		<path d="M2.5 4.25 6 7.75l3.5-3.5" fill="none" stroke="currentColor" stroke-width="1.4" />
	</svg>
</span>

<style>
	.select-wrap {
		position: relative;
		display: inline-flex;
		align-items: center;
		background: var(--paper);
		border: 1px solid var(--rule-soft);
		border-radius: 0;
		color: var(--ink);
		transition: border-color 0.12s ease;
	}

	.select-wrap:hover:not(.disabled) {
		border-color: var(--ink-3);
	}

	.select-wrap:focus-within {
		border-color: var(--ink);
	}

	.select-wrap.full {
		display: flex;
		width: 100%;
		min-width: 0;
	}

	.select-wrap.disabled {
		opacity: 0.45;
		cursor: not-allowed;
	}

	select {
		appearance: none;
		-webkit-appearance: none;
		border: none;
		outline: none;
		background: transparent;
		color: inherit;
		font-family: var(--font-display);
		font-size: 13px;
		line-height: 1.3;
		padding: 6px 28px 6px 10px;
		width: 100%;
		min-width: 0;
		cursor: pointer;
	}

	.select-wrap.sm select {
		font-size: 12px;
		padding: 4px 24px 4px 8px;
	}

	select.mono {
		font-family: var(--font-mono);
		font-size: 12px;
	}

	select:disabled {
		cursor: not-allowed;
	}

	.chevron {
		position: absolute;
		right: 8px;
		width: 12px;
		height: 12px;
		color: var(--ink-3);
		pointer-events: none;
	}

	.select-wrap.sm .chevron {
		right: 6px;
		width: 11px;
		height: 11px;
	}
</style>
