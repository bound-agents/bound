import { DEFERRED_INDEXES } from "./schema";

/**
 * The build loop as source text, so that the worker runs exactly what the tests
 * run with their own clock and sleep. A string, not `Function.toString()`,
 * because a compiled binary need not keep function source.
 *
 * @internal exported for tests
 */
export const BUILD_INDEXES_SOURCE = `
async function buildIndexes(db, indexes, pauseMs, now, sleep) {
	const built = [];
	for (const index of indexes) {
		if (built.length > 0) await sleep(pauseMs);
		// Only shortens the time under the lock, so a failure must not stop the build.
		// A slow pass came from disk: the OS can drop those pages again, so check. A
		// pass that did not save a quarter of the last one's time means the pages are
		// not staying in the cache, and another would only repeat the disk reads.
		try {
			let lastMs = Infinity;
			for (let pass = 0; index.readSql && pass < 3; pass++) {
				const startedAt = now();
				// Raw read justification: warms the OS cache for the build; the result is not used.
				db.prepare(index.readSql).get();
				const tookMs = now() - startedAt;
				if (tookMs < 1000 || tookMs > lastMs * 0.75) break;
				lastMs = tookMs;
			}
		} catch {}
		db.run(index.sql);
		built.push(index.name);
	}
	return built;
}
`;

/**
 * Worker body for {@link buildDeferredIndexesOffThread}. It runs as a Blob
 * module so a compiled `bound` binary needs no extra entrypoint; `bun:sqlite`
 * is a builtin and resolves inside the worker. It only runs the given SQL;
 * the caller decides which indexes are missing.
 */
const WORKER_SOURCE = `
import { Database } from "bun:sqlite";
${BUILD_INDEXES_SOURCE}
self.onmessage = async (event) => {
	const { dbPath, indexes, busyTimeoutMs, pauseMs } = event.data;
	let db;
	try {
		db = new Database(dbPath);
		db.run("PRAGMA busy_timeout = " + Number(busyTimeoutMs));
		const built = await buildIndexes(db, indexes, pauseMs, () => performance.now(), Bun.sleep);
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
	/**
	 * Gap between builds. SQLite's busy handler sleeps up to 100 ms between
	 * attempts, so without one a waiting write can miss every turn at the lock.
	 */
	pauseMs?: number;
}

/**
 * A query that reads what building the index reads (#991), or null when the DDL
 * is not a plain `CREATE INDEX`. `CREATE INDEX` holds the write lock from start
 * to end, and on a cold file most of that is disk reads. Run first, without the
 * lock, this leaves the pages in the OS cache.
 */
export function indexReadSql(ddl: string): string | null {
	const match = /\sON\s+(\w+)\s*\(([\w\s,]+)\)\s*(WHERE\s.+)?$/is.exec(ddl);
	if (!match) return null;
	const [, table, columns, where = ""] = match;
	// MAX, unlike COUNT, loads the value itself.
	const values = columns.split(",").map((column) => `MAX(${column.trim()})`);
	return `SELECT COUNT(*), ${values.join(", ")} FROM ${table} NOT INDEXED ${where}`.trim();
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
 * web server keeps answering (WAL lets main-thread readers proceed). A write
 * still waits while one index is being built, up to its own busy timeout.
 */
export function buildDeferredIndexesOffThread(
	dbPath: string,
	options: DeferredIndexBuildOptions = {},
): DeferredIndexBuild {
	if (dbPath === ":memory:" || dbPath === "") {
		throw new Error("deferred indexes build off-thread only for a file-backed database");
	}
	const indexes = (options.indexes ?? DEFERRED_INDEXES).map(({ name, sql }) => ({
		name,
		sql,
		readSql: indexReadSql(sql),
	}));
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
	worker.postMessage({
		dbPath,
		indexes,
		busyTimeoutMs: options.busyTimeoutMs ?? 30_000,
		pauseMs: options.pauseMs ?? 250,
	});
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
