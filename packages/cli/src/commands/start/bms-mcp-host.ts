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
 * wget/curl, apt-get or apk) the agent tested it in. Without it the VMs booted the
 * embedded busybox base system, whose wget cannot fetch over TLS, so the kw
 * shims for `bun`/`node` exited 127 before the server ever started.
 *
 * Runtimes (#817): with `dataDiskDir`, each server VM keeps its guest root's
 * changes on its own host-local data disk (`mcp-<name>.kwdata`), so a runtime
 * installed once stays installed across VM reboots and daemon restarts. A
 * server's declared `runtimes` are checked before every spawn and installed
 * only when missing: the install runs under the host's effective network
 * policy (it fetches the runtime, never the server's code), then the VM
 * reboots under the server's own policy. Once installed, a server boots with
 * no download and no network.
 */
import { rmSync } from "node:fs";
import { join } from "node:path";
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
import {
	BMS_MCP_RUNTIMES,
	type BmsMcpRuntime,
	formatError,
	type Logger,
	printableHost,
} from "@bound/shared";

/** How often a running server's guest writes are synced back to the ClusterFs. */
const BMS_MCP_WORKSPACE_SYNC_MS = 30_000;
/** Limit on VM boot + program start for one spawn. */
const BMS_MCP_SPAWN_TIMEOUT_MS = 120_000;
/** How long a server's VM lingers with no program running. */
const BMS_MCP_VM_IDLE_MS = 60_000;
/** Limit on checking and installing a server's declared runtimes. */
const BMS_MCP_RUNTIME_INSTALL_TIMEOUT_MS = 600_000;

/** Guest directory of the kw installers (`<dir>/bun --version` installs bun). */
const KW_INSTALLER_DIR = "/usr/lib/kw/bin";

/** Host path of server `name`'s data disk under `dir`. */
export function bmsMcpDataDiskPath(dir: string, name: string): string {
	return join(dir, `mcp-${name}.kwdata`);
}

/**
 * Guest script that exits 0 when every runtime resolves on PATH, and 3 (with
 * the missing names on stdout) otherwise. With `install`, installs each
 * missing runtime through its kw installer instead.
 */
export function bmsRuntimeScript(runtimes: readonly string[], install: boolean): string {
	const names = runtimes.filter((r) => /^[a-z]+$/.test(r)).join(" ");
	const missing = install
		? `${KW_INSTALLER_DIR}/$r --version >/dev/null || { echo "installing $r failed" >&2; exit 1; }`
		: "echo $r; m=1";
	return `m=0; for r in ${names}; do command -v $r >/dev/null 2>&1 || { ${missing}; }; done; [ $m = 0 ] || exit 3`;
}

/** Programs a kw installer provides, by the runtime that installs them. */
const RUNTIME_OF_PROGRAM: Record<string, BmsMcpRuntime> = {
	bunx: "bun",
	npm: "node",
	npx: "node",
	uvx: "uv",
};

/**
 * The runtimes a server needs: its declared `runtimes`, plus the one its
 * `command` names (`bun server.js` needs bun), so a server registered before
 * runtimes were declared still gets its runtime installed once.
 */
export function bmsMcpRuntimesFor(config: Pick<MCPServerConfig, "command" | "runtimes">): string[] {
	const out = new Set(config.runtimes ?? []);
	const program = (config.command ?? "").split("/").pop() ?? "";
	const runtime =
		RUNTIME_OF_PROGRAM[program] ??
		((BMS_MCP_RUNTIMES as readonly string[]).includes(program) ? program : undefined);
	if (runtime) out.add(runtime);
	return [...out];
}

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
	/** Host directory holding each server VM's persistent data disk (#817). Absent: guest roots are in memory. */
	dataDiskDir?: string;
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

/** Window over which refused metadata connects are rate-limited in the log. */
const BLOCKED_LOG_WINDOW_MS = 60_000;
/** Warnings logged per server per window; the rest are counted and summarised. */
const BLOCKED_LOG_PER_WINDOW = 3;

/**
 * The `onNetworkBlocked` callback for one server VM: logs a refused cloud
 * metadata connect, at most {@link BLOCKED_LOG_PER_WINDOW} per window. The
 * window's suppressed count is logged once when the next one opens. State is
 * two counters and a timestamp, whatever the guest sends.
 */
export function createBlockedConnectLog(
	logger: Pick<Logger, "warn">,
	server: string,
	now: () => number = Date.now,
): NonNullable<UnkernelExecutorOptions["onNetworkBlocked"]> {
	let windowStart = Number.NEGATIVE_INFINITY;
	let logged = 0;
	let suppressed = 0;
	return (host, port, reason) => {
		if (reason !== "metadata") return;
		const t = now();
		if (t - windowStart >= BLOCKED_LOG_WINDOW_MS) {
			if (suppressed > 0) {
				logger.warn("[mcp-bms] more guest connects blocked by policy", {
					server,
					suppressed,
					reason: "cloud instance metadata address",
				});
			}
			windowStart = t;
			logged = 0;
			suppressed = 0;
		}
		if (logged >= BLOCKED_LOG_PER_WINDOW) {
			suppressed++;
			return;
		}
		logged++;
		logger.warn("[mcp-bms] guest connect blocked by policy", {
			server,
			target: `${printableHost(host)}:${port}`,
			reason: "cloud instance metadata address",
		});
	};
}

export function createBmsMcpHost(options: BmsMcpHostOptions): BmsMcpHost {
	const create = options.createExecutor ?? createUnkernelExecutor;
	const executors = new Map<string, UnkernelExecutor>();
	/** The last config each server spawned with; policy reloads re-resolve from it. */
	const configs = new Map<string, MCPServerConfig>();
	let disposed = false;
	const assertOpen = () => {
		if (disposed) throw new Error("BMS MCP host is disposed");
	};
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
				onNetworkBlocked: createBlockedConnectLog(options.logger, config.name),
				...(options.distro && { distro: options.distro }),
				...(options.dataDiskDir && {
					dataDisk: { path: bmsMcpDataDiskPath(options.dataDiskDir, config.name) },
				}),
			});
			executors.set(config.name, executor);
		} else if (!sameUnkernelNetworkPolicy(executor.network, network)) {
			await executor.setNetwork(network);
		}
		return executor;
	};

	/**
	 * Make sure `config.runtimes` resolve in the server's guest. Checks under
	 * the server's own policy (no network needed once installed); installs the
	 * missing ones under the host's effective policy, then restores the
	 * server's policy, which reboots the VM after the data disk is synced.
	 */
	const ensureRuntimes = async (
		config: MCPServerConfig,
		executor: UnkernelExecutor,
	): Promise<void> => {
		const runtimes = bmsMcpRuntimesFor(config);
		if (runtimes.length === 0) return;
		const limit = { timeoutMs: BMS_MCP_RUNTIME_INSTALL_TIMEOUT_MS };
		const check = await executor.exec(bmsRuntimeScript(runtimes, false), limit);
		assertOpen();
		if (check.exitCode === 0) return;
		if (check.exitCode !== 3) {
			throw new Error(
				`BMS MCP server "${config.name}": runtime check failed (exit ${check.exitCode}): ${check.stderr.trim()}`,
			);
		}
		const serverNetwork = networkFor(config);
		const installNetwork = options.networkPolicy?.() ?? "allow";
		options.logger.info("[mcp-bms] installing declared runtimes", {
			server: config.name,
			missing: check.stdout.trim().split(/\s+/),
		});
		await executor.setNetwork(installNetwork);
		try {
			assertOpen();
			const install = await executor.exec(bmsRuntimeScript(runtimes, true), limit);
			if (install.exitCode !== 0) {
				throw new Error(
					`BMS MCP server "${config.name}": installing runtimes ${runtimes.join(", ")} failed (exit ${install.exitCode}): ${install.stderr.trim()}`,
				);
			}
		} finally {
			if (!disposed) await executor.setNetwork(serverNetwork);
		}
	};

	return {
		spawnerFor(config) {
			return async (): Promise<BmsSubprocess> => {
				assertOpen();
				if (!config.command) throw new Error(`BMS MCP server "${config.name}" has no command`);
				const executor = await executorFor(config);
				assertOpen();
				await ensureRuntimes(config, executor);
				assertOpen();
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
			// A removed server's installed runtimes go with it.
			if (options.dataDiskDir) {
				rmSync(bmsMcpDataDiskPath(options.dataDiskDir, name), { force: true });
			}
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
			disposed = true;
			clearInterval(timer);
			const all = [...executors.values()];
			executors.clear();
			configs.clear();
			await Promise.allSettled(all.map((executor) => executor.dispose()));
		},
	};
}
