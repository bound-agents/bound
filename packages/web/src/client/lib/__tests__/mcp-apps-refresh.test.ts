import { afterEach, describe, expect, it } from "bun:test";
import { McpAppHost } from "../mcp-app-host";
import { unresolvedAppServers } from "../mcp-app-store";
import {
	__setMcpAppsRefreshForTests,
	requestMcpAppsRefresh,
	requestRefreshForUnknownServer,
	UNKNOWN_SERVER_RETRY_MS,
} from "../mcp-apps-refresh";

const bound = (server: string, tool = "show") => ({
	role: "tool_result",
	content: "ok",
	tool_name: `call-${server}`,
	metadata: { mcp_app: { server, tool, uiResourceUri: `ui://${server}/app.html` } },
});

describe("unresolvedAppServers", () => {
	it("names every bound server when no host is connected", () => {
		expect(unresolvedAppServers([bound("draw"), bound("draw"), bound("gh")], null)).toEqual([
			"draw",
			"gh",
		]);
	});

	it("skips servers the host resolves and rows without a binding", () => {
		const host = new McpAppHost();
		host.registerServer("draw", { callTool: async () => ({ content: [] }) }, [
			{ name: "show", inputSchema: { type: "object" } } as never,
		]);
		const plain = { role: "tool_result", content: "x", tool_name: "c" };
		expect(unresolvedAppServers([bound("draw"), bound("gh"), plain], host)).toEqual(["gh"]);
	});
});

describe("mcp-apps-refresh", () => {
	afterEach(() => __setMcpAppsRefreshForTests(null));

	it("requestMcpAppsRefresh runs the bootstrap refresh and swallows its failure", async () => {
		let calls = 0;
		__setMcpAppsRefreshForTests(async () => {
			calls++;
			throw new Error("boom");
		});
		await requestMcpAppsRefresh();
		expect(calls).toBe(1);
	});

	it("throttles on-demand refreshes per unknown server", async () => {
		let calls = 0;
		__setMcpAppsRefreshForTests(async () => {
			calls++;
		});
		expect(requestRefreshForUnknownServer("draw", 1000)).toBe(true);
		expect(requestRefreshForUnknownServer("draw", 2000)).toBe(false);
		expect(requestRefreshForUnknownServer("gh", 2000)).toBe(true);
		expect(requestRefreshForUnknownServer("draw", 1000 + UNKNOWN_SERVER_RETRY_MS)).toBe(true);
		await Promise.resolve();
		await Promise.resolve();
		await Promise.resolve();
		expect(calls).toBe(3);
	});
});
