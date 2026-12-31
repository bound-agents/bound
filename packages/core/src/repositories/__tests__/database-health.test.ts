import type Database from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createCoreTestDb } from "../../__tests__/test-database";
import { readDatabaseHealth, readDatabasePageUsage } from "../database-health";

describe("readDatabaseHealth", () => {
	let db: Database;

	beforeEach(() => {
		db = createCoreTestDb();
	});

	afterEach(() => {
		db.close();
	});

	it("returns quick_check verdict and journal_mode", () => {
		const health = readDatabaseHealth(db);
		expect(health.quickCheck).toBe("ok");
		expect(health.journalMode.length).toBeGreaterThan(0);
	});
});

describe("readDatabasePageUsage", () => {
	it("counts WAL-only pages and freelist pages", async () => {
		const { Database: Db } = await import("bun:sqlite");
		const { mkdtempSync } = await import("node:fs");
		const { tmpdir } = await import("node:os");
		const { join } = await import("node:path");
		const { cleanupTmpDirSync } = await import("@bound/shared/test-utils");
		const dir = mkdtempSync(join(tmpdir(), "bound-page-usage-"));
		const db = new Db(join(dir, "x.db"));
		try {
			db.run("PRAGMA journal_mode = WAL");
			db.run("PRAGMA wal_autocheckpoint = 0");
			db.run("CREATE TABLE t (v BLOB)");
			for (let i = 0; i < 20; i += 1) db.run("INSERT INTO t VALUES (zeroblob(4000))");
			const before = readDatabasePageUsage(db);
			expect(before.pageCount).toBeGreaterThan(20);
			expect(before.pageSize).toBeGreaterThan(0);
			db.run("DELETE FROM t");
			expect(readDatabasePageUsage(db).freePages).toBeGreaterThan(0);
		} finally {
			db.close();
			cleanupTmpDirSync(dir);
		}
	});
});
