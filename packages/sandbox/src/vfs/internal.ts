import { posix } from "node:path";
import type { BufferEncoding, FileContent, ReadFileOptions, WriteFileOptions } from "./types";

const ERRNO: Record<string, number> = {
	EPERM: 1,
	ENOENT: 2,
	EBUSY: 16,
	EEXIST: 17,
	EXDEV: 18,
	ENOTDIR: 20,
	EISDIR: 21,
	EINVAL: 22,
	EROFS: 30,
	ENOSYS: 38,
	ENOTEMPTY: 39,
	ELOOP: 40,
};

/** Node-style errno error: `"<CODE>: <description>, <syscall> '<path>'"` with `.code`. */
export function fsError(
	code: string,
	description: string,
	syscall: string,
	path: string,
): NodeJS.ErrnoException {
	const error = new Error(`${code}: ${description}, ${syscall} '${path}'`) as NodeJS.ErrnoException;
	error.code = code;
	error.errno = -(ERRNO[code] ?? 0);
	error.syscall = syscall;
	error.path = path;
	return error;
}

/** Absolute POSIX form with `.`/`..` collapsed and no trailing slash (root is `/`). */
export function normalizePath(path: string): string {
	const normalized = posix.normalize(path.startsWith("/") ? path : `/${path}`);
	return normalized.length > 1 && normalized.endsWith("/") ? normalized.slice(0, -1) : normalized;
}

export function resolvePath(base: string, path: string): string {
	return normalizePath(path.startsWith("/") ? path : `${base}/${path}`);
}

export function dirname(path: string): string {
	return posix.dirname(path);
}

export function joinPath(dir: string, name: string): string {
	return dir === "/" ? `/${name}` : `${dir}/${name}`;
}

/** True when `candidate` is `parent` or lies beneath it. */
export function isSameOrDescendant(parent: string, candidate: string): boolean {
	const p = normalizePath(parent);
	const c = normalizePath(candidate);
	return p === c || c.startsWith(p === "/" ? "/" : `${p}/`);
}

/**
 * The path in the tree at `from` that would land on `target` if the tree were
 * put at `to`, or `null` when `target` is not at or beneath `to`.
 */
export function sourceLandingOn(from: string, to: string, target: string): string | null {
	if (!isSameOrDescendant(to, target)) return null;
	const suffix = target.slice(to === "/" ? 0 : to.length);
	return from === "/" ? suffix || "/" : `${from}${suffix}`;
}

/** The error for a change that a delete-only directory refuses. */
export function deleteOnlyError(syscall: string, path: string): NodeJS.ErrnoException {
	return fsError(
		"EROFS",
		"read-only file system (entries here can only be read, copied out or deleted)",
		syscall,
		path,
	);
}

export function assertValidPath(path: string, syscall: string): void {
	if (path.includes("\0")) throw fsError("EINVAL", "path contains a null byte", syscall, path);
}

function nodeEncoding(encoding: BufferEncoding): globalThis.BufferEncoding {
	if (encoding === "utf-8") return "utf8";
	if (encoding === "binary") return "latin1";
	return encoding;
}

export function encodingOf(
	options?: ReadFileOptions | WriteFileOptions | BufferEncoding | null,
): BufferEncoding {
	if (typeof options === "string") return options;
	return options?.encoding ?? "utf8";
}

/** Bytes of `content`, always a fresh copy the caller may keep. */
export function toBytes(content: FileContent, encoding: BufferEncoding): Uint8Array {
	if (typeof content !== "string") return new Uint8Array(content);
	return new Uint8Array(Buffer.from(content, nodeEncoding(encoding)));
}

export function fromBytes(bytes: Uint8Array, encoding: BufferEncoding): string {
	return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString(
		nodeEncoding(encoding),
	);
}
