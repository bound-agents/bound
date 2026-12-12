import { DEFERRED_INDEXES } from "./schema";

/**
 * Worker body for {@link buildDeferredIndexesOffThread}. It runs as a Blob
 * module so a compiled `bound` binary needs no extra entrypoint; `bun:sqlite`
 * is a builtin and resolves inside the worker. It only runs the given DDL;
 * the caller decides which indexes are missing.
 */
const WORKER_SOURCE = `
import { Database } from "bun:sqlite";
self.onmessage = (event) => {
	const { dbPath, indexes, busyTimeoutMs } = event.data;
	let db;
	try {
		db = new Database(dbPath);
		db.run("PRAGMA busy_timeout = " + Number(busyTimeoutMs));
		const built = [];
		for (const index of indexes) {
			db.run(index.sql);
			built.push(index.name);
		}
		postMessage({ ok: true, built });
	} catch (error) {
		postMessage({ ok: false, error: error instanceof Error ? error.message : String(error) });
	} finally {
		try { db?.close(); } catch {}
	}
};
`;

type WorkerReply = { ok: true; built: string[] } | { ok: false; error: string };

export interface DeferredIndexBuildOptions {
	/**
	 * Indexes to build; defaults to every {@link DEFERRED_INDEXES} entry (each
	 * is `CREATE INDEX IF NOT EXISTS`, so rebuilding a present one is a no-op).
	 */
	indexes?: ReadonlyArray<{ name: string; sql: string }>;
	/** SQLite busy timeout for the worker's connection. */
	busyTimeoutMs?: number;
}

export interface DeferredIndexBuild {
	/** Resolves with the names built; rejects with the worker's error. */
	done: Promise<string[]>;
	/** Stops the worker (shutdown); `done` rejects if the build had not finished. */
	cancel(): void;
}

/**
 * Builds missing deferred indexes (#620) in a `Worker` on its own SQLite
 * connection, so the `CREATE INDEX` never blocks the main event loop and the
 * web server keeps answering (WAL lets main-thread readers proceed).
 */
export function buildDeferredIndexesOffThread(
	dbPath: string,
	options: DeferredIndexBuildOptions = {},
): DeferredIndexBuild {
	if (dbPath === ":memory:" || dbPath === "") {
		throw new Error("deferred indexes build off-thread only for a file-backed database");
	}
	const indexes = (options.indexes ?? DEFERRED_INDEXES).map(({ name, sql }) => ({ name, sql }));
	const url = URL.createObjectURL(new Blob([WORKER_SOURCE], { type: "application/javascript" }));
	const worker = new Worker(url);
	let settled = false;
	let rejectDone: (error: Error) => void = () => {};
	const done = new Promise<string[]>((resolve, reject) => {
		rejectDone = reject;
		const finish = () => {
			settled = true;
			worker.terminate();
			URL.revokeObjectURL(url);
		};
		worker.onmessage = (event: MessageEvent<WorkerReply>) => {
			finish();
			if (event.data.ok) resolve(event.data.built);
			else reject(new Error(event.data.error));
		};
		worker.onerror = (event: ErrorEvent) => {
			finish();
			reject(new Error(event.message || "deferred index worker failed"));
		};
	});
	worker.postMessage({ dbPath, indexes, busyTimeoutMs: options.busyTimeoutMs ?? 30_000 });
	return {
		done,
		cancel() {
			if (settled) return;
			settled = true;
			worker.terminate();
			URL.revokeObjectURL(url);
			rejectDone(new Error("deferred index build cancelled"));
		},
	};
}
