/**
 * BMS-jailed MCP server host (#467): one dedicated unkernel executor (VM) per
 * `transport: "bms"` server, sharing this host's ClusterFs. A dedicated VM
 * gives each server its own network policy and keeps a long-running server
 * from competing with `bms_bash` commands for the shell VM. The VM boots on
 * the first spawn and stops after it idles with no server program running.
 *
 * Network (#614): a server declared `network: "deny"` is always jailed. A
 * server declared `network: "allow"` gets the host's effective merged policy
 * (replicated cluster `network.policy` tightened by this host's `network`
 * section), the same policy `bms_bash` boots with, so a cluster jail or an
 * `allowed_hosts` list also binds third-party MCP servers. These VMs never
 * get the `http://bound` internal route.
 *
 * Root filesystem: each VM boots the host's `sandbox.distro` image, the same
 * one `bms_bash` boots, so a server sees the userland (CA roots, the distro's
 * wget/curl, apk) the agent tested it in. Without it the VMs booted the
 * embedded busybox base system, whose wget cannot fetch over TLS, so the kw
 * shims for `bun`/`node` exited 127 before the server ever started.
 */
import type { BmsSubprocess, BmsSubprocessSpawner, MCPServerConfig } from "@bound/agent";
import {
	createUnkernelExecutor,
	type IFileSystem,
	sameUnkernelNetworkPolicy,
	type UnkernelDistroSpec,
	type UnkernelExecutor,
	type UnkernelExecutorOptions,
	type UnkernelNetworkPolicy,
} from "@bound/sandbox";
import { formatError, type Logger } from "@bound/shared";

/** How often a running server's guest writes are synced back to the ClusterFs. */
const BMS_MCP_WORKSPACE_SYNC_MS = 30_000;
/** Limit on VM boot + program start for one spawn. */
const BMS_MCP_SPAWN_TIMEOUT_MS = 120_000;
/** How long a server's VM lingers with no program running. */
const BMS_MCP_VM_IDLE_MS = 60_000;

export interface BmsMcpHost {
	/** The spawner a `bms` server's MCPClient connects through. */
	spawnerFor(config: MCPServerConfig): BmsSubprocessSpawner;
	/** Whether the server's VM is running now. */
	isWarm(name: string): boolean;
	/** Stop and forget the server's VM (after a removal). */
	release(name: string): Promise<void>;
	/**
	 * Re-read the effective network policy and apply it to every server VM
	 * (after a `cluster_config` write or a host `network` reload). A warm VM
	 * under the old policy restarts on its next boot.
	 */
	applyNetworkPolicy(): Promise<void>;
	dispose(): Promise<void>;
}

export interface BmsMcpHostOptions {
	clusterFs: IFileSystem;
	logger: Pick<Logger, "warn" | "info" | "debug">;
	/**
	 * The host's effective guest network policy (cluster policy narrowed by the
	 * host `network` section), read on every spawn and policy reload. Absent:
	 * `"allow"`, so a server's own `network` declaration decides.
	 */
	networkPolicy?: () => UnkernelNetworkPolicy;
	/** Guest root filesystem for every server VM (the host's `sandbox.distro`). Default: the embedded base system. */
	distro?: UnkernelDistroSpec;
	/** Executor factory override (tests). */
	createExecutor?: (options: UnkernelExecutorOptions) => UnkernelExecutor;
	syncIntervalMs?: number;
}

/**
 * The policy one BMS MCP server's VM boots with: `"deny"` unless the server
 * opted into network access, then the host's effective policy.
 */
export function resolveBmsMcpNetworkPolicy(
	serverNetwork: MCPServerConfig["network"],
	effective: UnkernelNetworkPolicy,
): UnkernelNetworkPolicy {
	return serverNetwork === "allow" ? effective : "deny";
}

export function createBmsMcpHost(options: BmsMcpHostOptions): BmsMcpHost {
	const create = options.createExecutor ?? createUnkernelExecutor;
	const executors = new Map<string, UnkernelExecutor>();
	/** The last config each server spawned with; policy reloads re-resolve from it. */
	const configs = new Map<string, MCPServerConfig>();
	const networkFor = (config: MCPServerConfig): UnkernelNetworkPolicy =>
		resolveBmsMcpNetworkPolicy(config.network ?? "deny", options.networkPolicy?.() ?? "allow");

	const timer = setInterval(() => {
		for (const [name, executor] of executors) {
			if (executor.subprocessCount === 0) continue;
			executor.syncWorkspace().catch((error: unknown) =>
				options.logger.warn("[mcp-bms] workspace sync failed", {
					server: name,
					error: formatError(error),
				}),
			);
		}
	}, options.syncIntervalMs ?? BMS_MCP_WORKSPACE_SYNC_MS);
	(timer as { unref?: () => void }).unref?.();

	const executorFor = async (config: MCPServerConfig): Promise<UnkernelExecutor> => {
		const network = networkFor(config);
		configs.set(config.name, config);
		let executor = executors.get(config.name);
		if (!executor) {
			executor = create({
				clusterFs: options.clusterFs,
				network,
				idleTimeoutMs: BMS_MCP_VM_IDLE_MS,
				...(options.distro && { distro: options.distro }),
			});
			executors.set(config.name, executor);
		} else if (!sameUnkernelNetworkPolicy(executor.network, network)) {
			await executor.setNetwork(network);
		}
		return executor;
	};

	return {
		spawnerFor(config) {
			return async (): Promise<BmsSubprocess> => {
				if (!config.command) throw new Error(`BMS MCP server "${config.name}" has no command`);
				const executor = await executorFor(config);
				return executor.spawn(config.command, config.args ?? [], {
					...(config.cwd && { cwd: config.cwd }),
					...(config.env && { env: config.env }),
					timeoutMs: BMS_MCP_SPAWN_TIMEOUT_MS,
				});
			};
		},
		isWarm(name) {
			return executors.get(name)?.warm ?? false;
		},
		async release(name) {
			const executor = executors.get(name);
			if (!executor) return;
			executors.delete(name);
			configs.delete(name);
			await executor.dispose();
		},
		async applyNetworkPolicy() {
			for (const [name, executor] of executors) {
				const config = configs.get(name);
				if (!config) continue;
				const network = networkFor(config);
				if (sameUnkernelNetworkPolicy(executor.network, network)) continue;
				await executor.setNetwork(network);
				options.logger.info("[mcp-bms] network policy changed", { server: name, network });
			}
		},
		async dispose() {
			clearInterval(timer);
			const all = [...executors.values()];
			executors.clear();
			await Promise.allSettled(all.map((executor) => executor.dispose()));
		},
	};
}
