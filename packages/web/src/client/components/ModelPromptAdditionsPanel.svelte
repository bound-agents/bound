<script lang="ts">
	import type { ModelGroupInfo, PromptAdditionInfo } from "@bound/client";
	import { onMount } from "svelte";
	import { client } from "../lib/bound";
	import {
		additionsForModel,
		groupEditFor,
		isAttached,
		sortGroups,
		uniqueId,
	} from "../lib/prompt-additions";
	import Btn from "./Btn.svelte";
	import Select from "./Select.svelte";
	import TextInput from "./TextInput.svelte";

	// Settings › Models: reusable system prompt additions attached to model
	// groups or individual logical models (#568). Groups seeded from models.dev
	// family metadata appear automatically; operators edit membership and add
	// custom groups. Everything here replicates through cluster_config.

	let {
		models,
		selectedModel = null,
	}: {
		/** Logical models in the cluster, for pickers and labels. */
		models: Array<{ logical_model: string; display_name: string }>;
		/** The model focused in the detail pane; drives the quick-attach row. */
		selectedModel?: string | null;
	} = $props();

	let groups = $state<ModelGroupInfo[]>([]);
	let additions = $state<PromptAdditionInfo[]>([]);
	let loading = $state(true);
	let busy = $state(false);
	let error = $state<string | null>(null);
	/** Unsaved text edits keyed by addition id. */
	let drafts = $state<Record<string, { name: string; text: string }>>({});
	let newName = $state("");
	let newText = $state("");
	let newGroupName = $state("");
	let showAllGroups = $state(false);

	const sortedGroups = $derived(sortGroups(groups));
	const visibleGroups = $derived(
		showAllGroups ? sortedGroups : sortedGroups.filter((g) => !g.seeded || g.members.length > 1),
	);
	const reaching = $derived(
		selectedModel ? additionsForModel(selectedModel, groups, additions) : [],
	);

	function label(logical: string): string {
		return models.find((m) => m.logical_model === logical)?.display_name ?? logical;
	}

	function groupLabel(id: string): string {
		return groups.find((g) => g.id === id)?.label ?? id;
	}

	onMount(() => {
		void load();
	});

	async function load(): Promise<void> {
		try {
			const res = await client.getPromptAdditions();
			groups = res.groups;
			additions = res.additions;
			error = null;
		} catch (e) {
			error = e instanceof Error ? e.message : "Failed to load prompt additions";
		} finally {
			loading = false;
		}
	}

	async function run(fn: () => Promise<unknown>, failure: string): Promise<void> {
		busy = true;
		try {
			await fn();
			await load();
		} catch (e) {
			error = e instanceof Error ? e.message : failure;
		} finally {
			busy = false;
		}
	}

	function draftFor(a: PromptAdditionInfo): { name: string; text: string } {
		return drafts[a.id] ?? { name: a.name, text: a.text };
	}

	function isDirty(a: PromptAdditionInfo): boolean {
		const d = drafts[a.id];
		return d !== undefined && (d.name !== a.name || d.text !== a.text);
	}

	function editDraft(a: PromptAdditionInfo, patch: Partial<{ name: string; text: string }>): void {
		drafts = { ...drafts, [a.id]: { ...draftFor(a), ...patch } };
	}

	function saveAddition(a: PromptAdditionInfo): void {
		const d = draftFor(a);
		void run(async () => {
			await client.savePromptAddition(a.id, {
				name: d.name.trim() || a.name,
				text: d.text,
				groups: a.groups,
				models: a.models,
			});
			const { [a.id]: _saved, ...rest } = drafts;
			drafts = rest;
		}, "Failed to save prompt addition");
	}

	function createAddition(): void {
		const id = uniqueId(
			newName,
			additions.map((a) => a.id),
		);
		if (!id || !newText.trim()) {
			error = "Give the addition a name and some text.";
			return;
		}
		const target = selectedModel;
		void run(async () => {
			await client.savePromptAddition(id, {
				name: newName.trim(),
				text: newText,
				groups: [],
				models: target ? [target] : [],
			});
			newName = "";
			newText = "";
		}, "Failed to create prompt addition");
	}

	function removeAddition(a: PromptAdditionInfo): void {
		if (!window.confirm(`Delete prompt addition "${a.name}"? It detaches from every model.`))
			return;
		void run(() => client.deletePromptAddition(a.id), "Failed to delete prompt addition");
	}

	function setAttached(
		a: PromptAdditionInfo,
		target: { group: string } | { model: string },
		attached: boolean,
	): void {
		void run(
			() => client.setPromptAdditionAttachment(a.id, target, attached),
			"Failed to update attachment",
		);
	}

	function setMembers(g: ModelGroupInfo, members: string[]): void {
		void run(() => client.saveModelGroup(g.id, groupEditFor(g, members)), "Failed to save group");
	}

	function createGroup(): void {
		const id = uniqueId(
			newGroupName,
			groups.map((g) => g.id),
		);
		if (!id) {
			error = "Enter a group name.";
			return;
		}
		const name = newGroupName.trim();
		const seedMember = selectedModel;
		void run(async () => {
			await client.saveModelGroup(id, {
				...(name !== id ? { label: name } : {}),
				members: seedMember ? [seedMember] : [],
			});
			newGroupName = "";
		}, "Failed to create group");
	}

	function removeGroup(g: ModelGroupInfo): void {
		const prompt = g.seeded
			? `Reset "${g.label}" to its models.dev family members?`
			: `Delete group "${g.label}"? Prompt additions attached to it are detached.`;
		if (!window.confirm(prompt)) return;
		void run(() => client.deleteModelGroup(g.id), "Failed to delete group");
	}
</script>

<section class="pa" aria-label="Prompt additions">
	<div class="pa-head">
		<h3>Prompt additions</h3>
		<p class="muted">
			Reusable system prompt text attached to model groups or individual models. Applies on every
			route of a model, after any per-route suffix.
		</p>
	</div>

	{#if error}<p class="error" role="alert">{error}</p>{/if}

	{#if loading}
		<p class="muted">Loading prompt additions...</p>
	{:else}
		{#if selectedModel}
			<div class="pa-quick" aria-label="Prompt additions for {label(selectedModel)}">
				<span class="kicker">For {label(selectedModel)}</span>
				{#if additions.length === 0}
					<span class="muted">No prompt additions yet.</span>
				{/if}
				<ul class="chips">
					{#each additions as a (a.id)}
						{@const direct = isAttached(a, { model: selectedModel })}
						{@const via = reaching.find((r) => r.addition.id === a.id)?.via ?? []}
						<li class="chip" class:on={via.length > 0}>
							<label class="toggle">
								<input
									type="checkbox"
									checked={direct}
									disabled={busy}
									aria-label="Attach {a.name} to {label(selectedModel)}"
									onchange={(e) =>
										setAttached(
											a,
											{ model: selectedModel },
											(e.currentTarget as HTMLInputElement).checked,
										)}
								/>
								<span>{a.name}</span>
							</label>
							{#each via.filter((v) => v.startsWith("group:")) as v (v)}
								<span class="via">via {groupLabel(v.slice(6))}</span>
							{/each}
						</li>
					{/each}
				</ul>
			</div>
		{/if}

		<ul class="pa-list">
			{#each additions as a (a.id)}
				{@const d = draftFor(a)}
				<li class="pa-item">
					<div class="pa-row">
						<TextInput
							size="sm"
							fullWidth
							ariaLabel="Name of {a.name}"
							value={d.name}
							onchange={(v) => editDraft(a, { name: v })}
						/>
						<span class="mono muted">{a.id}</span>
					</div>
					<textarea
						class="pa-text"
						rows="4"
						aria-label="Text of {a.name}"
						value={d.text}
						oninput={(e) => editDraft(a, { text: (e.currentTarget as HTMLTextAreaElement).value })}
					></textarea>
					<div class="pa-row">
						<ul class="chips" aria-label="Attachments of {a.name}">
							{#each a.groups as g (g)}
								<li class="chip group">
									{groupLabel(g)}
									<button
										type="button"
										aria-label="Detach {a.name} from group {groupLabel(g)}"
										disabled={busy}
										onclick={() => setAttached(a, { group: g }, false)}>×</button
									>
								</li>
							{/each}
							{#each a.models as m (m)}
								<li class="chip">
									{label(m)}
									<button
										type="button"
										aria-label="Detach {a.name} from {label(m)}"
										disabled={busy}
										onclick={() => setAttached(a, { model: m }, false)}>×</button
									>
								</li>
							{/each}
							{#if a.groups.length === 0 && a.models.length === 0}
								<li class="muted">Not attached</li>
							{/if}
						</ul>
					</div>
					<div class="pa-row">
						<Select
							size="sm"
							ariaLabel="Attach {a.name} to group"
							value=""
							disabled={busy}
							onchange={(v) => {
								if (v) setAttached(a, { group: v }, true);
							}}
						>
							<option value="">Attach to group…</option>
							{#each sortedGroups.filter((g) => !a.groups.includes(g.id)) as g (g.id)}
								<option value={g.id}>{g.label} ({g.members.length})</option>
							{/each}
						</Select>
						<Select
							size="sm"
							ariaLabel="Attach {a.name} to model"
							value=""
							disabled={busy}
							onchange={(v) => {
								if (v) setAttached(a, { model: v }, true);
							}}
						>
							<option value="">Attach to model…</option>
							{#each models.filter((m) => !a.models.includes(m.logical_model)) as m (m.logical_model)}
								<option value={m.logical_model}>{m.display_name}</option>
							{/each}
						</Select>
						<span class="spacer"></span>
						{#if isDirty(a)}
							<Btn size="sm" variant="primary" disabled={busy} onclick={() => saveAddition(a)}
								>Save</Btn
							>
						{/if}
						<Btn size="sm" variant="danger" disabled={busy} onclick={() => removeAddition(a)}
							>Delete</Btn
						>
					</div>
				</li>
			{/each}
		</ul>

		<div class="pa-new" aria-label="New prompt addition">
			<span class="kicker">New prompt addition</span>
			<TextInput
				size="sm"
				fullWidth
				ariaLabel="New addition name"
				placeholder="name"
				bind:value={newName}
			/>
			<textarea
				class="pa-text"
				rows="3"
				aria-label="New addition text"
				placeholder="System prompt text"
				bind:value={newText}></textarea>
			<div class="pa-row">
				<Btn size="sm" variant="primary" disabled={busy} onclick={createAddition}
					>Create{selectedModel ? ` and attach to ${label(selectedModel)}` : ""}</Btn
				>
			</div>
		</div>

		<div class="pa-head groups-head">
			<h3>Model groups</h3>
			<p class="muted">
				Families from models.dev seed groups automatically; add or remove models, or create your
				own.
			</p>
			<label class="toggle">
				<input type="checkbox" bind:checked={showAllGroups} />
				<span>Show single-model families</span>
			</label>
		</div>
		<ul class="pa-list">
			{#each visibleGroups as g (g.id)}
				<li class="pa-item group-item">
					<div class="pa-row">
						<strong>{g.label}</strong>
						<span class="line-tag">{g.seeded ? "family" : "custom"}</span>
						<span class="mono muted">{g.id}</span>
						<span class="spacer"></span>
						{#if !g.seeded || g.added.length > 0 || g.excluded.length > 0}
							<button type="button" class="link" disabled={busy} onclick={() => removeGroup(g)}
								>{g.seeded ? "Reset" : "Delete"}</button
							>
						{/if}
					</div>
					<ul class="chips" aria-label="Members of {g.label}">
						{#each g.members as m (m)}
							<li class="chip">
								{label(m)}
								<button
									type="button"
									aria-label="Remove {label(m)} from {g.label}"
									disabled={busy}
									onclick={() =>
										setMembers(
											g,
											g.members.filter((x) => x !== m),
										)}>×</button
								>
							</li>
						{/each}
						{#each g.excluded as m (m)}
							<li class="chip excluded">
								{label(m)}
								<button
									type="button"
									aria-label="Restore {label(m)} to {g.label}"
									disabled={busy}
									onclick={() => setMembers(g, [...g.members, m])}>+</button
								>
							</li>
						{/each}
					</ul>
					<Select
						size="sm"
						ariaLabel="Add model to {g.label}"
						value=""
						disabled={busy}
						onchange={(v) => {
							if (v) setMembers(g, [...g.members, v]);
						}}
					>
						<option value="">Add a model…</option>
						{#each models.filter((m) => !g.members.includes(m.logical_model)) as m (m.logical_model)}
							<option value={m.logical_model}>{m.display_name}</option>
						{/each}
					</Select>
				</li>
			{/each}
			{#if visibleGroups.length === 0}
				<li class="muted">No groups yet.</li>
			{/if}
		</ul>
		<div class="pa-row">
			<TextInput
				size="sm"
				ariaLabel="New group name"
				placeholder="new group name"
				bind:value={newGroupName}
			/>
			<Btn size="sm" disabled={busy} onclick={createGroup}>Create group</Btn>
		</div>
	{/if}
</section>

<style>
	.pa {
		display: flex;
		flex-direction: column;
		gap: 10px;
	}
	.pa-head h3 {
		margin: 0 0 4px;
		font-family: var(--font-display);
		font-size: 15px;
	}
	.pa-head .muted {
		margin: 0 0 6px;
	}
	.groups-head {
		margin-top: 12px;
	}
	.muted {
		color: var(--ink-3);
		font-size: var(--text-sm);
	}
	.error {
		color: var(--err);
		font-size: var(--text-sm);
	}
	.mono {
		font-family: var(--font-mono);
		font-size: 11px;
	}
	.kicker {
		font-size: 10px;
		letter-spacing: 0.08em;
		text-transform: uppercase;
		color: var(--ink-4);
	}
	.pa-quick,
	.pa-new {
		display: flex;
		flex-direction: column;
		gap: 6px;
		padding: 8px 10px;
		border: 1px solid var(--rule-soft);
		background: var(--paper-2);
	}
	.pa-list {
		list-style: none;
		margin: 0;
		padding: 0;
		display: flex;
		flex-direction: column;
		gap: 8px;
	}
	.pa-item {
		display: flex;
		flex-direction: column;
		gap: 6px;
		padding: 8px 10px;
		border: 1px solid var(--rule-soft);
		border-left: 3px solid var(--accent);
	}
	.group-item {
		border-left-color: var(--ink-3);
	}
	.pa-row {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 8px;
	}
	.spacer {
		flex: 1;
	}
	.pa-text {
		width: 100%;
		box-sizing: border-box;
		font-family: var(--font-mono);
		font-size: 12px;
		padding: 6px 8px;
		color: var(--ink);
		background: var(--paper);
		border: 1px solid var(--rule-soft);
		resize: vertical;
	}
	.pa-text:focus-visible {
		outline: 2px solid var(--accent);
		outline-offset: 1px;
	}
	.chips {
		display: flex;
		flex-wrap: wrap;
		gap: 4px;
		list-style: none;
		margin: 0;
		padding: 0;
	}
	.chip {
		display: inline-flex;
		align-items: center;
		gap: 4px;
		border: 1px solid var(--rule-soft);
		padding: 2px 6px;
		font-size: 12px;
	}
	.chip.on {
		border-color: var(--accent);
		background: var(--accent-wash);
	}
	.chip.group {
		font-family: var(--font-mono);
		background: var(--paper-2);
	}
	.chip.excluded {
		opacity: 0.55;
		text-decoration: line-through;
	}
	.chip button,
	.link {
		background: transparent;
		border: none;
		cursor: pointer;
		color: var(--ink-3);
	}
	.via {
		font-size: 10px;
		color: var(--ink-4);
	}
	.line-tag {
		padding: 0 5px;
		font-family: var(--font-mono);
		font-size: 10px;
		letter-spacing: 0.04em;
		border: 1px solid var(--rule-soft);
		color: var(--ink-2);
	}
	.toggle {
		display: inline-flex;
		align-items: center;
		gap: 4px;
		font-size: 12px;
	}
	button:focus-visible,
	input:focus-visible {
		outline: 2px solid var(--accent);
		outline-offset: 1px;
	}
</style>
