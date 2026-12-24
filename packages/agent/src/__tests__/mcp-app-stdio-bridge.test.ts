/**
 * MCP Apps on stdio servers (#508): the stdio bridge terminates the browser's
 * Streamable HTTP JSON-RPC against a REAL stdio child process through a real
 * `MCPClient`, and the capability capture records the stdio tool's UI binding.
 */
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { join } from "node:path";
import { applySchema, insertRow, listHostMcpInfo } from "@bound/core";
import { createStdioMcpAppProxy } from "../mcp-app-stdio-bridge";
import { updateHostMCPInfo } from "../mcp-bridge";
import { MCPClient, type MCPServerConfig } from "../mcp-client";
import { UI_HTML, UI_RESOURCE_URI } from "./fixtures/ui-stdio-mcp-server";

const FIXTURE = join(import.meta.dir, "fixtures", "ui-stdio-mcp-server.ts");
const SERVER_NAME = "widgets";

const serverConfig: MCPServerConfig = {
	name: SERVER_NAME,
	transport: "stdio",
	command: process.execPath,
	args: [FIXTURE],
};

let client: MCPClient;

beforeAll(async () => {
	client = new MCPClient(serverConfig);
	await client.connect();
}, 30_000);

afterAll(async () => {
	await client.disconnect();
});

function rpc(id: number | undefined, method: string, params?: unknown): Uint8Array {
	return new TextEncoder().encode(
		JSON.stringify({ jsonrpc: "2.0", ...(id !== undefined ? { id } : {}), method, params }),
	);
}

function proxyFor(config: Partial<MCPServerConfig> = {}, disabled: string[] = []) {
	return createStdioMcpAppProxy({
		getServerConfig: (name) => (name === SERVER_NAME ? { ...serverConfig, ...config } : undefined),
		getClient: (name) => (name === SERVER_NAME ? client : undefined),
		getDisabledTools: () => new Set(disabled),
	});
}

async function post(
	proxy: ReturnType<typeof proxyFor>,
	body: Uint8Array,
): Promise<{ status: number; json: Record<string, unknown> }> {
	const res = await proxy(SERVER_NAME, { method: "POST", body });
	if (!res) throw new Error("expected a stdio response");
	return { status: res.status, json: res.body ? JSON.parse(res.body) : {} };
}

describe("stdio MCP App metadata capture", () => {
	it("records the stdio tool's _meta.ui.resourceUri in hosts.mcp_capabilities", async () => {
		const db = new Database(":memory:");
		applySchema(db);
		insertRow(
			db,
			"hosts",
			{
				site_id: "site-a",
				host_name: "alpha",
				version: null,
				sync_url: null,
				mcp_servers: null,
				mcp_tools: null,
				models: null,
				online_at: new Date().toISOString(),
				modified_at: new Date().toISOString(),
				deleted: 0,
				platforms: null,
				mcp_tool_annotations: null,
				mcp_capabilities: null,
				commit_hash: null,
			},
			"site-a",
		);
		await updateHostMCPInfo(db, "site-a", new Map([[SERVER_NAME, client]]));
		const row = listHostMcpInfo(db).find((r) => r.site_id === "site-a");
		const caps = JSON.parse(row?.mcp_capabilities ?? "{}") as Record<
			string,
			{ tools: Array<{ name: string; uiResourceUri?: string }> }
		>;
		const widget = caps[SERVER_NAME]?.tools.find((t) => t.name === "show_widget");
		expect(widget?.uiResourceUri).toBe(UI_RESOURCE_URI);
		db.close();
	});
});

describe("createStdioMcpAppProxy over a real stdio server", () => {
	it("returns null for a server that is not a local stdio server", async () => {
		const proxy = proxyFor();
		expect(await proxy("other", { method: "POST", body: rpc(1, "ping") })).toBeNull();
		const httpProxy = proxyFor({ transport: "http" });
		expect(await httpProxy(SERVER_NAME, { method: "POST", body: rpc(1, "ping") })).toBeNull();
	});

	it("answers initialize with the stdio server's identity and bridged capabilities", async () => {
		const { status, json } = await post(
			proxyFor(),
			rpc(1, "initialize", {
				protocolVersion: "2025-06-18",
				capabilities: {},
				clientInfo: { name: "browser", version: "0" },
			}),
		);
		expect(status).toBe(200);
		const result = json.result as Record<string, unknown>;
		expect(result.protocolVersion).toBe("2025-06-18");
		expect(result.serverInfo).toMatchObject({ name: "ui-stdio-fixture", version: "1.2.3" });
		expect(result.capabilities).toMatchObject({ tools: {}, resources: {} });
	});

	it("accepts notifications with 202 and no body", async () => {
		const res = await proxyFor()(SERVER_NAME, {
			method: "POST",
			body: rpc(undefined, "notifications/initialized"),
		});
		expect(res?.status).toBe(202);
		expect(res?.body).toBe("");
	});

	it("lists tools with their _meta.ui binding intact", async () => {
		const { json } = await post(proxyFor(), rpc(2, "tools/list"));
		const tools = (json.result as { tools: Array<{ name: string; _meta?: unknown }> }).tools;
		const widget = tools.find((t) => t.name === "show_widget");
		expect(widget?._meta).toMatchObject({ ui: { resourceUri: UI_RESOURCE_URI } });
	});

	it("serves the ui:// app resource through resources/read", async () => {
		const { json } = await post(proxyFor(), rpc(3, "resources/read", { uri: UI_RESOURCE_URI }));
		const contents = (json.result as { contents: Array<{ uri: string; text?: string }> }).contents;
		expect(contents[0]?.uri).toBe(UI_RESOURCE_URI);
		expect(contents[0]?.text).toBe(UI_HTML);
	});

	it("proxies tools/call and returns the raw CallToolResult", async () => {
		const { json } = await post(
			proxyFor(),
			rpc(4, "tools/call", { name: "show_widget", arguments: { label: "hi" } }),
		);
		expect(json.result).toMatchObject({
			content: [{ type: "text", text: "widget:hi" }],
			structuredContent: { label: "hi" },
		});
	});

	it("refuses tools listed in confirm through the app bridge", async () => {
		const { json } = await post(
			proxyFor({ confirm: ["show_widget"] }),
			rpc(10, "tools/call", { name: "show_widget", arguments: { label: "blocked" } }),
		);
		expect(json.error).toMatchObject({
			message: expect.stringContaining('listed in "confirm", but approval is not available'),
		});
		expect(json.result).toBeUndefined();
	});

	it("enforces allow_tools and operator disable toggles on list and call", async () => {
		const allowOnly = proxyFor({ allow_tools: ["show_widget"] });
		const listed = await post(allowOnly, rpc(5, "tools/list"));
		const names = (listed.json.result as { tools: Array<{ name: string }> }).tools.map(
			(t) => t.name,
		);
		expect(names).toEqual(["show_widget"]);
		const denied = await post(allowOnly, rpc(6, "tools/call", { name: "secret_tool" }));
		expect((denied.json.error as { code: number }).code).toBe(-32602);

		const toggled = proxyFor({}, ["show_widget"]);
		const toggledCall = await post(toggled, rpc(7, "tools/call", { name: "show_widget" }));
		expect(toggledCall.json.error).toBeDefined();
	});

	it("rejects methods outside the app-host surface with -32601", async () => {
		const { json } = await post(proxyFor(), rpc(8, "sampling/createMessage", {}));
		expect((json.error as { code: number }).code).toBe(-32601);
	});

	it("answers a JSON-RPC batch with an array, dropping notifications", async () => {
		const body = new TextEncoder().encode(
			JSON.stringify([
				{ jsonrpc: "2.0", id: 9, method: "ping" },
				{ jsonrpc: "2.0", method: "notifications/cancelled", params: {} },
			]),
		);
		const { json } = await post(proxyFor(), body);
		expect(Array.isArray(json)).toBe(true);
		expect(json as unknown as unknown[]).toHaveLength(1);
	});

	it("405s GET/DELETE (stateless, no SSE stream) and 400s a malformed body", async () => {
		const get = await proxyFor()(SERVER_NAME, { method: "GET", body: new Uint8Array(0) });
		expect(get?.status).toBe(405);
		const bad = await proxyFor()(SERVER_NAME, {
			method: "POST",
			body: new TextEncoder().encode("{not json"),
		});
		expect(bad?.status).toBe(400);
	});

	it("503s when the stdio client is not connected", async () => {
		const proxy = createStdioMcpAppProxy({
			getServerConfig: () => serverConfig,
			getClient: () => undefined,
		});
		const res = await proxy(SERVER_NAME, { method: "POST", body: rpc(1, "ping") });
		expect(res?.status).toBe(503);
	});
});
