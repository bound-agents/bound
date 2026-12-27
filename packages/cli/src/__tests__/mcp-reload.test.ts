import { afterEach, describe, expect, it } from "bun:test";
import type { MCPClient, MCPServerConfig, Tool } from "@bound/agent";
import { AuthChallengeRaisedError } from "@bound/agent";
import type { AppContext } from "@bound/core";
import type { Logger, McpConfig } from "@bound/shared";
import { TypedEventEmitter } from "@bound/shared";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import {
	connectConfiguredMcpServers,
	diffMcpConfigs,
	reconnectResolvedMcpServer,
	reloadMcpServers,
} from "../commands/start/mcp";

/**
 * Build a minimal MCPClient stand-in for reload tests.
 */
function makeMockClient(config: MCPServerConfig, tools: Tool[] = [], connected = true): MCPClient {
	return {
		getConfig: () => config,
		isConnected: () => connected,
		listTools: async () => tools,
		listResources: async () => [],
		listPrompts: async () => [],
		callTool: async (name: string, args: Record<string, unknown>) => ({
			content: `Tool ${name} called with args: ${JSON.stringify(args)}`,
			isError: false,
		}),
		readResource: async (uri: string) => ({ uri, content: `Content of ${uri}` }),
		invokePrompt: async () => ({ messages: [] }),
		connect: async () => {},
		disconnect: async () => {},
	} as unknown as MCPClient;
}

describe("diffMcpConfigs", () => {
	it("detects added servers", () => {
		const oldConfig: McpConfig = { servers: [] };
		const newConfig: McpConfig = {
			servers: [{ name: "new-server", transport: "stdio", command: "test" }],
		};

		const diff = diffMcpConfigs(oldConfig, newConfig);
		expect(diff.added).toHaveLength(1);
		expect(diff.added[0].name).toBe("new-server");
		expect(diff.removed).toHaveLength(0);
		expect(diff.changed).toHaveLength(0);
	});

	it("detects removed servers", () => {
		const oldConfig: McpConfig = {
			servers: [{ name: "old-server", transport: "stdio", command: "test" }],
		};
		const newConfig: McpConfig = { servers: [] };

		const diff = diffMcpConfigs(oldConfig, newConfig);
		expect(diff.added).toHaveLength(0);
		expect(diff.removed).toHaveLength(1);
		expect(diff.removed[0].name).toBe("old-server");
		expect(diff.changed).toHaveLength(0);
	});

	it("detects changed servers (command changed)", () => {
		const oldConfig: McpConfig = {
			servers: [{ name: "server", transport: "stdio", command: "old-cmd" }],
		};
		const newConfig: McpConfig = {
			servers: [{ name: "server", transport: "stdio", command: "new-cmd" }],
		};

		const diff = diffMcpConfigs(oldConfig, newConfig);
		expect(diff.added).toHaveLength(0);
		expect(diff.removed).toHaveLength(0);
		expect(diff.changed).toHaveLength(1);
		expect(diff.changed[0].name).toBe("server");
	});

	it("detects changed servers (url changed for http)", () => {
		const oldConfig: McpConfig = {
			servers: [{ name: "server", transport: "http", url: "https://old.example.com" }],
		};
		const newConfig: McpConfig = {
			servers: [{ name: "server", transport: "http", url: "https://new.example.com" }],
		};

		const diff = diffMcpConfigs(oldConfig, newConfig);
		expect(diff.changed).toHaveLength(1);
	});

	it("detects changed servers (allow_tools changed)", () => {
		const oldConfig: McpConfig = {
			servers: [{ name: "server", transport: "stdio", command: "cmd", allow_tools: ["tool1"] }],
		};
		const newConfig: McpConfig = {
			servers: [
				{
					name: "server",
					transport: "stdio",
					command: "cmd",
					allow_tools: ["tool1", "tool2"],
				},
			],
		};

		const diff = diffMcpConfigs(oldConfig, newConfig);
		expect(diff.changed).toHaveLength(1);
	});

	it("reports unchanged servers as unchanged", () => {
		const serverCfg = { name: "server", transport: "stdio" as const, command: "cmd" };
		const oldConfig: McpConfig = { servers: [serverCfg] };
		const newConfig: McpConfig = { servers: [{ ...serverCfg }] };

		const diff = diffMcpConfigs(oldConfig, newConfig);
		expect(diff.added).toHaveLength(0);
		expect(diff.removed).toHaveLength(0);
		expect(diff.changed).toHaveLength(0);
	});

	it("handles mixed add/remove/change", () => {
		const oldConfig: McpConfig = {
			servers: [
				{ name: "keep-same", transport: "stdio", command: "cmd" },
				{ name: "will-change", transport: "stdio", command: "old-cmd" },
				{ name: "will-remove", transport: "stdio", command: "cmd" },
			],
		};
		const newConfig: McpConfig = {
			servers: [
				{ name: "keep-same", transport: "stdio", command: "cmd" },
				{ name: "will-change", transport: "stdio", command: "new-cmd" },
				{ name: "will-add", transport: "http", url: "https://new.example.com" },
			],
		};

		const diff = diffMcpConfigs(oldConfig, newConfig);
		expect(diff.added).toHaveLength(1);
		expect(diff.added[0].name).toBe("will-add");
		expect(diff.removed).toHaveLength(1);
		expect(diff.removed[0].name).toBe("will-remove");
		expect(diff.changed).toHaveLength(1);
		expect(diff.changed[0].name).toBe("will-change");
	});
});

describe("connectConfiguredMcpServers", () => {
	it("connects configured servers concurrently and preserves config order in the map", async () => {
		const logger = createMockLogger();
		let inFlight = 0;
		let maxInFlight = 0;

		const configs: MCPServerConfig[] = [
			{ name: "slow", transport: "stdio", command: "slow" },
			{ name: "fast", transport: "stdio", command: "fast" },
		];

		const clientsByName = new Map<string, MCPClient>();
		const createClient = (config: MCPServerConfig): MCPClient => {
			const delayMs = config.name === "slow" ? 30 : 5;
			const client = {
				...makeMockClient(config, [{ name: `${config.name}_tool` } as Tool], false),
				isConnected: () => true,
				connect: async () => {
					inFlight++;
					maxInFlight = Math.max(maxInFlight, inFlight);
					await new Promise((resolve) => setTimeout(resolve, delayMs));
					inFlight--;
				},
			} as unknown as MCPClient;
			clientsByName.set(config.name, client);
			return client;
		};

		const clients = await connectConfiguredMcpServers(configs, logger, createClient);

		expect(maxInFlight).toBe(2);
		expect([...clients.keys()]).toEqual(["slow", "fast"]);
		expect(clients.get("slow")).toBe(clientsByName.get("slow"));
		expect(clients.get("fast")).toBe(clientsByName.get("fast"));
	});
});

// Helpers for reloadMcpServers tests
function createMockLogger(): Logger {
	return { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
}

function createMockAppContext() {
	const { applySchema, createDatabase } = require("@bound/core") as typeof import("@bound/core");
	const db = createDatabase(":memory:");
	applySchema(db);

	const siteId = "test-site";
	// Create host row so updateHostMCPInfo can update it
	db.run("INSERT INTO hosts (site_id, host_name, modified_at, deleted) VALUES (?, ?, ?, ?)", [
		siteId,
		"test-host",
		new Date().toISOString(),
		0,
	]);

	const logger = createMockLogger();
	const eventBus = new TypedEventEmitter();
	return {
		appContext: {
			db,
			config: {},
			optionalConfig: {},
			eventBus,
			logger,
			siteId,
			hostName: "test-host",
		},
		cleanup: () => db.close(),
	};
}

describe("reloadMcpServers", () => {
	it("adds new servers to the client map", async () => {
		const { appContext, cleanup } = createMockAppContext();
		const mcpClientsMap = new Map<string, MCPClient>();
		const mcpServerNames = new Set<string>();
		const confirmGates = new Map<string, string[]>();

		// MCPClient constructor creates real connections, so adding a server with
		// a fake command will fail. We test that the failure is reported correctly.
		const oldConfig: McpConfig = { servers: [] };
		const newConfig: McpConfig = {
			servers: [{ name: "new-server", transport: "stdio", command: "echo" }],
		};

		const result = await reloadMcpServers({
			appContext: appContext as unknown as AppContext,
			mcpClientsMap,
			mcpServerNames,
			confirmGates,
			sandbox: null, // no sandbox — just tests map mutation
			commandContext: {
				db: appContext.db,
				siteId: appContext.siteId,
				eventBus: appContext.eventBus,
				logger: appContext.logger,
				mcpClients: mcpClientsMap,
			},
			oldConfig,
			newConfig,
		});

		// Connection will fail (no real server), so it ends up in failed
		expect(result.failed).toContain("new-server");
		expect(result.added).toHaveLength(0); // failed, not added
		cleanup();
	});

	it("removes servers from the client map", async () => {
		const { appContext, cleanup } = createMockAppContext();
		const existingClient = makeMockClient(
			{ name: "old-server", transport: "stdio", command: "test" },
			[],
		);

		const mcpClientsMap = new Map<string, MCPClient>([["old-server", existingClient]]);
		const mcpServerNames = new Set(["old-server"]);
		const confirmGates = new Map<string, string[]>();

		const oldConfig: McpConfig = {
			servers: [{ name: "old-server", transport: "stdio", command: "test" }],
		};
		const newConfig: McpConfig = { servers: [] };

		const result = await reloadMcpServers({
			appContext: appContext as unknown as AppContext,
			mcpClientsMap,
			mcpServerNames,
			confirmGates,
			sandbox: null,
			commandContext: {
				db: appContext.db,
				siteId: appContext.siteId,
				eventBus: appContext.eventBus,
				logger: appContext.logger,
				mcpClients: mcpClientsMap,
			},
			oldConfig,
			newConfig,
		});

		expect(result.removed).toEqual(["old-server"]);
		expect(mcpClientsMap.has("old-server")).toBe(false);
		expect(mcpServerNames.has("old-server")).toBe(false);
		cleanup();
	});

	it("returns no-op result when configs are identical", async () => {
		const { appContext, cleanup } = createMockAppContext();
		const mcpClientsMap = new Map<string, MCPClient>();
		const mcpServerNames = new Set<string>();
		const confirmGates = new Map<string, string[]>();

		const config: McpConfig = {
			servers: [{ name: "server", transport: "stdio", command: "test" }],
		};

		const result = await reloadMcpServers({
			appContext: appContext as unknown as AppContext,
			mcpClientsMap,
			mcpServerNames,
			confirmGates,
			sandbox: null,
			commandContext: {
				db: appContext.db,
				siteId: appContext.siteId,
				eventBus: appContext.eventBus,
				logger: appContext.logger,
				mcpClients: mcpClientsMap,
			},
			oldConfig: config,
			newConfig: { ...config, servers: [...config.servers] },
		});

		expect(result.added).toHaveLength(0);
		expect(result.removed).toHaveLength(0);
		expect(result.changed).toHaveLength(0);
		expect(result.failed).toHaveLength(0);
		cleanup();
	});

	it("disconnects changed servers before reconnecting", async () => {
		const { appContext, cleanup } = createMockAppContext();
		let disconnectCalled = false;
		const existingClient = {
			...makeMockClient({ name: "server", transport: "stdio", command: "old" }),
			disconnect: async () => {
				disconnectCalled = true;
			},
		} as unknown as MCPClient;

		const mcpClientsMap = new Map<string, MCPClient>([["server", existingClient]]);
		const mcpServerNames = new Set(["server"]);
		const confirmGates = new Map<string, string[]>();

		const oldConfig: McpConfig = {
			servers: [{ name: "server", transport: "stdio", command: "old" }],
		};
		const newConfig: McpConfig = {
			servers: [{ name: "server", transport: "stdio", command: "new" }],
		};

		await reloadMcpServers({
			appContext: appContext as unknown as AppContext,
			mcpClientsMap,
			mcpServerNames,
			confirmGates,
			sandbox: null,
			commandContext: {
				db: appContext.db,
				siteId: appContext.siteId,
				eventBus: appContext.eventBus,
				logger: appContext.logger,
				mcpClients: mcpClientsMap,
			},
			oldConfig,
			newConfig,
		});

		expect(disconnectCalled).toBe(true);
		cleanup();
	});

	it("updates confirm gates on reload", async () => {
		const { appContext, cleanup } = createMockAppContext();
		const existingClient = makeMockClient({ name: "server", transport: "stdio", command: "test" });
		const mcpClientsMap = new Map<string, MCPClient>([["server", existingClient]]);
		const mcpServerNames = new Set(["server"]);
		const confirmGates = new Map([["server", ["old-tool"]]]);

		const oldConfig: McpConfig = {
			servers: [
				{
					name: "server",
					transport: "stdio",
					command: "test",
					confirm: ["old-tool"],
				},
			],
		};
		const newConfig: McpConfig = { servers: [] };

		await reloadMcpServers({
			appContext: appContext as unknown as AppContext,
			mcpClientsMap,
			mcpServerNames,
			confirmGates,
			sandbox: null,
			commandContext: {
				db: appContext.db,
				siteId: appContext.siteId,
				eventBus: appContext.eventBus,
				logger: appContext.logger,
				mcpClients: mcpClientsMap,
			},
			oldConfig,
			newConfig,
		});

		expect(confirmGates.has("server")).toBe(false);
		cleanup();
	});

	// R-MO13: a connect-time 401 from an oauth-configured server on the RELOAD path
	// must raise a challenge and leave the server reconnectable, NOT dead-fail like a
	// plain connect error. The reload path must thread the same provideAuth hook the
	// startup path uses so the oauth provider is stamped as authProvider before
	// connect (bound-agents/bound MCP OAuth RFC, slice 3.5 wiring parity).
	it("raises a challenge instead of dead-failing an oauth server whose connect 401s", async () => {
		const { appContext, cleanup } = createMockAppContext();
		const mcpClientsMap = new Map<string, MCPClient>();
		const mcpServerNames = new Set<string>();
		const confirmGates = new Map<string, string[]>();

		const oldConfig: McpConfig = { servers: [] };
		const newConfig: McpConfig = {
			servers: [
				{
					name: "oauth-server",
					transport: "http",
					url: "https://mcp.example.com/mcp",
					auth: { type: "oauth" },
				},
			],
		};

		// The provideAuth hook stands in for mcpOAuth.providerFor: it marks the
		// server oauth-configured. The mock client's connect() throws the typed
		// AuthChallengeRaisedError the real provider throws from
		// redirectToAuthorization on a connect-time 401.
		let provideAuthCalled = false;
		const provideAuth = (server: MCPServerConfig): MCPServerConfig => {
			provideAuthCalled = true;
			return { ...server, authProvider: {} as never };
		};

		const result = await reloadMcpServers({
			appContext: appContext as unknown as AppContext,
			mcpClientsMap,
			mcpServerNames,
			confirmGates,
			sandbox: null,
			commandContext: {
				db: appContext.db,
				siteId: appContext.siteId,
				eventBus: appContext.eventBus,
				logger: appContext.logger,
				mcpClients: mcpClientsMap,
			},
			oldConfig,
			newConfig,
			provideAuth,
			createClient: (config) =>
				({
					...makeMockClient(config, [], false),
					connect: async () => {
						throw new AuthChallengeRaisedError(
							"challenge-abc",
							"Authorization required for oauth-server. Run `bound login oauth-server`.",
						);
					},
				}) as unknown as MCPClient,
		});

		// The hook was threaded through (regression guard for the missing-arg bug).
		expect(provideAuthCalled).toBe(true);
		// A raised challenge is NOT a failed connect: the server is pending auth,
		// reconnectable once consent resolves (R-MO13b).
		expect(result.failed).not.toContain("oauth-server");
		expect(result.added).not.toContain("oauth-server");
		cleanup();
	});

	// A plain (non-oauth) connect failure still lands in `failed` — the
	// pending-auth classification must not swallow ordinary connect errors.
	it("still reports a non-oauth connect failure as failed", async () => {
		const { appContext, cleanup } = createMockAppContext();
		const mcpClientsMap = new Map<string, MCPClient>();
		const mcpServerNames = new Set<string>();
		const confirmGates = new Map<string, string[]>();

		const oldConfig: McpConfig = { servers: [] };
		const newConfig: McpConfig = {
			servers: [{ name: "broken", transport: "stdio", command: "nope" }],
		};

		const result = await reloadMcpServers({
			appContext: appContext as unknown as AppContext,
			mcpClientsMap,
			mcpServerNames,
			confirmGates,
			sandbox: null,
			commandContext: {
				db: appContext.db,
				siteId: appContext.siteId,
				eventBus: appContext.eventBus,
				logger: appContext.logger,
				mcpClients: mcpClientsMap,
			},
			oldConfig,
			newConfig,
			createClient: (config) =>
				({
					...makeMockClient(config, [], false),
					connect: async () => {
						throw new Error("connection refused");
					},
				}) as unknown as MCPClient,
		});

		expect(result.failed).toContain("broken");
		cleanup();
	});

	// #526: a reload that changes only `roots` on a client advertising the roots
	// capability updates in place (notifications/roots/list_changed), no reconnect.
	it("updates roots in place without reconnecting when only roots changed", async () => {
		const { appContext, cleanup } = createMockAppContext();
		const oldServer = {
			name: "fs",
			transport: "stdio" as const,
			command: "cmd",
			roots: ["/workspace/a"],
		};
		const setRootsCalls: string[][] = [];
		let disconnects = 0;
		const existing = {
			...makeMockClient(oldServer),
			advertisesRoots: () => true,
			setRoots: async (roots: string[]) => {
				setRootsCalls.push(roots);
				return true;
			},
			disconnect: async () => {
				disconnects++;
			},
		} as unknown as MCPClient;
		const mcpClientsMap = new Map<string, MCPClient>([["fs", existing]]);
		const mcpServerNames = new Set<string>(["fs"]);
		const confirmGates = new Map<string, string[]>();
		let created = 0;

		const result = await reloadMcpServers({
			appContext: appContext as unknown as AppContext,
			mcpClientsMap,
			mcpServerNames,
			confirmGates,
			sandbox: null,
			commandContext: {
				db: appContext.db,
				siteId: appContext.siteId,
				eventBus: appContext.eventBus,
				logger: appContext.logger,
				mcpClients: mcpClientsMap,
			},
			oldConfig: { servers: [oldServer] },
			newConfig: { servers: [{ ...oldServer, roots: ["/workspace/a", "/workspace/b"] }] },
			createClient: (config) => {
				created++;
				return makeMockClient(config);
			},
		});

		expect(setRootsCalls).toEqual([["/workspace/a", "/workspace/b"]]);
		expect(disconnects).toBe(0);
		expect(created).toBe(0);
		expect(mcpClientsMap.get("fs")).toBe(existing);
		expect(result.changed).toEqual(["fs"]);
		cleanup();
	});

	it("reconnects when roots change alongside another field", async () => {
		const { appContext, cleanup } = createMockAppContext();
		const oldServer = { name: "fs", transport: "stdio" as const, command: "cmd", roots: ["/a"] };
		let setRootsCalled = false;
		const existing = {
			...makeMockClient(oldServer),
			advertisesRoots: () => true,
			setRoots: async () => {
				setRootsCalled = true;
				return true;
			},
		} as unknown as MCPClient;
		const mcpClientsMap = new Map<string, MCPClient>([["fs", existing]]);
		let created = 0;

		await reloadMcpServers({
			appContext: appContext as unknown as AppContext,
			mcpClientsMap,
			mcpServerNames: new Set(["fs"]),
			confirmGates: new Map(),
			sandbox: null,
			commandContext: {
				db: appContext.db,
				siteId: appContext.siteId,
				eventBus: appContext.eventBus,
				logger: appContext.logger,
				mcpClients: mcpClientsMap,
			},
			oldConfig: { servers: [oldServer] },
			newConfig: { servers: [{ ...oldServer, command: "cmd2", roots: ["/b"] }] },
			createClient: (config) => {
				created++;
				return {
					...makeMockClient(config),
					getServerDescription: () => undefined,
					getServerInstructions: () => undefined,
				} as unknown as MCPClient;
			},
		});

		expect(setRootsCalled).toBe(false);
		expect(created).toBe(1);
		cleanup();
	});
});

describe("reconnectResolvedMcpServer (R-MO13b + §7 smoke 2026-10-10)", () => {
	// A resolved OAuth grant must reconnect the parked client IN PLACE and refresh
	// the capability surface — re-list tools, re-register sandbox commands, and
	// rewrite hosts.mcp_capabilities — so the web UI Connections view and the
	// sandbox see the server's tools WITHOUT a daemon restart. Reconnect-only (the
	// pre-fix behavior) re-established the session but left the inventory stale.
	const commandCtx = (
		appContext: { db: unknown; siteId: string; eventBus: unknown; logger: unknown },
		map: Map<string, MCPClient>,
	) => ({
		db: appContext.db,
		siteId: appContext.siteId,
		eventBus: appContext.eventBus,
		logger: appContext.logger,
		mcpClients: map,
	});

	it("reconnects, re-lists tools, and updates the host capability inventory", async () => {
		const { appContext, cleanup } = createMockAppContext();
		let connectCalls = 0;
		const registeredCommandNames: string[] = [];
		const sandbox = {
			executor: {
				syncCommands: async (defs: Array<{ name: string }>) => {
					registeredCommandNames.push(...defs.map((d) => d.name));
				},
			},
		};
		const client = {
			...makeMockClient({ name: "sentry", transport: "http", url: "https://mcp.sentry.dev/mcp" }, [
				{ name: "find_issues" } as Tool,
				{ name: "get_issue" } as Tool,
			]),
			isConnected: () => true,
			getServerDescription: () => "Sentry MCP",
			getServerInstructions: () => undefined,
			getServerInfo: () => ({ name: "sentry", version: "1.0.0" }),
			getServerCapabilities: () => ({ tools: {} }),
			connect: async () => {
				connectCalls++;
			},
		} as unknown as MCPClient;

		const mcpClientsMap = new Map<string, MCPClient>([["sentry", client]]);
		const mcpServerNames = new Set(["sentry"]);
		const confirmGates = new Map<string, string[]>();

		await reconnectResolvedMcpServer({
			appContext: appContext as unknown as AppContext,
			mcpClientsMap,
			mcpServerNames,
			confirmGates,
			sandbox,
			commandContext: commandCtx(appContext, mcpClientsMap),
			serverName: "sentry",
		});

		// Reconnect ran, and the executor got the server's command synced.
		expect(connectCalls).toBe(1);
		expect(registeredCommandNames).toContain("sentry");

		// hosts.mcp_capabilities now carries the server's tools — the web UI source.
		const row = appContext.db
			.query("SELECT mcp_tools, mcp_capabilities FROM hosts WHERE site_id = ?")
			.get(appContext.siteId) as { mcp_tools: string | null; mcp_capabilities: string | null };
		expect(row.mcp_tools ?? "").toContain("sentry");
		const caps = JSON.parse(row.mcp_capabilities ?? "{}");
		expect(caps.sentry?.tools?.map((t: { name: string }) => t.name).sort()).toEqual([
			"find_issues",
			"get_issue",
		]);
		cleanup();
	});

	it("is a no-op for a server not in the client map (idempotent)", async () => {
		const { appContext, cleanup } = createMockAppContext();
		const mcpClientsMap = new Map<string, MCPClient>();
		const mcpServerNames = new Set<string>();
		const confirmGates = new Map<string, string[]>();

		// No throw, no host row write for an unknown server.
		await reconnectResolvedMcpServer({
			appContext: appContext as unknown as AppContext,
			mcpClientsMap,
			mcpServerNames,
			confirmGates,
			sandbox: null,
			commandContext: commandCtx(appContext, mcpClientsMap),
			serverName: "never-configured",
		});

		const row = appContext.db
			.query("SELECT mcp_tools FROM hosts WHERE site_id = ?")
			.get(appContext.siteId) as { mcp_tools: string | null };
		expect(row.mcp_tools ?? "").not.toContain("never-configured");
		cleanup();
	});

	it("connects a fresh client when the resolved server was dropped from the map (#299)", async () => {
		const { appContext, cleanup } = createMockAppContext();
		const cfg = {
			name: "sentry",
			transport: "http",
			url: "https://mcp.sentry.dev/mcp",
		} as MCPServerConfig;
		let connected = false;
		const fresh = {
			...makeMockClient(cfg, [{ name: "find_issues" } as Tool]),
			isConnected: () => connected,
			getServerDescription: () => "Sentry MCP",
			getServerInstructions: () => undefined,
			getServerInfo: () => ({ name: "sentry", version: "1.0.0" }),
			getServerCapabilities: () => ({ tools: {} }),
			connect: async () => {
				connected = true;
			},
		} as unknown as MCPClient;
		const mcpClientsMap = new Map<string, MCPClient>();
		const mcpServerNames = new Set<string>();
		let authStamped = false;

		await reconnectResolvedMcpServer({
			appContext: appContext as unknown as AppContext,
			mcpClientsMap,
			mcpServerNames,
			confirmGates: new Map(),
			sandbox: null,
			commandContext: commandCtx(appContext, mcpClientsMap),
			serverName: "sentry",
			serverConfigFor: (name) => (name === "sentry" ? cfg : null),
			provideAuth: (s) => {
				authStamped = true;
				return s;
			},
			createClient: () => fresh,
		});

		expect(authStamped).toBe(true);
		expect(mcpClientsMap.get("sentry")).toBe(fresh);
		expect(fresh.isConnected()).toBe(true);
		expect(mcpServerNames.has("sentry")).toBe(true);
		const row = appContext.db
			.query("SELECT mcp_tools FROM hosts WHERE site_id = ?")
			.get(appContext.siteId) as { mcp_tools: string | null };
		expect(row.mcp_tools ?? "").toContain("sentry");
		cleanup();
	});

	it("parks a fresh client whose connect raises a new challenge (#299)", async () => {
		const { appContext, cleanup } = createMockAppContext();
		const cfg = { name: "sentry", transport: "http", url: "https://x/mcp" } as MCPServerConfig;
		const fresh = {
			...makeMockClient(cfg, [], false),
			connect: async () => {
				throw new AuthChallengeRaisedError("chal-2", "auth_challenge_raised");
			},
		} as unknown as MCPClient;
		const mcpClientsMap = new Map<string, MCPClient>();

		await reconnectResolvedMcpServer({
			appContext: appContext as unknown as AppContext,
			mcpClientsMap,
			mcpServerNames: new Set(),
			confirmGates: new Map(),
			sandbox: null,
			commandContext: commandCtx(appContext, mcpClientsMap),
			serverName: "sentry",
			serverConfigFor: () => cfg,
			createClient: () => fresh,
		});

		expect(mcpClientsMap.get("sentry")).toBe(fresh);
		cleanup();
	});

	it("leaves the client parked (does not throw) when reconnect fails", async () => {
		const { appContext, cleanup } = createMockAppContext();
		const client = {
			...makeMockClient(
				{ name: "sentry", transport: "http", url: "https://mcp.sentry.dev/mcp" },
				[],
				false,
			),
			isConnected: () => false,
			connect: async () => {
				throw new Error("transport refused");
			},
		} as unknown as MCPClient;

		const mcpClientsMap = new Map<string, MCPClient>([["sentry", client]]);
		const mcpServerNames = new Set(["sentry"]);
		const confirmGates = new Map<string, string[]>();

		// A reconnect failure does not throw and does not un-resolve the grant: the
		// client stays in the map, parked and reconnectable (R-MO13b).
		await reconnectResolvedMcpServer({
			appContext: appContext as unknown as AppContext,
			mcpClientsMap,
			mcpServerNames,
			confirmGates,
			sandbox: null,
			commandContext: commandCtx(appContext, mcpClientsMap),
			serverName: "sentry",
		});

		expect(mcpClientsMap.get("sentry")).toBe(client);
		cleanup();
	});
});

describe("reload and reconnect — OAuth failure log fields (#318)", () => {
	const tokenDirs: string[] = [];

	afterEach(() => {
		for (const dir of tokenDirs.splice(0)) cleanupTmpDirSync(dir);
	});

	const AS = "https://as.example";
	const TOKEN_URL = `${AS}/oauth/token`;
	const MCP_URL = "https://mcp.sentry.dev/mcp";
	const SEEDED_AT = "seeded-access-55e0b1";
	const SEEDED_RT = "seeded-refresh-08f7aa";

	type Entry = { level: string; msg: string; meta?: Record<string, unknown> };

	async function fixture(token: { status: number; body: unknown }) {
		const { McpOAuthProvider, McpTokenStore, RaiseDebouncer } = await import("@bound/agent");
		const { randomBytes } = await import("node:crypto");
		const { tmpdir } = await import("node:os");
		const { join } = await import("node:path");
		const { appContext, cleanup } = createMockAppContext();
		const entries: Entry[] = [];
		const mk = (level: string) => (msg: string, meta?: Record<string, unknown>) =>
			entries.push({ level, msg, meta });
		const logger = { debug: () => {}, info: mk("info"), warn: mk("warn"), error: mk("error") };
		(appContext as { logger: unknown }).logger = logger;

		const tokenDir = join(tmpdir(), `mcp-auth-${randomBytes(4).toString("hex")}`);
		tokenDirs.push(tokenDir);
		const store = new McpTokenStore(join(tokenDir, "mcp-auth.json"));
		await store.saveBundle("sentry", {
			accessToken: SEEDED_AT,
			refreshToken: SEEDED_RT,
			scopes: "read",
			accessTokenExpiresAt: 0,
			issuer: AS,
		});
		await store.saveDiscoveryState("sentry", {
			authorizationServerUrl: AS,
			resourceMetadata: { resource: MCP_URL, authorization_servers: [AS] },
			authorizationServerMetadata: {
				issuer: AS,
				authorization_endpoint: `${AS}/authorize`,
				token_endpoint: TOKEN_URL,
				response_types_supported: ["code"],
				code_challenge_methods_supported: ["S256"],
			},
		});
		const provider = new McpOAuthProvider(
			appContext.db as never,
			store,
			{ name: "sentry", url: MCP_URL, clientId: "cid" },
			appContext.siteId,
			new RaiseDebouncer(),
			logger,
		);
		const fetchFn = (async (input: string | URL | Request) => {
			const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			const u = new URL(raw);
			if (`${u.origin}${u.pathname}` === MCP_URL) {
				return new Response("", { status: 401, headers: { "www-authenticate": "Bearer" } });
			}
			if (`${u.origin}${u.pathname}` === TOKEN_URL) {
				return new Response(JSON.stringify(token.body), {
					status: token.status,
					headers: { "content-type": "application/json" },
				});
			}
			throw new Error(`unexpected fetch ${raw}`);
		}) as typeof fetch;
		const server = {
			name: "sentry",
			transport: "http",
			url: MCP_URL,
			auth: { type: "oauth" },
			fetch: fetchFn,
		} as unknown as MCPServerConfig;
		const provideAuth = (s: MCPServerConfig): MCPServerConfig =>
			({ ...s, authProvider: provider }) as unknown as MCPServerConfig;
		const noSecrets = () => {
			const all = JSON.stringify(entries);
			expect(all).not.toContain(SEEDED_AT);
			expect(all).not.toContain(SEEDED_RT);
		};
		return { appContext, cleanup, entries, store, server, provideAuth, noSecrets };
	}

	const reloadArgs = (appContext: ReturnType<typeof createMockAppContext>["appContext"]) => {
		const mcpClientsMap = new Map<string, MCPClient>();
		return {
			appContext: appContext as unknown as AppContext,
			mcpClientsMap,
			mcpServerNames: new Set<string>(),
			confirmGates: new Map<string, string[]>(),
			sandbox: null,
			commandContext: {
				db: appContext.db,
				siteId: appContext.siteId,
				eventBus: appContext.eventBus,
				logger: appContext.logger,
				mcpClients: mcpClientsMap,
			},
		};
	};

	it("invalid_grant on reload still raises a challenge and records why", async () => {
		const f = await fixture({
			status: 400,
			body: { error: "invalid_grant", error_description: "Grant not found" },
		});
		const result = await reloadMcpServers({
			...reloadArgs(f.appContext),
			oldConfig: { servers: [] } as unknown as McpConfig,
			newConfig: { servers: [f.server] } as unknown as McpConfig,
			provideAuth: f.provideAuth,
		});

		expect(result.pendingAuth).toContain("sentry");
		const info = f.entries.find((e) => e.level === "info" && e.msg.includes("needs authorization"));
		expect(info?.meta).toEqual({
			oauthError: "invalid_grant",
			tokenEndpoint: TOKEN_URL,
			status: 400,
		});
		const warn = f.entries.find(
			(e) => e.msg === "[mcp-oauth] invalidating tokens credentials for sentry",
		);
		expect(warn?.meta).toEqual({
			server: "sentry",
			scope: "tokens",
			oauthError: "invalid_grant",
			tokenEndpoint: TOKEN_URL,
			status: 400,
		});
		f.noSecrets();
		f.cleanup();
	});

	it("temporarily_unavailable on reload logs status and code and keeps credentials", async () => {
		const f = await fixture({ status: 400, body: { error: "temporarily_unavailable" } });
		const result = await reloadMcpServers({
			...reloadArgs(f.appContext),
			oldConfig: { servers: [] } as unknown as McpConfig,
			newConfig: { servers: [f.server] } as unknown as McpConfig,
			provideAuth: f.provideAuth,
		});

		expect(result.failed).toContain("sentry");
		const warn = f.entries.find((e) => e.msg === "[mcp-reload] Failed to connect to sentry");
		expect(warn?.meta).toMatchObject({
			oauthError: "temporarily_unavailable",
			tokenEndpoint: TOKEN_URL,
			status: 400,
		});
		expect(f.store.getBundle("sentry")?.refreshToken).toBe(SEEDED_RT);
		f.noSecrets();
		f.cleanup();
	});

	it("a failed reconnect after a resolved grant carries the OAuth fields", async () => {
		const f = await fixture({ status: 503, body: { error: "temporarily_unavailable" } });
		const args = reloadArgs(f.appContext);
		await reconnectResolvedMcpServer({
			...args,
			serverName: "sentry",
			serverConfigFor: () => f.server,
			provideAuth: f.provideAuth,
		});

		const warn = f.entries.find(
			(e) => e.msg === "[mcp-oauth] reconnect after resolved grant failed",
		);
		expect(warn?.meta).toMatchObject({
			server: "sentry",
			oauthError: "temporarily_unavailable",
			tokenEndpoint: TOKEN_URL,
			status: 503,
		});
		expect(f.store.getBundle("sentry")?.accessToken).toBe(SEEDED_AT);
		f.noSecrets();
		f.cleanup();
	});
});
