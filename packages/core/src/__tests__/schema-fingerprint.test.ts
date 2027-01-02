import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { createDatabase } from "../database";
import { applyMetricsSchema } from "../metrics-schema";
import {
	ensureHostMetaSiteId,
	getSchemaMigrationFingerprint,
	recordSchemaMigrationFingerprint,
} from "../repositories/host-meta";
import { applySchema } from "../schema";
import { SCHEMA_MIGRATION_FINGERPRINT, SCHEMA_MIGRATION_SOURCES } from "../schema-fingerprint";
import { findPendingSchemaMigration } from "../schema-readiness";

function computeFingerprint(): string {
	const hash = createHash("sha256");
	for (const name of SCHEMA_MIGRATION_SOURCES) {
		const contents = readFileSync(join(import.meta.dir, "..", name), "utf-8").replace(
			/\r\n/g,
			"\n",
		);
		hash.update(`${name}\0${contents}\0`);
	}
	return hash.digest("hex");
}

/** A file-backed database migrated the way createAppContext migrates one. */
function migratedDb(dir: string): Database {
	const db = createDatabase(join(dir, "bound.db"));
	applySchema(db);
	applyMetricsSchema(db);
	ensureHostMetaSiteId(db, () => "site-a");
	recordSchemaMigrationFingerprint(db, SCHEMA_MIGRATION_FINGERPRINT);
	return db;
}

describe("SCHEMA_MIGRATION_FINGERPRINT (#1116)", () => {
	it("matches the schema and migration sources", () => {
		const actual = computeFingerprint();
		if (actual !== SCHEMA_MIGRATION_FINGERPRINT) {
			throw new Error(
				`A schema or migration source changed (${SCHEMA_MIGRATION_SOURCES.join(", ")}). ` +
					`Set SCHEMA_MIGRATION_FINGERPRINT in packages/core/src/schema-fingerprint.ts to "${actual}" ` +
					"so upgrades copy the database before this binary migrates it.",
			);
		}
		expect(actual).toBe(SCHEMA_MIGRATION_FINGERPRINT);
	});
});

describe("findPendingSchemaMigration (#1116)", () => {
	it("passes a freshly migrated database and fails each prerequisite", () => {
		const dir = mkdtempSync(join(tmpdir(), "bound-schema-readiness-"));
		try {
			const db = migratedDb(dir);
			expect(getSchemaMigrationFingerprint(db)).toBe(SCHEMA_MIGRATION_FINGERPRINT);
			expect(findPendingSchemaMigration(db, SCHEMA_MIGRATION_FINGERPRINT)).toBeNull();
			expect(findPendingSchemaMigration(db, "other")).toContain("differs");

			db.run("CREATE TABLE relay_outbox (id TEXT)");
			expect(findPendingSchemaMigration(db, SCHEMA_MIGRATION_FINGERPRINT)).toContain(
				"relay_outbox",
			);
			db.run("DROP TABLE relay_outbox");

			db.run("UPDATE row_state_hash_schemas SET columns = 'x' WHERE table_name = 'messages'");
			expect(findPendingSchemaMigration(db, SCHEMA_MIGRATION_FINGERPRINT)).toContain("messages");
			applySchema(db);
			expect(findPendingSchemaMigration(db, SCHEMA_MIGRATION_FINGERPRINT)).toBeNull();

			db.run("DELETE FROM host_meta WHERE key = 'schema_migration_fingerprint'");
			expect(findPendingSchemaMigration(db, SCHEMA_MIGRATION_FINGERPRINT)).toContain(
				"no schema migration fingerprint",
			);
			db.run("DELETE FROM host_meta WHERE key = 'site_id'");
			expect(findPendingSchemaMigration(db, SCHEMA_MIGRATION_FINGERPRINT)).toContain("site_id");
			db.close();

			const plain = new Database(join(dir, "plain.db"));
			expect(findPendingSchemaMigration(plain, SCHEMA_MIGRATION_FINGERPRINT)).toContain(
				"auto_vacuum",
			);
			plain.close();
		} finally {
			cleanupTmpDirSync(dir);
		}
	});

	it("fails when a digest-bucket index or invalidation trigger applySchema derives is absent", () => {
		const dir = mkdtempSync(join(tmpdir(), "bound-schema-readiness-"));
		try {
			const db = migratedDb(dir);
			expect(findPendingSchemaMigration(db, SCHEMA_MIGRATION_FINGERPRINT)).toBeNull();
			const narrowIndex = (table: string, lastColumn: string) => {
				const name = `idx_${table}_digest_bucket`;
				const row = db
					.query<{ sql: string }, [string]>("SELECT sql FROM sqlite_master WHERE name = ?")
					.get(name);
				db.run(`DROP INDEX ${name}`);
				db.run((row?.sql ?? "").replace(`, ${lastColumn})`, ")"));
			};
			const cases: Array<[string, () => void, string]> = [
				[
					"dropped index",
					() => db.run("DROP INDEX idx_tasks_digest_bucket"),
					"idx_tasks_digest_bucket",
				],
				["narrowed index", () => narrowIndex("tasks", "modified_at"), "covers"],
				[
					"narrowed credentials index",
					() => narrowIndex("credentials", "updated_by"),
					"idx_credentials_digest_bucket",
				],
				[
					"tbd trigger",
					() => db.run("DROP TRIGGER tbd_inv_threads_update"),
					"tbd_inv_threads_update",
				],
				[
					"rsh trigger",
					() => db.run("DROP TRIGGER rsh_inv_messages_insert"),
					"rsh_inv_messages_insert",
				],
				["rhe trigger", () => db.run("DROP TRIGGER rhe_inv_hosts_delete"), "rhe_inv_hosts_delete"],
			];
			for (const [, mutate, reason] of cases) {
				mutate();
				expect(findPendingSchemaMigration(db, SCHEMA_MIGRATION_FINGERPRINT)).toContain(reason);
				applySchema(db);
				expect(findPendingSchemaMigration(db, SCHEMA_MIGRATION_FINGERPRINT)).toBeNull();
			}
			db.close();
		} finally {
			cleanupTmpDirSync(dir);
		}
	});
});
