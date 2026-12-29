import { existsSync, statSync } from "node:fs";
import { totalmem } from "node:os";
import { DEFERRED_INDEXES } from "./schema";

/**
 * Longest predicted write-lock hold for which a running daemon builds an index
 * itself (#991). Well under the 5 s `busy_timeout` that main-thread writes wait.
 */
const DEFAULT_MAX_ONLINE_LOCK_MS = 2000;

/**
 * The predicted lock hold is the last read pass times this. Warm builds held the
 * lock 0.9 to 1.3 times one warm pass on macOS; the rest covers a build whose
 * pages were dropped after the read, and sorting on a slower disk.
 */
const LOCK_ESTIMATE_FACTOR = 2;

/**
 * The build loop as source text, so that the worker runs exactly what the tests
 * run with their own clock and sleep. A string, not `Function.toString()`,
 * because a compiled binary need not keep function source.
 *
 * @internal exported for tests
 */
export const BUILD_INDEXES_SOURCE = `
async function buildIndexes(db, indexes, pauseMs, now, sleep, limits = {}) {
	const maxLockMs = limits.maxLockMs ?? ${DEFAULT_MAX_ONLINE_LOCK_MS};
	const factor = ${LOCK_ESTIMATE_FACTOR};
	const built = [];
	const skipped = [];
	const timings = [];
	// A table that does not fit in the OS cache gives no usable estimate: skip unread.
	if (
		typeof limits.databaseBytes === "number" &&
		typeof limits.maxDatabaseBytes === "number" &&
		limits.databaseBytes > limits.maxDatabaseBytes
	) {
		const mb = (bytes) => Math.round(bytes / 1048576);
		const reason =
			"the database is " + mb(limits.databaseBytes) + " MB, over the " +
			mb(limits.maxDatabaseBytes) + " MB limit for building while Bound runs: " +
			"it may not fit in the OS cache, so the read ahead cannot predict the lock";
		for (const index of indexes) skipped.push({ name: index.name, reason, readMs: null });
		return { built, skipped, timings };
	}
	// Every read ahead scans the whole table, so one slow index speaks for its table.
	const slowTables = new Map();
	for (const index of indexes) {
		if (index.table && slowTables.has(index.table)) {
			skipped.push({
				name: index.name,
				reason: "not timed: " + slowTables.get(index.table) + " on the same table was skipped",
				readMs: null,
			});
			continue;
		}
		if (!index.readSql) {
			skipped.push({ name: index.name, reason: "no timed read predicts its write lock", readMs: null });
			continue;
		}
		if (built.length > 0) await sleep(pauseMs);
		// The read leaves the pages in the OS cache and times what the build reads. A
		// slow pass came from disk: the OS can drop those pages again, so check. A pass
		// that did not save a quarter of the last one's time means the pages are not
		// staying in the cache; the build will then read from disk too, and the estimate
		// says so. Only the last pass, the one just before the build, counts.
		let lastMs = Infinity;
		let readMs = 0;
		try {
			for (let pass = 0; pass < 3; pass++) {
				const startedAt = now();
				// Raw read justification: warms the OS cache for the build; the result is not used.
				db.prepare(index.readSql).get();
				readMs = now() - startedAt;
				if (readMs < 1000 || readMs > lastMs * 0.75) break;
				lastMs = readMs;
			}
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			skipped.push({ name: index.name, reason: "the timed read failed: " + message, readMs: null });
			continue;
		}
		const predictedMs = readMs * factor;
		if (!(predictedMs < maxLockMs)) {
			skipped.push({
				name: index.name,
				reason:
					"predicted write lock of " + Math.round(predictedMs) + " ms is not under the " +
					maxLockMs + " ms limit",
				readMs,
			});
			if (index.table) slowTables.set(index.table, index.name);
			continue;
		}
		const buildStartedAt = now();
		db.run(index.sql);
		built.push(index.name);
		timings.push({ name: index.name, readMs, buildMs: now() - buildStartedAt });
	}
	return { built, skipped, timings };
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
	const { dbPath, indexes, busyTimeoutMs, pauseMs, limits } = event.data;
	let db;
	try {
		db = new Database(dbPath);
		db.run("PRAGMA busy_timeout = " + Number(busyTimeoutMs));
		const result = await buildIndexes(db, indexes, pauseMs, () => performance.now(), Bun.sleep, limits);
		postMessage({ ok: true, result });
	} catch (error) {
		postMessage({ ok: false, error: error instanceof Error ? error.message : String(error) });
	} finally {
		try { db?.close(); } catch {}
	}
};
`;

/** An index the worker left missing, and why (#991). `readMs` is the last timed read. */
interface SkippedDeferredIndex {
	name: string;
	reason: string;
	readMs: number | null;
}

export interface DeferredIndexBuildResult {
	built: string[];
	/** Left for `boundctl db build-indexes`. */
	skipped: SkippedDeferredIndex[];
	/** Last read pass and the build itself, per built index, to check the estimate. */
	timings?: Array<{ name: string; readMs: number; buildMs: number }>;
}

type WorkerReply = { ok: true; result: DeferredIndexBuildResult } | { ok: false; error: string };

export interface DeferredIndexBuildOptions {
	/**
	 * Indexes to build; defaults to every {@link DEFERRED_INDEXES} entry (each
	 * is `CREATE INDEX IF NOT EXISTS`, so rebuilding a present one is a no-op).
	 */
	indexes?: ReadonlyArray<{ name: string; sql: string; table?: string }>;
	/** SQLite busy timeout for the worker's connection. */
	busyTimeoutMs?: number;
	/**
	 * Gap between builds. SQLite's busy handler sleeps up to 100 ms between
	 * attempts, so without one a waiting write can miss every turn at the lock.
	 */
	pauseMs?: number;
	/** Skip an index whose predicted lock is not under this (#991). */
	maxLockMs?: number;
	/**
	 * Skip every index, unread, when the database file and its WAL are larger than
	 * this. Defaults to half of {@link usableMemoryBytes}: past that the table may
	 * not stay in the OS cache between the read and the build.
	 */
	maxDatabaseBytes?: number;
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
	/** Resolves with what was built and skipped; rejects with the worker's error. */
	done: Promise<DeferredIndexBuildResult>;
	/** Stops the worker (shutdown); `done` rejects if the build had not finished. */
	cancel(): void;
}

/**
 * Memory the OS cache can use for this process: physical memory, or a container's
 * limit when that is lower (#991). `process.constrainedMemory()` returns 0 or
 * undefined without a limit, and a huge value for an unlimited cgroup.
 *
 * @internal exported for tests
 */
export function usableMemoryBytes(physical: number, constrained: number | undefined): number {
	return typeof constrained === "number" &&
		Number.isFinite(constrained) &&
		constrained > 0 &&
		constrained < physical
		? constrained
		: physical;
}

function constrainedMemory(): number | undefined {
	const read = (process as { constrainedMemory?: () => number | undefined }).constrainedMemory;
	return read?.call(process);
}

/** Size of the database file and its WAL, as the OS cache would have to hold them. */
function databaseBytes(dbPath: string): number {
	let bytes = 0;
	for (const path of [dbPath, `${dbPath}-wal`]) {
		if (existsSync(path)) bytes += statSync(path).size;
	}
	return bytes;
}

/**
 * Version of the online build's lock estimate (#1050). Bump it whenever a change
 * alters which tables the estimate skips, so remembered skips are measured again.
 */
export const DEFERRED_INDEX_ESTIMATE_VERSION = 1;

/** What an online build's estimate depends on, besides the table itself (#1050). */
export interface DeferredIndexConditions {
	/** The database file and its WAL. */
	databaseBytes: number;
	/** See {@link usableMemoryBytes}. */
	usableMemoryBytes: number;
}

/** The {@link DeferredIndexConditions} of `dbPath` now. */
export function readDeferredIndexConditions(dbPath: string): DeferredIndexConditions {
	return {
		databaseBytes: databaseBytes(dbPath),
		usableMemoryBytes: usableMemoryBytes(totalmem(), constrainedMemory()),
	};
}

/**
 * Builds missing deferred indexes (#620) in a `Worker` on its own SQLite
 * connection, so the `CREATE INDEX` never blocks the main event loop and the
 * web server keeps answering (WAL lets main-thread readers proceed). A write
 * still waits while one index is being built, so an index is built only when
 * its timed read predicts a short lock; the others are left for
 * `boundctl db build-indexes` (#991).
 */
export function buildDeferredIndexesOffThread(
	dbPath: string,
	options: DeferredIndexBuildOptions = {},
): DeferredIndexBuild {
	if (dbPath === ":memory:" || dbPath === "") {
		throw new Error("deferred indexes build off-thread only for a file-backed database");
	}
	const indexes = (options.indexes ?? DEFERRED_INDEXES).map(({ name, sql, table }) => ({
		name,
		sql,
		table: table ?? null,
		readSql: indexReadSql(sql),
	}));
	const limits = {
		maxLockMs: options.maxLockMs ?? DEFAULT_MAX_ONLINE_LOCK_MS,
		maxDatabaseBytes:
			options.maxDatabaseBytes ??
			Math.floor(usableMemoryBytes(totalmem(), constrainedMemory()) / 2),
		databaseBytes: databaseBytes(dbPath),
	};
	const url = URL.createObjectURL(new Blob([WORKER_SOURCE], { type: "application/javascript" }));
	const worker = new Worker(url);
	let settled = false;
	let rejectDone: (error: Error) => void = () => {};
	const done = new Promise<DeferredIndexBuildResult>((resolve, reject) => {
		rejectDone = reject;
		const finish = () => {
			settled = true;
			worker.terminate();
			URL.revokeObjectURL(url);
		};
		worker.onmessage = (event: MessageEvent<WorkerReply>) => {
			finish();
			if (event.data.ok) resolve(event.data.result);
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
		limits,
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
