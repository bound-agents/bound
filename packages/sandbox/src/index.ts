export type { McpAppBinding, McpCallRecord } from "@bound/shared";
export {
	advanceBaseline,
	type ClusterFsResult,
	createClusterFs,
	createVfsRehydrator,
	diffWorkspace,
	hydrateWorkspace,
	REFUSAL_CAPTURE_ROOT,
	removeRedactedFiles,
	snapshotWorkspace,
} from "./cluster-fs";

export {
	type CommandContext,
	type CommandDefinition,
	type CommandResult,
	loopContextStorage,
	runCommandDefinition,
} from "./commands";
export { persistWorkspaceChanges, saveWorkspaceEdits } from "./fs-persist";
export { createSandbox, type Sandbox, type SandboxConfig } from "./sandbox-factory";
export {
	claimUnkernelDataDisk,
	ensureUnkernelDataDisk,
	guestDiskFullHint,
	type ResolvedUnkernelDataDisk,
	UNKERNEL_DATA_DISK_MOUNT,
	type UnkernelDataDiskOptions,
} from "./unkernel/data-disk";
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
	clampPtySize,
	createUnkernelExecutor,
	metadataBlockedNotice,
	sameUnkernelNetworkPolicy,
	spawnGuestPty,
	UNKERNEL_GUEST_PATH,
	UNKERNEL_PTY_TERM,
	type UnkernelExecOptions,
	type UnkernelExecResult,
	type UnkernelExecutor,
	type UnkernelExecutorOptions,
	type UnkernelGuestSetup,
	type UnkernelHostAllowlist,
	type UnkernelInternalRoute,
	type UnkernelNetworkPolicy,
	type UnkernelPty,
	type UnkernelPtyOptions,
	type UnkernelSpawnOptions,
	type UnkernelSubprocess,
	type UnkernelSubprocessEnd,
	UnkernelUnsupportedError,
} from "./unkernel/executor";
export { clearGuestLayerStaging } from "./unkernel/guest-layer/guest";
export { GuestLayerStore } from "./unkernel/guest-layer/store";
export {
	GUEST_LAYER_STAGING_MOUNT,
	type GuestLayerRow,
	GuestLayerSync,
	type GuestLayerSyncOptions,
} from "./unkernel/guest-layer/sync";
export {
	fetchGuestLayer,
	type GuestLayerFetchStatus,
	GuestLayerPeerUnavailableError,
	GuestLayerPeerUnsupportedError,
	GuestLayerPrefetcher,
	type GuestLayerRange,
	type GuestLayerRangeReader,
	GuestLayerReadRefusedError,
	heldGuestLayerManifests,
	readGuestLayerObject,
} from "./unkernel/guest-layer/transfer";
export { formatGuestToolLicenses } from "./unkernel/guest-tools";
export type { HostRelayBlockReason } from "./unkernel/host-allowlist-relay";
export {
	bridgeCommandDefinition,
	bridgeCommandDefinitions,
	HOST_COMMAND_ABORT_EXIT_CODE,
	type HostCommandBridgeOptions,
	type HostCommandLimits,
	isValidHostCommandName,
} from "./unkernel/host-commands";
export {
	createUnkernelPtySession,
	type PtyGuestFs,
	type PtyKernelModule,
	type UnkernelPtySession,
	type UnkernelPtySessionOptions,
} from "./unkernel/pty-session";
export {
	createReadOnlyFsMount,
	type ReadOnlyFsMountOptions,
	ReadOnlyMountError,
} from "./unkernel/readonly-fs-mount";
export { hasUnsavedWork, openBaseline } from "./unsaved-edits";
export {
	type BufferEncoding,
	type ByteString,
	type CpOptions,
	type DirentEntry,
	type FileContent,
	type FsStat,
	type IFileSystem,
	InMemoryFs,
	type MkdirOptions,
	MountableFs,
	type MountableFsOptions,
	type ReadFileOptions,
	type RmOptions,
	type WriteFileOptions,
} from "./vfs";
export { asWorkspaceWriter, type WorkspaceAuthor } from "./workspace-writers";
