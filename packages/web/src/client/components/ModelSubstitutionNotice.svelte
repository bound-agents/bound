<script lang="ts">
	import { X } from "lucide-svelte";
	import { dismissNotice, isNoticeDismissed } from "../lib/notice-dismissal";
	import Btn from "./Btn.svelte";

	// Model-substitution notice (2026-11-21-model-routing.md §9.2). When a refusal
	// substitutes another model, an inline notice names the refusal category (when
	// available), the substitute, and offers a one-click "Try <original> again" to
	// retry the original model on the next turn. A non-substitutable refusal
	// carries no substitute and no retry action — only the category and
	// explanation. Models render by display name, never raw backend id (#391).
	// With a thread + notice id the notice is dismissible, and the dismissal
	// persists per thread for that notice only.

	const {
		original,
		substitute = null,
		category = null,
		explanation = null,
		onRetry = undefined,
		modelDisplay = (id: string | null) => id ?? "\u2014",
		threadId = null,
		noticeId = null,
	} = $props<{
		/** The originally-requested logical model. */
		original: string;
		/** The substitute model that answered, or null for a non-substitutable refusal. */
		substitute?: string | null;
		/** Provider refusal category when known. */
		category?: string | null;
		/** Prompt-level explanation for a non-substitutable refusal. */
		explanation?: string | null;
		/** Retries the original model; absent disables the retry action. */
		onRetry?: () => void;
		/** Model id → user-facing display name. */
		modelDisplay?: (modelId: string | null) => string;
		/** Thread the notice belongs to; with `noticeId`, enables dismissal. */
		threadId?: string | null;
		/** Stable id of the condition this notice reports (the turn id). */
		noticeId?: string | null;
	}>();

	const substituted = $derived(substitute !== null);
	const originalLabel = $derived(modelDisplay(original));
	const substituteLabel = $derived(modelDisplay(substitute));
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
	<div class="subst-notice" role="status">
		<div class="body">
			{#if substituted}
				<span class="text">
					{#if category}<span class="cat">{category}</span> refusal on {originalLabel};{:else}{originalLabel}
						declined;{/if}
					answered with <span class="sub">{substituteLabel}</span>
				</span>
				{#if onRetry}
					<Btn size="sm" variant="ghost" onclick={onRetry}>Try {originalLabel} again</Btn>
				{/if}
			{:else}
				<span class="text">
					{#if category}<span class="cat">{category}</span> refusal on {originalLabel}{:else}{originalLabel}
						declined this request{/if}
				</span>
				{#if explanation}
					<p class="explanation">{explanation}</p>
				{/if}
			{/if}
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
	</div>
{/if}

<style>
	.subst-notice {
		padding: 6px 10px;
		font-size: var(--text-xs);
		font-family: var(--font-body);
		color: var(--ink-2);
		background: var(--paper-2);
		border-left: 3px solid var(--accent);
		border-radius: var(--r-sm);
	}
	.body {
		display: flex;
		align-items: center;
		gap: 10px;
		flex-wrap: wrap;
	}
	.cat {
		color: var(--accent);
		font-weight: 500;
	}
	.sub {
		color: var(--ink);
		font-weight: 500;
	}
	.explanation {
		margin: 4px 0 0;
		color: var(--ink-3);
		width: 100%;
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
