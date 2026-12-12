<script lang="ts">
	import { highlightCode } from "../lib/markdown";

	// Line-numbered code (#630): a read result's body highlighted by the file's
	// language, with a gutter counting up from `startLine`. Shiki emits one
	// `<span class="line">` per source line; the plain fallback emits the same
	// shape, so one CSS counter numbers both.

	interface Props {
		lines: string[];
		startLine: number;
		lang: string | null;
	}

	const { lines, startLine, lang }: Props = $props();

	let highlighted = $state<string | null>(null);
	const code = $derived(lines.join("\n"));

	$effect(() => {
		const source = code;
		const language = lang;
		let active = true;
		highlighted = null;
		if (!language) return;
		void highlightCode(source, language)
			.then((html) => {
				if (active) highlighted = html;
			})
			.catch(() => {
				if (active) highlighted = null;
			});
		return () => {
			active = false;
		};
	});
</script>

<div
	class="code-lines"
	data-code-lines
	data-start-line={startLine}
	style="counter-reset: code-line {startLine - 1}"
	aria-label={`${lang ?? "text"} lines ${startLine}–${startLine + lines.length - 1}`}
>
	{#if highlighted}
		{@html highlighted}
	{:else}
		<pre><code
				>{#each lines as line, i (i)}<span class="line">{line}</span
				>{#if i < lines.length - 1}{"\n"}{/if}{/each}</code
			></pre>
	{/if}
</div>

<style>
	.code-lines {
		max-height: min(480px, 55vh);
		overflow: auto;
		background: color-mix(in srgb, var(--ink) 92%, var(--paper));
		color: #c8d3f5;
		border: 1px solid var(--rule-soft);
		border-radius: 4px;
	}
	.code-lines :global(pre) {
		margin: 0;
		padding: 8px 10px 8px 0;
		background: transparent !important;
		font: 11px/1.5 var(--font-mono);
		white-space: pre;
	}
	.code-lines :global(code) {
		font: inherit;
	}
	.code-lines :global(.line) {
		counter-increment: code-line;
	}
	.code-lines :global(.line)::before {
		content: counter(code-line);
		display: inline-block;
		min-width: 4ch;
		margin-right: 12px;
		padding-right: 8px;
		text-align: right;
		color: rgba(200, 211, 245, 0.38);
		border-right: 1px solid rgba(200, 211, 245, 0.14);
		user-select: none;
	}
</style>
