<script lang="ts">
	import { LockKeyhole, RefreshCw, ShieldAlert } from "lucide-svelte";
	import { onDestroy, onMount } from "svelte";
	import Btn from "../components/Btn.svelte";
	import LoadingState from "../components/LoadingState.svelte";
	import Page from "../components/Page.svelte";
	import SectionHeader from "../components/SectionHeader.svelte";
	import TicketTab from "../components/TicketTab.svelte";
	import { client } from "../lib/bound";
	import { requestMcpAppsRefresh } from "../lib/mcp-apps-refresh";
	import { fetchCached, peekCache, setCache } from "../lib/swr-cache";

	/** Mounted inside a tab shell: render a compact panel toolbar, not page chrome. */
	let { embedded = false }: { embedded?: boolean } = $props();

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
		/** Operator disabled this tool cluster-wide (#513). */
		disabled?: boolean;
		title?: string;
		hasOutputSchema?: boolean;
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

	interface McpResourceTemplate {
		uriTemplate: string;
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
		resourceTemplates?: McpResourceTemplate[];
		divergence: McpDivergence[];
		/**
		 * `cluster` for a remote registration (#492), `bms` for a BMS-jailed server
		 * (#467), `builtin` for a server that ships with bound (#167), else `local`.
		 */
		source?: "cluster" | "bms" | "local" | "builtin";
		/** False when the operator switched the server off cluster-wide (#167). */
		enabled?: boolean;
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
		/** Last write to the cluster_config registration row (ISO 8601). */
		modified_at?: string;
	}

	/**
	 * `auto` registers name + URL only: a no-auth upstream connects directly and
	 * an OAuth upstream's 401 drives discovery plus an authorization prompt.
	 */
	type AuthMode = "auto" | "headers" | "oauth";

	interface HeaderRow {
		key: string;
		value: string;
	}

	interface RemoteForm {
		name: string;
		url: string;
		authMode: AuthMode;
		headers: HeaderRow[];
		scopes: string;
		clientId: string;
		clientSecret: string;
		allowTools: string;
		confirm: string;
	}

	const emptyForm = (): RemoteForm => ({
		name: "",
		url: "",
		authMode: "auto",
		headers: [{ key: "", value: "" }],
		scopes: "",
		clientId: "",
		clientSecret: "",
		allowTools: "",
		confirm: "",
	});

	const cachedRemote = peekCache<{ servers: RemoteServer[] }>("mcp:remote");
	let remoteServers = $state<RemoteServer[]>(cachedRemote?.servers ?? []);

	/** A BMS-jailed local MCP server (#467): runs in the unkernel guest on each host. */
	interface BmsServer {
		name: string;
		command: string;
		args: string[];
		cwd: string;
		network: "deny" | "allow";
		env_keys: string[];
		connection: "connected" | "idle" | "disconnected" | "unknown";
		modified_at?: string;
	}

	const cachedBms = peekCache<{ servers: BmsServer[] }>("mcp:bms");
	let bmsServers = $state<BmsServer[]>(cachedBms?.servers ?? []);
	const bmsByName = $derived(new Map(bmsServers.map((b) => [b.name, b])));

	async function loadBms(force = false): Promise<void> {
		try {
			bmsServers = (await fetchCached("mcp:bms", () => client.listBmsMcpServers(), { force }))
				.servers;
		} catch {
			// Transient fetch failure — keep the last good snapshot.
		}
	}

	async function removeBms(name: string): Promise<void> {
		if (
			!window.confirm(
				`Remove the BMS MCP server "${name}"? Its files under the workspace stay in place.`,
			)
		) {
			return;
		}
		actionError = null;
		try {
			await client.deleteBmsMcpServer(name);
			bmsServers = bmsServers.filter((b) => b.name !== name);
			setCache("mcp:bms", { servers: bmsServers });
			markRemoved(name);
			await Promise.all([loadBms(true), loadServers(true)]);
			void requestMcpAppsRefresh();
		} catch (e) {
			actionError = e instanceof Error ? e.message : String(e);
		}
	}

	function bmsConnectionLabel(bms: BmsServer): string {
		switch (bms.connection) {
			case "connected":
				return "running";
			case "idle":
				return "idle (starts on next use)";
			case "disconnected":
				return "not running";
			default:
				return "status unknown";
		}
	}

	/** Upload form for a `.zip` / `.mcpb` BMS server bundle (#589). */
	interface BundleForm {
		name: string;
		command: string;
		/** One argument per line. */
		args: string;
		/** One `KEY=value` per line. */
		env: string;
		runtimes: string;
		network: "deny" | "allow";
		replace: boolean;
	}

	interface BundlePreview {
		files: number;
		total_bytes: number;
		stripped_prefix: string | null;
		warnings: string[];
		exists: boolean;
		hasManifest: boolean;
	}

	const emptyBundleForm = (): BundleForm => ({
		name: "",
		command: "",
		args: "",
		env: "",
		runtimes: "",
		network: "deny",
		replace: false,
	});

	let bundleOpen = $state(false);
	let bundleFile = $state<File | null>(null);
	let bundleForm = $state<BundleForm>(emptyBundleForm());
	let bundlePreview = $state<BundlePreview | null>(null);
	let bundleError = $state<string | null>(null);
	let bundleBusy = $state(false);

	function openBundle(): void {
		bundleFile = null;
		bundleForm = emptyBundleForm();
		bundlePreview = null;
		bundleError = null;
		bundleOpen = true;
	}

	function closeBundle(): void {
		bundleOpen = false;
		bundleFile = null;
		bundlePreview = null;
		bundleError = null;
	}

	/** Read the chosen archive's manifest and pre-fill the launch fields. */
	async function chooseBundle(event: Event): Promise<void> {
		const file = (event.currentTarget as HTMLInputElement).files?.[0] ?? null;
		bundleFile = file;
		bundlePreview = null;
		bundleError = null;
		if (!file) return;
		if (!/\.(zip|mcpb)$/i.test(file.name)) {
			bundleError = "Choose a .zip or .mcpb archive.";
			return;
		}
		bundleBusy = true;
		try {
			const preview = await client.inspectBmsMcpBundle(
				file,
				file.name,
				bundleForm.name.trim() || undefined,
			);
			const manifest = preview.manifest;
			if (preview.name && !bundleForm.name.trim()) bundleForm.name = preview.name;
			if (manifest?.command) bundleForm.command = manifest.command;
			if (manifest?.args) bundleForm.args = manifest.args.join("\n");
			bundleForm.runtimes = manifest?.runtimes?.join(", ") ?? "";
			if (manifest?.env) {
				bundleForm.env = Object.entries(manifest.env)
					.map(([key, value]) => `${key}=${value}`)
					.join("\n");
			}
			bundlePreview = {
				files: preview.files,
				total_bytes: preview.total_bytes,
				stripped_prefix: preview.stripped_prefix,
				warnings: preview.warnings,
				exists: preview.exists,
				hasManifest: manifest !== null,
			};
		} catch (e) {
			bundleError = errorDetails(e);
		} finally {
			bundleBusy = false;
		}
	}

	/** The server's `details` string when the API supplies one. */
	function errorDetails(e: unknown): string {
		const details = (e as { details?: unknown })?.details;
		if (typeof details === "string" && details) return details;
		return e instanceof Error ? e.message : String(e);
	}

	function parseEnvLines(raw: string): Record<string, string> {
		const env: Record<string, string> = {};
		for (const line of raw.split("\n")) {
			if (line.trim() === "") continue;
			const eq = line.indexOf("=");
			const key = eq > 0 ? line.slice(0, eq).trim() : "";
			if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
				throw new Error(`Environment lines must look like KEY=value: ${line.trim()}`);
			}
			env[key] = line.slice(eq + 1);
		}
		return env;
	}

	async function uploadBundle(): Promise<void> {
		bundleError = null;
		if (!bundleFile) {
			bundleError = "Choose a bundle to upload.";
			return;
		}
		const name = bundleForm.name.trim();
		if (!/^[a-z0-9][a-z0-9._-]*$/i.test(name)) {
			bundleError = "Name must start with a letter or digit and use only letters, digits, ., _, -.";
			return;
		}
		if (!bundleForm.command.trim()) {
			bundleError = "Command is required.";
			return;
		}
		let env: Record<string, string>;
		try {
			env = parseEnvLines(bundleForm.env);
		} catch (e) {
			bundleError = e instanceof Error ? e.message : String(e);
			return;
		}
		bundleBusy = true;
		try {
			await client.uploadBmsMcpBundle(bundleFile, bundleFile.name, {
				name,
				command: bundleForm.command.trim(),
				args: bundleForm.args.split("\n").filter((arg) => arg.trim() !== ""),
				env,
				runtimes: bundleForm.runtimes.trim() ? bundleForm.runtimes.split(",") : [],
				network: bundleForm.network,
				replace: bundleForm.replace,
			});
			clearRemoved(name);
			closeBundle();
			await Promise.all([loadBms(true), loadServers(true)]);
			void requestMcpAppsRefresh();
		} catch (e) {
			bundleError = errorDetails(e);
		} finally {
			bundleBusy = false;
		}
	}
	let formOpen = $state(false);
	let editing = $state<RemoteServer | null>(null);
	let form = $state<RemoteForm>(emptyForm());
	let formError = $state<string | null>(null);
	let actionError = $state<string | null>(null);
	let saving = $state(false);

	const remoteByName = $derived(new Map(remoteServers.map((r) => [r.name, r])));

	/**
	 * A registration change takes a while to reach every host: each one reloads
	 * its MCP config, reconnects, and republishes its capability snapshot. Inside
	 * this window, zero hosts or host disagreement reads as propagation, not drift.
	 */
	const PROPAGATION_WINDOW_MS = 45_000;
	/** A local save always shows propagation feedback for at least this long. */
	const INITIAL_SAVE_FEEDBACK_MS = 10_000;
	const FAST_POLL_MS = 3000;

	/** Server name → epoch ms of the last successful save from this view. */
	let recentlySaved = $state<Record<string, number>>({});
	/**
	 * Server name → epoch ms at which this view removed it. Each host drops the
	 * server from its synced inventory only after reloading its MCP config, so
	 * the inventory keeps listing it for a while; these markers hide it at once.
	 * Cached so a remount inside the window keeps hiding it.
	 */
	let recentlyRemoved = $state<Record<string, number>>(
		peekCache<Record<string, number>>("mcp:removed") ?? {},
	);

	function setRemoved(next: Record<string, number>): void {
		recentlyRemoved = next;
		setCache("mcp:removed", next);
	}

	/** Hide a just-removed server immediately instead of waiting for hosts to republish. */
	function markRemoved(name: string): void {
		nowMs = Date.now();
		setRemoved({ ...recentlyRemoved, [name]: nowMs });
		servers = servers.filter((s) => s.name !== name);
		setCache("mcp:servers", { servers });
		if (expandedName === name) expandedName = null;
	}

	function clearRemoved(name: string): void {
		if (!(name in recentlyRemoved)) return;
		const { [name]: _dropped, ...rest } = recentlyRemoved;
		setRemoved(rest);
	}
	/**
	 * Server name → epoch ms at which this view saw its pending OAuth challenge
	 * resolve. Owner and peers still have to reconnect and republish capabilities,
	 * so the row reads as propagating until they converge or the window lapses.
	 */
	let recentlyAuthorized = $state<Record<string, number>>({});
	/** Clock for the propagation window; ticks only while something propagates. */
	let nowMs = $state(Date.now());

	async function loadRemote(force = false): Promise<void> {
		try {
			remoteServers = (
				await fetchCached("mcp:remote", () => client.listRemoteMcpServers(), { force })
			).servers;
		} catch {
			// Transient fetch failure — keep the last good snapshot.
		}
		nowMs = Date.now();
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
			authMode: remote.auth ? "oauth" : remote.has_headers ? "headers" : "auto",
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

	function addHeaderRow(): void {
		form.headers = [...form.headers, { key: "", value: "" }];
	}

	function removeHeaderRow(index: number): void {
		const next = form.headers.filter((_, i) => i !== index);
		form.headers = next.length > 0 ? next : [{ key: "", value: "" }];
	}

	function splitList(raw: string): string[] | undefined {
		const items = raw
			.split(/[\s,]+/)
			.map((item) => item.trim())
			.filter((item) => item.length > 0);
		return items.length > 0 ? items : undefined;
	}

	/** Collect the structured header rows; blank rows are ignored. */
	function collectHeaders(): Record<string, string> {
		const out: Record<string, string> = {};
		for (const row of form.headers) {
			const key = row.key.trim();
			if (key === "" && row.value === "") continue;
			if (key === "" || row.value === "") {
				throw new Error("Each header needs both a name and a value.");
			}
			out[key] = row.value;
		}
		return out;
	}

	/** Build the write-only PUT body. Blank secret fields keep the stored credential. */
	function buildRemoteInput(): Record<string, unknown> {
		const input: Record<string, unknown> = { transport: "http", url: form.url.trim() };
		const allowTools = splitList(form.allowTools);
		if (allowTools) input.allow_tools = allowTools;
		const confirm = splitList(form.confirm);
		if (confirm) input.confirm = confirm;
		if (form.authMode === "headers") {
			const headers = collectHeaders();
			if (Object.keys(headers).length > 0) {
				input.headers = headers;
			} else if (!editing?.has_headers) {
				throw new Error("Add at least one header.");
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
			nowMs = Date.now();
			clearRemoved(name);
			recentlySaved = { ...recentlySaved, [name]: nowMs };
			closeForm();
			await Promise.all([loadRemote(true), loadServers(true)]);
			void requestMcpAppsRefresh();
		} catch (e) {
			formError = e instanceof Error ? e.message : String(e);
		} finally {
			saving = false;
			form.clientSecret = "";
		}
	}

	async function removeRemote(name: string): Promise<void> {
		if (!window.confirm(`Remove the cluster MCP server "${name}" and its stored credentials?`)) {
			return;
		}
		actionError = null;
		try {
			await client.deleteRemoteMcpServer(name);
			if (editing?.name === name) closeForm();
			remoteServers = remoteServers.filter((r) => r.name !== name);
			setCache("mcp:remote", { servers: remoteServers });
			markRemoved(name);
			await Promise.all([loadRemote(true), loadServers(true)]);
			void requestMcpAppsRefresh();
		} catch (e) {
			actionError = e instanceof Error ? e.message : String(e);
		}
	}

	function remoteAuthLabel(remote: RemoteServer): string {
		if (remote.auth) {
			return remote.has_client_secret ? "custom OAuth client (secret set)" : "custom OAuth client";
		}
		return remote.has_headers ? "static headers" : "automatic (OAuth discovered on demand)";
	}

	const cachedServers = peekCache<{ servers: McpServer[] }>("mcp:servers");
	let servers: McpServer[] = $state(cachedServers?.servers ?? []);
	let loading = $state(!cachedServers);
	let expandedName = $state<string | null>(null);
	let pollInterval: ReturnType<typeof setInterval> | null = null;

	/**
	 * Every server appears once: connected servers from the inventory, plus any
	 * cluster registration no host has connected yet (zero hosts).
	 */
	/** True while a server this view removed should stay hidden from the inventory. */
	function isHiddenRemoval(name: string, now: number): boolean {
		const removedAt = recentlyRemoved[name];
		if (removedAt === undefined || now - removedAt >= PROPAGATION_WINDOW_MS) return false;
		// Registered again (here or elsewhere): show it.
		return !remoteByName.has(name) && !bmsByName.has(name);
	}

	const allServers = $derived.by<McpServer[]>(() => {
		const visible = servers.filter((s) => !isHiddenRemoval(s.name, nowMs));
		const seen = new Set(visible.map((s) => s.name));
		const pending = remoteServers
			.filter((r) => !seen.has(r.name))
			.map<McpServer>((r) => ({
				name: r.name,
				hosts: [],
				tools: [],
				divergence: [],
				source: "cluster",
			}));
		for (const r of pending) seen.add(r.name);
		const pendingBms = bmsServers
			.filter((b) => !seen.has(b.name))
			.map<McpServer>((b) => ({
				name: b.name,
				hosts: [],
				tools: [],
				divergence: [],
				source: "bms",
			}));
		return [...visible, ...pending, ...pendingBms].sort((a, b) => a.name.localeCompare(b.name));
	});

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

	async function loadChallenges(force = false): Promise<void> {
		try {
			const body = await fetchCached("mcp:challenges", () => client.listMcpChallengesByServer(), {
				force,
			});
			const resolvedAt = Date.now();
			const resolved = Object.values(challengesByServer)
				.filter((ch) => ch.status === "pending" && !(ch.serverName in body.servers))
				.map((ch) => ch.serverName);
			if (resolved.length > 0) {
				const next = { ...recentlyAuthorized };
				for (const name of resolved) next[name] = resolvedAt;
				recentlyAuthorized = next;
				nowMs = resolvedAt;
			}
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

	async function loadServers(force = false): Promise<void> {
		try {
			servers = (
				await fetchCached("mcp:servers", () => client.listMcpServers<McpServer>(), { force })
			).servers;
		} catch {
			// Transient fetch failure — keep the last good snapshot.
		}
		loading = false;
		nowMs = Date.now();
	}

	/** `server → tool → calls` (#512); absent entries mean zero calls. */
	const cachedCounts = peekCache<{ counts: Record<string, Record<string, number>> }>(
		"mcp:call-counts",
	);
	let callCounts = $state<Record<string, Record<string, number>>>(cachedCounts?.counts ?? {});
	/** `server/tool` keys with a toggle request in flight. */
	let togglePending = $state<Record<string, boolean>>({});
	let toggleError = $state<string | null>(null);

	async function loadCallCounts(force = false): Promise<void> {
		try {
			callCounts = (
				await fetchCached("mcp:call-counts", () => client.getMcpToolCallCounts(), { force })
			).counts;
		} catch {
			// Transient fetch failure — keep the last good snapshot.
		}
	}

	function callCount(server: string, tool: string): number {
		return callCounts[server]?.[tool] ?? 0;
	}

	function formatCalls(n: number): string {
		return `${n.toLocaleString()} call${n === 1 ? "" : "s"}`;
	}

	async function toggleTool(server: string, tool: McpTool): Promise<void> {
		const key = `${server}/${tool.name}`;
		if (togglePending[key]) return;
		const enabled = tool.disabled === true;
		toggleError = null;
		togglePending = { ...togglePending, [key]: true };
		try {
			const body = await client.setMcpToolEnabled(server, tool.name, enabled);
			const disabled = new Set(body.disabled_tools);
			servers = servers.map((s) =>
				s.name === server
					? { ...s, tools: s.tools.map((t) => ({ ...t, disabled: disabled.has(t.name) })) }
					: s,
			);
			setCache("mcp:servers", { servers });
		} catch (e) {
			toggleError = `Could not ${enabled ? "enable" : "disable"} ${tool.name}: ${
				e instanceof Error ? e.message : String(e)
			}`;
		} finally {
			const { [key]: _done, ...rest } = togglePending;
			togglePending = rest;
		}
	}

	async function toggleServer(server: McpServer): Promise<void> {
		const key = `server:${server.name}`;
		if (togglePending[key]) return;
		const enabled = server.enabled === false;
		toggleError = null;
		togglePending = { ...togglePending, [key]: true };
		try {
			await client.setMcpServerEnabled(server.name, enabled);
			servers = servers.map((s) => (s.name === server.name ? { ...s, enabled } : s));
			setCache("mcp:servers", { servers });
			void requestMcpAppsRefresh();
		} catch (e) {
			toggleError = `Could not ${enabled ? "enable" : "disable"} ${server.name}: ${
				e instanceof Error ? e.message : String(e)
			}`;
		} finally {
			const { [key]: _done, ...rest } = togglePending;
			togglePending = rest;
		}
	}

	function isPropagating(server: McpServer, now: number): boolean {
		const authAt = recentlyAuthorized[server.name];
		if (
			authAt !== undefined &&
			now - authAt < PROPAGATION_WINDOW_MS &&
			(server.hosts.length === 0 ||
				server.divergence.length > 0 ||
				now - authAt < INITIAL_SAVE_FEEDBACK_MS)
		) {
			return true;
		}
		const remote = remoteByName.get(server.name);
		if (!remote && server.source !== "cluster") return false;
		const savedAt = recentlySaved[server.name];
		const savedRecently = savedAt !== undefined && now - savedAt < PROPAGATION_WINDOW_MS;
		const modifiedMs = remote?.modified_at ? Date.parse(remote.modified_at) : Number.NaN;
		const modifiedRecently = !Number.isNaN(modifiedMs) && now - modifiedMs < PROPAGATION_WINDOW_MS;
		if (!savedRecently && !modifiedRecently) return false;
		return (
			server.hosts.length === 0 ||
			server.divergence.length > 0 ||
			(savedAt !== undefined && now - savedAt < INITIAL_SAVE_FEEDBACK_MS)
		);
	}

	const propagatingNames = $derived(
		new Set(allServers.filter((s) => isPropagating(s, nowMs)).map((s) => s.name)),
	);
	const anyPropagating = $derived(propagatingNames.size > 0);
	const anyRemovalPending = $derived(Object.keys(recentlyRemoved).length > 0);

	/**
	 * Drop save/authorization markers once the window lapses, or early once
	 * hosts converge (connected everywhere, no divergence) after the initial
	 * feedback period. Returns null when nothing was dropped.
	 */
	function pruneMarkers(
		markers: Record<string, number>,
		byName: Map<string, McpServer>,
		now: number,
	): Record<string, number> | null {
		let changed = false;
		const next: Record<string, number> = {};
		for (const [name, markedAt] of Object.entries(markers)) {
			const server = byName.get(name);
			const expired = now - markedAt >= PROPAGATION_WINDOW_MS;
			const converged =
				server !== undefined &&
				server.hosts.length > 0 &&
				server.divergence.length === 0 &&
				now - markedAt >= INITIAL_SAVE_FEEDBACK_MS;
			if (expired || converged) {
				changed = true;
			} else {
				next[name] = markedAt;
			}
		}
		return changed ? next : null;
	}

	$effect(() => {
		const now = nowMs;
		const byName = new Map(allServers.map((s) => [s.name, s]));
		const saved = pruneMarkers(recentlySaved, byName, now);
		if (saved) recentlySaved = saved;
		const authorized = pruneMarkers(recentlyAuthorized, byName, now);
		if (authorized) recentlyAuthorized = authorized;
		// A removal marker lapses with the propagation window.
		const removedEntries = Object.entries(recentlyRemoved);
		const keptRemoved = removedEntries.filter(
			([, removedAt]) => now - removedAt < PROPAGATION_WINDOW_MS,
		);
		if (keptRemoved.length !== removedEntries.length) setRemoved(Object.fromEntries(keptRemoved));
	});

	// While anything propagates: tick the clock each second and poll fast.
	// Both intervals stop as soon as nothing is in flight, and on destroy.
	$effect(() => {
		if (!anyPropagating && !anyRemovalPending) return;
		const tick = setInterval(() => {
			nowMs = Date.now();
		}, 1000);
		const fastPoll = setInterval(() => {
			loadServers(true);
			loadRemote(true);
			loadBms(true);
			loadChallenges(true);
		}, FAST_POLL_MS);
		return () => {
			clearInterval(tick);
			clearInterval(fastPoll);
		};
	});

	const handleChallengesUpdated = () => {
		void loadChallenges(true);
		void loadServers(true);
	};

	onMount(() => {
		loadServers();
		loadRemote();
		loadBms();
		loadChallenges();
		loadCallCounts();
		client.on("mcp_challenges:updated", handleChallengesUpdated);
		// Call counts stay off this poll (#648): they refresh when a server row
		// opens, the only place they render.
		pollInterval = setInterval(() => {
			loadServers(true);
			loadRemote(true);
			loadBms(true);
			loadChallenges(true);
		}, 30000);
	});

	onDestroy(() => {
		client.off("mcp_challenges:updated", handleChallengesUpdated);
		if (pollInterval !== null) clearInterval(pollInterval);
	});

	function toggleExpanded(name: string): void {
		expandedName = expandedName === name ? null : name;
		if (expandedName !== null) void loadCallCounts(true);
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

	function serverSummary(server: McpServer, propagating: boolean): string {
		const parts: string[] = [];
		const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;
		if (server.hosts.length === 0) return propagating ? "connecting…" : "not connected yet";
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
		if (annotations.openWorldHint !== undefined) {
			chips.push(
				annotations.openWorldHint
					? { text: "open-world", tone: "neutral" }
					: { text: "closed-world", tone: "neutral" },
			);
		}
		return chips;
	}
</script>

<Page {embedded}>
	{#snippet children()}
		<SectionHeader compact={embedded} title="MCP Servers" subtitle="Cluster tool inventory">
			{#snippet actions()}
				<TicketTab>
					{#snippet children()}
						{#if loading}
							<span class="tnum">—</span>
						{:else}
							<span class="tnum">{allServers.length}</span>
							{allServers.length === 1 ? "server" : "servers"}
						{/if}
					{/snippet}
				</TicketTab>
				<Btn size="sm" onclick={openBundle}>
					{#snippet children()}Upload BMS bundle{/snippet}
				</Btn>
				<Btn variant="primary" size="sm" onclick={openAdd}>
					{#snippet children()}Add server{/snippet}
				</Btn>
			{/snippet}
		</SectionHeader>

		{#if actionError}
			<p class="form-error" role="alert">{actionError}</p>
		{/if}

		{#if loading}
			<LoadingState label="Loading MCP servers…" variant="rows" rows={5} />
		{:else if allServers.length === 0}
			<div class="state">
				<p>No MCP servers connected anywhere in the cluster.</p>
			</div>
		{:else}
			<div class="server-list">
				{#each allServers as server (server.name)}
					{@const expanded = expandedName === server.name}
					{@const remote = remoteByName.get(server.name)}
					{@const bms = !remote ? bmsByName.get(server.name) : undefined}
					{@const propagating = propagatingNames.has(server.name)}
					<div class="server" class:expanded>
						<button class="server-row" onclick={() => toggleExpanded(server.name)}>
							<span class="server-title">
								<span class="server-name">{server.name}</span>
								{#if server.source === "builtin"}
									<span
										class="badge builtin-badge"
										title="Ships with bound; runs in-process on every host">built-in</span
									>
								{/if}
								{#if server.enabled === false}
									<span class="badge off-badge" title="Switched off for the whole cluster">off</span
									>
								{/if}
								{#if remote || server.source === "cluster"}
									<span class="badge cluster-badge" title="Registered for the whole cluster"
										>cluster</span
									>
								{/if}
								{#if bms || (!remote && server.source === "bms")}
									<span
										class="badge bms-badge"
										title="Runs jailed inside the BMS guest on each host; installed with bms-mcp"
										>BMS</span
									>
								{/if}
								{#if server.serverInfo?.version}
									<span class="server-version">{server.serverInfo.version}</span>
								{/if}
								{#if propagating}
									<span
										class="badge syncing-badge"
										title="Configuration updated recently; hosts are still reconnecting."
									>
										<span class="spin-icon" aria-hidden="true"><RefreshCw size={11} /></span>
										syncing
									</span>
								{:else if server.divergence.length > 0}
									<span
										class="badge divergence-badge"
										title="Hosts disagree about this server's capabilities"
									>
										⚠ divergent
									</span>
								{/if}
								{#if challengesByServer[server.name]?.status === "pending"}
									<span
										class="badge auth-badge pending"
										title="This server needs OAuth authorization"
									>
										<LockKeyhole size={12} aria-hidden="true" /> needs authorization
									</span>
								{:else if challengesByServer[server.name]?.status === "failed"}
									<span
										class="badge auth-badge failed"
										title="The last OAuth authorization attempt failed"
									>
										<ShieldAlert size={12} aria-hidden="true" /> authorization failed
									</span>
								{/if}
							</span>
							<span class="server-meta">
								{serverSummary(server, propagating)}
								<span class="chevron">{expanded ? "▾" : "▸"}</span>
							</span>
						</button>

						{#if expanded}
							{@const serverPending = togglePending[`server:${server.name}`] === true}
							<div class="server-detail">
								<div class="server-toggle-bar" data-testid="server-toggle">
									<span class="server-toggle-label">
										{server.enabled === false
											? "Switched off on every host. Its tools are unavailable to the agent."
											: "Connected on every host that can run it."}
									</span>
									<label class="tool-toggle">
										<input
											type="checkbox"
											role="switch"
											checked={server.enabled !== false}
											disabled={serverPending}
											aria-label={`${server.enabled === false ? "Enable" : "Disable"} ${server.name}`}
											onchange={(e) => {
												// The server response, not the checkbox, owns the state.
												e.currentTarget.checked = server.enabled !== false;
												void toggleServer(server);
											}}
										/>
										<span>{server.enabled === false ? "off" : "on"}</span>
									</label>
								</div>
								{#if remote}
									<div class="cluster-bar" data-testid="cluster-bar">
										<div class="cluster-facts">
											<span class="cluster-url">{remote.url}</span>
											<span class="cluster-auth">{remoteAuthLabel(remote)}</span>
										</div>
										<div class="cluster-actions">
											<Btn size="sm" variant="ghost" onclick={() => openEdit(remote)}>
												{#snippet children()}Edit{/snippet}
											</Btn>
											<Btn size="sm" variant="danger" onclick={() => removeRemote(remote.name)}>
												{#snippet children()}Remove{/snippet}
											</Btn>
										</div>
									</div>
								{/if}
								{#if bms}
									<div class="cluster-bar bms-bar" data-testid="bms-bar">
										<div class="cluster-facts">
											<span class="cluster-url bms-command"
												>{[bms.command, ...bms.args].join(" ")}</span
											>
											<span class="cluster-auth"
												>{bms.cwd} · network {bms.network} · {bmsConnectionLabel(bms)}{bms.env_keys
													.length > 0
													? ` · env ${bms.env_keys.join(", ")}`
													: ""}</span
											>
										</div>
										<div class="cluster-actions">
											<Btn size="sm" variant="danger" onclick={() => removeBms(bms.name)}>
												{#snippet children()}Remove{/snippet}
											</Btn>
										</div>
									</div>
								{/if}
								{#if propagating}
									<p class="syncing-note" data-testid="syncing-note" role="status">
										<span class="spin-icon" aria-hidden="true"><RefreshCw size={12} /></span>
										<span>
											Propagating updated configuration across cluster hosts — tool lists will
											converge as each host reconnects.
										</span>
									</p>
								{/if}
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
								{#if server.hosts.length === 0}
									{#if !propagating}
										<p class="status-note" data-testid="no-hosts-note">
											Registered for the cluster; no host has connected to it yet. Hosts pick it up
											on their next MCP reload.
										</p>
									{/if}
								{:else}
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
											Hosts with partial inventory run an older build and are excluded from
											divergence checks.
										</p>
									{/if}
								{/if}

								{#if server.divergence.length > 0}
									<h3 class="subsection">
										{propagating ? "Hosts still converging" : "Divergence warnings"}
									</h3>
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

								{#if server.hosts.length > 0}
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
										{#if toggleError}
											<p class="form-error" role="alert">{toggleError}</p>
										{/if}
										{#each server.tools as tool (tool.name)}
											{@const calls = callCount(server.name, tool.name)}
											{@const pending = togglePending[`${server.name}/${tool.name}`] === true}
											<div class="tool" class:tool-disabled={tool.disabled}>
												<div class="tool-main">
													<span class="tool-name">{tool.name}</span>
													{#if tool.title}
														<span class="item-desc">{tool.title}</span>
													{/if}
													{#if tool.description}
														<span class="item-desc">{tool.description}</span>
													{/if}
													<span class="tool-calls tnum" data-testid="tool-calls"
														>{formatCalls(calls)}</span
													>
												</div>
												<span class="chips">
													{#if tool.disabled}
														<span class="chip caution">disabled</span>
													{/if}
													{#if tool.uiResourceUri}
														<span class="chip app" title={tool.uiResourceUri}>MCP App</span>
													{/if}
													{#if tool.hasOutputSchema}
														<span class="chip neutral">structured output</span>
													{/if}
													{#each annotationChips(tool.annotations) as chip}
														<span class="chip {chip.tone}">{chip.text}</span>
													{/each}
													<label class="tool-toggle">
														<input
															type="checkbox"
															role="switch"
															checked={!tool.disabled}
															disabled={pending}
															aria-label={`${tool.disabled ? "Enable" : "Disable"} ${tool.name}`}
															onchange={(e) => {
																// The server response, not the checkbox, owns the state.
																e.currentTarget.checked = !tool.disabled;
																void toggleTool(server.name, tool);
															}}
														/>
														<span>{tool.disabled ? "off" : "on"}</span>
													</label>
												</span>
											</div>
										{/each}
									{/if}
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

								{#if server.resourceTemplates !== undefined && server.resourceTemplates.length > 0}
									<h3 class="subsection">Resource templates</h3>
									{#each server.resourceTemplates as template (template.uriTemplate)}
										<div class="tool">
											<div class="tool-main">
												<span class="tool-name">{template.name ?? template.uriTemplate}</span>
												<span class="resource-uri">{template.uriTemplate}</span>
												{#if template.description}
													<span class="item-desc">{template.description}</span>
												{/if}
											</div>
											{#if template.mimeType}
												<span class="chips">
													<span class="chip neutral">{template.mimeType}</span>
												</span>
											{/if}
										</div>
									{/each}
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

{#if formOpen}
	<div class="backdrop" role="presentation" onclick={closeForm}></div>
	<div
		class="modal"
		role="dialog"
		aria-modal="true"
		aria-label={editing ? `Edit ${editing.name}` : "Add MCP server"}
	>
		<form
			class="remote-form"
			autocomplete="off"
			onsubmit={(e) => {
				e.preventDefault();
				void saveRemote();
			}}
		>
			<h3>{editing ? `Edit ${editing.name}` : "Add MCP server"}</h3>
			<p class="sub">Registered servers connect on every host in the cluster.</p>
			<label>
				Name
				<input
					class="field mono"
					name="name"
					bind:value={form.name}
					disabled={editing !== null}
					autocomplete="off"
					required
				/>
			</label>
			<label>
				URL
				<input
					class="field mono"
					name="url"
					type="url"
					bind:value={form.url}
					placeholder="https://example.com/mcp"
					autocomplete="off"
					required
				/>
			</label>
			<label>
				Authentication
				<select class="field" name="authMode" bind:value={form.authMode}>
					<option value="auto">Automatic (no auth or OAuth discovery)</option>
					<option value="headers">Static headers</option>
					<option value="oauth">Custom OAuth client</option>
				</select>
			</label>
			{#if form.authMode === "auto"}
				<p class="helper">
					Connects directly; if the server requires OAuth, Bound discovers it automatically and
					raises an authorization prompt.
				</p>
			{:else if form.authMode === "headers"}
				<fieldset class="headers">
					<legend>Headers (write-only)</legend>
					{#if editing?.has_headers}
						<p class="helper">Stored headers are kept unless you enter new ones.</p>
					{/if}
					{#each form.headers as row, i (i)}
						<div class="header-row">
							<input
								class="field mono"
								name="headerKey"
								aria-label="Header name"
								placeholder="Authorization"
								bind:value={row.key}
							/>
							<input
								class="field mono"
								name="headerValue"
								type="password"
								aria-label="Header value"
								placeholder={editing?.has_headers ? "Stored — leave blank to keep" : "Bearer …"}
								autocomplete="new-password"
								bind:value={row.value}
							/>
							<Btn
								size="sm"
								variant="ghost"
								title="Remove header"
								onclick={() => removeHeaderRow(i)}
							>
								{#snippet children()}Remove{/snippet}
							</Btn>
						</div>
					{/each}
					<div>
						<Btn size="sm" variant="ghost" onclick={addHeaderRow}>
							{#snippet children()}Add header{/snippet}
						</Btn>
					</div>
				</fieldset>
			{:else}
				<p class="helper">
					For servers that do not support dynamic client registration. Leave fields blank to let
					Bound discover them.
				</p>
				<label>
					Scopes
					<input class="field mono" name="scopes" bind:value={form.scopes} autocomplete="off" />
				</label>
				<div class="pair">
					<label>
						Client ID
						<input
							class="field mono"
							name="clientId"
							bind:value={form.clientId}
							autocomplete="off"
						/>
					</label>
					<label>
						Client secret (write-only)
						<input
							class="field mono"
							name="clientSecret"
							type="password"
							bind:value={form.clientSecret}
							autocomplete="new-password"
							placeholder={editing?.has_client_secret ? "Stored — leave blank to keep" : ""}
						/>
					</label>
				</div>
			{/if}
			<details class="advanced">
				<summary>Advanced tool controls</summary>
				<label>
					Allowed tools (comma-separated)
					<input
						class="field mono"
						name="allowTools"
						bind:value={form.allowTools}
						autocomplete="off"
					/>
				</label>
				<label>
					Tools needing confirmation (comma-separated)
					<input class="field mono" name="confirm" bind:value={form.confirm} autocomplete="off" />
				</label>
			</details>
			{#if formError}
				<p class="form-error" role="alert">{formError}</p>
			{/if}
			<div class="modal-actions">
				<Btn onclick={closeForm}>{#snippet children()}Cancel{/snippet}</Btn>
				<Btn type="submit" variant="primary" disabled={saving}>
					{#snippet children()}{saving
							? "Saving…"
							: editing
								? "Save changes"
								: "Register"}{/snippet}
				</Btn>
			</div>
		</form>
	</div>
{/if}

{#if bundleOpen}
	<div class="backdrop" role="presentation" onclick={closeBundle}></div>
	<div class="modal" role="dialog" aria-modal="true" aria-label="Upload BMS server bundle">
		<form
			class="bundle-form"
			autocomplete="off"
			onsubmit={(e) => {
				e.preventDefault();
				void uploadBundle();
			}}
		>
			<h3>Upload BMS server bundle</h3>
			<p class="sub">
				A .zip or .mcpb archive unpacks under /home/user/mcp-servers/&lt;name&gt;/ and runs jailed
				in the BMS guest on every host.
			</p>
			<label>
				Bundle
				<input
					class="field"
					name="bundle"
					type="file"
					accept=".zip,.mcpb"
					onchange={(e) => void chooseBundle(e)}
				/>
			</label>
			{#if bundlePreview}
				<p class="helper" data-testid="bundle-preview">
					{bundlePreview.files}
					{bundlePreview.files === 1 ? "file" : "files"}{bundlePreview.stripped_prefix
						? ` · wrapper folder ${bundlePreview.stripped_prefix}/ removed`
						: ""} · {bundlePreview.hasManifest
						? "launch settings filled from manifest.json"
						: "no manifest.json; enter the launch command"}
				</p>
				{#each bundlePreview.warnings as warning (warning)}
					<p class="helper">{warning}</p>
				{/each}
			{/if}
			<label>
				Name
				<input class="field mono" name="bundleName" bind:value={bundleForm.name} required />
			</label>
			<label>
				Command
				<input
					class="field mono"
					name="bundleCommand"
					bind:value={bundleForm.command}
					placeholder="node"
					required
				/>
			</label>
			<label>
				Arguments (one per line)
				<textarea class="field mono" name="bundleArgs" rows="3" bind:value={bundleForm.args}
				></textarea>
			</label>
			<label>
				Environment (KEY=value per line)
				<textarea class="field mono" name="bundleEnv" rows="3" bind:value={bundleForm.env}
				></textarea>
			</label>
			<label>
				Runtimes (comma-separated)
				<input
					class="field mono"
					name="bundleRuntimes"
					bind:value={bundleForm.runtimes}
					placeholder="bun, node"
				/>
			</label>
			<label>
				Network
				<select class="field" name="bundleNetwork" bind:value={bundleForm.network}>
					<option value="deny">Deny (loopback only)</option>
					<option value="allow">Allow outbound network</option>
				</select>
			</label>
			{#if bundlePreview?.exists}
				<label class="check">
					<input type="checkbox" name="bundleReplace" bind:checked={bundleForm.replace} />
					Replace the existing server and its files
				</label>
			{/if}
			{#if bundleError}
				<p class="form-error" role="alert">{bundleError}</p>
			{/if}
			<div class="modal-actions">
				<Btn onclick={closeBundle}>{#snippet children()}Cancel{/snippet}</Btn>
				<Btn type="submit" variant="primary" disabled={bundleBusy || !bundleFile}>
					{#snippet children()}{bundleBusy ? "Working…" : "Upload"}{/snippet}
				</Btn>
			</div>
		</form>
	</div>
{/if}

<style>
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
		flex-wrap: wrap;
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

	.badge {
		display: inline-flex;
		align-items: center;
		gap: 4px;
		font-size: 10px;
		text-transform: uppercase;
		letter-spacing: 0.04em;
		padding: 2px 6px;
		border: 1px solid var(--rule-soft);
		color: var(--ink-2);
	}

	.bms-badge {
		border-color: var(--ink-3);
		color: var(--ink-2);
		font-family: var(--font-mono, monospace);
	}

	.bms-command {
		font-family: var(--font-mono, monospace);
	}

	.cluster-badge {
		border-color: var(--ink-3);
		color: var(--ink-2);
	}

	.divergence-badge,
	.auth-badge.failed {
		border-color: color-mix(in srgb, var(--err) 40%, transparent);
		color: var(--err);
	}

	.auth-badge.pending {
		color: var(--accent-2);
		border-color: color-mix(in srgb, var(--accent) 50%, transparent);
	}

	.syncing-badge {
		color: var(--accent-2);
		border-color: color-mix(in srgb, var(--accent) 50%, transparent);
	}

	.syncing-note {
		display: flex;
		align-items: flex-start;
		gap: 8px;
		margin: 0;
		padding: 6px 10px;
		font-size: 12px;
		color: var(--ink-2);
		background: var(--paper-2);
		border: 1px solid var(--rule-soft);
		border-left: 2px solid var(--accent);
	}

	.syncing-note .spin-icon {
		color: var(--accent);
		margin-top: 2px;
	}

	.spin-icon {
		display: inline-flex;
		animation: mcp-spin 1.2s linear infinite;
	}

	@keyframes mcp-spin {
		to {
			transform: rotate(360deg);
		}
	}

	@media (prefers-reduced-motion: reduce) {
		.spin-icon {
			animation: none;
		}
	}

	.cluster-bar {
		display: flex;
		justify-content: space-between;
		align-items: center;
		gap: 12px;
		flex-wrap: wrap;
		padding: 8px 10px;
		border: 1px solid var(--rule-soft);
		background: var(--paper);
	}

	.cluster-facts {
		display: flex;
		flex-direction: column;
		gap: 2px;
		min-width: 0;
	}

	.cluster-url {
		font-family: var(--font-mono);
		font-size: 12px;
		color: var(--ink);
		overflow-wrap: anywhere;
	}

	.cluster-auth {
		font-size: 11px;
		color: var(--ink-3);
	}

	.cluster-actions {
		display: flex;
		gap: 6px;
	}

	.status-note {
		margin: 0;
		font-size: 12px;
		color: var(--ink-2);
		padding: 6px 10px;
		border-left: 2px solid var(--accent);
		background: var(--accent-wash);
	}

	.auth-affordance {
		display: flex;
		flex-direction: column;
		gap: 6px;
		padding: 8px 10px;
		margin-bottom: 4px;
		border: 1px solid color-mix(in srgb, var(--accent) 40%, transparent);
		background: color-mix(in srgb, var(--accent) 6%, transparent);
	}

	.auth-affordance.failed {
		border-color: color-mix(in srgb, var(--err) 40%, transparent);
		background: color-mix(in srgb, var(--err) 6%, transparent);
	}

	.auth-line {
		margin: 0;
		font-size: 12px;
		color: var(--ink-2);
	}

	.auth-button {
		align-self: flex-start;
		font-family: var(--font-display);
		font-weight: 600;
		font-size: 12px;
		padding: 4px 12px;
		cursor: pointer;
		border: 1px solid var(--accent);
		background: none;
		color: var(--accent-2);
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
		font-family: var(--font-mono);
	}

	.auth-error,
	.form-error {
		margin: 0;
		font-size: 12px;
		color: var(--err);
	}

	.server-meta {
		font-size: 12px;
		color: var(--ink-3);
		display: flex;
		align-items: center;
		gap: 8px;
		flex-shrink: 0;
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
		border: 1px solid color-mix(in srgb, var(--err) 40%, transparent);
		background: color-mix(in srgb, var(--err) 6%, transparent);
	}

	.warning-field {
		font-size: 10px;
		text-transform: uppercase;
		letter-spacing: 0.04em;
		color: var(--err);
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

	.info-instructions summary,
	.advanced summary {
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
		font-family: var(--font-mono);
		font-size: 12px;
		color: var(--ink-2);
		overflow-wrap: anywhere;
	}

	.tool-calls {
		font-size: 11px;
		color: var(--ink-3);
	}

	.server-toggle-bar {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 12px;
		padding: 6px 0 10px;
		border-bottom: 1px solid var(--rule-faint);
		margin-bottom: 8px;
	}

	.server-toggle-label {
		font-size: 12px;
		color: var(--ink-3);
	}

	.builtin-badge,
	.off-badge {
		color: var(--ink-2);
		border-color: var(--rule-soft);
	}

	.tool-disabled .tool-name,
	.tool-disabled .item-desc {
		text-decoration: line-through;
		color: var(--ink-3);
	}

	.tool-toggle {
		display: inline-flex;
		align-items: center;
		gap: 4px;
		font-size: 10px;
		text-transform: uppercase;
		letter-spacing: 0.04em;
		color: var(--ink-2);
		cursor: pointer;
	}

	.tool-toggle input {
		margin: 0;
		accent-color: var(--accent);
		cursor: pointer;
	}

	.tool-toggle input:disabled {
		cursor: progress;
	}

	.resource-uri {
		font-family: var(--font-mono);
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
		border-color: color-mix(in srgb, var(--err) 40%, transparent);
		color: var(--err);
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
		width: min(560px, 92vw);
		max-height: 90vh;
		overflow-y: auto;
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

	.sub,
	.helper {
		margin: 0;
		font-size: 11px;
		color: var(--ink-3);
	}

	.field {
		font: inherit;
		font-size: 13px;
		padding: 5px 8px;
		border: 1px solid var(--rule-soft);
		background: var(--paper);
		color: var(--ink);
		min-width: 0;
	}

	.field:focus {
		outline: none;
		border-color: var(--ink);
	}

	.mono {
		font-family: var(--font-mono);
		font-size: 12px;
	}

	.headers {
		display: flex;
		flex-direction: column;
		gap: 6px;
		margin: 0;
		padding: 8px 10px;
		border: 1px solid var(--rule-soft);
		background: var(--paper-2);
	}

	.headers legend {
		font-size: 12px;
		color: var(--ink-2);
		padding: 0 4px;
	}

	.header-row {
		display: grid;
		grid-template-columns: 1fr 1.4fr auto;
		gap: 6px;
		align-items: center;
	}

	.pair {
		display: grid;
		grid-template-columns: 1fr 1fr;
		gap: 10px;
	}

	.advanced {
		display: flex;
		flex-direction: column;
		gap: 8px;
		border-top: 1px solid var(--rule-soft);
		padding-top: 8px;
	}

	.advanced[open] summary {
		margin-bottom: 8px;
	}

	.advanced label + label {
		margin-top: 8px;
	}

	.modal-actions {
		display: flex;
		justify-content: flex-end;
		gap: 8px;
	}

	.modal label.check {
		flex-direction: row;
		align-items: center;
		gap: 6px;
	}

	textarea.field {
		resize: vertical;
	}
</style>
