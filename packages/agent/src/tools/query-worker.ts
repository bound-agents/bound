/**
 * Query worker process (#713, #826). Runs read-only SQL in a child process
 * so a long scan cannot stall inference streams, turn persistence, or any
 * other thread on the daemon, and so a statement over budget can be stopped
 * with SIGKILL even while SQLite is inside one native `sqlite3_step`. The OS
 * then releases the process's CPU and its WAL read lock at once.
 *
 * `QueryWorkerPool` spawns it two ways (see `queryWorkerCommand`): from
 * source as `bun query-worker.ts`, and from a compiled binary as the binary
 * itself with `QUERY_WORKER_ENV=1`, which the binary's entry point checks
 * before loading anything else (`packages/cli/src/bound.ts`).
 *
 * Each worker keeps one read-only connection per database file (WAL lets it
 * read alongside the writer). Between statements it holds no read
 * transaction, so it neither pins the WAL nor misses committed writes.
 */
import type { Database } from "bun:sqlite";
import {
	openReadOnlySource,
	type QueryJobMessage,
	type QueryReplyMessage,
	runReadOnlyQuery,
} from "./query-sql";

/** Set to `1` in a query worker's environment. */
export const QUERY_WORKER_ENV = "BOUND_QUERY_WORKER";

/** True when this process was spawned as a query worker. */
export function isQueryWorkerProcess(
	env: Record<string, string | undefined> = process.env,
): boolean {
	return env[QUERY_WORKER_ENV] === "1";
}

let cached: { filename: string; db: Database } | undefined;

function fileHandle(filename: string): Database {
	if (cached?.filename === filename) return cached.db;
	dropFileHandle();
	const db = openReadOnlySource({ kind: "file", filename });
	cached = { filename, db };
	return db;
}

function dropFileHandle(): void {
	cached?.db.close();
	cached = undefined;
}

/** Run one job. Never throws. */
export function handleQueryJob(job: QueryJobMessage): QueryReplyMessage {
	const { id, source, sql, scope } = job;
	try {
		if (source.kind === "file") {
			const db = fileHandle(source.filename);
			try {
				return { id, ...runReadOnlyQuery(db, sql, scope) };
			} catch (error) {
				// A scope that could not be torn down leaves the handle unusable.
				dropFileHandle();
				throw error;
			}
		}
		const db = openReadOnlySource(source);
		try {
			return { id, ...runReadOnlyQuery(db, sql, scope) };
		} finally {
			db.close();
		}
	} catch (error) {
		return {
			id,
			content: `Error: Query error: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
}

let started = false;

/** Serve jobs over the IPC channel until the parent goes away. Idempotent. */
export function startQueryWorker(): void {
	if (started) return;
	started = true;
	process.on("message", (message) => {
		process.send?.(handleQueryJob(message as QueryJobMessage));
	});
	// The parent exited or was killed: nothing will read our replies.
	process.on("disconnect", () => process.exit(0));
}

// Bundled into compiled binaries, so guard on the env flag too: there the
// module can share the binary's entry chunk.
if (import.meta.main && isQueryWorkerProcess()) startQueryWorker();
