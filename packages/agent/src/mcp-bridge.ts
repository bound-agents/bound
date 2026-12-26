/**
 * MCP Bridge for auto-generating defineCommands from MCP tools.
 * Implements MCP tool discovery and command generation per spec §7.3.
 */

import type { Database } from "bun:sqlite";
import { findThreadOwnerId, getMcpDisabledTools, updateRow } from "@bound/core";
import type { CommandContext, CommandDefinition, CommandResult } from "@bound/sandbox";
import { loopContextStorage } from "@bound/sandbox";
import { createLogger, formatError, mcpApprovalUnavailable } from "@bound/shared";
import type { Tool } from "@modelcontextprotocol/server";
import { coerceArgsFromSchema, mergeRepeatedFlags } from "./mcp-arg-coercion";
import { AuthChallengeRaisedError } from "./mcp-auth/oauth-provider";
import { upsertWaiter } from "./mcp-auth/waiters";
import type { MCPClient, McpRequestOptions } from "./mcp-client";
import { MCP_RESOURCE_MOUNT, mcpResourcePath } from "./mcp-resource-paths";
import { MAX_PUBLISHED_SKILLS, type PublishedSkill, toPublishedSkill } from "./mcp-skills";
import { formatMcpTaskStatus, type McpTaskRef } from "./mcp-tasks";
import { type EligibleHost, findEligibleHosts, routeRelayRequest } from "./relay-router";
import { persistBinaryResource } from "./tool-result-images";

/**
 * Request options for one MCP tool call made from a bridge command (#521):
 * the invoking command's abort signal cancels the upstream request (the SDK
 * sends `notifications/cancelled`), and `notifications/progress` updates are
 * re-emitted as ephemeral `mcp:progress` events for the thread's live
 * subscribers.
 */
function mcpRequestOptionsFor(
	ctx: CommandContext,
	server: string,
	tool: string,
): McpRequestOptions {
	const threadId = ctx.threadId;
	return {
		...(ctx.signal && { signal: ctx.signal }),
		...(threadId && {
			threadId,
			onProgress: (update) => {
				ctx.eventBus.emit("mcp:progress", { thread_id: threadId, server, tool, ...update });
			},
			// MCP Tasks state transitions (#516) ride the same live status channel.
			onTaskStatus: (update) => {
				ctx.eventBus.emit("mcp:progress", {
					thread_id: threadId,
					server,
					tool,
					progress: 0,
					message: formatMcpTaskStatus(update),
				});
			},
		}),
	};
}

/** Render persisted MCP task references as one tab-separated line each. */
export function formatMcpTaskRefs(serverName: string, refs: McpTaskRef[]): string {
	if (refs.length === 0) return `No MCP tasks recorded for ${serverName}\n`;
	const lines = refs.map((ref) => `${ref.taskId}\t${ref.tool}\t${ref.status}\t${ref.createdAt}`);
	return `${["task_id\ttool\tstatus\tcreated_at", ...lines].join("\n")}\n`;
}

/**
 * Reserved task-management flags on an MCP server command (#516):
 * `--tasks` lists persisted references, `--task-resume <id>` waits for a
 * task's result, `--task-cancel <id>` sends `tasks/cancel`.
 */
async function runMcpTaskFlag(
	client: MCPClient,
	serverName: string,
	args: Record<string, string>,
	ctx: CommandContext,
): Promise<CommandResult | undefined> {
	try {
		if (args.tasks !== undefined) {
			return {
				stdout: formatMcpTaskRefs(serverName, client.listTaskRefs()),
				stderr: "",
				exitCode: 0,
			};
		}
		const cancelId = args["task-cancel"];
		if (cancelId !== undefined) {
			await client.cancelTask(cancelId);
			return { stdout: `Cancelled MCP task ${cancelId}\n`, stderr: "", exitCode: 0 };
		}
		const resumeId = args["task-resume"];
		if (resumeId !== undefined) {
			const tool = client.listTaskRefs().find((ref) => ref.taskId === resumeId)?.tool ?? "";
			const result = await client.resumeTask(resumeId, mcpRequestOptionsFor(ctx, serverName, tool));
			return {
				stdout: result.content,
				stderr: result.isError ? result.content : "",
				exitCode: result.isError ? 1 : 0,
			};
		}
	} catch (error) {
		return { stdout: "", stderr: `${formatError(error)}\n`, exitCode: 1 };
	}
	return undefined;
}

/**
 * Cap a description string to maxLen characters, truncating with "…" if needed.
 */
function capDescription(s: string, maxLen = 80): string {
	return s.length <= maxLen ? s : `${s.slice(0, maxLen - 1)}…`;
}

const logger = createLogger("@bound/agent", "mcp-bridge");

/** Cap on a non-object outputSchema rendered inline in subcommand help. */
const MAX_HELP_SCHEMA_CHARS = 1000;

/**
 * Project the MCP Apps tool binding used by both command dispatch and the
 * replicated capability inventory. Keep the string guard at this boundary:
 * untyped server metadata must not enter either persisted projection.
 */
function getToolUiResourceUri(tool: Tool): string | undefined {
	const resourceUri = (tool as { _meta?: { ui?: { resourceUri?: unknown } } })._meta?.ui
		?.resourceUri;
	return typeof resourceUri === "string" ? resourceUri : undefined;
}

/**
 * Record one MCP tool dispatch on the loop-context store (#682). The exec
 * wrapper lifts the list onto the shell result and the agent loop persists it
 * as `metadata.mcp_calls` on the tool_result row, which the per-tool call
 * counts read. Called only on paths that actually send a call; help listings,
 * disabled tools, and unknown subcommands never record.
 */
function recordMcpCall(server: string, tool: string): void {
	const store = loopContextStorage.getStore();
	if (!store) return;
	if (!store.mcpCalls) store.mcpCalls = [];
	store.mcpCalls.push({ server, tool });
}

/**
 * Format a single resource_link as a structured text annotation.
 *
 * MCP `resource_link` items point at a resource without inlining bytes, so
 * the model needs enough metadata to decide whether to dereference. MCP
 * resources are mounted read-only under `/mcp/<server>/...`; when the
 * producing server is known the annotation names the resource's VFS path so
 * the agent can `bms_read` (or `cat`) it verbatim.
 */
export function formatResourceLink(
	link: {
		uri: string;
		name?: string;
		mimeType?: string;
		description?: string;
	},
	serverName?: string,
): string {
	const parts = [`[Resource link: uri=${link.uri}`];
	if (link.name) parts.push(` name=${JSON.stringify(link.name)}`);
	if (link.mimeType) parts.push(` mimeType=${link.mimeType}`);
	if (link.description) parts.push(` description=${JSON.stringify(link.description)}`);
	parts.push("]");
	if (serverName) {
		parts.push(`\nRead with: bms_read ${mcpResourcePath(serverName, link.uri)}`);
	} else {
		parts.push(
			`\nMCP resources are mounted read-only under ${MCP_RESOURCE_MOUNT}/<server>/; locate it with bms_search or find ${MCP_RESOURCE_MOUNT}`,
		);
	}
	return parts.join("");
}

/**
 * Persist a binary resource to the `files` table and return the inserted row's id.
 *
 * Used for MCP `resource` content with non-text payloads (PDFs, structured
 * binary blobs, etc.). The id flows back into a `file_ref` ContentBlock so
 * downstream context-assembly + the AI SDK bridge can resolve the bytes
 * lazily, mirroring the path used for user-uploaded files. Moved to
 * `tool-result-images.ts` so the agent-loop dispatch return can share the
 * same mint for inline-base64 tool-output images (no second write path).
 */

/**
 * Build the JSON ContentBlock[] payload for a tool that returned a mix of
 * text, images, binary documents, and resource links.
 *
 * The layout intentionally mirrors anthropic/openai mixed-content tool
 * results: text first, then media. Images use inline base64 image blocks
 * (small, hot path). Binary documents get persisted to the `files` table
 * and surface as `file_ref` document blocks so context-assembly can resolve
 * them on the next turn. Resource links are rendered as text annotations
 * naming the resource's `/mcp/<server>/...` VFS path — they are not pre-fetched.
 */
function buildToolResultContentBlocks(
	parts: {
		text?: string;
		images?: Array<{ media_type: string; data: string }>;
		documents?: Array<{ media_type: string; data: string; uri?: string }>;
		resourceLinks?: Array<{
			uri: string;
			name?: string;
			mimeType?: string;
			description?: string;
		}>;
		/** Producing MCP server, so resource links can name their `/mcp` path. */
		serverName?: string;
	},
	db: Database,
	siteId: string,
	threadId: string | undefined,
): Array<Record<string, unknown>> {
	const blocks: Array<Record<string, unknown>> = [];
	const textChunks: string[] = [];

	if (parts.text) textChunks.push(parts.text);
	if (parts.resourceLinks) {
		for (const link of parts.resourceLinks) {
			textChunks.push(formatResourceLink(link, parts.serverName));
		}
	}

	if (textChunks.length > 0) {
		blocks.push({ type: "text", text: textChunks.join("\n\n") });
	}

	if (parts.images) {
		for (const img of parts.images) {
			blocks.push({
				type: "image",
				source: { type: "base64", media_type: img.media_type, data: img.data },
			});
		}
	}

	if (parts.documents) {
		const createdBy = findThreadOwnerId(db, threadId);
		for (const doc of parts.documents) {
			const fileId = persistBinaryResource(db, siteId, doc.data, createdBy, doc.uri);
			blocks.push({
				type: "document",
				source: { type: "file_ref", file_id: fileId, media_type: doc.media_type },
				...(doc.uri && { title: doc.uri }),
			});
		}
	}

	return blocks;
}

/**
 * Signal from a remote MCP command handler that indicates a relay request
 * should be sent via the outbox, and the agent loop should enter RELAY_WAIT.
 * Also includes CommandResult fields for type compatibility with handlers.
 */
export interface RelayToolCallRequest {
	outboxEntryId: string;
	targetSiteId: string;
	targetHostName: string;
	toolName: string;
	eligibleHosts: EligibleHost[];
	currentHostIndex: number;
	/**
	 * Idempotency annotations resolved from the target host's
	 * mcp_tool_annotations at dispatch time. Used by the agent retry policy
	 * — present only for relay-routed tools where the target attests the
	 * tool is read-only or idempotent. `{}` means "no info" (target hasn't
	 * synced annotations, or the tool isn't annotated).
	 */
	annotations?: { idempotent?: boolean; readOnly?: boolean };
	// CommandResult fields (required for handler return type compatibility)
	stdout: string;
	stderr: string;
	exitCode: number;
}

/**
 * Type guard to check if a command result is actually a relay request.
 */
export function isRelayRequest(result: unknown): result is RelayToolCallRequest {
	return result != null && typeof result === "object" && "outboxEntryId" in result;
}

/**
 * MCP-spec tool annotations as captured from `listTools()` and synced via
 * the hosts table. Hint fields use the wire-protocol names. The agent's
 * retry policy maps these onto its bare `idempotent`/`readOnly` flags.
 *
 * Returns `{}` for missing host, missing column, parse errors, missing
 * server, or missing tool — the retry path treats any of those the same
 * as "no info".
 */
export function getRemoteMcpToolAnnotations(
	db: Database,
	siteId: string,
	serverName: string,
	toolName: string,
): {
	idempotentHint?: boolean;
	readOnlyHint?: boolean;
	destructiveHint?: boolean;
	openWorldHint?: boolean;
} {
	let row: { mcp_tool_annotations: string | null } | null;
	try {
		row = db
			.query("SELECT mcp_tool_annotations FROM hosts WHERE site_id = ? AND deleted = 0")
			.get(siteId) as { mcp_tool_annotations: string | null } | null;
	} catch {
		return {};
	}
	if (!row?.mcp_tool_annotations) return {};
	let parsed: Record<string, Record<string, Record<string, boolean>>>;
	try {
		parsed = JSON.parse(row.mcp_tool_annotations);
	} catch {
		return {};
	}
	const serverMap = parsed?.[serverName];
	if (!serverMap || typeof serverMap !== "object") return {};
	const toolMap = serverMap[toolName];
	if (!toolMap || typeof toolMap !== "object") return {};
	return toolMap as {
		idempotentHint?: boolean;
		readOnlyHint?: boolean;
		destructiveHint?: boolean;
		openWorldHint?: boolean;
	};
}

/** The four MCP boolean tool hints, in display order. */
const TOOL_HINT_KEYS = [
	"readOnlyHint",
	"destructiveHint",
	"idempotentHint",
	"openWorldHint",
] as const;

/** Human title for a tool: `title`, else `annotations.title`. */
function getToolTitle(tool: Tool): string | undefined {
	const title = tool.title ?? tool.annotations?.title;
	return typeof title === "string" && title.length > 0 ? title : undefined;
}

/**
 * Render one line per parameter from a tool's JSON Schema: name, required/optional,
 * type (with `array of <item type>` for arrays), enum values, and description.
 *
 * Shared by help rendering (formatMcpHelp) and error echo (formatToolParamHint)
 * so a failed call and `--help` describe parameters identically. Takes the raw
 * inputSchema rather than a Tool so the relay path — which caches only schemas —
 * can use it too.
 */
function formatToolParamLines(inputSchema: unknown): string[] {
	const schema = inputSchema as
		{ properties?: Record<string, unknown>; required?: string[] } | undefined;
	const props = schema?.properties ?? {};
	const required = new Set(schema?.required ?? []);
	const lines: string[] = [];
	for (const [param, def] of Object.entries(props)) {
		const propDef = def as {
			description?: string;
			type?: string | string[];
			enum?: unknown[];
			items?: { type?: string };
		};
		const qualifiers: string[] = [required.has(param) ? "required" : "optional"];
		const typeName = Array.isArray(propDef.type) ? propDef.type.join("|") : propDef.type;
		if (typeName === "array") {
			qualifiers.push(propDef.items?.type ? `array of ${propDef.items.type}` : "array");
		} else if (typeName) {
			qualifiers.push(typeName);
		}
		if (Array.isArray(propDef.enum) && propDef.enum.length > 0) {
			qualifiers.push(`one of: ${propDef.enum.join(", ")}`);
		}
		let line = `  ${param} (${qualifiers.join(", ")})`;
		if (propDef.description) line += ` — ${propDef.description}`;
		lines.push(line);
	}
	return lines;
}

/**
 * Compact parameter summary appended to a failed tool call's stderr, so the
 * model can self-correct on the next attempt instead of blind-mutating args
 * across retries (observed: a call failed with "missing required parameter:
 * method" and nothing in the error to correct against). Returns "" for
 * tools with no declared parameters — their error output stays byte-identical.
 */
export function formatToolParamHint(toolName: string, inputSchema: unknown): string {
	const lines = formatToolParamLines(inputSchema);
	if (lines.length === 0) return "";
	return `\n\n${toolName} parameters:\n${lines.join("\n")}\n`;
}

/**
 * Format MCP help text from a tool list, identically regardless of caller.
 *
 * Shared by the local dispatch path (generateMCPCommands handler) and the relay
 * path (RelayProcessor answering a help request against a remote host's live
 * listTools), so `<server> --help` and `<server> <subcommand> --help` look the
 * same whether the server is local or reached over the relay. This is the
 * single source of truth for help rendering — neither path formats inline.
 *
 * @param serverName  Server/command name shown in usage lines.
 * @param tools       The server's advertised tools (from listTools or the dispatch table).
 * @param subcommand  When provided (and not "help"), render parameter-level help
 *                    for that one subcommand; otherwise render the server-level listing.
 */
export function formatMcpHelp(
	serverName: string,
	tools: Tool[],
	subcommand?: string,
): CommandResult {
	// Subcommand-level help: parameter detail for one tool.
	if (subcommand && subcommand !== "help") {
		const tool = tools.find((t) => t.name === subcommand);
		if (!tool) {
			const available = tools.map((t) => t.name).join(", ");
			return {
				stdout: "",
				stderr: `Unknown subcommand: ${subcommand}\nAvailable subcommands: ${available}\n`,
				exitCode: 1,
			};
		}
		let out = `${subcommand}`;
		const title = getToolTitle(tool);
		if (title && title !== subcommand) out += ` [${title}]`;
		if (tool.description) out += ` — ${tool.description}`;
		const annotations = tool.annotations as Record<string, unknown> | undefined;
		const hints = TOOL_HINT_KEYS.filter((key) => typeof annotations?.[key] === "boolean").map(
			(key) => `${key}=${String(annotations?.[key])}`,
		);
		if (hints.length > 0) out += `\n\nHints: ${hints.join(", ")}`;
		out += "\n\nParameters:\n";
		const paramLines = formatToolParamLines(tool.inputSchema);
		out += paramLines.length > 0 ? `${paramLines.join("\n")}\n` : "  (no parameters)\n";
		if (tool.outputSchema) {
			const outputLines = formatToolParamLines(tool.outputSchema);
			out += "\nOutput schema (structuredContent):\n";
			out +=
				outputLines.length > 0
					? `${outputLines.join("\n")}\n`
					: `  ${capDescription(JSON.stringify(tool.outputSchema), MAX_HELP_SCHEMA_CHARS)}\n`;
		}
		return { stdout: out, stderr: "", exitCode: 0 };
	}

	// Server-level help: enumerate every subcommand.
	let out = `${serverName} subcommands:\n\n`;
	for (const tool of tools) {
		const schema = tool.inputSchema as { required?: string[] } | undefined;
		const reqParams = schema?.required ?? [];
		out += `  ${tool.name}`;
		if (tool.description) out += ` — ${tool.description}`;
		if (reqParams.length > 0) out += ` (required: ${reqParams.join(", ")})`;
		out += "\n";
	}
	if (tools.length === 0) {
		out += "  (no subcommands available)\n";
	}
	out += `\nUsage: ${serverName} <subcommand> [--key value ...]\n`;
	out += `Run '${serverName} <subcommand> --help' for parameter details.\n`;
	return { stdout: out, stderr: "", exitCode: 0 };
}

/**
 * Operator-disabled tools for `serverName` (#513). The toggle is an operator
 * convenience layered over the `allow_tools` policy, so an unreadable
 * cluster_config fails open rather than taking every MCP tool down with it.
 */
function readDisabledTools(db: Database, serverName: string): Set<string> {
	try {
		return getMcpDisabledTools(db, serverName);
	} catch {
		return new Set();
	}
}

/** A tool admitted by the MCP server's operator policy. */
export interface MCPDispatchEntry {
	tool: Tool;
	isConfirmed: boolean;
}

/**
 * MCP Apps tool visibility (#584): a tool whose `_meta.ui.visibility` is present
 * and omits `"model"` (e.g. `["app"]`) is callable only by its MCP App UI.
 * It stays out of every model-facing surface — `bms_bash` dispatch, help
 * listings, synthesized server descriptions, and relay execution — while the
 * web MCP App bridge still reaches it through the raw client. Omitted or
 * malformed visibility defaults to model-visible, per the MCP Apps spec.
 */
export function isModelVisibleTool(tool: Tool): boolean {
	const visibility = (tool as { _meta?: { ui?: { visibility?: unknown } } })._meta?.ui?.visibility;
	if (!Array.isArray(visibility)) return true;
	return visibility.includes("model");
}

/**
 * Build the single policy-filtered dispatch registry used by both local and
 * relay MCP execution. Tools absent here must never reach `callTool`.
 */
export function buildMCPDispatchRegistry(
	tools: Tool[],
	config: { allow_tools?: string[]; confirm?: string[] },
	confirmGates: string[] = [],
): Map<string, MCPDispatchEntry> {
	const dispatchTable = new Map<string, MCPDispatchEntry>();
	for (const tool of tools) {
		if (config.allow_tools && !config.allow_tools.includes(tool.name)) continue;
		if (!isModelVisibleTool(tool)) continue;
		dispatchTable.set(tool.name, {
			tool,
			isConfirmed:
				confirmGates.includes(tool.name) || (config.confirm?.includes(tool.name) ?? false),
		});
	}
	return dispatchTable;
}

/**
 * Return type for generateMCPCommands.
 * Carries both the command definitions and a registry of server names
 * for use by help.ts and start.ts.
 */
export interface MCPCommandsResult {
	commands: CommandDefinition[];
	serverNames: Set<string>; // names of server-level MCP commands (excludes meta-commands)
}

/**
 * Generate defineCommands from MCP tools discovered on connected servers.
 * Returns one CommandDefinition per connected server with internal subcommand dispatch,
 * plus the `prompts` / `prompt` meta-commands. MCP resources are not commands:
 * they are files under the read-only `/mcp` VFS mount (McpResourceFs).
 *
 * Calls listTools() on each connected client to enumerate tools.
 */
export async function generateMCPCommands(
	clients: Map<string, MCPClient>,
	confirmGates: Map<string, string[]> = new Map(),
): Promise<MCPCommandsResult> {
	const commands: CommandDefinition[] = [];
	const serverNames = new Set<string>();

	const connectedClients = Array.from(clients).filter(([_serverName, client]) =>
		client.isConnected(),
	);
	const toolInventories = await Promise.all(
		connectedClients.map(async ([serverName, client]) => {
			try {
				return { serverName, client, toolsList: await client.listTools() };
			} catch {
				// Failed to list tools from MCP server during startup — skip this server.
				// No logger available in this context, silently continue.
				return null;
			}
		}),
	);

	for (const inventory of toolInventories) {
		if (!inventory) continue;
		const { serverName, client, toolsList } = inventory;
		const config = client.getConfig();
		const serverConfirms = confirmGates.get(serverName) ?? [];
		const dispatchTable = buildMCPDispatchRegistry(toolsList, config, serverConfirms);

		// Description sourcing: serverInfo.description -> instructions (first sentence) -> synthesized
		let serverDescription: string;
		const specDescription = client.getServerDescription();
		if (specDescription) {
			serverDescription = capDescription(specDescription);
		} else {
			const instructions = client.getServerInstructions();
			if (instructions) {
				// Take first sentence: up to first period+space, period+end, or newline
				const firstSentence = instructions.split(/(?<=\.)\s|\n/)[0] ?? instructions;
				serverDescription = capDescription(firstSentence);
			} else {
				// Synthesized fallback from tool names
				const toolNames = [...dispatchTable.keys()];
				const synthesized = `MCP server exposing ${toolNames.length} tools: ${toolNames.join(", ")}`;
				serverDescription = capDescription(synthesized);
			}
		}

		const command: CommandDefinition = {
			name: serverName,
			description: serverDescription,
			customHelp: true,
			preserveRepeatedFlags: true,
			args: [
				{
					name: "subcommand",
					required: false,
					description: "Subcommand to run, or omit for usage listing",
				},
			],
			handler: async (
				args: Record<string, string>,
				ctx: CommandContext,
			): Promise<CommandResult> => {
				// Dynamic client lookup: resolve client from the shared map at dispatch
				// time so that hot-reloaded clients are used without re-registering commands.
				const currentClient = clients.get(serverName);
				if (!currentClient?.isConnected()) {
					return {
						stdout: "",
						stderr: `Server "${serverName}" is not connected. It may have been removed or failed to reconnect.\n`,
						exitCode: 1,
					};
				}

				const subcommand = args.subcommand;
				const hasHelp = args.help !== undefined;

				const taskFlagResult = await runMcpTaskFlag(currentClient, serverName, args, ctx);
				if (taskFlagResult) return taskFlagResult;

				// Help requests — both subcommand-level (subcommand + --help) and
				// server-level (no subcommand, --help only, or subcommand="help").
				// "help" is a reserved keyword (the LLM ToolDefinition instructs the
				// model to send subcommand="help" for discovery), never dispatched to
				// the tool table. Rendered via the shared formatMcpHelp so this output
				// is byte-identical to the relay path's help (host-parity).
				// Operator toggles (#513) are read at dispatch time from the synced
				// cluster_config row, so a disable or re-enable takes effect on the
				// next call without regenerating commands or reconnecting.
				const disabledTools = readDisabledTools(ctx.db, serverName);

				if ((hasHelp && subcommand) || !subcommand || subcommand === "help") {
					const tools = Array.from(dispatchTable.values())
						.map((e) => e.tool)
						.filter((tool) => !disabledTools.has(tool.name));
					const helpTarget = hasHelp && subcommand ? subcommand : undefined;
					return formatMcpHelp(serverName, tools, helpTarget);
				}

				if (disabledTools.has(subcommand)) {
					return {
						stdout: "",
						stderr: `Subcommand ${subcommand} is disabled by the operator on server "${serverName}"\n`,
						exitCode: 1,
					};
				}

				// Dispatch: subcommand provided, no help flag
				const entry = dispatchTable.get(subcommand);
				if (!entry) {
					const available = Array.from(dispatchTable.keys())
						.filter((name) => !disabledTools.has(name))
						.join(", ");
					return {
						stdout: "",
						stderr: `Unknown subcommand: ${subcommand}\nAvailable subcommands: ${available}\n`,
						exitCode: 1,
					};
				}

				// The daemon has no approval path. A thread or task ID cannot grant approval.
				if (entry.isConfirmed || currentClient.getConfig().confirm?.includes(subcommand)) {
					return {
						stdout: "",
						stderr: `${mcpApprovalUnavailable(serverName, subcommand)}\n`,
						exitCode: 1,
					};
				}

				// MCP Apps binding: if the dispatched tool carries `_meta.ui.resourceUri`
				// (the `io.modelcontextprotocol/ui` capability), stash it on the loop
				// context store so the agent loop can stamp it onto the persisted
				// tool_result row's metadata. The sandbox strips extra fields off the
				// return value, so — like relayRequest — this rides the side-channel.
				// The binding describes the tool, so it is recorded regardless of call
				// outcome; a UI-capable surface renders the result, error or not.
				const uiResourceUri = getToolUiResourceUri(entry.tool);

				// Pass all args except 'subcommand' to callTool, with type coercion.
				// Args arrive as strings from the bash --key value parser. MCP servers
				// validate against their input schema, so "10" when number is expected
				// or "true" when boolean is expected causes validation failures.
				// Coerce values using the tool's input schema before dispatch.
				// Repeated flags arrive on ctx.repeatedFlags and merge in as real arrays.
				const { subcommand: _, ...rawArgs } = mergeRepeatedFlags(args, ctx.repeatedFlags);
				const toolArgs = coerceArgsFromSchema(rawArgs, entry.tool.inputSchema);
				if (typeof uiResourceUri === "string") {
					const store = loopContextStorage.getStore();
					if (store) {
						store.mcpApp = {
							server: serverName,
							tool: subcommand,
							uiResourceUri,
							input: toolArgs,
						};
					}
				}

				recordMcpCall(serverName, subcommand);
				try {
					const result = await currentClient.callTool(
						subcommand,
						toolArgs,
						mcpRequestOptionsFor(ctx, serverName, subcommand),
					);

					// Convert mixed media to JSON ContentBlock[] so the agent loop
					// and context assembly can pass it through to the LLM. When the
					// result is text-only, stdout stays a plain string so nothing
					// downstream has to parse it.
					let stdout = result.content;
					const hasMedia =
						(result.images && result.images.length > 0) ||
						(result.documents && result.documents.length > 0) ||
						(result.resourceLinks && result.resourceLinks.length > 0);
					if (hasMedia) {
						const blocks = buildToolResultContentBlocks(
							{
								text: result.content,
								images: result.images,
								documents: result.documents,
								resourceLinks: result.resourceLinks,
								serverName,
							},
							ctx.db,
							ctx.siteId,
							ctx.threadId,
						);
						stdout = JSON.stringify(blocks);
					}

					return {
						stdout,
						stderr: result.isError
							? result.content + formatToolParamHint(subcommand, entry.tool.inputSchema)
							: "",
						exitCode: result.isError ? 1 : 0,
					};
				} catch (error) {
					// R-MO11/R-MO14/R-MO15: an oauth-configured server whose call hit a
					// 401/403 raised a challenge instead of running. The provider threw
					// AuthChallengeRaisedError carrying the actionable outcome text. Settle
					// the call IMMEDIATELY as an ordinary tool result (exitCode 0 — NOT a
					// generic error, so it is not sanitized or retried), and write the
					// requester-local durable waiter binding (challenge_id, thread_id) so the
					// terminal-status wake (R-MO16) and boot sweep (R-MO16b) can wake this
					// thread when consent resolves. Kind-agnostic: this catch fires for both
					// the local dispatch path here and the relayed equivalent, which rethrows
					// the typed error across the relay.
					if (error instanceof AuthChallengeRaisedError) {
						const threadId = loopContextStorage.getStore()?.threadId;
						if (threadId) {
							try {
								upsertWaiter(ctx.db, error.challengeId, threadId);
							} catch {
								// A waiter-write failure must not turn the settled result into an
								// error; the challenge row still syncs and the boot sweep can
								// recover on the next terminal-status change. Fall through to the
								// settled result either way.
							}
						}
						return { stdout: error.outcomeText, stderr: "", exitCode: 0 };
					}
					const message = formatError(error);
					return {
						stdout: "",
						stderr: `Failed to call tool ${subcommand}: ${message}\n${formatToolParamHint(subcommand, entry.tool.inputSchema)}`,
						exitCode: 1,
					};
				}
			},
		};

		commands.push(command);
		serverNames.add(serverName);
	}

	// Prompt, template, and completion meta-commands. Resources are served by
	// the /mcp VFS mount instead.
	commands.push(createPromptsCommand(clients));
	commands.push(createPromptCommand(clients));
	commands.push(createResourceTemplatesCommand(clients));
	commands.push(createCompleteCommand(clients));

	return { commands, serverNames };
}

/** Build the prompt inventory command. */
function createInventoryCommand<Item>(
	name: string,
	description: string,
	failureLabel: string,
	clients: Map<string, MCPClient>,
	list: (client: MCPClient) => Promise<Item[]>,
	format: (serverName: string, item: Item) => string,
): CommandDefinition {
	return {
		name,
		description,
		args: [{ name: "server", required: false, description: "Optional server name to filter by" }],
		handler: async (args: Record<string, string>, _ctx: CommandContext): Promise<CommandResult> => {
			try {
				const entries: string[] = [];
				for (const [serverName, client] of clients) {
					if ((args.server && serverName !== args.server) || !client.isConnected()) continue;
					try {
						for (const item of await list(client)) entries.push(format(serverName, item));
					} catch {
						// Optional inventories are best-effort; skip a disconnected or unsupported server.
					}
				}
				return {
					stdout: entries.length > 0 ? `${entries.join("\n")}\n` : "",
					stderr: "",
					exitCode: 0,
				};
			} catch (error) {
				return {
					stdout: "",
					stderr: `Failed to list ${failureLabel}: ${formatError(error)}\n`,
					exitCode: 1,
				};
			}
		},
	};
}
/** Create the 'prompts' command to list all prompts across MCP servers. */
function createPromptsCommand(clients: Map<string, MCPClient>): CommandDefinition {
	return createInventoryCommand(
		"prompts",
		"List all prompts across MCP servers",
		"prompts",
		clients,
		(client) => client.listPrompts(),
		(serverName, prompt) => {
			const args = (prompt.arguments ?? []).map((a) => (a.required ? `${a.name}*` : a.name));
			const argText = args.length > 0 ? ` [args: ${args.join(", ")}]` : "";
			return `${serverName}: ${prompt.name} (${prompt.description ?? ""})${argText}`;
		},
	);
}

/**
 * Create the 'resource-templates' command listing every local server's
 * `resources/templates/list` inventory. An RFC 6570-expanded template URI is
 * readable under `/mcp/<server>/...` even though it is not in `resources/list`.
 */
function createResourceTemplatesCommand(clients: Map<string, MCPClient>): CommandDefinition {
	return createInventoryCommand(
		"resource-templates",
		`List MCP resource URI templates; read an expanded URI under ${MCP_RESOURCE_MOUNT}/<server>/`,
		"resource templates",
		clients,
		async (client) =>
			client.getServerCapabilities?.()?.resources &&
			typeof client.listResourceTemplates === "function"
				? client.listResourceTemplates()
				: [],
		(serverName, template) =>
			`${serverName}: ${template.uriTemplate} (${template.name}${
				template.description ? `: ${template.description}` : ""
			})${template.mimeType ? ` ${template.mimeType}` : ""}`,
	);
}

const COMPLETE_USAGE =
	"Usage: complete <server> (--prompt <name> | --template <uriTemplate>) --argument <name> [--value <prefix>] [--<other-argument> <value> ...]\n";

/**
 * Create the 'complete' command: `completion/complete` suggestions for a
 * prompt argument or a resource-template variable. Extra flags become the
 * request's `context.arguments` (values of already-filled arguments).
 */
function createCompleteCommand(clients: Map<string, MCPClient>): CommandDefinition {
	return {
		name: "complete",
		description: "Autocomplete an MCP prompt argument or resource template variable",
		args: [{ name: "server", required: false, description: "MCP server name" }],
		handler: async (args: Record<string, string>, _ctx: CommandContext): Promise<CommandResult> => {
			const { server, prompt, template, argument, value, help, ...context } = args;
			if (help !== undefined || !server || !argument || (!prompt && !template)) {
				return {
					stdout: help !== undefined ? COMPLETE_USAGE : "",
					stderr: help !== undefined ? "" : COMPLETE_USAGE,
					exitCode: help !== undefined ? 0 : 1,
				};
			}
			const client = clients.get(server);
			if (!client?.isConnected()) {
				return { stdout: "", stderr: `Server not connected: ${server}\n`, exitCode: 1 };
			}
			try {
				const result = await client.complete(
					prompt
						? { type: "ref/prompt", name: prompt }
						: { type: "ref/resource", uri: template as string },
					{ name: argument, value: value ?? "" },
					context,
				);
				let out = result.values.length > 0 ? `${result.values.join("\n")}\n` : "(no suggestions)\n";
				if (result.hasMore || (result.total !== undefined && result.total > result.values.length)) {
					const total = result.total !== undefined ? `${result.total} total` : "more available";
					out += `(${result.values.length} shown, ${total})\n`;
				}
				return { stdout: out, stderr: "", exitCode: 0 };
			} catch (error) {
				return { stdout: "", stderr: `Failed to complete: ${formatError(error)}\n`, exitCode: 1 };
			}
		},
	};
}

/**
 * Create the 'prompt' command to invoke a specific prompt
 */
function createPromptCommand(clients: Map<string, MCPClient>): CommandDefinition {
	return {
		name: "prompt",
		description: "Invoke a specific prompt by name",
		args: [{ name: "name", required: true, description: "Prompt name (format: server/name)" }],
		handler: async (args: Record<string, string>, ctx: CommandContext): Promise<CommandResult> => {
			try {
				const nameArg = args.name;
				const [serverName, promptName] = nameArg.includes("/")
					? nameArg.split("/", 2)
					: [nameArg, ""];

				const client = clients.get(serverName);
				if (!client) {
					return {
						stdout: "",
						stderr: `Server not found: ${serverName}\n`,
						exitCode: 1,
					};
				}

				if (!client.isConnected()) {
					return {
						stdout: "",
						stderr: `Server not connected: ${serverName}\n`,
						exitCode: 1,
					};
				}

				// Parse remaining args as prompt arguments
				const promptArgs: Record<string, string> = {};
				for (const [key, value] of Object.entries(args)) {
					if (key !== "name") {
						promptArgs[key] = value;
					}
				}

				const result = await client.invokePrompt(promptName, promptArgs, {
					...(ctx.signal && { signal: ctx.signal }),
				});
				const output = result.messages.map((m) => m.content).join("\n");

				// Media blocks ride the same attachment pipeline as tool results:
				// images inline, audio/binary resources persisted as file_ref documents.
				if (result.images || result.documents || result.resourceLinks) {
					const blocks = buildToolResultContentBlocks(
						{
							text: output,
							images: result.images,
							documents: result.documents,
							resourceLinks: result.resourceLinks,
							serverName,
						},
						ctx.db,
						ctx.siteId,
						ctx.threadId,
					);
					return { stdout: JSON.stringify(blocks), stderr: "", exitCode: 0 };
				}

				return {
					stdout: `${output}\n`,
					stderr: "",
					exitCode: 0,
				};
			} catch (error) {
				const message = formatError(error);
				return {
					stdout: "",
					stderr: `Failed to invoke prompt: ${message}\n`,
					exitCode: 1,
				};
			}
		},
	};
}

/**
 * Result type for generateRemoteMCPProxyCommands.
 */
export interface RemoteMCPCommandsResult {
	commands: CommandDefinition[];
	remoteServerNames: Set<string>;
}

/**
 * Generate proxy CommandDefinition entries for MCP servers available on remote hosts
 * but not locally. When the LLM invokes one of these commands, the handler writes a
 * `tool_call` relay outbox entry and returns a RelayToolCallRequest, causing the agent
 * loop to enter RELAY_WAIT until the remote host responds.
 *
 * @param db Database handle for querying hosts table
 * @param siteId This host's site ID (excluded from eligible hosts)
 * @param localServerNames Server names already registered locally (skipped)
 */
export function generateRemoteMCPProxyCommands(
	db: Database,
	siteId: string,
	localServerNames: Set<string>,
): RemoteMCPCommandsResult {
	const commands: CommandDefinition[] = [];
	const remoteServerNames = new Set<string>();

	// Discover remote MCP server names from the hosts table
	const remoteServers = new Map<string, { hostName: string; siteId: string }>();
	try {
		const rows = db
			.prepare(
				"SELECT site_id, host_name, mcp_tools FROM hosts WHERE deleted = 0 AND mcp_tools IS NOT NULL AND site_id != ?",
			)
			.all(siteId) as Array<{ site_id: string; host_name: string; mcp_tools: string }>;

		for (const row of rows) {
			try {
				const serverNames = JSON.parse(row.mcp_tools) as string[];
				for (const serverName of serverNames) {
					if (!localServerNames.has(serverName) && !remoteServers.has(serverName)) {
						remoteServers.set(serverName, {
							hostName: row.host_name,
							siteId: row.site_id,
						});
					}
				}
			} catch (error) {
				logger.debug("Skipping host with unparseable mcp_tools", {
					siteId: row.site_id,
					error: formatError(error),
				});
			}
		}
	} catch {
		// hosts table may not exist yet — return empty
		return { commands, remoteServerNames };
	}

	// Create a proxy command for each remote server
	for (const [serverName, hostInfo] of remoteServers) {
		remoteServerNames.add(serverName);

		const command: CommandDefinition = {
			name: serverName,
			description: capDescription(`Remote MCP server on ${hostInfo.hostName}`),
			customHelp: true,
			preserveRepeatedFlags: true,
			args: [
				{
					name: "subcommand",
					required: false,
					description: "Subcommand to run on the remote MCP server",
				},
			],
			handler: async (
				args: Record<string, string>,
				ctx: CommandContext,
			): Promise<CommandResult> => {
				const subcommand = args.subcommand;

				// Route to eligible remote host. Help requests (no subcommand,
				// subcommand="help", or a --help flag) are relayed like any other
				// call so the remote host — where the server actually lives —
				// answers them from its live listTools via the shared formatMcpHelp.
				// That makes `<server> --help` and `<server> <sub> --help` look
				// byte-identical to the local dispatch path (host-parity). Only when
				// no host is reachable do we fall back to a static blurb so help is
				// still informative offline.
				const isHelpRequest = !subcommand || subcommand === "help" || args.help !== undefined;
				// The toggle row replicates, so the caller rejects a disabled tool
				// without a relay round-trip; the owning host enforces it too (#513).
				if (!isHelpRequest && readDisabledTools(ctx.db, serverName).has(subcommand)) {
					return {
						stdout: "",
						stderr: `Subcommand ${subcommand} is disabled by the operator on server "${serverName}"\n`,
						exitCode: 1,
					};
				}
				const routing = findEligibleHosts(ctx.db, serverName, ctx.siteId);
				if (!routing.ok) {
					if (isHelpRequest) {
						return {
							stdout: `${serverName} — remote MCP server (via relay)\n\nAvailable on:\n  (no reachable hosts)\n\nUsage: ${serverName} <subcommand> [--key value ...]\nCalls are forwarded to the remote host via relay.\n`,
							stderr: "",
							exitCode: 0,
						};
					}
					return {
						stdout: "",
						stderr: `No remote host with server "${serverName}" is reachable: ${routing.error}\n`,
						exitCode: 1,
					};
				}

				const eligibleHosts = routing.hosts;
				const targetHost = eligibleHosts[0];

				// Build relay payload — matches ToolCallPayload consumed by RelayProcessor.executeToolCall
				const payload = JSON.stringify({
					tool: serverName,
					args: mergeRepeatedFlags(args, ctx.repeatedFlags),
					timeout_ms: 30_000,
				});

				const routed = routeRelayRequest(ctx.db, {
					targetSiteId: targetHost.site_id,
					sourceSiteId: ctx.siteId,
					kind: "tool_call",
					payload,
					timeoutMs: 30_000, // 30s timeout
					// Legacy carried no key here; the minted row id is a deterministic,
					// redelivery-stable key (R-DW5/6).
					topologyRole: ctx.topologyRole,
				});
				if (routed.path === "error") {
					throw new Error(`Failed to relay tool call to ${targetHost.host_name}: ${routed.reason}`);
				}
				if (!isHelpRequest) recordMcpCall(serverName, subcommand);

				// Resolve target host's annotations for the dispatched subcommand
				// so the agent retry policy can consult them. Maps MCP-spec wire
				// names (idempotentHint/readOnlyHint) onto the agent's bare
				// fields. Returns `{}` for missing column, missing server, or
				// missing tool — retry treats that as "no info".
				const annotations: { idempotent?: boolean; readOnly?: boolean } = {};
				if (typeof subcommand === "string") {
					const hints = getRemoteMcpToolAnnotations(
						ctx.db,
						targetHost.site_id,
						serverName,
						subcommand,
					);
					if (hints.idempotentHint !== undefined) annotations.idempotent = hints.idempotentHint;
					if (hints.readOnlyHint !== undefined) annotations.readOnly = hints.readOnlyHint;
				}

				// Build RelayToolCallRequest. The sandbox reduces command return
				// values to { stdout, stderr, exitCode }, stripping
				// extra fields like outboxEntryId. Store the full request in
				// loopContextStorage so the agent loop can retrieve it after
				// sandbox.exec returns.
				const result: RelayToolCallRequest = {
					outboxEntryId: routed.id,
					targetSiteId: targetHost.site_id,
					targetHostName: targetHost.host_name,
					toolName: serverName,
					eligibleHosts,
					currentHostIndex: 0,
					annotations,
					stdout: "",
					stderr: "",
					exitCode: 0,
				};
				const store = loopContextStorage.getStore();
				if (store) {
					store.relayRequest = result;
				}
				return result;
			},
		};

		commands.push(command);
	}

	return { commands, remoteServerNames };
}

/**
 * Update host's MCP info in database.
 * Records the connected servers and their server names in the hosts table,
 * along with per-tool MCP-spec annotations captured from listTools().
 *
 * `mcp_tools`: server names only (the relay router matches on server name
 * under the new dispatch model).
 * `mcp_tool_annotations`: nested {serverName: {toolName: ToolAnnotations}}
 * — used by the agent retry policy to look up target idempotency for
 * relay-routed tool calls. Empty annotation objects are dropped to keep
 * the JSON compact.
 */
export async function updateHostMCPInfo(
	db: Database,
	siteId: string,
	clients: Map<string, MCPClient>,
	logger?: { warn: (msg: string) => void },
): Promise<void> {
	try {
		const mcp_servers = Array.from(clients.keys());

		const mcp_tools: string[] = [];
		const mcp_tool_annotations: Record<
			string,
			Record<
				string,
				{
					idempotentHint?: boolean;
					readOnlyHint?: boolean;
					destructiveHint?: boolean;
					openWorldHint?: boolean;
				}
			>
		> = {};

		// Full per-server capability inventory — the complete surface a server
		// exposes to agents (serverInfo from the initialize handshake, tools,
		// prompts, resources, resource templates). Rendered by the web UI's
		// Connections → MCP view. Bounded so a single chatty server can't bloat
		// the hosts row. Resources get a much larger cap: the /mcp VFS mount on
		// every other host lists a server's resources from this inventory, so it
		// must carry every URI; templates likewise drive remote template reads.
		// Descriptions are kept only for the first MAX_CAPABILITY_LIST entries.
		const MAX_CAPABILITY_LIST = 200;
		const MAX_RESOURCE_INVENTORY = 10_000;
		const MAX_DESCRIPTION_CHARS = 500;
		const MAX_INSTRUCTIONS_CHARS = 2000;
		const MAX_OUTPUT_SCHEMA_CHARS = 4000;
		const truncate = (s: string, max: number): string => (s.length > max ? s.slice(0, max) : s);
		const mcp_capabilities: Record<
			string,
			{
				serverInfo?: {
					name?: string;
					title?: string;
					version?: string;
					description?: string;
					instructions?: string;
				};
				tools?: Array<{
					name: string;
					title?: string;
					description?: string;
					outputSchema?: unknown;
					outputSchemaTruncated?: true;
				}>;
				prompts?: Array<{
					name: string;
					description?: string;
					arguments?: Array<{ name: string; description?: string; required?: boolean }>;
				}>;
				resources?: Array<{
					uri: string;
					name?: string;
					description?: string;
					mimeType?: string;
					size?: number;
				}>;
				resourceTemplates?: Array<{
					uriTemplate: string;
					name?: string;
					title?: string;
					description?: string;
					mimeType?: string;
				}>;
				/** Server advertises `io.modelcontextprotocol/events` (SEP-3415). */
				events?: true;
				/** SEP-2640 skill catalog (`io.modelcontextprotocol/skills`), #514. */
				skills?: PublishedSkill[];
			}
		> = {};

		const serverMetadata = await Promise.all(
			Array.from(clients)
				.filter(([_serverName, client]) => client.isConnected())
				.map(async ([serverName, client]) => {
					const capability: (typeof mcp_capabilities)[string] = {};
					let serverAnnotations: Record<string, Record<string, boolean | undefined>> | undefined;

					// serverInfo getters can throw if a server's initialize state is
					// malformed — never let one server's bad handshake abort the whole
					// metadata update (which would leave every server's capabilities
					// stale and unwritten). Same best-effort posture as the list* calls.
					try {
						const info = client.getServerInfo?.();
						const description = client.getServerDescription?.();
						const instructions = client.getServerInstructions?.();
						const serverInfo: NonNullable<(typeof capability)["serverInfo"]> = {};
						if (info?.name) serverInfo.name = info.name;
						if (info?.title) serverInfo.title = info.title;
						if (info?.version) serverInfo.version = info.version;
						if (description) serverInfo.description = truncate(description, MAX_DESCRIPTION_CHARS);
						if (instructions)
							serverInfo.instructions = truncate(instructions, MAX_INSTRUCTIONS_CHARS);
						if (Object.keys(serverInfo).length > 0) capability.serverInfo = serverInfo;
					} catch {
						// serverInfo capture failed — leave it unset for this server.
					}

					// Gate the optional list* calls on the server's advertised
					// capabilities. The SDK answers listPrompts()/listResources() on a
					// server that never advertised the capability with an empty list AND a
					// `console.debug` warning per call — which floods operator output on
					// every capability sweep (one pair per server per reload). getServerInfo
					// may be undefined if the handshake is malformed; treat unknown as
					// not-advertised so we stay quiet rather than probe-and-warn.
					const caps = client.getServerCapabilities?.();
					// Advertised so peers can route `events/list` to a host connected
					// to this server (`findFreshMcpEventHost`).
					if (client.supportsEvents?.()) capability.events = true;
					const advertisesPrompts = Boolean(caps?.prompts);
					const advertisesResources = Boolean(caps?.resources);
					const [toolsResult, promptsResult, resourcesResult, templatesResult] = await Promise.all([
						client.listTools().then(
							(tools) => ({ ok: true as const, tools }),
							() => ({ ok: false as const }),
						),
						advertisesPrompts
							? client.listPrompts().then(
									(prompts) => ({ ok: true as const, prompts }),
									() => ({ ok: false as const }),
								)
							: Promise.resolve({ ok: false as const }),
						advertisesResources
							? client.listResources().then(
									(resources) => ({ ok: true as const, resources }),
									() => ({ ok: false as const }),
								)
							: Promise.resolve({ ok: false as const }),
						advertisesResources && typeof client.listResourceTemplates === "function"
							? client.listResourceTemplates().then(
									(templates) => ({ ok: true as const, templates }),
									() => ({ ok: false as const }),
								)
							: Promise.resolve({ ok: false as const }),
					]);

					// Best-effort listTools — never fail the metadata update on a
					// transient MCP error. A server with no captured annotations just
					// looks "unknown" to the retry policy, which falls back to the
					// strict no-info posture.
					if (toolsResult.ok) {
						const tools = toolsResult.tools;
						capability.tools = tools.slice(0, MAX_CAPABILITY_LIST).map((tool) => {
							// MCP Apps binding: a UI-bearing tool carries `_meta.ui.resourceUri`
							// pointing at a `ui://…;profile=mcp-app` resource. Preserve it so the
							// Connections page can show which tools render MCP Apps — name +
							// description alone would silently drop the binding.
							const uiResourceUri = getToolUiResourceUri(tool);
							const title = getToolTitle(tool);
							// outputSchema is replicated so remote hosts and the UI can show
							// what structuredContent a tool returns; an oversized schema is
							// flagged rather than stored.
							const outputSchemaJson = tool.outputSchema
								? JSON.stringify(tool.outputSchema)
								: undefined;
							const outputSchemaFields =
								outputSchemaJson === undefined
									? {}
									: outputSchemaJson.length <= MAX_OUTPUT_SCHEMA_CHARS
										? { outputSchema: tool.outputSchema }
										: { outputSchemaTruncated: true as const };
							return {
								name: tool.name,
								...(title ? { title: truncate(title, MAX_DESCRIPTION_CHARS) } : {}),
								...(tool.description
									? { description: truncate(tool.description, MAX_DESCRIPTION_CHARS) }
									: {}),
								...(typeof uiResourceUri === "string" ? { uiResourceUri } : {}),
								...outputSchemaFields,
							};
						});
						const annotations: Record<string, Record<string, boolean | undefined>> = {};
						for (const tool of tools) {
							const ann = tool.annotations as Record<string, unknown> | undefined;
							if (!ann) continue;
							const compact: Record<string, boolean | undefined> = {};
							for (const key of TOOL_HINT_KEYS) {
								const hint = ann[key];
								if (typeof hint === "boolean") compact[key] = hint;
							}
							if (Object.keys(compact).length > 0) {
								annotations[tool.name] = compact;
							}
						}
						if (Object.keys(annotations).length > 0) {
							serverAnnotations = annotations;
						}
					}

					// Prompts and resources are optional MCP capabilities — listing
					// throws when unsupported. Listing failed ≠ listed-and-empty: omit
					// the field on error so the UI can say "unavailable" vs "none".
					if (promptsResult.ok) {
						const prompts = promptsResult.prompts;
						capability.prompts = prompts.slice(0, MAX_CAPABILITY_LIST).map((p) => ({
							name: p.name,
							...(p.description
								? { description: truncate(p.description, MAX_DESCRIPTION_CHARS) }
								: {}),
							...(Array.isArray(p.arguments) && p.arguments.length > 0
								? {
										arguments: p.arguments.map((a) => ({
											name: a.name,
											...(a.description
												? { description: truncate(a.description, MAX_DESCRIPTION_CHARS) }
												: {}),
											...(a.required === true ? { required: true } : {}),
										})),
									}
								: {}),
						}));
					}
					if (resourcesResult.ok) {
						const resources = resourcesResult.resources;
						capability.resources = resources.slice(0, MAX_RESOURCE_INVENTORY).map((r, i) => ({
							uri: r.uri,
							...(r.name ? { name: r.name } : {}),
							...(r.description && i < MAX_CAPABILITY_LIST
								? { description: truncate(r.description, MAX_DESCRIPTION_CHARS) }
								: {}),
							...(r.mimeType ? { mimeType: r.mimeType } : {}),
							...(typeof r.size === "number" ? { size: r.size } : {}),
						}));
					}
					if (templatesResult.ok) {
						capability.resourceTemplates = templatesResult.templates
							.slice(0, MAX_CAPABILITY_LIST)
							.map((t) => ({
								uriTemplate: t.uriTemplate,
								...(t.name ? { name: t.name } : {}),
								...(t.title ? { title: t.title } : {}),
								...(t.description
									? { description: truncate(t.description, MAX_DESCRIPTION_CHARS) }
									: {}),
								...(t.mimeType ? { mimeType: t.mimeType } : {}),
							}));
					}

					// SEP-2640 skill catalog. Listing failure omits the field (like
					// prompts/resources) rather than publishing an empty catalog.
					if (client.supportsSkills?.()) {
						try {
							const skills = await client.listSkills();
							capability.skills = skills.slice(0, MAX_PUBLISHED_SKILLS).map(toPublishedSkill);
						} catch {
							// leave skills unset for this server
						}
					}

					return { serverName, capability, serverAnnotations };
				}),
		);

		for (const metadata of serverMetadata) {
			mcp_tools.push(metadata.serverName);
			if (metadata.serverAnnotations) {
				mcp_tool_annotations[metadata.serverName] = metadata.serverAnnotations;
			}
			mcp_capabilities[metadata.serverName] = metadata.capability;
		}

		updateRow(
			db,
			"hosts",
			siteId,
			{
				mcp_servers: JSON.stringify(mcp_servers),
				mcp_tools: JSON.stringify(mcp_tools),
				mcp_tool_annotations:
					Object.keys(mcp_tool_annotations).length > 0
						? JSON.stringify(mcp_tool_annotations)
						: null,
				mcp_capabilities:
					Object.keys(mcp_capabilities).length > 0 ? JSON.stringify(mcp_capabilities) : null,
			},
			siteId,
		);
	} catch (err) {
		// Best-effort metadata update — don't let a failure here break startup.
		// But DON'T swallow silently: a thrown error here means no row was
		// written at all, leaving stale mcp_tools/annotations and null
		// mcp_capabilities, which is invisible without this log.
		logger?.warn(
			`updateHostMCPInfo failed; host MCP capability inventory not updated: ${
				err instanceof Error ? err.message : String(err)
			}`,
		);
	}
}
