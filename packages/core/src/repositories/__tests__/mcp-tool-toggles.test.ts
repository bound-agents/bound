import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { applySchema } from "../../schema";
import { findClusterConfigValueByKey } from "../cluster-config";
import { getMcpDisabledTools, isMcpToolDisabled, setMcpToolEnabled } from "../mcp-tool-toggles";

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

describe("MCP tool toggles (#513)", () => {
	it("reports nothing disabled when no row exists", () => {
		expect([...getMcpDisabledTools(db, "github")]).toEqual([]);
		expect(isMcpToolDisabled(db, "github", "search")).toBe(false);
	});

	it("disables through the outbox and keeps the list sorted", () => {
		expect(setMcpToolEnabled(db, "github", "search", false, SITE)).toEqual(["search"]);
		expect(setMcpToolEnabled(db, "github", "create_issue", false, SITE)).toEqual([
			"create_issue",
			"search",
		]);
		expect(findClusterConfigValueByKey(db, "mcp.disabled_tools:github")?.value).toBe(
			'["create_issue","search"]',
		);
		expect(changeLogCount("mcp.disabled_tools:github")).toBe(2);
		expect(isMcpToolDisabled(db, "github", "search")).toBe(true);
		expect(isMcpToolDisabled(db, "linear", "search")).toBe(false);
	});

	it("re-enabling the last tool tombstones the row, and re-disabling un-tombstones it", () => {
		setMcpToolEnabled(db, "github", "search", false, SITE);
		expect(setMcpToolEnabled(db, "github", "search", true, SITE)).toEqual([]);
		expect(findClusterConfigValueByKey(db, "mcp.disabled_tools:github")).toBeNull();
		const tomb = db
			.query("SELECT deleted FROM cluster_config WHERE key = ?")
			.get("mcp.disabled_tools:github") as { deleted: number };
		expect(tomb.deleted).toBe(1);

		expect(setMcpToolEnabled(db, "github", "search", false, SITE)).toEqual(["search"]);
		expect(isMcpToolDisabled(db, "github", "search")).toBe(true);
	});

	it("writes nothing for a no-op toggle", () => {
		expect(setMcpToolEnabled(db, "github", "search", true, SITE)).toEqual([]);
		expect(changeLogCount("mcp.disabled_tools:github")).toBe(0);
		setMcpToolEnabled(db, "github", "search", false, SITE);
		setMcpToolEnabled(db, "github", "search", false, SITE);
		expect(changeLogCount("mcp.disabled_tools:github")).toBe(1);
	});

	it("treats a malformed row as nothing disabled", () => {
		db.run("INSERT INTO cluster_config (key, value, modified_at, deleted) VALUES (?, ?, ?, 0)", [
			"mcp.disabled_tools:github",
			"not json",
			new Date().toISOString(),
		]);
		expect([...getMcpDisabledTools(db, "github")]).toEqual([]);
	});
});
