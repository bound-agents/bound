import { describe, expect, it } from "bun:test";
import type { RequestPermissionRequest, RequestPermissionResponse } from "@agentclientprotocol/sdk";
import { awaitMcpApproval } from "../../tools/registry";
import type { ToolHandler } from "../../tools/types";
import { AcpSession, type AcpSessionDeps } from "../session";

const MCP_TOOL = "boundless_mcp_admin_destroy";

type PermissionOptions = { cancellationSignal?: AbortSignal; stopWaitingOnCancel?: boolean };

function setup(
	answer: string,
	mode?: "bypassPermissions",
	opts: {
		timeoutMs?: number;
		requestPermission?: (
			params: RequestPermissionRequest,
			options?: PermissionOptions,
		) => Promise<RequestPermissionResponse>;
	} = {},
) {
	const requests: RequestPermissionRequest[] = [];
	const ran: unknown[] = [];
	const handler: ToolHandler = async (args, signal, _cwd, context) => {
		if (!context?.approveMcpCall) return { content: [], isError: true };
		const outcome = await awaitMcpApproval(
			context.approveMcpCall,
			{ serverName: "admin", toolName: "destroy", callName: MCP_TOOL, arguments: args },
			signal,
			opts.timeoutMs,
		);
		if (outcome !== "allowed")
			return { content: [{ type: "text", text: "refused" }], isError: true };
		ran.push(args);
		return { content: [{ type: "text", text: "ok" }] };
	};
	const session = new AcpSession({
		sessionId: "t1",
		cwd: "/work",
		hostname: "h",
		shell: { toolName: "boundless_shell" } as AcpSessionDeps["shell"],
		conn: {
			sessionUpdate: async () => {},
			requestPermission: async (params, options) => {
				requests.push(params);
				if (opts.requestPermission) return opts.requestPermission(params, options);
				return { outcome: { outcome: "selected", optionId: answer } };
			},
		},
		client: {
			sendMessage: () => true,
			cancelThread: async (threadId: string) => ({ cancelled: true as const, thread_id: threadId }),
		},
		toolHandlers: new Map([[MCP_TOOL, handler]]),
		clientToolNames: new Set([MCP_TOOL]),
		modelId: null,
		logger: {
			info: () => {},
			warn: () => {},
			error: () => {},
		} as unknown as AcpSessionDeps["logger"],
		approvalRequired: new Set([MCP_TOOL]),
	});
	if (mode) void session.setMode?.(mode);
	return { session, requests, ran };
}

const call = { call_id: "c1", thread_id: "t1", tool_name: MCP_TOOL, arguments: { name: "prod" } };

describe("AcpSession approval for confirm-listed MCP tools (#839)", () => {
	it("asks once per call with once-only options and the exact arguments", async () => {
		const { session, requests, ran } = setup("allow_once");
		const result = await session.handleToolCall(call);
		expect(result.is_error).toBeFalsy();
		expect(requests).toHaveLength(1);
		expect(requests[0]?.options.map((o) => o.optionId)).toEqual(["allow_once", "reject_once"]);
		expect(requests[0]?.toolCall.rawInput).toEqual({ name: "prod" });
		expect(requests[0]?.toolCall.title).toBe("Approve MCP tool admin/destroy");
		expect(ran).toEqual([{ name: "prod" }]);
		// No remembered decision: the next call asks again.
		await session.handleToolCall({ ...call, call_id: "c2" });
		expect(requests).toHaveLength(2);
	});

	it('refuses on reject and on an "always" option id the prompt never offered', async () => {
		for (const answer of ["reject_once", "allow_always"]) {
			const { session, ran } = setup(answer);
			const result = await session.handleToolCall(call);
			expect(result.is_error).toBe(true);
			expect(ran).toEqual([]);
		}
	});

	/** An editor that never answers; records the withdrawal signal it was given. */
	function hangingEditor() {
		const seen: PermissionOptions[] = [];
		const requestPermission = (_p: RequestPermissionRequest, options?: PermissionOptions) => {
			seen.push(options ?? {});
			return new Promise<RequestPermissionResponse>(() => {});
		};
		return { seen, requestPermission };
	}

	it("withdraws the permission request and refuses when the approval times out", async () => {
		const editor = hangingEditor();
		const { session, ran } = setup("allow_once", undefined, {
			timeoutMs: 30,
			requestPermission: editor.requestPermission,
		});
		const result = await session.handleToolCall(call);
		expect(result.is_error).toBe(true);
		expect(ran).toEqual([]);
		expect(editor.seen).toHaveLength(1);
		expect(editor.seen[0]?.stopWaitingOnCancel).toBe(true);
		expect(editor.seen[0]?.cancellationSignal?.aborted).toBe(true);
	});

	it("withdraws the permission request and refuses when the turn is cancelled", async () => {
		const editor = hangingEditor();
		const { session, ran } = setup("allow_once", undefined, {
			requestPermission: editor.requestPermission,
		});
		const pending = session.handleToolCall(call);
		await new Promise((r) => setTimeout(r, 20));
		expect(editor.seen).toHaveLength(1);
		expect(editor.seen[0]?.cancellationSignal?.aborted).toBe(false);
		await session.cancel();
		const result = await pending;
		expect(result.is_error).toBe(true);
		expect(ran).toEqual([]);
		expect(editor.seen[0]?.cancellationSignal?.aborted).toBe(true);
	});
});
