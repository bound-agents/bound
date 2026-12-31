/**
 * #1089: one tool call's dispatch, moved out of BoundAgentLoop so a caller
 * outside the loop can run a call with the same behaviour. The loop's state is
 * read through {@link ToolCallDispatcherSource} on every access, never copied.
 */
import type { AppContext } from "@bound/core";
import {
	countBackgroundToolCallsByThread,
	enqueueClientToolCall,
	expireClientToolCallReportingState,
	findClientCallResult,
	findMessageById,
	findThreadOwnerId,
	findToolResultByThreadAndCallId,
	getClientToolCallStatus,
	listInlineToolCallRows,
	resolveRelayConfig,
	takeEarlyBackgroundResult,
	withTx,
} from "@bound/core";
import type { LoopWaitOutcome, ParsedToolCall, ToolExecutionResult } from "@bound/loop";
import { shouldRetryRelayCall, traceLoopWait } from "@bound/loop";
import type { McpAppBinding } from "@bound/sandbox";
import type { ClientToolPayload, EventMap, McpCallRecord } from "@bound/shared";
import {
	appendToolDuration,
	capToolResultContent,
	clientResultPayloadSchema,
	describeRetiredShellTool,
	errorPayloadSchema,
	formatError,
	injectTraceContext,
	parseJsonSafe,
} from "@bound/shared";
import { createShellOutputBuffer } from "@bound/shared/shell-output";
import type { Context } from "@opentelemetry/api";
import { context, SpanStatusCode, trace } from "@opentelemetry/api";
import {
	catchError,
	defaultIfEmpty,
	filter,
	firstValueFrom,
	type Observable,
	of,
	switchMap,
	TimeoutError,
	take,
	tap,
	throwError,
	timer,
} from "rxjs";
import {
	buildCommandOutput,
	insertThreadMessage,
	liftMediaCommandOutput,
} from "./agent-loop-utils";
import type { BashLike } from "./bash-like";
import { dispatchAwaitableClientTool } from "./client-tool-dispatch";
import { clientToolWaitMs } from "./client-tool-wait";
import { findThreadWorkspaceRefString, resolveClientSessionHost } from "./delegation";
import { isRelayRequest, type RelayToolCallRequest } from "./mcp-bridge";
import { recordAgentOperationalMetric, recordAgentToolDuration } from "./operational-metrics";
import { readDurableResponseEntry } from "./relay-await-helpers";
import { RELAY_CLIENT_PENDING_KEY, relayClientPendingContent } from "./relay-client-reconcile";
import { type EligibleHost, resolveTopologyRole, routeRelayRequest } from "./relay-router";
import { createRelayWait$, RELAY_TOOL_WAIT_TIMEOUT_MS, type RelayWaitResult } from "./relay-wait$";
import { fromAbortSignal, fromEventBus, pollUntil$ } from "./rx-utils";
import { clientToolTargetRef, routeClientToolCall } from "./satellite-routing";
import { persistImageBlocksAsFileRefs } from "./tool-result-images";
import {
	buildOffloadMessage,
	offloadToolResultPath,
	TOOL_RESULT_OFFLOAD_THRESHOLD,
} from "./tool-result-offload";
import { suggestCorrectTool } from "./tools/tool-suggestion";
import type { AgentLoopConfig, ClientToolCallRequest, DeferredToolResult } from "./types";
import { isClientToolCallRequest, isDeferredToolResult, isToolResultWithMetadata } from "./types";

/** What the tool relay wait yields when the loop is cancelled before a response. */
const RELAY_WAIT_CANCELLED: RelayWaitResult = {
	content: "Cancelled: relay request was cancelled by user",
	retriable: false,
};

/** Settle reason for a `loop.relay_wait` span. */
function relayWaitOutcome(result: RelayWaitResult): LoopWaitOutcome {
	if (result === RELAY_WAIT_CANCELLED || result.content.startsWith("Cancelled:")) return "aborted";
	if (result.content.startsWith("Timeout:")) return "timeout";
	return "resolved";
}

/** Same tracer name as the loop's, so tool spans keep their instrumentation scope. */
function getTracer() {
	return trace.getTracer("bound.agent-loop");
}

/**
 * Default wall-clock ceiling for a single bms_bash (sandbox) command, in ms.
 * Mirrors boundless_shell's DEFAULT_TIMEOUT_MS (packages/less/src/tools/bash.ts)
 * so both tools default to the same command budget. The guest executor
 * starts its watchdog after setup and stops the VM on timeout.
 */
const DEFAULT_SANDBOX_EXEC_TIMEOUT_MS = 300_000;

/**
 * #384: a background client tool call (e.g. `boundless_shell` with
 * `background: true`) waits this long past its own `timeout` arg for the
 * client's verdict; without a `timeout` arg it waits the default below.
 */
const BACKGROUND_CLIENT_TOOL_SLACK_MS = 60_000;
const DEFAULT_BACKGROUND_CLIENT_TOOL_TIMEOUT_MS = 360_000;

/**
 * Extra producer-side wait on a relayed client tool beyond the session host's
 * own wait, so the session host's result-or-expiry verdict lands first.
 */
const RELAYED_CLIENT_TOOL_VERDICT_SLACK_MS = 30_000;

/** Fallback poll cadence for a relayed client_result; relay:inbox wakes it sooner. */
const CLIENT_RESULT_POLL_MS = 250;

/**
 * A relayed call may wait in the session host's per-session admission queue
 * (#315) before its execution clock starts there. The producer allows this many
 * execution windows on top of the session host's own wait so a call queued
 * behind a full cap does not expire here before it ever runs; the caller's
 * abort still cuts the wait short.
 */
const RELAYED_CLIENT_TOOL_QUEUE_HEADROOM_FACTOR = 8;

/** A relayed client tool's verdict as the producer's wait observed it. */
export interface ClientResultOutcome {
	content: string;
	isError: boolean;
	/**
	 * True for a `client_result` response: the session host relays it only after
	 * its WS handler wrote the call's synced `tool_result` row (#673).
	 */
	sessionPersisted?: boolean;
	/**
	 * Set from a session host's `cancelled` answer to a relay cancel (#1089): confirmed when
	 * the call never reached the client.
	 */
	cancellation?: "confirmed" | "unconfirmed";
}

/** What differs between callers of {@link ToolCallDispatcher.relayClientTool}. */
export interface RelayClientToolOptions {
	/** The call's `tool_call` row; it keys the relay request and names the result. */
	callMessage?: string;
	/** How long the session host waits on the client; undefined waits `defaultTimeoutMs`. */
	sessionWaitMs?: number;
	defaultTimeoutMs: number;
	aborted$: Observable<unknown>;
	isAborted(): boolean;
	/** Runs the wait; the loop enters its RELAY_WAIT phase around it. */
	duringWait<T>(wait: () => Promise<T>): Promise<T>;
	onActivity(): void;
	/** The verdict wait; defaults to {@link ToolCallDispatcher.clientResultWait$}. */
	resultWait$?(
		awaitId: string,
		timeoutMs: number,
		aborted$: Observable<unknown>,
	): Observable<ClientResultOutcome | null>;
	/**
	 * An inline caller (#1089): on abort, send the session host a relay `cancel` and keep
	 * waiting this long for its answer instead of ending the wait at once.
	 */
	cancelWaitMs?: number;
}

/** Everything one tool dispatch can return before relay waits and client-tool handling. */
export type ToolDispatchResult =
	| {
			content: string;
			exitCode: number;
			mcpApp?: McpAppBinding;
			/** MCP dispatches a shell command made (#682), stamped as `metadata.mcp_calls`. */
			mcpCalls?: McpCallRecord[];
			metadata?: Record<string, unknown>;
	  }
	| RelayToolCallRequest
	| ClientToolCallRequest
	| DeferredToolResult;

/**
 * One call's outcome after relay waits: a client request the caller must wait
 * on itself, or the result to store (a deferred placeholder sets `deferred`).
 */
export type ToolResolution =
	| { kind: "client"; request: ClientToolCallRequest }
	| {
			kind: "result";
			content: string;
			exitCode: number;
			mcpApp?: McpAppBinding;
			mcpCalls?: McpCallRecord[];
			metadata?: Record<string, unknown>;
			deferred: boolean;
	  };

/** What the caller supplies to {@link ToolCallDispatcher.resolve}; each is read when used. */
export interface ToolResolveOptions {
	/** The first dispatch (or an early-dispatched result); a throw becomes an `Error:` result. */
	start(): Promise<ToolDispatchResult>;
	/** A fresh dispatch for the relay retry. */
	redispatch(): Promise<ToolDispatchResult>;
	/** Emits when the caller is cancelled; ends the relay wait. */
	aborted$(): Observable<unknown>;
	isAborted(): boolean;
	/** Runs the relay wait; the loop enters its RELAY_WAIT phase around it. */
	duringRelayWait<T>(wait: () => Promise<T>): Promise<T>;
}

/** A client call's result; `sessionPersisted` means the client session already stored its row. */
export type ClientInlineResult = ToolExecutionResult & {
	sessionPersisted?: boolean;
	/**
	 * On an error result: `confirmed` when the entry was expired before a client
	 * ran it, `unconfirmed` when the expiry lost and no result row exists.
	 */
	cancellation?: "confirmed" | "unconfirmed";
};

/**
 * Where an inline client call goes. `local` is waited on with
 * {@link ToolCallDispatcher.awaitClientInline}; `remote` is relayed to the
 * session host by the caller; `copy` is a satellite-to-satellite copy; `none`
 * means no live session anywhere.
 */
export type ClientInlineRoute =
	| { kind: "error"; content: string }
	| { kind: "copy"; source: string }
	| { kind: "local"; connectionId: string }
	| { kind: "remote"; host: EligibleHost; ref?: string }
	| { kind: "none" };

/** The loop config fields a dispatch reads. */
export type ToolCallDispatcherConfig = Pick<
	AgentLoopConfig,
	| "threadId"
	| "toolRegistry"
	| "clientTools"
	| "connectionId"
	| "backgroundTools"
	| "onActivity"
	| "handleMessageTracker"
>;

/**
 * The state a dispatch reads. Each is a function so every access sees the
 * owner's current value (the loop changes its turn id each turn).
 */
export interface ToolCallDispatcherSource {
	ctx(): AppContext;
	sandbox(): BashLike;
	config(): ToolCallDispatcherConfig;
	currentTurnId(): string | null;
}

export class ToolCallDispatcher {
	constructor(
		private readonly source: ToolCallDispatcherSource,
		/** `cancelSettleMs`: how long an aborted inline call may take to settle (R-ET133, 10 s). */
		private readonly options: { cancelSettleMs?: number } = {},
	) {}

	private get ctx(): AppContext {
		return this.source.ctx();
	}

	private get sandbox(): BashLike {
		return this.source.sandbox();
	}

	private get config(): ToolCallDispatcherConfig {
		return this.source.config();
	}

	private get currentTurnId(): string | null {
		return this.source.currentTurnId();
	}

	/** Owner recorded on files this loop's tools store (#865). */
	private fileOwnerId(): string | null {
		return findThreadOwnerId(this.ctx.db, this.config.threadId);
	}

	/**
	 * A shell result's persisted content: an MCP command's media ContentBlock[]
	 * stdout is lifted to light file_ref JSON so the image reaches the model;
	 * everything else is the usual stdout/stderr text.
	 */
	private commandResultContent(stdout: string, stderr: string, exitCode: number): string {
		return (
			liftMediaCommandOutput(stdout, stderr, this.ctx.db, this.ctx.siteId, this.fileOwnerId()) ??
			buildCommandOutput(stdout, stderr, exitCode)
		);
	}

	private async execSandboxWithTimeout(
		command: string,
		timeoutArg: unknown,
		cwdArg?: unknown,
		externalSignal?: AbortSignal,
		previewCallId?: string,
	): Promise<{ stdout: string; stderr: string; exitCode: number }> {
		const exec = this.sandbox.exec;
		if (!exec) {
			return { stdout: "", stderr: "sandbox execution not available", exitCode: 1 };
		}
		const timeoutMs =
			typeof timeoutArg === "number" && Number.isFinite(timeoutArg) && timeoutArg > 0
				? timeoutArg
				: DEFAULT_SANDBOX_EXEC_TIMEOUT_MS;
		// The executor applies `cwd` for this execution only, so the dedicated arg
		// gives the same one-command scope an inline `cd` would, without leaking the
		// directory into the next command.
		const cwd = typeof cwdArg === "string" && cwdArg.length > 0 ? cwdArg : undefined;
		// Only caller cancellation flows through the signal. The executor owns the
		// command deadline so boot, queueing, and guest setup cannot spend it.
		const signal = externalSignal;
		const preview =
			previewCallId &&
			createShellOutputBuffer((stream, chunk) => {
				if (signal?.aborted) return;
				this.ctx.eventBus.emit("tool:output", {
					thread_id: this.config.threadId,
					call_id: previewCallId,
					stream,
					chunk,
				});
			});
		try {
			return await exec(command, {
				timeout: timeoutMs,
				...(signal && { signal }),
				...(cwd && { cwd }),
				...(preview && { onOutput: preview.write }),
			});
		} catch (err) {
			if (signal?.aborted) return { stdout: "", stderr: "Command cancelled", exitCode: 130 };
			throw err;
		} finally {
			if (preview) preview.close();
		}
	}

	/**
	 * #384: start a `background: true` sandbox or client tool call on the
	 * dispatcher-owned runner and return its placeholder. The `background` flag
	 * is stripped before the underlying tool sees the arguments.
	 */
	private startBackgroundTool(
		toolCall: ParsedToolCall,
		kind: "sandbox" | "client",
	): DeferredToolResult | { content: string; exitCode: number } {
		const manager = this.config.backgroundTools;
		if (!manager) {
			return {
				content: `Error: background execution is not available on this host; re-run "${toolCall.name}" without background: true`,
				exitCode: 1,
			};
		}
		const { background: _background, ...args } = toolCall.input;
		const threadId = this.config.threadId;
		const writeFile = this.sandbox.writeFile;
		const finalize = async (content: string, durationMs: number): Promise<string> => {
			let out = content;
			if (writeFile && out.length > TOOL_RESULT_OFFLOAD_THRESHOLD) {
				const filePath = offloadToolResultPath(threadId, toolCall.id);
				const originalLength = out.length;
				await writeFile(filePath, out);
				out = buildOffloadMessage(filePath, originalLength, toolCall.name);
			}
			return appendToolDuration(out, durationMs);
		};

		if (kind === "sandbox") {
			const command = args.command;
			if (typeof command !== "string") {
				return { content: `Error: bash tool requires a "command" string parameter`, exitCode: 1 };
			}
			return manager.start({
				threadId,
				callId: toolCall.id,
				toolName: toolCall.name,
				finalize,
				run: async (signal) => {
					const sandboxResult = await this.execSandboxWithTimeout(
						command,
						args.timeout,
						args.cwd,
						signal,
					);
					// MCP dispatches the command made (#682) land on the row with the result.
					const mcpCalls = (sandboxResult as { mcpCalls?: McpCallRecord[] }).mcpCalls;
					const metadata = mcpCalls && mcpCalls.length > 0 ? { mcp_calls: mcpCalls } : undefined;
					if (isRelayRequest(sandboxResult)) {
						const relayed = await this.awaitBackgroundRelay(sandboxResult, toolCall, signal);
						return metadata ? { ...relayed, metadata } : relayed;
					}
					return {
						content: this.commandResultContent(
							sandboxResult.stdout,
							sandboxResult.stderr,
							sandboxResult.exitCode,
						),
						exitCode: sandboxResult.exitCode,
						...(metadata ? { metadata } : {}),
					};
				},
			});
		}

		const timeoutMs =
			typeof args.timeout === "number" && Number.isFinite(args.timeout) && args.timeout > 0
				? args.timeout + BACKGROUND_CLIENT_TOOL_SLACK_MS
				: DEFAULT_BACKGROUND_CLIENT_TOOL_TIMEOUT_MS;
		return manager.start({
			threadId,
			callId: toolCall.id,
			toolName: toolCall.name,
			finalize,
			run: async (signal) => {
				const resolved = await dispatchAwaitableClientTool({
					db: this.ctx.db,
					eventBus: this.ctx.eventBus,
					siteId: this.ctx.siteId,
					threadId,
					toolName: toolCall.name,
					args,
					originCallId: toolCall.id,
					connectionId: this.config.connectionId,
					timeoutMs,
					signal,
					topologyRole: resolveTopologyRole(this.ctx.optionalConfig),
				});
				if (!resolved) {
					return {
						content: signal.aborted
							? `Error: client tool "${toolCall.name}" was cancelled`
							: `Error: client tool "${toolCall.name}" timed out after ${timeoutMs}ms or has no live session`,
						exitCode: 1,
					};
				}
				const content =
					resolved.isError && !resolved.content.startsWith("Error:")
						? `Error: ${resolved.content}`
						: resolved.content;
				return { content, exitCode: resolved.isError ? 1 : 0 };
			},
		});
	}

	/** Await a relayed (remote MCP) sandbox command for a background run. */
	private async awaitBackgroundRelay(
		relayRequest: RelayToolCallRequest,
		toolCall: ParsedToolCall,
		signal: AbortSignal,
	): Promise<{ content: string; exitCode: number }> {
		const waitResult = await firstValueFrom(
			createRelayWait$(
				{
					db: this.ctx.db,
					eventBus: this.ctx.eventBus,
					siteId: this.ctx.siteId,
					logger: this.ctx.logger,
					topologyRole: resolveTopologyRole(this.ctx.optionalConfig),
				},
				{
					outboxEntryId: relayRequest.outboxEntryId,
					toolName: relayRequest.toolName,
					toolInput: toolCall.input,
					eligibleHosts: relayRequest.eligibleHosts,
					currentHostIndex: relayRequest.currentHostIndex,
					currentTurnId: this.currentTurnId,
					threadId: this.config.threadId,
				},
				fromAbortSignal(signal),
			),
			{ defaultValue: RELAY_WAIT_CANCELLED },
		);
		const content = waitResult.content;
		return { content, exitCode: content.startsWith("Error:") ? 1 : 0 };
	}

	/**
	 * Take one call from dispatch to the result to store: wait on a relay request
	 * (retrying once when the policy allows), map a deferred placeholder, and turn
	 * a throw into an `Error:` result. A client request is handed back unwaited.
	 */
	async resolve(toolCall: ParsedToolCall, opts: ToolResolveOptions): Promise<ToolResolution> {
		let resultContent = "";
		let exitCode = 0;
		let mcpAppBinding: McpAppBinding | undefined;
		let mcpCallRecords: McpCallRecord[] | undefined;
		let deferredPlaceholder = false;
		let toolMetadata: Record<string, unknown> | undefined;
		try {
			const MAX_RELAY_RETRIES = 1;
			let retryAttempt = 0;
			let dispatchResult = await opts.start();
			for (;;) {
				if ("outboxEntryId" in dispatchResult) {
					const relayRequest = dispatchResult;
					// A retry re-dispatches; keep the latest attempt's record so one
					// shell command counts its MCP calls once (#682).
					mcpCallRecords = (relayRequest as { mcpCalls?: McpCallRecord[] }).mcpCalls;
					const waitResult: RelayWaitResult = await opts.duringRelayWait(() =>
						traceLoopWait(
							"loop.relay_wait",
							RELAY_TOOL_WAIT_TIMEOUT_MS,
							() =>
								firstValueFrom(
									createRelayWait$(
										{
											db: this.ctx.db,
											eventBus: this.ctx.eventBus,
											siteId: this.ctx.siteId,
											logger: this.ctx.logger,
											topologyRole: resolveTopologyRole(this.ctx.optionalConfig),
										},
										{
											outboxEntryId: relayRequest.outboxEntryId,
											toolName: relayRequest.toolName,
											toolInput: toolCall.input,
											eligibleHosts: relayRequest.eligibleHosts,
											currentHostIndex: relayRequest.currentHostIndex,
											currentTurnId: this.currentTurnId,
											threadId: this.config.threadId,
										},
										opts.aborted$(),
									),
									{ defaultValue: RELAY_WAIT_CANCELLED },
								),
							relayWaitOutcome,
							{
								attributes: {
									"tool.name": toolCall.name,
									"tool.call_id": toolCall.id,
									"relay.retry": retryAttempt,
									"relay.eligible_hosts":
										relayRequest.eligibleHosts.length - relayRequest.currentHostIndex,
								},
								isAborted: () => opts.isAborted(),
							},
						),
					);
					if (
						shouldRetryRelayCall({
							waitResult,
							attempt: retryAttempt,
							maxAttempts: MAX_RELAY_RETRIES,
							aborted: opts.isAborted(),
							annotations: dispatchResult.annotations,
						})
					) {
						retryAttempt++;
						await new Promise((resolve) => setTimeout(resolve, 2000 * retryAttempt));
						this.config.onActivity?.();
						dispatchResult = await opts.redispatch();
						continue;
					}
					resultContent = waitResult.content;
					break;
				}
				if (isClientToolCallRequest(dispatchResult)) {
					return { kind: "client", request: dispatchResult };
				}
				if (isDeferredToolResult(dispatchResult)) {
					resultContent =
						dispatchResult.description ??
						`[Background: tool "${toolCall.name}" deferred \u2014 result will arrive when complete.]`;
					exitCode = 0;
					deferredPlaceholder = true;
					// Metadata stamped on the PLACEHOLDER row survives resolution:
					// resolveDeferredToolResult drops only the `background` marker
					// and preserves sibling keys (e.g. aux_thread).
					toolMetadata = dispatchResult.metadata;
					break;
				}
				resultContent = dispatchResult.content;
				exitCode = dispatchResult.exitCode;
				mcpAppBinding = dispatchResult.mcpApp;
				mcpCallRecords = dispatchResult.mcpCalls;
				toolMetadata = dispatchResult.metadata;
				break;
			}
		} catch (error) {
			resultContent = `Error: ${formatError(error)}`;
			exitCode = 1;
		}
		return {
			kind: "result",
			content: resultContent,
			exitCode,
			mcpApp: mcpAppBinding,
			mcpCalls: mcpCallRecords,
			metadata: toolMetadata,
			deferred: deferredPlaceholder,
		};
	}

	/**
	 * Prepare a stored result: offload one over the threshold to the sandbox
	 * (keeping it inline if the write fails), then append its duration. Error
	 * signatures were recorded on the content before this runs.
	 */
	async finishResult(toolCall: ParsedToolCall, result: ToolExecutionResult): Promise<void> {
		if (this.sandbox.writeFile && result.content.length > TOOL_RESULT_OFFLOAD_THRESHOLD) {
			const filePath = offloadToolResultPath(this.config.threadId, toolCall.id);
			try {
				const originalLength = result.content.length;
				await this.sandbox.writeFile(filePath, result.content);
				result.content = buildOffloadMessage(filePath, originalLength, toolCall.name);
			} catch (offloadError) {
				this.ctx.logger.warn(
					"[agent-loop] Failed to offload large tool result; retaining inline content",
					{
						error: offloadError instanceof Error ? offloadError.message : String(offloadError),
						toolName: toolCall.name,
						toolCallId: toolCall.id,
						contentLength: result.content.length,
					},
				);
			}
		}
		result.content = appendToolDuration(result.content, result.durationMs ?? 0);
	}

	/**
	 * Store one call's `tool_result` row. A deferred result whose work already
	 * finished stores that result instead (#955). Returns the row id and the
	 * content and exit code stored; the caller broadcasts and updates its frame.
	 */
	persistToolResultRow(
		toolCall: ParsedToolCall,
		result: ToolExecutionResult,
		opts: { modelId: string; callMessage: string | undefined },
	): { messageId: string; content: string; exitCode: number } {
		// Include tool-provided metadata in the insert event. A follow-up metadata
		// update can share the insert's millisecond modified_at and be dropped by a
		// peer's LWW replay before its aux/background stamp has replicated.
		const metadata: Record<string, unknown> = { ...result.metadata };
		if (opts.callMessage) metadata.call_message = opts.callMessage;
		if (result.mcpApp) metadata.mcp_app = result.mcpApp;
		if (result.mcpCalls && result.mcpCalls.length > 0) metadata.mcp_calls = result.mcpCalls;
		let { content, exitCode } = result;
		const toolResultMsgId = withTx(this.ctx.db, () => {
			if (result.deferred) {
				// The work may have finished while a slower call of this turn ran (#955).
				const early = takeEarlyBackgroundResult(
					this.ctx.db,
					this.config.threadId,
					toolCall.id,
					result.metadata,
				);
				if (early) {
					({ content, exitCode } = early);
					Object.assign(metadata, early.metadata);
				} else {
					metadata.background = true;
				}
			}
			return insertThreadMessage(
				this.ctx.db,
				{
					threadId: this.config.threadId,
					role: "tool_result",
					content,
					hostOrigin: this.ctx.siteId,
					modelId: opts.modelId,
					toolName: toolCall.id,
					exitCode,
					metadata: Object.keys(metadata).length > 0 ? metadata : undefined,
				},
				this.ctx.siteId,
			);
		});
		return { messageId: toolResultMsgId, content, exitCode };
	}

	/**
	 * Execute a tool call via platform tools or sandbox. Returns relay request for remote MCP tools or client tool call request.
	 * `signal` cancels this call's foreground sandbox command; a background run uses its own.
	 */
	async dispatch(
		toolCall: ParsedToolCall,
		opts: { parentCtx?: Context; signal?: AbortSignal } = {},
	): Promise<ToolDispatchResult> {
		const { parentCtx, signal } = opts;
		// #806: the per-platform shell names are retired. A call naming one that
		// nothing registers (a pre-#806 client still may) gets the rename, never a
		// sandbox fallback or a missing-session error.
		const registered =
			this.config.clientTools?.has(toolCall.name) || this.config.toolRegistry?.has(toolCall.name);
		const retiredShell = registered ? undefined : describeRetiredShellTool(toolCall.name);
		if (retiredShell) return { content: `Error: ${retiredShell}`, exitCode: 1 };
		// Registry-based dispatch (new path)
		if (this.config.toolRegistry) {
			const tool = this.config.toolRegistry.get(toolCall.name);
			if (!tool) {
				return {
					content: `Error: unknown tool "${toolCall.name}"`,
					exitCode: 1,
				};
			}

			// #384: opt-in background execution for sandbox (bms_bash, MCP bridge
			// commands) and client (boundless_shell, ...) tools. The placeholder
			// returns now; the dispatcher-owned runner delivers the real result.
			if (
				toolCall.input.background === true &&
				(tool.kind === "client" || tool.kind === "sandbox")
			) {
				// #576: a short dispatch span marks the hand-off so trace readers can
				// tell backgrounded calls apart; the result lands later out-of-band.
				const backgroundSpan = getTracer().startSpan(
					"tool.execute",
					{
						attributes: {
							"tool.name": toolCall.name,
							"tool.kind": tool.kind,
							"tool.call_id": toolCall.id,
							"tool.background": true,
						},
					},
					parentCtx,
				);
				try {
					const started = this.startBackgroundTool(toolCall, tool.kind);
					const failed = !isDeferredToolResult(started) && started.exitCode !== 0;
					backgroundSpan.addEvent("bound.tool.dispatch.outcome", {
						"tool.outcome": failed ? "error" : "backgrounded",
					});
					backgroundSpan.setStatus({ code: failed ? SpanStatusCode.ERROR : SpanStatusCode.OK });
					return started;
				} finally {
					backgroundSpan.end();
				}
			}

			// Client tools are deferred — no execution span here
			if (tool.kind === "client") {
				return {
					clientToolCall: true,
					toolName: toolCall.name,
					callId: toolCall.id,
					arguments: toolCall.input,
				} satisfies ClientToolCallRequest;
			}

			// Create span for all other tool kinds, parented to tool-execute span
			const toolSpan = getTracer().startSpan(
				"tool.execute",
				{
					attributes: {
						"tool.name": toolCall.name,
						"tool.kind": tool.kind,
						"tool.call_id": toolCall.id,
						"tool.background": false,
					},
				},
				parentCtx,
			);

			const toolStartedAt = performance.now();
			// #655: clients show a running card for daemon-side calls (bms_bash,
			// platform and builtin tools) before the result row lands.
			this.ctx.eventBus.emit("tool:started", {
				thread_id: this.config.threadId,
				call_id: toolCall.id,
				tool: toolCall.name,
				args: toolCall.input,
			});

			try {
				let result: {
					content: string;
					exitCode: number;
					mcpApp?: McpAppBinding;
					mcpCalls?: McpCallRecord[];
					metadata?: Record<string, unknown>;
				};

				// Normalize a tool's raw return (string | ContentBlock[]) into the
				// result shape, deriving exitCode from the Error: convention. Shared
				// by the platform and builtin arms, and by the ToolResultWithMetadata
				// unwrap below.
				const normalize = (
					raw: string | import("@bound/llm").ContentBlock[],
				): { content: string; exitCode: number } => {
					if (Array.isArray(raw)) {
						const hasError = raw.some(
							(b) => b.type === "text" && "text" in b && (b.text as string).startsWith("Error:"),
						);
						// Rewrite inline-base64 image blocks to file_ref before persist so
						// a screenshot-sized payload never hits the cap. See tool-result-images.ts.
						const lightened = persistImageBlocksAsFileRefs(
							raw,
							this.ctx.db,
							this.ctx.siteId,
							this.fileOwnerId(),
						);
						return { content: JSON.stringify(lightened), exitCode: hasError ? 1 : 0 };
					}
					return { content: raw, exitCode: raw.startsWith("Error:") ? 1 : 0 };
				};

				switch (tool.kind) {
					case "platform": {
						// Platform tools call MCP client.callTool directly via execute closure.
						// This preserves full MCP result structures and bypasses bash command parsing.
						if (!tool.execute) {
							result = {
								content: `Error: platform tool "${toolCall.name}" has no execute handler`,
								exitCode: 1,
							};
							break;
						}
						// biome-ignore lint/suspicious/noExplicitAny: tool.execute result type is either string or BuiltInToolResult
						const platformResult = await (tool.execute as any)(toolCall.input, toolCall.id);
						if (isDeferredToolResult(platformResult)) {
							return platformResult;
						}
						if (isToolResultWithMetadata(platformResult)) {
							result = { ...normalize(platformResult.content), metadata: platformResult.metadata };
							break;
						}
						// Platform tools return strings, but handle both just like builtin does
						result = normalize(platformResult);
						break;
					}

					case "sandbox": {
						if (!this.sandbox.exec) {
							result = { content: "Error: sandbox execution not available", exitCode: 1 };
							break;
						}
						const command = toolCall.input.command;
						if (typeof command !== "string") {
							result = {
								content: `Error: bash tool requires a "command" string parameter`,
								exitCode: 1,
							};
							break;
						}
						const sandboxResult = await this.execSandboxWithTimeout(
							command,
							toolCall.input.timeout,
							toolCall.input.cwd,
							signal,
							toolCall.name === "bms_bash" ? toolCall.id : undefined,
						);
						if (isRelayRequest(sandboxResult)) {
							toolSpan.addEvent("bound.tool.dispatch.outcome", { "tool.outcome": "relayed" });
							recordAgentOperationalMetric("tool_dispatch", {
								outcome: "relayed",
								kind: tool.kind,
							});
							recordAgentToolDuration(performance.now() - toolStartedAt, {
								outcome: "relayed",
								kind: tool.kind,
								location: "relay",
							});
							toolSpan.setStatus({ code: SpanStatusCode.OK });
							return sandboxResult; // finally block ends span
						}
						result = {
							content: this.commandResultContent(
								sandboxResult.stdout,
								sandboxResult.stderr,
								sandboxResult.exitCode,
							),
							exitCode: sandboxResult.exitCode,
						};
						// MCP Apps binding: the exec wrapper lifts a UI-bearing tool's
						// {server, tool, uiResourceUri} off the loop-context side-channel
						// onto the result. Carry it through so it lands on the persisted
						// tool_result row's metadata.
						{
							const lifted = sandboxResult as {
								mcpApp?: McpAppBinding;
								mcpCalls?: McpCallRecord[];
							};
							if (lifted.mcpApp) result.mcpApp = lifted.mcpApp;
							// MCP dispatches the command made (#682), for the call counts.
							if (lifted.mcpCalls) result.mcpCalls = lifted.mcpCalls;
						}
						break;
					}

					default: {
						// "builtin" has execute handler
						if (!tool.execute) {
							result = {
								content: `Error: tool "${toolCall.name}" has no execute handler`,
								exitCode: 1,
							};
							break;
						}
						const builtinResult = await tool.execute(toolCall.input, toolCall.id);
						if (isDeferredToolResult(builtinResult)) {
							return builtinResult;
						}
						if (isToolResultWithMetadata(builtinResult)) {
							result = { ...normalize(builtinResult.content), metadata: builtinResult.metadata };
							break;
						}
						result = normalize(builtinResult);
						break;
					}
				}

				// Cross-tool suggestion. When a model calls the wrong tool, the
				// Zod error enumerates valid options for the CALLED tool but
				// never reveals the params belong to a DIFFERENT tool. Models
				// that confuse two tools re-decide the same wrong routing every
				// turn — observed spins on gpt-5.5 confusing action-value
				// parameters between two similarly-shaped tools (26+/12+ turns)
				// and confusing parameter signatures between tools (60+ turns
				// across three aborts). suggestCorrectTool tries action-value matching first,
				// then falls back to parameter-signature matching. Appended on
				// the FIRST failed call so the model gets the correct tool name
				// immediately, not after the loop guard's 5-turn threshold.
				if (result.exitCode !== 0) {
					const suggestion = suggestCorrectTool(
						toolCall.name,
						toolCall.input,
						this.config.toolRegistry,
					);
					if (suggestion) {
						result = { ...result, content: `${result.content}\n${suggestion}` };
					}
				}

				// Universal tool-result cap. Per-tool caps run first inside their
				// implementations and produce more informative truncation; this is the
				// final backstop for tools that don't enforce their own (native bash
				// passthrough, uncapped MCP-bridged results, etc.).
				const rawOutputSize = result.content.length;
				const cappedContent = capToolResultContent(result.content);
				if (cappedContent !== result.content) {
					this.ctx.logger.warn("[agent-loop] Tool result exceeded universal cap", {
						toolName: toolCall.name,
						toolKind: tool.kind,
						rawSize: rawOutputSize,
					});
					result = { ...result, content: cappedContent };
				}

				// Record I/O sizes for trace analysis — sizes only, never argument or
				// result content (#576).
				toolSpan.setAttribute("tool.input_size", JSON.stringify(toolCall.input).length);
				toolSpan.setAttribute("tool.output_size", result.content.length);
				toolSpan.setAttribute("tool.output_size_raw", rawOutputSize);
				toolSpan.setAttribute("tool.result_bytes", Buffer.byteLength(result.content, "utf8"));

				// Set span status based on execution result
				const outcome = result.exitCode !== 0 ? "error" : "success";
				toolSpan.addEvent("bound.tool.dispatch.outcome", { "tool.outcome": outcome });
				recordAgentOperationalMetric("tool_dispatch", { outcome, kind: tool.kind });
				recordAgentToolDuration(performance.now() - toolStartedAt, {
					outcome,
					kind: tool.kind,
					location: "local",
				});
				if (result.exitCode !== 0) {
					toolSpan.setStatus({
						code: SpanStatusCode.ERROR,
						message: result.content.slice(0, 256),
					});
				} else {
					toolSpan.setStatus({ code: SpanStatusCode.OK });
				}

				return result;
			} catch (err) {
				toolSpan.setAttribute("tool.input_size", JSON.stringify(toolCall.input).length);
				toolSpan.addEvent("bound.tool.dispatch.outcome", { "tool.outcome": "exception" });
				recordAgentOperationalMetric("tool_dispatch", { outcome: "exception", kind: tool.kind });
				recordAgentToolDuration(performance.now() - toolStartedAt, {
					outcome: "exception",
					kind: tool.kind,
					location: "local",
				});
				toolSpan.setStatus({
					code: SpanStatusCode.ERROR,
					message: err instanceof Error ? err.message : String(err),
				});
				return {
					content: `Error: ${err instanceof Error ? err.message : String(err)}`,
					exitCode: 1,
				};
			} finally {
				toolSpan.end();
			}
		}

		// Priority 2: Client tools (schema only, execution deferred to client)
		if (this.config.clientTools?.has(toolCall.name)) {
			return {
				clientToolCall: true,
				toolName: toolCall.name,
				callId: toolCall.id,
				arguments: toolCall.input,
			} satisfies ClientToolCallRequest;
		}

		// Built-in tools (read, write, edit) — dispatched before bash fallback
		const builtIn = this.sandbox.builtInTools?.get(toolCall.name);
		if (builtIn) {
			const result = await builtIn.execute(toolCall.input);
			if (Array.isArray(result)) {
				// ContentBlock[] — serialize for persistence, check text blocks for errors
				const hasError = result.some(
					(b) => b.type === "text" && "text" in b && (b.text as string).startsWith("Error:"),
				);
				// Rewrite inline-base64 image blocks to file_ref before persist so
				// a screenshot-sized payload never hits the cap. See tool-result-images.ts.
				const lightened = persistImageBlocksAsFileRefs(
					result,
					this.ctx.db,
					this.ctx.siteId,
					this.fileOwnerId(),
				);
				return {
					content: capToolResultContent(JSON.stringify(lightened)),
					exitCode: hasError ? 1 : 0,
				};
			}
			const exitCode = result.startsWith("Error:") ? 1 : 0;
			return { content: capToolResultContent(result), exitCode };
		}

		if (!this.sandbox.exec) {
			return { content: "Error: sandbox execution not available", exitCode: 1 };
		}

		const command = toolCall.input.command;
		if (typeof command !== "string") {
			return {
				content: `Error: unknown tool "${toolCall.name}". Use the bash tool with {"command": "${toolCall.name} ..."}`,
				exitCode: 1,
			};
		}

		const result = await this.execSandboxWithTimeout(
			command,
			toolCall.input.timeout,
			toolCall.input.cwd,
			signal,
		);

		// The exec wrapper in agent-factory.ts propagates RelayToolCallRequest
		// objects from remote MCP proxy commands via loopContextStorage side-channel
		// (command results are reduced to { stdout, stderr, exitCode }).
		if (isRelayRequest(result)) {
			return result;
		}

		return {
			content: capToolResultContent(
				this.commandResultContent(result.stdout, result.stderr, result.exitCode),
			),
			exitCode: result.exitCode,
		};
	}

	/**
	 * Route one client call for an inline caller, as the loop routes it (#547,
	 * #673, #1060). `sessionThreadIds` are the threads whose sessions serve the
	 * call (an aux thread passes itself and its parent); the last one is looked up
	 * for a session host when no local connection serves it. For a thread with no
	 * parent that is the thread's own session host, as the main loop looks it up;
	 * AuxAgentLoop returns no host in that case.
	 */
	routeClientInline(
		toolCall: ParsedToolCall,
		opts: { connectionId?: string; sessionThreadIds?: string[] } = {},
	): ClientInlineRoute {
		const threadIds = opts.sessionThreadIds ?? [this.config.threadId];
		const route = routeClientToolCall(this.ctx.db, {
			threadIds,
			localSiteId: this.ctx.siteId,
			toolName: toolCall.name,
			args: toolCall.input,
		});
		if (route.kind === "error") return { kind: "error", content: route.error };
		if (route.kind === "satellite-copy") return { kind: "copy", source: route.source };
		let connectionId = opts.connectionId;
		if (route.kind === "local" && route.connectionId) connectionId = route.connectionId;
		if (connectionId && route.kind !== "remote") return { kind: "local", connectionId };
		const host =
			route.kind === "remote"
				? route.host
				: resolveClientSessionHost(
						this.ctx.db,
						threadIds[threadIds.length - 1] ?? this.config.threadId,
						this.ctx.siteId,
					);
		if (!host) return { kind: "none" };
		return route.kind === "remote"
			? { kind: "remote", host, ref: route.ref }
			: { kind: "remote", host };
	}

	/**
	 * Run one client call on a local connection and wait for its answer without
	 * stopping a loop. The call is queued under the model's call ID as
	 * `inline_owned`; the client session's WS handler stores the synced
	 * `tool_result` row, so a result comes back `sessionPersisted` and the caller
	 * only pairs it. The wait budget starts when the call is sent (admission can
	 * queue it). On timeout or `signal` the entry is expired, if still in flight,
	 * with `client_tool_call:cancel`; the caller stores the returned error.
	 */
	async awaitClientInline(
		toolCall: ParsedToolCall,
		opts: {
			connectionId: string;
			signal?: AbortSignal;
			callMessage?: string;
			/** A caller that is not a loop gives up before queueing on a signal already aborted. */
			skipQueueIfAborted?: boolean;
		},
	): Promise<ClientInlineResult> {
		const threadId = this.config.threadId;
		if (opts.skipQueueIfAborted && opts.signal?.aborted) {
			return {
				content: `Error: client tool "${toolCall.name}" was cancelled before returning a result`,
				exitCode: 1,
				durationMs: 0,
				cancellation: "confirmed",
			};
		}
		const entryId = enqueueClientToolCall(
			this.ctx.db,
			threadId,
			{ call_id: toolCall.id, tool_name: toolCall.name, arguments: toolCall.input },
			opts.connectionId,
			{ inlineOwned: true, callMessage: opts.callMessage },
		);
		const tracker = this.config.handleMessageTracker;
		const dispatchCtx = tracker
			? (tracker.openDispatch(threadId, toolCall.id, toolCall.name, entryId) as Context)
			: context.active();
		const traceContext = context.with(dispatchCtx, () => injectTraceContext());
		this.ctx.eventBus.emit("client_tool_call:created", {
			threadId,
			callId: toolCall.id,
			entryId,
			toolName: toolCall.name,
			arguments: toolCall.input,
			traceContext,
		});

		const read = () => findClientCallResult(this.ctx.db, threadId, toolCall.id, entryId);
		const waitMs = clientToolWaitMs(toolCall.input);
		let deadline: number | undefined;
		const outcome = await traceLoopWait(
			"loop.client_tool_wait",
			waitMs,
			() =>
				firstValueFrom(
					pollUntil$(
						() => {
							if (read()) return "resolved" as const;
							const status = getClientToolCallStatus(this.ctx.db, entryId);
							if (status === "processing") {
								deadline ??= performance.now() + waitMs;
								if (performance.now() >= deadline) return "timeout" as const;
							} else if (status !== "pending") {
								return "dropped" as const;
							}
							return null;
						},
						{
							pollIntervalMs: 150,
							wake$: fromEventBus(this.ctx.eventBus, "message:created").pipe(
								filter((event) => event.thread_id === threadId),
							),
							aborted$: fromAbortSignal(opts.signal),
						},
					),
					{ defaultValue: "aborted" as const },
				),
			(value) => (value === "dropped" ? "aborted" : value),
			{
				attributes: { "tool.name": toolCall.name, "tool.call_id": toolCall.id },
				detachFromPhase: true,
			},
		);
		const stored = (): ClientInlineResult | null => {
			const row = read();
			return (
				row && {
					content: row.content,
					exitCode: row.isError ? 1 : 0,
					durationMs: 0,
					sessionPersisted: true,
				}
			);
		};
		const first = stored();
		if (first) return first;
		const expiredFrom = expireClientToolCallReportingState(this.ctx.db, entryId);
		const expired = expiredFrom !== null;
		if (expired) {
			this.ctx.eventBus.emit("client_tool_call:cancel", {
				threadId,
				entryId,
				callId: toolCall.id,
				reason: outcome === "aborted" ? "aborted" : "timeout",
			});
		} else {
			// The client acknowledged between the last read and the expiry: its row
			// is the call's one result, so return it rather than a second error row.
			const late = stored();
			if (late) return late;
		}
		const explanation =
			outcome === "timeout"
				? "timed out; check whether it ran before repeating it"
				: outcome === "aborted"
					? "was cancelled before returning a result"
					: "lost its session before returning a result";
		return {
			content: `Error: client tool "${toolCall.name}" ${explanation}`,
			exitCode: 1,
			durationMs: 0,
			// A cancel is confirmed only when the entry was still pending (no client had it);
			// a timeout without an abort carries no marker.
			...(outcome === "aborted" && {
				cancellation: expiredFrom === "pending" ? ("confirmed" as const) : ("unconfirmed" as const),
			}),
		};
	}

	/**
	 * In-flight calls of a caller that is not a loop, by `thread\0scope\0callId` (R-ET129).
	 * Shared by every dispatcher in this process, so two dispatchers running one call in one
	 * scope at once run it once. Two processes on one database are not covered: one daemon
	 * owns a database, and the stored call row answers a repeat once either has written it.
	 */
	private readonly inline = inlineInFlight;

	/**
	 * Run one call for a caller that is not a loop (#1089): its own thread, tool
	 * list and signal, with the call and result stored and broadcast as a loop
	 * stores them. Call IDs are scoped to `scope`, which the caller must give: the
	 * turn key or the MCP session key, stable across a restart so a stored call is
	 * found again (R-ET129). A repeated ID in scope with the same contents (key order
	 * aside) returns the same result, also one already stored; other contents are refused.
	 * A call row in scope with no result (a restart) is answered `outcome unknown`
	 * and never run again.
	 */
	runInline(
		toolCall: ParsedToolCall,
		opts: { modelId: string; signal?: AbortSignal; scope: string },
	): Promise<InlineCallResult> {
		const scope = opts.scope;
		if (typeof scope !== "string" || scope === "") {
			return Promise.resolve({
				content: `Error: tool "${toolCall.name}" was not run: an inline call needs a scope (the turn or MCP session key)`,
				exitCode: 1,
				stored: false,
			});
		}
		const threadId = this.config.threadId;
		const key = `${threadId}\u0000${scope}\u0000${toolCall.id}`;
		const fingerprint = callFingerprint(toolCall.name, toolCall.input);
		const refused = (): Promise<InlineCallResult> =>
			Promise.resolve({
				content: `Error: call ID "${toolCall.id}" was already used for a different call`,
				exitCode: 1,
				stored: false,
			});
		const known = this.inline.get(key);
		if (known) return known.fingerprint === fingerprint ? known.result : refused();
		const callRow = this.findInlineCallRow(scope, toolCall.id);
		if (callRow) {
			if (callRow.fingerprint !== fingerprint) return refused();
			const prior = findToolResultByThreadAndCallId(this.ctx.db, threadId, toolCall.id, callRow.id);
			if (prior) {
				return Promise.resolve({
					content: prior.content,
					exitCode: prior.exit_code ?? 0,
					stored: true,
				});
			}
			// Stored before a restart and never answered: it may have run.
			return Promise.resolve(this.storeOutcomeUnknown(toolCall, opts.modelId, callRow.id));
		}
		if (opts.signal?.aborted) {
			return Promise.resolve({
				content: `Error: tool "${toolCall.name}" was cancelled before it started`,
				exitCode: 1,
				stored: false,
				cancellation: "confirmed",
			});
		}
		// Never rejects: a throw outside the run's own catch (the call row insert, or storing
		// the error result) is answered as an unstored error, and the map entry is dropped
		// either way. A retry then finds the call row if one was written (outcome unknown)
		// or runs the call, never a stale entry.
		const result: Promise<InlineCallResult> = this.runInlineOnce(toolCall, { ...opts, scope })
			.catch((error): InlineCallResult => {
				this.ctx.logger.warn("[tool-dispatch] Inline call could not be stored", {
					toolName: toolCall.name,
					toolCallId: toolCall.id,
					error: formatError(error),
				});
				return { content: `Error: ${formatError(error)}`, exitCode: 1, stored: false };
			})
			.then((settled) => {
				// Once the result is stored, the row answers a repeat.
				if (this.inline.get(key)?.result === result) this.inline.delete(key);
				return settled;
			});
		this.inline.set(key, { fingerprint, result });
		return result;
	}

	/** The newest `tool_call` row in `scope` holding `callId`, with its contents' fingerprint. */
	private findInlineCallRow(
		scope: string,
		callId: string,
	): { id: string; fingerprint: string } | null {
		for (const row of listInlineToolCallRows(this.ctx.db, this.config.threadId, scope)) {
			let blocks: unknown;
			try {
				blocks = JSON.parse(row.content);
			} catch {
				continue;
			}
			if (!Array.isArray(blocks)) continue;
			const use = blocks.find(
				(b): b is { name: string; input: unknown } =>
					typeof b === "object" && b !== null && b.type === "tool_use" && b.id === callId,
			);
			if (use) return { id: row.id, fingerprint: callFingerprint(use.name, use.input) };
		}
		return null;
	}

	private storeOutcomeUnknown(
		toolCall: ParsedToolCall,
		modelId: string,
		callMessage: string,
	): InlineCallResult {
		const stored = this.persistPair(
			toolCall,
			{
				content: `Error: tool "${toolCall.name}" outcome unknown: it did not confirm it stopped; check whether it ran before repeating it`,
				exitCode: 1,
				durationMs: 0,
			},
			{ modelId, callMessage },
		);
		return {
			content: stored.content,
			exitCode: stored.exitCode,
			stored: true,
			cancellation: "unconfirmed",
		};
	}

	private async runInlineOnce(
		toolCall: ParsedToolCall,
		opts: { modelId: string; signal?: AbortSignal; scope: string },
	): Promise<InlineCallResult> {
		const { signal, modelId } = opts;
		// The tool_call row comes first, so a client call's row names it.
		const callMessage = this.persistCallRow(toolCall, modelId, opts.scope);
		try {
			const work = this.runInlineWork(toolCall, callMessage, signal);
			const settled = await this.settleWithin(work, signal);
			if (!settled) {
				// R-ET133: the abort did not settle in time. One result; a late one is only logged.
				work.then(
					(late) =>
						this.ctx.logger.warn("[tool-dispatch] Inline call settled after outcome unknown", {
							toolName: toolCall.name,
							toolCallId: toolCall.id,
							exitCode: late.result.exitCode,
						}),
					(error) =>
						this.ctx.logger.warn("[tool-dispatch] Inline call failed after outcome unknown", {
							toolName: toolCall.name,
							toolCallId: toolCall.id,
							error: formatError(error),
						}),
				);
				return this.storeOutcomeUnknown(toolCall, modelId, callMessage);
			}
			const { result, cancellation, sessionPersisted } = settled.value;
			if (sessionPersisted) {
				return { content: result.content, exitCode: result.exitCode, stored: true };
			}
			const stored = this.persistPair(toolCall, result, { modelId, callMessage });
			return {
				content: stored.content,
				exitCode: stored.exitCode,
				stored: true,
				...(cancellation && { cancellation }),
			};
		} catch (error) {
			// A throw after the result row was written (a broadcast listener) leaves that row the one result.
			const written = findToolResultByThreadAndCallId(
				this.ctx.db,
				this.config.threadId,
				toolCall.id,
				callMessage,
			);
			if (written) {
				this.ctx.logger.warn("[tool-dispatch] Inline call threw after its result was stored", {
					toolName: toolCall.name,
					toolCallId: toolCall.id,
					error: formatError(error),
				});
				return { content: written.content, exitCode: written.exit_code ?? 0, stored: true };
			}
			// The call row exists: give it its one result rather than leave it unanswered.
			const stored = this.persistPair(
				toolCall,
				{ content: `Error: ${formatError(error)}`, exitCode: 1, durationMs: 0 },
				{ modelId, callMessage },
			);
			return { content: stored.content, exitCode: stored.exitCode, stored: true };
		}
	}

	/** `work`'s value, or null when `signal` aborted and it did not settle within the limit. */
	private settleWithin<T>(
		work: Promise<T>,
		signal: AbortSignal | undefined,
	): Promise<{ value: T } | null> {
		if (!signal) return work.then((value) => ({ value }));
		const limitMs = this.options.cancelSettleMs ?? 10_000;
		return new Promise((resolve, reject) => {
			let timer: ReturnType<typeof setTimeout> | undefined;
			const onAbort = () => {
				timer = setTimeout(() => resolve(null), limitMs);
			};
			if (signal.aborted) onAbort();
			else signal.addEventListener("abort", onAbort, { once: true });
			work
				.then(
					(value) => resolve({ value }),
					(error) => reject(error),
				)
				.finally(() => {
					if (timer) clearTimeout(timer);
					signal.removeEventListener("abort", onAbort);
				});
		});
	}

	/** Dispatch, wait and finish one inline call; stores nothing. */
	private async runInlineWork(
		toolCall: ParsedToolCall,
		callMessage: string,
		signal: AbortSignal | undefined,
	): Promise<{
		result: ToolExecutionResult;
		cancellation?: "confirmed" | "unconfirmed";
		sessionPersisted?: boolean;
	}> {
		const startedAt = performance.now();
		const resolution = await this.resolve(toolCall, {
			start: () => this.dispatch(toolCall, { signal }),
			redispatch: () => this.dispatch(toolCall, { signal }),
			aborted$: () => fromAbortSignal(signal),
			isAborted: () => signal?.aborted === true,
			duringRelayWait: (wait) => wait(),
		});
		if (resolution.kind === "client") {
			const client = await this.runClientInline(toolCall, callMessage, signal);
			if (client.sessionPersisted) return { result: client, sessionPersisted: true };
			return { result: client, cancellation: client.cancellation };
		}
		const { kind: _kind, ...rest } = resolution;
		const result: ToolExecutionResult = { ...rest, durationMs: performance.now() - startedAt };
		let cancellation: "confirmed" | "unconfirmed" | undefined;
		if (signal?.aborted && !result.deferred) {
			const kind = this.config.toolRegistry?.get(toolCall.name)?.kind;
			if (result.content === RELAY_WAIT_CANCELLED.content) {
				// The remote host may still be running the command.
				cancellation = "unconfirmed";
			} else if (kind === "sandbox" && result.exitCode === 130) {
				// exec returned its own cancelled result.
				cancellation = "confirmed";
			}
			// Platform and built-in tools never see the signal: their completion is the real result.
		}
		// Native placeholders get the duration suffix too (finishResult runs for every result).
		await this.finishResult(toolCall, result);
		return { result, ...(cancellation && { cancellation }) };
	}

	private async runClientInline(
		toolCall: ParsedToolCall,
		callMessage: string,
		signal: AbortSignal | undefined,
	): Promise<ClientInlineResult> {
		const route = this.routeClientInline(toolCall, { connectionId: this.config.connectionId });
		if (route.kind === "error") return { content: route.content, exitCode: 1, durationMs: 0 };
		if (route.kind === "local") {
			return this.awaitClientInline(toolCall, {
				connectionId: route.connectionId,
				signal,
				callMessage,
				skipQueueIfAborted: true,
			});
		}
		if (route.kind === "copy") {
			const copied = await dispatchAwaitableClientTool({
				db: this.ctx.db,
				eventBus: this.ctx.eventBus,
				siteId: this.ctx.siteId,
				threadId: this.config.threadId,
				toolName: toolCall.name,
				args: toolCall.input,
				originCallId: toolCall.id,
				connectionId: this.config.connectionId,
				timeoutMs: this.inferenceTimeoutMs,
				signal,
				topologyRole: resolveTopologyRole(this.ctx.optionalConfig),
			});
			return {
				content: capToolResultContent(copied?.content ?? "Error: copy did not complete"),
				exitCode: !copied || copied.isError ? 1 : 0,
				durationMs: 0,
				metadata: { target_host: route.source },
				// An aborted copy may have moved bytes before it stopped (R-ET133).
				...(signal?.aborted && { cancellation: "unconfirmed" as const }),
			};
		}
		if (route.kind === "none") {
			this.ctx.logger.error("Client tool call without a live session anywhere", {
				tool: toolCall.name,
				callId: toolCall.id,
				threadId: this.config.threadId,
			});
			return {
				content: `Error: no live boundless/client session for this thread on any host; cannot run client tool "${toolCall.name}"`,
				exitCode: 1,
				durationMs: 0,
			};
		}
		const relayed = await this.relayClientTool(toolCall, route.host, {
			callMessage,
			sessionWaitMs: clientToolWaitMs(toolCall.input),
			defaultTimeoutMs: this.inferenceTimeoutMs,
			aborted$: fromAbortSignal(signal),
			isAborted: () => signal?.aborted === true,
			duringWait: (wait) => wait(),
			onActivity: () => this.reportActivity(),
			cancelWaitMs: this.options.cancelSettleMs ?? 10_000,
		});
		if (route.ref !== undefined) {
			relayed.metadata = { ...relayed.metadata, target_host: route.ref };
		}
		// The session host may still be running the call (R-ET133).
		if (signal?.aborted && !relayed.sessionPersisted) relayed.cancellation ??= "unconfirmed";
		return relayed;
	}

	/** `inference_timeout_ms` from the relay config, as the loop reads it. */
	private get inferenceTimeoutMs(): number {
		const sync = this.ctx.optionalConfig?.sync;
		return resolveRelayConfig(sync?.ok ? sync.value : undefined).inference_timeout_ms;
	}

	/** Feed the caller's inactivity watchdog (#559); a throwing callback is only logged. */
	private reportActivity(): void {
		try {
			this.config.onActivity?.();
		} catch (activityError) {
			this.ctx.logger.debug("[agent-loop] onActivity callback threw", {
				error: activityError instanceof Error ? activityError.message : String(activityError),
				threadId: this.config.threadId,
			});
		}
	}

	/**
	 * Relay a client tool to the remote host holding the thread's live session
	 * and wait for its result (R-UD5/R-UD8/R-UD12). The result returns to the
	 * caller; a `client_result` arrives `sessionPersisted` because the session
	 * host's WS handler already stored its row (#673), so the caller only pairs it.
	 */
	async relayClientTool(
		toolCall: ParsedToolCall,
		sessionHost: EligibleHost,
		opts: RelayClientToolOptions,
	): Promise<ClientInlineResult> {
		const { sessionWaitMs, defaultTimeoutMs } = opts;
		// `sessionWaitMs` is how long the session host waits on the client once it
		// dispatches the call; it owns that call's expiry and its single result.
		// The call may first wait in the session host's admission queue (#315),
		// so the producer allows queue headroom plus slack, letting the session
		// host's verdict (result or expiry) arrive first.
		const clientWaitMs = sessionWaitMs ?? defaultTimeoutMs;
		const timeoutMs =
			sessionWaitMs === undefined
				? defaultTimeoutMs
				: sessionWaitMs * RELAYED_CLIENT_TOOL_QUEUE_HEADROOM_FACTOR +
					RELAYED_CLIENT_TOOL_VERDICT_SLACK_MS;
		// The key names the call's message: under the ID alone, a later call that reuses it would
		// be dropped as a repeat of the first request and wait out its whole budget (#1016).
		// The span goes by it too, and ends here: the session host cannot close it (#1021).
		const clientToolKey = ["client-tool", this.config.threadId, opts.callMessage, toolCall.id]
			.filter((part) => part !== undefined)
			.join(":");
		const tracker = this.config.handleMessageTracker;
		const dispatchCtx = tracker
			? (tracker.openDispatch(
					this.config.threadId,
					toolCall.id,
					toolCall.name,
					clientToolKey,
				) as Context)
			: context.active();
		// The one place that ends the span, so a throw anywhere after it opened ends it too (#1028).
		const end: { error?: string } = { error: "relay_failed" };
		try {
			return await this.relayClientToolInSpan(toolCall, sessionHost, opts, {
				clientToolKey,
				clientWaitMs,
				timeoutMs,
				dispatchCtx,
				end,
			});
		} finally {
			if (end.error === undefined) tracker?.closeDispatch(clientToolKey);
			else tracker?.closeDispatch(clientToolKey, "error", end.error);
		}
	}

	/** The relay itself. Sets `end.error` to how the wait ended, or removes it after a good result. */
	private async relayClientToolInSpan(
		toolCall: ParsedToolCall,
		sessionHost: EligibleHost,
		opts: RelayClientToolOptions,
		relay: {
			clientToolKey: string;
			clientWaitMs: number;
			timeoutMs: number;
			dispatchCtx: Context;
			end: { error?: string };
		},
	): Promise<ClientInlineResult> {
		const { clientToolKey, clientWaitMs, timeoutMs, dispatchCtx, end } = relay;
		const traceCarrier = context.with(dispatchCtx, () => injectTraceContext());
		const workspace = findThreadWorkspaceRefString(this.ctx.db, this.config.threadId);
		const target = clientToolTargetRef(toolCall.name, toolCall.input);

		const payload: ClientToolPayload = {
			thread_id: this.config.threadId,
			call_id: toolCall.id,
			tool_name: toolCall.name,
			args: toolCall.input,
			timeout_ms: clientWaitMs,
			...(workspace ? { workspace } : {}),
			...(target ? { target } : {}),
			...(opts.callMessage ? { call_message: opts.callMessage } : {}),
		};
		let awaitId: string;
		try {
			const routed = context.with(dispatchCtx, () =>
				routeRelayRequest(this.ctx.db, {
					targetSiteId: sessionHost.site_id,
					sourceSiteId: this.ctx.siteId,
					kind: "client_tool",
					payload: JSON.stringify(payload),
					timeoutMs,
					idempotencyKey: clientToolKey,
					traceContext: traceCarrier ? JSON.stringify(traceCarrier) : undefined,
					topologyRole: resolveTopologyRole(this.ctx.optionalConfig),
				}),
			);
			if (routed.path === "error") throw new Error(routed.reason);
			awaitId = routed.id;
		} catch (error) {
			this.ctx.logger.error("[agent-loop] Failed to write client_tool relay request", {
				tool: toolCall.name,
				callId: toolCall.id,
				host: sessionHost.host_name,
				error: error instanceof Error ? error.message : String(error),
			});
			return {
				content: `Error: failed to relay client tool "${toolCall.name}" to session host: ${formatError(error)}`,
				exitCode: 1,
				durationMs: 0,
			};
		}

		this.ctx.logger.info("[agent-loop] Relaying client tool to session host", {
			tool: toolCall.name,
			callId: toolCall.id,
			host: sessionHost.host_name,
			outboxEntryId: awaitId,
		});
		// #559: the relay request landing on the session host is progress; the
		// wait below is bounded by `timeoutMs` and by the caller's abort.
		opts.onActivity();

		const wait$ = opts.resultWait$ ?? ((id, t, a) => this.clientResultWait$(id, t, a));
		// #1089: an inline caller's abort sends the session host a relay `cancel` and keeps
		// waiting up to `cancelWaitMs` for its answer (the stored result or `cancelled`).
		const cancelWaitMs = opts.cancelWaitMs;
		let cancelSent = false;
		const waitAborted$ =
			cancelWaitMs === undefined
				? opts.aborted$
				: opts.aborted$.pipe(
						take(1),
						tap(() => {
							cancelSent = true;
							this.sendClientToolCancel(sessionHost, awaitId);
						}),
						switchMap(() => timer(cancelWaitMs)),
					);
		// Undefined while the wait has not ended by itself, so also after it threw.
		let resolved: ClientResultOutcome | null | undefined;
		try {
			resolved = await opts.duringWait(() =>
				traceLoopWait(
					"loop.client_tool_wait",
					timeoutMs,
					() =>
						firstValueFrom(wait$(awaitId, timeoutMs, waitAborted$), {
							defaultValue: null,
						}),
					(value) => (value !== null ? "resolved" : opts.isAborted() ? "aborted" : "timeout"),
					{
						attributes: {
							"tool.name": toolCall.name,
							"tool.call_id": toolCall.id,
							"client_tool.session_host": sessionHost.host_name,
						},
						isAborted: () => opts.isAborted(),
					},
				),
			);
		} finally {
			if (resolved && !resolved.isError) end.error = undefined;
			else if (resolved) end.error = "tool_error";
			else if (opts.isAborted()) end.error = "aborted";
			else if (resolved === null) end.error = "timeout";
		}

		// The client's verdict (result or expiry) is progress either way.
		opts.onActivity();
		if (resolved) {
			return {
				content: capToolResultContent(resolved.content),
				exitCode: resolved.isError ? 1 : 0,
				durationMs: 0,
				...(resolved.sessionPersisted ? { sessionPersisted: true } : {}),
				...(resolved.cancellation ? { cancellation: resolved.cancellation } : {}),
			};
		}
		if (cancelSent) {
			// No answer to the cancel: one `outcome unknown` result, without the pending key,
			// so reconcile never rewrites it. Limit: a session host's own late row for the call
			// can still sync here beside this one, in two cases: (1) an older session host
			// (or an unreachable one) that ignores the cancel and stores the result when the
			// client answers; (2) two current hosts where the session host stores the result
			// just under `cancelWaitMs` (10 s) after the cancel and its answer arrives here
			// after the wait ended. No rule removes it safely: the synced row is the session
			// host's, and its content is the call's real effect.
			return {
				content: `Error: tool "${toolCall.name}" outcome unknown: it did not confirm it stopped; check whether it ran before repeating it`,
				exitCode: 1,
				durationMs: 0,
				cancellation: "unconfirmed",
			};
		}
		// No verdict before the wait ended (timeout or abort). The call may still
		// run on the session host, so its outcome is unknown, not a retriable
		// failure. The row records the relay request id so a verdict that lands
		// later settles this row in place (#788).
		return {
			content: capToolResultContent(relayClientPendingContent(toolCall.name)),
			exitCode: 1,
			durationMs: 0,
			metadata: { [RELAY_CLIENT_PENDING_KEY]: { await_id: awaitId } },
		};
	}

	/**
	 * Wait for a `client_result` (or `error`) relay response correlated to
	 * `outboxEntryId`: initial read + `relay:inbox` wakeups, with a hard timeout.
	 * Resolves to the executed tool output, or null on timeout / abort. A
	 * deterministically unparseable payload is settled (consumed, not left
	 * claimed) and resolves to `Error: malformed client_result payload`; poison is
	 * not retriable, as in awaitPlatformRequestResponse (relay-await-helpers).
	 */
	clientResultWait$(
		outboxEntryId: string,
		timeoutMs: number,
		aborted$: Observable<unknown>,
	): Observable<ClientResultOutcome | null> {
		const db = this.ctx.db;
		const eventBus = this.ctx.eventBus;
		// readDurableResponseEntry claims the row under a fresh token and defers its
		// ack to settle(); settle() runs only AFTER taking delivery (parse) below:
		// claim → deliver → ack, as awaitPlatformRequestResponse does.
		const read = (): ClientResultOutcome | null => {
			const entry = readDurableResponseEntry(db, outboxEntryId, this.ctx.siteId);
			if (!entry) return null;
			if (entry.kind === "client_result") {
				// The session host only relays a client_result after its WS handler
				// persisted the call's tool_result row (#673).
				const parsed = parseJsonSafe(clientResultPayloadSchema, entry.payload, entry.kind);
				entry.settle();
				if (!parsed.ok)
					return {
						content: "Error: malformed client_result payload",
						isError: true,
						sessionPersisted: true,
					};
				return {
					content: parsed.value.content,
					isError: parsed.value.is_error,
					sessionPersisted: true,
				};
			}
			if (entry.kind === "error") {
				const parsed = parseJsonSafe(errorPayloadSchema, entry.payload, entry.kind);
				entry.settle();
				const message = parsed.ok ? parsed.value.error : entry.payload;
				if (parsed.ok && parsed.value.cancelled) {
					return {
						content: `Error: ${message}`,
						isError: true,
						cancellation: parsed.value.definitely_not_executed ? "confirmed" : "unconfirmed",
					};
				}
				return { content: `Error: ${message}`, isError: true };
			}
			entry.settle();
			return { content: `Error: unexpected relay response kind "${entry.kind}"`, isError: true };
		};
		return pollUntil$(read, {
			pollIntervalMs: CLIENT_RESULT_POLL_MS,
			timeoutMs,
			wake$: fromEventBus(eventBus, "relay:inbox").pipe(
				filter((event) => event.ref_id === outboxEntryId),
			),
			aborted$,
		}).pipe(
			catchError((err) => {
				if (err instanceof TimeoutError) return of(null);
				return throwError(() => err);
			}),
			defaultIfEmpty(null),
		);
	}

	/** A relay `cancel` for a client_tool request; an older session host acks and ignores it. */
	private sendClientToolCancel(sessionHost: EligibleHost, awaitId: string): void {
		try {
			routeRelayRequest(this.ctx.db, {
				targetSiteId: sessionHost.site_id,
				sourceSiteId: this.ctx.siteId,
				kind: "cancel",
				payload: JSON.stringify({}),
				timeoutMs: 60_000,
				refId: awaitId,
				topologyRole: resolveTopologyRole(this.ctx.optionalConfig),
			});
		} catch (error) {
			this.ctx.logger.warn("[tool-dispatch] Failed to send client tool cancel", {
				refId: awaitId,
				error: formatError(error),
			});
		}
	}

	/** One `tool_call` row for a single call in `scope`, broadcast; returns its id. */
	private persistCallRow(toolCall: ParsedToolCall, modelId: string, scope: string): string {
		const id = insertThreadMessage(
			this.ctx.db,
			{
				threadId: this.config.threadId,
				role: "tool_call",
				content: JSON.stringify([
					{ type: "tool_use", id: toolCall.id, name: toolCall.name, input: toolCall.input },
				]),
				hostOrigin: this.ctx.siteId,
				modelId,
				metadata: { inline_scope: scope },
			},
			this.ctx.siteId,
		);
		this.broadcast(id);
		return id;
	}

	/**
	 * Store a single call's result row after its `tool_call` row, broadcast it, and
	 * push the background count when a placeholder became in flight.
	 */
	persistPair(
		toolCall: ParsedToolCall,
		result: ToolExecutionResult,
		opts: { modelId: string; callMessage: string },
	): { messageId: string; content: string; exitCode: number } {
		const stored = this.persistToolResultRow(toolCall, result, opts);
		this.broadcast(stored.messageId);
		if (result.deferred) {
			this.ctx.eventBus.emit("background:count", {
				thread_id: this.config.threadId,
				count: countBackgroundToolCallsByThread(this.ctx.db, this.config.threadId),
			});
		}
		return stored;
	}

	private broadcast(messageId: string): void {
		const message = findMessageById(this.ctx.db, messageId);
		if (message) {
			this.ctx.eventBus.emit("message:broadcast", {
				message: message as EventMap["message:broadcast"]["message"],
				thread_id: this.config.threadId,
			});
		}
	}
}

/** What {@link ToolCallDispatcher.runInline} returns; `stored` means a result row exists. */
export interface InlineCallResult {
	content: string;
	exitCode: number;
	stored: boolean;
	cancellation?: "confirmed" | "unconfirmed";
}

/** In-flight inline calls, shared by every dispatcher in this process (R-ET129). */
const inlineInFlight = new Map<
	string,
	{ fingerprint: string; result: Promise<InlineCallResult> }
>();

/** A call's name and input as text with object keys sorted, so key order does not matter. */
function callFingerprint(name: string, input: unknown): string {
	const sorted = (value: unknown): unknown => {
		if (Array.isArray(value)) return value.map(sorted);
		if (value && typeof value === "object") {
			return Object.fromEntries(
				Object.keys(value as Record<string, unknown>)
					.sort()
					.map((k) => [k, sorted((value as Record<string, unknown>)[k])]),
			);
		}
		return value;
	};
	return JSON.stringify([name, sorted(input)]);
}
