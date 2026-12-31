/**
 * An interactive terminal on its own unkernel VM (#613).
 *
 * Every session boots a dedicated kernel and runs a login shell on a pty, so
 * a shell tab never takes the agent executor's serialized `bms_bash` lock and
 * an agent VM reset (watchdog, idle teardown, network-policy change) never
 * kills a user shell.
 *
 * The guest's `/home/user` is an in-memory 9p mount staged from the ClusterFs
 * at boot and kept in sync both ways while the shell runs:
 *
 * - Outbound: the guest's own writes mark their paths dirty and arm a short
 *   idle debounce. A flush writes the guest tree's diff back to the ClusterFs
 *   ({@link writeGuestTreeBack}) and, with `persistence`, records it through
 *   {@link persistWorkspaceChanges} (hash-to-hash OCC inside `BEGIN
 *   IMMEDIATE`, `insertRow` / `updateRow` / `softDelete`, so the change
 *   replicates over `change_log`). The shell's exit flushes once more.
 * - Inbound: `file:changed` events under `/home/user` (agent tool writes,
 *   rehydrated peer edits) are applied to the live guest for every path the
 *   guest has not dirtied since its last flush. The next flush reports
 *   concurrent changes it replaces, whether they were already in the live
 *   workspace or detected by the database OCC check.
 */

import type { Database } from "bun:sqlite";
import type { TypedEventEmitter } from "@bound/shared";
import { isCapturePath, snapshotWorkspace } from "../cluster-fs";
import { saveWorkspaceEdits, type WorkspaceSave } from "../fs-persist";
import { forgetWriter, openBaseline } from "../unsaved-edits";
import type { IFileSystem } from "../vfs";
import { asWorkspaceWriter } from "../workspace-writers";
import { loadUnkernelKernel } from "./assets";
import { protectGuestCaptures } from "./capture-mount";
import {
	claimUnkernelDataDisk,
	createUnkernelDataDiskFromTemplate,
	ensureUnkernelDataDisk,
	type ResolvedUnkernelDataDisk,
	type UnkernelDataDiskOptions,
	type UnkernelDataDiskTemplateModule,
} from "./data-disk";
import {
	type GuestPtySpawner,
	spawnGuestPty,
	type UnkernelPty,
	type UnkernelSubprocessEnd,
} from "./executor";
import {
	type GuestTreeFs,
	hashTreeBytes,
	readGuestTree,
	stageTreeIntoGuest,
	stampGuestMtime,
	type TreeManifest,
	writeGuestTreeBack,
} from "./workspace-bridge";

/** The ClusterFs subtree a terminal guest mounts and syncs. */
const PTY_SYNCED_ROOT = "/home/user";
const DEFAULT_FLUSH_DEBOUNCE_MS = 750;
const DEFAULT_INBOUND_DEBOUNCE_MS = 50;
const DEFAULT_MEMORY_MIB = 256;
const STOP_WAIT_MS = 5_000;
/** How long teardown waits for the guest to sync its data disk before stopping it. */
const DATA_DISK_SYNC_WAIT_MS = 5_000;
/** Links followed for one path before it counts as a loop; the ClusterFs resolver's limit. */
const MAX_SYMLINK_DEPTH = 40;

/** A guest `MemoryFs` change, as `onChange` reports it. */
interface GuestChange {
	type: string;
	path: string;
	to?: string;
}

/** The guest mount: the bridge's tree operations plus guest change events. */
export interface PtyGuestFs extends GuestTreeFs {
	onChange(listener: (change: GuestChange) => void): () => void;
}

/** The booted kernel: a pty spawner plus the lifecycle calls teardown needs. */
interface PtyKernel extends GuestPtySpawner {
	stop(): unknown;
	sync?(): unknown;
	readonly exited: Promise<unknown>;
	exec?(file: string, args: readonly string[], opts?: Record<string, unknown>): Promise<unknown>;
}

/** The slice of the `unkernel` module a terminal session needs. */
export interface PtyKernelModule {
	MemoryFs: new () => PtyGuestFs;
	createKernel(options: Record<string, unknown>): Promise<PtyKernel>;
}

export interface UnkernelPtySessionOptions {
	/** The ClusterFs `/home/user` is staged from and flushed back to. */
	clusterFs: IFileSystem;
	/** Record flushed changes in `files` (outbox writes that replicate). */
	persistence?: { db: Database; siteId: string };
	/** `file:changed` source for inbound sync and target of persisted events. */
	eventBus?: TypedEventEmitter;
	/** Window size. Default 80 by 24. */
	cols?: number;
	rows?: number;
	/** Program to run; default the guest user's login shell. */
	shell?: string;
	args?: readonly string[];
	/** Extra environment for the shell. */
	env?: Record<string, string>;
	/** Guest memory in MiB. Default 256. */
	memoryMiB?: number;
	/** Read-only distro image path (the agent executor's resolved image); default the base system. */
	distroPath?: string;
	/**
	 * Persistent data disk for the guest root's changes (#828), attached only
	 * with `distroPath`. Every terminal shares one image, so a boot claims it
	 * first; while another terminal holds it this one boots without it (its
	 * root changes then last only until it closes) and `dataDisk` reports null.
	 */
	dataDisk?: UnkernelDataDiskOptions;
	/** Idle debounce before guest writes flush back, in ms. Default 750. */
	flushDebounceMs?: number;
	/** Debounce for inbound host edits, in ms. Default 50. */
	inboundDebounceMs?: number;
	/** Run the kernel on a worker thread. Default true. */
	worker?: boolean;
	/** Kernel image override (tests). */
	kernelPath?: string;
	/** Module loader override (tests). */
	loadModule?: () => Promise<PtyKernelModule>;
	/** Paths a flush overwrote while another writer had changed them (LWW notice). */
	onConflict?: (paths: string[]) => void;
	/** Conflicting paths whose stored versions were kept. */
	onSkippedConflict?: (paths: string[]) => void;
	/** Changes a flush could not record; they stay in the ClusterFs and are retried. */
	onUnsaved?: (files: Array<{ path: string; detail: string }>) => void;
	/** Changes reported through `onUnsaved` that have been stored since. */
	onSavedLater?: (paths: string[]) => void;
	/** Deletions kept back until the unsaved files their content may have moved to are settled. */
	onHeldDeletions?: (held: NonNullable<WorkspaceSave["heldDeletions"]>) => void;
	/** Deletions reported through `onHeldDeletions` that gave way to a newer stored version. */
	onAbandonedDeletions?: (paths: string[]) => void;
	/** A flush stored an earlier edit that belongs to another writer. */
	onStoredForOwner?: (path: string, owner: string) => void;
	/** Log line for a change that could not be recorded; never carries file contents. */
	warn?: (message: string, context: Record<string, unknown>) => void;
	/** A background flush or inbound apply failed. */
	onSyncError?: (error: unknown) => void;
}

/** A terminal shell on its own VM, with `/home/user` kept in sync. */
export interface UnkernelPtySession extends UnkernelPty {
	/** Write the guest's pending changes back now. */
	flush(): Promise<void>;
	/** Guest-relative paths dirtied since the last flush. */
	readonly dirtyPaths: ReadonlySet<string>;
	/** The data disk this VM booted with, or `null` (none configured, held by another terminal, or a base-system boot). */
	readonly dataDisk: ResolvedUnkernelDataDisk | null;
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** A guest change path as a mount-relative path with a leading `/`. */
function normalizeGuestPath(path: string): string {
	const trimmed = path.replace(/\/+$/, "");
	if (trimmed === "" || trimmed === ".") return "/";
	return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

async function defaultLoadModule(): Promise<PtyKernelModule> {
	return (await import("unkernel")) as unknown as PtyKernelModule;
}

/**
 * Every path that decides what the symlink `path` reads as: the links it goes
 * through and the entry it ends at, whether or not that exists. Empty when
 * `path` is not a symlink.
 */
async function pathsBehindLink(fs: IFileSystem, path: string): Promise<string[]> {
	const linkTarget = async (at: string): Promise<string | null> => {
		try {
			return (await fs.lstat(at)).isSymbolicLink ? await fs.readlink(at) : null;
		} catch {
			return null;
		}
	};
	const first = await linkTarget(path);
	if (first === null) return [];
	const behind = new Set<string>();
	let hops = 1;
	const segments = (at: string) => at.split("/").filter(Boolean);
	let pending = segments(fs.resolvePath(path.slice(0, path.lastIndexOf("/")) || "/", first));
	let resolved = "";
	while (pending.length > 0) {
		const candidate = `${resolved}/${pending.shift()}`;
		const target = await linkTarget(candidate);
		if (target === null) {
			resolved = candidate;
			continue;
		}
		// A path may cross one link twice, so a repeat alone is not a loop.
		if (++hops > MAX_SYMLINK_DEPTH) break;
		behind.add(candidate);
		pending = [...segments(fs.resolvePath(resolved || "/", target)), ...pending];
		resolved = "";
	}
	return [...behind, resolved];
}

/**
 * Claim and open the session's data disk, or `null` when none applies or
 * another terminal holds it. The returned release must run after the VM stops.
 */
async function acquireDataDisk(
	options: UnkernelPtySessionOptions,
): Promise<{ disk: ResolvedUnkernelDataDisk; release: () => void } | null> {
	const spec = options.dataDisk;
	if (!spec || !options.distroPath) return null;
	const release = claimUnkernelDataDisk(spec.path);
	if (!release) return null;
	try {
		const disk = await ensureUnkernelDataDisk(spec, async (path) => {
			const uk = (await import("unkernel/node")) as unknown as UnkernelDataDiskTemplateModule;
			await createUnkernelDataDiskFromTemplate(uk, loadUnkernelKernel(options.kernelPath), path);
		});
		return { disk, release };
	} catch (error) {
		release();
		throw new Error(`unkernel data disk ${spec.path}: ${errorText(error)}`, { cause: error });
	}
}

/**
 * Boot a dedicated VM with `/home/user` staged from the ClusterFs and start
 * a shell on a pty in it. Rejects when the VM cannot boot or the shell
 * cannot start; the VM is stopped in either case.
 */
export async function createUnkernelPtySession(
	options: UnkernelPtySessionOptions,
): Promise<UnkernelPtySession> {
	const fs = options.clusterFs;
	const root = PTY_SYNCED_ROOT;
	const flushDebounceMs = options.flushDebounceMs ?? DEFAULT_FLUSH_DEBOUNCE_MS;
	const inboundDebounceMs = options.inboundDebounceMs ?? DEFAULT_INBOUND_DEBOUNCE_MS;
	const reportError = options.onSyncError ?? (() => {});
	const uk = await (options.loadModule ?? defaultLoadModule)();

	const guest = new uk.MemoryFs();
	let synced: TreeManifest = await stageTreeIntoGuest(fs, root, guest);
	const dirty = new Set<string>();
	const pendingInbound = new Set<string>();
	let flushTimer: ReturnType<typeof setTimeout> | undefined;
	let inboundTimer: ReturnType<typeof setTimeout> | undefined;
	let queue: Promise<void> = Promise.resolve();
	let finished = false;
	const writer = `terminal:${crypto.randomUUID()}`;

	function serialize(task: () => Promise<void>): Promise<void> {
		const run = queue.then(task);
		queue = run.catch((error: unknown) => reportError(error));
		return run;
	}

	const unsubscribeGuest = guest.onChange((change) => {
		dirty.add(normalizeGuestPath(change.path));
		if (change.to !== undefined && change.type === "rename")
			dirty.add(normalizeGuestPath(change.to));
		scheduleFlush();
	});

	function scheduleFlush(): void {
		if (finished) return;
		if (flushTimer !== undefined) clearTimeout(flushTimer);
		flushTimer = setTimeout(() => {
			flushTimer = undefined;
			void flush().catch(() => {});
		}, flushDebounceMs);
		flushTimer.unref?.();
	}

	async function flushNow(): Promise<void> {
		if (dirty.size === 0) return;
		dirty.clear();
		const pre = options.persistence ? await snapshotWorkspace(fs) : null;
		// Hydration must not load a peer's version between the write-back and the save.
		const closeBaseline = pre ? openBaseline(fs, pre, coversPath) : undefined;
		try {
			await writeBackAndSave(pre);
		} finally {
			closeBaseline?.();
		}
	}

	const coversPath = (path: string) => path.startsWith(`${root}/`);

	async function writeBackAndSave(pre: Map<string, string> | null): Promise<void> {
		// Read before the write-back: a deletion leaves nothing to follow.
		const behindBefore = new Map<string, string[]>();
		for (const path of pre?.keys() ?? []) {
			const behind = await pathsBehindLink(fs, path);
			if (behind.length > 0) behindBefore.set(path, behind);
		}
		const beforeGuest = synced;
		const afterGuest = readGuestTree(guest);
		// The terminal is the writer of what its shell changed (#907).
		const summary = await asWorkspaceWriter({ writer }, () =>
			writeGuestTreeBack(fs, root, beforeGuest, afterGuest),
		);
		synced = summary.synced;
		if (!pre || !options.persistence || !options.eventBus) return;
		if (summary.written.length === 0 && summary.removed.length === 0) return;
		const post = await snapshotWorkspace(fs);
		// An agent can edit the workspace while this runs. Its changes are its own to
		// save: this flush sees only part of them, such as a move's missing source.
		const written = new Set(summary.written);
		const touched = (path: string) =>
			written.has(path) ||
			summary.removed.some((gone) => path === gone || path.startsWith(`${gone}/`));
		const before = new Map(post);
		for (const path of new Set([...pre.keys(), ...post.keys()])) {
			if (pre.get(path) === post.get(path)) continue;
			const shellChanged =
				touched(path) ||
				behindBefore.get(path)?.some(touched) ||
				(await pathsBehindLink(fs, path)).some(touched);
			if (!shellChanged) continue;
			const hash = pre.get(path);
			if (hash === undefined) before.delete(path);
			else before.set(path, hash);
		}
		const saved = await saveWorkspaceEdits({
			db: options.persistence.db,
			siteId: options.persistence.siteId,
			fs,
			before,
			after: post,
			eventBus: options.eventBus,
			writer,
			covers: coversPath,
			warn: options.warn,
			onStoredForOwner: options.onStoredForOwner,
		});
		if (saved.unsaved.length > 0) options.onUnsaved?.(saved.unsaved);
		if (saved.savedLater.length > 0) options.onSavedLater?.(saved.savedLater);
		if (saved.heldDeletions) options.onHeldDeletions?.(saved.heldDeletions);
		if (saved.abandonedDeletions.length > 0) {
			options.onAbandonedDeletions?.(saved.abandonedDeletions);
		}
		saved.markUnsavedReported(saved.unsaved.map(({ path }) => path));
		const dbConflicts = new Set(saved.conflictPaths);
		const fileHash = (entry: ReturnType<TreeManifest["get"]>) =>
			entry?.kind === "file" ? entry.hash : undefined;
		const overwritten = saved.changedPaths.filter((path) => {
			if (dbConflicts.has(path)) return true;
			// A capture can only be removed, so its removal replaces nobody's edit.
			if (isCapturePath(path)) return false;
			const rel = path.slice(root.length);
			const baseline = fileHash(beforeGuest.get(rel));
			const final = fileHash(afterGuest.get(rel));
			return baseline !== final && baseline !== pre.get(path) && final === post.get(path);
		});
		if (overwritten.length > 0) options.onConflict?.(overwritten);
		if (dbConflicts.size > 0) {
			const changed = new Set(saved.changedPaths);
			const skipped = saved.conflictPaths.filter((path) => !changed.has(path));
			if (skipped.length > 0) options.onSkippedConflict?.(skipped);
		}
	}

	function flush(): Promise<void> {
		if (flushTimer !== undefined) {
			clearTimeout(flushTimer);
			flushTimer = undefined;
		}
		return serialize(flushNow);
	}

	/** Whether `rel`, an ancestor, or a descendant is dirty in the guest. */
	function guestDirtied(rel: string): boolean {
		for (const path of dirty) {
			if (path === rel || rel.startsWith(`${path}/`) || path.startsWith(`${rel}/`)) return true;
		}
		return false;
	}

	function forgetSubtree(rel: string): void {
		for (const key of [...synced.keys()]) {
			if (key === rel || key.startsWith(`${rel}/`)) synced.delete(key);
		}
	}

	function noteAncestors(rel: string): void {
		let parent = rel.slice(0, rel.lastIndexOf("/"));
		while (parent.length > 0 && !synced.has(parent)) {
			synced.set(parent, { kind: "dir" });
			parent = parent.slice(0, parent.lastIndexOf("/"));
		}
	}

	/** Bring one host path into the guest unless the guest changed it first. */
	async function applyInboundPath(rel: string): Promise<boolean> {
		if (guestDirtied(rel)) return false;
		const abs = `${root}${rel}`;
		const known = synced.get(rel);
		if (!(await fs.exists(abs))) {
			if (!known) return false;
			guest.rm(rel, { recursive: true, force: true });
			forgetSubtree(rel);
			return true;
		}
		const st = await fs.lstat(abs);
		if (st.isSymbolicLink) {
			const target = await fs.readlink(abs);
			if (known?.kind === "symlink" && known.target === target) return false;
			if (known) guest.rm(rel, { recursive: true, force: true });
			forgetSubtree(rel);
			guest.writeLink(rel, target);
			noteAncestors(rel);
			synced.set(rel, { kind: "symlink", target });
			return true;
		}
		if (st.isDirectory) {
			if (known?.kind === "dir") return false;
			if (known) guest.rm(rel, { recursive: true, force: true });
			guest.mkdirp(rel);
			noteAncestors(rel);
			synced.set(rel, { kind: "dir" });
			return true;
		}
		const bytes = await fs.readFileBuffer(abs);
		const hash = hashTreeBytes(bytes);
		if (known?.kind === "file" && known.hash === hash) return false;
		if (known && known.kind !== "file") {
			guest.rm(rel, { recursive: true, force: true });
			forgetSubtree(rel);
		}
		guest.writeFile(rel, bytes);
		const mtimeMs = st.mtime instanceof Date ? st.mtime.getTime() : Number.NaN;
		stampGuestMtime(guest, rel, Number.isFinite(mtimeMs) ? mtimeMs : undefined);
		noteAncestors(rel);
		synced.set(rel, { kind: "file", hash });
		return true;
	}

	async function applyInbound(): Promise<void> {
		const paths = [...pendingInbound].sort((a, b) => a.length - b.length);
		pendingInbound.clear();
		let applied = false;
		for (const rel of paths) {
			if (await applyInboundPath(rel)) applied = true;
		}
		// The guest's 9p client caches pages; drop them so the shell reads the new bytes.
		if (applied && kernel?.exec) {
			await kernel
				.exec("sh", ["-c", "echo 3 > /proc/sys/vm/drop_caches"], {
					...(options.distroPath ? { user: "root" } : {}),
				})
				.catch(() => {});
		}
	}

	const onFileChanged = (event: { path: string }): void => {
		if (finished) return;
		if (event.path !== root && !event.path.startsWith(`${root}/`)) return;
		const rel = event.path === root ? "/" : event.path.slice(root.length);
		if (rel === "/") return;
		pendingInbound.add(rel);
		if (inboundTimer !== undefined) return;
		inboundTimer = setTimeout(() => {
			inboundTimer = undefined;
			void serialize(applyInbound).catch(() => {});
		}, inboundDebounceMs);
		inboundTimer.unref?.();
	};

	let kernel: PtyKernel | null = null;
	let dataDisk: Awaited<ReturnType<typeof acquireDataDisk>> = null;
	try {
		dataDisk = await acquireDataDisk(options);
	} catch (error) {
		unsubscribeGuest();
		throw new Error(`unkernel: terminal boot failed: ${errorText(error)}`);
	}
	const bootDisk = dataDisk?.disk ?? null;
	const releaseDisk = dataDisk?.release ?? (() => {});
	try {
		kernel = await uk.createKernel({
			kernel: loadUnkernelKernel(options.kernelPath),
			...(options.distroPath ? { distro: options.distroPath } : {}),
			...(bootDisk ? { disks: [{ kind: "file", path: bootDisk.path }] } : {}),
			memoryMiB: options.memoryMiB ?? DEFAULT_MEMORY_MIB,
			memoryFallbackMiB: [],
			cpus: 1,
			jit: false,
			worker: options.worker ?? true,
			mounts: { [root]: { fs: protectGuestCaptures(guest, root) } },
			log: () => {},
		});
	} catch (error) {
		unsubscribeGuest();
		releaseDisk();
		throw new Error(`unkernel: terminal boot failed: ${errorText(error)}`);
	}
	const vm = kernel;

	/** Bounded wait for `promise`, so a stuck guest cannot hold teardown. */
	async function bounded(promise: Promise<unknown>, ms: number): Promise<void> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		await Promise.race([
			promise.catch(() => null),
			new Promise<void>((resolve) => {
				timer = setTimeout(resolve, ms);
				timer.unref?.();
			}),
		]);
		if (timer !== undefined) clearTimeout(timer);
	}

	async function stopVm(): Promise<void> {
		// Flush the guest's page cache to the data disk before the worker is killed.
		if (bootDisk && typeof vm.sync === "function") {
			await bounded(
				Promise.resolve().then(() => vm.sync?.()),
				DATA_DISK_SYNC_WAIT_MS,
			);
		}
		try {
			const stopped = vm.stop() as unknown;
			if (stopped instanceof Promise) await stopped.catch(() => {});
		} catch {
			// A VM that already exited may refuse stop().
		}
		await bounded(Promise.resolve(vm.exited), STOP_WAIT_MS);
		releaseDisk();
	}

	let pty: UnkernelPty;
	try {
		pty = await spawnGuestPty(vm, options.shell, options.args, {
			cwd: root,
			cols: options.cols,
			rows: options.rows,
			...(options.env && { env: options.env }),
			...(options.distroPath ? { user: "root" } : {}),
		});
	} catch (error) {
		unsubscribeGuest();
		await stopVm();
		throw new Error(`unkernel: terminal shell failed to start: ${errorText(error)}`);
	}

	options.eventBus?.on("file:changed", onFileChanged);

	let finishing: Promise<void> | null = null;
	function finish(): Promise<void> {
		finishing ??= (async () => {
			finished = true;
			options.eventBus?.off("file:changed", onFileChanged);
			if (inboundTimer !== undefined) clearTimeout(inboundTimer);
			inboundTimer = undefined;
			await flush().catch(() => {});
			forgetWriter(fs, writer);
			unsubscribeGuest();
			await stopVm();
		})();
		return finishing;
	}

	const ended: Promise<UnkernelSubprocessEnd> = pty.ended.then(async (end) => {
		await finish();
		return end;
	});

	return {
		pid: pty.pid,
		get cols() {
			return pty.cols;
		},
		get rows() {
			return pty.rows;
		},
		output: pty.output,
		write: (data) => pty.write(data),
		resize: (cols, rows) => pty.resize(cols, rows),
		kill: (signal) => pty.kill(signal),
		close: async () => {
			await pty.close().catch(() => {});
			await finish();
		},
		ended,
		flush,
		get dirtyPaths() {
			return dirty;
		},
		dataDisk: bootDisk,
	};
}
