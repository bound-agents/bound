/**
 * Per-ACP-session state and the prompt-turn lifecycle.
 *
 * One {@link AcpSession} maps 1:1 to a bound thread (the ACP `sessionId` IS the
 * bound `threadId`). The owning server (see `server.ts`) holds the single shared
 * `BoundClient` and routes WebSocket events to the right session by `thread_id`,
 * calling the `handle*` methods here.
 *
 * Responsibilities:
 * - Translate bound stream chunks into ACP `session/update` notifications.
 * - Gate client-side tool calls behind `session/request_permission` and execute
 *   the approved ones via the existing boundless tool handlers.
 * - Resolve a `session/prompt` request with a `StopReason` when the turn that took
 *   its message ends (`turn:ended`, #986), or the daemon has taken its cancel. A daemon
 *   without turn frames is read by its status: the turn ends when the thread is idle.
 */
import { randomUUID } from "node:crypto";
import {
	type PermissionOptionId,
	type PromptResponse,
	RequestError,
	type RequestPermissionRequest,
	type RequestPermissionResponse,
	type SessionNotification,
	type SessionUpdate,
	type ToolCallStatus,
} from "@agentclientprotocol/sdk";
import {
	type BoundClient,
	describeCancelResult,
	type ToolCallRequest,
	type ToolCallResult,
} from "@bound/client";
import type { ContentBlock } from "@bound/llm";
import {
	legacyShellKind,
	type Message,
	type NumberedMessage,
	type TurnEnd,
	type WsStreamChunk,
} from "@bound/shared";
import type { ToolOutputEvent } from "@bound/shared/shell-output";
import type { AppLogger } from "../logging";
import {
	describeApprovalRequester,
	escapeApprovalText,
	formatApprovalArguments,
} from "../mcp/approval";
import { HISTORY_WINDOW_MESSAGES } from "../session/attach";
import { parseContentBlocks } from "../session/tool-call-pairing";
import { withLessTelemetry } from "../telemetry";
import { BASH_OUTPUT_PATTERN } from "../tools/bash";
import { BOUNDLESS_PROVENANCE_PREFIX } from "../tools/provenance";
import { DISABLED_SANDBOX, type ResolvedSandboxConfig } from "../tools/sandbox-policy";
import { isDaemonShellToolName, isShellToolName, type ResolvedShell } from "../tools/shell";
import type { McpCallApprovalRequest, ToolCallContext, ToolHandler } from "../tools/types";
import { toolResultText } from "../tui/util/tool-result-inspect";
import {
	formatDaemonNotice,
	MCP_APPROVAL_OPTIONS,
	PERMISSION_OPTIONS,
	streamChunkToSessionUpdate,
	toolCallContent,
	toolCallLocations,
	toolCallMeta,
	toolCallTitle,
	toolNameToKind,
	toolResultToAcpContent,
} from "./mapping";
import { DEFAULT_MODE_ID, modePermissionDecision, modeSandbox, type SessionModeId } from "./modes";
import {
	printedJsonArray,
	resolveShellOutput,
	resultWrittenAt,
	rowMetadata,
	shellResultUpdate,
} from "./shell-output";

/** The most messages the daemon returns in one read; the fallback for finding an old row. */
const RECOVERY_WINDOW_MESSAGES = 10_000;

/** Preview text held per card while the editor is still taking the previous preview. */
const MAX_HELD_PREVIEW = 64 * 1024;

/** The newest preview text within the bound, not starting inside a surrogate pair. */
function previewTail(text: string): string {
	if (text.length <= MAX_HELD_PREVIEW) return text;
	const tail = text.slice(-MAX_HELD_PREVIEW);
	const first = tail.charCodeAt(0);
	return first >= 0xdc00 && first <= 0xdfff ? tail.slice(1) : tail;
}

/** Whether a remembered permission decision allows or rejects a tool. */
type PermissionDecision = "allow" | "reject";

/** State for a single in-flight prompt turn. */
interface TurnState {
	/** Resolves the pending `prompt()` call. Invoked exactly once. */
	resolve: (response: PromptResponse) => void;
	/** Rejects the pending `prompt()` call with a JSON-RPC error. Invoked exactly once. */
	reject: (err: unknown) => void;
	/** Set when the client sent `session/cancel` during this turn. */
	cancelled: boolean;
	/** True while this session's own cancel request is open; its answer settles the prompt. */
	cancelling: boolean;
	/** True once we've observed the daemon enter the active ("thinking") state. */
	seenActive: boolean;
	/** Whether the turn has already been resolved (idempotency guard). */
	resolved: boolean;
	/**
	 * Most recent alert (`role: "alert"`) message text seen this turn, or null.
	 * The daemon surfaces inference timeouts and non-retryable LLM errors via
	 * `emitAlert` (a broadcast `alert` message), NOT the response stream. When
	 * the turn goes idle having produced no assistant text, a recorded alert is
	 * treated as turn-fatal and rejects the prompt.
	 */
	alert: string | null;
	/**
	 * The client messages that `turn:started` reported for this prompt's turn (#1002). Output
	 * frames that name their run are this prompt's only when they share one of these.
	 */
	messages: NumberedMessage[];
	/**
	 * True once text that names no run has been sent: from a daemon older than #1002, or
	 * output it could not attribute. Only such text lets a failed turn end as `end_turn`.
	 */
	sawAgentText: boolean;
	/**
	 * Daemon-side (native) tool calls surfaced this turn, holding the
	 * session-unique ACP toolCallId (see {@link AcpSession.acpToolCallId}) so the
	 * turn-end completion cleanup addresses the same id the lifecycle used.
	 */
	openDaemonToolCalls: Set<string>;
	/**
	 * Maps a model-supplied tool-call id to the session-unique ACP toolCallId
	 * minted for it this turn. Reset per turn (fresh map) so a per-request id the
	 * Responses API reuses across turns (call_1, call_2, …) gets a distinct ACP
	 * id each turn, while pending/in_progress/completed for one call share an id.
	 */
	acpToolCallIds: Map<string, string>;
	/**
	 * ACP message id for the in-progress agent_message_chunk run, or null when
	 * no run is open. Generated lazily on the first text chunk of a run and
	 * stable across every chunk of that message; cleared when a thought run or a
	 * tool call breaks the run so the next text starts a fresh message. Required
	 * on streamed chunks in ACP v2; optional (but forward-compatible) in v1.
	 */
	agentMessageId: string | null;
	/** Same as {@link agentMessageId} for the agent_thought_chunk run. */
	thoughtMessageId: string | null;
}

/**
 * A daemon-run shell call (`bms_bash`, #655) as the editor sees it. It outlives
 * the turn state and has no AbortController: only the daemon can stop it.
 */
interface ShellCard {
	acpId: string;
	status: "pending" | "in_progress" | "ended";
	/** True once preview output is in the editor's terminal. */
	streamed: boolean;
	/** True while the editor has yet to take a preview. */
	previewing: boolean;
	/** Output that arrived meanwhile, at most {@link MAX_HELD_PREVIEW}. */
	heldPreview: string;
	/** Daemon timestamp of the newest row seen before the call. */
	since: string;
}

/** The client-side ACP calls a session makes: `session/update` and `session/request_permission`. */
export interface AcpClientConn {
	sessionUpdate(params: SessionNotification): Promise<void>;
	requestPermission(
		params: RequestPermissionRequest,
		options?: { cancellationSignal?: AbortSignal; stopWaitingOnCancel?: boolean },
	): Promise<RequestPermissionResponse>;
}

export interface AcpSessionDeps {
	/** ACP sessionId, equal to the bound threadId. */
	sessionId: string;
	/** Absolute working directory negotiated at session/new. */
	cwd: string;
	hostname: string;
	shell: ResolvedShell;
	/** Connection used to push session/update and request permissions. */
	conn: AcpClientConn;
	/** Shared bound client (only the methods this session needs). */
	client: Pick<BoundClient, "sendMessage" | "cancelThread" | "getFile" | "listMessages"> &
		Partial<Pick<BoundClient, "reportsTurns">>;
	/** Tool handlers built for this session's cwd (from buildToolSet). */
	toolHandlers: Map<string, ToolHandler>;
	/** Names of tools that execute on the boundless host (client tools). */
	clientToolNames: Set<string>;
	/** Model alias to send with prompts, or null for the cluster default. */
	modelId: string | null;
	logger: AppLogger;
	/**
	 * The configured filesystem sandbox policy for this session. Each tool call
	 * resolves the EFFECTIVE policy from it and the session's current mode
	 * ({@link modeSandbox}: `bypassPermissions` disables it), so a mode switch
	 * reaches the shell and the confined file tools on the next call. Absent →
	 * handlers keep the policy they were built with.
	 */
	sandbox?: ResolvedSandboxConfig;
	/**
	 * Live view of the tool names listed in an MCP server's `confirm` (#839).
	 * Those calls skip the session-level permission flow (mode auto-approval and
	 * remembered "always" decisions never apply) and ask once per call instead.
	 */
	approvalRequired?: ReadonlySet<string>;
	/** How long to wait for a saved output from the daemon. */
	offloadReadTimeoutMs?: number;
}

function shellDisplayName(toolName: string, shell?: ResolvedShell): string {
	const kind = legacyShellKind(toolName) ?? shell?.kind ?? "posix";
	if (kind === "powershell") return "PowerShell";
	if (kind === "cmd") return "Command";
	return "Bash";
}

function shellTerminalOutput(
	toolName: string,
	toolCallId: string,
	text: string,
	shell?: ResolvedShell,
): ReturnType<typeof shellResultUpdate> {
	const parsed = text.match(BASH_OUTPUT_PATTERN);
	// A very large saved output is cut in the middle, which can drop the stderr marker.
	const code = parsed?.[1] ?? text.match(/^Exit code: (\d+)\nstdout:\n/)?.[1];
	const exitCode = code !== undefined ? Number(code) : null;
	const stdout = parsed?.[2] ?? text;
	const stderr = parsed?.[3] ?? "";
	let output = [stdout, stderr].filter((part) => part.length > 0).join("\n");
	if (output.length === 0) {
		output =
			exitCode && exitCode !== 0
				? `(${shellDisplayName(toolName, shell)} exited with code ${exitCode})\n`
				: `(${shellDisplayName(toolName, shell)} completed with no output)\n`;
	}

	return shellResultUpdate(toolCallId, output, text, exitCode);
}

const sameMessage = (a: NumberedMessage, b: NumberedMessage): boolean =>
	a.client_id === b.client_id && a.client_seq === b.client_seq;

/** A client tool result's text, without the provenance block. */
function resultText(content: ToolCallResult["content"]): string {
	if (typeof content === "string") return content;
	return content
		.filter((block) => block.type === "text")
		.map((block) => block.text)
		.filter((text) => !text.startsWith(`${BOUNDLESS_PROVENANCE_PREFIX} `))
		.join("\n");
}

export class AcpSession {
	private readonly deps: AcpSessionDeps;
	private turn: TurnState | null = null;
	/**
	 * Session-monotonic counter feeding {@link acpToolCallId}. Never reset, so a
	 * raw id reused across turns (Responses-API call_1) maps to a distinct ACP id
	 * each turn. Suffix only — the raw id stays the human-readable prefix.
	 */
	private toolCallIdSeq = 0;
	private modelId: string | null;
	private mode: SessionModeId = DEFAULT_MODE_ID;
	private readonly permissionMemory = new Map<string, PermissionDecision>();
	/** Accumulated argument JSON for in-flight daemon-side tool_use streams. */
	private readonly daemonToolArgs = new Map<string, string>();
	/** AbortControllers for in-flight client tool executions (for cancel). */
	private readonly inFlightTools = new Set<AbortController>();
	/**
	 * Client tool calls dispatched during the current turn whose
	 * results have not yet been handed back to the daemon. Non-empty means the
	 * daemon has exited its loop to await a boundless-host tool result and is
	 * reporting the thread idle in the meantime — so a `thread:status` idle must
	 * NOT be treated as turn completion (see `handleThreadStatus`). Held by object,
	 * because a later turn can reuse a call id. The value is the prompt the call
	 * arrived in: it holds only that one (#986).
	 */
	private readonly pendingClientToolCalls = new Map<ToolCallRequest, TurnState | null>();
	/**
	 * What to do with text and alerts of a cancelled turn whose prompt was answered
	 * before it reported idle (#981). They are hidden after a cancel, and shown after
	 * one that failed until the next prompt is sent (#986). With a daemon that reports turns,
	 * `turn:started` of the open prompt ends this, because a status can be another run's. With no
	 * open prompt, or an older daemon, the next status does. Idle always does.
	 */
	private lateOutput: "none" | "hidden" | "shown" = "none";
	/** Daemon shell cards awaiting their result, keyed by raw call id. */
	private readonly shellCards = new Map<string, ShellCard>();
	/**
	 * Cards of background calls, keyed by placeholder row id so a reused call id
	 * gets its own card. They outlive the turn.
	 */
	private readonly backgroundCards = new Map<string, { callId: string; card: ShellCard }>();
	/** Daemon shell calls whose arguments are still streaming. */
	private readonly streamingShellCalls = new Set<string>();
	/** Final card updates still reading offloaded output. */
	private readonly settling = new Set<Promise<void>>();
	private lastMessageAt = "";
	/** The last recovery could not read the history; the next status change retries. */
	private recoveryFailed = false;
	/** Only the newest recovery may clear `recoveryFailed`: reads can overlap. */
	private recoveryAttempt = 0;

	constructor(deps: AcpSessionDeps) {
		this.deps = deps;
		this.modelId = deps.modelId;
	}

	get sessionId(): string {
		return this.deps.sessionId;
	}

	/**
	 * Runs one prompt turn: sends the user text to bound and returns a promise
	 * that resolves with the StopReason once its turn is over, or once the daemon has
	 * taken a cancel. A prompt still open when the next is accepted is cancelled.
	 */
	runPrompt(content: string | ContentBlock[]): Promise<PromptResponse> {
		return new Promise<PromptResponse>((resolve, reject) => {
			let turn: TurnState | null = null;
			const accepted = this.deps.client.sendMessage(this.deps.sessionId, content, {
				modelId: this.modelId ?? undefined,
				// A cancel, maybe from another client, dropped this prompt: no turn will report
				// on it (#993).
				onCancelled: () => {
					if (turn && this.turn === turn && !turn.cancelling) this.settleCancelled();
				},
				onTurnStarted: (messages) => {
					if (!turn || this.turn !== turn) return;
					turn.seenActive = true;
					for (const m of messages ?? [])
						if (!turn.messages.some((t) => sameMessage(t, m))) turn.messages.push(m);
					this.lateOutput = "none";
				},
				onTurnEnded: (end) => {
					// An open cancel request settles the prompt itself.
					if (turn && this.turn === turn && !turn.cancelling) this.settleEnded(turn, end);
				},
			});
			if (!accepted) {
				throw RequestError.internalError(
					undefined,
					"Not connected. Try again when the connection returns.",
				);
			}
			if (this.turn?.cancelled) this.settleCancelled();
			else this.resolveTurn("cancelled");
			if (this.lateOutput === "shown") this.lateOutput = "hidden";
			turn = {
				resolve,
				reject,
				cancelled: false,
				cancelling: false,
				seenActive: false,
				resolved: false,
				alert: null,
				messages: [],
				sawAgentText: false,
				openDaemonToolCalls: new Set(),
				acpToolCallIds: new Map(),
				agentMessageId: null,
				thoughtMessageId: null,
			};
			this.turn = turn;
		});
	}

	setModelId(modelId: string | null): void {
		this.modelId = modelId;
	}

	setMode(mode: SessionModeId): void {
		this.mode = mode;
	}

	/**
	 * The per-call tool context for the session's CURRENT mode. Read at
	 * execution time, never captured, so switching into or out of
	 * `bypassPermissions` changes the sandbox the very next tool call sees.
	 */
	toolCallContext(acpToolCallId?: string, turn: TurnState | null = this.turn): ToolCallContext {
		const approval = acpToolCallId
			? {
					approveMcpCall: (request: McpCallApprovalRequest, signal: AbortSignal) =>
						this.approveMcpCall(acpToolCallId, turn, request, signal),
				}
			: {};
		if (this.deps.sandbox) {
			return { sandbox: modeSandbox(this.mode, this.deps.sandbox), ...approval };
		}
		return this.mode === "bypassPermissions"
			? { sandbox: DISABLED_SANDBOX, ...approval }
			: approval;
	}

	/**
	 * Ask the editor to approve one MCP call listed in `confirm` (#839), through
	 * ACP's own `session/request_permission`. Only allow-once and reject-once are
	 * offered: an approval covers this call and these arguments, so no mode or
	 * remembered decision applies. Anything but an explicit allow-once refuses.
	 * When `signal` aborts (timeout, cancellation) the request is withdrawn with
	 * `$/cancel_request` and the call is refused without waiting for the editor.
	 */
	private async approveMcpCall(
		acpToolCallId: string,
		turn: TurnState | null,
		request: McpCallApprovalRequest,
		signal?: AbortSignal,
	): Promise<boolean> {
		const server = escapeApprovalText(request.serverName);
		const tool = escapeApprovalText(request.toolName);
		const requester = describeApprovalRequester({
			threadId: request.requester?.threadId ?? this.deps.sessionId,
			...(request.requester?.agentName && { agentName: request.requester.agentName }),
		});
		try {
			const response = await this.deps.conn.requestPermission(
				{
					sessionId: this.deps.sessionId,
					toolCall: {
						toolCallId: acpToolCallId,
						title: `Approve MCP tool ${server}/${tool}`,
						kind: "other",
						status: "pending",
						rawInput: request.arguments,
						content: [
							{
								type: "content",
								content: {
									type: "text",
									text: `${server}/${tool}\nRequested by ${requester}\n${formatApprovalArguments(request.arguments)}`,
								},
							},
						],
					},
					options: MCP_APPROVAL_OPTIONS,
				},
				signal ? { cancellationSignal: signal, stopWaitingOnCancel: true } : undefined,
			);
			if (signal?.aborted) return false;
			if (response.outcome.outcome === "cancelled") {
				if (turn) turn.cancelled = true;
				return false;
			}
			return response.outcome.optionId === "allow_once";
		} catch (error) {
			this.deps.logger.error("acp_mcp_approval_failed", {
				sessionId: this.deps.sessionId,
				tool: `${request.serverName}/${request.toolName}`,
				error: error instanceof Error ? error.message : String(error),
			});
			return false;
		}
	}

	/**
	 * Asks the daemon to abort the current turn and resolves its prompt once the daemon
	 * has answered. The idle status can come much later: a scheduled run keeps the
	 * thread busy (#981). A cancel that stopped no run says so first (#993), unless the
	 * session is closing or another prompt has started.
	 */
	async cancel(closing = false): Promise<void> {
		const turn = this.turn;
		if (turn) {
			turn.cancelled = true;
			turn.cancelling = true;
		}
		for (const controller of this.inFlightTools) {
			controller.abort();
		}
		let notice: string | null;
		try {
			notice = describeCancelResult(await this.deps.client.cancelThread(this.deps.sessionId));
		} catch (error) {
			this.deps.logger.error("acp_cancel_failed", {
				sessionId: this.deps.sessionId,
				error: error instanceof Error ? error.message : String(error),
			});
			await this.reportFailedCancel(turn);
			return;
		}
		if (notice && !closing && this.turn === turn) {
			await this.send({
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text: `\n\n${formatDaemonNotice(notice)}` },
			});
		}
		if (turn && this.turn === turn) this.settleCancelled();
		else if (this.lateOutput === "shown") this.lateOutput = "hidden";
	}

	/** The turn may still be running, so say what happens to the rest of its output (#986). */
	private async reportFailedCancel(turn: TurnState | null): Promise<void> {
		const current = turn !== null && this.turn === turn;
		if (current || this.lateOutput !== "none") {
			const fate =
				current || this.lateOutput === "shown"
					? "Its output is shown until another prompt is sent."
					: "The rest of its output is hidden.";
			await this.send({
				sessionUpdate: "agent_message_chunk",
				content: {
					type: "text",
					text: `\n\n${formatDaemonNotice(`The cancel request failed, so the turn may still be running. ${fate}`)}`,
				},
			});
		}
		if (turn && this.turn === turn) this.settleCancelled("shown");
	}

	/**
	 * `tool:cancel`: the daemon withdrew a client call. When the whole thread was
	 * cancelled, from here or another client, its prompt is over. The daemon may have
	 * reported idle already, while the call was open, and does not repeat it (#986).
	 */
	handleToolCancel(callId: string, reason: string | undefined, entryId?: string): void {
		if (reason !== "thread_canceled" || !this.turn) return;
		for (const [call, turn] of this.pendingClientToolCalls) {
			if (call.call_id !== callId || call.entry_id !== entryId || turn !== this.turn) continue;
			this.settleCancelled();
			return;
		}
	}

	/** Answer the cancelled prompt now, and keep the rest of its turn out of the next one. */
	private settleCancelled(lateOutput: "hidden" | "shown" = "hidden"): void {
		this.lateOutput = lateOutput;
		this.pendingClientToolCalls.clear();
		this.daemonToolArgs.clear();
		this.endShellCards();
		this.resolveTurn("cancelled");
	}

	/** Cancels work and resolves any active prompt before the session is discarded. */
	async close(): Promise<void> {
		await this.cancel(true);
		this.endShellCards(true);
		this.resolveTurn("cancelled");
	}

	/** `tool:started`: the daemon began executing a tool. */
	handleToolStarted(event: {
		thread_id: string;
		call_id: string;
		tool: string;
		args: Record<string, unknown>;
	}): void {
		if (event.thread_id !== this.deps.sessionId) return;
		if (!isDaemonShellToolName(event.tool)) {
			this.forgetEndedShellCard(event.call_id);
			return;
		}
		this.openShellCard(event.call_id, event.tool, event.args, "in_progress");
	}

	/**
	 * Live preview of a daemon shell call (#633): lossy, replaced by the result.
	 * The SDK queues every update behind a blocked write, so a card has one
	 * preview in flight and keeps only the newest output that arrives meanwhile.
	 */
	handleToolOutput(event: ToolOutputEvent): void {
		if (event.thread_id !== this.deps.sessionId) return;
		const card = this.shellCards.get(event.call_id);
		if (!card || card.status === "ended" || !event.chunk) return;
		card.heldPreview = previewTail(card.heldPreview + event.chunk);
		if (!card.previewing) void this.sendPreviews(card);
	}

	private async sendPreviews(card: ShellCard): Promise<void> {
		card.previewing = true;
		card.streamed = true;
		while (card.heldPreview && card.status !== "ended") {
			const data = card.heldPreview;
			card.heldPreview = "";
			await this.send({
				sessionUpdate: "tool_call_update",
				toolCallId: card.acpId,
				_meta: { terminal_output: { terminal_id: card.acpId, data } },
			});
		}
		card.previewing = false;
	}

	/** No preview may follow the card's last update. */
	private endPreviews(card: ShellCard): void {
		card.status = "ended";
		card.heldPreview = "";
	}

	/** Remember the daemon's newest timestamp; recovery only accepts later rows. */
	noteMessage(createdAt: string | undefined): void {
		if (createdAt && createdAt > this.lastMessageAt) this.lastMessageAt = createdAt;
	}

	/** A background call started or finished; its result has no broadcast. */
	async handleBackgroundCount(): Promise<void> {
		if (this.backgroundCards.size > 0) await this.recoverShellCards();
	}

	/** Apply results this connection was not sent: after a reconnect, or in the background. */
	async recoverShellCards(): Promise<void> {
		if (this.shellCards.size === 0 && this.backgroundCards.size === 0) return;
		// Taken before the read: a card opened during it has a row the read may lack.
		const background = [...this.backgroundCards];
		const attempt = ++this.recoveryAttempt;
		try {
			const recent = await this.listNewest(HISTORY_WINDOW_MESSAGES);
			this.recoverForegroundCards(recent);
			const missing = this.recoverBackgroundCards(background, recent);
			if (missing.length > 0) {
				const all = await this.listNewest(RECOVERY_WINDOW_MESSAGES);
				for (const [rowId, { card }] of this.recoverBackgroundCards(missing, all)) {
					if (this.backgroundCards.delete(rowId)) this.failLostCard(card);
				}
			}
			// An older read that succeeds says nothing about a newer one that failed.
			if (attempt === this.recoveryAttempt) this.recoveryFailed = false;
		} catch (error) {
			this.recoveryFailed = true;
			this.deps.logger.error("acp_shell_card_recovery_failed", {
				sessionId: this.deps.sessionId,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	private listNewest(limit: number): Promise<Message[]> {
		return this.deps.client.listMessages(this.deps.sessionId, { limit });
	}

	private recoverForegroundCards(messages: Message[]): void {
		const newestFirst = [...messages].reverse();
		for (const [callId, card] of [...this.shellCards]) {
			const row = newestFirst.find(
				(message) =>
					message.role === "tool_result" &&
					message.tool_name === callId &&
					(!card.since || message.created_at > card.since),
			);
			if (row) this.handleToolResultMessage(callId, row.content, row.exit_code, row);
		}
	}

	/** Finish the delivered cards; returns those whose row is not in `messages`. */
	private recoverBackgroundCards(
		cards: Array<[string, { callId: string; card: ShellCard }]>,
		messages: Message[],
	): typeof cards {
		const rows = new Map(messages.map((message) => [message.id, message]));
		return cards.filter(([rowId, { callId, card }]) => {
			const row = rows.get(rowId);
			if (!row) return true;
			if (rowMetadata(row).background_delivered && this.backgroundCards.delete(rowId)) {
				this.finishShellCard(callId, card, row.content, row.exit_code, row);
			}
			return false;
		});
	}

	/** The placeholder row was removed or is out of reach, so no result can be shown. */
	private failLostCard(card: ShellCard): void {
		if (card.status === "ended") return;
		this.endPreviews(card);
		const text =
			"The result of this background command could not be found: its message was removed, or it is older than the newest 10,000 messages.";
		void this.send({
			sessionUpdate: "tool_call_update",
			toolCallId: card.acpId,
			status: "failed",
			...shellResultUpdate(card.acpId, text, text, null, card.streamed),
		});
	}

	private openShellCard(
		callId: string,
		toolName: string,
		args: Record<string, unknown> | undefined,
		status: "pending" | "in_progress",
	): void {
		const open = this.shellCards.get(callId);
		if (open && open.status !== "ended") {
			if (status === "in_progress" && open.status === "pending") {
				open.status = status;
				void this.send({ sessionUpdate: "tool_call_update", toolCallId: open.acpId, status });
			}
			return;
		}
		const acpId = this.acpClientToolCallId(callId);
		this.shellCards.set(callId, {
			acpId,
			status,
			streamed: false,
			previewing: false,
			heldPreview: "",
			since: this.lastMessageAt,
		});
		const input = args ?? {};
		// The command runs in the daemon's sandbox, not the editor's workspace.
		const cwd = typeof input.cwd === "string" && input.cwd ? input.cwd : "/home/user";
		void this.send({
			sessionUpdate: "tool_call",
			toolCallId: acpId,
			_meta: toolCallMeta(toolName, cwd, acpId, input),
			title: toolCallTitle(toolName, input),
			kind: toolNameToKind(toolName),
			status,
			rawInput: input,
			content: toolCallContent(toolName, input, cwd, acpId),
		});
	}

	private finishShellCard(
		callId: string,
		card: ShellCard,
		content: string,
		exitCode: number | null,
		row?: Partial<Message>,
	): void {
		this.endPreviews(card);
		const status: ToolCallStatus = exitCode ? "failed" : "completed";
		const work = (async () => {
			const printed = printedJsonArray(content);
			const blocks = printed === null ? parseContentBlocks(content) : null;
			// An image printed by a command has no terminal form.
			if (blocks?.some((block) => block.type !== "text")) {
				await this.send({
					sessionUpdate: "tool_call_update",
					toolCallId: card.acpId,
					status,
					content: toolResultToAcpContent(blocks),
				});
				return;
			}
			// The file store only: the path names a daemon file, not one on this host.
			const output = await resolveShellOutput(printed ?? toolResultText({ content }), {
				kind: "daemon",
				threadId: this.deps.sessionId,
				callId,
				client: this.deps.client,
				timeoutMs: this.deps.offloadReadTimeoutMs,
				resultAt: resultWrittenAt(row),
				startedAfter: card.since,
			});
			await this.send({
				sessionUpdate: "tool_call_update",
				toolCallId: card.acpId,
				status,
				...shellResultUpdate(card.acpId, output, output, exitCode, card.streamed),
			});
		})().finally(() => this.settling.delete(work));
		this.settling.add(work);
	}

	/** A reused call id (`call_1`) belongs to its new tool, not to a closed card. */
	private forgetEndedShellCard(callId: string): void {
		if (this.shellCards.get(callId)?.status === "ended") this.shellCards.delete(callId);
	}

	/** Stop showing unfinished cards as running. A late result still applies. */
	private endShellCards(includeBackground = false): void {
		this.streamingShellCalls.clear();
		const cards = [...this.shellCards.values()];
		if (includeBackground) {
			cards.push(...[...this.backgroundCards.values()].map(({ card }) => card));
		}
		for (const card of cards) {
			if (card.status === "ended") continue;
			this.endPreviews(card);
			void this.send({
				sessionUpdate: "tool_call_update",
				toolCallId: card.acpId,
				status: "failed",
				_meta: { terminal_exit: { terminal_id: card.acpId } },
			});
		}
	}

	/** Run `done` once every final card update has been sent. */
	private afterSettled(done: () => void): void {
		if (this.settling.size === 0) done();
		else void Promise.allSettled([...this.settling]).then(done);
	}

	/**
	 * Translates a bound stream chunk into ACP notifications. Text and thinking
	 * become message/thought chunks; daemon-side tool_use streams become
	 * tool_call lifecycle updates; errors are recorded on the turn. `messages` names the
	 * run that streamed it (#1002): another run's text is shown but is not the prompt's.
	 */
	async handleStreamChunk(chunk: WsStreamChunk, messages?: NumberedMessage[]): Promise<void> {
		if (this.lateOutput === "hidden") return;
		const simple = streamChunkToSessionUpdate(chunk);
		if (simple) {
			if (simple.sessionUpdate === "agent_message_chunk" && this.turn && messages === undefined) {
				this.turn.sawAgentText = true;
			}
			await this.send(simple);
			return;
		}
		switch (chunk.type) {
			case "tool_use_start":
				// Client tools arrive via the authoritative tool:call dispatch
				// (handleToolCall); skip them here to avoid double-reporting.
				if (this.deps.clientToolNames.has(chunk.name)) return;
				this.forgetEndedShellCard(chunk.id);
				this.daemonToolArgs.set(chunk.id, "");
				// The daemon shell opens its card once the command is known.
				if (isDaemonShellToolName(chunk.name)) {
					this.streamingShellCalls.add(chunk.id);
					return;
				}
				{
					const acpId = this.acpToolCallId(chunk.id);
					this.turn?.openDaemonToolCalls.add(acpId);
					await this.send({
						sessionUpdate: "tool_call",
						toolCallId: acpId,
						title: chunk.name,
						kind: toolNameToKind(chunk.name),
						status: "pending",
					});
				}
				break;
			case "tool_use_args": {
				const prev = this.daemonToolArgs.get(chunk.id);
				if (prev !== undefined) {
					this.daemonToolArgs.set(chunk.id, prev + chunk.partial_json);
				}
				break;
			}
			case "tool_use_end": {
				if (!this.daemonToolArgs.has(chunk.id)) return;
				const rawInput = this.parseDaemonArgs(chunk.id);
				this.daemonToolArgs.delete(chunk.id);
				if (this.streamingShellCalls.delete(chunk.id)) {
					this.openShellCard(chunk.id, "bms_bash", rawInput, "pending");
					return;
				}
				await this.send({
					sessionUpdate: "tool_call_update",
					toolCallId: this.acpToolCallId(chunk.id),
					status: "in_progress",
					...(rawInput !== undefined ? { rawInput } : {}),
				});
				break;
			}
			case "error":
				this.deps.logger.error("acp_stream_error", {
					sessionId: this.deps.sessionId,
					error: chunk.error,
				});
				// Surface the error to the editor as assistant text; the turn still
				// resolves end_turn on the subsequent idle status so the client does
				// not see a raw JSON-RPC error frame.
				await this.send({
					sessionUpdate: "agent_message_chunk",
					content: { type: "text", text: `\n\n${formatDaemonNotice(chunk.error)}` },
				});
				break;
			default:
				// "done" is a per-inference marker, not the turn boundary; ignore.
				break;
		}
	}

	/**
	 * Whether output may be the prompt's own (#1002). Output that names no run, from a daemon
	 * older than #1002, may be. Output that names one is the prompt's only when that run took
	 * a message that `turn:started` reported for the prompt's turn.
	 */
	private mayBeOwn(turn: TurnState, messages: NumberedMessage[] | undefined): boolean {
		if (messages === undefined) return true;
		return messages.some((m) => turn.messages.some((t) => sameMessage(t, m)));
	}

	/** The turn that took the open prompt is over (#986). */
	private settleEnded(turn: TurnState, end: TurnEnd): void {
		if (turn.cancelled || end.outcome === "cancelled") this.resolveTurn("cancelled");
		// A failure rejects the prompt, also after its own text has streamed (#1002). Only text
		// that names no run, from a daemon older than #1002, still ends it normally: that text
		// may be the reply of a turn whose failure came later, as before. An alert alone proves
		// nothing, as another run may have sent it.
		else if (end.outcome === "failed" && !turn.sawAgentText) {
			this.rejectTurn(RequestError.internalError(undefined, end.error ?? turn.alert ?? undefined));
		} else this.resolveTurn("end_turn");
	}

	/**
	 * The thread became busy or idle. With a daemon that reports turns this says nothing
	 * about the open prompt: the status can be another run's (#986). Otherwise idle resolves
	 * the prompt, once `active:true` ("thinking") was seen, so that a stale idle status from
	 * before the turn started cannot.
	 */
	handleThreadStatus(active: boolean): void {
		if (this.recoveryFailed) void this.recoverShellCards();
		const reportsTurns = this.deps.client.reportsTurns === true;
		// With turn frames, `turn:started` says when the open prompt's own output begins.
		if (!reportsTurns || !active || !this.turn) this.lateOutput = "none";
		const awaitingClientTool = [...this.pendingClientToolCalls.values()].includes(this.turn);
		// Idle with no client tool outstanding: no daemon command is running.
		if (!active && !awaitingClientTool) this.endShellCards();
		const turn = this.turn;
		if (!turn || turn.resolved) return;
		if (active) {
			turn.seenActive = true;
			return;
		}
		if (!turn.seenActive || reportsTurns) return;
		if (turn.cancelled) {
			this.resolveTurn("cancelled");
			return;
		}
		// A turn-fatal alert (inference timeout, non-retryable LLM error) arrives
		// via `emitAlert` — NOT the response stream — and the daemon still reports
		// the thread idle afterward. If the turn produced no assistant text, treat
		// the alert as fatal and reject the prompt with a JSON-RPC error so the
		// editor surfaces a real failure instead of a silent empty turn. An alert
		// followed by assistant text (e.g. a model-fallback notice) is informational
		// and resolves normally.
		if (turn.alert && !turn.sawAgentText) {
			this.rejectTurn(RequestError.internalError(undefined, turn.alert));
			return;
		}
		// A client tool (boundless_*) runs on the boundless host, so the daemon
		// EXITS its loop to await the result and reports the thread idle in the
		// meantime (it dispatches the call, then transitions to IDLE →
		// `thread:status active:false`). That idle is NOT turn completion: the
		// loop resumes — going active again — once `handleToolCall` hands the
		// result back. Resolving here would end the prompt mid-turn and strand
		// the tool result, forcing the user to re-prompt to continue. Wait for
		// the genuine idle that follows the resumed turn instead.
		if (awaitingClientTool) return;
		this.resolveTurn("end_turn");
	}

	/**
	 * Records a daemon alert (`role: "alert"` broadcast message) for the active
	 * turn and surfaces it to the editor as assistant text. Whether it is treated
	 * as turn-fatal is decided at idle (see `handleThreadStatus`): an alert with
	 * no subsequent assistant text rejects the prompt; otherwise it is shown as an
	 * informational notice and the turn completes normally. An alert that names another
	 * run (`messages`, #1002) is shown but is not recorded on the prompt.
	 */
	handleAlert(content: string, messages?: NumberedMessage[]): void {
		if (this.lateOutput === "hidden") return;
		if (this.turn && !this.turn.resolved && this.mayBeOwn(this.turn, messages)) {
			this.turn.alert = content;
		}
		void this.send({
			sessionUpdate: "agent_message_chunk",
			content: { type: "text", text: `\n\n${formatDaemonNotice(content)}` },
		});
	}

	/**
	 * Surfaces a daemon-side (native) tool's RESULT to the editor. Native tool
	 * results never cross the response stream — the daemon executes the tool,
	 * persists a `tool_result` message, and broadcasts it via `message:created`
	 * (the same channel the boundless TUI renders from). Without this, the editor
	 * sees the call fire (title + rawInput at `tool_use_end`) and then the empty
	 * `completed` update `resolveTurn` emits at turn end — but never the output.
	 *
	 * Pairs the result to the open ACP tool call by the originating tool-call id,
	 * which the agent loop stores on the `tool_result` row's `tool_name` (set to
	 * `toolCall.id`), the same id the daemon stream minted its ACP toolCallId from.
	 * Client tools (`boundless_*`) report their result through `handleToolCall`
	 * and are skipped in the stream path (never added to `openDaemonToolCalls`),
	 * so they are ignored here and never double-complete. Emitting the real
	 * completion now and dropping the id keeps `resolveTurn` from later sending a
	 * second, contentless completion for the same call.
	 */
	handleToolResultMessage(
		toolUseId: string,
		content: string,
		exitCode?: number | null,
		row?: Partial<Message>,
	): void {
		const card = this.shellCards.get(toolUseId);
		if (card) {
			this.shellCards.delete(toolUseId);
			if (row?.id && rowMetadata(row).background) {
				// Still running. The editor needs telling if the card is pending, or if
				// an idle status ended it before this row arrived.
				if (card.status !== "in_progress") {
					void this.send({
						sessionUpdate: "tool_call_update",
						toolCallId: card.acpId,
						status: "in_progress",
					});
				}
				card.status = "in_progress";
				this.backgroundCards.set(row.id, { callId: toolUseId, card });
				return;
			}
			this.finishShellCard(toolUseId, card, content, exitCode ?? null, row);
			return;
		}
		const turn = this.turn;
		if (!turn || turn.resolved) return;
		const acpId = turn.acpToolCallIds.get(toolUseId);
		if (!acpId || !turn.openDaemonToolCalls.has(acpId)) return;
		turn.openDaemonToolCalls.delete(acpId);
		void this.send({
			sessionUpdate: "tool_call_update",
			toolCallId: acpId,
			status: "completed",
			content: toolResultToAcpContent(parseContentBlocks(content) ?? content),
		});
	}

	/**
	 * Executes a client-side tool call dispatched by the daemon, gated behind an
	 * ACP permission request. Surfaces the tool_call lifecycle as notifications
	 * and returns the result for the daemon to feed back to the model.
	 */
	async handleToolCall(call: ToolCallRequest, signal?: AbortSignal): Promise<ToolCallResult> {
		// Mark this client tool call outstanding for the current turn from the
		// moment of dispatch — crucially BEFORE the permission round-trip, because
		// the daemon emits `thread:status` idle the instant it suspends the loop
		// to await this result, and that frame races ahead of (and outlives) the
		// permission prompt. `handleThreadStatus` consults this set so the idle is
		// not mistaken for turn completion. Cleared once the result is returned to
		// the daemon, which then resumes the loop.
		// A call that arrives before the first status after a cancel is the cancelled
		// turn's: it is still asked and answered, but belongs to no prompt (#986).
		const late = this.lateOutput !== "none";
		// A call that names another run's turn belongs to no prompt either (#1002).
		const turn = late || !this.turn || !this.mayBeOwn(this.turn, call.messages) ? null : this.turn;
		if (!late) this.pendingClientToolCalls.set(call, turn);
		try {
			return await this.dispatchToolCall(call, turn, signal);
		} finally {
			this.pendingClientToolCalls.delete(call);
		}
	}

	private async dispatchToolCall(
		call: ToolCallRequest,
		turn: TurnState | null,
		signal?: AbortSignal,
	): Promise<ToolCallResult> {
		const { call_id: callId, tool_name: toolName, arguments: args } = call;
		// Zed-facing id: session-unique even when the model reuses a per-request id
		// across turns (Responses API call_1). The daemon-facing call_id below
		// stays raw so the daemon pairs the result to its dispatch.
		this.forgetEndedShellCard(callId);
		const acpId = this.acpClientToolCallId(callId);
		const kind = toolNameToKind(toolName);
		const title = toolCallTitle(toolName, args);
		const content = toolCallContent(toolName, args, this.deps.cwd, acpId);
		const locations = toolCallLocations(toolName, args, this.deps.cwd);
		const meta = toolCallMeta(toolName, this.deps.cwd, acpId, args);

		await this.send({
			sessionUpdate: "tool_call",
			toolCallId: acpId,
			...(meta ? { _meta: meta } : {}),
			title,
			kind,
			status: "pending",
			rawInput: args,
			...(locations.length > 0 ? { locations } : {}),
			...(content.length > 0 ? { content } : {}),
		});

		// A tool listed in `confirm` asks for its own one-call approval inside the
		// handler, with the arguments it will run with; the session-level flow
		// would let a mode or a remembered "always" stand in for that approval.
		const decision = this.deps.approvalRequired?.has(toolName)
			? "allow"
			: await this.resolvePermission(
					acpId,
					toolName,
					title,
					kind,
					args,
					content,
					locations,
					meta,
					turn,
					signal,
				);
		if (signal?.aborted) {
			const text = "Tool call cancelled by the daemon";
			await this.updateToolCall(acpId, "failed", text);
			return { call_id: callId, thread_id: call.thread_id, content: text, is_error: true };
		}
		if (decision === "reject") {
			await this.send({
				sessionUpdate: "tool_call_update",
				toolCallId: acpId,
				status: "failed",
				content: [
					{ type: "content", content: { type: "text", text: "Tool call rejected by user" } },
				],
			});
			return {
				call_id: callId,
				thread_id: call.thread_id,
				content: [{ type: "text", text: "Tool call rejected by user" }],
				is_error: true,
			};
		}

		const handler = this.deps.toolHandlers.get(toolName);
		if (!handler) {
			await this.updateToolCall(acpId, "failed", `Error: Tool '${toolName}' not found`);
			return {
				call_id: callId,
				thread_id: call.thread_id,
				content: [{ type: "text", text: `Error: Tool '${toolName}' not found` }],
				is_error: true,
			};
		}

		await this.send({
			sessionUpdate: "tool_call_update",
			toolCallId: acpId,
			status: "in_progress",
		});

		const controller = new AbortController();
		this.inFlightTools.add(controller);
		try {
			const result = await withLessTelemetry(
				"boundless.tool.call",
				{ "tool.name": toolName, "tool.kind": isShellToolName(toolName) ? "shell" : "client" },
				async (span) => {
					span.addEvent("boundless.tool.permission.allowed");
					const executionSignal = signal
						? AbortSignal.any([signal, controller.signal])
						: controller.signal;
					executionSignal.throwIfAborted();
					const value = await handler(
						args,
						executionSignal,
						this.deps.cwd,
						this.toolCallContext(acpId, turn),
					);
					span.addEvent("boundless.tool.completed", { "tool.is_error": value.isError ?? false });
					return value;
				},
			);
			const status: ToolCallStatus = result.isError ? "failed" : "completed";
			// The editor gets the full output; the daemon still gets the pointer.
			const shellOutput = isShellToolName(toolName)
				? shellTerminalOutput(
						toolName,
						acpId,
						await resolveShellOutput(resultText(result.content), { kind: "local" }),
						this.deps.shell,
					)
				: null;
			// A diff sent in the pending frame is the editor's rendered
			// representation of the change. ACP tool_call_update content
			// *replaces* the collection, so sending the tool's text result on a
			// successful completion would clobber the diff (and edits finish in
			// milliseconds, so the diff never stays on screen). On success, omit
			// content entirely — delta semantics leave the diff in place. On
			// failure, the edit did not apply, so surface the error text instead.
			// Matches the reference ACP shim (Edit/Write return `{}` on completion).
			const preservesDiff = !result.isError && content.some((c) => c.type === "diff");
			await this.send({
				sessionUpdate: "tool_call_update",
				toolCallId: acpId,
				status,
				...(shellOutput
					? shellOutput
					: preservesDiff
						? {}
						: { content: toolResultToAcpContent(result.content) }),
			});
			return {
				call_id: callId,
				thread_id: call.thread_id,
				content: result.content,
				is_error: result.isError,
			};
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			await this.updateToolCall(acpId, "failed", `Error: ${message}`);
			return {
				call_id: callId,
				thread_id: call.thread_id,
				content: [{ type: "text", text: `Error: ${message}` }],
				is_error: true,
			};
		} finally {
			this.inFlightTools.delete(controller);
		}
	}

	/**
	 * Resolves the permission decision for a tool call: a remembered decision
	 * short-circuits the prompt; otherwise the user is asked. `*_always`
	 * outcomes are remembered per tool name for the session lifetime. The request
	 * is withdrawn when the daemon cancels the call.
	 */
	private async resolvePermission(
		callId: string,
		toolName: string,
		title: string,
		kind: ReturnType<typeof toolNameToKind>,
		args: Record<string, unknown>,
		content: ReturnType<typeof toolCallContent>,
		locations: ReturnType<typeof toolCallLocations>,
		meta: ReturnType<typeof toolCallMeta>,
		turn: TurnState | null,
		signal?: AbortSignal,
	): Promise<PermissionDecision> {
		// A non-default mode can auto-approve before we consult remembered
		// decisions or prompt the editor. `default` always returns null here, so
		// the ask flow below is byte-identical to pre-mode behavior.
		const modeDecision = modePermissionDecision(this.mode, kind);
		if (modeDecision) return modeDecision;

		const remembered = this.permissionMemory.get(toolName);
		if (remembered) return remembered;

		let response: RequestPermissionResponse;
		try {
			response = await this.deps.conn.requestPermission(
				{
					sessionId: this.deps.sessionId,
					toolCall: {
						toolCallId: callId,
						...(meta ? { _meta: meta } : {}),
						title,
						kind,
						status: "pending",
						rawInput: args,
						...(locations.length > 0 ? { locations } : {}),
						...(content.length > 0 ? { content } : {}),
					},
					options: PERMISSION_OPTIONS,
				},
				signal ? { cancellationSignal: signal, stopWaitingOnCancel: true } : undefined,
			);
		} catch (error) {
			if (signal?.aborted) return "reject";
			// A failed permission round-trip (e.g. connection closing) is treated
			// as a rejection rather than silently executing the tool.
			this.deps.logger.error("acp_request_permission_failed", {
				sessionId: this.deps.sessionId,
				toolName,
				error: error instanceof Error ? error.message : String(error),
			});
			return "reject";
		}

		if (response.outcome.outcome === "cancelled") {
			if (turn) turn.cancelled = true;
			return "reject";
		}
		return this.decisionFromOptionId(toolName, response.outcome.optionId);
	}

	/** Maps a selected permission optionId to a decision, remembering `*_always`. */
	private decisionFromOptionId(toolName: string, optionId: PermissionOptionId): PermissionDecision {
		switch (optionId) {
			case "allow_always":
				this.permissionMemory.set(toolName, "allow");
				return "allow";
			case "reject_always":
				this.permissionMemory.set(toolName, "reject");
				return "reject";
			case "allow_once":
				return "allow";
			case "reject_once":
				return "reject";
			default:
				// Unknown option id — fail closed.
				return "reject";
		}
	}

	/**
	 * Mints (or returns the already-minted) session-unique ACP toolCallId for a
	 * model-supplied daemon-stream tool-call id, scoped to the current turn.
	 *
	 * The Responses API (bedrock-mantle / GPT-5.x) numbers tool calls per request
	 * (`call_1`, `call_2`, …) and resets the counter every turn, so the raw id
	 * collides across turns within one ACP session. The editor keys tool calls by
	 * `toolCallId` for the session lifetime, so an un-namespaced `call_1` in turn
	 * N reads as an update to turn N-1's completed `call_1` — the new call never
	 * renders, and (for shell tools) its terminal id collides too. Anthropic ids
	 * (`toolu_<random>`) are globally unique and never collided, which is why this
	 * only surfaced on GPT-5.x.
	 *
	 * Daemon-stream lifecycle events arrive split across `tool_use_start` / args /
	 * end chunks, so the per-turn map is required: it keeps one raw id mapped to
	 * one ACP id across pending → in_progress → completed. Without a turn, there
	 * is no daemon-stream lifecycle to join, so the raw id passes through.
	 */
	private acpToolCallId(rawId: string): string {
		const turn = this.turn;
		if (!turn) return rawId;
		const existing = turn.acpToolCallIds.get(rawId);
		if (existing) return existing;
		const acpId = `${rawId}-t${this.toolCallIdSeq++}`;
		turn.acpToolCallIds.set(rawId, acpId);
		return acpId;
	}

	/**
	 * Mints a fresh session-unique ACP toolCallId for a client-deferred tool
	 * dispatch (`handleToolCall`). Unlike daemon-stream ids, client tool lifecycle
	 * is handled inside one `dispatchToolCall` call, so the id can be minted once
	 * and carried by local variable through permission, in_progress, and completion.
	 *
	 * This intentionally DOES NOT fall back to the raw id outside an active turn.
	 * The daemon can deliver client tool dispatches after the ACP prompt turn has
	 * already resolved/cleared; GPT-5.x still reuses raw ids like `call_1`, and
	 * exposing that raw id re-collides in Zed. The daemon-facing `call_id` returned
	 * by `dispatchToolCall` remains raw — this remap is Zed-facing only.
	 */
	private acpClientToolCallId(rawId: string): string {
		return `${rawId}-t${this.toolCallIdSeq++}`;
	}

	private parseDaemonArgs(id: string): Record<string, unknown> | undefined {
		const raw = this.daemonToolArgs.get(id);
		if (!raw) return undefined;
		try {
			const parsed = JSON.parse(raw) as unknown;
			return typeof parsed === "object" && parsed !== null
				? (parsed as Record<string, unknown>)
				: undefined;
		} catch {
			return undefined;
		}
	}

	private async updateToolCall(
		toolCallId: string,
		status: ToolCallStatus,
		text: string,
	): Promise<void> {
		await this.send({
			sessionUpdate: "tool_call_update",
			toolCallId,
			status,
			content: [{ type: "content", content: { type: "text", text } }],
		});
	}

	private resolveTurn(stopReason: PromptResponse["stopReason"]): void {
		const turn = this.turn;
		if (!turn || turn.resolved) return;
		turn.resolved = true;
		// Close any daemon-side tool calls left open at turn end (no per-tool
		// completion signal arrives over the stream for native tools).
		for (const id of turn.openDaemonToolCalls) {
			void this.send({
				sessionUpdate: "tool_call_update",
				toolCallId: id,
				status: "completed",
			});
		}
		this.turn = null;
		this.afterSettled(() => turn.resolve({ stopReason }));
	}

	/**
	 * Fails the pending prompt with a JSON-RPC error. Used when a turn-fatal
	 * alert (inference timeout, non-retryable LLM error) ends the turn without a
	 * response, so the editor surfaces a real failure rather than a silent
	 * `end_turn`. Mirrors `resolveTurn`'s open-tool-call cleanup.
	 */
	private rejectTurn(err: unknown): void {
		const turn = this.turn;
		if (!turn || turn.resolved) return;
		turn.resolved = true;
		for (const id of turn.openDaemonToolCalls) {
			void this.send({
				sessionUpdate: "tool_call_update",
				toolCallId: id,
				status: "failed",
			});
		}
		this.turn = null;
		this.afterSettled(() => turn.reject(err));
	}

	/**
	 * The daemon evicted this connection from the thread (#695): a newer
	 * boundless session with the same satellite ref took it over. No further
	 * status reaches this connection, so an in-flight prompt would never
	 * resolve; fail it with an explanation. The next prompt resubscribes.
	 */
	handleEvicted(): void {
		const message =
			"Detached: another boundless session with this directory name took over this thread. Send another prompt to take it back.";
		void this.send({
			sessionUpdate: "agent_message_chunk",
			content: { type: "text", text: `\n\n${formatDaemonNotice(message)}` },
		});
		this.pendingClientToolCalls.clear();
		this.endShellCards(true);
		this.rejectTurn(RequestError.internalError(undefined, message));
	}

	/**
	 * Attaches the ACP message id to a streamed chunk and maintains the per-run
	 * message boundary. A contiguous run of agent_message_chunk shares one id; a
	 * run of agent_thought_chunk shares another; a tool_call (or a switch between
	 * text and thought) ends the open run so the next chunk starts a fresh
	 * message. Required on streamed chunks in ACP v2 and forward-compatible in v1
	 * (the field is optional there). No-op when no turn is active (e.g. replay,
	 * which stamps the persisted row id directly in messageToSessionUpdate).
	 */
	private stampMessageId(update: SessionUpdate): void {
		const turn = this.turn;
		if (!turn) return;
		switch (update.sessionUpdate) {
			case "agent_message_chunk":
				turn.thoughtMessageId = null;
				turn.agentMessageId ??= randomUUID();
				update.messageId = turn.agentMessageId;
				break;
			case "agent_thought_chunk":
				turn.agentMessageId = null;
				turn.thoughtMessageId ??= randomUUID();
				update.messageId = turn.thoughtMessageId;
				break;
			case "tool_call":
				// A tool call breaks any open text / thought run; the next chunk of
				// either kind starts a new message.
				turn.agentMessageId = null;
				turn.thoughtMessageId = null;
				break;
		}
	}

	private async send(update: SessionUpdate): Promise<void> {
		this.stampMessageId(update);
		try {
			await this.deps.conn.sessionUpdate({ sessionId: this.deps.sessionId, update });
		} catch (error) {
			this.deps.logger.error("acp_session_update_failed", {
				sessionId: this.deps.sessionId,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
}
