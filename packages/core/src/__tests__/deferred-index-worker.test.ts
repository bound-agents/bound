import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTmpDir } from "@bound/shared/test-utils";
import { buildDeferredIndexesOffThread, indexReadSql } from "../deferred-index-worker";
import { applySchema, DEFERRED_INDEXES } from "../schema";

function indexNames(db: Database): string[] {
	return db
		.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'index'")
		.all()
		.map((row) => row.name);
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
		const built = await buildDeferredIndexesOffThread(path, { pauseMs: 0 }).done;
		expect(built).toEqual(DEFERRED_INDEXES.map((i) => i.name));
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
					{ name: "idx_big_ab", sql: "CREATE INDEX idx_big_ab ON big(a || b)" },
				],
			});
			const done = build.done.then((built) => {
				events.push("built");
				return built;
			});
			const res = await fetch(`http://127.0.0.1:${server.port}/`);
			expect(res.status).toBe(200);
			events.push("http");
			expect(await done).toEqual(["idx_big_a", "idx_big_b", "idx_big_ab"]);
			// The request was served while the worker was still building.
			expect(events).toEqual(["http", "built"]);
		} finally {
			server.stop(true);
			db.close();
		}
	});

	it("rejects an in-memory database and reports worker failures", async () => {
		expect(() => buildDeferredIndexesOffThread(":memory:")).toThrow();
		const { db, path } = fileDb();
		const build = buildDeferredIndexesOffThread(path, {
			indexes: [{ name: "idx_missing", sql: "CREATE INDEX idx_missing ON nope(x)" }],
		});
		await expect(build.done).rejects.toThrow(/no such table/);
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
		// Left empty: the checkpoint after a large build would free the lock too.
		db.run("CREATE TABLE big (id INTEGER PRIMARY KEY, a TEXT)");
		db.run("CREATE TABLE probe (indexes INTEGER)");
		let building = true;
		const build = buildDeferredIndexesOffThread(path, {
			indexes: [1, 2, 3].map((n) => ({
				name: `idx_big_${n}`,
				sql: `CREATE INDEX idx_big_${n} ON big(a, id)`,
			})),
		});
		const done = build.done.finally(() => {
			building = false;
		});
		while (building) {
			try {
				db.run(
					"INSERT INTO probe SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_big_%'",
				);
			} catch {
				// A build holds the lock.
			}
			await Bun.sleep(1);
		}
		await done;
		const writes = (indexes: number) =>
			db
				.query<{ n: number }, [number]>("SELECT COUNT(*) AS n FROM probe WHERE indexes = ?")
				.get(indexes)?.n;
		expect(writes(1)).toBeGreaterThan(5);
		expect(writes(2)).toBeGreaterThan(5);
		db.close();
	});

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
