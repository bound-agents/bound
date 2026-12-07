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
	import Btn from "./Btn.svelte";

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

	let providers = $state<OAuthProviderInfo[]>([]);
	let available = $state(false);
	let loaded = $state(false);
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
	let unreachable = $state<Array<{ siteId: string; hostName: string; error: string }>>([]);
	/** Where a ChatGPT callback can be caught; more than one means peers are online. */
	let captureHosts = $state<OAuthCaptureHost[]>([]);
	/** `auto`, `local`, or a peer site id. */
	let captureChoice = $state("auto");

	let snippetOpen = $state(false);
	let snippetProvider = $state<OAuthProviderKind>("github-copilot");
	let snippetId = $state("copilot-2");
	const snippet = $derived(buildSnippet(snippetProvider, snippetId.trim() || "my-backend"));

	function buildSnippet(provider: OAuthProviderKind, id: string): string {
		const file = `${id}-auth.json`;
		return [
			"// config/model_backends.js — add to the existing `backends` array",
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

	async function load(): Promise<void> {
		try {
			const res = await client.listOAuthProviders();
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
		<h2 class="heading">OAuth providers</h2>
		<p class="muted">
			Sign in the OAuth backends declared in the model_backends config of this host or any online
			peer. Tokens are written to the backend's token store on the host that declares it.
		</p>
		{#if error}
			<p class="error" role="alert">{error}</p>
		{/if}
		{#if captureHosts.length > 1 && providers.some((p) => p.provider === "chatgpt-oauth")}
			<label class="capture small">
				Catch the ChatGPT localhost:1455 redirect on
				<select bind:value={captureChoice} aria-label="Callback capture host">
					<option value="auto">Automatic</option>
					{#each captureHosts as h (h.siteId)}
						<option value={h.remote ? h.siteId : "local"}
							>{h.hostName}{h.remote ? "" : " (this server)"}</option
						>
					{/each}
				</select>
			</label>
			<p class="muted small">
				Pick the host your browser runs on; it relays the sign-in back to this server.
			</p>
		{/if}
		{#each unreachable as h (h.siteId)}
			<p class="muted small unreachable">
				Could not list OAuth backends on {h.hostName}: {h.error}
			</p>
		{/each}
		{#if providers.length === 0}
			<p class="muted empty">
				No github-copilot or chatgpt-oauth backends are declared on this host or its online peers.
			</p>
		{/if}
		<ul class="providers">
			{#each providers as p (keyOf(p))}
				{@const k = keyOf(p)}
				{@const s = sessions[k]}
				{@const st = starts[k]}
				<li class="provider" data-backend={p.id} data-host={p.host?.siteId}>
					<div class="row">
						<span class="id">{p.id}</span>
						{#if p.host?.remote}
							<span class="host" title="Declared on {p.host.hostName}">on {p.host.hostName}</span>
						{/if}
						<span class="kind">{PROVIDER_LABEL[p.provider]}</span>
						<span class="auth" class:ok={p.authenticated}>
							{p.authenticated ? "Signed in" : "Not signed in"}
						</span>
						{#if p.accountLabel}
							<span class="account">{p.accountLabel}</span>
						{/if}
						<span class="actions">
							{#if s?.status === "pending"}
								<Btn size="sm" variant="ghost" onclick={() => cancel(p)}>Cancel</Btn>
							{:else}
								<Btn
									size="sm"
									variant={p.authenticated ? "default" : "primary"}
									disabled={busy === k}
									onclick={() => start(p)}
								>
									{p.authenticated ? "Re-authenticate" : "Sign in"}
								</Btn>
							{/if}
						</span>
					</div>
					{#if p.authenticated && formatExpiry(p.expiresAt)}
						<p class="muted small">
							Access token expires {formatExpiry(p.expiresAt)}; it refreshes automatically.
						</p>
					{/if}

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
									<input
										class="paste-input"
										type="url"
										placeholder="http://localhost:1455/auth/callback?code=…&state=…"
										aria-label="Redirect URL"
										value={pasteValue[k] ?? ""}
										oninput={(e) => (pasteValue[k] = (e.currentTarget as HTMLInputElement).value)}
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
				<label>
					Provider
					<select bind:value={snippetProvider} aria-label="Snippet provider">
						<option value="github-copilot">GitHub Copilot</option>
						<option value="chatgpt-oauth">ChatGPT</option>
					</select>
				</label>
				<label>
					Backend id
					<input class="snippet-id" type="text" bind:value={snippetId} aria-label="Backend id" />
				</label>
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
		margin: 16px 0;
		padding: 12px 0;
		border-top: 1px solid var(--rule-soft);
	}
	.heading {
		margin: 0 0 4px;
		font-size: var(--text-md, 15px);
	}
	.providers {
		list-style: none;
		margin: 8px 0;
		padding: 0;
	}
	.provider {
		padding: 8px 0;
		border-bottom: 1px solid var(--rule-soft);
	}
	.row {
		display: flex;
		align-items: center;
		gap: 10px;
		flex-wrap: wrap;
	}
	.id {
		font-family: var(--font-mono, monospace);
		font-weight: 600;
	}
	.kind,
	.host,
	.account {
		color: var(--ink-2);
		font-size: var(--text-sm);
	}
	.auth {
		font-size: var(--text-sm);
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
		gap: 6px;
	}
	.paste-input,
	.snippet-id {
		flex: 1;
		min-width: 0;
		font-family: var(--font-mono, monospace);
		font-size: var(--text-sm);
	}
	.capture {
		display: flex;
		align-items: center;
		gap: 8px;
		margin: 8px 0 2px;
	}
	.snippet-controls {
		display: flex;
		gap: 12px;
		margin: 6px 0;
		font-size: var(--text-sm);
	}
	.snippet-code {
		padding: 8px;
		border: 1px solid var(--rule-soft);
		font-size: var(--text-sm);
		overflow-x: auto;
		user-select: all;
	}
	.small {
		font-size: var(--text-sm);
	}
	.muted {
		color: var(--ink-3);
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
