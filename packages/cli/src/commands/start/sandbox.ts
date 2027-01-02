/**
 * Sandbox subsystem: ClusterFs creation, command registry, VFS hydration.
 */

import { join } from "node:path";
import type { MCPClient } from "@bound/agent";
import {
	createBmsInstallCommand,
	createBmsMcpCommand,
	createGuestLayerRelayReader,
	createRelayResourceReader,
	createWorkspoolStatusCommand,
	generateRemoteMCPProxyCommands,
	MCP_RESOURCE_MOUNT,
	McpResourceFs,
	resolveTopologyRole,
	updateHostMCPInfo,
} from "@bound/agent";
import type { AppContext } from "@bound/core";
import {
	type ClusterNetworkPolicyState,
	getClusterGuestInstalls,
	getClusterGuestLayer,
	getClusterNetworkPolicy,
	publishClusterGuestLayer,
} from "@bound/core";
import type {
	CommandDefinition,
	UnkernelDistroSpec,
	UnkernelGuestSetup,
	UnkernelInternalRoute,
	UnkernelNetworkPolicy,
} from "@bound/sandbox";
import {
	type ClusterFsResult,
	checkUnkernelSupport,
	clearGuestLayerStaging,
	createClusterFs,
	createSandbox,
	GuestLayerPrefetcher,
	GuestLayerStore,
	GuestLayerSync,
	hydrateWorkspace,
	removeRedactedFiles,
	sameUnkernelNetworkPolicy,
} from "@bound/sandbox";
import {
	DEFAULT_SANDBOX_DISTRO,
	formatError,
	guestInstallScript,
	isEmptyGuestInstalls,
	mergeNetworkPolicies,
	type NetworkPolicyLayer,
} from "@bound/shared";
import { timeStepAsync } from "./phase-timing.js";

export interface SandboxResult {
	sandbox: Awaited<ReturnType<typeof createSandbox>> | null;
	clusterFsObj: ClusterFsResult | null;
	commandContext: {
		db: AppContext["db"];
		siteId: string;
		eventBus: AppContext["eventBus"];
		logger: AppContext["logger"];
		mcpClients: Map<string, MCPClient>;
		fs: ClusterFsResult["fs"];
		topologyRole?: "hub" | "spoke";
	} | null;
	/**
	 * Guest root layer replication (#817): the object store the relay serves
	 * `guest_layer_read` from, and `stop` for shutdown. Null without a data disk
	 * or a named distro.
	 */
	guestLayer: { store: GuestLayerStore; stop: () => void } | null;
}

export async function initSandbox(
	appContext: AppContext,
	mcpClientsMap: Map<string, MCPClient>,
	mcpCommands: CommandDefinition[],
	mcpServerNames: Set<string>,
	/** Host-side routes the bms_bash guest reaches by name (#615), read per boot. */
	internalRoutes?: () => readonly UnkernelInternalRoute[],
	/**
	 * Host directory for the guest's persistent data disk (#817): the root's
	 * installed state (apt or apk packages, runtimes) survives reboots there. Absent:
	 * the guest root is an in-memory overlay discarded at every reboot.
	 */
	dataDiskDir?: string,
): Promise<SandboxResult> {
	appContext.logger.info("Setting up sandbox...");
	let sandbox: Awaited<ReturnType<typeof createSandbox>> | null = null;
	let clusterFsObj: ClusterFsResult | null = null;
	let commandContext: SandboxResult["commandContext"] = null;
	let guestLayer: SandboxResult["guestLayer"] = null;
	try {
		// When db and siteId are provided, createClusterFs returns ClusterFsResult (not MountableFs).
		// TypeScript can't infer this from the overloaded signature, so we cast through unknown.
		clusterFsObj = createClusterFs({
			hostName: appContext.hostName,
			syncEnabled: false,
			db: appContext.db,
			siteId: appContext.siteId,
		}) as unknown as ClusterFsResult;
		// Extract the MountableFs from ClusterFsResult
		const clusterFs = clusterFsObj.fs;
		commandContext = {
			db: appContext.db,
			siteId: appContext.siteId,
			eventBus: appContext.eventBus,
			logger: appContext.logger,
			mcpClients: mcpClientsMap,
			fs: clusterFs,
			topologyRole: resolveTopologyRole(appContext.optionalConfig),
		};
		// Discover remote MCP servers from the hosts table and create proxy commands
		// that relay tool calls to the remote host via the sync outbox.
		const { commands: remoteMcpCommands, remoteServerNames } = generateRemoteMCPProxyCommands(
			appContext.db,
			appContext.siteId,
			mcpServerNames,
		);
		if (remoteMcpCommands.length > 0) {
			appContext.logger.info(
				`[mcp] Registered ${remoteMcpCommands.length} remote server proxy(s): ${Array.from(remoteServerNames).join(", ")}`,
			);
		}

		// Bridge guest-safe built-ins and local/remote MCP commands.
		const allDefinitions = [
			createWorkspoolStatusCommand(),
			createBmsMcpCommand(),
			createBmsInstallCommand(),
			...mcpCommands,
			...remoteMcpCommands,
		];
		appContext.commandRegistry = allDefinitions.map((d) => ({
			name: d.name,
			description: d.description,
		}));
		// Restore previously persisted VFS state from the files table BEFORE
		// creating the sandbox, so that hydrated files are not counted against
		// the memory threshold (which only limits new agent-written content).
		await timeStepAsync(appContext.logger, "VFS hydration", () =>
			hydrateWorkspace(clusterFs, appContext.db, (message, context) =>
				appContext.logger.warn(`[workspace] ${message}`, context),
			),
		);

		// MCP resources: a read-only filesystem at /mcp, mounted after hydration so
		// no `files` row can ever be written into it. Local servers are read live;
		// servers owned by another host are listed from its synced
		// hosts.mcp_capabilities and read over the relay. A runtime
		// `resources/list_changed` republishes this host's inventory so peers see it.
		const mcpResourceFs = new McpResourceFs({
			clients: mcpClientsMap,
			db: appContext.db,
			siteId: appContext.siteId,
			remoteReader: createRelayResourceReader({
				db: appContext.db,
				siteId: appContext.siteId,
				topologyRole: commandContext.topologyRole,
			}),
			onLocalInventoryChanged: () =>
				updateHostMCPInfo(appContext.db, appContext.siteId, mcpClientsMap, appContext.logger),
			logger: appContext.logger,
		});
		await mcpResourceFs.syncClients();
		clusterFs.mount(MCP_RESOURCE_MOUNT, mcpResourceFs);

		// unkernel is the only shell. It boots wherever the runtime has WebAssembly
		// JSPI; without it the sandbox still comes up (VFS tools keep working) and
		// every bms_bash call fails with UnkernelUnsupportedError.
		const support = checkUnkernelSupport();
		const network = resolveSandboxNetworkPolicy(
			appContext.optionalConfig.network,
			readClusterNetworkPolicy(appContext),
		);
		const distro = resolveSandboxDistro(appContext.optionalConfig.sandbox);
		const layer =
			dataDiskDir && distro.kind === "named"
				? createGuestLayerWiring(appContext, dataDiskDir, distro.name, commandContext.topologyRole)
				: null;
		guestLayer = layer && { store: layer.store, stop: layer.stop };
		if (appContext.optionalConfig.sandbox?.ok === false) {
			appContext.logger.warn(
				"[sandbox] sandbox config is invalid; the guest boots the embedded base system",
				{ error: appContext.optionalConfig.sandbox.error.message },
			);
		}
		sandbox = await createSandbox({
			clusterFs,
			commandDefinitions: allDefinitions,
			commandContext,
			unkernel: {
				network,
				distro,
				readOnlyMounts: { [MCP_RESOURCE_MOUNT]: mcpResourceFs },
				...(internalRoutes && { internalRoutes }),
				...(dataDiskDir && { dataDisk: { path: join(dataDiskDir, BMS_BASH_DATA_DISK_FILE) } }),
				guestSetup: () => readGuestInstallSetup(appContext),
				onDistroFallback: (fallback) =>
					appContext.logger.warn(
						fallback.alternate
							? `[sandbox] ${fallback.name} image unreachable; booted the cached ${fallback.alternate} image until restart`
							: `[sandbox] ${fallback.name} image unreachable; booted the embedded base system until restart`,
						{ reason: fallback.reason },
					),
				...(layer && { guestLayer: { sync: layer.sync, stagingDir: layer.stagingDir } }),
			},
		});
		appContext.logger.info(`[sandbox] ${mcpCommands.length} MCP commands registered`);
		if (support.supported) {
			appContext.logger.info("[sandbox] Sandbox ready (executor: unkernel)", {
				network,
				distro: describeDistro(distro),
			});
		} else {
			appContext.logger.warn(
				"[sandbox] WebAssembly JSPI unavailable: bms_bash commands will fail until Bound runs on a JSPI-capable runtime",
				{ target: support.target, reason: support.reason },
			);
		}
	} catch (error) {
		appContext.logger.warn("[sandbox] Failed to create sandbox", { error: formatError(error) });
	}

	return { sandbox, clusterFsObj, commandContext, guestLayer };
}

/**
 * Guest root layer replication (#817) for the `bms_bash` guest: the host-local
 * object store under `<data_dir>/sandbox/guest-layer`, a staging directory
 * beside it (never inside the store), the replicated row through the outbox,
 * and a background prefetcher that starts on every `cluster_config` write.
 * A fetch never blocks a command; the executor applies once objects are here.
 */
function createGuestLayerWiring(
	appContext: AppContext,
	dataDiskDir: string,
	distro: string,
	topologyRole: "hub" | "spoke" | undefined,
) {
	const store = new GuestLayerStore(join(dataDiskDir, "guest-layer"));
	const stagingDir = join(dataDiskDir, "guest-layer-staging");
	// Each capture/apply stages in its own subdirectory and removes it; one cut
	// short by a crash is removed here, before any VM mounts the directory.
	clearGuestLayerStaging(stagingDir);
	const log = appContext.logger;
	const prefetcher = new GuestLayerPrefetcher({
		store,
		readerFor: (origin) =>
			createGuestLayerRelayReader(
				{ db: appContext.db, siteId: appContext.siteId, topologyRole },
				origin,
			),
		onStatus: (target, status) => {
			if (status.state === "complete") {
				log.info("[sandbox] guest root layer fetched", {
					distro: target.distro,
					bytes: status.bytes,
				});
			} else {
				log.warn("[sandbox] guest root layer fetch did not finish; retrying later", {
					distro: target.distro,
					state: status.state,
					error: status.error,
				});
			}
		},
	});
	const sync = new GuestLayerSync({
		store,
		stagingDir,
		siteId: appContext.siteId,
		prefetcher,
		readRow: (name) => {
			const state = getClusterGuestLayer(appContext.db, name);
			return state.status === "ok" ? state.layer : null;
		},
		publishRow: (name, row) => {
			publishClusterGuestLayer(appContext.db, name, row, appContext.siteId);
		},
		onWarning: (message) => log.warn(`[sandbox] ${message}`),
	});
	const listener = (event: { tableName: string }): void => {
		if (event.tableName !== "cluster_config") return;
		try {
			sync.refresh(distro);
		} catch (error) {
			log.warn("[sandbox] guest root layer prefetch request failed", { error: formatError(error) });
		}
	};
	appContext.eventBus.on("changelog:written", listener);
	// A row that arrived while this host was down.
	sync.refresh(distro);
	return {
		store,
		sync,
		stagingDir,
		stop: () => {
			appContext.eventBus.off("changelog:written", listener);
			prefetcher.stop();
			store.close();
		},
	};
}

/**
 * Re-apply the bms_bash guest's network policy from the current
 * `appContext.optionalConfig.network` (after a SIGHUP reload) merged with the
 * replicated cluster policy (after a `cluster_config` write, local or synced).
 * A warm VM booted under the old policy is stopped so the next command boots
 * under the new one. BMS-jailed MCP server VMs (#614) get the same policy
 * (servers declared `network: "deny"` stay jailed).
 */
export async function applySandboxNetworkPolicy(
	appContext: AppContext,
	sandbox: SandboxResult["sandbox"],
	bmsMcpHost?: { applyNetworkPolicy(): Promise<void> } | null,
): Promise<void> {
	await bmsMcpHost?.applyNetworkPolicy();
	if (!sandbox) return;
	const network = resolveHostSandboxNetworkPolicy(appContext);
	if (sameUnkernelNetworkPolicy(sandbox.executor.network, network)) return;
	await sandbox.executor.setNetwork(network);
	appContext.logger.info("[sandbox] Network policy changed on reload", { network });
}

/**
 * Subscribe `request` to `cluster_config` writes (local and replicated both
 * emit `changelog:written`), so a cluster network policy change reaches the
 * running executor without a restart. Returns the unsubscribe.
 */
export function subscribeClusterNetworkPolicy(
	eventBus: AppContext["eventBus"],
	request: () => void,
): () => void {
	const listener = (event: { tableName: string }): void => {
		if (event.tableName === "cluster_config") request();
	};
	eventBus.on("changelog:written", listener);
	return () => eventBus.off("changelog:written", listener);
}

/**
 * Drop the live copy of a redacted tool result as soon as the redaction is
 * stored here, whether it was made on this host or arrived by sync (#909).
 * `idle` waits for a removal in progress.
 */
export function subscribeRedactedFileRemoval(
	appContext: Pick<AppContext, "db" | "eventBus" | "logger">,
	fs: ClusterFsResult["fs"],
): { stop: () => void; idle: () => Promise<void> } {
	const { db, eventBus, logger } = appContext;
	let running: Promise<void> | null = null;
	let again = false;
	const sweep = async (): Promise<void> => {
		// Let a burst of synced rows finish, so it costs one pass.
		await Promise.resolve();
		do {
			again = false;
			try {
				await removeRedactedFiles(fs, db, {
					eventBus,
					warn: (message, context) => logger.warn(`[workspace] ${message}`, context),
				});
			} catch (error) {
				logger.warn("[workspace] Could not remove a redacted file; the next run retries", {
					error: formatError(error),
				});
			}
		} while (again);
		running = null;
	};
	const listener = (event: { tableName: string }): void => {
		if (event.tableName !== "files") return;
		if (running) again = true;
		else running = sweep();
	};
	eventBus.on("changelog:written", listener);
	return {
		stop: () => eventBus.off("changelog:written", listener),
		idle: async () => {
			await running;
		},
	};
}

/**
 * The `bms_bash` guest setup from the replicated install declaration (#817):
 * every host reinstalls what `bms-install add` recorded into its own guest
 * root, under its own network policy. `null` when nothing is declared; a
 * malformed row installs nothing.
 */
function readGuestInstallSetup(
	appContext: Pick<AppContext, "db" | "logger">,
): UnkernelGuestSetup | null {
	const state = getClusterGuestInstalls(appContext.db);
	if (state.status === "invalid") {
		appContext.logger.warn("[sandbox] cluster guest install declaration is malformed; ignoring it");
		return null;
	}
	if (state.status === "unset" || isEmptyGuestInstalls(state.installs)) return null;
	const script = guestInstallScript(state.installs);
	return {
		key: script,
		script,
		failureNote: "bms_bash: reinstalling the declared guest installs (bms-install list) failed",
	};
}

/** The cluster policy row, read fail-closed: a read error counts as invalid. */
function readClusterNetworkPolicy(appContext: AppContext): ClusterNetworkPolicyState {
	try {
		return getClusterNetworkPolicy(appContext.db);
	} catch {
		return { status: "invalid", modified_at: "" };
	}
}

/**
 * This host's effective guest network policy right now: the replicated cluster
 * policy narrowed by the live host `network` section. Shared by `bms_bash` and
 * the BMS-jailed MCP server VMs (#614).
 */
export function resolveHostSandboxNetworkPolicy(
	appContext: Pick<AppContext, "db" | "optionalConfig">,
): UnkernelNetworkPolicy {
	return resolveSandboxNetworkPolicy(
		appContext.optionalConfig.network,
		readClusterNetworkPolicy(appContext as AppContext),
	);
}

/** A host `network` section as one merge layer: absent, invalid, or parsed. */
function hostNetworkPolicyLayer(
	result: AppContext["optionalConfig"]["network"],
): NetworkPolicyLayer {
	if (!result) return null;
	return result.ok ? result.value : "invalid";
}

/** The replicated cluster policy as one merge layer. */
function clusterNetworkPolicyLayer(state: ClusterNetworkPolicyState): NetworkPolicyLayer {
	if (state.status === "unset") return null;
	return state.status === "ok" ? state.policy : "invalid";
}

/**
 * The bms_bash guest's network policy: the replicated cluster base (#590)
 * narrowed by this host's `network` section. The jail is opt-in: neither layer
 * set gives the guest network access. `allowed_hosts` narrows that access to
 * the listed host names (#551). A host layer can only add restrictions; a
 * present-but-invalid layer fails closed to `"deny"`, since the operator may
 * have meant to turn the jail on.
 */
export function resolveSandboxNetworkPolicy(
	result: AppContext["optionalConfig"]["network"],
	cluster: ClusterNetworkPolicyState = { status: "unset" },
): UnkernelNetworkPolicy {
	return mergeNetworkPolicies(clusterNetworkPolicyLayer(cluster), hostNetworkPolicyLayer(result));
}

/**
 * The guest root filesystem from the `sandbox` config section (#599). Unset
 * boots the default named distro with offline fallback, so an online host
 * gets CA certificates and a working userland while an offline host boots the
 * embedded base system. An invalid section boots the embedded base system.
 */
export function resolveSandboxDistro(
	result: AppContext["optionalConfig"]["sandbox"],
): UnkernelDistroSpec {
	// No section at all: offline, a cached image of the other named distro (a
	// host that ran on alpine before debian became the default) boots before
	// the base system. A configured section never switches distro by itself.
	if (!result)
		return {
			kind: "named",
			name: DEFAULT_SANDBOX_DISTRO,
			offlineFallback: true,
			offlineAlternate: DEFAULT_SANDBOX_DISTRO === "debian" ? "alpine" : "debian",
		};
	if (!result.ok) return { kind: "builtin" };
	const { distro, offline_fallback } = result.value;
	if (distro === "builtin") return { kind: "builtin" };
	if (typeof distro === "object") return { kind: "file", path: distro.file };
	return { kind: "named", name: distro, offlineFallback: offline_fallback };
}

/** File name of the `bms_bash` guest's data disk under {@link sandboxDataDiskDir}. */
const BMS_BASH_DATA_DISK_FILE = "bms-bash.kwdata";

/**
 * Host directory for guest data disks (#817): `<data_dir>/sandbox`. The
 * images stay on this host; they never enter the synced `files` table.
 */
export function sandboxDataDiskDir(dataDir: string): string {
	return join(dataDir, "sandbox");
}

/**
 * Host path of the web terminals' shared data disk (#828). Distinct from the
 * `bms_bash` image, whose executor may hold it while a terminal is open.
 */
export function terminalDataDiskPath(dataDir: string): string {
	return join(sandboxDataDiskDir(dataDir), "terminal.kwdata");
}

/** Host path of the Antigravity harness guest's own data disk (R-ET41, R-ET107). */
export function antigravityDataDiskPath(dataDir: string): string {
	return join(sandboxDataDiskDir(dataDir), "antigravity.kwdata");
}

function describeDistro(spec: UnkernelDistroSpec): string {
	if (spec.kind === "builtin") return "builtin";
	if (spec.kind === "file") return `file:${spec.path}`;
	return spec.offlineFallback ? `${spec.name} (offline fallback)` : spec.name;
}
