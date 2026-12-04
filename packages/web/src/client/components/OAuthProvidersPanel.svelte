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

	const POLL_MS = 2_000;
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
			if (
				captureChoice !== "auto" &&
				captureChoice !== "local" &&
				!captureHosts.some((h) => h.siteId === captureChoice)
			) {
				captureChoice = "auto";
			}
			for (const p of res.providers) {
				if (p.session && !sessions[p.id]) sessions[p.id] = p.session;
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
		const pending = Object.values(sessions).filter((s) => s.status === "pending");
		if (pending.length === 0) return;
		let finished = false;
		for (const s of pending) {
			try {
				const next = await client.getOAuthLoginStatus(s.backendId, s.sessionId);
				sessions[s.backendId] = next;
				if (next.status !== "pending") finished = true;
			} catch {
				/* keep the last state; retry on the next tick */
			}
		}
		if (finished) await load();
	}

	async function start(p: OAuthProviderInfo): Promise<void> {
		busy = p.id;
		error = null;
		pasteError[p.id] = null;
		try {
			const res = await client.startOAuthLogin(
				p.id,
				p.provider === "chatgpt-oauth" ? { captureHost: captureChoice } : {},
			);
			starts[p.id] = res;
			sessions[p.id] = await client.getOAuthLoginStatus(p.id, res.sessionId);
			if (res.flow === "pkce") {
				pasteOpen[p.id] = !res.callbackListening;
				window.open(res.authorizeUrl, "_blank", "noopener");
			}
		} catch (e) {
			error = e instanceof Error ? e.message : "Could not start sign-in";
		} finally {
			busy = null;
		}
	}

	async function cancel(p: OAuthProviderInfo): Promise<void> {
		const s = sessions[p.id];
		if (!s) return;
		try {
			sessions[p.id] = await client.cancelOAuthLogin(p.id, s.sessionId);
		} catch (e) {
			error = e instanceof Error ? e.message : "Could not cancel";
		}
	}

	async function submitPaste(p: OAuthProviderInfo): Promise<void> {
		const s = sessions[p.id];
		const url = (pasteValue[p.id] ?? "").trim();
		if (!s || !url) return;
		busy = p.id;
		pasteError[p.id] = null;
		try {
			sessions[p.id] = await client.completeOAuthLogin(p.id, s.sessionId, url);
			pasteValue[p.id] = "";
			await load();
		} catch (e) {
			pasteError[p.id] = e instanceof Error ? e.message : "Could not complete sign-in";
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
			Sign in the OAuth backends declared in this host's model_backends config. Tokens are written
			to each backend's token store on this host.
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
		{#if providers.length === 0}
			<p class="muted empty">
				No github-copilot or chatgpt-oauth backends are declared on this host.
			</p>
		{/if}
		<ul class="providers">
			{#each providers as p (p.id)}
				{@const s = sessions[p.id]}
				{@const st = starts[p.id]}
				<li class="provider" data-backend={p.id}>
					<div class="row">
						<span class="id">{p.id}</span>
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
									disabled={busy === p.id}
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
								<Btn size="sm" variant="ghost" onclick={() => copy(st.userCode, `code-${p.id}`)}>
									{copied === `code-${p.id}` ? "Copied" : "Copy"}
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
									browser on that machine; it relays the sign-in back here.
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
								open={pasteOpen[p.id] ?? false}
								ontoggle={(e) => (pasteOpen[p.id] = (e.currentTarget as HTMLDetailsElement).open)}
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
										value={pasteValue[p.id] ?? ""}
										oninput={(e) =>
											(pasteValue[p.id] = (e.currentTarget as HTMLInputElement).value)}
									/>
									<Btn
										size="sm"
										variant="primary"
										disabled={busy === p.id || !(pasteValue[p.id] ?? "").trim()}
										onclick={() => submitPaste(p)}>Complete</Btn
									>
								</div>
								{#if pasteError[p.id]}
									<p class="error small" role="alert">{pasteError[p.id]}</p>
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
