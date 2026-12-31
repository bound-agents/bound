import type { Database } from "bun:sqlite";
import type { SealingKey } from "@bound/core";
import type { ModelRouter } from "@bound/llm";
import type { MountableFs } from "@bound/sandbox";
import type { Logger, McpConfig, StatusForwardPayload, TypedEventEmitter } from "@bound/shared";
import { Hono } from "hono";
import { createBmsBundleWriter } from "../bms-bundle-store";
import type {
	EmitToolCancel,
	ForceSyncReconnect,
	RefreshModelsDev,
	RequestConsistency,
} from "../lib/handler-types";
import { isLoopbackHost } from "../lib/loopback";
import { createAdvisoriesRoutes } from "./advisories";
import { createAgentNameRoutes } from "./agent-name";
import { createChecksRoutes, type RunCheck } from "./checks";
import { createConnectorsRoutes } from "./connectors";
import { type CredentialRouteService, createCredentialsRoutes } from "./credentials";
import { createDaemonRoutes } from "./daemon";
import { createFilesRoutes } from "./files";
import { createMcpRoutes } from "./mcp";
import { createMcpAppsRoutes } from "./mcp-apps";
import { createMcpChallengesRoutes } from "./mcp-challenges";
import { createMcpElicitationsRoutes, type McpElicitationRouteBroker } from "./mcp-elicitations";
import { createMemoryRoutes } from "./memory";
import { createMessagesRoutes } from "./messages";
import { type BackendPricing, createMetricsRoutes } from "./metrics.js";
import { createNetworkPolicyRoutes, type HostNetworkConfigGetter } from "./network-policy";
import { createOauthMcpRoutes, type OauthMcpResolverBridge } from "./oauth-mcp";
import { createOAuthProvidersRoutes, type OAuthProvidersDeps } from "./oauth-providers";
import { createPersonaRoutes } from "./persona";
import { createResponsesRoutes } from "./responses";
import { createRolloutRoutes } from "./rollout";
import { createRoutingRoutes } from "./routing";
import { createRssFeedsRoutes } from "./rss";
import { createSandboxRoutes } from "./sandbox";
import { createSkillsRoutes } from "./skills";
import { createStatusRoutes, type ModelsConfig } from "./status";
import { createTasksRoutes } from "./tasks";
import { createThreadsRoutes } from "./threads";
import { createWebSearchRoutes, type WebSearchStatusSource } from "./web-search";
import { createWebhooksRoutes } from "./webhooks";

export type { ModelsConfig };

export interface RoutesConfig {
	/** Route-level warnings (peer route_health fetch failures). Absent → silent. */
	logger?: Logger;
	modelsConfig?: ModelsConfig | (() => ModelsConfig | undefined);
	/**
	 * Per-backend pricing snapshot. Forwarded to the metrics route to
	 * reconstruct per-component cost in the cost-by-model timeline.
	 */
	backendPricing?: BackendPricing[];
	hostName?: string;
	siteId?: string;
	operatorUserId: string;
	/**
	 * The sync server's bind host and port. Forwarded to the webhooks route
	 * so it can enumerate the local webhook delivery URL — webhook
	 * ingestion is on the sync port (3000), distinct from the web port
	 * (3001). See #36.
	 */
	syncBindHost?: string;
	syncPort?: number;
	/**
	 * `sync.hub` from config, if this node is a spoke. Forwarded to the
	 * webhooks route so the hub's public webhook URL appears in the URL
	 * enumeration alongside the local URLs.
	 */
	hubUrl?: string;
	statusForwardCache?: Map<string, StatusForwardPayload>;
	activeLoops?: Set<string>;
	/** Backs `POST /api/status/cancel/:threadId` (#987). Absent: the response omits `run_stopped`. */
	cancelLiveRun?: import("../lib/handler-types").CancelLiveRun;
	/** Used instead of `cancelLiveRun` when a later message has already started a turn (#998). */
	cancelBeforeTurn?: import("../lib/handler-types").CancelBeforeTurn;
	/** Called before a cancel retires queued work, so an errand is not dropped unreported (#993). */
	reportCancelledErrand?: import("../lib/handler-types").ReportCancelledErrand;
	/** Asks other hosts to stop the thread's turn after the local cancel (#1077). */
	forwardThreadCancel?: import("../lib/handler-types").ForwardThreadCancel;
	emitToolCancel?: EmitToolCancel;
	requestConsistency?: RequestConsistency;
	/**
	 * Operator sync reconnect (#377): cycles this spoke's hub WebSocket via
	 * `WsSyncClient.forceReconnect('operator')`. Backs `POST /api/status/sync-reconnect`.
	 */
	forceSyncReconnect?: ForceSyncReconnect;
	/**
	 * Operator models.dev refresh (#372). Backs `POST /api/status/catalog-refresh`.
	 * Absent when models.dev is disabled or no model router was built.
	 */
	refreshModelsDev?: RefreshModelsDev;
	/**
	 * Live sandbox cluster filesystem reference. When present, exposes
	 * `/api/sandbox/file` for arbitrary path read/write — used by the
	 * `boundless_copy` tool to bridge host and sandbox filesystems
	 * without round-tripping bytes through the LLM context window.
	 */
	clusterFs?: MountableFs | null;
	satelliteTransfers?: import("@bound/agent").RelayProcessor["satelliteTransfers"];
	/**
	 * The agent-side MCP server config (`mcp.json`). The MCP-Apps route reads it
	 * to source app-bearing http servers (joined against the synced capability
	 * inventory) and to back the same-origin `GET /api/mcp-apps/proxy/:name`.
	 * Web-router only; never touches the sync router.
	 */
	mcpConfig?: McpConfig | (() => McpConfig | null) | null;
	/**
	 * In-process model router. When provided, exposes `POST /api/inference`
	 * for direct LLM inference over HTTP (no agent loop, no context assembly).
	 */
	modelRouter?: ModelRouter | null;
	/** This host's cluster role, for durable-relay routing on POST /v1/responses. */
	topologyRole?: "hub" | "spoke";
	/** Resolved hub site_id from daemon topology, for rollout hub resolution. */
	hubSiteId?: string;
	/** `sync.relay.inference_timeout_ms`, applied to relayed POST /v1/responses inference. */
	inferenceTimeoutMs?: number;
	/**
	 * The resolving host's in-process MCP OAuth resolver bridge (MCP OAuth RFC
	 * §8, R-MO17/R-MO27). Backs `GET /oauth/mcp/callback`: correlates a callback
	 * `state` to the awaited attempt and forwards its outcome to the owner. Null
	 * on a host running no resolver — the route still mounts, every callback is a
	 * no-awaited-attempt 400.
	 */
	oauthMcpBridge?: OauthMcpResolverBridge | null;
	/**
	 * The web server's actual bind host (WEB_BIND_HOST). Forwarded to the
	 * pending-MCP-challenges route so it gates the live web-chat authorize flow
	 * on a loopback bind (R-MO27c). Defaults to `localhost` when unset.
	 */
	webBindHost?: string;
	/**
	 * Co-location token accessor (R-MO27b LEG A). Lets the MCP-Apps proxy attach
	 * the owner's own OAuth token at THIS host's fetch edge for a locally-owned
	 * app-bearing server. Absent on hosts with no oauth-configured MCP server.
	 */
	getMcpAppAccessToken?: import("./mcp-apps").GetAccessTokenForServer;
	/**
	 * Cross-host relay dispatcher (R-MO27b LEG B). Relays a browser MCP-App proxy
	 * request to the owning host over the `mcp_app_proxy` durable-work kind and
	 * awaits the response. Absent when this host cannot relay.
	 */
	relayMcpAppProxy?: import("./mcp-apps").RelayMcpAppProxy;
	/**
	 * stdio MCP App bridge (#508). Answers a browser MCP-App proxy request for a
	 * locally-supervised stdio server from its connected client. Absent → stdio
	 * servers are not proxyable from this host.
	 */
	serveStdioMcpApp?: import("@bound/agent").StdioMcpAppProxy;
	/**
	 * Peer route-health snapshot reader for Settings › Models and the model picker.
	 * Asks a peer for its own RouteHealth over the authenticated `route_health`
	 * durable-work kind. Absent → remote routes report `unknown`.
	 */
	relayRouteHealth?: import("./routing").RelayRouteHealth;
	/**
	 * Web-UI OAuth provider login (#329): lists this host's declared
	 * github-copilot / chatgpt-oauth backends and signs them in place. The
	 * route's `loopback` flag is derived from `webBindHost`, so callers omit it.
	 * Absent → the list is empty and every action is a 503.
	 */
	oauthProviders?: Omit<OAuthProvidersDeps, "loopback"> & { loopback?: boolean };
	/**
	 * Live pinned-memory caps from `memory.json` (#469). The curation routes
	 * enforce them on operator writes; absent → the shared defaults.
	 */
	memoryLimits?: import("./memory").MemoryLimitsGetter;
	/**
	 * Scheduled pre-check test run (#473), backing `POST /api/checks/:id/run`.
	 * Absent → that endpoint is a 503; CRUD still works.
	 */
	runCheck?: RunCheck;
	/**
	 * Replicated credential store service (#493). Backs `/api/credentials`
	 * (web router only, R-CS6). Absent or null → listing reads metadata from the
	 * local replica with `vault_ready: false`; every write is a 503.
	 */
	credentialService?: CredentialRouteService | null;
	/** Live connection state of a BMS-jailed MCP server on this host (#467). */
	mcpBmsConnection?: import("./mcp-bms").McpBmsConnectionProbe;
	/**
	 * This host's live `network` config section (#590), shown beside the
	 * replicated cluster policy at `/api/network-policy`. Absent -> unset.
	 */
	hostNetworkConfig?: HostNetworkConfigGetter;
	/**
	 * Process-wide web search service (#169), reporting provider key sources and
	 * cooldowns at `/api/web-search`. Absent -> static capability only.
	 */
	webSearchService?: WebSearchStatusSource | null;
	/**
	 * Daemon self-control (#532): drained supervised restart and local-build
	 * rollover, backing loopback-only `/api/daemon`. Absent -> every route is a 503.
	 */
	daemonControl?: import("@bound/shared").DaemonControl | null;
	/** Active vault sealing key for webhook secrets (R-CS25); see `WebhooksRoutesConfig`. */
	webhookSealingKey?: () => SealingKey | null;
	/**
	 * In-process MCP elicitation broker (#525). Backs `/api/mcp/elicitations`;
	 * the web server also installs its WebSocket subscriber probe on it.
	 */
	mcpElicitations?:
		| (McpElicitationRouteBroker & {
				setInteractiveSurfaceProbe(probe: (threadId?: string) => boolean): void;
		  })
		| null;
}

export function registerRoutes(db: Database, eventBus: TypedEventEmitter, config: RoutesConfig) {
	const {
		modelsConfig,
		backendPricing,
		hostName = "unknown",
		siteId = "",
		operatorUserId,
		syncBindHost,
		syncPort,
		hubUrl,
		statusForwardCache,
		activeLoops,
		emitToolCancel,
		requestConsistency,
		clusterFs,
		mcpConfig,
		modelRouter,
		topologyRole,
		webBindHost = "localhost",
	} = config;

	// The threads route only needs the default model id
	// getter once at registration. The status route keeps the live getter so
	// SIGHUP reloads reach the /models discovery endpoint.
	const resolvedDefault = (typeof modelsConfig === "function" ? modelsConfig() : modelsConfig)
		?.default;

	return {
		threads: createThreadsRoutes(
			db,
			operatorUserId,
			resolvedDefault,
			statusForwardCache,
			activeLoops,
			eventBus,
		),
		messages: createMessagesRoutes(db, clusterFs ? { fs: clusterFs, eventBus } : undefined),
		oauthMcp: createOauthMcpRoutes(config.oauthMcpBridge ?? null),
		mcpChallenges: createMcpChallengesRoutes(db, webBindHost, config.oauthMcpBridge ?? null),
		mcpElicitations: createMcpElicitationsRoutes(config.mcpElicitations ?? null),
		connectors: createConnectorsRoutes(db),
		credentials: createCredentialsRoutes(db, config.credentialService ?? null),
		files: createFilesRoutes(db, operatorUserId),
		memory: createMemoryRoutes(db, { siteId, memoryLimits: config.memoryLimits }),
		status: createStatusRoutes(
			db,
			eventBus,
			hostName,
			siteId,
			modelsConfig,
			undefined,
			emitToolCancel,
			requestConsistency,
			{
				forceSyncReconnect: config.forceSyncReconnect,
				refreshModelsDev: config.refreshModelsDev,
			},
			config.cancelLiveRun,
			config.reportCancelledErrand,
			config.cancelBeforeTurn,
			config.forwardThreadCancel,
		),
		tasks: createTasksRoutes(db),
		advisories: createAdvisoriesRoutes(db, eventBus, operatorUserId),
		mcp: createMcpRoutes(
			db,
			{
				siteId,
				credentialService: config.credentialService ?? null,
			},
			{
				...(config.mcpBmsConnection && { connectionOf: config.mcpBmsConnection }),
				...(clusterFs && {
					directoryExists: async (path: string) => (await clusterFs.stat(path)).isDirectory,
					writeBundle: createBmsBundleWriter(db, siteId, eventBus, clusterFs),
				}),
			},
		),
		mcpApps: createMcpAppsRoutes(
			db,
			mcpConfig ?? null,
			siteId,
			undefined,
			config.getMcpAppAccessToken,
			config.relayMcpAppProxy,
			config.serveStdioMcpApp,
		),
		webhooks: createWebhooksRoutes(db, {
			syncBindHost,
			syncPort,
			hubUrl,
			hostName,
			siteId,
			...(config.webhookSealingKey && { sealingKey: config.webhookSealingKey }),
		}),
		rssFeeds: createRssFeedsRoutes(db),
		checks: createChecksRoutes(db, config.runCheck),
		skills: createSkillsRoutes(db),
		metrics: createMetricsRoutes(db, backendPricing),
		sandbox: createSandboxRoutes(clusterFs ?? null, config.satelliteTransfers),
		networkPolicy: createNetworkPolicyRoutes(db, config.hostNetworkConfig),
		webSearch: createWebSearchRoutes(db, {
			hostNetwork: config.hostNetworkConfig,
			service: config.webSearchService ?? null,
		}),
		persona: createPersonaRoutes(db),
		agentName: createAgentNameRoutes(db),
		rollout: createRolloutRoutes(db, topologyRole === "hub" ? siteId : (config.hubSiteId ?? null)),
		daemon: createDaemonRoutes(config.daemonControl ?? null),
		responses: createResponsesRoutes(
			db,
			modelRouter ?? null,
			eventBus,
			siteId,
			undefined,
			topologyRole,
			config.inferenceTimeoutMs,
			{ source: "http", backends: backendPricing ?? [] },
		),
		routing: createRoutingRoutes(db, siteId, modelRouter ?? null, {
			relayRouteHealth: config.relayRouteHealth,
			logger: config.logger,
		}),
		oauthProviders: createOAuthProvidersRoutes(
			config.oauthProviders
				? {
						...config.oauthProviders,
						loopback: config.oauthProviders.loopback ?? isLoopbackHost(webBindHost),
					}
				: null,
		),
	};
}

type RegisteredRoutes = ReturnType<typeof registerRoutes>;

/**
 * Mount every route module at its public prefix. The chain is the single source
 * of the typed API contract: {@link AppType} is its return type, which
 * `hono/client`'s `hc<AppType>()` turns into a typed caller for the SPA.
 */
export function mountRoutes(routes: RegisteredRoutes) {
	return new Hono()
		.route("/api/threads", routes.threads)
		.route("/api/threads", routes.messages)
		.route("/api/files", routes.files)
		.route("/api/memory", routes.memory)
		.route("/api/status", routes.status)
		.route("/api/tasks", routes.tasks)
		.route("/api/advisories", routes.advisories)
		.route("/api/mcp", routes.mcp)
		.route("/api/mcp-apps", routes.mcpApps)
		.route("/api/connectors", routes.connectors)
		.route("/api/credentials", routes.credentials)
		.route("/api/webhooks", routes.webhooks)
		.route("/api/rss-feeds", routes.rssFeeds)
		.route("/api/checks", routes.checks)
		.route("/api/skills", routes.skills)
		.route("/api/metrics", routes.metrics)
		.route("/api/sandbox", routes.sandbox)
		.route("/api/network-policy", routes.networkPolicy)
		.route("/api/web-search", routes.webSearch)
		.route("/api/persona", routes.persona)
		.route("/api/agent-name", routes.agentName)
		.route("/api/rollout", routes.rollout)
		.route("/api/daemon", routes.daemon)
		.route("/api/routing", routes.routing)
		.route("/api/oauth/providers", routes.oauthProviders)
		.route("/v1/responses", routes.responses)
		.route("/oauth/mcp", routes.oauthMcp)
		.route("/api/mcp-challenges", routes.mcpChallenges)
		.route("/api/mcp/elicitations", routes.mcpElicitations);
}

/** Every web-router route: path, method, input, and JSON output. */
export type AppType = ReturnType<typeof mountRoutes>;
