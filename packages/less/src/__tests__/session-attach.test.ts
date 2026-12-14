import { beforeEach, describe, expect, it, vi } from "bun:test";
import type { BoundClient } from "@bound/client";
import type { Message } from "@bound/shared";
import type { Tool } from "@modelcontextprotocol/server";
import type { McpServerConfig } from "../config";
import type { AppLogger } from "../logging";
import type { McpServerManager } from "../mcp/manager";
import { type AttachParams, performAttach } from "../session/attach";

/**
 * Test AC7.1 (ordered attach) and AC7.2 (pending tool calls).
 */
describe("performAttach", () => {
	let mockClient: BoundClient;
	let mockMcpManager: McpServerManager;
	let mockLogger: AppLogger;
	let callOrder: string[];

	beforeEach(() => {
		callOrder = [];

		// Mock BoundClient
		mockClient = {
			getContextDebug: vi.fn(async () => []),
			listMessages: vi.fn(async () => {
				callOrder.push("listMessages");
				return [
					{
						id: "msg1",
						thread_id: "thread1",
						role: "user",
						content: "hello",
						model_id: null,
						tool_name: null,
						created_at: "2026-04-18T00:00:00Z",
						modified_at: null,
						host_origin: "local",
					} as Message,
					{
						id: "msg2",
						thread_id: "thread1",
						role: "tool_call",
						content: "{}",
						model_id: null,
						tool_name: "call1",
						created_at: "2026-04-18T00:00:01Z",
						modified_at: null,
						host_origin: "local",
					} as Message,
					// Missing tool_result for call1 - this should be pending
					{
						id: "msg3",
						thread_id: "thread1",
						role: "tool_call",
						content: "{}",
						model_id: null,
						tool_name: "call2",
						created_at: "2026-04-18T00:00:02Z",
						modified_at: null,
						host_origin: "local",
					} as Message,
					{
						id: "msg4",
						thread_id: "thread1",
						role: "tool_result",
						content: "result2",
						model_id: null,
						tool_name: "call2",
						created_at: "2026-04-18T00:00:03Z",
						modified_at: null,
						host_origin: "local",
					} as Message,
				];
			}),
			subscribe: vi.fn(() => {
				callOrder.push("subscribe");
			}),
			configureTools: vi.fn(() => {
				callOrder.push("configureTools");
			}),
			getBaseUrl: vi.fn(() => "http://localhost:3001"),
		} as unknown as BoundClient;

		// Mock McpServerManager
		mockMcpManager = {
			setRoots: vi.fn(async () => []),
			ensureAllEnabled: vi.fn(async () => {
				callOrder.push("ensureAllEnabled");
			}),
			getServerStates: vi.fn(() => {
				return new Map([
					[
						"server1",
						{
							config: { name: "server1", transport: "stdio" },
							status: "running",
							client: null,
							tools: [],
							error: null,
							transport: null,
						},
					],
					[
						"server2",
						{
							config: { name: "server2", transport: "stdio" },
							status: "failed",
							client: null,
							tools: [],
							error: "Connection failed",
							transport: null,
						},
					],
				]);
			}),
			getRunningTools: vi.fn(() => {
				return new Map([
					[
						"server1",
						{
							tools: [{ name: "tool1", description: "desc1" } as Tool],
							config: { name: "server1", transport: "stdio" } as McpServerConfig,
						},
					],
				]);
			}),
		} as unknown as McpServerManager;

		// Mock AppLogger
		mockLogger = {
			info: vi.fn(),
			error: vi.fn(),
		} as unknown as AppLogger;
	});

	it("AC7.1: executes attach steps in order", async () => {
		const params: AttachParams = {
			client: mockClient,
			threadId: "thread1",
			mcpManager: mockMcpManager,
			mcpConfigs: [
				{ name: "server1", transport: "stdio" } as McpServerConfig,
				{ name: "server2", transport: "stdio" } as McpServerConfig,
			],
			cwd: "/home/test",
			hostname: "test-host",
			logger: mockLogger,
			sandbox: { enabled: false, writablePaths: [], network: "open", onUnavailable: "passthrough" },
			shell: {
				command: "sh",
				execFlag: "-c",
				toolName: "boundless_bash",
				label: "POSIX shell (sh)",
			},
		};

		await performAttach(params);

		// Verify call order: listMessages -> subscribe -> ensureAllEnabled -> configureTools
		expect(callOrder).toEqual(["listMessages", "subscribe", "ensureAllEnabled", "configureTools"]);
	});

	it("AC7.2: identifies unpaired tool calls as pending", async () => {
		const params: AttachParams = {
			client: mockClient,
			threadId: "thread1",
			mcpManager: mockMcpManager,
			mcpConfigs: [],
			cwd: "/home/test",
			hostname: "test-host",
			logger: mockLogger,
			sandbox: { enabled: false, writablePaths: [], network: "open", onUnavailable: "passthrough" },
			shell: {
				command: "sh",
				execFlag: "-c",
				toolName: "boundless_bash",
				label: "POSIX shell (sh)",
			},
		};

		const result = await performAttach(params);

		// call1 is unpaired (no tool_result), call2 has a result
		expect(result.pendingToolCallIds).toContain("call1");
		expect(result.pendingToolCallIds.length).toBe(1);
	});

	it("collects MCP failures as non-fatal", async () => {
		const params: AttachParams = {
			client: mockClient,
			threadId: "thread1",
			mcpManager: mockMcpManager,
			mcpConfigs: [
				{ name: "server1", transport: "stdio" } as McpServerConfig,
				{ name: "server2", transport: "stdio" } as McpServerConfig,
			],
			cwd: "/home/test",
			hostname: "test-host",
			logger: mockLogger,
			sandbox: { enabled: false, writablePaths: [], network: "open", onUnavailable: "passthrough" },
			shell: {
				command: "sh",
				execFlag: "-c",
				toolName: "boundless_bash",
				label: "POSIX shell (sh)",
			},
		};

		const result = await performAttach(params);

		// server2 failed but should not throw
		expect(result.mcpFailures).toEqual([{ serverName: "server2", error: "Connection failed" }]);
	});

	it("returns messages and tool call IDs", async () => {
		const params: AttachParams = {
			client: mockClient,
			threadId: "thread1",
			mcpManager: mockMcpManager,
			mcpConfigs: [],
			cwd: "/home/test",
			hostname: "test-host",
			logger: mockLogger,
			sandbox: { enabled: false, writablePaths: [], network: "open", onUnavailable: "passthrough" },
			shell: {
				command: "sh",
				execFlag: "-c",
				toolName: "boundless_bash",
				label: "POSIX shell (sh)",
			},
		};

		const result = await performAttach(params);

		expect(result.messages.length).toBeGreaterThan(0);
		expect(result.messages[0].role).toBe("user");
	});

	it("surfaces the most recently-used model from message history", async () => {
		mockClient.listMessages = vi.fn(async () => [
			{
				id: "m1",
				thread_id: "thread1",
				role: "assistant",
				content: "first",
				model_id: "opus",
				tool_name: null,
				created_at: "2026-04-18T00:00:00Z",
				modified_at: null,
				host_origin: "local",
			} as Message,
			{
				id: "m2",
				thread_id: "thread1",
				role: "user",
				content: "switch models please",
				model_id: null,
				tool_name: null,
				created_at: "2026-04-18T00:00:01Z",
				modified_at: null,
				host_origin: "local",
			} as Message,
			{
				id: "m3",
				thread_id: "thread1",
				role: "assistant",
				content: "done",
				model_id: "glm-5",
				tool_name: null,
				created_at: "2026-04-18T00:00:02Z",
				modified_at: null,
				host_origin: "local",
			} as Message,
			// Trailing user message with no model — must not mask m3's model.
			{
				id: "m4",
				thread_id: "thread1",
				role: "user",
				content: "thanks",
				model_id: null,
				tool_name: null,
				created_at: "2026-04-18T00:00:03Z",
				modified_at: null,
				host_origin: "local",
			} as Message,
		]);

		const result = await performAttach(baseParams());

		expect(result.lastUsedModelId).toBe("glm-5");
	});

	it("surfaces the thread's requested model_hint apart from the serving model (#390)", async () => {
		mockClient.listMessages = vi.fn(async () => [
			{
				id: "m1",
				thread_id: "thread1",
				role: "assistant",
				content: "served by the fallback",
				model_id: "sonnet-backend",
				tool_name: null,
				created_at: "2026-04-18T00:00:02Z",
				modified_at: null,
				host_origin: "local",
			} as Message,
		]);
		(mockClient as unknown as { getThread: unknown }).getThread = vi.fn(async () => ({
			id: "thread1",
			model_hint: "claude-opus-5-5",
		}));

		const result = await performAttach(baseParams());

		expect(result.lastUsedModelId).toBe("sonnet-backend");
		expect(result.requestedModelHint).toBe("claude-opus-5-5");
	});

	it("folds substitution provenance into assistant metadata on attach (#392)", async () => {
		mockClient.listMessages = vi.fn(async () => [
			{
				id: "m1",
				thread_id: "thread1",
				role: "assistant",
				content: "done",
				model_id: "sonnet-backend",
				tool_name: null,
				created_at: "2026-04-18T00:00:02Z",
				modified_at: null,
				host_origin: "local",
			} as Message,
		]);
		(mockClient as unknown as { getThreadProvenance: unknown }).getThreadProvenance = vi.fn(
			async () => ({
				turns: [
					{
						id: "turn1",
						created_at: "2026-04-18T00:00:01Z",
						model_id: "sonnet-backend",
						route_id: "site:bedrock:sonnet-backend",
						substituted_from: "claude-opus-5-5",
						status: "ok",
						cost_usd: 0,
						attempts: null,
					},
				],
			}),
		);

		const result = await performAttach(baseParams());

		const metadata = JSON.parse(result.messages[0].metadata ?? "{}");
		expect(metadata.provenance.substitutedFrom).toBe("claude-opus-5-5");
		expect(metadata.provenance.servedModel).toBe("sonnet-backend");
	});

	it("returns null lastUsedModelId when no message carries a model", async () => {
		// The default beforeEach fixture has model_id: null on every row.
		const result = await performAttach(baseParams());

		expect(result.lastUsedModelId).toBeNull();
	});

	it("returns null lastUsedModelId for an empty thread", async () => {
		mockClient.listMessages = vi.fn(async () => []);

		const result = await performAttach(baseParams());

		expect(result.lastUsedModelId).toBeNull();
	});

	it("annotates assistant messages with cache usage from the turn that produced them", async () => {
		const msg = (id: string, role: string, created_at: string, metadata: string | null) =>
			({
				id,
				thread_id: "thread1",
				role,
				content: "x",
				model_id: null,
				tool_name: null,
				created_at,
				modified_at: null,
				host_origin: "local",
				metadata,
			}) as unknown as Message;
		mockClient.listMessages = vi.fn(async () => [
			// Before any turn: no turn at or before it, left untouched.
			msg("a0", "assistant", "2026-04-18T00:00:00Z", null),
			msg("u1", "user", "2026-04-18T00:00:10Z", null),
			// Covered by the cache-hitting turn at :05; existing metadata is kept.
			msg("a1", "assistant", "2026-04-18T00:00:20Z", JSON.stringify({ model: "m" })),
			// Covered by the no-cache turn at :30, left untouched.
			msg("a2", "assistant", "2026-04-18T00:00:40Z", null),
			// Covered by the cache-writing turn at :50; malformed metadata is replaced.
			msg("a3", "assistant", "2026-04-18T00:01:00Z", "{not json"),
		]);
		mockClient.getContextDebug = vi.fn(async () => [
			{ created_at: "2026-04-18T00:00:05Z", tokens_cache_read: 1200, tokens_cache_write: 0 },
			{ created_at: "2026-04-18T00:00:30Z", tokens_cache_read: 0, tokens_cache_write: 0 },
			{ created_at: "2026-04-18T00:00:50Z", tokens_cache_read: null, tokens_cache_write: 300 },
		]) as unknown as BoundClient["getContextDebug"];

		const { messages } = await performAttach(baseParams());
		const byId = new Map(messages.map((m) => [m.id, m]));

		expect(byId.get("a0")?.metadata ?? null).toBeNull();
		expect(byId.get("u1")?.metadata ?? null).toBeNull();
		expect(JSON.parse(byId.get("a1")?.metadata ?? "null")).toEqual({
			model: "m",
			cache_usage: { read: 1200, write: 0 },
		});
		expect(byId.get("a2")?.metadata ?? null).toBeNull();
		expect(JSON.parse(byId.get("a3")?.metadata ?? "null")).toEqual({
			cache_usage: { read: 0, write: 300 },
		});
	});

	it("still attaches when getContextDebug rejects", async () => {
		mockClient.getContextDebug = vi.fn(async () => {
			throw new Error("debug endpoint down");
		}) as unknown as BoundClient["getContextDebug"];

		const result = await performAttach(baseParams());

		expect(result.messages).toHaveLength(4);
		expect(result.messages.every((m) => !(m.metadata ?? "").includes("cache_usage"))).toBe(true);
	});

	it("hands the provenance-annotated history to onHistory once, before MCP startup (#683)", async () => {
		mockClient.listMessages = vi.fn(async () => {
			callOrder.push("listMessages");
			return [
				{
					id: "m1",
					thread_id: "thread1",
					role: "assistant",
					content: "done",
					model_id: "sonnet-backend",
					tool_name: null,
					created_at: "2026-04-18T00:00:02Z",
					modified_at: null,
					host_origin: "local",
				} as Message,
			];
		});
		(mockClient as unknown as { getThreadProvenance: unknown }).getThreadProvenance = vi.fn(
			async () => ({
				turns: [
					{
						id: "turn1",
						created_at: "2026-04-18T00:00:01Z",
						model_id: "sonnet-backend",
						route_id: "site:bedrock:sonnet-backend",
						substituted_from: "claude-opus-5-5",
						status: "ok",
						cost_usd: 0,
						attempts: null,
					},
				],
			}),
		);
		(mockMcpManager as unknown as { setRoots: unknown }).setRoots = vi.fn(async () => {
			callOrder.push("setRoots");
			return [];
		});
		const seen: Array<readonly Message[]> = [];
		const onHistory = vi.fn((messages: readonly Message[]) => {
			callOrder.push("onHistory");
			seen.push(messages);
		});

		const result = await performAttach({ ...baseParams(), onHistory });

		expect(onHistory).toHaveBeenCalledTimes(1);
		const metadata = JSON.parse(seen[0][0].metadata ?? "{}");
		expect(metadata.provenance.substitutedFrom).toBe("claude-opus-5-5");
		expect(seen[0]).toBe(result.messages);
		expect(callOrder).toEqual([
			"listMessages",
			"onHistory",
			"subscribe",
			"setRoots",
			"ensureAllEnabled",
			"configureTools",
		]);
	});

	function baseParams(): AttachParams {
		return {
			client: mockClient,
			threadId: "thread1",
			mcpManager: mockMcpManager,
			mcpConfigs: [],
			cwd: "/home/test",
			hostname: "test-host",
			logger: mockLogger,
			sandbox: { enabled: false, writablePaths: [], network: "open", onUnavailable: "passthrough" },
			shell: {
				command: "sh",
				execFlag: "-c",
				toolName: "boundless_bash",
				label: "POSIX shell (sh)",
			},
		};
	}
});
