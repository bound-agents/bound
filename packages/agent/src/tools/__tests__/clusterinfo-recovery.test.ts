import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { applySchema, recordSyncRecoveryConflict } from "@bound/core";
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
	db.run(
		"INSERT INTO sync_recovery_verification_failures VALUES ('unregistered', 'deadline-exceeded')",
	);
	expect(await tool.execute({})).toContain(
		"unregistered: recovery verification blocked: deadline-exceeded",
	);
	const hlc = `${SINCE}_0000_hub`;
	db.run("INSERT INTO sync_recovery_obligations VALUES ('spoke-site', ?, ?)", [hlc, hlc]);
	const result = await tool.execute({});
	expect(result).toContain("Pending sync recovery (local to this host):");
	expect(result).toContain(`spoke-site: outbound replay paused (first missed write: ${SINCE})`);
});

test("clusterinfo does not call a source size diagnosis without a gap a blocked merge", async () => {
	using db = new Database(":memory:");
	applySchema(db);
	recordSyncRecoveryConflict(db, "spoke", "users", null, "source-row-too-large");
	const tool = createClusterinfoTool({
		db,
		siteId: "hub",
		eventBus: new TypedEventEmitter(),
		logger: { debug() {}, info() {}, warn() {}, error() {} },
	});
	const output = await tool.execute({});
	expect(output).toContain("spoke: recovery source row too large");
	expect(output).not.toContain("merge blocked");
});

test("clusterinfo lists conflict diagnostics even on a spoke without a local obligation", async () => {
	using db = new Database(":memory:");
	applySchema(db);
	db.run(
		`INSERT INTO sync_recovery_conflicts VALUES
		('hub', 'credentials', 'credential-id', 'credential-version-conflict', ?)`,
		[SINCE],
	);
	for (let i = 0; i < 65; i++) {
		recordSyncRecoveryConflict(
			db,
			"hub",
			"credentials",
			`overflow-${i}`,
			"credential-version-conflict",
		);
	}
	const tool = createClusterinfoTool({
		db,
		siteId: "spoke",
		eventBus: new TypedEventEmitter(),
		logger: { debug() {}, info() {}, warn() {}, error() {} },
	});
	const output = await tool.execute({});
	expect(output).toContain("hub: recovery merge blocked");
	expect(output).toContain(
		`credentials key "credential-id": credential-version-conflict (first seen: ${SINCE})`,
	);
	expect(output).toContain(
		"credentials: additional conflict details omitted: credential-version-conflict",
	);
	expect(output).not.toContain("outbound replay paused");
});
