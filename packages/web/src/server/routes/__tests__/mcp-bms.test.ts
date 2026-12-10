import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	applySchema,
	getClusterBmsMcpServer,
	isMcpServerDisabled,
	setMcpServerEnabled,
	upsertClusterBmsMcpServer,
} from "@bound/core";
import { Hono } from "hono";
import { createMcpRoutes } from "../mcp";

const SITE = "site-a";
let db: Database;

beforeEach(() => {
	db = new Database(":memory:");
	applySchema(db);
});
afterEach(() => db.close());

function mount(bms: Parameters<typeof createMcpRoutes>[2] = {}): Hono {
	return new Hono().route(
		"/api/mcp",
		createMcpRoutes(db, { siteId: SITE, credentialService: null }, bms),
	);
}

describe("/api/mcp/bms (#467)", () => {
	it("lists servers with metadata and live connection", async () => {
		upsertClusterBmsMcpServer(
			db,
			{ name: "files", transport: "bms", command: "node", args: ["s.js"], env: { TOKEN: "x" } },
			SITE,
		);
		const app = mount({ connectionOf: () => "idle" });
		const res = await app.request("/api/mcp/bms");
		expect(res.status).toBe(200);
		const body = (await res.json()) as { servers: Array<Record<string, unknown>> };
		expect(body.servers).toHaveLength(1);
		expect(body.servers[0]).toMatchObject({
			name: "files",
			transport: "bms",
			command: "node",
			args: ["s.js"],
			cwd: "/home/user/mcp-servers/files",
			network: "deny",
			env_keys: ["TOKEN"],
			connection: "idle",
		});
		expect(JSON.stringify(body)).not.toContain('"x"');
	});

	it("inspects one server with directory and tool status", async () => {
		upsertClusterBmsMcpServer(db, { name: "files", transport: "bms", command: "node" }, SITE);
		db.run(
			"INSERT INTO hosts (site_id, host_name, modified_at, mcp_servers, mcp_capabilities, work_spool_capable, credentials_capable) VALUES (?, 'h', 't', '[\"files\"]', ?, 1, 1)",
			[SITE, JSON.stringify({ files: { tools: [{ name: "read" }] } })],
		);
		const app = mount({ connectionOf: () => "connected", directoryExists: async () => true });
		const res = await app.request("/api/mcp/bms/files");
		expect(res.status).toBe(200);
		const { server } = (await res.json()) as { server: Record<string, unknown> };
		expect(server).toMatchObject({
			connection: "connected",
			directory_exists: true,
			tools: ["read"],
		});

		const noDeps = await mount().request("/api/mcp/bms/files");
		expect(((await noDeps.json()) as { server: Record<string, unknown> }).server).toMatchObject({
			connection: "unknown",
			directory_exists: null,
		});
		const failing = await mount({
			directoryExists: async () => {
				throw new Error("nope");
			},
		}).request("/api/mcp/bms/files");
		expect(
			((await failing.json()) as { server: { directory_exists: boolean } }).server.directory_exists,
		).toBe(false);

		expect((await app.request("/api/mcp/bms/missing")).status).toBe(404);
		expect((await app.request("/api/mcp/bms/bad%20name")).status).toBe(400);
	});

	it("deletes a server", async () => {
		upsertClusterBmsMcpServer(db, { name: "files", transport: "bms", command: "node" }, SITE);
		const app = mount();
		const res = await app.request("/api/mcp/bms/files", { method: "DELETE" });
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ deleted: true, name: "files" });
		expect(getClusterBmsMcpServer(db, "files")).toBeNull();
		expect((await app.request("/api/mcp/bms/files", { method: "DELETE" })).status).toBe(404);
		expect((await app.request("/api/mcp/bms/bad%20name", { method: "DELETE" })).status).toBe(400);
	});

	it("prunes the removed server's on/off toggle (#557)", async () => {
		upsertClusterBmsMcpServer(db, { name: "files", transport: "bms", command: "node" }, SITE);
		setMcpServerEnabled(db, "files", false, SITE);
		const res = await mount().request("/api/mcp/bms/files", { method: "DELETE" });
		expect(res.status).toBe(200);
		expect(isMcpServerDisabled(db, "files")).toBe(false);
	});

	it("tags BMS servers with source bms in /servers, before any host connects", async () => {
		upsertClusterBmsMcpServer(db, { name: "files", transport: "bms", command: "node" }, SITE);
		upsertClusterBmsMcpServer(db, { name: "live", transport: "bms", command: "node" }, SITE);
		db.run(
			"INSERT INTO hosts (site_id, host_name, modified_at, mcp_servers, work_spool_capable, credentials_capable) VALUES (?, 'h', 't', '[\"live\"]', 1, 1)",
			[SITE],
		);
		const res = await mount().request("/api/mcp/servers");
		const body = (await res.json()) as { servers: Array<{ name: string; source: string }> };
		expect(body.servers.map((s) => `${s.name}:${s.source}`)).toEqual(["files:bms", "live:bms"]);
	});
});
