import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	clusterBmsMcpServerSchema,
	defaultBmsMcpCwd,
	parseClusterBmsMcpServer,
	resolveBmsMcpCwd,
	resolveBmsMcpNetwork,
	toClusterBmsMcpMetadata,
} from "@bound/shared";
import { applySchema } from "../../schema";
import {
	deleteClusterBmsMcpServer,
	getClusterBmsMcpServer,
	listClusterBmsMcpServers,
	upsertClusterBmsMcpServer,
} from "../cluster-mcp-bms";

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

describe("BMS MCP schema (#467)", () => {
	it("accepts a minimal server and applies defaults through the resolvers", () => {
		const server = clusterBmsMcpServerSchema.parse({
			name: "fs",
			transport: "bms",
			command: "node",
		});
		expect(resolveBmsMcpCwd(server)).toBe("/home/user/mcp-servers/fs");
		expect(defaultBmsMcpCwd("x")).toBe("/home/user/mcp-servers/x");
		expect(resolveBmsMcpNetwork(server)).toBe("deny");
		expect(toClusterBmsMcpMetadata(server, "t")).toEqual({
			name: "fs",
			transport: "bms",
			command: "node",
			args: [],
			cwd: "/home/user/mcp-servers/fs",
			network: "deny",
			env_keys: [],
			runtimes: [],
			modified_at: "t",
		});
	});

	it("rejects relative or dotted cwd, bad env names, unknown keys, and bad network", () => {
		const base = { name: "fs", transport: "bms", command: "node" };
		expect(clusterBmsMcpServerSchema.safeParse({ ...base, cwd: "rel" }).success).toBe(false);
		expect(clusterBmsMcpServerSchema.safeParse({ ...base, cwd: "/home/../etc" }).success).toBe(
			false,
		);
		expect(clusterBmsMcpServerSchema.safeParse({ ...base, env: { "1X": "a" } }).success).toBe(
			false,
		);
		expect(clusterBmsMcpServerSchema.safeParse({ ...base, extra: 1 }).success).toBe(false);
		expect(clusterBmsMcpServerSchema.safeParse({ ...base, network: "open" }).success).toBe(false);
		expect(
			clusterBmsMcpServerSchema.safeParse({ ...base, network: "allow", env: { A_B: "1" } }).success,
		).toBe(true);
	});

	it("parse rejects wrong prefix, bad JSON, and a name/key mismatch", () => {
		const value = JSON.stringify({ name: "fs", transport: "bms", command: "node" });
		expect(parseClusterBmsMcpServer("mcp.bms:fs", value)?.name).toBe("fs");
		expect(parseClusterBmsMcpServer("mcp.remote:fs", value)).toBeNull();
		expect(parseClusterBmsMcpServer("mcp.bms:other", value)).toBeNull();
		expect(parseClusterBmsMcpServer("mcp.bms:fs", "{")).toBeNull();
		expect(parseClusterBmsMcpServer("mcp.bms:fs", '{"name":"fs"}')).toBeNull();
	});

	it("metadata lists env keys sorted, never values", () => {
		const meta = toClusterBmsMcpMetadata(
			{
				name: "fs",
				transport: "bms",
				command: "node",
				args: ["s.js"],
				env: { Z: "1", A: "secret" },
				allow_tools: ["read"],
				confirm: ["write"],
				log_level: "info",
				network: "allow",
				cwd: "/home/user/x",
			},
			"t",
		);
		expect(meta.env_keys).toEqual(["A", "Z"]);
		expect(JSON.stringify(meta)).not.toContain("secret");
		expect(meta.allow_tools).toEqual(["read"]);
		expect(meta.cwd).toBe("/home/user/x");
	});
});

describe("BMS MCP repository (#467)", () => {
	it("upserts through the outbox, lists, gets, re-creates after delete", () => {
		upsertClusterBmsMcpServer(db, { name: "b", transport: "bms", command: "b" }, SITE);
		upsertClusterBmsMcpServer(db, { name: "a", transport: "bms", command: "a" }, SITE);
		expect(listClusterBmsMcpServers(db).map((e) => e.server.name)).toEqual(["a", "b"]);
		expect(getClusterBmsMcpServer(db, "a")?.server.command).toBe("a");
		expect(changeLogCount("mcp.bms.registration:a")).toBe(1);

		upsertClusterBmsMcpServer(db, { name: "a", transport: "bms", command: "a2" }, SITE);
		expect(getClusterBmsMcpServer(db, "a")?.server.command).toBe("a2");
		expect(changeLogCount("mcp.bms.registration:a")).toBe(2);

		expect(deleteClusterBmsMcpServer(db, "a", SITE)).toBe(true);
		expect(deleteClusterBmsMcpServer(db, "a", SITE)).toBe(false);
		expect(getClusterBmsMcpServer(db, "a")).toBeNull();
		expect(listClusterBmsMcpServers(db).map((e) => e.server.name)).toEqual(["b"]);

		upsertClusterBmsMcpServer(db, { name: "a", transport: "bms", command: "a3" }, SITE);
		expect(getClusterBmsMcpServer(db, "a")?.server.command).toBe("a3");
	});

	it("skips malformed rows and ignores other prefixes", () => {
		db.run(
			"INSERT INTO cluster_config (key, value, modified_at, deleted) VALUES ('mcp.bms:bad', '{', 't', 0), ('mcp.bmsx', '{}', 't', 0), ('mcp.remote:r', '{}', 't', 0)",
		);
		expect(listClusterBmsMcpServers(db)).toEqual([]);
		expect(getClusterBmsMcpServer(db, "bad")).toBeNull();
		expect(getClusterBmsMcpServer(db, "missing")).toBeNull();
	});
});
