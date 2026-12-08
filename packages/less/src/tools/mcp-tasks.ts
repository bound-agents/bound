import type { ToolDefinition } from "@bound/client";
import type { McpServerManager } from "../mcp/manager";
import { proxyResumeTask } from "../mcp/proxy";
import type { McpTaskRef } from "../mcp/tasks";
import { formatMcpProvenance } from "./provenance";
import { TOOL_NAMES, type ToolHandler, type ToolResult } from "./types";

/**
 * `boundless_mcp_tasks` (#516): list, resume, or cancel MCP tasks recorded in
 * `~/.bound/less/mcp-tasks.json`. A task-backed MCP tool call that outlives its
 * turn or the boundless process stays recorded there as `detached`; this tool
 * is the way back to it.
 */
export const MCP_TASKS_TOOL_DEFINITION: ToolDefinition = {
	type: "function",
	function: {
		name: TOOL_NAMES.mcpTasks,
		description:
			"Manage MCP tasks started by task-backed boundless MCP tool calls (runs on the Boundless Satellite Station). list (default) shows recorded tasks with server, task_id, tool, status (active or detached) and created_at, optionally for one server. resume re-attaches to a recorded task and waits for its result; cancel sends tasks/cancel and drops the record. resume and cancel need the server to be running.",
		parameters: {
			type: "object",
			properties: {
				action: {
					type: "string",
					enum: ["list", "resume", "cancel"],
					description: 'Operation (default "list").',
				},
				server: {
					type: "string",
					description: "MCP server name. Optional filter for list; required for resume and cancel.",
				},
				task_id: {
					type: "string",
					description: "resume/cancel: task id from list.",
				},
			},
		},
	},
};

/** Render task references as one tab-separated line each. */
function formatMcpTaskRefTable(refs: McpTaskRef[]): string {
	if (refs.length === 0) return "No MCP tasks recorded";
	const lines = refs.map(
		(ref) => `${ref.server}\t${ref.taskId}\t${ref.tool}\t${ref.status}\t${ref.createdAt}`,
	);
	return ["server\ttask_id\ttool\tstatus\tcreated_at", ...lines].join("\n");
}

function errorResult(hostname: string, text: string): ToolResult {
	return {
		content: [formatMcpProvenance(hostname, "-", TOOL_NAMES.mcpTasks), { type: "text", text }],
		isError: true,
	};
}

export function createMcpTasksTool(manager: McpServerManager, hostname: string): ToolHandler {
	return async (args, signal, _cwd, context): Promise<ToolResult> => {
		const action = typeof args.action === "string" ? args.action : "list";
		const server = typeof args.server === "string" && args.server ? args.server : undefined;
		const taskId = typeof args.task_id === "string" && args.task_id ? args.task_id : undefined;

		if (action === "list") {
			return {
				content: [
					formatMcpProvenance(hostname, server ?? "-", TOOL_NAMES.mcpTasks),
					{ type: "text", text: formatMcpTaskRefTable(manager.listTaskRefs(server)) },
				],
			};
		}
		if (action !== "resume" && action !== "cancel") {
			return errorResult(hostname, `Unknown action "${action}"; expected list, resume, or cancel`);
		}
		if (!server || !taskId) {
			return errorResult(hostname, `${action} requires both server and task_id`);
		}
		if (action === "resume") {
			return proxyResumeTask(manager, server, taskId, hostname, {
				signal,
				...(context?.onProgress && { onProgress: context.onProgress }),
			});
		}
		try {
			await manager.cancelTask(server, taskId);
			return {
				content: [
					formatMcpProvenance(hostname, server, TOOL_NAMES.mcpTasks),
					{ type: "text", text: `Cancelled MCP task ${taskId}` },
				],
			};
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			return errorResult(hostname, `Error cancelling MCP task: ${message}`);
		}
	};
}
