<script lang="ts">
	import type { ThreadListEntry } from "@bound/client";
	import { Search } from "lucide-svelte";
	import { onDestroy, onMount } from "svelte";
	import Btn from "../components/Btn.svelte";
	import MemoryGraph from "../components/MemoryGraph.svelte";
	import TextInput from "../components/TextInput.svelte";
	import ThreadList from "../components/ThreadList.svelte";
	import { client, connectWebSocket, subscribeToThread } from "../lib/bound";
	import { navigateTo } from "../lib/router";
	import { fetchCached, peekCache } from "../lib/swr-cache";
	import { applyThreadTitleUpdate, type ThreadTitleUpdate } from "../lib/thread-title";

	interface ThreadStatus {
		active: boolean;
	}

	// PAGE_SIZE is large enough to cover most viewports without immediately
	// triggering a "load more" on mount, small enough to keep the SQL bounded.
	// Server caps at 200 - see packages/web/src/server/routes/threads.ts.
	const PAGE_SIZE = 50;

	// Source of truth is the id-entry map; the directory list is derived from it.
	// Holding the map lets us merge poll results without throwing away threads
	// loaded by paginated "load more" calls. Hydrate synchronously from the SWR
	// cache so navigating back to the System Map paints immediately.
	type ThreadsPage1 = { threads: ThreadListEntry[]; total: number };
	const cachedPage1 = peekCache<ThreadsPage1>("threads:page1");
	let threadsById: Map<string, ThreadListEntry> = $state(
		new Map((cachedPage1?.threads ?? []).map((t) => [t.id, t])),
	);
	// Server-reported total of threads matching the directory filter, independent
	// of how many pages are currently loaded. Drives the "Active Lines · N" count
	// so it reflects the full set rather than the loaded window (#94).
	let totalThreadCount = $state(cachedPage1?.total ?? 0);
	let hasMoreThreads = $state((cachedPage1?.threads.length ?? 0) >= PAGE_SIZE);
	let isLoadingMore = $state(false);
	let threadStatuses: Map<string, ThreadStatus> = $state(
		new Map((cachedPage1?.threads ?? []).map((t) => [t.id, { active: t.active }])),
	);
	let hoveredThreadId: string | null = $state(null);
	let searchQuery = $state("");
	let creating = $state(false);
	let createError = $state<string | null>(null);
	let destroyed = false;
	let subscribedIds = new Set<string>();
	// Serialized page-1 response from the previous poll; an identical response
	// skips rebuilding the thread maps (and every view derived from them).
	let lastPage1Signature: string | null = null;

	const threads = $derived.by(() => {
		const arr = [...threadsById.values()];
		arr.sort((a, b) => {
			if (a.last_message_at !== b.last_message_at) {
				return b.last_message_at.localeCompare(a.last_message_at);
			}
			return b.id.localeCompare(a.id);
		});
		return arr;
	});

	const filteredThreads = $derived(
		searchQuery.trim()
			? threads.filter((t) => {
					const q = searchQuery.toLowerCase();
					return (
						(t.title?.toLowerCase().includes(q) ?? false) ||
						(t.summary?.toLowerCase().includes(q) ?? false)
					);
				})
			: threads,
	);

	const hoveredThread = $derived(hoveredThreadId ? threadsById.get(hoveredThreadId) : null);

	// Merge a freshly-fetched batch into the local map and seed status/subscriptions.
	// `prunePage1Window` is true only for the polling fetch; it removes any cached
	// thread that *should* have appeared in this page-1 result but didn't,
	// catching deletions of threads currently in the newest-N window.
	// `last_message_at` is monotonic (only bumps forward when a new message
	// arrives), so a thread cannot fall off page 1 by being bumped - only by
	// deletion.
	function mergeBatch(batch: ThreadListEntry[], opts: { prunePage1Window?: boolean } = {}): void {
		const map = new Map(threadsById);
		const status = new Map(threadStatuses);

		if (opts.prunePage1Window) {
			const liveIds = new Set(batch.map((t) => t.id));
			if (batch.length === PAGE_SIZE) {
				const cursor = batch[batch.length - 1].last_message_at;
				for (const [id, t] of map) {
					if (t.last_message_at >= cursor && !liveIds.has(id)) {
						map.delete(id);
						status.delete(id);
					}
				}
			} else {
				// Fewer than PAGE_SIZE - that's the entire visible set.
				for (const id of [...map.keys()]) {
					if (!liveIds.has(id)) {
						map.delete(id);
						status.delete(id);
					}
				}
			}
		}

		for (const t of batch) {
			map.set(t.id, t);
			// For poll refreshes (prunePage1Window), always use the REST API's active
			// flag -- it derives from the synced tasks.status='running' and is correct
			// for remote-host tasks that don't emit cross-host WS status events (#42).
			// For load-more pages, only seed status for new entries not yet tracked.
			if (opts.prunePage1Window || !status.has(t.id)) {
				status.set(t.id, { active: t.active });
			}
			if (!subscribedIds.has(t.id)) {
				subscribeToThread(t.id);
				subscribedIds.add(t.id);
			}
		}

		threadsById = map;
		threadStatuses = status;
	}

	// When a poll returns exactly the previous page 1, the thread map is already
	// current. Only the REST `active` flags still need reapplying, because WS
	// status events may have moved them since (#42); touch the status map only
	// when one actually differs.
	function reapplyPage1Statuses(batch: ThreadListEntry[]): void {
		if (batch.every((t) => threadStatuses.get(t.id)?.active === t.active)) return;
		const status = new Map(threadStatuses);
		for (const t of batch) status.set(t.id, { active: t.active });
		threadStatuses = status;
	}

	// Refresh the visible head of the thread list. Polled every 15s plus run on
	// mount; status updates between polls flow over the WS `thread:status`
	// channel. Older paginated pages remain in the map - they don't get
	// re-fetched per-poll, but their per-thread status updates flow over WS.
	async function loadThreads(force = false): Promise<void> {
		try {
			const { threads: next, total } = await fetchCached(
				"threads:page1",
				() => client.listThreadsPage({ limit: PAGE_SIZE }),
				{ force },
			);
			if (destroyed) return;
			totalThreadCount = total;
			const signature = JSON.stringify(next);
			if (signature === lastPage1Signature) {
				reapplyPage1Statuses(next);
				return;
			}
			lastPage1Signature = signature;
			mergeBatch(next, { prunePage1Window: true });
			// We only know "no more" definitively when the page came back short;
			// a full page tells us nothing about further pages without paginating.
			if (next.length < PAGE_SIZE) {
				hasMoreThreads = false;
			} else if (threadsById.size === next.length) {
				// First-ever load returned a full page - assume there might be more.
				hasMoreThreads = true;
			}
		} catch (error) {
			console.error("Failed to load threads:", error);
		}
	}

	async function loadMoreThreads(): Promise<void> {
		if (!hasMoreThreads || isLoadingMore) return;
		const list = threads;
		if (list.length === 0) return;
		const last = list[list.length - 1];
		isLoadingMore = true;
		try {
			const { threads: next, total } = await client.listThreadsPage({
				limit: PAGE_SIZE,
				before: { last_message_at: last.last_message_at, id: last.id },
			});
			totalThreadCount = total;
			mergeBatch(next);
			hasMoreThreads = next.length === PAGE_SIZE;
		} catch (error) {
			console.error("Failed to load more threads:", error);
		} finally {
			isLoadingMore = false;
		}
	}

	function handleThreadStatus(data: unknown): void {
		const s = data as {
			thread_id?: string;
			active?: boolean;
		};
		if (!s.thread_id) return;
		const next = new Map(threadStatuses);
		next.set(s.thread_id, { active: s.active ?? false });
		threadStatuses = next;
	}

	// #540: a title generated, renamed, or synced elsewhere updates the directory live.
	function handleThreadUpdated(data: unknown): void {
		const update = data as ThreadTitleUpdate;
		const current = update ? threadsById.get(update.thread_id) : undefined;
		const patched = applyThreadTitleUpdate(current, update);
		if (!patched || patched === current) return;
		const next = new Map(threadsById);
		next.set(patched.id, patched);
		threadsById = next;
		// The local map now differs from the cached page-1 response.
		lastPage1Signature = null;
	}

	async function newThread(): Promise<void> {
		creating = true;
		createError = null;
		try {
			const thread = await client.createThread();
			navigateTo(`/line/${thread.id}`);
		} catch (error) {
			createError = error instanceof Error ? error.message : "Failed to create line";
			creating = false;
		}
	}

	async function renameThread(id: string, title: string): Promise<void> {
		const updated = await client.renameThread(id, title);
		const next = new Map(threadsById);
		const current = next.get(id);
		if (current) next.set(id, { ...current, title: updated.title });
		threadsById = next;
		// The local map now differs from the cached page-1 response.
		lastPage1Signature = null;
	}

	function goToThread(id: string): void {
		navigateTo(`/line/${id}`);
	}

	let pollInterval: ReturnType<typeof setInterval> | null = null;

	onMount(async () => {
		connectWebSocket();
		client.on("thread:status", handleThreadStatus);
		client.on("thread:updated", handleThreadUpdated);
		// Ensure WS subscriptions are active for any threads hydrated from cache.
		for (const id of threadsById.keys()) {
			if (!subscribedIds.has(id)) {
				subscribeToThread(id);
				subscribedIds.add(id);
			}
		}
		await loadThreads();
		if (destroyed) return;
		// Re-fetch the head of the list less aggressively; status updates come via WS.
		pollInterval = setInterval(() => void loadThreads(true), 15000);
	});

	onDestroy(() => {
		destroyed = true;
		if (pollInterval !== null) clearInterval(pollInterval);
		client.off("thread:status", handleThreadStatus);
		client.off("thread:updated", handleThreadUpdated);
		// Release per-thread WS subscriptions so returning to the map does not
		// accumulate them; the shared socket itself stays open.
		for (const id of subscribedIds) client.unsubscribe(id);
		subscribedIds = new Set();
	});
</script>

<div class="system-map">
	<!-- Left â thread directory -->
	<div class="thread-panel">
		<div class="panel-header">
			<div class="header-top">
				<div>
					<div class="kicker">Active Lines · {totalThreadCount}</div>
					<h2 class="panel-title">Directory</h2>
				</div>
				<Btn
					variant="accent"
					size="sm"
					onclick={newThread}
					disabled={creating}
					title="Start a new thread"
				>
					{#snippet children()}
						+ New Line
					{/snippet}
				</Btn>
			</div>
			<TextInput
				value={searchQuery}
				onchange={(v) => (searchQuery = v)}
				placeholder="Search threads"
				fullWidth={true}
			>
				{#snippet icon()}
					<Search size={12} />
				{/snippet}
			</TextInput>
			{#if createError}
				<p class="create-error" role="alert">New line failed: {createError}</p>
			{/if}
		</div>

		<div class="thread-scroll">
			<ThreadList
				threads={filteredThreads}
				{threadStatuses}
				selectedThreadId={hoveredThreadId}
				onSelectThread={(id) => goToThread(id)}
				onNavigateThread={goToThread}
				onHoverThread={(id) => (hoveredThreadId = id)}
				onRenameThread={renameThread}
				onLoadMore={loadMoreThreads}
				hasMore={hasMoreThreads && !searchQuery.trim()}
				{isLoadingMore}
			/>
		</div>
	</div>

	<!-- Right â memory graph -->
	<div class="map-panel">
		<MemoryGraph
			selectedThreadId={hoveredThreadId}
			hoveredThreadTitle={hoveredThread?.title ?? null}
			hoveredThreadColor={hoveredThread?.color ?? null}
			threads={filteredThreads}
			onNavigate={navigateTo}
		/>
	</div>
</div>

<style>
	.system-map {
		display: grid;
		grid-template-columns: 420px 1fr;
		flex: 1;
		min-height: 0;
		border-top: 1px solid var(--rule-soft);
	}

	.thread-panel {
		display: flex;
		flex-direction: column;
		background: var(--paper-2);
		border-right: 1px solid var(--rule-soft);
		overflow: hidden;
		min-height: 0;
	}

	.panel-header {
		padding: 20px 20px 14px;
		border-bottom: 1px solid var(--ink);
	}

	.header-top {
		display: flex;
		align-items: baseline;
		justify-content: space-between;
		margin-bottom: 10px;
		gap: 16px;
	}

	.kicker {
		font-size: 11px;
		font-weight: 600;
		letter-spacing: 0.16em;
		text-transform: uppercase;
		color: var(--ink-3);
	}

	.panel-title {
		margin: 2px 0 0;
		font-family: var(--font-header);
		font-size: 26px;
		font-weight: 700;
		letter-spacing: -0.02em;
		color: var(--ink);
	}

	.thread-scroll {
		display: flex;
		flex-direction: column;
		flex: 1;
		min-height: 0;
		/* No overflow here - ThreadList owns its own scrolling so its
		   internal virtualization can hook the scroll container directly. */
	}

	.map-panel {
		display: flex;
		flex-direction: column;
		min-height: 0;
		overflow: hidden;
	}

	@media (max-width: 960px) {
		.system-map {
			grid-template-columns: 1fr;
		}
		.thread-panel {
			border-right: none;
			border-bottom: 1px solid var(--rule-soft);
			max-height: 50vh;
		}
	}

	@media (max-width: 640px) {
		.panel-header {
			padding: 14px 14px 10px;
		}
		.panel-title {
			font-size: 21px;
		}
		.thread-panel {
			max-height: 45vh;
		}
	}

	.create-error {
		margin: 8px 0 0;
		font-size: 12px;
		color: var(--err);
	}
</style>
