<script lang="ts">
	import SubNavStrip from "../components/SubNavStrip.svelte";
	import NetworkPolicyView from "./NetworkPolicyView.svelte";
	import NetworkStatus from "./NetworkStatus.svelte";
	import RolloutControlsView from "./RolloutControlsView.svelte";
	import SettingsModelsView from "./SettingsModelsView.svelte";

	export type NetworkSection = "topology" | "models" | "access" | "rollout";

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
		{
			id: "access",
			label: "Access control",
			desc: "Guest network policy",
			hash: "#/network/access",
		},
		{
			id: "rollout",
			label: "Rollout",
			desc: "Releases and cluster dev-mode",
			hash: "#/network/rollout",
		},
	] as const;
</script>

<div class="tab-shell">
	<SubNavStrip label="Network sections" items={SECTIONS} active={section} />
	<div class="tab-content">
		{#if section === "models"}
			<SettingsModelsView embedded />
		{:else if section === "access"}
			<NetworkPolicyView embedded />
		{:else if section === "rollout"}
			<RolloutControlsView embedded />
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
