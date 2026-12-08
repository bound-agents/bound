/**
 * Session-facing MCP helpers: tool-description metadata from `tools/list`
 * annotations, and the `boundless_mcp_resources` / `boundless_mcp_prompts`
 * tools that expose resources and prompts of running servers to the agent.
 */
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolDefinition } from "@bound/client";
import type { ContentBlock } from "@bound/llm";
import type { Tool } from "@modelcontextprotocol/client";
import { formatMcpProvenance } from "../tools/provenance";
import type { ToolHandler, ToolResult } from "../tools/types";
import type { McpServerManager, McpServerState } from "./manager";
import { mapMcpContentItem } from "./proxy";

export const MCP_RESOURCES_TOOL = "boundless_mcp_resources";
export const MCP_PROMPTS_TOOL = "boundless_mcp_prompts";

/**
 * One-line summary of a tool's `annotations` (and `outputSchema`) for its
 * description, e.g. `[MCP: "Search issues"; read-only, idempotent]`. Empty
 * when the tool carries no metadata. Annotations are hints from the server,
 * not guarantees, and the prefix says so.
 */
export function describeMcpToolMetadata(tool: Tool): string {
	const annotations = tool.annotations ?? {};
	const hints: string[] = [];
	if (annotations.readOnlyHint === true) hints.push("read-only");
	if (annotations.readOnlyHint !== true && annotations.destructiveHint === true) {
		hints.push("destructive");
	}
	if (annotations.readOnlyHint !== true && annotations.destructiveHint === false) {
		hints.push("non-destructive");
	}
	if (annotations.idempotentHint === true) hints.push("idempotent");
	if (annotations.openWorldHint === true) hints.push("open-world");
	if (annotations.openWorldHint === false) hints.push("closed-world");
	if (tool.outputSchema) hints.push("returns structured output");
	const title = tool.title ?? annotations.title;
	const parts: string[] = [];
	if (title) parts.push(JSON.stringify(title));
	if (hints.length > 0) parts.push(hints.join(", "));
	return parts.length > 0 ? `[MCP hints: ${parts.join("; ")}]` : "";
}

function text(value: string): ContentBlock {
	return { type: "text", text: value };
}

function errorResult(provenance: ContentBlock, message: string): ToolResult {
	return { content: [provenance, text(message)], isError: true };
}

function stringArg(args: Record<string, unknown>, key: string): string | undefined {
	const value = args[key];
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function runningStates(manager: McpServerManager): Array<[string, McpServerState]> {
	return Array.from(manager.getServerStates()).filter(([, state]) => state.status === "running");
}

function supports(state: McpServerState, capability: "resources" | "prompts"): boolean {
	return Boolean(state.client?.getServerCapabilities()?.[capability]);
}

/** Running server names whose capabilities advertise resources or prompts. */
function serversWith(manager: McpServerManager, capability: "resources" | "prompts"): string[] {
	return runningStates(manager)
		.filter(([, state]) => supports(state, capability))
		.map(([name]) => name);
}

function mcpMediaDir(): string {
	return join(tmpdir(), "boundless-mcp-media");
}

async function listResources(
	manager: McpServerManager,
	servers: string[],
	templates: boolean,
): Promise<string> {
	const lines: string[] = [];
	for (const serverName of servers) {
		await manager.refresh(serverName, "resources");
		const state = manager.getServerStates().get(serverName);
		if (!state) continue;
		if (templates) {
			for (const template of state.resourceTemplates) {
				const mime = template.mimeType ? ` (${template.mimeType})` : "";
				const description = template.description ? ` — ${template.description}` : "";
				lines.push(
					`${serverName}: ${template.title ?? template.name} <${template.uriTemplate}>${mime}${description}`,
				);
			}
		} else {
			for (const resource of state.resources) {
				const mime = resource.mimeType ? ` (${resource.mimeType})` : "";
				const description = resource.description ? ` — ${resource.description}` : "";
				const subscribed = state.subscriptions.includes(resource.uri) ? " [subscribed]" : "";
				lines.push(
					`${serverName}: ${resource.title ?? resource.name} <${resource.uri}>${mime}${description}${subscribed}`,
				);
			}
		}
	}
	if (lines.length === 0) return templates ? "No resource templates." : "No resources.";
	return lines.join("\n");
}

function createResourcesTool(
	manager: McpServerManager,
	hostname: string,
): { definition: ToolDefinition; handler: ToolHandler } {
	const definition: ToolDefinition = {
		type: "function",
		function: {
			name: MCP_RESOURCES_TOOL,
			description:
				"(Runs on the Boundless Satellite Station.) Browse and read resources exposed by the boundless-local MCP servers. Actions: list (resources, paginated server-side and merged), templates (resource URI templates), read (fetch one resource by server + uri), subscribe / unsubscribe (resource update notifications, when the server supports them).",
			parameters: {
				type: "object",
				properties: {
					action: {
						type: "string",
						enum: ["list", "templates", "read", "subscribe", "unsubscribe"],
					},
					server: {
						type: "string",
						description: "MCP server name. Optional for list/templates (defaults to all).",
					},
					uri: { type: "string", description: "Resource URI for read/subscribe/unsubscribe." },
				},
				required: ["action"],
				additionalProperties: false,
			},
		},
	};
	const handler: ToolHandler = async (args) => {
		const action = stringArg(args, "action") ?? "";
		const server = stringArg(args, "server");
		const uri = stringArg(args, "uri");
		const provenance = formatMcpProvenance(hostname, server ?? "*", `resources/${action}`);
		try {
			if (action === "list" || action === "templates") {
				const servers = server ? [server] : serversWith(manager, "resources");
				return {
					content: [
						provenance,
						text(await listResources(manager, servers, action === "templates")),
					],
				};
			}
			if (!server || !uri) return errorResult(provenance, `${action} requires server and uri`);
			if (action === "read") {
				const result = await manager.readResource(server, uri);
				const blocks: ContentBlock[] = [provenance];
				for (const contents of result.contents ?? []) {
					blocks.push(mapMcpContentItem({ type: "resource", resource: contents }, mcpMediaDir()));
				}
				if (blocks.length === 1) blocks.push(text(`Resource ${uri} returned no contents`));
				return { content: blocks };
			}
			if (action === "subscribe") {
				await manager.subscribeResource(server, uri);
				return { content: [provenance, text(`Subscribed to ${uri} on ${server}`)] };
			}
			if (action === "unsubscribe") {
				await manager.unsubscribeResource(server, uri);
				return { content: [provenance, text(`Unsubscribed from ${uri} on ${server}`)] };
			}
			return errorResult(provenance, `Unknown action: ${action}`);
		} catch (error) {
			return errorResult(provenance, error instanceof Error ? error.message : String(error));
		}
	};
	return { definition, handler };
}

function stringRecord(value: unknown): Record<string, string> | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const result: Record<string, string> = {};
	for (const [key, entry] of Object.entries(value)) result[key] = String(entry);
	return result;
}

async function listPrompts(manager: McpServerManager, servers: string[]): Promise<string> {
	const lines: string[] = [];
	for (const serverName of servers) {
		await manager.refresh(serverName, "prompts");
		const state = manager.getServerStates().get(serverName);
		for (const prompt of state?.prompts ?? []) {
			const args = (prompt.arguments ?? [])
				.map((arg) => `${arg.name}${arg.required ? "" : "?"}`)
				.join(", ");
			const description = prompt.description ? ` — ${prompt.description}` : "";
			lines.push(
				`${serverName}: ${prompt.title ?? prompt.name} (${prompt.name})(${args})${description}`,
			);
		}
	}
	return lines.length > 0 ? lines.join("\n") : "No prompts.";
}

function createPromptsTool(
	manager: McpServerManager,
	hostname: string,
): { definition: ToolDefinition; handler: ToolHandler } {
	const definition: ToolDefinition = {
		type: "function",
		function: {
			name: MCP_PROMPTS_TOOL,
			description:
				"(Runs on the Boundless Satellite Station.) List and render prompts exposed by the boundless-local MCP servers. Actions: list (all prompts with their arguments; `?` marks optional), get (render one prompt by server + name with string arguments).",
			parameters: {
				type: "object",
				properties: {
					action: { type: "string", enum: ["list", "get"] },
					server: {
						type: "string",
						description: "MCP server name. Optional for list (defaults to all).",
					},
					name: { type: "string", description: "Prompt name for get." },
					arguments: {
						type: "object",
						additionalProperties: { type: "string" },
						description: "Prompt arguments for get.",
					},
				},
				required: ["action"],
				additionalProperties: false,
			},
		},
	};
	const handler: ToolHandler = async (args) => {
		const action = stringArg(args, "action") ?? "";
		const server = stringArg(args, "server");
		const provenance = formatMcpProvenance(hostname, server ?? "*", `prompts/${action}`);
		try {
			if (action === "list") {
				const servers = server ? [server] : serversWith(manager, "prompts");
				return { content: [provenance, text(await listPrompts(manager, servers))] };
			}
			if (action === "get") {
				const name = stringArg(args, "name");
				if (!server || !name) return errorResult(provenance, "get requires server and name");
				const result = await manager.getPrompt(server, name, stringRecord(args.arguments));
				const blocks: ContentBlock[] = [provenance];
				if (result.description) blocks.push(text(result.description));
				for (const message of result.messages ?? []) {
					blocks.push(text(`[${message.role}]`));
					blocks.push(mapMcpContentItem(message.content as Record<string, unknown>, mcpMediaDir()));
				}
				return { content: blocks };
			}
			return errorResult(provenance, `Unknown action: ${action}`);
		} catch (error) {
			return errorResult(provenance, error instanceof Error ? error.message : String(error));
		}
	};
	return { definition, handler };
}

/**
 * The resource/prompt helper tools warranted by the currently running
 * servers: each is offered only while at least one server advertises the
 * matching capability.
 */
export function buildMcpHelperTools(
	manager: McpServerManager,
	hostname: string,
): Array<{ definition: ToolDefinition; handler: ToolHandler }> {
	const tools: Array<{ definition: ToolDefinition; handler: ToolHandler }> = [];
	if (serversWith(manager, "resources").length > 0)
		tools.push(createResourcesTool(manager, hostname));
	if (serversWith(manager, "prompts").length > 0) tools.push(createPromptsTool(manager, hostname));
	return tools;
}
