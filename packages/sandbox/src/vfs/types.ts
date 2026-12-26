/**
 * Bound's virtual filesystem contract.
 *
 * Paths are POSIX and absolute; implementations normalize them (`.`/`..`
 * collapse, duplicate and trailing slashes drop). Text is UTF-8 by default.
 * Binary files hydrated from the `files` table are stored as their raw bytes;
 * read them with `readFileBuffer` / `readFileBytes`, not a default-encoding
 * `readFile`, which decodes as UTF-8.
 *
 * Failures throw Node-style errors: `message` starts with the errno code
 * (`"ENOENT: no such file or directory, open '/x'"`) and `code` carries it.
 */

export type BufferEncoding = "utf8" | "utf-8" | "ascii" | "binary" | "base64" | "hex" | "latin1";

export type FileContent = string | Uint8Array;

/** Conditions and follow-up of a guarded write; see `InMemoryFs.writeFileIf`. */
export interface WriteGuard {
	accepts: (current: Uint8Array | undefined) => boolean;
	written: () => void;
	mtime?: Date;
}

/** Raw file bytes as a latin1 string (one char per byte). Never treat it as decoded text. */
export type ByteString = string & { readonly __byteString: true };

export interface ReadFileOptions {
	encoding?: BufferEncoding | null;
}

export interface WriteFileOptions {
	encoding?: BufferEncoding;
}

export interface FsStat {
	isFile: boolean;
	isDirectory: boolean;
	isSymbolicLink: boolean;
	/** Permission bits only (e.g. `0o644`), no file-type bits. */
	mode: number;
	size: number;
	mtime: Date;
	/** Device id, when the backend exposes one alongside `ino`. */
	dev?: number;
	/** Stable per-entry identity; hard links share it. */
	ino?: number;
}

export interface DirentEntry {
	name: string;
	isFile: boolean;
	isDirectory: boolean;
	isSymbolicLink: boolean;
}

export interface MkdirOptions {
	recursive?: boolean;
}

export interface RmOptions {
	recursive?: boolean;
	force?: boolean;
}

export interface CpOptions {
	recursive?: boolean;
}

export interface IFileSystem {
	/** Directory whose entries can only be read, copied out or deleted; other changes throw EROFS. */
	readonly deleteOnlyRoot?: string;
	/** Read and decode a file (default UTF-8). Throws ENOENT / EISDIR. */
	readFile(path: string, options?: ReadFileOptions | BufferEncoding): Promise<string>;
	/** Read raw bytes as a {@link ByteString}. */
	readFileBytes?(path: string): Promise<ByteString>;
	/** Read raw bytes. Throws ENOENT / EISDIR. */
	readFileBuffer(path: string): Promise<Uint8Array>;
	/** Create or replace a file; missing parent directories are created. */
	writeFile(
		path: string,
		content: FileContent,
		options?: WriteFileOptions | BufferEncoding,
	): Promise<void>;
	/** Append to a file, creating it when missing. */
	appendFile(
		path: string,
		content: FileContent,
		options?: WriteFileOptions | BufferEncoding,
	): Promise<void>;
	exists(path: string): Promise<boolean>;
	/** Stat following symlinks. Throws ENOENT. */
	stat(path: string): Promise<FsStat>;
	/** Stat without following a final symlink. Throws ENOENT. */
	lstat(path: string): Promise<FsStat>;
	/** Throws EEXIST unless `recursive`; ENOENT for a missing parent without `recursive`. */
	mkdir(path: string, options?: MkdirOptions): Promise<void>;
	/** Sorted entry names. Throws ENOENT / ENOTDIR. */
	readdir(path: string): Promise<string[]>;
	readdirWithFileTypes?(path: string): Promise<DirentEntry[]>;
	/** Throws ENOENT unless `force`; ENOTEMPTY for a non-empty directory without `recursive`. */
	rm(path: string, options?: RmOptions): Promise<void>;
	/** Copy to `dest` (the new entry's own path). Directories need `recursive`. */
	cp(src: string, dest: string, options?: CpOptions): Promise<void>;
	mv(src: string, dest: string): Promise<void>;
	resolvePath(base: string, path: string): string;
	/** Every stored path, directories included. */
	getAllPaths(): string[];
	chmod(path: string, mode: number): Promise<void>;
	symlink(target: string, linkPath: string): Promise<void>;
	link(existingPath: string, newPath: string): Promise<void>;
	/** Throws ENOENT, or EINVAL when `path` is not a symlink. */
	readlink(path: string): Promise<string>;
	/** Canonical path with every symlink resolved. Throws ENOENT. */
	realpath(path: string): Promise<string>;
	/** Like {@link realpath}, but keeps missing components: where a read or write of `path` lands. */
	resolveLinks(path: string): Promise<string>;
	/** Set the modification time; `atime` is accepted and ignored. */
	utimes(path: string, atime: Date, mtime: Date): Promise<void>;
}
