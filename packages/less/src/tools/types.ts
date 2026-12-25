import type { ContentBlock } from "@bound/llm";
import type { ResolvedSandboxConfig } from "./sandbox-policy";

export interface ToolResult {
	content: ContentBlock[];
	isError?: boolean;
}

/**
 * Per-call execution context a dispatcher may hand a tool handler.
 *
 * `sandbox` is the EFFECTIVE filesystem policy for this one call — the
 * session's current posture (a TUI `/sandbox off|allow` override, or ACP
 * `bypassPermissions`), resolved by the dispatcher at call time. It wins over
 * the policy the handler captured at construction, so a live policy change
 * reaches every confined tool (shell, write, edit, copy) on the next call
 * without rebuilding the tool set. Absent → the construction-time policy.
 */
export interface ToolCallContext {
	sandbox?: ResolvedSandboxConfig;
	/** Live status updates from a long-running tool (MCP `notifications/progress`, #521). */
	onProgress?: (status: string) => void;
	/**
	 * Ask the session's operator to approve one call to an MCP tool listed in
	 * `confirm` (#839). Resolves true only for an explicit allow; the signal
	 * aborts on timeout, cancellation, or disconnect. Absent → the surface
	 * cannot prompt and the call is refused.
	 */
	approveMcpCall?: (request: McpCallApprovalRequest, signal: AbortSignal) => Promise<boolean>;
}

/** One MCP tool call awaiting approval: exactly the arguments it will run with. */
export interface McpCallApprovalRequest {
	serverName: string;
	toolName: string;
	/** Namespaced boundless tool name (`boundless_mcp_<server>_<tool>`). */
	callName: string;
	arguments: Record<string, unknown>;
	/** Which thread (and aux agent) issued the call, shown on the prompt. */
	requester?: { threadId?: string; agentName?: string };
}

export type ToolHandler = (
	args: Record<string, unknown>,
	signal: AbortSignal,
	cwd: string,
	context?: ToolCallContext,
) => Promise<ToolResult>;

/** The image media types a ContentBlock image source can carry. */
const IMAGE_MEDIA_TYPES = new Set<string>(["image/jpeg", "image/png", "image/gif", "image/webp"]);

export type ImageMediaType = "image/jpeg" | "image/png" | "image/gif" | "image/webp";

export function isImageMediaType(mime: string): mime is ImageMediaType {
	return IMAGE_MEDIA_TYPES.has(mime);
}

/** Names of the fixed boundless file tools; the shell tool name comes from resolveShell. */
export const TOOL_NAMES = {
	read: "boundless_read",
	write: "boundless_write",
	edit: "boundless_edit",
	search: "boundless_search",
	readStructure: "boundless_read_structure",
	findSymbol: "boundless_find_symbol",
	astQuery: "boundless_ast_query",
	copy: "boundless_copy",
	processes: "boundless_processes",
	mcpTasks: "boundless_mcp_tasks",
} as const;
