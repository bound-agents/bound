<script lang="ts">
	import SignalFlow from "../components/SignalFlow.svelte";
	import SubNavStrip from "../components/SubNavStrip.svelte";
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
	// schematic above the content (#503) summarizes every driver category;
	// clicking a node switches to its table.
	const SECTIONS = [
		{ id: "tasks", label: "Tasks", desc: "Scheduled and event-driven runs", hash: "#/timetable" },
		{
			id: "webhooks",
			label: "Webhooks",
			desc: "Inbound HTTP triggers",
			hash: "#/timetable/webhooks",
		},
		{ id: "rss", label: "RSS feeds", desc: "Polled feed subscriptions", hash: "#/timetable/rss" },
		{
			id: "prechecks",
			label: "Pre-checks",
			desc: "Gate commands before a run",
			hash: "#/timetable/prechecks",
		},
	] as const;

	const FLOW_NODE: Record<TimetableSection, SignalNodeId> = {
		tasks: "cron",
		webhooks: "webhooks",
		rss: "rss",
		prechecks: "prechecks",
	};
</script>

<div class="tab-shell">
	<SubNavStrip label="Timetable sections" items={SECTIONS} active={section} />
	<SignalFlow active={FLOW_NODE[section]} />
	<div class="tab-content">
		{#if section === "webhooks"}
			<WebhookView />
		{:else if section === "rss"}
			<RssFeedsView />
		{:else if section === "prechecks"}
			<ChecksView />
		{:else}
			<Timetable />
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
