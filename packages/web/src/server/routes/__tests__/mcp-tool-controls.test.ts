import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { applySchema, insertRow, isMcpToolDisabled, setMcpToolEnabled } from "@bound/core";
import { createMcpRoutes } from "../mcp";

const SITE = "site-a";
let db: Database;

beforeEach(() => {
	db = new Database(":memory:");
	applySchema(db);
});
afterEach(() => db.close());

function seedHost(siteId: string, hostName: string, servers: string[], tools: string[]): void {
	insertRow(
		db,
		"hosts",
		{
			site_id: siteId,
			host_name: hostName,
			version: null,
			sync_url: null,
			mcp_servers: JSON.stringify(servers),
			mcp_tools: JSON.stringify(servers),
			models: null,
			online_at: "2026-06-12T00:00:00.000Z",
			modified_at: new Date().toISOString(),
			deleted: 0,
			platforms: null,
			mcp_tool_annotations: null,
			mcp_capabilities: JSON.stringify(
				Object.fromEntries(servers.map((s) => [s, { tools: tools.map((name) => ({ name })) }])),
			),
			commit_hash: null,
		},
		siteId,
	);
}

let seq = 0;
function seedToolCall(server: string, subcommand: string): void {
	seq++;
	db.run(
		`INSERT INTO messages (id, thread_id, role, content, created_at, modified_at, host_origin, deleted)
		VALUES (?, 'thread-1', 'tool_call', ?, ?, ?, 'site-a', 0)`,
		[
			`m-${seq}`,
			JSON.stringify([{ type: "tool_use", id: `c-${seq}`, name: server, input: { subcommand } }]),
			"2026-01-01T00:00:00.000Z",
			"2026-01-01T00:00:00.000Z",
		],
	);
}

const put = (app: ReturnType<typeof createMcpRoutes>, path: string, body: unknown) =>
	app.request(path, {
		method: "PUT",
		headers: { "Content-Type": "application/json" },
		body: typeof body === "string" ? body : JSON.stringify(body),
	});

describe("MCP tool call counts route (#512)", () => {
	it("returns per-server per-tool counts for known servers only", async () => {
		seedHost("site-a", "alpha", ["github"], ["search", "create_issue"]);
		seedToolCall("github", "search");
		seedToolCall("github", "search");
		seedToolCall("github", "create_issue");
		seedToolCall("unknown-server", "search");

		const res = await createMcpRoutes(db).request("/tool-calls");
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ counts: { github: { search: 2, create_issue: 1 } } });
	});
});

describe("MCP tool toggle route (#513)", () => {
	it("disables and re-enables a tool, reflected in /servers", async () => {
		seedHost("site-a", "alpha", ["github"], ["search", "create_issue"]);
		const app = createMcpRoutes(db, { siteId: SITE, credentialService: null });

		const off = await put(app, "/servers/github/tools/search", { enabled: false });
		expect(off.status).toBe(200);
		expect(await off.json()).toEqual({
			server: "github",
			tool: "search",
			enabled: false,
			disabled_tools: ["search"],
		});
		expect(isMcpToolDisabled(db, "github", "search")).toBe(true);

		const servers = (await (await app.request("/servers")).json()) as {
			servers: Array<{ name: string; tools: Array<{ name: string; disabled: boolean }> }>;
		};
		expect(servers.servers[0].tools).toEqual([
			{ name: "create_issue", annotations: {}, disabled: false },
			{ name: "search", annotations: {}, disabled: true },
		] as never);

		const on = await put(app, "/servers/github/tools/search", { enabled: true });
		expect(((await on.json()) as { disabled_tools: string[] }).disabled_tools).toEqual([]);
		expect(isMcpToolDisabled(db, "github", "search")).toBe(false);
	});

	it("decodes URL-encoded server and tool names", async () => {
		const app = createMcpRoutes(db, { siteId: SITE, credentialService: null });
		const res = await put(app, "/servers/my.server/tools/ns%2Ftool", { enabled: false });
		expect(res.status).toBe(200);
		expect(isMcpToolDisabled(db, "my.server", "ns/tool")).toBe(true);
	});

	it("rejects a non-boolean or non-JSON body", async () => {
		const app = createMcpRoutes(db, { siteId: SITE, credentialService: null });
		expect((await put(app, "/servers/github/tools/search", { enabled: "no" })).status).toBe(400);
		expect((await put(app, "/servers/github/tools/search", "{bad")).status).toBe(400);
		setMcpToolEnabled(db, "github", "other", false, SITE);
		expect(isMcpToolDisabled(db, "github", "search")).toBe(false);
	});
});
