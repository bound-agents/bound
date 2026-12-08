<script lang="ts">
	import SubNavStrip from "../components/SubNavStrip.svelte";
	import NetworkStatus from "./NetworkStatus.svelte";
	import SettingsModelsView from "./SettingsModelsView.svelte";

	export type NetworkSection = "topology" | "models";

	interface Props {
		section: NetworkSection;
	}

	let { section }: Props = $props();

	const SECTIONS = [
		{ id: "topology", label: "Topology", desc: "Hosts and sync mesh", hash: "#/network" },
		{
			id: "models",
			label: "Model routing",
			desc: "Routes, roles, and aliases",
			hash: "#/network/models",
		},
	] as const;
</script>

<div class="tab-shell">
	<SubNavStrip label="Network sections" items={SECTIONS} active={section} />
	<div class="tab-content">
		{#if section === "models"}
			<SettingsModelsView embedded />
		{:else}
			<NetworkStatus embedded />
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
