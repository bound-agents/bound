/**
 * MCP subsystem: client connections, command generation, and tool definitions.
 */

import type { BmsSubprocess, MCPServerConfig, Tool } from "@bound/agent";
import {
	AuthChallengeRaisedError,
	createBmsInstallCommand,
	createBmsMcpCommand,
	createClusterConfigMcpTaskRefStore,
	createDocumentsMcpServer,
	createVisualizerMcpServer,
	createWorkspoolStatusCommand,
	type DocumentSource,
	generateMCPCommands,
	generateRemoteMCPProxyCommands,
	MCPClient,
	McpOAuthProvider,
	oauthLogFields,
	updateHostMCPInfo,
} from "@bound/agent";
import type { AppContext } from "@bound/core";
import type { ToolDefinition } from "@bound/llm";
import type { CommandContext, CommandDefinition } from "@bound/sandbox";
import {
	BUILTIN_DOCUMENTS_SERVER_NAME,
	BUILTIN_VISUALIZER_SERVER_NAME,
	formatError,
	type Logger,
	type McpConfig,
} from "@bound/shared";

/** The slice of `Sandbox.executor` the MCP live-reload paths drive. */
interface LinuxExecutorCommandSync {
	syncCommands(definitions: CommandDefinition[], context: CommandContext): Promise<void>;
}

/**
 * Replace the unkernel guest's host commands with the live set. `syncCommands`
 * drops anything not passed, so the built-in `workspool` command and the remote
 * MCP proxies ride along with this host's MCP commands, matching `initSandbox`.
 * A warm VM picks the change up at once; a cold one links it at the next boot.
 */
async function syncLinuxExecutorCommands(
	executor: LinuxExecutorCommandSync | null | undefined,
	mcpCommands: CommandDefinition[],
	remoteMcpCommands: CommandDefinition[],
	commandContext: CommandContext,
	logger: Logger,
): Promise<void> {
	if (!executor) return;
	try {
		await executor.syncCommands(
			[
				createWorkspoolStatusCommand(),
				createBmsMcpCommand(),
				createBmsInstallCommand(),
				...mcpCommands,
				...remoteMcpCommands,
			],
			commandContext,
		);
	} catch (error) {
		logger.warn("[mcp] Failed to sync MCP commands into the unkernel executor", {
			error: formatError(error),
		});
	}
}

export interface McpResult {
	mcpClientsMap: Map<string, MCPClient>;
	mcpCommands: CommandDefinition[];
	mcpServerNames: Set<string>;
	mcpToolDefinitions: ToolDefinition[];
	confirmGates: Map<string, string[]>;
}

/**
 * Build LLM ToolDefinitions for MCP servers — one per server using subcommand dispatch schema.
 * @param serverNames - Set of connected server names from MCPCommandsResult
 */
export function buildMcpToolDefinitions(serverNames: Set<string>): ToolDefinition[] {
	const definitions: ToolDefinition[] = [];
	for (const serverName of serverNames) {
		definitions.push({
			type: "function",
			function: {
				name: serverName,
				description: `${serverName} MCP server tools. Call with subcommand="help" to list available tools and their parameters.`,
				parameters: {
					type: "object",
					properties: {
						subcommand: {
							type: "string",
							description:
								'Tool to invoke on this server. Use "help" to list available subcommands.',
						},
					},
					required: ["subcommand"],
					additionalProperties: true,
				},
			},
		});
	}
	return definitions;
}

type McpClientFactory = (serverCfg: MCPServerConfig) => MCPClient;

/** The slice of the BMS MCP host (#467) client construction needs. */
interface BmsMcpSpawnerSource {
	spawnerFor(config: MCPServerConfig): () => Promise<BmsSubprocess>;
	release(name: string): Promise<void>;
}

/**
 * Late-bound BMS MCP host (#467). The host needs the ClusterFs, which Phase 3
 * builds after Phase 2 connects MCP servers, so a `bms` server connected
 * before it is set fails once and the post-startup reload retries it.
 */
let bmsMcpHost: BmsMcpSpawnerSource | null = null;

export function setBmsMcpHost(host: BmsMcpSpawnerSource | null): void {
	bmsMcpHost = host;
}

/** The lazy spawner a `bms` server's client connects through. */
function bmsSpawnFor(serverCfg: MCPServerConfig): (() => Promise<BmsSubprocess>) | undefined {
	if (serverCfg.transport !== "bms") return undefined;
	return () => {
		if (!bmsMcpHost) {
			return Promise.reject(
				new Error(`BMS executor not ready yet for MCP server "${serverCfg.name}"`),
			);
		}
		return bmsMcpHost.spawnerFor(serverCfg)();
	};
}

/**
 * Late-bound VFS reader for the built-in document viewer (#167). The ClusterFs
 * is built in Phase 3, after Phase 2 connects MCP servers; until it is set the
 * viewer's tool answers "VFS not ready" instead of failing the connect.
 */
let builtinDocumentSource: DocumentSource | null = null;

export function setBuiltinDocumentSource(source: DocumentSource | null): void {
	builtinDocumentSource = source;
}

/** The in-process server factory for a `builtin` entry, by reserved name. */
function inProcessServerFor(serverCfg: MCPServerConfig) {
	if (serverCfg.transport !== "builtin") return undefined;
	if (serverCfg.name === BUILTIN_DOCUMENTS_SERVER_NAME) {
		return () => createDocumentsMcpServer({ getSource: () => builtinDocumentSource });
	}
	if (serverCfg.name === BUILTIN_VISUALIZER_SERVER_NAME) {
		return () => createVisualizerMcpServer();
	}
	return undefined;
}

/** Production client factory: task references persist in the synced cluster_config (#516). */
function defaultMcpClientFactory(appContext: AppContext): McpClientFactory {
	const taskRefStore = createClusterConfigMcpTaskRefStore(appContext.db, appContext.siteId);
	return (serverCfg) => {
		const bmsSpawn = bmsSpawnFor(serverCfg);
		const inProcessServer = inProcessServerFor(serverCfg);
		return new MCPClient(serverCfg, {
			taskRefStore,
			...(bmsSpawn && { bmsSpawn }),
			...(inProcessServer && { inProcessServer }),
		});
	};
}

interface ConnectedMcpServer {
	serverCfg: MCPServerConfig;
	client: MCPClient;
	tools: Tool[];
}

interface FailedMcpServer {
	serverCfg: MCPServerConfig;
	error: unknown;
	/** The provider wired for this attempt, so the failure log can name the OAuth cause (#318). */
	authProvider?: unknown;
}

interface PendingAuthMcpServer {
	serverCfg: MCPServerConfig;
	client: MCPClient;
	challengeId: string;
	/** The provider that raised the challenge; its observed token failure is the reason (#318). */
	authProvider?: unknown;
}

/** Why a challenge was raised, when the provider observed a failed token request (#318). */
function pendingAuthLogFields(provider: unknown): Record<string, unknown> | undefined {
	if (!(provider instanceof McpOAuthProvider)) return undefined;
	const fields = provider.tokenFailureLogFields();
	return Object.keys(fields).length > 0 ? fields : undefined;
}

type McpConnectionAttempt =
	| ({ ok: true } & ConnectedMcpServer)
	| ({ ok: false; pendingAuth: true } & PendingAuthMcpServer)
	| ({ ok: false; pendingAuth?: false } & FailedMcpServer);

/** Default bound on a reload-path `connect()` + `listTools()` (#492). */
const MCP_CONNECT_TIMEOUT_MS = 30_000;
/** Default bound on a reload-path `disconnect()` (#492). */
const MCP_DISCONNECT_TIMEOUT_MS = 10_000;

class McpOperationTimeoutError extends Error {
	constructor(operation: string, serverName: string, ms: number) {
		super(`MCP ${operation} for ${serverName} timed out after ${ms}ms`);
		this.name = "McpOperationTimeoutError";
	}
}

/**
 * Race `promise` against a timer. `ms` undefined means unbounded. The timer is
 * unref'd so a pending bound never pins process exit, and cleared on settle.
 */
function withTimeout<T>(
	promise: Promise<T>,
	ms: number | undefined,
	operation: string,
	serverName: string,
): Promise<T> {
	if (ms === undefined) return promise;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new McpOperationTimeoutError(operation, serverName, ms)), ms);
		(timer as { unref?: () => void }).unref?.();
	});
	return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Per-operation bounds for a connect attempt; omitted fields stay unbounded. */
interface McpConnectTimeouts {
	connectMs?: number;
	disconnectMs?: number;
	signal?: AbortSignal;
}

async function connectMcpServer(
	serverCfg: MCPServerConfig,
	createClient: McpClientFactory,
	logger: Logger,
	provideAuth?: (server: MCPServerConfig) => MCPServerConfig,
	timeouts: McpConnectTimeouts = {},
): Promise<McpConnectionAttempt> {
	let client: MCPClient | null = null;
	let effectiveCfg: MCPServerConfig = serverCfg;
	try {
		// Wire the OAuth provider onto the config before the client is built, so a
		// server with auth:{type:"oauth"} rides the provider-driven path (R-MO2).
		// Servers without an auth block pass through unchanged (byte-identical).
		effectiveCfg = provideAuth ? provideAuth(serverCfg) : serverCfg;
		const built = createClient(effectiveCfg);
		client = built;
		const tools = await withTimeout(
			(async () => {
				await built.connect(timeouts.signal);
				timeouts.signal?.throwIfAborted();
				return built.listTools();
			})(),
			timeouts.connectMs,
			"connect",
			serverCfg.name,
		);
		timeouts.signal?.throwIfAborted();
		return { ok: true, serverCfg: effectiveCfg, client, tools };
	} catch (error) {
		if (timeouts.signal?.aborted) {
			void client?.disconnect().catch(() => {});
			return { ok: false, serverCfg, error };
		}
		// R-MO13: a connect-time 401/403 from an oauth-configured server makes the
		// provider raise a challenge and throw AuthChallengeRaisedError. That is NOT
		// a dead connect failure — the server is pending auth. Keep the client (its
		// transport is already torn down by the throw, but reconnect() rebuilds it,
		// R-MO13b) so the caller can hold it in a reconnectable state and surface a
		// consent affordance instead of logging a bare WARN.
		if (error instanceof AuthChallengeRaisedError && client) {
			return {
				ok: false,
				pendingAuth: true,
				serverCfg,
				client,
				challengeId: error.challengeId,
				authProvider: effectiveCfg.authProvider,
			};
		}
		// #299: a terminal OAuth rejection (invalid_grant / invalid_client) that
		// escaped the SDK's own retry is a lost grant, not a dead server. The
		// provider clears the rejected tokens and raises a fresh challenge so the
		// client stays reconnectable. Transient errors come back null and fall
		// through to the ordinary failure path with credentials untouched.
		const provider = effectiveCfg.authProvider;
		if (client && provider instanceof McpOAuthProvider) {
			const raised = await provider.raiseIfGrantLost(error).catch((recoveryError: unknown) => {
				// #318: a failed token clear or raise is logged, then the connect
				// falls through to the ordinary failure path below.
				logger.warn(`[mcp] grant-loss recovery failed for ${serverCfg.name}`, {
					error: formatError(recoveryError),
					...oauthLogFields(error, provider),
				});
				return null;
			});
			if (raised) {
				return {
					ok: false,
					pendingAuth: true,
					serverCfg,
					client,
					challengeId: raised.challengeId,
					authProvider: provider,
				};
			}
		}
		if (error instanceof McpOperationTimeoutError && client) {
			// The hung connect may still settle later; tear its transport down in
			// the background (bounded) so a late session does not leak.
			void withTimeout(
				client.disconnect(),
				timeouts.disconnectMs,
				"disconnect",
				serverCfg.name,
			).catch(() => {});
		} else if (client?.isConnected()) {
			try {
				await withTimeout(client.disconnect(), timeouts.disconnectMs, "disconnect", serverCfg.name);
			} catch {
				// Best-effort cleanup after a partial startup failure.
			}
		}
		return { ok: false, serverCfg, error, authProvider: effectiveCfg.authProvider };
	}
}

/**
 * Connect configured MCP servers concurrently and return connected clients in config order.
 */
export async function connectConfiguredMcpServers(
	serverConfigs: MCPServerConfig[],
	logger: Logger,
	createClient: McpClientFactory = (serverCfg) => new MCPClient(serverCfg),
	provideAuth?: (server: MCPServerConfig) => MCPServerConfig,
): Promise<Map<string, MCPClient>> {
	const mcpClientsMap = new Map<string, MCPClient>();
	const attempts = await Promise.all(
		serverConfigs.map((serverCfg) =>
			connectMcpServer(serverCfg, createClient, logger, provideAuth),
		),
	);

	for (const attempt of attempts) {
		if (attempt.ok) {
			mcpClientsMap.set(attempt.serverCfg.name, attempt.client);
			logger.info(
				`[mcp] Connected to server: ${attempt.serverCfg.name} (${attempt.serverCfg.transport}), tools: ${attempt.tools.map((t) => t.name).join(", ") || "(none)"}`,
			);
		} else if (attempt.pendingAuth) {
			// R-MO13: a raised challenge, not a dead connect. Hold the client so the
			// server is reconnectable once consent resolves (R-MO13b), and surface the
			// challenge id at INFO rather than a bare WARN.
			mcpClientsMap.set(attempt.serverCfg.name, attempt.client);
			logger.info(
				`[mcp] Server ${attempt.serverCfg.name} needs authorization; raised challenge ${attempt.challengeId}. Run \`bound login ${attempt.serverCfg.name}\` or use the Connections consent card.`,
				pendingAuthLogFields(attempt.authProvider),
			);
		} else {
			logger.warn(`[mcp] Failed to connect to ${attempt.serverCfg.name}`, {
				error: formatError(attempt.error),
				...oauthLogFields(attempt.error, attempt.authProvider),
			});
		}
	}

	return mcpClientsMap;
}

export async function initMcp(
	appContext: AppContext,
	provideAuth?: (server: MCPServerConfig) => MCPServerConfig,
	/** Effective config (local `mcp.json` + cluster servers, #492); defaults to `mcp.json`. */
	effectiveConfig?: McpConfig | null,
): Promise<McpResult> {
	// Build a named Map so the agent loop can look up clients by server name
	appContext.logger.info("Initializing MCP servers...");
	const localResult = appContext.optionalConfig.mcp;
	const mcpConfig: McpConfig | null =
		effectiveConfig !== undefined
			? effectiveConfig
			: localResult?.ok
				? (localResult.value as McpConfig)
				: null;
	let mcpClientsMap = new Map<string, MCPClient>();
	if (mcpConfig && mcpConfig.servers.length > 0) {
		appContext.logger.info(`[mcp] Found ${mcpConfig.servers.length} server(s) in config`);

		mcpClientsMap = await connectConfiguredMcpServers(
			mcpConfig.servers as unknown as MCPServerConfig[],
			appContext.logger,
			defaultMcpClientFactory(appContext),
			provideAuth,
		);
	} else {
		appContext.logger.info("[mcp] No MCP servers configured");
	}

	// Build confirm gates map from MCP config (R-U32)
	const confirmGates = new Map<string, string[]>();
	for (const serverCfg of mcpConfig?.servers ?? []) {
		if (serverCfg.confirm && serverCfg.confirm.length > 0) {
			confirmGates.set(serverCfg.name, serverCfg.confirm);
		}
	}

	const { commands: mcpCommands, serverNames: mcpServerNames } = await generateMCPCommands(
		mcpClientsMap,
		confirmGates,
	);
	appContext.logger.info(`[mcp] Generated ${mcpCommands.length} MCP command definition(s)`);

	// hosts.mcp_tools drives relay routing to this host's MCP servers.
	await updateHostMCPInfo(appContext.db, appContext.siteId, mcpClientsMap, appContext.logger);

	// Build LLM ToolDefinitions — one per server, using subcommand dispatch schema.
	const mcpToolDefinitions = buildMcpToolDefinitions(mcpServerNames);
	if (mcpToolDefinitions.length > 0) {
		appContext.logger.info(
			`[mcp] Registered ${mcpToolDefinitions.length} server(s) for LLM: ${mcpToolDefinitions.map((t) => t.function.name).join(", ")}`,
		);
	}

	return { mcpClientsMap, mcpCommands, mcpServerNames, mcpToolDefinitions, confirmGates };
}

/**
 * Result of diffing two MCP configurations.
 */
export interface McpServerDiff {
	added: McpConfig["servers"];
	removed: McpConfig["servers"];
	changed: McpConfig["servers"]; // new config for servers whose config changed
}

/**
 * Compare two MCP configs and return which servers were added, removed, or changed.
 * Servers are matched by name; any config field difference counts as "changed".
 */
export function diffMcpConfigs(oldConfig: McpConfig, newConfig: McpConfig): McpServerDiff {
	const oldByName = new Map(oldConfig.servers.map((s) => [s.name, s]));
	const newByName = new Map(newConfig.servers.map((s) => [s.name, s]));

	const added: McpConfig["servers"] = [];
	const removed: McpConfig["servers"] = [];
	const changed: McpConfig["servers"] = [];

	// Find added and changed
	for (const [name, newServer] of newByName) {
		const oldServer = oldByName.get(name);
		if (!oldServer) {
			added.push(newServer);
		} else if (JSON.stringify(oldServer) !== JSON.stringify(newServer)) {
			changed.push(newServer);
		}
	}

	// Find removed
	for (const [name, oldServer] of oldByName) {
		if (!newByName.has(name)) {
			removed.push(oldServer);
		}
	}

	return { added, removed, changed };
}

/**
 * Configuration for MCP hot-reload.
 */
export interface McpReloadConfig {
	signal?: AbortSignal;
	/** Retry publication of already-applied connection changes. */
	refresh?: boolean;
	/** Connection state is live before command and capability publication. */
	onConnectionsApplied?: (failed: readonly string[]) => void;
	appContext: AppContext;
	/** The shared mutable client map — mutated in place. */
	mcpClientsMap: Map<string, MCPClient>;
	/** The current server names set — mutated in place. */
	mcpServerNames: Set<string>;
	/** Confirm gates map — mutated in place. */
	confirmGates: Map<string, string[]>;
	/** The sandbox instance (its executor takes the live command set). */
	// biome-ignore lint/suspicious/noExplicitAny: sandbox type is opaque from createSandbox
	sandbox: any;
	/** Command context the bridged commands run with. */
	commandContext: CommandContext;
	/** Previous MCP config for diffing. */
	oldConfig: McpConfig;
	/** New MCP config to apply. */
	newConfig: McpConfig;
	/**
	 * OAuth provider wiring hook (R-MO2), mirroring the startup path. For an
	 * oauth-configured server this returns the config with `authProvider` stamped
	 * on so a connect-time 401 raises a challenge instead of dead-failing (R-MO13).
	 * Servers without an `auth` block pass through unchanged. Omit on hosts with no
	 * oauth-configured server (the whole feature stays inert).
	 */
	provideAuth?: (server: MCPServerConfig) => MCPServerConfig;
	/** Client factory override for tests; defaults to `new MCPClient(cfg)`. */
	createClient?: McpClientFactory;
	/**
	 * Bound on each server's `connect()` + `listTools()`. A hung connect would
	 * otherwise stall the serialized reload queue forever; on timeout the server
	 * lands in `failed` so the next reload retries it. Default 30s.
	 */
	connectTimeoutMs?: number;
	/** Bound on each `disconnect()`; on timeout the client is dropped anyway. Default 10s. */
	disconnectTimeoutMs?: number;
}

/**
 * Result of an MCP reload operation.
 */
export interface McpReloadResult {
	added: string[];
	removed: string[];
	changed: string[];
	failed: string[];
	/**
	 * Servers whose connect-time 401 raised an OAuth challenge (R-MO13). They are
	 * in the client map and reconnectable once consent resolves (R-MO13b) — not a
	 * dead failure, not a usable add, so they are reported distinctly.
	 */
	pendingAuth: string[];
}

/**
 * Config for an in-place reconnect of one server whose OAuth challenge resolved.
 */
export interface McpReconnectConfig {
	signal?: AbortSignal;
	appContext: AppContext;
	/** The shared mutable client map — read, not mutated (the server stays in it). */
	mcpClientsMap: Map<string, MCPClient>;
	/** The current server names set — read for remote-proxy regen. */
	mcpServerNames: Set<string>;
	/** Confirm gates map — read for command regen. */
	confirmGates: Map<string, string[]>;
	/** The sandbox instance (its executor takes the live command set). */
	// biome-ignore lint/suspicious/noExplicitAny: sandbox type is opaque from createSandbox
	sandbox: any;
	/** Command context the bridged commands run with. */
	commandContext: CommandContext;
	/** The server whose grant just resolved. */
	serverName: string;
	/**
	 * Live config lookup for a resolved server that is NOT in the client map
	 * (its startup connect failed outright, #299). With it the reconnect builds
	 * a fresh client instead of dropping the resolution on the floor.
	 */
	serverConfigFor?: (serverName: string) => MCPServerConfig | null;
	/** OAuth provider wiring hook for a freshly built client (R-MO2). */
	provideAuth?: (server: MCPServerConfig) => MCPServerConfig;
	/** Client factory override for tests; defaults to `new MCPClient(cfg)`. */
	createClient?: McpClientFactory;
	/** Bound on the reconnect's `connect()`. Default 30s. */
	connectTimeoutMs?: number;
	/** Bound on the pre-reconnect `disconnect()`. Default 10s. */
	disconnectTimeoutMs?: number;
}

/**
 * Reconnect one server in place after its OAuth challenge resolved (R-MO13b + §7),
 * then refresh the capability surface so the newly-authorized tools become visible
 * WITHOUT a daemon restart. Reconnect alone re-establishes the client session; it
 * does NOT re-list tools into the sandbox command registry or rewrite
 * `hosts.mcp_capabilities` (the web UI Connections view's source), so this runs the
 * same post-connect refresh that {@link reloadMcpServers} Phase 3+4 does:
 *
 * - re-run connect/initialize for the parked client
 * - regenerate this host's MCP commands from the live client map and sync them
 *   onto the unkernel executor (syncCommands replaces the whole set)
 * - rebuild `appContext.commandRegistry` (the help system)
 * - rewrite `hosts.mcp_capabilities` / `mcp_tools` via updateHostMCPInfo
 *
 * Idempotent: resolution for an already-connected server re-lists the same tools
 * and rewrites the same rows (a harmless no-op in effect). A reconnect FAILURE does
 * not un-resolve the grant — the client stays in the map, parked and reconnectable,
 * so the next use retries (R-MO13b). Logs one INFO on success (server + tool count)
 * and one WARN with reason on failure.
 */
export async function reconnectResolvedMcpServer(config: McpReconnectConfig): Promise<void> {
	const { appContext, mcpClientsMap, mcpServerNames, confirmGates, sandbox, commandContext } =
		config;
	const { serverName, signal } = config;
	signal?.throwIfAborted();
	const connectMs = config.connectTimeoutMs ?? MCP_CONNECT_TIMEOUT_MS;
	const disconnectMs = config.disconnectTimeoutMs ?? MCP_DISCONNECT_TIMEOUT_MS;
	const logger = appContext.logger;
	let existing = mcpClientsMap.get(serverName);
	let fresh = false;
	if (!existing) {
		// #299: startup dropped this server (its connect failed outright), so
		// there is no parked client to reconnect. Build one from live config.
		const cfg = config.serverConfigFor?.(serverName) ?? null;
		if (!cfg) return;
		const effective = config.provideAuth ? config.provideAuth(cfg) : cfg;
		existing = (config.createClient ?? defaultMcpClientFactory(appContext))(effective);
		fresh = true;
	}
	try {
		if (!fresh) {
			try {
				await withTimeout(existing.disconnect(), disconnectMs, "disconnect", serverName);
			} catch {
				// Best-effort teardown before reconnect.
			}
		}
		try {
			signal?.throwIfAborted();
			await withTimeout(existing.connect(signal), connectMs, "connect", serverName);
		} finally {
			// A fresh client joins the map even when its connect raises a new
			// challenge, so the next resolution finds it parked (R-MO13b).
			if (fresh && !signal?.aborted) {
				mcpClientsMap.set(serverName, existing);
				mcpServerNames.add(serverName);
			}
		}

		signal?.throwIfAborted();
		// Regenerate commands from the full client map and re-sync the guest.
		const { commands: mcpCommands } = await generateMCPCommands(mcpClientsMap, confirmGates);
		signal?.throwIfAborted();
		const { commands: remoteMcpCommands } = generateRemoteMCPProxyCommands(
			appContext.db,
			appContext.siteId,
			mcpServerNames,
		);
		await syncLinuxExecutorCommands(
			sandbox?.executor,
			mcpCommands,
			remoteMcpCommands,
			commandContext,
			logger,
		);
		signal?.throwIfAborted();
		const allDefinitions = [...mcpCommands, ...remoteMcpCommands];
		appContext.commandRegistry = allDefinitions.map((d) => ({
			name: d.name,
			description: d.description,
		}));

		// Rewrite the host capability inventory so the web UI Connections view and the
		// MCP Apps list see the tools without a restart.
		await updateHostMCPInfo(appContext.db, appContext.siteId, mcpClientsMap, logger);

		const toolCount = existing.isConnected() ? (await existing.listTools()).length : 0;
		logger.info("[mcp-oauth] reconnected server after resolved grant", {
			server: serverName,
			toolCount,
		});
	} catch (error) {
		if (signal?.aborted) {
			if (fresh) void existing.disconnect().catch(() => {});
			return;
		}
		logger.warn("[mcp-oauth] reconnect after resolved grant failed", {
			server: serverName,
			error: formatError(error),
			...oauthLogFields(error, existing.getConfig?.().authProvider),
		});
	}
}

/**
 * Hot-reload MCP servers after a config change.
 *
 * Diffs old vs new config, then:
 * - Disconnects removed and changed servers
 * - Connects new and changed servers
 * - Syncs the executor's host commands with the live MCP command set
 * - Updates setCommandRegistry (help system)
 * - Updates hosts.mcp_tools for relay routing
 *
 * The mcpClientsMap, mcpServerNames, and confirmGates are mutated in place
 * since they are shared references used by the rest of the system.
 */
export async function reloadMcpServers(config: McpReloadConfig): Promise<McpReloadResult> {
	const {
		appContext,
		mcpClientsMap,
		mcpServerNames,
		confirmGates,
		sandbox,
		commandContext,
		oldConfig,
		newConfig,
	} = config;
	const { signal } = config;
	signal?.throwIfAborted();
	const logger = appContext.logger;
	const connectMs = config.connectTimeoutMs ?? MCP_CONNECT_TIMEOUT_MS;
	const disconnectMs = config.disconnectTimeoutMs ?? MCP_DISCONNECT_TIMEOUT_MS;

	const diff = diffMcpConfigs(oldConfig, newConfig);
	const result: McpReloadResult = {
		added: [],
		removed: [],
		changed: [],
		failed: [],
		pendingAuth: [],
	};

	// A change confined to `roots` on a client that already advertises the roots
	// capability updates in place and emits notifications/roots/list_changed
	// instead of tearing the session down.
	const oldByName = new Map(oldConfig.servers.map((s) => [s.name, s]));
	const rootsOnly = diff.changed.filter((next) => {
		const prev = oldByName.get(next.name);
		const client = mcpClientsMap.get(next.name);
		return (
			prev !== undefined &&
			client?.advertisesRoots?.() === true &&
			"roots" in next &&
			next.roots !== undefined &&
			JSON.stringify({ ...prev, roots: undefined }) ===
				JSON.stringify({ ...next, roots: undefined })
		);
	});
	for (const serverCfg of rootsOnly) {
		const client = mcpClientsMap.get(serverCfg.name);
		if (!client) continue;
		const roots = "roots" in serverCfg ? serverCfg.roots : undefined;
		try {
			signal?.throwIfAborted();
			await client.setRoots(roots ?? []);
			signal?.throwIfAborted();
			logger.info(`[mcp-reload] Updated roots for ${serverCfg.name}`, {
				roots,
			});
		} catch (error) {
			logger.warn(`[mcp-reload] Failed to update roots for ${serverCfg.name}`, {
				error: formatError(error),
			});
		}
		result.changed.push(serverCfg.name);
	}
	if (rootsOnly.length > 0) {
		diff.changed = diff.changed.filter((s) => !rootsOnly.includes(s));
	}

	signal?.throwIfAborted();
	if (
		!config.refresh &&
		rootsOnly.length === 0 &&
		diff.added.length === 0 &&
		diff.removed.length === 0 &&
		diff.changed.length === 0
	) {
		logger.info("[mcp-reload] No MCP server changes detected");
		return result;
	}
	if (
		!config.refresh &&
		rootsOnly.length > 0 &&
		!diff.added.length &&
		!diff.removed.length &&
		!diff.changed.length
	) {
		config.onConnectionsApplied?.(result.failed);
		await updateHostMCPInfo(appContext.db, appContext.siteId, mcpClientsMap, appContext.logger);
		return result;
	}

	logger.info("[mcp-reload] Reloading MCP servers", {
		added: diff.added.map((s) => s.name),
		removed: diff.removed.map((s) => s.name),
		changed: diff.changed.map((s) => s.name),
	});

	// Phase 1: Disconnect removed and changed servers
	for (const serverCfg of [...diff.removed, ...diff.changed]) {
		signal?.throwIfAborted();
		const client = mcpClientsMap.get(serverCfg.name);
		if (client) {
			try {
				await withTimeout(client.disconnect(), disconnectMs, "disconnect", serverCfg.name);
			} catch (error) {
				// A hung disconnect must not wedge the serialized reload queue: log and
				// drop the client from the map regardless.
				logger.warn(`[mcp-reload] Error disconnecting ${serverCfg.name}`, {
					error: formatError(error),
					timedOut: error instanceof McpOperationTimeoutError,
				});
			}
			signal?.throwIfAborted();
			mcpClientsMap.delete(serverCfg.name);
			mcpServerNames.delete(serverCfg.name);
			confirmGates.delete(serverCfg.name);
		}
		if (diff.removed.includes(serverCfg)) {
			result.removed.push(serverCfg.name);
			// A removed BMS-jailed server's VM stops with it (#467).
			if (serverCfg.transport === "bms") {
				await bmsMcpHost?.release(serverCfg.name).catch((error: unknown) =>
					logger.warn(`[mcp-reload] Error stopping BMS VM for ${serverCfg.name}`, {
						error: formatError(error),
					}),
				);
			}
		}
	}

	// Phase 2: Connect new and changed servers concurrently
	signal?.throwIfAborted();
	const serversToConnect = [...diff.added, ...diff.changed];
	const addedNames = new Set(diff.added.map((serverCfg) => serverCfg.name));
	const reloadCreateClient = config.createClient ?? defaultMcpClientFactory(appContext);
	const connectionAttempts = await Promise.all(
		serversToConnect.map((serverCfg) =>
			connectMcpServer(serverCfg, reloadCreateClient, logger, config.provideAuth, {
				connectMs,
				disconnectMs,
				signal,
			}),
		),
	);
	if (signal?.aborted) {
		for (const attempt of connectionAttempts) {
			if (attempt.ok || attempt.pendingAuth) void attempt.client.disconnect().catch(() => {});
		}
		signal.throwIfAborted();
	}
	for (const attempt of connectionAttempts) {
		if (attempt.ok) {
			mcpClientsMap.set(attempt.serverCfg.name, attempt.client);
			mcpServerNames.add(attempt.serverCfg.name);

			logger.info(
				`[mcp-reload] Connected to server: ${attempt.serverCfg.name} (${attempt.serverCfg.transport}), tools: ${attempt.tools.map((t) => t.name).join(", ") || "(none)"}`,
			);

			// Update confirm gates
			if (attempt.serverCfg.confirm && attempt.serverCfg.confirm.length > 0) {
				confirmGates.set(attempt.serverCfg.name, attempt.serverCfg.confirm);
			}

			if (addedNames.has(attempt.serverCfg.name)) {
				result.added.push(attempt.serverCfg.name);
			} else {
				result.changed.push(attempt.serverCfg.name);
			}
		} else if (attempt.pendingAuth) {
			// R-MO13: a raised challenge, not a dead connect. Hold the client so the
			// server is reconnectable once consent resolves (R-MO13b), and surface the
			// challenge id at INFO. Reported in pendingAuth, NOT added/changed/failed:
			// the server has no tools yet but is not a dead failure either.
			mcpClientsMap.set(attempt.serverCfg.name, attempt.client);
			mcpServerNames.add(attempt.serverCfg.name);
			if (attempt.serverCfg.confirm && attempt.serverCfg.confirm.length > 0) {
				confirmGates.set(attempt.serverCfg.name, attempt.serverCfg.confirm);
			}
			result.pendingAuth.push(attempt.serverCfg.name);
			logger.info(
				`[mcp-reload] Server ${attempt.serverCfg.name} needs authorization; raised challenge ${attempt.challengeId}. Run \`bound login ${attempt.serverCfg.name}\` or use the Connections consent card.`,
				pendingAuthLogFields(attempt.authProvider),
			);
		} else {
			logger.warn(`[mcp-reload] Failed to connect to ${attempt.serverCfg.name}`, {
				error: formatError(attempt.error),
				...oauthLogFields(attempt.error, attempt.authProvider),
			});
			result.failed.push(attempt.serverCfg.name);
		}
	}
	config.onConnectionsApplied?.(result.failed);

	// Phase 3: Rebuild the command registry for new/changed servers or retry publication.
	if (config.refresh || result.added.length > 0 || result.changed.length > 0) {
		const { commands: mcpCommands } = await generateMCPCommands(mcpClientsMap, confirmGates);
		signal?.throwIfAborted();

		// Rebuild command registry — MCP commands only (no built-in commands)
		const { commands: remoteMcpCommands } = generateRemoteMCPProxyCommands(
			appContext.db,
			appContext.siteId,
			mcpServerNames,
		);
		const allDefinitions = [...mcpCommands, ...remoteMcpCommands];
		appContext.commandRegistry = allDefinitions.map((d) => ({
			name: d.name,
			description: d.description,
		}));
	}

	// The unkernel guest's command set is replaced wholesale, so removals land
	// too, not only the adds/changes Phase 3 records in the registry.
	if (sandbox?.executor) {
		const { commands: mcpCommands } = await generateMCPCommands(mcpClientsMap, confirmGates);
		signal?.throwIfAborted();
		const { commands: remoteMcpCommands } = generateRemoteMCPProxyCommands(
			appContext.db,
			appContext.siteId,
			mcpServerNames,
		);
		await syncLinuxExecutorCommands(
			sandbox.executor,
			mcpCommands,
			remoteMcpCommands,
			commandContext,
			logger,
		);
	}

	// Phase 4: Update hosts table
	signal?.throwIfAborted();
	await updateHostMCPInfo(appContext.db, appContext.siteId, mcpClientsMap, appContext.logger);

	logger.info("[mcp-reload] MCP reload complete", {
		added: result.added,
		removed: result.removed,
		changed: result.changed,
		failed: result.failed,
		totalConnected: mcpClientsMap.size,
	});

	return result;
}
