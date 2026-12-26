import { Database } from "bun:sqlite";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyMetricsSchema, applySchema } from "@bound/core";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { timed } from "./stall-trace.js";

export function recoveryWalFixture() {
	const dir = mkdtempSync(join(tmpdir(), "bound-recovery-wal-"));
	const initialized = new Set<string>();
	return {
		open(name: string) {
			const db = timed(`create ${name} database`, () => new Database(join(dir, `${name}.sqlite`)));
			try {
				// Production's setting (createDatabase). Where SQLite defaults to FULL, as Bun's
				// bundled build does, each of a fresh schema's hundreds of commits flushes the
				// disk and can block a slow runner for seconds (#906). No test here depends on
				// surviving power loss; WAL contents, snapshots and locks are the same.
				db.exec(
					"PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA wal_autocheckpoint = 0",
				);
				if (!initialized.has(name)) {
					timed(`apply ${name} schema`, () => {
						applySchema(db);
						applyMetricsSchema(db);
					});
					initialized.add(name);
				}
				return db;
			} catch (error) {
				db.close();
				throw error;
			}
		},
		[Symbol.dispose]() {
			timed("remove fixture directory", () => cleanupTmpDirSync(dir));
		},
	};
}
