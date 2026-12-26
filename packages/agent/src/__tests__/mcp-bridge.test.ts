import type Database from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { type CommandContext, loopContextStorage, runCommandDefinition } from "@bound/sandbox";
import type { Logger } from "@bound/shared";
import { TypedEventEmitter } from "@bound/shared";
import {
	buildMCPDispatchRegistry,
	generateMCPCommands,
	isModelVisibleTool,
	updateHostMCPInfo,
} from "../mcp-bridge";
import type { MCPClient, MCPServerConfig, Prompt, Resource, Tool } from "../mcp-client";

// Helper to create mock CommandContext
function createMockCommandContext(overrides?: Partial<CommandContext>): CommandContext {
	const eventBus = new TypedEventEmitter();
	const logger: Logger = {
		debug: () => {},
		info: () => {},
		warn: () => {},
		error: () => {},
	};

	return {
		db: {} as Database,
		siteId: "test",
		eventBus,
		logger,
		...overrides,
	};
}

/**
 * Build a minimal MCPClient stand-in for bridge tests.
 * Avoids spawning real processes while still exercising the bridge logic.
 */
function makeMockClient(
	config: MCPServerConfig,
	tools: Tool[],
	resources: Resource[],
	prompts: Prompt[],
): MCPClient {
	return {
		getConfig: () => config,
		isConnected: () => true,
		listTools: async () => tools,
		listResources: async () => resources,
		listPrompts: async () => prompts,
		callTool: async (name: string, args: Record<string, unknown>) => ({
			content: `Tool ${name} called with args: ${JSON.stringify(args)}`,
			isError: false,
		}),
		readResource: async (uri: string) => ({
			uri,
			content: `Content of ${uri}`,
		}),
		invokePrompt: async (name: string, args: Record<string, string>) => ({
			messages: [
				{ role: "system", content: `Prompt ${name} invoked with args: ${JSON.stringify(args)}` },
			],
		}),
		connect: async () => {},
		disconnect: async () => {},
		getServerDescription: () => undefined,
		getServerInstructions: () => undefined,
		getServerInfo: () => undefined,
		// A real server that returns prompts/resources advertises those
		// capabilities in its InitializeResult; mirror that so the capability-gated
		// capture in updateHostMCPInfo actually probes them.
		getServerCapabilities: () => ({
			tools: {},
			...(prompts.length > 0 ? { prompts: {} } : {}),
			...(resources.length > 0 ? { resources: {} } : {}),
		}),
	} as unknown as MCPClient;
}

async function createHostDatabase(siteId: string): Promise<Database> {
	const { applySchema, createDatabase } = await import("@bound/core");
	const db = createDatabase(":memory:");
	applySchema(db);
	db.run(
		`INSERT INTO hosts (site_id, host_name, modified_at, deleted)
		VALUES (?, ?, ?, ?)`,
		[siteId, "test-host", new Date().toISOString(), 0],
	);
	return db;
}

describe("MCP Bridge", () => {
	it("generates commands from MCP tools", async () => {
		const client = makeMockClient(
			{ name: "test-server", transport: "stdio", command: "test" },
			[
				{
					name: "greet",
					description: "Greet someone",
					inputSchema: { type: "object", properties: { name: { type: "string" } } },
				},
				{
					name: "calculate",
					description: "Calculate something",
					inputSchema: { type: "object", properties: { expr: { type: "string" } } },
				},
			],
			[],
			[],
		);

		const clients = new Map([["test-server", client]]);
		const { commands, serverNames } = await generateMCPCommands(clients);

		// 1 server command plus the prompts/prompt access commands. MCP resources
		// are files under the read-only /mcp mount, not commands.
		expect(commands.length).toBe(5);
		expect(commands.map((c) => c.name)).toContain("test-server");
		expect(serverNames).toEqual(new Set(["test-server"]));
		expect(commands.map((c) => c.name)).not.toContain("resources");
		expect(commands.map((c) => c.name)).not.toContain("resource");
		expect(commands.map((c) => c.name)).toContain("prompts");
		expect(commands.map((c) => c.name)).toContain("prompt");
		expect(commands.map((c) => c.name)).toContain("resource-templates");
		expect(commands.map((c) => c.name)).toContain("complete");
	});

	it("applies allow_tools filter", async () => {
		const client = makeMockClient(
			{ name: "filtered-server", transport: "stdio", command: "test", allow_tools: ["allowed"] },
			[
				{ name: "allowed", description: "This tool is allowed", inputSchema: {} },
				{ name: "blocked", description: "This tool is blocked", inputSchema: {} },
			],
			[],
			[],
		);

		const clients = new Map([["filtered-server", client]]);
		const { commands } = await generateMCPCommands(clients);

		// The server-level command exists
		const serverCmd = commands.find((c) => c.name === "filtered-server");
		expect(serverCmd).toBeDefined();

		// To verify filtering, call the command handler with the blocked subcommand
		if (serverCmd) {
			const mockCtx = createMockCommandContext();
			const resultBlocked = await serverCmd.handler({ subcommand: "blocked" }, mockCtx);
			expect(resultBlocked.exitCode).toBe(1);
			expect(resultBlocked.stderr).toContain("Unknown subcommand");

			// And verify allowed works
			const resultAllowed = await serverCmd.handler({ subcommand: "allowed" }, mockCtx);
			expect(resultAllowed.exitCode).toBe(0);
		}
	});

	it("blocks confirmed tools in autonomous mode", async () => {
		const client = makeMockClient(
			{ name: "confirm-server", transport: "stdio", command: "test", confirm: ["dangerous"] },
			[{ name: "dangerous", description: "Dangerous operation", inputSchema: {} }],
			[],
			[],
		);

		const clients = new Map([["confirm-server", client]]);
		const { commands } = await generateMCPCommands(clients);

		const serverCmd = commands.find((c) => c.name === "confirm-server");
		expect(serverCmd).toBeDefined();

		if (serverCmd) {
			const mockCtx = createMockCommandContext({ taskId: "some-task-id" });
			const result = await serverCmd.handler({ subcommand: "dangerous" }, mockCtx);
			expect(result.exitCode).toBe(1);
			expect(result.stderr).toContain('listed in "confirm", but approval is not available');
		}
	});

	it("lists prompts from all servers", async () => {
		const client = makeMockClient(
			{ name: "test-server", transport: "stdio", command: "test" },
			[],
			[],
			[{ name: "test-prompt", description: "A test prompt" }],
		);

		const clients = new Map([["test-server", client]]);
		const { commands } = await generateMCPCommands(clients);
		const promptsCmd = commands.find((c) => c.name === "prompts");

		expect(promptsCmd).toBeDefined();

		if (promptsCmd) {
			const mockCtx = createMockCommandContext();
			const result = await promptsCmd.handler({}, mockCtx);
			expect(result.exitCode).toBe(0);
			expect(result.stdout).toContain("test-prompt");
		}
	});

	it("invokes a prompt with arguments", async () => {
		const client = makeMockClient(
			{ name: "test-server", transport: "stdio", command: "test" },
			[],
			[],
			[
				{
					name: "greet",
					description: "Greet someone",
					arguments: [{ name: "name", description: "Person to greet" }],
				},
			],
		);

		const clients = new Map([["test-server", client]]);
		const { commands } = await generateMCPCommands(clients);
		const promptCmd = commands.find((c) => c.name === "prompt");

		expect(promptCmd).toBeDefined();

		if (promptCmd) {
			const mockCtx = createMockCommandContext();
			const result = await promptCmd.handler(
				{ name: "test-server/greet", person: "Alice" },
				mockCtx,
			);
			expect(result.exitCode).toBe(0);
		}
	});

	// AC1.1: returns one CommandDefinition per connected server
	it("returns one CommandDefinition per connected server", async () => {
		const client = makeMockClient(
			{ name: "single-server", transport: "stdio", command: "test" },
			[
				{ name: "tool1", description: "First tool", inputSchema: {} },
				{ name: "tool2", description: "Second tool", inputSchema: {} },
			],
			[],
			[],
		);

		const clients = new Map([["single-server", client]]);
		const { commands, serverNames } = await generateMCPCommands(clients);

		// 1 server command + prompts/prompt
		expect(commands.length).toBe(5);
		expect(serverNames.size).toBe(1);
		expect(serverNames).toEqual(new Set(["single-server"]));
		expect(commands.map((c) => c.name)).toContain("single-server");
	});

	// AC1.2: returns three server commands for three servers
	it("returns three server commands for three servers", async () => {
		const client1 = makeMockClient(
			{ name: "server-1", transport: "stdio", command: "test" },
			[{ name: "tool1", description: "Tool", inputSchema: {} }],
			[],
			[],
		);
		const client2 = makeMockClient(
			{ name: "server-2", transport: "stdio", command: "test" },
			[{ name: "tool2", description: "Tool", inputSchema: {} }],
			[],
			[],
		);
		const client3 = makeMockClient(
			{ name: "server-3", transport: "stdio", command: "test" },
			[{ name: "tool3", description: "Tool", inputSchema: {} }],
			[],
			[],
		);

		const clients = new Map([
			["server-1", client1],
			["server-2", client2],
			["server-3", client3],
		]);
		const { commands, serverNames } = await generateMCPCommands(clients);

		// 3 server commands + prompts/prompt
		expect(commands.length).toBe(7);
		expect(serverNames.size).toBe(3);
		expect(serverNames).toEqual(new Set(["server-1", "server-2", "server-3"]));
	});

	// AC1.3: dispatches valid subcommand to callTool with correct args
	it("dispatches valid subcommand to callTool with correct args", async () => {
		const client = makeMockClient(
			{ name: "dispatch-server", transport: "stdio", command: "test" },
			[
				{
					name: "greet",
					description: "Greet someone",
					inputSchema: { properties: { name: { type: "string" } } },
				},
			],
			[],
			[],
		);

		const clients = new Map([["dispatch-server", client]]);
		const { commands } = await generateMCPCommands(clients);

		const serverCmd = commands.find((c) => c.name === "dispatch-server");
		expect(serverCmd).toBeDefined();

		if (serverCmd) {
			const mockCtx = createMockCommandContext();
			const result = await serverCmd.handler({ subcommand: "greet", name: "Alice" }, mockCtx);
			expect(result.exitCode).toBe(0);
			expect(result.stdout).toContain("Tool greet called");
			expect(result.stdout).toContain("Alice");
		}
	});

	it("coerces string args to schema types (number, boolean, enum)", async () => {
		const client = makeMockClient(
			{ name: "typed-server", transport: "stdio", command: "test" },
			[
				{
					name: "list_commits",
					description: "List commits",
					inputSchema: {
						properties: {
							owner: { type: "string" },
							repo: { type: "string" },
							perPage: { type: "number" },
							recursive: { type: "boolean" },
							state: { type: "string", enum: ["OPEN", "CLOSED", "MERGED"] },
						},
						required: ["owner", "repo"],
					},
				},
			],
			[],
			[],
		);

		const clients = new Map([["typed-server", client]]);
		const { commands } = await generateMCPCommands(clients);
		const serverCmd = commands.find((c) => c.name === "typed-server");
		expect(serverCmd).toBeDefined();

		if (serverCmd) {
			const mockCtx = createMockCommandContext();
			// Args arrive as strings from bash --key value parsing
			const result = await serverCmd.handler(
				{
					subcommand: "list_commits",
					owner: "karashiiro",
					repo: "bound",
					perPage: "5",
					recursive: "true",
					state: "open",
				},
				mockCtx,
			);
			expect(result.exitCode).toBe(0);
			// callTool receives the args — check they were coerced
			const output = result.stdout;
			// Number coercion: "5" → 5
			expect(output).toContain('"perPage":5');
			expect(output).not.toContain('"perPage":"5"');
			// Boolean coercion: "true" → true
			expect(output).toContain('"recursive":true');
			expect(output).not.toContain('"recursive":"true"');
			// Enum case normalization: "open" → "OPEN"
			expect(output).toContain('"state":"OPEN"');
			expect(output).not.toContain('"state":"open"');
		}
	});

	// AC1.4: returns error for unknown subcommand
	it("returns error for unknown subcommand", async () => {
		const client = makeMockClient(
			{ name: "error-server", transport: "stdio", command: "test" },
			[{ name: "known", description: "Known tool", inputSchema: {} }],
			[],
			[],
		);

		const clients = new Map([["error-server", client]]);
		const { commands } = await generateMCPCommands(clients);

		const serverCmd = commands.find((c) => c.name === "error-server");
		expect(serverCmd).toBeDefined();

		if (serverCmd) {
			const mockCtx = createMockCommandContext();
			const result = await serverCmd.handler({ subcommand: "nonexistent" }, mockCtx);
			expect(result.exitCode).toBe(1);
			expect(result.stderr).toContain("Unknown subcommand");
			expect(result.stderr).toContain("Available subcommands");
		}
	});

	// AC1.5: disconnected server produces no command
	it("disconnected server produces no command", async () => {
		const disconnectedClient: MCPClient = {
			getConfig: () => ({ name: "disconnected", transport: "stdio", command: "test" }),
			isConnected: () => false,
			listTools: async () => [],
			listResources: async () => [],
			listPrompts: async () => [],
			callTool: async () => ({ content: "", isError: false }),
			readResource: async (uri) => ({ uri, content: "" }),
			invokePrompt: async () => ({ messages: [] }),
			connect: async () => {},
			disconnect: async () => {},
			getServerDescription: () => undefined,
			getServerInstructions: () => undefined,
		} as unknown as MCPClient;

		const clients = new Map([["disconnected", disconnectedClient]]);
		const { commands, serverNames } = await generateMCPCommands(clients);

		// Only prompts/prompt, no server command
		expect(commands.length).toBe(4);
		expect(serverNames.size).toBe(0);
		expect(commands.map((c) => c.name)).not.toContain("disconnected");
	});

	// AC2.1 & AC2.3: no-args handler returns server-level listing
	it("no-args handler returns server-level listing", async () => {
		const client = makeMockClient(
			{ name: "help-server", transport: "stdio", command: "test" },
			[
				{ name: "tool1", description: "First tool", inputSchema: {} },
				{ name: "tool2", description: "Second tool", inputSchema: {} },
			],
			[],
			[],
		);

		const clients = new Map([["help-server", client]]);
		const { commands } = await generateMCPCommands(clients);

		const serverCmd = commands.find((c) => c.name === "help-server");
		expect(serverCmd).toBeDefined();

		if (serverCmd) {
			const mockCtx = createMockCommandContext();
			const result = await serverCmd.handler({}, mockCtx);
			expect(result.exitCode).toBe(0);
			expect(result.stdout).toContain("help-server subcommands");
			expect(result.stdout).toContain("tool1");
			expect(result.stdout).toContain("tool2");
			expect(result.stdout).toContain("First tool");
			expect(result.stdout).toContain("Second tool");
		}
	});

	// AC2.1: --help only returns server-level listing
	it("--help only returns server-level listing", async () => {
		const client = makeMockClient(
			{ name: "help-server", transport: "stdio", command: "test" },
			[{ name: "tool1", description: "First tool", inputSchema: {} }],
			[],
			[],
		);

		const clients = new Map([["help-server", client]]);
		const { commands } = await generateMCPCommands(clients);

		const serverCmd = commands.find((c) => c.name === "help-server");
		expect(serverCmd).toBeDefined();

		if (serverCmd) {
			const mockCtx = createMockCommandContext();
			const result = await serverCmd.handler({ help: "true" }, mockCtx);
			expect(result.exitCode).toBe(0);
			expect(result.stdout).toContain("help-server subcommands");
			expect(result.stdout).toContain("tool1");
		}
	});

	// AC2.1/AC2.3 LLM convention: subcommand='help' returns server-level listing
	it("subcommand='help' returns server-level listing (LLM convention)", async () => {
		const client = makeMockClient(
			{ name: "help-server", transport: "stdio", command: "test" },
			[
				{ name: "action1", description: "Action", inputSchema: {} },
				{ name: "action2", description: "Another action", inputSchema: {} },
			],
			[],
			[],
		);

		const clients = new Map([["help-server", client]]);
		const { commands } = await generateMCPCommands(clients);

		const serverCmd = commands.find((c) => c.name === "help-server");
		expect(serverCmd).toBeDefined();

		if (serverCmd) {
			const mockCtx = createMockCommandContext();
			const result = await serverCmd.handler({ subcommand: "help" }, mockCtx);
			expect(result.exitCode).toBe(0);
			expect(result.stdout).toContain("help-server subcommands");
			expect(result.stdout).toContain("action1");
			expect(result.stdout).toContain("action2");
		}
	});

	// AC2.2: subcommand + --help returns param table
	it("subcommand + --help returns param table", async () => {
		const client = makeMockClient(
			{ name: "param-server", transport: "stdio", command: "test" },
			[
				{
					name: "create_issue",
					description: "Create an issue",
					inputSchema: {
						type: "object",
						properties: {
							title: { type: "string", description: "Issue title" },
							owner: { type: "string", description: "Issue owner" },
						},
						required: ["title"],
					},
				},
			],
			[],
			[],
		);

		const clients = new Map([["param-server", client]]);
		const { commands } = await generateMCPCommands(clients);

		const serverCmd = commands.find((c) => c.name === "param-server");
		expect(serverCmd).toBeDefined();

		if (serverCmd) {
			const mockCtx = createMockCommandContext();
			const result = await serverCmd.handler({ subcommand: "create_issue", help: "true" }, mockCtx);
			expect(result.exitCode).toBe(0);
			expect(result.stdout).toContain("create_issue");
			expect(result.stdout).toContain("Create an issue");
			expect(result.stdout).toContain("title");
			expect(result.stdout).toContain("(required, string)");
			expect(result.stdout).toContain("owner");
			expect(result.stdout).toContain("(optional, string)");
			expect(result.stdout).toContain("Issue title");
			expect(result.stdout).toContain("Issue owner");
		}
	});

	// Regression: observed a call failing with
	// "missing required parameter: method" and the error carried nothing to
	// self-correct against, so the model blind-mutated arguments across
	// retries. A failed dispatch now echoes the tool's parameter summary.
	it("appends the parameter summary when a tool call returns isError", async () => {
		const base = makeMockClient(
			{ name: "err-server", transport: "stdio", command: "test" },
			[
				{
					name: "issue_write",
					description: "Create or update an issue",
					inputSchema: {
						type: "object",
						properties: {
							method: { type: "string", enum: ["create", "update"], description: "Write mode" },
							title: { type: "string" },
						},
						required: ["method"],
					},
				},
			],
			[],
			[],
		);
		const client = {
			...base,
			callTool: async () => ({
				content: "missing required parameter: method",
				isError: true,
			}),
		} as unknown as MCPClient;

		const clients = new Map([["err-server", client]]);
		const { commands } = await generateMCPCommands(clients);
		const serverCmd = commands.find((c) => c.name === "err-server");
		expect(serverCmd).toBeDefined();

		if (serverCmd) {
			const result = await serverCmd.handler(
				{ subcommand: "issue_write", title: "x" },
				createMockCommandContext(),
			);
			expect(result.exitCode).toBe(1);
			expect(result.stderr).toContain("missing required parameter: method");
			expect(result.stderr).toContain("issue_write parameters:");
			expect(result.stderr).toContain(
				"method (required, string, one of: create, update) — Write mode",
			);
			expect(result.stderr).toContain("title (optional, string)");
		}
	});

	it("appends the parameter summary when a tool call throws", async () => {
		const base = makeMockClient(
			{ name: "throw-server", transport: "stdio", command: "test" },
			[
				{
					name: "issue_write",
					description: "Create or update an issue",
					inputSchema: {
						type: "object",
						properties: {
							method: { type: "string", enum: ["create", "update"] },
						},
						required: ["method"],
					},
				},
			],
			[],
			[],
		);
		const client = {
			...base,
			callTool: async () => {
				throw new Error("MCP error -32602: invalid params");
			},
		} as unknown as MCPClient;

		const clients = new Map([["throw-server", client]]);
		const { commands } = await generateMCPCommands(clients);
		const serverCmd = commands.find((c) => c.name === "throw-server");
		expect(serverCmd).toBeDefined();

		if (serverCmd) {
			const result = await serverCmd.handler(
				{ subcommand: "issue_write" },
				createMockCommandContext(),
			);
			expect(result.exitCode).toBe(1);
			expect(result.stderr).toContain("Failed to call tool issue_write");
			expect(result.stderr).toContain("MCP error -32602");
			expect(result.stderr).toContain("issue_write parameters:");
			expect(result.stderr).toContain("method (required, string, one of: create, update)");
		}
	});

	it("keeps error output unchanged for tools with no parameters", async () => {
		const base = makeMockClient(
			{ name: "bare-server", transport: "stdio", command: "test" },
			[{ name: "ping", description: "Ping", inputSchema: { type: "object", properties: {} } }],
			[],
			[],
		);
		const client = {
			...base,
			callTool: async () => ({ content: "backend unavailable", isError: true }),
		} as unknown as MCPClient;

		const clients = new Map([["bare-server", client]]);
		const { commands } = await generateMCPCommands(clients);
		const serverCmd = commands.find((c) => c.name === "bare-server");
		expect(serverCmd).toBeDefined();

		if (serverCmd) {
			const result = await serverCmd.handler({ subcommand: "ping" }, createMockCommandContext());
			expect(result.exitCode).toBe(1);
			expect(result.stderr).toBe("backend unavailable");
			expect(result.stderr).not.toContain("parameters:");
		}
	});

	// AC2.4: help listing only shows allow_tools-filtered subcommands
	it("help listing only shows allow_tools-filtered subcommands", async () => {
		const client = makeMockClient(
			{ name: "filtered-help", transport: "stdio", command: "test", allow_tools: ["allowed"] },
			[
				{ name: "allowed", description: "Allowed tool", inputSchema: {} },
				{ name: "blocked", description: "Blocked tool", inputSchema: {} },
			],
			[],
			[],
		);

		const clients = new Map([["filtered-help", client]]);
		const { commands } = await generateMCPCommands(clients);

		const serverCmd = commands.find((c) => c.name === "filtered-help");
		expect(serverCmd).toBeDefined();

		if (serverCmd) {
			const mockCtx = createMockCommandContext();
			const result = await serverCmd.handler({}, mockCtx);
			expect(result.exitCode).toBe(0);
			expect(result.stdout).toContain("allowed");
			expect(result.stdout).not.toContain("blocked");
		}
	});

	// AC3.1: allow_tools blocks non-allowed subcommands
	it("allow_tools blocks non-allowed subcommands", async () => {
		const client = makeMockClient(
			{ name: "allow-server", transport: "stdio", command: "test", allow_tools: ["allowed"] },
			[
				{ name: "allowed", description: "Allowed", inputSchema: {} },
				{ name: "blocked", description: "Blocked", inputSchema: {} },
			],
			[],
			[],
		);

		const clients = new Map([["allow-server", client]]);
		const { commands } = await generateMCPCommands(clients);

		const serverCmd = commands.find((c) => c.name === "allow-server");
		expect(serverCmd).toBeDefined();

		if (serverCmd) {
			const mockCtx = createMockCommandContext();
			const result = await serverCmd.handler({ subcommand: "blocked" }, mockCtx);
			expect(result.exitCode).toBe(1);
			expect(result.stderr).toContain("Unknown subcommand");
			expect(result.stderr).toContain("Available subcommands");
			expect(result.stderr).toContain("allowed");
		}
	});

	// AC3.2: gated subcommand blocked in autonomous mode
	it("gated subcommand blocked in autonomous mode", async () => {
		const client = makeMockClient(
			{ name: "gate-server", transport: "stdio", command: "test" },
			[{ name: "dangerous", description: "Dangerous operation", inputSchema: {} }],
			[],
			[],
		);

		const clients = new Map([["gate-server", client]]);
		const confirmGates = new Map([["gate-server", ["dangerous"]]]);
		const { commands } = await generateMCPCommands(clients, confirmGates);

		const serverCmd = commands.find((c) => c.name === "gate-server");
		expect(serverCmd).toBeDefined();

		if (serverCmd) {
			const mockCtx = createMockCommandContext({ taskId: "task-abc" });
			const result = await serverCmd.handler({ subcommand: "dangerous" }, mockCtx);
			expect(result.exitCode).toBe(1);
			expect(result.stderr).toContain('listed in "confirm", but approval is not available');
		}
	});

	it.each([{}, { taskId: "interactive-session-1" }, { taskId: "background-task" }])(
		"refuses configured tools without approval (%j) and still calls unlisted tools",
		async (context) => {
			const client = makeMockClient(
				{ name: "gate-server", transport: "stdio", command: "test", confirm: ["dangerous"] },
				[
					{ name: "dangerous", inputSchema: { type: "object" } },
					{ name: "safe", inputSchema: { type: "object" } },
				],
				[],
				[],
			);
			const calls: string[] = [];
			client.callTool = async (name) => {
				calls.push(name);
				return { content: "ok", isError: false };
			};
			const { commands } = await generateMCPCommands(new Map([["gate-server", client]]));
			const serverCmd = commands.find((c) => c.name === "gate-server")!;
			const ctx = createMockCommandContext(context);
			const refused = await serverCmd.handler({ subcommand: "dangerous" }, ctx);
			expect(refused.exitCode).toBe(1);
			expect(refused.stderr).toContain('listed in "confirm", but approval is not available');
			expect((await serverCmd.handler({ subcommand: "safe" }, ctx)).exitCode).toBe(0);
			expect(calls).toEqual(["safe"]);
		},
	);

	// AC5.1 & AC5.2: updateHostMCPInfo stores server names not tool names
	it("updateHostMCPInfo stores server names not tool names", async () => {
		const siteId = "test-site";
		const db = await createHostDatabase(siteId);

		const client1 = makeMockClient(
			{ name: "server-a", transport: "stdio", command: "test" },
			[
				{ name: "tool1", description: "Tool 1", inputSchema: {} },
				{ name: "tool2", description: "Tool 2", inputSchema: {} },
			],
			[],
			[],
		);
		const client2 = makeMockClient(
			{ name: "server-b", transport: "stdio", command: "test" },
			[
				{ name: "tool3", description: "Tool 3", inputSchema: {} },
				{ name: "tool4", description: "Tool 4", inputSchema: {} },
			],
			[],
			[],
		);

		const clients = new Map([
			["server-a", client1],
			["server-b", client2],
		]);

		await updateHostMCPInfo(db, siteId, clients);

		const host = db.query("SELECT mcp_tools FROM hosts WHERE site_id = ?").get(siteId) as {
			mcp_tools: string;
		} | null;

		expect(host).not.toBeNull();
		const parsed = JSON.parse(host?.mcp_tools ?? "[]");
		expect(parsed).toEqual(["server-a", "server-b"]);
		expect(parsed.length).toBe(2);

		db.close();
	});

	it("updateHostMCPInfo captures per-tool MCP annotations into mcp_tool_annotations", async () => {
		const siteId = "test-site-annotations";
		const db = await createHostDatabase(siteId);

		const githubClient = makeMockClient(
			{ name: "github", transport: "stdio", command: "test" },
			[
				{
					name: "search_repositories",
					description: "Search repos",
					inputSchema: {},
					annotations: { idempotentHint: true, readOnlyHint: true },
				},
				{
					name: "create_issue",
					description: "Create issue",
					inputSchema: {},
					annotations: { idempotentHint: false, readOnlyHint: false },
				},
				{
					name: "no_annotations",
					description: "No annotations",
					inputSchema: {},
				},
			],
			[],
			[],
		);

		const clients = new Map([["github", githubClient]]);
		await updateHostMCPInfo(db, siteId, clients);

		const host = db
			.query("SELECT mcp_tool_annotations FROM hosts WHERE site_id = ?")
			.get(siteId) as { mcp_tool_annotations: string } | null;

		expect(host).not.toBeNull();
		expect(host?.mcp_tool_annotations).toBeTruthy();
		const parsed = JSON.parse(host?.mcp_tool_annotations ?? "{}");
		expect(parsed.github).toBeDefined();
		expect(parsed.github.search_repositories).toEqual({
			idempotentHint: true,
			readOnlyHint: true,
		});
		expect(parsed.github.create_issue).toEqual({
			idempotentHint: false,
			readOnlyHint: false,
		});
		// Tools without annotations are omitted (or stored as empty).
		// Either way, the lookup helper must treat absence as "no info".
		if (parsed.github.no_annotations !== undefined) {
			expect(parsed.github.no_annotations).toEqual({});
		}

		db.close();
	});

	// Dynamic client lookup: handlers use clients.get(serverName) at dispatch time,
	// so replacing a client in the map is reflected in subsequent calls.
	it("handler uses updated client after map replacement (dynamic lookup)", async () => {
		const originalClient = makeMockClient(
			{ name: "hot-server", transport: "stdio", command: "test" },
			[{ name: "greet", description: "Greet", inputSchema: {} }],
			[],
			[],
		);

		const clients = new Map([["hot-server", originalClient]]);
		const { commands } = await generateMCPCommands(clients);

		const serverCmd = commands.find((c) => c.name === "hot-server");
		expect(serverCmd).toBeDefined();

		if (serverCmd) {
			// Call with original client — should succeed
			const mockCtx = createMockCommandContext();
			const result1 = await serverCmd.handler({ subcommand: "greet" }, mockCtx);
			expect(result1.exitCode).toBe(0);
			expect(result1.stdout).toContain("Tool greet called");

			// Replace client in the shared map with one that returns different output
			const replacementClient = {
				...originalClient,
				isConnected: () => true,
				getConfig: () => ({
					name: "hot-server",
					transport: "stdio" as const,
					command: "test",
				}),
				listTools: async () => [{ name: "greet", description: "Greet", inputSchema: {} }] as Tool[],
				callTool: async (_name: string, _args: Record<string, unknown>) => ({
					content: "REPLACED_CLIENT_RESPONSE",
					isError: false,
				}),
				getServerDescription: () => undefined,
				getServerInstructions: () => undefined,
			} as unknown as MCPClient;
			clients.set("hot-server", replacementClient);

			// Same command should now use the replacement client
			const result2 = await serverCmd.handler({ subcommand: "greet" }, mockCtx);
			expect(result2.exitCode).toBe(0);
			expect(result2.stdout).toContain("REPLACED_CLIENT_RESPONSE");
		}
	});

	// Dynamic client lookup: removing a client from the map makes the handler fail gracefully
	it("handler fails gracefully after client removed from map", async () => {
		const client = makeMockClient(
			{ name: "removable-server", transport: "stdio", command: "test" },
			[{ name: "tool1", description: "Tool", inputSchema: {} }],
			[],
			[],
		);

		const clients = new Map([["removable-server", client]]);
		const { commands } = await generateMCPCommands(clients);

		const serverCmd = commands.find((c) => c.name === "removable-server");
		expect(serverCmd).toBeDefined();

		if (serverCmd) {
			// Remove the client from the map
			clients.delete("removable-server");

			const mockCtx = createMockCommandContext();
			const result = await serverCmd.handler({ subcommand: "tool1" }, mockCtx);
			expect(result.exitCode).toBe(1);
			expect(result.stderr).toContain("not connected");
		}
	});

	// mcp_capabilities: full per-server inventory (serverInfo, tools, prompts, resources)
	it("updateHostMCPInfo persists full server capabilities into mcp_capabilities", async () => {
		const siteId = "test-site";
		const db = await createHostDatabase(siteId);

		const client = makeMockClient(
			{ name: "server-a", transport: "stdio", command: "test" },
			[{ name: "tool1", description: "Tool 1", inputSchema: {} }],
			[{ uri: "doc://a", name: "Doc A", description: "A doc", mimeType: "text/plain" }],
			[{ name: "prompt1", description: "Prompt 1" }],
		);
		const c = client as unknown as Record<string, unknown>;
		c.getServerInfo = () => ({ name: "server-a-impl", title: "Server A", version: "1.2.3" });
		c.getServerDescription = () => "Does A things";
		c.getServerInstructions = () => "Use wisely.";

		await updateHostMCPInfo(db, siteId, new Map([["server-a", client]]));

		const host = db.query("SELECT mcp_capabilities FROM hosts WHERE site_id = ?").get(siteId) as {
			mcp_capabilities: string;
		} | null;
		expect(host?.mcp_capabilities).toBeTruthy();
		const caps = JSON.parse(host?.mcp_capabilities ?? "{}");
		expect(caps["server-a"].serverInfo).toEqual({
			name: "server-a-impl",
			title: "Server A",
			version: "1.2.3",
			description: "Does A things",
			instructions: "Use wisely.",
		});
		expect(caps["server-a"].tools).toEqual([{ name: "tool1", description: "Tool 1" }]);
		expect(caps["server-a"].prompts).toEqual([{ name: "prompt1", description: "Prompt 1" }]);
		expect(caps["server-a"].resources).toEqual([
			{ uri: "doc://a", name: "Doc A", description: "A doc", mimeType: "text/plain" },
		]);

		db.close();
	});

	it("preserves each baseline resourceUri projection for valid, empty, and malformed metadata", async () => {
		const tools = [
			{
				name: "valid_binding",
				description: "Valid binding",
				inputSchema: {},
				_meta: { ui: { resourceUri: "ui://github-mcp-server/get-me" } },
			},
			{
				name: "empty_binding",
				description: "Empty binding",
				inputSchema: {},
				_meta: { ui: { resourceUri: "" } },
			},
			{
				name: "malformed_binding",
				description: "Malformed binding",
				inputSchema: {},
				_meta: { ui: { resourceUri: 42 } },
			},
		] as unknown as Tool[];
		const client = makeMockClient(
			{ name: "github", transport: "http", url: "https://example.invalid/mcp" },
			tools,
			[],
			[],
		);
		const { commands } = await generateMCPCommands(new Map([["github", client]]));
		const serverCommand = commands.find((command) => command.name === "github");
		expect(serverCommand).toBeDefined();

		for (const [subcommand, expectedUri] of [
			["valid_binding", "ui://github-mcp-server/get-me"],
			["empty_binding", ""],
			["malformed_binding", undefined],
		] as const) {
			const store: { mcpApp?: unknown } = {};
			await loopContextStorage.run(store, () =>
				serverCommand?.handler({ subcommand }, createMockCommandContext()),
			);
			expect(store.mcpApp).toEqual(
				expectedUri === undefined
					? undefined
					: { server: "github", tool: subcommand, uiResourceUri: expectedUri, input: {} },
			);
		}

		const siteId = "test-site";
		const db = await createHostDatabase(siteId);
		await updateHostMCPInfo(db, siteId, new Map([["github", client]]));
		const host = db.query("SELECT mcp_capabilities FROM hosts WHERE site_id = ?").get(siteId) as {
			mcp_capabilities: string;
		};
		expect(JSON.parse(host.mcp_capabilities).github.tools).toEqual([
			{
				name: "valid_binding",
				description: "Valid binding",
				uiResourceUri: "ui://github-mcp-server/get-me",
			},
			{ name: "empty_binding", description: "Empty binding", uiResourceUri: "" },
			{ name: "malformed_binding", description: "Malformed binding" },
		]);
		db.close();
	});

	// #682: shell-dispatched MCP calls are counted from the records the bridge
	// leaves on the loop store, one per call it actually sends.
	it("records one mcpCalls entry per dispatched call and none for help, disabled, or unknown", async () => {
		const client = makeMockClient(
			{ name: "github", transport: "http", url: "https://example.invalid/mcp" },
			[
				{ name: "issue_read", description: "Read", inputSchema: {} },
				{ name: "search", description: "Search", inputSchema: {} },
			] as unknown as Tool[],
			[],
			[],
		);
		const { commands } = await generateMCPCommands(new Map([["github", client]]));
		const serverCommand = commands.find((command) => command.name === "github");
		if (!serverCommand) throw new Error("expected github command");
		const ctx = createMockCommandContext();
		const store: { mcpCalls?: Array<{ server: string; tool: string }> } = {};
		await loopContextStorage.run(store, async () => {
			await serverCommand.handler({ subcommand: "issue_read" }, ctx);
			await serverCommand.handler({ subcommand: "issue_read" }, ctx);
			await serverCommand.handler({ subcommand: "search" }, ctx);
			await serverCommand.handler({}, ctx);
			await serverCommand.handler({ subcommand: "help" }, ctx);
			await serverCommand.handler({ subcommand: "search", help: "" }, ctx);
			await serverCommand.handler({ subcommand: "nope" }, ctx);
		});
		expect(store.mcpCalls).toEqual([
			{ server: "github", tool: "issue_read" },
			{ server: "github", tool: "issue_read" },
			{ server: "github", tool: "search" },
		]);
	});

	it("updateHostMCPInfo omits prompts/resources when the server lacks those capabilities", async () => {
		const siteId = "test-site";
		const db = await createHostDatabase(siteId);

		const client = makeMockClient(
			{ name: "server-b", transport: "stdio", command: "test" },
			[{ name: "tool1", description: "Tool 1", inputSchema: {} }],
			[],
			[],
		);
		const c = client as unknown as Record<string, unknown>;
		c.listPrompts = async () => {
			throw new Error("Server does not support prompts");
		};
		c.listResources = async () => {
			throw new Error("Server does not support resources");
		};

		await updateHostMCPInfo(db, siteId, new Map([["server-b", client]]));

		const host = db.query("SELECT mcp_capabilities FROM hosts WHERE site_id = ?").get(siteId) as {
			mcp_capabilities: string;
		} | null;
		const caps = JSON.parse(host?.mcp_capabilities ?? "{}");
		expect(caps["server-b"].tools).toEqual([{ name: "tool1", description: "Tool 1" }]);
		// Listing failed ≠ listed-and-empty: omit the field so the UI can say "unavailable".
		expect(caps["server-b"].prompts).toBeUndefined();
		expect(caps["server-b"].resources).toBeUndefined();

		db.close();
	});

	// Outbox bypass fix: updateHostMCPInfo must use change-log outbox
	it("updateHostMCPInfo creates changelog entry for hosts table", async () => {
		const { applySchema, createDatabase, insertRow } = await import("@bound/core");

		const db = createDatabase(":memory:");
		applySchema(db);

		const siteId = "test-site-id";

		// Create the host row first using insertRow to establish initial changelog
		insertRow(
			db,
			"hosts",
			{
				site_id: siteId,
				host_name: "test-host",
				deleted: 0,
				modified_at: new Date().toISOString(),
			},
			siteId,
		);

		const client1 = makeMockClient(
			{ name: "server-x", transport: "stdio", command: "test" },
			[{ name: "tool1", description: "Tool 1", inputSchema: {} }],
			[],
			[],
		);

		const clients = new Map([["server-x", client1]]);

		await updateHostMCPInfo(db, siteId, clients);

		// Verify changelog entry exists
		const changelogEntry = db
			.query(
				`SELECT * FROM change_log
				WHERE table_name = 'hosts' AND row_id = ?
				ORDER BY hlc DESC LIMIT 1`,
			)
			.get(siteId) as { table_name: string; row_id: string; row_data: string } | null;

		expect(changelogEntry).not.toBeNull();
		expect(changelogEntry?.table_name).toBe("hosts");
		expect(changelogEntry?.row_id).toBe(siteId);

		const rowData = JSON.parse(changelogEntry?.row_data ?? "{}");
		expect(rowData.mcp_servers).toBeDefined();
		expect(rowData.mcp_tools).toBeDefined();

		const mcpServers = JSON.parse(rowData.mcp_servers);
		const mcpTools = JSON.parse(rowData.mcp_tools);
		expect(mcpServers).toEqual(["server-x"]);
		expect(mcpTools).toEqual(["server-x"]);

		db.close();
	});

	it("keeps legacy tool-result projection when a client also supplies an ordered envelope", async () => {
		const client = makeMockClient(
			{ name: "legacy-projection", transport: "stdio", command: "test" },
			[{ name: "mixed", inputSchema: {} }],
			[],
			[],
		);
		(client as unknown as { callTool: () => unknown }).callTool = async () => ({
			content: "first\nsecond",
			resourceLinks: [{ uri: "file:///link", name: "link" }],
			images: [{ media_type: "image/png", data: "IMAGE" }],
			// The bridge must retain the legacy channel projection, not source ordering.
			contentBlocks: [
				{ type: "image", media_type: "image/png", data: "IMAGE" },
				{ type: "text", text: "first" },
				{ type: "resource_link", uri: "file:///link", name: "link" },
				{ type: "text", text: "second" },
			],
			isError: false,
		});

		const { commands } = await generateMCPCommands(new Map([["legacy-projection", client]]));
		const command = commands.find((entry) => entry.name === "legacy-projection");
		expect(command).toBeDefined();
		const ctx = createMockCommandContext();
		// biome-ignore lint/style/noNonNullAssertion: assertion above establishes the command
		const result = await command!.handler({ subcommand: "mixed" }, ctx);
		expect(JSON.parse(result.stdout)).toMatchObject([
			{
				type: "text",
				text: 'first\nsecond\n\n[Resource link: uri=file:///link name="link"]\nRead with: bms_read /mcp/legacy-projection/file/_/link',
			},
			{ type: "image", source: { type: "base64", media_type: "image/png", data: "IMAGE" } },
		]);
	});

	it("treats missing and empty ordered envelopes as legacy compatibility channels", async () => {
		for (const contentBlocks of [undefined, []]) {
			const client = makeMockClient(
				{ name: "compat", transport: "stdio", command: "test" },
				[{ name: "image", inputSchema: {} }],
				[],
				[],
			);
			(client as unknown as { callTool: () => unknown }).callTool = async () => ({
				content: "caption",
				contentBlocks,
				images: [{ media_type: "image/png", data: "IMAGE" }],
				isError: false,
			});
			const { commands } = await generateMCPCommands(new Map([["compat", client]]));
			const command = commands.find((entry) => entry.name === "compat");
			const ctx = createMockCommandContext();
			// biome-ignore lint/style/noNonNullAssertion: command is generated from the supplied client
			const result = await command!.handler({ subcommand: "image" }, ctx);
			expect(JSON.parse(result.stdout)).toEqual([
				{ type: "text", text: "caption" },
				{ type: "image", source: { type: "base64", media_type: "image/png", data: "IMAGE" } },
			]);
		}
	});

	it("serializes image content blocks as JSON ContentBlock[] in stdout", async () => {
		const imageClient = {
			getConfig: () => ({ name: "image-server", transport: "stdio", command: "test" }),
			isConnected: () => true,
			listTools: async () => [
				{ name: "screenshot", description: "Take a screenshot", inputSchema: {} },
			],
			listResources: async () => [],
			listPrompts: async () => [],
			callTool: async () => ({
				content: "Here is the screenshot",
				images: [{ media_type: "image/png", data: "iVBORw0KGgo=" }],
				isError: false,
			}),
			readResource: async (uri: string) => ({ uri, content: "" }),
			invokePrompt: async () => ({ messages: [] }),
			connect: async () => {},
			disconnect: async () => {},
			getServerDescription: () => undefined,
			getServerInstructions: () => undefined,
		} as unknown as MCPClient;

		const clients = new Map([["image-server", imageClient]]);
		const { commands } = await generateMCPCommands(clients);
		const serverCmd = commands.find((c) => c.name === "image-server");
		expect(serverCmd).toBeDefined();

		const mockCtx = createMockCommandContext();
		// biome-ignore lint/style/noNonNullAssertion: test assertion after expect(defined)
		const result = await serverCmd!.handler({ subcommand: "screenshot" }, mockCtx);
		expect(result.exitCode).toBe(0);

		// stdout should be a JSON ContentBlock[] with text and image blocks
		const blocks = JSON.parse(result.stdout);
		expect(Array.isArray(blocks)).toBe(true);
		expect(blocks).toHaveLength(2);
		expect(blocks[0]).toEqual({ type: "text", text: "Here is the screenshot" });
		expect(blocks[1]).toEqual({
			type: "image",
			source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" },
		});
	});
});

describe("MCP Bridge — binary resources and resource_link passthrough", () => {
	const { mkdtempSync } = require("node:fs");
	const { tmpdir } = require("node:os");
	const { join } = require("node:path");
	const { createDatabase, applySchema } = require("@bound/core");

	function makeRealDbCtx(): { ctx: CommandContext; db: any } {
		const dir = mkdtempSync(join(tmpdir(), "mcp-bridge-binary-"));
		const db = createDatabase(join(dir, "test.db"));
		applySchema(db);
		const eventBus = new TypedEventEmitter();
		const logger: Logger = {
			debug: () => {},
			info: () => {},
			warn: () => {},
			error: () => {},
		};
		return {
			ctx: {
				db,
				siteId: "test-site",
				eventBus,
				logger,
			} as CommandContext,
			db,
		};
	}

	function buildClient(serverName: string, overrides: Partial<MCPClient>): MCPClient {
		return {
			isConnected: () => true,
			listTools: async () => [],
			listResources: async () => [],
			listPrompts: async () => [],
			callTool: async () => ({ content: "", isError: false }),
			readResource: async (uri: string) => ({ uri, content: "", isBinary: false }),
			invokePrompt: async () => ({ messages: [] }),
			connect: async () => {},
			disconnect: async () => {},
			getServerDescription: () => undefined,
			getServerInstructions: () => undefined,
			getConfig: () => ({
				name: serverName,
				transport: "stdio",
				command: "test",
			}),
			...overrides,
		} as unknown as MCPClient;
	}

	it("MCP tool returning a binary resource persists it to files and emits a file_ref document block", async () => {
		// PDF bytes (5-byte fake header) base64-encoded so the round-trip is
		// inspectable in the assertions.
		const pdfBase64 = Buffer.from("%PDF-").toString("base64");
		const fakeClient = buildClient("doc-server", {
			listTools: async () => [
				{
					name: "fetch_pdf",
					description: "Fetch a PDF",
					inputSchema: { properties: {} },
				},
			],
			callTool: async () => ({
				content: "Here is your PDF",
				documents: [
					{
						media_type: "application/pdf",
						data: pdfBase64,
						uri: "https://example.test/report.pdf",
					},
				],
				isError: false,
			}),
		});

		const clients = new Map([["doc-server", fakeClient]]);
		const { commands } = await generateMCPCommands(clients);
		const serverCmd = commands.find((c) => c.name === "doc-server");
		expect(serverCmd).toBeDefined();

		const { ctx, db } = makeRealDbCtx();
		db.run(
			"INSERT INTO threads (id, user_id, interface, host_origin, created_at, last_message_at, modified_at) VALUES ('t-alice', 'alice', 'web', 'h', 'n', 'n', 'n')",
		);
		ctx.threadId = "t-alice";
		// biome-ignore lint/style/noNonNullAssertion: test assertion after expect(defined)
		const result = await serverCmd!.handler({ subcommand: "fetch_pdf" }, ctx);
		expect(result.exitCode).toBe(0);

		const blocks = JSON.parse(result.stdout);
		expect(Array.isArray(blocks)).toBe(true);
		expect(blocks).toHaveLength(2);
		expect(blocks[0]).toEqual({ type: "text", text: "Here is your PDF" });
		expect(blocks[1]).toMatchObject({
			type: "document",
			source: {
				type: "file_ref",
				media_type: "application/pdf",
			},
			title: "https://example.test/report.pdf",
		});

		// File row should be present with the original base64 content.
		const fileId = blocks[1].source.file_id;
		const row = db
			.query("SELECT content, is_binary, host_origin, created_by FROM files WHERE id = ?")
			.get(fileId) as {
			content: string;
			is_binary: number;
			host_origin: string;
			created_by: string | null;
		};
		expect(row.created_by).toBe("alice");
		expect(row.content).toBe(pdfBase64);
		expect(row.is_binary).toBe(1);
		expect(row.host_origin).toBe("test-site");
	});

	it("a document from an MCP prompt belongs to the calling thread's user (#865)", async () => {
		const data = Buffer.from("%PDF-").toString("base64");
		const client = buildClient("doc-server", {
			listPrompts: async () => [{ name: "brief" }],
			invokePrompt: async () => ({
				messages: [{ role: "user", content: "Read this" }],
				documents: [{ media_type: "application/pdf", data, uri: "doc://brief" }],
			}),
		} as unknown as Partial<MCPClient>);
		const { commands } = await generateMCPCommands(new Map([["doc-server", client]]));
		const { ctx, db } = makeRealDbCtx();
		db.run(
			"INSERT INTO threads (id, user_id, interface, host_origin, created_at, last_message_at, modified_at) VALUES ('t-alice', 'alice', 'web', 'h', 'n', 'n', 'n')",
		);
		ctx.threadId = "t-alice";
		const result = await commands
			.find((c) => c.name === "prompt")
			?.handler({ name: "doc-server/brief" }, ctx);
		expect(result?.stderr).toBe("");
		const blocks = JSON.parse(result?.stdout ?? "[]");
		expect(
			db.query("SELECT content, created_by FROM files WHERE id = ?").get(blocks[1].source.file_id),
		).toEqual({ content: data, created_by: "alice" });
	});

	it("MCP tool returning a resource_link emits a text annotation naming its /mcp path", async () => {
		const fakeClient = buildClient("link-server", {
			listTools: async () => [
				{
					name: "list",
					description: "List resources",
					inputSchema: { properties: {} },
				},
			],
			callTool: async () => ({
				content: "available downloads:",
				resourceLinks: [
					{
						uri: "https://example.test/data.csv",
						name: "Sales data",
						mimeType: "text/csv",
					},
				],
				isError: false,
			}),
		});

		const clients = new Map([["link-server", fakeClient]]);
		const { commands } = await generateMCPCommands(clients);
		const serverCmd = commands.find((c) => c.name === "link-server");
		expect(serverCmd).toBeDefined();

		const { ctx } = makeRealDbCtx();
		// biome-ignore lint/style/noNonNullAssertion: test assertion after expect(defined)
		const result = await serverCmd!.handler({ subcommand: "list" }, ctx);
		expect(result.exitCode).toBe(0);

		const blocks = JSON.parse(result.stdout);
		expect(blocks).toHaveLength(1);
		expect(blocks[0].type).toBe("text");
		// Should mention the URI, the friendly name, the mime type, and the
		// /mcp VFS path the agent reads to dereference it.
		expect(blocks[0].text).toContain("https://example.test/data.csv");
		expect(blocks[0].text).toContain('name="Sales data"');
		expect(blocks[0].text).toContain("mimeType=text/csv");
		expect(blocks[0].text).toContain(
			"Read with: bms_read /mcp/link-server/https/example.test/data.csv",
		);
		expect(blocks[0].text).not.toContain("Load with: resource");
	});
});

describe("MCP Bridge — coerceArgsFromSchema extended types", () => {
	// Helper: extract the JSON args object from a callTool stdout message.
	// The mock callTool returns: "Tool <name> called with args: <json>"
	function extractArgs(stdout: string): Record<string, unknown> {
		return JSON.parse(stdout.slice(stdout.indexOf("{")));
	}

	it("coerces JSON array string to array for array-typed params", async () => {
		const client = makeMockClient(
			{ name: "arr-server", transport: "stdio", command: "test" },
			[
				{
					name: "search",
					description: "Search with filters",
					inputSchema: {
						properties: {
							query: { type: "string" },
							tags: { type: "array" },
						},
						required: ["query"],
					},
				},
			],
			[],
			[],
		);

		const clients = new Map([["arr-server", client]]);
		const { commands } = await generateMCPCommands(clients);
		// biome-ignore lint/style/noNonNullAssertion: test assertion via find + defined check
		const serverCmd = commands.find((c) => c.name === "arr-server")!;
		expect(serverCmd).toBeDefined();

		const ctx = createMockCommandContext();
		// Simulates what preserveRepeatedFlags produces for: --tag a --tag b --tag c
		const result = await serverCmd.handler(
			{ subcommand: "search", query: "hello", tags: '["a","b","c"]' },
			ctx,
		);

		expect(result.exitCode).toBe(0);
		const calledArgs = extractArgs(result.stdout);
		expect(calledArgs.query).toBe("hello");
		expect(calledArgs.tags).toEqual(["a", "b", "c"]);
	});

	it("wraps a lone non-array string in a single-element array for array-typed params", async () => {
		const client = makeMockClient(
			{ name: "arr-server", transport: "stdio", command: "test" },
			[
				{
					name: "tag_item",
					description: "Tag an item",
					inputSchema: {
						properties: { tags: { type: "array" } },
						required: ["tags"],
					},
				},
			],
			[],
			[],
		);

		const clients = new Map([["arr-server", client]]);
		const { commands } = await generateMCPCommands(clients);
		// biome-ignore lint/style/noNonNullAssertion: test assertion via find + defined check
		const serverCmd = commands.find((c) => c.name === "arr-server")!;
		expect(serverCmd).toBeDefined();

		const ctx = createMockCommandContext();
		// Single value for an array-typed param — should be wrapped in a one-element array
		const result = await serverCmd.handler({ subcommand: "tag_item", tags: "only" }, ctx);

		expect(result.exitCode).toBe(0);
		const calledArgs = extractArgs(result.stdout);
		expect(calledArgs.tags).toEqual(["only"]);
	});

	it("coerces JSON object string to object for object-typed params", async () => {
		const client = makeMockClient(
			{ name: "obj-server", transport: "stdio", command: "test" },
			[
				{
					name: "configure",
					description: "Configure something",
					inputSchema: {
						properties: { options: { type: "object" } },
						required: [],
					},
				},
			],
			[],
			[],
		);

		const clients = new Map([["obj-server", client]]);
		const { commands } = await generateMCPCommands(clients);
		// biome-ignore lint/style/noNonNullAssertion: test assertion via find + defined check
		const serverCmd = commands.find((c) => c.name === "obj-server")!;
		expect(serverCmd).toBeDefined();

		const ctx = createMockCommandContext();
		const result = await serverCmd.handler(
			{ subcommand: "configure", options: '{"key":"value","count":3}' },
			ctx,
		);

		expect(result.exitCode).toBe(0);
		const calledArgs = extractArgs(result.stdout);
		expect(calledArgs.options).toEqual({ key: "value", count: 3 });
	});

	it('coerces number for union-type params (type: ["number", "null"])', async () => {
		const client = makeMockClient(
			{ name: "union-server", transport: "stdio", command: "test" },
			[
				{
					name: "paginate",
					description: "Paginate results",
					inputSchema: {
						properties: { limit: { type: ["number", "null"] } },
						required: [],
					},
				},
			],
			[],
			[],
		);

		const clients = new Map([["union-server", client]]);
		const { commands } = await generateMCPCommands(clients);
		// biome-ignore lint/style/noNonNullAssertion: test assertion via find + defined check
		const serverCmd = commands.find((c) => c.name === "union-server")!;
		expect(serverCmd).toBeDefined();

		const ctx = createMockCommandContext();
		const result = await serverCmd.handler({ subcommand: "paginate", limit: "10" }, ctx);

		expect(result.exitCode).toBe(0);
		const calledArgs = extractArgs(result.stdout);
		expect(calledArgs.limit).toBe(10);
	});

	it("passes a single JSON-array value to a string-typed param verbatim (#781)", async () => {
		const client = makeMockClient(
			{ name: "scalar-server", transport: "stdio", command: "test" },
			[
				{
					name: "greet",
					description: "Greet someone",
					inputSchema: {
						properties: { name: { type: "string" } },
						required: ["name"],
					},
				},
			],
			[],
			[],
		);

		const clients = new Map([["scalar-server", client]]);
		const { commands } = await generateMCPCommands(clients);
		// biome-ignore lint/style/noNonNullAssertion: test assertion via find + defined check
		const serverCmd = commands.find((c) => c.name === "scalar-server")!;
		expect(serverCmd).toBeDefined();

		const single = await serverCmd.handler(
			{ subcommand: "greet", name: '["foo","bar"]' },
			createMockCommandContext(),
		);
		expect(single.exitCode).toBe(0);
		expect(extractArgs(single.stdout).name).toBe('["foo","bar"]');

		// --name foo --name bar: the parser keeps the last value and lists both.
		const repeated = await serverCmd.handler(
			{ subcommand: "greet", name: "bar" },
			createMockCommandContext({ repeatedFlags: { name: ["foo", "bar"] } }),
		);
		expect(repeated.exitCode).toBe(0);
		expect(extractArgs(repeated.stdout).name).toBe("bar");
	});

	it("safety: JSON array string for number-typed param falls back to last element and coerces to number", async () => {
		const client = makeMockClient(
			{ name: "num-server", transport: "stdio", command: "test" },
			[
				{
					name: "calculate",
					description: "Do math",
					inputSchema: {
						properties: { count: { type: "number" } },
						required: ["count"],
					},
				},
			],
			[],
			[],
		);

		const clients = new Map([["num-server", client]]);
		const { commands } = await generateMCPCommands(clients);
		// biome-ignore lint/style/noNonNullAssertion: test assertion via find + defined check
		const serverCmd = commands.find((c) => c.name === "num-server")!;
		expect(serverCmd).toBeDefined();

		// --count 5 --count 10: last-wins, then coerced to number 10.
		const result = await serverCmd.handler(
			{ subcommand: "calculate", count: "10" },
			createMockCommandContext({ repeatedFlags: { count: ["5", "10"] } }),
		);

		expect(result.exitCode).toBe(0);
		const calledArgs = extractArgs(result.stdout);
		expect(calledArgs.count).toBe(10);
	});
});

describe("MCP Bridge — flag values through the bms_bash parser (#781)", () => {
	async function dispatch(argv: string[]): Promise<Record<string, unknown>> {
		const client = makeMockClient(
			{ name: "draw", transport: "stdio", command: "test" },
			[
				{
					name: "create_view",
					description: "Draw",
					inputSchema: {
						type: "object",
						properties: {
							elements: { type: "string" },
							label: { type: "string" },
							count: { type: "number" },
							tags: { type: "array" },
						},
					},
				},
			],
			[],
			[],
		);
		const { commands } = await generateMCPCommands(new Map([["draw", client]]));
		const cmd = commands.find((c) => c.name === "draw");
		if (!cmd) throw new Error("expected draw command");
		const result = await runCommandDefinition(cmd, createMockCommandContext(), argv);
		expect(result.exitCode).toBe(0);
		return JSON.parse(result.stdout.slice(result.stdout.indexOf("{")));
	}

	it("a single JSON-array value on a string param arrives verbatim", async () => {
		const elements = '[{"type":"cameraUpdate","width":400,"height":300,"x":0,"y":0}]';
		expect(await dispatch(["create_view", "--elements", elements])).toEqual({ elements });
	});

	it("a single JSON-object value on a string param arrives verbatim", async () => {
		const elements = '{"type":"rectangle"}';
		expect(await dispatch(["create_view", "--elements", elements])).toEqual({ elements });
	});

	it("repeated scalar flags keep last-wins", async () => {
		expect(
			await dispatch([
				"create_view",
				"--label",
				"a",
				"--label",
				"b",
				"--count",
				"5",
				"--count",
				"10",
			]),
		).toEqual({ label: "b", count: 10 });
	});

	it("repeated array flags collect in order", async () => {
		expect(await dispatch(["create_view", "--tags", "a", "--tags", "b"])).toEqual({
			tags: ["a", "b"],
		});
		expect(await dispatch(["create_view", "--tags", '["x","y"]'])).toEqual({ tags: ["x", "y"] });
	});
});

describe("MCP Bridge — operator tool toggles (#513)", () => {
	async function setup() {
		const { setMcpToolEnabled } = await import("@bound/core");
		const db = await createHostDatabase("site-a");
		const client = makeMockClient(
			{ name: "toggle-server", transport: "stdio", command: "test" },
			[
				{ name: "search", description: "Search", inputSchema: {} },
				{ name: "write", description: "Write", inputSchema: {} },
			],
			[],
			[],
		);
		const { commands } = await generateMCPCommands(new Map([["toggle-server", client]]));
		const cmd = commands.find((c) => c.name === "toggle-server");
		if (!cmd) throw new Error("command missing");
		const ctx = createMockCommandContext({ db, siteId: "site-a" });
		return { db, cmd, ctx, setMcpToolEnabled };
	}

	it("blocks a disabled tool and restores it on re-enable without regenerating commands", async () => {
		const { db, cmd, ctx, setMcpToolEnabled } = await setup();
		expect((await cmd.handler({ subcommand: "write" }, ctx)).exitCode).toBe(0);

		setMcpToolEnabled(db, "toggle-server", "write", false, "site-a");
		const blocked = await cmd.handler({ subcommand: "write" }, ctx);
		expect(blocked.exitCode).toBe(1);
		expect(blocked.stderr).toContain("disabled by the operator");
		expect((await cmd.handler({ subcommand: "search" }, ctx)).exitCode).toBe(0);

		setMcpToolEnabled(db, "toggle-server", "write", true, "site-a");
		expect((await cmd.handler({ subcommand: "write" }, ctx)).exitCode).toBe(0);
	});

	it("hides disabled tools from help and unknown-subcommand listings", async () => {
		const { db, cmd, ctx, setMcpToolEnabled } = await setup();
		setMcpToolEnabled(db, "toggle-server", "write", false, "site-a");
		const help = await cmd.handler({}, ctx);
		expect(help.stdout).toContain("search");
		expect(help.stdout).not.toContain("write");
		const unknown = await cmd.handler({ subcommand: "nope" }, ctx);
		expect(unknown.stderr).toContain("Available subcommands: search\n");
	});
});

describe("MCP Apps tool visibility (#584)", () => {
	const visTool = (name: string, visibility?: string[]): Tool =>
		({
			name,
			description: `${name} tool`,
			inputSchema: {},
			...(visibility ? { _meta: { ui: { resourceUri: "ui://x/view", visibility } } } : {}),
		}) as Tool;

	const tools = [
		visTool("app_only", ["app"]),
		visTool("model_only", ["model"]),
		visTool("both", ["model", "app"]),
		visTool("plain"),
	];

	it("isModelVisibleTool hides only tools whose visibility omits model", () => {
		expect(tools.map((t) => [t.name, isModelVisibleTool(t)])).toEqual([
			["app_only", false],
			["model_only", true],
			["both", true],
			["plain", true],
		]);
	});

	it("buildMCPDispatchRegistry drops app-only tools", () => {
		const registry = buildMCPDispatchRegistry(tools, {});
		expect([...registry.keys()]).toEqual(["model_only", "both", "plain"]);
	});

	it("keeps app-only tools out of bms_bash help, description, and dispatch", async () => {
		const client = makeMockClient(
			{ name: "vis-server", transport: "stdio", command: "test" },
			tools,
			[],
			[],
		);
		const { commands } = await generateMCPCommands(new Map([["vis-server", client]]));
		const cmd = commands.find((c) => c.name === "vis-server");
		if (!cmd) throw new Error("command missing");
		expect(cmd.description).not.toContain("app_only");
		expect(cmd.description).toContain("model_only");

		const ctx = createMockCommandContext();
		const help = await cmd.handler({}, ctx);
		expect(help.stdout).not.toContain("app_only");
		for (const name of ["model_only", "both", "plain"]) expect(help.stdout).toContain(name);

		const blocked = await cmd.handler({ subcommand: "app_only" }, ctx);
		expect(blocked.exitCode).toBe(1);
		expect(blocked.stderr).toContain("Unknown subcommand");
		for (const name of ["model_only", "both", "plain"]) {
			expect((await cmd.handler({ subcommand: name }, ctx)).exitCode).toBe(0);
		}
	});
});
