/**
 * MCPClient pagination for tools/list + prompts/list (#518) and server
 * logging — notifications/message forwarding + logging/setLevel (#523).
 */

import { describe, expect, it } from "bun:test";
import { type Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";
import {
	forwardMcpLogMessage,
	MAX_LIST_ITEMS,
	MAX_LIST_PAGES,
	MCPClient,
	walkPaginatedList,
} from "../mcp-client";

type LogCall = { level: string; message: string; fields: Record<string, unknown> };

function recordingLogger() {
	const calls: LogCall[] = [];
	const rec = (level: string) => (message: string, fields?: Record<string, unknown>) => {
		calls.push({ level, message, fields: fields ?? {} });
	};
	return {
		calls,
		logger: {
			debug: rec("debug"),
			info: rec("info"),
			warn: rec("warn"),
			error: rec("error"),
			isLevelEnabled: () => true,
		},
	};
}

type Internals = { connected: boolean; client: Record<string, unknown> };

function stubbed(stub: Record<string, unknown>, logger?: ReturnType<typeof recordingLogger>) {
	const client = new MCPClient(
		{ name: "stub", transport: "stdio", command: "true" },
		logger ? { logger: logger.logger } : {},
	);
	const internals = client as unknown as Internals;
	internals.connected = true;
	internals.client = { ...internals.client, ...stub };
	return client;
}

describe("walkPaginatedList", () => {
	it("follows nextCursor across pages", async () => {
		const pages: Record<string, { items: number[]; nextCursor?: string }> = {
			"": { items: [1, 2], nextCursor: "a" },
			a: { items: [3], nextCursor: "b" },
			b: { items: [4] },
		};
		const seen: Array<string | undefined> = [];
		const listing = await walkPaginatedList("x/list", "s", async (cursor) => {
			seen.push(cursor);
			return pages[cursor ?? ""] as { items: number[]; nextCursor?: string };
		});
		expect(listing).toEqual({ items: [1, 2, 3, 4], truncated: false });
		expect(seen).toEqual([undefined, "a", "b"]);
	});

	it("stops on a repeated cursor", async () => {
		const { logger, calls } = recordingLogger();
		let n = 0;
		const listing = await walkPaginatedList(
			"x/list",
			"s",
			async () => {
				n++;
				return { items: [n], nextCursor: n === 1 ? "a" : "a" };
			},
			logger,
		);
		expect(listing.truncated).toBe(true);
		expect(listing.reason).toBe("repeated_cursor");
		expect(listing.items).toEqual([1, 2]);
		expect(calls.some((c) => c.level === "warn" && c.message.includes("repeated"))).toBe(true);
	});

	it("stops at the page ceiling", async () => {
		const { logger } = recordingLogger();
		let n = 0;
		const listing = await walkPaginatedList(
			"x/list",
			"s",
			async () => ({ items: [n], nextCursor: `c${++n}` }),
			logger,
		);
		expect(listing.reason).toBe("page_limit");
		expect(n).toBe(MAX_LIST_PAGES);
	});

	it("caps the item count and flags truncation only when more remained", async () => {
		const { logger } = recordingLogger();
		const exact = await walkPaginatedList(
			"x/list",
			"s",
			async () => ({ items: new Array(MAX_LIST_ITEMS).fill(0) }),
			logger,
		);
		expect(exact.truncated).toBe(false);

		const over = await walkPaginatedList(
			"x/list",
			"s",
			async () => ({ items: new Array(MAX_LIST_ITEMS + 5).fill(0), nextCursor: "more" }),
			logger,
		);
		expect(over.truncated).toBe(true);
		expect(over.reason).toBe("item_limit");
		expect(over.items).toHaveLength(MAX_LIST_ITEMS);
	});
});

describe("MCPClient.listTools / listPrompts pagination", () => {
	it("listTools walks every page", async () => {
		const cursors: unknown[] = [];
		const client = stubbed({
			listTools: async (params?: { cursor?: string }) => {
				cursors.push(params?.cursor);
				return params?.cursor
					? { tools: [{ name: "b" }] }
					: { tools: [{ name: "a" }], nextCursor: "p2" };
			},
		});
		const tools = await client.listTools();
		expect(tools.map((t) => t.name)).toEqual(["a", "b"]);
		expect(cursors).toEqual([undefined, "p2"]);
	});

	it("listToolsWithStatus reports a repeated cursor", async () => {
		const client = stubbed(
			{ listTools: async () => ({ tools: [{ name: "a" }], nextCursor: "same" }) },
			recordingLogger(),
		);
		const listing = await client.listToolsWithStatus();
		expect(listing.truncated).toBe(true);
		expect(listing.reason).toBe("repeated_cursor");
	});

	it("listPrompts walks every page and enforces the page ceiling", async () => {
		const client = stubbed({
			listPrompts: async (params?: { cursor?: string }) =>
				params?.cursor
					? { prompts: [{ name: "two" }] }
					: { prompts: [{ name: "one" }], nextCursor: "x" },
		});
		expect((await client.listPrompts()).map((p) => p.name)).toEqual(["one", "two"]);

		let n = 0;
		const looping = stubbed(
			{ listPrompts: async () => ({ prompts: [], nextCursor: `c${++n}` }) },
			recordingLogger(),
		);
		const listing = await looping.listPromptsWithStatus();
		expect(listing.reason).toBe("page_limit");
	});

	it("listResourcesWithStatus keeps its resource_limit reason", async () => {
		const client = stubbed(
			{
				listResources: async () => ({
					resources: new Array(MAX_LIST_ITEMS + 1).fill({ uri: "u", name: "n" }),
				}),
			},
			recordingLogger(),
		);
		const listing = await client.listResourcesWithStatus();
		expect(listing.reason).toBe("resource_limit");
		expect(listing.resources).toHaveLength(MAX_LIST_ITEMS);
	});
});

describe("forwardMcpLogMessage", () => {
	it("maps MCP severities onto logger levels with server tagging", () => {
		const { logger, calls } = recordingLogger();
		for (const level of ["debug", "info", "notice", "warning", "error", "critical", "alert"]) {
			forwardMcpLogMessage(logger, "srv", { level, logger: "db", data: { n: 1 } });
		}
		expect(calls.map((c) => c.level)).toEqual([
			"debug",
			"info",
			"info",
			"warn",
			"error",
			"error",
			"error",
		]);
		expect(calls[3]?.fields).toEqual({
			server: "srv",
			level: "warning",
			logger: "db",
			data: { n: 1 },
		});
	});

	it("omits a missing logger name and defaults a missing level to info", () => {
		const { logger, calls } = recordingLogger();
		forwardMcpLogMessage(logger, "srv", { data: "hi" });
		expect(calls).toEqual([
			{
				level: "info",
				message: "[mcp] server log",
				fields: { server: "srv", level: "info", data: "hi" },
			},
		]);
	});
});

/**
 * Connect the MCPClient's own SDK client (handlers installed by
 * createSdkClient) to an in-process McpServer over InMemoryTransport.
 */
async function connectInMemory(client: MCPClient, server: McpServer): Promise<void> {
	const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
	await server.connect(serverSide);
	const internals = client as unknown as { client: Client };
	await internals.client.connect(clientSide);
}

describe("MCPClient server logging (live SDK)", () => {
	it("forwards notifications/message into the structured logger", async () => {
		const rec = recordingLogger();
		const client = new MCPClient(
			{ name: "live", transport: "stdio", command: "true" },
			{
				logger: rec.logger,
			},
		);
		const server = new McpServer(
			{ name: "logger-server", version: "1.0.0" },
			{ capabilities: { logging: {} } },
		);
		await connectInMemory(client, server);
		await server.sendLoggingMessage({ level: "warning", logger: "worker", data: "disk low" });
		for (let i = 0; i < 20 && rec.calls.length === 0; i++) {
			await new Promise((r) => setTimeout(r, 5));
		}
		expect(rec.calls).toContainEqual({
			level: "warn",
			message: "[mcp] server log",
			fields: { server: "live", level: "warning", logger: "worker", data: "disk low" },
		});
		await server.close();
	});

	it("sends logging/setLevel after connect when configured and advertised", async () => {
		const rec = recordingLogger();
		const client = new MCPClient(
			{ name: "live", transport: "stdio", command: "true", log_level: "error" },
			{ logger: rec.logger },
		);
		const server = new McpServer(
			{ name: "logger-server", version: "1.0.0" },
			{ capabilities: { logging: {} } },
		);
		const levels: string[] = [];
		server.server.setRequestHandler("logging/setLevel", async (request) => {
			levels.push((request.params as { level: string }).level);
			return {};
		});
		await connectInMemory(client, server);
		await (client as unknown as { applyLogLevel(): Promise<void> }).applyLogLevel();
		expect(levels).toEqual(["error"]);
		await server.close();
	});

	it("connect() applies the configured level, skips servers without logging, and survives rejection", async () => {
		const setCalls: string[] = [];
		const make = (capabilities: Record<string, unknown> | undefined, reject = false) => {
			const rec = recordingLogger();
			const client = new MCPClient(
				{ name: "stub", transport: "stdio", command: "true", log_level: "debug" },
				{ logger: rec.logger },
			);
			(client as unknown as Internals).client = {
				...(client as unknown as Internals).client,
				connect: async () => {},
				getServerCapabilities: () => capabilities,
				setLoggingLevel: async (level: string) => {
					if (reject) throw new Error("nope");
					setCalls.push(level);
				},
			};
			return { client, rec };
		};

		const advertised = make({ logging: {} });
		await advertised.client.connect();
		expect(setCalls).toEqual(["debug"]);

		const silent = make({ tools: {} });
		await silent.client.connect();
		expect(setCalls).toEqual(["debug"]);

		const rejecting = make({ logging: {} }, true);
		await rejecting.client.connect();
		expect(rejecting.client.isConnected()).toBe(true);
		expect(rejecting.rec.calls.some((c) => c.message === "[mcp] logging/setLevel failed")).toBe(
			true,
		);
	});

	it("does not send logging/setLevel when no level is configured", async () => {
		let called = false;
		const client = new MCPClient({ name: "stub", transport: "stdio", command: "true" });
		(client as unknown as Internals).client = {
			...(client as unknown as Internals).client,
			connect: async () => {},
			getServerCapabilities: () => ({ logging: {} }),
			setLoggingLevel: async () => {
				called = true;
			},
		};
		await client.connect();
		expect(called).toBe(false);
	});
});
