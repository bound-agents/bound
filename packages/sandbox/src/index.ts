export type { McpAppBinding } from "@bound/shared";
export {
	type ClusterFsResult,
	createClusterFs,
	createVfsRehydrator,
	diffWorkspace,
	hydrateWorkspace,
	snapshotWorkspace,
} from "./cluster-fs";

export {
	type CommandContext,
	type CommandDefinition,
	type CommandResult,
	createDefineCommands,
	loopContextStorage,
} from "./commands";
export { persistWorkspaceChanges } from "./fs-persist";

export {
	createSandbox,
	SANDBOX_DEFENSE_IN_DEPTH,
	type Sandbox,
	type SandboxExecutorKind,
} from "./sandbox-factory";
export {
	type FetchUnkernelDistro,
	type ResolvedUnkernelDistro,
	UNKERNEL_DISTRO_NAMES,
	UnkernelDistroError,
	type UnkernelDistroFallback,
	type UnkernelDistroName,
	type UnkernelDistroSpec,
} from "./unkernel/distro";
export {
	checkUnkernelSupport,
	createUnkernelExecutor,
	type UnkernelExecOptions,
	type UnkernelExecResult,
	type UnkernelExecutor,
	type UnkernelExecutorOptions,
	UnkernelUnsupportedError,
} from "./unkernel/executor";
export {
	bridgeCommandDefinition,
	bridgeCommandDefinitions,
	HOST_COMMAND_ABORT_EXIT_CODE,
	type HostCommandBridgeOptions,
	type HostCommandLimits,
	isValidHostCommandName,
} from "./unkernel/host-commands";
export {
	createReadOnlyFsMount,
	type ReadOnlyFsMountOptions,
	ReadOnlyMountError,
} from "./unkernel/readonly-fs-mount";
