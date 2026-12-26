/**
 * Capture and restore of a guest root layer as a file tree (#817).
 *
 * `captureLayerTree` walks a directory (the overlay upper layer, or any tree
 * standing in for it), stores every regular file in the object store under
 * its SHA-256 and returns the manifest that names them. `restoreLayerTree`
 * replays a manifest into another directory, possibly on another host whose
 * store received the objects from a peer. Neither knows which program put a
 * file there: the tree is the unit of replication.
 *
 * Restore never follows a link it did not write: every parent of a path it
 * touches must be a real directory inside the restore root, symlinks whose
 * target climbs out of the root are refused, and each file's bytes are
 * hashed again while they are copied out of the store.
 */

import { createHash } from "node:crypto";
import {
	chmodSync,
	closeSync,
	lchownSync,
	lstatSync,
	lutimesSync,
	mkdirSync,
	openSync,
	readdirSync,
	readlinkSync,
	readSync,
	renameSync,
	rmSync,
	type Stats,
	symlinkSync,
	utimesSync,
	writeSync,
} from "node:fs";
import { basename, dirname, join, posix } from "node:path";
import {
	GUEST_LAYER_FORMAT_VERSION,
	holdsExcludedPath,
	isExcludedLayerPath,
	isObjectHash,
	isValidLayerPath,
	type LayerEntry,
	type LayerManifest,
	layerKeepPaths,
	manifestObjects,
	manifestStructureError,
	normalizeManifest,
	planApply,
	serializeManifest,
} from "./manifest";
import { GuestLayerIntegrityError, type GuestLayerStore } from "./store";
import { openRegularFileNoFollow } from "./tar";

const MIB = 1024 * 1024;

export interface GuestLayerLimits {
	/** File bytes the whole layer may hold. */
	maxBytes: number;
	/** Bytes one file may hold. */
	maxFileBytes: number;
	/** Entries (files, directories, links, deletions) the layer may hold. */
	maxEntries: number;
}

export const DEFAULT_GUEST_LAYER_LIMITS: GuestLayerLimits = {
	maxBytes: 2048 * MIB,
	maxFileBytes: 1024 * MIB,
	maxEntries: 200_000,
};

function formatBytes(n: number): string {
	return n >= MIB && n % MIB === 0 ? `${n / MIB} MiB` : `${n} bytes`;
}

/** The layer outgrew a limit; nothing was published. */
export class GuestLayerLimitError extends Error {
	constructor(
		readonly volume: string,
		readonly limit: string,
		detail: string,
	) {
		super(`${volume} ${detail}, over the ${limit}; the layer was not published`);
		this.name = "GuestLayerLimitError";
	}
}

/** The layer was captured on a guest this one cannot take it from. */
export class GuestLayerMismatchError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "GuestLayerMismatchError";
	}
}

/** A path or link in the layer would reach outside the restore root. */
export class GuestLayerPathError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "GuestLayerPathError";
	}
}

/**
 * Whether symlink `path -> target` resolves outside the root when read
 * lexically from inside it. Absolute targets are rooted at the guest's `/`
 * and so stay inside.
 */
export function symlinkEscapesRoot(path: string, target: string): boolean {
	if (target.startsWith("/")) return false;
	const resolved = posix.normalize(posix.join(posix.dirname(path), target));
	return resolved === ".." || resolved.startsWith("../");
}

/**
 * A link target as read from the host filesystem, in the guest's `/` form.
 * Windows stores and reads link targets with `\` separators, which the
 * escape check would otherwise take as one name, and gives an absolute target
 * the current drive (`/usr/x` reads back as `D:\usr\x`), which it would take
 * as relative.
 */
export function hostLinkTarget(target: string, platform: NodeJS.Platform): string {
	if (platform !== "win32") return target;
	return target.replaceAll("\\", "/").replace(/^[A-Za-z]:(?=\/)/, "");
}

export interface CaptureOptions {
	store: GuestLayerStore;
	/** Directory whose contents are the layer. */
	root: string;
	distro: string;
	arch: string;
	image: string;
	/** Human name of the volume, used in limit errors. */
	volume: string;
	/** Last manifest of this tree: unchanged files reuse its hashes. */
	previous?: LayerManifest | null;
	limits?: Partial<GuestLayerLimits>;
	/** Paths left out; defaults to {@link isExcludedLayerPath}. */
	exclude?: (path: string) => boolean;
	/** Whether a directory hides the image's copy (see design: opaque dirs). */
	isOpaque?: (path: string) => boolean;
	/** Host platform; defaults to the running one. */
	platform?: NodeJS.Platform;
}

export interface CaptureResult {
	manifest: LayerManifest;
	/** Hash of the canonical manifest, itself stored as an object. */
	manifestHash: string;
	files: number;
	bytes: number;
	/** Paths left out: devices, fifos, sockets, unsafe names, escaping links. */
	skipped: string[];
}

function mtimeOf(st: Stats): number {
	return Math.floor(st.mtimeMs / 1000);
}

export function captureLayerTree(options: CaptureOptions): CaptureResult {
	const limits = { ...DEFAULT_GUEST_LAYER_LIMITS, ...options.limits };
	const exclude = options.exclude ?? isExcludedLayerPath;
	const previous = new Map((options.previous?.entries ?? []).map((e) => [e.path, e]));
	const { store, volume } = options;
	const entries: LayerEntry[] = [];
	const skipped: string[] = [];
	let bytes = 0;
	let files = 0;

	const overBytes = (path: string, size: number) => {
		if (size > limits.maxFileBytes) {
			throw new GuestLayerLimitError(
				volume,
				`per-file limit of ${formatBytes(limits.maxFileBytes)}`,
				`holds ${path} of ${formatBytes(size)}`,
			);
		}
		if (bytes + size > limits.maxBytes) {
			throw new GuestLayerLimitError(
				volume,
				`layer limit of ${formatBytes(limits.maxBytes)}`,
				`holds at least ${formatBytes(bytes + size)} of files`,
			);
		}
	};
	const copyIn = (abs: string): { hash: string; size: number } => {
		const fd = openRegularFileNoFollow(abs);
		try {
			return store.putStream((write) => {
				const buf = new Uint8Array(MIB);
				let pos = 0;
				for (;;) {
					const n = readSync(fd, buf, 0, buf.length, pos);
					if (n === 0) return;
					write(buf.subarray(0, n));
					pos += n;
				}
			});
		} finally {
			closeSync(fd);
		}
	};

	const walk = (dir: string, rel: string) => {
		for (const name of readdirSync(dir).sort()) {
			const path = rel ? `${rel}/${name}` : name;
			if (!isValidLayerPath(path)) {
				skipped.push(path);
				continue;
			}
			if (exclude(path)) continue;
			if (entries.length >= limits.maxEntries) {
				throw new GuestLayerLimitError(
					volume,
					`entry limit of ${limits.maxEntries}`,
					`holds more than ${limits.maxEntries} entries`,
				);
			}
			const abs = join(dir, name);
			const st = lstatSync(abs);
			const owner = { uid: st.uid, gid: st.gid, mtime: mtimeOf(st) };
			if (st.isDirectory()) {
				entries.push({
					path,
					type: "dir",
					mode: st.mode & 0o7777,
					...owner,
					...(options.isOpaque?.(path) ? { opaque: true } : {}),
				});
				walk(abs, path);
			} else if (st.isSymbolicLink()) {
				const target = hostLinkTarget(readlinkSync(abs), options.platform ?? process.platform);
				if (/[\0\n]/.test(target) || symlinkEscapesRoot(path, target)) skipped.push(path);
				else entries.push({ path, type: "symlink", ...owner, target });
			} else if (st.isFile()) {
				overBytes(path, st.size);
				const mode = st.mode & 0o7777;
				const prev = previous.get(path);
				let object: { hash: string; size: number };
				if (
					prev?.type === "file" &&
					prev.size === st.size &&
					prev.mtime === owner.mtime &&
					prev.mode === mode &&
					store.has(prev.hash)
				) {
					object = { hash: prev.hash, size: prev.size };
				} else {
					object = copyIn(abs);
					// The file may have grown while it was read.
					overBytes(path, object.size);
				}
				entries.push({ path, type: "file", mode, ...owner, ...object });
				bytes += object.size;
				files++;
			} else if (st.isCharacterDevice() && st.rdev === 0) {
				// Overlayfs whiteout: the guest deleted the image's copy.
				entries.push({ path, type: "whiteout" });
			} else {
				skipped.push(path);
			}
		}
	};

	walk(options.root, "");
	const manifest = normalizeManifest({
		v: GUEST_LAYER_FORMAT_VERSION,
		distro: options.distro,
		arch: options.arch,
		image: options.image,
		entries,
	});
	const manifestHash = store.putBytes(serializeManifest(manifest));
	return { manifest, manifestHash, files, bytes, skipped };
}

export interface RestoreOptions {
	store: GuestLayerStore;
	manifest: LayerManifest;
	/** Directory the layer is restored into. */
	dest: string;
	/** Layer `dest` holds now (null: none). Only the difference is written. */
	from?: LayerManifest | null;
	/** The receiving guest; a different distro or architecture refuses. */
	expect: { distro: string; arch: string };
	/** Called before each change; a throw stops the restore (tests use it to interrupt). */
	onStep?: (path: string) => void;
	/** Host platform; defaults to the running one. */
	platform?: NodeJS.Platform;
}

export interface RestoreResult {
	written: number;
	removed: number;
	/** Paths the old layer changed that the new one leaves to the image. */
	unrestorable: string[];
	/** Paths whose owner could not be set (not running as root). */
	ownershipSkipped: string[];
	/** The layer was captured over another image version of the distro. */
	imageChanged: boolean;
}

const PART_SUFFIX = ".bound-layer-part";

function lstatOrNull(path: string): Stats | null {
	try {
		return lstatSync(path);
	} catch {
		return null;
	}
}

/** Check a manifest (against the layer `from` the target holds now) before anything is written. */
export function validateForRestore(
	store: GuestLayerStore,
	manifest: LayerManifest,
	from: LayerManifest | null = null,
): void {
	const unsafe = manifestStructureError(manifest, from);
	if (unsafe) throw new GuestLayerPathError(`refusing guest layer: ${unsafe}`);
	for (const e of manifest.entries) {
		if (!isValidLayerPath(e.path)) {
			throw new GuestLayerPathError(
				`refusing guest layer: path ${JSON.stringify(e.path)} leaves the root`,
			);
		}
		if (e.type === "symlink" && (/[\0\n]/.test(e.target) || symlinkEscapesRoot(e.path, e.target))) {
			throw new GuestLayerPathError(
				`refusing guest layer: symlink ${e.path} -> ${e.target} points outside the root`,
			);
		}
		if (e.type === "file" && !isObjectHash(e.hash)) {
			throw new Error(`guest layer entry ${e.path} has an invalid object hash`);
		}
	}
	const missing = [...manifestObjects(manifest).keys()].filter((h) => !store.has(h));
	if (missing.length > 0) {
		throw new Error(
			`guest layer is missing ${missing.length} object(s): ${missing.slice(0, 3).join(", ")}`,
		);
	}
}

/**
 * Resolve `rel` under `dest`, requiring every parent to be a real directory
 * (missing parents are created when `create`). Returns null when a parent is
 * missing and `create` is false.
 */
function resolveInside(dest: string, rel: string, create: boolean): string | null {
	const parts = rel.split("/");
	let cur = dest;
	for (let i = 0; i < parts.length - 1; i++) {
		cur = join(cur, parts[i] as string);
		const st = lstatOrNull(cur);
		if (!st) {
			if (!create) return null;
			mkdirSync(cur, { mode: 0o755 });
		} else if (!st.isDirectory()) {
			throw new GuestLayerPathError(
				`refusing guest layer path ${rel}: ${parts.slice(0, i + 1).join("/")} is not a directory inside the restore root`,
			);
		}
	}
	return join(dest, ...parts);
}

function removeAll(abs: string): void {
	rmSync(abs, { recursive: true, force: true });
}

export function restoreLayerTree(options: RestoreOptions): RestoreResult {
	const { store, manifest, dest, expect } = options;
	if (manifest.distro !== expect.distro || manifest.arch !== expect.arch) {
		throw new GuestLayerMismatchError(
			`guest layer was captured on ${manifest.distro}/${manifest.arch}; this guest is ${expect.distro}/${expect.arch}, so it was not applied`,
		);
	}
	validateForRestore(store, manifest, options.from ?? null);
	if ((options.platform ?? process.platform) === "win32") {
		// A Linux name may hold `\`, but Windows reads it in a link target as a
		// separator, so `a\..\..\x` would climb out of the root there.
		const bad = manifest.entries.find((e) => e.type === "symlink" && e.target.includes("\\"));
		if (bad?.type === "symlink") {
			throw new GuestLayerPathError(
				`refusing guest layer: symlink ${bad.path} -> ${bad.target} cannot be written on Windows`,
			);
		}
	}
	const plan = planApply(options.from ?? null, manifest);
	const result: RestoreResult = {
		written: 0,
		removed: 0,
		unrestorable: plan.unrestorable,
		ownershipSkipped: [],
		imageChanged: !!options.from && options.from.image !== manifest.image,
	};

	const setOwner = (abs: string, e: { path: string; uid: number; gid: number }) => {
		// NTFS has no POSIX owner: lstat reports 0 and chown does nothing, so
		// no owner is ever set there.
		if ((options.platform ?? process.platform) === "win32") {
			result.ownershipSkipped.push(e.path);
			return;
		}
		const st = lstatSync(abs);
		if (st.uid === e.uid && st.gid === e.gid) return;
		try {
			lchownSync(abs, e.uid, e.gid);
		} catch {
			result.ownershipSkipped.push(e.path);
		}
	};

	for (const path of plan.removals) {
		options.onStep?.(path);
		const abs = resolveInside(dest, path, false);
		if (abs && lstatOrNull(abs)) {
			removeAll(abs);
			result.removed++;
		}
	}

	const dirs: { abs: string; mtime: number }[] = [];
	for (const e of plan.writes) {
		options.onStep?.(e.path);
		const abs = resolveInside(dest, e.path, true) as string;
		const existing = lstatOrNull(abs);
		if (e.type === "dir") {
			if (existing && !existing.isDirectory()) removeAll(abs);
			if (!existing?.isDirectory()) mkdirSync(abs, { mode: 0o700 });
			setOwner(abs, e);
			chmodSync(abs, e.mode);
			dirs.push({ abs, mtime: e.mtime });
		} else {
			const part = join(dirname(abs), `.${basename(abs)}${PART_SUFFIX}`);
			removeAll(part);
			if (e.type === "file") {
				const fd = openSync(part, "wx", 0o600);
				const h = createHash("sha256");
				try {
					store.pipe(e.hash, (chunk) => {
						h.update(chunk);
						let done = 0;
						while (done < chunk.length) done += writeSync(fd, chunk, done, chunk.length - done);
					});
				} finally {
					closeSync(fd);
				}
				const actual = h.digest("hex");
				if (actual !== e.hash) {
					removeAll(part);
					throw new GuestLayerIntegrityError(e.hash, actual);
				}
				setOwner(part, e);
				chmodSync(part, e.mode);
				utimesSync(part, e.mtime, e.mtime);
			} else {
				symlinkSync(e.target, part);
				setOwner(part, e);
				try {
					lutimesSync(part, e.mtime, e.mtime);
				} catch {
					// Some filesystems cannot time a link; the target is what matters.
				}
			}
			if (existing?.isDirectory()) removeAll(abs);
			renameSync(part, abs);
		}
		result.written++;
	}

	// Opaque directories hide the image's copy: drop what the layer lacks. A
	// directory the layer lists is never entered from its parent; it is pruned only
	// when it is opaque itself (#901). Excluded paths are never the layer's to
	// remove, and an unlisted directory that holds one is descended into, never
	// removed (an opaque root/ keeps root/.ssh).
	// An implicit image ancestor may also be absent after an old merge (#904).
	const keep = layerKeepPaths(manifest);
	const prune = (abs: string, rel: string) => {
		for (const name of readdirSync(abs)) {
			const childRel = `${rel}/${name}`;
			const child = join(abs, name);
			if (isExcludedLayerPath(childRel) || keep.has(childRel)) continue;
			if (holdsExcludedPath(childRel) && lstatSync(child).isDirectory()) {
				prune(child, childRel);
			} else {
				removeAll(child);
				result.removed++;
			}
		}
	};
	for (const dir of plan.opaqueDirs) {
		const abs = resolveInside(dest, dir, false);
		if (abs && lstatOrNull(abs)?.isDirectory()) prune(abs, dir);
	}

	// Children change their parent's mtime, so directories are timed last, deepest first.
	for (const d of dirs.reverse()) utimesSync(d.abs, d.mtime, d.mtime);
	return result;
}
