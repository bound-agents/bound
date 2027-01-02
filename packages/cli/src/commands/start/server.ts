/**
 * Server subsystem: web server creation, message:created handler wiring,
 * and platform connector initialization.
 */
import { randomUUID } from "node:crypto";
import type {
	AgentLoopConfig,
	ClientToolResolver,
	MCPClient,
	McpElicitationBroker,
} from "@bound/agent";
import {
	alertForeignAux,
	awaitPlatformRequestResponse,
	claimsWithoutNotifications,
	createLateResponseTracker,
	deliverPendingAuxNotifications,
	dropWarmPokes,
	extractInboundTurnContext,
	generateThreadTitle,
	getClientSessions,
	HandleMessageTracker,
	hostOperatorUserId,
	injectTurnNotifications,
	isWarmPokeBatch,
	listInlineAwaitedClientCallEntryIds,
	listRunningAuxLoopThreadIds,
	ownsBackgroundAux,
	recoverForegroundAuxErrands,
	rerouteStrandedNotifyWakeups,
	resolveDefaultModelId,
	resolveReadScope,
	resolveTopologyRole,
	routeRelayRequest,
	runIntrospectResponseStamp,
	selectWarmPokeTargets,
	serializeRelayTraceCarrier,
	settleForeignAuxClaims,
	WARM_POKE_MAX_OUTPUT_TOKENS,
} from "@bound/agent";
import type { HostCancelReport as ForwardedCancelReport } from "@bound/client";
import type { CancelBoundary } from "@bound/core";
import {
	type AppContext,
	acknowledgeBatch,
	claimPending,
	countBackgroundToolCallsByThread,
	DEFAULT_MODEL_HINT,
	type DispatchEntry,
	type ExecutorRunResult,
	ExecutorTimeoutError,
	type ExecutorTimers,
	endMessageSyncWaits,
	enqueueMessage,
	enqueueNotification,
	expireClientToolCalls,
	failureText,
	findAgentById,
	findBackgroundAuxSeed,
	findBackgroundPlaceholderDeliveryState,
	findCheckById,
	findFreshMcpEventHost,
	findFreshPlatformHost,
	findHostRoutingRowById,
	findLatestTaskSettingsForThread,
	findLatestTurnHostForThread,
	findMessageById,
	findNewestMessageToCancel,
	findThreadAgentIdById,
	findThreadModelHintById,
	findThreadUserAndInterfaceById,
	findUnresolvedBackgroundPlaceholder,
	hasMessagesAwaitingSync,
	hasPendingBackgroundToolWake,
	hasPendingClientToolCalls,
	insertMessageRow,
	isBackgroundToolWake,
	isHostReachable,
	isMessageQueuedBefore,
	LOCAL_WORK_TARGET,
	listClientSessionSiteIdsByThreadId,
	listThreadsWithPendingDispatch,
	parkClaimsAwaitingThread,
	REDACTED_CONTENT,
	readMessageMetadata,
	reopenMessagesAwaitingSync,
	resolveDeferredToolResult,
	resolveRelayConfig,
	retireUnclaimableAuxToolResults,
	runningTurnMessages,
	setAsideUnreadableMessages,
	softDelete,
	startThreadRun,
	ThreadExecutor,
	type ThreadRun,
	TOOL_RESULT,
	UNWATCHED_RUN_DEADLINE_MS,
	updateRow,
	type VaultKeyRingManager,
	writeMessageMetadata,
} from "@bound/core";
import type { ModelRouter } from "@bound/llm";
import type {
	DiscordClientFactory,
	DiscordMcpServer,
	PlatformMcpRegistry,
	PlatformRegisteredTool,
	TelegramApi,
	TelegramMcpServer,
} from "@bound/platforms";
import {
	type AgentConnectorToolContext,
	type CheckExec,
	CheckRunner,
	type ConnectorToolContext,
	getConnectorHandle,
	isSubscriptionRejected,
	PlatformLeaderElection,
	PlatformMcpRegistry as PlatformMcpRegistryClass,
	planPlatformsConfigReload,
	RssPoller,
	reconcileElections,
	releaseLeaderSeat,
} from "@bound/platforms";
import { type ClusterFsResult, loopContextStorage, type UnkernelExecutor } from "@bound/sandbox";
import type {
	KeyringConfig,
	McpConfig,
	PlatformsConfig,
	RouteHealthSnapshot,
	StatusForwardPayload,
	SyncConfig,
} from "@bound/shared";
import {
	BOUND_NAMESPACE,
	capToolResultContent,
	DEFAULT_FAILOVER_THRESHOLD_MS,
	DEFAULT_WARM_POKE_ACTIVE_WINDOW_MS,
	deterministicUUID,
	formatError,
	headWithinBytes,
	injectTraceContext,
	isUserFacingInterface,
	MAX_TOOL_RESULT_BYTES,
	parseDurationMs,
	routeHealthSnapshotSchema,
	threadCancelAnswerSchema,
	WARM_POKE_SCAN_INTERVAL_MS,
	wsSchema,
} from "@bound/shared";
import type { KeyManager } from "@bound/sync";
import type { ForceSyncReconnect, OauthMcpResolverBridge, RefreshModelsDev } from "@bound/web";
import { createSyncServer, createWebServer } from "@bound/web";
import { context, SpanStatusCode, trace } from "@opentelemetry/api";
import { resolveThreadModel, runLocalAgentLoop } from "../../lib/message-handler";
import type { AgentLoopFactory } from "./agent-factory.js";
import { type AuxExternalTurnEnd, createAuxExternalTurn } from "./aux-external-turn.js";
import { createExternalTurnDeps, type ExternalTurnDeps } from "./external-turn-deps.js";
import { McpEventServerSync } from "./mcp-events.js";
import { createMessageExternalTurn, type MessageExternalTurn } from "./message-external-turn.js";
import {
	type ConnectorToolSource,
	connectorTaskCancel,
	createThreadConnectorTools,
	resolvePlatformToolsForThread,
} from "./platform-tools.js";
import { createTerminalSessions } from "./terminal.js";
import {
	createWsTransportHolderStubs,
	type WsTransportHolder,
	whenWsTransportHolderWired,
} from "./wire-ws-transport-holder.js";

const getTracer = () => trace.getTracer("bound.web");
const MAX_BACKGROUND_AUX_TIMEOUT_ATTEMPTS = 2;

/**
 * Client tools advertised by the WS sessions subscribed to a thread, the
 * connection that owns them, and the session's system-prompt addition.
 */
export function resolveThreadClientTools(
	wsRegistry: ClientToolResolver | undefined,
	threadId: string,
): {
	clientTools: AgentLoopConfig["clientTools"];
	connectionId: string | undefined;
	systemPromptAddition: string | undefined;
	frozenSessionPrompt: string | undefined;
	/** The connection that declared `frozenSessionPrompt` (#1085 R-ET78). */
	frozenSessionPromptConnectionId: string | undefined;
} {
	const registered = wsRegistry?.getClientToolsForThread(threadId);
	const clientTools = registered && registered.size > 0 ? registered : undefined;
	const firstToolName = clientTools?.keys().next().value;
	const frozen = wsRegistry?.getFrozenSessionPromptSourceForThread?.(threadId);
	return {
		clientTools,
		connectionId: firstToolName
			? wsRegistry?.getConnectionForTool(threadId, firstToolName)
			: undefined,
		systemPromptAddition: wsRegistry?.getSystemPromptAdditionForThread(threadId),
		frozenSessionPrompt: frozen
			? frozen.prompt
			: wsRegistry?.getFrozenSessionPromptForThread?.(threadId),
		frozenSessionPromptConnectionId: frozen?.connectionId,
	};
}

function readSyncConfig(optionalConfig: AppContext["optionalConfig"]): SyncConfig | undefined {
	const result = optionalConfig.sync;
	return result?.ok ? result.value : undefined;
}

function injectRelayTraceCarrier(): Record<string, string> | null {
	const injected = injectTraceContext();
	if (injected) return injected;
	const span = trace.getActiveSpan();
	if (!span) return null;
	const { traceId, spanId, traceFlags } = span.spanContext();
	return { traceparent: `00-${traceId}-${spanId}-${traceFlags.toString(16).padStart(2, "0")}` };
}

export function createRemotePlatformRequest(
	deps: Pick<AppContext, "db" | "siteId" | "eventBus" | "optionalConfig">,
): NonNullable<ConnectorToolContext["remotePlatformRequest"]> {
	return async (
		serverName: string,
		method: string,
		params: Record<string, unknown>,
	): Promise<unknown> => {
		// Pick a *fresh* remote host (heartbeat within stale threshold) that
		// advertises this platform. Filtering on freshness here is what
		// turns the failure mode of "remote daemon crashed silently" from
		// a 15s relay timeout into an immediate descriptive error. External
		// MCP servers offering the Events extension are found through
		// `hosts.mcp_capabilities` (any connected host answers `events/list`).
		const targetSiteId =
			findFreshPlatformHost(deps.db, serverName, deps.siteId) ??
			findFreshMcpEventHost(deps.db, serverName, deps.siteId);
		if (!targetSiteId) {
			throw new Error(
				`No fresh remote host found for platform server '${serverName}' (no advertising peer has heart-beated within the stale threshold)`,
			);
		}

		const routed = routeRelayRequest(deps.db, {
			targetSiteId,
			sourceSiteId: deps.siteId,
			kind: "platform_request",
			payload: JSON.stringify({
				server_name: serverName,
				method,
				params,
				timeout_ms: 15_000,
			}),
			timeoutMs: 15_000,
			// The minted row id is the deterministic, redelivery-stable key (R-DW5/6).
			traceContext: serializeRelayTraceCarrier(injectRelayTraceCarrier()) ?? undefined,
			topologyRole: resolveTopologyRole(deps.optionalConfig),
		});
		if (routed.path === "error") throw new Error(routed.reason);
		const entry = { id: routed.id };

		return await awaitPlatformRequestResponse({ db: deps.db, siteId: deps.siteId }, entry.id, {
			deadline: Date.now() + 15_000,
			targetSiteId,
		});
	};
}

/**
 * Build the cross-host MCP-App proxy relay dispatcher (R-MO27b LEG B). The web
 * MCP-Apps route calls this when a browser reaches an app-bearing server owned
 * by a peer: relay the JSON-RPC request to `ownerSiteId` over the
 * `mcp_app_proxy` durable-work kind and await the owner's response over the
 * `response:<requestId>` awaiter. Bounds the wait to the relay inference timeout
 * (`sync.relay.inference_timeout_ms`, default 300s) and throws on expiry so the
 * route maps it to a 504. Tokens never cross the relay; the owner attaches its
 * own at its own edge, and the payload the route built carries no browser
 * credential.
 */
export function createMcpAppProxyRelay(
	deps: Pick<AppContext, "db" | "siteId" | "eventBus" | "optionalConfig">,
): (
	ownerSiteId: string,
	payload: {
		server_name: string;
		method: string;
		headers: Record<string, string>;
		body_base64: string;
	},
) => Promise<{ status: number; headers: Record<string, string>; body_base64: string }> {
	return async (ownerSiteId, payload) => {
		const timeoutMs = resolveRelayConfig(readSyncConfig(deps.optionalConfig)).inference_timeout_ms;
		const routed = routeRelayRequest(deps.db, {
			targetSiteId: ownerSiteId,
			sourceSiteId: deps.siteId,
			kind: "mcp_app_proxy",
			payload: JSON.stringify(payload),
			timeoutMs,
			traceContext: serializeRelayTraceCarrier(injectRelayTraceCarrier()) ?? undefined,
			topologyRole: resolveTopologyRole(deps.optionalConfig),
		});
		if (routed.path === "error") throw new Error(routed.reason);
		const result = (await awaitPlatformRequestResponse(
			{ db: deps.db, siteId: deps.siteId },
			routed.id,
			{ deadline: Date.now() + timeoutMs, targetSiteId: ownerSiteId },
		)) as { status: number; headers: Record<string, string>; body_base64: string };
		return result;
	};
}

/** How long a `route_health` request stays answerable after its foreground wait. */
const ROUTE_HEALTH_LATE_REPLY_WINDOW_MS = 60_000;

/**
 * Build the cross-host route-health snapshot reader for Settings › Models and
 * the model picker. Asks `targetSiteId` for its own RouteHealth snapshot over the
 * `route_health` durable-work kind (handshake-authenticated sync transport; no
 * HTTP fetch to a peer URL) and awaits the `response:<requestId>` result within
 * `timeoutMs`. Throws on a routing error (target not `work_spool_capable`),
 * a remote error, a malformed snapshot, or expiry — the caller maps every throw
 * to `unknown`, never to a provider failure.
 *
 * A reply that lands after `timeoutMs` is still claimed: the request id stays
 * tracked for `lateReplyWindowMs` from dispatch (the request's TTL), and a late
 * reply is consumed, validated, and handed to `onLateReply`. Without this, the
 * reply would sit pending in durable_work until it expired.
 */
export function createRouteHealthRelay(
	deps: Pick<AppContext, "db" | "siteId" | "optionalConfig">,
	options: { lateReplyWindowMs?: number; latePollIntervalMs?: number } = {},
): (
	targetSiteId: string,
	timeoutMs: number,
	requestOptions?: { onLateReply?: (snapshot: RouteHealthSnapshot) => void },
) => Promise<RouteHealthSnapshot> {
	const lateReplyWindowMs = options.lateReplyWindowMs ?? ROUTE_HEALTH_LATE_REPLY_WINDOW_MS;
	const lateReplies = createLateResponseTracker(
		{ db: deps.db, siteId: deps.siteId },
		{ pollIntervalMs: options.latePollIntervalMs },
	);
	return async (targetSiteId, timeoutMs, requestOptions) => {
		const dispatchedAt = Date.now();
		const onLateReply = requestOptions?.onLateReply;
		const routed = routeRelayRequest(deps.db, {
			targetSiteId,
			sourceSiteId: deps.siteId,
			kind: "route_health",
			payload: JSON.stringify({}),
			// The request stays answerable for the late-reply window when a late
			// reply has a consumer; otherwise it lives only as long as the wait.
			timeoutMs: onLateReply ? Math.max(timeoutMs, lateReplyWindowMs) : timeoutMs,
			topologyRole: resolveTopologyRole(deps.optionalConfig),
		});
		if (routed.path === "error") throw new Error(routed.reason);
		let raw: unknown;
		try {
			raw = await awaitPlatformRequestResponse({ db: deps.db, siteId: deps.siteId }, routed.id, {
				deadline: dispatchedAt + timeoutMs,
				targetSiteId,
				pollIntervalMs: 50,
			});
		} catch (error) {
			const timedOut = error instanceof Error && error.message.startsWith("Timeout waiting");
			if (timedOut && onLateReply) {
				lateReplies.track(routed.id, {
					deadline: dispatchedAt + Math.max(timeoutMs, lateReplyWindowMs),
					onSettled: (outcome) => {
						if (!outcome.ok) return;
						const parsed = routeHealthSnapshotSchema.safeParse(outcome.value);
						if (parsed.success) onLateReply(parsed.data);
					},
				});
			}
			throw error;
		}
		const parsed = routeHealthSnapshotSchema.safeParse(raw);
		if (!parsed.success) {
			throw new Error(
				`Invalid route_health snapshot from ${targetSiteId}: ${parsed.error.message}`,
			);
		}
		return parsed.data;
	};
}

/** How long a forwarded thread stop waits for each host, and lives (#1077). */
const THREAD_CANCEL_FORWARD_TIMEOUT_MS = 15_000;

/**
 * Ask every other host that may run a thread's turn to stop it with its own cancel (#1077).
 * Candidates: the host of the thread's latest turn, the owner of a background aux, and the
 * hosts holding a client session on the thread. A candidate that cannot be reached gets no row
 * (one delivered late could stop a later turn) and is reported `unreachable`, except a
 * session-only host, which is skipped: an old session row says nothing about a running turn.
 * Only the cancel route calls this; a forwarded stop is applied locally and never forwarded.
 * Piece 13 step 7 (R-ET73): with a `scope`, the only candidate is `scope.targetSiteId` (the
 * wake's route host, treated as strong) and the payload carries `wake_id`, so that host stops
 * that wake and nothing else on the thread. Without one, candidates and payload are unchanged.
 */
export function createThreadCancelForwarder(
	deps: Pick<AppContext, "db" | "siteId" | "optionalConfig" | "logger">,
	options: {
		timeoutMs?: number;
		/** Review item 1: the route side for a wake this host routes to itself (no relay row). */
		stopOwnExternalWake?: (
			wakeId: string,
			threadId: string,
			onlyIfUnstarted?: boolean,
		) => Promise<import("@bound/shared").ThreadCancelAnswer>;
	} = {},
): (
	threadId: string,
	boundary?: { client_id: string; last_seq: number },
	scope?: { wakeId: string; targetSiteId: string; onlyIfUnstarted?: boolean },
) => Promise<ForwardedCancelReport[]> {
	const timeoutMs = options.timeoutMs ?? THREAD_CANCEL_FORWARD_TIMEOUT_MS;
	return async (threadId, boundary, scope) => {
		const { db, siteId } = deps;
		if (scope && (scope.targetSiteId === siteId || scope.targetSiteId === LOCAL_WORK_TARGET)) {
			const target = scope.targetSiteId;
			const host = findHostRoutingRowById(db, siteId)?.host_name ?? target;
			if (!options.stopOwnExternalWake) return [{ site_id: target, host, status: "failed" }];
			try {
				const answer = await options.stopOwnExternalWake(
					scope.wakeId,
					threadId,
					scope.onlyIfUnstarted === true,
				);
				if (answer.status !== "applied") return [{ site_id: target, host, status: "failed" }];
				return [
					{
						site_id: target,
						host,
						status: "answered",
						run_stopped: answer.run_stopped,
						stopped: answer.stopped,
						...(answer.wake && { wake: answer.wake }),
					},
				];
			} catch {
				return [{ site_id: target, host, status: "failed" }];
			}
		}
		const strong = new Set<string>();
		if (scope) {
			strong.add(scope.targetSiteId);
		} else {
			const latest = findLatestTurnHostForThread(db, threadId);
			if (latest) strong.add(latest);
			if (findThreadAgentIdById(db, threadId)?.agent_id) {
				const seed = findBackgroundAuxSeed(db, threadId);
				if (seed) strong.add(seed.hostOrigin);
			}
		}
		const candidates = new Set(strong);
		if (!scope) {
			for (const { site_id } of listClientSessionSiteIdsByThreadId(db, threadId)) {
				candidates.add(site_id);
			}
		}
		candidates.delete(siteId);
		if (candidates.size === 0) return [];

		const cancelId = randomUUID();
		const issuedAt = Date.now();
		const deadline = issuedAt + timeoutMs;
		const payload = JSON.stringify({
			cancel_id: cancelId,
			thread_id: threadId,
			...(boundary && { boundary }),
			...(scope && { wake_id: scope.wakeId }),
			...(scope?.onlyIfUnstarted && { only_if_unstarted: true }),
			issued_at: new Date(issuedAt).toISOString(),
			deadline: new Date(deadline).toISOString(),
		});
		const topologyRole = resolveTopologyRole(deps.optionalConfig);

		const ask = async (target: string): Promise<ForwardedCancelReport | null> => {
			const host = findHostRoutingRowById(db, target)?.host_name ?? target;
			const line = (
				status: ForwardedCancelReport["status"],
				extra: Partial<ForwardedCancelReport> = {},
			): ForwardedCancelReport => ({ site_id: target, host, status, ...extra });
			if (!isHostReachable(db, target)) return strong.has(target) ? line("unreachable") : null;
			const routed = routeRelayRequest(db, {
				targetSiteId: target,
				sourceSiteId: siteId,
				kind: "thread_cancel",
				payload,
				idempotencyKey: `thread-cancel:${cancelId}:${target}`,
				// The row lives only until the stop's deadline (no registry floor for this kind).
				timeoutMs: Math.max(1, deadline - Date.now()),
				topologyRole,
			});
			// A peer without the durable spool is older than any host that knows this kind.
			if (routed.path === "error") return line("unsupported");
			let raw: unknown;
			try {
				raw = await awaitPlatformRequestResponse({ db, siteId }, routed.id, {
					deadline,
					targetSiteId: target,
					pollIntervalMs: 50,
				});
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				if (message.startsWith("Timeout waiting")) return line("no_answer");
				// #745: what a host answers for a relay kind it does not know.
				if (message.includes("does not support relay kind")) return line("unsupported");
				deps.logger.warn("[cancel] A host failed the forwarded stop", {
					threadId,
					target,
					message,
				});
				return line("failed");
			}
			const parsed = threadCancelAnswerSchema.safeParse(raw);
			if (!parsed.success) return line("failed");
			const answer = parsed.data;
			if (answer.status === "expired") return line("expired");
			if (answer.status === "failed") {
				deps.logger.warn("[cancel] A host failed the forwarded stop", {
					threadId,
					target,
					message: answer.error,
				});
				return line("failed");
			}
			return line("answered", {
				run_stopped: answer.run_stopped,
				...(answer.run_spared && { run_spared: true }),
				stopped: answer.stopped,
				...(answer.wake && { wake: answer.wake }),
			});
		};

		const reports = await Promise.all(
			[...candidates].sort().map((target) =>
				ask(target).catch((error): ForwardedCancelReport => {
					deps.logger.warn("[cancel] Forwarding the stop failed", {
						threadId,
						target,
						error: error instanceof Error ? error.message : String(error),
					});
					return {
						site_id: target,
						host: findHostRoutingRowById(db, target)?.host_name ?? target,
						status: "failed",
					};
				}),
			),
		);
		return reports.filter((report): report is ForwardedCancelReport => report !== null);
	};
}

export interface ServerResult {
	webServer: Awaited<ReturnType<typeof createWebServer>> | null;
	syncServer: Awaited<ReturnType<typeof createSyncServer>> | null;
	statusForwardCache: Map<string, StatusForwardPayload>;
	threadExecutor: ThreadExecutor;
	platformMcpRegistry: PlatformMcpRegistry | null;
	handleMessageTracker: HandleMessageTracker;
	/**
	 * Stops every leader election initServer started (platform connectors,
	 * RSS poller). Their ownership/staleness intervals hold the DB handle, so
	 * the node's teardown must stop them before the DB closes. Idempotent.
	 */
	stopLeaderElections: () => void;
	/**
	 * Re-reads candidacy on every election initServer started and applies a
	 * change (antigravity spec R-ET59): a leader that is no longer a candidate
	 * lets its open work finish, stops the service and clears its seat. Call
	 * after a configuration reload.
	 */
	reconcileLeaderCandidacy: () => Promise<void>;
	/**
	 * Applies a reloaded `platforms` config to the running connectors (#900):
	 * `allowed_users` takes effect on live connectors at once and on any later
	 * leadership gain. Returns the changes that only apply on restart.
	 */
	applyPlatformsConfig: (next: PlatformsConfig) => { restartRequired: string[] };
	/**
	 * Stops the background intervals initServer started (client-tool-call
	 * expiry scan, warm-poke driver, remote platform-tool refresh) and removes
	 * the process-exit listeners that back them. They hold the event loop open,
	 * so the node's teardown must stop them. Idempotent.
	 */
	stopScanIntervals: () => void;
	/**
	 * Reconciles external MCP Events servers (#517) against the live MCP client
	 * map. Call after every MCP reload or reconnect.
	 */
	syncMcpEventServers: () => Promise<void>;
	wsTransportHolder: WsTransportHolder;
	/**
	 * Piece 13 step 9 S5w: the forwarder wiring for external-turn callers, built once per
	 * process. Nothing reads it in production yet. Absent only on the no-server fallback.
	 */
	externalTurnDeps?: ExternalTurnDeps;
}

export interface ServerDeps {
	appContext: AppContext;
	/** Absolute executor deadline for background aux runs (ms). Defaults to
	 *  UNWATCHED_RUN_DEADLINE_MS; tests shorten it. */
	backgroundAuxRunTimeoutMs?: number;
	/** Tests only: the external-wake minimum the holder admits (#1085 S5f); default shipped. */
	externalWakeMinVersion?: string | null;
	/** Clock for executor deadlines and retry backoffs; tests drive it by hand. */
	executorTimers?: ExecutorTimers;
	modelRouter: ModelRouter;
	agentLoopFactory: AgentLoopFactory;
	keyManager: KeyManager | undefined;
	keyring: KeyringConfig | undefined;
	hubSiteId: string | undefined;
	/** Cluster FS reference, exposed via `/api/sandbox/file` for `boundless_copy`. */
	clusterFsObj: ClusterFsResult | null;
	/** RelayProcessor to wire platform MCP registry and factories into. */
	relayProcessor: {
		setPlatformMcpRegistry(registry: PlatformMcpRegistry): void;
		setAgentLoopFactory(factory: AgentLoopFactory): void;
		setThreadExecutor(executor: ThreadExecutor): void;
		setWsRegistry(registry: ClientToolResolver): void;
		setThreadCancelConsumer?(consumer: import("@bound/agent").ThreadCancelConsumer): void;
		stopOwnExternalWake?(
			wakeId: string,
			threadId: string,
			onlyIfUnstarted?: boolean,
		): Promise<import("@bound/shared").ThreadCancelAnswer>;
		satelliteTransfers?: import("@bound/agent").RelayProcessor["satelliteTransfers"];
		setExternalWakeUnstartedProbe?(
			probe: import("@bound/core").ExternalWakeUnstartedProbe | null,
		): void;
	};
	/**
	 * The resolving host's in-process MCP OAuth resolver bridge (slice 3.5,
	 * R-MO17/R-MO27). Threaded to `createWebServer` so `GET /oauth/mcp/callback`
	 * and `POST /oauth/mcp/claim` correlate callbacks to live attempts. Null on a
	 * host with no oauth-configured MCP server.
	 */
	oauthMcpBridge?: OauthMcpResolverBridge | null;
	/** In-process MCP elicitation broker (#525), served at `/api/mcp/elicitations`. */
	mcpElicitations?: McpElicitationBroker | null;
	/**
	 * Live effective MCP config (local `mcp.json` merged with cluster-registered
	 * remote servers, #492). Read per request so the MCP-Apps proxy sees servers
	 * registered after boot. Absent → the local `mcp.json` snapshot.
	 */
	getMcpConfig?: () => McpConfig | null;
	/** Live MCP client map; event-capable servers are wired into the connector registry. */
	mcpClients?: Map<string, MCPClient>;
	/** #377 operator sync reconnect, forwarded to `POST /api/status/sync-reconnect`. */
	forceSyncReconnect?: ForceSyncReconnect;
	/** Replicated credential store (#493), forwarded to `/api/credentials` (web router only). */
	credentialService?: import("@bound/web").WebServerConfig["credentialService"];
	/** Vault key ring: seals and opens webhook HMAC secrets (R-CS25). */
	vaultKeyRing?: VaultKeyRingManager | null;
	/** Process-wide web search service (#169), shared with the agent tools. */
	webSearch?: import("@bound/agent").WebSearchService;
	/** Daemon self-control (#532), served at loopback-only `/api/daemon`. */
	daemonControl?: import("@bound/shared").DaemonControl | null;
	/** #372 operator models.dev refresh, forwarded to `POST /api/status/catalog-refresh`. */
	refreshModelsDev?: RefreshModelsDev;
	/**
	 * Web-UI OAuth provider login (#329), forwarded to `/api/oauth/providers`.
	 * Absent → the panel lists nothing and every action is a 503.
	 */
	oauthProviders?: import("./oauth-providers.js").OAuthProvidersWiring;
	/**
	 * Co-location token accessor (R-MO27b LEG A). Forwarded to the web server so the
	 * MCP-Apps proxy attaches the owner's OAuth token at this host's fetch edge for a
	 * locally-owned app-bearing server. Null on a host with no oauth MCP server.
	 */
	getMcpAppAccessToken?: import("@bound/web").WebServerConfig["getMcpAppAccessToken"] | null;
	/**
	 * stdio MCP App bridge (#508). Forwarded to the web server so the MCP-Apps proxy
	 * answers browser requests for a locally-supervised stdio server from its
	 * connected client.
	 */
	serveStdioMcpApp?: import("@bound/agent").StdioMcpAppProxy;
	/**
	 * Explicit network binding, threaded from `startNode`. Each field defaults to
	 * the production environment-variable behavior when omitted, so the `bound
	 * start` path is unchanged. Tests pass `webPort: 0` / `syncPort: 0` for
	 * OS-assigned ephemeral ports and read the real ports back from `ServerResult`.
	 */
	ports?: {
		/** Sync server port. Default: `process.env.PORT` or 3000. */
		syncPort?: number;
		/** Web server port. Default: `process.env.WEB_PORT` or 3001. */
		webPort?: number;
		/** Sync server bind host. Default: `process.env.BIND_HOST` or "localhost". */
		syncHost?: string;
		/** Web server bind host. Default: `process.env.WEB_BIND_HOST` or "localhost". */
		webHost?: string;
	};
	/**
	 * Override periods for the two background scan intervals (milliseconds).
	 * Defaults to the production constants (expiry scan 60s, warm-poke scan
	 * `WARM_POKE_SCAN_INTERVAL_MS`). Injected only by tests that need the scans
	 * to fire within a deterministic window; production omits it and the timing
	 * is unchanged.
	 */
	scanIntervals?: {
		/** Period of the stale client-tool-call expiry scan. Default 60000. */
		expiryScanIntervalMs?: number;
		/** Period of the cache-warming poke driver. Default WARM_POKE_SCAN_INTERVAL_MS. */
		warmPokeScanIntervalMs?: number;
	};
	/**
	 * The unkernel sandbox executor scheduled pre-checks (#473) run in. Null or
	 * absent on a host without a sandbox: checks still register, and each run
	 * records an infrastructure error instead of executing.
	 */
	sandboxExecutor?: UnkernelExecutor | null;
	/** Host path of the web terminals' shared persistent data disk (#828). */
	terminalDataDiskPath?: string;
	/**
	 * Platform client factories for tests: a fake Discord client or Telegram Bot
	 * API. Production omits this and connects to the real services.
	 */
	platformClients?: {
		discordClientFactory?: DiscordClientFactory;
		telegramApiFactory?: (token: string) => TelegramApi;
	};
	/** Platform leader-election tunables; tests shorten the host heartbeat. */
	platformLeaderElection?: { hostHeartbeatIntervalMs?: number };
	/** How long a forwarded thread stop waits for each host (#1077); tests shorten it. */
	threadCancelForwardTimeoutMs?: number;
}

export async function initServer(deps: ServerDeps): Promise<ServerResult> {
	const leaderElectionStops: Array<() => void> = [];
	const stopLeaderElections = (): void => {
		for (const stop of leaderElectionStops.splice(0)) stop();
	};
	const candidacyElections: PlatformLeaderElection[] = [];
	// Every election reconciles at once, so one drain never delays another;
	// failures are logged per election.
	const reconcileLeaderCandidacy = (): Promise<void> =>
		reconcileElections(candidacyElections, appContext.logger);
	const scanIntervalStops: Array<() => void> = [];
	const stopScanIntervals = (): void => {
		for (const stop of scanIntervalStops.splice(0)) stop();
	};
	const {
		appContext,
		modelRouter,
		agentLoopFactory,
		keyManager,
		keyring,
		hubSiteId,
		clusterFsObj,
		relayProcessor,
		oauthMcpBridge,
		mcpElicitations,
		getMcpAppAccessToken,
		serveStdioMcpApp,
		ports,
		scanIntervals,
		forceSyncReconnect,
		refreshModelsDev,
		oauthProviders,
		sandboxExecutor,
		terminalDataDiskPath,
		credentialService,
		getMcpConfig,
		vaultKeyRing,
		platformClients,
		platformLeaderElection,
	} = deps;

	// Scheduled pre-check runner (#473). Constructed up front so the web API's
	// manual test-run shares the leader loop's per-check overlap guard.
	const checkRunner = new CheckRunner({
		db: appContext.db,
		siteId: appContext.siteId,
		exec: sandboxExecutor ? createCheckExec(sandboxExecutor) : null,
		eventBus: appContext.eventBus,
		logger: appContext.logger,
	});

	// Wire the factory into the relay processor so process relays run with full sandbox + tools.
	relayProcessor.setAgentLoopFactory(agentLoopFactory);

	appContext.logger.info("Starting servers...");
	let webServer: Awaited<ReturnType<typeof createWebServer>> | null = null;
	let syncServer: Awaited<ReturnType<typeof createSyncServer>> | null = null;
	const statusForwardCache = new Map<string, StatusForwardPayload>();
	// The ordinary turn each thread shows as running. A turn that yielded stays here
	// until its thread is claimed again, also across a backoff (#978).
	const turnRuns = new Map<string, ThreadRun>();
	/** End the thread's turn. It reports idle unless a scheduled run is still live (#981). */
	const endTurnRun = (threadId: string): boolean => {
		const run = turnRuns.get(threadId);
		turnRuns.delete(threadId);
		run?.end();
		return run !== undefined;
	};
	const threadExecutor = new ThreadExecutor(appContext.db, appContext.logger, {
		timers: deps.executorTimers,
		eventBus: appContext.eventBus,
		// A drain or stop can drop the claim a yielded turn was waiting for.
		onQuiet: endTurnRun,
	});
	const backgroundAuxRunTimeoutMs = deps.backgroundAuxRunTimeoutMs ?? UNWATCHED_RUN_DEADLINE_MS;
	// S5w: one holder per process; the forwarder is attached with the web server below.
	// Closed on server stop even when the web server never started.
	const externalTurnDeps = createExternalTurnDeps({
		db: appContext.db,
		siteId: appContext.siteId,
		hubSiteId,
		...(deps.externalWakeMinVersion !== undefined && { minVersion: deps.externalWakeMinVersion }),
	});
	scanIntervalStops.push(() => externalTurnDeps.close());
	// #1085 S5f: foreground aux runs take their external turn from the same holder.
	agentLoopFactory.attachExternalTurnDeps?.(externalTurnDeps);
	// #1085 S5g: the message turns running here, for a user's cancel of an external one.
	const messageTurns = new Map<string, MessageExternalTurn>();
	const handleMessageTracker = new HandleMessageTracker();
	handleMessageTracker.startWatchdog();

	// `maybeCloseTurnIfIdle` lives on the tracker — it's the close-condition
	// counterpart to `openTurn`/`closeTurn` and shares the dispatch-row
	// semantics, so co-locating keeps invariants discoverable. See
	// `packages/agent/src/handle-message-tracker.ts` and the integration test
	// `handle-message-tracker.integration.test.ts` for the lifecycle contract.

	// Placeholders log + throw until `wireWsTransportHolder` (index.ts) copies
	// the real WsTransport methods on after sync init (#253).
	const wsTransportHolder: WsTransportHolder = createWsTransportHolderStubs(appContext.logger);

	// Wire the executor into the relay processor for Discord/platform process relays.
	relayProcessor.setThreadExecutor(threadExecutor);

	// MCP platform registry — declared here so message:created handler can reference it,
	// populated in the platform connectors section below.
	let platformMcpRegistry: PlatformMcpRegistry | null = null;
	// Replaced once the platforms block below has read the booted config.
	let applyPlatformsConfig: ServerResult["applyPlatformsConfig"] = () => ({
		restartRequired: [],
	});
	// Connector tool — created after platform registry setup, used by message handler
	// for user-facing threads that need connector access.
	let connectorTool: ConnectorToolSource = null;
	let mcpEventSync: McpEventServerSync | null = null;

	try {
		const modelBackends = appContext.config.modelBackends;

		// Sync server: primary port, externally accessible for hub-spoke replication.
		// Explicit startNode options take precedence; otherwise the production env
		// behavior is unchanged (PORT/BIND_HOST, defaults 3000/localhost).
		const syncPort = ports?.syncPort ?? Number.parseInt(process.env.PORT || "3000", 10);
		const syncHost = ports?.syncHost ?? process.env.BIND_HOST ?? "localhost";

		// Web server: internal management interface
		const webPort = ports?.webPort ?? Number.parseInt(process.env.WEB_PORT || "3001", 10);
		const webHost = ports?.webHost ?? process.env.WEB_BIND_HOST ?? "localhost";

		const operatorUserId = deterministicUUID(
			BOUND_NAMESPACE,
			appContext.config.allowlist.default_web_user,
		);

		const wsBlock = readSyncConfig(appContext.optionalConfig)?.ws;
		const wsConfig = wsBlock ? wsSchema.parse(wsBlock) : wsSchema.parse({});

		// Terminal tabs (#613) on their own unkernel VMs, beside the agent executor.
		const terminalSessions = createTerminalSessions({
			clusterFs: clusterFsObj?.fs ?? null,
			db: appContext.db,
			siteId: appContext.siteId,
			eventBus: appContext.eventBus,
			logger: appContext.logger,
			sandboxExecutor: sandboxExecutor ?? null,
			...(terminalDataDiskPath && { dataDiskPath: terminalDataDiskPath }),
		});

		// After the local cancel, the route asks the other hosts that may run the turn (#1077).
		const threadCancelForward = createThreadCancelForwarder(appContext, {
			...(deps.threadCancelForwardTimeoutMs !== undefined && {
				timeoutMs: deps.threadCancelForwardTimeoutMs,
			}),
			// R-ET73: a wake routed to this host is stopped here, through the route-side path.
			...(relayProcessor.stopOwnExternalWake && {
				stopOwnExternalWake: (wakeId: string, threadId: string, onlyIfUnstarted?: boolean) =>
					relayProcessor.stopOwnExternalWake?.(wakeId, threadId, onlyIfUnstarted) ??
					Promise.resolve({ status: "failed" as const, error: "not wired" }),
			}),
		});
		webServer = await createWebServer(appContext.db, appContext.eventBus, {
			port: webPort,
			host: webHost,
			// Forwarded to the pending-MCP-challenges route so the web-chat consent
			// card gates its live authorize flow on a loopback bind (R-MO27c).
			webBindHost: webHost,
			hostName: appContext.hostName,
			operatorUserId,
			// Live getter (not a boot snapshot): the /models discovery endpoint
			// must reflect SIGHUP reloads, which reassign appContext.config.modelBackends
			// in place. A captured snapshot would leave models added via reload
			// (e.g. gpt-5.x) invisible to the editor's model dropdown even though
			// the router routes them fine. Dedup is recomputed per request.
			models: () => {
				const live = appContext.config.modelBackends;
				const seen = new Set<string>();
				const models: Array<{ id: string; provider: string }> = [];
				for (const b of live.backends) {
					if (modelRouter.isNotReady?.(b.id)) continue;
					if (!seen.has(b.id)) {
						seen.add(b.id);
						models.push({ id: b.id, provider: b.provider });
					}
				}
				return { models, default: live.default };
			},
			backendPricing: modelBackends.backends.map((b) => ({
				id: b.id,
				price_per_m_input: b.price_per_m_input,
				price_per_m_output: b.price_per_m_output,
				price_per_m_cache_read: b.price_per_m_cache_read,
				price_per_m_cache_write: b.price_per_m_cache_write,
				price_per_m_cache_write_1h: b.price_per_m_cache_write_1h,
			})),
			siteId: appContext.siteId,
			...(hubSiteId && { hubSiteId }),
			// Sync server config — forwarded to the webhooks route so it can
			// enumerate the local webhook delivery URL alongside any cluster
			// peers' URLs (#36). Webhook ingestion is on the sync port.
			syncBindHost: syncHost,
			syncPort,
			hubUrl: readSyncConfig(appContext.optionalConfig)?.hub || undefined,
			// Agent-side MCP servers (mcp.json) — forwarded to the web app so the
			// MCP-Apps route can source app-bearing http servers and proxy the
			// browser to them. Web-router only; never the sync router.
			mcpConfig:
				getMcpConfig ??
				((): McpConfig | null => {
					const cfg = appContext.optionalConfig.mcp;
					return cfg?.ok ? cfg.value : null;
				})(),
			// Live pinned-memory caps for operator curation (#469): read per write so
			// a SIGHUP memory reload applies without restarting the web server.
			memoryLimits: () => {
				const memory = appContext.optionalConfig.memory;
				if (!memory?.ok || !memory.value) return undefined;
				return {
					pinnedCountCap: memory.value.pinned_count_cap,
					pinnedSizeCap: memory.value.pinned_size_cap,
				};
			},
			statusForwardCache,
			activeLoops: threadExecutor.activeThreads as Set<string>,
			cancelLiveRun: (threadId, startedBefore) => ({
				// `agent:cancel`, which follows, stops these.
				backgroundTool: (agentLoopFactory.backgroundTools?.list(threadId) ?? []).some(
					(tool) => startedBefore === undefined || tool.startedAt < startedBefore,
				),
				run: threadExecutor.cancel(threadId),
			}),
			cancelBeforeTurn: (threadId, boundary, executionIds) => {
				threadExecutor.cancelEarlier(threadId, boundary);
				const tools = agentLoopFactory.backgroundTools;
				const stopped = executionIds.filter((id) =>
					tools?.cancel(id, "thread cancelled", { wake: false }),
				);
				return stopped.length > 0;
			},
			// #1085 S5g: a message turn waiting on a wake here stops only that wake, on its route
			// host (wake_id scope); its waiter takes the route host's answer.
			forwardThreadCancel: (threadId: string, boundary?: CancelBoundary) => {
				const turn = messageTurns.get(threadId);
				const scope = turn?.stopScope();
				if (!scope) return threadCancelForward(threadId, boundary);
				turn?.markStopForwarded(scope.wakeId);
				return threadCancelForward(threadId, undefined, scope);
			},
			reportCancelledErrand: (threadId, boundary, queuedBefore) => {
				if (!findThreadAgentIdById(appContext.db, threadId)?.agent_id) return;
				const seed = findBackgroundAuxSeed(appContext.db, threadId);
				if (!seed) return;
				if (!ownsBackgroundAux(appContext.db, appContext.siteId, seed)) {
					const dropped = findNewestMessageToCancel(
						appContext.db,
						threadId,
						boundary,
						queuedBefore,
					);
					if (dropped)
						alertForeignAux({ ...appContext, threadId, ownerSiteId: seed.hostOrigin }, dropped);
					return;
				}
				// An errand queued after a forwarded stop's cutoff still runs and reports itself (#1077).
				if (
					queuedBefore !== undefined &&
					!isMessageQueuedBefore(appContext.db, threadId, seed.seedMessageId, queuedBefore)
				)
					return;
				const { hasReported, finishParent } = backgroundAuxReport(threadId, seed);
				if (!hasReported()) finishParent(AUX_CANCELLED_REPORT, true);
			},
			requestConsistency: (tables: string[]) => wsTransportHolder.requestConsistency(tables),
			...(forceSyncReconnect && { forceSyncReconnect }),
			...(refreshModelsDev && { refreshModelsDev }),
			...(oauthProviders && { oauthProviders }),
			credentialService: credentialService ?? null,
			daemonControl: deps.daemonControl ?? null,
			...(vaultKeyRing && { webhookSealingKey: () => vaultKeyRing.activeSealingKey() }),
			runCheck: async (id: string, options: { dryRun: boolean }) => {
				const check = findCheckById(appContext.db, id);
				return check ? checkRunner.runCheck(check, options) : null;
			},
			handleMessageTracker,
			clusterFs: clusterFsObj?.fs ?? null,
			satelliteTransfers: relayProcessor.satelliteTransfers,
			modelRouter,
			topologyRole: resolveTopologyRole(appContext.optionalConfig),
			oauthMcpBridge: oauthMcpBridge ?? null,
			mcpElicitations: mcpElicitations ?? null,
			// R-MO27b LEG A: attach the owner's OAuth token at this host's fetch edge.
			getMcpAppAccessToken: getMcpAppAccessToken ?? undefined,
			// R-MO27b LEG B: relay a browser MCP-App proxy request to the owning host.
			relayMcpAppProxy: createMcpAppProxyRelay(appContext),
			// #508: answer browser MCP-App requests for local stdio servers in-process.
			...(serveStdioMcpApp && { serveStdioMcpApp }),
			// #467: live connection state of BMS-jailed MCP servers for /api/mcp/bms.
			mcpBmsConnection: (name: string) => {
				const client = deps.mcpClients?.get(name);
				if (!deps.mcpClients) return "unknown";
				if (!client) return "disconnected";
				if (client.isParked()) return "idle";
				return client.isConnected() ? "connected" : "disconnected";
			},
			// #590: this host's live `network` section beside the replicated cluster policy.
			// #169: the process-wide web search service backs `/api/web-search` status.
			...(deps.webSearch && { webSearchService: deps.webSearch }),
			hostNetworkConfig: () => {
				const network = appContext.optionalConfig.network;
				if (!network) return null;
				return network.ok ? network.value : "invalid";
			},
			// Settings › Models / model picker: read peers' own route-health snapshots.
			relayRouteHealth: createRouteHealthRelay(appContext),
			logger: appContext.logger,
			// Relayed /v1/responses inference honors sync.relay.inference_timeout_ms.
			inferenceTimeoutMs: resolveRelayConfig(readSyncConfig(appContext.optionalConfig))
				.inference_timeout_ms,
			maxInflightClientToolsPerSession: wsConfig.max_inflight_client_tools_per_session,
			terminalSessions,
		});
		await webServer.start();
		// Message sweep (R-ET82): asks a route host, only if not started, about an expired wake.
		// Called only for an expired `accepted` message-turn record, so it costs nothing otherwise.
		// Attached whether or not the relay processor takes the sweep's probe: runs need it too.
		const unstartedProbe = externalTurnDeps.attachForwarder(
			createThreadCancelForwarder(appContext, {
				...(deps.threadCancelForwardTimeoutMs !== undefined && {
					timeoutMs: deps.threadCancelForwardTimeoutMs,
				}),
				...(relayProcessor.stopOwnExternalWake && {
					stopOwnExternalWake: (wakeId: string, threadId: string, onlyIfUnstarted?: boolean) =>
						relayProcessor.stopOwnExternalWake?.(wakeId, threadId, onlyIfUnstarted) ??
						Promise.resolve({ status: "failed" as const, error: "not wired" }),
				}),
			}),
		);
		relayProcessor.setExternalWakeUnstartedProbe?.(unstartedProbe);
		const cancelThread = webServer.cancelThread;
		if (cancelThread) {
			// A stop forwarded from another host runs this host's own cancel (#1077).
			relayProcessor.setThreadCancelConsumer?.({
				cancel: ({ threadId, boundary, cutoff }) => {
					// A run that began before the cutoff (this host's clock) is one the stop meant. A run
					// without a start time is outside the executor lock and is treated as old, as locally.
					const startedAt = threadExecutor.runStartedAt(threadId);
					const newer = startedAt !== undefined && startedAt >= cutoff;
					// With a boundary, a run that took a covered message is stopped whatever the clocks say.
					const tookCovered =
						boundary !== undefined &&
						(runningTurnMessages(appContext.db, threadId)?.some(
							(m) => m.client_id === boundary.client_id && m.client_seq <= boundary.last_seq,
						) ??
							false);
					const spareRun = newer && !tookCovered;
					const outcome = cancelThread(threadId, boundary, {
						spareRun,
						forwarded: true,
						// No message order bounds a boundaryless stop: only older queued work is its.
						// A boundary orders only its own client's messages; time bounds the other clients'.
						...(boundary
							? { othersQueuedBefore: new Date(cutoff).toISOString() }
							: { queuedBefore: new Date(cutoff).toISOString() }),
					});
					// #1085 S5g: the external message turn this host waits on runs on its route host,
					// which only a stop scoped to its wake reaches. Not awaited: the answer is local.
					const turn = spareRun ? undefined : messageTurns.get(threadId);
					const scope = turn?.stopScope();
					if (scope) {
						turn?.markStopForwarded(scope.wakeId);
						threadCancelForward(threadId, undefined, scope).catch((error) =>
							appContext.logger.error("[cancel] Forwarding the stop to the route host failed", {
								threadId,
								error: formatError(error),
							}),
						);
					}
					if (!outcome.found) return { found: false, run_stopped: false, stopped: [] };
					return {
						found: true,
						run_stopped: outcome.body.run_stopped === true,
						...(spareRun && { run_spared: true }),
						stopped: outcome.body.stopped ?? [],
					};
				},
			});
		}

		// Capture connection registry from web server for client tool lookup in handleThread
		const wsRegistry = webServer?.wsRegistry;

		// The relay processor resolves client tools for a notify/introspect wakeup
		// routed here because the live session lives here (issue #91).
		if (wsRegistry) {
			relayProcessor.setWsRegistry(wsRegistry);
		}

		// Start sync server if sync prerequisites are available
		if (appContext.siteId && keyring && appContext.logger) {
			syncServer = await createSyncServer(appContext.db, appContext.eventBus, {
				port: syncPort,
				host: syncHost,
				siteId: appContext.siteId,
				keyring,
				logger: appContext.logger,
				hubSiteId,
				...(vaultKeyRing && { resolveVaultKey: (keyId: string) => vaultKeyRing.getKey(keyId) }),
				keyManager,
				wsConfig: {
					idleTimeout: wsConfig.idle_timeout,
					backpressureLimit: wsConfig.backpressure_limit,
					handshakeTimeoutMs: wsConfig.handshake_timeout_ms,
				},
				wsTransportHolder,
				wsTransportReady: whenWsTransportHolderWired(wsTransportHolder),
			});
			if (syncServer) {
				await syncServer.start();
			}
		}

		// Wire message:created events to the agent loop
		const activeLoopAbortControllers = new Map<string, AbortController>();

		// Listen for status:forward events from RelayProcessor
		appContext.eventBus.on("status:forward", (payload: StatusForwardPayload) => {
			statusForwardCache.set(payload.thread_id, payload);
		});

		const AUX_CANCELLED_REPORT = "Error: background auxiliary invocation was cancelled by the user";
		/** Seed metadata holding the text of aux turns that ended while its background work ran. */
		const STOOD_DOWN_KEY = "background_stood_down";
		type StoodDownTurn = { key: string; text: string; cut_bytes?: number };
		const utf8Bytes = (text: string): number => Buffer.byteLength(text, "utf8");
		const stoodDownTurns = (seedMessageId: string): StoodDownTurn[] => {
			const value = readMessageMetadata(appContext.db, seedMessageId)?.[STOOD_DOWN_KEY];
			return Array.isArray(value)
				? value.filter(
						(t): t is StoodDownTurn => typeof t?.key === "string" && typeof t?.text === "string",
					)
				: [];
		};
		/**
		 * Safe to repeat: a turn is recorded once under the key of the claims it ran on.
		 * All kept text together stays within the tool-result cap; what does not fit is
		 * cut from the end of the new turn's text and its size recorded (#1052).
		 */
		const recordStoodDownText = (seedMessageId: string, key: string, text: string): void => {
			const turns = stoodDownTurns(seedMessageId);
			if (text.trim() === "" || turns.some((t) => t.key === key)) return;
			const used = turns.reduce((n, t) => n + utf8Bytes(t.text), 0);
			const kept = headWithinBytes(text, Math.max(0, MAX_TOOL_RESULT_BYTES - used));
			const cut = utf8Bytes(text) - utf8Bytes(kept);
			writeMessageMetadata(
				appContext.db,
				seedMessageId,
				{ [STOOD_DOWN_KEY]: [...turns, { key, text: kept, ...(cut > 0 && { cut_bytes: cut }) }] },
				appContext.siteId,
			);
		};
		/**
		 * The errand's report: every stood-down turn's text, then the final one (#1047).
		 * The whole fits the tool-result cap. The final text is kept whole; earlier text is
		 * cut from its end, with a note saying how much (#1052).
		 */
		const withStoodDownText = (thread_id: string, content: string): string => {
			const seed = findBackgroundAuxSeed(appContext.db, thread_id);
			if (!seed) return content;
			const turns = stoodDownTurns(seed.seedMessageId);
			const final = capToolResultContent(content);
			const earlier = turns
				.map((t) => t.text)
				.filter((text) => text.trim() !== "")
				.join("\n\n");
			const storedCut = turns.reduce((n, t) => n + (t.cut_bytes ?? 0), 0);
			const join = (head: string, tail: string): string =>
				[head, tail].filter((text) => text.trim() !== "").join("\n\n");
			const whole = join(earlier, final);
			if (storedCut === 0 && utf8Bytes(whole) <= MAX_TOOL_RESULT_BYTES) return whole;
			const note = (dropped: number): string =>
				`[… ${dropped} bytes of earlier turn text cut to fit the report]`;
			// Sized for the most that can be dropped, so the real note is never longer.
			const budget =
				MAX_TOOL_RESULT_BYTES -
				utf8Bytes(final) -
				utf8Bytes(note(utf8Bytes(earlier) + storedCut)) -
				3; // "\n" before the note and "\n\n" after it
			const head = headWithinBytes(earlier, Math.max(0, budget));
			const marker = note(utf8Bytes(earlier) - utf8Bytes(head) + storedCut);
			const report = join(head.trim() === "" ? marker : `${head}\n${marker}`, final);
			// A final report at the cap itself leaves no room: the universal cap cuts its middle.
			return budget < 0 ? capToolResultContent(report) : report;
		};
		/** Whether a background aux's parent has its result, and how to give it one. */
		const backgroundAuxReport = (
			thread_id: string,
			seed: { parentThreadId: string; parentCallId: string; seededAt: string },
		) => {
			// The parent may reuse a call ID, so its placeholder is matched to this aux (#950).
			const owner = { auxThread: thread_id, since: seed.seededAt };
			const findPlaceholder = () =>
				findBackgroundPlaceholderDeliveryState(
					appContext.db,
					seed.parentThreadId,
					seed.parentCallId,
					owner,
				);
			// A report made before the placeholder was stored is recorded on the seed (#955).
			const hasReported = (): boolean =>
				findPlaceholder()?.delivered === true ||
				findBackgroundAuxSeed(appContext.db, thread_id)?.reported === true;
			const finishParent = (reportText: string, isError: boolean): void => {
				let content = reportText;
				const placeholder = findPlaceholder();
				if (!hasReported()) {
					content = withStoodDownText(thread_id, content);
					if (
						placeholder &&
						!findUnresolvedBackgroundPlaceholder(
							appContext.db,
							seed.parentThreadId,
							seed.parentCallId,
							owner,
						)
					) {
						// The in-flight stamp is missing but the result is deliverable —
						// keep the loud log so the stamp defect stays visible while the
						// consequence (lost delivery) no longer occurs.
						appContext.logger.error(
							"[agent] Background placeholder missing its background stamp — delivering anyway (#220)",
							{
								parentThreadId: seed.parentThreadId,
								parentCallId: seed.parentCallId,
								auxThreadId: thread_id,
								placeholderId: placeholder.id,
							},
						);
					}
					resolveDeferredToolResult(
						appContext.db,
						seed.parentThreadId,
						seed.parentCallId,
						content,
						isError,
						appContext.siteId,
						appContext.eventBus,
						undefined,
						{ owner },
					);
					appContext.eventBus.emit("aux:completed", {
						thread_id,
						parent_thread_id: seed.parentThreadId,
						call_id: seed.parentCallId,
					});
				} else {
					// Already delivered — this is the spurious re-wake the guard exists
					// for. Push the recomputed count so a stale client indicator
					// converges, and leave the delivered result untouched.
					appContext.logger.warn(
						"[agent] Background aux re-wake after delivery — skipping duplicate resolution",
						{
							parentThreadId: seed.parentThreadId,
							parentCallId: seed.parentCallId,
							auxThreadId: thread_id,
						},
					);
					appContext.eventBus.emit("background:count", {
						thread_id: seed.parentThreadId,
						count: countBackgroundToolCallsByThread(appContext.db, seed.parentThreadId),
					});
				}
				// #220: re-drive the parent loop unconditionally. resolveDeferredToolResult
				// only ENQUEUES the tool_result wakeup — its updateRow fires no
				// message:created, and this dispatcher never called handleThread for
				// the parent — so a resolution landing while the parent loop was idle
				// stranded the pending entry until an unrelated message arrived.
				appContext.eventBus.emit("notify:enqueued", { thread_id: seed.parentThreadId });
			};
			return { hasReported, finishParent };
		};

		// #76: dispatcher-owned background aux execution. See the ownership comment
		// in handleThread. Runs under the same thread-exclusive executor lock as
		// ordinary dispatch, so a straggler tool_result wakeup (an inline client
		// tool acking late) cannot start a second loop on the thread mid-run.
		const runBackgroundAuxThread = async (
			thread_id: string,
			agentId: string,
			seed: {
				seedMessageId: string;
				parentThreadId: string;
				parentCallId: string;
				seededAt: string;
				instructions: string;
				timeoutAttempts: number;
				effort?: string;
			},
		): Promise<boolean> => {
			let acknowledgeable: DispatchEntry[] = [];
			/** This attempt's outcome is decided: a cancel and a timeout can both reach it (#987). */
			let settled = false;
			// #1085 S5f: this attempt's external turn (hook and end), null until its runner is built.
			let auxTurn: ReturnType<typeof createAuxExternalTurn> | null = null;
			let externalEnd: AuxExternalTurnEnd = {};
			const { hasReported, finishParent } = backgroundAuxReport(thread_id, seed);
			// The runner is done, so a failed write here is retried without running it
			// again. The report comes first: an acknowledged errand never reruns (#963).
			// A released external turn stores nothing and acknowledges nothing: the restart
			// resumes it. Otherwise the report and the mark (or retire) share one transaction.
			const settleRun = (content: string, isError: boolean): void => {
				if (settled) return;
				settled = true;
				const turn = auxTurn;
				const end = externalEnd;
				if (end.externalTurn?.kind === "released") return;
				const finished = acknowledgeable;
				threadExecutor.settle(thread_id, () => {
					if (turn) turn.finish(end, () => finishParent(content, isError));
					else finishParent(content, isError);
				});
				threadExecutor.settle(thread_id, () => acknowledgeBatch(appContext.db, finished));
			};

			return threadExecutor.execute(
				thread_id,
				async (_shouldYield, abortSignal, onCancel) => {
					settled = false;
					auxTurn = null;
					externalEnd = {};
					const entries = claimPending(appContext.db, thread_id, appContext.siteId);
					acknowledgeable = claimsWithoutNotifications(entries);
					if (entries.length === 0) return {};
					const claimedIds = entries.map((e) => e.message_id);
					// A cache-warm poke alone never runs the errand, finished or not (#965).
					const unwarmed = dropWarmPokes(appContext.db, entries);
					if (unwarmed.length === 0) return { claimedIds };
					// #970: a wake from another host can arrive before its message row has
					// replicated here. Only that wake waits, parked until the row lands; a
					// deleted message wakes nothing. The rest of the claim runs now.
					const readable = setAsideUnreadableMessages(appContext.db, unwarmed);
					if (readable.parked > 0) {
						appContext.logger.info("[agent] Message wake waits for its message to sync", {
							threadId: thread_id,
							parked: readable.parked,
						});
					}
					if (readable.input.length === 0) return { claimedIds, noTurn: true };
					const claimed = readable.input;

					// Until the errand is known to be unfinished, an error goes to the executor,
					// which resets the claim and tries again. The catch below would report an
					// errand that never started as failed (#962).
					// A notification can be claimed with the errand; the ack would drop it (#957).
					const injected = injectTurnNotifications({
						db: appContext.db,
						siteId: appContext.siteId,
						hostName: appContext.hostName,
						threadId: thread_id,
						claimed,
						logger: appContext.logger,
						eventBus: appContext.eventBus,
					});
					acknowledgeable = injected.acknowledgeable;
					if (injected.retry || injected.held.length > 0) {
						threadExecutor.settle(thread_id, () =>
							acknowledgeBatch(appContext.db, injected.acknowledgeable),
						);
						return injected.retry ? { retry: injected.retry } : { yielded: true };
					}

					// #950: once the parent has this aux's result the errand is finished. Its
					// own seed (a crash before the ack below) or a client call settling late
					// must not run it again. The result of a background tool the aux left
					// running, a notification or a message is new input and still runs. A
					// notification that could not be written is not input yet (#960).
					const onlyFinishedWork = injected.input.every(
						(e) =>
							e.message_id === seed.seedMessageId ||
							(e.event_type === TOOL_RESULT && !isBackgroundToolWake(e)),
					);
					if (onlyFinishedWork && hasReported()) {
						appContext.logger.info("[agent] Ignoring late wake of a finished background aux", {
							threadId: thread_id,
							parentThreadId: seed.parentThreadId,
							parentCallId: seed.parentCallId,
						});
						threadExecutor.settle(thread_id, () =>
							acknowledgeBatch(appContext.db, injected.acknowledgeable),
						);
						return { claimedIds };
					}

					// The parent is told at once, also when the runner is slow to stop (#987).
					onCancel(() => settleRun(AUX_CANCELLED_REPORT, true));
					let run: ThreadRun | undefined;
					try {
						const agent = findAgentById(appContext.db, agentId);
						if (!agent) {
							const error = `Error: auxiliary agent identity ${agentId} not found for background invocation`;
							settleRun(error, true);
							return { claimedIds, error };
						}
						const threadInfo = findThreadUserAndInterfaceById(appContext.db, thread_id);
						const parentThreadInfo = findThreadUserAndInterfaceById(
							appContext.db,
							seed.parentThreadId,
						);
						const modelHint =
							findThreadModelHintById(appContext.db, thread_id)?.model_hint ??
							agent.model_hint ??
							null;

						// Inherit the complete dispatching surface context, not only its
						// client tool registry. For boundless this includes the frozen cwd,
						// git context, and injected context-file bodies. For connector/event
						// surfaces it includes their platform-authored instructions.
						const {
							clientTools,
							connectionId,
							systemPromptAddition,
							frozenSessionPrompt,
							frozenSessionPromptConnectionId,
						} = resolveThreadClientTools(wsRegistry, seed.parentThreadId);
						const platformInstructions = platformMcpRegistry?.getInstructionsForThread(
							seed.parentThreadId,
						);
						const parentInterface = parentThreadInfo?.interface;
						const platform =
							parentInterface && isUserFacingInterface(parentInterface)
								? parentInterface
								: undefined;

						const runner = agentLoopFactory.createAuxLoopRunner?.({
							clientTools,
							connectionId,
							platform,
							systemPromptAddition,
							frozenSessionPrompt,
							frozenSessionPromptConnectionId,
							platformInstructions,
							abortSignal,
						});
						if (!runner) {
							const error =
								"Error: this host's agent loop factory cannot construct auxiliary loops";
							settleRun(error, true);
							return { claimedIds, error };
						}

						appContext.logger.info("[agent] Running background aux thread", {
							threadId: thread_id,
							agentId,
							parentThreadId: seed.parentThreadId,
							parentCallId: seed.parentCallId,
						});
						// The thread shows as busy until the runner settles, also after a
						// timeout that it is slow to honour (#985).
						run = startThreadRun(appContext.db, appContext.eventBus, thread_id);
						run.thinking();
						// #1085 S5f: owner = the seed, limit = this run's own, stop = its cancel.
						// The wake reads what the native run's caller fs reads, never more.
						const readScope = resolveReadScope(appContext.db, {
							threadId: thread_id,
							operatorUserId: hostOperatorUserId(appContext.config),
						});
						auxTurn = createAuxExternalTurn({
							deps: externalTurnDeps,
							db: appContext.db,
							siteId: appContext.siteId,
							logger: appContext.logger,
							seedMessageId: seed.seedMessageId,
							ownerUserId: threadInfo?.user_id ?? operatorUserId,
							...(seed.effort !== undefined && { effort: seed.effort }),
							fileReadScope:
								readScope === "all" || readScope === null ? readScope : [...readScope].sort(),
							deadline: Date.now() + backgroundAuxRunTimeoutMs,
							stopSignal: abortSignal,
							// R-ET75: the claimed messages that started this turn (rows, not wakes).
							triggerMessageIds: injected.input
								.filter((e) => e.event_type === "user_message")
								.map((e) => e.message_id),
							deliverNotifications: () =>
								deliverPendingAuxNotifications({
									db: appContext.db,
									siteId: appContext.siteId,
									hostName: appContext.hostName,
									threadId: thread_id,
									logger: appContext.logger,
									eventBus: appContext.eventBus,
								}),
						});
						const result = await runner({
							threadId: thread_id,
							agentId: agent.id,
							persona: agent.persona,
							modelHint,
							...(seed.effort !== undefined && { effort: seed.effort }),
							allowlistedTools: agent.tools ? (JSON.parse(agent.tools) as string[]) : null,
							instructions: seed.instructions,
							userId: threadInfo?.user_id ?? operatorUserId,
							parentThreadId: seed.parentThreadId,
							externalTurn: auxTurn.hook,
						});
						externalEnd = result.externalTurnEnd ?? {};
						// A released run resumes after the restart: no failed turn, no #1002 prompt.
						if (externalEnd.externalTurn?.kind === "released") return {};
						// #1085 S5f: an external run outlives the executor's limit (its waiter ends
						// the turn), and it is never retried, so its end is still the report.
						const externalTimeout =
							auxTurn.external() && abortSignal.reason instanceof ExecutorTimeoutError;
						if (abortSignal.aborted && !externalTimeout) {
							// A cancel is reported at once (#987); its wake settles after. Take that
							// outcome now, so no later occurrence resumes it.
							const turn = auxTurn;
							const end = externalEnd;
							if (turn.external() && end.externalTurn?.kind !== "released") {
								threadExecutor.settle(thread_id, () => {
									turn.finish(end, () => {});
								});
							}
							return {};
						}
						// The child-thread link rides the placeholder row's metadata
						// (aux_thread, stamped by the loop's persist seam from the
						// DeferredToolResult) — resolveDeferredToolResult preserves
						// sibling metadata keys, so the web card keeps its link after
						// resolution without a content trailer.
						const error = result.error === undefined ? undefined : failureText(result.error);
						// #1046: a turn that ended while the aux's own background tools still run
						// is not its report. Each of them wakes this thread when it delivers, also
						// with an error (failed, cancelled, expired, or interrupted at shutdown), and
						// that turn reports. Only executions live in this process count: one lost to
						// a crash is reaped at boot, and its error wakes the errand the same way. One
						// that delivered after the turn's last look has a wake waiting, and the turn
						// that wake starts has seen its result.
						const running = agentLoopFactory.backgroundTools?.list(thread_id) ?? [];
						if (
							error === undefined &&
							result.refusal === undefined &&
							(running.length > 0 || hasPendingBackgroundToolWake(appContext.db, thread_id))
						) {
							appContext.logger.info(
								"[agent] Background aux turn ended with its own background work running — reporting when it finishes",
								{
									threadId: thread_id,
									parentThreadId: seed.parentThreadId,
									parentCallId: seed.parentCallId,
									executions: running.map((job) => job.id),
								},
							);
							settled = true;
							const finished = acknowledgeable;
							// #1047: this turn's text may be the real report, given before the command
							// ends. It is kept and delivered with the errand's final text.
							const key = claimedIds.join(",");
							// #1085 S5f: an external result is taken in the same step, so the
							// background tool's wake never resumes it.
							const turn = auxTurn;
							const end = externalEnd;
							const keep = () => recordStoodDownText(seed.seedMessageId, key, result.summary);
							threadExecutor.settle(thread_id, () => {
								if (turn) turn.finish(end, keep);
								else keep();
							});
							threadExecutor.settle(thread_id, () => acknowledgeBatch(appContext.db, finished));
							return { claimedIds };
						}
						settleRun(
							error ? `Auxiliary agent errand failed: ${error}` : result.summary,
							error !== undefined,
						);
						return { claimedIds, error, refusal: result.refusal };
					} catch (error) {
						if (abortSignal.aborted) return {};
						const report = `Error: background auxiliary invocation failed: ${failureText(error)}`;
						settleRun(report, true);
						// A prompt on the aux's own thread fails too (#1002).
						return { claimedIds, error: report };
					} finally {
						run?.end();
					}
				},
				undefined,
				(error) => {
					// #1085 S5f: an external run's own limit is the waiter's to enforce; a
					// timeout here neither counts an attempt nor retries a turn that may run.
					if (auxTurn?.external() === true) return false;
					const timeoutAttempts = seed.timeoutAttempts + 1;
					writeMessageMetadata(
						appContext.db,
						seed.seedMessageId,
						{ background_timeout_attempts: timeoutAttempts },
						appContext.siteId,
					);
					const exhausted = timeoutAttempts >= MAX_BACKGROUND_AUX_TIMEOUT_ATTEMPTS;
					appContext.logger.error(
						"[agent] Background auxiliary invocation timed out; the thread remains locked until its runner settles",
						{
							threadId: thread_id,
							agentId,
							parentThreadId: seed.parentThreadId,
							parentCallId: seed.parentCallId,
							timeoutAttempts,
							maxTimeoutAttempts: MAX_BACKGROUND_AUX_TIMEOUT_ATTEMPTS,
							error: formatError(error),
							recovery:
								"Restart the host after confirming the runner is stuck; startup recovery will retry the durable dispatch.",
						},
					);
					if (exhausted) {
						settleRun(
							`Error: background auxiliary invocation timed out after ${timeoutAttempts} attempts`,
							true,
						);
						return false;
					}
					return true;
				},
				// A background aux runner has no activity-reset watchdog of its own,
				// so it keeps an explicit absolute deadline backed by the bounded
				// timeout-attempt recovery above.
				{ runTimeoutMs: backgroundAuxRunTimeoutMs },
			);
		};

		const parkWorkAwaitingThread = (threadId: string): Promise<boolean> =>
			threadExecutor.execute(threadId, async () => {
				const entries = claimPending(appContext.db, threadId, appContext.siteId);
				if (entries.length === 0) return { noTurn: true };
				const parked = parkClaimsAwaitingThread(appContext.db, entries);
				appContext.logger.info("[agent] Work waits for its thread to sync", {
					threadId,
					parked,
				});
				return { claimedIds: entries.map((e) => e.message_id), noTurn: true };
			});

		// #967: this host has the errand's replicated seed but did not dispatch it.
		const settleForeignAuxThread = (threadId: string, ownerSiteId: string): Promise<boolean> =>
			threadExecutor.execute(threadId, async () => {
				const entries = claimPending(appContext.db, threadId, appContext.siteId);
				const claimed = dropWarmPokes(appContext.db, entries);
				if (claimed.length === 0) return {};
				// Nothing ran, so a prompt that is waiting fails with the alert's text (#986).
				const error = settleForeignAuxClaims({
					db: appContext.db,
					siteId: appContext.siteId,
					hostName: appContext.hostName,
					threadId,
					ownerSiteId,
					claimed,
					topologyRole: resolveTopologyRole(appContext.optionalConfig),
					logger: appContext.logger,
					eventBus: appContext.eventBus,
				});
				return { error };
			});

		// The ThreadExecutor owns the thread-exclusive lock, the drain loop and the
		// backoff after a failure (#963).
		const handleThread = (thread_id: string, traceContext?: string): Promise<void> =>
			threadExecutor.drive(thread_id, (isRetry) =>
				dispatchThread(thread_id, isRetry ? undefined : traceContext),
			);

		/** One dispatch of a thread. True when it must be dispatched again. */
		const dispatchThread = async (thread_id: string, traceContext?: string): Promise<boolean> => {
			if (!modelRouter) {
				appContext.logger.warn("[agent] No model router configured, cannot process message");
				return false;
			}

			// An aux thread (#201) has two ownership modes, distinguished by durable
			// state on its seed message (#76):
			//
			// FOREGROUND (no background_parent correlation on the seed): a nested
			// AuxAgentLoop inside the dispatching thread's turn owns it for the
			// invocation's lifetime. Never claim one here: this dispatcher would
			// build a MainAgentLoop, losing the persona, the agent_id memory
			// scoping, AND the EXCLUDED_TOOLS capability boundary
			// (aux/task/cancel/notify) — a capability breach, not just a
			// behavioral regression. Its inherited client tools persist tool_result
			// rows that fire this listener; the inline resolver in AuxAgentLoop
			// consumes those, and `acknowledgeToolResultForCall` closes the entry.
			//
			// BACKGROUND (seed stamped with metadata.background_parent): the
			// dispatcher owns it. aux.invoke(background) enqueued the seed through
			// the dispatch spool and returned a placeholder to the parent; this branch
			// runs the capability-scoped AuxAgentLoop over the child thread and
			// resolves the parent's placeholder on completion. Restart durability is
			// the ordinary dispatch machinery — bootstrap resets interrupted entries
			// to pending, recovery re-dispatches the thread, and the errand re-runs
			// from its durable seed. Only the host that dispatched the errand may do
			// this: the seed replicates, the dispatch does not (#967).
			//
			// Keyed on `agent_id IS NOT NULL`, never the `interface` tag — `interface`
			// is descriptive only. An archived aux thread is still one (#968).
			const auxOwner = findThreadAgentIdById(appContext.db, thread_id);
			// #971: without the thread's row this host cannot tell an aux thread from a
			// main one. Its work waits, parked, until the row syncs; nothing runs meanwhile.
			if (!auxOwner) return parkWorkAwaitingThread(thread_id);
			if (auxOwner?.agent_id) {
				const seed = findBackgroundAuxSeed(appContext.db, thread_id);
				if (!seed) {
					appContext.logger.debug(
						"[agent] Skipping dispatch for aux thread — its nested loop owns it",
						{ threadId: thread_id },
					);
					return false;
				}
				return ownsBackgroundAux(appContext.db, appContext.siteId, seed)
					? runBackgroundAuxThread(thread_id, auxOwner.agent_id, seed)
					: settleForeignAuxThread(thread_id, seed.hostOrigin);
			}

			// No executor deadline for interactive turns: runLocalAgentLoop's
			// activity-reset inactivity watchdog is the stall guard, and operator
			// cancel / shutdown abort through activeLoopAbortControllers. An
			// absolute cap here would kill long but active turns (an hours-long
			// Yard budget) regardless of their own deadlines.
			// It returns true if entries accumulated during the drain loop and were not
			// processed: no new message:created fires for them, so they need a re-trigger.
			return threadExecutor.execute(
				thread_id,
				// runFn: claim → inject notification messages → resolve model → run inference
				async (shouldYield, abortSignal) => {
					const claimed = claimPending(appContext.db, thread_id, appContext.siteId);
					if (claimed.length === 0) {
						// A cancel retired what the yielded turn was to be re-batched with, so
						// that turn ends here (#978).
						if (endTurnRun(thread_id)) {
							threadExecutor.settle(thread_id, () => {
								handleMessageTracker.maybeCloseTurnIfIdle(appContext.db, thread_id, "ok");
							});
						}
						return { noTurn: true };
					}

					// Every exit that ends the turn (completion, throw, abort) ends this run;
					// a yield re-batches the same turn and keeps it.
					const run =
						turnRuns.get(thread_id) ??
						startThreadRun(appContext.db, appContext.eventBus, thread_id);
					turnRuns.set(thread_id, run);

					const claimedIds = claimed.map((e) => e.message_id);

					let acknowledgeable = claimsWithoutNotifications(claimed);
					// The turn is over. A failed write is retried without running it again (#963).
					const settleTurn = (): void => {
						const finished = acknowledgeable;
						threadExecutor.settle(thread_id, () => {
							acknowledgeBatch(appContext.db, finished);
							handleMessageTracker.maybeCloseTurnIfIdle(appContext.db, thread_id, "ok");
						});
					};

					try {
						// Inject notification context as developer-role messages so the
						// agent can see and respond to non-user events (task completions,
						// etc.). The rows must exist before local assembly.
						// The turn boundary is captured inside, before injection, so the
						// introspect stamp after the loop sees the injected rows (#610).
						const injected = injectTurnNotifications({
							db: appContext.db,
							siteId: appContext.siteId,
							hostName: appContext.hostName,
							threadId: thread_id,
							claimed,
							logger: appContext.logger,
							eventBus: appContext.eventBus,
						});
						const { turnStartAt } = injected;
						acknowledgeable = injected.acknowledgeable;
						if (injected.input.length === 0) {
							// Nothing claimed could be written, so there is nothing to answer (#962).
							appContext.logger.info("[agent] Skipping a turn with no new input", {
								threadId: thread_id,
							});
							endTurnRun(thread_id);
							settleTurn();
							if (injected.retry) return { retry: injected.retry };
							// Held tool results go back to the queue (#966).
							return { claimedIds, noTurn: true, yielded: injected.held.length > 0 };
						}

						// Warm-poke detection (issue #10). A poke wakeup runs tool-less with
						// clamped output — it exists only to re-read the cached prefix. Every
						// claim the turn can read must be a warm poke: if a real user message
						// or tool result was co-claimed, the turn must run normally with full
						// tools. A notification that could not be written does not count (#962).
						const isCacheWarmPoke = isWarmPokeBatch(injected.input);

						const taskBinding = findLatestTaskSettingsForThread(appContext.db, thread_id);
						// Use the same task > thread > default precedence as scheduler
						// wakeups. The symbolic default lets resolveModel apply the
						// cluster default role; a local backend id would bypass it.
						const activeModelId = resolveThreadModel(
							appContext.db,
							thread_id,
							DEFAULT_MODEL_HINT,
							taskBinding?.id,
						);

						const threadRow = appContext.db
							.query("SELECT user_id, interface FROM threads WHERE id = ?")
							.get(thread_id) as { user_id: string; interface: string } | null;
						const userId = threadRow?.user_id || operatorUserId;

						// `agent.handle-message` and `web.handle-message` keep the whole
						// logical cycle on one trace regardless of where inference runs.
						// Extracted onto ROOT_CONTEXT so an empty or malformed carrier never
						// adopts the ambient span (which can belong to another thread).
						const inboundCtx = extractInboundTurnContext(traceContext);

						const triggerEventTypes = new Set(claimed.map((c) => c.event_type));
						const isToolResultResume =
							triggerEventTypes.has("tool_result") && !triggerEventTypes.has("user_message");

						let turnCtx = handleMessageTracker.getTurnContext(thread_id);
						if (!isToolResultResume || turnCtx === null) {
							turnCtx = handleMessageTracker.openTurn(thread_id, inboundCtx);
						}
						handleMessageTracker.touchTurn(thread_id);

						let loopEnd: Pick<ExecutorRunResult, "outcome" | "error" | "abortReason" | "refusal">;
						// #1085 S5g (D9-3): the route host's turn (or the erasure drain) wrote the thread's
						// notice of how an external message turn ended; this host reports no second one.
						let routeHostReported = false;
						let userCancelled = false;
						{
							// R-UD1: the loop always runs on the trigger host, assembling
							// from its own authoritative state and relaying only inference
							// and tool calls (R-UD12: affinity is an optimization).
							// Derive the platform tag and platform tools for
							// this thread. The tag tells the agent which surface the
							// current turn originated from — web, boundless, discord, etc.
							// — which is injected into the volatile context as
							// "## Platform Context: <name>". Scheduler- and MCP-driven
							// threads have no user-facing surface and stay filtered out.
							const threadInterface = threadRow?.interface;
							const platform =
								threadInterface && isUserFacingInterface(threadInterface)
									? threadInterface
									: undefined;

							// Event task threads additionally receive the connector tool so they
							// can detach a malfunctioning subscription without external help.
							let platformTools: PlatformRegisteredTool[] | undefined;
							// Connector-authored instructions, surfaced only to event-bound
							// threads (mirrors getInstructionsForThread's scoping).
							let platformInstructions: string | undefined;
							if (platformMcpRegistry) {
								const scopedTools = platformMcpRegistry.getToolsForThread(thread_id);
								const resolvedTools = resolvePlatformToolsForThread(
									platformMcpRegistry,
									thread_id,
									connectorTool,
								);
								if (resolvedTools.length > 0) {
									platformTools = resolvedTools;
								}
								if (scopedTools.size > 0) {
									platformInstructions = platformMcpRegistry.getInstructionsForThread(thread_id);
								}
							}

							const {
								clientTools: resolvedClientTools,
								connectionId: resolvedConnectionId,
								systemPromptAddition,
								frozenSessionPrompt,
								frozenSessionPromptConnectionId,
							} = resolveThreadClientTools(wsRegistry, thread_id);

							// Emit "thinking" status so WebSocket clients (TUI) show thinking indicator
							run.thinking();

							const tracer = getTracer();
							const rootSpan = tracer.startSpan(
								"web.handle-message",
								{
									attributes: {
										"thread.id": thread_id,
										"user.id": userId,
										"message.id": claimedIds[0] ?? "",
										"agent.execution": "local",
										platform: platform ?? "web",
									},
								},
								turnCtx,
							);

							let agentLoopResult: Awaited<ReturnType<typeof runLocalAgentLoop>>;
							// #1085 S5g: no hook while nothing can be admitted, so a native turn is unchanged.
							const messageTurn =
								!isCacheWarmPoke && externalTurnDeps.admits()
									? createMessageExternalTurn({
											deps: externalTurnDeps,
											db: appContext.db,
											siteId: appContext.siteId,
											logger: appContext.logger,
											threadId: thread_id,
											ownerUserId: userId,
											// R-ET75: the claimed messages that started this turn.
											triggerMessageIds: injected.input.map((e) => e.message_id),
											fileReadScope: () => {
												const scope = resolveReadScope(appContext.db, {
													threadId: thread_id,
													operatorUserId: hostOperatorUserId(appContext.config),
												});
												return scope === "all" || scope === null ? scope : [...scope].sort();
											},
										})
									: null;
							if (messageTurn) messageTurns.set(thread_id, messageTurn);
							try {
								const result = await context.with(trace.setSpan(turnCtx, rootSpan), () =>
									runLocalAgentLoop({
										eventBus: appContext.eventBus,
										threadId: thread_id,
										userId,
										modelId: activeModelId,
										activeLoopAbortControllers,
										// runLocalAgentLoop forwards a fixed field list; layer the
										// session-frozen prompt onto the config it builds.
										agentLoopFactory:
											frozenSessionPrompt === undefined
												? agentLoopFactory
												: (loopConfig) =>
														agentLoopFactory({
															...loopConfig,
															frozenSessionPrompt,
															frozenSessionPromptConnectionId,
														}),
										shouldYield,
										abortSignal,
										platform,
										clientTools: resolvedClientTools,
										connectionId: resolvedConnectionId,
										systemPromptAddition,
										platformTools,
										platformInstructions,
										handleMessageTracker,
										noTools: isCacheWarmPoke,
										maxOutputTokens: isCacheWarmPoke ? WARM_POKE_MAX_OUTPUT_TOKENS : undefined,
										turnMessages: () => runningTurnMessages(appContext.db, thread_id),
										...(messageTurn && { externalTurn: messageTurn.hook }),
									}),
								);
								agentLoopResult = result;
								rootSpan.setStatus({ code: SpanStatusCode.OK });
							} catch (err) {
								rootSpan.setStatus({
									code: SpanStatusCode.ERROR,
									message: err instanceof Error ? err.message : String(err),
								});
								throw err;
							} finally {
								rootSpan.end();
								handleMessageTracker.touchTurn(thread_id);
								if (messageTurn && messageTurns.get(thread_id) === messageTurn) {
									messageTurns.delete(thread_id);
								}
							}
							if (abortSignal.aborted) {
								endTurnRun(thread_id);
								return {};
							}

							const { agentResult: result } = agentLoopResult;
							// #1085 S5g (D9-5): a drain or shutdown released the wait; the turn goes on on its
							// route host and the send record stays, so this is no failed turn. Once a wake
							// left, the route host has the turn and the message sweep settles its record
							// (R-ET82): the claims are done, or a restart would start it a second time.
							// Released before any wake left, the claims stay for the restart to run it once.
							if (result.externalTurn?.kind === "released") {
								endTurnRun(thread_id);
								if (messageTurn?.sent()) settleTurn();
								return {};
							}
							loopEnd = result;
							// A second `stale` is a failure no route host wrote a notice for: reported here.
							const endedAs = messageTurn?.endedAs() ?? null;
							routeHostReported =
								messageTurn !== null &&
								result.externalTurn !== undefined &&
								result.mayHaveRun === true &&
								endedAs !== "stale";
							// A user's stop the route host applied ends the turn cancelled, as a native one.
							userCancelled = endedAs === "cancelled";

							if (result.yielded) {
								appContext.logger.info(
									`[agent] Inference yielded for thread ${thread_id}, re-batching`,
								);
								return { yielded: true, claimedIds };
							}

							if (result.error !== undefined) {
								appContext.logger.error(`[agent] Error: ${failureText(result.error)}`);
							} else {
								appContext.logger.info(
									`[agent] Done: ${result.messagesCreated} messages, ${result.toolCallsMade} tool calls`,
								);
							}

							// Platform delivery is now handled through MCP connectors and event tasks.

							// Stamp introspect responses after turn completes
							await runIntrospectResponseStamp({
								db: appContext.db,
								siteId: appContext.siteId,
								threadId: thread_id,
								turnStartAt,
							});
							if (abortSignal.aborted) {
								endTurnRun(thread_id);
								return {};
							}

							// NOTE: No post-loop message:broadcast needed here. The agent loop's
							// broadcastMessage() already emits message:broadcast for every message
							// (including the final assistant response) as it's created. A redundant
							// broadcast here caused duplicate delivery to WebSocket clients.

							// Emit status:forward with active: false to signal completion to MCP handler
							endTurnRun(thread_id);
						}

						// Acknowledge the batch we just processed
						if (abortSignal.aborted) return {};
						settleTurn();
						if (userCancelled) return { claimedIds, outcome: "aborted" as const };
						const { outcome, error, abortReason, refusal } = loopEnd;
						// D9-3: the route host already told the thread how the turn ended. The end is still
						// reported (turn:ended, the stored turn outcome), marked so nothing writes a second
						// notice or runs the turn again.
						if (routeHostReported)
							return {
								claimedIds,
								outcome,
								error,
								abortReason,
								refusal,
								noticeAlreadyWritten: true,
							};
						return { claimedIds, outcome, error, abortReason, refusal };
					} catch (error) {
						const message = failureText(error);
						appContext.logger.error(`[agent] Error: ${message}`);
						// A thrown turn is over: clear the busy status so live clients and
						// the subscribe-time status seed (#694) do not report it running.
						endTurnRun(thread_id);
						if (!abortSignal.aborted) {
							const finished = acknowledgeable;
							threadExecutor.settle(thread_id, () => acknowledgeBatch(appContext.db, finished));
						}
						// Close the turn with error status — the cycle terminated
						// abnormally and is no longer in a state that should hold
						// the span open.
						handleMessageTracker.closeTurn(thread_id, "error", message);
						return { error: message };
					}
				},
				// onComplete: generate thread title, notify platforms
				async ({ noTurn }) => {
					if (noTurn) return;
					const hasLocalBackend = modelRouter.listBackends().length > 0;
					if (hasLocalBackend) {
						// The turn is finished: a missing default backend must not make it retry (#963).
						Promise.resolve()
							.then(() =>
								generateThreadTitle(
									appContext.db,
									thread_id,
									modelRouter.getDefault(),
									appContext.siteId,
									appContext.eventBus,
								),
							)
							.then((titleResult) => {
								if (titleResult.ok) {
									appContext.logger.info(`[agent] Thread title: ${titleResult.value}`);
								}
							})
							.catch((err) =>
								appContext.logger.warn("[agent] Title generation failed", {
									error: formatError(err),
								}),
							);
					}
				},
			);
		};

		// #975: a stored user message whose queue write fails is kept here and queued again,
		// with a backoff, until the write works. A later message of its thread waits behind
		// it, so the thread's order holds. The queue write is idempotent on the message id,
		// so the message is answered once. A restart forgets the list.
		const UNQUEUED_RETRY_BASE_MS = 250;
		const UNQUEUED_RETRY_MAX_MS = 30_000;
		const queueTimers = deps.executorTimers ?? {
			setTimeout: (callback: () => void, delayMs: number) => setTimeout(callback, delayMs),
			clearTimeout: (handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>),
		};
		const unqueued = new Map<
			string,
			{
				messages: Array<{ id: string; order?: Parameters<typeof enqueueMessage>[3] }>;
				failures: number;
				timer?: unknown;
			}
		>();
		let queueRetriesStopped = false;
		/** Queue the thread's waiting messages in order. False while a write still fails. */
		const queueWaitingMessages = (threadId: string): boolean => {
			const waiting = unqueued.get(threadId);
			if (!waiting) return true;
			try {
				for (let next = waiting.messages[0]; next; next = waiting.messages[0]) {
					// A message deleted or redacted meanwhile gets no turn.
					const stored = findMessageById(appContext.db, next.id);
					if (stored && stored.deleted === 0 && stored.content !== REDACTED_CONTENT) {
						// A message its client cancelled meanwhile is not queued (#993).
						enqueueMessage(appContext.db, next.id, threadId, next.order);
					}
					waiting.messages.shift();
				}
			} catch (error) {
				waiting.failures++;
				if (Number.isInteger(Math.log2(waiting.failures))) {
					appContext.logger.error("[agent] A user message could not be queued, trying again", {
						threadId,
						failures: waiting.failures,
						error: formatError(error),
					});
				}
				if (waiting.timer === undefined && !queueRetriesStopped) {
					const delayMs = Math.min(
						UNQUEUED_RETRY_BASE_MS * 2 ** (waiting.failures - 1),
						UNQUEUED_RETRY_MAX_MS,
					);
					waiting.timer = queueTimers.setTimeout(() => {
						waiting.timer = undefined;
						if (queueRetriesStopped || !queueWaitingMessages(threadId)) return;
						handleThread(threadId).catch((err) =>
							appContext.logger.error("[agent] Unhandled dispatch error", {
								error: formatError(err),
							}),
						);
					}, delayMs);
				}
				return false;
			}
			if (waiting.timer !== undefined) queueTimers.clearTimeout(waiting.timer);
			unqueued.delete(threadId);
			return true;
		};
		const stopQueueRetries = (): void => {
			queueRetriesStopped = true;
			for (const waiting of unqueued.values()) {
				if (waiting.timer !== undefined) queueTimers.clearTimeout(waiting.timer);
				waiting.timer = undefined;
			}
		};

		// message:created handler — enqueue and dispatch
		appContext.eventBus.on("message:created", ({ message, thread_id, trace_context, order }) => {
			// Only enqueue user messages (tool_result dispatch entries are
			// created by handleToolResult in the WS handler via enqueueToolResult)
			if (message.role === "user") {
				const waiting = unqueued.get(thread_id) ?? { messages: [], failures: 0 };
				waiting.messages.push({ id: message.id, order });
				unqueued.set(thread_id, waiting);
				// A pending retry covers this message too: it neither shortens the wait nor adds
				// an attempt. The retry dispatches the thread once the message is queued.
				if (waiting.timer !== undefined || !queueWaitingMessages(thread_id)) return;
			}

			// Trigger handleThread for user messages AND tool_result messages.
			// tool_result entries wake the agent loop to resume after client tool execution.
			//
			// Barrier: when a tool_call turn dispatches multiple client tools in
			// parallel, their results arrive independently. Firing handleThread on
			// the first arrival would re-enter inference before the remaining
			// results land, letting the model emit a next turn whose tool_calls
			// get interleaved with straggler tool_results. That poisons context
			// assembly and triggers Bedrock tool_use_id_mismatch on the next send.
			// Only resume once every client tool call the turn waits for has been
			// acknowledged. Background calls have their own awaiter and do not
			// count (#947).
			if (message.role === "user" || message.role === "tool_result") {
				if (message.role === "tool_result" && hasPendingClientToolCalls(appContext.db, thread_id)) {
					// Another client tool result is still outstanding for this
					// turn; defer resume until the last one acks.
					return;
				}
				handleThread(thread_id, trace_context).catch((err) =>
					appContext.logger.error("[agent] Unhandled dispatch error", {
						error: formatError(err),
					}),
				);
			}
		});

		// Notify command: dispatch inference for proactive notifications
		appContext.eventBus.on("notify:enqueued", ({ thread_id }) => {
			handleThread(thread_id).catch((err) =>
				appContext.logger.error("[notify] Dispatch error", { error: formatError(err) }),
			);
		});

		// #970: a message wake parked for its message runs once the row has synced, and
		// #971: work parked for its thread runs once the thread's row has. The
		// expiry scan below covers rows that landed without a change event.
		const wakeMessagesAwaitingSync = (): void => {
			try {
				if (!hasMessagesAwaitingSync(appContext.db)) return;
				for (const thread_id of reopenMessagesAwaitingSync(appContext.db)) {
					handleThread(thread_id).catch((err) =>
						appContext.logger.error("[agent] Message wake dispatch error", {
							error: formatError(err),
						}),
					);
				}
			} catch (err) {
				appContext.logger.error("[agent] Message wake reopen failed", { error: formatError(err) });
			}
		};
		// Each check scans the queue, so a burst of synced messages shares one.
		const MESSAGE_WAKE_CHECK_DELAY_MS = 250;
		let messageWakeTimer: ReturnType<typeof setTimeout> | undefined;
		appContext.eventBus.on("changelog:written", ({ tableName }) => {
			if ((tableName !== "messages" && tableName !== "threads") || messageWakeTimer) return;
			messageWakeTimer = setTimeout(() => {
				messageWakeTimer = undefined;
				wakeMessagesAwaitingSync();
			}, MESSAGE_WAKE_CHECK_DELAY_MS);
		});
		wakeMessagesAwaitingSync();

		// #1071: a foreground aux thread's leftover client-result wakes are never claimed, so
		// they are retired here instead of being found again at every start.
		try {
			const retired = retireUnclaimableAuxToolResults(appContext.db);
			if (retired > 0) {
				appContext.logger.info("[recovery] Retired unclaimable aux tool-result wakes", {
					retired,
				});
			}
		} catch (err) {
			appContext.logger.warn("[recovery] Retiring unclaimable aux wakes failed", {
				error: formatError(err),
			});
		}
		// #1082: a foreground aux errand a restart cut off is handed to the background aux path:
		// a finished one's stored report goes to its parent, an unfinished one runs again from its
		// seed. It runs before the re-dispatch below, which then finds the queued seeds.
		try {
			const recovered = recoverForegroundAuxErrands({
				db: appContext.db,
				siteId: appContext.siteId,
				eventBus: appContext.eventBus,
				onError: (seedMessageId, error) =>
					appContext.logger.warn("[recovery] Recovering a foreground aux errand failed", {
						seedMessageId,
						error: formatError(error),
					}),
			});
			if (recovered.rerun + recovered.delivered + recovered.dropped + recovered.settled > 0) {
				appContext.logger.info("[recovery] Recovered foreground aux errands", { ...recovered });
			}
		} catch (err) {
			appContext.logger.warn("[recovery] Listing foreground aux errands failed", {
				error: formatError(err),
			});
		}
		// Recover: dispatch any threads that have pending entries (from crash recovery). A failed
		// lookup must not end the rest of this setup.
		let pendingThreads: string[] = [];
		try {
			pendingThreads = listThreadsWithPendingDispatch(appContext.db);
		} catch (err) {
			appContext.logger.error("[recovery] Listing threads with pending work failed", {
				error: formatError(err),
			});
		}
		for (const thread_id of pendingThreads) {
			appContext.logger.info(`[recovery] Re-dispatching pending messages for thread ${thread_id}`);
			handleThread(thread_id).catch((err) =>
				appContext.logger.error("[recovery] Unhandled dispatch error", { error: formatError(err) }),
			);
		}

		// Periodic TTL-based expiry scan for stale client tool calls.
		const CLIENT_TOOL_CALL_TTL_MS = 5 * 60 * 1000; // 5 minutes default
		const EXPIRY_SCAN_INTERVAL_MS = scanIntervals?.expiryScanIntervalMs ?? 60 * 1000; // Scan every 60 seconds

		const expiryScanInterval = setInterval(() => {
			wakeMessagesAwaitingSync();
			try {
				for (const ended of endMessageSyncWaits(appContext.db)) {
					appContext.logger.warn(
						ended.awaiting === "thread"
							? `[agent] Stopped waiting for thread ${ended.thread_id} to sync; its work runs if the thread arrives within the dead-letter retention`
							: `[agent] Stopped waiting for message ${ended.message_id} to sync; it wakes the aux if it arrives within the dead-letter retention`,
						{ threadId: ended.thread_id, messageId: ended.message_id },
					);
				}
			} catch (err) {
				appContext.logger.error("[agent] Message sync wait sweep failed", {
					error: formatError(err),
				});
			}
			// A notify wakeup routed to a loop host that stopped heartbeating
			// before taking it is delivered here instead (#818).
			try {
				const rerouted = rerouteStrandedNotifyWakeups(
					appContext.db,
					appContext.eventBus,
					appContext.siteId,
				);
				if (rerouted > 0) {
					appContext.logger.info("[notify] Rerouted stranded wakeups locally", { rerouted });
				}
			} catch (err) {
				appContext.logger.error("[notify] Stranded wakeup reroute failed", {
					error: formatError(err),
				});
			}
			try {
				// A client tool call holding for a live session — a human at a
				// permission gate, a slow local exec — is not stuck; the TTL clock
				// starts at enqueue and never resets, so without this it would reap
				// healthy calls. Exclude threads whose client is still connected;
				// a dead connection has no live session and expires as before.
				// A running aux loop owns its own client-tool wait, sized from each
				// call's timeout (#278); its sessionless thread must not be reaped
				// at the 5-minute TTL out from under it.
				// An aux thread's call relayed here from another host (#295) waits
				// under its parent's live session, and the relay wait expires it at
				// the call's own timeout, so children of live session threads are
				// spared as well.
				// A call a restart cut off from its satellite is spared by none of
				// these sessions: it expires unless that satellite takes it back (#947).
				const liveSessionThreadIds = getClientSessions(appContext.db)
					.filter((s) => s.live)
					.map((s) => s.threadId);
				const expired = expireClientToolCalls(
					appContext.db,
					CLIENT_TOOL_CALL_TTL_MS,
					undefined,
					liveSessionThreadIds,
					liveSessionThreadIds,
					listRunningAuxLoopThreadIds(),
					// Every call an in-process awaiter is timing (background tool runs,
					// yard calls, satellite copy legs) outlives the turn that started it
					// and expires at its own timeout.
					listInlineAwaitedClientCallEntryIds(),
				);
				if (expired.length > 0) {
					// Group by thread_id
					const threadIds = new Set(expired.map((e) => e.thread_id));
					const now = new Date().toISOString();

					for (const threadId of threadIds) {
						const threadExpired = expired.filter((e) => e.thread_id === threadId);
						// Calls with a live awaiter consume the error row written by
						// emitToolCancel; only detached interactive calls need a wake.
						const needsWake = threadExpired.some((e) => !e.relay_owned && !e.inline_owned);

						// Emit tool:cancel for expired entries (AC3.2)
						if (webServer?.emitToolCancel) {
							webServer.emitToolCancel(threadExpired, threadId, "dispatch_expired");
						}

						// Inject interruption notice as a developer-role message so
						// Stage 2.5 of context assembly delivers it to the agent.
						// Invariant #19 forbids role='system' in the messages table.
						if (!needsWake) continue;
						try {
							insertMessageRow(
								appContext.db,
								{
									id: randomUUID(),
									thread_id: threadId,
									role: "developer",
									content: `[Client tool call expired] One or more client tool calls timed out after ${CLIENT_TOOL_CALL_TTL_MS / 1000}s without receiving results. The client may have disconnected permanently.`,
									model_id: null,
									tool_name: null,
									created_at: now,
									modified_at: now,
									host_origin: appContext.hostName,
									deleted: 0,
									exit_code: null,
									metadata: null,
								},
								appContext.siteId,
							);

							// Re-trigger handleThread to unblock the thread
							handleThread(threadId).catch((err) =>
								appContext.logger.warn("[expiry] Background re-trigger failed", {
									error: formatError(err),
								}),
							);
						} catch (error) {
							appContext.logger.warn(
								`[expiry] Failed to inject interruption notice for thread ${threadId}`,
								{ error: formatError(error) },
							);
						}
					}
					appContext.logger.info(
						`[expiry] Expired ${expired.length} stale client tool call(s) across ${threadIds.size} thread(s)`,
					);
				}
			} catch (error) {
				appContext.logger.error("[expiry] Scan failed", { error: formatError(error) });
			}
		}, EXPIRY_SCAN_INTERVAL_MS);

		// Cache-warming "warm poke" driver (issue #10). Opt-in via the
		// `cache_warming` block in model_backends.js. Periodically finds active
		// threads whose prompt cache is warm but near expiry and enqueues a
		// tool-less poke wakeup so the next real message lands on a cache-read
		// instead of a cache-write. The poke window is derived per-thread from
		// each thread's backend `cache_ttl`.
		// Pokes only fire from the leader-eligible web host that owns dispatch;
		// each poke is a `cache_warm_poke` notification handled locally with
		// noTools/maxOutputTokens clamping (see runFn above).
		let warmPokeInterval: ReturnType<typeof setInterval> | undefined;
		// Cache-warming is fully per-backend (issue #10): a backend opts in via
		// its own `cache_warming.enabled`. Start the single global driver only if
		// at least one backend opts in; per-thread `resolvePokePolicy` then gates
		// each thread on its own backend's config.
		const warmingEnabled = appContext.config.modelBackends.backends.some(
			(b) => b.cache_warming?.enabled,
		);
		if (warmingEnabled) {
			appContext.logger.info(
				`[warm-poke] Cache-warming driver enabled (scan ${Math.round((scanIntervals?.warmPokeScanIntervalMs ?? WARM_POKE_SCAN_INTERVAL_MS) / 60_000)}m, window ${Math.round(DEFAULT_WARM_POKE_ACTIVE_WINDOW_MS / 3_600_000)}h; per-thread TTL + poke cap derived from each thread's backend)`,
			);
			// Resolve a thread's warm-poke policy from its backend (issue #10):
			// whether the backend opts into warming at all (`cache_warming.enabled`),
			// the cache TTL in ms (from `cache_ttl`), and the per-active-period poke
			// cap (from `cache_warming.max_pokes`). Returns null
			// when the backend doesn't opt in or doesn't cache — nothing to keep
			// warm. Deriving all three per-thread from one model resolution is what
			// lets a single driver serve a mixed cluster correctly: enabled gates
			// per-backend opt-in, TTL handles 5m-vs-1h backends, and the cap handles
			// the dramatically different break-even economics between providers
			// (cap 0 = never warm threads on that backend).
			const resolvePokePolicy = (threadId: string): { ttlMs: number; maxPokes: number } | null => {
				// Warm the model the thread's next turn would run on: a hintless
				// thread follows the cluster default role, and the host's
				// bootstrap backend applies only when that role is unset.
				const hint = resolveThreadModel(appContext.db, threadId, DEFAULT_MODEL_HINT);
				const modelId =
					hint === DEFAULT_MODEL_HINT ? resolveDefaultModelId(appContext.db, modelRouter) : hint;
				const warmCfg = modelRouter.getCacheWarmConfig(modelId);
				if (!warmCfg?.enabled) return null;
				const ttl = modelRouter.getCacheTtl(modelId);
				if (!ttl) return null;
				return { ttlMs: parseDurationMs(ttl), maxPokes: warmCfg.maxPokes };
			};
			const warmPokeScanIntervalMs =
				scanIntervals?.warmPokeScanIntervalMs ?? WARM_POKE_SCAN_INTERVAL_MS;
			warmPokeInterval = setInterval(() => {
				try {
					const targets = selectWarmPokeTargets(appContext.db, {
						resolvePokePolicy,
						scanIntervalMs: warmPokeScanIntervalMs,
						activeWindowMs: DEFAULT_WARM_POKE_ACTIVE_WINDOW_MS,
					});
					for (const threadId of targets) {
						enqueueNotification(appContext.db, threadId, { type: "cache_warm_poke" });
						handleThread(threadId).catch((err) =>
							appContext.logger.warn("[warm-poke] Background poke trigger failed", {
								threadId,
								error: formatError(err),
							}),
						);
					}
					if (targets.length > 0) {
						appContext.logger.info(`[warm-poke] Poked ${targets.length} active thread(s)`);
					}
				} catch (error) {
					appContext.logger.error("[warm-poke] Driver scan failed", {
						error: formatError(error),
					});
				}
			}, warmPokeScanIntervalMs);
		}

		// Clean up on server stop — clear both scan intervals and detach the
		// process-exit listeners that back them. Exposed on ServerResult as
		// `stopScanIntervals` so a caller booting many servers in one process
		// (the test suite) can reclaim the event loop; also fired on real exit.
		const cleanup = () => {
			clearInterval(expiryScanInterval);
			clearTimeout(messageWakeTimer);
			stopQueueRetries();
			if (warmPokeInterval) clearInterval(warmPokeInterval);
			threadExecutor.stop();
			process.off("exit", cleanup);
			process.off("SIGINT", cleanup);
			process.off("SIGTERM", cleanup);
		};
		scanIntervalStops.push(cleanup);
		process.on("exit", cleanup);
		process.on("SIGINT", cleanup);
		process.on("SIGTERM", cleanup);
	} catch (error) {
		appContext.logger.warn("Web server failed to start", { error: formatError(error) });
		appContext.logger.warn("Continuing without web UI. API will not be available.");
	}

	// The registry exists on every host, with or without platforms.json: it
	// also drives `io.modelcontextprotocol/events` subscriptions for external
	// mcp.json / cluster-registered MCP servers (#517).
	const platformsResult = appContext.optionalConfig.platforms;
	if (!platformsResult?.ok) {
		appContext.logger.info("[platforms] Not configured (no platforms.json)");
	}
	{
		// The config the connectors run with. A reload replaces its allowed_users
		// (live) and leaves restart-only settings at their booted values.
		let platformsConfig: PlatformsConfig = platformsResult?.ok
			? platformsResult.value
			: { connectors: [] };
		const liveConnectors = new Map<string, DiscordMcpServer | TelegramMcpServer>();
		const runningAllowedUsers = (platform: string): string[] | undefined =>
			platformsConfig.connectors.find((c) => c.platform === platform)?.allowed_users;
		// A connector that connect() is still logging in is not in liveConnectors
		// yet. It reads the running list when it is created, so a reload that lands
		// during login reaches it before its first event (#900).
		const adoptConnector = (platform: string, server: DiscordMcpServer | TelegramMcpServer) => {
			const allowed = runningAllowedUsers(platform);
			if (allowed) server.updateConfig({ allowed_users: allowed });
			liveConnectors.set(platform, server);
		};
		applyPlatformsConfig = (next) => {
			const previous = platformsConfig;
			const plan = planPlatformsConfigReload(platformsConfig, next);
			platformsConfig = plan.applied;
			const appliedLive: string[] = [];
			const pending: string[] = [];
			for (const platform of plan.allowedUsersChanged) {
				const allowed = runningAllowedUsers(platform);
				const server = liveConnectors.get(platform);
				if (allowed && server) {
					server.updateConfig({ allowed_users: allowed });
					appliedLive.push(platform);
				} else {
					pending.push(platform);
				}
				const before = previous.connectors.find((c) => c.platform === platform)?.allowed_users;
				if (
					(platform === "discord" || platform === "discord-interaction") &&
					before &&
					before.length > 0 &&
					allowed?.length === 0
				) {
					appContext.logger.warn(
						"[platforms] Discord allowed_users is now empty: every user can message the bot",
						{ platform },
					);
				}
			}
			if (appliedLive.length > 0) {
				appContext.logger.info("[platforms] Applied allowed_users to live connectors", {
					platforms: appliedLive,
				});
			}
			if (pending.length > 0) {
				appContext.logger.info(
					"[platforms] Recorded allowed_users for connectors that are not live on this host; they apply when the connector starts",
					{ platforms: pending },
				);
			}
			return { restartRequired: plan.restartRequired };
		};

		platformMcpRegistry = new PlatformMcpRegistryClass({
			db: appContext.db,
			siteId: appContext.siteId,
			eventBus: appContext.eventBus,
			logger: appContext.logger,
			hubSiteId,
			routeRelayRequest: (params) =>
				routeRelayRequest(appContext.db, {
					...params,
					topologyRole: resolveTopologyRole(appContext.optionalConfig),
				}),
		});
		appContext.logger.info("[platforms-mcp] MCP registry initialized");

		// Subscriptions run only on the leader (AC6.1, AC6.2).
		const mcpLeaderAdapter = {
			platform: "mcp-platforms",
			delivery: "broadcast" as const,
			async connect() {
				appContext.logger.info(
					"[platforms-mcp] Leader election: connect() — creating platform servers",
				);

				// Create platform clients (Discord, Telegram) and register MCP servers for each connector
				if (platformMcpRegistry) {
					const { setupDiscordServers, setupTelegramServers } = await import("@bound/platforms");
					const { createModelCommandSpec } = await import("@bound/agent");
					// Platform-native commands, handled deterministically on the
					// leader (no inference): /model must work precisely when the
					// current model cannot complete an agent turn.
					const platformCommands = [
						createModelCommandSpec({
							db: appContext.db,
							siteId: appContext.siteId,
							modelRouter,
							logger: appContext.logger,
						}),
					];
					for (const connectorConfig of platformsConfig.connectors) {
						try {
							const platform = connectorConfig.platform;
							// onCreated adopts the server before its first event, applying
							// any reload that landed while login or getMe was in flight.
							const adopt = (server: DiscordMcpServer | TelegramMcpServer) =>
								adoptConnector(platform, server);
							const server =
								(await setupDiscordServers(
									connectorConfig,
									platformMcpRegistry,
									appContext.logger,
									platformCommands,
									platformClients?.discordClientFactory,
									undefined,
									adopt,
								)) ??
								(await setupTelegramServers(
									connectorConfig,
									platformMcpRegistry,
									appContext.logger,
									platformCommands,
									{
										allowlist: appContext.config.allowlist,
										apiFactory: platformClients?.telegramApiFactory,
										onCreated: adopt,
									},
								));
							if (server && liveConnectors.get(platform) !== server) adopt(server);
						} catch (err) {
							// A server adopted before a failed registration is not live.
							liveConnectors.delete(connectorConfig.platform);
							appContext.logger.warn(
								`[platforms-mcp] Could not setup server for '${connectorConfig.platform}': ${err}`,
							);
							// Continue with next connector on error
						}
					}
				}

				// On leadership gain: reconnect all subscriptions from DB (AC6.3 — failover recovery)
				await platformMcpRegistry?.reconnectAll();
				appContext.logger.info("[platforms-mcp] All subscriptions reconnected");

				appContext.eventBus.on("connector:handle_synced", activateSyncedHandle);
			},
			async disconnect() {
				appContext.logger.info(
					"[platforms-mcp] Leader election: disconnect() — stopping subscriptions",
				);
				appContext.eventBus.off("connector:handle_synced", activateSyncedHandle);
				liveConnectors.clear();
				// A non-leader keeps the registry but holds no subscriptions.
				await platformMcpRegistry?.shutdown();
				appContext.logger.info("[platforms-mcp] All subscriptions stopped");
			},
		};

		// Leader-only: activate connector handles that arrive via sync.
		async function activateSyncedHandle({ handle_id }: { handle_id: string }): Promise<void> {
			if (!platformMcpRegistry) return;
			const handle = getConnectorHandle(appContext.db, handle_id);
			if (handle?.task_id) {
				appContext.logger.info("[platforms-mcp] Activating synced handle", {
					handle_id,
					server_name: handle.server_name,
				});
				try {
					await platformMcpRegistry.activateSubscription(handle);
				} catch (err) {
					// The connector permanently rejected this subscription (e.g.
					// a spoke bound a Discord channel the bot can't view — the
					// spoke has no local client, so it couldn't validate at attach
					// time; the leader is the first host that can). Roll the
					// synced handle + task back so the deletion propagates to the
					// spoke rather than leaving a dead subscription that never
					// delivers. A non-rejection error (transient) is logged and
					// left for the next reconnect. Wrapping also prevents an
					// unhandled rejection in this event handler.
					if (isSubscriptionRejected(err)) {
						appContext.logger.warn(
							"[platforms-mcp] Rolling back synced handle: connector rejected subscription",
							{
								handle_id,
								server_name: handle.server_name,
								reason: err instanceof Error ? err.message : String(err),
							},
						);
						softDelete(appContext.db, "connector_handles", handle_id, appContext.siteId);
						softDelete(appContext.db, "tasks", handle.task_id, appContext.siteId);
					} else {
						appContext.logger.error("[platforms-mcp] Failed to activate synced handle", {
							handle_id,
							error: err instanceof Error ? err.message : String(err),
						});
					}
				}
			}
		}

		// Use PlatformLeaderElection to gate subscription management
		// Non-leader hosts have the registry but with no subscriptions (AC6.2)
		if (platformsConfig.connectors.length > 0) {
			const leaderElection = new PlatformLeaderElection(
				mcpLeaderAdapter,
				platformsConfig.connectors[0],
				appContext.db,
				appContext.siteId,
				undefined,
				appContext.logger,
				platformLeaderElection,
			);
			await leaderElection.start();
			leaderElectionStops.push(() => leaderElection.stop());
			candidacyElections.push(leaderElection);
			appContext.logger.info("[platforms-mcp] Leader election started");
		} else {
			// No connectors: this host is not a candidate (R-ET59). A seat that
			// still names it, from a run that had connectors, is cleared.
			if (releaseLeaderSeat(appContext.db, appContext.siteId, mcpLeaderAdapter.platform)) {
				appContext.logger.info("[platforms-mcp] Cleared leader seat: no connectors configured");
			}
			appContext.logger.info("[platforms-mcp] No connectors configured, skipping leader election");
		}

		// Collect platform names from MCP registry (AC6.5)
		const platformNames = platformMcpRegistry.getServerNames();

		// AC7.3
		relayProcessor.setPlatformMcpRegistry(platformMcpRegistry);
		appContext.logger.info("[platforms-mcp] Relay processor wired");

		// Create connector tool for user-facing threads (message handler path)
		const connectorCtx: Omit<AgentConnectorToolContext, "caller"> = {
			registry: platformMcpRegistry,
			db: appContext.db,
			siteId: appContext.siteId,
			remotePlatformRequest: createRemotePlatformRequest(appContext),
			logger: appContext.logger,
			cancelTask: connectorTaskCancel(appContext.db, appContext.siteId),
		};
		// Each loop's connector tool acts as its thread's owner, so a
		// non-operator can never attach a system-owned subscription.
		connectorTool = createThreadConnectorTools(
			connectorCtx,
			deterministicUUID(BOUND_NAMESPACE, appContext.config.allowlist.default_web_user),
		);
		appContext.logger.info("[platforms-mcp] Connector tool created");

		// #517: external MCP servers advertising io.modelcontextprotocol/events
		// join the connector machinery under per-server leader elections.
		mcpEventSync = new McpEventServerSync({
			registry: platformMcpRegistry,
			db: appContext.db,
			siteId: appContext.siteId,
			logger: appContext.logger,
		});
		const eventSync = mcpEventSync;
		leaderElectionStops.push(() => eventSync.stop());
		if (deps.mcpClients) await eventSync.sync(deps.mcpClients);

		// Surface remote platform connectors' read-only tools to local agents.
		// The relay proxy used by the registry IS the same one wired into the
		// connector tool above — single relay path for events/list, tools/list,
		// and tools/call. Without this, hosts with no local platforms get only
		// the bare `connector` tool and can't reach things like
		// discord_list_channels on the host that owns the Discord connector.
		if (connectorCtx.remotePlatformRequest) {
			platformMcpRegistry.setRemotePlatformRequest(connectorCtx.remotePlatformRequest);
			// Event-driven remote tool discovery: an eager fire-and-forget pass now
			// (startup isn't blocked on a 15s relay round-trip), an eager pass on
			// every `connector:handle_synced` (§7) so attached/removed connectors show
			// up within one sync cycle, and a 15-minute safety-net refresh. This runs
			// on EVERY host (not just the platform leader) — any host may run a loop
			// that references a remote platform tool by name, and assembly must see
			// that tool's definition wherever the loop lands (R-UD1). Concurrent
			// triggers coalesce inside the registry.
			const stopRemoteToolRefresh = platformMcpRegistry.startRemoteToolRefresh();
			const clearRemoteRefresh = () => {
				stopRemoteToolRefresh();
				process.off("exit", clearRemoteRefresh);
				process.off("SIGINT", clearRemoteRefresh);
				process.off("SIGTERM", clearRemoteRefresh);
			};
			scanIntervalStops.push(clearRemoteRefresh);
			process.on("exit", clearRemoteRefresh);
			process.on("SIGINT", clearRemoteRefresh);
			process.on("SIGTERM", clearRemoteRefresh);
		}

		// Advertise platform names in hosts.platforms for relay platform affinity routing.
		// Clear to null when empty so stale synced values don't persist. Hosts
		// without platforms.json leave the column alone, as before #517.
		if (!platformsResult?.ok) {
			// No platform connectors configured: nothing to advertise.
		} else if (platformNames.length > 0) {
			updateRow(
				appContext.db,
				"hosts",
				appContext.siteId,
				{ platforms: JSON.stringify(platformNames) },
				appContext.siteId,
			);
			appContext.logger.info(`[platforms] Advertised platforms: ${platformNames.join(", ")}`);
		} else {
			updateRow(appContext.db, "hosts", appContext.siteId, { platforms: null }, appContext.siteId);
		}
	}

	// RSS feed poller — the pull-side counterpart of webhook ingestion.
	// Runs its own leader election (platform_leader:rss) independent of the
	// Discord connectors block above, so feeds poll even on clusters with no
	// platforms.json. Exactly one host walks the feeds; dedup state
	// (rss_feeds.seen_guids) is synced, so failover resumes without
	// re-delivering the backlog. Items land as passive `rss_intake` durable
	// work rows and ride the same connector:event → scheduler →
	// buildEventWakeupContent track as webhooks.
	{
		const rssPoller = new RssPoller({
			db: appContext.db,
			siteId: appContext.siteId,
			eventBus: appContext.eventBus,
			logger: appContext.logger,
		});
		const rssLeaderElection = new PlatformLeaderElection(
			{
				platform: "rss",
				connect: () => rssPoller.connect(),
				disconnect: () => rssPoller.disconnect(),
			},
			{
				platform: "rss",
				allowed_users: [],
				leadership: "auto",
				failover_threshold_ms: DEFAULT_FAILOVER_THRESHOLD_MS,
			},
			appContext.db,
			appContext.siteId,
			undefined,
			appContext.logger,
		);
		await rssLeaderElection.start();
		appContext.logger.info("[rss] Poller leader election started");
		const stopRss = () => rssLeaderElection.stop();
		leaderElectionStops.push(stopRss);
		candidacyElections.push(rssLeaderElection);
		process.on("exit", stopRss);
		process.on("SIGINT", stopRss);
		process.on("SIGTERM", stopRss);
	}

	// Scheduled pre-check runner (#473) — zero-LLM probes on a cadence. Own
	// leader election (platform_leader:check) so each check runs once per slot
	// cluster-wide; cadence anchor and on_change cursor live on the synced
	// checks row. A fired check lands as a passive `check_intake` durable work
	// row and rides connector:event → scheduler → buildEventWakeupContent.
	{
		const checkLeaderElection = new PlatformLeaderElection(
			{
				platform: "check",
				connect: () => checkRunner.connect(),
				disconnect: () => checkRunner.disconnect(),
			},
			{
				platform: "check",
				allowed_users: [],
				leadership: "auto",
				failover_threshold_ms: DEFAULT_FAILOVER_THRESHOLD_MS,
			},
			appContext.db,
			appContext.siteId,
			undefined,
			appContext.logger,
		);
		await checkLeaderElection.start();
		appContext.logger.info("[check] Runner leader election started");
		const stopChecks = () => checkLeaderElection.stop();
		leaderElectionStops.push(stopChecks);
		candidacyElections.push(checkLeaderElection);
		process.on("exit", stopChecks);
		process.on("SIGINT", stopChecks);
		process.on("SIGTERM", stopChecks);
	}

	return {
		webServer,
		syncServer,
		statusForwardCache,
		threadExecutor,
		platformMcpRegistry,
		handleMessageTracker,
		stopLeaderElections,
		reconcileLeaderCandidacy,
		applyPlatformsConfig: (next) => applyPlatformsConfig(next),
		stopScanIntervals,
		syncMcpEventServers: () =>
			mcpEventSync && deps.mcpClients ? mcpEventSync.sync(deps.mcpClients) : Promise.resolve(),
		wsTransportHolder,
		externalTurnDeps,
	};
}

/**
 * Adapts the unkernel executor to the check runner's exec contract. Runs inside
 * loopContextStorage so bridged MCP commands see the check's delivery thread.
 */
export function createCheckExec(executor: Pick<UnkernelExecutor, "exec">): CheckExec {
	return async (command, { timeoutMs, threadId, signal }) => {
		const result = await loopContextStorage.run({ threadId }, () =>
			executor.exec(command, { timeoutMs, signal }),
		);
		return {
			stdout: result.stdout,
			stderr: result.stderr,
			exitCode: result.exitCode,
			timedOut: result.timedOut,
		};
	};
}
