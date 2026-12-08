/**
 * MCPClient MCP Roots support (#526): capability advertisement, `roots/list`
 * answered from config, and `notifications/roots/list_changed` on setRoots.
 * Driven against a live in-process McpServer over InMemoryTransport.
 */

import { describe, expect, it } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { type Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";
import { MCPClient, toMcpRoots } from "../mcp-client";

async function connect(client: MCPClient, server: McpServer): Promise<void> {
	const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
	await server.connect(serverSide);
	const internals = client as unknown as { client: Client; connected: boolean };
	await internals.client.connect(clientSide);
	internals.connected = true;
}

function makeServer(): McpServer {
	return new McpServer({ name: "fixture", version: "1.0.0" }, { capabilities: {} });
}

async function waitFor(predicate: () => boolean): Promise<void> {
	for (let i = 0; i < 50 && !predicate(); i++) await new Promise((r) => setTimeout(r, 5));
}

const rootA = join(tmpdir(), "roots-a");
const rootB = join(tmpdir(), "roots b#2");

describe("toMcpRoots", () => {
	it("encodes paths as file:// URIs named after the directory and dedupes", () => {
		const roots = toMcpRoots([rootA, rootB, rootA]);
		expect(roots).toEqual([
			{ uri: pathToFileURL(rootA).href, name: "roots-a" },
			{ uri: pathToFileURL(rootB).href, name: "roots b#2" },
		]);
		expect(roots[1]?.uri.startsWith("file://")).toBe(true);
		expect(roots[1]?.uri).toContain("roots%20b%232");
	});
});

describe("MCPClient roots (#526)", () => {
	it("does not advertise roots when the config leaves them unset", async () => {
		const server = makeServer();
		const client = new MCPClient({ name: "s", transport: "stdio", command: "true" });
		await connect(client, server);
		expect(client.advertisesRoots()).toBe(false);
		expect(server.server.getClientCapabilities()?.roots).toBeUndefined();
		await expect(client.setRoots([rootA])).rejects.toThrow("roots capability");
		await client.disconnect();
	});

	it("advertises roots.listChanged and answers roots/list from config", async () => {
		const server = makeServer();
		const client = new MCPClient({
			name: "s",
			transport: "stdio",
			command: "true",
			roots: [rootA],
		});
		await connect(client, server);
		expect(server.server.getClientCapabilities()?.roots).toEqual({ listChanged: true });
		const listed = await server.server.listRoots();
		expect(listed.roots).toEqual([{ uri: pathToFileURL(rootA).href, name: "roots-a" }]);
		await client.disconnect();
	});

	it("emits notifications/roots/list_changed when roots change, not when unchanged", async () => {
		const server = makeServer();
		let notifications = 0;
		server.server.setNotificationHandler("notifications/roots/list_changed", () => {
			notifications++;
		});
		const client = new MCPClient({
			name: "s",
			transport: "stdio",
			command: "true",
			roots: [rootA],
		});
		await connect(client, server);

		expect(await client.setRoots([rootA])).toBe(false);
		expect(await client.setRoots([rootA, rootB])).toBe(true);
		await waitFor(() => notifications === 1);
		expect(notifications).toBe(1);

		const listed = await server.server.listRoots();
		expect(listed.roots.map((r) => r.uri)).toEqual([
			pathToFileURL(rootA).href,
			pathToFileURL(rootB).href,
		]);
		expect(client.getConfig().roots).toEqual([rootA, rootB]);
		await client.disconnect();
	});

	it("updates roots without notifying while disconnected", async () => {
		const client = new MCPClient({ name: "s", transport: "stdio", command: "true", roots: [] });
		expect(await client.setRoots([rootA])).toBe(false);
		expect(client.getConfig().roots).toEqual([rootA]);
	});
});
