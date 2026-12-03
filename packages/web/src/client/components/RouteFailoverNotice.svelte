<script lang="ts">
	import { X } from "lucide-svelte";
	import { dismissNotice, isNoticeDismissed } from "../lib/notice-dismissal";

	// Route-failover notice (2026-11-21-model-routing.md §9.2). A route that fails
	// repeatedly on one thread surfaces a thread-level notice naming the failing
	// route, the run of failures, and the route now serving. A one-off failover
	// (#391) renders the compact form — "<route> failed; using <route>" — so the
	// first failover is visible without waiting for a run of failures. With a
	// thread + notice id the notice is dismissible per thread for that notice.

	const {
		failedRoute,
		failedCount,
		windowSize,
		servingRoute,
		compact = false,
		threadId = null,
		noticeId = null,
	} = $props<{
		/** `host / provider` label of the failing route. */
		failedRoute: string;
		/** How many of the last `windowSize` turns failed on it. */
		failedCount: number;
		windowSize: number;
		/** `host / provider` label of the route now serving the thread. */
		servingRoute: string;
		/** One-off failover below the repeated-failure threshold. */
		compact?: boolean;
		/** Thread the notice belongs to; with `noticeId`, enables dismissal. */
		threadId?: string | null;
		/** Stable id of the condition this notice reports. */
		noticeId?: string | null;
	}>();

	const dismissible = $derived(threadId !== null && noticeId !== null);
	let dismissedLocally = $state(false);
	const dismissed = $derived(
		dismissedLocally ||
			(threadId !== null && noticeId !== null && isNoticeDismissed(threadId, noticeId)),
	);

	function dismiss(): void {
		if (threadId !== null && noticeId !== null) dismissNotice(threadId, noticeId);
		dismissedLocally = true;
	}
</script>

{#if !dismissed}
	<div class="failover-notice" class:compact role="status">
		<span class="dot" aria-hidden="true"></span>
		<span class="text">
			{#if compact}
				{failedRoute} failed; using {servingRoute}
			{:else}
				{failedRoute} failed {failedCount} of the last {windowSize} turns; using {servingRoute}
			{/if}
		</span>
		{#if dismissible}
			<button
				type="button"
				class="dismiss"
				aria-label="Dismiss notice"
				title="Dismiss"
				onclick={dismiss}
			>
				<X size={12} />
			</button>
		{/if}
	</div>
{/if}

<style>
	.failover-notice {
		display: flex;
		align-items: center;
		gap: 8px;
		padding: 6px 10px;
		font-size: var(--text-xs);
		font-family: var(--font-mono);
		color: var(--ink-2);
		background: var(--paper-2);
		border-left: 3px solid var(--warn);
		border-radius: var(--r-sm);
	}
	.compact {
		padding: 3px 10px;
		color: var(--ink-3);
	}
	.dot {
		width: 7px;
		height: 7px;
		border-radius: 50%;
		background: var(--warn);
		flex: none;
	}
	.dismiss {
		margin-left: auto;
		display: inline-flex;
		align-items: center;
		padding: 2px;
		border: none;
		background: none;
		color: var(--ink-3);
		cursor: pointer;
		border-radius: var(--r-sm);
	}
	.dismiss:hover {
		color: var(--ink);
	}
</style>
