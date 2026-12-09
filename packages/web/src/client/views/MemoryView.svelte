<script lang="ts">
	import type { MemoryCurationMeta, MemoryEntry } from "@bound/client";
	import { onMount } from "svelte";
	import Btn from "../components/Btn.svelte";
	import LoadingState from "../components/LoadingState.svelte";
	import MemoryCurator from "../components/MemoryCurator.svelte";
	import Page from "../components/Page.svelte";
	import SectionHeader from "../components/SectionHeader.svelte";
	import { client } from "../lib/bound";
	import { fetchCached, invalidateCache, peekCache } from "../lib/swr-cache";

	/** Mounted inside a tab shell: render a compact panel toolbar, not page chrome. */
	let { embedded = false }: { embedded?: boolean } = $props();

	// Operator memory curation (#469). Every write goes through /api/memory,
	// the same validated path `boundctl memory` uses, so pinned caps and
	// canonical relations are enforced server-side and edits replicate.
	type Tier = MemoryEntry["tier"];
	const PAGE_SIZE = 100;

	type MemoryListResp = Awaited<ReturnType<typeof client.listMemory>>;
	const cachedMeta = peekCache<MemoryCurationMeta>("memory:meta");
	const cachedEntries = peekCache<MemoryListResp>("memory:entries:main");

	let meta = $state<MemoryCurationMeta | null>(cachedMeta ?? null);
	let entries = $state<MemoryEntry[]>(cachedEntries?.entries ?? []);
	let total = $state(cachedEntries?.total ?? 0);
	let loading = $state(!cachedEntries);
	let listError = $state<string | null>(null);

	let q = $state("");
	let prefix = $state("");
	let tier = $state<"" | Tier>("");
	let agent = $state("");

	let selectedKey = $state<string | null>(null);
	let creating = $state(false);
	let draftKey = $state("");
	let draftValue = $state("");
	let draftTier = $state<Tier>("default");
	let busy = $state(false);
	let actionError = $state<string | null>(null);
	let notice = $state<string | null>(null);

	const agentParam = $derived(agent || undefined);

	onMount(() => {
		void reload();
	});

	function message(err: unknown, fallback: string): string {
		return err instanceof Error ? err.message : fallback;
	}

	async function loadMeta(force = false): Promise<void> {
		try {
			const key = agentParam ? `memory:meta:${agentParam}` : "memory:meta";
			meta = await fetchCached(key, () => client.getMemoryMeta(agentParam), {
				staleTimeMs: 60_000,
				force,
			});
		} catch {
			if (!meta) meta = null;
		}
	}

	async function loadEntries(append = false, force = false): Promise<void> {
		try {
			listError = null;
			const isDefaultQuery = !append && !q.trim() && !prefix && !tier;
			const fetcher = () =>
				client.listMemory({
					q: q.trim() || undefined,
					prefix: prefix || undefined,
					tier: tier || undefined,
					agent: agentParam,
					limit: PAGE_SIZE,
					offset: append ? entries.length : 0,
				});
			const result = isDefaultQuery
				? await fetchCached(`memory:entries:${agentParam ?? "main"}`, fetcher, { force })
				: await fetcher();
			entries = append ? [...entries, ...result.entries] : result.entries;
			total = result.total;
		} catch (err) {
			listError = message(err, "Failed to load memory.");
		} finally {
			loading = false;
		}
	}

	async function reload(force = false): Promise<void> {
		if (force) invalidateCache("memory:");
		await Promise.all([loadMeta(force), loadEntries(false, force)]);
	}

	function select(key: string): void {
		actionError = null;
		notice = null;
		creating = false;
		selectedKey = key;
	}

	function startCreate(): void {
		selectedKey = null;
		draftKey = prefix;
		draftValue = "";
		draftTier = "default";
		creating = true;
		actionError = null;
		notice = null;
	}

	async function save(): Promise<void> {
		const key = draftKey.trim();
		if (!key) return;
		busy = true;
		actionError = null;
		try {
			const result = await client.setMemoryEntry({
				key,
				value: draftValue,
				tier: draftTier,
				agent: agentParam,
			});
			await reload(true);
			select(key);
			notice = result.created ? "Created. Syncing to cluster." : "Saved. Syncing to cluster.";
		} catch (err) {
			actionError = message(err, "Failed to save entry.");
		} finally {
			busy = false;
		}
	}

	async function prune(): Promise<void> {
		if (!prefix) return;
		if (!confirm(`Delete every memory whose key starts with "${prefix}"?`)) return;
		busy = true;
		actionError = null;
		try {
			const result = await client.forgetMemoryPrefix(prefix, agentParam);
			selectedKey = null;
			await reload(true);
			notice = `Deleted ${result.deleted} entr${result.deleted === 1 ? "y" : "ies"} under "${prefix}".`;
		} catch (err) {
			actionError = message(err, "Failed to prune prefix.");
		} finally {
			busy = false;
		}
	}

	function onFilterKeydown(e: KeyboardEvent): void {
		if (e.key === "Enter") void loadEntries();
	}

	function onAgentChange(): void {
		selectedKey = null;
		void reload();
	}

	const pinnedOver = $derived(meta ? meta.pinned.count >= meta.pinned.count_cap : false);
</script>

<Page {embedded}>
	<SectionHeader compact={embedded} title="Memory" subtitle="Curate the agent's knowledge graph">
		{#snippet actions()}
			{#if meta}
				<span class="budget tnum" class:over={pinnedOver} title="Pinned entries / count cap">
					pinned {meta.pinned.count}/{meta.pinned.count_cap}
				</span>
			{/if}
			<Btn variant="primary" disabled={busy} onclick={startCreate}>New entry</Btn>
		{/snippet}
	</SectionHeader>

	<div class="filters">
		<input
			class="search mono"
			type="search"
			placeholder="Search key or value"
			aria-label="Search memory"
			bind:value={q}
			onkeydown={onFilterKeydown}
		/>
		<input
			class="prefix mono"
			type="text"
			placeholder="Key prefix"
			aria-label="Key prefix"
			bind:value={prefix}
			onkeydown={onFilterKeydown}
		/>
		<select aria-label="Tier" bind:value={tier} onchange={() => loadEntries()}>
			<option value="">All tiers</option>
			{#each meta?.tiers ?? ["pinned", "summary", "default", "detail"] as t (t)}
				<option value={t}>{t}</option>
			{/each}
		</select>
		<select aria-label="Namespace" bind:value={agent} onchange={onAgentChange}>
			<option value="">Main agent</option>
			{#each meta?.agents ?? [] as name (name)}
				<option value={name}>{name}</option>
			{/each}
		</select>
		<Btn size="sm" onclick={() => loadEntries()}>Filter</Btn>
		<Btn size="sm" variant="danger" disabled={!prefix || busy} onclick={prune}>Forget prefix</Btn>
	</div>

	{#if notice}
		<div class="ok" role="status">{notice}</div>
	{/if}
	{#if actionError}
		<div class="err" role="alert">{actionError}</div>
	{/if}

	<div class="split">
		<section class="list">
			{#if loading}
				<LoadingState label="Loading memories…" variant="rows" rows={6} />
			{:else if listError}
				<div class="err">{listError}</div>
			{:else if entries.length === 0}
				<div class="state">No memories match.</div>
			{:else}
				<div class="count tnum">{total} entr{total === 1 ? "y" : "ies"}</div>
				<ul>
					{#each entries as e (e.key)}
						<li>
							<button
								type="button"
								class="row"
								class:active={selectedKey === e.key}
								onclick={() => select(e.key)}
							>
								<span class="tier tier-{e.tier}">{e.tier}</span>
								<span class="key mono">{e.key}</span>
								<span class="date tnum">{e.modified_at.slice(0, 10)}</span>
							</button>
						</li>
					{/each}
				</ul>
				{#if entries.length < total}
					<Btn size="sm" onclick={() => loadEntries(true)}>Load more</Btn>
				{/if}
			{/if}
		</section>

		<section class="detail">
			{#if creating}
				<div class="editor-form">
					<label for="memory-key">Key</label>
					<input id="memory-key" class="mono" type="text" bind:value={draftKey} />
					<label for="memory-tier">Tier</label>
					<select id="memory-tier" bind:value={draftTier}>
						{#each meta?.tiers ?? ["pinned", "summary", "default", "detail"] as t (t)}
							<option value={t}>{t}</option>
						{/each}
					</select>
					<label for="memory-value">Value (Markdown)</label>
					<textarea id="memory-value" class="value mono" bind:value={draftValue}></textarea>
					{#if meta && draftTier === "pinned"}
						<span class="hint tnum" class:over={draftValue.length > meta.pinned.size_cap}>
							{draftValue.length} / {meta.pinned.size_cap} characters (pinned size cap)
						</span>
					{/if}
					<div class="buttons">
						<Btn
							variant="primary"
							disabled={busy || draftValue.length === 0 || !draftKey.trim()}
							onclick={save}
						>
							{busy ? "Saving…" : "Save"}
						</Btn>
						<Btn variant="ghost" onclick={() => (creating = false)}>Cancel</Btn>
					</div>
				</div>
			{:else if selectedKey}
				<MemoryCurator
					entryKey={selectedKey}
					{meta}
					agent={agentParam}
					onChanged={() => reload(true)}
					onSelect={select}
					onDeleted={(note) => {
						selectedKey = null;
						notice = note;
					}}
				/>
			{:else}
				<div class="state">Select an entry to inspect it.</div>
			{/if}
		</section>
	</div>
</Page>

<style>
	.filters,
	.buttons {
		display: flex;
		flex-wrap: wrap;
		gap: 8px;
		align-items: center;
		margin: 0 0 12px;
	}
	.filters input,
	.filters select,
	.editor-form input,
	.editor-form select {
		font-size: 13px;
		padding: 5px 8px;
		border: 1px solid var(--rule-soft);
		background: var(--paper);
		color: var(--ink);
	}
	.search {
		min-width: 240px;
	}
	.split {
		display: grid;
		grid-template-columns: minmax(260px, 2fr) 3fr;
		gap: 24px;
		align-items: start;
	}
	.list ul {
		list-style: none;
		margin: 0;
		padding: 0;
	}
	.row {
		display: grid;
		grid-template-columns: 64px 1fr auto;
		gap: 8px;
		width: 100%;
		text-align: left;
		padding: 6px 4px;
		background: transparent;
		border: none;
		border-bottom: 1px solid var(--rule-faint);
		color: var(--ink);
		cursor: pointer;
		font-size: 12px;
	}
	.row.active,
	.row:hover {
		background: var(--accent-wash);
	}
	.key {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.tier {
		font-size: 11px;
		text-transform: uppercase;
		color: var(--ink-3);
	}
	.tier-pinned {
		color: var(--accent);
	}
	.date,
	.count,
	.hint {
		color: var(--ink-3);
		font-size: 12px;
	}
	.editor-form {
		display: flex;
		flex-direction: column;
		gap: 6px;
	}
	.value {
		min-height: 280px;
		font-size: 13px;
		padding: 8px;
		border: 1px solid var(--rule-soft);
		background: var(--paper);
		color: var(--ink);
	}
	.budget {
		font-size: 12px;
		color: var(--ink-3);
		margin-right: 8px;
	}
	.over {
		color: var(--accent);
	}
	.ok {
		color: var(--ink-2);
		font-size: 13px;
		margin-bottom: 8px;
	}
	.err {
		color: var(--accent);
		font-size: 13px;
		margin-bottom: 8px;
	}
	.state {
		color: var(--ink-3);
		font-size: 13px;
	}
	@media (max-width: 800px) {
		.split {
			grid-template-columns: 1fr;
		}
	}
</style>
