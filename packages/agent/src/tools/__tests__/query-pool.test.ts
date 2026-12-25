import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import type { ToolContext } from "../../types.js";
import { createQueryTool } from "../query.js";
import { QueryWorkerPool, queryWorkerCommand } from "../query-pool.js";
import { handleQueryJob, isQueryWorkerProcess, QUERY_WORKER_ENV } from "../query-worker.js";

/** One aggregate step of a few seconds: the worker never returns to JS meanwhile. */
const LONG_SCAN =
	"WITH RECURSIVE c(x) AS (VALUES(1) UNION ALL SELECT x + 1 FROM c WHERE x < 30000000) SELECT count(*) AS n FROM c";

/**
 * Minutes of work inside one aggregate step that also reads `t`, so the
 * statement holds a WAL read snapshot for as long as the step runs.
 */
const SNAPSHOT_SCAN =
	"WITH RECURSIVE c(x) AS (VALUES(1) UNION ALL SELECT x + 1 FROM c WHERE x < 2000000000) SELECT count(*) AS n FROM c, t WHERE t.a = 1";

let dir: string;
let filename: string;
let db: Database;

beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), "query-pool-test-"));
	filename = join(dir, "pool.db");
	db = new Database(filename);
	db.exec("PRAGMA journal_mode = WAL");
	db.exec("CREATE TABLE t (a INTEGER NOT NULL)");
	db.exec("INSERT INTO t (a) VALUES (1), (2), (3)");
	db.exec("CREATE TABLE pad (b INTEGER NOT NULL)");
});

afterAll(() => {
	db.close();
	cleanupTmpDirSync(dir);
});

const source = () => ({ kind: "file" as const, filename });

async function waitFor(check: () => boolean, timeoutMs: number): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (check()) return true;
		await Bun.sleep(50);
	}
	return check();
}

describe("query worker command", () => {
	it("re-runs a compiled binary as a worker through the environment", () => {
		for (const main of ["/$bunfs/root/bound", "B:/~BUN/root/bound.exe"]) {
			const command = queryWorkerCommand(main, "/opt/bound/bound", { PATH: "/usr/bin" });
			expect(command.cmd).toEqual(["/opt/bound/bound"]);
			expect(command.env).toEqual({ PATH: "/usr/bin", [QUERY_WORKER_ENV]: "1" });
		}
	});

	it("runs the worker source file from source", () => {
		const command = queryWorkerCommand("/repo/packages/cli/src/bound.ts", "/usr/bin/bun", {});
		expect(command.cmd[0]).toBe("/usr/bin/bun");
		expect(command.cmd[1]?.replaceAll("\\", "/")).toEndWith("/tools/query-worker.ts");
		expect(command.env[QUERY_WORKER_ENV]).toBe("1");
	});

	it("detects a worker process only from the environment flag", () => {
		expect(isQueryWorkerProcess({ [QUERY_WORKER_ENV]: "1" })).toBe(true);
		expect(isQueryWorkerProcess({ [QUERY_WORKER_ENV]: "0" })).toBe(false);
		expect(isQueryWorkerProcess({})).toBe(false);
	});

	it("answers jobs in-process with typed metadata and read-only enforcement", () => {
		const read = handleQueryJob({ id: 7, source: source(), sql: "SELECT a FROM t ORDER BY a" });
		expect(read.id).toBe(7);
		expect(read.content).toBe("a\n1\n2\n3\n");
		expect(read.metadata?.query_result).toBeDefined();
		expect(handleQueryJob({ id: 8, source: source(), sql: "DELETE FROM t RETURNING a" })).toEqual({
			id: 8,
			content: "Error: statement is not read-only",
		});
		const snapshot = handleQueryJob({
			id: 9,
			source: { kind: "snapshot", bytes: db.serialize() },
			sql: "SELECT count(*) AS n FROM t",
		});
		expect(snapshot.content).toBe("n\n3\n");
		const missing = handleQueryJob({
			id: 10,
			source: { kind: "file", filename: join(dir, "missing", "none.db") },
			sql: "SELECT 1",
		});
		expect(missing.content).toStartWith("Error: Query error:");
	});
});

describe("QueryWorkerPool (#713, #826)", () => {
	it("keeps main-thread timers ticking while a long scan runs", async () => {
		const pool = new QueryWorkerPool({ size: 1, budgetMs: 120_000 });
		try {
			let last = performance.now();
			let maxLag = 0;
			const tick = setInterval(() => {
				const now = performance.now();
				maxLag = Math.max(maxLag, now - last - 20);
				last = now;
			}, 20);
			const started = performance.now();
			const out = await pool.run(source(), LONG_SCAN);
			const elapsed = performance.now() - started;
			clearInterval(tick);

			expect(out.content).toBe("n\n30000000\n");
			// On the main thread this scan would hold every timer for its whole duration.
			expect(elapsed).toBeGreaterThan(500);
			expect(maxLag).toBeLessThan(Math.max(250, elapsed / 4));
		} finally {
			pool.close();
		}
	}, 120_000);

	it("serves other statements on another worker during a long scan", async () => {
		const pool = new QueryWorkerPool({ size: 2, budgetMs: 120_000 });
		try {
			const long = pool.run(source(), LONG_SCAN);
			const started = performance.now();
			const quick = await pool.run(source(), "SELECT count(*) AS n FROM t");
			const quickMs = performance.now() - started;
			expect(quick.content).toBe("n\n3\n");
			expect(pool.stats().busy).toBe(1);
			expect((await long).content).toBe("n\n30000000\n");
			expect(quickMs).toBeLessThan(5_000);
		} finally {
			pool.close();
		}
	}, 120_000);

	it("cancels a statement over budget, names the budget, and replaces the worker", async () => {
		const reasons: string[] = [];
		const pool = new QueryWorkerPool({
			size: 1,
			budgetMs: 300,
			maxDraining: 2,
			onReplace: (reason) => reasons.push(reason),
		});
		try {
			const over = await pool.run(source(), LONG_SCAN);
			expect(over.content).toStartWith(
				"Error: query cancelled after exceeding the 300ms wall-clock budget",
			);
			expect(over.content).toContain("LIMIT");
			expect(reasons).toEqual(["budget"]);
			expect(pool.stats().replaced).toBe(1);

			const next = await pool.run(source(), "SELECT a FROM t ORDER BY a");
			expect(next.content).toBe("a\n1\n2\n3\n");
		} finally {
			pool.close();
		}
	}, 60_000);

	it("releases a cancelled statement's CPU and WAL snapshot inside one native step (#826)", async () => {
		const pool = new QueryWorkerPool({ size: 1, budgetMs: 1_000 });
		const checkpointBusy = () => {
			db.exec("INSERT INTO pad (b) VALUES (1)");
			const row = db.query("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy: number };
			return row.busy !== 0;
		};
		try {
			const scan = pool.run(source(), SNAPSHOT_SCAN);
			// The scan's read snapshot keeps the writer from truncating the WAL.
			expect(await waitFor(checkpointBusy, 900)).toBe(true);

			expect((await scan).content).toStartWith(
				"Error: query cancelled after exceeding the 1s wall-clock budget",
			);
			const cancelled = performance.now();
			expect(await waitFor(() => pool.stats().draining === 0 && !checkpointBusy(), 3_000)).toBe(
				true,
			);
			expect(performance.now() - cancelled).toBeLessThan(3_000);

			expect((await pool.run(source(), "SELECT count(*) AS n FROM t")).content).toBe("n\n3\n");
		} finally {
			pool.close();
		}
	}, 30_000);

	it("refuses new statements while cancelled workers are still unwinding", async () => {
		const pool = new QueryWorkerPool({ size: 1, budgetMs: 300, maxDraining: 1 });
		try {
			// The continuation runs before the killed process's exit is observed.
			const [over, refused] = await pool
				.run(source(), LONG_SCAN)
				.then(async (first) => [first, await pool.run(source(), "SELECT 1 AS one")] as const);
			expect(over.content).toContain("wall-clock budget");
			expect(refused.content).toStartWith("Error: 1 cancelled over-budget queries are still");
			expect(refused.content).toContain("300ms");

			expect(await waitFor(() => pool.stats().draining === 0, 3_000)).toBe(true);
			expect((await pool.run(source(), "SELECT 1 AS one")).content).toBe("one\n1\n");
		} finally {
			pool.close();
		}
	}, 30_000);

	it("resolves pending statements with an error on close", async () => {
		const pool = new QueryWorkerPool({ size: 1, budgetMs: 120_000 });
		const running = pool.run(source(), LONG_SCAN);
		const queued = pool.run(source(), "SELECT 1 AS one");
		pool.close();
		expect((await running).content).toBe("Error: query worker pool is shut down");
		expect((await queued).content).toBe("Error: query worker pool is shut down");
		expect((await pool.run(source(), "SELECT 1")).content).toBe(
			"Error: query worker pool is shut down",
		);
	});

	it("runs the query tool through the pool, with the budget in its description", async () => {
		const pool = new QueryWorkerPool({ size: 1, budgetMs: 30_000 });
		try {
			const tool = createQueryTool({ db } as unknown as ToolContext, {
				pool,
				authorization: "operator",
			});
			expect(tool.toolDefinition.function.description).toContain("30s wall-clock budget");
			const out = await tool.execute?.({ sql: "SELECT a FROM t ORDER BY a LIMIT 2" });
			expect(out).toMatchObject({ content: "a\n1\n2\n" });
			expect(await tool.execute?.({ sql: "DELETE FROM t RETURNING a" })).toBe(
				"Error: statement is not read-only",
			);
			expect(db.query("SELECT count(*) AS n FROM t").get()).toEqual({ n: 3 });
		} finally {
			pool.close();
		}
	});
});
