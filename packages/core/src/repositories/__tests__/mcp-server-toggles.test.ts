import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { applySchema } from "../../schema";
import {
	isMcpServerDisabled,
	listMcpDisabledServers,
	setMcpServerEnabled,
} from "../mcp-server-toggles";

const SITE = "site-a";
let db: Database;

beforeEach(() => {
	db = new Database(":memory:");
	applySchema(db);
});
afterEach(() => db.close());

const changeLogCount = (key: string): number =>
	(
		db
			.query(
				"SELECT COUNT(*) AS n FROM change_log WHERE table_name = 'cluster_config' AND row_id = ?",
			)
			.get(key) as { n: number }
	).n;

describe("MCP server toggles (#167)", () => {
	it("reports every server enabled when no row exists", () => {
		expect([...listMcpDisabledServers(db)]).toEqual([]);
		expect(isMcpServerDisabled(db, "github")).toBe(false);
	});

	it("disables through the outbox and lists the server", () => {
		expect(setMcpServerEnabled(db, "github", false, SITE)).toBe(true);
		expect(isMcpServerDisabled(db, "github")).toBe(true);
		expect([...listMcpDisabledServers(db)]).toEqual(["github"]);
		expect(changeLogCount("mcp.disabled_server:github")).toBe(1);
	});

	it("treats a repeated toggle as a no-op write", () => {
		setMcpServerEnabled(db, "github", false, SITE);
		expect(setMcpServerEnabled(db, "github", false, SITE)).toBe(false);
		expect(changeLogCount("mcp.disabled_server:github")).toBe(1);
		expect(setMcpServerEnabled(db, "other", true, SITE)).toBe(false);
		expect(changeLogCount("mcp.disabled_server:other")).toBe(0);
	});

	it("tombstones on enable and un-tombstones on re-disable", () => {
		setMcpServerEnabled(db, "github", false, SITE);
		expect(setMcpServerEnabled(db, "github", true, SITE)).toBe(true);
		expect(isMcpServerDisabled(db, "github")).toBe(false);
		expect(setMcpServerEnabled(db, "github", false, SITE)).toBe(true);
		expect(isMcpServerDisabled(db, "github")).toBe(true);
		expect(changeLogCount("mcp.disabled_server:github")).toBe(3);
	});

	it("keeps servers independent and does not match the tool-toggle prefix", () => {
		setMcpServerEnabled(db, "a", false, SITE);
		setMcpServerEnabled(db, "b_c", false, SITE);
		db.run(
			"INSERT INTO cluster_config (key, value, modified_at, deleted) VALUES ('mcp.disabled_tools:x', '[\"t\"]', '2026-01-01T00:00:00Z', 0)",
		);
		expect([...listMcpDisabledServers(db)].sort()).toEqual(["a", "b_c"]);
	});
});
