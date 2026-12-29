import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AppContext, applySchema, createDatabase } from "@bound/core";
import { TypedEventEmitter } from "@bound/shared";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { initSync } from "../sync.js";

function freelist(db: ReturnType<typeof createDatabase>): number {
	return (db.query("PRAGMA freelist_count").get() as { freelist_count: number }).freelist_count;
}

test("initSync returns with the freelist untouched and leaves reclamation to later passes (#1039)", async () => {
	const path = join(tmpdir(), `sync-freelist-${randomUUID()}.db`);
	const db = createDatabase(path);
	try {
		applySchema(db);
		db.run("CREATE TABLE filler (id INTEGER PRIMARY KEY, payload BLOB)");
		db.run(
			"INSERT INTO filler (payload) SELECT randomblob(3000) FROM (WITH RECURSIVE seq(n) AS (VALUES (1) UNION ALL SELECT n + 1 FROM seq WHERE n < 1500) SELECT n FROM seq)",
		);
		db.run("DELETE FROM filler");
		const before = freelist(db);
		expect(before).toBeGreaterThanOrEqual(1000);

		const infos: string[] = [];
		const result = await initSync(
			{
				db,
				siteId: "local",
				eventBus: new TypedEventEmitter(),
				logger: {
					info(message: string) {
						infos.push(message);
					},
					debug() {},
					warn() {},
					error() {},
				},
				optionalConfig: {},
			} as unknown as AppContext,
			{ siteId: "local", privateKey: {} as CryptoKey },
			undefined,
		);
		try {
			expect(freelist(db)).toBe(before);
			expect(infos.some((m) => m.includes("[vacuum]"))).toBe(false);
			expect(result.pruningHandle).not.toBeNull();
		} finally {
			result.pruningHandle?.stop();
		}
	} finally {
		db.close();
		cleanupTmpDirSync(path);
	}
});
