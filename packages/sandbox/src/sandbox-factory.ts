import type { CommandContext, CommandDefinition } from "./commands";
import {
	type MemoryThresholdResult,
	MemoryTracker,
	wrapWithMemoryTracking,
} from "./memory-tracker";
import {
	createUnkernelExecutor,
	type UnkernelExecutor,
	type UnkernelExecutorOptions,
} from "./unkernel/executor";
import type { MountableFs } from "./vfs";

export interface SandboxConfig {
	clusterFs: MountableFs;
	/** Memory threshold in bytes for the in-memory filesystem. Defaults to 500MB. */
	memoryThresholdBytes?: number;
	/** unkernel executor tuning. */
	unkernel?: Omit<UnkernelExecutorOptions, "clusterFs">;
	/**
	 * Bound command definitions bridged into the guest as host commands
	 * (`/run/kw/bin/<name>`). Used only when `commandContext` is set too.
	 */
	commandDefinitions?: CommandDefinition[];
	commandContext?: CommandContext;
}

export interface Sandbox {
	/**
	 * The unkernel Linux guest that runs every sandbox shell command. On a
	 * runtime without WebAssembly JSPI it is still present and its `exec()`
	 * rejects with `UnkernelUnsupportedError` (see `executor.support`).
	 */
	executor: UnkernelExecutor;
	checkMemoryThreshold: () => MemoryThresholdResult;
	memoryTracker: MemoryTracker;
	/** Stop the warm VM, writing its last changes back to the ClusterFs. */
	dispose: () => Promise<void>;
}

export async function createSandbox(config: SandboxConfig): Promise<Sandbox> {
	const memoryTracker = new MemoryTracker(config.memoryThresholdBytes);
	wrapWithMemoryTracking(config.clusterFs, memoryTracker);

	const executor = createUnkernelExecutor({
		...(config.commandDefinitions && config.commandContext
			? { commandDefinitions: config.commandDefinitions, commandContext: config.commandContext }
			: {}),
		...config.unkernel,
		clusterFs: config.clusterFs,
	});

	return {
		executor,
		checkMemoryThreshold: () => memoryTracker.checkMemoryThreshold(),
		memoryTracker,
		dispose: () => executor.dispose(),
	};
}
