/**
 * Coverage for MCPClient lifecycle + list/read/invoke methods.
 *
 * The existing mcp-client.test.ts exercises extractMCPToolResult and the
 * callTool structuredContent fallback. This suite drives the remaining class
 * surface: connect transport selection + validation errors, disconnect/
 * reconnect, the not-connected guards, listTools/listResources/listPrompts,
 * readResource (text + blob + empty), invokePrompt content shapes, and the
 * getServer* introspection accessors — all against a stubbed internal SDK
 * client so no live server is required.
 */

import { describe, expect, it } from "bun:test";
import { MCPClient } from "../mcp-client";

type Internals = {
	connected: boolean;
	client: Record<string, unknown>;
};

function patch(client: MCPClient, stub: Record<string, unknown>, connected = true): MCPClient {
	const internals = client as unknown as Internals;
	internals.connected = connected;
	internals.client = { ...internals.client, ...stub };
	return client;
}

function makeClient(transport: "stdio" | "http", extra: Record<string, unknown> = {}): MCPClient {
	return new MCPClient({ name: "stub", transport, ...extra } as never);
}

describe("MCPClient.connect transport validation", () => {
	it("throws when stdio transport has no command", async () => {
		const client = makeClient("stdio");
		await expect(client.connect()).rejects.toThrow("requires a command for stdio transport");
	});

	it("throws when http transport has no url", async () => {
		const client = makeClient("http");
		await expect(client.connect()).rejects.toThrow("requires a url for http transport");
	});

	it("connects over stdio via the stubbed SDK client and flips isConnected", async () => {
		const client = makeClient("stdio", { command: "true", args: ["--x"] });
		let connectArg: unknown;
		patch(
			client,
			{
				connect: async (t: unknown) => {
					connectArg = t;
				},
			},
			false,
		);
		expect(client.isConnected()).toBe(false);
		await client.connect();
		expect(client.isConnected()).toBe(true);
		// A StdioClientTransport was constructed and handed to the SDK client.
		expect(connectArg).toBeDefined();
	});

	it("forwards the stdio env map to the transport", async () => {
		const client = makeClient("stdio", {
			command: "true",
			env: { MCP_TOKEN: "secret", PATH: "/custom/bin" },
		});
		let connectArg: unknown;
		patch(
			client,
			{
				connect: async (t: unknown) => {
					connectArg = t;
				},
			},
			false,
		);
		await client.connect();
		const params = (connectArg as { _serverParams: { env?: Record<string, string> } })
			._serverParams;
		expect(params.env).toEqual({ MCP_TOKEN: "secret", PATH: "/custom/bin" });
	});

	it("leaves the stdio env unset when the config has none", async () => {
		const client = makeClient("stdio", { command: "true" });
		let connectArg: unknown;
		patch(
			client,
			{
				connect: async (t: unknown) => {
					connectArg = t;
				},
			},
			false,
		);
		await client.connect();
		const params = (connectArg as { _serverParams: { env?: Record<string, string> } })
			._serverParams;
		expect(params.env).toBeUndefined();
	});

	it("connects over http via the stubbed SDK client", async () => {
		const client = makeClient("http", {
			url: "https://example.test/mcp",
			headers: { authorization: "Bearer x" },
		});
		patch(client, { connect: async () => {} }, false);
		await client.connect();
		expect(client.isConnected()).toBe(true);
	});
});

describe("MCPClient.disconnect", () => {
	it("closes the SDK client and flips connected to false", async () => {
		const client = makeClient("stdio", { command: "true" });
		let closed = false;
		patch(client, {
			close: async () => {
				closed = true;
			},
		});
		await client.disconnect();
		expect(closed).toBe(true);
		expect(client.isConnected()).toBe(false);
	});

	it("disconnect is a no-op when not connected", async () => {
		const client = makeClient("stdio", { command: "true" });
		let closed = false;
		patch(
			client,
			{
				close: async () => {
					closed = true;
				},
			},
			false,
		);
		await client.disconnect();
		expect(closed).toBe(false);
	});
});

describe("MCPClient not-connected guards", () => {
	it("listTools/listResources/listPrompts/callTool throw when not connected", async () => {
		const client = makeClient("stdio", { command: "true" });
		patch(client, {}, false);
		await expect(client.listTools()).rejects.toThrow("not connected");
		await expect(client.listResources()).rejects.toThrow("not connected");
		await expect(client.listPrompts()).rejects.toThrow("not connected");
		await expect(client.readResource("mem://x")).rejects.toThrow("not connected");
		await expect(client.invokePrompt("p", {})).rejects.toThrow("not connected");
	});
});

describe("MCPClient list methods", () => {
	it("listTools returns the SDK tools array", async () => {
		const client = makeClient("stdio", { command: "true" });
		patch(client, { listTools: async () => ({ tools: [{ name: "t1" }, { name: "t2" }] }) });
		const tools = await client.listTools();
		expect(tools).toHaveLength(2);
		expect(tools[0].name).toBe("t1");
	});

	it("listResources returns the SDK resources array", async () => {
		const client = makeClient("stdio", { command: "true" });
		patch(client, { listResources: async () => ({ resources: [{ uri: "mem://a" }] }) });
		const resources = await client.listResources();
		expect(resources).toHaveLength(1);
		expect(resources[0].uri).toBe("mem://a");
	});

	it("listResources follows nextCursor across pages and reports a complete listing", async () => {
		const client = makeClient("stdio", { command: "true" });
		const pages: Record<string, { resources: Array<{ uri: string }>; nextCursor?: string }> = {
			"": { resources: [{ uri: "mem://a" }], nextCursor: "p2" },
			p2: { resources: [{ uri: "mem://b" }] },
		};
		patch(client, {
			listResources: async (params?: { cursor?: string }) => pages[params?.cursor ?? ""],
		});
		const listing = await client.listResourcesWithStatus();
		expect(listing.resources.map((r) => r.uri)).toEqual(["mem://a", "mem://b"]);
		expect(listing.truncated).toBe(false);
	});

	it("listResources stops on a repeated nextCursor and flags the listing as truncated", async () => {
		const client = makeClient("stdio", { command: "true" });
		let calls = 0;
		patch(client, {
			listResources: async () => {
				calls++;
				return { resources: [{ uri: `mem://${calls}` }], nextCursor: "same" };
			},
		});
		const listing = await client.listResourcesWithStatus();
		expect(calls).toBe(2);
		expect(listing.resources).toHaveLength(2);
		expect(listing.truncated).toBe(true);
		expect(listing.reason).toBe("repeated_cursor");
		// The array-returning API still works for existing callers.
		expect(await client.listResources()).toHaveLength(2);
	});

	it("listResources flags the page ceiling when nextCursor never runs out", async () => {
		const client = makeClient("stdio", { command: "true" });
		let calls = 0;
		patch(client, {
			listResources: async () => {
				calls++;
				return { resources: [], nextCursor: `c${calls}` };
			},
		});
		const listing = await client.listResourcesWithStatus();
		expect(listing.truncated).toBe(true);
		expect(listing.reason).toBe("page_limit");
		expect(calls).toBe(200);
	});

	it("listPrompts returns the SDK prompts array", async () => {
		const client = makeClient("stdio", { command: "true" });
		patch(client, { listPrompts: async () => ({ prompts: [{ name: "greet" }] }) });
		const prompts = await client.listPrompts();
		expect(prompts).toHaveLength(1);
		expect(prompts[0].name).toBe("greet");
	});
});

describe("MCPClient.readResource", () => {
	it("returns text content with isBinary false", async () => {
		const client = makeClient("stdio", { command: "true" });
		patch(client, {
			readResource: async () => ({
				contents: [{ uri: "mem://doc", mimeType: "text/plain", text: "hello" }],
			}),
		});
		const r = await client.readResource("mem://doc");
		expect(r.content).toBe("hello");
		expect(r.isBinary).toBe(false);
		expect(r.mimeType).toBe("text/plain");
	});

	it("returns blob content with isBinary true", async () => {
		const client = makeClient("stdio", { command: "true" });
		patch(client, {
			readResource: async () => ({
				contents: [{ uri: "mem://img", mimeType: "image/png", blob: "AAAA" }],
			}),
		});
		const r = await client.readResource("mem://img");
		expect(r.content).toBe("AAAA");
		expect(r.isBinary).toBe(true);
	});

	it("throws when no content is returned", async () => {
		const client = makeClient("stdio", { command: "true" });
		patch(client, { readResource: async () => ({ contents: [] }) });
		await expect(client.readResource("mem://empty")).rejects.toThrow("No content returned");
	});
});

describe("MCPClient.invokePrompt", () => {
	it("maps text, resource-text, resource-blob, and other content shapes", async () => {
		const client = makeClient("stdio", { command: "true" });
		patch(client, {
			getPrompt: async () => ({
				messages: [
					{ role: "user", content: { type: "text", text: "plain text" } },
					{ role: "user", content: { type: "resource", resource: { text: "embedded doc" } } },
					{
						role: "user",
						content: { type: "resource", resource: { mimeType: "image/png" } },
					},
					{ role: "assistant", content: { type: "image" } },
				],
			}),
		});
		const result = await client.invokePrompt("p", { a: "1" });
		expect(result.messages[0].content).toBe("plain text");
		expect(result.messages[1].content).toBe("embedded doc");
		expect(result.messages[2].content).toBe("[blob: image/png]");
		expect(result.messages[3].content).toBe("[image]");
	});
});

describe("MCPClient introspection accessors", () => {
	it("getConfig returns the server config", () => {
		const client = makeClient("http", { url: "https://x.test" });
		expect(client.getConfig().name).toBe("stub");
		expect(client.getConfig().transport).toBe("http");
	});

	it("getServerDescription / getServerInstructions read from the SDK client", () => {
		const client = makeClient("stdio", { command: "true" });
		patch(client, {
			getServerVersion: () => ({ name: "srv", version: "1.0", description: "a server" }),
			getInstructions: () => "do the thing",
		});
		expect(client.getServerDescription()).toBe("a server");
		expect(client.getServerInstructions()).toBe("do the thing");
	});

	it("getServerInfo returns name/title/version, or undefined when unavailable", () => {
		const withInfo = makeClient("stdio", { command: "true" });
		patch(withInfo, {
			getServerVersion: () => ({ name: "srv", title: "Server", version: "2.1" }),
		});
		expect(withInfo.getServerInfo()).toEqual({ name: "srv", title: "Server", version: "2.1" });

		const noInfo = makeClient("stdio", { command: "true" });
		patch(noInfo, { getServerVersion: () => undefined });
		expect(noInfo.getServerInfo()).toBeUndefined();
	});

	it("getServerCapabilities reads from the SDK client", () => {
		const client = makeClient("stdio", { command: "true" });
		patch(client, { getServerCapabilities: () => ({ prompts: {}, resources: {} }) });
		expect(client.getServerCapabilities()).toEqual({ prompts: {}, resources: {} });
	});
});
