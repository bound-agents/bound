import type { ContentBlock, ToolDefinition } from "@bound/llm";
import type { McpAppBinding, McpCallRecord, WsStreamChunk } from "@bound/shared";
import type { Context } from "@opentelemetry/api";

export type BuiltInToolResult = string | ContentBlock[];

/**
 * Signal from a tool's execute that it has scheduled its own background work
 * and the loop should write a placeholder tool_result and continue without
 * blocking. The tool is responsible for delivering the real result later via
 * `enqueueToolResult(db, threadId, callId)`.
 *
 * Unlike `ClientToolCallRequest` (which defers AND stops the loop to wait
 * for a WS round-trip), a `DeferredToolResult` defers AND continues — the
 * loop proceeds to the next LLM call with a placeholder in context. The tool
 * fires its background work (a task, a poll loop, etc.) and re-wakes the loop
 * when the real result lands.
 */
export interface DeferredToolResult {
	deferred: true;
	description?: string;
	/**
	 * Metadata entries to merge into the persisted PLACEHOLDER tool_result
	 * row's `messages.metadata` bag (alongside the `background` marker the
	 * persist seam stamps). `resolveDeferredToolResult` preserves sibling
	 * metadata keys when the real result lands, so entries stamped here
	 * survive resolution — e.g. `aux_thread` linking an aux invocation's
	 * result row to its child thread for the web chat card.
	 */
	metadata?: Record<string, unknown>;
}

export function isDeferredToolResult(result: unknown): result is DeferredToolResult {
	return (
		result != null &&
		typeof result === "object" &&
		"deferred" in result &&
		(result as { deferred: unknown }).deferred === true
	);
}

/**
 * Structured tool result: content plus metadata entries to merge into the
 * persisted tool_result row's `messages.metadata` bag. Lets a builtin or
 * platform tool attach machine-readable references (e.g. `aux_thread`) for
 * UI consumers without encoding them in the content the LLM reads — the
 * same channel `mcp_app` bindings and the `background` marker already use.
 */
export interface ToolResultWithMetadata {
	content: string | ContentBlock[];
	metadata: Record<string, unknown>;
}

export function isToolResultWithMetadata(result: unknown): result is ToolResultWithMetadata {
	return (
		result != null &&
		typeof result === "object" &&
		!Array.isArray(result) &&
		"content" in result &&
		"metadata" in result
	);
}

/**
 * Signal from a client tool that indicates the tool execution should be
 * deferred outside the loop process, for example over WebSocket.
 */
export interface ClientToolCallRequest {
	clientToolCall: true;
	toolName: string;
	callId: string;
	arguments: Record<string, unknown>;
}

export function isClientToolCallRequest(result: unknown): result is ClientToolCallRequest {
	return (
		result != null &&
		typeof result === "object" &&
		"clientToolCall" in result &&
		(result as { clientToolCall: unknown }).clientToolCall === true
	);
}

export type AgentLoopState =
	| "IDLE"
	| "HYDRATE_FS"
	| "ASSEMBLE_CONTEXT"
	| "LLM_CALL"
	| "PARSE_RESPONSE"
	| "TOOL_EXECUTE"
	| "TOOL_PERSIST"
	| "RESPONSE_PERSIST"
	| "FS_PERSIST"
	| "QUEUE_CHECK"
	| "ERROR_PERSIST"
	| "AWAIT_POLL"
	| "RELAY_WAIT"
	| "RELAY_STREAM";

export const VALID_TRANSITIONS: Record<AgentLoopState, readonly AgentLoopState[]> = {
	IDLE: ["HYDRATE_FS"],
	HYDRATE_FS: ["ASSEMBLE_CONTEXT"],
	ASSEMBLE_CONTEXT: ["LLM_CALL", "RELAY_STREAM", "ERROR_PERSIST", "FS_PERSIST"],
	LLM_CALL: ["LLM_CALL", "PARSE_RESPONSE", "ERROR_PERSIST"],
	PARSE_RESPONSE: ["TOOL_EXECUTE", "RESPONSE_PERSIST", "FS_PERSIST"],
	TOOL_EXECUTE: ["TOOL_PERSIST", "RELAY_WAIT", "ERROR_PERSIST"],
	TOOL_PERSIST: ["LLM_CALL", "RESPONSE_PERSIST", "FS_PERSIST"],
	RESPONSE_PERSIST: ["FS_PERSIST"],
	FS_PERSIST: ["QUEUE_CHECK"],
	QUEUE_CHECK: ["IDLE", "ASSEMBLE_CONTEXT"],
	ERROR_PERSIST: ["FS_PERSIST"],
	AWAIT_POLL: [],
	RELAY_WAIT: [],
	RELAY_STREAM: [],
};

export interface DispatchSpanTracker {
	/** `dispatchId` tells calls that share a call ID apart; it defaults to the call ID (#1016). */
	openDispatch(threadId: string, callId: string, toolName: string, dispatchId?: string): Context;
	/** Ends the span of a call whose result the loop itself receives (#1021). */
	closeDispatch(dispatchId: string, status?: "ok" | "error", reason?: string): void;
}

export interface AgentLoopConfig {
	threadId: string;
	taskId?: string;
	taskType?: string;
	userId: string;
	modelId?: string;
	/**
	 * The effective task/thread model hint `modelId` was derived from, when the two
	 * differ. A scheduled task that opted into fallback (`tasks.allow_fallback`) runs
	 * on a fallback `modelId` while its stored hint still names the unresolvable
	 * primary; the turn-boundary hint refresh compares against this baseline so it
	 * does not snap the loop back to the primary. Absent means `modelId` is the baseline.
	 */
	modelHintBaseline?: string;
	abortSignal?: AbortSignal;
	onActivity?: () => void;
	onStreamChunk?: (chunk: WsStreamChunk) => void;
	tools?: ToolDefinition[];
	platform?: string;
	clientTools?: Map<string, ToolDefinition>;
	noHistory?: boolean;
	/** Captured run-start instant for `noHistory` task assembly (#619). */
	runStartedAt?: string;
	noTools?: boolean;
	maxOutputTokens?: number;
	/** Test seam for deterministic silence-timeout coverage. */
	silenceTimeoutMs?: number;
	shouldYield?: () => boolean;
	connectionId?: string;
	systemPromptAddition?: string;
	/**
	 * Replaces the persona slot in the assembled system prompt. Set by aux
	 * loops so the auxiliary identity IS the persona instead of riding as a
	 * suffix under the main agent's identity.
	 */
	personaOverride?: string;
	platformInstructions?: string;
	platformTools?: Array<{
		kind: "platform";
		toolDefinition: ToolDefinition;
		execute?: (input: Record<string, unknown>) => Promise<string>;
		idempotent?: boolean;
		readOnly?: boolean;
		annotations?: {
			idempotentHint?: boolean;
			readOnlyHint?: boolean;
		};
		resolveAnnotations?: (args: Record<string, unknown>) => ToolAnnotations;
	}>;
	toolRegistry?: Map<string, RegisteredTool>;
	handleMessageTracker?: DispatchSpanTracker;
}

export type LoopTerminalOutcome =
	| "completed"
	| "aborted"
	| "yielded"
	| "model-resolution-failed"
	| "model-unavailable"
	| "model-failed"
	| "max-turns"
	| `guard:${string}`
	| "after-run-failed"
	// #387: the turn hit a usage limit on its only route and was parked until
	// the provider-reported reset; a deferred resume task continues it.
	| "parked";

export interface AgentLoopResult {
	messagesCreated: number;
	toolCallsMade: number;
	filesChanged: number;
	/** Terminal classification for one complete loop invocation. */
	outcome: LoopTerminalOutcome;
	error?: string;
	yielded?: boolean;
	/**
	 * Why an `aborted` run was cancelled, read from the abort signal's reason
	 * (e.g. an executor deadline, the inactivity watchdog, a Yard deadline).
	 * Absent when the abort carried no descriptive reason (a bare
	 * `AbortController.abort()` from operator cancel or shutdown).
	 */
	abortReason?: string;
	/**
	 * Why a safety filter stopped the final reply, with no fallback model left. The run still
	 * counts as `completed` and sets no `error`, so a task is neither failed nor retried for it.
	 */
	refusal?: string;
	/**
	 * Set when the run ended on an external turn that may have run on its route host
	 * (#1085): no caller may run it again automatically (no deferred retry, no aux rerun).
	 */
	mayHaveRun?: true;
	/**
	 * The outcome of the run's external turn hook (#1085), set whenever the hook returned
	 * one, including a redirect that was followed by a native run. The caller marks `take`
	 * (or retires the owner's records) in the transaction that ends the run; on `released`
	 * it touches nothing. Only the kind and the wake id: never wake or turn text.
	 */
	externalTurn?: { kind: ExternalTurnEndKind; take: string | null };
}

/** The kinds of `ExternalTurnRunResult` (agent/external-turn-runner.ts), as the loop sees them. */
export type ExternalTurnEndKind =
	| "result"
	| "redirect"
	| "failed"
	| "erased"
	| "interrupted"
	| "continued"
	| "timed_out"
	| "stopped"
	| "released";

export interface ToolAnnotations {
	idempotent?: boolean;
	readOnly?: boolean;
}

/**
 * Tool registered in the loop's unified tool registry. The loop owns dispatch
 * strategy; packages above it decide which tools to register.
 */
export interface RegisteredTool {
	kind: "platform" | "client" | "builtin" | "sandbox";
	toolDefinition: ToolDefinition;
	execute?: (
		input: Record<string, unknown>,
		callId?: string,
	) => Promise<BuiltInToolResult | string | DeferredToolResult | ToolResultWithMetadata>;
	idempotent?: boolean;
	readOnly?: boolean;
	resolveAnnotations?: (args: Record<string, unknown>) => ToolAnnotations;
}

export interface ToolExecutionResult {
	content: string;
	exitCode: number;
	durationMs?: number;
	mcpApp?: McpAppBinding;
	/**
	 * MCP dispatches a shell command made (#682). Persisted as
	 * `metadata.mcp_calls` on the tool_result row for the per-tool call counts.
	 */
	mcpCalls?: McpCallRecord[];
	/**
	 * True when this result is the PLACEHOLDER for a tool that deferred (#76).
	 * The persistence layer stamps `metadata.background` on the row so the
	 * in-flight count is derivable from DB state rather than tallied by event
	 * arithmetic on a client (which drifts permanently on a dropped frame).
	 * Cleared by `resolveDeferredToolResult` when the real result lands.
	 */
	deferred?: boolean;
	/**
	 * Metadata entries to merge into the persisted tool_result row's
	 * `messages.metadata` bag (from `ToolResultWithMetadata` /
	 * `DeferredToolResult.metadata`). Merged before the seam's own keys
	 * (`mcp_app`, `background`), which win on collision.
	 */
	metadata?: Record<string, unknown>;
}
