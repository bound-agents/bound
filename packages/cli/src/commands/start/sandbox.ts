/**
 * Sandbox subsystem: ClusterFs creation, command registry, VFS hydration.
 */

import type { MCPClient } from "@bound/agent";
import {
	createBmsMcpCommand,
	createRelayResourceReader,
	createWorkspoolCommand,
	generateRemoteMCPProxyCommands,
	MCP_RESOURCE_MOUNT,
	McpResourceFs,
	resolveTopologyRole,
	updateHostMCPInfo,
} from "@bound/agent";
import type { AppContext } from "@bound/core";
import type { CommandDefinition, UnkernelNetworkPolicy } from "@bound/sandbox";
import {
	type ClusterFsResult,
	checkUnkernelSupport,
	createClusterFs,
	createSandbox,
	hydrateWorkspace,
	sameUnkernelNetworkPolicy,
} from "@bound/sandbox";
import { formatError } from "@bound/shared";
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
}

export async function initSandbox(
	appContext: AppContext,
	mcpClientsMap: Map<string, MCPClient>,
	mcpCommands: CommandDefinition[],
	mcpServerNames: Set<string>,
): Promise<SandboxResult> {
	appContext.logger.info("Setting up sandbox...");
	let sandbox: Awaited<ReturnType<typeof createSandbox>> | null = null;
	let clusterFsObj: ClusterFsResult | null = null;
	let commandContext: SandboxResult["commandContext"] = null;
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

		// Only MCP commands (local + remote) go through the bash dispatch path now
		const allDefinitions = [
			createWorkspoolCommand(),
			createBmsMcpCommand(),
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
			hydrateWorkspace(clusterFs, appContext.db),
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
		const network = resolveSandboxNetworkPolicy(appContext.optionalConfig.network);
		sandbox = await createSandbox({
			clusterFs,
			commandDefinitions: allDefinitions,
			commandContext,
			unkernel: { network, readOnlyMounts: { [MCP_RESOURCE_MOUNT]: mcpResourceFs } },
		});
		appContext.logger.info(`[sandbox] ${mcpCommands.length} MCP commands registered`);
		if (support.supported) {
			appContext.logger.info("[sandbox] Sandbox ready (executor: unkernel)", { network });
		} else {
			appContext.logger.warn(
				"[sandbox] WebAssembly JSPI unavailable: bms_bash commands will fail until Bound runs on a JSPI-capable runtime",
				{ target: support.target, reason: support.reason },
			);
		}
	} catch (error) {
		appContext.logger.warn("[sandbox] Failed to create sandbox", { error: formatError(error) });
	}

	return { sandbox, clusterFsObj, commandContext };
}

/**
 * Re-apply the bms_bash guest's network policy from the current
 * `appContext.optionalConfig.network` (after a SIGHUP reload). A warm VM booted
 * under the old policy is stopped so the next command boots under the new one.
 */
export async function applySandboxNetworkPolicy(
	appContext: AppContext,
	sandbox: SandboxResult["sandbox"],
): Promise<void> {
	if (!sandbox) return;
	const network = resolveSandboxNetworkPolicy(appContext.optionalConfig.network);
	if (sameUnkernelNetworkPolicy(sandbox.executor.network, network)) return;
	await sandbox.executor.setNetwork(network);
	appContext.logger.info("[sandbox] Network policy changed on reload", { network });
}

/**
 * The bms_bash guest's network policy from `network.json`. The jail is
 * opt-in: no file, or `jail` unset/false, gives the guest network access.
 * `allowed_hosts` narrows that access to the listed host names (#551).
 * A present-but-invalid file fails closed to `"deny"`, since the operator
 * may have meant to turn the jail on.
 */
export function resolveSandboxNetworkPolicy(
	result: AppContext["optionalConfig"]["network"],
): UnkernelNetworkPolicy {
	if (!result) return "allow";
	if (!result.ok) return "deny";
	if (result.value.jail) return "deny";
	if (result.value.allowed_hosts) return { allowedHosts: result.value.allowed_hosts };
	return "allow";
}
