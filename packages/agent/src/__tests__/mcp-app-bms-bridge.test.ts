import { describe, expect, it } from "bun:test";
import { createStdioMcpAppProxy } from "../mcp-app-stdio-bridge";

/** MCP Apps on BMS-jailed servers (#467) ride the same bridge as stdio servers. */
describe("createStdioMcpAppProxy with transport: bms", () => {
	const fakeClient = (connected: boolean) => ({
		isConnected: () => connected,
		getServerInfo: () => ({ name: "bms-srv", version: "1" }),
		getServerInstructions: () => undefined,
		getServerCapabilities: () => ({ tools: {} }),
		listTools: async () => [{ name: "t", inputSchema: { type: "object" as const } }],
		listResources: async () => [],
		listResourceTemplates: async () => [],
		callToolRaw: async () => ({ content: [] }),
		readResourceRaw: async () => ({ contents: [] }),
	});
	const body = new TextEncoder().encode(
		JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
	);

	it("serves a connected bms server", async () => {
		const proxy = createStdioMcpAppProxy({
			getServerConfig: () => ({ transport: "bms" }),
			getClient: () => fakeClient(true),
		});
		const res = await proxy("files", { method: "POST", body });
		expect(res?.status).toBe(200);
		expect(res?.body).toContain('"t"');
	});

	it("503s a disconnected bms server and ignores http servers", async () => {
		const down = createStdioMcpAppProxy({
			getServerConfig: () => ({ transport: "bms" }),
			getClient: () => fakeClient(false),
		});
		expect((await down("files", { method: "POST", body }))?.status).toBe(503);
		const http = createStdioMcpAppProxy({
			getServerConfig: () => ({ transport: "http" }),
			getClient: () => fakeClient(true),
		});
		expect(await http("files", { method: "POST", body })).toBeNull();
	});
});
