/**
 * Bridge between Bound's `ClusterFs` and the unkernel guest's 9p mounts.
 *
 * `/home/user` and `/tmp` are served to the guest from in-memory guest
 * filesystems (unkernel `MemoryFs`). A freshly booted VM gets the full
 * ClusterFs subtree staged into them ({@link stageTreeIntoGuest}). A warm VM
 * keeps its mounts across commands: before each command only the paths the
 * host changed since the last sync are applied to the guest
 * ({@link syncHostTreeIntoGuest}), and after it only the paths the guest
 * changed are written back ({@link writeGuestTreeBack}). Only the ClusterFs
 * is ever mounted: the guest never sees a host path, and unkernel's
 * `nodeFs()` adapter is not used.
 *
 * Write-back goes through the ClusterFs's ordinary mutators, so the agent
 * loop's pre/post `snapshotWorkspace` diff and `persistWorkspaceChanges` see
 * guest writes exactly like any other VFS write and keep OCC persistence
 * (invariant #5) unchanged.
 */

import { createHash } from "node:crypto";
import type { IFileSystem } from "../vfs";

/** The subset of unkernel's `MemoryFs` the bridge drives. */
export interface GuestTreeFs {
	writeFile(path: string, content: Uint8Array, opts?: { mode?: number }): void;
	readFile(path: string): Uint8Array;
	mkdirp(path: string, opts?: { mode?: number }): void;
	writeLink(path: string, target: string): void;
	readlink(path: string): string;
	rm(path: string, opts?: { recursive?: boolean; force?: boolean }): void;
	list(path?: string): string[];
	stat(path: string): { type: "file" | "dir" | "symlink"; mode?: number } | undefined;
	/** Set attributes (here: the mtime a staged file carries over from the ClusterFs). */
	setattr?(path: string, attr: { atimeMs?: number; mtimeMs?: number }): void;
}

type Entry =
	| { kind: "dir"; mode?: number }
	| { kind: "file"; hash: string; bytes?: Uint8Array; mode?: number; mtimeMs?: number }
	| { kind: "symlink"; target: string };

/** Relative path (leading `/`, root = `/`) → entry signature. */
export type TreeManifest = Map<string, Entry>;

/** SHA-256 of `bytes`, as manifests record file contents. */
export function hashTreeBytes(bytes: Uint8Array): string {
	return hashBytes(bytes);
}

function hashBytes(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

function join(root: string, rel: string): string {
	return rel === "/" ? root : `${root}${rel}`;
}

function childRel(parent: string, name: string): string {
	return parent === "/" ? `/${name}` : `${parent}/${name}`;
}

/**
 * Read the ClusterFs subtree at `root`, file bytes included. A missing root
 * reads as an empty manifest (no `/` entry).
 */
async function readHostTree(fs: IFileSystem, root: string): Promise<TreeManifest> {
	const manifest: TreeManifest = new Map();
	if (!(await fs.exists(root))) return manifest;
	manifest.set("/", { kind: "dir" });

	const walk = async (rel: string): Promise<void> => {
		const abs = join(root, rel);
		for (const name of (await fs.readdir(abs)).sort()) {
			const childPath = childRel(rel, name);
			const childAbs = join(root, childPath);
			const st = await fs.lstat(childAbs);
			if (st.isSymbolicLink) {
				manifest.set(childPath, { kind: "symlink", target: await fs.readlink(childAbs) });
			} else if (st.isDirectory) {
				manifest.set(childPath, { kind: "dir", mode: st.mode & 0o7777 });
				await walk(childPath);
			} else if (st.isFile) {
				const bytes = await fs.readFileBuffer(childAbs);
				const mtimeMs = st.mtime instanceof Date ? st.mtime.getTime() : Number.NaN;
				manifest.set(childPath, {
					kind: "file",
					hash: hashBytes(bytes),
					bytes,
					mode: st.mode & 0o7777,
					...(Number.isFinite(mtimeMs) ? { mtimeMs } : {}),
				});
			}
		}
	};
	await walk("/");
	return manifest;
}

/** A manifest without file bytes: what a sync keeps between commands. */
function withoutBytes(manifest: TreeManifest): TreeManifest {
	const out: TreeManifest = new Map();
	for (const [rel, entry] of manifest) {
		out.set(rel, entry.kind === "file" ? { kind: "file", hash: entry.hash } : entry);
	}
	return out;
}

function sameEntry(a: Entry, b: Entry): boolean {
	if (a.kind !== b.kind) return false;
	if (a.kind === "file" && b.kind === "file") return a.hash === b.hash;
	if (a.kind === "symlink" && b.kind === "symlink") return a.target === b.target;
	return true;
}

interface TreeDiff {
	/** Paths to remove, deepest first, none beneath another removed path. */
	remove: string[];
	/** Entries to create or replace, shallowest first. */
	write: Array<[string, Entry]>;
}

/** What turns `before` into `after`; a kind change is a removal plus a creation. */
function diffTrees(before: TreeManifest, after: TreeManifest): TreeDiff {
	const removed = [...before.entries()]
		.filter(([rel, entry]) => {
			if (rel === "/") return false;
			const next = after.get(rel);
			return next === undefined || next.kind !== entry.kind;
		})
		.map(([rel]) => rel)
		.sort((a, b) => b.length - a.length);
	const removedSet = new Set(removed);
	const remove = removed.filter(
		(rel) => !removed.some((other) => other !== rel && rel.startsWith(`${other}/`)),
	);
	const write = [...after.entries()]
		.filter(([rel, entry]) => {
			const prev = before.get(rel);
			return prev === undefined || !sameEntry(prev, entry) || removedSet.has(rel);
		})
		.sort(([a], [b]) => a.length - b.length || a.localeCompare(b));
	return { remove, write };
}

function applyToGuest(guest: GuestTreeFs, before: TreeManifest, diff: TreeDiff): number {
	for (const rel of diff.remove) guest.rm(rel, { recursive: true, force: true });
	for (const [rel, entry] of diff.write) {
		if (rel === "/") continue;
		if (entry.kind === "dir") {
			guest.mkdirp(rel, entry.mode === undefined ? undefined : { mode: entry.mode });
		} else if (entry.kind === "symlink") {
			if (before.get(rel)?.kind === "symlink") guest.rm(rel, { force: true });
			guest.writeLink(rel, entry.target);
		} else if (entry.bytes) {
			guest.writeFile(
				rel,
				entry.bytes,
				entry.mode === undefined ? undefined : { mode: entry.mode },
			);
			stampGuestMtime(guest, rel, entry.mtimeMs);
		}
	}
	return diff.remove.length + diff.write.filter(([rel]) => rel !== "/").length;
}

/**
 * Give a guest file the ClusterFs file's mtime. `MemoryFs.writeFile` stamps
 * the write time, which would make every staged file look as old as the VM.
 */
export function stampGuestMtime(
	guest: GuestTreeFs,
	rel: string,
	mtimeMs: number | undefined,
): void {
	if (mtimeMs === undefined || !guest.setattr) return;
	guest.setattr(rel, { atimeMs: mtimeMs, mtimeMs });
}

/**
 * Copy the ClusterFs subtree at `root` into an empty `guest`, returning the
 * manifest later syncs diff against. A missing root stages an empty tree.
 */
export async function stageTreeIntoGuest(
	fs: IFileSystem,
	root: string,
	guest: GuestTreeFs,
): Promise<TreeManifest> {
	const host = await readHostTree(fs, root);
	applyToGuest(guest, new Map(), diffTrees(new Map(), host));
	return withoutBytes(host);
}

export interface HostSyncResult {
	/** The manifest guest and ClusterFs now share. */
	synced: TreeManifest;
	/** How many guest paths were removed, created, or replaced. */
	applied: number;
}

/**
 * Bring a warm guest tree up to date with the ClusterFs: `synced` is what the
 * two held in common after the previous command, and only the paths the host
 * changed since then are touched in `guest`.
 */
export async function syncHostTreeIntoGuest(
	fs: IFileSystem,
	root: string,
	guest: GuestTreeFs,
	synced: TreeManifest,
): Promise<HostSyncResult> {
	const host = await readHostTree(fs, root);
	const applied = applyToGuest(guest, synced, diffTrees(synced, host));
	return { synced: withoutBytes(host), applied };
}

/** Read the guest tree's final state. */
export function readGuestTree(guest: GuestTreeFs): TreeManifest {
	const manifest: TreeManifest = new Map([["/", { kind: "dir" }]]);
	const walk = (rel: string): void => {
		for (const name of guest.list(rel).sort()) {
			const childPath = childRel(rel, name);
			const st = guest.stat(childPath);
			if (!st) continue;
			if (st.type === "symlink") {
				manifest.set(childPath, { kind: "symlink", target: guest.readlink(childPath) });
			} else if (st.type === "dir") {
				manifest.set(childPath, { kind: "dir" });
				walk(childPath);
			} else {
				const bytes = guest.readFile(childPath);
				manifest.set(childPath, { kind: "file", hash: hashBytes(bytes), bytes });
			}
		}
	};
	walk("/");
	return manifest;
}

export interface WriteBackSummary {
	written: string[];
	removed: string[];
	/** `after` without file bytes: the manifest the next host sync diffs against. */
	synced: TreeManifest;
}

/**
 * Apply the difference between `before` (what guest and ClusterFs last held
 * in common) and `after` (the guest's tree now) to the ClusterFs subtree at
 * `root`. Unchanged paths are not touched, so a command that only reads
 * leaves the ClusterFs mutation version (and the agent loop's snapshot
 * cache) where it was.
 */
export async function writeGuestTreeBack(
	fs: IFileSystem,
	root: string,
	before: TreeManifest,
	after: TreeManifest,
): Promise<WriteBackSummary> {
	const written: string[] = [];
	const removed: string[] = [];
	const diff = diffTrees(before, after);

	for (const rel of diff.remove) {
		await fs.rm(join(root, rel), { recursive: true, force: true });
		removed.push(join(root, rel));
	}
	for (const [rel, entry] of diff.write) {
		const abs = join(root, rel);
		if (entry.kind === "dir") {
			await fs.mkdir(abs, { recursive: true });
		} else if (entry.kind === "symlink") {
			if (before.get(rel)?.kind === "symlink") await fs.rm(abs, { force: true });
			await fs.symlink(entry.target, abs);
			written.push(abs);
		} else if (entry.bytes) {
			await fs.writeFile(abs, entry.bytes);
			written.push(abs);
		}
	}
	return { written, removed, synced: withoutBytes(after) };
}
