<script lang="ts">
	import type { ClusterModelInfo, ModelReasoningInfo, ModelRoutingInfo } from "@bound/client";
	import { effortChoices } from "@bound/shared/reasoning-ladder";
	import { Gauge } from "lucide-svelte";
	import { onMount } from "svelte";
	import { client } from "../lib/bound";
	import { buildModelOptions, logicalModelFor } from "../lib/model-hint";

	const { model = null } = $props<{
		/** The thread's active model: a logical id, a backend id, or a placeholder. */
		model?: string | null;
	}>();

	let models = $state<ClusterModelInfo[]>([]);
	let routing = $state<ModelRoutingInfo[]>([]);
	// Cluster-wide per-model overrides (`routing.model_efforts`), keyed by logical model.
	let efforts = $state<Record<string, string>>({});
	let error = $state<string | null>(null);
	let saving = $state(false);
	// False until the stored overrides are read: showing `Default` before that could be untrue.
	let loaded = $state(false);

	const options = $derived(buildModelOptions(models, routing));
	const logical = $derived(model ? logicalModelFor(model, options, models, routing) : undefined);
	const label = $derived(options.find((o) => o.id === logical)?.label ?? logical ?? "");

	// Routing is authoritative; `/models` carries the same merged field for older routing payloads.
	const reasoning = $derived.by((): ModelReasoningInfo | undefined => {
		if (!logical) return undefined;
		return (
			routing.find((m) => m.logical_model === logical)?.reasoning ??
			models.find((m) => (m.logical_model ?? m.id) === logical)?.reasoning
		);
	});
	const stored = $derived(logical ? (efforts[logical] ?? "") : "");
	const levels = $derived.by(() => {
		const list = effortChoices(reasoning);
		// A stored level outside the advertised ladder still shows as what it is.
		return stored && !list.includes(stored) ? [...list, stored] : list;
	});
	const visible = $derived(loaded && reasoning?.supported === true && !!logical);

	onMount(() => {
		void (async () => {
			try {
				const [data, routingData] = await Promise.all([
					client.listModels(),
					client.getRoutingModels().catch(() => ({ models: [] })),
				]);
				if (Array.isArray(data.models)) models = data.models;
				if (Array.isArray(routingData.models)) routing = routingData.models;
			} catch {
				// Without a model list the control stays hidden.
			}
		})();
	});

	// Re-read the overrides whenever the model changes; only the newest read lands.
	let readSeq = 0;
	$effect(() => {
		const target = logical;
		// A failed save belongs to the model it was made for.
		error = null;
		if (!target) return;
		const seq = ++readSeq;
		void client
			.getClusterDefaults()
			.then((res) => {
				if (seq !== readSeq || saving) return;
				efforts = { ...(res.model_efforts ?? {}) };
				loaded = true;
			})
			.catch(() => {
				// Keep the last snapshot.
			});
	});

	async function choose(value: string): Promise<void> {
		const target = logical;
		if (!target) return;
		const previous = efforts[target];
		const next = value || null;
		error = null;
		saving = true;
		// A read started before this write must not overwrite it.
		readSeq++;
		efforts = withLevel(efforts, target, next);
		try {
			await client.setClusterDefaults({ model_efforts: { [target]: next } });
		} catch (e) {
			efforts = withLevel(efforts, target, previous ?? null);
			if (logical === target) error = e instanceof Error ? e.message : String(e);
		} finally {
			saving = false;
		}
	}

	function withLevel(map: Record<string, string>, key: string, level: string | null) {
		const out = { ...map };
		if (level) out[key] = level;
		else delete out[key];
		return out;
	}

	const tooltip = $derived(
		`Reasoning effort for ${label || "this model"}. Cluster-wide: applies to every thread using this model.`,
	);
</script>

{#if visible}
	<span class="effort-selector" title={tooltip}>
		<span class="icon" aria-hidden="true"><Gauge size={14} /></span>
		<span class="control">
			<span class="prefix" aria-hidden="true">Effort</span>
			<select
				class="trigger"
				aria-label="Reasoning effort for {label || 'model'} (cluster-wide)"
				value={stored}
				disabled={saving}
				data-value={stored}
				onchange={(e) => void choose((e.currentTarget as HTMLSelectElement).value)}
			>
				<option value="">Default</option>
				{#each levels as level (level)}
					<option value={level}>{level}</option>
				{/each}
			</select>
			<span class="caret" aria-hidden="true">{"\u25be"}</span>
		</span>
		{#if error}
			<span class="effort-error" role="alert">Effort not saved: {error}</span>
		{/if}
	</span>
{/if}

<style>
	.effort-selector {
		display: inline-flex;
		flex-wrap: wrap;
		gap: 8px;
		align-items: center;
		min-width: 0;
	}

	.icon {
		display: flex;
		align-items: center;
		color: var(--ok);
	}

	.control {
		position: relative;
		display: inline-flex;
		align-items: center;
		border: 1px solid var(--rule-soft);
		max-width: 200px;
		transition: border-color 0.2s ease;
	}

	.control:hover,
	.control:focus-within {
		border-color: var(--ink);
	}

	.prefix {
		padding: 5px 0 5px 10px;
		color: var(--ink-4);
		font-family: var(--font-display);
		font-size: 12px;
		font-weight: 500;
	}

	.trigger {
		appearance: none;
		-webkit-appearance: none;
		min-width: 0;
		padding: 5px 24px 5px 6px;
		border: 0;
		border-radius: 0;
		background: transparent;
		color: var(--ink-2);
		font-family: var(--font-display);
		font-size: 12px;
		font-weight: 500;
		cursor: pointer;
	}

	.trigger:focus-visible {
		outline: 2px solid var(--accent);
		outline-offset: 1px;
	}

	.trigger:disabled {
		cursor: progress;
	}

	.caret {
		position: absolute;
		right: 8px;
		color: var(--ink-4);
		font-size: 10px;
		pointer-events: none;
	}

	.effort-error {
		font-family: var(--font-body);
		font-size: 11px;
		color: var(--err);
	}
</style>
