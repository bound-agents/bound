import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { applySchema } from "@bound/core";
import { TypedEventEmitter } from "@bound/shared";
import { createClusterinfoTool } from "../clusterinfo.js";

const SINCE = "2026-01-01T00:00:00.000Z";

test("clusterinfo shows host-local outbound gaps even without registered hosts or a cursor", async () => {
	using db = new Database(":memory:");
	applySchema(db);
	const tool = createClusterinfoTool({
		db,
		siteId: "hub",
		eventBus: new TypedEventEmitter(),
		logger: { debug() {}, info() {}, warn() {}, error() {} },
	});
	expect(await tool.execute({})).toBe("No hosts registered.");
	const hlc = `${SINCE}_0000_hub`;
	db.run("INSERT INTO sync_recovery_obligations VALUES ('spoke-site', ?, ?)", [hlc, hlc]);
	const result = await tool.execute({});
	expect(result).toContain("Pending sync recovery (local to this host):");
	expect(result).toContain(`spoke-site: outbound replay paused (first missed write: ${SINCE})`);
});
