import type { Database } from "bun:sqlite";
import type { TypedEventEmitter } from "@bound/shared";
import { createLogger } from "@bound/shared";
import { createWsHandlers, WsConnectionManager } from "@bound/sync";
import type { SyncAppConfig, WebAppConfig } from "./index";
import { createWebApp } from "./index";
import type { EmitToolCancel, HandleMessageTracker } from "./lib/handler-types";
import { hasAllowedHostHeader, isLoopbackHost } from "./lib/loopback";
import { CROSS_ORIGIN_REJECTED, checkBrowserOrigin } from "./lib/origin-guard";
import { createThreadCanceller } from "./lib/thread-canceller";
import { instrumentSyncWebSocketHandlers } from "./sync-websocket-lifecycle.js";
import type { TerminalSessionManager } from "./terminal-sessions";
import { handleWebhookRequest, MAX_WEBHOOK_BODY_BYTES } from "./webhook-handler.js";
import type { ConnectionRegistry } from "./websocket";
import { createWebSocketHandler } from "./websocket";

const logger = createLogger("@bound/web", "server-start");
const UNSAFE_WEB_BIND_OVERRIDE = "BOUND_ALLOW_UNSAFE_WEB_BIND";
// A heartbeating connection unheard-from for this long while holding an
// in-flight client tool call is treated as wedged/dead and force-closed. 45s =
// 3 missed 15s client heartbeats: rides out a GC pause, still recovers fast.
const WS_LIVENESS_STALE_MS = 45_000;

export type WebServerConfig = Omit<WebAppConfig, "modelsConfig" | "emitToolCancel"> & {
	port?: number;
	host?: string;
	models?: WebAppConfig["modelsConfig"];
	handleMessageTracker?: HandleMessageTracker;
	/** Per-connection cap on in-flight aux client tool calls (#315). */
	maxInflightClientToolsPerSession?: number;
	/** Daemon-owned terminal tabs (#613), served over `/ws`; closed on stop. */
	terminalSessions?: TerminalSessionManager | null;
};

export interface SyncServerConfig extends SyncAppConfig {
	port?: number;
	host?: string;
}

export interface WebServer {
	start(): Promise<void>;
	stop(): Promise<void>;
	address(): string;
	/**
	 * The real listening port, read back from the live `Bun.serve` instance
	 * after `start()`. Differs from the configured `config.port` when the
	 * caller passed `port: 0` to request an OS-assigned ephemeral port — the
	 * in-process boot tests (`bound start` → `startNode`) pass `0` and dial
	 * this value. Returns the configured port before `start()` or `0` if the
	 * server is not currently listening.
	 */
	port(): number;
	wsConnectionManager?: WsConnectionManager;
	wsRegistry?: ConnectionRegistry;
	emitToolCancel?: EmitToolCancel;
	/** This host's own cancel of a thread, the one the cancel route runs (#1077). Web server only. */
	cancelThread?: ReturnType<typeof createThreadCanceller>;
}

function assertSafeWebBindHost(host: string): void {
	if (isLoopbackHost(host)) return;
	if (process.env[UNSAFE_WEB_BIND_OVERRIDE] === "1") {
		logger.warn("Starting web server on a non-loopback host by explicit override", {
			host,
			override: UNSAFE_WEB_BIND_OVERRIDE,
		});
		return;
	}
	throw new Error(
		`Refusing to bind unauthenticated web server to ${host}; set ${UNSAFE_WEB_BIND_OVERRIDE}=1 to override`,
	);
}

/**
 * Create the web server: API routes, WebSocket, static assets, DNS-rebinding protection.
 * Binds to WEB_PORT (default 3001) on WEB_BIND_HOST (default localhost).
 */
export async function createWebServer(
	db: Database,
	eventBus: TypedEventEmitter,
	config: WebServerConfig,
): Promise<WebServer> {
	const port = config.port ?? 3001;
	const host = config.host ?? "localhost";
	assertSafeWebBindHost(host);

	const wsHandler = createWebSocketHandler({
		eventBus,
		db,
		siteId: config.siteId,
		defaultUserId: config.operatorUserId,
		logger,
		handleMessageTracker: config.handleMessageTracker,
		maxInflightClientToolsPerSession: config.maxInflightClientToolsPerSession,
		terminalSessions: config.terminalSessions ?? null,
	});
	// Elicitations (#525) queue only while a WS client can answer them.
	config.mcpElicitations?.setInteractiveSurfaceProbe(wsHandler.hasThreadSubscribers);

	const {
		port: _port,
		host: _host,
		models,
		handleMessageTracker: _tracker,
		maxInflightClientToolsPerSession: _maxInflight,
		terminalSessions,
		...shared
	} = config;
	const webBindHost = shared.webBindHost ?? host;
	const app = await createWebApp(db, eventBus, {
		...shared,
		webBindHost,
		modelsConfig: models,
		emitToolCancel: wsHandler.emitToolCancel,
		onRequest: (method, path) => logger.debug("request", { method, path }),
	});
	const cancelThread = createThreadCanceller({
		db,
		eventBus,
		siteId: config.siteId ?? "",
		log: logger,
		emitToolCancel: wsHandler.emitToolCancel,
		cancelLiveRun: config.cancelLiveRun,
		reportCancelledErrand: config.reportCancelledErrand,
		cancelBeforeTurn: config.cancelBeforeTurn,
	});

	let server: ReturnType<typeof Bun.serve> | null = null;
	let reapInterval: ReturnType<typeof setInterval> | null = null;
	let livenessInterval: ReturnType<typeof setInterval> | null = null;
	let workspaceInterval: ReturnType<typeof setInterval> | null = null;

	return {
		cancelThread,
		async start(): Promise<void> {
			server = Bun.serve({
				port,
				hostname: host,
				// SSE streaming (e.g. /v1/responses) can have long gaps between
				// the initial events and the first model token — Opus with 155K
				// input tokens has a TTFT well over 10s. Bun's default
				// idleTimeout (10s) kills the connection mid-stream. 255 is
				// Bun's hard cap; the SSE heartbeat in SseEmitter keeps the
				// connection alive during the TTFT gap.
				idleTimeout: 255,
				fetch(request: Request, server) {
					const url = new URL(request.url);
					if (url.pathname === "/ws" && request.headers.get("upgrade") === "websocket") {
						if (!hasAllowedHostHeader(request.headers.get("host"), webBindHost)) {
							return new Response("Invalid Host header", { status: 400 });
						}
						// Chat and web terminals ride this socket; a foreign page must not open it.
						if (checkBrowserOrigin(request, webBindHost, url.pathname)) {
							return new Response(CROSS_ORIGIN_REJECTED, { status: 403 });
						}
						if (server.upgrade(request, { data: undefined })) {
							return;
						}
						return new Response("WebSocket upgrade failed", { status: 500 });
					}
					// The server is the Hono env so routes can read the TCP peer (`requestIP`).
					return app.fetch(request, server);
				},
				websocket: wsHandler,
			});

			// Reap sessions orphaned by an unclean shutdown — a killed process
			// or crashed host never fires WebSocket `close`, so `deleted = 0`
			// rows accumulate and the thread-list badge shows stale sessions.
			const startupReaped = wsHandler.reapStaleSessions();
			if (startupReaped > 0) {
				logger.info("Reaped orphaned client sessions on startup", {
					count: startupReaped,
				});
			}

			// Periodic reaper for dropped TCP connections that never fire close.
			reapInterval = setInterval(() => {
				const reaped = wsHandler.reapStaleSessions();
				if (reaped > 0) {
					logger.debug("Reaped stale client sessions", { count: reaped });
				}
			}, 60_000);

			// Liveness sweep: force-close heartbeating connections that have gone
			// silent while holding an in-flight client tool call, so a wedged/dead
			// editor whose socket is still TCP-open no longer parks its thread until
			// the operator kills the TUI. staleMs (45s) is 3 missed 15s client
			// heartbeats — long enough to ride out a GC pause, short enough to
			// recover fast. Only connections that heartbeat are eligible (older
			// clients / the web UI are untouched), so this is safe to run always.
			livenessInterval = setInterval(() => {
				const closed = wsHandler.sweepUnresponsiveConnections(WS_LIVENESS_STALE_MS);
				if (closed > 0) {
					logger.info("Force-closed unresponsive client connections", { count: closed });
				}
			}, 15_000);

			// Workspace bindings (#342) written on another host arrive by sync;
			// re-attach headless workspace sessions to newly bound threads.
			workspaceInterval = setInterval(() => wsHandler.reconcileWorkspaceSessions(), 10_000);

			logger.info("Web server listening", { host, port, url: `http://${host}:${port}` });
		},

		async stop(): Promise<void> {
			if (reapInterval) clearInterval(reapInterval);
			if (livenessInterval) clearInterval(livenessInterval);
			if (workspaceInterval) clearInterval(workspaceInterval);
			wsHandler.cleanup();
			await terminalSessions?.closeAll();
			if (server) {
				server.stop(true);
				server = null;
			}
		},

		address(): string {
			return `http://${host}:${port}`;
		},

		port(): number {
			// The live OS-assigned port when `port: 0` was requested; the configured
			// port once bound; 0 before start / after stop.
			return server?.port ?? port;
		},

		wsRegistry: wsHandler.registry,
		emitToolCancel: wsHandler.emitToolCancel,
	};
}

/**
 * Create the sync server: WebSocket sync transport with in-band ML-DSA-87 handshake auth.
 * Binds to PORT (default 3000) on BIND_HOST (default localhost).
 * Returns null if sync prerequisites are missing.
 */
export async function createSyncServer(
	db: Database,
	eventBus: TypedEventEmitter,
	config: SyncServerConfig,
): Promise<WebServer | null> {
	const port = config.port ?? 3000;
	const host = config.host ?? "localhost";

	// Create WebSocket connection manager and handlers
	// WS sync requires keyManager: it authenticates peers for the booted crypto suite
	if (!config.keyManager) {
		throw new Error("keyManager is required for WebSocket sync transport");
	}

	const wsConnectionManager = new WsConnectionManager();
	const wsHandlers = instrumentSyncWebSocketHandlers(
		createWsHandlers({
			connectionManager: wsConnectionManager,
			keyManager: config.keyManager,
			logger: config.logger,
			idleTimeout: config.wsConfig?.idleTimeout,
			backpressureLimit: config.wsConfig?.backpressureLimit,
			handshakeTimeoutMs: config.wsConfig?.handshakeTimeoutMs,
			wsTransport: config.wsTransportHolder ?? undefined,
			transportReady: config.wsTransportReady,
		}),
	);

	let server: ReturnType<typeof Bun.serve> | null = null;

	return {
		wsConnectionManager,

		async start(): Promise<void> {
			server = Bun.serve({
				port,
				hostname: host,
				maxRequestBodySize: MAX_WEBHOOK_BODY_BYTES,
				fetch(request: Request, bunServer) {
					const url = new URL(request.url);
					if (url.pathname === "/sync/ws" && request.headers.get("upgrade") === "websocket") {
						// handleUpgrade is async, so always return the Promise
						return wsHandlers.handleUpgrade(
							request,
							bunServer as Parameters<typeof wsHandlers.handleUpgrade>[1],
						);
					}

					const webhookMatch = url.pathname.match(/^\/webhook\/([a-z0-9][a-z0-9_-]{0,63})$/);
					if (webhookMatch) {
						return handleWebhookRequest(request, webhookMatch[1], {
							db,
							siteId: config.siteId,
							eventBus,
							resolveVaultKey: config.resolveVaultKey ?? null,
						});
					}

					return new Response("Not found", { status: 404 });
				},
				websocket: wsHandlers.websocket,
			});

			logger.info("Sync server listening", { host, port, url: `http://${host}:${port}` });
		},

		async stop(): Promise<void> {
			if (server) {
				server.stop(true);
				server = null;
			}
		},

		address(): string {
			return `http://${host}:${port}`;
		},

		port(): number {
			// The live OS-assigned port when `port: 0` was requested; the configured
			// port once bound; 0 before start / after stop.
			return server?.port ?? port;
		},
	};
}
