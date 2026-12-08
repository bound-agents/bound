/**
 * boundless MCP client parity (#527): serverInfo + instructions, list_changed
 * refreshes, tool annotations/outputSchema, structuredContent, resource_link,
 * resources (list/templates/read/subscribe) and prompts (list/get). Driven
 * against a live in-process McpServer over InMemoryTransport.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryTransport, type Tool } from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";
import type { McpServerConfig } from "../config";
import { AppLogger } from "../logging";
import { type McpChangeEvent, McpServerManager } from "../mcp/manager";
import { formatResourceLink, proxyToolCall, structuredContentBlocks } from "../mcp/proxy";
import {
	buildMcpHelperTools,
	describeMcpToolMetadata,
	MCP_PROMPTS_TOOL,
	MCP_RESOURCES_TOOL,
} from "../mcp/session-tools";
import {
	buildSessionPrompt,
	buildToolSet,
	formatMcpInstructions,
	keepToolSetInSync,
} from "../tools/registry";
import type { ToolResult } from "../tools/types";
import { serverDetailLines } from "../tui/views/McpView";

type RawServer = {
	setRequestHandler: (
		method: string,
		handler: (request: { params?: Record<string, unknown> }) => unknown,
	) => void;
	notification: (n: { method: string; params?: Record<string, unknown> }) => Promise<void>;
};

const config: McpServerConfig = {
	name: "fx",
	transport: "stdio",
	command: "true",
	args: [],
	enabled: true,
};

const SEARCH_TOOL = {
	name: "search",
	title: "Search issues",
	inputSchema: { type: "object" },
	outputSchema: {
		type: "object",
		properties: { count: { type: "number" } },
		required: ["count"],
	},
	annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
};

interface Fixture {
	manager: McpServerManager;
	raw: RawServer;
	setTools(tools: unknown[]): void;
	callResult: { value: Record<string, unknown> };
	subscribed: string[];
}

async function fixture(logger: AppLogger, withCatalog = true): Promise<Fixture> {
	const server = new McpServer(
		{ name: "fixture-server", title: "Fixture Server", version: "2.1.0" },
		{
			capabilities: withCatalog
				? {
						tools: { listChanged: true },
						resources: { subscribe: true, listChanged: true },
						prompts: { listChanged: true },
					}
				: { tools: {} },
			instructions: "Use search before editing.\nSecond line.",
		},
	);
	const raw = server.server as unknown as RawServer;
	let tools: unknown[] = [SEARCH_TOOL];
	const callResult = { value: {} as Record<string, unknown> };
	const subscribed: string[] = [];
	raw.setRequestHandler("tools/list", async () => ({ tools }));
	raw.setRequestHandler("tools/call", async () => callResult.value);
	if (withCatalog) {
		raw.setRequestHandler("resources/list", async (request) =>
			request.params?.cursor === "p2"
				? { resources: [{ uri: "file:///b.txt", name: "b" }] }
				: {
						resources: [
							{ uri: "file:///a.txt", name: "a", title: "Doc A", mimeType: "text/plain" },
						],
						nextCursor: "p2",
					},
		);
		raw.setRequestHandler("resources/templates/list", async () => ({
			resourceTemplates: [
				{ uriTemplate: "file:///{path}", name: "files", description: "Any file" },
			],
		}));
		raw.setRequestHandler("resources/read", async (request) => ({
			contents: [{ uri: request.params?.uri, mimeType: "text/plain", text: "hello resource" }],
		}));
		raw.setRequestHandler("resources/subscribe", async (request) => {
			subscribed.push(String(request.params?.uri));
			return {};
		});
		raw.setRequestHandler("resources/unsubscribe", async () => ({}));
		raw.setRequestHandler("prompts/list", async () => ({
			prompts: [
				{
					name: "review",
					title: "Code review",
					description: "Review a diff",
					arguments: [{ name: "diff", required: true }, { name: "tone" }],
				},
			],
		}));
		raw.setRequestHandler("prompts/get", async (request) => ({
			description: "Review prompt",
			messages: [
				{
					role: "user",
					content: {
						type: "text",
						text: `Review: ${(request.params?.arguments as Record<string, string>)?.diff}`,
					},
				},
			],
		}));
	}

	const manager = new McpServerManager(logger);
	const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
	await server.connect(serverSide);
	(manager as unknown as { createTransport: () => unknown }).createTransport = () => clientSide;
	await manager.ensureAllEnabled([config]);
	return {
		manager,
		raw,
		setTools: (next) => {
			tools = next;
		},
		callResult,
		subscribed,
	};
}

function nextEvent(
	manager: McpServerManager,
	kind: McpChangeEvent["kind"],
): Promise<McpChangeEvent> {
	return new Promise((resolve) => {
		const stop = manager.onChange((event) => {
			if (event.kind !== kind) return;
			stop();
			resolve(event);
		});
	});
}

const textOf = (result: ToolResult) =>
	result.content
		.map((block) => (block.type === "text" ? block.text : `[${block.type}]`))
		.join("\n");

describe("boundless MCP parity (#527)", () => {
	let testDir: string;
	let logger: AppLogger;

	beforeEach(() => {
		testDir = join(tmpdir(), `boundless-mcp-527-${randomBytes(4).toString("hex")}`);
		mkdirSync(testDir, { recursive: true });
		logger = new AppLogger(testDir);
	});

	afterEach(() => {
		try {
			logger.close();
			rmSync(testDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
		} catch {
			// Ignore cleanup errors
		}
	});

	it("captures serverInfo, instructions, and the full paginated catalog at connect", async () => {
		const { manager } = await fixture(logger);
		const state = manager.getServerStates().get("fx");
		expect(state?.status).toBe("running");
		expect(state?.serverInfo).toEqual({
			name: "fixture-server",
			title: "Fixture Server",
			version: "2.1.0",
		});
		expect(state?.instructions).toBe("Use search before editing.\nSecond line.");
		expect(state?.resources.map((r) => r.uri)).toEqual(["file:///a.txt", "file:///b.txt"]);
		expect(state?.resourceTemplates.map((t) => t.uriTemplate)).toEqual(["file:///{path}"]);
		expect(state?.prompts.map((p) => p.name)).toEqual(["review"]);
		expect(manager.getServerInstructions()).toEqual([
			{
				serverName: "fx",
				title: "Fixture Server",
				instructions: "Use search before editing.\nSecond line.",
			},
		]);
		expect(manager.getTool("fx", "search")?.annotations?.readOnlyHint).toBe(true);
		expect(manager.getTool("fx", "nope")).toBeUndefined();
		expect(manager.getTool("missing", "search")).toBeUndefined();
		await manager.terminateAll();
	});

	it("skips resource/prompt listing when the server does not advertise them", async () => {
		const { manager } = await fixture(logger, false);
		const state = manager.getServerStates().get("fx");
		expect(state?.resources).toEqual([]);
		expect(state?.prompts).toEqual([]);
		expect(buildMcpHelperTools(manager, "h")).toEqual([]);
		await manager.terminateAll();
	});

	it("refreshes tools on notifications/tools/list_changed and notifies listeners", async () => {
		const { manager, raw, setTools } = await fixture(logger);
		setTools([SEARCH_TOOL, { name: "added", inputSchema: { type: "object" } }]);
		const event = nextEvent(manager, "tools");
		await raw.notification({ method: "notifications/tools/list_changed" });
		expect(await event).toEqual({ serverName: "fx", kind: "tools" });
		expect(
			manager
				.getRunningTools()
				.get("fx")
				?.tools.map((t) => t.name),
		).toEqual(["search", "added"]);
		await manager.terminateAll();
	});

	it("refreshes prompts/resources on list_changed and forwards resources/updated", async () => {
		const { manager, raw } = await fixture(logger);
		// A list_changed whose re-list matches the cache emits nothing; change both.
		raw.setRequestHandler("prompts/list", async () => ({ prompts: [{ name: "fresh" }] }));
		raw.setRequestHandler("resources/list", async () => ({
			resources: [{ uri: "file:///c.txt", name: "c" }],
		}));
		const prompts = nextEvent(manager, "prompts");
		await raw.notification({ method: "notifications/prompts/list_changed" });
		expect((await prompts).kind).toBe("prompts");
		expect(
			manager
				.getServerStates()
				.get("fx")
				?.prompts.map((p) => p.name),
		).toEqual(["fresh"]);
		const resources = nextEvent(manager, "resources");
		await raw.notification({ method: "notifications/resources/list_changed" });
		expect((await resources).kind).toBe("resources");
		const updated = nextEvent(manager, "resource-updated");
		await raw.notification({
			method: "notifications/resources/updated",
			params: { uri: "file:///a.txt" },
		});
		expect(await updated).toEqual({
			serverName: "fx",
			kind: "resource-updated",
			uri: "file:///a.txt",
		});
		await manager.terminateAll();
	});

	it("isolates a throwing change listener, supports unsubscribe, and emits only on change", async () => {
		const { manager, setTools } = await fixture(logger);
		const seen: string[] = [];
		manager.onChange(() => {
			throw new Error("boom");
		});
		const stop = manager.onChange((event) => seen.push(event.kind));
		// An unchanged catalog refreshes silently.
		await manager.refresh("fx", "prompts");
		await manager.refresh("fx", "resources");
		await manager.refresh("fx", "tools");
		expect(seen).toEqual([]);
		setTools([SEARCH_TOOL, { name: "added", inputSchema: { type: "object" } }]);
		await manager.refresh("fx", "tools");
		expect(seen).toEqual(["tools"]);
		stop();
		setTools([SEARCH_TOOL]);
		await manager.refresh("fx", "tools");
		expect(seen).toEqual(["tools"]);
		await manager.terminateAll();
	});

	it("reads, subscribes, unsubscribes, and renders prompts", async () => {
		const { manager, subscribed } = await fixture(logger);
		const read = await manager.readResource("fx", "file:///a.txt");
		expect(read.contents[0]).toMatchObject({ text: "hello resource" });
		await manager.subscribeResource("fx", "file:///a.txt");
		await manager.subscribeResource("fx", "file:///a.txt");
		expect(subscribed).toEqual(["file:///a.txt", "file:///a.txt"]);
		expect(manager.getServerStates().get("fx")?.subscriptions).toEqual(["file:///a.txt"]);
		await manager.unsubscribeResource("fx", "file:///a.txt");
		expect(manager.getServerStates().get("fx")?.subscriptions).toEqual([]);
		const prompt = await manager.getPrompt("fx", "review", { diff: "+x" });
		expect(prompt.messages[0]?.content).toMatchObject({ text: "Review: +x" });
		await expect(manager.readResource("nope", "x")).rejects.toThrow("is not running");
		await manager.terminateAll();
	});

	it("rejects subscriptions on a server without resources.subscribe", async () => {
		const { manager } = await fixture(logger, false);
		await expect(manager.subscribeResource("fx", "file:///a")).rejects.toThrow(
			"does not support resource subscriptions",
		);
		await manager.terminateAll();
	});

	describe("tool results", () => {
		it("appends structuredContent when no text mirrors it and validates the outputSchema", async () => {
			const { manager, callResult } = await fixture(logger);
			callResult.value = {
				content: [{ type: "text", text: "found" }],
				structuredContent: { count: "three" },
			};
			const result = await proxyToolCall(
				manager,
				{ serverName: "fx", toolName: "search" },
				{},
				"h",
			);
			const text = textOf(result);
			expect(result.isError).toBeUndefined();
			expect(text).toContain('"count": "three"');
			expect(text).toContain("does not match the tool's outputSchema");
			await manager.terminateAll();
		});

		it("does not duplicate structuredContent already serialized in a text block", async () => {
			const { manager, callResult } = await fixture(logger);
			callResult.value = {
				content: [{ type: "text", text: JSON.stringify({ count: 3 }, null, 2) }],
				structuredContent: { count: 3 },
			};
			const result = await proxyToolCall(
				manager,
				{ serverName: "fx", toolName: "search" },
				{},
				"h",
			);
			expect(result.content).toHaveLength(2);
			await manager.terminateAll();
		});

		it("formats resource_link blocks", async () => {
			const { manager, callResult } = await fixture(logger);
			callResult.value = {
				content: [
					{
						type: "resource_link",
						uri: "file:///a.txt",
						name: "a",
						mimeType: "text/plain",
						size: 12,
						description: "first doc",
					},
				],
				structuredContent: { count: 1 },
			};
			const text = textOf(
				await proxyToolCall(manager, { serverName: "fx", toolName: "search" }, {}, "h"),
			);
			expect(text).toContain(
				"[resource link: a <file:///a.txt> (text/plain, 12 bytes) — first doc; read it with resources/read]",
			);
			expect(text).not.toContain("unsupported MCP content type");
			await manager.terminateAll();
		});

		it("structuredContentBlocks covers missing structured output and error results", () => {
			const schema = SEARCH_TOOL.outputSchema;
			expect(textOf({ content: structuredContentBlocks({ content: [] }, schema) })).toContain(
				"returned no structuredContent",
			);
			expect(structuredContentBlocks({ content: [], isError: true }, schema)).toEqual([]);
			expect(structuredContentBlocks({ content: [] }, undefined)).toEqual([]);
			expect(
				structuredContentBlocks(
					{ content: [{ type: "text", text: '{"count":2}' }], structuredContent: { count: 2 } },
					schema,
				),
			).toEqual([]);
			expect(
				textOf({
					content: structuredContentBlocks(
						{ content: [{ type: "text", text: "not json" }], structuredContent: { count: 2 } },
						{ type: "not-a-type" },
					),
				}),
			).toContain("Structured content");
		});

		it("formatResourceLink falls back to the uri as label", () => {
			expect(formatResourceLink({ type: "resource_link", uri: "x://y" })).toBe(
				"[resource link: x://y <x://y>; read it with resources/read]",
			);
			expect(formatResourceLink({ uri: "x://y", title: "T", name: "n" })).toContain("T <x://y>");
		});
	});

	describe("session helper tools", () => {
		it("lists, reads, subscribes, and renders prompts through the helper tools", async () => {
			const { manager } = await fixture(logger);
			const tools = buildMcpHelperTools(manager, "host");
			expect(tools.map((t) => t.definition.function.name)).toEqual([
				MCP_RESOURCES_TOOL,
				MCP_PROMPTS_TOOL,
			]);
			const [resources, prompts] = tools.map((t) => t.handler);
			const signal = new AbortController().signal;
			const call = (handler: typeof resources, args: Record<string, unknown>) =>
				handler(args, signal, testDir);

			expect(textOf(await call(resources, { action: "list" }))).toContain(
				"fx: Doc A <file:///a.txt> (text/plain)",
			);
			expect(textOf(await call(resources, { action: "templates", server: "fx" }))).toContain(
				"fx: files <file:///{path}> — Any file",
			);
			expect(
				textOf(await call(resources, { action: "read", server: "fx", uri: "file:///a.txt" })),
			).toContain("hello resource");
			expect(
				textOf(await call(resources, { action: "subscribe", server: "fx", uri: "file:///a.txt" })),
			).toContain("Subscribed");
			expect(textOf(await call(resources, { action: "list", server: "fx" }))).toContain(
				"[subscribed]",
			);
			expect(
				textOf(
					await call(resources, { action: "unsubscribe", server: "fx", uri: "file:///a.txt" }),
				),
			).toContain("Unsubscribed");
			expect((await call(resources, { action: "read" })).isError).toBe(true);
			expect((await call(resources, { action: "bogus", server: "fx", uri: "u" })).isError).toBe(
				true,
			);
			expect((await call(resources, { action: "list", server: "nope" })).isError).toBe(true);

			expect(textOf(await call(prompts, { action: "list" }))).toContain(
				"fx: Code review (review)(diff, tone?) — Review a diff",
			);
			const rendered = textOf(
				await call(prompts, {
					action: "get",
					server: "fx",
					name: "review",
					arguments: { diff: "+y" },
				}),
			);
			expect(rendered).toContain("[user]");
			expect(rendered).toContain("Review: +y");
			expect((await call(prompts, { action: "get", server: "fx" })).isError).toBe(true);
			expect((await call(prompts, { action: "nope" })).isError).toBe(true);
			await manager.terminateAll();
		});

		it("describes annotations and outputSchema in tool metadata", () => {
			expect(describeMcpToolMetadata(SEARCH_TOOL as unknown as Tool)).toBe(
				'[MCP hints: "Search issues"; read-only, idempotent, open-world, returns structured output]',
			);
			expect(
				describeMcpToolMetadata({
					name: "rm",
					inputSchema: { type: "object" },
					annotations: { title: "Remove", destructiveHint: true, openWorldHint: false },
				} as Tool),
			).toBe('[MCP hints: "Remove"; destructive, closed-world]');
			expect(
				describeMcpToolMetadata({
					name: "w",
					inputSchema: { type: "object" },
					annotations: { destructiveHint: false },
				} as Tool),
			).toBe("[MCP hints: non-destructive]");
			expect(describeMcpToolMetadata({ name: "x", inputSchema: { type: "object" } } as Tool)).toBe(
				"",
			);
		});
	});

	describe("registry integration", () => {
		it("adds helper tools and annotation hints, and resyncs on list_changed", async () => {
			const { manager, raw, setTools } = await fixture(logger);
			const options = { hostname: "h" };
			const toolSet = buildToolSet({
				...options,
				mcpManager: manager,
				mcpTools: manager.getRunningTools(),
			});
			const search = toolSet.tools.find((t) => t.function.name === "boundless_mcp_fx_search");
			expect(search?.function.description).toContain("read-only");
			expect(toolSet.handlers.has(MCP_RESOURCES_TOOL)).toBe(true);
			expect(toolSet.handlers.has(MCP_PROMPTS_TOOL)).toBe(true);

			const handlers = toolSet.handlers;
			let rebuilt = 0;
			const stop = keepToolSetInSync(manager, toolSet, options, () => {
				rebuilt++;
			});
			setTools([{ name: "fresh", inputSchema: { type: "object" } }]);
			const event = nextEvent(manager, "tools");
			await raw.notification({ method: "notifications/tools/list_changed" });
			await event;
			expect(rebuilt).toBe(1);
			expect(toolSet.handlers).toBe(handlers);
			expect(handlers.has("boundless_mcp_fx_fresh")).toBe(true);
			expect(handlers.has("boundless_mcp_fx_search")).toBe(false);
			expect(toolSet.toolNameMapping.get("boundless_mcp_fx_fresh")).toEqual({
				serverName: "fx",
				toolName: "fresh",
			});

			// resource-updated events do not rebuild.
			const updated = nextEvent(manager, "resource-updated");
			await raw.notification({ method: "notifications/resources/updated", params: { uri: "u" } });
			await updated;
			expect(rebuilt).toBe(1);
			stop();
			await manager.terminateAll();
		});

		it("forwards MCP server instructions into the session prompt", async () => {
			const entries = [
				{ serverName: "fx", title: "Fixture", instructions: " Do X. " },
				{ serverName: "empty", instructions: "   " },
			];
			expect(formatMcpInstructions(entries)).toBe(
				'<mcp-server-instructions server="fx" title="Fixture" note="Instructions from the boundless-local MCP server; its tools are named boundless_mcp_fx_*.">\nDo X.\n</mcp-server-instructions>',
			);
			expect(formatMcpInstructions()).toBe("");
			const prompt = await buildSessionPrompt(testDir, "h", { mcpInstructions: entries });
			expect(prompt.systemPromptAddition).toContain('<mcp-server-instructions server="fx"');
			expect(prompt.legacySystemPromptAddition).toContain("Do X.");
			const bare = await buildSessionPrompt(testDir, "h");
			expect(bare.systemPromptAddition).not.toContain("mcp-server-instructions");
		});
	});

	describe("McpView detail lines", () => {
		it("renders serverInfo, counts, subscriptions, instructions, and auth URLs", async () => {
			const { manager } = await fixture(logger);
			await manager.subscribeResource("fx", "file:///a.txt");
			const lines = serverDetailLines(manager.getServerStates().get("fx"));
			expect(lines).toEqual([
				"Fixture Server (fixture-server) v2.1.0",
				"1 tools · 2 resources · 1 templates · 1 prompts · 1 subscribed",
				"instructions: Use search before editing.",
			]);
			await manager.terminateAll();
		});

		it("handles missing state, untitled servers, long instructions, and auth URLs", () => {
			expect(serverDetailLines(undefined)).toEqual([]);
			expect(
				serverDetailLines({
					status: "auth-required",
					authUrl: "https://as.example/authorize",
					serverInfo: { name: "s", version: "1" },
					instructions: "x".repeat(150),
				}),
			).toEqual([
				"authorize: https://as.example/authorize",
				"s v1",
				`instructions: ${"x".repeat(99)}…`,
			]);
		});
	});
});
