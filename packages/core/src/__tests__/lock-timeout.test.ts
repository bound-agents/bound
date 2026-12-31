import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CredentialRow } from "@bound/shared";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { insertRow, softDelete, updateRow, updateRowIf } from "../change-log";
import { applyCredentialRowGenerationMonotonic } from "../credentials/store";
import { createDatabase } from "../database";
import { findMemoryValueByKey } from "../repositories/semantic-memory";
import { applySchema } from "../schema";

describe("R-W3: Database lock timeout returns error (no deadlock)", () => {
	let dbPath: string;
	let db1: Database;
	let db2: Database;

	beforeEach(() => {
		dbPath = join(tmpdir(), `bound-test-${randomBytes(4).toString("hex")}.db`);
		db1 = createDatabase(dbPath);
		applySchema(db1);

		// Set up site_id in host_meta for insertRow operations
		db1.run("INSERT INTO host_meta (key, value) VALUES (?, ?)", ["site_id", "test-site-123"]);
	});

	afterEach(() => {
		try {
			db1.close();
		} catch {
			// ignore
		}
		try {
			db2?.close();
		} catch {
			// ignore
		}
		cleanupTmpDirSync(dbPath);
	});

	it("concurrent writes handle lock gracefully within busy_timeout", () => {
		// Open the same database a second time with a shorter busy_timeout for testing
		db2 = new (require("bun:sqlite").Database)(dbPath);
		db2.run("PRAGMA busy_timeout = 100"); // 100ms timeout for faster test

		// Start a transaction on connection 1
		db1.exec("BEGIN IMMEDIATE");

		// Insert some data in the transaction
		db1.run("INSERT INTO host_meta (key, value) VALUES (?, ?)", ["test_key_1", "test_value_1"]);

		const startTime = Date.now();

		// Try to write on connection 2 - should get a lock error after busy_timeout
		let caughtError: Error | null = null;
		try {
			// Use BEGIN IMMEDIATE which will wait for busy_timeout then fail
			db2.exec("BEGIN IMMEDIATE");
			db2.run("INSERT INTO host_meta (key, value) VALUES (?, ?)", ["test_key_2", "test_value_2"]);
			db2.exec("COMMIT");
		} catch (error) {
			caughtError = error as Error;
		}

		const elapsed = Date.now() - startTime;

		// Verify we got a "database is locked" error
		expect(caughtError).not.toBeNull();
		expect(caughtError?.message.toLowerCase()).toContain("lock");

		// Verify it happened within a reasonable time (should be ~100ms + some overhead)
		expect(elapsed).toBeGreaterThanOrEqual(50); // At least tried to wait
		expect(elapsed).toBeLessThan(1000); // But didn't hang forever

		// Clean up - commit the first transaction
		db1.exec("COMMIT");
	});

	it("busy_timeout is set to 5000ms", () => {
		// PRAGMA busy_timeout returns a single column that might have different naming
		const result = db1.query("PRAGMA busy_timeout").get();

		// The result should be a number or an object with a numeric property
		let timeoutValue: number;
		if (typeof result === "number") {
			timeoutValue = result;
		} else if (result && typeof result === "object") {
			// Try common column name variations
			const obj = result as Record<string, unknown>;
			timeoutValue = (obj.busy_timeout || obj.timeout || Object.values(obj)[0]) as number;
		} else {
			throw new Error("Unexpected busy_timeout result format");
		}

		expect(timeoutValue).toBe(5000);
	});

	describe("a synced write waits for the lock after another connection changed the schema", () => {
		const SITE = "test-site-123";
		const entry = (id: string) => {
			const now = new Date().toISOString();
			return {
				id,
				key: id,
				value: "v",
				tier: "default",
				source: "test",
				created_at: now,
				modified_at: now,
				last_accessed_at: now,
				deleted: 0,
			} as never;
		};
		const writes: Array<[string, (db: Database) => unknown]> = [
			["insertRow", (db) => insertRow(db, "semantic_memory", entry("new"), SITE)],
			["updateRow", (db) => updateRow(db, "semantic_memory", "old", { value: "w" }, SITE)],
			[
				"updateRowIf",
				(db) => updateRowIf(db, "semantic_memory", "old", { value: "v" }, { value: "w" }, SITE),
			],
			["softDelete", (db) => softDelete(db, "semantic_memory", "old", SITE)],
		];
		for (const [name, write] of writes) {
			it(name, () => {
				insertRow(db1, "semantic_memory", entry("old"), SITE);
				db1.run("PRAGMA busy_timeout = 100");
				db2 = createDatabase(dbPath);
				db2.run("CREATE INDEX lock_test_index ON semantic_memory (source, key)");
				findMemoryValueByKey(db1, "missing");
				db2.run("BEGIN IMMEDIATE");
				const startedAt = performance.now();
				expect(() => write(db1)).toThrow("database is locked");
				expect(performance.now() - startedAt).toBeGreaterThanOrEqual(50);
				db2.run("ROLLBACK");
				write(db1);
				expect(db1.inTransaction).toBe(false);
			});
		}
	});

	it("applyCredentialRowGenerationMonotonic waits for the lock after another connection changed the schema", () => {
		const row = (generation: number) =>
			({
				id: "mcp:x:oauth",
				kind: "oauth_bundle",
				scope_type: "mcp",
				scope_id: "x",
				ciphertext: "c",
				nonce: "n",
				key_id: "k",
				generation,
				updated_by: "owner",
				refresh_owner: "owner",
				expires_at: null,
				status: "active",
				last_refreshed_at: null,
				last_error: null,
				created_at: "2026-12-01T00:00:00.000Z",
				modified_at: "2026-12-01T00:00:00.000Z",
				deleted: 0,
			}) as CredentialRow;
		applyCredentialRowGenerationMonotonic(db1, row(1));
		db1.run("PRAGMA busy_timeout = 100");
		db2 = createDatabase(dbPath);
		db2.run("CREATE INDEX lock_test_index ON credentials (kind, status)");
		findMemoryValueByKey(db1, "missing");
		db2.run("BEGIN IMMEDIATE");
		const startedAt = performance.now();
		expect(() => applyCredentialRowGenerationMonotonic(db1, row(2))).toThrow("database is locked");
		expect(performance.now() - startedAt).toBeGreaterThanOrEqual(50);
		db2.run("ROLLBACK");
		expect(applyCredentialRowGenerationMonotonic(db1, row(2)).applied).toBe(true);
		expect(db1.inTransaction).toBe(false);
	});
});
