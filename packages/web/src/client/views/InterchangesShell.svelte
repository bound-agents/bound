<script lang="ts">
	import { tick } from "svelte";
	import BoundarySchematic from "../components/BoundarySchematic.svelte";
	import SubNavStrip from "../components/SubNavStrip.svelte";
	import { type BoundarySection, SECTION_HASH } from "../lib/boundary-schematic";
	import ConnectorBindingsView from "./ConnectorBindingsView.svelte";
	import CredentialsView from "./CredentialsView.svelte";
	import McpServersView from "./McpServersView.svelte";

	export type InterchangesSection = "mcp" | "connectors" | "credentials";

	interface Props {
		section: InterchangesSection;
	}

	let { section }: Props = $props();

	// External boundaries: where the cluster meets outside systems.
	const SECTIONS = [
		{ id: "mcp", label: "MCP Servers", desc: "Cluster tool inventory", hash: "#/interchanges" },
		{
			id: "connectors",
			label: "Platform connectors",
			desc: "Platform event subscriptions",
			hash: "#/interchanges/connectors",
		},
		{
			id: "credentials",
			label: "Credential vault",
			desc: "Encrypted cluster secrets",
			hash: "#/interchanges/credentials",
		},
	] as const;

	let panel = $state<HTMLElement | null>(null);

	// A schematic click switches the routed section, then brings the panel into view.
	async function selectSection(next: BoundarySection): Promise<void> {
		if (window.location.hash !== SECTION_HASH[next]) window.location.hash = SECTION_HASH[next];
		await tick();
		panel?.scrollIntoView?.({ block: "start", behavior: "smooth" });
	}
</script>

<div class="tab-shell">
	<SubNavStrip label="Interchanges sections" items={SECTIONS} active={section} />
	<BoundarySchematic active={section} onselect={selectSection} />
	<div class="tab-content" bind:this={panel} data-section={section}>
		{#if section === "connectors"}
			<ConnectorBindingsView />
		{:else if section === "credentials"}
			<CredentialsView />
		{:else}
			<McpServersView />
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

	/* Below 640px the stacked schematic and panel share one native page scroll. */
	@media (max-width: 640px) {
		.tab-shell {
			overflow-y: auto;
			-webkit-overflow-scrolling: touch;
		}

		.tab-content {
			flex: none;
			min-height: auto;
		}
	}
</style>
