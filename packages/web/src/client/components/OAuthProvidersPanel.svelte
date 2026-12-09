<script lang="ts">
	import type {
		OAuthCaptureHost,
		OAuthLoginSession,
		OAuthLoginStart,
		OAuthProviderInfo,
		OAuthProviderKind,
	} from "@bound/client";
	import { onMount } from "svelte";
	import { client } from "../lib/bound";
	import { fetchCached, peekCache } from "../lib/swr-cache";
	import Btn from "./Btn.svelte";
	import Select from "./Select.svelte";
	import TextInput from "./TextInput.svelte";

	// Settings › Models › OAuth providers (#329). Signs a declared
	// github-copilot / chatgpt-oauth backend in on THIS host, writing its token
	// store in place. Copilot runs the device-code grant; ChatGPT runs PKCE with
	// a localhost:1455 callback listener — on this host, or on the online peer the
	// browser runs on, which relays the callback back — and a paste fallback.
	// Backends declared on an online peer are listed too (#448): the peer runs
	// the login against its own token store, relayed from this server.

	const POLL_MS = 2_000;

	/** Per-row key: a backend id is unique per host, not across the cluster. */
	const keyOf = (p: OAuthProviderInfo): string =>
		p.host?.remote ? `${p.host.siteId}:${p.id}` : p.id;
	/** The `host` scope for a peer-declared backend; undefined for this server. */
	const hostOf = (p: OAuthProviderInfo): string | undefined =>
		p.host?.remote ? p.host.siteId : undefined;
	const PROVIDER_LABEL: Record<OAuthProviderKind, string> = {
		"github-copilot": "GitHub Copilot",
		"chatgpt-oauth": "ChatGPT",
	};

	interface ProviderGroup {
		groupKey: string;
		provider: OAuthProviderKind;
		host?: OAuthCaptureHost;
		representative: OAuthProviderInfo;
		members: OAuthProviderInfo[];
		authenticatedCount: number;
	}

	/**
	 * Collapse per-model backends into one row per (provider, host) so hosts with
	 * dozens of Copilot or ChatGPT models don't flood the panel with duplicate
	 * sign-in rows that share one token store.
	 */
	const groupedProviders = $derived.by((): ProviderGroup[] => {
		const map = new Map<string, OAuthProviderInfo[]>();
		for (const p of providers) {
			const hostPart = p.host?.remote ? p.host.siteId : "local";
			const gKey = `${hostPart}:${p.provider}`;
			const list = map.get(gKey) ?? [];
			list.push(p);
			map.set(gKey, list);
		}
		const groups: ProviderGroup[] = [];
		for (const [groupKey, members] of map) {
			// Pick the member with an active session first, then an unauthenticated
			// one if any, otherwise the first declared backend for this provider.
			const rep =
				members.find((m) => sessions[keyOf(m)]?.status === "pending") ??
				members.find((m) => sessions[keyOf(m)]) ??
				members.find((m) => !m.authenticated) ??
				(members[0] as OAuthProviderInfo);
			groups.push({
				groupKey,
				provider: rep.provider,
				host: rep.host,
				representative: rep,
				members,
				authenticatedCount: members.filter((m) => m.authenticated).length,
			});
		}
		return groups;
	});

	type OAuthListResp = Awaited<ReturnType<typeof client.listOAuthProviders>>;
	const cachedOAuth = peekCache<OAuthListResp>("oauth:providers");
	let providers = $state<OAuthProviderInfo[]>(cachedOAuth?.providers ?? []);
	let available = $state(cachedOAuth?.available ?? false);
	let loaded = $state(cachedOAuth !== undefined);
	let error = $state<string | null>(null);
	/** The login started from this page, keyed by backend id. */
	let starts = $state<Record<string, OAuthLoginStart>>({});
	let sessions = $state<Record<string, OAuthLoginSession>>({});
	let busy = $state<string | null>(null);
	let pasteOpen = $state<Record<string, boolean>>({});
	let pasteValue = $state<Record<string, string>>({});
	let pasteError = $state<Record<string, string | null>>({});
	let copied = $state<string | null>(null);
	/** Session key → declaring peer site id, so polling reaches the right host. */
	let sessionHost = $state<Record<string, string | undefined>>({});
	let unreachable = $state<Array<{ siteId: string; hostName: string; error: string }>>(
		cachedOAuth?.unreachableHosts ?? [],
	);
	/** Where a ChatGPT callback can be caught; more than one means peers are online. */
	let captureHosts = $state<OAuthCaptureHost[]>(cachedOAuth?.captureHosts ?? []);
	/** `auto`, `local`, or a peer site id. */
	let captureChoice = $state("auto");

	let snippetOpen = $state(false);
	let snippetProvider = $state<OAuthProviderKind>("github-copilot");
	let snippetId = $state("copilot-2");
	const snippet = $derived(buildSnippet(snippetProvider, snippetId.trim() || "my-backend"));

	function buildSnippet(provider: OAuthProviderKind, id: string): string {
		const file = `${id}-auth.json`;
		return [
			"// config/config.js — add to `models.backends`",
			"{",
			`\tid: ${JSON.stringify(id)},`,
			`\tprovider: ${JSON.stringify(provider)},`,
			`\ttoken_store_path: ${JSON.stringify(file)},`,
			"},",
		].join("\n");
	}

	onMount(() => {
		void load();
		const timer = setInterval(() => void pollPending(), POLL_MS);
		return () => clearInterval(timer);
	});

	async function load(force = false): Promise<void> {
		try {
			const res = await fetchCached("oauth:providers", () => client.listOAuthProviders(), {
				force,
			});
			available = res.available;
			providers = res.providers;
			captureHosts = res.captureHosts ?? [];
			unreachable = res.unreachableHosts ?? [];
			if (
				captureChoice !== "auto" &&
				captureChoice !== "local" &&
				!captureHosts.some((h) => h.siteId === captureChoice)
			) {
				captureChoice = "auto";
			}
			for (const p of res.providers) {
				const k = keyOf(p);
				if (p.session && !sessions[k]) {
					sessions[k] = p.session;
					sessionHost[k] = hostOf(p);
				}
			}
			error = null;
		} catch (e) {
			// An older daemon has no route; render nothing rather than an error.
			available = false;
			providers = [];
			error = null;
			void e;
		} finally {
			loaded = true;
		}
	}

	async function pollPending(): Promise<void> {
		const pending = Object.entries(sessions).filter(([, s]) => s.status === "pending");
		if (pending.length === 0) return;
		let finished = false;
		for (const [k, s] of pending) {
			try {
				const next = await client.getOAuthLoginStatus(s.backendId, s.sessionId, sessionHost[k]);
				sessions[k] = next;
				if (next.status !== "pending") finished = true;
			} catch {
				/* keep the last state; retry on the next tick */
			}
		}
		if (finished) await load();
	}

	async function start(p: OAuthProviderInfo): Promise<void> {
		const k = keyOf(p);
		const host = hostOf(p);
		busy = k;
		error = null;
		pasteError[k] = null;
		try {
			const res = await client.startOAuthLogin(p.id, {
				...(p.provider === "chatgpt-oauth" && { captureHost: captureChoice }),
				...(host && { host }),
			});
			starts[k] = res;
			sessionHost[k] = host;
			sessions[k] = await client.getOAuthLoginStatus(p.id, res.sessionId, host);
			if (res.flow === "pkce") {
				pasteOpen[k] = !res.callbackListening;
				window.open(res.authorizeUrl, "_blank", "noopener");
			}
		} catch (e) {
			error = e instanceof Error ? e.message : "Could not start sign-in";
		} finally {
			busy = null;
		}
	}

	async function cancel(p: OAuthProviderInfo): Promise<void> {
		const k = keyOf(p);
		const s = sessions[k];
		if (!s) return;
		try {
			sessions[k] = await client.cancelOAuthLogin(p.id, s.sessionId, hostOf(p));
		} catch (e) {
			error = e instanceof Error ? e.message : "Could not cancel";
		}
	}

	async function submitPaste(p: OAuthProviderInfo): Promise<void> {
		const k = keyOf(p);
		const s = sessions[k];
		const url = (pasteValue[k] ?? "").trim();
		if (!s || !url) return;
		busy = k;
		pasteError[k] = null;
		try {
			sessions[k] = await client.completeOAuthLogin(p.id, s.sessionId, url, hostOf(p));
			pasteValue[k] = "";
			await load();
		} catch (e) {
			pasteError[k] = e instanceof Error ? e.message : "Could not complete sign-in";
		} finally {
			busy = null;
		}
	}

	async function copy(text: string, key: string): Promise<void> {
		try {
			await navigator.clipboard.writeText(text);
			copied = key;
			setTimeout(() => {
				if (copied === key) copied = null;
			}, 1500);
		} catch {
			/* clipboard unavailable: the text stays selectable */
		}
	}

	function formatExpiry(iso: string | undefined): string | null {
		if (!iso) return null;
		const d = new Date(iso);
		return Number.isNaN(d.getTime()) ? null : d.toLocaleString();
	}
</script>

{#if loaded && available}
	<section class="oauth" aria-label="OAuth providers">
		<div class="oauth-head">
			<h3 class="heading">OAuth providers</h3>
			<p class="muted">
				Sign in OAuth providers declared on this host or online peers. Tokens are stored on the
				declaring host.
			</p>
		</div>
		{#if error}
			<p class="error" role="alert">{error}</p>
		{/if}
		{#if captureHosts.length > 1 && providers.some((p) => p.provider === "chatgpt-oauth")}
			<div class="capture small">
				<span class="capture-label">ChatGPT callback host</span>
				<Select size="sm" bind:value={captureChoice} ariaLabel="Callback capture host">
					<option value="auto">Automatic</option>
					{#each captureHosts as h (h.siteId)}
						<option value={h.remote ? h.siteId : "local"}
							>{h.hostName}{h.remote ? "" : " (this server)"}</option
						>
					{/each}
				</Select>
			</div>
		{/if}
		{#each unreachable as h (h.siteId)}
			<p class="muted small unreachable">
				Could not list OAuth backends on {h.hostName}: {h.error}
			</p>
		{/each}
		{#if groupedProviders.length === 0}
			<p class="muted empty">
				No github-copilot or chatgpt-oauth backends are declared on this host or its online peers.
			</p>
		{/if}
		<ul class="providers">
			{#each groupedProviders as group (group.groupKey)}
				{@const p = group.representative}
				{@const k = keyOf(p)}
				{@const s = sessions[k]}
				{@const st = starts[k]}
				{@const allSignedIn = group.authenticatedCount === group.members.length}
				{@const expiry = formatExpiry(p.expiresAt)}
				<li
					class="provider"
					data-provider={group.provider}
					data-backend={p.id}
					data-host={p.host?.siteId}
				>
					<div class="row">
						<div class="provider-meta">
							<span class="kind">{PROVIDER_LABEL[group.provider]}</span>
							{#if group.host?.remote}
								<span class="host-pill" title="Declared on {group.host.hostName}"
									>on {group.host.hostName}</span
								>
							{/if}
							{#if group.members.length > 1}
								<span class="count-pill" title={group.members.map((m) => m.id).join(", ")}
									>{group.members.length} routes</span
								>
							{:else}
								<span class="id">{p.id}</span>
							{/if}
						</div>
						<div class="provider-status">
							<span
								class="auth"
								class:ok={allSignedIn}
								title={expiry ? `Token expires ${expiry}; refreshes automatically.` : undefined}
							>
								{allSignedIn
									? "Signed in"
									: group.authenticatedCount > 0
										? `${group.authenticatedCount}/${group.members.length} signed in`
										: "Not signed in"}
							</span>
							{#if p.accountLabel}
								<span class="account">{p.accountLabel}</span>
							{/if}
						</div>
						<span class="actions">
							{#if s?.status === "pending"}
								<Btn size="sm" variant="ghost" onclick={() => cancel(p)}>Cancel</Btn>
							{:else}
								<Btn
									size="sm"
									variant={allSignedIn ? "default" : "primary"}
									disabled={busy === k}
									onclick={() => start(p)}
								>
									{allSignedIn ? "Re-authenticate" : "Sign in"}
								</Btn>
							{/if}
						</span>
					</div>

					{#if s?.status === "pending" && st?.flow === "device_code"}
						<div class="flow device">
							<p>
								1. Open
								<a href={st.verificationUri} target="_blank" rel="noopener noreferrer"
									>{st.verificationUri}</a
								>
							</p>
							<p>
								2. Enter the code
								<code class="user-code">{st.userCode}</code>
								<Btn size="sm" variant="ghost" onclick={() => copy(st.userCode, `code-${k}`)}>
									{copied === `code-${k}` ? "Copied" : "Copy"}
								</Btn>
							</p>
							<p class="muted small status">Waiting for authorization…</p>
						</div>
					{:else if s?.status === "pending" && st?.flow === "pkce"}
						<div class="flow pkce">
							<p>
								A ChatGPT sign-in tab opened.
								<a href={st.authorizeUrl} target="_blank" rel="noopener noreferrer">Open it again</a
								>
							</p>
							{#if st.callbackListening && st.callbackHost?.remote}
								<p class="muted small status relay">
									Listening via {st.callbackHost.hostName} (localhost:1455). Finish signing in in the
									browser on that machine; it relays the sign-in back to bound.
								</p>
							{:else if st.callbackListening}
								<p class="muted small status">
									Waiting for the browser redirect to localhost:1455…
								</p>
							{:else}
								<p class="muted small status">
									{st.callbackError
										? `${st.callbackError}. Paste the redirect URL below.`
										: "The callback listener is not running here, so paste the redirect URL below."}
								</p>
							{/if}
							<details
								class="paste"
								open={pasteOpen[k] ?? false}
								ontoggle={(e) => (pasteOpen[k] = (e.currentTarget as HTMLDetailsElement).open)}
							>
								<summary>Paste the redirect URL</summary>
								<p class="muted small">
									After you sign in, the browser lands on a localhost:1455 page that may not load.
									Copy the full URL from its address bar and paste it here.
								</p>
								<div class="paste-row">
									<TextInput
										type="url"
										size="sm"
										mono
										fullWidth
										inputClass="paste-input"
										placeholder="http://localhost:1455/auth/callback?code=…&state=…"
										ariaLabel="Redirect URL"
										value={pasteValue[k] ?? ""}
										onchange={(v) => (pasteValue[k] = v)}
									/>
									<Btn
										size="sm"
										variant="primary"
										disabled={busy === k || !(pasteValue[k] ?? "").trim()}
										onclick={() => submitPaste(p)}>Complete</Btn
									>
								</div>
								{#if pasteError[k]}
									<p class="error small" role="alert">{pasteError[k]}</p>
								{/if}
							</details>
						</div>
					{/if}

					{#if s && s.status === "completed"}
						<p class="result ok small">
							Signed in{s.accountLabel ? ` as ${s.accountLabel}` : ""}.
						</p>
						{#if s.warning}
							<p class="result warn small">{s.warning}</p>
						{/if}
					{:else if s && s.status === "error"}
						<p class="result error small" role="alert">{s.error ?? "Sign-in failed."}</p>
					{:else if s && s.status === "cancelled"}
						<p class="result muted small">Sign-in cancelled.</p>
					{/if}
				</li>
			{/each}
		</ul>

		<details class="snippet" bind:open={snippetOpen}>
			<summary>Add another OAuth backend</summary>
			<p class="muted small">
				Declare a second account with its own token store, reload bound (SIGHUP or restart), then
				sign it in here.
			</p>
			<div class="snippet-controls">
				<div class="snippet-field">
					<span class="field-label">Provider</span>
					<Select size="sm" bind:value={snippetProvider} ariaLabel="Snippet provider">
						<option value="github-copilot">GitHub Copilot</option>
						<option value="chatgpt-oauth">ChatGPT</option>
					</Select>
				</div>
				<div class="snippet-field">
					<span class="field-label">Backend id</span>
					<TextInput
						size="sm"
						mono
						inputClass="snippet-id"
						bind:value={snippetId}
						ariaLabel="Backend id"
					/>
				</div>
			</div>
			<pre class="snippet-code">{snippet}</pre>
			<Btn size="sm" variant="ghost" onclick={() => copy(snippet, "snippet")}>
				{copied === "snippet" ? "Copied" : "Copy snippet"}
			</Btn>
		</details>
	</section>
{/if}

<style>
	.oauth {
		margin: 0;
		padding: 0;
	}
	.oauth-head .muted {
		margin: 0 0 8px;
	}
	.heading {
		margin: 0 0 4px;
		font-family: var(--font-display);
		font-size: 15px;
	}
	.providers {
		list-style: none;
		margin: 8px 0;
		padding: 0;
		border-top: 1px solid var(--rule-soft);
	}
	.provider {
		padding: 8px 0;
		border-bottom: 1px solid var(--rule-soft);
	}
	.row {
		display: flex;
		align-items: center;
		gap: 8px 12px;
		flex-wrap: wrap;
	}
	.provider-meta {
		display: inline-flex;
		align-items: center;
		gap: 8px;
		flex-wrap: wrap;
	}
	.provider-status {
		display: inline-flex;
		align-items: center;
		gap: 8px;
		flex-wrap: wrap;
	}
	.kind {
		font-family: var(--font-display);
		font-weight: 600;
		font-size: var(--text-sm);
		color: var(--ink);
	}
	.id {
		font-family: var(--font-mono, monospace);
		font-size: 12px;
		color: var(--ink-3);
	}
	.host-pill,
	.count-pill {
		padding: 1px 6px;
		font-family: var(--font-mono);
		font-size: 11px;
		color: var(--ink-3);
		border: 1px solid var(--rule-soft);
		background: var(--paper-2);
	}
	.account {
		color: var(--ink-2);
		font-size: 12px;
	}
	.auth {
		font-size: 12px;
		color: var(--ink-3);
	}
	.auth.ok {
		color: var(--ok, var(--ink));
	}
	.actions {
		margin-left: auto;
	}
	.flow {
		margin: 6px 0 0;
		padding: 6px 10px;
		border-left: 2px solid var(--accent);
	}
	.flow p {
		margin: 4px 0;
	}
	.user-code {
		font-size: 1.1em;
		letter-spacing: 0.08em;
		padding: 1px 6px;
		border: 1px solid var(--rule-soft);
		user-select: all;
	}
	.paste-row {
		display: flex;
		align-items: center;
		gap: 6px;
	}
	.capture {
		display: flex;
		align-items: center;
		flex-wrap: wrap;
		gap: 8px;
		margin: 8px 0;
	}
	.capture-label,
	.field-label {
		font-size: 12px;
		color: var(--ink-3);
	}
	.snippet {
		margin-top: 8px;
		font-size: var(--text-sm);
	}
	.snippet summary {
		cursor: pointer;
		color: var(--ink-3);
		font-size: 12px;
	}
	.snippet-controls {
		display: flex;
		flex-wrap: wrap;
		gap: 12px;
		margin: 6px 0;
		font-size: var(--text-sm);
	}
	.snippet-field {
		display: inline-flex;
		align-items: center;
		gap: 6px;
	}
	.snippet-code {
		padding: 8px;
		border: 1px solid var(--rule-soft);
		background: var(--paper-2);
		font-family: var(--font-mono);
		font-size: 12px;
		overflow-x: auto;
		user-select: all;
	}
	.small {
		font-size: 12px;
	}
	.muted {
		color: var(--ink-3);
		font-size: var(--text-sm);
	}
	.error {
		color: var(--err);
	}
	.warn {
		color: var(--warn);
	}
	.result {
		margin: 4px 0 0;
	}
	.result.ok {
		color: var(--ok, var(--ink));
	}
</style>
