import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ContentBlock } from "@bound/llm";
import { formatMcpProvenance } from "../tools/provenance";
import { isImageMediaType, type ToolResult } from "../tools/types";
import type { McpServerManager } from "./manager";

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

function mapMcpContentItem(item: Record<string, unknown>, mediaDir: string): ContentBlock {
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
	return { type: "text", text: `[unsupported MCP content type: ${String(item.type)}]` };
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
	try {
		const { signal, onProgress } = options;
		const result = await client.callTool(
			{ name: toolName, arguments: args },
			{
				...(signal && { signal }),
				...(onProgress && {
					onprogress: (update: { progress: number; total?: number; message?: string }) =>
						onProgress(formatMcpProgress(update)),
					resetTimeoutOnProgress: true,
				}),
			},
		);
		const blocks: ContentBlock[] = [provenance];
		const mediaDir = options.mediaDir ?? defaultMcpMediaDir();
		if (Array.isArray(result.content)) {
			for (const item of result.content) {
				blocks.push(mapMcpContentItem(item as Record<string, unknown>, mediaDir));
			}
		}
		if (result.isError) {
			if (blocks.length === 1) blocks.push({ type: "text", text: "MCP tool returned an error" });
			return { content: blocks, isError: true };
		}
		return { content: blocks };
	} catch (error) {
		const errorMessage = error instanceof Error ? error.message : String(error);
		return {
			content: [provenance, { type: "text", text: `Error calling MCP tool: ${errorMessage}` }],
			isError: true,
		};
	}
}
