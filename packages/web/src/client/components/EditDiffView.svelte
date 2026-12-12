<script lang="ts">
	import type { EditSummary } from "../lib/tool-result-renderers";
	import YardCodeBlock from "./YardCodeBlock.svelte";

	// Edit hunks as a readable diff (#630): each hashline hunk replaces an
	// anchored line range with new content, so the view states the replaced
	// range (-M) and highlights the inserted lines (+N) in the file's language.

	const { summary }: { summary: EditSummary } = $props();
</script>

<div class="edit-diff" data-edit-diff>
	<div class="ed-head">
		{#if summary.path}<span class="ed-path">{summary.path}</span>{/if}
		<span
			class="ed-stat"
			aria-label={`${summary.added} lines added, ${summary.removed} lines removed`}
		>
			<span class="ed-add">+{summary.added}</span>
			<span class="ed-del">-{summary.removed}</span>
		</span>
	</div>
	{#each summary.hunks as hunk, idx (idx)}
		<div class="ed-hunk">
			<div class="ed-hunk-head">
				@@ -{hunk.startLine},{hunk.removed} +{hunk.startLine},{hunk.added} @@
				<span class="ed-hunk-range"
					>replaces line{hunk.removed === 1 ? "" : "s"}
					{hunk.startLine}{hunk.endLine !== hunk.startLine ? `–${hunk.endLine}` : ""}</span
				>
			</div>
			{#if hunk.content}
				<div class="ed-added">
					<YardCodeBlock code={hunk.content} lang={summary.lang ?? "plaintext"} />
				</div>
			{:else}
				<div class="ed-deleted">lines removed</div>
			{/if}
		</div>
	{/each}
</div>

<style>
	.edit-diff {
		display: flex;
		flex-direction: column;
		gap: 6px;
		padding: 8px 11px;
		background: var(--paper);
		border-top: 1px solid var(--rule-faint);
	}
	.ed-head {
		display: flex;
		align-items: baseline;
		gap: 10px;
		font-family: var(--font-mono);
		font-size: 11px;
	}
	.ed-path {
		color: var(--ink-2);
		overflow-wrap: anywhere;
	}
	.ed-stat {
		display: inline-flex;
		gap: 6px;
		font-variant-numeric: tabular-nums;
		font-weight: 600;
	}
	.ed-add {
		color: var(--ok);
	}
	.ed-del {
		color: var(--err);
	}
	.ed-hunk-head {
		font-family: var(--font-mono);
		font-size: 10.5px;
		color: var(--ink-4);
		margin-bottom: 3px;
	}
	.ed-hunk-range {
		margin-left: 6px;
	}
	.ed-added {
		border-left: 3px solid var(--ok);
	}
	.ed-deleted {
		padding: 4px 8px;
		border-left: 3px solid var(--err);
		font-family: var(--font-mono);
		font-size: 11px;
		color: var(--err);
		font-style: italic;
	}
</style>
