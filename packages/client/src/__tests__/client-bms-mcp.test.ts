import { afterAll, beforeAll, beforeEach, describe, expect, it, mock } from "bun:test";
import { BoundClient } from "../client.js";

describe("BoundClient BMS MCP methods (#467)", () => {
	const baseUrl = "http://bound-client-bms-mcp.invalid";
	let originalFetch: typeof fetch;
	let mockFetch: ReturnType<typeof mock>;

	beforeAll(() => {
		originalFetch = global.fetch;
	});
	afterAll(() => {
		global.fetch = originalFetch;
	});
	beforeEach(() => {
		mockFetch = mock(() =>
			Promise.resolve(
				new Response(JSON.stringify({ ok: true }), {
					headers: { "Content-Type": "application/json" },
				}),
			),
		);
		global.fetch = mockFetch as unknown as typeof fetch;
	});

	it("listBmsMcpServers fetches /api/mcp/bms", async () => {
		await new BoundClient(baseUrl).listBmsMcpServers();
		expect((mockFetch.mock.calls[0] as [string])[0]).toBe(`${baseUrl}/api/mcp/bms`);
	});

	it("getBmsMcpServer fetches /api/mcp/bms/:name, encoded", async () => {
		await new BoundClient(baseUrl).getBmsMcpServer("a.b");
		expect((mockFetch.mock.calls[0] as [string])[0]).toBe(`${baseUrl}/api/mcp/bms/a.b`);
	});

	it("deleteBmsMcpServer sends DELETE", async () => {
		await new BoundClient(baseUrl).deleteBmsMcpServer("files");
		const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
		expect(url).toBe(`${baseUrl}/api/mcp/bms/files`);
		expect(init.method).toBe("DELETE");
	});
});
