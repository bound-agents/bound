<script lang="ts">
	import type { Snippet } from "svelte";
	import { sortRows } from "../lib/data-table-utils";

	interface ColumnDef {
		key: string;
		label: string;
		width?: string;
		mono?: boolean;
		sortable?: boolean;
		/**
		 * Display-only projection of the raw cell value. Sorting always runs on
		 * the RAW row value — pre-formatting values into strings ("123ms",
		 * "3m ago") before passing rows in makes sortable columns sort
		 * lexicographically ("100ms" < "20ms" < "3ms"). Keep rows raw; format here.
		 */
		format?: (value: unknown, row: Record<string, unknown>) => string;
	}

	interface Props {
		columns: ColumnDef[];
		rows: Record<string, unknown>[];
		sortable?: boolean;
		expandable?: boolean;
		expandedContent?: Snippet<[row: Record<string, unknown>]>;
		onRowClick?: (row: Record<string, unknown>) => void;
		rowAccent?: (row: Record<string, unknown>) => string | null;
		children?: Snippet;
	}

	let {
		columns,
		rows,
		sortable = false,
		expandable = false,
		expandedContent,
		onRowClick,
		rowAccent,
	}: Props = $props();

	let sortKey = $state<string | null>(null);
	let sortDir = $state<"asc" | "desc">("asc");
	let expandedRowId = $state<string | null>(null);

	const sortedRows = $derived(sortRows(rows, sortKey, sortDir));

	function handleColumnClick(colKey: string) {
		if (!sortable) return;
		if (sortKey === colKey) {
			sortDir = sortDir === "asc" ? "desc" : "asc";
		} else {
			sortKey = colKey;
			sortDir = "asc";
		}
	}

	function toggleRowExpansion(row: Record<string, unknown>) {
		const rowId = String(row.id ?? "");
		expandedRowId = expandedRowId === rowId ? null : rowId;
	}

	const gridTemplate = $derived(columns.map((col) => col.width || "1fr").join(" "));
</script>

<div class="data-table-wrapper">
	<div class="data-table">
		<div class="header-row" style="grid-template-columns: {gridTemplate}">
			{#each columns as col (col.key)}
				<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
				<div
					class="header-cell"
					class:sortable
					class:active={sortable && sortKey === col.key}
					role={sortable ? "button" : undefined}
					tabindex={sortable ? 0 : undefined}
					onclick={() => handleColumnClick(col.key)}
					onkeydown={(e) => {
						if (sortable && (e.key === "Enter" || e.key === " ")) {
							e.preventDefault();
							handleColumnClick(col.key);
						}
					}}
				>
					<span class="header-label">{col.label}</span>
					{#if sortable && sortKey === col.key}
						<span class="sort-arrow">
							{sortDir === "asc" ? "▲" : "▼"}
						</span>
					{/if}
				</div>
			{/each}
		</div>

		<div class="body">
			{#each sortedRows as row, i (row.id ?? i)}
				{@const accentColor = rowAccent?.(row)}
				<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
				<div
					class="data-row"
					class:expandable
					class:clickable={!!onRowClick}
					style="grid-template-columns: {gridTemplate};
					{accentColor ? `--row-accent: ${accentColor}` : ''}"
					class:accented={!!accentColor}
					role={onRowClick || expandable ? "button" : undefined}
					tabindex={onRowClick || expandable ? 0 : undefined}
					onclick={() => {
						onRowClick?.(row);
						if (expandable) toggleRowExpansion(row);
					}}
					onkeydown={(e) => {
						if (e.key === "Enter" || e.key === " ") {
							e.preventDefault();
							onRowClick?.(row);
							if (expandable) toggleRowExpansion(row);
						}
					}}
				>
					{#each columns as col (col.key)}
						<div class="data-cell" class:mono={col.mono}>
							{col.format ? col.format(row[col.key], row) : (row[col.key] ?? "")}
						</div>
					{/each}
				</div>

				{#if expandable && expandedRowId === String(row.id ?? "")}
					<div class="expanded-row">
						{#if expandedContent}
							{@render expandedContent(row)}
						{/if}
					</div>
				{/if}
			{/each}
		</div>
	</div>
</div>

<style>
	.data-table-wrapper {
		overflow-x: auto;
	}

	.data-table {
		display: contents;
	}

	.header-row {
		display: grid;
		gap: 0;
		position: sticky;
		top: 0;
		background: var(--bg-primary);
		border-bottom: 1px solid var(--bg-surface);
		z-index: 10;
	}

	.header-cell {
		padding: 10px 12px;
		font-size: var(--text-xs);
		color: var(--text-muted);
		text-transform: uppercase;
		letter-spacing: 0.06em;
		font-weight: 600;
		display: flex;
		align-items: center;
		gap: 4px;
	}

	.header-cell.sortable {
		cursor: pointer;
		user-select: none;
	}

	.header-cell.sortable:hover {
		color: var(--text-secondary);
	}

	.header-cell.active {
		color: var(--text-primary);
	}

	.sort-arrow {
		font-size: 0.65em;
		display: inline-flex;
		align-items: center;
	}

	.body {
		display: contents;
	}

	.data-row {
		position: relative;
		display: grid;
		gap: 0;
		border-bottom: 1px solid var(--bg-surface);
		transition: background 0.15s ease;
	}

	/* Ticket stripe on accented rows — aligned with first cell padding */
	.data-row.accented::after {
		content: "";
		position: absolute;
		top: 0;
		left: 8px;
		width: 32px;
		height: 2px;
		background: var(--row-accent);
		border-radius: 0 0 1px 1px;
	}

	.data-row.expandable,
	.data-row.clickable {
		cursor: pointer;
	}

	.data-row:hover {
		background: rgba(42, 48, 68, 0.15);
	}

	.data-cell {
		padding: 11px 12px;
		font-size: var(--text-sm);
		color: var(--text-primary);
		display: flex;
		align-items: center;
		min-height: 40px;
		line-height: 1.45;
		word-break: break-word;
	}

	.data-cell.mono {
		font-family: var(--font-mono);
		font-size: 0.85em;
		font-variant-numeric: tabular-nums;
	}

	.expanded-row {
		background: rgba(42, 48, 68, 0.1);
		border-bottom: 1px solid var(--bg-surface);
		padding: 12px 8px;
		grid-column: 1 / -1;
	}
</style>
