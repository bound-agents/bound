/**
 * A read-only unkernel 9p {@link Fs} over a just-bash {@link IFileSystem}
 * (#435), used to expose MCP resources (`McpResourceFs`, mounted at `/mcp` on
 * the ClusterFs) inside the unkernel guest.
 *
 * - `getattr`, `readdir`, `open` + `read`, `readlink` and `statfs` read the
 *   source on demand; nothing is staged or copied ahead of time.
 * - Write permission bits are stripped from every attribute, and regular
 *   files carry `version: 0` so the guest never caches their data (MCP
 *   resources are computed and change under the guest).
 * - Every mutating operation (create, mkdir, symlink, remove, rename, link,
 *   setattr, and opening for write/truncate/append) throws `EROFS`. The
 *   executor also mounts the adapter with `{ readOnly: true }`, so the guest
 *   kernel refuses writes before they reach the host, and the mount is never
 *   part of the write-back set: nothing the guest does reaches the source.
 *
 * Errors from the source are answered with their errno: an error's string
 * `code` (as Node and `McpResourceFs` set it), else a leading `ENOENT:`-style
 * token in its message, else `EIO`.
 */

import { posix } from "node:path";
import type { FsStat, IFileSystem } from "just-bash";
import type { Fs, FsAttr, FsDirEntry, FsFile, FsFileType, FsOpenFlags, FsStatFs } from "unkernel";

const ERRNO: Record<string, number> = {
	EPERM: 1,
	ENOENT: 2,
	EIO: 5,
	EACCES: 13,
	EEXIST: 17,
	ENOTDIR: 20,
	EISDIR: 21,
	EINVAL: 22,
	EROFS: 30,
	ENOTEMPTY: 39,
	ELOOP: 40,
};

/** An errno-coded error, answered to the guest as that errno. */
export class ReadOnlyMountError extends Error {
	readonly code: string;
	readonly errno: number;
	constructor(code: string, message?: string) {
		super(message ?? code);
		this.name = "ReadOnlyMountError";
		this.code = code;
		this.errno = ERRNO[code] ?? ERRNO.EIO;
	}
}

/** Builds the error thrown to the guest; the executor passes unkernel's `FsError`. */
type FsErrorFactory = (code: string, message: string) => Error;

export interface ReadOnlyFsMountOptions {
	/** Source subtree served as the mount's root. Default `/`. */
	root?: string;
	/** Error constructor for answers to the guest. Default {@link ReadOnlyMountError}. */
	makeError?: FsErrorFactory;
}

function errnoCode(error: unknown): string {
	const code = (error as { code?: unknown } | null)?.code;
	if (typeof code === "string" && /^E[A-Z]+$/.test(code)) return code;
	const message = error instanceof Error ? error.message : String(error);
	return /^(E[A-Z]+)\b/.exec(message)?.[1] ?? "EIO";
}

function fileType(stat: Pick<FsStat, "isDirectory" | "isSymbolicLink">): FsFileType {
	if (stat.isSymbolicLink) return "symlink";
	return stat.isDirectory ? "dir" : "file";
}

const DEFAULT_MODE: Record<FsFileType, number> = { file: 0o444, dir: 0o555, symlink: 0o777 };

function toAttr(stat: FsStat, sizeOverride?: number): FsAttr {
	const type = fileType(stat);
	const bits = stat.mode & 0o7777;
	const attr: FsAttr = {
		type,
		mode: type === "symlink" ? 0o777 : bits === 0 ? DEFAULT_MODE[type] : bits & ~0o222,
		size: sizeOverride ?? stat.size,
	};
	const mtimeMs = stat.mtime instanceof Date ? stat.mtime.getTime() : Number.NaN;
	if (Number.isFinite(mtimeMs)) {
		attr.mtimeMs = mtimeMs;
		attr.ctimeMs = mtimeMs;
		attr.atimeMs = mtimeMs;
	}
	if (stat.ino !== undefined) {
		attr.ino = stat.ino;
		if (stat.dev !== undefined) attr.dev = stat.dev;
	}
	// Computed content (MCP resources): the guest re-reads every time.
	if (type === "file") attr.version = 0;
	return attr;
}

/** Wrap `source` as a read-only unkernel 9p {@link Fs}. */
export function createReadOnlyFsMount(
	source: IFileSystem,
	options: ReadOnlyFsMountOptions = {},
): Fs {
	const root = posix.normalize(options.root ?? "/");
	const makeError: FsErrorFactory =
		options.makeError ?? ((code, message) => new ReadOnlyMountError(code, message));

	const resolve = (path: string): string => (root === "/" ? path : posix.join(root, path));

	/** Run a source call, answering its failure with the matching errno. */
	async function guarded<T>(path: string, op: () => Promise<T>): Promise<T> {
		try {
			return await op();
		} catch (error) {
			const code = errnoCode(error);
			throw makeError(code, `${code}: ${path}`);
		}
	}

	const lstat = (path: string): Promise<FsStat> =>
		guarded(path, () => (source.lstat ? source.lstat(resolve(path)) : source.stat(resolve(path))));

	const refuse = (path: string): never => {
		throw makeError("EROFS", `EROFS: read-only file system, '${path}'`);
	};

	return {
		getattr: async (path) => toAttr(await lstat(path)),

		async readdir(path): Promise<FsDirEntry[]> {
			const dir = await lstat(path);
			if (!dir.isDirectory) throw makeError("ENOTDIR", `ENOTDIR: ${path}`);
			const full = resolve(path);
			if (source.readdirWithFileTypes) {
				const withTypes = source.readdirWithFileTypes.bind(source);
				const entries = await guarded(path, () => withTypes(full));
				return entries
					.filter((e) => e.name !== "." && e.name !== "..")
					.map((e) => ({
						name: e.name,
						type: e.isSymbolicLink ? "symlink" : e.isDirectory ? "dir" : "file",
					}));
			}
			const names = await guarded(path, () => source.readdir(full));
			const entries: FsDirEntry[] = [];
			for (const name of names) {
				if (name === "." || name === "..") continue;
				const child = posix.join(path, name);
				entries.push({ name, type: fileType(await lstat(child)) });
			}
			return entries;
		},

		async open(path, flags: FsOpenFlags): Promise<FsFile> {
			if (flags.write || flags.truncate || flags.append) refuse(path);
			const stat = await lstat(path);
			if (stat.isDirectory) throw makeError("EISDIR", `EISDIR: ${path}`);
			let content: Promise<Uint8Array> | null = null;
			const load = (): Promise<Uint8Array> => {
				content ??= guarded(path, () => source.readFileBuffer(resolve(path)));
				return content;
			};
			return {
				async read(offset, length) {
					const bytes = await load();
					if (offset >= bytes.byteLength || length <= 0) return new Uint8Array(0);
					return bytes.slice(offset, Math.min(bytes.byteLength, offset + length));
				},
				// The open file's size is the bytes it serves, whatever the listing said.
				getattr: async () => toAttr(stat, (await load()).byteLength),
				close() {
					content = null;
				},
			};
		},

		readlink: (path) => guarded(path, () => source.readlink(resolve(path))),

		statfs: (): FsStatFs => ({ blocks: 0, bfree: 0, bavail: 0, files: 0, ffree: 0 }),

		create: (path) => refuse(path),
		mkdir: (path) => refuse(path),
		symlink: (path) => refuse(path),
		remove: (path) => refuse(path),
		rename: (from) => refuse(from),
		link: (_target, path) => refuse(path),
		setattr: (path) => refuse(path),
	};
}
