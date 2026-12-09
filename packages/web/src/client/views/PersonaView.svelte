<script lang="ts">
	import { BoundApiError } from "@bound/client";
	import { onMount } from "svelte";
	import Btn from "../components/Btn.svelte";
	import Page from "../components/Page.svelte";
	import SectionHeader from "../components/SectionHeader.svelte";
	import { client } from "../lib/bound";
	import { fetchCached, peekCache, setCache } from "../lib/swr-cache";

	/** Mounted inside a tab shell: render a compact panel toolbar, not page chrome. */
	let { embedded = false }: { embedded?: boolean } = $props();

	// The persona is a single synced cluster_config row, read live at assembly
	// time. Saving here propagates to every host and takes effect on the next turn
	// cluster-wide — no per-host persona.md edits, no reload step.
	type PersonaResp = Awaited<ReturnType<typeof client.getPersona>>;
	type AgentNameResp = Awaited<ReturnType<typeof client.getAgentName>>;
	const cachedPersona = peekCache<PersonaResp>("persona");
	const cachedAgentName = peekCache<AgentNameResp>("agent-name");

	let persona = $state(cachedPersona?.persona ?? "");
	let original = $state(cachedPersona?.persona ?? "");
	let modifiedAt = $state<string | null>(cachedPersona?.modified_at ?? null);
	let maxBytes = $state(cachedPersona?.max_bytes ?? 64 * 1024);

	let loading = $state(!cachedPersona);
	let saving = $state(false);
	let error = $state<string | null>(null);
	let saved = $state(false);
	let conflict = $state(false);

	// The main agent's name (#339) is its own synced cluster_config row. Saving an
	// empty value clears it back to the surface default ("agent" / "Agent").
	let agentName = $state(cachedAgentName?.agent_name ?? "");
	let agentNameOriginal = $state(cachedAgentName?.agent_name ?? "");
	let agentNameMax = $state(cachedAgentName?.max_length ?? 64);
	let agentNameSaving = $state(false);
	let agentNameError = $state<string | null>(null);
	let agentNameSaved = $state(false);

	const agentNameDirty = $derived(agentName.trim() !== agentNameOriginal);
	const agentNameTooLong = $derived(agentName.trim().length > agentNameMax);

	const byteLength = $derived(new TextEncoder().encode(persona).length);
	const overCap = $derived(byteLength > maxBytes);
	const dirty = $derived(persona !== original);

	onMount(() => {
		load();
		loadAgentName();
		const onBeforeUnload = (e: BeforeUnloadEvent) => {
			if (persona !== original) {
				e.preventDefault();
				e.returnValue = "";
			}
		};
		window.addEventListener("beforeunload", onBeforeUnload);
		return () => window.removeEventListener("beforeunload", onBeforeUnload);
	});

	async function load(force = false): Promise<void> {
		try {
			if (!original && !cachedPersona) loading = true;
			error = null;
			conflict = false;
			const data = await fetchCached("persona", () => client.getPersona(), {
				staleTimeMs: 30_000,
				force,
			});
			if (force || persona === original) {
				persona = data.persona;
			}
			original = data.persona;
			modifiedAt = data.modified_at;
			maxBytes = data.max_bytes;
		} catch (err: unknown) {
			error = err instanceof Error ? err.message : "Failed to load persona.";
		} finally {
			loading = false;
		}
	}

	async function loadAgentName(force = false): Promise<void> {
		try {
			agentNameError = null;
			const data = await fetchCached("agent-name", () => client.getAgentName(), {
				staleTimeMs: 30_000,
				force,
			});
			if (force || agentName === agentNameOriginal) {
				agentName = data.agent_name ?? "";
			}
			agentNameOriginal = data.agent_name ?? "";
			agentNameMax = data.max_length;
		} catch (err: unknown) {
			agentNameError = err instanceof Error ? err.message : "Failed to load agent name.";
		}
	}

	async function saveAgentName(value: string): Promise<void> {
		const trimmed = value.trim();
		if (agentNameSaving || trimmed.length > agentNameMax) return;
		try {
			agentNameSaving = true;
			agentNameError = null;
			agentNameSaved = false;
			const result = await client.setAgentName(trimmed.length > 0 ? trimmed : null);
			agentName = result.agent_name ?? "";
			agentNameOriginal = result.agent_name ?? "";
			setCache<AgentNameResp>("agent-name", {
				agent_name: result.agent_name,
				max_length: agentNameMax,
			});
			agentNameSaved = true;
		} catch (err: unknown) {
			agentNameError = err instanceof Error ? err.message : "Failed to save agent name.";
		} finally {
			agentNameSaving = false;
		}
	}

	function onAgentNameKeydown(e: KeyboardEvent): void {
		if (e.key === "Enter") {
			e.preventDefault();
			if (agentNameDirty && !agentNameTooLong) saveAgentName(agentName);
		}
	}

	async function save(): Promise<void> {
		if (overCap || persona.length === 0 || saving) return;
		try {
			saving = true;
			error = null;
			saved = false;
			conflict = false;
			const result = await client.setPersona(persona, modifiedAt);
			original = persona;
			modifiedAt = result.modified_at ?? modifiedAt;
			setCache<PersonaResp>("persona", {
				persona,
				modified_at: modifiedAt,
				max_bytes: maxBytes,
			});
			saved = true;
		} catch (err: unknown) {
			if (err instanceof BoundApiError && err.status === 409) {
				conflict = true;
				return;
			}
			error = err instanceof Error ? err.message : "Failed to save persona.";
		} finally {
			saving = false;
		}
	}

	function revert(): void {
		persona = original;
		saved = false;
	}
</script>

<Page {embedded}>
	<SectionHeader compact={embedded} title="Persona" subtitle="Cluster-wide system voice">
		{#snippet actions()}
			<Btn variant="ghost" disabled={!dirty || saving} onclick={revert}>Revert</Btn>
			<Btn
				variant="primary"
				disabled={!dirty || overCap || persona.length === 0 || saving}
				onclick={save}
			>
				{saving ? "Saving…" : "Save"}
			</Btn>
		{/snippet}
	</SectionHeader>

	<p class="blurb">Synced across all hosts. Changes take effect on the next turn.</p>

	<div class="agent-name">
		<label class="name-label" for="agent-name-input">Main-agent name</label>
		<div class="name-row">
			<input
				id="agent-name-input"
				class="name-input mono"
				type="text"
				bind:value={agentName}
				maxlength={agentNameMax}
				placeholder="agent"
				spellcheck="false"
				autocomplete="off"
				onkeydown={onAgentNameKeydown}
			/>
			<Btn
				variant="primary"
				size="sm"
				disabled={!agentNameDirty || agentNameTooLong || agentNameSaving}
				onclick={() => saveAgentName(agentName)}
			>
				{agentNameSaving ? "Saving…" : "Save name"}
			</Btn>
			<Btn
				variant="ghost"
				size="sm"
				disabled={agentNameOriginal.length === 0 || agentNameSaving}
				onclick={() => saveAgentName("")}
			>
				Clear
			</Btn>
		</div>
		<p class="name-hint">
			Labels the main agent's messages in aux threads and its turns in the UI. Leave empty for the
			default. Up to {agentNameMax} characters.
		</p>
		{#if agentNameSaved && !agentNameDirty}
			<span class="ok name-ok">Name saved. Syncing to cluster.</span>
		{/if}
		{#if agentNameError}
			<div class="err name-err" role="alert">{agentNameError}</div>
		{/if}
	</div>

	{#if loading}
		<div class="state">Loading…</div>
	{:else}
		<textarea
			class="editor mono"
			bind:value={persona}
			spellcheck="false"
			placeholder="No persona set. Write the system voice here."></textarea>

		<div class="footer">
			<span class="count tnum" class:over={overCap}>
				{byteLength.toLocaleString()} / {maxBytes.toLocaleString()} bytes
			</span>
			{#if modifiedAt}
				<span class="meta">last set {new Date(modifiedAt).toLocaleString()}</span>
			{/if}
			{#if saved && !dirty}
				<span class="ok">Saved. Syncing to cluster.</span>
			{/if}
		</div>

		{#if overCap}
			<div class="err">Over the {maxBytes.toLocaleString()}-byte cap. Trim before saving.</div>
		{/if}
		{#if conflict}
			<div class="err conflict" role="alert">
				Persona changed on another host since you loaded it. Your edits are not saved.
				<Btn variant="default" size="sm" onclick={() => load(true)}>Reload latest</Btn>
			</div>
		{/if}
		{#if error}
			<div class="err">{error}</div>
		{/if}
	{/if}
</Page>

<style>
	.blurb {
		max-width: 70ch;
		color: var(--ink-2);
		font-size: 13px;
		line-height: 1.5;
		margin: 0 0 20px;
	}
	.agent-name {
		margin: 0 0 24px;
		max-width: 70ch;
	}
	.name-label {
		display: block;
		font-size: 12px;
		font-weight: 600;
		color: var(--ink-2);
		margin-bottom: 6px;
	}
	.name-row {
		display: flex;
		align-items: center;
		gap: 8px;
	}
	.name-input {
		flex: 1;
		min-width: 0;
		padding: 6px 10px;
		background: var(--paper);
		color: var(--ink);
		border: 1px solid var(--ink);
		border-radius: 0;
		font-size: 13px;
		outline: none;
	}
	.name-input:focus-visible {
		border-color: var(--accent);
	}
	.name-hint {
		margin: 6px 0 0;
		font-size: 12px;
		color: var(--ink-3);
	}
	.name-ok {
		display: inline-block;
		margin-top: 6px;
		font-size: 12px;
	}
	.editor {
		width: 100%;
		min-height: 420px;
		resize: vertical;
		padding: 14px 16px;
		background: var(--paper);
		color: var(--ink);
		border: 1px solid var(--ink);
		border-radius: 0;
		font-size: 13px;
		line-height: 1.55;
		outline: none;
	}
	.editor:focus-visible {
		border-color: var(--accent);
	}
	.footer {
		display: flex;
		align-items: baseline;
		gap: 18px;
		margin-top: 10px;
		font-size: 12px;
		color: var(--ink-3);
	}
	.count.over {
		color: var(--err);
		font-weight: 600;
	}
	.meta {
		color: var(--ink-4);
	}
	.ok {
		color: var(--ok);
		font-weight: 600;
	}
	.err {
		margin-top: 10px;
		padding: 8px 12px;
		border-left: 3px solid var(--err);
		background: var(--accent-wash);
		color: var(--err);
		font-size: 13px;
	}
	.state {
		color: var(--ink-3);
		font-family: var(--font-body);
		font-size: 12px;
		padding: 40px 0;
	}
</style>
