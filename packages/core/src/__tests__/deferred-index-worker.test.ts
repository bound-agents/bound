import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTmpDir } from "@bound/shared/test-utils";
import {
	BUILD_INDEXES_SOURCE,
	buildDeferredIndexesOffThread,
	type DeferredIndexBuildResult,
	indexReadSql,
	usableMemoryBytes,
} from "../deferred-index-worker";
import { applyMetricsSchema } from "../metrics-schema";
import { buildDeferredIndexesOffline } from "../offline-index-build";
import { applySchema, DEFERRED_INDEXES, listMissingDeferredIndexes } from "../schema";

function indexNames(db: Database): string[] {
	return db
		.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'index'")
		.all()
		.map((row) => row.name);
}

interface Limits {
	maxLockMs?: number;
	maxDatabaseBytes?: number;
	databaseBytes?: number;
}

type BuildIndexes = (
	db: Pick<Database, "run" | "prepare">,
	indexes: { name: string; sql: string; readSql: string | null }[],
	pauseMs: number,
	now: () => number,
	sleep: (ms: number) => Promise<void>,
	limits?: Limits,
) => Promise<DeferredIndexBuildResult>;

/** The worker's own build loop, run here so a test can supply the clock and sleep. */
const buildIndexes = new Function(`return (${BUILD_INDEXES_SOURCE})`)() as BuildIndexes;

/** A database stub whose reads advance the clock by `passes`, one per read. */
function timedDb(passes: number[], log: string[], clock: { now: number }, fail?: Error) {
	return {
		prepare: () => ({
			get: () => {
				if (fail) throw fail;
				clock.now += passes[log.filter((entry) => entry === "read").length] ?? 0;
				log.push("read");
			},
		}),
		run: () => log.push("build"),
	} as unknown as Database;
}

describe("buildDeferredIndexesOffThread (#620)", () => {
	const dirs: string[] = [];
	afterEach(async () => {
		for (const dir of dirs.splice(0)) await cleanupTmpDir(dir);
	});

	function fileDb(): { db: Database; path: string } {
		const dir = mkdtempSync(join(tmpdir(), "bound-deferred-index-"));
		dirs.push(dir);
		const path = join(dir, "bound.db");
		const db = new Database(path);
		db.run("PRAGMA journal_mode = WAL");
		return { db, path };
	}
	it("builds the missing deferred indexes on its own connection", async () => {
		const { db, path } = fileDb();
		applySchema(db);
		for (const index of DEFERRED_INDEXES) db.run(`DROP INDEX ${index.name}`);
		const result = await buildDeferredIndexesOffThread(path, { pauseMs: 0 }).done;
		expect(result).toMatchObject({ built: DEFERRED_INDEXES.map((i) => i.name), skipped: [] });
		expect(indexNames(db)).toContain("idx_messages_created_host");
		// Every deferred index is IF NOT EXISTS, so a repeat build is a no-op.
		await buildDeferredIndexesOffThread(path, { pauseMs: 0 }).done;
		expect(indexNames(db).filter((name) => name === "idx_messages_created_host")).toHaveLength(1);
		db.close();
	});

	it("keeps the main event loop answering HTTP while the build runs", async () => {
		const { db, path } = fileDb();
		db.run("CREATE TABLE big (id INTEGER PRIMARY KEY, a TEXT, b TEXT)");
		db.run(
			`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 400000)
			 INSERT INTO big (id, a, b) SELECT i, hex(randomblob(24)), hex(randomblob(24)) FROM n`,
		);
		const server = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch: () => new Response(String(db.query("SELECT COUNT(*) AS n FROM big").get())),
		});
		try {
			const events: string[] = [];
			const build = buildDeferredIndexesOffThread(path, {
				indexes: [
					{ name: "idx_big_a", sql: "CREATE INDEX idx_big_a ON big(a, b)" },
					{ name: "idx_big_b", sql: "CREATE INDEX idx_big_b ON big(b, a)" },
					{ name: "idx_big_ab", sql: "CREATE INDEX idx_big_ab ON big(b)" },
				],
				// A slow CI runner must not turn this into a skip.
				maxLockMs: Number.POSITIVE_INFINITY,
			});
			const done = build.done.then((result) => {
				events.push("built");
				return result;
			});
			const res = await fetch(`http://127.0.0.1:${server.port}/`);
			expect(res.status).toBe(200);
			events.push("http");
			expect((await done).built).toEqual(["idx_big_a", "idx_big_b", "idx_big_ab"]);
			// The request was served while the worker was still building.
			expect(events).toEqual(["http", "built"]);
		} finally {
			server.stop(true);
			db.close();
		}
	});

	it("rejects an in-memory database and reports a failed build", async () => {
		expect(() => buildDeferredIndexesOffThread(":memory:")).toThrow();
		const { db, path } = fileDb();
		db.run("CREATE TABLE dup (a TEXT)");
		db.run("INSERT INTO dup VALUES ('x'), ('x')");
		const build = buildDeferredIndexesOffThread(path, {
			indexes: [{ name: "idx_dup", sql: "CREATE UNIQUE INDEX idx_dup ON dup(a)" }],
		});
		await expect(build.done).rejects.toThrow(/UNIQUE/);
		db.close();
	});

	it("cancel stops an unfinished build", async () => {
		const { db, path } = fileDb();
		applySchema(db);
		const build = buildDeferredIndexesOffThread(path);
		build.cancel();
		await expect(build.done).rejects.toThrow(/cancelled/);
		build.cancel();
		db.close();
	});

	it("leaves the write lock free between two builds (#991)", async () => {
		const { db, path } = fileDb();
		db.run("PRAGMA busy_timeout = 0");
		db.run("CREATE TABLE big (id INTEGER PRIMARY KEY, a TEXT)");
		db.run("CREATE TABLE probe (indexes INTEGER)");
		const builder = new Database(path);
		const pauses: number[] = [];
		await buildIndexes(
			builder,
			[1, 2, 3].map((n) => {
				const sql = `CREATE INDEX idx_big_${n} ON big(a, id)`;
				return { name: `idx_big_${n}`, sql, readSql: indexReadSql(sql) };
			}),
			250,
			() => 0,
			async (ms) => {
				pauses.push(ms);
				// Throws SQLITE_BUSY at once if the builder still holds the lock.
				db.run(
					"INSERT INTO probe SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_big_%'",
				);
			},
		);
		expect(pauses).toEqual([250, 250]);
		expect(db.query("SELECT indexes FROM probe ORDER BY rowid").values()).toEqual([[1], [2]]);
		builder.close();
		db.close();
	});

	it("pauses in the worker by default (#991)", async () => {
		const { db, path } = fileDb();
		db.run("CREATE TABLE big (id INTEGER PRIMARY KEY, a TEXT)");
		const startedAt = performance.now();
		await buildDeferredIndexesOffThread(path, {
			indexes: [1, 2, 3].map((n) => ({
				name: `idx_big_${n}`,
				sql: `CREATE INDEX idx_big_${n} ON big(a, id)`,
			})),
		}).done;
		// Two 250 ms pauses. Only a lower bound: a stalled runner can just make it longer.
		expect(performance.now() - startedAt).toBeGreaterThan(480);
		db.close();
	});

	// The last pass predicts the lock at twice its time; the default limit is 2 s.
	it.each([
		{ why: "a fast first pass predicts a short lock", passes: [999], reads: 1, builds: true },
		{ why: "a fast pass at the limit", passes: [1000, 1000], reads: 2, builds: false },
		{
			why: "a slow pass is checked, and the pages stayed",
			passes: [5000, 200],
			reads: 2,
			builds: true,
		},
		{
			why: "no faster: the table does not fit in the cache",
			passes: [5000, 5000],
			reads: 2,
			builds: false,
		},
		{ why: "slower", passes: [5000, 6000], reads: 2, builds: false },
		{ why: "faster, but not clearly", passes: [5000, 3751], reads: 2, builds: false },
		{ why: "clearly faster, but still slow", passes: [5000, 3750, 2000], reads: 3, builds: false },
		{ why: "never more than three", passes: [9000, 6000, 3000], reads: 3, builds: false },
	])(
		"reads ahead $reads time(s) and builds=$builds: $why (#991)",
		async ({ passes, reads, builds }) => {
			const clock = { now: 0 };
			const log: string[] = [];
			const result = await buildIndexes(
				timedDb(passes, log, clock),
				[{ name: "i", sql: "build", readSql: "read" }],
				0,
				() => clock.now,
				async () => {},
			);
			expect(log).toEqual([...Array(reads).fill("read"), ...(builds ? ["build"] : [])]);
			expect(result.built).toEqual(builds ? ["i"] : []);
			expect(result.skipped.map((s) => s.name)).toEqual(builds ? [] : ["i"]);
			if (!builds) expect(result.skipped[0]?.reason).toMatch(/write lock/);
		},
	);

	it("honours a lower lock limit (#991)", async () => {
		const clock = { now: 0 };
		const log: string[] = [];
		const result = await buildIndexes(
			timedDb([300], log, clock),
			[{ name: "i", sql: "build", readSql: "read" }],
			0,
			() => clock.now,
			async () => {},
			{ maxLockMs: 500 },
		);
		expect(log).toEqual(["read"]);
		expect(result.skipped).toEqual([
			{ name: "i", reason: expect.stringMatching(/600 ms/), readMs: 300 },
		]);
	});

	it("skips without reading a database too large for the OS cache (#991)", async () => {
		const clock = { now: 0 };
		const log: string[] = [];
		const result = await buildIndexes(
			timedDb([1], log, clock),
			[{ name: "i", sql: "build", readSql: "read" }],
			0,
			() => clock.now,
			async () => {},
			{ databaseBytes: 2000, maxDatabaseBytes: 1000 },
		);
		expect(log).toEqual([]);
		expect(result).toMatchObject({
			built: [],
			skipped: [{ name: "i", reason: expect.stringMatching(/cache/), readMs: null }],
		});
	});

	it("skips an index it cannot time, or whose read fails (#991)", async () => {
		const clock = { now: 0 };
		const log: string[] = [];
		const untimed = await buildIndexes(
			timedDb([1], log, clock),
			[{ name: "expr", sql: "build", readSql: null }],
			0,
			() => clock.now,
			async () => {},
		);
		const failed = await buildIndexes(
			timedDb([1], log, clock, new Error("disk I/O error")),
			[{ name: "io", sql: "build", readSql: "read" }],
			0,
			() => clock.now,
			async () => {},
		);
		expect(log).toEqual([]);
		expect(untimed.skipped[0]?.reason).toMatch(/no timed read/);
		expect(failed.skipped[0]?.reason).toMatch(/disk I\/O error/);
	});

	it("skips in the worker, and the offline command then builds what it skipped (#991)", async () => {
		const { db, path } = fileDb();
		applySchema(db);
		applyMetricsSchema(db);
		const [index] = DEFERRED_INDEXES;
		db.run(`DROP INDEX ${index.name}`);
		const result = await buildDeferredIndexesOffThread(path, {
			indexes: [index],
			maxDatabaseBytes: 1,
		}).done;
		expect(result.built).toEqual([]);
		expect(result.skipped.map((s) => s.name)).toEqual([index.name]);
		expect(listMissingDeferredIndexes(db)).toEqual([index.name]);
		db.close();

		const built: string[] = [];
		const missing = buildDeferredIndexesOffline(path, {
			onStart: () => {},
			onBuilding: () => {},
			onBuilt: (name) => built.push(name),
			onFailed: (name, _ms, error) => {
				throw new Error(`${name}: ${String(error)}`);
			},
		});
		expect(built).toEqual([index.name]);
		expect(missing).toEqual([]);
	});

	it.each([
		{ why: "no container limit", constrained: undefined, expected: 16_000 },
		{ why: "zero means no limit", constrained: 0, expected: 16_000 },
		{ why: "a container limit below physical memory", constrained: 4_000, expected: 4_000 },
		{ why: "an unlimited cgroup reported as a huge value", constrained: 2 ** 63, expected: 16_000 },
		{ why: "a non-finite value", constrained: Number.NaN, expected: 16_000 },
	])(
		"uses the smaller of physical and container memory: $why (#991)",
		({ constrained, expected }) => {
			expect(usableMemoryBytes(16_000, constrained)).toBe(expected);
		},
	);

	it("reads the table itself, with the index's own filter, before each build (#991)", () => {
		const db = new Database(":memory:");
		applySchema(db);
		for (const { name, table, sql } of DEFERRED_INDEXES) {
			const read = indexReadSql(sql);
			if (!read) throw new Error(`no read for ${name}`);
			const plan = db.query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${read}`).all();
			expect(plan.map((step) => step.detail)).toEqual([`SCAN ${table}`]);
			expect(read.split(" WHERE ")[1]).toBe(sql.split(" WHERE ")[1]);
		}
		expect(indexReadSql("CREATE INDEX i ON t(a || b)")).toBeNull();
		db.close();
	});
});
