import { describe, expect, it } from "bun:test";
import { EXTENSION_ID } from "@modelcontextprotocol/ext-apps/server";
import type { CallToolResult, Tool } from "@modelcontextprotocol/server";
import {
	callToolResultToContent,
	MCP_APPS_HOST_EXTENSION,
	MCP_UI_EXTENSION_ID,
	McpAppHost,
	mcpToolName,
	mcpToolToDefinition,
	sanitizeNamePart,
} from "../mcp-app-host";

/** Minimal fake MCP client capturing the calls it receives. */
class FakeMcpClient {
	public calls: { name: string; arguments?: Record<string, unknown> }[] = [];
	constructor(
		private readonly result: CallToolResult | Error,
		private readonly serverName?: string,
	) {}
	getServerVersion() {
		return this.serverName ? { name: this.serverName, version: "1.0.0" } : undefined;
	}
	async callTool(params: { name: string; arguments?: Record<string, unknown> }) {
		this.calls.push(params);
		if (this.result instanceof Error) throw this.result;
		return this.result;
	}
}

function textTool(name: string, extra?: Partial<Tool>): Tool {
	return {
		name,
		description: `desc for ${name}`,
		inputSchema: { type: "object", properties: { x: { type: "string" } } },
		...extra,
	} as Tool;
}

function uiTool(name: string, resourceUri: string): Tool {
	return {
		name,
		description: `ui ${name}`,
		inputSchema: { type: "object", properties: {} },
		_meta: { "ui.resourceUri": resourceUri, ui: { resourceUri } },
	} as unknown as Tool;
}

function textResult(...texts: string[]): CallToolResult {
	return { content: texts.map((text) => ({ type: "text", text })) } as CallToolResult;
}

describe("sanitizeNamePart", () => {
	it("replaces wire-illegal characters with underscores", () => {
		expect(sanitizeNamePart("my server!")).toBe("my_server_");
		expect(sanitizeNamePart("create.view:1")).toBe("create_view_1");
	});
	it("leaves already-legal names untouched", () => {
		expect(sanitizeNamePart("create_view-2")).toBe("create_view-2");
	});
});

describe("MCP Apps host capability negotiation", () => {
	it("uses the package's canonical UI extension id", () => {
		// Pin our browser-safe literal to ext-apps' own constant so a package
		// rename breaks this test instead of silently breaking negotiation.
		expect(MCP_UI_EXTENSION_ID).toBe(EXTENSION_ID);
		expect(MCP_UI_EXTENSION_ID).toBe("io.modelcontextprotocol/ui");
	});

	it("advertises the UI host capability through an SDK client extension", async () => {
		// A server that gates UI bindings on capability negotiation (e.g.
		// github-mcp-server's clientSupportsUI) only emits them when the client
		// declares io.modelcontextprotocol/ui. The SDK 2.5 extension owns that
		// entry, so a hand-written duplicate under capabilities fails construction.
		expect(MCP_APPS_HOST_EXTENSION.id).toBe(MCP_UI_EXTENSION_ID);
		const { Client } = await import("@modelcontextprotocol/client");
		expect(
			() =>
				new Client(
					{ name: "t", version: "1" },
					{
						capabilities: { extensions: { [MCP_UI_EXTENSION_ID]: {} } },
						extensions: [MCP_APPS_HOST_EXTENSION],
					},
				),
		).toThrow();
	});
});

describe("mcpToolName", () => {
	it("namespaces server + tool under an mcp__ prefix", () => {
		expect(mcpToolName("excalidraw", "create_view")).toBe("mcp__excalidraw__create_view");
	});
	it("produces wire-legal output for messy inputs", () => {
		const name = mcpToolName("my server!", "do.it:now");
		expect(name).toMatch(/^[a-zA-Z0-9_-]+$/);
	});
});

describe("mcpToolToDefinition", () => {
	it("maps an MCP tool to a bound function ToolDefinition", () => {
		const def = mcpToolToDefinition("mcp__s__t", textTool("t"));
		expect(def.type).toBe("function");
		expect(def.function.name).toBe("mcp__s__t");
		expect(def.function.description).toBe("desc for t");
		expect(def.function.parameters).toEqual({
			type: "object",
			properties: { x: { type: "string" } },
		});
	});
	it("defaults description and parameters when absent", () => {
		const def = mcpToolToDefinition("mcp__s__t", { name: "t" } as Tool);
		expect(def.function.description).toBe("");
		expect(def.function.parameters).toEqual({ type: "object", properties: {} });
	});
});

describe("callToolResultToContent", () => {
	it("joins text blocks with newlines", () => {
		expect(callToolResultToContent(textResult("a", "b"))).toBe("a\nb");
	});
	it("summarizes non-text blocks", () => {
		const result = {
			content: [
				{ type: "text", text: "hello" },
				{ type: "image", data: "deadbeef", mimeType: "image/png" },
				{ type: "resource_link", uri: "file:///x" },
			],
		} as CallToolResult;
		const out = callToolResultToContent(result);
		expect(out).toContain("hello");
		expect(out).toContain("[image]");
		expect(out).toContain("file:///x");
	});
	it("falls back to structuredContent when there is no content", () => {
		const result = { content: [], structuredContent: { ok: true } } as unknown as CallToolResult;
		expect(callToolResultToContent(result)).toBe('{"ok":true}');
	});
});

describe("McpAppHost", () => {
	it("registers a server's tools and exposes namespaced definitions", () => {
		const host = new McpAppHost();
		const client = new FakeMcpClient(textResult("ok"));
		const defs = host.registerServer("excalidraw", client, [textTool("create_view")]);
		expect(defs).toHaveLength(1);
		expect(defs[0].function.name).toBe("mcp__excalidraw__create_view");
	});

	it("dedupes colliding bound names across servers", () => {
		const host = new McpAppHost();
		const names = [
			...host.registerServer("dup", new FakeMcpClient(textResult("a")), [textTool("tool")]),
			...host.registerServer("dup", new FakeMcpClient(textResult("b")), [textTool("tool")]),
		].map((d) => d.function.name);
		expect(new Set(names).size).toBe(names.length);
		expect(names).toHaveLength(2);
	});

	it("identifies UI-bearing tools via the ext-apps resource-uri binding", () => {
		const host = new McpAppHost();
		host.registerServer("excalidraw", new FakeMcpClient(textResult("x")), [
			uiTool("create_view", "ui://excalidraw/mcp-app.html"),
			textTool("plain"),
		]);
		expect(host.resolve("mcp__excalidraw__create_view")?.uiResourceUri).toBe(
			"ui://excalidraw/mcp-app.html",
		);
		expect(host.resolve("mcp__excalidraw__plain")?.uiResourceUri).toBeUndefined();
	});

	it("resolves the originating server + tool for a bound name", () => {
		const host = new McpAppHost();
		const client = new FakeMcpClient(textResult("x"));
		host.registerServer("excalidraw", client, [textTool("create_view")]);
		const reg = host.resolve("mcp__excalidraw__create_view");
		expect(reg?.serverName).toBe("excalidraw");
		expect(reg?.originalName).toBe("create_view");
		expect(reg?.client).toBe(client);
	});
});

describe("McpAppHost.resolveByServerTool", () => {
	// A host with one server "github" exposing a UI-bearing "get_me" and a plain
	// "list_issues" — mirrors how an MCP-App-bearing server is registered.
	function githubHost(): McpAppHost {
		const host = new McpAppHost();
		host.registerServer("github", new FakeMcpClient(textResult("ok")), [
			uiTool("get_me", "ui://github-mcp-server/get_me.html"),
			textTool("list_issues"),
		]);
		return host;
	}

	it("resolves a registration by its (server, tool) pair — the binding's shape", () => {
		const host = githubHost();
		const reg = host.resolveByServerTool("github", "get_me");
		expect(reg?.serverName).toBe("github");
		expect(reg?.originalName).toBe("get_me");
		expect(reg?.uiResourceUri).toBe("ui://github-mcp-server/get_me.html");
		expect(reg?.boundName).toBe("mcp__github__get_me");
	});

	it("resolves a non-UI tool too (the caller gates on the binding, not the host)", () => {
		const host = githubHost();
		const reg = host.resolveByServerTool("github", "list_issues");
		expect(reg?.originalName).toBe("list_issues");
		expect(reg?.uiResourceUri).toBeUndefined();
	});

	it("returns undefined when the browser never connected to that server/tool", () => {
		const host = githubHost();
		expect(host.resolveByServerTool("github", "no_such_tool")).toBeUndefined();
		expect(host.resolveByServerTool("nope", "get_me")).toBeUndefined();
	});
});

describe("connectToMcpServer", () => {
	it("connects a client over the given transport and negotiates server identity", async () => {
		const { connectToMcpServer } = await import("../mcp-app-host");
		const { McpServer, InMemoryTransport } = await import("@modelcontextprotocol/server");
		const { z } = await import("zod/v4");

		const server = new McpServer({ name: "fixture-server", version: "2.3.4" });
		server.registerTool(
			"echo",
			{ description: "echoes back", inputSchema: z.object({ msg: z.string() }) },
			async ({ msg }) => ({ content: [{ type: "text", text: String(msg) }] }),
		);
		const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
		await server.server.connect(serverTransport);

		// connectToMcpServer builds the Client, connects it over the injected
		// transport, and returns it ready to use — so the real handshake ran and
		// the server's identity + tools came back over the wire.
		const client = await connectToMcpServer(
			new URL("http://unused.example/mcp"),
			undefined,
			() => clientTransport as unknown as McpClientTransport,
		);
		try {
			expect(client.getServerVersion()).toMatchObject({ name: "fixture-server", version: "2.3.4" });
			const tools = await client.listTools();
			expect(tools.tools.map((t) => t.name)).toContain("echo");
			const result = await client.callTool({ name: "echo", arguments: { msg: "pong" } });
			expect(callToolResultToContent(result as CallToolResult)).toBe("pong");
		} finally {
			await client.close();
			await server.close();
		}
	});

	it("advertises the MCP Apps UI host capability to the server on connect", async () => {
		const { connectToMcpServer } = await import("../mcp-app-host");
		const { McpServer, InMemoryTransport } = await import("@modelcontextprotocol/server");

		const server = new McpServer({ name: "cap-probe", version: "1.0.0" });
		const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
		await server.server.connect(serverTransport);

		const client = await connectToMcpServer(
			new URL("http://unused.example/mcp"),
			{ authorization: "Bearer tok" },
			() => clientTransport as unknown as McpClientTransport,
		);
		try {
			// The server sees the client's declared capabilities after the handshake;
			// the UI extension is how a UI-capable client negotiates MCP Apps support.
			const caps = server.server.getClientCapabilities() as
				{ extensions?: Record<string, unknown> } | undefined;
			expect(caps?.extensions?.[MCP_UI_EXTENSION_ID]).toBeDefined();
		} finally {
			await client.close();
			await server.close();
		}
	});
});
