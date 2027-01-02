/**
 * Bound's sandbox shell, backed by unkernel (Linux compiled to WebAssembly,
 * aarch64 userland on an emulated CPU; https://github.com/pithings/unkernel).
 * `createSandbox()` builds one per process; every `bms_bash` command runs in
 * its real Linux guest.
 *
 * Warm VM lifecycle:
 * - The first `exec()` boots one kernel and stages `/home/user` and `/tmp`
 *   from the ClusterFs into in-memory 9p mounts. Later `exec()` calls reuse
 *   that VM (a few ms each instead of a cold boot).
 * - Calls are serialized: one command runs on the VM at a time, and idle
 *   teardown and `dispose()` queue behind a running command.
 * - Before each warm command, only the paths the host changed since the last
 *   sync are applied to the guest mounts; when anything was applied, the
 *   guest drops its 9p dentry/inode/page caches so the command reads the new
 *   bytes rather than the mount's cached copy (`cache=loose`,
 *   `metatimeout=1000`). After the command, only the paths the guest changed
 *   are written back to the ClusterFs.
 * - An idle VM is stopped after `idleTimeoutMs` (unref'd timer) and the next
 *   `exec()` boots a fresh one. `dispose()` stops it explicitly.
 * - A command that times out, is aborted, or fails to run, and a VM that
 *   exits on its own, tears the VM down; the next `exec()` boots fresh.
 *
 * Containment:
 * - Network follows `network`: `"deny"` (the default) never passes `net`, so
 *   the guest has only `lo`; `"allow"` and `{ allowedHosts }` give it an
 *   `eth0` over the `wisp` backend, pointed at a per-VM relay on this thread
 *   (`host-allowlist-relay.ts`) that admits every name or only the listed
 *   ones, and refuses connects that resolve to this host's own addresses or
 *   to a cloud instance metadata endpoint (under every policy).
 * - A fixed guest memory size (`memoryMiB`, bounded), one CPU, no JIT, no
 *   disks, no display/sound/USB/serial devices.
 * - Host commands are only the ones the owner registers (`commands`,
 *   `commandDefinitions`, `addCommand()`): Bound's MCP bridge commands linked
 *   at `/run/kw/bin/<name>` through `host-commands.ts`, with stdin/output
 *   caps. They are re-applied to every fresh VM, so a reboot after idle or
 *   watchdog teardown keeps them.
 * - `readOnlyMounts` (e.g. MCP resources at `/mcp`) are served by
 *   `readonly-fs-mount.ts` with `{ readOnly: true }`; they are never part of
 *   the write-back set.
 * - The kernel runs in a worker thread; a per-command wall-clock watchdog
 *   calls `stop()`, which terminates the worker. A guest stuck in a kernel
 *   livelock (pithings/unkernel#6) cannot block teardown, because the worker
 *   is killed from this thread rather than asked to exit.
 * - The executor boots on any host whose runtime provides WebAssembly JSPI
 *   (`WebAssembly.Suspending` / `WebAssembly.promising`); the guest CPU is
 *   emulated, so the host OS and architecture do not matter. Without JSPI
 *   `exec()` rejects with {@link UnkernelUnsupportedError}.
 *
 * Root filesystem:
 * - By default the guest runs the base system embedded in `unkernel.wasm`
 *   (busybox and the kw tools), which needs no download. `distro` selects a
 *   read-only distro image instead (see `./distro`), mounted under an
 *   in-memory overlay, so the image never changes and every boot starts from
 *   it. The image is resolved (and, for a named image, fetched) once per
 *   executor, before the first boot's watchdog starts, and reused by later
 *   boots. A resolution failure rejects `exec()`.
 * - Distro images run programs as `user` by default; the executor runs the
 *   prelude and command as root on every root filesystem, because the `/tmp`
 *   bind mount and the cache drop need it (the base system's default user is
 *   root already).
 * - `dataDisk` (#817) attaches a host-local ext4 image labelled `kwdata`
 *   (see `./data-disk`) to image boots; unkernel then keeps the overlay's
 *   upper layer on it, so package installs (`apt-get`/`apk`) and runtime installs survive reboots.
 *   Teardown asks the guest to sync before stopping it.
 * - On image boots, programs get {@link UNKERNEL_GUEST_PATH}, which leaves
 *   out the kw first-call download shims (`/usr/lib/kw/bin`): a runtime is
 *   installed explicitly (`/usr/lib/kw/bin/bun --version`) and stays
 *   installed on the data disk.
 */

import { cloudMetadataEndpoint, printableHost } from "@bound/shared";
import type { HostCommand } from "unkernel";
import { type CommandContext, type CommandDefinition, loopContextStorage } from "../commands";
import type { IFileSystem } from "../vfs";
import { loadUnkernelKernel } from "./assets";
import { protectGuestCaptures } from "./capture-mount";
import {
	createUnkernelDataDiskFromTemplate,
	ensureUnkernelDataDisk,
	guestDiskFullHint,
	type ResolvedUnkernelDataDisk,
	type UnkernelDataDiskOptions,
} from "./data-disk";
import {
	type FetchUnkernelDistro,
	type ResolvedUnkernelDistro,
	resolveUnkernelDistro,
	type UnkernelDistroFallback,
	type UnkernelDistroSpec,
	validateUnkernelDistroSpec,
} from "./distro";
import { guestLayerStagingQuota, stagingQuotaFs } from "./guest-layer/staging-quota";
import {
	GUEST_LAYER_STAGING_MOUNT,
	type GuestLayerSync,
	type GuestLayerVm,
} from "./guest-layer/sync";
import {
	GUEST_TOOLS_DIR,
	type GuestToolSet,
	loadGuestTools,
	populateGuestTools,
	warnMissingGuestTools,
} from "./guest-tools";
import {
	type HostAllowlistRelay,
	type HostRelayBlockReason,
	type HostRelayInternalRoute,
	startHostAllowlistRelay,
} from "./host-allowlist-relay";
import {
	assertValidHostCommandName,
	bridgeCommandDefinition,
	bridgeCommandDefinitions,
	type HostCommandLimits,
} from "./host-commands";
import { createReadOnlyFsMount } from "./readonly-fs-mount";
import {
	type GuestTreeFs,
	readGuestTree,
	stageTreeIntoGuest,
	syncHostTreeIntoGuest,
	type TreeManifest,
	writeGuestTreeBack,
} from "./workspace-bridge";

/** Longest a stopping VM waits for its guest layer capture (#817); a cut-short capture reruns at the next stop. */
const GUEST_LAYER_CAPTURE_WAIT_MS = 120_000;
/** First bound on applying a layer before a command (debian's 23 MB layer took 37 s). */
const GUEST_LAYER_APPLY_WAIT_MS = 120_000;
/** The bound grows fourfold after each expiry, up to this. */
const GUEST_LAYER_APPLY_WAIT_MAX_MS = 30 * 60_000;

/** ClusterFs subtrees mounted into the guest and kept in sync with it. */
const UNKERNEL_SYNCED_ROOTS = ["/home/user", "/tmp"] as const;

/**
 * The guest's `/tmp` is a tmpfs mount point before any 9p mount lands, so the
 * ClusterFs `/tmp` is mounted at a staging path and bind-mounted over `/tmp`
 * by {@link GUEST_PRELUDE}. `/home/user` mounts in place. unkernel creates
 * both mount points and mounts them through its guest agent once init has
 * run, so a distro init that mounts its own tmpfs on `/run` or `/tmp` does so
 * first and cannot hide them.
 */
const TMP_STAGING_MOUNT = "/run/bound/tmp";

function guestMountPoint(root: (typeof UNKERNEL_SYNCED_ROOTS)[number]): string {
	return root === "/tmp" ? TMP_STAGING_MOUNT : root;
}

/**
 * Runs as `sh -c GUEST_PRELUDE sh <command> <cwd> <host-changed>`: bind the
 * synced `/tmp` over the guest tmpfs unless an earlier command on this VM
 * already did, drop the guest's file caches when the host changed the
 * mounts since the last command, enter the working directory (after the
 * bind, so a cwd under `/tmp` sees the synced tree), then run the command.
 *
 * The synced `/tmp` stores every file as the workspace user, so apt's `_apt`
 * sandbox user cannot read the signature files it fetches there and every
 * `apt-get update` index fails. Unless the command sets its own APT_CONFIG,
 * apt reads `/run/bound/apt.conf`, which runs those steps as root. It lives
 * under `/run`, which the guest root layer never captures or replicates; the
 * `apt.conf.d` parts are still read.
 */
const GUEST_PRELUDE = `grep -qs '^[^ ]* /tmp 9p ' /proc/mounts || mount -o bind ${TMP_STAGING_MOUNT} /tmp || exit 125
[ -n "$APT_CONFIG" ] || { [ -e /run/bound/apt.conf ] || { printf 'APT::Sandbox::User "root";\\n' > /run/bound/apt.conf; } 2>/dev/null; [ -e /run/bound/apt.conf ] && export APT_CONFIG=/run/bound/apt.conf; }
[ "$3" = 1 ] && echo 3 > /proc/sys/vm/drop_caches
cd "$2" || exit 1
exec sh -c "$1"`;

/**
 * unkernel's default PATH for root, the same on the embedded base system and
 * on distro images (read from live guests; the guest-tools live test checks
 * it against a fresh boot of each).
 */
const UNKERNEL_DEFAULT_ROOT_PATH =
	"/run/kw/bin:/root/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/usr/lib/kw/bin";

/**
 * PATH for programs on distro images: unkernel's default PATH without
 * `/usr/lib/kw/bin`, whose kw shims download a runtime on first call (#817),
 * plus the guest baseline (#1030) last, so a tool the image installs wins.
 */
export const UNKERNEL_GUEST_PATH = `${UNKERNEL_DEFAULT_ROOT_PATH.split(":")
	.filter((dir) => dir !== "/usr/lib/kw/bin")
	.join(":")}:${GUEST_TOOLS_DIR}`;

/**
 * PATH on the embedded base system: unkernel's default PATH, every entry in
 * its order, plus the guest baseline (#1030) last.
 */
export const UNKERNEL_BUILTIN_PATH = `${UNKERNEL_DEFAULT_ROOT_PATH}:${GUEST_TOOLS_DIR}`;

/** The guest PATH for a boot on `distro` (`null`: the embedded base system). */
function guestPathFor(distro: ResolvedUnkernelDistro | null): string {
	return distro ? UNKERNEL_GUEST_PATH : UNKERNEL_BUILTIN_PATH;
}

/** How long teardown waits for the guest to sync its disks before stopping it. */
const DATA_DISK_SYNC_WAIT_MS = 5_000;
/** Limit on one run of the guest setup script (package and runtime installs). */
const GUEST_SETUP_TIMEOUT_MS = 600_000;

/**
 * A setup script the executor runs on a distro VM before its first command
 * (#817), and again whenever `key` changes. `key` identifies the script's
 * content, so an unchanged declaration never reruns on a warm VM.
 */
export interface UnkernelGuestSetup {
	key: string;
	script: string;
	/** First words of the warning appended to a command's stderr when the script fails. */
	failureNote?: string;
}

const UNKERNEL_DEFAULT_MEMORY_MIB = 256;
const UNKERNEL_MIN_MEMORY_MIB = 64;
const UNKERNEL_MAX_MEMORY_MIB = 4096;
const UNKERNEL_DEFAULT_TIMEOUT_MS = 60_000;
const UNKERNEL_DEFAULT_IDLE_TIMEOUT_MS = 5 * 60_000;
const UNKERNEL_DEFAULT_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const ONE_DAY_MS = 24 * 60 * 60 * 1000;
/** Exit status of a command the watchdog killed (matches coreutils `timeout`). */
export const UNKERNEL_TIMEOUT_EXIT_CODE = 124;
/** Exit status of a command cancelled through its AbortSignal. */
const UNKERNEL_ABORT_EXIT_CODE = 130;
/** How long teardown waits for the VM to report its exit after `stop()`. */
const TEARDOWN_WAIT_MS = 5_000;

export type UnkernelSupport =
	{ supported: true; target: string } | { supported: false; target: string; reason: string };

/**
 * Guest networking: `"deny"` boots with no network device, `"allow"` with one
 * whose TCP connections reach any external host, and `{ allowedHosts }` with
 * one whose TCP connections reach only the listed host names (#551). Neither
 * reaches this host's own addresses; only internal routes do.
 */
export type UnkernelNetworkPolicy = "allow" | "deny" | UnkernelHostAllowlist;

export interface UnkernelHostAllowlist {
	/** Host names (`a.example`) and `*.example` subdomain wildcards; never URLs. */
	readonly allowedHosts: readonly string[];
}

/** Whether two policies boot the same guest network. */
export function sameUnkernelNetworkPolicy(
	a: UnkernelNetworkPolicy,
	b: UnkernelNetworkPolicy,
): boolean {
	if (typeof a === "string" || typeof b === "string") return a === b;
	const left = [...new Set(a.allowedHosts)].sort();
	const right = [...new Set(b.allowedHosts)].sort();
	return left.length === right.length && left.every((host, i) => host === right[i]);
}

/** The `net` spec a relayed guest boots with: wisp to the VM's relay. */
function allowlistNetSpec(relay: HostAllowlistRelay) {
	return { kind: "net", backend: { kind: "wisp", servers: relay.url } } as const;
}

/**
 * A host-side service the guest reaches by a fixed `(host, port)` name (#615),
 * e.g. `bound:80` for the Responses-only internal listener. Routed through the
 * Wisp relay under every network policy, including `"deny"`.
 */
export type UnkernelInternalRoute = HostRelayInternalRoute;

export class UnkernelUnsupportedError extends Error {
	readonly code = "UNKERNEL_UNSUPPORTED";
	readonly target: string;
	constructor(target: string, reason: string) {
		super(`unkernel executor is unavailable on ${target}: ${reason}`);
		this.name = "UnkernelUnsupportedError";
		this.target = target;
	}
}

/**
 * Whether this host can boot unkernel. The only requirement is WebAssembly
 * JSPI (`WebAssembly.Suspending` / `WebAssembly.promising`); the guest's
 * aarch64 CPU is emulated, so any host OS and architecture qualifies.
 * `platform` and `arch` only format the reported `target`.
 */
export function checkUnkernelSupport(
	platform: string = process.platform,
	arch: string = process.arch,
): UnkernelSupport {
	const target = `${platform}-${arch}`;
	const wasm = WebAssembly as unknown as Record<string, unknown>;
	if (typeof wasm.Suspending !== "function" || typeof wasm.promising !== "function") {
		return { supported: false, target, reason: "the runtime lacks WebAssembly JSPI" };
	}
	return { supported: true, target };
}

export interface UnkernelExecutorOptions {
	/** The ClusterFs `/home/user` and `/tmp` are synced with. */
	clusterFs: IFileSystem;
	/** Guest memory in MiB, fixed per boot. Default 256, bounded to [64, 4096]. */
	memoryMiB?: number;
	/** Default per-command wall-clock limit in ms. Default 60000. */
	timeoutMs?: number;
	/**
	 * How long a warm VM may sit idle before it is stopped, in ms; the next
	 * `exec()` boots a fresh one. `0` stops the VM after every command.
	 * Default 300000 (5 minutes). The timer is unref'd.
	 */
	idleTimeoutMs?: number;
	/** Most bytes each of stdout and stderr may hold before the guest program is killed. Default 8 MiB. */
	maxOutputBytes?: number;
	/** Run the kernel on a worker thread (default true; the watchdog relies on it to kill a livelocked guest). */
	worker?: boolean;
	/**
	 * Guest networking. `"deny"` (default): no network device, only loopback.
	 * `"allow"`: an `eth0` whose TCP connections reach any external host.
	 * `{ allowedHosts }`: an `eth0` whose TCP connections reach only those host
	 * names. Both refuse UDP and every address of this host itself.
	 */
	network?: UnkernelNetworkPolicy;
	/** Override the platform/arch reported in `support.target` (tests). */
	platform?: string;
	arch?: string;
	/** Kernel image path override (tests); defaults to the embedded `unkernel.wasm`. */
	kernelPath?: string;
	/** Root filesystem. Default `{ kind: "builtin" }`: the embedded base system. */
	distro?: UnkernelDistroSpec;
	/** `fetchDistro` override for `named` distros (tests); defaults to unkernel's. */
	fetchDistro?: FetchUnkernelDistro;
	/**
	 * Persistent data disk for the guest root's changes (#817), attached to
	 * distro-image boots only; created from the kernel's template when the
	 * file is missing. One image must back at most one running VM.
	 */
	dataDisk?: UnkernelDataDiskOptions;
	/** Module loader override (tests); lets unit tests exercise exec/watchdog/error paths without booting a guest. */
	loadModule?: () => Promise<UnkernelModule>;
	/** Raw unkernel host commands, by name, linked into every VM this executor boots. */
	commands?: Record<string, HostCommand>;
	/**
	 * Bound command definitions (MCP bridge commands) bridged into host commands
	 * through `host-commands.ts`; requires `commandContext`. A definition replaces
	 * a raw `commands` entry of the same name.
	 */
	commandDefinitions?: CommandDefinition[];
	commandContext?: CommandContext;
	/** Stdin/output caps for bridged command definitions. */
	hostCommandLimits?: HostCommandLimits;
	/**
	 * Read-only filesystems mounted into the guest at boot, by guest path (e.g.
	 * `{ "/mcp": mcpResourceFs }`). Served over 9p with `readOnly: true`; the
	 * guest's writes fail with EROFS and nothing is written back.
	 */
	readOnlyMounts?: Record<string, IFileSystem>;
	/**
	 * Host-side services the guest reaches by name (#615), read at each boot.
	 * When any route is present the guest's network always goes through the
	 * Wisp relay: `"deny"` boots with an empty external allowlist plus the
	 * routes, `{ allowedHosts }` with that list plus the routes, and `"allow"`
	 * with every external name admitted plus the routes (TCP only).
	 */
	internalRoutes?: () => readonly UnkernelInternalRoute[];
	/**
	 * Guest setup (#817), read before every `exec()` on a distro VM: returns
	 * the script that reinstalls the replicated install declaration, or `null`
	 * when there is nothing to install. It runs as root under the executor's
	 * network policy, once per boot and key; a failure is reported on the
	 * command's stderr and does not stop the command.
	 */
	guestSetup?: () => UnkernelGuestSetup | null;
	/** Independent setup watchdog in milliseconds (default 600,000). */
	guestSetupTimeoutMs?: number;
	/** Guest baseline tools loader override (tests); defaults to the staged, pin-checked set (#1030). */
	guestTools?: () => GuestToolSet;
	/** Receives the once-per-tool-set warning that pinned baseline tools are not staged; default: the host log. */
	onGuestToolsMissing?: (message: string) => void;
	/**
	 * Guest root layer replication (#817) for named-distro boots with a data
	 * disk: the staging directory is mounted at `/run/bound/layer`, a layer the
	 * cluster published is applied before a command, and the layer is captured
	 * and published when the VM stops.
	 */
	guestLayer?: {
		sync: GuestLayerSync;
		stagingDir: string;
		captureWaitMs?: number;
		/** First bound on taking in a layer before a command; grows after each expiry. */
		applyWaitMs?: number;
	};
	/**
	 * Called for each guest connect the network relay refuses, with the name or
	 * address the guest asked for, the port, and why. A refused cloud metadata
	 * address is also reported on the running command's stderr.
	 */
	onNetworkBlocked?: (host: string, port: number, reason: HostRelayBlockReason) => void;
	/** Called once when a `named` distro with `offlineFallback` boots its alternate or the base system instead. */
	onDistroFallback?: (fallback: UnkernelDistroFallback) => void;
}

/** Most distinct metadata endpoints one exec's stderr names; the rest are counted. */
const METADATA_NOTICE_CAP = 4;

/** The stderr line a command gets when the relay refused a cloud metadata connect. */
export function metadataBlockedNotice(host: string, port: number): string {
	return `unkernel: connection to ${printableHost(host)}:${port} blocked by policy: cloud instance metadata addresses are never reachable from the sandbox`;
}

export interface UnkernelExecOptions {
	/** Observes decoded command output (not setup or bootstrap output). */
	onOutput?: (stream: "stdout" | "stderr", text: string) => void;
	/** Working directory in the guest. Default `/home/user`. */
	cwd?: string;
	/**
	 * Extra environment variables, applied over the guest's fixed environment.
	 * A `PATH` here replaces the guest PATH, so it hides the baseline tools at
	 * `/run/bound/bin` unless it lists that directory.
	 */
	env?: Record<string, string>;
	/** Bytes (or UTF-8 text) on stdin, then EOF. */
	stdin?: string | Uint8Array;
	/** Per-call wall-clock limit in ms; overrides the executor default. */
	timeoutMs?: number;
	/** Cancels the command and tears the VM down. */
	signal?: AbortSignal;
}

export interface UnkernelExecResult {
	stdout: string;
	stderr: string;
	exitCode: number;
	/** The watchdog killed the VM. */
	timedOut: boolean;
	/** The AbortSignal cancelled the command. */
	aborted: boolean;
}

export interface UnkernelExecutor {
	readonly kind: "unkernel";
	readonly support: UnkernelSupport;
	/** `"deny"`: no network device. `"allow"`: the host's network. `{ allowedHosts }`: those names only. */
	readonly network: UnkernelNetworkPolicy;
	/**
	 * Change the network policy for every later boot. A warm VM booted under
	 * the old policy is stopped once the running command (if any) finishes,
	 * writing its last changes back, so the next `exec()` boots under the new
	 * policy. Setting the current policy is a no-op.
	 */
	setNetwork(policy: UnkernelNetworkPolicy): Promise<void>;
	readonly memoryMiB: number;
	readonly timeoutMs: number;
	readonly idleTimeoutMs: number;
	/** How many VMs this executor has booted. */
	readonly bootCount: number;
	/** Whether a warm VM is running now. */
	readonly warm: boolean;
	/**
	 * The distro image the last boot mounted as its root, or `null` for the
	 * embedded base system (also before the first boot).
	 */
	readonly activeDistro: ResolvedUnkernelDistro | null;
	/** Set when a `named` distro with `offlineFallback` booted the base system instead. */
	readonly distroFallback: UnkernelDistroFallback | null;
	/** The data disk the last boot attached, or `null` (none configured, or a base-system boot). */
	readonly activeDataDisk: ResolvedUnkernelDataDisk | null;
	/**
	 * The configured root image, resolved (and fetched) the way the next boot
	 * resolves it, without booting: `null` for the embedded base system,
	 * including an `offlineFallback` boot. Resolved once per executor; a
	 * failed resolution rejects and is retried by the next call.
	 */
	resolveDistro(signal?: AbortSignal): Promise<ResolvedUnkernelDistro | null>;
	exec(command: string, options?: UnkernelExecOptions): Promise<UnkernelExecResult>;
	/**
	 * Stop the warm VM, if any, after the running command (if any) finishes,
	 * writing the guest's last changes back to the ClusterFs. A later `exec()`
	 * boots a fresh VM. A running VM keeps the host process alive, so
	 * long-lived owners call this on shutdown.
	 */
	dispose(): Promise<void>;
	/** The host commands registered now, applied to the warm VM and every later boot. */
	readonly commandNames: readonly string[];
	/**
	 * Register a host command (a Bound definition bridged with `context`, or a
	 * raw unkernel handler). Applied to a warm VM at once, without a reboot.
	 */
	addCommand(def: CommandDefinition, context: CommandContext): Promise<void>;
	addCommand(name: string, handler: HostCommand): Promise<void>;
	/** Unregister a host command and remove its link from a warm VM. */
	removeCommand(name: string): Promise<void>;
	/** Replace every registered command with `definitions` (e.g. after an MCP hot reload). */
	syncCommands(definitions: CommandDefinition[], context: CommandContext): Promise<void>;
	/**
	 * Run `file` with `args` in the guest on stdin/stdout/stderr pipes, booting
	 * the VM (with `/home/user` and `/tmp` staged) when none is warm. The VM
	 * stays up while any spawned program runs; when one ends, the guest's
	 * writes are synced back to the ClusterFs and the idle timer restarts once
	 * none is left. Rejects when the VM cannot boot, `cwd` does not exist, or
	 * the program cannot start.
	 */
	spawn(
		file: string,
		args?: readonly string[],
		options?: UnkernelSpawnOptions,
	): Promise<UnkernelSubprocess>;
	/** Spawned guest programs still running. */
	readonly subprocessCount: number;
	/** Cloud metadata refusals held for the running exec()'s stderr; 0 between execs. */
	readonly pendingNetworkNotices: number;
	/** Write the warm guest's changes back to the ClusterFs now. */
	syncWorkspace(): Promise<void>;
}

export interface UnkernelSpawnOptions {
	/** Working directory in the guest. Default `/home/user`. */
	cwd?: string;
	/**
	 * Extra environment variables for the program. A `PATH` here replaces the
	 * guest PATH, so it hides the baseline tools at `/run/bound/bin` unless it
	 * lists that directory.
	 */
	env?: Record<string, string>;
	/** Limit on boot + spawn in ms; overrides the executor default. Not a limit on the program's run. */
	timeoutMs?: number;
	/** Cancels a spawn that has not started yet. */
	signal?: AbortSignal;
}

/** How a spawned guest program ended. */
export type UnkernelSubprocessEnd =
	| { kind: "exit"; exitCode: number }
	| { kind: "signal"; exitCode: null; signal: number }
	| { kind: "closed"; exitCode: null }
	| { kind: "lost"; exitCode: null; message?: string };

/** A guest program on pipes started by {@link UnkernelExecutor.spawn}. */
export interface UnkernelSubprocess {
	readonly pid: number;
	/** The program's stdin; close() sends EOF. */
	readonly stdin: WritableStream<Uint8Array | string>;
	/** stdout and stderr share one connection: read both (or cancel one). */
	readonly stdout: ReadableStream<Uint8Array>;
	readonly stderr: ReadableStream<Uint8Array>;
	/** Send a signal (default SIGTERM). */
	kill(signal?: string): void;
	/** Hang up: the program's process group gets SIGHUP. */
	close(): Promise<void>;
	readonly ended: Promise<UnkernelSubprocessEnd>;
}

/** TERM every interactive guest pty runs with. */
export const UNKERNEL_PTY_TERM = "xterm-256color";
const UNKERNEL_PTY_MAX_COLS = 1000;
const UNKERNEL_PTY_MAX_ROWS = 500;

/** What {@link spawnGuestPty} takes. */
export interface UnkernelPtyOptions {
	/** Working directory in the guest. Default `/home/user`. */
	cwd?: string;
	/** Extra environment, applied over the guest defaults (TERM included). */
	env?: Record<string, string>;
	/** Window size. Default 80 by 24; bounded to [1, 1000] x [1, 500]. */
	cols?: number;
	rows?: number;
	/** Guest user; distro images default to `user`. */
	user?: string;
	/** Cancels a spawn that has not started yet. */
	signal?: AbortSignal;
}

/**
 * A guest program on its own pty (unkernel `KernelHandle.spawn()` with
 * `pty: true`). `output` is a pull stream: keep reading it, or the guest
 * program blocks once the vsock window fills.
 */
export interface UnkernelPty {
	readonly pid: number;
	/** The size last set (spawn, then `resize()`). */
	readonly cols: number;
	readonly rows: number;
	/** What the pty prints. */
	readonly output: ReadableStream<Uint8Array>;
	/** Type into the pty (strings are UTF-8). */
	write(data: Uint8Array | string): Promise<void>;
	/** Set the window size; the foreground process gets SIGWINCH. */
	resize(cols: number, rows: number): void;
	/** Send a signal (default SIGHUP). */
	kill(signal?: string): void;
	/** Hang up the session. */
	close(): Promise<void>;
	readonly ended: Promise<UnkernelSubprocessEnd>;
}

/** The slice of unkernel's `Pty` the PTY API drives. */
interface GuestPty {
	readonly pid: number;
	readonly cols: number;
	readonly rows: number;
	readonly output: ReadableStream<Uint8Array>;
	write(data: Uint8Array | string): Promise<void>;
	resize(cols: number, rows: number): void;
	kill(signal?: string): void;
	close(): Promise<void>;
	readonly ended: Promise<{ type: string; code?: number; signal?: number }>;
}

/** `KernelHandle.spawn` with `pty: true`. */
export interface GuestPtySpawner {
	spawn(
		file: string | undefined,
		args: readonly string[] | undefined,
		opts: {
			pty: true;
			cols: number;
			rows: number;
			term: string;
			cwd?: string;
			env?: Record<string, string>;
			signal?: AbortSignal;
			user?: string;
		},
	): Promise<GuestPty>;
}

/** Clamp a window size to integers the guest's `struct winsize` accepts. */
export function clampPtySize(cols: number, rows: number): { cols: number; rows: number } {
	const clamp = (value: number, max: number, fallback: number): number =>
		Number.isFinite(value) ? Math.min(max, Math.max(1, Math.trunc(value))) : fallback;
	return {
		cols: clamp(cols, UNKERNEL_PTY_MAX_COLS, 80),
		rows: clamp(rows, UNKERNEL_PTY_MAX_ROWS, 24),
	};
}

/**
 * Start `file` (or the guest user's login shell when undefined) on a new pty
 * in `vm`, with TERM {@link UNKERNEL_PTY_TERM}. The pipe-based
 * {@link UnkernelExecutor.spawn} is unaffected; this is the explicit PTY
 * lifecycle API interactive terminals use.
 */
export async function spawnGuestPty(
	vm: GuestPtySpawner,
	file: string | undefined,
	args: readonly string[] | undefined,
	options: UnkernelPtyOptions = {},
): Promise<UnkernelPty> {
	const size = clampPtySize(options.cols ?? 80, options.rows ?? 24);
	const raw = await vm.spawn(file, args, {
		pty: true,
		...size,
		term: UNKERNEL_PTY_TERM,
		cwd: options.cwd ?? "/home/user",
		...(options.env && { env: options.env }),
		...(options.signal && { signal: options.signal }),
		...(options.user && { user: options.user }),
	});
	const ended = raw.ended.then(toSubprocessEnd, (error: unknown) => ({
		kind: "lost" as const,
		exitCode: null,
		message: errorMessage(error),
	}));
	let current = { cols: raw.cols ?? size.cols, rows: raw.rows ?? size.rows };
	return {
		pid: raw.pid,
		get cols() {
			return current.cols;
		},
		get rows() {
			return current.rows;
		},
		output: raw.output,
		write: (data) => raw.write(data),
		resize: (cols, rows) => {
			const next = clampPtySize(cols, rows);
			if (next.cols === current.cols && next.rows === current.rows) return;
			current = next;
			raw.resize(next.cols, next.rows);
		},
		kill: (signal) => raw.kill(signal),
		close: () => raw.close(),
		ended,
	};
}

/** The slice of unkernel's `Subprocess` the executor drives. */
interface GuestSubprocess {
	readonly pid: number;
	readonly stdin: WritableStream<Uint8Array | string>;
	readonly stdout: ReadableStream<Uint8Array>;
	readonly stderr: ReadableStream<Uint8Array>;
	kill(signal?: string): void;
	close(): Promise<void>;
	readonly ended: Promise<{ type: string; code?: number; signal?: number }>;
}

/** `KernelHandle.spawn` with `pty: false`. */
interface GuestSpawner {
	spawn(
		file: string,
		args: readonly string[],
		opts: {
			pty: false;
			cwd?: string;
			env?: Record<string, string>;
			signal?: AbortSignal;
			user?: string;
		},
	): Promise<GuestSubprocess>;
}

function toSubprocessEnd(end: {
	type: string;
	code?: number;
	signal?: number;
}): UnkernelSubprocessEnd {
	if (end.type === "exit" && typeof end.code === "number")
		return { kind: "exit", exitCode: end.code };
	if (end.type === "signal" && typeof end.signal === "number") {
		return { kind: "signal", exitCode: null, signal: end.signal };
	}
	if (end.type === "closed") return { kind: "closed", exitCode: null };
	return { kind: "lost", exitCode: null };
}

type UnkernelModule = typeof import("unkernel");
type KernelHandle = Awaited<ReturnType<UnkernelModule["createKernel"]>>;

let unkernelModule: Promise<UnkernelModule> | null = null;

/** Loaded lazily so processes that never run a command never evaluate unkernel's ~2 MB of JS. */
function loadUnkernel(): Promise<UnkernelModule> {
	unkernelModule ??= import("unkernel");
	return unkernelModule;
}

function validatePositiveInt(name: string, value: number, min: number, max: number): number {
	if (!Number.isInteger(value) || value < min || value > max) {
		throw new RangeError(`unkernel ${name} must be an integer in [${min}, ${max}], got ${value}`);
	}
	return value;
}

const NETWORK_POLICY_ERROR =
	'unkernel network must be "allow", "deny", or { allowedHosts: string[] }';

function validateNetworkPolicy(value: unknown): UnkernelNetworkPolicy {
	if (value === undefined) return "deny";
	if (value === "allow" || value === "deny") return value;
	if (value && typeof value === "object") {
		const hosts = (value as { allowedHosts?: unknown }).allowedHosts;
		if (
			Array.isArray(hosts) &&
			hosts.length > 0 &&
			hosts.every((h) => typeof h === "string" && h.trim().length > 0)
		) {
			return Object.freeze({ allowedHosts: Object.freeze([...(hosts as string[])]) });
		}
	}
	throw new TypeError(`${NETWORK_POLICY_ERROR}, got ${JSON.stringify(value) ?? String(value)}`);
}

function delay<T>(ms: number, value: T): { promise: Promise<T>; cancel: () => void } {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const promise = new Promise<T>((resolve) => {
		timer = setTimeout(() => resolve(value), ms);
	});
	return { promise, cancel: () => clearTimeout(timer) };
}

type Outcome =
	| { kind: "done"; stdout: string; stderr: string; exitCode: number }
	| { kind: "error"; message: string }
	| { kind: "timeout" }
	| { kind: "aborted" };

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

type GuestMemoryFs = InstanceType<UnkernelModule["MemoryFs"]>;

interface WarmMount {
	root: string;
	guest: GuestMemoryFs & GuestTreeFs;
	/** What guest and ClusterFs held in common after the last sync. */
	synced: TreeManifest;
	/** The guest changed this mount since the last write-back. */
	dirty: boolean;
	unsubscribe: () => void;
}

interface WarmVm {
	vm: KernelHandle;
	mounts: WarmMount[];
	/** The distro image this VM booted, or `null` for the base system. */
	distro: ResolvedUnkernelDistro | null;
	/** The persistent data disk this VM booted with, if any. */
	dataDisk: ResolvedUnkernelDataDisk | null;
	/** The network policy this VM booted with. */
	network: UnkernelNetworkPolicy;
	/** The allowlist relay this VM's network goes through, if any; closed with the VM. */
	relay: HostAllowlistRelay | null;
	/** Settles with an error outcome if the VM exits while not being stopped. */
	died: Promise<Outcome>;
	dead: boolean;
	stopping: boolean;
	/** The guest setup key this VM last ran ({@link UnkernelExecutorOptions.guestSetup}). */
	setupKey: string | null;
	/** Guest layer handle of this VM, when replication applies to it (#817). */
	layer: GuestLayerVm | null;
}

function stopQuietly(vm: KernelHandle): void {
	try {
		const stopped = vm.stop() as unknown;
		if (stopped instanceof Promise) stopped.catch(() => {});
	} catch {
		// A VM that already exited may refuse stop(); nothing is left to reclaim.
	}
}

export function createUnkernelExecutor(options: UnkernelExecutorOptions): UnkernelExecutor {
	const support = checkUnkernelSupport(options.platform, options.arch);
	const memoryMiB = validatePositiveInt(
		"memoryMiB",
		options.memoryMiB ?? UNKERNEL_DEFAULT_MEMORY_MIB,
		UNKERNEL_MIN_MEMORY_MIB,
		UNKERNEL_MAX_MEMORY_MIB,
	);
	const timeoutMs = validatePositiveInt(
		"timeoutMs",
		options.timeoutMs ?? UNKERNEL_DEFAULT_TIMEOUT_MS,
		1,
		ONE_DAY_MS,
	);
	const guestSetupTimeoutMs = validatePositiveInt(
		"guestSetupTimeoutMs",
		options.guestSetupTimeoutMs ?? GUEST_SETUP_TIMEOUT_MS,
		1,
		ONE_DAY_MS,
	);
	const idleTimeoutMs = validatePositiveInt(
		"idleTimeoutMs",
		options.idleTimeoutMs ?? UNKERNEL_DEFAULT_IDLE_TIMEOUT_MS,
		0,
		ONE_DAY_MS,
	);
	const maxOutputBytes = validatePositiveInt(
		"maxOutputBytes",
		options.maxOutputBytes ?? UNKERNEL_DEFAULT_MAX_OUTPUT_BYTES,
		1,
		256 * 1024 * 1024,
	);
	const worker = options.worker ?? true;
	let network = validateNetworkPolicy(options.network);
	const fs = options.clusterFs;
	const getUnkernel = options.loadModule ?? loadUnkernel;
	const commandLimits = options.hostCommandLimits ?? {};
	const readOnlyMounts = validateReadOnlyMounts(options.readOnlyMounts ?? {});

	/** The agent-loop store of the exec() running now, handed to bridged commands. */
	let activeLoopStore: ReturnType<typeof loopContextStorage.getStore>;
	const bridgeOptions = { ...commandLimits, loopContext: () => activeLoopStore };
	const applyWaitBaseMs = options.guestLayer?.applyWaitMs ?? GUEST_LAYER_APPLY_WAIT_MS;
	let layerApplyWaitMs = applyWaitBaseMs;

	/** Every registered host command; each boot links this set, warm VMs get deltas. */
	const registered = new Map<string, HostCommand>();
	for (const [name, handler] of Object.entries(options.commands ?? {})) {
		assertValidHostCommandName(name);
		registered.set(name, handler);
	}
	if (options.commandDefinitions?.length) {
		if (!options.commandContext) {
			throw new TypeError("unkernel commandDefinitions require a commandContext");
		}
		for (const [name, handler] of bridgeCommandDefinitions(
			options.commandDefinitions,
			options.commandContext,
			bridgeOptions,
		)) {
			registered.set(name, handler);
		}
	}

	const distroSpec = validateUnkernelDistroSpec(options.distro);
	const injectedFetchDistro = options.fetchDistro;
	const loadFetchDistro = injectedFetchDistro
		? async () => injectedFetchDistro
		: async () => ((await getUnkernel()) as unknown as typeof import("unkernel/node")).fetchDistro;

	let warm: WarmVm | null = null;
	/**
	 * Cloud metadata refusals during the exec() in flight, one notice per
	 * endpoint (canonical address), at most {@link METADATA_NOTICE_CAP}.
	 * Nothing is recorded while no exec runs (a spawned MCP server's VM).
	 */
	const metadataBlocks = new Map<string, string>();
	let metadataOverflow = 0;
	let execInFlight = false;
	const recordMetadataBlock = (host: string, port: number, address: string | undefined) => {
		if (!execInFlight) return;
		const key = cloudMetadataEndpoint(address ?? host) ?? address ?? host;
		if (metadataBlocks.has(key) || metadataBlocks.size >= METADATA_NOTICE_CAP) {
			metadataOverflow++;
			return;
		}
		metadataBlocks.set(key, metadataBlockedNotice(host, port));
	};
	const takeMetadataNotices = (): string[] => {
		const out = [...metadataBlocks.values()];
		if (metadataOverflow > 0) {
			out.push(`unkernel: ${metadataOverflow} more cloud metadata connects blocked by policy`);
		}
		metadataBlocks.clear();
		metadataOverflow = 0;
		return out;
	};
	let bootCount = 0;
	let idleTimer: ReturnType<typeof setTimeout> | undefined;
	let queue: Promise<void> = Promise.resolve();
	let distroResolution: Promise<ResolvedUnkernelDistro | null> | null = null;
	let activeDistro: ResolvedUnkernelDistro | null = null;
	let distroFallback: UnkernelDistroFallback | null = null;
	/** One-time stderr note for the first command after an offlineAlternate boot. */
	let fallbackNote: string | null = null;
	let dataDiskResolution: Promise<ResolvedUnkernelDataDisk> | null = null;
	let activeDataDisk: ResolvedUnkernelDataDisk | null = null;

	/** The data disk for image boots, opened (or created) once per executor. */
	async function resolveDataDisk(): Promise<ResolvedUnkernelDataDisk | null> {
		const spec = options.dataDisk;
		if (!spec) return null;
		dataDiskResolution ??= ensureUnkernelDataDisk(spec, async (path) => {
			const uk = (await getUnkernel()) as unknown as typeof import("unkernel/node");
			await createUnkernelDataDiskFromTemplate(uk, loadUnkernelKernel(options.kernelPath), path);
		});
		try {
			return await dataDiskResolution;
		} catch (error) {
			dataDiskResolution = null;
			throw new Error(`unkernel data disk ${spec.path}: ${errorMessage(error)}`, { cause: error });
		}
	}

	/**
	 * The root image for the next boot, resolved once per executor. A failed
	 * resolution is not kept, so a later `exec()` tries again.
	 */
	async function resolveDistro(signal: AbortSignal | undefined) {
		if (distroSpec.kind === "builtin") return null;
		distroResolution ??= resolveUnkernelDistro(distroSpec, {
			fetchDistro: loadFetchDistro,
			signal,
			onFallback: (fallback) => {
				distroFallback = fallback;
				if (fallback.alternate !== undefined) {
					fallbackNote = `unkernel: ${fallback.name} image unreachable (${fallback.reason}); booted ${fallback.alternate} until restart`;
				}
				options.onDistroFallback?.(fallback);
			},
		});
		try {
			return await distroResolution;
		} catch (error) {
			distroResolution = null;
			throw error;
		}
	}

	/** Run `task` after every earlier queued task, one at a time. */
	function serialize<T>(task: () => Promise<T>): Promise<T> {
		const run = queue.then(task);
		queue = run.then(
			() => {},
			() => {},
		);
		return run;
	}

	function clearIdleTimer(): void {
		if (idleTimer !== undefined) clearTimeout(idleTimer);
		idleTimer = undefined;
	}

	function armIdleTimer(): void {
		clearIdleTimer();
		idleTimer = setTimeout(() => {
			idleTimer = undefined;
			void serialize(() =>
				warm && idleTimer === undefined && liveSubprocesses.size === 0
					? teardown()
					: Promise.resolve(),
			);
		}, idleTimeoutMs);
		idleTimer.unref?.();
	}

	/** Write each mount the guest changed back to the ClusterFs. */
	async function flushGuestChanges(w: WarmVm): Promise<void> {
		for (const mount of w.mounts) {
			if (!mount.dirty) continue;
			mount.dirty = false;
			const summary = await writeGuestTreeBack(
				fs,
				mount.root,
				mount.synced,
				readGuestTree(mount.guest),
			);
			mount.synced = summary.synced;
		}
	}

	/**
	 * Stop the warm VM and write its last changes back. Guest writes reach the
	 * in-memory mounts as they happen, so a timed-out or aborted command's
	 * partial writes are synced back too: the ClusterFs mirrors what the guest
	 * did.
	 */
	async function teardown(): Promise<void> {
		const w = warm;
		if (!w) return;
		warm = null;
		clearIdleTimer();
		w.stopping = true;
		if (!w.dead) {
			// Capture the guest root layer before the stop, within a bound: a capture
			// cut short leaves the disk stamp alone, so the next stop captures again.
			const layer = options.guestLayer;
			if (layer && w.layer) {
				const wait = delay(layer.captureWaitMs ?? GUEST_LAYER_CAPTURE_WAIT_MS, null);
				await Promise.race([
					layer.sync.onStop(w.layer).catch(() => null),
					w.died.then(() => null),
					wait.promise,
				]);
				wait.cancel();
			}
			// Flush the guest's page cache to the data disk before the worker is
			// killed; a guest that cannot sync in time is stopped anyway.
			await flushDataDisk(w);
			// stop() terminates the kernel's worker thread, which reclaims a
			// guest that never yields (pithings/unkernel#6).
			stopQuietly(w.vm);
			const settle = delay(TEARDOWN_WAIT_MS, null);
			await Promise.race([w.vm.exited.catch(() => null), settle.promise]);
			settle.cancel();
			if (w.layer) options.guestLayer?.sync.afterStop(w.layer);
		}
		w.relay?.close();
		for (const mount of w.mounts) mount.unsubscribe();
		await flushGuestChanges(w);
	}

	/** Flush the guest's page cache to its data disk, bounded; a guest that cannot sync in time is stopped anyway. */
	async function flushDataDisk(w: { vm: unknown; dataDisk?: unknown }): Promise<void> {
		if (!w.dataDisk) return;
		const sync = (w.vm as { sync?: () => Promise<unknown> }).sync;
		if (typeof sync !== "function") return;
		const wait = delay(DATA_DISK_SYNC_WAIT_MS, null);
		await Promise.race([
			Promise.resolve()
				.then(() => sync.call(w.vm))
				.catch(() => null),
			wait.promise,
		]);
		wait.cancel();
	}

	async function stageMounts(uk: UnkernelModule): Promise<WarmMount[]> {
		const mounts: WarmMount[] = [];
		for (const root of UNKERNEL_SYNCED_ROOTS) {
			const guest = new uk.MemoryFs() as GuestMemoryFs & GuestTreeFs;
			const synced = await stageTreeIntoGuest(fs, root, guest);
			const mount: WarmMount = { root, guest, synced, dirty: false, unsubscribe: () => {} };
			// onChange hears only the guest's changes, never the host's own writes.
			mount.unsubscribe = guest.onChange(() => {
				mount.dirty = true;
			});
			mounts.push(mount);
		}
		return mounts;
	}

	function adopt(
		vm: KernelHandle,
		mounts: WarmMount[],
		distro: ResolvedUnkernelDistro | null,
		dataDisk: ResolvedUnkernelDataDisk | null,
		bootNetwork: UnkernelNetworkPolicy,
		relay: HostAllowlistRelay | null,
	): WarmVm {
		const w: WarmVm = {
			vm,
			mounts,
			network: bootNetwork,
			relay,
			distro,
			dataDisk,
			died: Promise.resolve({ kind: "error", message: "" }),
			dead: false,
			stopping: false,
			setupKey: null,
			layer: null,
		};
		w.died = new Promise<Outcome>((resolve) => {
			const onExit = (reason: string): void => {
				w.dead = true;
				if (!w.stopping)
					resolve({ kind: "error", message: `the VM exited unexpectedly (${reason})` });
			};
			Promise.resolve(vm.exited).then(
				(r) => onExit((r as { reason?: string } | undefined)?.reason ?? "exited"),
				(error: unknown) => onExit(errorMessage(error)),
			);
		});
		return w;
	}

	/**
	 * Get a warm VM ready for the next guest program: reclaim a dead or
	 * stale-policy VM, resolve the root image, then boot (staging the synced
	 * mounts) or apply the host's changes to the warm mounts. Settles with the
	 * losing outcome when the watchdog, the signal, or a failed boot wins.
	 */
	async function prepareVm(
		signal: AbortSignal | undefined,
		watchdog: Promise<Outcome>,
		aborted: Promise<Outcome>,
		distro: ResolvedUnkernelDistro | null,
		dataDisk: ResolvedUnkernelDataDisk | null = null,
	): Promise<{ kind: "ready"; vm: WarmVm; hostChanged: boolean } | Outcome> {
		if (warm) {
			let hostChanged = false;
			for (const mount of warm.mounts) {
				const sync = await syncHostTreeIntoGuest(fs, mount.root, mount.guest, mount.synced);
				mount.synced = sync.synced;
				if (sync.applied > 0) hostChanged = true;
			}
			return { kind: "ready", vm: warm, hostChanged };
		}
		const uk = await getUnkernel();
		const mounts = await stageMounts(uk);
		const mountOption: Record<string, { fs: unknown; readOnly?: boolean }> = {};
		for (const mount of mounts) {
			mountOption[guestMountPoint(mount.root as (typeof UNKERNEL_SYNCED_ROOTS)[number])] = {
				fs: protectGuestCaptures(mount.guest, mount.root),
			};
		}
		// Read-only mounts are served live from their source and never
		// joined to `mounts`, so teardown never writes them back.
		for (const [guestPath, source] of readOnlyMounts) {
			mountOption[guestPath] = {
				fs: createReadOnlyFsMount(source, {
					makeError: (code, message) => new uk.FsError(code, message),
				}),
				readOnly: true,
			};
		}
		// #1030: the guest baseline tools, on every root filesystem, read-only.
		const baseline = (options.guestTools ?? loadGuestTools)();
		warnMissingGuestTools(baseline, options.onGuestToolsMissing);
		if (baseline.tools.length > 0) {
			const toolsFs = new uk.MemoryFs() as GuestMemoryFs & GuestTreeFs;
			populateGuestTools(toolsFs, baseline.tools);
			mountOption[GUEST_TOOLS_DIR] = { fs: toolsFs, readOnly: true };
		}
		// #817: the guest layer staging directory, for named-distro boots with a disk.
		const layerDistro =
			options.guestLayer && distro?.kind === "named" && distro.name && dataDisk
				? distro.name
				: null;
		if (layerDistro && options.guestLayer) {
			// #869: the guest's root can write here; bounded so it cannot fill the host's disk.
			mountOption[GUEST_LAYER_STAGING_MOUNT] = {
				fs: stagingQuotaFs(
					(uk as unknown as typeof import("unkernel/node")).nodeFs(options.guestLayer.stagingDir),
					options.guestLayer.stagingDir,
					{
						...guestLayerStagingQuota(options.guestLayer.sync.limits),
						makeError: (code, message) => new uk.FsError(code, message),
					},
				),
			};
		}
		const bootCommands = new Map(registered);
		const bootNetwork = network;
		// The embedded base system (builtin, or an offlineFallback boot) has no CA
		// bundle, and its busybox wget speaks TLS without verifying certificates
		// (#728). It never reaches an external name: only internal routes, which
		// are host-side plain-HTTP services, stay reachable.
		const externalNetwork: UnkernelNetworkPolicy = distro ? bootNetwork : "deny";
		const bootRoutes = options.internalRoutes?.() ?? [];
		// Every networked boot goes through the relay, which refuses connects to
		// this host's own addresses; unkernel's `direct` backend would dial
		// whatever the guest asks for, host loopback included.
		const relay =
			bootRoutes.length > 0 || externalNetwork !== "deny"
				? startHostAllowlistRelay({
						allowedHosts: typeof externalNetwork === "object" ? externalNetwork.allowedHosts : [],
						allowAll: externalNetwork === "allow",
						internalRoutes: bootRoutes,
						onBlocked: (host, port, reason, address) => {
							if (reason === "metadata") recordMetadataBlock(host, port, address);
							options.onNetworkBlocked?.(host, port, reason);
						},
					})
				: null;
		const bootNet = relay ? allowlistNetSpec(relay) : undefined;
		bootCount++;
		activeDistro = distro;
		activeDataDisk = distro ? dataDisk : null;
		const bootDisk = distro ? dataDisk : null;
		const bootPromise = uk.createKernel({
			kernel: loadUnkernelKernel(options.kernelPath),
			...(distro ? { distro: distro.path } : {}),
			...(bootDisk ? { disks: [{ kind: "file", path: bootDisk.path }] } : {}),
			memoryMiB,
			memoryFallbackMiB: [],
			cpus: 1,
			jit: false,
			worker,
			...(bootNet ? { net: bootNet } : {}),
			mounts: mountOption,
			...(bootCommands.size > 0 ? { commands: Object.fromEntries(bootCommands) } : {}),
			log: () => {},
		} as Parameters<UnkernelModule["createKernel"]>[0]) as Promise<KernelHandle>;
		const booted = await Promise.race([
			bootPromise.then(
				(handle) => ({ kind: "booted" as const, handle }),
				(error: unknown): Outcome => ({
					kind: "error",
					message: `boot failed: ${errorMessage(error)}`,
				}),
			),
			watchdog,
			aborted,
		]);
		if (booted.kind !== "booted") {
			// The boot lost the race; reclaim the VM whenever it does come up.
			void bootPromise.then(
				(handle) => {
					stopQuietly(handle);
					relay?.close();
				},
				() => relay?.close(),
			);
			for (const mount of mounts) mount.unsubscribe();
			return booted;
		}
		if (signal?.aborted) {
			stopQuietly(booted.handle);
			relay?.close();
			for (const mount of mounts) mount.unsubscribe();
			return { kind: "aborted" };
		}
		warm = adopt(booted.handle, mounts, distro, bootDisk, bootNetwork, relay);
		if (layerDistro && bootDisk) {
			const vm = booted.handle;
			warm.layer = {
				distro: layerDistro,
				dataDiskPath: bootDisk.path,
				run: async (argv) => {
					// A stopped VM ends the step, so a hung guest cannot hold the store lock.
					const stopped = Promise.resolve(vm.exited).then(() => {
						throw new Error("the VM stopped during the guest root layer step");
					});
					const r = await Promise.race([
						vm.exec(argv[0] as string, argv.slice(1), {
							cwd: "/",
							env: { PATH: UNKERNEL_GUEST_PATH },
							maxBuffer: maxOutputBytes,
							user: "root",
						}),
						stopped,
					]);
					return {
						exitCode: r.exitCode ?? 128,
						stdout: String(r.stdout),
						stderr: String(r.stderr),
					};
				},
			};
		}
		// Commands added or removed while the VM booted.
		await reconcileCommands(warm, bootCommands);
		return { kind: "ready", vm: warm, hostChanged: false };
	}

	/** Reclaim a dead or stale-policy VM and resolve the next boot's image. */
	async function reclaimAndResolve(signal: AbortSignal | undefined): Promise<
		| {
				kind: "resolved";
				distro: ResolvedUnkernelDistro | null;
				dataDisk: ResolvedUnkernelDataDisk | null;
		  }
		| Outcome
	> {
		// A VM that died while idle is reclaimed (and its last writes kept)
		// before a fresh one boots. So is one booted under a network policy
		// that has since changed.
		if (warm?.dead || (warm && !sameUnkernelNetworkPolicy(warm.network, network))) await teardown();
		// The image is resolved outside the watchdog: a first download of a
		// named distro can outlast any one command's limit.
		if (warm) return { kind: "resolved", distro: null, dataDisk: null };
		try {
			const distro = await resolveDistro(signal);
			if (signal?.aborted) return { kind: "aborted" };
			const dataDisk = distro ? await resolveDataDisk() : null;
			return { kind: "resolved", distro, dataDisk };
		} catch (error) {
			if (signal?.aborted) return { kind: "aborted" };
			throw error;
		}
	}

	/** A watchdog for `limitMs` plus a promise that settles when `signal` aborts. */
	function guards(signal: AbortSignal | undefined, limitMs: number) {
		const watchdog = delay<Outcome>(limitMs, { kind: "timeout" });
		let onAbort: (() => void) | undefined;
		const aborted = new Promise<Outcome>((resolve) => {
			onAbort = () => resolve({ kind: "aborted" });
			if (signal?.aborted) onAbort();
			else signal?.addEventListener("abort", onAbort, { once: true });
		});
		return {
			watchdog: watchdog.promise,
			aborted,
			dispose: () => {
				watchdog.cancel();
				if (onAbort) signal?.removeEventListener("abort", onAbort);
			},
		};
	}

	async function prepareExecVm(
		signal: AbortSignal | undefined,
		bootLimitMs: number,
		resolved: Awaited<ReturnType<typeof reclaimAndResolve>>,
	) {
		if (resolved.kind !== "resolved") return resolved;
		// Keep boot bounded, without starting the command's clock.
		const guard = guards(signal, bootLimitMs);
		try {
			return await prepareVm(
				signal,
				guard.watchdog,
				guard.aborted,
				resolved.distro,
				resolved.dataDisk,
			);
		} finally {
			guard.dispose();
		}
	}

	async function run(command: string, execOptions: UnkernelExecOptions, limitMs: number) {
		if (execOptions.signal?.aborted) return abortedBeforeStart();
		// Relay refusals are held for this command's stderr only while it runs.
		takeMetadataNotices();
		execInFlight = true;
		try {
			return await runInFlight(command, execOptions, limitMs);
		} finally {
			execInFlight = false;
			takeMetadataNotices();
		}
	}

	async function runInFlight(command: string, execOptions: UnkernelExecOptions, limitMs: number) {
		const signal = execOptions.signal;
		clearIdleTimer();
		const resolved = await reclaimAndResolve(signal);
		const bootLimitMs = options.guestSetup ? timeoutMs : limitMs;
		const withHint = (r: UnkernelExecResult): UnkernelExecResult => {
			if (r.exitCode === 0 || !activeDistro) return r;
			const hint = guestDiskFullHint(r.stderr, activeDataDisk);
			return hint
				? { ...r, stderr: `${r.stderr}${r.stderr.endsWith("\n") ? "" : "\n"}${hint}\n` }
				: r;
		};

		let outcome: Outcome;
		let outcomeLimitMs = limitMs;
		let setupWarning: string | null = null;
		try {
			let prepared = await prepareExecVm(signal, bootLimitMs, resolved);
			if (prepared.kind !== "ready") return result(prepared, bootLimitMs);
			const setup = await runGuestSetup(prepared.vm, signal);
			setupWarning = setup.warning;
			// #817: take in a layer the cluster published, if its objects are here
			// (never waits on a download), and pick up earlier capture warnings.
			// Bounded and cancellable: on expiry the VM is stopped (which ends the
			// guest step and releases the store lock), a fresh VM runs the command,
			// and the next attempt gets a longer bound so a large layer still lands.
			if (prepared.vm.layer && options.guestLayer && !signal?.aborted) {
				const layerVm = prepared.vm;
				const step = options.guestLayer.sync
					.beforeCommand(prepared.vm.layer)
					.catch(
						(error: unknown) => `bms_bash: guest root layer sync failed: ${errorMessage(error)}`,
					);
				const waitMs = layerApplyWaitMs;
				const guard = guards(signal, waitMs);
				const raced = await Promise.race([
					step.then((note) => ({ kind: "note" as const, note })),
					guard.watchdog,
					guard.aborted,
				]);
				guard.dispose();
				let note: string | null;
				if (raced.kind === "note") {
					note = raced.note;
					layerApplyWaitMs = applyWaitBaseMs;
				} else {
					// Flush the guest's page cache first, so installs the user made in
					// this VM reach the data disk; the disk stays unstamped, so the next
					// stop captures them. Background processes end with the VM, as at
					// any teardown.
					await flushDataDisk(layerVm);
					stopQuietly(layerVm.vm);
					layerVm.dead = true;
					const settle = delay(TEARDOWN_WAIT_MS, null);
					await Promise.race([step, settle.promise]);
					settle.cancel();
					await teardown();
					if (signal?.aborted) return abortedBeforeStart();
					layerApplyWaitMs = Math.min(waitMs * 4, GUEST_LAYER_APPLY_WAIT_MAX_MS);
					note = `bms_bash: taking in the replicated guest root layer did not finish within ${Math.round(waitMs / 1000)} s, so the guest was restarted without it (processes left running in it were stopped) and this command ran on its current files; the next command retries with ${Math.round(layerApplyWaitMs / 1000)} s`;
					prepared = await prepareExecVm(signal, bootLimitMs, await reclaimAndResolve(signal));
					if (prepared.kind !== "ready") return result(prepared, bootLimitMs);
					const again = await runGuestSetup(prepared.vm, signal);
					if (again.warning) note = `${note}\n${again.warning}`;
				}
				if (note) setupWarning = setupWarning ? `${setupWarning}\n${note}` : note;
			}
			if (setup.reboot && !signal?.aborted) {
				const attemptedKey = prepared.vm.setupKey;
				await teardown();
				prepared = await prepareExecVm(signal, bootLimitMs, await reclaimAndResolve(signal));
				// Recovery is part of the same attempt. Don't make the next queued
				// command pay for the same wedged installer on the replacement VM.
				if (prepared.kind === "ready") prepared.vm.setupKey = attemptedKey;
				else outcomeLimitMs = bootLimitMs;
			}
			outcome = signal?.aborted
				? { kind: "aborted" }
				: prepared.kind === "ready"
					? await runCommand(prepared.vm, prepared.hostChanged, command, execOptions, limitMs)
					: prepared;
		} catch (error) {
			outcome = { kind: "error", message: errorMessage(error) };
		}

		if (outcome.kind !== "done" || (idleTimeoutMs === 0 && liveSubprocesses.size === 0)) {
			// A timed-out, aborted, failed or dead VM is never reused.
			await teardown();
		} else if (warm) {
			await flushGuestChanges(warm);
			armIdleTimer();
		}
		const final = withHint(result(outcome, outcomeLimitMs));
		// Bounded: at most METADATA_NOTICE_CAP short lines plus one count line.
		const notices = [
			...(fallbackNote ? [fallbackNote] : []),
			...takeMetadataNotices(),
			...(setupWarning ? [setupWarning] : []),
		];
		fallbackNote = null;
		return notices.length > 0
			? {
					...final,
					stderr: `${final.stderr}${final.stderr === "" || final.stderr.endsWith("\n") ? "" : "\n"}${notices.join("\n")}\n`,
				}
			: final;
	}

	async function runCommand(
		current: WarmVm,
		hostChanged: boolean,
		command: string,
		execOptions: UnkernelExecOptions,
		limitMs: number,
	): Promise<Outcome> {
		const guard = guards(execOptions.signal, limitMs);
		let active = true;
		const args = [
			"-c",
			GUEST_PRELUDE,
			"sh",
			command,
			execOptions.cwd ?? "/home/user",
			hostChanged ? "1" : "0",
		];
		const opts = {
			cwd: "/",
			env: { PATH: guestPathFor(current.distro), ...execOptions.env },
			// Distro images default to `user`; the bind mount needs root.
			...(current.distro ? { user: "root" } : {}),
		};
		const observe = execOptions.onOutput;
		try {
			const running = observe
				? capture()
				: current.vm.exec("sh", args, {
						...opts,
						input: execOptions.stdin,
						maxBuffer: maxOutputBytes,
					});
			const exec = running.then(
				(r): Outcome => ({
					kind: "done",
					stdout: String(r.stdout),
					stderr: String(r.stderr),
					exitCode: r.exitCode ?? 128,
				}),
				(error: unknown): Outcome => ({ kind: "error", message: errorMessage(error) }),
			);
			return await Promise.race([exec, guard.watchdog, guard.aborted, current.died]);
		} finally {
			active = false;
			guard.dispose();
		}

		async function capture() {
			// The upstream exec API buffers internally and has no pipe callbacks.
			const proc = await (current.vm as unknown as GuestSpawner).spawn("sh", args, {
				...opts,
				pty: false,
			});
			async function collect(stream: "stdout" | "stderr") {
				const reader = proc[stream].getReader();
				const decoder = new TextDecoder();
				let size = 0;
				let output = "";
				const append = (text: string) => {
					output += text;
					if (!text || !active || execOptions.signal?.aborted) return;
					try {
						observe?.(stream, text);
					} catch {
						/* Preview is best-effort. */
					}
				};
				try {
					while (active) {
						const { value, done } = await reader.read();
						if (done || !active) break;
						size += value.byteLength;
						if (size > maxOutputBytes) {
							proc.kill("KILL");
							throw new Error(
								`kwtty: ${stream} went over maxBuffer (${maxOutputBytes} bytes); the program got SIGKILL`,
							);
						}
						append(decoder.decode(value, { stream: true }));
					}
					append(decoder.decode());
					return output;
				} finally {
					reader.releaseLock();
				}
			}
			async function feed() {
				const writer = proc.stdin.getWriter();
				if (execOptions.stdin?.length) await writer.write(execOptions.stdin).catch(() => {});
				await writer.close().catch(() => {});
			}
			try {
				if (!active) throw new Error("Command no longer active");
				const [stdout, stderr, , end] = await Promise.all([
					collect("stdout"),
					collect("stderr"),
					feed(),
					proc.ended,
				]);
				if (end.type !== "exit" && end.type !== "signal")
					throw new Error("kwtty: the session was lost before the program exited");
				return { stdout, stderr, exitCode: end.type === "exit" ? end.code : null };
			} catch (error) {
				active = false;
				// The executor tears down the VM on failure. Do not wait for a
				// guest close handshake before entering that teardown path.
				void proc.close().catch(() => {});
				throw error;
			}
		}
	}

	/** Attempt setup under this VM's policy while holding the executor queue. */
	async function runGuestSetup(
		w: WarmVm,
		signal: AbortSignal | undefined,
	): Promise<{ warning: string | null; reboot: boolean }> {
		const none = { warning: null, reboot: false };
		if (!w.distro || !options.guestSetup || signal?.aborted) return none;
		let setup: UnkernelGuestSetup | null;
		try {
			setup = options.guestSetup();
		} catch (error) {
			return {
				...none,
				warning: `bms_bash: reading the guest setup failed: ${errorMessage(error)}`,
			};
		}
		if (!setup || setup.key === w.setupKey || signal?.aborted) return none;
		w.setupKey = setup.key;
		const budget = guestSetupTimeoutMs;
		const guard = guards(signal, budget);
		const note = setup.failureNote ?? "bms_bash: the guest setup failed";
		try {
			const { script } = setup;
			const ran = Promise.resolve()
				.then(() =>
					w.vm.exec("sh", ["-c", script], {
						cwd: "/",
						env: { PATH: UNKERNEL_GUEST_PATH },
						maxBuffer: maxOutputBytes,
						user: "root",
					}),
				)
				.then(
					(r): Outcome => ({
						kind: "done",
						stdout: String(r.stdout),
						stderr: String(r.stderr),
						exitCode: r.exitCode ?? 128,
					}),
					(error: unknown): Outcome => ({ kind: "error", message: errorMessage(error) }),
				);
			const r = await Promise.race([ran, guard.watchdog, guard.aborted, w.died]);
			if (r.kind === "aborted") return none;
			if (r.kind === "done") {
				if (r.exitCode === 0) return none;
				const tail = r.stderr.trim().split("\n").slice(-5).join("\n");
				return {
					...none,
					warning: `${note} (exit ${r.exitCode}); the command ran anyway.${tail ? `\n${tail}` : ""}`,
				};
			}
			const detail = r.kind === "timeout" ? `guest setup exceeded ${budget} ms` : r.message;
			return { warning: `${note}: ${detail}`, reboot: true };
		} finally {
			guard.dispose();
		}
	}

	/** Guest programs on pipes started by `spawn()` that have not ended yet. */
	const liveSubprocesses = new Set<UnkernelSubprocess>();

	function outcomeMessage(outcome: Outcome, limitMs: number): string {
		switch (outcome.kind) {
			case "timeout":
				return `spawn exceeded the ${limitMs} ms boot limit`;
			case "aborted":
				return "spawn aborted";
			case "error":
				return outcome.message;
			default:
				return "spawn failed";
		}
	}

	async function startSubprocess(
		file: string,
		args: readonly string[],
		spawnOptions: UnkernelSpawnOptions,
		limitMs: number,
	): Promise<UnkernelSubprocess> {
		const signal = spawnOptions.signal;
		if (signal?.aborted) throw new Error("unkernel: spawn aborted before start");
		clearIdleTimer();
		const resolved = await reclaimAndResolve(signal);
		if (resolved.kind !== "resolved") {
			throw new Error(`unkernel: ${outcomeMessage(resolved, limitMs)}`);
		}
		const guard = guards(signal, limitMs);
		let failure: Outcome | null = null;
		let proc: GuestSubprocess | null = null;
		let current: WarmVm | null = null;
		try {
			const prepared = await prepareVm(
				signal,
				guard.watchdog,
				guard.aborted,
				resolved.distro,
				resolved.dataDisk,
			);
			if (prepared.kind !== "ready") {
				failure = prepared;
			} else {
				current = prepared.vm;
				const cwd = spawnOptions.cwd ?? "/home/user";
				const asRoot = current.distro ? { user: "root" } : {};
				// The same prelude bms_bash runs: bind the synced /tmp, drop caches the
				// host invalidated, and fail early on a missing working directory.
				const prelude = current.vm
					.exec("sh", ["-c", GUEST_PRELUDE, "sh", ":", cwd, prepared.hostChanged ? "1" : "0"], {
						cwd: "/",
						maxBuffer: maxOutputBytes,
						...asRoot,
					})
					.then(
						(r): Outcome => ({
							kind: "done",
							stdout: String(r.stdout),
							stderr: String(r.stderr),
							exitCode: r.exitCode ?? 128,
						}),
						(error: unknown): Outcome => ({ kind: "error", message: errorMessage(error) }),
					);
				const ready = await Promise.race([prelude, guard.watchdog, guard.aborted, current.died]);
				if (ready.kind !== "done") {
					failure = ready;
				} else if (ready.exitCode !== 0) {
					failure = {
						kind: "error",
						message: `cannot enter ${cwd} (exit ${ready.exitCode})${ready.stderr ? `: ${ready.stderr.trim()}` : ""}`,
					};
				} else {
					const spawned = (current.vm as unknown as GuestSpawner)
						.spawn(file, args, {
							pty: false,
							cwd,
							env: { PATH: guestPathFor(current.distro), ...spawnOptions.env },
							...(signal && { signal }),
							...asRoot,
						})
						.then(
							(p) => ({ kind: "spawned" as const, p }),
							(error: unknown): Outcome => ({ kind: "error", message: errorMessage(error) }),
						);
					const started = await Promise.race([
						spawned,
						guard.watchdog,
						guard.aborted,
						current.died,
					]);
					if (started.kind === "spawned") proc = started.p;
					else {
						failure = started;
						// A spawn that lost the race is hung up whenever it lands.
						void spawned.then((s) => {
							if (s.kind === "spawned") void s.p.close().catch(() => {});
						});
					}
				}
			}
		} catch (error) {
			failure = { kind: "error", message: errorMessage(error) };
		} finally {
			guard.dispose();
		}

		if (!proc || !current) {
			const outcome = failure ?? { kind: "error", message: "spawn failed" };
			// A timed-out or dead VM is never reused; a failed exec/chdir is the
			// program's problem, not the VM's, so a healthy VM stays warm.
			if (outcome.kind === "timeout" || outcome.kind === "aborted" || warm?.dead) {
				if (liveSubprocesses.size === 0) await teardown();
			} else if (warm && liveSubprocesses.size === 0) {
				armIdleTimer();
			}
			throw new Error(`unkernel: ${outcomeMessage(outcome, limitMs)}`);
		}

		const vmAtSpawn = current;
		const raw = proc;
		const ended = raw.ended.then(toSubprocessEnd, (error: unknown) => ({
			kind: "lost" as const,
			exitCode: null,
			message: errorMessage(error),
		}));
		const handle: UnkernelSubprocess = {
			pid: raw.pid,
			stdin: raw.stdin,
			stdout: raw.stdout,
			stderr: raw.stderr,
			kill: (sig?: string) => raw.kill(sig),
			close: () => raw.close(),
			ended,
		};
		liveSubprocesses.add(handle);
		void ended.then(() => {
			liveSubprocesses.delete(handle);
			// The program's writes land on the guest mounts as they happen; sync
			// them back now, and let the VM idle out once nothing runs on it.
			void serialize(async () => {
				if (warm !== vmAtSpawn || vmAtSpawn.dead) return;
				await flushGuestChanges(vmAtSpawn);
				if (liveSubprocesses.size === 0) armIdleTimer();
			});
		});
		return handle;
	}

	function spawn(
		file: string,
		args: readonly string[] = [],
		spawnOptions: UnkernelSpawnOptions = {},
	): Promise<UnkernelSubprocess> {
		if (!support.supported) {
			return Promise.reject(new UnkernelUnsupportedError(support.target, support.reason));
		}
		if (typeof file !== "string" || file.length === 0) {
			return Promise.reject(new TypeError("unkernel spawn needs a program"));
		}
		let limitMs: number;
		try {
			limitMs =
				spawnOptions.timeoutMs === undefined
					? timeoutMs
					: validatePositiveInt("timeoutMs", spawnOptions.timeoutMs, 1, ONE_DAY_MS);
		} catch (error) {
			return Promise.reject(error);
		}
		return serialize(() => startSubprocess(file, args, spawnOptions, limitMs));
	}

	/** Write the guest's changes back now (a long-running program's writes). */
	function syncWorkspace(): Promise<void> {
		return serialize(async () => {
			if (warm && !warm.dead) await flushGuestChanges(warm);
		});
	}

	async function exec(
		command: string,
		execOptions: UnkernelExecOptions = {},
	): Promise<UnkernelExecResult> {
		if (!support.supported) throw new UnkernelUnsupportedError(support.target, support.reason);
		const limitMs =
			execOptions.timeoutMs === undefined
				? timeoutMs
				: validatePositiveInt("timeoutMs", execOptions.timeoutMs, 1, ONE_DAY_MS);
		if (execOptions.signal?.aborted) return abortedBeforeStart();
		const loopStore = loopContextStorage.getStore();
		return serialize(async () => {
			activeLoopStore = loopStore;
			try {
				return await run(command, execOptions, limitMs);
			} finally {
				activeLoopStore = undefined;
			}
		});
	}

	/** Bring a freshly booted VM's links in line with `registered`. */
	async function reconcileCommands(w: WarmVm, linked: Map<string, HostCommand>): Promise<void> {
		for (const [name, handler] of registered) {
			if (linked.get(name) !== handler) await w.vm.addCommand(name, handler);
		}
		for (const name of linked.keys()) {
			if (!registered.has(name)) await w.vm.removeCommand(name);
		}
	}

	/**
	 * Apply a registry change to the warm VM, if one is up. A VM that dies or
	 * is torn down meanwhile is not an error: the next boot links `registered`.
	 */
	async function applyToWarm(change: (vm: KernelHandle) => Promise<void>): Promise<void> {
		const w = warm;
		if (!w || w.dead || w.stopping) return;
		try {
			await change(w.vm);
		} catch (error) {
			if (warm === w && !w.dead && !w.stopping) throw error;
		}
	}

	function addCommand(
		defOrName: CommandDefinition | string,
		contextOrHandler: CommandContext | HostCommand,
	): Promise<void> {
		let name: string;
		let handler: HostCommand;
		if (typeof defOrName === "string") {
			if (typeof contextOrHandler !== "function") {
				throw new TypeError("unkernel addCommand(name, handler) needs a handler function");
			}
			assertValidHostCommandName(defOrName);
			name = defOrName;
			handler = contextOrHandler;
		} else {
			if (typeof contextOrHandler === "function") {
				throw new TypeError("unkernel addCommand(def, context) needs a CommandContext");
			}
			name = defOrName.name;
			handler = bridgeCommandDefinition(defOrName, contextOrHandler, bridgeOptions);
		}
		registered.set(name, handler);
		return applyToWarm((vm) => vm.addCommand(name, handler));
	}

	function removeCommand(name: string): Promise<void> {
		if (!registered.delete(name)) return Promise.resolve();
		return applyToWarm((vm) => vm.removeCommand(name));
	}

	function setNetwork(policy: UnkernelNetworkPolicy): Promise<void> {
		const next = validateNetworkPolicy(policy);
		if (sameUnkernelNetworkPolicy(next, network)) return Promise.resolve();
		network = next;
		return serialize(() =>
			warm && !sameUnkernelNetworkPolicy(warm.network, network) ? teardown() : Promise.resolve(),
		);
	}

	async function syncCommands(
		definitions: CommandDefinition[],
		context: CommandContext,
	): Promise<void> {
		const next = bridgeCommandDefinitions(definitions, context, bridgeOptions);
		const removed = [...registered.keys()].filter((name) => !next.has(name));
		registered.clear();
		for (const [name, handler] of next) registered.set(name, handler);
		await applyToWarm(async (vm) => {
			for (const name of removed) await vm.removeCommand(name);
			for (const [name, handler] of next) await vm.addCommand(name, handler);
		});
	}

	return {
		kind: "unkernel",
		support,
		get network() {
			return network;
		},
		setNetwork,
		memoryMiB,
		timeoutMs,
		idleTimeoutMs,
		get bootCount() {
			return bootCount;
		},
		get warm() {
			return warm !== null && !warm.dead;
		},
		get activeDistro() {
			return activeDistro;
		},
		get distroFallback() {
			return distroFallback;
		},
		get activeDataDisk() {
			return activeDataDisk;
		},
		resolveDistro: (signal?: AbortSignal) => resolveDistro(signal),
		exec,
		dispose: () => serialize(teardown),
		get commandNames() {
			return [...registered.keys()];
		},
		addCommand: addCommand as UnkernelExecutor["addCommand"],
		removeCommand,
		syncCommands,
		spawn,
		get subprocessCount() {
			return liveSubprocesses.size;
		},
		get pendingNetworkNotices() {
			return metadataBlocks.size;
		},
		syncWorkspace,
	};
}

/** Guest paths the executor's own synced mounts and their staging points occupy. */
const RESERVED_GUEST_PATHS = [...UNKERNEL_SYNCED_ROOTS, TMP_STAGING_MOUNT, GUEST_TOOLS_DIR];

function validateReadOnlyMounts(mounts: Record<string, IFileSystem>): Map<string, IFileSystem> {
	const valid = new Map<string, IFileSystem>();
	for (const [guestPath, source] of Object.entries(mounts)) {
		const overlaps = RESERVED_GUEST_PATHS.some(
			(r) => r === guestPath || r.startsWith(`${guestPath}/`) || guestPath.startsWith(`${r}/`),
		);
		if (!/^\/[^\0]+$/.test(guestPath) || /\/\.{0,2}(\/|$)/.test(guestPath) || overlaps) {
			throw new RangeError(`unkernel readOnlyMounts path is not allowed: ${guestPath}`);
		}
		valid.set(guestPath, source);
	}
	return valid;
}

function abortedBeforeStart(): UnkernelExecResult {
	return {
		stdout: "",
		stderr: "unkernel: aborted before start\n",
		exitCode: UNKERNEL_ABORT_EXIT_CODE,
		timedOut: false,
		aborted: true,
	};
}

function result(outcome: Outcome, limitMs: number): UnkernelExecResult {
	switch (outcome.kind) {
		case "done":
			return {
				stdout: outcome.stdout,
				stderr: outcome.stderr,
				exitCode: outcome.exitCode,
				timedOut: false,
				aborted: false,
			};
		case "error":
			return {
				stdout: "",
				stderr: `unkernel: ${outcome.message}\n`,
				exitCode: 126,
				timedOut: false,
				aborted: false,
			};
		case "timeout":
			return {
				stdout: "",
				stderr: `unkernel: command exceeded the ${limitMs} ms wall-clock limit; the VM was torn down\n`,
				exitCode: UNKERNEL_TIMEOUT_EXIT_CODE,
				timedOut: true,
				aborted: false,
			};
		case "aborted":
			return {
				stdout: "",
				stderr: "unkernel: aborted; the VM was torn down\n",
				exitCode: UNKERNEL_ABORT_EXIT_CODE,
				timedOut: false,
				aborted: true,
			};
	}
}
