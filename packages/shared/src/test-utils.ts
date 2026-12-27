/**
 * Test-only utilities shared across all packages.
 *
 * NOT exported from the shared barrel — import directly:
 *   import { cleanupTmpDir } from "@bound/shared/test-utils";
 */

import { realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";

const RETRY_DELAY_MS = 100;
const MAX_RETRIES = 5;

/** Whether path is below root. Pass win32 or posix to use that system's rules. */
export function isStrictlyInside(
	root: string,
	path: string,
	rules: Pick<typeof nodePath, "isAbsolute" | "relative" | "sep"> = nodePath,
): boolean {
	const rel = rules.relative(root, path);
	return rel !== "" && rel !== ".." && !rel.startsWith(`..${rules.sep}`) && !rules.isAbsolute(rel);
}

/** Resolves symlinks in the part of the path that exists. */
function realpathOfExisting(path: string): string {
	try {
		return realpathSync.native(path);
	} catch (err: unknown) {
		const code = (err as NodeJS.ErrnoException).code;
		const parent = nodePath.dirname(path);
		if ((code !== "ENOENT" && code !== "ENOTDIR") || parent === path) throw err;
		return nodePath.join(realpathOfExisting(parent), nodePath.basename(path));
	}
}

/**
 * The path to delete, or an error unless it is absolute and strictly inside the
 * temp directory. Its parent is resolved because the temp directory can itself
 * be a symlink, as on macOS. The last part is not, because deleting a symlink
 * removes the link and not its target.
 */
function requireInsideTmpDir(path: string): string {
	if (nodePath.isAbsolute(path)) {
		const full = nodePath.resolve(path);
		const target = nodePath.join(
			realpathOfExisting(nodePath.dirname(full)),
			nodePath.basename(full),
		);
		if (isStrictlyInside(realpathSync.native(tmpdir()), target)) return target;
	}
	throw new Error(`Test cleanup only deletes absolute paths inside the temp directory: ${path}`);
}

/**
 * The path plus the files SQLite keeps beside a database. Closing a database
 * does not always remove its -wal and -shm files, so deleting only the .db
 * leaves them behind. An empty path names nothing and is ignored.
 */
function withSqliteSidecars(path: string): string[] {
	if (path === "") return [];
	const target = requireInsideTmpDir(path);
	return [target, `${target}-wal`, `${target}-shm`, `${target}-journal`];
}

/**
 * Remove a temporary directory, or a database file and its SQLite sidecar
 * files, with retry logic for Windows EBUSY errors. Close handles first.
 * Throws for a path that is not absolute and strictly inside the temp directory.
 *
 * On Windows, SQLite WAL/SHM sidecar files and bun:sqlite handles may
 * retain file locks briefly after `db.close()`, causing EBUSY when
 * `rmSync` runs immediately in afterAll/afterEach. This helper retries
 * with a short delay between attempts.
 */
export async function cleanupTmpDir(path: string): Promise<void> {
	for (const target of withSqliteSidecars(path)) await removeWithRetry(target);
}

async function removeWithRetry(path: string): Promise<void> {
	for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
		try {
			rmSync(path, { recursive: true, force: true });
			return;
		} catch (err: unknown) {
			const code = (err as NodeJS.ErrnoException).code;
			if ((code === "EBUSY" || code === "EPERM") && attempt < MAX_RETRIES) {
				await Bun.sleep(RETRY_DELAY_MS);
				continue;
			}
			// Final attempt or non-retryable error — swallow in cleanup.
			// Leaking a temp dir is better than failing a passing test.
			if (code === "EBUSY" || code === "EPERM") {
				return;
			}
			throw err;
		}
	}
}

/**
 * Synchronous form of {@link cleanupTmpDir} for sync hooks. Retries are
 * delegated to rmSync's own maxRetries; a lock that still outlives them is
 * swallowed, since leaking a temp dir is better than failing a passing test.
 */
export function cleanupTmpDirSync(path: string): void {
	for (const target of withSqliteSidecars(path)) removeWithRetrySync(target);
}

function removeWithRetrySync(path: string): void {
	try {
		rmSync(path, {
			recursive: true,
			force: true,
			maxRetries: MAX_RETRIES,
			retryDelay: RETRY_DELAY_MS,
		});
	} catch (err: unknown) {
		const code = (err as NodeJS.ErrnoException).code;
		if (code === "EBUSY" || code === "EPERM") return;
		throw err;
	}
}
