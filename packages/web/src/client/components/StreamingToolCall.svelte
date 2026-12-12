<script lang="ts">
	// Live preview of one tool call whose arguments are still streaming from the
	// model (`tool_use_start` → `tool_use_args` → `tool_use_end` stream chunks).
	// It sits in the in-progress turn next to the streaming reasoning and text,
	// and disappears once the persisted tool_call row lands. Partial arguments
	// render as `key: value` rows with string values unescaped; anything that
	// isn't a JSON object yet falls back to the raw prefix.

	import {
		parsePartialToolArgs,
		type StreamingToolInput,
		tailLinesPreview,
		tailPreview,
	} from "@bound/shared/streaming-tool-input";
	import { Wrench } from "lucide-svelte";

	interface Props {
		input: StreamingToolInput;
		lineColor?: string;
	}

	const { input, lineColor = "var(--rule-soft)" }: Props = $props();

	// Long values (file bodies, scripts) show their newest tail: trimmed to the
	// last few lines AND a char budget, and bottom-anchored in the box so the
	// height cap clips the oldest lines, never the newest.
	const MAX_VALUE_CHARS = 600;
	const MAX_VALUE_LINES = 8;

	const fields = $derived(parsePartialToolArgs(input.partialArgs));
	const rawFallback = $derived(
		fields.length === 0 ? tailPreview(input.partialArgs.trim(), MAX_VALUE_CHARS) : "",
	);
	function streamingToolStateLabel(entry: StreamingToolInput): string {
		if (entry.completed) return entry.completed.isError ? "failed" : "completed";
		return entry.done ? "ready" : "writing arguments…";
	}
</script>

<div
	class="streaming-tool"
	data-streaming-tool-id={input.id}
	style="border-left-color: {lineColor}"
>
	<div class="streaming-tool-head">
		<Wrench size={12} />
		<span class="streaming-tool-name">{input.name || "tool"}</span>
		<span
			class="streaming-tool-state"
			data-streaming-tool-completed={input.completed
				? input.completed.isError
					? "error"
					: "ok"
				: undefined}>{streamingToolStateLabel(input)}</span
		>
	</div>
	{#if fields.length > 0}
		<dl class="streaming-tool-args">
			{#each fields as field (field.key)}
				<dt>{field.key}</dt>
				<dd>
					<span class="streaming-tool-value" class:streaming-tool-open={!field.complete}
						>{tailLinesPreview(field.value, MAX_VALUE_LINES, MAX_VALUE_CHARS)}</span
					>
				</dd>
			{/each}
		</dl>
	{:else if rawFallback}
		<pre class="streaming-tool-raw">{rawFallback}</pre>
	{/if}
</div>

<style>
	.streaming-tool {
		margin: 0 0 10px;
		padding: 8px 12px;
		background: var(--paper-2);
		border-left: 3px solid var(--rule-soft);
		font-size: 12.5px;
		color: var(--ink-2);
	}

	.streaming-tool-head {
		display: flex;
		align-items: center;
		gap: 6px;
		color: var(--ink-3);
	}

	.streaming-tool-name {
		font-family: var(--font-mono);
		font-weight: 600;
		color: var(--ink);
	}

	.streaming-tool-state {
		font-family: var(--font-body);
		font-size: 11px;
		color: var(--ink-4);
	}

	.streaming-tool-args {
		display: grid;
		grid-template-columns: max-content 1fr;
		gap: 2px 10px;
		margin: 6px 0 0;
		font-family: var(--font-mono);
		font-size: 12px;
	}

	.streaming-tool-args dt {
		color: var(--ink-3);
	}

	.streaming-tool-args dd {
		margin: 0;
		display: flex;
		flex-direction: column;
		justify-content: flex-end;
		max-height: 14em;
		overflow: hidden;
	}

	.streaming-tool-value {
		white-space: pre-wrap;
		word-break: break-word;
	}

	.streaming-tool-open::after {
		content: "▍";
		color: var(--ink-4);
	}

	.streaming-tool-raw {
		margin: 6px 0 0;
		font-family: var(--font-mono);
		font-size: 12px;
		white-space: pre-wrap;
		word-break: break-word;
	}
</style>
