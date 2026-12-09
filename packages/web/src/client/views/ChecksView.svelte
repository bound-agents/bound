<script lang="ts">
	import type {
		CheckListEntry,
		CheckRunResult,
		CheckTriggerModeName,
		ClusterModelInfo,
	} from "@bound/client";
	import { onMount } from "svelte";
	import Btn from "../components/Btn.svelte";
	import DataTable from "../components/DataTable.svelte";
	import LoadingState from "../components/LoadingState.svelte";
	import Page from "../components/Page.svelte";
	import SectionHeader from "../components/SectionHeader.svelte";
	import TaskCard from "../components/TaskCard.svelte";
	import TicketTab from "../components/TicketTab.svelte";
	import { client } from "../lib/bound";
	import { formatDate } from "../lib/format-time";
	import { isRecentSignal } from "../lib/signal-flow";
	import { fetchCached, peekCache } from "../lib/swr-cache";

	/** Mounted inside a tab shell: render a compact panel toolbar, not page chrome. */
	let { embedded = false }: { embedded?: boolean } = $props();

	// Scheduled pre-checks (#473/#491): zero-LLM sandbox probes that wake their
	// event task only when the trigger mode fires.
	const TRIGGER_MODES: { id: CheckTriggerModeName; label: string }[] = [
		{ id: "on_nonzero", label: "Non-zero exit" },
		{ id: "on_change", label: "Output changed" },
		{ id: "on_nonempty", label: "Non-empty output" },
	];

	const cachedChecks = peekCache<CheckListEntry[]>("checks");
	let checks: CheckListEntry[] = $state(cachedChecks ?? []);
	let loading = $state(!cachedChecks);
	let initialized = $state(Boolean(cachedChecks));
	let view = $state<"list" | "create" | "detail">("list");
	let selected = $state<CheckListEntry | null>(null);
	let error = $state<string | null>(null);

	let availableModels: ClusterModelInfo[] = $state([]);
	let defaultModel = $state("");

	let createName = $state("");
	let createCommand = $state("");
	let createTrigger = $state<CheckTriggerModeName>("on_nonzero");
	let createInterval = $state(300);
	let createTimeout = $state(60);
	let createDescription = $state("");
	let createWorkspace = $state("");
	let createPrompt = $state("");
	let createModel = $state("");
	let createNoHistory = $state(false);
	let createPaused = $state(false);
	let createError = $state<string | null>(null);

	let editCommand = $state("");
	let editTrigger = $state<CheckTriggerModeName>("on_nonzero");
	let editInterval = $state(300);
	let editTimeout = $state(60);
	let editDescription = $state("");
	let editWorkspace = $state("");
	let editPrompt = $state("");
	let editModel = $state("");
	let editNoHistory = $state(false);
	let editError = $state<string | null>(null);

	let runResult = $state<CheckRunResult | null>(null);
	let actionInProgress = $state<string | null>(null);

	const pausedCount = $derived(checks.filter((c) => c.paused).length);

	const columns = [
		{ key: "name", label: "Name", width: "2fr", mono: true },
		{ key: "command", label: "Command", width: "3fr", mono: true },
		{ key: "trigger", label: "Trigger", width: "1.5fr" },
		{ key: "interval", label: "Every", width: "1fr" },
		{ key: "state", label: "State", width: "1fr" },
		{ key: "last_run", label: "Last run", width: "2fr" },
	];

	onMount(() => {
		loadChecks();
		loadModels();
	});

	async function loadChecks(force = false): Promise<void> {
		try {
			if (!initialized) loading = true;
			error = null;
			checks = await fetchCached("checks", () => client.listChecks(), { force });
		} catch (err: unknown) {
			console.error("Failed to load checks:", err);
			error = err instanceof Error ? err.message : "Failed to load checks.";
		} finally {
			loading = false;
			initialized = true;
		}
	}

	async function loadModels(): Promise<void> {
		try {
			const resp = await fetchCached("models", () => client.listModels(), { staleTimeMs: 60_000 });
			availableModels = resp.models;
			defaultModel = resp.default;
		} catch (err: unknown) {
			console.error("Failed to load models for check dropdown:", err);
		}
	}

	function triggerLabel(mode: string): string {
		return TRIGGER_MODES.find((m) => m.id === mode)?.label ?? mode;
	}

	function formatInterval(seconds: number): string {
		if (seconds % 3600 === 0) return `${seconds / 3600}h`;
		if (seconds % 60 === 0) return `${seconds / 60}m`;
		return `${seconds}s`;
	}

	function lastRun(check: CheckListEntry): string {
		if (!check.last_run_at) return "never";
		const exit = check.last_error ? "error" : `exit ${check.last_exit_code ?? "-"}`;
		return `${formatDate(check.last_run_at)} · ${exit}`;
	}

	async function handleCreate(): Promise<void> {
		if (!createName.trim()) {
			createError = "Name is required";
			return;
		}
		if (!createCommand.trim()) {
			createError = "Command is required";
			return;
		}
		actionInProgress = "create";
		createError = null;
		try {
			await client.createCheck({
				name: createName,
				command: createCommand,
				trigger_mode: createTrigger,
				interval_seconds: createInterval,
				timeout_seconds: createTimeout,
				description: createDescription || undefined,
				prompt: createPrompt || undefined,
				model_hint: createModel || null,
				no_history: createNoHistory,
				workspace: createWorkspace.trim() || null,
				paused: createPaused,
			});
			await loadChecks(true);
			view = "list";
		} catch (err: unknown) {
			console.error("Failed to create check:", err);
			createError = err instanceof Error ? err.message : "Failed to create check.";
		} finally {
			actionInProgress = null;
		}
	}

	async function refreshSelected(id: string): Promise<void> {
		await loadChecks(true);
		const updated = checks.find((c) => c.id === id);
		if (updated) selected = updated;
	}

	async function handleUpdate(id: string): Promise<void> {
		actionInProgress = `update:${id}`;
		editError = null;
		try {
			await client.updateCheck(id, {
				command: editCommand || undefined,
				trigger_mode: editTrigger,
				interval_seconds: editInterval,
				timeout_seconds: editTimeout,
				description: editDescription,
				prompt: editPrompt,
				model_hint: editModel || null,
				no_history: editNoHistory,
				workspace: editWorkspace.trim() || null,
			});
			await refreshSelected(id);
		} catch (err: unknown) {
			console.error("Failed to update check:", err);
			editError = err instanceof Error ? err.message : "Failed to update check.";
		} finally {
			actionInProgress = null;
		}
	}

	async function handleTogglePause(check: CheckListEntry): Promise<void> {
		actionInProgress = `pause:${check.id}`;
		editError = null;
		try {
			await client.updateCheck(check.id, { paused: !check.paused });
			await refreshSelected(check.id);
		} catch (err: unknown) {
			console.error("Failed to pause/resume check:", err);
			editError = err instanceof Error ? err.message : "Failed to pause/resume check.";
		} finally {
			actionInProgress = null;
		}
	}

	async function handleTestRun(id: string): Promise<void> {
		actionInProgress = `run:${id}`;
		editError = null;
		runResult = null;
		try {
			runResult = await client.runCheck(id);
		} catch (err: unknown) {
			console.error("Failed to test-run check:", err);
			editError = err instanceof Error ? err.message : "Failed to test-run check.";
		} finally {
			actionInProgress = null;
		}
	}

	async function handleDelete(id: string): Promise<void> {
		if (!confirm("Delete this check? Its event task is cancelled. This cannot be undone.")) {
			return;
		}
		actionInProgress = `delete:${id}`;
		try {
			await client.deleteCheck(id);
			await loadChecks(true);
			view = "list";
			selected = null;
		} catch (err: unknown) {
			console.error("Failed to delete check:", err);
			error = err instanceof Error ? err.message : "Failed to delete check.";
		} finally {
			actionInProgress = null;
		}
	}

	function fillEdit(check: CheckListEntry): void {
		editCommand = check.command;
		editTrigger = check.trigger_mode;
		editInterval = check.interval_seconds;
		editTimeout = check.timeout_seconds;
		editDescription = check.description ?? "";
		editWorkspace = check.workspace ?? "";
		editPrompt = check.prompt ?? "";
		editModel = check.model_hint ?? "";
		editNoHistory = check.no_history === true;
		editError = null;
	}

	function handleSelect(check: CheckListEntry): void {
		selected = check;
		runResult = null;
		fillEdit(check);
		view = "detail";
	}

	function handleBackToList(): void {
		view = "list";
		selected = null;
		runResult = null;
		editError = null;
	}

	function handleCreateNew(): void {
		view = "create";
		createName = "";
		createCommand = "";
		createTrigger = "on_nonzero";
		createInterval = 300;
		createTimeout = 60;
		createDescription = "";
		createWorkspace = "";
		createPrompt = "";
		createModel = "";
		createNoHistory = false;
		createPaused = false;
		createError = null;
	}
</script>

{#snippet modelOptions()}
	<option value="">Cluster default{defaultModel ? ` (${defaultModel})` : ""}</option>
	{#each availableModels as m (`${m.host}/${m.id}`)}
		<option value={m.logical_model ?? m.id}
			>{m.display_name ?? m.logical_model ?? m.id}{m.via === "relay"
				? ` — ${m.host}`
				: ""}{m.status === "offline?" ? " (offline?)" : ""}</option
		>
	{/each}
{/snippet}

{#snippet triggerOptions()}
	{#each TRIGGER_MODES as mode (mode.id)}
		<option value={mode.id}>{mode.label}</option>
	{/each}
{/snippet}

<Page {embedded}>
	{#snippet children()}
		<SectionHeader compact={embedded} subtitle="Zero-LLM probes that gate a run" title="Pre-checks">
			{#snippet actions()}
				<TicketTab color="var(--accent)">
					{#snippet children()}{loading
							? "—"
							: `${checks.length - pausedCount} active${pausedCount > 0 ? ` · ${pausedCount} paused` : ""}`}{/snippet}
				</TicketTab>
				{#if view === "list"}
					<Btn variant="accent" size="sm" onclick={handleCreateNew}>
						{#snippet children()}New Check{/snippet}
					</Btn>
				{/if}
			{/snippet}
		</SectionHeader>

		{#if error}
			<div class="error-banner">
				<p>{error}</p>
				<button class="dismiss-btn" onclick={() => (error = null)}>×</button>
			</div>
		{/if}

		{#if loading}
			<LoadingState label="Loading pre-checks…" variant="table" rows={4} />
		{:else if view === "list"}
			<div class="list-view">
				{#if checks.length === 0}
					<div class="empty">No pre-checks configured yet.</div>
				{:else}
					<DataTable
						{columns}
						rows={checks.map((c) => ({
							...c,
							trigger: triggerLabel(c.trigger_mode),
							interval: formatInterval(c.interval_seconds),
							state: c.paused ? "paused" : "active",
							last_run: lastRun(c),
							_recent: isRecentSignal(c.last_fired_at),
						}))}
						rowAccent={(row) => (row._recent ? "var(--accent)" : null)}
						onRowClick={(row) => {
							const check = checks.find((c) => c.id === row.id);
							if (check) handleSelect(check);
						}}
					/>
				{/if}
			</div>
		{:else if view === "create"}
			<div class="form-view">
				<div class="form-header">
					<h2 class="section-title">Create Pre-check</h2>
					<button class="back-btn" onclick={handleBackToList} aria-label="Back to list">
						← Back
					</button>
				</div>

				{#if createError}
					<div class="error-box">
						<p>{createError}</p>
					</div>
				{/if}

				<form
					onsubmit={(e) => {
						e.preventDefault();
						handleCreate();
					}}
					class="feed-form"
				>
					<div class="form-group">
						<label for="name">Name *</label>
						<input
							id="name"
							type="text"
							bind:value={createName}
							placeholder="e.g., disk-pressure"
							disabled={actionInProgress === "create"}
							required
						/>
						<p class="help-text">Lowercase letters, numbers, dashes, or underscores.</p>
					</div>

					<div class="form-group">
						<label for="command">Command *</label>
						<textarea
							id="command"
							bind:value={createCommand}
							placeholder="e.g., test $(df --output=pcent / | tail -1 | tr -dc 0-9) -lt 90"
							rows={2}
							disabled={actionInProgress === "create"}></textarea>
						<p class="help-text">Runs in the sandbox, never a host shell.</p>
					</div>

					<div class="form-group">
						<label for="create-trigger">Fires on</label>
						<select
							id="create-trigger"
							bind:value={createTrigger}
							disabled={actionInProgress === "create"}
						>
							{@render triggerOptions()}
						</select>
						<p class="help-text">"Output changed" seeds on its first run and wakes nothing.</p>
					</div>

					<div class="form-group">
						<label for="interval">Run every (seconds)</label>
						<input
							id="interval"
							type="number"
							min="60"
							step="60"
							bind:value={createInterval}
							disabled={actionInProgress === "create"}
						/>
					</div>

					<div class="form-group">
						<label for="timeout">Timeout (seconds)</label>
						<input
							id="timeout"
							type="number"
							min="1"
							bind:value={createTimeout}
							disabled={actionInProgress === "create"}
						/>
					</div>

					<div class="form-group">
						<label for="description">Description</label>
						<input
							id="description"
							type="text"
							bind:value={createDescription}
							disabled={actionInProgress === "create"}
						/>
					</div>

					<div class="form-group">
						<label for="create-workspace">Workspace</label>
						<input
							id="create-workspace"
							type="text"
							bind:value={createWorkspace}
							placeholder="e.g., bound or bound@laptop"
							disabled={actionInProgress === "create"}
						/>
						<p class="help-text">
							Optional. Runs wakeups in a headless <code>boundless --workspace</code> session so the task
							gets file and shell tools.
						</p>
					</div>

					<div class="form-group">
						<label for="create-model">Model</label>
						<select
							id="create-model"
							bind:value={createModel}
							disabled={actionInProgress === "create"}
						>
							{@render modelOptions()}
						</select>
					</div>

					<div class="form-group">
						<label for="prompt">Custom Prompt</label>
						<textarea
							id="prompt"
							bind:value={createPrompt}
							placeholder="Instructions for the task when this check fires (optional)"
							rows={4}
							disabled={actionInProgress === "create"}></textarea>
					</div>

					<div class="form-group checkbox-group">
						<label for="create-no-history">
							<input
								id="create-no-history"
								type="checkbox"
								bind:checked={createNoHistory}
								disabled={actionInProgress === "create"}
							/>
							Disable history
						</label>
					</div>

					<div class="form-group checkbox-group">
						<label for="create-paused">
							<input
								id="create-paused"
								type="checkbox"
								bind:checked={createPaused}
								disabled={actionInProgress === "create"}
							/>
							Start paused
						</label>
					</div>

					<div class="form-actions">
						<Btn
							variant="accent"
							type="submit"
							disabled={actionInProgress === "create" ||
								!createName.trim() ||
								!createCommand.trim()}
						>
							{#snippet children()}
								{actionInProgress === "create" ? "Creating…" : "Create"}
							{/snippet}
						</Btn>
						<Btn
							variant="default"
							type="button"
							disabled={actionInProgress === "create"}
							onclick={handleBackToList}
						>
							{#snippet children()}Cancel{/snippet}
						</Btn>
					</div>
				</form>
			</div>
		{:else if view === "detail" && selected}
			<div class="detail-view">
				<div class="detail-header">
					<h2 class="section-title">{selected.name}</h2>
					<span class="state-chip" class:paused={selected.paused}
						>{selected.paused ? "paused" : "active"}</span
					>
					<button class="back-btn" onclick={handleBackToList} aria-label="Back to list">
						← Back
					</button>
				</div>

				{#if editError}
					<div class="error-box">
						<p>{editError}</p>
					</div>
				{/if}

				<div class="detail-content">
					<div class="action-row">
						<Btn
							variant="default"
							size="sm"
							disabled={actionInProgress !== null}
							onclick={() => handleTogglePause(selected!)}
						>
							{#snippet children()}{selected!.paused ? "Resume" : "Pause"}{/snippet}
						</Btn>
						<Btn
							variant="default"
							size="sm"
							disabled={actionInProgress !== null}
							onclick={() => handleTestRun(selected!.id)}
						>
							{#snippet children()}
								{actionInProgress?.startsWith("run:") ? "Running…" : "Test run"}
							{/snippet}
						</Btn>
					</div>

					{#if runResult}
						<div class="detail-section run-result">
							<div class="section-label">Test run (dry run)</div>
							{#if runResult.error}
								<p>Error: {runResult.error}</p>
							{:else}
								<p>
									Exit {runResult.exit_code}{runResult.timed_out ? " (timed out)" : ""} · {runResult.fired
										? "would fire"
										: "quiet"}{runResult.seeded ? " (seeds cursor)" : ""}
								</p>
								{#if runResult.stdout}<pre class="mono-text">{runResult.stdout}</pre>{/if}
								{#if runResult.stderr}<pre class="mono-text">{runResult.stderr}</pre>{/if}
							{/if}
						</div>
					{/if}

					<div class="detail-section">
						<div class="section-label">Last run</div>
						<p>{lastRun(selected)}</p>
						{#if selected.last_error}<p class="mono-text">{selected.last_error}</p>{/if}
					</div>

					<div class="detail-section">
						<div class="section-label">Last fired</div>
						<p>{selected.last_fired_at ? formatDate(selected.last_fired_at) : "never"}</p>
					</div>

					<div class="detail-section">
						<div class="section-label">Event key</div>
						<code class="mono-text">check:{selected.name}</code>
					</div>

					{#if selected.task_id}
						<div class="detail-section">
							<div class="section-label">Associated Task</div>
							<TaskCard taskId={selected.task_id} />
						</div>
					{/if}

					<form
						onsubmit={(e) => {
							e.preventDefault();
							handleUpdate(selected!.id);
						}}
						class="feed-form"
					>
						<div class="form-group">
							<label for="edit-command">Command</label>
							<textarea
								id="edit-command"
								bind:value={editCommand}
								rows={2}
								disabled={actionInProgress !== null}></textarea>
						</div>

						<div class="form-group">
							<label for="edit-trigger">Fires on</label>
							<select
								id="edit-trigger"
								bind:value={editTrigger}
								disabled={actionInProgress !== null}
							>
								{@render triggerOptions()}
							</select>
							<p class="help-text">Changing the command or trigger resets the change cursor.</p>
						</div>

						<div class="form-group">
							<label for="edit-interval">Run every (seconds)</label>
							<input
								id="edit-interval"
								type="number"
								min="60"
								step="60"
								bind:value={editInterval}
								disabled={actionInProgress !== null}
							/>
						</div>

						<div class="form-group">
							<label for="edit-timeout">Timeout (seconds)</label>
							<input
								id="edit-timeout"
								type="number"
								min="1"
								bind:value={editTimeout}
								disabled={actionInProgress !== null}
							/>
						</div>

						<div class="form-group">
							<label for="edit-description">Description</label>
							<input
								id="edit-description"
								type="text"
								bind:value={editDescription}
								disabled={actionInProgress !== null}
							/>
						</div>

						<div class="form-group">
							<label for="edit-workspace">Workspace</label>
							<input
								id="edit-workspace"
								type="text"
								bind:value={editWorkspace}
								placeholder="e.g., bound or bound@laptop"
								disabled={actionInProgress !== null}
							/>
							<p class="help-text">Leave empty to run wakeups without a workspace.</p>
						</div>

						<div class="form-group">
							<label for="edit-model">Model</label>
							<select id="edit-model" bind:value={editModel} disabled={actionInProgress !== null}>
								{@render modelOptions()}
							</select>
						</div>

						<div class="form-group">
							<label for="edit-prompt">Custom Prompt</label>
							<textarea
								id="edit-prompt"
								bind:value={editPrompt}
								rows={4}
								disabled={actionInProgress !== null}></textarea>
						</div>

						<div class="form-group checkbox-group">
							<label for="edit-no-history">
								<input
									id="edit-no-history"
									type="checkbox"
									bind:checked={editNoHistory}
									disabled={actionInProgress !== null}
								/>
								Disable history
							</label>
						</div>

						<div class="form-actions">
							<Btn variant="accent" type="submit" disabled={actionInProgress !== null}>
								{#snippet children()}
									{actionInProgress?.startsWith("update:") ? "Saving…" : "Save"}
								{/snippet}
							</Btn>
							<Btn
								variant="default"
								type="button"
								disabled={actionInProgress !== null}
								onclick={() => selected && fillEdit(selected)}
							>
								{#snippet children()}Reset{/snippet}
							</Btn>
						</div>
					</form>

					<div class="action-section">
						<Btn
							variant="ghost"
							size="sm"
							disabled={actionInProgress?.startsWith("delete:") ?? false}
							onclick={() => handleDelete(selected!.id)}
						>
							{#snippet children()}
								{actionInProgress?.startsWith("delete:") ? "Deleting…" : "Delete"}
							{/snippet}
						</Btn>
					</div>
				</div>
			</div>
		{/if}
	{/snippet}
</Page>

<style>
	.state {
		padding: 40px 16px;
		text-align: center;
		color: var(--ink-3);
		font-style: italic;
	}

	.error-banner {
		display: flex;
		align-items: center;
		gap: 12px;
		padding: 12px 16px;
		background: var(--err);
		color: white;
		margin-bottom: 16px;
	}

	.error-banner p {
		margin: 0;
		font-size: 13px;
	}

	.dismiss-btn {
		background: none;
		border: none;
		color: white;
		cursor: pointer;
		font-size: 20px;
		padding: 0;
		line-height: 1;
		margin-left: auto;
	}

	.error-box {
		padding: 12px 16px;
		background: rgba(184, 40, 23, 0.1);
		border: 1px solid var(--err);
		color: var(--err);
		margin-bottom: 16px;
		font-size: 13px;
	}

	.list-view {
		display: flex;
		flex-direction: column;
		gap: 16px;
	}

	.section-title {
		margin: 0;
		font-family: var(--font-display);
		font-size: 16px;
		font-weight: 600;
		letter-spacing: -0.005em;
		color: var(--ink);
	}

	.empty {
		padding: 32px;
		text-align: center;
		color: var(--ink-3);
		font-style: italic;
	}

	.form-view,
	.detail-view {
		display: flex;
		flex-direction: column;
		gap: 24px;
	}

	.form-header,
	.detail-header {
		display: flex;
		align-items: baseline;
		gap: 16px;
		margin: 2px 0 12px 0;
		padding-bottom: 8px;
		border-bottom: 1px solid var(--rule-soft);
	}

	.back-btn {
		background: none;
		border: none;
		color: var(--ink-2);
		cursor: pointer;
		font-family: var(--font-display);
		font-size: 13px;
		font-weight: 600;
		padding: 0;
		margin-left: auto;
		transition: color 0.15s ease;
	}

	.back-btn:hover {
		color: var(--accent);
	}

	.feed-form {
		display: flex;
		flex-direction: column;
		gap: 16px;
		max-width: 600px;
	}

	.form-group {
		display: flex;
		flex-direction: column;
		gap: 6px;
	}

	.form-group label {
		font-size: 12px;
		font-weight: 600;
		letter-spacing: 0.05em;
		text-transform: uppercase;
		color: var(--ink-3);
	}

	.form-group input,
	.form-group select,
	.form-group textarea {
		padding: 8px 12px;
		background: var(--paper-2);
		border: 1px solid var(--rule-soft);
		color: var(--ink);
		font-family: var(--font-display);
		font-size: 13px;
	}

	.form-group input:focus,
	.form-group select:focus,
	.form-group textarea:focus {
		outline: 2px solid var(--accent);
		outline-offset: 1px;
	}

	.form-group input:disabled,
	.form-group select:disabled,
	.form-group textarea:disabled {
		opacity: 0.6;
		cursor: not-allowed;
	}

	.form-group textarea {
		font-family: var(--font-mono);
		font-size: 12px;
		resize: vertical;
	}

	.form-actions {
		display: flex;
		gap: 8px;
		margin-top: 8px;
	}

	.checkbox-group label {
		display: flex;
		align-items: center;
		gap: 8px;
		text-transform: none;
		letter-spacing: normal;
		font-size: 13px;
		font-weight: 400;
		color: var(--ink);
	}

	.checkbox-group input[type="checkbox"] {
		width: auto;
		padding: 0;
	}

	.help-text {
		margin: 4px 0 0 0;
		font-size: 12px;
		color: var(--ink-3);
		line-height: 1.4;
	}

	.detail-content {
		display: flex;
		flex-direction: column;
		gap: 24px;
	}

	.detail-section {
		display: flex;
		flex-direction: column;
		gap: 4px;
	}

	.section-label {
		font-size: 11px;
		font-weight: 600;
		letter-spacing: 0.16em;
		text-transform: uppercase;
		color: var(--ink-3);
	}

	.mono-text {
		font-family: var(--font-mono);
		font-size: 12px;
		color: var(--ink-2);
		word-break: break-all;
	}

	.detail-section p {
		margin: 0;
		font-size: 13px;
		color: var(--ink);
	}

	.action-section {
		display: flex;
		gap: 8px;
		padding-top: 16px;
		border-top: 1px dashed var(--rule-soft);
		margin-top: 16px;
	}

	.action-row {
		display: flex;
		gap: 8px;
	}

	.state-chip {
		font-family: var(--font-body);
		font-size: 11px;
		padding: 2px 8px;
		border: 1px solid var(--rule-soft);
		color: var(--ink-2);
	}

	.state-chip.paused {
		color: var(--ink-3);
		border-style: dashed;
	}

	.run-result pre {
		margin: 4px 0 0 0;
		padding: 8px;
		background: var(--paper-2);
		white-space: pre-wrap;
		max-height: 240px;
		overflow: auto;
	}
</style>
