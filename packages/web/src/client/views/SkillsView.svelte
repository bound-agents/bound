<script lang="ts">
	import type { McpSkillResponse, SkillResponse } from "@bound/shared";
	import { onDestroy, onMount } from "svelte";
	import Btn from "../components/Btn.svelte";
	import DataTable from "../components/DataTable.svelte";
	import Page from "../components/Page.svelte";
	import SectionHeader from "../components/SectionHeader.svelte";
	import SkillCreateModal from "../components/SkillCreateModal.svelte";
	import SkillEditModal from "../components/SkillEditModal.svelte";
	import { client } from "../lib/bound";
	import { formatBytes, formatRelativeTime } from "../lib/format-time";
	import { renderMarkdown } from "../lib/markdown";
	import { enhanceMarkdown } from "../lib/md-enhance";
	import { fetchCached, peekCache } from "../lib/swr-cache";
	import { deleteControlsFor } from "./skills-view-logic";

	/** Mounted inside a tab shell: render a compact panel toolbar, not page chrome. */
	let { embedded = false }: { embedded?: boolean } = $props();

	const cachedSkills = peekCache<SkillResponse[]>("skills");
	const cachedMcpSkills = peekCache<McpSkillResponse[]>("skills:mcp");
	let skills: SkillResponse[] = $state(cachedSkills ?? []);
	let mcpSkills: McpSkillResponse[] = $state(cachedMcpSkills ?? []);
	let loading = $state(cachedSkills === undefined && cachedMcpSkills === undefined);
	let expandedId = $state<string | null>(null);
	let pollInterval: ReturnType<typeof setInterval> | null = null;
	let showCreateModal = $state(false);
	let showEditModal = $state(false);
	let editingSkillId = $state<string | null>(null);

	let skillDetail = $state<
		Record<string, { content: string; files: { path: string; size: number }[] } | null>
	>({});
	let renderedContent = $state<Record<string, string>>({});
	let contentLoading = $state<string | null>(null);

	let actionInProgress = $state<string | null>(null);
	let showDeleteConfirm = $state<Record<string, boolean>>({});
	let mcpServerFilter = $state<string>("all");

	const mcpServers = $derived(
		Array.from(new Set(mcpSkills.map((s) => s.server))).sort((a, b) => a.localeCompare(b)),
	);

	const filteredMcpSkills = $derived(
		mcpServerFilter === "all" ? mcpSkills : mcpSkills.filter((s) => s.server === mcpServerFilter),
	);

	function formatActivated(value: unknown): string {
		if (typeof value !== "string" || !value) return "Never";
		return formatRelativeTime(value);
	}

	const columns = [
		{ key: "name", label: "Name", width: "240px", mono: true, sortable: true },
		{ key: "description", label: "Description", width: "1fr" },
		{
			key: "last_activated_at",
			label: "Last Activated",
			width: "140px",
			mono: true,
			sortable: true,
			format: formatActivated,
		},
	];

	async function loadSkills(force = false): Promise<void> {
		try {
			skills = await fetchCached("skills", () => client.listSkills(), { force });
		} catch (error) {
			console.error("Failed to load skills:", error);
		}
		try {
			mcpSkills = await fetchCached("skills:mcp", () => client.listMcpSkills(), { force });
		} catch (error) {
			console.error("Failed to load MCP skills:", error);
		}
		loading = false;
	}

	async function loadSkillDetail(id: string): Promise<void> {
		if (skillDetail[id]) return; // already loaded
		contentLoading = id;
		try {
			const detail = await client.getSkill(id);
			skillDetail = { ...skillDetail, [id]: { content: detail.content, files: detail.files } };
			// Render markdown
			const html = await renderMarkdown(detail.content);
			renderedContent = { ...renderedContent, [id]: html };
		} catch (error) {
			console.error("Failed to load skill detail:", error);
		}
		contentLoading = null;
	}

	async function deleteSkill(id: string): Promise<void> {
		actionInProgress = `${id}:delete`;
		try {
			await client.deleteSkill(id);
			showDeleteConfirm = { ...showDeleteConfirm, [id]: false };
			if (expandedId === id) expandedId = null;
			const newDetail = { ...skillDetail };
			delete newDetail[id];
			skillDetail = newDetail;
			await loadSkills(true);
		} catch (error) {
			console.error("Failed to delete skill:", error);
		}
		actionInProgress = null;
	}

	/** Include or exclude one skill key (local name or <server>/<name>) from the agent's skill index. */
	async function toggleSkill(key: string, enabled: boolean): Promise<void> {
		actionInProgress = `${key}:toggle`;
		try {
			await client.setSkillEnabled(key, enabled);
			await loadSkills(true);
		} catch (error) {
			console.error("Failed to toggle skill:", error);
		}
		actionInProgress = null;
	}

	async function openEditModal(id: string): Promise<void> {
		// Ensure detail is loaded before opening the modal
		if (!skillDetail[id]) {
			await loadSkillDetail(id);
		}
		editingSkillId = id;
		showEditModal = true;
	}

	function onEditSaved(): void {
		const savedId = editingSkillId;
		showEditModal = false;
		editingSkillId = null;
		if (savedId) {
			// Clear cached detail so it reloads with fresh data
			const newDetail = { ...skillDetail };
			delete newDetail[savedId];
			skillDetail = newDetail;
			const newRendered = { ...renderedContent };
			delete newRendered[savedId];
			renderedContent = newRendered;
		}
		loadSkills(true);
	}

	onMount(() => {
		loadSkills();
		pollInterval = setInterval(() => void loadSkills(true), 5000);
	});

	onDestroy(() => {
		if (pollInterval !== null) clearInterval(pollInterval);
	});

	// When a row is expanded, load its detail
	$effect.pre(() => {
		if (expandedId && !skillDetail[expandedId]) {
			loadSkillDetail(expandedId);
		}
	});
</script>

<Page {embedded}>
	{#snippet children()}
		<SectionHeader
			compact={embedded}
			title="Skills"
			subtitle={loading ? undefined : `${skills.length} local`}
		>
			{#snippet actions()}
				<Btn
					variant="primary"
					size="sm"
					onclick={() => {
						showCreateModal = true;
					}}
				>
					{#snippet children()}Create Skill{/snippet}
				</Btn>
			{/snippet}
		</SectionHeader>

		{#if loading}
			<div class="state">
				<p>Loading skills…</p>
			</div>
		{:else}
			{#if skills.length === 0}
				<div class="state">
					<p>No skills found.</p>
				</div>
			{:else}
				<DataTable
					{columns}
					rows={skills}
					expandable={true}
					sortable={true}
					onRowClick={(row) => {
						const id = String(row.id ?? "");
						if (expandedId === id) {
							expandedId = null;
						} else {
							expandedId = id;
						}
					}}
					expandedContent={snippet_content}
				/>
			{/if}

			<div class="mcp-section">
				<SectionHeader
					compact={embedded}
					title="MCP Skills"
					subtitle={mcpSkills.length > 0
						? `${filteredMcpSkills.length} of ${mcpSkills.length} from ${mcpServers.length} ${mcpServers.length === 1 ? "server" : "servers"}`
						: undefined}
				>
					{#snippet actions()}
						{#if mcpServers.length > 1}
							<div class="server-filters" role="group" aria-label="Filter MCP skills by server">
								<button
									type="button"
									class="filter-chip"
									class:active={mcpServerFilter === "all"}
									onclick={() => {
										mcpServerFilter = "all";
									}}
								>
									All
								</button>
								{#each mcpServers as server (server)}
									<button
										type="button"
										class="filter-chip"
										class:active={mcpServerFilter === server}
										onclick={() => {
											mcpServerFilter = server;
										}}
									>
										{server}
									</button>
								{/each}
							</div>
						{/if}
					{/snippet}
				</SectionHeader>
				{#if mcpSkills.length === 0}
					<div class="state">
						<p>No connected MCP server serves skills.</p>
					</div>
				{:else}
					<div class="mcp-table" role="table" aria-label="MCP skills">
						<div class="mcp-header" role="row">
							<span role="columnheader">Skill</span>
							<span role="columnheader">Status</span>
							<span role="columnheader">Description</span>
							<span role="columnheader" class="col-action">Visibility</span>
						</div>
						<ul class="mcp-skills">
							{#each filteredMcpSkills as mcpSkill (mcpSkill.key)}
								{@const slashIdx = mcpSkill.key.indexOf("/")}
								<li class:disabled={mcpSkill.disabled}>
									<div class="mcp-skill-key">
										<code
											>{#if slashIdx > 0}<span class="mcp-server-prefix"
													>{mcpSkill.key.slice(0, slashIdx + 1)}</span
												>{mcpSkill.key.slice(slashIdx + 1)}{:else}{mcpSkill.key}{/if}</code
										>
									</div>
									<div class="mcp-skill-badges">
										<span class="mode-badge">{mcpSkill.mode}</span>
										{#if mcpSkill.activated}
											<span class="mode-badge activated">activated</span>
										{/if}
									</div>
									<p class="mcp-skill-desc" title={mcpSkill.description}>
										{mcpSkill.description}
									</p>
									<div class="mcp-skill-action">
										<Btn
											size="sm"
											variant={mcpSkill.disabled ? "primary" : "ghost"}
											disabled={actionInProgress === `${mcpSkill.key}:toggle`}
											onclick={() => toggleSkill(mcpSkill.key, mcpSkill.disabled)}
										>
											{mcpSkill.disabled ? "Show to agent" : "Hide from agent"}
										</Btn>
									</div>
								</li>
							{/each}
						</ul>
					</div>
				{/if}
			</div>
		{/if}
	{/snippet}
</Page>

{#if showCreateModal}
	<SkillCreateModal
		onClose={() => {
			showCreateModal = false;
		}}
		onCreated={() => {
			showCreateModal = false;
			loadSkills();
		}}
	/>
{/if}

{#if showEditModal && editingSkillId}
	{@const editSkill = skills.find((s) => s.id === editingSkillId)}
	{@const editDetail = skillDetail[editingSkillId]}
	{#if editSkill && editDetail}
		<SkillEditModal
			skill={editSkill}
			content={editDetail.content}
			onClose={() => {
				showEditModal = false;
				editingSkillId = null;
			}}
			onSaved={onEditSaved}
		/>
	{/if}
{/if}

{#snippet snippet_content(skill)}
	{@const detail = skillDetail[skill.id as string]}
	{@const content = renderedContent[skill.id as string]}
	{@const isLoading = contentLoading === (skill.id as string)}
	<div class="skill-detail">
		<div class="skill-meta">
			<dt>Agent index</dt>
			<dd>{skill.disabled ? "Hidden by operator" : "Visible"}</dd>
			<dt>Tools</dt>
			<dd class="mono">{skill.allowed_tools || "—"}</dd>
			<dt>Compatibility</dt>
			<dd>{skill.compatibility || "—"}</dd>
			<dt>Activation Count</dt>
			<dd>{skill.activation_count || 0}</dd>
			<dt>Content Hash</dt>
			<dd class="mono">{String(skill.content_hash).slice(0, 12)}</dd>
		</div>

		{#if isLoading}
			<div class="loading">Loading content…</div>
		{/if}

		{#if content}
			<div class="skill-content md-content" use:enhanceMarkdown={content}>{@html content}</div>
		{/if}

		{#if detail?.files && detail.files.length > 0}
			<div class="file-list">
				<div class="kicker">Files</div>
				<ul>
					{#each detail.files as file}
						<li>
							<code>{file.path}</code>
							<span class="size">({formatBytes(file.size)})</span>
						</li>
					{/each}
				</ul>
			</div>
		{/if}

		<div class="action-bar">
			<Btn size="sm" onclick={() => openEditModal(skill.id as string)}>Edit</Btn>
			<Btn
				size="sm"
				disabled={actionInProgress === `${skill.name}:toggle`}
				onclick={() => toggleSkill(skill.name as string, Boolean(skill.disabled))}
			>
				{skill.disabled ? "Show to agent" : "Hide from agent"}
			</Btn>
			{#if deleteControlsFor(skill, showDeleteConfirm[skill.id as string] ?? false).showDeleteBranch}
				{#if deleteControlsFor(skill, showDeleteConfirm[skill.id as string] ?? false).controls === "confirm-cancel"}
					<Btn
						size="sm"
						variant="danger"
						disabled={actionInProgress === `${skill.id}:delete`}
						onclick={() => deleteSkill(skill.id as string)}
					>
						Confirm Delete
					</Btn>
					<Btn
						size="sm"
						onclick={() => {
							showDeleteConfirm = { ...showDeleteConfirm, [skill.id as string]: false };
						}}
					>
						Cancel
					</Btn>
				{:else}
					<Btn
						size="sm"
						variant="danger"
						onclick={() => {
							showDeleteConfirm = { ...showDeleteConfirm, [skill.id as string]: true };
						}}
					>
						Delete
					</Btn>
				{/if}
			{/if}
		</div>
	</div>
{/snippet}

<style>
	.state {
		padding: 40px 16px;
		text-align: center;
		color: var(--text-dim);
	}

	.skill-detail {
		padding: 12px 16px;
	}

	.skill-meta {
		display: grid;
		grid-template-columns: auto 1fr;
		gap: 4px 12px;
		margin-bottom: 12px;
	}

	.skill-meta dt {
		color: var(--text-dim);
		font-size: 0.85em;
		font-weight: 500;
	}

	.skill-meta dd {
		margin: 0;
		font-family: var(--font-body);
		font-variant-numeric: tabular-nums;
		font-size: 0.85em;
	}

	.loading {
		padding: 12px;
		color: var(--text-dim);
		font-style: italic;
		text-align: center;
	}

	.skill-content {
		margin-top: 12px;
		padding: 12px;
		background: var(--paper-2);
		border-radius: 4px;
	}

	.file-list {
		margin-top: 12px;
	}

	.file-list .kicker {
		font-size: 11px;
		font-weight: 600;
		letter-spacing: 0.16em;
		text-transform: uppercase;
		color: var(--text-dim);
		margin-bottom: 6px;
	}

	.file-list ul {
		list-style: none;
		padding: 0;
		margin: 0;
	}

	.file-list li {
		font-family: var(--font-mono);
		font-size: 0.85em;
		color: var(--text-dim);
		margin-bottom: 4px;
		padding-left: 8px;
	}

	.file-list code {
		background: var(--paper-2);
		padding: 2px 4px;
		border-radius: 2px;
		font-size: 0.9em;
	}

	.mcp-section {
		margin-top: 32px;
	}

	.server-filters {
		display: inline-flex;
		flex-wrap: wrap;
		gap: 6px;
		align-items: center;
	}

	.filter-chip {
		padding: 3px 9px;
		font-family: var(--font-mono);
		font-size: 11px;
		color: var(--ink-2);
		background: transparent;
		border: 1px solid var(--rule-soft);
		cursor: pointer;
		transition:
			background 0.12s ease,
			border-color 0.12s ease,
			color 0.12s ease;
	}

	.filter-chip:hover {
		border-color: var(--ink);
		color: var(--ink);
	}

	.filter-chip.active {
		background: var(--ink);
		border-color: var(--ink);
		color: var(--paper);
	}

	.mcp-table {
		width: 100%;
	}

	.mcp-header {
		display: grid;
		grid-template-columns: minmax(220px, 280px) 104px minmax(0, 1fr) 136px;
		gap: 0 16px;
		padding: 10px 12px;
		border-bottom: 1px solid var(--bg-surface);
		font-size: var(--text-xs);
		font-weight: 600;
		letter-spacing: 0.06em;
		text-transform: uppercase;
		color: var(--text-muted);
	}

	.mcp-header .col-action {
		text-align: right;
	}

	.mcp-skills {
		list-style: none;
		padding: 0;
		margin: 0;
	}

	.mcp-skills li {
		display: grid;
		grid-template-columns: minmax(220px, 280px) 104px minmax(0, 1fr) 136px;
		gap: 0 16px;
		align-items: center;
		padding: 11px 12px;
		border-bottom: 1px solid var(--rule-soft);
		transition: background 0.15s ease;
	}

	.mcp-skills li:hover {
		background: rgba(42, 48, 68, 0.06);
	}

	.mcp-skills li.disabled {
		opacity: 0.62;
	}

	.mcp-skill-key {
		min-width: 0;
	}

	.mcp-skill-key code {
		font-family: var(--font-mono);
		font-size: 12.5px;
		line-height: 1.35;
		color: var(--ink);
		overflow-wrap: anywhere;
	}

	.mcp-server-prefix {
		color: var(--ink-3);
	}

	.mcp-skill-badges {
		display: flex;
		flex-wrap: wrap;
		gap: 4px;
		align-items: center;
	}

	.mode-badge {
		display: inline-block;
		padding: 2px 6px;
		font-family: var(--font-mono);
		font-size: 10px;
		font-weight: 600;
		letter-spacing: 0.08em;
		text-transform: uppercase;
		color: var(--ink-3);
		border: 1px solid var(--rule-soft);
		background: var(--paper-2);
		white-space: nowrap;
	}

	.mode-badge.activated {
		color: var(--accent);
		border-color: var(--accent);
		background: transparent;
	}

	.mcp-skill-desc {
		margin: 0;
		min-width: 0;
		font-size: var(--text-sm);
		line-height: 1.45;
		color: var(--ink-2);
		display: -webkit-box;
		-webkit-line-clamp: 2;
		line-clamp: 2;
		-webkit-box-orient: vertical;
		overflow: hidden;
	}

	.mcp-skill-action {
		display: flex;
		justify-content: flex-end;
	}

	@media (max-width: 820px) {
		.mcp-header {
			display: none;
		}
		.mcp-skills li {
			grid-template-columns: minmax(0, 1fr) auto;
			gap: 6px 12px;
		}
		.mcp-skill-badges {
			grid-column: 2;
			grid-row: 1;
			justify-content: flex-end;
		}
		.mcp-skill-desc {
			grid-column: 1 / -1;
		}
		.mcp-skill-action {
			grid-column: 1 / -1;
			justify-content: flex-start;
		}
	}

	.size {
		color: var(--text-dim);
		font-size: 0.85em;
	}

	.action-bar {
		margin-top: 12px;
		padding-top: 12px;
		border-top: 1px solid var(--rule-soft);
		display: flex;
		gap: 8px;
		align-items: center;
	}

	:global(.skill-content h1),
	:global(.skill-content h2),
	:global(.skill-content h3),
	:global(.skill-content h4),
	:global(.skill-content h5),
	:global(.skill-content h6) {
		margin-top: 12px;
		margin-bottom: 8px;
		font-weight: 600;
	}

	:global(.skill-content code) {
		background: var(--paper-2);
		padding: 2px 4px;
		border-radius: 2px;
		font-size: 0.9em;
	}

	:global(.skill-content pre) {
		background: var(--paper-2);
		padding: 8px;
		border-radius: 4px;
		overflow-x: auto;
		font-size: 0.85em;
		line-height: 1.5;
	}

	:global(.skill-content table) {
		border-collapse: collapse;
		width: 100%;
		margin: 8px 0;
		font-size: 0.9em;
	}

	:global(.skill-content th),
	:global(.skill-content td) {
		border: 1px solid var(--rule-soft);
		padding: 4px 8px;
		text-align: left;
	}

	:global(.skill-content th) {
		background: var(--paper-2);
		font-weight: 600;
	}
</style>
