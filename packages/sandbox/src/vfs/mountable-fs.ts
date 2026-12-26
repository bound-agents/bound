import { InMemoryFs } from "./in-memory-fs";
import {
	deleteOnlyError,
	dirname,
	fsError,
	isSameOrDescendant,
	joinPath,
	normalizePath,
	resolvePath,
	sourceLandingOn,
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

export interface MountableFsOptions {
	/** Serves every path outside a mount. Defaults to a fresh {@link InMemoryFs}. */
	base?: IFileSystem;
	mounts?: Array<{ mountPoint: string; filesystem: IFileSystem }>;
}

const MAX_SYMLINK_DEPTH = 40;

interface Route {
	fs: IFileSystem;
	/** Path inside `fs`; a mount point itself routes to `/`. */
	path: string;
	/** Mount point serving the path, or `null` for the base filesystem. */
	mountPoint: string | null;
}

/** Synthesized directory stat for mount points and their ancestors. */
function directoryStat(): FsStat {
	return {
		isFile: false,
		isDirectory: true,
		isSymbolicLink: false,
		mode: 0o755,
		size: 0,
		mtime: new Date(),
	};
}

/**
 * Routes each path to the filesystem mounted at its longest matching prefix
 * (or the base). Mount points may not nest, sit at `/`, or be removed or
 * renamed through the filesystem API; their ancestors read as directories.
 * Copies and moves across filesystems fall back to read-then-write.
 *
 * Symlinks resolve in the global namespace: every async operation walks the
 * path component by component and follows links itself before routing, so a
 * link inside a mount whose absolute target names another filesystem (or a
 * base link pointing into a mount) lands where the target says. The routed
 * filesystem only ever sees symlink-free paths, except for a final component
 * the operation deliberately does not follow (lstat, readlink, rm, ...). The
 * sync methods route without resolving links.
 */
export class MountableFs implements IFileSystem {
	private readonly base: IFileSystem;
	private readonly mounts = new Map<string, IFileSystem>();

	constructor(options: MountableFsOptions = {}) {
		this.base = options.base ?? new InMemoryFs();
		for (const { mountPoint, filesystem } of options.mounts ?? [])
			this.mount(mountPoint, filesystem);
	}

	mount(mountPoint: string, filesystem: IFileSystem): void {
		if (mountPoint.split("/").some((s) => s === "." || s === "..")) {
			throw new Error(`Invalid mount point '${mountPoint}': contains '.' or '..' segments`);
		}
		const point = normalizePath(mountPoint);
		if (point === "/") throw new Error("Cannot mount at root '/'");
		for (const existing of this.mounts.keys()) {
			if (existing === point) continue;
			if (isSameOrDescendant(existing, point)) {
				throw new Error(`Cannot mount at '${point}': inside existing mount '${existing}'`);
			}
			if (isSameOrDescendant(point, existing)) {
				throw new Error(`Cannot mount at '${point}': would contain existing mount '${existing}'`);
			}
		}
		this.mounts.set(point, filesystem);
	}

	unmount(mountPoint: string): void {
		const point = normalizePath(mountPoint);
		if (!this.mounts.delete(point)) throw new Error(`No filesystem mounted at '${mountPoint}'`);
	}

	getMounts(): ReadonlyArray<{ mountPoint: string; filesystem: IFileSystem }> {
		return [...this.mounts].map(([mountPoint, filesystem]) => ({ mountPoint, filesystem }));
	}

	isMountPoint(path: string): boolean {
		return this.mounts.has(normalizePath(path));
	}

	// ─── Reads ───────────────────────────────────────────────────────

	async readFile(path: string, options?: ReadFileOptions | BufferEncoding): Promise<string> {
		const r = await this.resolveRoute(path, true, "open");
		return r.fs.readFile(r.path, options);
	}

	async readFileBytes(path: string): Promise<ByteString> {
		const r = await this.resolveRoute(path, true, "open");
		if (r.fs.readFileBytes) return r.fs.readFileBytes(r.path);
		return Buffer.from(await r.fs.readFileBuffer(r.path)).toString("latin1") as ByteString;
	}

	async readFileBuffer(path: string): Promise<Uint8Array> {
		const r = await this.resolveRoute(path, true, "open");
		return r.fs.readFileBuffer(r.path);
	}

	async exists(path: string): Promise<boolean> {
		if (path.includes("\0")) return false;
		let p: string;
		try {
			p = await this.resolve(path, true, "access");
		} catch {
			return false;
		}
		if (this.mounts.has(p) || this.childMountNames(p).length > 0) return true;
		const r = this.route(p);
		return r.fs.exists(r.path);
	}

	async stat(path: string): Promise<FsStat> {
		return this.statVia(await this.resolve(path, true, "stat"), (fs, p) => fs.stat(p));
	}

	async lstat(path: string): Promise<FsStat> {
		return this.statVia(await this.resolve(path, false, "lstat"), (fs, p) => fs.lstat(p));
	}

	async readdir(path: string): Promise<string[]> {
		return (await this.readdirWithFileTypes(path)).map((entry) => entry.name);
	}

	async readdirWithFileTypes(path: string): Promise<DirentEntry[]> {
		const p = await this.resolve(path, true, "scandir");
		const r = this.route(p);
		const entries = new Map<string, DirentEntry>();
		let missing: unknown = null;
		try {
			if (r.fs.readdirWithFileTypes) {
				for (const entry of await r.fs.readdirWithFileTypes(r.path)) entries.set(entry.name, entry);
			} else {
				for (const name of await r.fs.readdir(r.path)) {
					const st = await r.fs.lstat(joinPath(r.path, name));
					entries.set(name, {
						name,
						isFile: st.isFile,
						isDirectory: st.isDirectory,
						isSymbolicLink: st.isSymbolicLink,
					});
				}
			}
		} catch (error) {
			if ((error as { code?: string }).code !== "ENOENT") throw error;
			missing = error;
		}
		for (const name of this.childMountNames(p)) {
			entries.set(name, { name, isFile: false, isDirectory: true, isSymbolicLink: false });
		}
		if (entries.size === 0 && missing && !this.mounts.has(p)) throw missing;
		return [...entries.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	}

	async readlink(path: string): Promise<string> {
		const r = await this.resolveRoute(path, false, "readlink");
		return r.fs.readlink(r.path);
	}

	async realpath(path: string): Promise<string> {
		const p = await this.resolve(path, true, "realpath");
		if (this.mounts.has(p) || this.childMountNames(p).length > 0) return p;
		const r = this.route(p);
		const real = await r.fs.realpath(r.path);
		if (r.mountPoint === null) return real;
		return real === "/" ? r.mountPoint : `${r.mountPoint}${real}`;
	}

	async resolveLinks(path: string): Promise<string> {
		return this.resolve(path, true, "open");
	}

	getAllPaths(): string[] {
		const paths = new Set(this.base.getAllPaths());
		for (const [point, fs] of this.mounts) {
			let prefix = "";
			for (const segment of point.split("/").filter(Boolean)) {
				prefix = `${prefix}/${segment}`;
				paths.add(prefix);
			}
			for (const p of fs.getAllPaths()) paths.add(p === "/" ? point : `${point}${p}`);
		}
		return [...paths].sort();
	}

	resolvePath(base: string, path: string): string {
		return resolvePath(base, path);
	}

	// ─── Writes ──────────────────────────────────────────────────────

	async writeFile(
		path: string,
		content: FileContent,
		options?: WriteFileOptions | BufferEncoding,
	): Promise<void> {
		const r = await this.resolveRoute(path, true, "open");
		return r.fs.writeFile(r.path, content, options);
	}

	/**
	 * See {@link InMemoryFs.writeFileIf}. Any other mounted filesystem keeps no
	 * workspace edits, so the write there is unconditional.
	 */
	async writeFileIf(path: string, content: FileContent, guard: WriteGuard): Promise<boolean> {
		const r = await this.resolveRoute(path, true, "open");
		if (r.fs instanceof InMemoryFs) return r.fs.writeFileIf(r.path, content, guard);
		await r.fs.writeFile(r.path, content);
		if (guard.mtime) await r.fs.utimes(r.path, guard.mtime, guard.mtime);
		guard.written();
		return true;
	}

	/**
	 * Synchronous write, available when the routed filesystem supports it.
	 * `options` (the encoding) is forwarded unchanged.
	 */
	writeFileSync(
		path: string,
		content: FileContent,
		options?: WriteFileOptions | BufferEncoding,
	): void {
		const r = this.route(path);
		const target = r.fs as {
			writeFileSync?: (p: string, c: FileContent, o?: WriteFileOptions | BufferEncoding) => void;
		};
		if (!target.writeFileSync) throw fsError("ENOSYS", "function not implemented", "write", path);
		target.writeFileSync(r.path, content, options);
	}

	async appendFile(
		path: string,
		content: FileContent,
		options?: WriteFileOptions | BufferEncoding,
	): Promise<void> {
		const r = await this.resolveRoute(path, true, "open");
		return r.fs.appendFile(r.path, content, options);
	}

	async mkdir(path: string, options?: MkdirOptions): Promise<void> {
		const p = await this.resolve(path, true, "mkdir");
		if (this.isSynthesizedDir(p, path, options)) return;
		const r = this.route(p);
		try {
			await r.fs.mkdir(r.path, options);
		} catch (error) {
			if (!this.missingSynthesizedParent(error, p, r, options)) throw error;
			// The parent reads as a directory only because a mount lies beneath it;
			// materialize it in the base so the non-recursive mkdir can succeed.
			await r.fs.mkdir(r.path, { recursive: true });
		}
	}

	/** Synchronous mkdir, available when the routed filesystem supports it. */
	mkdirSync(path: string, options?: MkdirOptions): void {
		const p = normalizePath(path);
		if (this.isSynthesizedDir(p, path, options)) return;
		const r = this.route(p);
		const target = r.fs as { mkdirSync?: (p: string, o?: MkdirOptions) => void };
		if (!target.mkdirSync) throw fsError("ENOSYS", "function not implemented", "mkdir", path);
		try {
			target.mkdirSync(r.path, options);
		} catch (error) {
			if (!this.missingSynthesizedParent(error, p, r, options)) throw error;
			target.mkdirSync(r.path, { recursive: true });
		}
	}

	async rm(path: string, options?: RmOptions): Promise<void> {
		const p = await this.resolve(path, false, "rm");
		if (this.mounts.has(p)) throw fsError("EBUSY", "mount point", "rm", path);
		if (this.childMountNames(p).length > 0) {
			throw fsError("EBUSY", "contains mount points", "rm", path);
		}
		const r = this.route(p);
		return r.fs.rm(r.path, options);
	}

	/** See {@link InMemoryFs.removeFileIf}; false on a filesystem that cannot do it in one step. */
	async removeFileIf(path: string, matches: (content: Uint8Array) => boolean): Promise<boolean> {
		const r = await this.resolveRoute(path, false, "rm");
		return r.fs instanceof InMemoryFs && r.fs.removeFileIf(r.path, matches);
	}

	async cp(src: string, dest: string, options?: CpOptions): Promise<void> {
		const s = await this.resolve(src, false, "cp");
		const d = await this.resolve(dest, false, "cp");
		const from = this.route(s);
		const to = this.route(d);
		if (from.fs === to.fs) return from.fs.cp(from.path, to.path, options);
		await this.assertCrossCopyFits(s, d, "cp", dest);
		if ((await this.lstat(s)).isDirectory && isSameOrDescendant(s, d)) {
			throw fsError("EINVAL", `cannot copy into itself, '${dest}'`, "cp", src);
		}
		await this.crossCopy(s, d, options);
	}

	async mv(src: string, dest: string): Promise<void> {
		const p = await this.resolve(src, false, "rename");
		const d = await this.resolve(dest, false, "rename");
		if (this.isMountOrAncestor(p)) throw fsError("EBUSY", "mount point", "rename", src);
		if (this.isMountOrAncestor(d)) throw fsError("EBUSY", "mount point", "rename", dest);
		const from = this.route(p);
		const to = this.route(d);
		if (from.fs === to.fs) return from.fs.mv(from.path, to.path);
		// Checked before the copy, which would otherwise remove or copy entries first.
		for (const root of this.deleteOnlyRoots()) {
			if (isSameOrDescendant(root, p)) throw deleteOnlyError("rename", src);
		}
		await this.assertCrossCopyFits(p, d, "rename", dest);
		const source = await this.lstat(p);
		const destination = await this.lstat(d).catch((error) => {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			return null;
		});
		if (destination?.isDirectory) {
			if (!source.isDirectory)
				throw fsError("EISDIR", "illegal operation on a directory", "rename", dest);
			if ((await this.readdir(d)).length > 0)
				throw fsError("ENOTEMPTY", "directory not empty", "rename", dest);
		} else if (destination && source.isDirectory) {
			throw fsError("ENOTDIR", "not a directory", "rename", dest);
		}
		if (destination?.isSymbolicLink || (destination && source.isSymbolicLink)) await this.rm(d);
		await this.crossCopy(p, d, { recursive: true });
		await this.rm(p, { recursive: true });
	}

	async chmod(path: string, mode: number): Promise<void> {
		const r = await this.resolveRoute(path, true, "chmod");
		return r.fs.chmod(r.path, mode);
	}

	async symlink(target: string, linkPath: string): Promise<void> {
		const r = await this.resolveRoute(linkPath, false, "symlink");
		return r.fs.symlink(target, r.path);
	}

	async link(existingPath: string, newPath: string): Promise<void> {
		const from = await this.resolveRoute(existingPath, false, "link");
		const to = await this.resolveRoute(newPath, false, "link");
		if (from.fs !== to.fs) {
			throw fsError("EXDEV", `cross-device link not permitted, '${newPath}'`, "link", existingPath);
		}
		return from.fs.link(from.path, to.path);
	}

	async utimes(path: string, atime: Date, mtime: Date): Promise<void> {
		const r = await this.resolveRoute(path, true, "utimes");
		return r.fs.utimes(r.path, atime, mtime);
	}

	// ─── Internals ───────────────────────────────────────────────────

	/** Global paths of the delete-only directories the served filesystems declare. */
	private deleteOnlyRoots(): string[] {
		const roots = [...this.mounts].flatMap(([point, fs]) =>
			fs.deleteOnlyRoot ? [`${point}${fs.deleteOnlyRoot}`] : [],
		);
		return this.base.deleteOnlyRoot ? [...roots, this.base.deleteOnlyRoot] : roots;
	}

	/** Throw EROFS when copying the tree at `src` to `dest` would add to a delete-only directory. */
	private async assertCrossCopyFits(
		src: string,
		dest: string,
		syscall: string,
		path: string,
	): Promise<void> {
		for (const root of this.deleteOnlyRoots()) {
			const landing = sourceLandingOn(src, dest, root);
			if (
				isSameOrDescendant(root, dest) ||
				(landing !== null && (await this.lstat(landing).catch(() => null)))
			) {
				throw deleteOnlyError(syscall, path);
			}
		}
	}

	/**
	 * Resolve symlinks across the whole mount namespace: each component is
	 * lstat'ed through whichever filesystem serves it, and a link's target is
	 * resolved against the global path of the directory holding it (absolute
	 * targets from the global root). The final component is followed only when
	 * `followLast`. Missing components are kept verbatim, so the result names
	 * where a new entry would be created.
	 */
	private async resolve(path: string, followLast: boolean, syscall: string): Promise<string> {
		if (path.includes("\0")) throw fsError("EINVAL", "path contains a null byte", syscall, path);
		let pending = normalizePath(path).split("/").filter(Boolean);
		let resolved = "";
		let hops = 0;
		let probing = true;
		while (pending.length > 0) {
			const segment = pending.shift() as string;
			const candidate = `${resolved}/${segment}`;
			if (probing && (pending.length > 0 || followLast) && !this.isMountOrAncestor(candidate)) {
				const target = await this.symlinkTarget(candidate);
				if (target === undefined) {
					probing = false;
				} else if (target !== null) {
					if (++hops > MAX_SYMLINK_DEPTH) {
						throw fsError("ELOOP", "too many levels of symbolic links", syscall, path);
					}
					pending = [
						...resolvePath(resolved || "/", target)
							.split("/")
							.filter(Boolean),
						...pending,
					];
					resolved = "";
					continue;
				}
			}
			resolved = candidate;
		}
		return resolved || "/";
	}

	private async resolveRoute(path: string, followLast: boolean, syscall: string): Promise<Route> {
		return this.route(await this.resolve(path, followLast, syscall));
	}

	/**
	 * The link target when the symlink-free global path `path` is a symlink,
	 * `null` when it is something else, `undefined` when it does not exist.
	 */
	private async symlinkTarget(path: string): Promise<string | null | undefined> {
		const r = this.route(path);
		let st: FsStat;
		try {
			st = await r.fs.lstat(r.path);
		} catch (error) {
			const code = (error as { code?: string }).code;
			if (code === "ENOENT" || code === "ENOTDIR") return undefined;
			throw error;
		}
		return st.isSymbolicLink ? r.fs.readlink(r.path) : null;
	}

	private isMountOrAncestor(path: string): boolean {
		return this.mounts.has(path) || this.childMountNames(path).length > 0;
	}

	/**
	 * mkdir on a mount point or synthesized ancestor: a no-op with `recursive`,
	 * EEXIST otherwise (stat already reports it as a directory).
	 */
	private isSynthesizedDir(p: string, path: string, options?: MkdirOptions): boolean {
		if (!this.isMountOrAncestor(p)) return false;
		if (options?.recursive) return true;
		throw fsError("EEXIST", "file already exists", "mkdir", path);
	}

	/**
	 * Whether a non-recursive base mkdir failed only because its parent exists
	 * solely as a synthesized mount ancestor (it reads as a directory, but the
	 * base filesystem has no entry for it).
	 */
	private missingSynthesizedParent(
		error: unknown,
		p: string,
		r: Route,
		options?: MkdirOptions,
	): boolean {
		if (options?.recursive || r.mountPoint !== null) return false;
		if ((error as { code?: string }).code !== "ENOENT") return false;
		return this.childMountNames(dirname(p)).length > 0;
	}

	private route(path: string): Route {
		if (path.includes("\0")) throw fsError("EINVAL", "path contains a null byte", "access", path);
		const p = normalizePath(path);
		for (const [point, fs] of this.mounts) {
			if (p === point) return { fs, path: "/", mountPoint: point };
			if (p.startsWith(`${point}/`)) return { fs, path: p.slice(point.length), mountPoint: point };
		}
		return { fs: this.base, path: p, mountPoint: null };
	}

	/** First path segment of every mount strictly beneath `dir`. */
	private childMountNames(dir: string): string[] {
		const prefix = dir === "/" ? "/" : `${dir}/`;
		const names = new Set<string>();
		for (const point of this.mounts.keys()) {
			if (!point.startsWith(prefix)) continue;
			const name = point.slice(prefix.length).split("/")[0];
			if (name) names.add(name);
		}
		return [...names];
	}

	/** Stat the already-resolved global path `p`. */
	private async statVia(
		p: string,
		read: (fs: IFileSystem, path: string) => Promise<FsStat>,
	): Promise<FsStat> {
		const mounted = this.mounts.get(p);
		if (mounted) return read(mounted, "/").catch(directoryStat);
		if (this.childMountNames(p).length > 0) return read(this.base, p).catch(directoryStat);
		const r = this.route(p);
		return read(r.fs, r.path);
	}

	private async crossCopy(src: string, dest: string, options?: CpOptions): Promise<void> {
		const st = await this.lstat(src);
		if (st.isSymbolicLink) {
			await this.symlink(await this.readlink(src), dest);
		} else if (st.isDirectory) {
			if (!options?.recursive) throw fsError("EISDIR", "is a directory", "cp", src);
			await this.mkdir(dest, { recursive: true });
			for (const name of await this.readdir(src)) {
				await this.crossCopy(joinPath(src, name), joinPath(dest, name), options);
			}
		} else {
			if (!(await this.exists(dirname(dest)))) await this.mkdir(dirname(dest), { recursive: true });
			await this.writeFile(dest, await this.readFileBuffer(src));
			await this.chmod(dest, st.mode);
		}
	}
}
