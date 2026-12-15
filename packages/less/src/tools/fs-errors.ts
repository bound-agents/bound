/**
 * Filesystem error classification shared by the boundless file tools (#738).
 *
 * A read can fail because the path is missing or because the OS refused it.
 * The two need different next steps (fix the path vs. read elsewhere or ask
 * the operator), so tool output must never render a denial as "not found".
 * POSIX reports permission bits and sandbox denials as EACCES/EPERM; libuv maps
 * Windows ERROR_ACCESS_DENIED / ERROR_SHARING_VIOLATION to EPERM/EACCES/EBUSY.
 */

export type FsErrorKind = "not_found" | "access_denied" | "other";

const NOT_FOUND_CODES: ReadonlySet<string> = new Set(["ENOENT", "ENOTDIR"]);
const DENIED_CODES: ReadonlySet<string> = new Set(["EACCES", "EPERM"]);

export function classifyFsError(err: unknown): FsErrorKind {
	const code = (err as NodeJS.ErrnoException | undefined)?.code;
	if (typeof code !== "string") return "other";
	if (NOT_FOUND_CODES.has(code)) return "not_found";
	if (DENIED_CODES.has(code)) return "access_denied";
	return "other";
}

/** Short label used in search notes and errors: `path not found` / `access denied`. */
export function fsErrorLabel(kind: Exclude<FsErrorKind, "other">): string {
	return kind === "not_found" ? "path not found" : "access denied";
}

/** One-line `Error: …` text for a failed file read. */
export function describeReadFailure(err: unknown, displayPath: string): string {
	const error = err as NodeJS.ErrnoException | undefined;
	switch (classifyFsError(err)) {
		case "not_found":
			return `Error: ${error?.code}: no such file or directory: ${displayPath}`;
		case "access_denied":
			return `Error: ${error?.code}: access denied: ${displayPath} exists but this process may not read it (OS permissions or the platform sandbox).`;
		default:
			return `Error: ${error?.message || String(err)}`;
	}
}
