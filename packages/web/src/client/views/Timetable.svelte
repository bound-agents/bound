<script lang="ts">
	import type { TaskListEntry } from "@bound/client";
	import { isUncancellableTaskType } from "@bound/shared";
	import { onDestroy, onMount } from "svelte";
	import DepartureBoard from "../components/DepartureBoard.svelte";
	import LineBadge from "../components/LineBadge.svelte";
	import LoadingState from "../components/LoadingState.svelte";
	import Page from "../components/Page.svelte";
	import SectionHeader from "../components/SectionHeader.svelte";
	import StatusChip from "../components/StatusChip.svelte";
	import TicketTab from "../components/TicketTab.svelte";
	import { client } from "../lib/bound";
	import { getLineColor } from "../lib/metro-lines";
	import { navigateTo } from "../lib/router";
	import { fetchCached, peekCache } from "../lib/swr-cache";
	import { sortTasks } from "../lib/task-sort";

	/** Mounted inside a tab shell: render a compact panel toolbar, not page chrome. */
	let { embedded = false }: { embedded?: boolean } = $props();

	const cachedTasks = peekCache<TaskListEntry[]>("tasks");
	let allTasks: TaskListEntry[] = $state(cachedTasks ?? []);
	let loading = $state(!cachedTasks);
	let activeFilters = $state<Set<string>>(new Set());
	let expandedTaskId = $state<string | null>(null);

	const sortedTasks = $derived(sortTasks(allTasks) as unknown as TaskListEntry[]);

	const filteredTasks = $derived(
		sortedTasks.filter((t) => {
			if (activeFilters.size === 0) return true;
			if (activeFilters.has(t.status)) return true;
			if (activeFilters.has("running") && t.status === "claimed") return true;
			return false;
		}),
	);

	const TYPE_TO_LINE: Record<string, number> = {
		cron: 0,
		heartbeat: 7,
		deferred: 3,
		event: 6,
	};

	function getLineIndex(type: string): number {
		return TYPE_TO_LINE[type] ?? 0;
	}

	function formatDuration(ms: number | null): string {
		if (!ms) return "—";
		if (ms < 1000) return `${Math.round(ms)}ms`;
		const secs = ms / 1000;
		if (secs < 60) return `${secs.toFixed(1)}s`;
		const mins = secs / 60;
		if (mins < 60) return `${mins.toFixed(1)}m`;
		return `${(mins / 60).toFixed(1)}h`;
	}

	function formatTime(iso: string | null): string {
		if (!iso) return "—";
		const d = new Date(iso);
		const diff = d.getTime() - Date.now();
		if (diff > 0) {
			const mins = Math.floor(diff / 60_000);
			if (mins < 1) return "< 1m";
			if (mins < 60) return `in ${mins}m`;
			const hours = Math.floor(mins / 60);
			if (hours < 24) return `in ${hours}h`;
			return d.toLocaleDateString();
		}
		const elapsed = Math.abs(diff);
		const mins = Math.floor(elapsed / 60_000);
		if (mins < 1) return "just now";
		if (mins < 60) return `${mins}m ago`;
		const hours = Math.floor(mins / 60);
		if (hours < 24) return `${hours}h ago`;
		return d.toLocaleDateString();
	}

	function toggleFilter(status: string): void {
		const next = new Set(activeFilters);
		if (next.has(status)) next.delete(status);
		else next.add(status);
		activeFilters = next;
	}

	function toggleTaskExpansion(taskId: string): void {
		expandedTaskId = expandedTaskId === taskId ? null : taskId;
	}

	let loadError = $state<string | null>(null);
	let actionError = $state<string | null>(null);
	let cancellingId = $state<string | null>(null);
	let confirmCancelId = $state<string | null>(null);

	function errorText(error: unknown, fallback: string): string {
		return error instanceof Error ? error.message : fallback;
	}

	async function loadTasks(force = false): Promise<void> {
		try {
			allTasks = await fetchCached("tasks", () => client.listTasks(), { force });
			loadError = null;
		} catch (error) {
			loadError = errorText(error, "Failed to load tasks");
		}
		loading = false;
	}

	async function cancelTask(taskId: string): Promise<void> {
		if (cancellingId) return;
		cancellingId = taskId;
		confirmCancelId = null;
		actionError = null;
		try {
			await client.cancelTask(taskId);
			await loadTasks(true);
		} catch (error) {
			actionError = `Cancel failed: ${errorText(error, "unknown error")}`;
		} finally {
			cancellingId = null;
		}
	}

	let togglingHistoryId = $state<string | null>(null);

	async function toggleNoHistory(task: TaskListEntry): Promise<void> {
		togglingHistoryId = task.id;
		try {
			await client.updateTask(task.id, { no_history: !task.no_history });
			await loadTasks(true);
		} catch (error) {
			console.error("Failed to toggle task history:", error);
		} finally {
			togglingHistoryId = null;
		}
	}

	let togglingFallbackId = $state<string | null>(null);

	// #393: allow_fallback lets a scheduled run fall back to another model when
	// its preferred one is unavailable. Stored as 0|1; the PATCH takes a boolean.
	async function toggleAllowFallback(task: TaskListEntry): Promise<void> {
		togglingFallbackId = task.id;
		try {
			await client.updateTask(task.id, { allow_fallback: !task.allow_fallback });
			await loadTasks(true);
		} catch (error) {
			console.error("Failed to toggle task model fallback:", error);
		} finally {
			togglingFallbackId = null;
		}
	}

	// Heartbeat and consolidation tasks are perpetual; the server refuses to cancel them.
	function canCancel(task: TaskListEntry): boolean {
		if (isUncancellableTaskType(task.type)) return false;
		return task.status === "pending" || task.status === "running" || task.status === "claimed";
	}

	const statusCounts = $derived.by(() => {
		const out: Record<string, number> = {
			pending: 0,
			running: 0,
			failed: 0,
			cancelled: 0,
			completed: 0,
		};
		for (const t of allTasks) {
			if (t.status === "claimed") out.running++;
			else if (out[t.status] != null) out[t.status]++;
		}
		return out;
	});

	let pollInterval: ReturnType<typeof setInterval> | null = null;

	onMount(() => {
		loadTasks();
		pollInterval = setInterval(() => void loadTasks(true), 5000);
	});

	onDestroy(() => {
		if (pollInterval !== null) clearInterval(pollInterval);
	});

	function departureBoardData(tasks: TaskListEntry[]) {
		return tasks.map((t) => ({
			id: t.id,
			type: t.type,
			displayName: t.displayName,
			status: t.status,
			schedule: t.schedule,
			hostName: t.hostName,
			next_run_at: t.next_run_at,
			last_run_at: t.last_run_at,
		}));
	}

	const statuses = ["pending", "running", "failed", "cancelled", "completed"];
</script>

<Page {embedded}>
	{#snippet children()}
		<SectionHeader compact={embedded} subtitle="Scheduled & Live Tasks" title="Timetable">
			{#snippet actions()}
				<div class="filter-area">
					{#each statuses as status}
						<button
							class="filter-chip"
							class:active={activeFilters.has(status)}
							onclick={() => toggleFilter(status)}
						>
							{status[0].toUpperCase() + status.slice(1)}
							<span class="chip-count">{loading ? "—" : statusCounts[status]}</span>
						</button>
					{/each}
				</div>
			{/snippet}
		</SectionHeader>

		{#if actionError}
			<div class="inline-error" role="alert">{actionError}</div>
		{/if}
		{#if loading}
			<LoadingState label="Loading schedule…" variant="table" rows={5} />
		{:else if loadError && allTasks.length === 0}
			<div class="state" role="alert">
				<p class="inline-error">Failed to load tasks: {loadError}</p>
				<button class="action-btn retry" onclick={() => loadTasks()}>Retry</button>
			</div>
		{:else if allTasks.length === 0}
			<div class="state">
				<p>No scheduled tasks.</p>
			</div>
		{:else}
			{#if loadError}
				<div class="inline-error" role="alert">Refresh failed: {loadError}</div>
			{/if}
			<DepartureBoard tasks={departureBoardData(filteredTasks)} />

			<div class="task-list">
				<div class="task-list-header">
					<span></span>
					<span>Status</span>
					<span>Name</span>
					<span>Type</span>
					<span>Schedule</span>
					<span>Next</span>
					<span>Last</span>
					<span class="right">Duration</span>
					<span>Host</span>
					<span class="right">Action</span>
				</div>

				{#each filteredTasks as task (task.id)}
					{@const expanded = expandedTaskId === task.id}
					{@const lineIdx = getLineIndex(task.type)}
					<div
						class="task-row"
						class:expanded
						class:dim={task.status === "completed" || task.status === "cancelled"}
						role="button"
						tabindex="0"
						onclick={() => toggleTaskExpansion(task.id)}
						onkeydown={(e) => {
							if (e.key === "Enter" || e.key === " ") {
								e.preventDefault();
								toggleTaskExpansion(task.id);
							}
						}}
					>
						<div class="line-accent" style="background: {getLineColor(lineIdx)}"></div>
						<span class="chevron" class:open={expanded}>›</span>
						<span>
							<StatusChip status={task.status === "claimed" ? "running" : (task.status as never)} />
						</span>
						<span class="task-name">{task.displayName}</span>
						<span class="task-type">
							<LineBadge lineIndex={lineIdx} size="compact" label={task.type[0]?.toUpperCase()} />
							<span class="type-label">{task.type}</span>
						</span>
						<span class="schedule">{task.schedule ?? "—"}</span>
						<span class="tnum">{formatTime(task.next_run_at)}</span>
						<span class="tnum dim-value">{formatTime(task.last_run_at)}</span>
						<span class="tnum dim-value right">{formatDuration(task.lastDurationMs)}</span>
						<span class="dim-value">{task.hostName ?? "—"}</span>
						<span class="right">
							{#if canCancel(task)}
								{#if confirmCancelId === task.id}
									<button
										class="action-btn cancel confirm"
										disabled={cancellingId !== null}
										onclick={(e) => {
											e.stopPropagation();
											cancelTask(task.id);
										}}
									>
										Confirm
									</button>
									<button
										class="action-btn keep"
										onclick={(e) => {
											e.stopPropagation();
											confirmCancelId = null;
										}}
									>
										Keep
									</button>
								{:else}
									<button
										class="action-btn cancel"
										disabled={cancellingId === task.id}
										onclick={(e) => {
											e.stopPropagation();
											confirmCancelId = task.id;
										}}
									>
										{cancellingId === task.id ? "Cancelling…" : "Cancel"}
									</button>
								{/if}
							{:else if task.status === "failed" && task.error}
								<span class="err-badge" title={task.error}>ERR</span>
							{/if}
						</span>
					</div>

					{#if expanded}
						<div class="task-expanded" style="border-left-color: {getLineColor(lineIdx)}">
							<div class="expand-grid">
								<div class="detail-block">
									<div class="detail-row">
										<span class="detail-kicker kicker">Task ID</span>
										<span class="detail-value mono">{task.id}</span>
									</div>
									<div class="detail-row">
										<span class="detail-kicker kicker">Runs</span>
										<span class="detail-value">
											{task.run_count}{task.consecutive_failures > 0
												? ` (${task.consecutive_failures} failures)`
												: ""}
										</span>
									</div>
									<div class="detail-row">
										<span class="detail-kicker kicker">History</span>
										<button
											class="history-toggle"
											class:off={task.no_history}
											disabled={togglingHistoryId === task.id}
											onclick={(e) => {
												e.stopPropagation();
												toggleNoHistory(task);
											}}
											title={task.no_history
												? "Conversation history disabled — click to enable"
												: "Conversation history enabled — click to disable"}
										>
											{togglingHistoryId === task.id
												? "…"
												: task.no_history
													? "disabled"
													: "enabled"}
										</button>
									</div>
									<div class="detail-row">
										<span class="detail-kicker kicker">Fallback</span>
										<button
											class="history-toggle fallback-toggle"
											class:off={!task.allow_fallback}
											disabled={togglingFallbackId === task.id}
											onclick={(e) => {
												e.stopPropagation();
												toggleAllowFallback(task);
											}}
											title={task.allow_fallback
												? "Model fallback allowed — click to require the preferred model"
												: "Model fallback disabled — click to allow fallback models"}
										>
											{togglingFallbackId === task.id
												? "…"
												: task.allow_fallback
													? "allowed"
													: "disabled"}
										</button>
									</div>
									<div class="detail-row">
										<span class="detail-kicker kicker">Schedule</span>
										<span class="detail-value">{task.schedule ?? "—"}</span>
									</div>
									<div class="detail-row">
										<span class="detail-kicker kicker">Host</span>
										<span class="detail-value">{task.hostName ?? "—"}</span>
									</div>
									{#if task.thread_id}
										{@const threadId = task.thread_id}
										<div class="detail-row">
											<span class="detail-kicker kicker">Thread</span>
											<button
												class="thread-link mono"
												onclick={() => navigateTo(`/line/${threadId}?from=/timetable`)}
											>
												{threadId.slice(0, 10)}
												<span>→</span>
											</button>
										</div>
									{/if}
								</div>
								<div>
									{#if task.error}
										<div class="kicker err-label">Last Error</div>
										<pre class="err-box">{task.error}</pre>
									{/if}
								</div>
							</div>
						</div>
					{/if}
				{/each}
			</div>

			<div class="footer tnum">
				<span>{filteredTasks.length} of {allTasks.length} tasks</span>
				<span>Refresh · 5s</span>
			</div>
		{/if}
	{/snippet}
</Page>

<style>
	.filter-area {
		display: flex;
		gap: 6px;
		flex-wrap: wrap;
	}

	.filter-chip {
		padding: 6px 12px;
		background: transparent;
		color: var(--ink-2);
		border: 1px solid var(--rule-soft);
		cursor: pointer;
		font-family: var(--font-body);
		font-size: 11px;
		font-weight: 500;
		letter-spacing: 0.14em;
		text-transform: uppercase;
		display: inline-flex;
		align-items: center;
		gap: 6px;
	}

	.filter-chip.active {
		background: var(--ink);
		color: var(--paper);
		border-color: var(--ink);
	}

	.chip-count {
		font-size: 10px;
		padding: 1px 5px;
		background: var(--paper-3);
		color: var(--ink-3);
	}

	.filter-chip.active .chip-count {
		background: var(--accent);
		color: #fff;
	}

	.state {
		padding: 40px;
		text-align: center;
		color: var(--ink-3);
		font-style: italic;
	}

	.task-list {
		border: 1px solid var(--rule-soft);
		background: var(--paper);
		overflow-x: auto;
		-webkit-overflow-scrolling: touch;
	}

	.task-list-header,
	.task-row {
		min-width: 880px;
	}

	.task-list-header {
		display: grid;
		grid-template-columns: 18px 96px 1fr 96px 140px 90px 90px 70px 90px 70px;
		gap: 14px;
		padding: 12px 18px;
		background: var(--paper-3);
		border-bottom: 1px solid var(--ink);
		font-family: var(--font-body);
		font-size: 10px;
		font-weight: 600;
		letter-spacing: 0.16em;
		text-transform: uppercase;
		color: var(--ink-2);
	}

	.right {
		text-align: right;
	}

	.task-row {
		position: relative;
		display: grid;
		grid-template-columns: 18px 96px 1fr 96px 140px 90px 90px 70px 90px 70px;
		gap: 14px;
		padding: 13px 18px;
		border-bottom: 1px solid var(--rule-faint);
		cursor: pointer;
		align-items: center;
		transition: background 0.12s ease;
	}

	.task-row:hover:not(.expanded) {
		background: rgba(26, 24, 20, 0.035);
	}

	.task-row.expanded {
		background: var(--paper-3);
	}

	.line-accent {
		position: absolute;
		left: 0;
		top: 0;
		bottom: 0;
		width: 3px;
	}

	.task-row.dim .line-accent {
		opacity: 0.35;
	}

	.chevron {
		font-family: var(--font-body);
		color: var(--ink-3);
		transition: transform 0.15s ease;
	}

	.chevron.open {
		transform: rotate(90deg);
	}

	.task-name {
		font-family: var(--font-body);
		font-size: 12.5px;
		color: var(--ink);
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.task-type {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		font-size: 12px;
		color: var(--ink-2);
	}

	.type-label {
		color: var(--ink-2);
	}

	.schedule {
		font-family: var(--font-body);
		font-size: 11.5px;
		color: var(--ink-2);
	}

	.mono {
		font-family: var(--font-mono);
		font-variant-numeric: tabular-nums;
		font-size: 11.5px;
	}

	.dim-value {
		color: var(--ink-3);
	}

	.action-btn {
		padding: 3px 8px;
		background: transparent;
		border: 1px solid var(--err);
		color: var(--err);
		border-radius: 0;
		cursor: pointer;
		font-family: var(--font-body);
		font-size: 10px;
		font-weight: 600;
		letter-spacing: 0.14em;
		text-transform: uppercase;
	}

	.action-btn.cancel:hover {
		background: rgba(178, 34, 34, 0.08);
	}

	.err-badge {
		font-family: var(--font-body);
		font-size: 10px;
		color: var(--err);
		background: rgba(178, 34, 34, 0.08);
		padding: 2px 5px;
		font-weight: 600;
		letter-spacing: 0.12em;
	}

	.task-expanded {
		padding: 16px 40px 18px 36px;
		background: var(--paper-2);
		border-bottom: 1px solid var(--rule-faint);
		border-left: 3px solid var(--ink);
	}

	.expand-grid {
		display: grid;
		grid-template-columns: 1fr 1fr;
		gap: 22px;
	}

	.detail-block {
		display: flex;
		flex-direction: column;
		gap: 8px;
	}

	.kicker {
		font-size: 11px;
		font-weight: 600;
		letter-spacing: 0.16em;
		text-transform: uppercase;
		color: var(--ink-3);
		margin-bottom: 6px;
	}

	.err-label {
		color: var(--err);
	}

	.err-box {
		margin: 0;
		padding: 12px;
		background: var(--paper);
		border: 1px solid var(--err);
		border-left: 3px solid var(--err);
		font-family: var(--font-mono);
		font-size: 11.5px;
		color: var(--err);
		white-space: pre-wrap;
		word-break: break-word;
	}

	.inline-error {
		color: var(--err);
		font-size: 12px;
		margin: 0 0 8px;
	}

	.detail-row {
		display: flex;
		align-items: baseline;
		gap: 12px;
	}

	.detail-kicker {
		min-width: 80px;
	}

	.detail-value {
		font-family: var(--font-body);
		font-variant-numeric: tabular-nums;
		font-size: 12px;
		color: var(--ink);
	}

	.thread-link {
		background: transparent;
		border: none;
		padding: 0;
		margin: 0;
		font-family: var(--font-mono);
		font-size: 12px;
		color: var(--accent);
		cursor: pointer;
		text-decoration: underline;
		text-underline-offset: 2px;
		display: inline-flex;
		align-items: center;
		gap: 6px;
	}

	.thread-link:hover {
		color: var(--ink);
	}

	.history-toggle {
		background: transparent;
		border: 1px solid var(--accent);
		border-radius: 3px;
		padding: 1px 8px;
		font-family: var(--font-body);
		font-size: 11px;
		color: var(--accent);
		cursor: pointer;
		letter-spacing: 0.04em;
	}

	.history-toggle:hover:not(:disabled) {
		background: var(--accent);
		color: var(--bg-primary);
	}

	.history-toggle.off {
		border-color: var(--ink-4);
		color: var(--ink-4);
	}

	.history-toggle.off:hover:not(:disabled) {
		background: var(--ink-4);
		color: var(--bg-primary);
	}

	.history-toggle:disabled {
		opacity: 0.5;
		cursor: default;
	}

	.footer {
		display: flex;
		justify-content: space-between;
		padding: 14px 4px 0;
		font-family: var(--font-body);
		font-size: 10.5px;
		color: var(--ink-4);
		letter-spacing: 0.14em;
		text-transform: uppercase;
	}
</style>
