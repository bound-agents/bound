<script lang="ts">
	import EffortSelector from "../../components/EffortSelector.svelte";

	const { initial = null, control } = $props<{
		initial?: string | null;
		control: { setModel?: (model: string | null) => void };
	}>();

	let model = $state<string | null>(initial);
	control.setModel = (next) => {
		model = next;
	};
</script>

<EffortSelector {model} />
