import { Database } from "bun:sqlite";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { formatError } from "@bound/shared";
import { isPidAlive } from "./pid.js";

export interface ClaimPidFileOptions {
	isAlive?: (pid: number) => boolean;
	/** How long to wait for another start that is claiming the same file. */
	busyTimeoutMs?: number;
	onStale?: (pid: number) => void;
}

/**
 * Claim `pidFile` for this process, replacing a stale PID. Throws when another
 * live process owns it or is claiming it.
 *
 * Checking the old PID and writing the new one happen under an exclusive SQLite
 * lock on `<pidFile>.lock`. The OS drops that lock if the holder dies, so it
 * cannot go stale itself. The empty lock file is never deleted: removing it
 * would let two starts lock two different files at the same path.
 */
export function claimPidFile(pidFile: string, options: ClaimPidFileOptions = {}): void {
	const isAlive = options.isAlive ?? isPidAlive;
	const lockFile = `${pidFile}.lock`;
	using lock = new Database(lockFile);
	try {
		lock.run(`PRAGMA busy_timeout = ${options.busyTimeoutMs ?? 5000}`);
		lock.run("BEGIN EXCLUSIVE");
	} catch (error) {
		throw new Error(
			`Could not lock ${lockFile}: ${formatError(error)}. Another bound process may be starting; wait for it and try again.`,
			{ cause: error },
		);
	}
	try {
		if (existsSync(pidFile)) {
			const existingPid = Number.parseInt(readFileSync(pidFile, "utf-8").trim(), 10);
			if (!Number.isNaN(existingPid) && existingPid !== process.pid) {
				if (isAlive(existingPid)) {
					throw new Error(
						`Another bound process (pid ${existingPid}) is already using ${pidFile}. If this is stale, remove it and try again.`,
					);
				}
				options.onStale?.(existingPid);
			}
		}
		writeFileSync(pidFile, String(process.pid), "utf-8");
	} finally {
		lock.run("ROLLBACK");
	}
}
