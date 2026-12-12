<script lang="ts">
	import { Check, Copy } from "lucide-svelte";
	import { onDestroy } from "svelte";
	import { COPIED_FEEDBACK_MS, copyText } from "../lib/clipboard";

	// Quiet one-click copy (#631): an icon button that flips to a check for a
	// moment after a successful copy. `text` may be a thunk so callers can
	// defer building large strings until the click.

	interface Props {
		text: string | (() => string);
		label?: string;
		size?: number;
	}

	const { text, label = "Copy", size = 12 }: Props = $props();

	let copied = $state(false);
	let failed = $state(false);
	let timer: ReturnType<typeof setTimeout> | null = null;

	async function handleClick(event: MouseEvent): Promise<void> {
		// Copy buttons sit inside clickable headers (tool rows); don't toggle them.
		event.stopPropagation();
		const value = typeof text === "function" ? text() : text;
		const ok = await copyText(value);
		copied = ok;
		failed = !ok;
		if (timer) clearTimeout(timer);
		timer = setTimeout(() => {
			copied = false;
			failed = false;
		}, COPIED_FEEDBACK_MS);
	}

	onDestroy(() => {
		if (timer) clearTimeout(timer);
	});
</script>

<button
	type="button"
	class="copy-btn"
	class:copy-btn-done={copied}
	class:copy-btn-failed={failed}
	aria-label={copied ? "Copied" : failed ? "Copy failed" : label}
	title={copied ? "Copied" : failed ? "Copy failed" : label}
	data-copied={copied ? "" : undefined}
	onclick={handleClick}
>
	{#if copied}<Check {size} />{:else}<Copy {size} />{/if}
</button>

<style>
	.copy-btn {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		padding: 2px 4px;
		background: transparent;
		border: 1px solid transparent;
		border-radius: 3px;
		color: var(--ink-4);
		cursor: pointer;
		opacity: 0.7;
		transition:
			opacity 0.12s ease,
			color 0.12s ease;
	}
	.copy-btn:hover,
	.copy-btn:focus-visible {
		opacity: 1;
		color: var(--ink-2);
		border-color: var(--rule-soft);
	}
	.copy-btn:focus-visible {
		outline: 2px solid var(--accent);
		outline-offset: 1px;
	}
	.copy-btn-done {
		color: var(--ok);
		opacity: 1;
	}
	.copy-btn-failed {
		color: var(--err);
		opacity: 1;
	}
</style>
