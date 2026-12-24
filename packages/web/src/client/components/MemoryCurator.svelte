<script lang="ts">
	import type { MemoryCurationMeta, MemoryEntry, MemoryEntryEdge } from "@bound/client";
	import { untrack } from "svelte";
	import { client } from "../lib/bound";
	import { renderMarkdown } from "../lib/markdown";
	import { enableMarkdownImages } from "../lib/remote-image";
	import Btn from "./Btn.svelte";
	import LoadingState from "./LoadingState.svelte";

	// Single-entry Markdown viewer and curation controls (#469), shared by the
	// Memory page and the Memory Graph Micro level (#498). Every write goes
	// through /api/memory so pinned caps and canonical relations are enforced
	// server-side and edits replicate.
	type Tier = MemoryEntry["tier"];
	const FALLBACK_TIERS: Tier[] = ["pinned", "summary", "default", "detail"];

	interface Props {
		entryKey: string;
		meta: MemoryCurationMeta | null;
		/** Aux namespace; undefined = main agent. */
		agent?: string;
		/** Called after any successful write so the host can refresh lists or graphs. */
		onChanged?: () => Promise<void> | void;
		/** Jump to another entry (edge targets). */
		onSelect?: (key: string) => void;
		/** Called after a delete with a status line for the host to display. */
		onDeleted?: (message: string) => void;
	}

	let { entryKey, meta, agent, onChanged, onSelect, onDeleted }: Props = $props();

	let entry = $state<MemoryEntry | null>(null);
	let edges = $state<MemoryEntryEdge[]>([]);
	let bodyHtml = $state("");
	let loadError = $state<string | null>(null);
	let editing = $state(false);
	let draftValue = $state("");
	let draftTier = $state<Tier>("default");
	let busy = $state(false);
	let actionError = $state<string | null>(null);
	let notice = $state<string | null>(null);
	let connectTarget = $state("");
	let connectRelation = $state("related_to");
	let connectContext = $state("");

	const tiers = $derived(meta?.tiers ?? FALLBACK_TIERS);

	function message(err: unknown, fallback: string): string {
		return err instanceof Error ? err.message : fallback;
	}

	async function load(key: string): Promise<void> {
		try {
			loadError = null;
			const detail = await client.getMemoryEntry(key, agent);
			if (key !== entryKey) return;
			entry = detail.entry;
			edges = detail.edges;
			bodyHtml = await renderMarkdown(detail.entry.value);
		} catch (err) {
			if (key !== entryKey) return;
			entry = null;
			edges = [];
			loadError = message(err, "Failed to load entry.");
		}
	}

	$effect(() => {
		const key = entryKey;
		untrack(() => {
			editing = false;
			actionError = null;
			notice = null;
			void load(key);
		});
	});

	async function afterWrite(key: string, note: string): Promise<void> {
		await onChanged?.();
		await load(key);
		notice = note;
	}

	function startEdit(): void {
		if (!entry) return;
		draftValue = entry.value;
		draftTier = entry.tier;
		editing = true;
		actionError = null;
	}

	async function save(): Promise<void> {
		if (!entry) return;
		const key = entry.key;
		busy = true;
		actionError = null;
		try {
			await client.setMemoryEntry({ key, value: draftValue, tier: draftTier, agent });
			editing = false;
			await afterWrite(key, "Saved. Syncing to cluster.");
		} catch (err) {
			actionError = message(err, "Failed to save entry.");
		} finally {
			busy = false;
		}
	}

	async function setTier(next: Tier): Promise<void> {
		if (!entry || entry.tier === next) return;
		const key = entry.key;
		busy = true;
		actionError = null;
		try {
			await client.setMemoryEntry({ key, tier: next, agent });
			await afterWrite(key, `Moved to ${next}.`);
		} catch (err) {
			actionError = message(err, "Failed to change tier.");
		} finally {
			busy = false;
		}
	}

	async function forget(): Promise<void> {
		if (!entry) return;
		if (!confirm(`Delete memory "${entry.key}" and its edges?`)) return;
		busy = true;
		actionError = null;
		try {
			const result = await client.forgetMemoryEntry(entry.key, agent);
			const note = `Deleted 1 entry${result.edges_removed ? ` and ${result.edges_removed} edge(s)` : ""}.`;
			onDeleted?.(note);
			await onChanged?.();
		} catch (err) {
			actionError = message(err, "Failed to delete entry.");
		} finally {
			busy = false;
		}
	}

	async function connect(): Promise<void> {
		if (!entry || !connectTarget.trim()) return;
		const key = entry.key;
		busy = true;
		actionError = null;
		try {
			await client.connectMemory({
				source_key: key,
				target_key: connectTarget.trim(),
				relation: connectRelation,
				context: connectContext.trim() || undefined,
				agent,
			});
			connectTarget = "";
			connectContext = "";
			await afterWrite(key, "Edge added.");
		} catch (err) {
			actionError = message(err, "Failed to connect.");
		} finally {
			busy = false;
		}
	}

	async function disconnect(edge: MemoryEntryEdge): Promise<void> {
		if (!entry) return;
		const key = entry.key;
		busy = true;
		actionError = null;
		try {
			await client.disconnectMemory({
				source_key: edge.source_key,
				target_key: edge.target_key,
				relation: edge.relation,
				agent,
			});
			await afterWrite(key, "Edge removed.");
		} catch (err) {
			actionError = message(err, "Failed to disconnect.");
		} finally {
			busy = false;
		}
	}
</script>

<div class="curator">
	{#if notice}
		<div class="ok" role="status">{notice}</div>
	{/if}
	{#if actionError}
		<div class="err" role="alert">{actionError}</div>
	{/if}

	{#if loadError}
		<div class="err" role="alert">{loadError}</div>
	{:else if !entry}
		<LoadingState label="Loading memory entry…" variant="bar" />
	{:else if editing}
		<div class="editor-form">
			<h3 class="mono">{entry.key}</h3>
			<label for="memory-tier">Tier</label>
			<select id="memory-tier" bind:value={draftTier}>
				{#each tiers as t (t)}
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
				<Btn variant="primary" disabled={busy || draftValue.length === 0} onclick={save}>
					{busy ? "Saving…" : "Save"}
				</Btn>
				<Btn variant="ghost" onclick={() => (editing = false)}>Cancel</Btn>
			</div>
		</div>
	{:else}
		<h3 class="mono entry-key">{entry.key}</h3>
		<dl class="meta">
			<dt>Tier</dt>
			<dd>
				<select
					aria-label="Change tier"
					value={entry.tier}
					disabled={busy}
					onchange={(e) => setTier((e.currentTarget as HTMLSelectElement).value as Tier)}
				>
					{#each tiers as t (t)}
						<option value={t}>{t}</option>
					{/each}
				</select>
			</dd>
			<dt>Namespace</dt>
			<dd>{entry.agent ?? "main"}</dd>
			<dt>Source</dt>
			<dd class="mono">{entry.source ?? "—"}</dd>
			<dt>Modified</dt>
			<dd class="tnum">{entry.modified_at}</dd>
			<dt>Last accessed</dt>
			<dd class="tnum">{entry.last_accessed_at ?? "never"}</dd>
		</dl>
		<div class="buttons">
			<Btn size="sm" disabled={busy} onclick={startEdit}>Edit</Btn>
			{#if entry.tier === "pinned"}
				<Btn size="sm" disabled={busy} onclick={() => setTier("default")}>Unpin</Btn>
			{:else}
				<Btn size="sm" disabled={busy} onclick={() => setTier("pinned")}>Pin</Btn>
			{/if}
			<Btn size="sm" variant="danger" disabled={busy} onclick={forget}>Delete</Btn>
		</div>
		<!-- Sanitized by renderMarkdown (DOMPurify). -->
		<div class="body markdown" use:enableMarkdownImages={bodyHtml}>{@html bodyHtml}</div>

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
								onSelect?.(edge.direction === "out" ? edge.target_key : edge.source_key)}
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
			<input
				type="text"
				placeholder="Context (optional)"
				aria-label="Edge context"
				bind:value={connectContext}
			/>
			<Btn size="sm" disabled={busy || !connectTarget.trim()} onclick={connect}>Connect</Btn>
		</div>
	{/if}
</div>

<style>
	.connect,
	.buttons {
		display: flex;
		flex-wrap: wrap;
		gap: 8px;
		align-items: center;
		margin: 0 0 12px;
	}
	.connect input,
	.connect select,
	.editor-form select,
	.meta select {
		font-size: 13px;
		padding: 5px 8px;
		border: 1px solid var(--rule-soft);
		background: var(--paper);
		color: var(--ink);
	}
	.edges {
		list-style: none;
		margin: 0;
		padding: 0;
	}
	.entry-key {
		overflow-wrap: anywhere;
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
		overflow-wrap: anywhere;
	}
	.body {
		border-top: 1px solid var(--rule-soft);
		padding-top: 12px;
		margin-bottom: 16px;
		font-size: 14px;
		line-height: 1.5;
		overflow-wrap: anywhere;
	}
	.edges li {
		display: flex;
		flex-wrap: wrap;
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
		overflow-wrap: anywhere;
		text-align: left;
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
	.hint,
	.ctx {
		color: var(--ink-3);
		font-size: 12px;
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
	@media (max-width: 640px) {
		.connect input,
		.connect select,
		.meta select,
		.link {
			min-height: 44px;
		}
	}
</style>
