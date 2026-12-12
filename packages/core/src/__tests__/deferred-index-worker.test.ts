import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTmpDir } from "@bound/shared/test-utils";
import { buildDeferredIndexesOffThread } from "../deferred-index-worker";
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
		const built = await buildDeferredIndexesOffThread(path).done;
		expect(built).toEqual(DEFERRED_INDEXES.map((i) => i.name));
		expect(indexNames(db)).toContain("idx_messages_created_host");
		// Every deferred index is IF NOT EXISTS, so a repeat build is a no-op.
		await buildDeferredIndexesOffThread(path).done;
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
});
