<script lang="ts">
	import { onMount } from "svelte";
	import Btn from "../components/Btn.svelte";
	import Page from "../components/Page.svelte";
	import SectionHeader from "../components/SectionHeader.svelte";
	import WebSearchSettings from "../components/WebSearchSettings.svelte";
	import { createApi } from "../lib/api";
	import {
		describeEffectivePolicy,
		describeLayer,
		type NetworkPolicySnapshot,
		parseAllowedHostsInput,
	} from "../lib/network-policy";

	/** Mounted inside a tab shell: render a compact panel toolbar, not page chrome. */
	let { embedded = false }: { embedded?: boolean } = $props();

	const api = createApi();

	let snapshot = $state<NetworkPolicySnapshot | null>(null);
	let loading = $state(true);
	let error = $state<string | null>(null);
	let saving = $state(false);
	let mode = $state<"open" | "allowlist" | "jail">("open");
	let hostsText = $state("");

	function syncForm(next: NetworkPolicySnapshot): void {
		const policy = next.cluster.policy;
		if (policy?.jail) mode = "jail";
		else if (policy?.allowed_hosts) mode = "allowlist";
		else mode = "open";
		hostsText = policy?.allowed_hosts?.join("\n") ?? "";
	}

	async function readResponse(res: Response): Promise<void> {
		const body = (await res.json()) as NetworkPolicySnapshot | { error: string; details?: string };
		if (!res.ok || "error" in body) {
			const failure = body as { error: string; details?: string };
			error = failure.details ? `${failure.error}: ${failure.details}` : failure.error;
			return;
		}
		snapshot = body;
		syncForm(body);
		error = null;
	}

	async function load(): Promise<void> {
		try {
			await readResponse(await api.api["network-policy"].$get());
		} catch (err) {
			error = err instanceof Error ? err.message : "Failed to load network policy";
		}
		loading = false;
	}

	async function save(): Promise<void> {
		saving = true;
		try {
			const body =
				mode === "jail"
					? { jail: true }
					: mode === "allowlist"
						? { jail: false, allowed_hosts: parseAllowedHostsInput(hostsText) }
						: { jail: false };
			await readResponse(await api.api["network-policy"].$put({ json: body }));
		} catch (err) {
			error = err instanceof Error ? err.message : "Failed to save network policy";
		}
		saving = false;
	}

	async function clear(): Promise<void> {
		saving = true;
		try {
			await readResponse(await api.api["network-policy"].$delete());
		} catch (err) {
			error = err instanceof Error ? err.message : "Failed to clear network policy";
		}
		saving = false;
	}

	onMount(() => {
		void load();
	});
</script>

<Page {embedded}>
	{#snippet children()}
		<SectionHeader
			compact={embedded}
			subtitle="Replicated bms_bash guest network policy"
			title="Access control"
		/>

		{#if loading}
			<div class="state"><p>Loading network policy…</p></div>
		{:else}
			{#if error}
				<p class="policy-error" role="alert">{error}</p>
			{/if}
			{#if snapshot}
				<div class="layers">
					<div class="layer">
						<span class="kicker">Cluster</span>
						<span class="val cluster-layer">{describeLayer(snapshot.cluster)}</span>
					</div>
					<div class="layer">
						<span class="kicker">This host</span>
						<span class="val host-layer">{describeLayer(snapshot.host)}</span>
					</div>
					<div class="layer">
						<span class="kicker">Effective here</span>
						<span class="val mono effective-layer"
							>{describeEffectivePolicy(snapshot.effective)}</span
						>
					</div>
				</div>
			{/if}

			<form
				class="policy-form"
				onsubmit={(event) => {
					event.preventDefault();
					void save();
				}}
			>
				<fieldset>
					<legend class="kicker">Cluster policy</legend>
					<label><input type="radio" bind:group={mode} value="open" /> Host network</label>
					<label
						><input type="radio" bind:group={mode} value="allowlist" /> Allowed hosts only</label
					>
					<label><input type="radio" bind:group={mode} value="jail" /> Jail (loopback only)</label>
				</fieldset>
				{#if mode === "allowlist"}
					<label class="hosts">
						<span class="kicker">Allowed hosts (one per line)</span>
						<textarea
							aria-label="Allowed hosts"
							bind:value={hostsText}
							placeholder={"api.github.com\n*.githubusercontent.com"}
							rows="5"></textarea>
					</label>
				{/if}
				<p class="hint">
					Every host applies this policy. A host's own <code>network</code> section can narrow it, never
					widen it.
				</p>
				<div class="actions">
					<Btn disabled={saving} type="submit" variant="primary">
						{#snippet children()}Save cluster policy{/snippet}
					</Btn>
					<Btn
						disabled={saving || snapshot?.cluster.status === "unset"}
						onclick={() => void clear()}
						variant="ghost"
					>
						{#snippet children()}Clear{/snippet}
					</Btn>
				</div>
			</form>
			<WebSearchSettings compact={embedded} />
		{/if}
	{/snippet}
</Page>

<style>
	.state {
		padding: 40px 16px;
		text-align: center;
		color: var(--ink-3);
		font-style: italic;
	}

	.policy-error {
		margin: 0 0 12px;
		font-size: 12px;
		color: var(--err);
	}

	.layers {
		display: flex;
		flex-direction: column;
		border-top: 1px solid var(--rule-faint);
		margin-bottom: 20px;
	}

	.layer {
		display: flex;
		justify-content: space-between;
		gap: 12px;
		padding: 8px 0;
		border-bottom: 1px solid var(--rule-faint);
	}

	.kicker {
		font-size: 11px;
		font-weight: 600;
		letter-spacing: 0.16em;
		text-transform: uppercase;
		color: var(--ink-4);
	}

	.val {
		font-size: 13px;
		color: var(--ink);
		text-align: right;
		overflow-wrap: anywhere;
	}

	.mono {
		font-family: var(--font-mono);
		font-size: 12px;
	}

	.policy-form {
		display: flex;
		flex-direction: column;
		gap: 12px;
		max-width: 560px;
	}

	fieldset {
		border: 1px solid var(--rule-soft);
		padding: 10px 14px;
		display: flex;
		flex-direction: column;
		gap: 6px;
	}

	.hosts {
		display: flex;
		flex-direction: column;
		gap: 6px;
	}

	textarea {
		font-family: var(--font-mono);
		font-size: 12px;
		padding: 8px;
		border: 1px solid var(--rule-soft);
		background: var(--paper);
		color: var(--ink);
	}

	.hint {
		margin: 0;
		font-size: 12px;
		color: var(--ink-3);
	}

	.actions {
		display: flex;
		gap: 8px;
	}
</style>
