<script lang="ts">
	import SubNavStrip from "../components/SubNavStrip.svelte";
	import RssFeedsView from "./RssFeedsView.svelte";
	import Timetable from "./Timetable.svelte";
	import WebhookView from "./WebhookView.svelte";

	export type TimetableSection = "tasks" | "webhooks" | "rss" | "prechecks";

	interface Props {
		section: TimetableSection;
	}

	let { section }: Props = $props();

	// Scheduled work and the event drivers that wake it. "prechecks" is the
	// slot #491 (scheduled pre-checks) fills; until then it renders a notice.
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
</script>

<div class="tab-shell">
	<SubNavStrip label="Timetable sections" items={SECTIONS} active={section} />
	<div class="tab-content">
		{#if section === "webhooks"}
			<WebhookView />
		{:else if section === "rss"}
			<RssFeedsView />
		{:else if section === "prechecks"}
			<div class="placeholder">
				<div class="kicker">Pre-checks</div>
				<p>Scheduled pre-checks are not available yet.</p>
			</div>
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

	.placeholder {
		padding: 28px 36px;
		color: var(--ink-3);
	}
</style>
