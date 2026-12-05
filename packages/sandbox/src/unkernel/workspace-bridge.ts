/**
 * Copy-in / copy-out bridge between Bound's `ClusterFs` and the unkernel
 * guest's 9p mounts.
 *
 * Each exec stages `/home/user` and `/tmp` from the ClusterFs into fresh
 * in-memory guest filesystems, then writes the guest's final tree back into
 * the ClusterFs. Only the ClusterFs is ever mounted: the guest never sees a
 * host path, and unkernel's `nodeFs()` adapter is not used.
 *
 * Write-back goes through the ClusterFs's ordinary mutators, so the agent
 * loop's pre/post `snapshotWorkspace` diff and `persistWorkspaceChanges` see
 * guest writes exactly like just-bash writes and keep OCC persistence
 * (invariant #5) unchanged.
 */

import { createHash } from "node:crypto";
import type { IFileSystem } from "just-bash";

/** The subset of unkernel's `MemoryFs` the bridge drives. */
export interface GuestTreeFs {
	writeFile(path: string, content: Uint8Array, opts?: { mode?: number }): void;
	readFile(path: string): Uint8Array;
	mkdirp(path: string, opts?: { mode?: number }): void;
	writeLink(path: string, target: string): void;
	readlink(path: string): string;
	list(path?: string): string[];
	stat(path: string): { type: "file" | "dir" | "symlink"; mode?: number } | undefined;
}

type Entry =
	| { kind: "dir" }
	| { kind: "file"; hash: string; bytes?: Uint8Array }
	| { kind: "symlink"; target: string };

/** Relative path (leading `/`, root = `/`) → entry signature. */
export type TreeManifest = Map<string, Entry>;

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
 * Copy the ClusterFs subtree at `root` into `guest`, returning the manifest
 * the write-back diffs against. A missing root stages an empty tree.
 */
export async function stageTreeIntoGuest(
	fs: IFileSystem,
	root: string,
	guest: GuestTreeFs,
): Promise<TreeManifest> {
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
				const target = await fs.readlink(childAbs);
				guest.writeLink(childPath, target);
				manifest.set(childPath, { kind: "symlink", target });
			} else if (st.isDirectory) {
				guest.mkdirp(childPath, { mode: st.mode & 0o7777 });
				manifest.set(childPath, { kind: "dir" });
				await walk(childPath);
			} else if (st.isFile) {
				const bytes = await fs.readFileBuffer(childAbs);
				guest.writeFile(childPath, bytes, { mode: st.mode & 0o7777 });
				manifest.set(childPath, { kind: "file", hash: hashBytes(bytes) });
			}
		}
	};
	await walk("/");
	return manifest;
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

function sameEntry(a: Entry, b: Entry): boolean {
	if (a.kind !== b.kind) return false;
	if (a.kind === "file" && b.kind === "file") return a.hash === b.hash;
	if (a.kind === "symlink" && b.kind === "symlink") return a.target === b.target;
	return true;
}

export interface WriteBackSummary {
	written: string[];
	removed: string[];
}

/**
 * Apply the difference between `before` (what was staged) and `after` (the
 * guest's final tree) to the ClusterFs subtree at `root`. Unchanged paths are
 * not touched, so a command that only reads leaves the ClusterFs mutation
 * version (and the agent loop's snapshot cache) where it was.
 */
export async function writeGuestTreeBack(
	fs: IFileSystem,
	root: string,
	before: TreeManifest,
	after: TreeManifest,
): Promise<WriteBackSummary> {
	const written: string[] = [];
	const removed: string[] = [];

	// Removals first, deepest paths first; a kind change counts as a removal
	// followed by a creation.
	const toRemove = [...before.entries()]
		.filter(([rel, entry]) => {
			if (rel === "/") return false;
			const next = after.get(rel);
			return next === undefined || next.kind !== entry.kind;
		})
		.map(([rel]) => rel)
		.sort((a, b) => b.length - a.length);
	for (const rel of toRemove) {
		const parentGone = toRemove.some((other) => other !== rel && rel.startsWith(`${other}/`));
		if (parentGone) continue;
		await fs.rm(join(root, rel), { recursive: true, force: true });
		removed.push(join(root, rel));
	}

	const toWrite = [...after.entries()]
		.filter(([rel, entry]) => {
			const prev = before.get(rel);
			return prev === undefined || !sameEntry(prev, entry) || toRemove.includes(rel);
		})
		.sort(([a], [b]) => a.length - b.length || a.localeCompare(b));
	for (const [rel, entry] of toWrite) {
		const abs = join(root, rel);
		if (entry.kind === "dir") {
			await fs.mkdir(abs, { recursive: true });
		} else if (entry.kind === "symlink") {
			await fs.symlink(entry.target, abs);
			written.push(abs);
		} else if (entry.bytes) {
			await fs.writeFile(abs, entry.bytes);
			written.push(abs);
		}
	}
	return { written, removed };
}
