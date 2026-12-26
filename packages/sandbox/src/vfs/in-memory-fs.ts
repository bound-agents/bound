import {
	assertValidPath,
	deleteOnlyError,
	dirname,
	encodingOf,
	fromBytes,
	fsError,
	isSameOrDescendant,
	joinPath,
	normalizePath,
	resolvePath,
	sourceLandingOn,
	toBytes,
} from "./internal";
import type {
	BufferEncoding,
	ByteString,
	CpOptions,
	DirentEntry,
	FileContent,
	FsStat,
	IFileSystem,
	MkdirOptions,
	ReadFileOptions,
	RmOptions,
	WriteFileOptions,
	WriteGuard,
} from "./types";

const MAX_SYMLINK_DEPTH = 40;
const DEFAULT_FILE_MODE = 0o644;
const DEFAULT_DIR_MODE = 0o755;
const SYMLINK_MODE = 0o777;

/** File nodes are shared between hard-linked paths, so writes through one show through all. */
type Node =
	| { kind: "file"; content: Uint8Array; mode: number; mtime: Date; ino: number }
	| { kind: "directory"; mode: number; mtime: Date; ino: number }
	| { kind: "symlink"; target: string; mode: number; mtime: Date; ino: number };

export interface InMemoryFsOptions {
	/**
	 * Reserve `root`: its entries can be read, copied out and removed, and any
	 * other change to it or beneath it throws EROFS. The check uses the
	 * symlink-resolved path. Only {@link InMemoryFs.seedFileSync} writes there.
	 */
	deleteOnly?: {
		root: string;
		/** Called with each file removed from beneath `root`. */
		onRemove?: (path: string) => void;
	};
}

/**
 * An in-memory {@link IFileSystem}. Content is stored as bytes: strings are
 * encoded with the write's encoding (UTF-8 by default) and decoded with the
 * read's, so a latin1 binary string written and read with the default
 * encoding round-trips unchanged. Writes create missing parent directories.
 */
export class InMemoryFs implements IFileSystem {
	private readonly nodes = new Map<string, Node>();
	private readonly children = new Map<string, Set<string>>();
	private nextIno = 1;
	readonly deleteOnlyRoot?: string;
	private readonly onReservedRemove?: (path: string) => void;

	constructor(options: InMemoryFsOptions = {}) {
		if (options.deleteOnly) {
			this.deleteOnlyRoot = normalizePath(options.deleteOnly.root);
			this.onReservedRemove = options.deleteOnly.onRemove;
		}
		this.nodes.set("/", { kind: "directory", mode: DEFAULT_DIR_MODE, mtime: new Date(), ino: 0 });
		this.children.set("/", new Set());
	}

	// ─── Reads ───────────────────────────────────────────────────────

	async readFile(path: string, options?: ReadFileOptions | BufferEncoding): Promise<string> {
		return fromBytes(this.fileNode(path, "open").content, encodingOf(options));
	}

	async readFileBytes(path: string): Promise<ByteString> {
		return fromBytes(this.fileNode(path, "open").content, "latin1") as ByteString;
	}

	async readFileBuffer(path: string): Promise<Uint8Array> {
		return new Uint8Array(this.fileNode(path, "open").content);
	}

	async exists(path: string): Promise<boolean> {
		if (path.includes("\0")) return false;
		try {
			return this.nodes.has(this.resolve(path, true, "access"));
		} catch {
			return false;
		}
	}

	async stat(path: string): Promise<FsStat> {
		return statOf(this.existing(path, true, "stat"));
	}

	async lstat(path: string): Promise<FsStat> {
		return statOf(this.existing(path, false, "lstat"));
	}

	async readdir(path: string): Promise<string[]> {
		return this.listDir(path).map((entry) => entry.name);
	}

	async readdirWithFileTypes(path: string): Promise<DirentEntry[]> {
		return this.listDir(path);
	}

	async readlink(path: string): Promise<string> {
		const node = this.existing(path, false, "readlink");
		if (node.kind !== "symlink") throw fsError("EINVAL", "invalid argument", "readlink", path);
		return node.target;
	}

	async realpath(path: string): Promise<string> {
		assertValidPath(path, "realpath");
		const resolved = this.resolve(path, true, "realpath");
		if (!this.nodes.has(resolved)) {
			throw fsError("ENOENT", "no such file or directory", "realpath", path);
		}
		return resolved;
	}

	async resolveLinks(path: string): Promise<string> {
		assertValidPath(path, "open");
		return this.resolve(path, true, "open");
	}

	getAllPaths(): string[] {
		return [...this.nodes.keys()];
	}

	resolvePath(base: string, path: string): string {
		return resolvePath(base, path);
	}

	// ─── Writes ──────────────────────────────────────────────────────

	writeFileSync(
		path: string,
		content: FileContent,
		options?: WriteFileOptions | BufferEncoding,
	): void {
		assertValidPath(path, "open");
		const target = this.resolve(path, true, "open");
		this.assertChangeable(target, "open", path);
		this.putFile(target, toBytes(content, encodingOf(options)), path);
	}

	/**
	 * Host-only write that may target the delete-only directory. The path is used
	 * as given, without following symlinks.
	 */
	seedFileSync(path: string, content: FileContent, mtime?: Date): void {
		assertValidPath(path, "open");
		const target = normalizePath(path);
		this.putFile(target, toBytes(content, "utf8"), path);
		if (mtime) (this.nodes.get(target) as Node).mtime = mtime;
	}

	/**
	 * Write `path`, following symlinks, if `guard` accepts the bytes there now
	 * (undefined when there is no file). Check, write and `guard.written` are one
	 * synchronous step, so no other write can fall between them.
	 */
	writeFileIf(path: string, content: FileContent, guard: WriteGuard): boolean {
		assertValidPath(path, "open");
		const target = this.resolve(path, true, "open");
		this.assertChangeable(target, "open", path);
		const existing = this.nodes.get(target);
		if (!guard.accepts(existing?.kind === "file" ? existing.content : undefined)) return false;
		this.putFile(target, toBytes(content, "utf8"), path);
		if (guard.mtime) (this.nodes.get(target) as Node).mtime = guard.mtime;
		guard.written();
		return true;
	}

	private putFile(target: string, bytes: Uint8Array, path: string): void {
		const existing = this.nodes.get(target);
		if (existing?.kind === "directory") {
			throw fsError("EISDIR", "illegal operation on a directory", "open", path);
		}
		if (existing?.kind === "file") {
			existing.content = bytes;
			existing.mtime = new Date();
			return;
		}
		this.ensureParentDirs(target, path, "open");
		this.setNode(target, {
			kind: "file",
			content: bytes,
			mode: DEFAULT_FILE_MODE,
			mtime: new Date(),
			ino: this.nextIno++,
		});
	}

	async writeFile(
		path: string,
		content: FileContent,
		options?: WriteFileOptions | BufferEncoding,
	): Promise<void> {
		this.writeFileSync(path, content, options);
	}

	async appendFile(
		path: string,
		content: FileContent,
		options?: WriteFileOptions | BufferEncoding,
	): Promise<void> {
		assertValidPath(path, "open");
		const target = this.resolve(path, true, "open");
		this.assertChangeable(target, "open", path);
		const existing = this.nodes.get(target);
		if (existing?.kind !== "file") {
			this.writeFileSync(path, content, options);
			return;
		}
		const extra = toBytes(content, encodingOf(options));
		const merged = new Uint8Array(existing.content.byteLength + extra.byteLength);
		merged.set(existing.content);
		merged.set(extra, existing.content.byteLength);
		existing.content = merged;
		existing.mtime = new Date();
	}

	mkdirSync(path: string, options?: MkdirOptions): void {
		assertValidPath(path, "mkdir");
		const target = this.resolve(path, true, "mkdir");
		const existing = this.nodes.get(target);
		if (existing) {
			if (existing.kind === "directory" && options?.recursive) return;
			throw fsError("EEXIST", "file already exists", "mkdir", path);
		}
		this.assertChangeable(target, "mkdir", path);
		if (options?.recursive) {
			this.ensureParentDirs(target, path, "mkdir");
		} else {
			const parent = this.nodes.get(dirname(target));
			if (!parent) throw fsError("ENOENT", "no such file or directory", "mkdir", path);
			if (parent.kind !== "directory") throw fsError("ENOTDIR", "not a directory", "mkdir", path);
		}
		this.setNode(target, this.newDir());
	}

	async mkdir(path: string, options?: MkdirOptions): Promise<void> {
		this.mkdirSync(path, options);
	}

	async rm(path: string, options?: RmOptions): Promise<void> {
		assertValidPath(path, "rm");
		const target = this.resolve(path, false, "rm");
		const node = this.nodes.get(target);
		if (!node) {
			if (options?.force) return;
			throw fsError("ENOENT", "no such file or directory", "rm", path);
		}
		if (node.kind === "directory" && (this.children.get(target)?.size ?? 0) > 0) {
			if (!options?.recursive) throw fsError("ENOTEMPTY", "directory not empty", "rm", path);
		}
		if (target === "/") {
			for (const name of [...(this.children.get("/") ?? [])]) this.deleteTree(joinPath("/", name));
			return;
		}
		this.deleteTree(target);
	}

	/**
	 * Remove the regular file at `path` if `matches` accepts its bytes. Check and
	 * removal are one synchronous step, so no write can fall between them.
	 */
	removeFileIf(path: string, matches: (content: Uint8Array) => boolean): boolean {
		assertValidPath(path, "rm");
		const target = this.resolve(path, false, "rm");
		const node = this.nodes.get(target);
		if (node?.kind !== "file" || !matches(node.content)) return false;
		this.deleteTree(target);
		return true;
	}

	async cp(src: string, dest: string, options?: CpOptions): Promise<void> {
		assertValidPath(src, "cp");
		assertValidPath(dest, "cp");
		const from = this.resolve(src, false, "cp");
		const node = this.nodes.get(from);
		if (!node) throw fsError("ENOENT", "no such file or directory", "cp", src);
		const to = this.resolve(dest, false, "cp");
		this.assertTreeFits(from, to, "cp", dest);
		if (node.kind === "directory") {
			if (!options?.recursive) throw fsError("EISDIR", "is a directory", "cp", src);
			if (isSameOrDescendant(from, to)) {
				throw fsError("EINVAL", `cannot copy into itself, '${dest}'`, "cp", src);
			}
		}
		this.copyTree(from, to, dest);
	}

	async mv(src: string, dest: string): Promise<void> {
		assertValidPath(src, "rename");
		assertValidPath(dest, "rename");
		const from = this.resolve(src, false, "rename");
		const to = this.resolve(dest, false, "rename");
		const node = this.nodes.get(from);
		if (!node) throw fsError("ENOENT", "no such file or directory", "rename", src);
		if (from === to) return;
		this.assertChangeable(from, "rename", src);
		this.assertTreeFits(from, to, "rename", dest);
		if (this.deleteOnlyRoot && this.nodes.has(this.deleteOnlyRoot)) {
			// Moving a parent would carry the directory away with it.
			if (from !== "/" && isSameOrDescendant(from, this.deleteOnlyRoot)) {
				throw deleteOnlyError("rename", src);
			}
		}
		if (from === "/") throw fsError("EBUSY", "resource busy", "rename", src);
		if (isSameOrDescendant(from, to)) {
			if (node.kind !== "directory") {
				throw fsError("ENOTDIR", "not a directory", "rename", dest);
			}
			throw fsError("EINVAL", `cannot move into itself, '${dest}'`, "rename", src);
		}
		this.clearDestination(to, node, dest, "rename");
		this.ensureParentDirs(to, dest, "rename");
		const moved = [...this.subtree(from)];
		for (const [path] of moved.reverse()) this.unlinkNode(path);
		for (const [path, entry] of moved.reverse()) {
			this.setNode(`${to}${path.slice(from.length)}`, entry);
		}
	}

	async chmod(path: string, mode: number): Promise<void> {
		this.assertChangeable(this.resolve(path, true, "chmod"), "chmod", path);
		this.existing(path, true, "chmod").mode = mode & 0o7777;
	}

	async symlink(target: string, linkPath: string): Promise<void> {
		assertValidPath(linkPath, "symlink");
		const at = this.resolve(linkPath, false, "symlink");
		this.assertChangeable(at, "symlink", linkPath);
		if (this.nodes.has(at)) throw fsError("EEXIST", "file already exists", "symlink", linkPath);
		this.ensureParentDirs(at, linkPath, "symlink");
		this.setNode(at, {
			kind: "symlink",
			target,
			mode: SYMLINK_MODE,
			mtime: new Date(),
			ino: this.nextIno++,
		});
	}

	async link(existingPath: string, newPath: string): Promise<void> {
		const node = this.existing(existingPath, false, "link");
		if (node.kind !== "file")
			throw fsError("EPERM", "operation not permitted", "link", existingPath);
		assertValidPath(newPath, "link");
		const at = this.resolve(newPath, false, "link");
		// A second name would share the bytes, so writing through it would change both.
		this.assertChangeable(this.resolve(existingPath, false, "link"), "link", existingPath);
		this.assertChangeable(at, "link", newPath);
		if (this.nodes.has(at)) throw fsError("EEXIST", "file already exists", "link", newPath);
		this.ensureParentDirs(at, newPath, "link");
		this.setNode(at, node);
	}

	async utimes(path: string, _atime: Date, mtime: Date): Promise<void> {
		this.assertChangeable(this.resolve(path, true, "utimes"), "utimes", path);
		this.existing(path, true, "utimes").mtime = mtime;
	}

	// ─── Internals ───────────────────────────────────────────────────

	/** Throw EROFS when the resolved path `target` is in the delete-only directory. */
	private assertChangeable(target: string, syscall: string, path: string): void {
		if (this.deleteOnlyRoot && isSameOrDescendant(this.deleteOnlyRoot, target)) {
			throw deleteOnlyError(syscall, path);
		}
	}

	/** Throw EROFS when putting the tree at `from` at `to` would add to the delete-only directory. */
	private assertTreeFits(from: string, to: string, syscall: string, dest: string): void {
		this.assertChangeable(to, syscall, dest);
		if (!this.deleteOnlyRoot) return;
		const landing = sourceLandingOn(from, to, this.deleteOnlyRoot);
		if (landing !== null && this.nodes.has(landing)) throw deleteOnlyError(syscall, dest);
	}

	/**
	 * Resolve symlinks in every component of `path` (and the last one too when
	 * `followLast`). Missing components are kept verbatim, so the result names
	 * where a new entry would be created.
	 */
	private resolve(path: string, followLast: boolean, syscall: string): string {
		let pending = normalizePath(path).split("/").filter(Boolean);
		let resolved = "";
		let hops = 0;
		while (pending.length > 0) {
			const segment = pending.shift() as string;
			const candidate = `${resolved}/${segment}`;
			const node = this.nodes.get(candidate);
			if (node?.kind === "symlink" && (pending.length > 0 || followLast)) {
				if (++hops > MAX_SYMLINK_DEPTH) {
					throw fsError("ELOOP", "too many levels of symbolic links", syscall, path);
				}
				const target = resolvePath(resolved || "/", node.target);
				pending = [...target.split("/").filter(Boolean), ...pending];
				resolved = "";
				continue;
			}
			resolved = candidate;
		}
		return resolved || "/";
	}

	private existing(path: string, followLast: boolean, syscall: string): Node {
		assertValidPath(path, syscall);
		const node = this.nodes.get(this.resolve(path, followLast, syscall));
		if (!node) throw fsError("ENOENT", "no such file or directory", syscall, path);
		return node;
	}

	private fileNode(path: string, syscall: string): Extract<Node, { kind: "file" }> {
		const node = this.existing(path, true, syscall);
		if (node.kind !== "file") {
			throw fsError("EISDIR", "illegal operation on a directory", "read", path);
		}
		return node;
	}

	private listDir(path: string): DirentEntry[] {
		const resolved = this.resolve(path, true, "scandir");
		const node = this.existing(path, true, "scandir");
		if (node.kind !== "directory") throw fsError("ENOTDIR", "not a directory", "scandir", path);
		return [...(this.children.get(resolved) ?? [])].sort().map((name) => {
			const child = this.nodes.get(joinPath(resolved, name)) as Node;
			return {
				name,
				isFile: child.kind === "file",
				isDirectory: child.kind === "directory",
				isSymbolicLink: child.kind === "symlink",
			};
		});
	}

	private newDir(): Node {
		return { kind: "directory", mode: DEFAULT_DIR_MODE, mtime: new Date(), ino: this.nextIno++ };
	}

	/** Create every missing ancestor of the resolved path `target`. */
	private ensureParentDirs(target: string, path: string, syscall: string): void {
		const parent = dirname(target);
		const node = this.nodes.get(parent);
		if (node) {
			if (node.kind !== "directory") throw fsError("ENOTDIR", "not a directory", syscall, path);
			return;
		}
		this.ensureParentDirs(parent, path, syscall);
		this.setNode(parent, this.newDir());
	}

	private setNode(path: string, node: Node): void {
		this.nodes.set(path, node);
		if (node.kind === "directory" && !this.children.has(path)) this.children.set(path, new Set());
		this.children.get(dirname(path))?.add(path.slice(path.lastIndexOf("/") + 1));
	}

	private unlinkNode(path: string): void {
		const node = this.nodes.get(path);
		if (
			this.onReservedRemove &&
			this.deleteOnlyRoot &&
			node?.kind === "file" &&
			isSameOrDescendant(this.deleteOnlyRoot, path)
		) {
			this.onReservedRemove(path);
		}
		this.nodes.delete(path);
		this.children.delete(path);
		this.children.get(dirname(path))?.delete(path.slice(path.lastIndexOf("/") + 1));
	}

	/** `root` and its descendants, parents before children. */
	private *subtree(root: string): Generator<[string, Node]> {
		const node = this.nodes.get(root);
		if (!node) return;
		yield [root, node];
		for (const name of [...(this.children.get(root) ?? [])].sort()) {
			yield* this.subtree(joinPath(root, name));
		}
	}

	private deleteTree(root: string): void {
		for (const [path] of [...this.subtree(root)].reverse()) this.unlinkNode(path);
	}

	/** Make room at `to` for `incoming`, following rename(2)'s replacement rules. */
	private clearDestination(to: string, incoming: Node, dest: string, syscall: string): void {
		const current = this.nodes.get(to);
		if (!current) return;
		if (current.kind === "directory") {
			if (incoming.kind !== "directory") {
				throw fsError("EISDIR", "illegal operation on a directory", syscall, dest);
			}
			if ((this.children.get(to)?.size ?? 0) > 0) {
				throw fsError("ENOTEMPTY", "directory not empty", syscall, dest);
			}
		} else if (incoming.kind === "directory") {
			throw fsError("ENOTDIR", "not a directory", syscall, dest);
		}
		this.deleteTree(to);
	}

	private copyTree(from: string, to: string, dest: string): void {
		const node = this.nodes.get(from) as Node;
		if (node.kind === "directory") {
			const current = this.nodes.get(to);
			if (current && current.kind !== "directory") {
				throw fsError("ENOTDIR", "not a directory", "cp", dest);
			}
			if (!current) {
				this.ensureParentDirs(to, dest, "cp");
				this.setNode(to, { ...this.newDir(), mode: node.mode });
			}
			for (const name of [...(this.children.get(from) ?? [])].sort()) {
				this.copyTree(joinPath(from, name), joinPath(to, name), joinPath(dest, name));
			}
			return;
		}
		this.clearDestination(to, node, dest, "cp");
		this.ensureParentDirs(to, dest, "cp");
		const copy: Node =
			node.kind === "file"
				? { ...node, content: new Uint8Array(node.content), ino: this.nextIno++ }
				: { ...node, ino: this.nextIno++ };
		this.setNode(to, copy);
	}
}

function statOf(node: Node): FsStat {
	return {
		isFile: node.kind === "file",
		isDirectory: node.kind === "directory",
		isSymbolicLink: node.kind === "symlink",
		mode: node.mode,
		size:
			node.kind === "file"
				? node.content.byteLength
				: node.kind === "symlink"
					? Buffer.byteLength(node.target)
					: 0,
		mtime: node.mtime,
		ino: node.ino,
	};
}
