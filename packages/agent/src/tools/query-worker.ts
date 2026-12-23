/**
 * Query worker entry (#713). Runs read-only SQL off the daemon's main thread
 * so a long scan cannot stall inference streams, turn persistence, or any
 * other thread on the host. Loaded by `QueryWorkerPool` via `new Worker(...)`;
 * `scripts/build.ts` bundles it as an extra entrypoint of the compiled binary
 * at `QUERY_WORKER_BUNDLE_PATH`.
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

interface WorkerScope {
	onmessage: ((event: MessageEvent<QueryJobMessage>) => void) | null;
	postMessage(message: QueryReplyMessage): void;
}

const scope = globalThis as unknown as WorkerScope;
let cached: { filename: string; db: Database } | undefined;

function fileHandle(filename: string): Database {
	if (cached?.filename === filename) return cached.db;
	cached?.db.close();
	cached = undefined;
	const db = openReadOnlySource({ kind: "file", filename });
	cached = { filename, db };
	return db;
}

scope.onmessage = (event) => {
	const { id, source, sql } = event.data;
	let reply: QueryReplyMessage;
	try {
		if (source.kind === "file") {
			reply = { id, ...runReadOnlyQuery(fileHandle(source.filename), sql) };
		} else {
			const db = openReadOnlySource(source);
			try {
				reply = { id, ...runReadOnlyQuery(db, sql) };
			} finally {
				db.close();
			}
		}
	} catch (error) {
		reply = {
			id,
			content: `Error: Query error: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
	scope.postMessage(reply);
};
