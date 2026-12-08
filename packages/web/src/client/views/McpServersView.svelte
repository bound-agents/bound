<script lang="ts">
	import { LockKeyhole, ShieldAlert } from "lucide-svelte";
	import { onDestroy, onMount } from "svelte";
	import Page from "../components/Page.svelte";
	import SectionHeader from "../components/SectionHeader.svelte";
	import { client } from "../lib/bound";

	interface McpServerInfo {
		name?: string;
		title?: string;
		version?: string;
		description?: string;
		instructions?: string;
	}

	interface McpTool {
		name: string;
		description?: string;
		annotations: Record<string, boolean>;
		uiResourceUri?: string;
	}

	interface McpPrompt {
		name: string;
		description?: string;
	}

	interface McpResource {
		uri: string;
		name?: string;
		description?: string;
		mimeType?: string;
	}

	interface McpServerHost {
		site_id: string;
		host_name: string;
		online_at: string | null;
		has_capability_data: boolean;
	}

	interface McpDivergence {
		field: string;
		message: string;
	}

	interface McpServer {
		name: string;
		hosts: McpServerHost[];
		serverInfo?: McpServerInfo;
		tools: McpTool[];
		prompts?: McpPrompt[];
		resources?: McpResource[];
		divergence: McpDivergence[];
		/** `cluster` when registered in cluster_config (#492), else `local`. */
		source?: "cluster" | "local";
	}

	/** A cluster-registered remote MCP server (#492). Secrets surface as booleans only. */
	interface RemoteServer {
		name: string;
		url: string;
		allow_tools?: string[];
		confirm?: string[];
		auth?: { type: "oauth"; scopes?: string[]; client_id?: string };
		has_headers: boolean;
		has_client_secret: boolean;
	}

	type AuthMode = "none" | "headers" | "oauth";

	interface RemoteForm {
		name: string;
		url: string;
		authMode: AuthMode;
		headersJson: string;
		scopes: string;
		clientId: string;
		clientSecret: string;
		allowTools: string;
		confirm: string;
	}

	const emptyForm = (): RemoteForm => ({
		name: "",
		url: "",
		authMode: "none",
		headersJson: "",
		scopes: "",
		clientId: "",
		clientSecret: "",
		allowTools: "",
		confirm: "",
	});

	let remoteServers = $state<RemoteServer[]>([]);
	let formOpen = $state(false);
	let editing = $state<RemoteServer | null>(null);
	let form = $state<RemoteForm>(emptyForm());
	let formError = $state<string | null>(null);
	let saving = $state(false);

	async function loadRemote(): Promise<void> {
		try {
			remoteServers = (await client.listRemoteMcpServers()).servers;
		} catch {
			// Transient fetch failure — keep the last good snapshot.
		}
	}

	function openAdd(): void {
		editing = null;
		form = emptyForm();
		formError = null;
		formOpen = true;
	}

	function openEdit(remote: RemoteServer): void {
		editing = remote;
		form = {
			...emptyForm(),
			name: remote.name,
			url: remote.url,
			authMode: remote.auth ? "oauth" : remote.has_headers ? "headers" : "none",
			scopes: remote.auth?.scopes?.join(" ") ?? "",
			clientId: remote.auth?.client_id ?? "",
			allowTools: remote.allow_tools?.join(", ") ?? "",
			confirm: remote.confirm?.join(", ") ?? "",
		};
		formError = null;
		formOpen = true;
	}

	function closeForm(): void {
		formOpen = false;
		editing = null;
		form = emptyForm();
		formError = null;
	}

	function splitList(raw: string): string[] | undefined {
		const items = raw
			.split(/[\s,]+/)
			.map((item) => item.trim())
			.filter((item) => item.length > 0);
		return items.length > 0 ? items : undefined;
	}

	/** Build the write-only PUT body. Blank secret fields keep the stored credential. */
	function buildRemoteInput(): Record<string, unknown> {
		const input: Record<string, unknown> = { transport: "http", url: form.url.trim() };
		const allowTools = splitList(form.allowTools);
		if (allowTools) input.allow_tools = allowTools;
		const confirm = splitList(form.confirm);
		if (confirm) input.confirm = confirm;
		if (form.authMode === "headers") {
			if (form.headersJson.trim() !== "") {
				let parsed: unknown;
				try {
					parsed = JSON.parse(form.headersJson);
				} catch {
					throw new Error("Headers must be a JSON object of header names to string values.");
				}
				if (
					!parsed ||
					typeof parsed !== "object" ||
					Array.isArray(parsed) ||
					Object.values(parsed).some((v) => typeof v !== "string")
				) {
					throw new Error("Headers must be a JSON object of header names to string values.");
				}
				input.headers = parsed;
			} else if (!editing?.has_headers) {
				throw new Error("Enter the static headers as a JSON object.");
			}
		} else if (editing?.has_headers) {
			input.headers = {};
		}
		if (form.authMode === "oauth") {
			const auth: Record<string, unknown> = { type: "oauth" };
			const scopes = splitList(form.scopes);
			if (scopes) auth.scopes = scopes;
			if (form.clientId.trim()) auth.client_id = form.clientId.trim();
			if (form.clientSecret) {
				if (!auth.client_id) throw new Error("A client secret needs a client ID.");
				auth.client_secret = form.clientSecret;
			}
			input.auth = auth;
		}
		return input;
	}

	async function saveRemote(): Promise<void> {
		formError = null;
		const name = form.name.trim();
		if (!/^[a-z0-9][a-z0-9._-]*$/i.test(name)) {
			formError = "Name must start with a letter or digit and use only letters, digits, ., _, -.";
			return;
		}
		if (!form.url.trim()) {
			formError = "URL is required.";
			return;
		}
		let input: Record<string, unknown>;
		try {
			input = buildRemoteInput();
		} catch (e) {
			formError = e instanceof Error ? e.message : String(e);
			return;
		}
		saving = true;
		try {
			await client.putRemoteMcpServer(name, input as never);
			closeForm();
			await Promise.all([loadRemote(), loadServers()]);
		} catch (e) {
			formError = e instanceof Error ? e.message : String(e);
		} finally {
			saving = false;
		}
	}

	async function removeRemote(name: string): Promise<void> {
		if (!window.confirm(`Remove the cluster MCP server "${name}" and its stored credentials?`)) {
			return;
		}
		try {
			await client.deleteRemoteMcpServer(name);
			if (editing?.name === name) closeForm();
			await Promise.all([loadRemote(), loadServers()]);
		} catch (e) {
			formError = e instanceof Error ? e.message : String(e);
		}
	}

	function remoteAuthLabel(remote: RemoteServer): string {
		if (remote.auth) return remote.has_client_secret ? "OAuth (client secret set)" : "OAuth";
		return remote.has_headers ? "static headers" : "no auth";
	}

	let servers: McpServer[] = $state([]);
	let loading = $state(true);
	let expandedName = $state<string | null>(null);
	let pollInterval: ReturnType<typeof setInterval> | null = null;

	// Per-server MCP OAuth authorization state (MCP OAuth RFC §11, R-MO27c). A
	// pending challenge is an unmet demand the row surfaces as an Authorize
	// affordance (loopback: a live claim button; non-loopback: the CLI
	// instruction); a failed one shows the last failure reason.
	interface ServerChallenge {
		challengeId: string;
		serverName: string;
		scopeDemand: string;
		failureReason: string | null;
		status: string;
	}
	let challengesByServer = $state<Record<string, ServerChallenge>>({});
	let challengeLoopback = $state(false);
	let challengeCanResolve = $state(false);
	let claimState = $state<Record<string, "claiming" | { error: string }>>({});

	async function loadChallenges(): Promise<void> {
		try {
			const body = await client.listMcpChallengesByServer();
			challengesByServer = body.servers;
			challengeLoopback = body.loopback;
			challengeCanResolve = body.canResolve;
		} catch {
			// Transient fetch failure — keep the last good snapshot.
		}
	}

	async function authorize(challengeId: string): Promise<void> {
		claimState = { ...claimState, [challengeId]: "claiming" };
		try {
			const body = await client.claimMcpChallenge(challengeId);
			if (!body.authorizeUrl) throw new Error("claim returned no authorize URL");
			window.open(body.authorizeUrl, "_blank", "noopener");
			const { [challengeId]: _dropped, ...rest } = claimState;
			claimState = rest;
		} catch (e) {
			claimState = {
				...claimState,
				[challengeId]: { error: e instanceof Error ? e.message : String(e) },
			};
		}
	}

	async function loadServers(): Promise<void> {
		try {
			servers = (await client.listMcpServers<McpServer>()).servers;
		} catch {
			// Transient fetch failure — keep the last good snapshot.
		}
		loading = false;
	}

	const handleChallengesUpdated = () => {
		void loadChallenges();
		void loadServers();
	};

	onMount(() => {
		loadServers();
		loadRemote();
		loadChallenges();
		client.on("mcp_challenges:updated", handleChallengesUpdated);
		pollInterval = setInterval(() => {
			loadServers();
			loadChallenges();
		}, 30000);
	});

	onDestroy(() => {
		client.off("mcp_challenges:updated", handleChallengesUpdated);
		if (pollInterval !== null) clearInterval(pollInterval);
	});

	function toggleExpanded(name: string): void {
		expandedName = expandedName === name ? null : name;
	}

	function formatLastSeen(onlineAt: string | null): string {
		if (!onlineAt) return "never seen";
		const date = new Date(onlineAt);
		if (Number.isNaN(date.getTime())) return "never seen";
		return `last seen ${date.toLocaleString()}`;
	}

	/**
	 * Hosts that pre-date full capability capture only report tools that
	 * declared annotation hints; hosts on current code report the complete
	 * surface (serverInfo, tools, prompts, resources).
	 */
	function hasCapabilityData(server: McpServer): boolean {
		return (
			server.serverInfo !== undefined ||
			server.prompts !== undefined ||
			server.resources !== undefined
		);
	}

	function serverSummary(server: McpServer): string {
		const parts: string[] = [];
		const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;
		if (hasCapabilityData(server)) {
			parts.push(plural(server.tools.length, "tool"));
			if (server.prompts !== undefined) parts.push(plural(server.prompts.length, "prompt"));
			if (server.resources !== undefined) parts.push(plural(server.resources.length, "resource"));
		} else if (server.tools.length > 0) {
			parts.push(`${plural(server.tools.length, "annotated tool")}`);
		} else {
			parts.push("no capability data");
		}
		parts.push(plural(server.hosts.length, "host"));
		return parts.join(" · ");
	}

	/**
	 * Render the MCP-spec annotation hints as readable chips. Both polarities
	 * are informative (an explicit `idempotentHint: false` is a real signal),
	 * so present hints always render; absent hints render nothing.
	 */
	function annotationChips(annotations: Record<string, boolean>): Array<{
		text: string;
		tone: "safe" | "caution" | "neutral";
	}> {
		const chips: Array<{ text: string; tone: "safe" | "caution" | "neutral" }> = [];
		if (annotations.readOnlyHint !== undefined) {
			chips.push(
				annotations.readOnlyHint
					? { text: "read-only", tone: "safe" }
					: { text: "writes", tone: "caution" },
			);
		}
		if (annotations.destructiveHint !== undefined) {
			chips.push(
				annotations.destructiveHint
					? { text: "destructive", tone: "caution" }
					: { text: "non-destructive", tone: "safe" },
			);
		}
		if (annotations.idempotentHint !== undefined) {
			chips.push(
				annotations.idempotentHint
					? { text: "idempotent", tone: "safe" }
					: { text: "non-idempotent", tone: "neutral" },
			);
		}
		return chips;
	}
</script>

<Page>
	{#snippet children()}
		<SectionHeader number={6} title="MCP Servers" subtitle="Cluster tool inventory" />

		<section class="remote" aria-label="Cluster-registered MCP servers">
			<div class="remote-head">
				<h3 class="subsection">Cluster-registered servers</h3>
				{#if !formOpen}
					<button type="button" class="add-button" onclick={openAdd}>Add server</button>
				{/if}
			</div>
			{#if remoteServers.length === 0 && !formOpen}
				<p class="detail-note">
					No cluster-registered servers. Servers added here connect on every host.
				</p>
			{/if}
			{#each remoteServers as remote (remote.name)}
				<div class="remote-row">
					<span class="server-name">{remote.name}</span>
					<span class="remote-url">{remote.url}</span>
					<span class="remote-auth">{remoteAuthLabel(remote)}</span>
					<button type="button" class="link-button" onclick={() => openEdit(remote)}>Edit</button>
					<button
						type="button"
						class="link-button danger"
						onclick={() => removeRemote(remote.name)}
					>
						Remove
					</button>
				</div>
			{/each}

			{#if formOpen}
				<form
					class="remote-form"
					onsubmit={(e) => {
						e.preventDefault();
						void saveRemote();
					}}
				>
					<label>
						Name
						<input
							name="name"
							bind:value={form.name}
							disabled={editing !== null}
							autocomplete="off"
							required
						/>
					</label>
					<label>
						URL
						<input name="url" type="url" bind:value={form.url} autocomplete="off" required />
					</label>
					<label>
						Authentication
						<select name="authMode" bind:value={form.authMode}>
							<option value="none">None</option>
							<option value="headers">Static headers</option>
							<option value="oauth">OAuth</option>
						</select>
					</label>
					{#if form.authMode === "headers"}
						<label>
							Headers (JSON, write-only)
							<textarea
								name="headers"
								bind:value={form.headersJson}
								placeholder={editing?.has_headers
									? "Stored — leave blank to keep"
									: '{"Authorization": "Bearer …"}'}></textarea>
						</label>
					{:else if form.authMode === "oauth"}
						<label>
							Scopes
							<input name="scopes" bind:value={form.scopes} autocomplete="off" />
						</label>
						<label>
							Client ID
							<input name="clientId" bind:value={form.clientId} autocomplete="off" />
						</label>
						<label>
							Client secret (write-only)
							<input
								name="clientSecret"
								type="password"
								bind:value={form.clientSecret}
								autocomplete="new-password"
								placeholder={editing?.has_client_secret ? "Stored — leave blank to keep" : ""}
							/>
						</label>
					{/if}
					<label>
						Allowed tools (comma-separated, optional)
						<input name="allowTools" bind:value={form.allowTools} autocomplete="off" />
					</label>
					<label>
						Tools needing confirmation (comma-separated, optional)
						<input name="confirm" bind:value={form.confirm} autocomplete="off" />
					</label>
					{#if formError}
						<p class="auth-error" role="alert">{formError}</p>
					{/if}
					<div class="form-actions">
						<button type="submit" class="add-button" disabled={saving}>
							{saving ? "Saving…" : editing ? "Save changes" : "Register"}
						</button>
						<button type="button" class="link-button" onclick={closeForm}>Cancel</button>
					</div>
				</form>
			{/if}
		</section>

		{#if loading}
			<div class="state">
				<p>Loading MCP servers…</p>
			</div>
		{:else if servers.length === 0}
			<div class="state">
				<p>No MCP servers connected anywhere in the cluster.</p>
			</div>
		{:else}
			<div class="server-list">
				{#each servers as server (server.name)}
					{@const expanded = expandedName === server.name}
					<div class="server" class:expanded>
						<button class="server-row" onclick={() => toggleExpanded(server.name)}>
							<span class="server-title">
								<span class="server-name">{server.name}</span>
								{#if server.source === "cluster"}
									<span class="cluster-badge" title="Registered for the whole cluster">cluster</span
									>
								{/if}
								{#if server.serverInfo?.version}
									<span class="server-version">{server.serverInfo.version}</span>
								{/if}
								{#if server.divergence.length > 0}
									<span
										class="divergence-badge"
										title="Hosts disagree about this server's capabilities"
									>
										⚠ divergent
									</span>
								{/if}
								{#if challengesByServer[server.name]?.status === "pending"}
									<span class="auth-badge pending" title="This server needs OAuth authorization">
										<LockKeyhole size={12} aria-hidden="true" /> needs authorization
									</span>
								{:else if challengesByServer[server.name]?.status === "failed"}
									<span
										class="auth-badge failed"
										title="The last OAuth authorization attempt failed"
									>
										<ShieldAlert size={12} aria-hidden="true" /> authorization failed
									</span>
								{/if}
							</span>
							<span class="server-meta">
								{serverSummary(server)}
								<span class="chevron">{expanded ? "▾" : "▸"}</span>
							</span>
						</button>

						{#if expanded}
							<div class="server-detail">
								{#if challengesByServer[server.name]}
									{@const ch = challengesByServer[server.name]}
									<div class="auth-affordance" class:failed={ch.status === "failed"}>
										<p class="auth-line">
											{#if ch.status === "failed"}
												The last authorization attempt failed{ch.failureReason
													? `: ${ch.failureReason}`
													: "."}
											{:else if ch.scopeDemand}
												This server needs authorization. Scopes: <code>{ch.scopeDemand}</code>
											{:else}
												This server needs authorization before its tools can run.
											{/if}
										</p>
										{#if challengeLoopback && challengeCanResolve}
											<button
												type="button"
												class="auth-button"
												onclick={() => authorize(ch.challengeId)}
												disabled={claimState[ch.challengeId] === "claiming"}
											>
												{claimState[ch.challengeId] === "claiming" ? "Opening…" : "Authorize"}
											</button>
										{:else}
											<div class="auth-cli">
												Resolve from a local session:
												<code>bound login --challenge {ch.challengeId}</code>
											</div>
										{/if}
										{#if claimState[ch.challengeId] && typeof claimState[ch.challengeId] === "object"}
											<p class="auth-error">
												{(claimState[ch.challengeId] as { error: string }).error}
											</p>
										{/if}
									</div>
								{/if}
								<h3 class="subsection">Available on</h3>
								<div class="host-chips">
									{#each server.hosts as host (host.site_id)}
										<span
											class="host-chip"
											class:partial={!host.has_capability_data}
											title={formatLastSeen(host.online_at)}
										>
											{host.host_name}
											{#if !host.has_capability_data}
												<span class="partial-tag">partial inventory</span>
											{/if}
										</span>
									{/each}
								</div>
								{#if server.hosts.some((h) => !h.has_capability_data)}
									<p class="detail-note">
										Hosts with partial inventory run an older build and are excluded from divergence
										checks.
									</p>
								{/if}

								{#if server.divergence.length > 0}
									<h3 class="subsection">Divergence warnings</h3>
									{#each server.divergence as warning (warning.field)}
										<div class="warning">
											<span class="warning-field">{warning.field}</span>
											<span class="warning-message">{warning.message}</span>
										</div>
									{/each}
								{/if}

								{#if server.serverInfo}
									{@const info = server.serverInfo}
									<div class="server-info">
										{#if info.title || info.name}
											<div class="info-identity">
												<span class="info-title">{info.title ?? info.name}</span>
												{#if info.title && info.name && info.title !== info.name}
													<span class="info-impl">{info.name}</span>
												{/if}
												{#if info.version}
													<span class="info-impl">{info.version}</span>
												{/if}
											</div>
										{/if}
										{#if info.description}
											<p class="info-desc">{info.description}</p>
										{/if}
										{#if info.instructions}
											<details class="info-instructions">
												<summary>Instructions to agents</summary>
												<p>{info.instructions}</p>
											</details>
										{/if}
									</div>
								{/if}

								<h3 class="subsection">Tools</h3>
								{#if server.tools.length === 0}
									{#if hasCapabilityData(server)}
										<p class="detail-empty">This server exposes no tools.</p>
									{:else}
										<p class="detail-empty">
											No capability data available (hosts may be on an older build).
										</p>
									{/if}
								{:else}
									{#each server.tools as tool (tool.name)}
										<div class="tool">
											<div class="tool-main">
												<span class="tool-name">{tool.name}</span>
												{#if tool.description}
													<span class="item-desc">{tool.description}</span>
												{/if}
											</div>
											<span class="chips">
												{#if tool.uiResourceUri}
													<span class="chip app" title={tool.uiResourceUri}>MCP App</span>
												{/if}
												{#each annotationChips(tool.annotations) as chip}
													<span class="chip {chip.tone}">{chip.text}</span>
												{/each}
											</span>
										</div>
									{/each}
								{/if}

								{#if server.prompts !== undefined}
									<h3 class="subsection">Prompts</h3>
									{#if server.prompts.length === 0}
										<p class="detail-empty">This server exposes no prompts.</p>
									{:else}
										{#each server.prompts as prompt (prompt.name)}
											<div class="tool">
												<div class="tool-main">
													<span class="tool-name">{prompt.name}</span>
													{#if prompt.description}
														<span class="item-desc">{prompt.description}</span>
													{/if}
												</div>
											</div>
										{/each}
									{/if}
								{/if}

								{#if server.resources !== undefined}
									<h3 class="subsection">Resources</h3>
									{#if server.resources.length === 0}
										<p class="detail-empty">This server exposes no resources.</p>
									{:else}
										{#each server.resources as resource (resource.uri)}
											<div class="tool">
												<div class="tool-main">
													<span class="tool-name">{resource.name ?? resource.uri}</span>
													{#if resource.name}
														<span class="resource-uri">{resource.uri}</span>
													{/if}
													{#if resource.description}
														<span class="item-desc">{resource.description}</span>
													{/if}
												</div>
												{#if resource.mimeType}
													<span class="chips">
														<span class="chip neutral">{resource.mimeType}</span>
													</span>
												{/if}
											</div>
										{/each}
									{/if}
								{/if}
							</div>
						{/if}
					</div>
				{/each}
			</div>
		{/if}
	{/snippet}
</Page>

<style>
	.remote {
		margin-bottom: 1.5rem;
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
	}

	.remote-head {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 1rem;
	}

	.remote-row {
		display: flex;
		align-items: center;
		gap: 0.75rem;
		flex-wrap: wrap;
		padding: 0.5rem 0.75rem;
		border: 1px solid var(--border, rgba(255, 255, 255, 0.12));
		border-radius: 4px;
	}

	.remote-url {
		flex: 1;
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		opacity: 0.75;
		font-family: var(--font-mono, monospace);
		font-size: 0.85em;
	}

	.remote-auth {
		font-size: 0.85em;
		opacity: 0.75;
	}

	.remote-form {
		display: grid;
		gap: 0.6rem;
		max-width: 36rem;
	}

	.remote-form label {
		display: grid;
		gap: 0.25rem;
		font-size: 0.85em;
	}

	.remote-form input,
	.remote-form select,
	.remote-form textarea {
		font: inherit;
		padding: 0.35rem 0.5rem;
	}

	.remote-form textarea {
		min-height: 4.5rem;
		font-family: var(--font-mono, monospace);
	}

	.form-actions {
		display: flex;
		gap: 0.75rem;
		align-items: center;
	}

	.add-button {
		font: inherit;
		font-size: 0.85em;
		padding: 0.3rem 0.75rem;
		cursor: pointer;
	}

	.link-button {
		background: none;
		border: none;
		padding: 0;
		cursor: pointer;
		color: inherit;
		text-decoration: underline;
		font: inherit;
		font-size: 0.85em;
	}

	.link-button.danger {
		color: var(--danger, #e06c75);
	}

	.cluster-badge {
		font-size: 0.7em;
		padding: 0.05rem 0.4rem;
		border-radius: 999px;
		border: 1px solid currentColor;
		opacity: 0.8;
		text-transform: lowercase;
	}

	.state {
		padding: 48px 0;
		text-align: center;
		color: var(--ink-3);
	}

	.server-list {
		display: flex;
		flex-direction: column;
		gap: 8px;
	}

	.server {
		border: 1px solid var(--rule-soft);
		background: var(--paper-2);
	}

	.server-row {
		display: flex;
		justify-content: space-between;
		align-items: center;
		width: 100%;
		padding: 12px 16px;
		background: none;
		border: none;
		cursor: pointer;
		font: inherit;
		color: var(--ink);
		text-align: left;
	}

	.server-row:hover {
		background: rgba(26, 24, 20, 0.04);
	}

	.server-title {
		display: flex;
		align-items: baseline;
		gap: 8px;
	}

	.server-name {
		font-family: var(--font-display);
		font-size: 14px;
		font-weight: 600;
	}

	.server-version {
		font-size: 11px;
		color: var(--ink-3);
	}

	.divergence-badge {
		font-size: 10px;
		text-transform: uppercase;
		letter-spacing: 0.04em;
		padding: 2px 6px;
		border: 1px solid color-mix(in srgb, #b3261e 40%, transparent);
		color: #b3261e;
	}

	.auth-badge {
		font-size: 10px;
		text-transform: uppercase;
		letter-spacing: 0.04em;
		padding: 2px 6px;
		border: 1px solid currentColor;
	}

	.auth-badge.pending {
		color: var(--accent-2, #b26a00);
		border-color: color-mix(in srgb, var(--accent, #b26a00) 50%, transparent);
	}

	.auth-badge.failed {
		color: #b3261e;
		border-color: color-mix(in srgb, #b3261e 40%, transparent);
	}

	.auth-affordance {
		display: flex;
		flex-direction: column;
		gap: 6px;
		padding: 8px 10px;
		margin-bottom: 4px;
		border: 1px solid color-mix(in srgb, var(--accent, #b26a00) 40%, transparent);
		background: color-mix(in srgb, var(--accent, #b26a00) 6%, transparent);
	}

	.auth-affordance.failed {
		border-color: color-mix(in srgb, #b3261e 40%, transparent);
		background: color-mix(in srgb, #b3261e 6%, transparent);
	}

	.auth-line {
		margin: 0;
		font-size: 12px;
		color: var(--ink-2);
	}

	.auth-button {
		align-self: flex-start;
		font: inherit;
		font-size: 12px;
		padding: 4px 12px;
		cursor: pointer;
		border: 1px solid var(--accent, #b26a00);
		background: none;
		color: var(--accent-2, #b26a00);
	}

	.auth-button:disabled {
		opacity: 0.6;
		cursor: default;
	}

	.auth-cli {
		font-size: 11px;
		color: var(--ink-3);
	}

	.auth-cli code,
	.auth-line code {
		font-family: var(--font-mono, monospace);
	}

	.auth-error {
		margin: 0;
		font-size: 12px;
		color: #b3261e;
	}

	.server-meta {
		font-size: 12px;
		color: var(--ink-3);
		display: flex;
		align-items: center;
		gap: 8px;
	}

	.chevron {
		font-size: 10px;
	}

	.server-detail {
		border-top: 1px solid var(--rule-soft);
		padding: 8px 16px 12px;
		display: flex;
		flex-direction: column;
		gap: 6px;
	}

	.host-chips {
		display: flex;
		flex-wrap: wrap;
		gap: 6px;
	}

	.host-chip {
		display: inline-flex;
		align-items: baseline;
		gap: 6px;
		font-size: 12px;
		color: var(--ink-2);
		padding: 2px 8px;
		border: 1px solid var(--rule-soft);
	}

	.host-chip.partial {
		border-style: dashed;
	}

	.partial-tag {
		font-size: 10px;
		text-transform: uppercase;
		letter-spacing: 0.04em;
		color: var(--ink-3);
	}

	.detail-note {
		font-size: 11px;
		color: var(--ink-3);
		margin: 2px 0 0;
	}

	.warning {
		display: flex;
		align-items: baseline;
		gap: 8px;
		padding: 6px 10px;
		border: 1px solid color-mix(in srgb, #b3261e 40%, transparent);
		background: color-mix(in srgb, #b3261e 6%, transparent);
	}

	.warning-field {
		font-size: 10px;
		text-transform: uppercase;
		letter-spacing: 0.04em;
		color: #b3261e;
		flex-shrink: 0;
	}

	.warning-message {
		font-size: 12px;
		color: var(--ink-2);
		overflow-wrap: anywhere;
	}

	.server-info {
		display: flex;
		flex-direction: column;
		gap: 4px;
		padding: 4px 0 8px;
		border-bottom: 1px solid var(--rule-soft);
	}

	.info-identity {
		display: flex;
		align-items: baseline;
		gap: 8px;
	}

	.info-title {
		font-family: var(--font-display);
		font-size: 13px;
		font-weight: 600;
		color: var(--ink);
	}

	.info-impl {
		font-size: 11px;
		color: var(--ink-3);
	}

	.info-desc {
		font-size: 12px;
		color: var(--ink-2);
		margin: 0;
	}

	.info-instructions {
		font-size: 12px;
		color: var(--ink-2);
	}

	.info-instructions summary {
		cursor: pointer;
		font-size: 11px;
		color: var(--ink-3);
		text-transform: uppercase;
		letter-spacing: 0.04em;
	}

	.info-instructions p {
		margin: 4px 0 0;
		white-space: pre-wrap;
	}

	.subsection {
		font-size: 11px;
		font-weight: 600;
		text-transform: uppercase;
		letter-spacing: 0.06em;
		color: var(--ink-3);
		margin: 8px 0 0;
	}

	.detail-empty {
		font-size: 12px;
		color: var(--ink-3);
		margin: 4px 0 0;
	}

	.tool {
		display: flex;
		justify-content: space-between;
		align-items: flex-start;
		gap: 12px;
		padding: 4px 0;
	}

	.tool-main {
		display: flex;
		flex-direction: column;
		gap: 2px;
		min-width: 0;
	}

	.tool-name {
		font-family: var(--font-mono, monospace);
		font-size: 12px;
		color: var(--ink-2);
		overflow-wrap: anywhere;
	}

	.resource-uri {
		font-family: var(--font-mono, monospace);
		font-size: 11px;
		color: var(--ink-3);
		overflow-wrap: anywhere;
	}

	.item-desc {
		font-size: 12px;
		color: var(--ink-3);
		overflow-wrap: anywhere;
	}

	.chips {
		display: flex;
		gap: 6px;
		flex-shrink: 0;
	}

	.chip {
		font-size: 10px;
		text-transform: uppercase;
		letter-spacing: 0.04em;
		padding: 2px 6px;
		border: 1px solid var(--rule-soft);
		color: var(--ink-2);
	}

	.chip.safe {
		border-color: color-mix(in srgb, var(--accent) 40%, transparent);
		color: var(--accent-2);
	}

	.chip.caution {
		border-color: color-mix(in srgb, #b3261e 40%, transparent);
		color: #b3261e;
	}
</style>
