/** Operator tool restrictions must outlive whatever a guest registers. */
import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createCoreTestDb } from "../../__tests__/test-database";
import { insertRow, softDelete } from "../../change-log";
import {
	adoptLegacyBmsMcpPolicies,
	getClusterBmsMcpServer,
	listClusterBmsMcpServers,
	setClusterBmsMcpPolicy,
	upsertClusterBmsMcpServer,
} from "../cluster-mcp-bms";

const SITE = "site-local";
const server = { name: "fs", transport: "bms" as const, command: "node" };
let db: Database;
beforeEach(() => {
	db = createCoreTestDb();
});
afterEach(() => db.close());

const config = (key: string, value: string) =>
	insertRow(
		db,
		"cluster_config",
		{ key, value, modified_at: "2026-01-01T00:00:00.000Z", deleted: 0 },
		SITE,
	);

describe("operator policy", () => {
	it("narrows the guest's allow list, joins confirm lists, and survives re-registration", () => {
		upsertClusterBmsMcpServer(
			db,
			{ ...server, allow_tools: ["a", "b", "c"], confirm: ["a"] },
			SITE,
		);
		setClusterBmsMcpPolicy(db, "fs", { allow_tools: ["b", "c", "d"], confirm: ["c"] }, SITE);
		expect(getClusterBmsMcpServer(db, "fs")?.server).toMatchObject({
			allow_tools: ["b", "c"],
			confirm: ["c", "a"],
		});

		upsertClusterBmsMcpServer(db, server, SITE);
		expect(getClusterBmsMcpServer(db, "fs")?.server).toMatchObject({
			allow_tools: ["b", "c", "d"],
			confirm: ["c"],
		});
	});

	it("hides a server whose policy cannot be read", () => {
		upsertClusterBmsMcpServer(db, server, SITE);
		config("mcp.bms.policy:fs", "{");
		expect(getClusterBmsMcpServer(db, "fs")).toBeNull();
		expect(listClusterBmsMcpServers(db)).toEqual([]);
	});
});

describe("adoptLegacyBmsMcpPolicies", () => {
	it("copies a legacy row's restrictions once, and they bind a later registration", () => {
		config("mcp.bms:fs", JSON.stringify({ ...server, allow_tools: ["a"], confirm: ["a"] }));
		config("mcp.bms:open", JSON.stringify({ ...server, name: "open" }));
		config("mcp.bms:broken", "{");
		expect(adoptLegacyBmsMcpPolicies(db, SITE)).toEqual(["fs"]);
		expect(adoptLegacyBmsMcpPolicies(db, SITE)).toEqual([]);

		softDelete(db, "cluster_config", "mcp.bms:fs", SITE);
		upsertClusterBmsMcpServer(db, { ...server, allow_tools: ["a", "b"] }, SITE);
		expect(getClusterBmsMcpServer(db, "fs")?.server).toMatchObject({
			allow_tools: ["a"],
			confirm: ["a"],
		});
	});

	it("gives way to an operator policy", () => {
		config("mcp.bms:fs", JSON.stringify({ ...server, allow_tools: ["a"] }));
		adoptLegacyBmsMcpPolicies(db, SITE);
		setClusterBmsMcpPolicy(db, "fs", { allow_tools: ["b"] }, SITE);
		upsertClusterBmsMcpServer(db, server, SITE);
		expect(getClusterBmsMcpServer(db, "fs")?.server.allow_tools).toEqual(["b"]);
	});
});
