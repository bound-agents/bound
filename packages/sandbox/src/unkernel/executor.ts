/**
 * Opt-in Linux executor backed by unkernel (Linux compiled to WebAssembly,
 * aarch64 userland on an emulated CPU; https://github.com/pithings/unkernel).
 *
 * just-bash stays Bound's default shell. This executor is a separate,
 * explicitly selected backend (`createSandbox({ executor: "unkernel" })`) that
 * runs a command in a real Linux guest. Each `exec()` boots a fresh kernel,
 * stages `/home/user` and `/tmp` from the ClusterFs, runs the command, writes
 * the guest's tree back, and tears the VM down.
 *
 * Containment:
 * - No network device: `net` is never passed, so the guest has only `lo`.
 * - A fixed guest memory size (`memoryMiB`, bounded), one CPU, no JIT, no
 *   disks, no display/sound/USB/serial devices, no host commands.
 * - The kernel runs in a worker thread; a per-command wall-clock watchdog
 *   calls `stop()`, which terminates the worker. A guest stuck in a kernel
 *   livelock (pithings/unkernel#6) cannot block teardown, because the worker
 *   is killed from this thread rather than asked to exit.
 * - Supported targets are darwin-arm64 and linux-arm64. Elsewhere `exec()`
 *   rejects with {@link UnkernelUnsupportedError}.
 */

import type { IFileSystem } from "just-bash";
import { loadUnkernelKernel } from "./assets";
import {
	type GuestTreeFs,
	readGuestTree,
	stageTreeIntoGuest,
	type TreeManifest,
	writeGuestTreeBack,
} from "./workspace-bridge";

/** `${process.platform}-${process.arch}` targets the executor boots on. */
export const UNKERNEL_SUPPORTED_TARGETS = ["darwin-arm64", "linux-arm64"] as const;

/** ClusterFs subtrees synced into and out of the guest on every exec. */
const UNKERNEL_SYNCED_ROOTS = ["/home/user", "/tmp"] as const;

/**
 * The guest's `/tmp` is a tmpfs mount point before any 9p mount lands, so the
 * ClusterFs `/tmp` is mounted at a staging path and bind-mounted over `/tmp`
 * by {@link GUEST_PRELUDE}. `/home/user` mounts in place.
 */
const TMP_STAGING_MOUNT = "/run/bound/tmp";

function guestMountPoint(root: (typeof UNKERNEL_SYNCED_ROOTS)[number]): string {
	return root === "/tmp" ? TMP_STAGING_MOUNT : root;
}

/**
 * Runs as `sh -c GUEST_PRELUDE sh <command> <cwd>`: bind the synced `/tmp`
 * over the guest tmpfs, enter the working directory (after the bind, so a
 * cwd under `/tmp` sees the synced tree), then run the command.
 */
const GUEST_PRELUDE = `mount -o bind ${TMP_STAGING_MOUNT} /tmp || exit 125
cd "$2" || exit 1
exec sh -c "$1"`;

const UNKERNEL_DEFAULT_MEMORY_MIB = 256;
const UNKERNEL_MIN_MEMORY_MIB = 64;
const UNKERNEL_MAX_MEMORY_MIB = 4096;
const UNKERNEL_DEFAULT_TIMEOUT_MS = 60_000;
const UNKERNEL_DEFAULT_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
/** Exit status of a command the watchdog killed (matches coreutils `timeout`). */
export const UNKERNEL_TIMEOUT_EXIT_CODE = 124;
/** Exit status of a command cancelled through its AbortSignal. */
const UNKERNEL_ABORT_EXIT_CODE = 130;
/** How long teardown waits for the VM to report its exit after `stop()`. */
const TEARDOWN_WAIT_MS = 5_000;

export type UnkernelSupport =
	{ supported: true; target: string } | { supported: false; target: string; reason: string };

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
 * Whether this host can boot unkernel: a supported OS/architecture and the
 * WebAssembly JSPI APIs (`WebAssembly.Suspending` / `WebAssembly.promising`).
 */
export function checkUnkernelSupport(
	platform: string = process.platform,
	arch: string = process.arch,
): UnkernelSupport {
	const target = `${platform}-${arch}`;
	if (!(UNKERNEL_SUPPORTED_TARGETS as readonly string[]).includes(target)) {
		return {
			supported: false,
			target,
			reason: `supported targets are ${UNKERNEL_SUPPORTED_TARGETS.join(", ")}`,
		};
	}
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
	/** Most bytes each of stdout and stderr may hold before the guest program is killed. Default 8 MiB. */
	maxOutputBytes?: number;
	/** Run the kernel on a worker thread (default true; the watchdog relies on it to kill a livelocked guest). */
	worker?: boolean;
	/** Override the platform/arch the support check uses (tests). */
	platform?: string;
	arch?: string;
	/** Kernel image path override (tests); defaults to the embedded `unkernel.wasm`. */
	kernelPath?: string;
	/** Module loader override (tests); lets unit tests exercise exec/watchdog/error paths on non-arm64 hosts. */
	loadModule?: () => Promise<UnkernelModule>;
}

export interface UnkernelExecOptions {
	/** Working directory in the guest. Default `/home/user`. */
	cwd?: string;
	/** Extra environment variables, applied over the guest's fixed environment. */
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
	/** Always `"deny"`: the guest has no network device. */
	readonly network: "deny";
	readonly memoryMiB: number;
	readonly timeoutMs: number;
	exec(command: string, options?: UnkernelExecOptions): Promise<UnkernelExecResult>;
}

type UnkernelModule = typeof import("unkernel");
type KernelHandle = Awaited<ReturnType<UnkernelModule["createKernel"]>>;

let unkernelModule: Promise<UnkernelModule> | null = null;

/** Loaded lazily so just-bash-only processes never evaluate unkernel's ~2 MB of JS. */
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
		24 * 60 * 60 * 1000,
	);
	const maxOutputBytes = validatePositiveInt(
		"maxOutputBytes",
		options.maxOutputBytes ?? UNKERNEL_DEFAULT_MAX_OUTPUT_BYTES,
		1,
		256 * 1024 * 1024,
	);
	const worker = options.worker ?? true;
	const fs = options.clusterFs;
	const getUnkernel = options.loadModule ?? loadUnkernel;

	async function exec(
		command: string,
		execOptions: UnkernelExecOptions = {},
	): Promise<UnkernelExecResult> {
		if (!support.supported) throw new UnkernelUnsupportedError(support.target, support.reason);
		const limitMs =
			execOptions.timeoutMs === undefined
				? timeoutMs
				: validatePositiveInt("timeoutMs", execOptions.timeoutMs, 1, 24 * 60 * 60 * 1000);
		const signal = execOptions.signal;
		if (signal?.aborted) {
			return {
				stdout: "",
				stderr: "unkernel: aborted before start\n",
				exitCode: UNKERNEL_ABORT_EXIT_CODE,
				timedOut: false,
				aborted: true,
			};
		}

		const uk = await getUnkernel();
		const staged: Array<{ root: string; guest: GuestTreeFs; before: TreeManifest }> = [];
		const mounts: Record<string, { fs: InstanceType<UnkernelModule["MemoryFs"]> }> = {};
		for (const root of UNKERNEL_SYNCED_ROOTS) {
			const guest = new uk.MemoryFs();
			const before = await stageTreeIntoGuest(fs, root, guest);
			staged.push({ root, guest, before });
			mounts[guestMountPoint(root)] = { fs: guest };
		}

		// One watchdog covers boot and the command: a kernel that wedges while
		// booting is reclaimed the same way as one that wedges mid-command.
		const watchdog = delay<Outcome>(limitMs, { kind: "timeout" });
		let onAbort: (() => void) | undefined;
		const aborted = new Promise<Outcome>((resolve) => {
			onAbort = () => resolve({ kind: "aborted" });
			signal?.addEventListener("abort", onAbort, { once: true });
		});

		const bootPromise = uk.createKernel({
			kernel: loadUnkernelKernel(options.kernelPath),
			memoryMiB,
			memoryFallbackMiB: [],
			cpus: 1,
			jit: false,
			worker,
			mounts,
			log: () => {},
		} as Parameters<UnkernelModule["createKernel"]>[0]) as Promise<KernelHandle>;

		let vm: KernelHandle | null = null;
		let outcome: Outcome;
		try {
			const booted = await Promise.race([
				bootPromise.then(
					(handle) => ({ kind: "booted" as const, handle }),
					(error: unknown) => ({
						kind: "error" as const,
						message: `boot failed: ${errorMessage(error)}`,
					}),
				),
				watchdog.promise,
				aborted,
			]);
			if (booted.kind === "booted") {
				vm = booted.handle;
				const run = vm
					.exec("sh", ["-c", GUEST_PRELUDE, "sh", command, execOptions.cwd ?? "/home/user"], {
						cwd: "/",
						env: execOptions.env,
						input: execOptions.stdin,
						maxBuffer: maxOutputBytes,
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
				outcome = await Promise.race([run, watchdog.promise, aborted]);
			} else {
				outcome = booted;
				// The boot lost the race; reclaim the VM whenever it does come up.
				void bootPromise.then(
					(late) => late.stop(),
					() => {},
				);
			}
		} finally {
			watchdog.cancel();
			if (onAbort) signal?.removeEventListener("abort", onAbort);
			if (vm) {
				// stop() terminates the kernel's worker thread, which reclaims a
				// guest that never yields (pithings/unkernel#6).
				vm.stop();
				const settle = delay(TEARDOWN_WAIT_MS, null);
				await Promise.race([vm.exited.catch(() => null), settle.promise]);
				settle.cancel();
			}
		}

		// Guest writes reach the in-memory mounts as they happen, so even a
		// timed-out or aborted command's partial writes are synced back: the
		// ClusterFs mirrors what the guest did, as it does for just-bash.
		for (const { root, guest, before } of staged) {
			await writeGuestTreeBack(fs, root, before, readGuestTree(guest));
		}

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

	return {
		kind: "unkernel",
		support,
		network: "deny",
		memoryMiB,
		timeoutMs,
		exec,
	};
}
