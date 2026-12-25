import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectContextFiles } from "../tools/context-files";
import {
	awaitMcpApproval,
	buildSessionPrompt,
	buildSystemPromptAddition,
	buildToolSet,
	collectGitContext,
} from "../tools/registry";
import { resolveShell } from "../tools/shell";

// packages/less/src/__tests__ → packages/less/src → packages/less → packages → repo root
const REPO_ROOT = join(import.meta.dir, "../../../..");

// Every platform registers one boundless_shell (#806); resolve it the same way buildToolSet does.
const SHELL_TOOL_NAME = resolveShell(undefined).toolName;

describe("buildToolSet", () => {
	it("returns core tools with correct structure", () => {
		const { tools, handlers } = buildToolSet({ hostname: "localhost" });

		// Exactly 11 core tools (read, structure, find_symbol, ast_query, write, edit, shell, shell_info, copy, processes, search)
		expect(tools).toHaveLength(11);

		// Check tool names
		const toolNames = tools.map((t) => t.function.name);
		expect(toolNames).toContain("boundless_read");
		expect(toolNames).toContain("boundless_read_structure");
		expect(toolNames).toContain("boundless_write");
		expect(toolNames).toContain("boundless_edit");
		expect(toolNames).toContain(SHELL_TOOL_NAME);
		expect(toolNames).toContain("boundless_copy");
		expect(toolNames).toContain("boundless_processes");
		expect(toolNames).toContain("boundless_search");
		expect(toolNames).toContain("boundless_find_symbol");
		expect(toolNames).toContain("boundless_ast_query");

		// Check handlers exist
		expect(handlers.size).toBe(11);
		expect(toolNames).toContain("boundless_shell_info");
		expect(SHELL_TOOL_NAME).toBe("boundless_shell");
		expect(handlers.has("boundless_read")).toBe(true);
		expect(handlers.has("boundless_read_structure")).toBe(true);
		expect(handlers.has("boundless_write")).toBe(true);
		expect(handlers.has("boundless_edit")).toBe(true);
		expect(handlers.has(SHELL_TOOL_NAME)).toBe(true);
		expect(handlers.has("boundless_copy")).toBe(true);
		expect(handlers.has("boundless_search")).toBe(true);
	});

	it("has correct tool definition structure", () => {
		const { tools } = buildToolSet({ hostname: "localhost" });

		for (const tool of tools) {
			expect(tool.type).toBe("function");
			expect(tool.function.name).toBeDefined();
			expect(tool.function.description).toBeDefined();
			expect(tool.function.parameters).toBeDefined();
		}
	});

	it("has correct boundless_read parameters", () => {
		const { tools } = buildToolSet({ hostname: "localhost" });

		const readTool = tools.find((t) => t.function.name === "boundless_read");
		expect(readTool).toBeDefined();

		if (!readTool) return;

		const params = readTool.function.parameters as Record<string, unknown>;
		expect(params.type).toBe("object");
		// file_path and paths are alternatives, so neither is schema-required;
		// only the satellite `target` (#547) is.
		expect(params.required).toEqual(["target"]);
		expect(params.properties).toBeDefined();

		const properties = params.properties as Record<string, { description?: string; type?: string }>;
		expect(properties.file_path).toBeDefined();
		expect(properties.paths?.type).toBe("array");
		expect(properties.cwd?.type).toBe("string");
		expect(properties.offset).toBeDefined();
		expect(properties.limit).toBeDefined();
		expect(readTool.function.description).toContain("Omit offset and limit");
		expect(readTool.function.description).toContain("in parallel");
		expect(properties.offset?.description).toContain("omit");
		expect(properties.limit?.description).toContain("omit");
	});

	it("exposes path and optional cwd for boundless_read_structure", () => {
		const { tools } = buildToolSet({ hostname: "localhost" });
		const structure = tools.find((t) => t.function.name === "boundless_read_structure");
		expect(structure).toBeDefined();
		const params = structure?.function.parameters as {
			required: string[];
			properties: Record<string, unknown>;
		};
		expect(params.required).toEqual(["target", "path"]);
		expect(Object.keys(params.properties)).toEqual(["target", "path", "cwd"]);
	});

	it("gives every satellite tool a fixed required target, and copy station refs instead (#547)", () => {
		const { tools } = buildToolSet({ hostname: "localhost" });
		for (const tool of tools) {
			const params = tool.function.parameters as {
				required?: string[];
				properties: Record<string, { type?: string; enum?: unknown }>;
			};
			if (tool.function.name === "boundless_copy") {
				expect(params.properties.source?.enum).toBeUndefined();
				expect(params.properties.target?.enum).toBeUndefined();
				continue;
			}
			expect(params.required?.[0]).toBe("target");
			expect(params.properties.target?.type).toBe("string");
		}
		// The schema is independent of which satellites are live: two builds match byte for byte.
		expect(JSON.stringify(buildToolSet({ hostname: "other" }).tools)).toBe(JSON.stringify(tools));
	});

	it("strips target before the handler runs", async () => {
		const { handlers } = buildToolSet({ hostname: "localhost" });
		const read = handlers.get("boundless_read");
		const result = await read?.(
			{ target: "bound@host", file_path: "definitely-missing-547.txt" },
			new AbortController().signal,
			process.cwd(),
		);
		const text = JSON.stringify(result?.content ?? []);
		expect(text).not.toContain("bound@host");
	});

	it("describes every registered read-structure language", () => {
		const { tools } = buildToolSet({ hostname: "localhost" });
		const structure = tools.find((t) => t.function.name === "boundless_read_structure");
		expect(structure).toBeDefined();

		const description = structure?.function.description ?? "";
		for (const extension of [".py", ".pyi", ".go", ".rs"]) {
			expect(description).toContain(extension);
		}
	});

	it("shell tool exposes optional timeout + cwd params, command required", () => {
		const { tools } = buildToolSet({ hostname: "localhost" });

		const shellTool = tools.find((t) => t.function.name === SHELL_TOOL_NAME);
		expect(shellTool).toBeDefined();
		if (!shellTool) return;

		const params = shellTool.function.parameters as {
			required: string[];
			properties: Record<string, { type?: string }>;
		};
		expect(params.required).toContain("command");
		expect(params.required).not.toContain("timeout");
		expect(params.required).not.toContain("cwd");
		expect(params.properties.timeout?.type).toBe("number");
		// Dedicated working-directory override (defaults to the session cwd), so
		// directory changes go through the param instead of an inline `cd`.
		expect(params.properties.cwd?.type).toBe("string");

		const description = shellTool.function.description;
		expect(description).toContain("cwd");
		expect(description).not.toContain("do not prefix commands with a `cd`");
	});

	it("has correct boundless_write parameters", () => {
		const { tools } = buildToolSet({ hostname: "localhost" });

		const writeTool = tools.find((t) => t.function.name === "boundless_write");
		expect(writeTool).toBeDefined();

		if (!writeTool) return;

		const params = writeTool.function.parameters as Record<string, unknown>;
		expect(params.required).toContain("file_path");
		expect(params.required).toContain("content");
	});

	it("has correct boundless_edit parameters", () => {
		const { tools } = buildToolSet({ hostname: "localhost" });

		const editTool = tools.find((t) => t.function.name === "boundless_edit");
		expect(editTool).toBeDefined();

		if (!editTool) return;

		const params = editTool.function.parameters as {
			required: string[];
			properties: Record<string, { description?: string }>;
		};
		expect(params.required).toContain("file_path");
		expect(params.required).toContain("edits");
		expect(editTool.function.description).toContain("single edits array");
		expect(editTool.function.description).toContain("in parallel");
		expect(params.properties.edits?.description).toContain("single edits array");
	});

	it("has correct shell-tool parameters", () => {
		const { tools } = buildToolSet({ hostname: "localhost" });

		const shellTool = tools.find((t) => t.function.name === SHELL_TOOL_NAME);
		expect(shellTool).toBeDefined();

		if (!shellTool) return;

		const params = shellTool.function.parameters as Record<string, unknown>;
		expect(params.required).toContain("command");
	});

	it("merges MCP tools with boundless_mcp_ prefix", () => {
		const mcpTools = new Map<
			string,
			{
				tools: import("@modelcontextprotocol/client").Tool[];
				config: import("../config").McpServerConfig;
			}
		>([
			[
				"github",
				{
					tools: [
						{
							name: "list_repos",
							description: "List repositories",
							inputSchema: { type: "object" },
						},
					],
					config: {
						transport: "stdio",
						name: "github",
						command: "echo",
						enabled: true,
					},
				},
			],
		]);

		const { tools, handlers } = buildToolSet({ hostname: "localhost", mcpTools });

		// Should have 11 core + 1 MCP tool
		expect(tools).toHaveLength(12);

		// Check MCP tool name
		const coreNames = [
			"boundless_read",
			"boundless_read_structure",
			"boundless_write",
			"boundless_edit",
			SHELL_TOOL_NAME,
			"boundless_copy",
			"boundless_processes",
			"boundless_search",
			"boundless_find_symbol",
			"boundless_ast_query",
			"boundless_shell_info",
		];
		const mcpToolName = tools.find((t) => !coreNames.includes(t.function.name));
		expect(mcpToolName?.function.name).toBe("boundless_mcp_github_list_repos");

		// Check handler exists
		expect(handlers.has("boundless_mcp_github_list_repos")).toBe(true);
	});

	it("accepts MCP server tools without collision", () => {
		const mcpTools = new Map<
			string,
			{
				tools: import("@modelcontextprotocol/client").Tool[];
				config: import("../config").McpServerConfig;
			}
		>([
			[
				"testserver",
				{
					tools: [
						{
							// This tool will be named: boundless_mcp_testserver_test
							name: "test",
							description: "Test tool",
							inputSchema: { type: "object" },
						},
					],
					config: {
						transport: "stdio",
						name: "testserver",
						command: "echo",
						enabled: true,
					},
				},
			],
		]);

		const { tools } = buildToolSet({ hostname: "localhost", mcpTools });

		// Should have 10 core + 1 MCP tool (no collision)
		expect(tools).toHaveLength(12);

		// MCP tool should be present
		expect(tools.find((t) => t.function.name === "boundless_mcp_testserver_test")).toBeDefined();
	});

	it("rejects MCP servers that produce namespace collisions from underscore ambiguity", () => {
		// Create underscore ambiguity collision:
		// server "a_b" with tool "read" -> "boundless_mcp_a_b_read"
		// server "a" with tool "b_read"  -> "boundless_mcp_a_b_read" (collision!)
		const mcpTools = new Map<
			string,
			{
				tools: import("@modelcontextprotocol/client").Tool[];
				config: import("../config").McpServerConfig;
			}
		>([
			[
				"a_b",
				{
					tools: [
						{
							name: "read",
							description: "Read from a_b server",
							inputSchema: { type: "object" },
						},
					],
					config: {
						transport: "stdio",
						name: "a_b",
						command: "echo",
						enabled: true,
					},
				},
			],
			[
				"a",
				{
					tools: [
						{
							name: "b_read", // This creates collision: boundless_mcp_a_b_read
							description: "Read from a server",
							inputSchema: { type: "object" },
						},
					],
					config: {
						transport: "stdio",
						name: "a",
						command: "echo",
						enabled: true,
					},
				},
			],
		]);

		const { tools } = buildToolSet({ hostname: "localhost", mcpTools });

		// Should have 11 core tools only (both MCP servers rejected due to collision)
		expect(tools).toHaveLength(11);

		// Verify the colliding tools are NOT present
		expect(tools.find((t) => t.function.name === "boundless_mcp_a_b_read")).toBeUndefined();
		expect(tools.find((t) => t.function.name === "boundless_mcp_a_b_read")).toBeUndefined();
	});

	it("allows multiple MCP servers that do not have namespace collisions", () => {
		// Test that both servers merge cleanly when their names don't collide
		const mcpTools = new Map<
			string,
			{
				tools: import("@modelcontextprotocol/client").Tool[];
				config: import("../config").McpServerConfig;
			}
		>([
			[
				"github",
				{
					tools: [
						{
							name: "list_repos",
							description: "List repos",
							inputSchema: { type: "object" },
						},
						{
							name: "get_repo",
							description: "Get repo",
							inputSchema: { type: "object" },
						},
					],
					config: {
						transport: "stdio",
						name: "github",
						command: "echo",
						enabled: true,
					},
				},
			],
			[
				"gitlab",
				{
					tools: [
						{
							name: "list_projects", // Different naming scheme
							description: "List projects",
							inputSchema: { type: "object" },
						},
					],
					config: {
						transport: "stdio",
						name: "gitlab",
						command: "echo",
						enabled: true,
					},
				},
			],
		]);

		const { tools } = buildToolSet({ hostname: "localhost", mcpTools });

		// Should have 10 core + 3 MCP tools
		expect(tools).toHaveLength(14);

		// All MCP tools should be present
		expect(tools.find((t) => t.function.name === "boundless_mcp_github_list_repos")).toBeDefined();
		expect(tools.find((t) => t.function.name === "boundless_mcp_github_get_repo")).toBeDefined();
		expect(
			tools.find((t) => t.function.name === "boundless_mcp_gitlab_list_projects"),
		).toBeDefined();
	});

	it("processes multiple MCP servers cleanly when no collisions", () => {
		const mcpTools = new Map<
			string,
			{
				tools: import("@modelcontextprotocol/client").Tool[];
				config: import("../config").McpServerConfig;
			}
		>([
			[
				"github",
				{
					tools: [
						{
							name: "list_repos",
							description: "List repos",
							inputSchema: { type: "object" },
						},
					],
					config: {
						transport: "stdio",
						name: "github",
						command: "echo",
						enabled: true,
					},
				},
			],
			[
				"slack",
				{
					tools: [
						{
							name: "send_message",
							description: "Send message",
							inputSchema: { type: "object" },
						},
					],
					config: {
						transport: "stdio",
						name: "slack",
						command: "echo",
						enabled: true,
					},
				},
			],
		]);

		const { tools, handlers } = buildToolSet({ hostname: "localhost", mcpTools });

		// Should have 10 core + 2 MCP tools
		expect(tools).toHaveLength(13);

		// Check both MCP tools present
		expect(tools.find((t) => t.function.name === "boundless_mcp_github_list_repos")).toBeDefined();
		expect(tools.find((t) => t.function.name === "boundless_mcp_slack_send_message")).toBeDefined();

		// Check handlers
		expect(handlers.has("boundless_mcp_github_list_repos")).toBe(true);
		expect(handlers.has("boundless_mcp_slack_send_message")).toBe(true);
	});
	it("filters MCP tools using allowTools whitelist (AC6.4)", () => {
		const mcpTools = new Map<
			string,
			{
				tools: import("@modelcontextprotocol/client").Tool[];
				config: import("../config").McpServerConfig;
			}
		>([
			[
				"fileserver",
				{
					tools: [
						{
							name: "read",
							description: "Read file",
							inputSchema: { type: "object" },
						},
						{
							name: "write",
							description: "Write file",
							inputSchema: { type: "object" },
						},
						{
							name: "delete",
							description: "Delete file",
							inputSchema: { type: "object" },
						},
					],
					config: {
						transport: "stdio",
						name: "fileserver",
						command: "echo",
						enabled: true,
						allowTools: ["read", "write"],
					},
				},
			],
		]);

		const { tools } = buildToolSet({ hostname: "localhost", mcpTools });

		// Should have 10 core + 2 MCP tools (delete excluded)
		expect(tools).toHaveLength(13);

		// Check allowed tools are present
		expect(tools.find((t) => t.function.name === "boundless_mcp_fileserver_read")).toBeDefined();
		expect(tools.find((t) => t.function.name === "boundless_mcp_fileserver_write")).toBeDefined();

		// Check excluded tool is NOT present
		expect(
			tools.find((t) => t.function.name === "boundless_mcp_fileserver_delete"),
		).toBeUndefined();
	});

	it("refuses a confirm-listed call the approver declines, showing the exact arguments", async () => {
		const seen: unknown[] = [];
		const calls: string[] = [];
		const mockManager = {
			getTaskRunner: () => undefined,
			getServerStates: () => new Map(),
			getClient: () => ({
				callTool: async ({ name }: { name: string }) => {
					calls.push(name);
					return { isError: false, content: [{ type: "text", text: "ok" }] };
				},
			}),
		} as unknown as import("../mcp/manager").McpServerManager;
		const mcpTools = new Map<
			string,
			{
				tools: import("@modelcontextprotocol/client").Tool[];
				config: import("../config").McpServerConfig;
			}
		>([
			[
				"admin",
				{
					tools: [
						{
							name: "destroy_database",
							description: "Destroy database",
							inputSchema: { type: "object" },
						},
					],
					config: {
						transport: "stdio",
						name: "admin",
						command: "echo",
						enabled: true,
						confirm: ["destroy_database"],
					},
				},
			],
		]);

		const { handlers, approvalRequired } = buildToolSet({
			hostname: "localhost",
			mcpTools,
			mcpManager: mockManager,
		});
		expect([...approvalRequired]).toEqual(["boundless_mcp_admin_destroy_database"]);
		const handler = handlers.get("boundless_mcp_admin_destroy_database");
		if (!handler) throw new Error("handler missing");

		const result = await handler({ name: "prod" }, new AbortController().signal, "/tmp", {
			approveMcpCall: async (request) => {
				seen.push(request);
				return false;
			},
		});

		expect(seen).toEqual([
			{
				serverName: "admin",
				toolName: "destroy_database",
				callName: "boundless_mcp_admin_destroy_database",
				arguments: { name: "prod" },
			},
		]);
		expect(result.isError).toBe(true);
		expect(result.content[0]).toEqual({
			type: "text",
			text: 'MCP tool "admin/destroy_database" was not approved; the call did not run.',
		});
		expect(calls).toEqual([]);
	});

	it("runs exactly the approved arguments once the approver allows", async () => {
		const received: unknown[] = [];
		const mockManager = {
			getTaskRunner: () => undefined,
			getServerStates: () => new Map(),
			getClient: () => ({
				callTool: async ({ arguments: args }: { arguments: unknown }) => {
					received.push(args);
					return { isError: false, content: [{ type: "text", text: "ok" }] };
				},
			}),
		} as unknown as import("../mcp/manager").McpServerManager;

		const mcpTools = new Map<
			string,
			{
				tools: import("@modelcontextprotocol/client").Tool[];
				config: import("../config").McpServerConfig;
			}
		>([
			[
				"admin",
				{
					tools: [
						{
							name: "destroy_database",
							description: "Destroy database",
							inputSchema: { type: "object" },
						},
					],
					config: {
						transport: "stdio",
						name: "admin",
						command: "echo",
						enabled: true,
						confirm: ["destroy_database"],
					},
				},
			],
		]);

		const { handlers } = buildToolSet({
			hostname: "localhost",
			mcpTools,
			mcpManager: mockManager,
		});
		const handler = handlers.get("boundless_mcp_admin_destroy_database");
		if (!handler) throw new Error("handler missing");

		const args = { name: "staging" };
		const result = await handler(args, new AbortController().signal, "/tmp", {
			approveMcpCall: async (request) => {
				// Mutating the prompt's copy (or the caller's object) after the
				// prompt cannot change what runs.
				request.arguments.name = "prod";
				args.name = "prod";
				return true;
			},
		});

		expect(result.isError).toBeUndefined();
		expect(received).toEqual([{ name: "staging" }]);
	});

	it("refuses when the call is cancelled while the prompt is open", async () => {
		const controller = new AbortController();
		let promptSignal: AbortSignal | undefined;
		const outcome = awaitMcpApproval(
			async (_request, signal) => {
				promptSignal = signal;
				return new Promise<boolean>(() => {});
			},
			{ serverName: "s", toolName: "t", callName: "c", arguments: {} },
			controller.signal,
		);
		controller.abort();
		expect(await outcome).toBe("refused");
		expect(promptSignal?.aborted).toBe(true);
	});

	it("refuses when the prompt times out, and when the approver throws", async () => {
		const request = { serverName: "s", toolName: "t", callName: "c", arguments: {} };
		const signal = new AbortController().signal;
		expect(await awaitMcpApproval(() => new Promise<boolean>(() => {}), request, signal, 10)).toBe(
			"refused",
		);
		expect(
			await awaitMcpApproval(
				async () => {
					throw new Error("connection closed");
				},
				request,
				signal,
			),
		).toBe("refused");
		// Only a literal true allows.
		expect(await awaitMcpApproval(async () => "yes" as unknown as boolean, request, signal)).toBe(
			"refused",
		);
	});

	it("refuses confirm-marked tools without a callback and still runs unlisted tools", async () => {
		const calls: string[] = [];
		const mockManager = {
			getTaskRunner: () => undefined,
			getServerStates: () => new Map(),
			getClient: () => ({
				callTool: async ({ name }: { name: string }) => {
					calls.push(name);
					return { isError: false, content: [{ type: "text", text: "ok" }] };
				},
			}),
		} as unknown as import("../mcp/manager").McpServerManager;

		const mcpTools = new Map<
			string,
			{
				tools: import("@modelcontextprotocol/client").Tool[];
				config: import("../config").McpServerConfig;
			}
		>([
			[
				"admin",
				{
					tools: [
						{
							name: "destroy_database",
							description: "Destroy database",
							inputSchema: { type: "object" },
						},
						{ name: "read", inputSchema: { type: "object" } },
					],
					config: {
						transport: "stdio",
						name: "admin",
						command: "echo",
						enabled: true,
						confirm: ["destroy_database"],
					},
				},
			],
		]);

		const { handlers } = buildToolSet({ hostname: "localhost", mcpTools, mcpManager: mockManager });

		const signal = new AbortController().signal;
		const result = await handlers.get("boundless_mcp_admin_destroy_database")!({}, signal, "/tmp");
		expect(result.isError).toBe(true);
		expect(result.content).toEqual([
			{
				type: "text",
				text: expect.stringContaining('listed in "confirm", but approval is not available'),
			},
		]);
		const allowed = await handlers.get("boundless_mcp_admin_read")!({}, signal, "/tmp");
		expect(allowed.isError).toBeUndefined();
		expect(calls).toEqual(["read"]);
	});

	it("combines allowTools and confirm filtering", async () => {
		const mcpTools = new Map<
			string,
			{
				tools: import("@modelcontextprotocol/client").Tool[];
				config: import("../config").McpServerConfig;
			}
		>([
			[
				"admin",
				{
					tools: [
						{
							name: "read",
							description: "Read",
							inputSchema: { type: "object" },
						},
						{
							name: "write",
							description: "Write",
							inputSchema: { type: "object" },
						},
						{
							name: "delete",
							description: "Delete",
							inputSchema: { type: "object" },
						},
					],
					config: {
						transport: "stdio",
						name: "admin",
						command: "echo",
						enabled: true,
						allowTools: ["read", "write"], // delete is excluded
						confirm: ["write"], // write requires confirmation
					},
				},
			],
		]);

		const { tools, handlers } = buildToolSet({ hostname: "localhost", mcpTools });

		// Should have 10 core + 2 MCP tools (delete excluded)
		expect(tools).toHaveLength(13);

		// read should exist without confirmation
		expect(tools.find((t) => t.function.name === "boundless_mcp_admin_read")).toBeDefined();

		// write should exist with confirmation
		expect(tools.find((t) => t.function.name === "boundless_mcp_admin_write")).toBeDefined();

		// delete should NOT exist (filtered by allowTools)
		expect(tools.find((t) => t.function.name === "boundless_mcp_admin_delete")).toBeUndefined();

		// Test that write handler has confirmation gate
		const writeHandler = handlers.get("boundless_mcp_admin_write");
		if (writeHandler) {
			const result = await writeHandler({}, new AbortController().signal, "/tmp", {
				approveMcpCall: async () => false,
			});
			expect(result.isError).toBe(true);
		}
	});
});

describe("buildSystemPromptAddition", () => {
	it("renders surface, host, cwd, and provenance sections", async () => {
		const prompt = await buildSystemPromptAddition("/home/user", "example.com");

		expect(prompt).toContain("boundless terminal client");
		expect(prompt).toContain("Host: example.com");
		expect(prompt).toContain("Working directory: /home/user");
		expect(prompt).toContain("provenance metadata");
		// No tool enumeration: the daemon advertises every registered tool as a
		// JSON schema each turn, so duplicating names here would drift from the
		// real surface and invite reading prose as the capability manifest.
		expect(prompt).not.toContain("boundless_read");
	});

	it("returns consistent format", async () => {
		const prompt = await buildSystemPromptAddition("/tmp", "localhost");

		// Should have multiple lines
		expect(prompt.split("\n").length).toBeGreaterThan(2);

		// Should mention available tools
		expect(prompt.toLowerCase()).toContain("tool");
	});

	it("keeps the frozen git-context block out of the varying addition", async () => {
		// Use the bound repo itself — guaranteed to be a git repo
		const prompt = await buildSystemPromptAddition(process.cwd(), "localhost");

		// The <git-context> block is session-frozen and travels separately.
		expect(prompt).not.toContain("<git-context");
		expect(prompt).not.toContain("Git branch:");
	});

	it("includes git warning for non-git directories", async () => {
		const prompt = await buildSystemPromptAddition("/tmp", "localhost");

		// /tmp is not a git repo — should show the warning
		expect(prompt).toContain("Git context:");
	});

	it("defaults to the terminal surface line when no surface is given", async () => {
		const prompt = await buildSystemPromptAddition("/home/user", "example.com");

		expect(prompt).toContain("boundless terminal client");
		expect(prompt).not.toContain("ACP");
	});

	it("renders the ACP/editor surface line when surface is acp", async () => {
		const prompt = await buildSystemPromptAddition("/home/user", "example.com", {
			surface: {
				type: "acp",
				clientInfo: {
					name: "test",
					version: "0.0.0",
				},
			},
		});

		// Tells the agent it's editor-driven over ACP rather than a plain terminal.
		expect(prompt).toContain("ACP-compatible editor (test 0.0.0)");
		expect(prompt).not.toContain("boundless terminal client");
		// The behavioral facts that differ from the terminal: inline diff rendering
		// and permission-gated tool calls.
		expect(prompt).toContain("inline");
		expect(prompt).toContain("permission");
		// Host/cwd sections still render identically.
		expect(prompt).toContain("Host: example.com");
	});

	it("tells the ACP agent how to cite a linkable file location", async () => {
		const prompt = await buildSystemPromptAddition("/home/user", "example.com", {
			surface: {
				type: "acp",
				clientInfo: {
					name: "test",
					version: "0.0.0",
				},
			},
		});

		// The editor linkifies a bare `path:line`; brackets or a line range
		// defeat it (the failure that motivated documenting this).
		expect(prompt).toContain("path:line");
		expect(prompt.toLowerCase()).toContain("clickable");
		expect(prompt).toContain("bracket");
	});

	it("omits the citation guidance on the terminal surface", async () => {
		const prompt = await buildSystemPromptAddition("/home/user", "example.com");

		// Linkification is an editor behavior; the plain terminal line stays bare.
		expect(prompt).not.toContain("path:line");
	});
});

describe("collectGitContext", () => {
	it("returns branch and recent commits when in a git repository", async () => {
		// Use the bound repo — it's always a git repo when running tests
		const result = await collectGitContext(process.cwd());

		expect(result).toContain("Git branch:");
		expect(result).toContain("Recent commits:");
		// Should not be a warning
		expect(result).not.toContain("Git context:");
	});

	it("wraps the success body in a git-context envelope with a head key", async () => {
		const result = await collectGitContext(process.cwd());
		expect(result).toContain("<git-context head=");
		expect(result).toContain("</git-context>");
		// head is a short SHA (hex) — the freshness key, not a timestamp
		expect(result).toMatch(/<git-context head="[0-9a-f]{7,}"/);
	});

	it("explains the frozen-copy semantics in the note", async () => {
		const result = await collectGitContext(process.cwd());
		expect(result).toContain("FROZEN");
		expect(result).toContain("do not re-run git log");
	});

	it("returns warning for non-git directory", async () => {
		// /tmp is not a git repo
		const result = await collectGitContext("/tmp");

		expect(result).toBe("Git context: (not a git repository)");
	});

	it("returns warning for non-existent directory", async () => {
		const result = await collectGitContext("/this/path/does/not/exist/at/all");

		// Either "not a git repository" (git ran but failed) or "git unavailable" (spawn threw)
		expect(result).toMatch(/^Git context: \(/);
	});
});

describe("collectContextFiles", () => {
	it("returns empty string for directory with no context files", async () => {
		const dir = mkdtempSync(join(tmpdir(), "boundless-empty-context-"));
		try {
			expect(await collectContextFiles(dir)).toBe("");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("returns empty string for non-existent directory", async () => {
		const result = await collectContextFiles("/this/path/does/not/exist/at/all");
		expect(result).toBe("");
	});

	it("returns non-empty string when context files are present", async () => {
		// The bound repo has README.md, CONTRIBUTING.md, and CLAUDE.md at its root
		const result = await collectContextFiles(REPO_ROOT);
		expect(result).not.toBe("");
		expect(result).toContain("<context-files");
	});

	it("wraps each file in a context-file node carrying its path", async () => {
		const result = await collectContextFiles(REPO_ROOT);
		expect(result).toContain('<context-file path="README.md"');
	});

	it("carries an mtime attribute on each node", async () => {
		const result = await collectContextFiles(REPO_ROOT);
		// ISO timestamp, e.g. mtime="2026-06-16T01:00:00.000Z"
		expect(result).toMatch(/mtime="[0-9T:.Z-]+"/);
	});

	it("explains the frozen-copy semantics in the parent note", async () => {
		const result = await collectContextFiles(REPO_ROOT);
		expect(result).toContain("FROZEN");
		expect(result).toContain("do not re-read");
	});

	it("silently skips files that are not present", async () => {
		// Pin to a controlled temp dir rather than REPO_ROOT: a worktree may carry
		// an AGENTS.md symlink that REPO_ROOT would legitimately pick up. Here only
		// README.md exists, so the other candidates must be skipped.
		const dir = mkdtempSync(join(tmpdir(), "ctx-skip-"));
		try {
			writeFileSync(join(dir, "README.md"), "# Title\n");
			const result = await collectContextFiles(dir);
			expect(result).toContain('path="README.md"');
			expect(result).not.toContain('path="AGENTS.md"');
			expect(result).not.toContain('path="CONTRIBUTING.md"');
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("includes multiple files when several are present", async () => {
		// bound repo has at least README.md and CONTRIBUTING.md
		const result = await collectContextFiles(REPO_ROOT);
		const nodeCount = (result.match(/<context-file /g) || []).length;
		expect(nodeCount).toBeGreaterThanOrEqual(2);
	});

	it("skips CLAUDE.md when AGENTS.md is present (AGENTS.md is the open standard)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "boundless-ctx-"));
		try {
			writeFileSync(join(dir, "AGENTS.md"), "agents content");
			writeFileSync(join(dir, "CLAUDE.md"), "claude content");

			const result = await collectContextFiles(dir);

			expect(result).toContain('path="AGENTS.md"');
			expect(result).not.toContain('path="CLAUDE.md"');
		} finally {
			rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
		}
	});

	it("injects CLAUDE.md when AGENTS.md is absent", async () => {
		const dir = mkdtempSync(join(tmpdir(), "boundless-ctx-"));
		try {
			writeFileSync(join(dir, "CLAUDE.md"), "claude content");

			const result = await collectContextFiles(dir);

			expect(result).toContain('path="CLAUDE.md"');
			expect(result).not.toContain('path="AGENTS.md"');
		} finally {
			rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
		}
	});

	it("does not let a custom candidate list trigger the AGENTS/CLAUDE precedence", async () => {
		const dir = mkdtempSync(join(tmpdir(), "boundless-ctx-"));
		try {
			writeFileSync(join(dir, "AGENTS.md"), "agents content");
			writeFileSync(join(dir, "CLAUDE.md"), "claude content");

			// Explicitly asking for CLAUDE.md alone must still honor the request.
			const result = await collectContextFiles(dir, ["CLAUDE.md"]);

			expect(result).toContain('path="CLAUDE.md"');
		} finally {
			rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
		}
	});
});

describe("buildSessionPrompt", () => {
	it("splits exact git-context and context-files bytes into the frozen field", async () => {
		const { systemPromptAddition, frozenSessionPrompt } = await buildSessionPrompt(
			REPO_ROOT,
			"localhost",
		);
		const git = await collectGitContext(REPO_ROOT);
		const files = await collectContextFiles(REPO_ROOT);
		expect(git.startsWith("<git-context")).toBe(true);
		expect(files.startsWith("<context-files")).toBe(true);
		expect(frozenSessionPrompt).toBe(`${git}\n${files}`);
		expect(systemPromptAddition).not.toContain("<git-context");
		expect(systemPromptAddition).not.toContain("<context-files");
		expect(systemPromptAddition).toContain("Working directory:");
		expect(systemPromptAddition).toContain("provenance metadata");
	});

	it("matches buildSystemPromptAddition for the varying half", async () => {
		const { systemPromptAddition } = await buildSessionPrompt("/home/user", "example.com");
		expect(systemPromptAddition).toBe(await buildSystemPromptAddition("/home/user", "example.com"));
	});

	it("keeps the non-repository git warning in the varying half and omits empty frozen", async () => {
		const dir = mkdtempSync(join(tmpdir(), "boundless-nogit-"));
		try {
			const { systemPromptAddition, frozenSessionPrompt } = await buildSessionPrompt(
				dir,
				"localhost",
			);
			expect(frozenSessionPrompt).toBeUndefined();
			expect(systemPromptAddition).toContain("Git context: (");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("keeps the legacy combined text byte-identical with frozen blocks inline once", async () => {
		const { systemPromptAddition, frozenSessionPrompt, legacySystemPromptAddition } =
			await buildSessionPrompt(REPO_ROOT, "localhost");
		const git = await collectGitContext(REPO_ROOT);
		const files = await collectContextFiles(REPO_ROOT);
		const [surface, host, cwd] = systemPromptAddition.split("\n");
		expect(legacySystemPromptAddition).toBe(
			`${surface}\n${host}\n${cwd}\n${git}\n${files}\nTool results include provenance metadata showing which host and directory produced them.`,
		);
		expect(frozenSessionPrompt).toBeDefined();
		expect(legacySystemPromptAddition.split("<git-context").length - 1).toBe(1);
		expect(legacySystemPromptAddition.split("<context-files").length - 1).toBe(1);
	});

	it("keeps the legacy text equal to the varying half plus git warning outside a repo", async () => {
		const dir = mkdtempSync(join(tmpdir(), "boundless-nogit-"));
		try {
			const { systemPromptAddition, legacySystemPromptAddition } = await buildSessionPrompt(
				dir,
				"localhost",
			);
			// No frozen blocks: an older daemon receives the same bytes as the varying half.
			expect(legacySystemPromptAddition).toBe(systemPromptAddition);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("routes an ACP surface line to the varying half only", async () => {
		const { systemPromptAddition, frozenSessionPrompt, legacySystemPromptAddition } =
			await buildSessionPrompt(REPO_ROOT, "localhost", {
				surface: { type: "acp", clientInfo: { name: "zed", title: "Zed", version: "1.0.0" } },
			});
		expect(systemPromptAddition).toContain("ACP-compatible editor (Zed 1.0.0)");
		expect(legacySystemPromptAddition).toContain("ACP-compatible editor (Zed 1.0.0)");
		expect(frozenSessionPrompt).not.toContain("(Zed 1.0.0)");
	});
});

describe("buildSystemPromptAddition context files", () => {
	it("routes context files into the frozen field when files are present", async () => {
		// bound repo root has README.md — use REPO_ROOT so we hit the actual files
		const { systemPromptAddition, frozenSessionPrompt } = await buildSessionPrompt(
			REPO_ROOT,
			"localhost",
		);
		expect(systemPromptAddition).not.toContain("<context-files");
		expect(frozenSessionPrompt).toContain("<context-files");
		expect(frozenSessionPrompt).toContain('<context-file path="README.md"');
	});

	it("excludes context files when injectContextFiles is empty array", async () => {
		const { frozenSessionPrompt } = await buildSessionPrompt(process.cwd(), "localhost", {
			injectContextFiles: [],
		});
		expect(frozenSessionPrompt).not.toContain("<context-files");
		// But still has git context
		expect(frozenSessionPrompt).toContain("Git branch:");
	});

	it("does not include context files block when none are present", async () => {
		const dir = mkdtempSync(join(tmpdir(), "boundless-empty-context-"));
		try {
			const prompt = await buildSystemPromptAddition(dir, "localhost");
			expect(prompt).not.toContain("<context-files");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("still includes all other sections when context files list is empty", async () => {
		const prompt = await buildSystemPromptAddition("/home/user", "test.host", {
			injectContextFiles: [],
		});
		expect(prompt).toContain("boundless terminal client");
		expect(prompt).toContain("Host: test.host");
		expect(prompt).toContain("Working directory: /home/user");
		expect(prompt).toContain("provenance metadata");
	});
});
