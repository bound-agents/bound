<script lang="ts">
	import SignalFlow from "../components/SignalFlow.svelte";
	import type { SignalNodeId } from "../lib/signal-flow";
	import ChecksView from "./ChecksView.svelte";
	import RssFeedsView from "./RssFeedsView.svelte";
	import Timetable from "./Timetable.svelte";
	import WebhookView from "./WebhookView.svelte";

	export type TimetableSection = "tasks" | "webhooks" | "rss" | "prechecks";

	interface Props {
		section: TimetableSection;
	}

	let { section }: Props = $props();

	// Scheduled work and the event drivers that wake it. The Signal Flow
	// schematic (#503) is the section navigator: every driver category is one
	// click from its table, with a vertical strip fallback below 640px.

	const FLOW_NODE: Record<TimetableSection, SignalNodeId> = {
		tasks: "cron",
		webhooks: "webhooks",
		rss: "rss",
		prechecks: "prechecks",
	};
</script>

<div class="tab-shell">
	<SignalFlow active={FLOW_NODE[section]} />
	<div class="tab-content">
		{#if section === "webhooks"}
			<WebhookView embedded />
		{:else if section === "rss"}
			<RssFeedsView embedded />
		{:else if section === "prechecks"}
			<ChecksView embedded />
		{:else}
			<Timetable embedded />
		{/if}
	</div>
</div>

<style>
	.tab-shell {
		flex: 1;
		display: flex;
		flex-direction: column;
		min-height: 0;
	}

	.tab-content {
		flex: 1;
		display: flex;
		flex-direction: column;
		min-height: 0;
		min-width: 0;
	}
</style>
