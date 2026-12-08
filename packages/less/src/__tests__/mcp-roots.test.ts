/**
 * boundless MCP Roots support (#526): every server connection advertises
 * `roots.listChanged`, `roots/list` returns the workspace roots as file://
 * URIs, and setRoots emits `notifications/roots/list_changed` to running
 * servers. Driven against a live in-process McpServer over InMemoryTransport.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { type Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";
import type { McpServerConfig } from "../config";
import { AppLogger } from "../logging";
import { McpServerManager, type McpServerState, toMcpRoots } from "../mcp/manager";

type ManagerInternals = {
	createClient(config: McpServerConfig): Client;
	servers: Map<string, McpServerState>;
};

const config: McpServerConfig = {
	name: "fixture",
	transport: "stdio",
	command: "true",
	enabled: true,
};

async function attachServer(manager: McpServerManager): Promise<McpServer> {
	const internals = manager as unknown as ManagerInternals;
	const server = new McpServer({ name: "fixture", version: "1.0.0" }, { capabilities: {} });
	const client = internals.createClient(config);
	const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
	await server.connect(serverSide);
	await client.connect(clientSide);
	internals.servers.set(config.name, {
		config,
		status: "running",
		client,
		tools: [],
		error: null,
		transport: null,
	});
	return server;
}

async function waitFor(predicate: () => boolean): Promise<void> {
	for (let i = 0; i < 50 && !predicate(); i++) await new Promise((r) => setTimeout(r, 5));
}

describe("boundless MCP roots (#526)", () => {
	let testDir: string;
	let logger: AppLogger;
	let manager: McpServerManager;

	beforeEach(() => {
		testDir = join(tmpdir(), `boundless-mcp-roots-${randomBytes(4).toString("hex")}`);
		mkdirSync(testDir, { recursive: true });
		logger = new AppLogger(testDir);
	});

	afterEach(async () => {
		await manager?.terminateAll();
		try {
			logger.close();
			rmSync(testDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
		} catch {
			// Ignore cleanup errors
		}
	});

	it("toMcpRoots encodes file:// URIs named after the directory and dedupes", () => {
		const dir = join(testDir, "my work#1");
		expect(toMcpRoots([dir, dir])).toEqual([{ uri: pathToFileURL(dir).href, name: "my work#1" }]);
	});

	it("advertises roots.listChanged and answers roots/list with the workspace roots", async () => {
		manager = new McpServerManager(logger, { roots: [testDir] });
		const server = await attachServer(manager);
		expect(server.server.getClientCapabilities()?.roots).toEqual({ listChanged: true });
		const listed = await server.server.listRoots();
		expect(listed.roots).toEqual(toMcpRoots([testDir]));
		expect(listed.roots[0]?.uri.startsWith("file://")).toBe(true);
	});

	it("returns an empty list before any workspace root is set", async () => {
		manager = new McpServerManager(logger);
		const server = await attachServer(manager);
		expect((await server.server.listRoots()).roots).toEqual([]);
	});

	it("emits notifications/roots/list_changed on a root change, not on a no-op", async () => {
		manager = new McpServerManager(logger, { roots: [testDir] });
		const server = await attachServer(manager);
		let notifications = 0;
		server.server.setNotificationHandler("notifications/roots/list_changed", () => {
			notifications++;
		});

		expect(await manager.setRoots([testDir])).toEqual([]);
		const next = join(testDir, "other");
		expect(await manager.setRoots([next, testDir])).toEqual(["fixture"]);
		await waitFor(() => notifications === 1);
		expect(notifications).toBe(1);
		expect((await server.server.listRoots()).roots).toEqual(toMcpRoots([next, testDir]));
	});

	it("updates roots without notifying servers that are not running", async () => {
		manager = new McpServerManager(logger);
		expect(await manager.setRoots([testDir])).toEqual([]);
		expect(manager.getRoots()).toEqual(toMcpRoots([testDir]));
	});
});
