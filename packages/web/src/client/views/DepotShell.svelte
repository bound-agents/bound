<script lang="ts">
	import SubNavStrip from "../components/SubNavStrip.svelte";
	import FilesView from "./FilesView.svelte";
	import MemoryView from "./MemoryView.svelte";
	import PersonaView from "./PersonaView.svelte";
	import SkillsView from "./SkillsView.svelte";

	export type DepotSection = "persona" | "skills" | "memory" | "files";

	interface Props {
		section: DepotSection;
	}

	let { section }: Props = $props();

	// State the agent carries from run to run.
	const SECTIONS = [
		{ id: "persona", label: "Persona", desc: "Agent identity prompt", hash: "#/depot" },
		{ id: "skills", label: "Skills", desc: "Reusable instruction sets", hash: "#/depot/skills" },
		{ id: "memory", label: "Memory", desc: "Curate semantic memory", hash: "#/depot/memory" },
		{ id: "files", label: "Files", desc: "Agent virtual filesystem", hash: "#/depot/files" },
	] as const;
</script>

<div class="tab-shell">
	<SubNavStrip label="Depot sections" items={SECTIONS} active={section} />
	<div class="tab-content">
		{#if section === "skills"}
			<SkillsView embedded />
		{:else if section === "memory"}
			<MemoryView embedded />
		{:else if section === "files"}
			<FilesView embedded />
		{:else}
			<PersonaView embedded />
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
