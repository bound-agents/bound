<script lang="ts">
	import { onMount } from "svelte";
	import { createApi } from "../lib/api";
	import {
		describeProviderRow,
		settingToChoice,
		WEB_SEARCH_CHOICES,
		type WebSearchChoice,
		type WebSearchSnapshot,
	} from "../lib/web-search";
	import Btn from "./Btn.svelte";
	import SectionHeader from "./SectionHeader.svelte";

	let { compact = false }: { compact?: boolean } = $props();

	const api = createApi();

	let snapshot = $state<WebSearchSnapshot | null>(null);
	let loading = $state(true);
	let error = $state<string | null>(null);
	let saving = $state(false);
	let choice = $state<WebSearchChoice>("random");

	async function readResponse(res: Response): Promise<void> {
		const body = (await res.json()) as WebSearchSnapshot | { error: string; details?: string };
		if (!res.ok || "error" in body) {
			const failure = body as { error: string; details?: string };
			error = failure.details ? `${failure.error}: ${failure.details}` : failure.error;
			return;
		}
		snapshot = body;
		choice = settingToChoice(body.effective);
		error = null;
	}

	async function load(): Promise<void> {
		try {
			await readResponse(await api.api["web-search"].$get());
		} catch (err) {
			error = err instanceof Error ? err.message : "Failed to load web search settings";
		}
		loading = false;
	}

	async function save(): Promise<void> {
		saving = true;
		try {
			const provider = choice === "off" ? false : choice;
			await readResponse(await api.api["web-search"].$put({ json: { provider } }));
		} catch (err) {
			error = err instanceof Error ? err.message : "Failed to save web search provider";
		}
		saving = false;
	}

	async function reset(): Promise<void> {
		saving = true;
		try {
			await readResponse(await api.api["web-search"].$delete());
		} catch (err) {
			error = err instanceof Error ? err.message : "Failed to reset web search provider";
		}
		saving = false;
	}

	onMount(() => {
		void load();
	});
</script>

<section class="web-search">
	<SectionHeader {compact} subtitle="Provider for the web_search tool" title="Web search" />
	{#if loading}
		<p class="state">Loading web search settings…</p>
	{:else}
		{#if error}
			<p class="ws-error" role="alert">{error}</p>
		{/if}
		{#if snapshot?.network_blocked}
			<p class="hint blocked">
				The network policy on this host is jailed, so web_fetch and web_search are blocked here.
			</p>
		{/if}
		<form
			class="ws-form"
			onsubmit={(event) => {
				event.preventDefault();
				void save();
			}}
		>
			<label class="field">
				<span class="kicker">Provider</span>
				<select aria-label="Web search provider" bind:value={choice}>
					{#each WEB_SEARCH_CHOICES as option (option.value)}
						<option value={option.value}>{option.label}</option>
					{/each}
				</select>
			</label>
			{#if snapshot}
				<ul class="providers">
					{#each snapshot.providers as row (row.id)}
						<li>
							<span class="name">{row.name}</span>
							<span class="val">{describeProviderRow(row)}</span>
						</li>
					{/each}
				</ul>
			{/if}
			<p class="hint">
				Random keeps each thread on one provider and fails over on rate limits or exhausted quota.
				Store an API key as a <code>secret</code> credential named
				<code>websearch:&lt;provider&gt;:api_key</code>, or set the provider's environment variable.
				Tavily needs a key.
			</p>
			<div class="actions">
				<Btn disabled={saving} type="submit" variant="primary">
					{#snippet children()}Save provider{/snippet}
				</Btn>
				<Btn
					disabled={saving || snapshot?.setting.status === "unset"}
					onclick={() => void reset()}
					variant="ghost"
				>
					{#snippet children()}Reset to random{/snippet}
				</Btn>
			</div>
		</form>
	{/if}
</section>

<style>
	.web-search {
		margin-top: 28px;
	}

	.state {
		color: var(--ink-3);
		font-style: italic;
	}

	.ws-error {
		margin: 0 0 12px;
		font-size: 12px;
		color: var(--err);
	}

	.ws-form {
		display: flex;
		flex-direction: column;
		gap: 12px;
		max-width: 560px;
	}

	.field {
		display: flex;
		flex-direction: column;
		gap: 6px;
	}

	.kicker {
		font-size: 11px;
		font-weight: 600;
		letter-spacing: 0.16em;
		text-transform: uppercase;
		color: var(--ink-4);
	}

	select {
		font-size: 13px;
		padding: 6px 8px;
		border: 1px solid var(--rule-soft);
		background: var(--paper);
		color: var(--ink);
	}

	.providers {
		list-style: none;
		margin: 0;
		padding: 0;
		border-top: 1px solid var(--rule-faint);
	}

	.providers li {
		display: flex;
		justify-content: space-between;
		gap: 12px;
		padding: 6px 0;
		border-bottom: 1px solid var(--rule-faint);
		font-size: 13px;
	}

	.val {
		color: var(--ink-3);
		text-align: right;
	}

	.hint {
		margin: 0;
		font-size: 12px;
		color: var(--ink-3);
	}

	.blocked {
		color: var(--err);
	}

	.actions {
		display: flex;
		gap: 8px;
	}
</style>
