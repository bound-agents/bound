import { basename } from "node:path";
import { pathToFileURL } from "node:url";
import { mcpSdkOptions } from "@bound/shared";
import type {
	GetPromptResult,
	Prompt,
	ReadResourceResult,
	Resource,
	ResourceTemplateType,
	Root,
	Tool,
} from "@modelcontextprotocol/client";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import type { McpServerConfig } from "../config";
import type { AppLogger } from "../logging";
import { declineElicitation, type ElicitationHandler } from "./elicitation";
import { LessOAuthProvider, McpAuthStore } from "./oauth";
import {
	createFileMcpTaskRefStore,
	type McpTaskRef,
	type McpTaskRefStore,
	McpTaskRunner,
} from "./tasks";

type McpServerStatus = "not-spawned" | "running" | "failed" | "disabled" | "auth-required";

/** Server-to-client requests boundless answers; each runs through `client.use()` middleware. */
const SERVER_REQUEST_METHODS = ["roots/list", "elicitation/create"] as const;

/** `serverInfo` from the `initialize` result. */
interface McpServerInfo {
	name: string;
	title?: string;
	version: string;
}

export interface McpServerState {
	config: McpServerConfig;
	status: McpServerStatus;
	client: Client | null;
	tools: Tool[];
	error: string | null;
	transport: StdioClientTransport | StreamableHTTPClientTransport | null;
	/** MCP Tasks session for the live connection (#516), when the server offers one. */
	tasks?: McpTaskRunner;
	serverInfo: McpServerInfo | null;
	/** `instructions` from the `initialize` result. */
	instructions: string | null;
	resources: Resource[];
	resourceTemplates: ResourceTemplateType[];
	prompts: Prompt[];
	/** Resource URIs this session subscribed to via `resources/subscribe`. */
	subscriptions: string[];
	/** Authorization URL the operator must open while status is `auth-required`. */
	authUrl: string | null;
}

/** Which slice of a server's state changed. */
type McpChangeKind = "tools" | "resources" | "prompts" | "resource-updated" | "status";

export interface McpChangeEvent {
	serverName: string;
	kind: McpChangeKind;
	/** The updated resource, for `resource-updated`. */
	uri?: string;
}

type McpChangeListener = (event: McpChangeEvent) => void;

type McpTransport = StdioClientTransport | StreamableHTTPClientTransport;

function isStdioTransport(transport: McpTransport | null): transport is StdioClientTransport {
	return transport instanceof StdioClientTransport;
}

function sameJson(a: unknown, b: unknown): boolean {
	return JSON.stringify(a) === JSON.stringify(b);
}

function configsEqual(a: McpServerConfig, b: McpServerConfig): boolean {
	if (a.name !== b.name || a.transport !== b.transport || a.enabled !== b.enabled) return false;
	if (!sameJson(a.allowTools ?? null, b.allowTools ?? null)) return false;
	if (!sameJson(a.confirm ?? [], b.confirm ?? [])) return false;
	if ((a.logLevel ?? null) !== (b.logLevel ?? null)) return false;
	if (a.transport === "stdio" && b.transport === "stdio") {
		return (
			a.command === b.command &&
			sameJson(a.args ?? [], b.args ?? []) &&
			sameJson(a.env ?? {}, b.env ?? {})
		);
	}
	if (a.transport === "http" && b.transport === "http") {
		return (
			a.url === b.url &&
			sameJson(a.headers ?? {}, b.headers ?? {}) &&
			sameJson(a.oauth ?? null, b.oauth ?? null)
		);
	}
	return true;
}

function emptyState(
	config: McpServerConfig,
	status: McpServerStatus,
	error: string | null = null,
): McpServerState {
	return {
		config,
		status,
		client: null,
		tools: [],
		error,
		transport: null,
		serverInfo: null,
		instructions: null,
		resources: [],
		resourceTemplates: [],
		prompts: [],
		subscriptions: [],
		authUrl: null,
	};
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * Upper bound on an MCP server's `initialize` handshake and its first
 * `tools/list`. Without it the SDK's 60s default applies, so a server that
 * spawns but never answers stalls startup for a minute per server, and a
 * server that exits early is only failed once its `close` event is delivered
 * — late on a starved event loop. A timeout turns either into a fast,
 * non-fatal `failed` server.
 */
const DEFAULT_MCP_CONNECT_TIMEOUT_MS = 10_000;

/** How long an interactive OAuth grant waits for the browser callback. */
const DEFAULT_MCP_AUTH_TIMEOUT_MS = 10 * 60_000;

/** Ceiling on items collected across all pages of one `*\/list` walk. */
export const MAX_MCP_LIST_ITEMS = 10_000;
/** Ceiling on pages walked for one `*\/list` request. */
export const MAX_MCP_LIST_PAGES = 200;

type McpLogFields = Record<string, unknown>;

/**
 * Forward one MCP `notifications/message` entry into the app log, tagged with
 * the server name. MCP's eight syslog severities collapse onto the logger's
 * four levels (`debug` lands in the per-connection log only).
 */
export function forwardMcpServerLog(logger: AppLogger, serverName: string, params: unknown): void {
	const p = (params ?? {}) as { level?: unknown; logger?: unknown; data?: unknown };
	const level = typeof p.level === "string" ? p.level : "info";
	const fields: McpLogFields = {
		serverName,
		level,
		...(typeof p.logger === "string" && { logger: p.logger }),
		data: p.data,
	};
	switch (level) {
		case "debug":
			logger.debug("mcp_server_log", fields);
			return;
		case "info":
		case "notice":
			logger.info("mcp_server_log", fields);
			return;
		case "warning":
			logger.warn("mcp_server_log", fields);
			return;
		default:
			logger.error("mcp_server_log", fields);
	}
}

export interface McpServerManagerOptions {
	/** Per-request timeout for the connect handshake and tool listing. */
	connectTimeoutMs?: number;
	/** Initial workspace directories served on `roots/list`. */
	roots?: string[];
	/** Where MCP task references persist; defaults to `~/.bound/less/mcp-tasks.json`. */
	taskRefStore?: McpTaskRefStore;
	/**
	 * Answers server-initiated `elicitation/create` requests (#525). Defaults
	 * to a clean decline, so headless sessions (ACP) never leave a server hanging.
	 */
	elicitationHandler?: ElicitationHandler;
	/**
	 * Local OAuth credential store (`~/.bound/less/mcp-auth.json`). When unset,
	 * http servers never run the OAuth flow.
	 */
	authStorePath?: string;
	/** Receives the URL an operator must open to authorize an http server. */
	onAuthorizationUrl?: (serverName: string, url: string) => void;
	/** How long an interactive grant waits for the browser callback. */
	authTimeoutMs?: number;
}

/**
 * Convert directory paths into MCP `Root` entries: absolute `file://` URIs
 * (via `pathToFileURL`, so Windows drive paths and reserved characters encode
 * correctly) named after the directory. Duplicates collapse to the first.
 */
export function toMcpRoots(paths: readonly string[]): Root[] {
	const seen = new Set<string>();
	const roots: Root[] = [];
	for (const path of paths) {
		const uri = pathToFileURL(path).href;
		if (seen.has(uri)) continue;
		seen.add(uri);
		const name = basename(path);
		roots.push(name ? { uri, name } : { uri });
	}
	return roots;
}

/** True when the entry already carries a static `Authorization` header. */
function hasStaticAuthorization(headers: Record<string, string> | undefined): boolean {
	return Object.keys(headers ?? {}).some((name) => name.toLowerCase() === "authorization");
}

export interface ReloadResult {
	added: string[];
	removed: string[];
	changed: string[];
	failed: string[];
}

type ListKind = "tools" | "resources" | "resource_templates" | "prompts";

interface Page<T> {
	items: T[];
	nextCursor?: string;
}

export class McpServerManager {
	private logger: AppLogger;
	private servers: Map<string, McpServerState> = new Map();
	private readonly connectTimeoutMs: number;
	private readonly authTimeoutMs: number;
	private roots: Root[];
	private readonly taskRefStore: McpTaskRefStore;
	private readonly elicitationHandler: ElicitationHandler;
	private readonly authStore: McpAuthStore | null;
	private readonly onAuthorizationUrl?: (serverName: string, url: string) => void;
	private readonly oauthProviders = new Map<string, LessOAuthProvider>();
	/** Bumped per server whenever a pending grant is superseded or cancelled. */
	private readonly authGeneration = new Map<string, number>();
	private readonly listeners = new Set<McpChangeListener>();

	constructor(logger: AppLogger, options: McpServerManagerOptions = {}) {
		this.logger = logger;
		this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_MCP_CONNECT_TIMEOUT_MS;
		this.authTimeoutMs = options.authTimeoutMs ?? DEFAULT_MCP_AUTH_TIMEOUT_MS;
		this.roots = toMcpRoots(options.roots ?? []);
		this.taskRefStore = options.taskRefStore ?? createFileMcpTaskRefStore();
		this.elicitationHandler = options.elicitationHandler ?? declineElicitation;
		this.authStore = options.authStorePath ? new McpAuthStore(options.authStorePath) : null;
		this.onAuthorizationUrl = options.onAuthorizationUrl;
	}

	/**
	 * Subscribe to server state changes: list_changed refreshes, resource
	 * updates, and status transitions (an OAuth grant completing). Returns the
	 * unsubscribe function.
	 */
	onChange(listener: McpChangeListener): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	private emit(event: McpChangeEvent): void {
		for (const listener of this.listeners) {
			try {
				listener(event);
			} catch (error) {
				this.logger.warn("mcp_change_listener_failed", {
					serverName: event.serverName,
					kind: event.kind,
					error: errorMessage(error),
				});
			}
		}
	}

	/** The roots every server receives on `roots/list`. */
	getRoots(): Root[] {
		return this.roots.map((root) => ({ ...root }));
	}

	/**
	 * Replace the workspace roots (the session's working directory plus any
	 * extra workspace directories). When the set changes, every running server
	 * gets `notifications/roots/list_changed` so it re-lists. A failed
	 * notification is logged and never fails the update. Returns the names of
	 * the servers notified.
	 */
	async setRoots(paths: readonly string[]): Promise<string[]> {
		const next = toMcpRoots(paths);
		if (sameJson(next, this.roots)) return [];
		this.roots = next;
		const notified: string[] = [];
		for (const [serverName, state] of this.servers.entries()) {
			if (state.status !== "running" || !state.client) continue;
			try {
				await state.client.sendRootsListChanged();
				notified.push(serverName);
			} catch (error) {
				this.logger.warn("mcp_roots_list_changed_failed", {
					serverName,
					error: errorMessage(error),
				});
			}
		}
		return notified;
	}

	/**
	 * Ensures all enabled servers are connected and their tools enumerated.
	 * Failures are non-fatal: the server is marked failed and others proceed.
	 * A server already waiting on an OAuth grant for the same config keeps
	 * waiting instead of opening a second authorization.
	 */
	async ensureAllEnabled(configs: McpServerConfig[]): Promise<void> {
		for (const config of configs) {
			const existing = this.servers.get(config.name);
			if (config.enabled) {
				if (existing?.status === "auth-required" && configsEqual(existing.config, config)) continue;
				await this.tryConnectOrFail(config);
			} else if (!existing) {
				this.servers.set(config.name, emptyState(config, "disabled"));
			}
		}
	}

	/**
	 * Build the SDK client for one server: advertises `roots.listChanged` and
	 * `elicitation` (form + url), answers `roots/list` from the live workspace
	 * roots, routes `elicitation/create` to the injected handler, forwards
	 * server logs, and refreshes cached tools/resources/prompts on `list_changed`.
	 */
	private createClient(config: McpServerConfig): Client {
		const client = new Client(
			{ name: "boundless", version: "0.0.1" },
			{
				...mcpSdkOptions(this.logger, { server: config.name }),
				capabilities: { roots: { listChanged: true }, elicitation: { form: {}, url: {} } },
			},
		);
		const serverName = config.name;
		client.setRequestHandler("roots/list", () => ({ roots: this.getRoots() }));
		client.setRequestHandler("elicitation/create", (request, ctx) =>
			this.elicitationHandler({
				serverName: config.name,
				params: request.params,
				signal: ctx.mcpReq.signal,
			}),
		);
		// SDK 2.5 `use()` middleware around every server-to-client request: a
		// handler failure is logged with its method before the SDK answers it.
		for (const method of SERVER_REQUEST_METHODS) {
			client.use(method, async (request, ctx, next) => {
				try {
					return await next(request, ctx);
				} catch (error) {
					this.logger.warn("mcp_server_request_failed", {
						serverName,
						method,
						error: errorMessage(error),
					});
					throw error;
				}
			});
		}
		client.setNotificationHandler("notifications/message", (notification) => {
			forwardMcpServerLog(this.logger, serverName, notification.params);
		});
		client.setNotificationHandler("notifications/tools/list_changed", () =>
			this.refreshFromNotification(serverName, client, "tools"),
		);
		client.setNotificationHandler("notifications/resources/list_changed", () =>
			this.refreshFromNotification(serverName, client, "resources"),
		);
		client.setNotificationHandler("notifications/prompts/list_changed", () =>
			this.refreshFromNotification(serverName, client, "prompts"),
		);
		client.setNotificationHandler("notifications/resources/updated", (notification) => {
			const uri = (notification.params as { uri?: unknown } | undefined)?.uri;
			this.emit({
				serverName,
				kind: "resource-updated",
				...(typeof uri === "string" && { uri }),
			});
		});
		return client;
	}

	private async refreshFromNotification(
		serverName: string,
		client: Client,
		kind: "tools" | "resources" | "prompts",
	): Promise<void> {
		// A notification from a client this server no longer runs is stale.
		if (this.servers.get(serverName)?.client !== client) return;
		try {
			await this.refresh(serverName, kind);
		} catch (error) {
			this.logger.warn("mcp_list_changed_refresh_failed", {
				serverName,
				kind,
				error: errorMessage(error),
			});
		}
	}

	/**
	 * Re-list one slice of a running server's catalog. `resources` re-lists
	 * both resources and resource templates. Listeners hear about it only when
	 * the catalog actually changed, so a helper tool that refreshes before
	 * every listing does not reconfigure the session each time.
	 */
	async refresh(serverName: string, kind: "tools" | "resources" | "prompts"): Promise<void> {
		const client = this.requireClient(serverName);
		const state = this.servers.get(serverName) as McpServerState;
		const requestOptions = { timeout: this.connectTimeoutMs };
		let changed: boolean;
		if (kind === "tools") {
			const tools = await this.listAllTools(client, serverName, requestOptions);
			changed = !sameJson(tools, state.tools);
			state.tools = tools;
		} else if (kind === "resources") {
			const resources = await this.listAllResources(client, serverName, requestOptions);
			const resourceTemplates = await this.listAllResourceTemplates(
				client,
				serverName,
				requestOptions,
			);
			changed =
				!sameJson(resources, state.resources) ||
				!sameJson(resourceTemplates, state.resourceTemplates);
			state.resources = resources;
			state.resourceTemplates = resourceTemplates;
		} else {
			const prompts = await this.listAllPrompts(client, serverName, requestOptions);
			changed = !sameJson(prompts, state.prompts);
			state.prompts = prompts;
		}
		this.logger.info("mcp_list_refreshed", { serverName, kind, changed });
		if (changed) this.emit({ serverName, kind });
	}

	private oauthProviderFor(
		config: Extract<McpServerConfig, { transport: "http" }>,
	): LessOAuthProvider | null {
		if (!this.authStore || config.oauth?.enabled === false) return null;
		if (hasStaticAuthorization(config.headers)) return null;
		const existing = this.oauthProviders.get(config.name);
		if (existing) return existing;
		const provider = new LessOAuthProvider({
			serverName: config.name,
			serverUrl: config.url,
			store: this.authStore,
			...(config.oauth?.scope && { scope: config.oauth.scope }),
			...(config.oauth?.clientMetadataUrl && { clientMetadataUrl: config.oauth.clientMetadataUrl }),
			...(config.oauth?.callbackPort && { callbackPort: config.oauth.callbackPort }),
			onAuthorizationUrl: (serverName, url) => {
				this.logger.info("mcp_oauth_authorization_required", { serverName, url: url.href });
				this.onAuthorizationUrl?.(serverName, url.href);
				this.parkForReauthorization(serverName, url.href);
			},
		});
		this.oauthProviders.set(config.name, provider);
		return provider;
	}

	/** Build the SDK transport for one server entry. */
	private createTransport(
		config: McpServerConfig,
		provider: LessOAuthProvider | null,
	): McpTransport {
		if (config.transport === "stdio") {
			return new StdioClientTransport({
				command: config.command,
				args: config.args,
				env: config.env,
			});
		}
		if (config.transport === "http") {
			return new StreamableHTTPClientTransport(new URL(config.url), {
				...(config.headers && { requestInit: { headers: config.headers } }),
				...(provider && { authProvider: provider }),
			});
		}
		throw new Error(`Unknown transport type: ${(config as { transport: string }).transport}`);
	}

	private async connectServer(config: McpServerConfig): Promise<void> {
		const client = this.createClient(config);

		const provider = config.transport === "http" ? this.oauthProviderFor(config) : null;
		let transport: McpTransport | null = null;

		try {
			transport = this.createTransport(config, provider);

			// Both calls are bounded: see DEFAULT_MCP_CONNECT_TIMEOUT_MS.
			const requestOptions = { timeout: this.connectTimeoutMs };
			await client.connect(transport, requestOptions);
			await this.applyLogLevel(client, config, requestOptions);

			const tools = await this.listAllTools(client, config.name, requestOptions);
			const tasks = await McpTaskRunner.open(client, {
				server: config.name,
				endpoint: {
					name: config.name,
					transport: config.transport,
					...(config.transport === "stdio"
						? { command: config.command, ...(config.args && { args: config.args }) }
						: { url: config.url }),
				},
				store: this.taskRefStore,
				logger: this.logger,
			});
			const capabilities = client.getServerCapabilities();
			const resources = capabilities?.resources
				? await this.listOptional(config.name, "resources", () =>
						this.listAllResources(client, config.name, requestOptions),
					)
				: [];
			const resourceTemplates = capabilities?.resources
				? await this.listOptional(config.name, "resource_templates", () =>
						this.listAllResourceTemplates(client, config.name, requestOptions),
					)
				: [];
			const prompts = capabilities?.prompts
				? await this.listOptional(config.name, "prompts", () =>
						this.listAllPrompts(client, config.name, requestOptions),
					)
				: [];
			const version = client.getServerVersion();
			const serverInfo: McpServerInfo | null = version
				? {
						name: version.name,
						version: version.version,
						...(version.title && { title: version.title }),
					}
				: null;

			this.servers.set(config.name, {
				...emptyState(config, "running"),
				client,
				tools,
				transport,
				...(tasks && { tasks }),
				serverInfo,
				instructions: client.getInstructions() ?? null,
				resources,
				resourceTemplates,
				prompts,
			});

			this.logger.info("mcp_server_connected", {
				serverName: config.name,
				transport: config.transport,
				toolCount: tools.length,
				resourceCount: resources.length,
				promptCount: prompts.length,
				...(serverInfo && { serverInfo }),
			});
		} catch (error) {
			try {
				await client.close();
			} catch {
				// Ignore close errors
			}

			const authUrl = provider?.pendingAuthorizationUrl;
			if (provider && authUrl && transport instanceof StreamableHTTPClientTransport) {
				this.servers.set(config.name, {
					...emptyState(config, "auth-required", "Authorization required"),
					authUrl,
				});
				void this.awaitAuthorization(config, provider, transport);
				return;
			}

			throw new Error(`Failed to connect to MCP server ${config.name}: ${errorMessage(error)}`);
		}
	}

	/**
	 * A running http server asked for a new grant mid-session: a 403
	 * `insufficient_scope` step-up, or a 401 whose refresh failed. Park it as
	 * `auth-required` with the URL so /mcp shows it, and run the same
	 * wait → finishAuth → reconnect path as an initial connect. The callback
	 * fires for initial connects too; those servers are not yet `running`, and
	 * `connectServer` parks them itself.
	 */
	private parkForReauthorization(serverName: string, authUrl: string): void {
		const state = this.servers.get(serverName);
		if (state?.status !== "running") return;
		const { config, transport, client } = state;
		const provider = this.oauthProviders.get(serverName);
		if (!provider || !(transport instanceof StreamableHTTPClientTransport)) return;
		this.servers.set(serverName, {
			...emptyState(config, "auth-required", "Re-authorization required"),
			authUrl,
		});
		this.logger.info("mcp_oauth_reauthorization_required", { serverName });
		this.emit({ serverName, kind: "status" });
		void this.awaitAuthorization(config, provider, transport, client);
	}

	/**
	 * Wait for the browser callback, redeem the code, and reconnect. Runs in
	 * the background so an unauthorized server never blocks attach; listeners
	 * get a `status` event when the server comes up (or fails). `previous` is
	 * the client of a session parked mid-flight; it is closed once the grant
	 * settles, before the reconnect.
	 */
	private async awaitAuthorization(
		config: McpServerConfig,
		provider: LessOAuthProvider,
		transport: StreamableHTTPClientTransport,
		previous: Client | null = null,
	): Promise<void> {
		const generation = (this.authGeneration.get(config.name) ?? 0) + 1;
		this.authGeneration.set(config.name, generation);
		const current = () => this.authGeneration.get(config.name) === generation;
		const closePrevious = async () => {
			try {
				await previous?.close();
			} catch {
				// Ignore close errors
			}
		};
		try {
			const params = await provider.waitForAuthorization(this.authTimeoutMs);
			if (!current()) return;
			await transport.finishAuth(params);
			await closePrevious();
			if (!current()) return;
			this.logger.info("mcp_oauth_authorized", { serverName: config.name });
			await this.tryConnectOrFail(config);
		} catch (error) {
			if (!current()) return;
			const message = `Authorization failed: ${errorMessage(error)}`;
			this.logger.error("mcp_oauth_failed", { serverName: config.name, error: message });
			this.servers.set(config.name, emptyState(config, "failed", message));
		} finally {
			await closePrevious();
		}
		if (current()) this.emit({ serverName: config.name, kind: "status" });
	}

	/** Cancel a pending OAuth grant for one server. */
	private cancelAuthorization(serverName: string): void {
		this.authGeneration.set(serverName, (this.authGeneration.get(serverName) ?? 0) + 1);
		this.oauthProviders.get(serverName)?.dispose();
		this.oauthProviders.delete(serverName);
	}

	/**
	 * Send `logging/setLevel` when the entry configures `logLevel` and the
	 * server advertises `capabilities.logging`. Runs on every connect, so a
	 * reload that changes `logLevel` (a config change → reconnect) re-applies
	 * it. A rejection is logged and never fails the connection.
	 */
	private async applyLogLevel(
		client: Client,
		config: McpServerConfig,
		requestOptions: { timeout: number },
	): Promise<void> {
		if (!config.logLevel || !client.getServerCapabilities()?.logging) return;
		try {
			await client.setLoggingLevel(config.logLevel, requestOptions);
		} catch (error) {
			this.logger.warn("mcp_server_set_log_level_failed", {
				serverName: config.name,
				level: config.logLevel,
				error: errorMessage(error),
			});
		}
	}

	/** A failed optional catalog listing is logged and leaves that catalog empty. */
	private async listOptional<T>(
		serverName: string,
		kind: ListKind,
		list: () => Promise<T[]>,
	): Promise<T[]> {
		try {
			return await list();
		} catch (error) {
			this.logger.warn("mcp_list_failed", { serverName, kind, error: errorMessage(error) });
			return [];
		}
	}

	/**
	 * Walk every page of one `*\/list` request. A repeated cursor, the page
	 * ceiling, or the item ceiling stops the walk with a warning so a partial
	 * catalog is visible in the log rather than silently mistaken for the
	 * whole one.
	 */
	private async listAllPages<T>(
		serverName: string,
		kind: ListKind,
		fetchPage: (cursor: string | undefined) => Promise<Page<T>>,
	): Promise<T[]> {
		const event = `mcp_${kind}_list_truncated`;
		const items: T[] = [];
		const seenCursors = new Set<string>();
		let cursor: string | undefined;
		for (let page = 0; page < MAX_MCP_LIST_PAGES; page++) {
			const result = await fetchPage(cursor);
			items.push(...result.items);
			const next = result.nextCursor;
			if (items.length >= MAX_MCP_LIST_ITEMS) {
				if (items.length > MAX_MCP_LIST_ITEMS || next) {
					this.logger.warn(event, {
						serverName,
						reason: "item_limit",
						limit: MAX_MCP_LIST_ITEMS,
						pages: page + 1,
					});
				}
				return items.slice(0, MAX_MCP_LIST_ITEMS);
			}
			if (!next) return items;
			if (seenCursors.has(next)) {
				this.logger.warn(event, {
					serverName,
					reason: "repeated_cursor",
					cursor: next,
					pages: page + 1,
				});
				return items;
			}
			seenCursors.add(next);
			cursor = next;
		}
		this.logger.warn(event, {
			serverName,
			reason: "page_limit",
			limit: MAX_MCP_LIST_PAGES,
			[kind]: items.length,
		});
		return items;
	}

	private listAllTools(
		client: Client,
		serverName: string,
		requestOptions: { timeout: number },
	): Promise<Tool[]> {
		return this.listAllPages(serverName, "tools", async (cursor) => {
			const result = await client.listTools(cursor ? { cursor } : undefined, requestOptions);
			return { items: result.tools ?? [], nextCursor: result.nextCursor };
		});
	}

	private listAllResources(
		client: Client,
		serverName: string,
		requestOptions: { timeout: number },
	): Promise<Resource[]> {
		return this.listAllPages(serverName, "resources", async (cursor) => {
			const result = await client.listResources(cursor ? { cursor } : undefined, requestOptions);
			return { items: result.resources ?? [], nextCursor: result.nextCursor };
		});
	}

	private listAllResourceTemplates(
		client: Client,
		serverName: string,
		requestOptions: { timeout: number },
	): Promise<ResourceTemplateType[]> {
		return this.listAllPages(serverName, "resource_templates", async (cursor) => {
			const result = await client.listResourceTemplates(
				cursor ? { cursor } : undefined,
				requestOptions,
			);
			return { items: result.resourceTemplates ?? [], nextCursor: result.nextCursor };
		});
	}

	private listAllPrompts(
		client: Client,
		serverName: string,
		requestOptions: { timeout: number },
	): Promise<Prompt[]> {
		return this.listAllPages(serverName, "prompts", async (cursor) => {
			const result = await client.listPrompts(cursor ? { cursor } : undefined, requestOptions);
			return { items: result.prompts ?? [], nextCursor: result.nextCursor };
		});
	}

	private requireClient(serverName: string): Client {
		const client = this.getClient(serverName);
		if (!client) throw new Error(`MCP server '${serverName}' is not running`);
		return client;
	}

	/** `resources/read` against a running server. */
	async readResource(serverName: string, uri: string): Promise<ReadResourceResult> {
		return this.requireClient(serverName).readResource(
			{ uri },
			{ timeout: this.connectTimeoutMs, cacheMode: "bypass" },
		);
	}

	/** `resources/subscribe`; updates arrive as `resource-updated` change events. */
	async subscribeResource(serverName: string, uri: string): Promise<void> {
		const client = this.requireClient(serverName);
		if (!client.getServerCapabilities()?.resources?.subscribe) {
			throw new Error(`MCP server '${serverName}' does not support resource subscriptions`);
		}
		await client.subscribeResource({ uri }, { timeout: this.connectTimeoutMs });
		const state = this.servers.get(serverName);
		if (state && !state.subscriptions.includes(uri)) state.subscriptions.push(uri);
	}

	/** `resources/unsubscribe`. */
	async unsubscribeResource(serverName: string, uri: string): Promise<void> {
		const client = this.requireClient(serverName);
		await client.unsubscribeResource({ uri }, { timeout: this.connectTimeoutMs });
		const state = this.servers.get(serverName);
		if (state) state.subscriptions = state.subscriptions.filter((entry) => entry !== uri);
	}

	/** `prompts/get` against a running server. */
	async getPrompt(
		serverName: string,
		name: string,
		args?: Record<string, string>,
	): Promise<GetPromptResult> {
		return this.requireClient(serverName).getPrompt(
			{ name, ...(args && { arguments: args }) },
			{ timeout: this.connectTimeoutMs },
		);
	}

	/** Lifecycle status of one configured server, or undefined when unknown. */
	getServerStatus(serverName: string): McpServerStatus | undefined {
		return this.servers.get(serverName)?.status;
	}

	/** The cached `tools/list` entry for one tool of a running server. */
	getTool(serverName: string, toolName: string): Tool | undefined {
		const state = this.servers.get(serverName);
		if (state?.status !== "running") return undefined;
		return state.tools.find((tool) => tool.name === toolName);
	}

	/** `instructions` from every running server that sent them, in config order. */
	getServerInstructions(): Array<{ serverName: string; title?: string; instructions: string }> {
		const result: Array<{ serverName: string; title?: string; instructions: string }> = [];
		for (const [serverName, state] of this.servers.entries()) {
			if (state.status !== "running" || !state.instructions) continue;
			const title = state.serverInfo?.title ?? state.serverInfo?.name;
			result.push({ serverName, ...(title && { title }), instructions: state.instructions });
		}
		return result;
	}

	/**
	 * Terminates all running servers; stdio subprocesses get SIGTERM, then SIGKILL after 2s.
	 * Pending OAuth grants are cancelled.
	 */
	async terminateAll(): Promise<void> {
		const promises: Promise<void>[] = [];

		for (const [serverName, state] of this.servers.entries()) {
			if (state.status === "running" && state.client) {
				promises.push(this.terminateServer(serverName, state));
			}
		}
		for (const serverName of Array.from(this.oauthProviders.keys())) {
			this.cancelAuthorization(serverName);
		}

		await Promise.all(promises);
	}

	private async terminateServer(serverName: string, state: McpServerState): Promise<void> {
		this.cancelAuthorization(serverName);
		try {
			// Detach in-flight tasks first so their references survive for resume.
			const tasks = state.tasks;
			state.tasks = undefined;
			await tasks?.close();
			// Closing a stdio client sends SIGTERM; SIGKILL follows after a 2s grace.
			await state.client?.close();

			if (isStdioTransport(state.transport)) {
				// Note: Accessing StdioClientTransport.process is an internal SDK detail.
				// This implementation verified against @modelcontextprotocol/client (SDK v2).
				// If the SDK changes this field location, this will need updating.
				const processField = state.transport as {
					process?: {
						pid?: number;
						killed?: boolean;
						exitCode?: number | null;
						signalCode?: string | null;
						kill(signal: string): void;
					};
				};
				const process = processField.process;
				const hasExited = () =>
					process?.exitCode != null || process?.signalCode != null || process?.killed === true;
				if (process?.pid && !hasExited()) {
					await new Promise((resolve) => setTimeout(resolve, 2000));
				}
				if (process?.pid && !hasExited()) {
					try {
						process.kill("SIGKILL");
					} catch {
						// Process might already be dead
					}
				}
			}

			this.logger.info("mcp_server_terminated", { serverName });
		} catch (error) {
			this.logger.warn("mcp_server_terminate_error", {
				serverName,
				error: errorMessage(error),
			});
		} finally {
			const currentState = this.servers.get(serverName);
			if (currentState) {
				Object.assign(currentState, emptyState(currentState.config, "not-spawned"));
			}
		}
	}

	getRunningTools(): Map<string, { tools: Tool[]; config: McpServerConfig }> {
		const result = new Map<string, { tools: Tool[]; config: McpServerConfig }>();

		for (const [serverName, state] of this.servers.entries()) {
			if (state.status === "running") {
				result.set(serverName, { tools: state.tools, config: state.config });
			}
		}

		return result;
	}

	getServerStates(): Map<string, McpServerState> {
		return new Map(this.servers);
	}

	getClient(serverName: string): Client | null {
		const state = this.servers.get(serverName);
		if (state?.status === "running") {
			return state.client;
		}
		return null;
	}

	/** The MCP Tasks runner of a running server, if the server supports tasks. */
	getTaskRunner(serverName: string): McpTaskRunner | undefined {
		const state = this.servers.get(serverName);
		return state?.status === "running" ? state.tasks : undefined;
	}

	/** Persisted MCP task references (active and detached), optionally for one server. */
	listTaskRefs(serverName?: string): McpTaskRef[] {
		return this.taskRefStore.list(serverName);
	}

	private requireTaskRunner(serverName: string): McpTaskRunner {
		const runner = this.getTaskRunner(serverName);
		if (!runner)
			throw new Error(`MCP server '${serverName}' is not running or does not support tasks`);
		return runner;
	}

	/** Re-attach to a persisted task and wait for its raw `CallToolResult`. */
	async resumeTask(
		serverName: string,
		taskId: string,
		options: Parameters<McpTaskRunner["resume"]>[1] = {},
	): Promise<unknown> {
		return this.requireTaskRunner(serverName).resume(taskId, options);
	}

	/** Send `tasks/cancel` for a persisted task and drop its reference. */
	async cancelTask(serverName: string, taskId: string): Promise<void> {
		await this.requireTaskRunner(serverName).cancel(taskId);
	}

	private async tryConnectOrFail(config: McpServerConfig, result?: ReloadResult): Promise<void> {
		try {
			await this.connectServer(config);
		} catch (error) {
			const message = errorMessage(error);
			this.logger.error("mcp_server_failed", {
				serverName: config.name,
				error: message,
			});

			this.servers.set(config.name, emptyState(config, "failed", message));

			result?.failed.push(config.name);
		}
	}

	/**
	 * Hot-reload: diff old vs new configs by name and reconcile state.
	 * - Added: new server name not in current state → spawn/connect
	 * - Removed: current server not in new configs → terminate
	 * - Changed: config differs (command, url, enabled, etc.) → terminate old, spawn new
	 * - Unchanged: skip
	 * Returns { added, removed, changed, failed } for TUI display.
	 */
	async reload(newConfigs: McpServerConfig[]): Promise<ReloadResult> {
		const result: ReloadResult = {
			added: [],
			removed: [],
			changed: [],
			failed: [],
		};

		const newConfigsByName = new Map<string, McpServerConfig>();
		const reconnected: string[] = [];
		for (const config of newConfigs) {
			newConfigsByName.set(config.name, config);
		}

		const currentNames = Array.from(this.servers.keys());
		for (const currentName of currentNames) {
			const currentState = this.servers.get(currentName);
			if (!currentState) continue;

			const newConfig = newConfigsByName.get(currentName);

			if (!newConfig) {
				result.removed.push(currentName);
				await this.terminateServer(currentName, currentState);
				this.servers.delete(currentName);
			} else if (!configsEqual(currentState.config, newConfig)) {
				result.changed.push(currentName);
				await this.terminateServer(currentName, currentState);
				this.servers.delete(currentName);

				if (newConfig.enabled) {
					await this.tryConnectOrFail(newConfig, result);
				} else {
					this.servers.set(newConfig.name, emptyState(newConfig, "disabled"));
				}
			}
		}

		for (const newConfig of newConfigs) {
			if (!this.servers.has(newConfig.name)) {
				result.added.push(newConfig.name);

				if (newConfig.enabled) {
					await this.tryConnectOrFail(newConfig, result);
				} else {
					this.servers.set(newConfig.name, emptyState(newConfig, "disabled"));
				}
			} else {
				// Unchanged config: reconnect a server that was disabled and is now enabled.
				const currentState = this.servers.get(newConfig.name);
				if (currentState && currentState.status === "disabled" && newConfig.enabled) {
					this.servers.delete(newConfig.name);

					await this.tryConnectOrFail(newConfig, result);
					reconnected.push(newConfig.name);
				}
			}
		}

		// Tool-set subscribers rebuild and re-send `session:configure` (R-BL18).
		for (const serverName of new Set([
			...result.added,
			...result.removed,
			...result.changed,
			...reconnected,
		])) {
			this.emit({ serverName, kind: "status" });
		}

		return result;
	}
}
