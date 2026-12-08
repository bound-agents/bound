/**
 * BMS-jailed MCP server host (#467): one dedicated unkernel executor (VM) per
 * `transport: "bms"` server, sharing this host's ClusterFs. A dedicated VM
 * gives each server its own network policy and keeps a long-running server
 * from competing with `bms_bash` commands for the shell VM. The VM boots on
 * the first spawn and stops after it idles with no server program running.
 */
import type { BmsSubprocess, BmsSubprocessSpawner, MCPServerConfig } from "@bound/agent";
import {
	createUnkernelExecutor,
	type IFileSystem,
	type UnkernelExecutor,
	type UnkernelExecutorOptions,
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
	dispose(): Promise<void>;
}

export interface BmsMcpHostOptions {
	clusterFs: IFileSystem;
	logger: Pick<Logger, "warn" | "info" | "debug">;
	/** Executor factory override (tests). */
	createExecutor?: (options: UnkernelExecutorOptions) => UnkernelExecutor;
	syncIntervalMs?: number;
}

export function createBmsMcpHost(options: BmsMcpHostOptions): BmsMcpHost {
	const create = options.createExecutor ?? createUnkernelExecutor;
	const executors = new Map<string, UnkernelExecutor>();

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
		const network = config.network ?? "deny";
		let executor = executors.get(config.name);
		if (!executor) {
			executor = create({
				clusterFs: options.clusterFs,
				network,
				idleTimeoutMs: BMS_MCP_VM_IDLE_MS,
			});
			executors.set(config.name, executor);
		} else if (executor.network !== network) {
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
			await executor.dispose();
		},
		async dispose() {
			clearInterval(timer);
			const all = [...executors.values()];
			executors.clear();
			await Promise.allSettled(all.map((executor) => executor.dispose()));
		},
	};
}
