<script lang="ts">
	import SubNavStrip from "../components/SubNavStrip.svelte";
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
</script>

<div class="tab-shell">
	<SubNavStrip label="Interchanges sections" items={SECTIONS} active={section} />
	<div class="tab-content">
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
</style>
