<script lang="ts">
	import type { Snippet } from "svelte";

	interface Props {
		value?: string;
		onchange?: (value: string) => void;
		onkeydown?: (event: KeyboardEvent) => void;
		placeholder?: string;
		type?: "text" | "search" | "url";
		ariaLabel?: string;
		id?: string;
		inputClass?: string;
		disabled?: boolean;
		size?: "sm" | "md";
		mono?: boolean;
		icon?: Snippet;
		fullWidth?: boolean;
	}

	let {
		value = $bindable(""),
		onchange,
		onkeydown,
		placeholder,
		type = "text",
		ariaLabel,
		id,
		inputClass,
		disabled = false,
		size = "md",
		mono = false,
		icon,
		fullWidth = false,
	}: Props = $props();
</script>

<label class="input-wrap" class:full={fullWidth} class:sm={size === "sm"} class:disabled>
	{#if icon}
		<span class="icon">{@render icon()}</span>
	{/if}
	<input
		{id}
		{type}
		class={inputClass}
		class:mono
		aria-label={ariaLabel}
		{disabled}
		bind:value
		{placeholder}
		oninput={(e) => onchange?.((e.currentTarget as HTMLInputElement).value)}
		{onkeydown}
	/>
</label>

<style>
	.input-wrap {
		display: inline-flex;
		align-items: center;
		gap: 8px;
		padding: 7px 10px;
		background: var(--paper);
		border: 1px solid var(--rule-soft);
		border-radius: 0;
		min-width: 240px;
		color: var(--ink-3);
		transition: border-color 0.12s ease;
	}

	.input-wrap:hover:not(.disabled) {
		border-color: var(--ink-3);
	}

	.input-wrap:focus-within {
		border-color: var(--ink);
	}

	.input-wrap.sm {
		padding: 4px 8px;
		min-width: 0;
	}

	.input-wrap.full {
		display: flex;
		width: 100%;
		min-width: 0;
	}

	.input-wrap.disabled {
		opacity: 0.45;
		cursor: not-allowed;
	}

	.icon {
		display: inline-flex;
		align-items: center;
		color: var(--ink-3);
	}

	input {
		border: none;
		outline: none;
		background: transparent;
		flex: 1;
		min-width: 0;
		width: 100%;
		font-family: var(--font-display);
		font-size: 13px;
		color: var(--ink);
	}

	.input-wrap.sm input {
		font-size: 12px;
	}

	input.mono {
		font-family: var(--font-mono);
		font-size: 12px;
	}

	input::placeholder {
		color: var(--ink-4);
	}
</style>
