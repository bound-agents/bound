<script lang="ts">
	import type { ResultTable } from "../lib/tool-result-renderers";

	// Compact aligned table for structured tool results (#630): `query` TSV
	// and `boundless_processes` lists. Long results cap at ROW_CAP rows with
	// an expand control so a 1MB query never floods the DOM up front.

	const ROW_CAP = 25;

	const { table }: { table: ResultTable } = $props();

	let showAll = $state(false);
	const visible = $derived(showAll ? table.rows : table.rows.slice(0, ROW_CAP));
	const hidden = $derived(table.rows.length - visible.length);
	const numeric = $derived(new Set(table.numeric));
</script>

<div class="result-table" data-result-table>
	<div class="rt-scroll">
		<table>
			<thead>
				<tr>
					{#each table.columns as col, c (c)}
						<th class:rt-num={numeric.has(c)}>{col}</th>
					{/each}
				</tr>
			</thead>
			<tbody>
				{#each visible as row, r (r)}
					<tr>
						{#each row as cell, c (c)}
							<td class:rt-num={numeric.has(c)}>{cell}</td>
						{/each}
					</tr>
				{/each}
			</tbody>
		</table>
	</div>
	<div class="rt-foot">
		<span>{table.rows.length} row{table.rows.length === 1 ? "" : "s"}</span>
		{#if table.note}<span class="rt-note">· {table.note}</span>{/if}
		{#if hidden > 0}
			<button type="button" class="rt-more" onclick={() => (showAll = true)}>
				Show {hidden} more
			</button>
		{:else if showAll && table.rows.length > ROW_CAP}
			<button type="button" class="rt-more" onclick={() => (showAll = false)}>Show fewer</button>
		{/if}
	</div>
</div>

<style>
	.result-table {
		background: var(--paper);
		padding: 6px 11px 8px;
	}
	.rt-scroll {
		max-height: min(420px, 50vh);
		overflow: auto;
		border: 1px solid var(--rule-faint);
	}
	table {
		border-collapse: collapse;
		min-width: 100%;
		font-family: var(--font-mono);
		font-size: 11px;
	}
	th {
		position: sticky;
		top: 0;
		background: var(--paper-3);
		color: var(--ink);
		font-weight: 600;
		text-align: left;
		padding: 4px 8px;
		border-bottom: 1px solid var(--ink);
		white-space: nowrap;
	}
	td {
		padding: 3px 8px;
		border-bottom: 1px solid var(--rule-faint);
		color: var(--ink-2);
		white-space: pre;
		max-width: 48ch;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.rt-num {
		text-align: right;
		font-variant-numeric: tabular-nums;
	}
	.rt-foot {
		display: flex;
		align-items: center;
		gap: 6px;
		margin-top: 4px;
		font-family: var(--font-body);
		font-size: 10.5px;
		color: var(--ink-4);
	}
	.rt-more {
		margin-left: auto;
		background: none;
		border: 1px solid var(--rule-soft);
		padding: 1px 8px;
		font: inherit;
		color: var(--ink-2);
		cursor: pointer;
	}
</style>
