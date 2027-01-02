import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Client, Tool } from "@modelcontextprotocol/client";
import { get } from "svelte/store";
import { mcpAppHost } from "../mcp-app-store";
import {
	__resetMcpAppsForTests,
	connectMcpServers,
	initMcpApps,
	type McpAppServer,
	refreshMcpApps,
} from "../mcp-apps-bootstrap";

function fakeClient(tools: Tool[]): Client {
	return {
		listTools: async () => ({ tools }),
		callTool: async () => ({ content: [] }),
		getServerVersion: () => ({ name: "fake", version: "1.0.0" }),
	} as unknown as Client;
}

function tool(name: string, uiResourceUri?: string): Tool {
	return {
		name,
		inputSchema: { type: "object", properties: {} },
		...(uiResourceUri
			? { _meta: { "ui.resourceUri": uiResourceUri, ui: { resourceUri: uiResourceUri } } }
			: {}),
	} as unknown as Tool;
}

/** A tool with explicit `_meta.ui.visibility` (MCP Apps spec). */
function toolWithVisibility(name: string, visibility: Array<"model" | "app">): Tool {
	return {
		name,
		inputSchema: { type: "object", properties: {} },
		_meta: { ui: { visibility } },
	} as unknown as Tool;
}

describe("connectMcpServers", () => {
	it("connects to each server's same-origin proxy path and registers its tools", async () => {
		const servers: McpAppServer[] = [
			{ name: "excalidraw", transport: "http", proxyPath: "/api/mcp-apps/proxy/excalidraw" },
		];
		const calls: { url: string }[] = [];
		const host = await connectMcpServers(
			servers,
			async (url) => {
				calls.push({ url: url.href });
				return fakeClient([tool("create_view", "ui://excalidraw/app.html"), tool("plain")]);
			},
			"http://localhost:3001",
		);

		expect(calls).toHaveLength(1);
		expect(calls[0].url).toBe("http://localhost:3001/api/mcp-apps/proxy/excalidraw");
		expect(host.resolveByServerTool("excalidraw", "create_view")?.uiResourceUri).toBe(
			"ui://excalidraw/app.html",
		);
		expect(host.resolve("mcp__excalidraw__plain")?.uiResourceUri).toBeUndefined();
	});

	it("excludes app-only tools (_meta.ui.visibility=['app']) from the model-facing definitions", async () => {
		const servers: McpAppServer[] = [
			{ name: "excalidraw", transport: "http", proxyPath: "/api/mcp-apps/proxy/excalidraw" },
		];
		const host = await connectMcpServers(
			servers,
			async () =>
				fakeClient([
					tool("create_view", "ui://excalidraw/app.html"),
					toolWithVisibility("save_checkpoint", ["app"]),
					toolWithVisibility("read_checkpoint", ["app"]),
					toolWithVisibility("export_to_excalidraw", ["app"]),
					toolWithVisibility("explicit_model", ["model"]),
					toolWithVisibility("both", ["model", "app"]),
				]),
			"http://localhost:3001",
		);

		// create_view has no visibility (default ["model","app"] → visible);
		// explicit_model and both include "model" → visible; the three ["app"]
		// tools are widget-only and must never be offered to the model.
		const registered = [
			"create_view",
			"save_checkpoint",
			"read_checkpoint",
			"export_to_excalidraw",
			"explicit_model",
			"both",
		].filter((name) => host.resolveByServerTool("excalidraw", name));
		expect(registered).toEqual(["create_view", "explicit_model", "both"]);
	});

	it("does not pass auth headers from the browser (they are injected by the proxy)", async () => {
		const servers: McpAppServer[] = [
			{ name: "authed", transport: "http", proxyPath: "/api/mcp-apps/proxy/authed" },
		];
		let seenHeaders: Record<string, string> | undefined = { sentinel: "unset" };
		await connectMcpServers(
			servers,
			async (_url, headers) => {
				seenHeaders = headers;
				return fakeClient([tool("t")]);
			},
			"http://localhost:3001",
		);
		expect(seenHeaders).toBeUndefined();
	});

	it("skips a server that fails to connect and still registers the others", async () => {
		const servers: McpAppServer[] = [
			{ name: "down", transport: "http", proxyPath: "/api/mcp-apps/proxy/down" },
			{ name: "up", transport: "http", proxyPath: "/api/mcp-apps/proxy/up" },
		];
		const host = await connectMcpServers(
			servers,
			async (url) => {
				if (url.href.includes("down")) throw new Error("ECONNREFUSED");
				return fakeClient([tool("ok")]);
			},
			"http://localhost:3001",
		);
		expect(host.resolve("mcp__up__ok")?.serverName).toBe("up");
		expect(host.resolveByServerTool("down", "ok")).toBeUndefined();
	});

	it("returns an empty host when every server fails", async () => {
		const servers: McpAppServer[] = [
			{ name: "a", transport: "http", proxyPath: "/api/mcp-apps/proxy/a" },
		];
		const host = await connectMcpServers(
			servers,
			async () => {
				throw new Error("nope");
			},
			"http://localhost:3001",
		);
		expect(host.resolveByServerTool("a", "t")).toBeUndefined();
	});

	it("returns an empty host for an empty server list without connecting", async () => {
		let connectCalls = 0;
		const host = await connectMcpServers(
			[],
			async () => {
				connectCalls++;
				return fakeClient([]);
			},
			"http://localhost:3001",
		);
		expect(connectCalls).toBe(0);
		expect(host.resolveByServerTool("fake", "t")).toBeUndefined();
	});
});

// initMcpApps runs the first refresh at startup and short-circuits after;
// refreshMcpApps re-runs discovery against the live list (#1118).
describe("initMcpApps", () => {
	const realFetch = globalThis.fetch;

	beforeEach(() => __resetMcpAppsForTests());
	afterEach(() => {
		globalThis.fetch = realFetch;
		__resetMcpAppsForTests();
	});

	it("fetches the server list over the web API and leaves no host when every connect fails", async () => {
		let listed = 0;
		globalThis.fetch = (async (input: unknown) => {
			const url = String(input);
			if (url.includes("/api/mcp-apps") && !url.includes("/proxy/")) {
				listed++;
				return new Response(
					JSON.stringify({
						servers: [{ name: "demo", transport: "http", proxyPath: "/api/mcp-apps/proxy/demo" }],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			// The in-page MCP connect attempt hits fetch too; fail it.
			return new Response("no", { status: 502 });
		}) as unknown as typeof fetch;

		const host = await initMcpApps();
		expect(listed).toBe(1);
		expect(host).toBeNull();
		expect(get(mcpAppHost)).toBeNull();
	});

	it("is idempotent — a later call short-circuits to null without fetching", async () => {
		await initMcpApps(async () => []);
		let called = false;
		const host = await initMcpApps(async () => {
			called = true;
			return [];
		});
		expect(host).toBeNull();
		expect(called).toBe(false);
	});
});

describe("refreshMcpApps", () => {
	beforeEach(() => __resetMcpAppsForTests());
	afterEach(() => __resetMcpAppsForTests());

	const server = (name: string): McpAppServer => ({
		name,
		transport: "http",
		proxyPath: `/api/mcp-apps/proxy/site/${name}`,
	});
	const origin = "http://localhost:3001";

	/** Connector that fails for names in `down` and counts connects per name. */
	function connector(down: Set<string>, closed: string[] = []) {
		const connects = new Map<string, number>();
		const connect = async (url: URL) => {
			const name = url.pathname.split("/").pop() ?? "";
			connects.set(name, (connects.get(name) ?? 0) + 1);
			if (down.has(name)) throw new Error("ECONNREFUSED");
			return {
				...fakeClient([tool("show", `ui://${name}/app.html`)]),
				close: async () => {
					closed.push(name);
				},
			} as unknown as Client;
		};
		return { connect, connects };
	}

	it("does not latch a failed initial list fetch; a later refresh connects the server", async () => {
		const { connect, connects } = connector(new Set());
		const first = await initMcpApps(async () => {
			throw new Error("502");
		}, connect);
		expect(first).toBeNull();
		expect(connects.size).toBe(0);

		const host = await refreshMcpApps(async () => [server("draw")], connect, origin);
		expect(host?.resolveByServerTool("draw", "show")).toBeDefined();
		expect(get(mcpAppHost)).toBe(host);
	});

	it("retries a server whose initial connect failed", async () => {
		const down = new Set(["draw"]);
		const { connect, connects } = connector(down);
		const list = async () => [server("draw")];
		expect(await refreshMcpApps(list, connect, origin)).toBeNull();
		expect(get(mcpAppHost)).toBeNull();

		down.clear();
		const host = await refreshMcpApps(list, connect, origin);
		expect(connects.get("draw")).toBe(2);
		expect(host?.resolveByServerTool("draw", "show")).toBeDefined();
	});

	it("connects a server added after bootstrap without reconnecting existing ones", async () => {
		const { connect, connects } = connector(new Set());
		const before = await refreshMcpApps(async () => [server("draw")], connect, origin);
		const drawReg = before?.resolveByServerTool("draw", "show");
		expect(drawReg).toBeDefined();

		const after = await refreshMcpApps(
			async () => [server("draw"), server("github")],
			connect,
			origin,
		);
		expect(connects.get("draw")).toBe(1);
		expect(connects.get("github")).toBe(1);
		expect(after?.resolveByServerTool("github", "show")).toBeDefined();
		// Same live client, one registration (no `_2` duplicate bound name).
		expect(after?.resolveByServerTool("draw", "show")?.client).toBe(drawReg?.client);
		expect(after?.resolve("mcp__draw__show")).toBeDefined();
		expect(after?.resolve("mcp__draw__show_2")).toBeUndefined();
	});

	it("keeps the published host when nothing changed", async () => {
		const { connect, connects } = connector(new Set());
		const list = async () => [server("draw")];
		const first = await refreshMcpApps(list, connect, origin);
		const second = await refreshMcpApps(list, connect, origin);
		expect(second).toBe(first);
		expect(connects.get("draw")).toBe(1);
	});

	it("closes and drops a server that was removed or disabled", async () => {
		const closed: string[] = [];
		const { connect } = connector(new Set(), closed);
		await refreshMcpApps(async () => [server("draw"), server("github")], connect, origin);

		const host = await refreshMcpApps(async () => [server("github")], connect, origin);
		expect(closed).toEqual(["draw"]);
		expect(host?.resolveByServerTool("draw", "show")).toBeUndefined();
		expect(host?.resolveByServerTool("github", "show")).toBeDefined();

		await refreshMcpApps(async () => [], connect, origin);
		expect(closed).toEqual(["draw", "github"]);
		expect(get(mcpAppHost)).toBeNull();
	});

	it("keeps the current host when the list fetch fails", async () => {
		const { connect } = connector(new Set());
		const host = await refreshMcpApps(async () => [server("draw")], connect, origin);
		const after = await refreshMcpApps(
			async () => {
				throw new Error("offline");
			},
			connect,
			origin,
		);
		expect(after).toBe(host);
		expect(get(mcpAppHost)).toBe(host);
	});

	it("coalesces calls made during a refresh into one more pass", async () => {
		const { connect } = connector(new Set());
		let fetches = 0;
		const list = async () => {
			fetches++;
			return [server("draw")];
		};
		await Promise.all([
			refreshMcpApps(list, connect, origin),
			refreshMcpApps(list, connect, origin),
			refreshMcpApps(list, connect, origin),
		]);
		expect(fetches).toBe(2);
	});
});
