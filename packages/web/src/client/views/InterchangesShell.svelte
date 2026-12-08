<script lang="ts">
	import { tick } from "svelte";
	import BoundarySchematic from "../components/BoundarySchematic.svelte";
	import { type BoundarySection, SECTION_HASH } from "../lib/boundary-schematic";
	import ConnectorBindingsView from "./ConnectorBindingsView.svelte";
	import CredentialsView from "./CredentialsView.svelte";
	import McpServersView from "./McpServersView.svelte";

	export type InterchangesSection = "mcp" | "connectors" | "credentials";

	interface Props {
		section: InterchangesSection;
	}

	let { section }: Props = $props();

	// External boundaries: where the cluster meets outside systems. The
	// Boundary schematic is the section navigator (with a tab-strip fallback
	// below 640px), so there is no separate SubNavStrip above it.

	let panel = $state<HTMLElement | null>(null);

	// A schematic click switches the routed section, then brings the panel into view.
	async function selectSection(next: BoundarySection): Promise<void> {
		if (window.location.hash !== SECTION_HASH[next]) window.location.hash = SECTION_HASH[next];
		await tick();
		panel?.scrollIntoView?.({ block: "start", behavior: "smooth" });
	}
</script>

<div class="tab-shell">
	<BoundarySchematic active={section} onselect={selectSection} />
	<div class="tab-content" bind:this={panel} data-section={section}>
		{#if section === "connectors"}
			<ConnectorBindingsView embedded />
		{:else if section === "credentials"}
			<CredentialsView embedded />
		{:else}
			<McpServersView embedded />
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
