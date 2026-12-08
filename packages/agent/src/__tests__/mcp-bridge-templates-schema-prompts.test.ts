/**
 * MCP bridge surface for #519 (resource templates), #520 (outputSchema,
 * title, openWorldHint), and #522 (prompt media, completion/complete).
 */

import type Database from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import type { CommandContext } from "@bound/sandbox";
import type { Logger } from "@bound/shared";
import { TypedEventEmitter } from "@bound/shared";
import { formatMcpHelp, generateMCPCommands, updateHostMCPInfo } from "../mcp-bridge";
import type { MCPClient, Tool } from "../mcp-client";

const PNG_B64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

async function hostDb(siteId: string): Promise<Database> {
	const { applySchema, createDatabase } = await import("@bound/core");
	const db = createDatabase(":memory:");
	applySchema(db);
	db.run(
		"INSERT INTO hosts (site_id, host_name, modified_at, deleted, work_spool_capable) VALUES (?, ?, ?, 0, 1)",
		[siteId, "host", new Date().toISOString()],
	);
	return db;
}

function ctx(db: Database): CommandContext {
	const logger: Logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
	return { db, siteId: "site", eventBus: new TypedEventEmitter(), logger };
}

const weatherTool: Tool = {
	name: "weather",
	title: "Weather lookup",
	description: "Current weather",
	inputSchema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
	outputSchema: {
		type: "object",
		properties: { temperature: { type: "number", description: "Celsius" } },
		required: ["temperature"],
	},
	annotations: { readOnlyHint: true, openWorldHint: false },
};

function makeClient(overrides: Record<string, unknown> = {}): MCPClient {
	return {
		getConfig: () => ({ name: "wx", transport: "stdio", command: "x" }),
		isConnected: () => true,
		listTools: async () => [weatherTool],
		listResources: async () => [],
		listPrompts: async () => [
			{
				name: "greet",
				description: "Say hi",
				arguments: [{ name: "who", required: true }, { name: "lang" }],
			},
		],
		listResourceTemplates: async () => [
			{ uriTemplate: "wx://forecast/{city}", name: "forecast", mimeType: "application/json" },
		],
		getServerDescription: () => "weather",
		getServerInstructions: () => undefined,
		getServerInfo: () => undefined,
		getServerCapabilities: () => ({ tools: {}, prompts: {}, resources: {}, completions: {} }),
		...overrides,
	} as unknown as MCPClient;
}

describe("formatMcpHelp (#520)", () => {
	it("renders title, hints, and the output schema for one subcommand", () => {
		const help = formatMcpHelp("wx", [weatherTool], "weather");
		expect(help.exitCode).toBe(0);
		expect(help.stdout).toContain("weather [Weather lookup] — Current weather");
		expect(help.stdout).toContain("Hints: readOnlyHint=true, openWorldHint=false");
		expect(help.stdout).toContain("Output schema (structuredContent):");
		expect(help.stdout).toContain("  temperature (required, number) — Celsius");
	});

	it("renders a non-object output schema inline", () => {
		const tool: Tool = {
			name: "count",
			inputSchema: { type: "object" },
			outputSchema: { type: "object", additionalProperties: { type: "integer" } },
		};
		const help = formatMcpHelp("wx", [tool], "count");
		expect(help.stdout).toContain('{"type":"object","additionalProperties":{"type":"integer"}}');
		expect(help.stdout).not.toContain("Hints:");
	});
});

describe("updateHostMCPInfo capability capture", () => {
	it("replicates title, outputSchema, openWorldHint, prompt arguments, and templates", async () => {
		const db = await hostDb("site");
		await updateHostMCPInfo(db, "site", new Map([["wx", makeClient()]]));
		const row = db
			.query("SELECT mcp_capabilities, mcp_tool_annotations FROM hosts WHERE site_id = ?")
			.get("site") as { mcp_capabilities: string; mcp_tool_annotations: string };
		const caps = JSON.parse(row.mcp_capabilities).wx;
		expect(caps.tools[0]).toMatchObject({
			name: "weather",
			title: "Weather lookup",
			outputSchema: weatherTool.outputSchema,
		});
		expect(caps.prompts[0].arguments).toEqual([{ name: "who", required: true }, { name: "lang" }]);
		expect(caps.resourceTemplates).toEqual([
			{ uriTemplate: "wx://forecast/{city}", name: "forecast", mimeType: "application/json" },
		]);
		expect(JSON.parse(row.mcp_tool_annotations).wx.weather).toEqual({
			readOnlyHint: true,
			openWorldHint: false,
		});
		db.close();
	});

	it("flags an oversized outputSchema instead of storing it", async () => {
		const db = await hostDb("site");
		const big: Tool = {
			...weatherTool,
			outputSchema: { type: "object", description: "x".repeat(5000) },
		};
		await updateHostMCPInfo(
			db,
			"site",
			new Map([["wx", makeClient({ listTools: async () => [big] })]]),
		);
		const row = db.query("SELECT mcp_capabilities FROM hosts WHERE site_id = ?").get("site") as {
			mcp_capabilities: string;
		};
		const tool = JSON.parse(row.mcp_capabilities).wx.tools[0];
		expect(tool.outputSchema).toBeUndefined();
		expect(tool.outputSchemaTruncated).toBe(true);
		db.close();
	});
});

describe("meta-commands", () => {
	it("prompts lists arguments, marking required ones", async () => {
		const { commands } = await generateMCPCommands(new Map([["wx", makeClient()]]));
		const prompts = commands.find((c) => c.name === "prompts");
		const out = await prompts?.handler({}, ctx({} as Database));
		expect(out?.stdout).toBe("wx: greet (Say hi) [args: who*, lang]\n");
	});

	it("resource-templates lists each server's templates", async () => {
		const { commands } = await generateMCPCommands(
			new Map([
				["wx", makeClient()],
				[
					"plain",
					makeClient({
						getServerCapabilities: () => ({ tools: {} }),
						listResourceTemplates: undefined,
					}),
				],
			]),
		);
		const cmd = commands.find((c) => c.name === "resource-templates");
		const out = await cmd?.handler({}, ctx({} as Database));
		expect(out?.stdout).toBe("wx: wx://forecast/{city} (forecast) application/json\n");
	});

	it("complete forwards prompt and template references with context", async () => {
		const calls: unknown[] = [];
		const client = makeClient({
			complete: async (ref: unknown, argument: unknown, context: unknown) => {
				calls.push({ ref, argument, context });
				return { values: ["Paris", "Perth"], total: 7, hasMore: true };
			},
		});
		const { commands } = await generateMCPCommands(new Map([["wx", client]]));
		const cmd = commands.find((c) => c.name === "complete");
		const prompt = await cmd?.handler(
			{ server: "wx", prompt: "greet", argument: "who", value: "P", lang: "fr" },
			ctx({} as Database),
		);
		expect(prompt?.stdout).toBe("Paris\nPerth\n(2 shown, 7 total)\n");
		const template = await cmd?.handler(
			{ server: "wx", template: "wx://forecast/{city}", argument: "city" },
			ctx({} as Database),
		);
		expect(template?.exitCode).toBe(0);
		expect(calls).toEqual([
			{
				ref: { type: "ref/prompt", name: "greet" },
				argument: { name: "who", value: "P" },
				context: { lang: "fr" },
			},
			{
				ref: { type: "ref/resource", uri: "wx://forecast/{city}" },
				argument: { name: "city", value: "" },
				context: {},
			},
		]);
	});

	it("complete reports usage, unknown servers, and server errors", async () => {
		const client = makeClient({
			complete: async () => {
				throw new Error("boom");
			},
		});
		const { commands } = await generateMCPCommands(new Map([["wx", client]]));
		const cmd = commands.find((c) => c.name === "complete");
		const usage = await cmd?.handler({ server: "wx" }, ctx({} as Database));
		expect(usage?.exitCode).toBe(1);
		expect(usage?.stderr).toContain("Usage: complete");
		const help = await cmd?.handler({ help: "" }, ctx({} as Database));
		expect(help?.exitCode).toBe(0);
		expect(help?.stdout).toContain("Usage: complete");
		const missing = await cmd?.handler(
			{ server: "nope", prompt: "p", argument: "a" },
			ctx({} as Database),
		);
		expect(missing?.stderr).toBe("Server not connected: nope\n");
		const failed = await cmd?.handler(
			{ server: "wx", prompt: "p", argument: "a" },
			ctx({} as Database),
		);
		expect(failed?.stderr).toBe("Failed to complete: boom\n");
	});

	it("prompt routes media through the tool-result attachment pipeline", async () => {
		const db = await hostDb("site");
		const client = makeClient({
			invokePrompt: async () => ({
				messages: [
					{ role: "user", content: "see image" },
					{ role: "user", content: "[image attached: image/png]" },
				],
				images: [{ media_type: "image/png", data: PNG_B64 }],
				documents: [{ media_type: "audio/wav", data: "AAAA" }],
			}),
		});
		const { commands } = await generateMCPCommands(new Map([["wx", client]]));
		const cmd = commands.find((c) => c.name === "prompt");
		const out = await cmd?.handler({ name: "wx/greet" }, ctx(db));
		const blocks = JSON.parse(out?.stdout ?? "[]") as Array<Record<string, unknown>>;
		expect(blocks[0]).toEqual({ type: "text", text: "see image\n[image attached: image/png]" });
		expect(blocks[1]).toMatchObject({ type: "image", source: { media_type: "image/png" } });
		expect(blocks[2]).toMatchObject({
			type: "document",
			source: { type: "file_ref", media_type: "audio/wav" },
		});
		db.close();
	});
});
