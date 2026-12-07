<script lang="ts">
	import type { MemoryCurationMeta, MemoryEntry, MemoryEntryEdge } from "@bound/client";
	import { onMount } from "svelte";
	import Btn from "../components/Btn.svelte";
	import Page from "../components/Page.svelte";
	import SectionHeader from "../components/SectionHeader.svelte";
	import { client } from "../lib/bound";
	import { renderMarkdown } from "../lib/markdown";

	// Operator memory curation (#469). Every write goes through /api/memory,
	// the same validated path `boundctl memory` uses, so pinned caps and
	// canonical relations are enforced server-side and edits replicate.
	type Tier = MemoryEntry["tier"];
	const PAGE_SIZE = 100;

	let meta = $state<MemoryCurationMeta | null>(null);
	let entries = $state<MemoryEntry[]>([]);
	let total = $state(0);
	let loading = $state(true);
	let listError = $state<string | null>(null);

	let q = $state("");
	let prefix = $state("");
	let tier = $state<"" | Tier>("");
	let agent = $state("");

	let selected = $state<MemoryEntry | null>(null);
	let edges = $state<MemoryEntryEdge[]>([]);
	let bodyHtml = $state("");
	let editing = $state(false);
	let creating = $state(false);
	let draftKey = $state("");
	let draftValue = $state("");
	let draftTier = $state<Tier>("default");
	let busy = $state(false);
	let actionError = $state<string | null>(null);
	let notice = $state<string | null>(null);

	let connectTarget = $state("");
	let connectRelation = $state("related_to");
	let connectContext = $state("");

	const agentParam = $derived(agent || undefined);

	onMount(() => {
		void reload();
	});

	function message(err: unknown, fallback: string): string {
		return err instanceof Error ? err.message : fallback;
	}

	async function loadMeta(): Promise<void> {
		try {
			meta = await client.getMemoryMeta(agentParam);
		} catch {
			meta = null;
		}
	}

	async function loadEntries(append = false): Promise<void> {
		try {
			listError = null;
			const result = await client.listMemory({
				q: q.trim() || undefined,
				prefix: prefix || undefined,
				tier: tier || undefined,
				agent: agentParam,
				limit: PAGE_SIZE,
				offset: append ? entries.length : 0,
			});
			entries = append ? [...entries, ...result.entries] : result.entries;
			total = result.total;
		} catch (err) {
			listError = message(err, "Failed to load memory.");
		} finally {
			loading = false;
		}
	}

	async function reload(): Promise<void> {
		await Promise.all([loadMeta(), loadEntries()]);
	}

	async function select(key: string): Promise<void> {
		actionError = null;
		notice = null;
		editing = false;
		creating = false;
		try {
			const detail = await client.getMemoryEntry(key, agentParam);
			selected = detail.entry;
			edges = detail.edges;
			bodyHtml = await renderMarkdown(detail.entry.value);
		} catch (err) {
			actionError = message(err, "Failed to load entry.");
		}
	}

	function startEdit(): void {
		if (!selected) return;
		draftValue = selected.value;
		draftTier = selected.tier;
		editing = true;
		creating = false;
		actionError = null;
	}

	function startCreate(): void {
		selected = null;
		edges = [];
		draftKey = prefix;
		draftValue = "";
		draftTier = "default";
		creating = true;
		editing = false;
		actionError = null;
		notice = null;
	}

	async function save(): Promise<void> {
		const key = creating ? draftKey.trim() : selected?.key;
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
			notice = result.created ? "Created. Syncing to cluster." : "Saved. Syncing to cluster.";
			await reload();
			await select(key);
			notice = result.created ? "Created. Syncing to cluster." : "Saved. Syncing to cluster.";
		} catch (err) {
			actionError = message(err, "Failed to save entry.");
		} finally {
			busy = false;
		}
	}

	async function setTier(next: Tier): Promise<void> {
		if (!selected || selected.tier === next) return;
		const key = selected.key;
		busy = true;
		actionError = null;
		try {
			await client.setMemoryEntry({ key, tier: next, agent: agentParam });
			await reload();
			await select(key);
			notice = `Moved to ${next}.`;
		} catch (err) {
			actionError = message(err, "Failed to change tier.");
		} finally {
			busy = false;
		}
	}

	async function forget(): Promise<void> {
		if (!selected) return;
		if (!confirm(`Delete memory "${selected.key}" and its edges?`)) return;
		busy = true;
		actionError = null;
		try {
			const result = await client.forgetMemoryEntry(selected.key, agentParam);
			selected = null;
			edges = [];
			await reload();
			notice = `Deleted 1 entry${result.edges_removed ? ` and ${result.edges_removed} edge(s)` : ""}.`;
		} catch (err) {
			actionError = message(err, "Failed to delete entry.");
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
			selected = null;
			edges = [];
			await reload();
			notice = `Deleted ${result.deleted} entr${result.deleted === 1 ? "y" : "ies"} under "${prefix}".`;
		} catch (err) {
			actionError = message(err, "Failed to prune prefix.");
		} finally {
			busy = false;
		}
	}

	async function connect(): Promise<void> {
		if (!selected || !connectTarget.trim()) return;
		const key = selected.key;
		busy = true;
		actionError = null;
		try {
			await client.connectMemory({
				source_key: key,
				target_key: connectTarget.trim(),
				relation: connectRelation,
				context: connectContext.trim() || undefined,
				agent: agentParam,
			});
			connectTarget = "";
			connectContext = "";
			await select(key);
			notice = "Edge added.";
		} catch (err) {
			actionError = message(err, "Failed to connect.");
		} finally {
			busy = false;
		}
	}

	async function disconnect(edge: MemoryEntryEdge): Promise<void> {
		if (!selected) return;
		const key = selected.key;
		busy = true;
		actionError = null;
		try {
			await client.disconnectMemory({
				source_key: edge.source_key,
				target_key: edge.target_key,
				relation: edge.relation,
				agent: agentParam,
			});
			await select(key);
			notice = "Edge removed.";
		} catch (err) {
			actionError = message(err, "Failed to disconnect.");
		} finally {
			busy = false;
		}
	}

	function onFilterKeydown(e: KeyboardEvent): void {
		if (e.key === "Enter") void loadEntries();
	}

	function onAgentChange(): void {
		selected = null;
		edges = [];
		void reload();
	}

	const pinnedOver = $derived(meta ? meta.pinned.count >= meta.pinned.count_cap : false);
</script>

<Page>
	<SectionHeader title="Memory" subtitle="Curate the agent's knowledge graph" number={10}>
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
				<div class="state">Loading…</div>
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
								class:active={selected?.key === e.key}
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
			{#if creating || (editing && selected)}
				<div class="editor-form">
					{#if creating}
						<label for="memory-key">Key</label>
						<input id="memory-key" class="mono" type="text" bind:value={draftKey} />
					{:else if selected}
						<h3 class="mono">{selected.key}</h3>
					{/if}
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
							disabled={busy || draftValue.length === 0 || (creating && !draftKey.trim())}
							onclick={save}
						>
							{busy ? "Saving…" : "Save"}
						</Btn>
						<Btn
							variant="ghost"
							onclick={() => {
								editing = false;
								creating = false;
							}}>Cancel</Btn
						>
					</div>
				</div>
			{:else if selected}
				<h3 class="mono">{selected.key}</h3>
				<dl class="meta">
					<dt>Tier</dt>
					<dd>
						<select
							aria-label="Change tier"
							value={selected.tier}
							disabled={busy}
							onchange={(e) => setTier((e.currentTarget as HTMLSelectElement).value as Tier)}
						>
							{#each meta?.tiers ?? ["pinned", "summary", "default", "detail"] as t (t)}
								<option value={t}>{t}</option>
							{/each}
						</select>
					</dd>
					<dt>Namespace</dt>
					<dd>{selected.agent ?? "main"}</dd>
					<dt>Source</dt>
					<dd class="mono">{selected.source ?? "—"}</dd>
					<dt>Modified</dt>
					<dd class="tnum">{selected.modified_at}</dd>
					<dt>Last accessed</dt>
					<dd class="tnum">{selected.last_accessed_at ?? "never"}</dd>
				</dl>
				<div class="buttons">
					<Btn size="sm" disabled={busy} onclick={startEdit}>Edit</Btn>
					{#if selected.tier === "pinned"}
						<Btn size="sm" disabled={busy} onclick={() => setTier("default")}>Unpin</Btn>
					{:else}
						<Btn size="sm" disabled={busy} onclick={() => setTier("pinned")}>Pin</Btn>
					{/if}
					<Btn size="sm" variant="danger" disabled={busy} onclick={forget}>Delete</Btn>
				</div>
				<!-- Sanitized by renderMarkdown (DOMPurify). -->
				<div class="body markdown">{@html bodyHtml}</div>

				<h4>Edges</h4>
				{#if edges.length === 0}
					<div class="state">No edges.</div>
				{:else}
					<ul class="edges">
						{#each edges as edge (`${edge.source_key}|${edge.target_key}|${edge.relation}`)}
							<li>
								<span class="dir">{edge.direction === "out" ? "→" : "←"}</span>
								<span class="rel">{edge.relation}</span>
								<button
									type="button"
									class="link mono"
									onclick={() =>
										select(edge.direction === "out" ? edge.target_key : edge.source_key)}
								>
									{edge.direction === "out" ? edge.target_key : edge.source_key}
								</button>
								{#if edge.context}<span class="ctx">({edge.context})</span>{/if}
								<Btn size="sm" variant="ghost" disabled={busy} onclick={() => disconnect(edge)}>
									Remove
								</Btn>
							</li>
						{/each}
					</ul>
				{/if}
				<div class="connect">
					<input
						class="mono"
						type="text"
						placeholder="Target key"
						aria-label="Target key"
						bind:value={connectTarget}
					/>
					<select aria-label="Relation" bind:value={connectRelation}>
						{#each meta?.relations ?? ["related_to"] as rel (rel)}
							<option value={rel}>{rel}</option>
						{/each}
					</select>
					<input type="text" placeholder="Context (optional)" bind:value={connectContext} />
					<Btn size="sm" disabled={busy || !connectTarget.trim()} onclick={connect}>Connect</Btn>
				</div>
			{:else}
				<div class="state">Select an entry to inspect it.</div>
			{/if}
		</section>
	</div>
</Page>

<style>
	.filters,
	.connect,
	.buttons {
		display: flex;
		flex-wrap: wrap;
		gap: 8px;
		align-items: center;
		margin: 0 0 12px;
	}
	.filters input,
	.filters select,
	.connect input,
	.connect select,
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
	.list ul,
	.edges {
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
	.hint,
	.ctx {
		color: var(--ink-3);
		font-size: 12px;
	}
	.meta {
		display: grid;
		grid-template-columns: max-content 1fr;
		gap: 4px 12px;
		font-size: 13px;
		margin: 0 0 12px;
	}
	.meta dt {
		color: var(--ink-3);
	}
	.meta dd {
		margin: 0;
	}
	.body {
		border-top: 1px solid var(--rule-soft);
		padding-top: 12px;
		margin-bottom: 16px;
		font-size: 14px;
		line-height: 1.5;
	}
	.edges li {
		display: flex;
		gap: 8px;
		align-items: center;
		font-size: 13px;
		padding: 3px 0;
	}
	.link {
		background: none;
		border: none;
		color: var(--accent-2);
		cursor: pointer;
		padding: 0;
		font-size: 13px;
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
