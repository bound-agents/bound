import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { applySchema } from "../../schema";
import {
	deleteClusterRemoteMcpServer,
	getClusterRemoteMcpServer,
	listClusterRemoteMcpServers,
	listMalformedClusterRemoteMcpKeys,
	upsertClusterRemoteMcpServer,
} from "../cluster-mcp";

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

describe("cluster remote MCP repository (#492)", () => {
	it("upserts through the outbox, lists, and gets", () => {
		upsertClusterRemoteMcpServer(db, { name: "b", transport: "http", url: "https://b.test" }, SITE);
		upsertClusterRemoteMcpServer(db, { name: "a", transport: "http", url: "https://a.test" }, SITE);
		expect(listClusterRemoteMcpServers(db).map((e) => e.server.name)).toEqual(["a", "b"]);
		expect(getClusterRemoteMcpServer(db, "a")?.server.url).toBe("https://a.test");
		expect(changeLogCount("mcp.remote:a")).toBe(1);

		upsertClusterRemoteMcpServer(
			db,
			{ name: "a", transport: "http", url: "https://a2.test" },
			SITE,
		);
		expect(getClusterRemoteMcpServer(db, "a")?.server.url).toBe("https://a2.test");
		expect(changeLogCount("mcp.remote:a")).toBe(2);
	});

	it("soft-deletes and un-tombstones on re-create", () => {
		upsertClusterRemoteMcpServer(db, { name: "a", transport: "http", url: "https://a.test" }, SITE);
		expect(deleteClusterRemoteMcpServer(db, "a", SITE)).toBe(true);
		expect(deleteClusterRemoteMcpServer(db, "a", SITE)).toBe(false);
		expect(getClusterRemoteMcpServer(db, "a")).toBeNull();
		const row = db.query("SELECT deleted FROM cluster_config WHERE key = 'mcp.remote:a'").get() as {
			deleted: number;
		};
		expect(row.deleted).toBe(1);
		upsertClusterRemoteMcpServer(
			db,
			{ name: "a", transport: "http", url: "https://a3.test" },
			SITE,
		);
		expect(getClusterRemoteMcpServer(db, "a")?.server.url).toBe("https://a3.test");
	});

	it("skips malformed rows from listings and reports them separately", () => {
		db.run(
			"INSERT INTO cluster_config (key, value, modified_at, deleted) VALUES ('mcp.remote:bad', '{\"name\":\"bad\"}', ?, 0)",
			[new Date().toISOString()],
		);
		db.run(
			"INSERT INTO cluster_config (key, value, modified_at, deleted) VALUES ('mcp_remote_x', '{}', ?, 0)",
			[new Date().toISOString()],
		);
		expect(listClusterRemoteMcpServers(db)).toEqual([]);
		expect(listMalformedClusterRemoteMcpKeys(db)).toEqual(["mcp.remote:bad"]);
	});
});
