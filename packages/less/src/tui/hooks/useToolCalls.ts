import type { BoundClient, ToolCallRequest, ToolCallResult, ToolCancelEvent } from "@bound/client";
import type { Message } from "@bound/shared";
import {
	appendShellTail,
	createShellOutputBuffer,
	type ToolOutputEvent,
} from "@bound/shared/shell-output";
import { useEffect, useRef, useState } from "react";
import { type BashEventLogger, bashToolWithStreaming } from "../../tools/bash";
import type { SandboxResolver } from "../../tools/sandbox-override";
import type { ResolvedSandboxConfig } from "../../tools/sandbox-policy";
import { isLiveShellToolName, type ResolvedShell } from "../../tools/shell";
import type { ToolCallContext, ToolHandler } from "../../tools/types";
import { sharedFrameClock } from "../util/frame-clock";
import { createLiveStdoutCoalescer, type LiveStdoutUpdate } from "../util/live-tail";

export interface InFlightTool {
	/** Local abort handle; absent for daemon-owned cards (#655), cancelled through the daemon. */
	controller?: AbortController;
	/** A daemon-side call (`bms_bash`) shown from `tool:started`; never aborted locally. */
	daemonOwned?: boolean;
	toolName: string;
	startTime: number;
	/**
	 * Live output for the card: the bounded TAIL of the shell's stdout (#535 —
	 * the full stream stays inside bashToolWithStreaming for the ToolResult), or
	 * the latest MCP progress line.
	 */
	stdout?: string;
	/** Bumps on every stdout flush; the tail's length plateaus at its cap. */
	stdoutSeq?: number;
	/**
	 * The call's arguments, kept so the in-flight card can say WHAT the tool
	 * is working on (`read …/x.ts`), not just which tool is running. With
	 * parallel call rows suppressed in the committed transcript, this is the
	 * only surface identifying concurrent invocations while they run.
	 */
	args: Record<string, unknown>;
	/**
	 * The dispatching thread. Aux agents run in their own threads but their
	 * client tools execute on THIS session's registered handlers, so without
	 * this field their bash output streams under whatever chat is open.
	 * ChatView filters the live cards to the viewed thread.
	 */
	threadId?: string;
}

export interface UseToolCallsResult {
	inFlightTools: Map<string, InFlightTool>;
	abortAll: () => void;
}

/**
 * Manages in-flight tool execution.
 * - State: `Map<string, { controller: AbortController, toolName: string, startTime: number, stdout?: string }>`
 * - Uses client.onToolCall to register handler which receives tool:call events
 * - Listens to `client.on("tool:cancel", ...)`: aborts matching controller
 * - For boundless_shell: uses bashToolWithStreaming with onStdoutChunk callback
 */
export function useToolCalls(
	client: BoundClient | null,
	handlers: Map<string, ToolHandler>,
	hostname: string,
	cwd: string,
	shell: ResolvedShell,
	sandbox: ResolvedSandboxConfig,
	/**
	 * Optional per-thread sandbox resolver (the `/sandbox` override). Read at
	 * COMMAND time — not closed over as a fixed config — so an operator's
	 * `/sandbox off|allow` takes effect on the next command without reconnecting
	 * or rebuilding the tool set. Absent → the configured `sandbox` is used
	 * verbatim (the production path when no override machinery is wired, e.g.
	 * ACP mode). This is the ONLY sandbox control the tool path can see, and it
	 * is read-only: a function base→effective with no mutation surface.
	 */
	sandboxResolver?: SandboxResolver,
	/**
	 * The viewed thread. Aux cards are dropped when it changes (and on WS
	 * reconnect) so a missed `aux:completed` can't strand a card forever.
	 */
	viewedThreadId?: string,
	/**
	 * Structured logger (the TUI's `AppLogger`) for sandbox spawn/passthrough
	 * events, so TUI shell commands leave the same durable record as ACP and
	 * attach. Absent → events are dropped.
	 */
	logger?: BashEventLogger,
	/**
	 * Approval prompt for MCP tools listed in `confirm` (#839). Absent → those
	 * calls are refused.
	 */
	approveMcpCall?: ToolCallContext["approveMcpCall"],
): UseToolCallsResult {
	const [inFlightTools, setInFlightTools] = useState<Map<string, InFlightTool>>(new Map());
	// Live controllers, aborted OUTSIDE setState updaters (updaters must be pure;
	// StrictMode/concurrent React may run them twice).
	const controllersRef = useRef(new Map<string, { controller: AbortController; cardId: string }>());
	// Key by the dispatching thread, not the viewed thread: aux calls share this handler.
	const rejectionCounters = useRef(new Map<string, { count: number }>());
	// Shell stdout is folded into per-call bounded tails off-state and flushed
	// to React once per frame of the shared clock (#535), instead of cloning the
	// map and re-rendering at raw pipe-read frequency.
	const stdoutCoalescerRef = useRef<ReturnType<typeof createLiveStdoutCoalescer> | null>(null);
	stdoutCoalescerRef.current ??= createLiveStdoutCoalescer(
		sharedFrameClock,
		(updates: ReadonlyMap<string, LiveStdoutUpdate>) =>
			setInFlightTools((prev) => applyStdoutUpdates(prev, updates)),
	);
	useEffect(() => () => stdoutCoalescerRef.current?.dispose(), []);

	useEffect(() => {
		void viewedThreadId;
		setInFlightTools((prev) => dropAuxEntries(prev));
	}, [viewedThreadId]);

	useEffect(() => {
		if (!client) return;
		const onState = (state: string) => {
			if (state === "connected") setInFlightTools((prev) => dropAuxEntries(prev));
		};
		client.on("connection:state", onState);
		return () => {
			client.off("connection:state", onState);
		};
	}, [client]);

	// Daemon-side shell calls (#655): `tool:started` opens the same live card a
	// boundless shell gets; the matching tool_result, the thread going idle, a
	// thread switch, or a reconnect clears it.
	useEffect(() => {
		if (!client || typeof client.on !== "function" || typeof client.off !== "function") return;
		const onStarted = (event: {
			thread_id: string;
			call_id: string;
			tool: string;
			args: Record<string, unknown>;
		}) => {
			if (!event || typeof event.call_id !== "string" || typeof event.tool !== "string") return;
			if (!isLiveShellToolName(event.tool)) return;
			setInFlightTools((prev) => addDaemonEntry(prev, event, Date.now()));
		};
		const onMessage = (msg: Message) => {
			if (msg?.role !== "tool_result" || !msg.tool_name) return;
			const callId = msg.tool_name;
			setInFlightTools((prev) => dropDaemonEntries(prev, (id) => id === callId));
		};
		const onStatus = (data: { thread_id: string; active: boolean }) => {
			if (data.active) return;
			setInFlightTools((prev) =>
				dropDaemonEntries(prev, (_id, t) => t.threadId === data.thread_id),
			);
		};
		const onOutput = (event: ToolOutputEvent) => {
			if (!event || typeof event.chunk !== "string") return;
			setInFlightTools((prev) => {
				const tool = prev.get(event.call_id);
				if (!tool?.daemonOwned || tool.threadId !== event.thread_id) return prev;
				const next = new Map(prev);
				next.set(event.call_id, {
					...tool,
					stdout: appendShellTail(tool.stdout ?? "", event.chunk),
					stdoutSeq: (tool.stdoutSeq ?? 0) + 1,
				});
				return next;
			});
		};
		client.on("tool:output", onOutput);
		client.on("tool:started", onStarted);
		client.on("message:created", onMessage);
		client.on("thread:status", onStatus);
		return () => {
			client.off("tool:output", onOutput);
			client.off("tool:started", onStarted);
			client.off("message:created", onMessage);
			client.off("thread:status", onStatus);
		};
	}, [client]);

	useEffect(() => {
		if (!client) return;

		// Register the tool call handler with the client
		const toolCallHandler = async (
			call: ToolCallRequest,
			signal?: AbortSignal,
		): Promise<ToolCallResult> => {
			const { call_id: callId, tool_name: toolName, arguments: args } = call;

			// Create AbortController for this tool call
			const controller = new AbortController();
			const startTime = Date.now();
			const key = JSON.stringify([call.thread_id, callId, call.entry_id]);
			// A call that shares its ID with a running one gets a card of its own (#1012).
			const shared =
				call.entry_id !== undefined &&
				[...controllersRef.current].some(([id, card]) => id !== key && card.cardId === callId);
			const cardId = shared ? `${callId}:${call.entry_id}` : callId;
			controllersRef.current.set(key, { controller, cardId });
			const executionSignal = signal
				? AbortSignal.any([signal, controller.signal])
				: controller.signal;

			// Track in-flight tool
			setInFlightTools((prev) => {
				const updated = new Map(prev);
				updated.set(cardId, {
					controller,
					toolName,
					startTime,
					stdout: undefined,
					args: (args ?? {}) as Record<string, unknown>,
					threadId: call.thread_id,
				});
				return updated;
			});

			const preview =
				toolName === shell.toolName &&
				createShellOutputBuffer((stream, chunk) => {
					if (!executionSignal.aborted)
						client.sendToolOutput({
							thread_id: call.thread_id,
							call_id: callId,
							...(call.entry_id !== undefined && { entry_id: call.entry_id }),
							stream,
							chunk,
						});
				});
			try {
				// Get handler for this tool
				const handler = handlers.get(toolName);
				if (!handler) {
					// Tool not found
					return {
						call_id: callId,
						thread_id: call.thread_id,
						content: [
							{
								type: "text",
								text: `Error: Tool '${toolName}' not found`,
							},
						],
						is_error: true,
					};
				}

				// The sandbox config is resolved HERE, per call, through the per-thread
				// override resolver (the `/sandbox` command), so an operator's
				// loosen/disable takes effect on the very next call — for the shell AND
				// for the confined file tools (write/edit/copy), which receive it as the
				// per-call `context.sandbox` instead of their startup policy (#426). No
				// resolver → the configured `sandbox` verbatim. The shell streams stdout.
				const effectiveSandbox = sandboxResolver ? sandboxResolver(sandbox) : sandbox;
				const streamsShell = toolName === shell.toolName;
				let rejectionCounter: { count: number } | undefined;
				if (streamsShell) {
					rejectionCounter = rejectionCounters.current.get(call.thread_id);
					if (!rejectionCounter) {
						rejectionCounter = { count: 0 };
						rejectionCounters.current.set(call.thread_id, rejectionCounter);
					}
				}
				const result = streamsShell
					? await bashToolWithStreaming(args, executionSignal, cwd, {
							onStdoutChunk: (chunk: string) => {
								stdoutCoalescerRef.current?.append(cardId, chunk);
								if (preview) preview.write("stdout", chunk);
							},
							hostname,
							shell,
							sandbox: effectiveSandbox,
							logger,
							rejectionCounter,
						})
					: await handler(args, executionSignal, cwd, {
							sandbox: effectiveSandbox,
							...(approveMcpCall && {
								approveMcpCall: (request, approvalSignal) =>
									approveMcpCall(
										{ ...request, requester: { threadId: call.thread_id } },
										approvalSignal,
									),
							}),
							// MCP `notifications/progress` (#521): the latest status line
							// replaces the in-flight card's live output.
							onProgress: (status: string) => {
								setInFlightTools((prev) => {
									const tool = prev.get(cardId);
									if (!tool) return prev;
									const updated = new Map(prev);
									updated.set(cardId, { ...tool, stdout: status });
									return updated;
								});
							},
						});

				// Return result to client
				return {
					call_id: callId,
					thread_id: call.thread_id,
					content: result.content,
					is_error: result.isError,
				};
			} catch (error) {
				// Return error result
				const errorMsg = error instanceof Error ? error.message : String(error);
				return {
					call_id: callId,
					thread_id: call.thread_id,
					content: [
						{
							type: "text",
							text: `Error: ${errorMsg}`,
						},
					],
					is_error: true,
				};
			} finally {
				if (preview) preview.close();
				// Remove from in-flight
				if (controllersRef.current.get(key)?.controller === controller)
					controllersRef.current.delete(key);
				stdoutCoalescerRef.current?.drop(cardId);
				setInFlightTools((prev) => {
					if (prev.get(cardId)?.controller !== controller) return prev;
					const updated = new Map(prev);
					updated.delete(cardId);
					return updated;
				});
			}
		};

		const handleToolCancel = (event: ToolCancelEvent) => {
			const key = JSON.stringify([event.threadId, event.callId, event.entryId]);
			const running = controllersRef.current.get(key);
			if (!running) return;
			const { controller, cardId } = running;
			controller.abort();
			controllersRef.current.delete(key);
			stdoutCoalescerRef.current?.drop(cardId);
			setInFlightTools((prev) => {
				if (prev.get(cardId)?.controller !== controller) return prev;
				const updated = new Map(prev);
				updated.delete(cardId);
				return updated;
			});
		};

		// Register event listeners
		const handleAuxStarted = (event: {
			thread_id: string;
			parent_thread_id: string;
			agent_name: string;
		}) => {
			setInFlightTools((prev) => {
				const next = new Map(prev);
				next.set(`aux:${event.thread_id}`, {
					controller: new AbortController(),
					toolName: "aux",
					startTime: Date.now(),
					args: { action: "invoke", name: event.agent_name, thread_id: event.thread_id },
					threadId: event.parent_thread_id,
				});
				return next;
			});
		};
		const handleAuxCompleted = (event: { thread_id: string }) =>
			setInFlightTools((prev) => {
				const next = new Map(prev);
				next.delete(`aux:${event.thread_id}`);
				return next;
			});
		client.onToolCall(toolCallHandler);
		client.on("tool:cancel", handleToolCancel);
		client.on("aux:started", handleAuxStarted);
		client.on("aux:completed", handleAuxCompleted);

		return () => {
			client.off("tool:cancel", handleToolCancel);
			client.off("aux:started", handleAuxStarted);
			client.off("aux:completed", handleAuxCompleted);
		};
	}, [client, handlers, hostname, cwd, shell, sandbox, sandboxResolver, logger, approveMcpCall]);
	const abortAll = () => {
		for (const { controller } of controllersRef.current.values()) controller.abort();
		controllersRef.current.clear();
		stdoutCoalescerRef.current?.dispose();
		setInFlightTools(new Map());
	};

	return {
		inFlightTools,
		abortAll,
	};
}

/**
 * Fold one frame's coalesced stdout tails into the in-flight map immutably.
 * Calls that already finished (no entry) are skipped; returns `prev` when
 * nothing applied.
 */
export function applyStdoutUpdates(
	prev: Map<string, InFlightTool>,
	updates: ReadonlyMap<string, LiveStdoutUpdate>,
): Map<string, InFlightTool> {
	let next: Map<string, InFlightTool> | null = null;
	for (const [callId, update] of updates) {
		const tool = prev.get(callId);
		if (!tool) continue;
		next ??= new Map(prev);
		next.set(callId, { ...tool, stdout: update.stdout, stdoutSeq: update.seq });
	}
	return next ?? prev;
}

/** Remove every aux card (keys `aux:<thread>`) and daemon-owned card; returns `prev` when there are none. */
export function dropAuxEntries(prev: Map<string, InFlightTool>): Map<string, InFlightTool> {
	let next: Map<string, InFlightTool> | null = null;
	for (const [key, tool] of prev) {
		if (!key.startsWith("aux:") && !tool.daemonOwned) continue;
		next ??= new Map(prev);
		next.delete(key);
	}
	return next ?? prev;
}

/** Add a daemon-owned card for `tool:started` unless the call is already in flight. */
export function addDaemonEntry(
	prev: Map<string, InFlightTool>,
	event: { thread_id: string; call_id: string; tool: string; args: Record<string, unknown> },
	startTime: number,
): Map<string, InFlightTool> {
	if (prev.has(event.call_id)) return prev;
	const next = new Map(prev);
	next.set(event.call_id, {
		daemonOwned: true,
		toolName: event.tool,
		startTime,
		args: event.args && typeof event.args === "object" ? event.args : {},
		threadId: event.thread_id,
	});
	return next;
}

/** Remove the daemon-owned cards `match` selects; returns `prev` when none match. */
export function dropDaemonEntries(
	prev: Map<string, InFlightTool>,
	match: (callId: string, tool: InFlightTool) => boolean,
): Map<string, InFlightTool> {
	let next: Map<string, InFlightTool> | null = null;
	for (const [key, tool] of prev) {
		if (!tool.daemonOwned || !match(key, tool)) continue;
		next ??= new Map(prev);
		next.delete(key);
	}
	return next ?? prev;
}

/** The locally abortable calls; daemon-owned cards have no controller and are skipped. */
export function localAbortControllers(
	tools: ReadonlyMap<string, InFlightTool>,
): Array<[string, AbortController]> {
	const out: Array<[string, AbortController]> = [];
	for (const [id, tool] of tools) {
		if (tool.controller && !tool.daemonOwned) out.push([id, tool.controller]);
	}
	return out;
}
