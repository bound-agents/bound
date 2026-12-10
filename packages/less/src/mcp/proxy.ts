import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ContentBlock } from "@bound/llm";
import {
	type CallToolResult,
	fromJsonSchema,
	type JsonSchemaType,
} from "@modelcontextprotocol/client";
import { formatMcpProvenance } from "../tools/provenance";
import { isImageMediaType, type ToolResult } from "../tools/types";
import type { McpServerManager } from "./manager";
import { formatMcpTaskStatus } from "./tasks";

export interface ToolNameMapping {
	serverName: string;
	toolName: string;
}

export interface ProxyToolCallOptions {
	/**
	 * Directory where binary MCP media (audio blocks) is written so the model
	 * gets a readable file path instead of a placeholder. Defaults to a
	 * `boundless-mcp-media` directory under the OS temp dir.
	 */
	mediaDir?: string;
	/**
	 * Cancels the in-flight call. The SDK rejects it and sends
	 * `notifications/cancelled` to the server (#521).
	 */
	signal?: AbortSignal;
	/**
	 * Receives `notifications/progress` updates as a one-line status. Setting it
	 * attaches a `_meta.progressToken` to the request and lets progress reset
	 * the request timeout.
	 */
	onProgress?: (status: string) => void;
}

/** Render one MCP progress update as a short status line, e.g. `[3/10] indexing`. */
export function formatMcpProgress(update: {
	progress: number;
	total?: number;
	message?: string;
}): string {
	const counter =
		typeof update.total === "number"
			? `[${update.progress}/${update.total}]`
			: `[${update.progress}]`;
	return update.message ? `${counter} ${update.message}` : counter;
}

function defaultMcpMediaDir(): string {
	return join(tmpdir(), "boundless-mcp-media");
}

const AUDIO_EXTENSIONS: Record<string, string> = {
	"audio/wav": "wav",
	"audio/x-wav": "wav",
	"audio/wave": "wav",
	"audio/mpeg": "mp3",
	"audio/mp3": "mp3",
	"audio/ogg": "ogg",
	"audio/webm": "webm",
	"audio/flac": "flac",
	"audio/aac": "aac",
	"audio/mp4": "m4a",
};

/**
 * Persist a base64 audio blob to `mediaDir`, named by content hash so a
 * repeated result reuses one file. Returns the absolute path.
 */
export function persistMcpAudio(mediaDir: string, mimeType: string, base64: string): string {
	const bytes = Buffer.from(base64, "base64");
	const hash = createHash("sha256").update(bytes).digest("hex").slice(0, 32);
	const ext = AUDIO_EXTENSIONS[mimeType.toLowerCase()] ?? "bin";
	mkdirSync(mediaDir, { recursive: true });
	const path = join(mediaDir, `${hash}.${ext}`);
	writeFileSync(path, bytes);
	return path;
}

function mapAudioItem(item: Record<string, unknown>, mediaDir: string): ContentBlock {
	const mimeType = typeof item.mimeType === "string" ? item.mimeType : "application/octet-stream";
	if (typeof item.data !== "string") {
		return { type: "text", text: `[audio: ${mimeType}, no data]` };
	}
	try {
		const path = persistMcpAudio(mediaDir, mimeType, item.data);
		const size = Buffer.byteLength(item.data, "base64");
		return { type: "text", text: `[audio: ${mimeType}, ${size} bytes, saved to ${path}]` };
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return { type: "text", text: `[audio: ${mimeType}, could not be saved: ${message}]` };
	}
}

export function mapMcpContentItem(item: Record<string, unknown>, mediaDir: string): ContentBlock {
	if (item.type === "text" && typeof item.text === "string") {
		return { type: "text", text: item.text };
	}
	if (item.type === "audio") {
		return mapAudioItem(item, mediaDir);
	}
	if (item.type === "image" && typeof item.mimeType === "string" && typeof item.data === "string") {
		if (isImageMediaType(item.mimeType)) {
			return {
				type: "image",
				source: { type: "base64", media_type: item.mimeType, data: item.data },
			};
		}
		return { type: "text", text: `[unsupported image media type: ${item.mimeType}]` };
	}
	if (item.type === "resource" && item.resource && typeof item.resource === "object") {
		// Several servers (e.g. github get_file_contents) return the actual payload
		// as an embedded resource; surface its bytes instead of an "[unsupported]" stub.
		const resource = item.resource as Record<string, unknown>;
		const uri = typeof resource.uri === "string" ? resource.uri : "";
		const mimeType = typeof resource.mimeType === "string" ? resource.mimeType : "";
		const mimeSuffix = mimeType ? ` (${mimeType})` : "";
		if (typeof resource.text === "string") {
			const provenanceSuffix = uri ? ` [resource: ${uri}${mimeSuffix}]` : "";
			return { type: "text", text: `${resource.text}${provenanceSuffix}` };
		}
		if (typeof resource.blob === "string" && isImageMediaType(mimeType)) {
			return {
				type: "image",
				source: { type: "base64", media_type: mimeType, data: resource.blob },
			};
		}
		return {
			type: "text",
			text: `[embedded resource: ${uri || "(no uri)"}${mimeSuffix}, ${typeof resource.blob === "string" ? "binary" : "no"} content]`,
		};
	}
	if (item.type === "resource_link" && typeof item.uri === "string") {
		return { type: "text", text: formatResourceLink(item) };
	}
	return { type: "text", text: `[unsupported MCP content type: ${String(item.type)}]` };
}

/**
 * Render a `resource_link` block as one readable line: the link's name/title,
 * URI, and whatever metadata the server attached, plus a hint that the body
 * is reachable through `resources/read`.
 */
export function formatResourceLink(item: Record<string, unknown>): string {
	const uri = String(item.uri);
	const label =
		(typeof item.title === "string" && item.title) ||
		(typeof item.name === "string" && item.name) ||
		uri;
	const details: string[] = [];
	if (typeof item.mimeType === "string") details.push(item.mimeType);
	if (typeof item.size === "number") details.push(`${item.size} bytes`);
	const detailSuffix = details.length > 0 ? ` (${details.join(", ")})` : "";
	const description = typeof item.description === "string" ? ` — ${item.description}` : "";
	return `[resource link: ${label} <${uri}>${detailSuffix}${description}; read it with resources/read]`;
}

/**
 * Blocks that carry a tool's `structuredContent` and its `outputSchema`
 * verdict. The JSON is appended only when no text block already holds it
 * (servers SHOULD mirror structured output as serialized text), and a schema
 * mismatch is annotated rather than failing the call.
 */
export function structuredContentBlocks(
	result: { content?: unknown; structuredContent?: unknown; isError?: boolean },
	outputSchema: Record<string, unknown> | undefined,
): ContentBlock[] {
	const blocks: ContentBlock[] = [];
	const structured = result.structuredContent;
	if (structured !== undefined) {
		const texts = Array.isArray(result.content)
			? result.content
					.filter(
						(item): item is { type: "text"; text: string } =>
							typeof item === "object" &&
							item !== null &&
							(item as { type?: unknown }).type === "text" &&
							typeof (item as { text?: unknown }).text === "string",
					)
					.map((item) => item.text)
			: [];
		if (!texts.some((text) => sameStructuredText(text, structured))) {
			blocks.push({
				type: "text",
				text: `Structured content:\n${JSON.stringify(structured, null, 2)}`,
			});
		}
	}
	if (outputSchema && !result.isError) {
		if (structured === undefined) {
			blocks.push({
				type: "text",
				text: "[warning: the tool declares an outputSchema but returned no structuredContent]",
			});
		} else {
			const issues = validateAgainstSchema(outputSchema, structured);
			if (issues) {
				blocks.push({
					type: "text",
					text: `[warning: structuredContent does not match the tool's outputSchema: ${issues}]`,
				});
			}
		}
	}
	return blocks;
}

function sameStructuredText(text: string, structured: unknown): boolean {
	if (text === JSON.stringify(structured)) return true;
	try {
		return JSON.stringify(JSON.parse(text)) === JSON.stringify(structured);
	} catch {
		return false;
	}
}

/** Validate a value against a JSON Schema; returns the issue summary, or null when valid. */
function validateAgainstSchema(schema: Record<string, unknown>, value: unknown): string | null {
	try {
		const outcome = fromJsonSchema(schema as JsonSchemaType)["~standard"].validate(value);
		if (outcome instanceof Promise) return null;
		if (!outcome.issues || outcome.issues.length === 0) return null;
		return outcome.issues.map((issue) => issue.message).join("; ");
	} catch (error) {
		return `schema could not be compiled (${error instanceof Error ? error.message : String(error)})`;
	}
}

/**
 * Proxy an MCP tool call through the server manager, prefixing an MCP
 * provenance block and carrying the server's `isError` flag through.
 */
export async function proxyToolCall(
	manager: McpServerManager,
	mapping: ToolNameMapping,
	args: Record<string, unknown>,
	hostname: string,
	options: ProxyToolCallOptions = {},
): Promise<ToolResult> {
	const { serverName, toolName } = mapping;
	const client = manager.getClient(serverName);
	if (!client) {
		return {
			content: [{ type: "text", text: `MCP server '${serverName}' is not running` }],
			isError: true,
		};
	}

	const provenance = formatMcpProvenance(hostname, serverName, toolName);
	// Output-schema validation runs here, not in the SDK: the SDK throws on a
	// mismatch and discards the result, while boundless keeps the payload and
	// annotates the mismatch. Handing the SDK the definition without
	// `outputSchema` disables its validator for this call.
	const tool =
		typeof manager.getTool === "function" ? manager.getTool(serverName, toolName) : undefined;
	const outputSchema = tool?.outputSchema as Record<string, unknown> | undefined;
	try {
		const { signal, onProgress } = options;
		const runner =
			typeof manager.getTaskRunner === "function" ? manager.getTaskRunner(serverName) : undefined;
		const result = runner?.handles(tool)
			? ((await runner.call(tool, args, {
					...(signal && { signal }),
					...(onProgress && {
						onTaskStatus: (update) => onProgress(formatMcpTaskStatus(update)),
					}),
				})) as RawCallToolResult)
			: await client.callTool(
					{ name: toolName, arguments: args },
					{
						...(signal && { signal }),
						...(onProgress && {
							onprogress: (update: { progress: number; total?: number; message?: string }) =>
								onProgress(formatMcpProgress(update)),
							resetTimeoutOnProgress: true,
						}),
						...(tool && { toolDefinition: { ...tool, outputSchema: undefined } }),
					},
				);
		return renderProxyResult(result, provenance, options, outputSchema);
	} catch (error) {
		const errorMessage = error instanceof Error ? error.message : String(error);
		// A step-up or failed refresh parks the server for re-authorization.
		const reauth =
			typeof manager.getServerStatus === "function" &&
			manager.getServerStatus(serverName) === "auth-required"
				? ` (MCP server '${serverName}' needs re-authorization; open the URL shown in /mcp, then retry)`
				: "";
		return {
			content: [
				provenance,
				{ type: "text", text: `Error calling MCP tool: ${errorMessage}${reauth}` },
			],
			isError: true,
		};
	}
}

/**
 * The SDK's typed `tools/call` result. Task-backed calls settle to the same
 * shape through the ext-tasks session, so both paths render through it.
 */
type RawCallToolResult = CallToolResult;

function renderProxyResult(
	result: RawCallToolResult,
	provenance: ContentBlock,
	options: ProxyToolCallOptions,
	outputSchema?: Record<string, unknown>,
): ToolResult {
	const blocks: ContentBlock[] = [provenance];
	const mediaDir = options.mediaDir ?? defaultMcpMediaDir();
	if (Array.isArray(result.content)) {
		for (const item of result.content) {
			blocks.push(mapMcpContentItem(item as unknown as Record<string, unknown>, mediaDir));
		}
	}
	blocks.push(...structuredContentBlocks(result, outputSchema));
	if (result.isError) {
		if (blocks.length === 1) blocks.push({ type: "text", text: "MCP tool returned an error" });
		return { content: blocks, isError: true };
	}
	return { content: blocks };
}

/**
 * Re-attach to a persisted MCP task (#516) and render its result like a
 * proxied tool call. Aborting `options.signal` sends `tasks/cancel`.
 */
export async function proxyResumeTask(
	manager: McpServerManager,
	serverName: string,
	taskId: string,
	hostname: string,
	options: ProxyToolCallOptions = {},
): Promise<ToolResult> {
	const toolName =
		manager.listTaskRefs(serverName).find((ref) => ref.taskId === taskId)?.tool ?? "(task)";
	const provenance = formatMcpProvenance(hostname, serverName, toolName);
	try {
		const { signal, onProgress } = options;
		const result = (await manager.resumeTask(serverName, taskId, {
			...(signal && { signal }),
			...(onProgress && { onTaskStatus: (update) => onProgress(formatMcpTaskStatus(update)) }),
		})) as RawCallToolResult;
		return renderProxyResult(result, provenance, options);
	} catch (error) {
		const errorMessage = error instanceof Error ? error.message : String(error);
		return {
			content: [provenance, { type: "text", text: `Error resuming MCP task: ${errorMessage}` }],
			isError: true,
		};
	}
}
