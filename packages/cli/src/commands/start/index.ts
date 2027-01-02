/**
 * Bound orchestrator — slim composition hub that initializes all subsystems
 * in the required bootstrap order and wires them together.
 */

export type { StartArgs } from "./bootstrap.js";
export { buildMcpToolDefinitions } from "./mcp.js";

import { rmSync } from "node:fs";
import type { CredentialService, MCPServerConfig } from "@bound/agent";
import {
	createCallerDocumentSource,
	createStdioMcpAppProxy,
	HandleMessageTracker,
	hostOperatorUserId,
	listRunningAuxLoopThreadIds,
	McpElicitationBroker,
	resolveTopologyRole,
	WebSearchService,
} from "@bound/agent";
import type { AppContext } from "@bound/core";
import {
	getMcpDisabledTools,
	listModelAliases,
	startHostHeartbeat,
	ThreadExecutor,
} from "@bound/core";
import { markAwsCredentialCacheStale } from "@bound/llm";
import {
	createLogger,
	getBuildInfo,
	initTelemetry,
	isTelemetryEnabled,
	type McpConfig,
	meter,
	monitorDaemonEventLoopDelay,
	setTelemetrySiteId,
	shutdownTelemetry,
} from "@bound/shared";
import { HandshakeCloseCode } from "@bound/sync";
import { BOUND_INTERNAL_HOST, BOUND_INTERNAL_PORT, startInternalResponsesServer } from "@bound/web";
import { resolveDataDir } from "../../lib/db";
import { registerSighupHandler, waitForReloadShutdown } from "../../sighup.js";
import { createDaemonControl } from "../service/daemon-control.js";
import { installShutdownSignals, type ShutdownSignals } from "../service/shutdown-signal.js";
import { type AgentLoopFactory, createAgentLoopFactory } from "./agent-factory.js";
import {
	type AntigravityRuntime,
	createAntigravityBackendFactory,
	createAntigravityRuntime,
} from "./antigravity-runtime.js";
import { type BmsMcpHost, type BmsMcpHostOptions, createBmsMcpHost } from "./bms-mcp-host.js";
import type { StartArgs } from "./bootstrap.js";
import { initBootstrap } from "./bootstrap.js";
import {
	type CredentialTransport,
	createCredentialService,
	createVaultKeyConflictHandler,
	openVaultKeyRing,
	startWebhookSecretMigrationSweep,
} from "./credentials.js";
import { startDeferredIndexBuild } from "./deferred-indexes.js";
import { type DrainOutcome, type DrainSources, drainNode, resolveDrainTimeoutMs } from "./drain.js";
import {
	createSerializedReloadQueue,
	findParkedClusterOAuthServers,
	localMcpServerNames,
	reconcileMcpServerToggles,
	resolveEffectiveMcpConfig,
	retireOrphanedLocalMcpAuthChallenges,
	subscribeMcpConfigSources,
} from "./effective-mcp-config.js";
import { startEventLoopWatchdog } from "./event-loop-watchdog.js";
import { wireExternalWakeEviction } from "./external-wake-eviction-wiring.js";
import {
	initInference,
	resolveGateApplyAdvertise,
	stopExpandedBackendPasses,
	toRouterConfig,
	wireBackendReadiness,
} from "./inference.js";
import {
	initMcp,
	reconnectResolvedMcpServer,
	reloadMcpServers,
	setBmsMcpHost,
	setBuiltinDocumentSource,
} from "./mcp.js";
import { createMcpOAuthWiring } from "./mcp-oauth-wiring.js";
import { createMcpConnectRetry } from "./mcp-retry.js";
import { resolveMemoryDiagnosticsConfig, startMemoryDiagnostics } from "./memory-diagnostics.js";
import { createOAuthCallbackRelayWiring, createOAuthProvidersWiring } from "./oauth-providers.js";
import { createSyncReconnectAction } from "./operator-actions.js";
import { timePhase, timeStep } from "./phase-timing.js";
import { resolvePeerPsks } from "./psk.js";
import { initRelay } from "./relay.js";
import { createDaemonRolloverNoticeWatcher } from "./rollover-notice.js";
import {
	antigravityDataDiskPath,
	applySandboxNetworkPolicy,
	initSandbox,
	resolveHostSandboxNetworkPolicy,
	resolveSandboxDistro,
	sandboxDataDiskDir,
	subscribeClusterNetworkPolicy,
	subscribeRedactedFileRemoval,
	terminalDataDiskPath,
} from "./sandbox.js";
import { initScheduler, resolveStartupHold } from "./scheduler.js";
import { initServer } from "./server.js";
import { publishHostSupervisor, supervisorAdvertisementFrom } from "./supervisor-advertisement.js";
import { initSync } from "./sync.js";
import { publishSyncCryptoStatus } from "./sync-crypto-status.js";
import { createWsTransportHolderStubs, wireWsTransportHolder } from "./wire-ws-transport-holder.js";

/** Retry cadence for cluster MCP servers skipped on an unreadable credential (#492). */
const MCP_CREDENTIAL_RETRY_MS = 30_000;

/**
 * Explicit network binding options for an in-process boot. Each defaults to the
 * production environment-variable behavior (`PORT`/`WEB_PORT`/`BIND_HOST`/
 * `WEB_BIND_HOST`) so `runStart` is byte-for-byte unchanged, while a test can
 * pass `syncPort: 0` / `webPort: 0` to request OS-assigned ephemeral ports and
 * read the real bound ports back from `NodeHandle`.
 */
export interface StartNodeOptions {
	/** Sync-server port. Defaults to `process.env.PORT` or 3000. Pass 0 for ephemeral. */
	syncPort?: number;
	/** Web-server port. Defaults to `process.env.WEB_PORT` or 3001. Pass 0 for ephemeral. */
	webPort?: number;
	/** Sync-server bind host. Defaults to `process.env.BIND_HOST` or "localhost". */
	syncHost?: string;
	/** Web-server bind host. Defaults to `process.env.WEB_BIND_HOST` or "localhost". */
	webHost?: string;
	/**
	 * When true, register `process.on` SIGINT/SIGTERM/exit signal + PID-lockfile
	 * handlers (the production `runStart` path). Default false: `startNode`
	 * returns a live `NodeHandle` with no process-level listeners, so a test can
	 * boot and `stop()` repeatedly in one process.
	 */
	installSignalHandlers?: boolean;
	/** BMS MCP executor factory override for in-process boot tests. */
	createBmsMcpExecutor?: BmsMcpHostOptions["createExecutor"];
	/** Enable only when the owning executable dispatches the recovery worker. */
	enableRecoveryVerifier?: boolean;
}

/**
 * A running Bound node. `startNode` resolves this once every subsystem is wired
 * and both servers are listening; `stop()` tears the whole node down (servers,
 * scheduler, heartbeat, pruning, relay processor, sync/ws transport, MCP
 * clients, span tracker, telemetry, DB handle, PID lockfile) in reverse boot
 * order so the host process can exit cleanly with no dangling timers, sockets,
 * or listeners. Idempotent: a second or concurrent `stop()` is a no-op.
 */
export interface NodeHandle {
	appContext: AppContext;
	/** Real listening port of the web server (OS-assigned when `webPort: 0`), or null if no web server booted. */
	webPort: number | null;
	/** Real listening port of the sync server (OS-assigned when `syncPort: 0`), or null if no sync server booted. */
	syncPort: number | null;
	/** Base URL for the web server (`http://<webHost>:<webPort>`), or null if no web server booted. */
	webUrl: string | null;
	stop(): Promise<void>;
	/**
	 * Graceful-restart drain (#530): stop claiming new work (scheduler ticks and
	 * event claims, new ThreadExecutor runs, peer-addressed relay requests),
	 * then wait until in-flight turns, tasks, and served relay inference settle,
	 * bounded by `service.drain_timeout_ms` (or `timeoutMs`). Queued work stays
	 * durable for the next process. Call `stop()` afterwards; draining is
	 * one-way.
	 */
	drain(options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<DrainOutcome>;
	/**
	 * Test-only seams. Undefined in production shape consumers never read it;
	 * `startNode` populates it so in-process boot tests can drive the live MCP
	 * client map (teardown disconnect loop) and the late-bound MCP OAuth
	 * resolve-reconnect wrapper without reaching into module internals.
	 */
	__test?: {
		mcpClients: Map<string, { disconnect(): Promise<void> }>;
		reloadMcpForReconnect(serverName: string): Promise<void>;
		/** The sandbox's unkernel executor, or null when the sandbox failed to start. */
		executor: { dispose(): Promise<void> } | null;
		/** The node's ThreadExecutor, so drain tests can hold a turn in flight. */
		threadExecutor: ThreadExecutor;
	};
}

/**
 * Boot every Bound subsystem in dependency order and return a live
 * {@link NodeHandle}. This is the whole body of what `bound start` does MINUS
 * the process-lifetime signal plumbing: no `process.exit`, no `process.on`
 * signal/exit registration (unless `installSignalHandlers` is set), and nothing
 * that would stop a second node booting in the same process. `runStart` is a
 * thin wrapper that boots with signal handlers and blocks until a shutdown
 * signal fires.
 */
export async function startNode(
	args: StartArgs,
	options: StartNodeOptions = {},
): Promise<NodeHandle> {
	// Every phase registers its teardown on this stack as it comes up, so a throw
	// in a later phase unwinds exactly the phases that already initialized, in
	// reverse order. On success the stack moves into the handle and `stop()` runs
	// the same unwind. Disposers registered later run first: the DB close and PID
	// removal are registered right after bootstrap, so they run last.
	const stack = new AsyncDisposableStack();
	try {
		const handle = await bootNode(args, options, stack);
		const owned = stack.move();
		return { ...handle, stop: () => owned.disposeAsync() };
	} catch (startupError) {
		try {
			await stack.disposeAsync();
		} catch (teardownError) {
			console.error("[start] Teardown after failed startup also failed", teardownError);
		}
		throw startupError;
	}
}

async function bootNode(
	args: StartArgs,
	options: StartNodeOptions,
	stack: AsyncDisposableStack,
): Promise<Omit<NodeHandle, "stop">> {
	const installSignalHandlers = options.installSignalHandlers ?? false;

	// Phase 0: Telemetry (must be first so all subsequent operations are traced)
	initTelemetry("bound");
	const stopDelay =
		installSignalHandlers && isTelemetryEnabled()
			? monitorDaemonEventLoopDelay(meter())
			: undefined;

	// Phase 1: Bootstrap (config, DB, keypair, users, host, crash recovery)
	const dataDirCheck = new AbortController();
	let bootstrap: Awaited<ReturnType<typeof initBootstrap>>;
	try {
		bootstrap = await timePhase(createLogger("@bound/cli", "start"), "bootstrap", () =>
			initBootstrap(args, { installSignalHandlers, signal: dataDirCheck.signal }),
		);
	} catch (error) {
		dataDirCheck.abort();
		stopDelay?.();
		await shutdownTelemetry();
		throw error;
	}
	const { appContext, keypair, configDir, removePidFile } = bootstrap;

	// Remove the PID lockfile last. Under runStart the process.on("exit") handler
	// also calls this (idempotent by PID guard); under startNode this is the only
	// caller.
	stack.defer(removePidFile);
	// The default close() is graceful: it marks the Database closed but defers
	// releasing the underlying sqlite connection until every prepared statement is
	// finalized, and bun:sqlite caches the statements the repositories compile via
	// db.query(sql) on the Database itself. Those cached Statement objects are only
	// finalized when GC collects them, so after a bare close() the data dir still
	// has bound.db, -wal and -shm (plus the mmap_size=256MiB mappings) held open —
	// confirmed on macOS via `lsof -p`. On Windows those are mandatory file locks,
	// so a retry-less recursive rm of the data dir fails EBUSY, which under the
	// serial Windows CI lane cascades into later start tests. Forcing a synchronous
	// GC right after close collects the cached statements so every fd + mapping is
	// released now. close(true) is not enough on its own: it still leans on GC.
	stack.defer(() => {
		appContext.db.close(false);
		Bun.gc(true);
	});
	// Telemetry flushes after every span producer below has stopped, and before
	// the DB closes.
	stack.defer(() => shutdownTelemetry());
	if (stopDelay) stack.defer(stopDelay);
	// Runs before telemetry and the DB close: a slow data-dir check stops and stays silent.
	stack.defer(() => dataDirCheck.abort());

	// Now that bootstrap has derived the site ID from the host keypair, stamp it
	// onto every subsequently-traced span (issue #152). initTelemetry ran at Phase 0
	// before the site ID existed, so its span processor started empty.
	setTelemetrySiteId(appContext.siteId);

	// Opt-in memory sampling and heap snapshots (#662); off unless env enables it.
	const memoryDiagnosticsConfig = resolveMemoryDiagnosticsConfig(process.env);
	if (memoryDiagnosticsConfig) {
		const memoryDiagnostics = startMemoryDiagnostics(
			memoryDiagnosticsConfig,
			createLogger("@bound/cli", "memory"),
		);
		stack.defer(() => memoryDiagnostics.stop());
	}

	// Phase 1b: Vault key ring (#493, R-CS8/R-CS9/R-CS31) — before any sync or web
	// listener opens. Throws (startup fails closed) on a corrupted vault.key, or
	// on a missing one while live credentials exist on a hub/standalone host.
	const dataDir = resolveDataDir(configDir);
	const vaultKeyRing = openVaultKeyRing(appContext, dataDir);

	// Phase 2: MCP connections and command generation. The effective MCP config
	// merges local `mcp.json` with cluster-registered remote servers (#492); a
	// cluster server whose credentials need the credential store is skipped until
	// the service exists (Phase 5) and the reload queue picks it up. MCP OAuth
	// wiring (slice 3.5) is always on and reads the live effective config, so a
	// cluster-registered oauth server gets its provider (R-MO2) at connect time.
	let credentialServiceRef: CredentialService | null = null;
	const mcpLogOnce = new Set<string>();
	const mcpSkippedForCredentials = new Set<string>();
	const computeEffectiveMcpConfig = (): McpConfig => {
		mcpSkippedForCredentials.clear();
		return resolveEffectiveMcpConfig(appContext, credentialServiceRef, {
			logOnce: mcpLogOnce,
			skipped: mcpSkippedForCredentials,
		});
	};
	let currentMcpConfig: McpConfig = computeEffectiveMcpConfig();
	let lastLocalMcpNames = localMcpServerNames(appContext);
	let reloadMcpForReconnect: ((serverName: string) => Promise<void>) | null = null;
	// Late-bound in Phase 7: reconciles external MCP Events servers (#517)
	// after every reload or reconnect swaps the client map.
	let syncMcpEventServers: (() => Promise<void>) | null = null;
	const mcpOAuth = createMcpOAuthWiring(
		appContext,
		configDir,
		(serverName) => reloadMcpForReconnect?.(serverName),
		undefined,
		undefined,
		() => currentMcpConfig,
		// Read lazily: the credential service is constructed in Phase 5.
		() => credentialServiceRef,
	);
	// Server-initiated `elicitation/create` (#525): queued for an attached web
	// client, declined when none can answer. The web server installs its probe.
	const mcpElicitations = new McpElicitationBroker({
		eventBus: appContext.eventBus,
		logger: appContext.logger,
	});
	const provideMcpAuth = (server: MCPServerConfig): MCPServerConfig => ({
		...server,
		authProvider: mcpOAuth.providerFor(server) ?? undefined,
		elicitationHandler: mcpElicitations.handle,
	});
	const { mcpClientsMap, mcpCommands, mcpServerNames, confirmGates } = await timePhase(
		appContext.logger,
		"mcp",
		() => initMcp(appContext, provideMcpAuth, currentMcpConfig),
	);
	// Drop any server that failed to connect at boot from `currentMcpConfig` so
	// subsequent reloads retry it instead of treating it as already applied.
	currentMcpConfig = {
		servers: currentMcpConfig.servers.filter((s) => mcpClientsMap.has(s.name)),
	};
	// #508: stdio MCP App bridge. Reads the live config + client map per request,
	// so SIGHUP reloads and reconnects are honored. Shared by the local web proxy
	// (LEG A) and the owner side of the mcp_app_proxy relay (LEG B).
	const serveStdioMcpApp = createStdioMcpAppProxy({
		getServerConfig: (name) => currentMcpConfig.servers.find((s) => s.name === name),
		getClient: (name) => mcpClientsMap.get(name),
		getDisabledTools: (name) => {
			try {
				return getMcpDisabledTools(appContext.db, name);
			} catch {
				return new Set();
			}
		},
	});
	// Reads the live map at teardown, so clients added by a SIGHUP reload or a
	// resolved OAuth grant are disconnected too.
	stack.defer(async () => {
		for (const [, client] of mcpClientsMap) {
			try {
				await client.disconnect();
			} catch {
				// Ignore disconnect errors during shutdown
			}
		}
	});
	// A resolved grant re-runs connect for the one server so the next call rides an
	// authenticated session, then refreshes the capability surface in place so the
	// web UI Connections view, the sandbox MCP commands, and hosts.mcp_capabilities
	// pick up the server's tools without a daemon restart (R-MO13b + §7). Defined
	// after Phase 3 so `sandbox` + `commandContext` are in scope; the callback is
	// late-bound through the mutable `let` and only fires at resolution time (the
	// relay-processor wires the handoff consumer in Phase 5, after this is set).

	// Phase 3: Sandbox, command registry, VFS hydration
	// #615: the Responses-only internal listener the bms_bash guest reaches as
	// http://bound. Set once the listener starts (after Phase 7); each VM boot
	// reads it, so only bms_bash VMs (never BMS MCP server VMs) get the route.
	let boundInternalRoute: {
		host: string;
		port: number;
		target: { host: string; port: number };
	} | null = null;
	const { sandbox, clusterFsObj, commandContext, guestLayer } = await timePhase(
		appContext.logger,
		"sandbox",
		() =>
			initSandbox(
				appContext,
				mcpClientsMap,
				mcpCommands,
				mcpServerNames,
				() => (boundInternalRoute ? [boundInternalRoute] : []),
				sandboxDataDiskDir(dataDir),
			),
	);
	// A warm unkernel VM runs on a worker thread that pins process exit; stop it
	// (flushing its last guest writes to the ClusterFs) before the DB closes.
	stack.defer(async () => {
		await sandbox?.executor?.dispose();
	});
	// #467: BMS-jailed MCP servers run in dedicated unkernel VMs over this
	// host's ClusterFs. Bound after Phase 3; the post-startup reload connects
	// any `bms` server Phase 2 could not spawn yet. #614: an `allow` server's VM
	// gets this host's effective merged network policy, like bms_bash.
	let bmsMcpHost: BmsMcpHost | null = null;
	if (clusterFsObj) {
		const host = createBmsMcpHost({
			clusterFs: clusterFsObj.fs,
			logger: appContext.logger,
			networkPolicy: () => resolveHostSandboxNetworkPolicy(appContext),
			distro: resolveSandboxDistro(appContext.optionalConfig.sandbox),
			// #817: each server VM's installed runtimes persist on a host-local disk.
			dataDiskDir: sandboxDataDiskDir(dataDir),
			...(options.createBmsMcpExecutor && { createExecutor: options.createBmsMcpExecutor }),
		});
		bmsMcpHost = host;
		setBmsMcpHost(host);
		// #167: the built-in document viewer reads from this host's VFS, and
		// inside an agent loop only what that loop's caller may read (#865).
		setBuiltinDocumentSource(
			createCallerDocumentSource(
				clusterFsObj.fs,
				appContext.db,
				hostOperatorUserId(appContext.config),
			),
		);
		stack.defer(async () => {
			setBuiltinDocumentSource(null);
			setBmsMcpHost(null);
			bmsMcpHost = null;
			await host.dispose();
		});
	}
	const mcpCommandContext = commandContext ?? {
		db: appContext.db,
		siteId: appContext.siteId,
		eventBus: appContext.eventBus,
		logger: appContext.logger,
		mcpClients: mcpClientsMap,
	};
	const mcpShutdown = new AbortController();
	const mcpSignal = mcpShutdown.signal;
	let mcpClosing = false;
	const reconnects = new Set<Promise<void>>();
	const reconnectMcp = async (serverName: string): Promise<void> => {
		await reconnectResolvedMcpServer({
			signal: mcpSignal,
			appContext,
			mcpClientsMap,
			mcpServerNames,
			confirmGates,
			sandbox,
			commandContext: mcpCommandContext,
			serverName,
			// A server whose startup connect failed outright has no parked client;
			// rebuild it from live config so the resolution still lands (#299).
			serverConfigFor: (name) =>
				(currentMcpConfig.servers as unknown as MCPServerConfig[]).find((s) => s.name === name) ??
				null,
			provideAuth: provideMcpAuth,
		});
		if (!mcpSignal.aborted) await syncMcpEventServers?.();
	};
	reloadMcpForReconnect = async (serverName: string): Promise<void> => {
		if (mcpClosing) return;
		const reconnect = reconnectMcp(serverName);
		reconnects.add(reconnect);
		try {
			await reconnect;
		} finally {
			reconnects.delete(reconnect);
		}
	};

	// #492: live reload of the effective MCP config. Every trigger (SIGHUP local
	// `mcp.json` change, a cluster_config / credentials changelog write, the
	// credential service becoming available) recomputes the merge and applies
	// the diff through one serialized queue, so overlapping triggers never race
	// two reloads over the shared client map.
	let mcpRefreshPending = false;
	const applyEffectiveMcpConfig = async (): Promise<void> => {
		// #557/#585: publish this host's mcp.json inventory and prune toggle rows
		// no source declares. #609: retire this host's challenges for servers it
		// no longer declares.
		reconcileMcpServerToggles(appContext, lastLocalMcpNames);
		retireOrphanedLocalMcpAuthChallenges(appContext);
		lastLocalMcpNames = localMcpServerNames(appContext);
		const next = computeEffectiveMcpConfig();
		if (mcpRefreshPending || JSON.stringify(next) !== JSON.stringify(currentMcpConfig)) {
			await applyMcpConfigDiff(next);
		} else {
			// Failed servers are dropped from `currentMcpConfig`, so an empty diff
			// means none are outstanding: stop retrying.
			mcpConnectRetry.recordOutcome([]);
		}
		// A cluster OAuth grant authorized on another host replicates as a
		// `credentials` write that leaves the merged config unchanged, so the diff
		// above is a no-op; reconnect any parked cluster OAuth client whose shared
		// `mcp:<name>:oauth` bundle is now live so it advertises its tools.
		mcpSignal.throwIfAborted();
		for (const name of findParkedClusterOAuthServers(appContext, currentMcpConfig, mcpClientsMap)) {
			if (mcpClosing) break;
			await reloadMcpForReconnect?.(name);
		}
	};
	const applyMcpConfigDiff = async (next: McpConfig): Promise<void> => {
		const refresh = mcpRefreshPending;
		const reloadResult = await reloadMcpServers({
			signal: mcpSignal,
			refresh,
			onConnectionsApplied: (failed) => {
				// Connection changes are already live. If publication fails, retry
				// it without disconnecting servers whose connection succeeded.
				const failedNames = new Set(failed);
				currentMcpConfig = { servers: next.servers.filter((s) => !failedNames.has(s.name)) };
				mcpRefreshPending = true;
				recordConnectOutcome(failed);
			},
			appContext,
			mcpClientsMap,
			mcpServerNames,
			confirmGates,
			sandbox,
			commandContext: mcpCommandContext,
			oldConfig: currentMcpConfig,
			newConfig: next,
			// R-MO2/R-MO13: the SAME oauth provider wiring the startup path uses
			// (shared store + raise debouncer, R-MO22).
			provideAuth: provideMcpAuth,
		});
		mcpSignal.throwIfAborted();
		// No connection diff (e.g. a change to ordering only).
		if (!mcpRefreshPending) {
			currentMcpConfig = next;
			recordConnectOutcome(reloadResult.failed);
		}
		await syncMcpEventServers?.();
		mcpRefreshPending = false;
	};
	const recordConnectOutcome = (failed: readonly string[]) => mcpConnectRetry.recordOutcome(failed);
	const mcpReloadQueue = createSerializedReloadQueue(applyEffectiveMcpConfig, (error) => {
		appContext.logger.error("[mcp-reload] effective MCP config reload failed", {
			error: error instanceof Error ? error.message : String(error),
		});
	});
	let stoppingMcpReloads: Promise<void> | undefined;
	const stopMcpReloads = () => {
		mcpClosing = true;
		mcpReloadQueue.close();
		stoppingMcpReloads ??= waitForReloadShutdown(
			Promise.allSettled([mcpReloadQueue.idle(), ...reconnects]),
			() => appContext.logger.warn("Timed out draining MCP reloads on shutdown"),
		).finally(() => mcpShutdown.abort());
		return stoppingMcpReloads;
	};
	stack.defer(stopMcpReloads);
	const mcpConnectRetry = createMcpConnectRetry({
		request: () => {
			void mcpReloadQueue.request();
		},
		logger: appContext.logger,
	});
	stack.defer(() => mcpConnectRetry.stop());

	// Phase 4: Model router and inference setup
	// Relay and sync come up after inference; the summary catch-up waits for
	// them before using a default served by another host (#1073).
	let summaryRelayUp = false;
	// #1085: set once the Antigravity runtime runs (below); `antigravity` backends read it per call.
	let antigravity: AntigravityRuntime | null = null;
	const { modelRouter, modelsDevRefresh, modelsDevCache, refreshModelsDev } = await timePhase(
		appContext.logger,
		"inference",
		() =>
			initInference(appContext, commandContext, {
				configDir,
				fs: clusterFsObj?.fs,
				registerCleanup: (stop) => stack.defer(stop),
				summaryRelayReady: () => summaryRelayUp,
				createAntigravityBackend: createAntigravityBackendFactory(() => antigravity),
			}),
	);
	// Cancel catalog backoff before stopping the cache: its result hook may
	// be awaiting that pass. Drain both before closing SQLite.
	stack.defer(async () => {
		const catalogStopped = modelRouter && stopExpandedBackendPasses(modelRouter);
		await modelsDevCache?.stop();
		await modelsDevRefresh;
		await catalogStopped;
	});

	// Phase 5: Relay processor, KeyManager
	const { relayProcessor, relayProcessorHandle, keyManager, hubSiteId, keyring } = await timePhase(
		appContext.logger,
		"relay",
		() => initRelay(appContext, keypair, mcpClientsMap, modelRouter, clusterFsObj, confirmGates),
	);
	stack.defer(() => relayProcessorHandle?.stop());
	// #817: answer peers' guest_layer_read from this host's layer object store.
	if (guestLayer) {
		relayProcessor.setGuestLayerStore(guestLayer.store);
		stack.defer(() => {
			guestLayer.stop();
			relayProcessor.setGuestLayerStore(null);
		});
	}

	// #403: optional pre-shared keys join the handshake key schedule. A PSK the
	// operator configured that fails to load is fatal rather than silently dropped.
	const loadPsks = (psk: typeof appContext.optionalConfig.psk) =>
		resolvePeerPsks(psk, dataDir, hubSiteId);
	// #427/#430: record the booted suite and PSK-protected peers (membership only,
	// never key material) in local host_meta for boundctl sync-status, and advertise
	// it on the synced hosts row so every node's clusterinfo and Network page see it.
	const recordSyncCryptoStatus = () =>
		publishSyncCryptoStatus(
			appContext.db,
			appContext.siteId,
			keyManager ? { suite: keyManager.suite.id, pskPeers: keyManager.getPskPeerIds() } : null,
		);
	if (keyManager) {
		const psks = loadPsks(appContext.optionalConfig.psk);
		keyManager.setPsks(psks);
		if (psks.size > 0 && !keyManager.suite.kem) {
			appContext.logger.warn(
				"[sync] pre-shared keys are configured but sync.crypto_suite has no handshake; they take effect only under mlkem1024-mldsa87",
			);
		} else if (psks.size > 0) {
			appContext.logger.info("[sync] pre-shared keys loaded", { peers: psks.size });
		}
	}
	recordSyncCryptoStatus();

	// MCP OAuth (slice 3.5): wire the owner-exchange handoff consumer so incoming
	// mcp_auth_handoff durable_work rows are consumed (R-MO19/R-MO20) — both
	// self-owned (LOCAL_WORK_TARGET) and peer-transferred. Without this the
	// relay-processor logs "no MCP OAuth owner-exchange consumer wired" and cannot
	// exchange the code for a token.
	if (mcpOAuth) {
		relayProcessor.setMcpAuthHandoffConsumer(mcpOAuth.consumeHandoffPayload);
	}
	// LEG B (R-MO27b): the owning host consumes a relayed browser MCP-App proxy
	// request and returns the response over the response:<requestId> awaiter. A
	// stdio server (#508) is answered from its connected client; an http server
	// resolves URL + token from this host's own config/store and fetches upstream.
	relayProcessor.setMcpAppProxyConsumer(async (payload) => {
		const stdio = await serveStdioMcpApp(payload.server_name, {
			method: payload.method,
			body: Buffer.from(payload.body_base64, "base64"),
		});
		if (stdio) {
			return {
				status: stdio.status,
				headers: stdio.headers,
				body_base64: Buffer.from(stdio.body).toString("base64"),
			};
		}
		return mcpOAuth
			? mcpOAuth.handleMcpAppProxy(payload)
			: { status: 502, headers: {}, body_base64: "" };
	});

	// #329: spoke-relayed ChatGPT OAuth callback capture. This host can catch a
	// localhost:1455 redirect for a peer's web-UI login (oauth_callback_listen)
	// and consume callbacks a peer caught for its own logins (oauth_callback_deliver).
	const oauthCallback = createOAuthCallbackRelayWiring({
		db: appContext.db,
		siteId: appContext.siteId,
		optionalConfig: appContext.optionalConfig,
	});
	relayProcessor.setOAuthCallbackConsumer(oauthCallback.consumer);
	// #448: run peers' relayed model provider OAuth logins against this host's
	// declared backends (the web route registers the handler when it mounts).
	relayProcessor.setOAuthProviderRequestConsumer(oauthCallback.providerConsumer);
	stack.defer(() => oauthCallback.stop());

	// #1085: the Antigravity runtime. Its guest boots at the first command that
	// needs it, so a host with no `antigravity` backend and no sign-in boots no VM.
	// Stops before the relay processor and the DB close.
	// Assigned in Phase 6; declared here so the runtime's late read never meets the TDZ.
	let agentLoopFactory: AgentLoopFactory | null = null;
	if (clusterFsObj) {
		const runtime = createAntigravityRuntime({
			appContext,
			getModelBackends: () => appContext.config.modelBackends,
			vaultKeyRing,
			relayProcessor,
			guestOptions: {
				clusterFs: clusterFsObj.fs,
				distro: resolveSandboxDistro(appContext.optionalConfig.sandbox),
				bmsBashNetwork: () => resolveHostSandboxNetworkPolicy(appContext),
				dataDiskPath: antigravityDataDiskPath(dataDir),
			},
			modelRouter,
			// The loop factory is built below; a turn reads it when its bridge opens.
			createBridgeDispatcher: () => agentLoopFactory?.createBridgeDispatcher ?? null,
		});
		stack.defer(async () => {
			// A one-off call during shutdown fails as unavailable, not on a disposed guest.
			antigravity = null;
			await runtime.stop();
		});
		await runtime.start();
		antigravity = runtime;
	}

	// #493: replicated credential store. The WsTransport is created in Phase 8,
	// so the service reads it late-bound; until then a spoke stays fail-closed.
	let credentialTransport: CredentialTransport | undefined;
	const credentialService = createCredentialService(
		appContext,
		vaultKeyRing,
		() => credentialTransport,
		hubSiteId,
	);
	relayProcessor.setCredentialRefreshConsumer(credentialService);
	relayProcessor.setCredentialMutateConsumer(credentialService);
	credentialService.startProactiveRefreshSweep();
	stack.defer(() => credentialService.stopProactiveRefreshSweep());

	// R-CS25: seal plaintext webhooks.secret rows (pre-R-CS25 rows, and rows
	// boundctl wrote without the vault key) now, then on a timer so a spoke
	// that receives its key over VAULT_KEY_SYNC migrates without a restart.
	const webhookSecretSweep = startWebhookSecretMigrationSweep(appContext, vaultKeyRing);
	stack.defer(() => webhookSecretSweep.stop());

	// #492: cluster MCP servers whose credentials were unreadable at boot connect
	// now that the service exists; later cluster_config / credentials writes
	// (local or replicated) re-run the merge. A vault key that arrives over
	// VAULT_KEY_SYNC writes no changelog row, so skipped servers retry on a timer.
	credentialServiceRef = credentialService;
	void mcpReloadQueue.request();
	const unsubscribeMcpConfigSources = subscribeMcpConfigSources(appContext.eventBus, () => {
		void mcpReloadQueue.request();
	});
	const mcpCredentialRetry = setInterval(() => {
		if (mcpSkippedForCredentials.size > 0) void mcpReloadQueue.request();
	}, MCP_CREDENTIAL_RETRY_MS);
	mcpCredentialRetry.unref?.();
	stack.defer(() => {
		clearInterval(mcpCredentialRetry);
		unsubscribeMcpConfigSources();
	});

	// Initialize wsClient reference for SIGHUP callback
	let wsClient: Awaited<ReturnType<typeof initSync>>["wsClient"] = null;
	// #377 operator reconnect. Late-bound: the web server starts before Phase 8
	// creates wsClient, so the action reads the live reference per call.
	const forceSyncReconnect = createSyncReconnectAction({
		role: () => resolveTopologyRole(appContext.optionalConfig),
		client: () => wsClient,
	});

	// Phase 6: Agent loop factory
	if (!modelRouter) {
		appContext.logger.warn("[agent] No model router — agent loops will not be available");
	}
	// #532: the daemon restarts itself or rolls onto a local build on request,
	// outside any boundless sandbox. Every action refuses unless `bound
	// supervise` runs this process.
	// #577: a rollover records its calling thread; this watcher wakes it once
	// with the upgrade's outcome, here after a restart or in-process when the
	// upgrade fails before restarting anything.
	const rolloverNotice = createDaemonRolloverNoticeWatcher({
		db: appContext.db,
		eventBus: appContext.eventBus,
		siteId: appContext.siteId,
		topologyRole: resolveTopologyRole(appContext.optionalConfig),
		runningAuxThreadIds: listRunningAuxLoopThreadIds,
		dataDir: resolveDataDir(args.configDir || "config"),
		commit: () => getBuildInfo().commitHash,
		log: (level, message, meta) => appContext.logger[level](message, meta),
	});
	stack.defer(() => rolloverNotice.stop());
	const daemonControl = createDaemonControl({
		configDir: args.configDir || "config",
		execPath: process.execPath,
		main: Bun.main,
		env: process.env,
		platform: process.platform,
		arch: process.arch,
		pid: process.pid,
		onRolloverLaunched: () => rolloverNotice.start(),
		log: (level, message, meta) => appContext.logger[level](message, meta),
	});
	// #754: advertise this daemon's supervisor (pid, start, commit, capabilities)
	// on the synced hosts row so every host's rollout view shows peers' stale flags.
	try {
		publishHostSupervisor(
			appContext.db,
			appContext.siteId,
			supervisorAdvertisementFrom(daemonControl.status()),
		);
	} catch (error) {
		appContext.logger.warn("[daemon] Failed to advertise the supervisor", {
			error: error instanceof Error ? error.message : String(error),
		});
	}
	const webSearchResolveVaultKey = vaultKeyRing
		? (keyId: string) => vaultKeyRing.getKey(keyId)
		: null;
	// #169: one process-wide web search service, shared by the agent tools and
	// `/api/web-search` so the operator sees the same provider cooldowns.
	const webSearch = new WebSearchService({
		db: appContext.db,
		resolveVaultKey: webSearchResolveVaultKey,
	});
	const topologyRole = resolveTopologyRole(appContext.optionalConfig);
	// #1085 R-ET178, R-ET179: the route host's eviction rule and the scheduler's probe.
	const externalWakeEvictionProbe = wireExternalWakeEviction(
		appContext,
		relayProcessor,
		topologyRole,
	);
	const effectiveHubSiteId = topologyRole === "hub" ? appContext.siteId : (hubSiteId ?? null);
	agentLoopFactory = modelRouter
		? createAgentLoopFactory(
				appContext,
				modelRouter,
				sandbox,
				clusterFsObj,
				mcpClientsMap,
				daemonControl,
				{ resolveVaultKey: webSearchResolveVaultKey, webSearch },
				effectiveHubSiteId,
			)
		: null;
	if (agentLoopFactory) {
		// #384: background tool executions die with this process. Resolve the
		// placeholders a previous run left behind, cancel a thread's executions
		// when the operator cancels it, and abort the rest on shutdown.
		const backgroundTools = agentLoopFactory.backgroundTools;
		const reaped = backgroundTools.reapOrphans();
		if (reaped > 0) {
			appContext.logger.warn("[agent] Reaped orphaned background tool executions", { reaped });
		}
		backgroundTools.attachThreadCancellation();
		stack.defer(() => backgroundTools.shutdown());
	}

	/**
	 * Rebuild the router from `newConfig` (SIGHUP, and web-UI OAuth login of a
	 * backend that had no tokens at boot, #329).
	 */
	async function applyModelBackends(
		newConfig: AppContext["config"]["modelBackends"],
	): Promise<void> {
		if (!modelRouter) return;
		// loadModelBackendsConfig() has already evaluated, schema-validated,
		// sample-validated, and atomically published the candidate pricing
		// callbacks. Schema rows no longer contain those functions, so compiling
		// oldConfig here would clear the live registry rather than restore it.
		const priorShared = appContext.config.modelBackends;
		// reload() swaps atomically: a namespace's previously-registered expanded
		// backends stay resolvable until its replacement lineup registers (#511).
		modelRouter.reload(toRouterConfig(newConfig, configDir));
		// Keep the shared pricing/context rows for those carried-over backends so
		// turns they serve during the swap still price correctly. The registrar
		// replaces (or drops) them when the new lineup lands.
		const carried = new Set(modelRouter.listCarriedDynamicBackendIds());
		if (carried.size > 0 && priorShared !== newConfig) {
			const present = new Set(newConfig.backends.map((b) => b.id));
			newConfig.backends.push(
				...priorShared.backends.filter((b) => carried.has(b.id) && !present.has(b.id)),
			);
		}
		appContext.config.modelBackends = newConfig;
		// Re-resolve the catalog and re-apply resolved metadata to the local
		// routing path: `reload()` rebuilt the router from static config, dropping
		// the applied max_context / max_output_tokens, so a plain advertise would
		// ship the sentinel-0 windows again. `resolveGateApplyAdvertise` runs the
		// R-MC4 gate, applies resolved metadata (requirement 1), and advertises.
		const aliases = new Map<string, string | null>(
			listModelAliases(appContext.db).map((a) => [a.provider_key, a.logical_model]),
		);
		await resolveGateApplyAdvertise(
			appContext,
			modelRouter,
			newConfig,
			modelsDevCache ?? null,
			aliases,
		);
		wireBackendReadiness(appContext, modelRouter, { modelsDevCache: modelsDevCache ?? null });
		appContext.logger.info("[sighup] Model router reloaded", {
			backends: modelRouter.listBackends().map((b) => b.id),
			default: modelRouter.getDefaultId(),
		});
	}

	// Phase 7: Web server, message handler, platform connectors
	const serverResult =
		agentLoopFactory && modelRouter
			? await timePhase(appContext.logger, "server", () =>
					initServer({
						appContext,
						modelRouter,
						agentLoopFactory,
						keyManager,
						keyring,
						hubSiteId,
						clusterFsObj,
						relayProcessor,
						oauthMcpBridge: mcpOAuth.bridge,
						mcpElicitations,
						getMcpConfig: () => currentMcpConfig,
						serveStdioMcpApp,
						mcpClients: mcpClientsMap,
						sandboxExecutor: sandbox?.executor ?? null,
						terminalDataDiskPath: terminalDataDiskPath(dataDir),
						forceSyncReconnect,
						credentialService,
						vaultKeyRing,
						webSearch,
						daemonControl,
						...(refreshModelsDev && { refreshModelsDev }),
						oauthProviders: createOAuthProvidersWiring({
							getModelBackends: () => appContext.config.modelBackends,
							modelRouter,
							configDir,
							reloadModelBackends: () => applyModelBackends(appContext.config.modelBackends),
							callbackRelay: oauthCallback.relay,
							providerRelay: oauthCallback.providerRelay,
							localHost: { siteId: appContext.siteId, hostName: appContext.hostName },
							...(antigravity && { antigravity: antigravity.oauthDeps }),
						}),
						ports: {
							syncPort: options.syncPort,
							webPort: options.webPort,
							syncHost: options.syncHost,
							webHost: options.webHost,
						},
					}),
				)
			: {
					webServer: null,
					syncServer: null,
					statusForwardCache: new Map(),
					threadExecutor: new ThreadExecutor(appContext.db, appContext.logger),
					platformMcpRegistry: null,
					handleMessageTracker: new HandleMessageTracker({ watchdogIntervalMs: 0 }),
					stopLeaderElections: () => {},
					reconcileLeaderCandidacy: () => Promise.resolve(),
					applyPlatformsConfig: () => ({ restartRequired: [] }),
					stopScanIntervals: () => {},
					syncMcpEventServers: () => Promise.resolve(),
					// Single-host fallback (no model router / no sync): the holder is never
					// wired — initSync returns wsTransport: undefined by design — so these
					// stubs are live forever. Benign mode keeps the pre-#253 semantics
					// (log-once-at-debug, neutral return) so reachable single-host paths
					// like POST /consistency stay working instead of 500ing on a throw.
					wsTransportHolder: createWsTransportHolderStubs(appContext.logger, { unwired: "benign" }),
				};
	syncMcpEventServers = serverResult.syncMcpEventServers;
	// #615: the loopback-only Responses listener behind http://bound. It serves
	// only /v1/responses and /v1/models, never the web API, and only bms_bash
	// VMs get the Wisp route to it.
	if (modelRouter && sandbox) {
		const router = modelRouter;
		const internal = startInternalResponsesServer(appContext.db, appContext.eventBus, {
			modelRouter: router,
			siteId: appContext.siteId,
			logger: appContext.logger,
			topologyRole: resolveTopologyRole(appContext.optionalConfig),
			backends: () =>
				appContext.config.modelBackends.backends.map((b) => ({
					id: b.id,
					price_per_m_input: b.price_per_m_input,
					price_per_m_output: b.price_per_m_output,
					price_per_m_cache_read: b.price_per_m_cache_read,
					price_per_m_cache_write: b.price_per_m_cache_write,
					price_per_m_cache_write_1h: b.price_per_m_cache_write_1h,
				})),
		});
		boundInternalRoute = {
			host: BOUND_INTERNAL_HOST,
			port: BOUND_INTERNAL_PORT,
			target: { host: internal.host, port: internal.port },
		};
		appContext.logger.info("[sandbox] http://bound Responses listener ready", {
			port: internal.port,
		});
		stack.defer(() => {
			boundInternalRoute = null;
			internal.stop();
		});
	}
	// Span tracker first registered so it unwinds after the servers stop taking
	// requests; it must end open spans before the telemetry flush.
	stack.defer(() => {
		serverResult.handleMessageTracker?.stopWatchdog();
		serverResult.handleMessageTracker?.endAllOpenSpans("shutdown");
	});
	stack.defer(async () => {
		if (serverResult.syncServer) await serverResult.syncServer.stop();
	});
	stack.defer(async () => {
		mcpElicitations.cancelAll();
		if (serverResult.webServer) await serverResult.webServer.stop();
	});
	// Leader-election and scan intervals query the DB.
	stack.defer(() => {
		serverResult.stopLeaderElections();
		serverResult.stopScanIntervals();
	});

	// Phase 5b: Register SIGHUP handler for config hot-reload (after sync init for wsClient reference)
	const unregisterSighup = registerSighupHandler({
		appContext,
		configDir,
		keyManager,
		logger: appContext.logger,
		loadPsks,
		onPeerCredentialsChanged: (siteIds, changedPsks) => {
			for (const siteId of siteIds) {
				if (siteId === hubSiteId) wsClient?.reconnectAfterCredentialChange();
				const code = changedPsks.includes(siteId)
					? HandshakeCloseCode.PSK_ROTATED
					: HandshakeCloseCode.UNAUTHORIZED;
				serverResult.syncServer?.wsConnectionManager
					?.get(siteId)
					?.close(code, "Peer credentials changed");
			}
			if (changedPsks.length > 0) recordSyncCryptoStatus();
		},
		// Bust the AWS shared-config credential cache once per reload so an
		// edited ~/.aws profile (or a newly-added one) is picked up on SIGHUP
		// instead of staying invisible until a full process restart.
		onReloadStart: () => markAwsCredentialCacheStale(),
		// R-ET59: a host that stopped being a candidate for an elected service
		// drains it, stops it and clears its seat.
		onReloadComplete: async () => {
			await serverResult.reconcileLeaderCandidacy();
			await antigravity?.reconcileCandidacy();
		},
		// #492: a local `mcp.json` change re-runs the merged effective config through
		// the same serialized queue the cluster_config / credentials triggers use.
		onMcpConfigChanged: async () => {
			await mcpReloadQueue.requestChecked();
		},
		onModelBackendsChanged: async (_oldConfig, newConfig) => {
			if (!modelRouter) {
				appContext.logger.warn(
					"[sighup] model backends config changed but no router is registered — restart to apply",
				);
				return;
			}
			await applyModelBackends(newConfig);
		},
		onNetworkConfigChanged: async () => {
			await applySandboxNetworkPolicy(appContext, sandbox, bmsMcpHost);
			await antigravity?.applyNetworkPolicy();
		},
		// #900: allowed_users applies to live connectors; the rest is reported.
		onPlatformsConfigChanged: (newConfig) => serverResult.applyPlatformsConfig(newConfig),
		onWsConfigChanged: async (newWsConfig) => {
			// Update WS client config. Changes take effect on next reconnection/connection.
			// - reconnect_max_interval: takes effect on next reconnection
			// - backpressure_limit: takes effect on next send
			// - idle_timeout: server-side, takes effect on next connection
			if (newWsConfig && wsClient) {
				appContext.logger.info("[sighup] Applying WS config changes", {
					reconnect_max_interval: newWsConfig.reconnect_max_interval,
					backpressure_limit: newWsConfig.backpressure_limit,
					backfill_interval: newWsConfig.backfill_interval,
					idle_timeout: newWsConfig.idle_timeout,
				});
				wsClient.updateReconnectConfig(newWsConfig.reconnect_max_interval);
				wsClient.updateBackpressureLimit(newWsConfig.backpressure_limit);
				wsClient.updateBackfillInterval(newWsConfig.backfill_interval);
			}
		},
	});
	const stopConfigReloads = async () => {
		try {
			await unregisterSighup();
		} finally {
			await stopMcpReloads();
		}
	};
	stack.defer(stopConfigReloads);

	// #590: a replicated cluster network policy write (local or synced) re-applies
	// the merged guest network policy to the running executor without a restart.
	const networkPolicyQueue = createSerializedReloadQueue(
		async () => {
			await applySandboxNetworkPolicy(appContext, sandbox, bmsMcpHost);
			await antigravity?.applyNetworkPolicy();
		},
		(error) => {
			appContext.logger.error("[sandbox] cluster network policy apply failed", {
				error: error instanceof Error ? error.message : String(error),
			});
		},
	);
	const unsubscribeNetworkPolicy = subscribeClusterNetworkPolicy(appContext.eventBus, () => {
		void networkPolicyQueue.request();
	});
	stack.defer(async () => {
		unsubscribeNetworkPolicy();
		await networkPolicyQueue.idle();
	});
	if (clusterFsObj) {
		const redactedFiles = subscribeRedactedFileRemoval(appContext, clusterFsObj.fs);
		stack.defer(async () => {
			redactedFiles.stop();
			await redactedFiles.idle();
		});
	}

	// Phase 8: Sync loop, pruning
	const syncResult = await timePhase(appContext.logger, "sync", () =>
		initSync(appContext, keypair, keyManager, args.reseed, {
			vaultKeyRing,
			onVaultKeyConflict: createVaultKeyConflictHandler(appContext),
			enableRecoveryVerifier: options.enableRecoveryVerifier,
		}),
	);
	wsClient = syncResult.wsClient;
	const { pruningHandle, wsTransport } = syncResult;
	credentialTransport = wsTransport;
	stack.defer(() => pruningHandle?.stop());
	if (wsTransport) {
		stack.defer(async () => {
			wsTransport.stop();
			await wsTransport.waitForRecoveryIdle();
			const { setChangelogEventBus, setDurableWorkEventBus } = await import("@bound/core");
			setChangelogEventBus(null);
			setDurableWorkEventBus(null);
		});
	}
	stack.defer(async () => {
		wsClient?.close();
		await wsClient?.waitForRecoveryIdle();
	});

	// Wire WsTransport into the sync server's deferred holder (for hub-side frame
	// dispatch). `wireWsTransportHolder` copies the real instance's methods on and
	// asserts every required method was wired — a hub that can't receive a
	// spool/changelog/relay/snapshot frame throws at startup rather than silently
	// booting half-wired (the #253 spool wedge, where the copy list had drifted).
	if (wsTransport && serverResult.wsTransportHolder) {
		wireWsTransportHolder(serverResult.wsTransportHolder, wsTransport);
	}
	// #1085 R-ET175: a spoke confirms a task's mark against the hub's stored copy, as the hub
	// sent it (before the merge here).
	if (wsTransport && "externalTurnDeps" in serverResult) {
		const transport = wsTransport;
		serverResult.externalTurnDeps?.attachTaskRowPull(async (taskId: string) => {
			let hubRow: Record<string, unknown> | null = null;
			const result = await transport.requestRowPull(
				[{ table: "tasks", pks: [taskId] }],
				undefined,
				undefined,
				(table, rows) => {
					if (table !== "tasks") return;
					for (const row of rows) if (row.id === taskId) hubRow = { ...row };
				},
			);
			return { failed: result.failed, hubRow };
		});
	}
	summaryRelayUp = true;

	// Phase 9: Host heartbeat, cron seeding, scheduler
	const heartbeatHandle = startHostHeartbeat(appContext.db, appContext.siteId, {
		logger: appContext.logger,
	});
	stack.defer(() => heartbeatHandle?.stop());

	// Staged rollout (#344): one reconciler per host, driven by release.target.
	{
		const rollout = await import("../service/rollout.js");
		const { getBuildInfo } = await import("@bound/shared");
		const rolloutConfigDir = args.configDir || "config";
		const rolloutDataDir = resolveDataDir(rolloutConfigDir);
		const outcomeFile = rollout.rolloutOutcomePath(rolloutDataDir);
		const localVersion = getBuildInfo().version;
		const getRolloutTrust = () => {
			const service = appContext.optionalConfig.service;
			return service?.ok ? service.value.rollout : undefined;
		};
		const rolloutHandle = rollout.startRolloutReconciler(
			{
				db: appContext.db,
				siteId: appContext.siteId,
				hostName: appContext.hostName,
				localVersion,
				hubSiteId: effectiveHubSiteId,
				now: () => new Date(),
				launch: rollout.createRolloutLauncher({
					configDir: rolloutConfigDir,
					dataDir: rolloutDataDir,
					execPath: process.execPath,
					main: Bun.main,
					env: process.env,
					platform: process.platform,
					localVersion,
					getTrust: getRolloutTrust,
				}),
				readOutcome: () =>
					rollout.readOutcomeFile(outcomeFile, (message, meta) =>
						appContext.logger.warn(message, meta),
					),
				clearOutcome: () => rmSync(outcomeFile, { force: true }),
				devParticipation: rollout.resolveDevRolloutParticipation({
					scriptPath: (await import("../service/paths.js")).resolveServicePaths(
						rolloutConfigDir,
						process.execPath,
						Bun.main,
					).scriptPath,
					env: process.env,
				}),
				log: (message, meta) => appContext.logger.info(message, meta),
			},
			rollout.rolloutIntervalMs(process.env),
		);
		stack.defer(() => rolloutHandle.stop());

		const serviceConfig = appContext.optionalConfig.service?.ok
			? appContext.optionalConfig.service.value
			: undefined;
		const autoRollout = serviceConfig?.auto_rollout;
		if (autoRollout?.enabled && topologyRole !== "spoke") {
			const autoHandle = rollout.startAutoRolloutPoller({
				db: appContext.db,
				siteId: appContext.siteId,
				localVersion,
				config: autoRollout,
				getTrust: getRolloutTrust,
				now: () => new Date(),
				log: (message, meta) => appContext.logger.info(message, meta),
			});
			stack.defer(() => autoHandle.stop());
		}
	}
	const { schedulerHandle } = agentLoopFactory
		? timeStep(appContext.logger, "scheduler", () =>
				initScheduler(
					appContext,
					agentLoopFactory,
					modelRouter,
					serverResult.platformMcpRegistry,
					serverResult.webServer?.wsRegistry,
					resolveStartupHold(wsTransport, topologyRole === "spoke"),
					"externalTurnDeps" in serverResult ? serverResult.externalTurnDeps : undefined,
					externalWakeEvictionProbe,
				),
			)
		: { schedulerHandle: null };
	stack.defer(() => schedulerHandle?.stop());
	// #577: pick up a rollover handoff a previous daemon left; the upgrade
	// writes its outcome after its stability watch, so this usually polls.
	rolloverNotice.start();
	// Both drains are idempotent. Run before tearing down wsClient / router / MCP
	// on normal stop as well as during partial startup unwind.
	stack.defer(stopConfigReloads);

	const drainSources: DrainSources = {
		pauseIntake: () => {
			schedulerHandle?.pauseIntake();
			serverResult.threadExecutor.beginDrain();
			relayProcessor.pauseRemoteClaims();
			// Releases any run waiting on an external turn; never stops the turn (D9-5). The
			// no-server fallback has no holder.
			if ("externalTurnDeps" in serverResult) serverResult.externalTurnDeps?.drain();
		},
		inFlight: () => ({
			turns: serverResult.threadExecutor.activeThreads.size,
			tasks: schedulerHandle?.activeTaskCount ?? 0,
			relay: relayProcessor.activeInferenceCount,
		}),
	};
	const drain: NodeHandle["drain"] = (drainOptions = {}) =>
		drainNode(drainSources, {
			timeoutMs: drainOptions.timeoutMs ?? resolveDrainTimeoutMs(appContext.optionalConfig),
			signal: drainOptions.signal,
			log: (message) => appContext.logger.info(`[drain] ${message}`),
		});

	const webServer = serverResult.webServer;
	const syncServer = serverResult.syncServer;
	const realWebPort = webServer ? webServer.port() : null;
	const realSyncPort = syncServer ? syncServer.port() : null;
	const webHost = options.webHost ?? process.env.WEB_BIND_HOST ?? "localhost";
	const webUrl = realWebPort !== null ? `http://${webHost}:${realWebPort}` : null;

	appContext.logger.info(`
Bound is running!
Operator: ${appContext.config.allowlist.default_web_user}
${webUrl ? `\nOpen ${webUrl} in your browser to start chatting.\n` : ""}
Press Ctrl+C to stop.
`);

	// #620/#991: build deferred indexes off-thread and keep the advisory current.
	// Not awaited: the boot returns while the worker runs.
	void startDeferredIndexBuild(appContext, stack);

	return {
		appContext,
		webPort: realWebPort,
		syncPort: realSyncPort,
		webUrl,
		drain,
		__test: {
			mcpClients: mcpClientsMap,
			reloadMcpForReconnect: (serverName: string): Promise<void> =>
				reloadMcpForReconnect?.(serverName) ?? Promise.resolve(),
			executor: sandbox?.executor ?? null,
			threadExecutor: serverResult.threadExecutor,
		},
	};
}

/**
 * Production `bound start`: boot a node with full process-lifetime signal
 * wiring and block until a shutdown signal fires, then tear it down and return
 * the process exit code. SIGINT/SIGTERM return 0. Under `bound supervise`
 * (`BOUND_SUPERVISED=1`, POSIX), SIGUSR2 returns RESTART_EXIT_CODE so the
 * supervisor respawns the daemon. A thin wrapper over `startNode`; all
 * subsystem init lives there.
 */
export async function runStart(
	args: StartArgs,
	signals: ShutdownSignals = installShutdownSignals(),
	enableRecoveryVerifier = false,
): Promise<number> {
	const stopWatchdog = startEventLoopWatchdog(createLogger("@bound/cli", "event-loop"));
	try {
		const handle = await startNode(args, { installSignalHandlers: true, enableRecoveryVerifier });
		return await signals.attach(
			() => handle.stop(),
			(message) => handle.appContext.logger.info(message),
			async (signal) => {
				await handle.drain({ signal });
			},
		);
	} finally {
		stopWatchdog();
		signals.dispose();
	}
}
