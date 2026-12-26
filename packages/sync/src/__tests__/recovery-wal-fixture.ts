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
				db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0");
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
