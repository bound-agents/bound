<script lang="ts">
	import type { RolloutView } from "@bound/shared";
	import { onMount } from "svelte";
	import Btn from "../components/Btn.svelte";
	import Page from "../components/Page.svelte";
	import SectionHeader from "../components/SectionHeader.svelte";
	import { client } from "../lib/bound";

	/** Mounted inside a tab shell: render a compact panel toolbar, not page chrome. */
	let { embedded = false }: { embedded?: boolean } = $props();

	let view = $state<RolloutView | null>(null);
	let loading = $state(true);
	let busy = $state(false);
	let error = $state<string | null>(null);
	let notice = $state<string | null>(null);
	let version = $state("");
	let order = $state<"spokes-first" | "hub-first" | "hub-only">("spokes-first");

	function message(err: unknown, fallback: string): string {
		return err instanceof Error ? err.message : fallback;
	}

	async function load(): Promise<void> {
		try {
			view = await client.getRollout();
			error = null;
		} catch (err) {
			error = message(err, "Failed to load rollout state");
		}
		loading = false;
	}

	async function run(action: () => Promise<RolloutView>, done: string): Promise<void> {
		busy = true;
		notice = null;
		try {
			view = await action();
			error = null;
			notice = done;
		} catch (err) {
			error = message(err, "Rollout request failed");
		}
		busy = false;
	}

	function setTarget(): Promise<void> {
		const trimmed = version.trim();
		if (trimmed === "") {
			error = "Enter a release version, e.g. 0.0.302";
			return Promise.resolve();
		}
		return run(
			() =>
				client.setRollout({
					version: trimmed,
					...(order === "hub-first" ? { hub_first: true } : {}),
					...(order === "hub-only" ? { hub_only: true } : {}),
				}),
			`Rollout target set to ${trimmed}.`,
		);
	}

	async function toggleDevMode(enabled: boolean): Promise<void> {
		busy = true;
		try {
			await client.setClusterDevMode(enabled);
			await load();
			notice = enabled ? "Cluster dev-mode on." : "Cluster dev-mode off.";
		} catch (err) {
			error = message(err, "Failed to set cluster dev-mode");
		}
		busy = false;
	}

	onMount(() => {
		void load();
	});
</script>

<Page {embedded}>
	{#snippet children()}
		<SectionHeader
			compact={embedded}
			subtitle="Staged release rollout across the cluster"
			title="Rollout"
		/>

		{#if loading}
			<div class="state"><p>Loading rollout state…</p></div>
		{:else}
			{#if error}
				<p class="rollout-error" role="alert">{error}</p>
			{/if}
			{#if notice}
				<p class="rollout-notice">{notice}</p>
			{/if}

			<label class="dev-mode">
				<input
					type="checkbox"
					aria-label="Cluster dev-mode"
					checked={view?.dev_mode === true}
					disabled={busy}
					onchange={(event) => void toggleDevMode(event.currentTarget.checked)}
				/>
				Cluster dev-mode
			</label>
			<p class="hint">
				With dev-mode on, compiled <code>dev</code> builds under <code>bound supervise</code> (or
				with
				<code>BOUND_ROLLOUT_HOOK</code>) join rollouts, and agents may drive rollouts. Hosts running
				from source are always skipped.
			</p>

			{#if view}
				<div class="layers">
					<div class="layer">
						<span class="kicker">Target</span>
						<span class="val target-version">{view.target?.version ?? "None"}</span>
					</div>
					{#if view.halt}
						<div class="layer">
							<span class="kicker">Halted</span>
							<span class="val halt-reason">{view.halt.host_name}: {view.halt.error}</span>
						</div>
					{/if}
					{#each view.hosts as host (host.site_id)}
						<div class="layer">
							<span class="kicker">{host.host_name}{host.is_hub ? " (hub)" : ""}</span>
							<span class="val mono">
								{host.version ?? "?"} · {host.state}
								{#if host.waitingOn}
									· waiting on {view.hosts.find((h) => h.site_id === host.waitingOn)?.host_name ??
										host.waitingOn}
								{/if}
								{#if host.supervisor_commit}
									· supervisor {host.supervisor_commit.slice(0, 8)}{host.supervisor_stale
										? " (stale)"
										: ""}
								{/if}
							</span>
						</div>
					{/each}
				</div>
			{/if}

			<form
				class="rollout-form"
				onsubmit={(event) => {
					event.preventDefault();
					void setTarget();
				}}
			>
				<label class="field">
					<span class="kicker">Release version</span>
					<input aria-label="Release version" bind:value={version} placeholder="0.0.302" />
				</label>
				<fieldset>
					<legend class="kicker">Order</legend>
					<label
						><input type="radio" bind:group={order} value="spokes-first" /> Spokes, then hub</label
					>
					<label><input type="radio" bind:group={order} value="hub-first" /> Hub first</label>
					<label><input type="radio" bind:group={order} value="hub-only" /> Hub only</label>
				</fieldset>
				<div class="actions">
					<Btn disabled={busy} type="submit" variant="primary">
						{#snippet children()}Start rollout{/snippet}
					</Btn>
					<Btn
						disabled={busy || !view?.halt}
						onclick={() =>
							void run(() => client.resumeRollout(), "Halt lifted; the failed host retries.")}
						variant="ghost"
					>
						{#snippet children()}Resume{/snippet}
					</Btn>
					<Btn
						disabled={busy || (!view?.target && !view?.halt)}
						onclick={() => void run(() => client.clearRollout(), "Rollout cleared.")}
						variant="ghost"
					>
						{#snippet children()}Clear{/snippet}
					</Btn>
				</div>
			</form>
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

	.rollout-error {
		margin: 0 0 12px;
		font-size: 12px;
		color: var(--err);
	}

	.rollout-notice {
		margin: 0 0 12px;
		font-size: 12px;
		color: var(--ink-2);
	}

	.dev-mode {
		display: flex;
		align-items: center;
		gap: 8px;
		font-size: 13px;
	}

	.layers {
		display: flex;
		flex-direction: column;
		border-top: 1px solid var(--rule-faint);
		margin: 16px 0 20px;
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

	.rollout-form {
		display: flex;
		flex-direction: column;
		gap: 12px;
		max-width: 560px;
	}

	.field {
		display: flex;
		flex-direction: column;
		gap: 6px;
	}

	input:not([type]) {
		font-family: var(--font-mono);
		font-size: 12px;
		padding: 6px 8px;
		border: 1px solid var(--rule-soft);
		background: var(--paper);
		color: var(--ink);
	}

	fieldset {
		border: 1px solid var(--rule-soft);
		padding: 10px 14px;
		display: flex;
		flex-direction: column;
		gap: 6px;
	}

	.hint {
		margin: 4px 0 0;
		font-size: 12px;
		color: var(--ink-3);
	}

	.actions {
		display: flex;
		gap: 8px;
	}
</style>
