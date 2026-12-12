<script lang="ts">
	import { formatToolInput } from "../lib/tool-input-format";
	import { summarizeEditInput } from "../lib/tool-result-renderers";
	import EditDiffView from "./EditDiffView.svelte";
	import YardCodeBlock from "./YardCodeBlock.svelte";

	// Labelled tool parameters (#464): one row per argument instead of a JSON
	// blob, with SQL / shell / file content highlighted by language (#463).
	// Edit tools render their hashline hunks as a diff instead of raw JSON (#630).

	const { name, input }: { name: string; input: unknown } = $props();

	const editSummary = $derived(summarizeEditInput(name, input));
	const formatted = $derived(formatToolInput(name, input));
	// The diff view owns the edit target and hunks; the rest stay labelled rows.
	const fields = $derived(
		editSummary
			? formatted.fields.filter(
					(f) => f.key !== "edits" && f.key !== "file_path" && f.key !== "path",
				)
			: formatted.fields,
	);
</script>

{#if editSummary}
	<EditDiffView summary={editSummary} />
{/if}
{#if formatted.raw !== null}
	<pre class="ti-raw">{formatted.raw}</pre>
{:else if fields.length > 0}
	<dl class="tool-input">
		{#each fields as field (field.key)}
			<div class="ti-row" class:ti-row-block={field.kind !== "scalar"}>
				<dt class="ti-key">{field.key}</dt>
				<dd class="ti-value">
					{#if field.kind === "code"}
						<YardCodeBlock code={field.value} lang={field.lang} />
					{:else if field.kind === "text"}
						<pre class="ti-text">{field.value}</pre>
					{:else}
						<span class="ti-scalar ti-{field.tone}">{field.value}</span>
					{/if}
				</dd>
			</div>
		{/each}
	</dl>
{:else if !editSummary}
	<div class="ti-empty">No parameters</div>
{/if}

<style>
	.tool-input {
		margin: 0;
		padding: 8px 11px;
		background: var(--paper);
		border-top: 1px solid var(--rule-faint);
		display: flex;
		flex-direction: column;
		gap: 6px;
	}

	.ti-row {
		display: grid;
		grid-template-columns: minmax(64px, max-content) minmax(0, 1fr);
		gap: 10px;
		align-items: baseline;
	}

	.ti-row-block {
		grid-template-columns: minmax(0, 1fr);
		gap: 3px;
	}

	.ti-key {
		font-family: var(--font-mono);
		font-size: 10.5px;
		font-weight: 600;
		letter-spacing: 0.04em;
		color: var(--ink-4);
	}

	.ti-value {
		margin: 0;
		min-width: 0;
	}

	.ti-scalar {
		font-family: var(--font-mono);
		font-size: 11px;
		color: var(--ink-2);
		overflow-wrap: anywhere;
	}

	.ti-number,
	.ti-boolean {
		color: var(--accent);
	}

	.ti-null {
		color: var(--ink-4);
		font-style: italic;
	}

	.ti-text,
	.ti-raw {
		margin: 0;
		font-family: var(--font-mono);
		font-size: 11px;
		color: var(--ink-2);
		white-space: pre-wrap;
		overflow-wrap: anywhere;
		line-height: 1.5;
	}

	.ti-raw {
		padding: 8px 11px;
		background: var(--paper);
		border-top: 1px solid var(--rule-faint);
	}

	.ti-empty {
		padding: 6px 11px;
		background: var(--paper);
		border-top: 1px solid var(--rule-faint);
		font-family: var(--font-display);
		font-size: 11.5px;
		font-style: italic;
		color: var(--ink-4);
	}
</style>
