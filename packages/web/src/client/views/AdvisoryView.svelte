<script lang="ts">
	import { type Advisory, type AdvisorySeverity, advisorySeverity } from "@bound/shared";
	import { onDestroy, onMount, untrack } from "svelte";
	import Btn from "../components/Btn.svelte";
	import Page from "../components/Page.svelte";
	import SectionHeader from "../components/SectionHeader.svelte";
	import StatusChip from "../components/StatusChip.svelte";
	import TicketTab from "../components/TicketTab.svelte";
	import { client } from "../lib/bound";
	import { renderMarkdown } from "../lib/markdown";
	import { enableMarkdownImages } from "../lib/remote-image";
	import { navigateTo } from "../lib/router";
	import { fetchCached, peekCache } from "../lib/swr-cache";

	const cachedAdvisories = peekCache<Advisory[]>("advisories");
	let advisories: Advisory[] = $state(cachedAdvisories ?? []);
	let loading = $state(!cachedAdvisories);
	let expandedId = $state<string | null>(null);
	let resolvedExpanded = $state(false);
	let actionInProgress = $state<string | null>(null);
	let pendingAction = $state<{ id: string; action: string } | null>(null);
	let pendingNote = $state("");
	let loadError = $state<string | null>(null);
	let actionError = $state<{ id: string; message: string } | null>(null);
	let hostNameMap = $state<Map<string, string>>(new Map());
	let sort = $state<"modified-desc" | "modified-asc" | "posted-desc">("modified-desc");

	let pollInterval: ReturnType<typeof setInterval> | null = null;

	// Card accent from the shared type -> severity mapping (#343): red for
	// advisories that need the operator, yellow for friction entries.
	const SEV_LABEL: Record<AdvisorySeverity, { accent: string; label: string }> = {
		red: { accent: "var(--err)", label: "Service Advisory" },
		yellow: { accent: "var(--warn)", label: "Friction" },
	};

	async function loadAdvisories(force = false): Promise<void> {
		try {
			advisories = await fetchCached("advisories", () => client.listAdvisories(), { force });
			loadError = null;
		} catch (error) {
			loadError = error instanceof Error ? error.message : "Failed to load advisories";
		}
		loading = false;
	}

	async function loadNetworkStatus(): Promise<void> {
		try {
			const data = await fetchCached("network", () => client.getNetwork());
			if (Array.isArray(data.hosts)) {
				const map = new Map<string, string>();
				for (const host of data.hosts) {
					const h = host as { site_id?: string; host_name?: string };
					if (h.site_id && h.host_name) map.set(h.site_id, h.host_name);
				}
				hostNameMap = map;
			}
		} catch (error) {
			console.error("Failed to load network status:", error);
		}
	}

	onMount(() => {
		loadAdvisories();
		loadNetworkStatus();
		pollInterval = setInterval(() => void loadAdvisories(true), 5000);
	});

	onDestroy(() => {
		if (pollInterval !== null) clearInterval(pollInterval);
	});

	function requestAction(id: string, action: string): void {
		pendingAction = { id, action };
		pendingNote = "";
		actionError = null;
	}

	function cancelPendingAction(): void {
		pendingAction = null;
		pendingNote = "";
	}

	async function performAction(id: string, action: string, rawNote: string): Promise<void> {
		// #192: every state change carries a note recording why/what was done.
		const note = rawNote.trim();
		if (!note || actionInProgress === id) return;
		actionInProgress = id;
		actionError = null;
		try {
			const actionMap: Record<string, (id: string, note: string) => Promise<unknown>> = {
				approve: (id, note) => client.approveAdvisory(id, note),
				dismiss: (id, note) => client.dismissAdvisory(id, note),
				defer: (id, note) => client.deferAdvisory(id, note),
				apply: (id, note) => client.applyAdvisory(id, note),
			};
			const fn = actionMap[action];
			if (fn) {
				await fn(id, note);
				cancelPendingAction();
				await loadAdvisories(true);
			}
		} catch (error) {
			actionError = {
				id,
				message: `${action} failed: ${error instanceof Error ? error.message : "unknown error"}`,
			};
		}
		actionInProgress = null;
	}

	function toggleExpand(id: string): void {
		expandedId = expandedId === id ? null : id;
	}

	function relativeTime(iso: string): string {
		const diff = Date.now() - new Date(iso).getTime();
		const mins = Math.floor(diff / 60_000);
		if (mins < 1) return "just now";
		if (mins < 60) return `${mins}m ago`;
		const hours = Math.floor(mins / 60);
		if (hours < 24) return `${hours}h ago`;
		return `${Math.floor(hours / 24)}d ago`;
	}

	function hostLabel(a: Advisory): string {
		if (!a.created_by) return "unknown";
		return hostNameMap.get(a.created_by) ?? a.created_by.slice(0, 10);
	}

	function sortFn(a: Advisory, b: Advisory): number {
		if (sort === "modified-desc") {
			return new Date(b.modified_at).getTime() - new Date(a.modified_at).getTime();
		}
		if (sort === "modified-asc") {
			return new Date(a.modified_at).getTime() - new Date(b.modified_at).getTime();
		}
		return new Date(b.proposed_at).getTime() - new Date(a.proposed_at).getTime();
	}

	const OPEN_STATUSES = ["proposed", "approved", "deferred"];

	const unresolved = $derived(
		advisories.filter((a) => OPEN_STATUSES.includes(a.status)).sort(sortFn),
	);

	const resolved = $derived(
		advisories.filter((a) => !OPEN_STATUSES.includes(a.status)).sort(sortFn),
	);

	// Markdown-rendered advisory details, keyed by `${id}::${detail-length}`.
	// Including the length (a cheap proxy for content identity) invalidates the
	// cache when a detail is edited, so a replaced advisory doesn't keep showing
	// the old HTML. Reads go through untrack() so the write-back in the .then()
	// handler doesn't retrigger the effect and create the kind of infinite
	// reactive loop that previously broke unrelated click handlers on the page.
	let renderedDetail = $state<Record<string, string>>({});

	function detailCacheKey(a: Advisory): string {
		return `${a.id}::${a.detail?.length ?? 0}`;
	}

	$effect(() => {
		for (const a of advisories) {
			if (!a.detail) continue;
			const key = detailCacheKey(a);
			const cached = untrack(() => renderedDetail[key]);
			if (cached) continue;
			renderMarkdown(a.detail)
				.then((html) => {
					renderedDetail = { ...renderedDetail, [key]: html };
				})
				.catch((err: unknown) => {
					console.error("[markdown] renderMarkdown failed:", err);
				});
		}
	});
</script>

<Page>
	{#snippet children()}
		<SectionHeader number={4} subtitle="Service Notices to Passengers" title="Advisories">
			{#snippet actions()}
				<TicketTab color="var(--accent)">
					{#snippet children()}{unresolved.length} open{/snippet}
				</TicketTab>
			{/snippet}
		</SectionHeader>

		{#if loading}
			<div class="state">
				<p>Loading advisories…</p>
			</div>
		{:else if loadError && advisories.length === 0}
			<div class="state" role="alert">
				<p class="inline-error">Failed to load advisories: {loadError}</p>
				<Btn variant="default" size="sm" onclick={() => loadAdvisories(true)}>
					{#snippet children()}Retry{/snippet}
				</Btn>
			</div>
		{:else}
			{#if loadError}
				<p class="inline-error" role="alert">Refresh failed: {loadError}</p>
			{/if}
			<div class="sort-bar">
				<h2 class="section-title">Open · {unresolved.length}</h2>
				<div class="spacer"></div>
				<label class="sort-select">
					<span>Sort</span>
					<select bind:value={sort}>
						<option value="modified-desc">Modified · newest</option>
						<option value="modified-asc">Modified · oldest</option>
						<option value="posted-desc">Posted · newest</option>
					</select>
				</label>
			</div>

			<div class="adv-list">
				{#each unresolved as adv (adv.id)}
					{@const sev = SEV_LABEL[advisorySeverity(adv.type)]}
					{@const expanded = expandedId === adv.id}
					{@const dimmed = adv.status === "dismissed" || adv.status === "applied"}
					<div class="adv-card" class:dimmed>
						<div class="sev-bar" style="background: {sev.accent}"></div>
						<button class="adv-head" onclick={() => toggleExpand(adv.id)}>
							<div class="sev-sigil" style="background: {sev.accent}">i</div>
							<div class="adv-title-block">
								<div class="kicker" style="color: {sev.accent}">{sev.label}</div>
								<h3 class="adv-title">{adv.title}</h3>
								<div class="adv-meta">
									<span>{relativeTime(adv.modified_at ?? adv.proposed_at)}</span>
									<span class="sep">·</span>
									<span>from {hostLabel(adv)}</span>
									<span class="sep">·</span>
									<StatusChip status={adv.status as never} />
									{#if adv.status === "deferred" && adv.defer_until}
										<span class="sep">·</span>
										<span class="defer-until"
											>until {new Date(adv.defer_until).toLocaleString()}</span
										>
									{/if}
								</div>
							</div>
							<span class="caret" class:open={expanded}>▼</span>
						</button>

						{#if expanded}
							<div class="adv-body">
								<div class="body-grid">
									<div>
										<div class="field-block">
											<div class="kicker">Detail</div>
											{#if renderedDetail[detailCacheKey(adv)]}
												<div
													class="field-body md-content"
													use:enableMarkdownImages={renderedDetail[detailCacheKey(adv)]}
												>
													{@html renderedDetail[detailCacheKey(adv)]}
												</div>
											{:else}
												<p class="field-body">{adv.detail}</p>
											{/if}
										</div>
										{#if adv.action}
											<div class="field-block">
												<div class="kicker accent-label">Recommended Action</div>
												<p class="field-body accent-body">{adv.action}</p>
											</div>
										{/if}
										{#if adv.impact}
											<div class="field-block">
												<div class="kicker">Impact</div>
												<p class="field-body">{adv.impact}</p>
											</div>
										{/if}
									</div>
									<div>
										{#if adv.evidence}
											<div class="kicker">Evidence</div>
											<pre class="evidence">{adv.evidence}</pre>
										{/if}
										{#if adv.thread_id}
											<div class="field-block source-thread">
												<div class="kicker">Source</div>
												<button
													class="thread-link"
													onclick={() => navigateTo(`/line/${adv.thread_id}?from=/advisories`)}
												>
													View originating thread →
												</button>
											</div>
										{/if}
									</div>
								</div>

								{#if OPEN_STATUSES.includes(adv.status)}
									{@const busy = actionInProgress === adv.id}
									{#if actionError?.id === adv.id}
										<p class="inline-error" role="alert">{actionError.message}</p>
									{/if}
									{#if pendingAction?.id === adv.id}
										{@const pending = pendingAction}
										<form
											class="action-bar note-bar"
											onsubmit={(e) => {
												e.preventDefault();
												void performAction(pending.id, pending.action, pendingNote);
											}}
										>
											<label class="note-label">
												<span class="kicker">Note for {pending.action} (required)</span>
												<input
													class="note-input"
													bind:value={pendingNote}
													disabled={busy}
													aria-label={`Note for ${pending.action}`}
												/>
											</label>
											<Btn
												variant="accent"
												size="sm"
												type="submit"
												disabled={busy || !pendingNote.trim()}
											>
												{#snippet children()}Confirm {pending.action}{/snippet}
											</Btn>
											<Btn variant="ghost" size="sm" disabled={busy} onclick={cancelPendingAction}>
												{#snippet children()}Cancel{/snippet}
											</Btn>
										</form>
									{:else}
										<div class="action-bar">
											{#if adv.status === "approved"}
												<Btn
													variant="accent"
													size="sm"
													disabled={busy}
													onclick={() => requestAction(adv.id, "apply")}
												>
													{#snippet children()}Apply{/snippet}
												</Btn>
											{:else}
												<Btn
													variant="primary"
													size="sm"
													disabled={busy}
													onclick={() => requestAction(adv.id, "approve")}
												>
													{#snippet children()}Approve{/snippet}
												</Btn>
												{#if adv.status !== "deferred"}
													<Btn
														variant="default"
														size="sm"
														disabled={busy}
														onclick={() => requestAction(adv.id, "defer")}
													>
														{#snippet children()}Defer{/snippet}
													</Btn>
												{/if}
												<Btn
													variant="ghost"
													size="sm"
													disabled={busy}
													onclick={() => requestAction(adv.id, "dismiss")}
												>
													{#snippet children()}Dismiss{/snippet}
												</Btn>
											{/if}
											<div class="spacer"></div>
											<span class="adv-id-stamp"
												>ID · <span class="mono">{adv.id.slice(0, 12)}</span></span
											>
										</div>
									{/if}
								{/if}
							</div>
						{/if}
					</div>
				{/each}

				{#if unresolved.length === 0}
					<div class="empty">No open advisories. Systems nominal.</div>
				{/if}
			</div>

			{#if resolved.length > 0}
				<div class="resolved-section">
					<button class="resolved-toggle" onclick={() => (resolvedExpanded = !resolvedExpanded)}>
						<span>Resolved · {resolved.length}</span>
						<div class="spacer"></div>
						<span class="resolved-caret">
							{resolvedExpanded ? "Hide" : "Show"} ▼
						</span>
					</button>
					{#if resolvedExpanded}
						<div class="adv-list resolved-list">
							{#each resolved as adv (adv.id)}
								{@const sev = SEV_LABEL[advisorySeverity(adv.type)]}
								{@const expanded = expandedId === adv.id}
								<div class="adv-card dimmed">
									<div class="sev-bar" style="background: {sev.accent}"></div>
									<button class="adv-head" onclick={() => toggleExpand(adv.id)}>
										<div class="sev-sigil" style="background: {sev.accent}">i</div>
										<div class="adv-title-block">
											<div class="kicker" style="color: {sev.accent}">{sev.label}</div>
											<h3 class="adv-title">{adv.title}</h3>
											<div class="adv-meta">
												<span>{relativeTime(adv.modified_at ?? adv.proposed_at)}</span>
												<span class="sep">·</span>
												<span>from {hostLabel(adv)}</span>
												<span class="sep">·</span>
												<StatusChip status={adv.status as never} />
											</div>
										</div>
										<span class="caret" class:open={expanded}>▼</span>
									</button>
									{#if expanded && (adv.detail || adv.evidence || adv.action || adv.impact)}
										<div class="adv-body">
											<div class="body-grid">
												<div>
													<div class="field-block">
														<div class="kicker">Detail</div>
														{#if renderedDetail[detailCacheKey(adv)]}
															<div
																class="field-body md-content"
																use:enableMarkdownImages={renderedDetail[detailCacheKey(adv)]}
															>
																{@html renderedDetail[detailCacheKey(adv)]}
															</div>
														{:else}
															<p class="field-body">{adv.detail}</p>
														{/if}
													</div>
													{#if adv.action}
														<div class="field-block">
															<div class="kicker">Recommended Action</div>
															<p class="field-body">{adv.action}</p>
														</div>
													{/if}
													{#if adv.impact}
														<div class="field-block">
															<div class="kicker">Impact</div>
															<p class="field-body">{adv.impact}</p>
														</div>
													{/if}
												</div>
												<div>
													{#if adv.evidence}
														<div class="kicker">Evidence</div>
														<pre class="evidence">{adv.evidence}</pre>
													{/if}
												</div>
											</div>
										</div>
									{/if}
								</div>
							{/each}
						</div>
					{/if}
				</div>
			{/if}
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

	.sort-bar {
		display: flex;
		align-items: baseline;
		gap: 16px;
		margin: 2px 0 12px 0;
		padding-bottom: 8px;
		border-bottom: 1px solid var(--rule-soft);
	}

	.section-title {
		margin: 0;
		font-family: var(--font-display);
		font-size: 16px;
		font-weight: 600;
		letter-spacing: -0.005em;
		color: var(--ink);
	}

	.spacer {
		flex: 1;
	}

	.sort-select {
		display: inline-flex;
		align-items: center;
		gap: 8px;
		font-size: 12px;
		color: var(--ink-3);
	}

	.sort-select span {
		font-weight: 500;
	}

	.sort-select select {
		padding: 4px 8px;
		background: var(--paper);
		border: 1px solid var(--rule-soft);
		color: var(--ink);
		font-family: var(--font-display);
		font-size: 12px;
		font-weight: 500;
		cursor: pointer;
		border-radius: 0;
	}

	.adv-list {
		display: flex;
		flex-direction: column;
		gap: 10px;
	}

	.adv-card {
		position: relative;
		background: var(--paper);
		border: 1px solid var(--rule-soft);
	}

	.adv-card.dimmed {
		opacity: 0.66;
	}

	.sev-bar {
		position: absolute;
		left: 0;
		top: 0;
		bottom: 0;
		width: 6px;
	}

	.adv-head {
		display: grid;
		grid-template-columns: 40px 1fr auto;
		align-items: center;
		width: 100%;
		padding: 16px 18px 16px 22px;
		background: transparent;
		border: none;
		cursor: pointer;
		text-align: left;
		gap: 14px;
		color: inherit;
		font: inherit;
	}

	.sev-sigil {
		width: 28px;
		height: 28px;
		border-radius: 50%;
		display: inline-flex;
		align-items: center;
		justify-content: center;
		color: #fff;
		font-family: var(--font-serif);
		font-style: italic;
		font-size: 17px;
		font-weight: 600;
	}

	.adv-title-block {
		min-width: 0;
		padding-right: 20px;
	}

	.kicker {
		font-size: 11px;
		font-weight: 600;
		letter-spacing: 0.16em;
		text-transform: uppercase;
		color: var(--ink-3);
		margin-bottom: 3px;
	}

	.adv-title {
		margin: 0;
		font-family: var(--font-display);
		font-size: 15.5px;
		font-weight: 600;
		letter-spacing: -0.005em;
		color: var(--ink);
	}

	.adv-meta {
		display: flex;
		align-items: center;
		gap: 10px;
		margin-top: 6px;
		font-size: 12px;
		color: var(--ink-3);
	}

	.sep {
		color: var(--ink-4);
	}

	.caret {
		font-family: var(--font-body);
		font-size: 11px;
		color: var(--ink-3);
		transition: transform 0.15s ease;
	}

	.caret.open {
		transform: rotate(180deg);
	}

	.adv-body {
		padding: 0 22px 20px 22px;
		border-top: 1px solid var(--rule-faint);
	}

	.body-grid {
		display: grid;
		grid-template-columns: 1fr 1fr;
		gap: 28px;
		padding-top: 16px;
	}

	.field-block {
		margin-bottom: 16px;
	}

	.source-thread {
		margin-top: 16px;
	}

	.thread-link {
		background: transparent;
		border: none;
		padding: 0;
		margin: 0;
		font-family: var(--font-body);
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

	.field-body {
		margin: 0;
		font-size: 13.5px;
		line-height: 1.6;
		color: var(--ink);
	}

	.accent-label {
		color: var(--accent) !important;
	}

	.accent-body {
		padding-left: 12px;
		border-left: 3px solid var(--accent);
		font-family: var(--font-serif);
		font-size: 14px;
	}

	.evidence {
		margin: 8px 0 0;
		padding: 12px;
		background: var(--paper-2);
		border: 1px solid var(--rule-soft);
		font-family: var(--font-mono);
		font-size: 11px;
		color: var(--ink-2);
		line-height: 1.55;
		white-space: pre-wrap;
		word-break: break-word;
		max-height: 180px;
		overflow-y: auto;
	}

	.action-bar {
		margin-top: 18px;
		padding-top: 14px;
		border-top: 1px dashed var(--rule-soft);
		display: flex;
		gap: 8px;
		align-items: center;
	}

	.adv-id-stamp {
		font-family: var(--font-body);
		font-size: 10px;
		color: var(--ink-4);
		letter-spacing: 0.14em;
		text-transform: uppercase;
	}

	.empty {
		padding: 32px;
		text-align: center;
		color: var(--ink-3);
		font-style: italic;
	}

	.resolved-section {
		margin-top: 32px;
	}

	.resolved-toggle {
		display: flex;
		align-items: center;
		gap: 8px;
		padding: 8px 0;
		background: transparent;
		border: none;
		cursor: pointer;
		font-family: var(--font-display);
		font-size: 16px;
		font-weight: 600;
		color: var(--ink-2);
		width: 100%;
		text-align: left;
		padding-bottom: 8px;
		border-bottom: 1px solid var(--rule-soft);
	}

	.resolved-caret {
		font-family: var(--font-body);
		font-size: 11px;
		color: var(--ink-3);
		letter-spacing: 0.14em;
		text-transform: uppercase;
	}

	.resolved-list {
		margin-top: 14px;
	}

	.inline-error {
		color: var(--err);
		font-size: 12px;
		margin: 0 0 8px;
	}

	.note-label {
		display: flex;
		flex-direction: column;
		gap: 4px;
		flex: 1;
	}

	.note-input {
		font: inherit;
		padding: 4px 8px;
		border: 1px solid var(--rule-soft);
		border-radius: 4px;
		background: var(--paper);
		color: var(--ink);
	}

	.defer-until {
		color: var(--ink-3);
	}
</style>
