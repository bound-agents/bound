<script lang="ts">
	import type { CredentialListResponse } from "@bound/client";
	import type { CredentialKind, CredentialMetadata, CredentialScopeType } from "@bound/shared";
	import { onMount } from "svelte";
	import Btn from "../components/Btn.svelte";
	import LoadingState from "../components/LoadingState.svelte";
	import Page from "../components/Page.svelte";
	import SectionHeader from "../components/SectionHeader.svelte";
	import { client } from "../lib/bound";
	import { formatDate } from "../lib/format-time";
	import { fetchCached, peekCache } from "../lib/swr-cache";

	/** Mounted inside a tab shell: render a compact panel toolbar, not page chrome. */
	let { embedded = false }: { embedded?: boolean } = $props();

	// Write-only surface (R-CS6): the API returns metadata only, and the form
	// never reads a stored secret back. Secret inputs reset after every submit.

	const KINDS: CredentialKind[] = ["secret", "header_map", "oauth_client", "oauth_bundle"];
	const SCOPES: CredentialScopeType[] = [
		"mcp",
		"platform",
		"webhook",
		"web_auth",
		"provider",
		"custom",
	];

	const cachedListing = peekCache<CredentialListResponse>("credentials");
	let listing = $state<CredentialListResponse | null>(cachedListing ?? null);
	let loading = $state(!cachedListing);
	let error = $state<string | null>(null);
	let notice = $state<string | null>(null);
	let busy = $state<string | null>(null);

	let showForm = $state(false);
	let formId = $state("");
	let formKind = $state<CredentialKind>("secret");
	let formScopeType = $state<CredentialScopeType>("custom");
	let formScopeId = $state("");
	let formSecret = $state("");
	let formJson = $state("");
	let formError = $state<string | null>(null);
	let isUpdate = $state(false);

	let ownerFor = $state<string | null>(null);
	let ownerTarget = $state("");
	let pruneKeyId = $state("");
	/** Known cluster hosts for the owner picker; empty falls back to free-text input. */
	const cachedNetwork = peekCache<Awaited<ReturnType<typeof client.getNetwork>>>("network");
	let hosts = $state<Array<{ site_id: string; host_name: string }>>(
		cachedNetwork
			? cachedNetwork.hosts
					.filter((h) => typeof h.site_id === "string" && h.site_id.length > 0)
					.map((h) => ({ site_id: h.site_id, host_name: h.host_name || h.site_id }))
			: [],
	);

	const credentials = $derived<CredentialMetadata[]>(listing?.credentials ?? []);

	/** Short display form of a vault key id; the full id rides on `title`. */
	function shortKey(keyId: string | null | undefined): string {
		return keyId ? `${keyId.slice(0, 11)}…` : "—";
	}

	/** Host name for a site id when the network listing knows it, else a short id. */
	function hostNameFor(siteId: string): string {
		const host = hosts.find((h) => h.site_id === siteId);
		if (host && host.host_name !== siteId) return host.host_name;
		return `${siteId.slice(0, 8)}…`;
	}

	/** `scope_type:scope_id`, without doubling a prefix the id already carries. */
	function formatScope(c: CredentialMetadata): string {
		return c.scope_id.startsWith(`${c.scope_type}:`) ? c.scope_id : `${c.scope_type}:${c.scope_id}`;
	}

	onMount(() => {
		load();
		loadHosts();
	});

	async function loadHosts(): Promise<void> {
		try {
			const network = await fetchCached("network", () => client.getNetwork());
			hosts = network.hosts
				.filter((h) => typeof h.site_id === "string" && h.site_id.length > 0)
				.map((h) => ({ site_id: h.site_id, host_name: h.host_name || h.site_id }));
		} catch {
			// Network listing is a convenience; the owner field stays free-text.
			hosts = [];
		}
	}

	function setNotice(text: string): void {
		notice = text;
		error = null;
	}

	function setError(text: string): void {
		error = text;
		notice = null;
	}

	function message(err: unknown, fallback: string): string {
		return err instanceof Error ? err.message : fallback;
	}

	async function load(force = false): Promise<void> {
		try {
			if (!listing) loading = true;
			error = null;
			listing = await fetchCached("credentials", () => client.listCredentials(), { force });
		} catch (err: unknown) {
			setError(message(err, "Failed to load credentials."));
		} finally {
			loading = false;
		}
	}

	function openCreate(): void {
		isUpdate = false;
		formId = "";
		formKind = "secret";
		formScopeType = "custom";
		formScopeId = "";
		resetSecrets();
		showForm = true;
	}

	function openUpdate(c: CredentialMetadata): void {
		isUpdate = true;
		formId = c.id;
		formKind = c.kind;
		formScopeType = c.scope_type;
		formScopeId = c.scope_id;
		resetSecrets();
		showForm = true;
	}

	function resetSecrets(): void {
		formSecret = "";
		formJson = "";
		formError = null;
	}

	function closeForm(): void {
		resetSecrets();
		showForm = false;
	}

	function buildPayload(): Record<string, unknown> {
		if (formKind === "secret") {
			if (formSecret.length === 0) throw new Error("Enter the secret value.");
			return { kind: "secret", value: formSecret };
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(formJson);
		} catch {
			throw new Error("Payload must be a JSON object.");
		}
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			throw new Error("Payload must be a JSON object.");
		}
		return { ...(parsed as Record<string, unknown>), kind: formKind };
	}

	async function submit(event: SubmitEvent): Promise<void> {
		event.preventDefault();
		formError = null;
		if (!formId.trim() || !formScopeId.trim()) {
			formError = "Id and scope id are required.";
			return;
		}
		let payload: Record<string, unknown>;
		try {
			payload = buildPayload();
		} catch (err: unknown) {
			formError = message(err, "Invalid payload.");
			return;
		}
		busy = "save";
		try {
			const saved = await client.putCredential(formId.trim(), {
				kind: formKind,
				scope_type: formScopeType,
				scope_id: formScopeId.trim(),
				payload: payload as never,
			});
			setNotice(`Stored ${saved.id} at generation ${saved.generation}.`);
			closeForm();
			await load(true);
		} catch (err: unknown) {
			formError = message(err, "Failed to store credential.");
		} finally {
			resetSecretFieldsOnly();
			busy = null;
		}
	}

	function resetSecretFieldsOnly(): void {
		formSecret = "";
		formJson = "";
	}

	async function remove(c: CredentialMetadata): Promise<void> {
		if (!confirm(`Delete credential ${c.id}? Subsystems using it stop authenticating.`)) return;
		busy = `delete:${c.id}`;
		try {
			await client.deleteCredential(c.id);
			setNotice(`Deleted ${c.id}.`);
			await load(true);
		} catch (err: unknown) {
			setError(message(err, "Failed to delete credential."));
		} finally {
			busy = null;
		}
	}

	async function setOwner(id: string): Promise<void> {
		if (!ownerTarget.trim()) return;
		busy = `owner:${id}`;
		try {
			const updated = await client.setCredentialOwner(id, ownerTarget.trim());
			setNotice(`${id} is now refreshed by ${updated.refresh_owner}.`);
			ownerFor = null;
			ownerTarget = "";
			await load(true);
		} catch (err: unknown) {
			setError(message(err, "Failed to reassign refresh owner."));
		} finally {
			busy = null;
		}
	}

	async function rotate(): Promise<void> {
		if (!confirm("Mint a new vault key and re-seal every credential?")) return;
		busy = "rotate";
		try {
			const result = await client.rotateCredentialKey();
			setNotice(
				`Active key is now ${result.key_id}; re-sealed ${result.re_sealed.length}${
					result.failed.length > 0 ? `, ${result.failed.length} failed (retry rotate)` : ""
				}.`,
			);
			await load(true);
		} catch (err: unknown) {
			setError(message(err, "Failed to rotate the vault key."));
		} finally {
			busy = null;
		}
	}

	async function prune(): Promise<void> {
		busy = "prune";
		try {
			const keyId = pruneKeyId.trim() || undefined;
			const result = await client.pruneCredentialKeys(keyId);
			setNotice(
				result.pruned_key_ids.length === 0
					? "No retired keys to prune."
					: `Pruned ${result.pruned_key_ids.join(", ")}.`,
			);
			pruneKeyId = "";
			await load(true);
		} catch (err: unknown) {
			setError(message(err, "Failed to prune vault keys."));
		} finally {
			busy = null;
		}
	}
</script>

<Page {embedded}>
	{#snippet children()}
		<SectionHeader
			compact={embedded}
			title="Credentials"
			subtitle="Encrypted, replicated secrets (write-only)"
		>
			{#snippet actions()}
				<Btn variant="primary" size="sm" onclick={openCreate} disabled={!listing?.vault_ready}>
					{#snippet children()}Add credential{/snippet}
				</Btn>
			{/snippet}
		</SectionHeader>

		<div class="vault" data-testid="vault-status">
			<div>
				<span class="kicker">Vault</span>
				<span class="mono vault-key">
					{#if loading && !listing}
						checking vault…
					{:else if listing?.vault_ready}
						ready · active key {listing.active_key_id}
					{:else}
						not ready
					{/if}
				</span>
			</div>
			<div class="vault-actions">
				<Btn size="sm" onclick={rotate} disabled={!listing?.vault_ready || busy !== null}>
					{#snippet children()}Rotate key{/snippet}
				</Btn>
				<input
					class="field mono"
					placeholder="key id (optional)"
					aria-label="Key id to prune"
					bind:value={pruneKeyId}
				/>
				<Btn size="sm" onclick={prune} disabled={!listing?.vault_ready || busy !== null}>
					{#snippet children()}Prune keys{/snippet}
				</Btn>
			</div>
		</div>

		{#if notice}
			<p class="notice" role="status">{notice}</p>
		{/if}
		{#if error}
			<p class="error" role="alert">{error}</p>
		{/if}

		{#if loading && !listing}
			<LoadingState label="Loading credentials…" variant="table" rows={4} />
		{:else if credentials.length === 0}
			<div class="state"><p>No credentials stored.</p></div>
		{:else}
			<div class="table-wrap">
				<table class="creds">
					<thead>
						<tr>
							<th>Id</th>
							<th>Kind</th>
							<th>Scope</th>
							<th class="nowrap">Status</th>
							<th class="nowrap">Key</th>
							<th class="nowrap">Gen</th>
							<th class="nowrap">Refresh owner</th>
							<th class="nowrap">Expires</th>
							<th class="actions-cell"><span class="sr-only">Actions</span></th>
						</tr>
					</thead>
					<tbody>
						{#each credentials as c (c.id)}
							<tr>
								<td class="mono">{c.id}</td>
								<td>{c.kind}</td>
								<td class="mono">{formatScope(c)}</td>
								<td class="nowrap">
									<span class="status" class:warn={c.status !== "active"}>{c.status}</span>
									{#if c.last_error}<div class="sub wrap">{c.last_error}</div>{/if}
								</td>
								<td class="mono nowrap" title={c.key_id || undefined}>{shortKey(c.key_id)}</td>
								<td class="mono nowrap">{c.generation}</td>
								<td class="mono nowrap" title={c.refresh_owner ?? undefined}>
									{c.refresh_owner ? hostNameFor(c.refresh_owner) : "—"}
								</td>
								<td class="nowrap">{c.expires_at ? formatDate(c.expires_at) : "—"}</td>
								<td class="actions-cell">
									<div class="row-actions">
										<Btn
											size="sm"
											variant="ghost"
											onclick={() => openUpdate(c)}
											disabled={!listing?.vault_ready}
										>
											{#snippet children()}Update{/snippet}
										</Btn>
										{#if c.kind === "oauth_bundle"}
											<Btn
												size="sm"
												variant="ghost"
												onclick={() => {
													ownerFor = ownerFor === c.id ? null : c.id;
													ownerTarget = "";
												}}
											>
												{#snippet children()}Owner{/snippet}
											</Btn>
										{/if}
										<Btn
											size="sm"
											variant="danger"
											onclick={() => remove(c)}
											disabled={busy === `delete:${c.id}`}
										>
											{#snippet children()}Delete{/snippet}
										</Btn>
									</div>
								</td>
							</tr>
							{#if ownerFor === c.id}
								<tr class="owner-row">
									<td colspan="9">
										{#if hosts.length > 0}
											<select class="field mono" aria-label="Target host" bind:value={ownerTarget}>
												<option value="" disabled>Choose a host…</option>
												{#each hosts as h (h.site_id)}
													<option value={h.site_id} disabled={h.site_id === c.refresh_owner}>
														{h.host_name} ({h.site_id.slice(0, 8)})
													</option>
												{/each}
											</select>
										{:else}
											<input
												class="field mono"
												placeholder="target site id"
												aria-label="Target site id"
												bind:value={ownerTarget}
											/>
										{/if}
										<Btn
											size="sm"
											onclick={() => setOwner(c.id)}
											disabled={busy !== null || !ownerTarget.trim()}
										>
											{#snippet children()}Reassign{/snippet}
										</Btn>
									</td>
								</tr>
							{/if}
						{/each}
					</tbody>
				</table>
			</div>
		{/if}
	{/snippet}
</Page>

{#if showForm}
	<div class="backdrop" role="presentation" onclick={closeForm}></div>
	<div class="modal" role="dialog" aria-modal="true" aria-label="Store credential">
		<form onsubmit={submit} autocomplete="off">
			<h3>{isUpdate ? `Update ${formId}` : "Add credential"}</h3>
			<p class="sub">Values are sealed by the daemon and never shown again.</p>
			<label>
				Id
				<input class="field mono" bind:value={formId} disabled={isUpdate} required />
			</label>
			<label>
				Kind
				<select class="field" bind:value={formKind} disabled={isUpdate}>
					{#each KINDS as kind}<option value={kind}>{kind}</option>{/each}
				</select>
			</label>
			<div class="pair">
				<label>
					Scope type
					<select class="field" bind:value={formScopeType} disabled={isUpdate}>
						{#each SCOPES as scope}<option value={scope}>{scope}</option>{/each}
					</select>
				</label>
				<label>
					Scope id
					<input class="field mono" bind:value={formScopeId} disabled={isUpdate} required />
				</label>
			</div>
			{#if formKind === "secret"}
				<label>
					Secret value
					<input
						class="field mono"
						type="password"
						bind:value={formSecret}
						autocomplete="new-password"
					/>
				</label>
			{:else}
				<label>
					Payload (JSON object)
					<textarea class="field mono" rows="6" bind:value={formJson} spellcheck="false"></textarea>
				</label>
			{/if}
			{#if formError}<p class="error" role="alert">{formError}</p>{/if}
			<div class="modal-actions">
				<Btn onclick={closeForm}>{#snippet children()}Cancel{/snippet}</Btn>
				<Btn type="submit" variant="primary" disabled={busy === "save"}>
					{#snippet children()}{busy === "save" ? "Saving…" : "Save"}{/snippet}
				</Btn>
			</div>
		</form>
	</div>
{/if}

<style>
	.vault {
		display: flex;
		justify-content: space-between;
		align-items: center;
		gap: 12px;
		flex-wrap: wrap;
		padding: 12px 16px;
		margin-bottom: 16px;
		border: 1px solid var(--rule-soft);
		background: var(--paper-2);
	}
	.vault .kicker {
		margin-right: 8px;
	}
	.vault-key {
		overflow-wrap: anywhere;
	}
	.vault-actions {
		display: flex;
		gap: 6px;
		align-items: center;
	}
	.row-actions {
		display: inline-flex;
		gap: 8px;
		align-items: center;
		justify-content: flex-end;
	}
	.mono {
		font-family: var(--font-mono);
		font-size: 12px;
	}
	.field {
		padding: 5px 8px;
		border: 1px solid var(--rule-soft);
		background: var(--paper);
		color: var(--ink);
	}
	.table-wrap {
		overflow-x: auto;
	}
	.creds {
		width: 100%;
		border-collapse: collapse;
		font-size: 13px;
	}
	.creds th {
		text-align: left;
		font-size: 11px;
		color: var(--ink-3);
		padding: 6px 10px;
		border-bottom: 1px solid var(--rule-soft);
		vertical-align: bottom;
	}
	.creds td {
		padding: 10px 10px;
		border-bottom: 1px solid var(--rule-soft);
		vertical-align: middle;
	}
	.creds .nowrap {
		white-space: nowrap;
	}
	.creds .actions-cell {
		white-space: nowrap;
		text-align: right;
	}
	.creds .sub.wrap {
		white-space: normal;
	}
	.sr-only {
		position: absolute;
		width: 1px;
		height: 1px;
		padding: 0;
		margin: -1px;
		overflow: hidden;
		clip: rect(0, 0, 0, 0);
		white-space: nowrap;
		border: 0;
	}
	.status.warn {
		color: var(--accent-2);
		font-weight: 600;
	}
	.sub {
		font-size: 11px;
		color: var(--ink-3);
	}
	.notice {
		color: var(--ink-2);
		font-size: 13px;
	}
	.error {
		color: var(--accent-2);
		font-size: 13px;
	}
	.state {
		padding: 24px 0;
		color: var(--ink-3);
	}
	.backdrop {
		position: fixed;
		inset: 0;
		background: rgba(26, 24, 20, 0.35);
		z-index: 40;
	}
	.modal {
		position: fixed;
		top: 50%;
		left: 50%;
		transform: translate(-50%, -50%);
		width: min(520px, 92vw);
		background: var(--paper);
		border: 1px solid var(--ink);
		padding: 20px 24px;
		z-index: 41;
	}
	.modal form {
		display: flex;
		flex-direction: column;
		gap: 10px;
	}
	.modal h3 {
		font-family: var(--font-display);
		margin: 0;
	}
	.modal label {
		display: flex;
		flex-direction: column;
		gap: 4px;
		font-size: 12px;
		color: var(--ink-2);
	}
	.pair {
		display: grid;
		grid-template-columns: 1fr 1fr;
		gap: 10px;
	}
	.modal-actions {
		display: flex;
		justify-content: flex-end;
		gap: 8px;
	}
</style>
