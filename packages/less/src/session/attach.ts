/**
 * Attach flow: connects to an existing thread with ordered initialization.
 */

import { basename } from "node:path";
import type { Implementation } from "@agentclientprotocol/sdk";
import type { BoundClient } from "@bound/client";
import { type Message, SATELLITE_FEATURES, satelliteNameFromBasename } from "@bound/shared";
import type { McpServerConfig } from "../config";
import type { AppLogger } from "../logging";
import type { McpServerManager } from "../mcp/manager";
import { withLessTelemetry } from "../telemetry";
import { buildSessionPrompt, buildToolSet, keepToolSetInSync } from "../tools/registry";
import type { ResolvedSandboxConfig } from "../tools/sandbox-policy";
import { type ResolvedShell, resolveShell } from "../tools/shell";
import {
	annotateMessagesWithProvenance,
	buildMessageProvenanceMap,
	buildSiteHostIndex,
} from "../tui/util/model-provenance";
import { collectToolCallPairing } from "./tool-call-pairing";

/** Recent-message window fetched on attach/replay; bounds memory on very long threads. */
export const HISTORY_WINDOW_MESSAGES = 200;

/** The live re-configure subscription per manager; a re-attach replaces it. */
const liveConfigureSubscriptions = new WeakMap<McpServerManager, () => void>();

export interface AttachParams {
	client: BoundClient;
	threadId: string;
	mcpManager: McpServerManager;
	mcpConfigs: McpServerConfig[];
	cwd: string;
	hostname: string;
	logger: AppLogger;
	confirmFn?: (toolName: string) => Promise<boolean>;
	injectContextFiles?: string[];
	/** Resolved shell for the bash-family tool (name + invocation). */
	shell: ResolvedShell;
	/** Resolved filesystem sandbox policy for the bash-family tool. */
	sandbox: ResolvedSandboxConfig;
	/**
	 * Which surface is driving this session. Selects the opening line of the
	 * system-prompt addition: `"terminal"` (default) for the boundless TUI,
	 * `"acp"` when an ACP editor (Zed et al.) is the front-end.
	 */
	surface?: { type: "terminal" } | { type: "acp"; clientInfo: Implementation };
	/**
	 * Called with the fetched history as soon as it arrives, before MCP startup
	 * and tool configuration. The TUI uses it to start warming Shiki only when
	 * the history renders code (#683), overlapping init with the rest of attach.
	 */
	onHistory?: (messages: readonly Message[]) => void;
	/**
	 * Subscribe as a read-only observer (`--observe`, #759): the daemon never
	 * makes this session the thread's tool session.
	 */
	observe?: boolean;
}

export interface AttachResult {
	messages: Message[];
	pendingToolCallIds: string[];
	mcpFailures: Array<{ serverName: string; error: string }>;
	/**
	 * The backend that most recently produced a message in this thread, or null
	 * when no fetched message carries one (new/empty thread, or a thread whose
	 * model-bearing rows fell outside the fetch window). This is the SERVING
	 * model: on a substituted or failed-over turn it differs from what the thread
	 * asked for, so callers must not adopt it as the next requested model when
	 * `requestedModelHint` is set.
	 */
	lastUsedModelId: string | null;
	/**
	 * The thread's requested logical model (`threads.model_hint`), or null when
	 * unset or unreadable. Callers seed the session's selected model from this
	 * first, so reattaching a substituted thread keeps requesting the original
	 * model instead of silently switching to the fallback that served last.
	 */
	requestedModelHint: string | null;
}

/**
 * Perform attach flow in strict order:
 * 1. listMessages
 * 2. subscribe
 * 3. ensure MCP servers
 * 4. build tools
 * 5. configure
 *
 * Returns messages, pending tool call IDs, and MCP failures (non-fatal).
 */
export async function performAttach(params: AttachParams): Promise<AttachResult> {
	return withLessTelemetry(
		"boundless.transport.attach",
		{ "transport.kind": params.surface?.type === "acp" ? "acp" : "terminal" },
		(span) => performAttachInner(params, span),
	);
}

async function performAttachInner(
	params: AttachParams,
	span: { addEvent(name: string, attributes?: Record<string, string | number>): void },
): Promise<AttachResult> {
	const { client, threadId, logger } = params;

	logger.info("attach_flow_start", { threadId, step: "listMessages" });
	span.addEvent("boundless.attach.messages.fetch");
	let messages = await client.listMessages(threadId, { limit: HISTORY_WINDOW_MESSAGES });
	const turns =
		typeof client.getContextDebug === "function"
			? await client
					.getContextDebug(threadId)
					.catch(() => [] as Awaited<ReturnType<typeof client.getContextDebug>>)
			: [];
	if (turns.length > 0) {
		messages = messages.map((message) => {
			if (message.role !== "assistant") return message;
			const messageTime = Date.parse(message.created_at);
			const turn = [...turns]
				.reverse()
				.find((candidate) => Date.parse(candidate.created_at) <= messageTime);
			if (!turn || ((turn.tokens_cache_read ?? 0) === 0 && (turn.tokens_cache_write ?? 0) === 0)) {
				return message;
			}
			let metadata: Record<string, unknown> = {};
			try {
				const parsed = JSON.parse(message.metadata ?? "null");
				if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) metadata = parsed;
			} catch {
				// Cache usage still renders when unrelated metadata is malformed.
			}
			return {
				...message,
				metadata: JSON.stringify({
					...metadata,
					cache_usage: {
						read: turn.tokens_cache_read ?? 0,
						write: turn.tokens_cache_write ?? 0,
					},
				}),
			};
		});
	}

	// Durable per-turn provenance (#392): fold fallback/failover annotations into
	// assistant metadata so they render with the history on first paint. Best-
	// effort; an older server without the endpoint leaves messages untouched.
	if (typeof client.getThreadProvenance === "function") {
		try {
			const [provenance, routing] = await Promise.all([
				client.getThreadProvenance(threadId),
				typeof client.getRoutingModels === "function"
					? client.getRoutingModels().catch(() => ({ models: [] }))
					: Promise.resolve({ models: [] }),
			]);
			const map = buildMessageProvenanceMap(
				messages,
				provenance.turns ?? [],
				buildSiteHostIndex(routing.models ?? []),
			);
			messages = annotateMessagesWithProvenance(messages, map);
		} catch {
			// Provenance is an annotation; losing it must not fail the attach.
		}
	}

	// The thread's requested model, kept apart from the serving model (#390).
	let requestedModelHint: string | null = null;
	if (typeof client.getThread === "function") {
		try {
			const thread = await client.getThread(threadId);
			requestedModelHint = thread?.model_hint ?? null;
		} catch {
			// Unreadable thread row: fall back to the serving model.
		}
	}

	// Scan for unpaired tool calls: a tool_use dispatched without a matching
	// tool_result. The id lives in the tool_use block of a tool_call row's
	// content (the row's tool_name column is empty); results carry it in their
	// tool_name column. See collectToolCallPairing for the full pairing rules.
	const { unpairedIds: pendingToolCallIds } = collectToolCallPairing(messages);
	params.onHistory?.(messages);

	logger.info("attach_flow_messages_scanned", {
		threadId,
		messageCount: messages.length,
		pendingToolCalls: pendingToolCallIds.length,
	});

	// Subscribe to thread
	logger.info("attach_flow_subscribe", { threadId });
	if (params.observe) client.subscribe(threadId, { observe: true });
	else client.subscribe(threadId);
	span.addEvent("boundless.attach.transport.subscribed");

	const { mcpFailures } = await configureSessionToolsInner(params, span);

	logger.info("attach_flow_complete", {
		threadId,
		messageCount: messages.length,
		pendingToolCalls: pendingToolCallIds.length,
		mcpFailures: mcpFailures.length,
	});

	// Most recent model to have produced a message in this thread. Messages
	// arrive in chronological order (newest-N window, ASC), so scan backwards
	// for the first non-null model_id.
	let lastUsedModelId: string | null = null;
	for (let i = messages.length - 1; i >= 0; i--) {
		if (messages[i].model_id) {
			lastUsedModelId = messages[i].model_id;
			break;
		}
	}

	return {
		messages,
		pendingToolCallIds,
		mcpFailures,
		lastUsedModelId,
		requestedModelHint,
	};
}

/** Session-level attach inputs: everything except the thread (#541 draft sessions). */
export type SessionToolParams = Omit<AttachParams, "threadId"> & { threadId?: string };

/**
 * The thread-independent half of attach: ensure MCP servers, build the tool
 * set, build the session prompt, and `session:configure` the client (#541).
 * `session:configure` is per connection, not per thread, and the daemon
 * re-delivers it on `thread:subscribe`, so a draft session configures here at
 * startup and only subscribes once its thread is materialized.
 */
export async function configureSessionTools(
	params: SessionToolParams,
): Promise<{ mcpFailures: Array<{ serverName: string; error: string }> }> {
	return withLessTelemetry(
		"boundless.transport.configure",
		{ "transport.kind": params.surface?.type === "acp" ? "acp" : "terminal" },
		(span) => configureSessionToolsInner(params, span),
	);
}

async function configureSessionToolsInner(
	params: SessionToolParams,
	span: { addEvent(name: string, attributes?: Record<string, string | number>): void },
): Promise<{ mcpFailures: Array<{ serverName: string; error: string }> }> {
	const {
		client,
		threadId = null,
		mcpManager,
		mcpConfigs,
		cwd,
		hostname,
		logger,
		confirmFn,
		shell,
		sandbox,
		injectContextFiles,
	} = params;

	// Ensure MCP servers
	const mcpFailures: Array<{ serverName: string; error: string }> = [];

	// The session's working directory is the MCP workspace root; a changed cwd
	// (ACP sessions share one manager) notifies running servers.
	await mcpManager.setRoots?.([cwd]);
	await mcpManager.ensureAllEnabled(mcpConfigs);
	span.addEvent("boundless.attach.mcp.ready", { server_count: mcpConfigs.length });

	// Collect failures from server states
	const allStates = mcpManager.getServerStates();
	for (const config of mcpConfigs) {
		const state = allStates.get(config.name);
		if (state && state.status === "failed" && state.error) {
			mcpFailures.push({
				serverName: config.name,
				error: state.error,
			});
		}
	}

	logger.info("attach_flow_mcp_ensured", {
		threadId,
		failureCount: mcpFailures.length,
	});

	// Build tool set
	logger.info("attach_flow_build_tools", { threadId });
	const mcpTools = mcpManager.getRunningTools();
	const toolSet = buildToolSet({
		hostname,
		mcpTools,
		confirmFn,
		boundUrl: client.getBaseUrl(),
		shell,
		mcpManager,
		sandbox,
		logger,
		contextFiles: injectContextFiles,
	});

	logger.info("attach_flow_tools_built", {
		threadId,
		toolCount: toolSet.tools.length,
	});

	// Configure tools on client
	logger.info("attach_flow_configure", { threadId });
	const sessionPromptOptions = {
		injectContextFiles: params.injectContextFiles,
		surface: params.surface,
	};
	const { systemPromptAddition, frozenSessionPrompt, legacySystemPromptAddition } =
		await buildSessionPrompt(cwd, hostname, {
			...sessionPromptOptions,
			mcpInstructions: mcpManager.getServerInstructions?.() ?? [],
		});

	span.addEvent("boundless.attach.tools.configured", { tool_count: toolSet.tools.length });
	client.configureTools(toolSet.tools, {
		systemPromptAddition,
		frozenSessionPrompt,
		legacySystemPromptAddition,
		satellite: satelliteIdentity(cwd, shell),
	});

	// Re-send session:configure when the MCP catalog changes (list_changed, an
	// OAuth grant completing). One subscription per manager: a re-attach
	// (thread switch, ACP session) replaces the previous one, matching the
	// client's single configured tool set.
	if (typeof mcpManager.onChange === "function") {
		liveConfigureSubscriptions.get(mcpManager)?.();
		liveConfigureSubscriptions.set(
			mcpManager,
			keepToolSetInSync(
				mcpManager,
				toolSet,
				{
					hostname,
					confirmFn,
					boundUrl: client.getBaseUrl(),
					shell,
					sandbox,
					logger,
					contextFiles: injectContextFiles,
				},
				(current) => {
					void buildSessionPrompt(cwd, hostname, {
						...sessionPromptOptions,
						mcpInstructions: mcpManager.getServerInstructions(),
					})
						.then((prompt) => {
							client.configureTools(current.tools, {
								systemPromptAddition: prompt.systemPromptAddition,
								frozenSessionPrompt: prompt.frozenSessionPrompt,
								legacySystemPromptAddition: prompt.legacySystemPromptAddition,
								satellite: satelliteIdentity(cwd, shell),
							});
							logger.info("attach_flow_tools_reconfigured", {
								threadId,
								toolCount: current.tools.length,
							});
						})
						.catch((error: unknown) => {
							logger.warn("attach_flow_tools_reconfigure_failed", {
								threadId,
								error: error instanceof Error ? error.message : String(error),
							});
						});
				},
			),
		);
	}

	logger.info("attach_flow_configured", { threadId, mcpFailures: mcpFailures.length });
	return { mcpFailures };
}

/**
 * The `session:configure` satellite identity (#547): the daemon names this
 * session `<basename(cwd)>@<host_name>` and lists its cwd, OS, and shell in
 * the live satellite roster.
 */
function satelliteIdentity(
	cwd: string,
	shell: ResolvedShell | undefined,
): { name: string; cwd: string; os: string; shell: string; features: string[] } {
	return {
		name: satelliteNameFromBasename(basename(cwd)),
		cwd,
		os: process.platform,
		shell: (shell ?? resolveShell(undefined)).kind,
		features: [...SATELLITE_FEATURES],
	};
}
