import type Database from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createCoreTestDb } from "../../__tests__/test-database";
import { readDatabaseHealth } from "../database-health";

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
