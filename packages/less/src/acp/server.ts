/**
 * ACP agent server for boundless (`boundless --acp`).
 *
 * Runs boundless as an Agent Client Protocol *agent* over stdio: an editor
 * (Zed, etc.) spawns `boundless --acp` as a subprocess and drives bound as its
 * backend agent. The bound daemon (reached over the shared {@link BoundClient}
 * WebSocket) provides inference, memory, and model routing; the existing
 * boundless file/shell/MCP tools execute locally on the editor's host, which is
 * exactly where ACP expects tool side effects to land.
 *
 * stdout is the JSON-RPC channel — the caller MUST ensure nothing else writes
 * to stdout once this server is running. All diagnostics go through the file
 * {@link AppLogger}.
 */

import {
	type AgentApp,
	type AgentContext,
	type AuthenticateResponse,
	agent as acpAgent,
	type CancelNotification,
	type CloseSessionRequest,
	type CloseSessionResponse,
	type Implementation,
	type InitializeRequest,
	type InitializeResponse,
	type ListSessionsRequest,
	type ListSessionsResponse,
	type LoadSessionRequest,
	type LoadSessionResponse,
	type McpServer,
	methods,
	type NewSessionRequest,
	type NewSessionResponse,
	PROTOCOL_VERSION,
	type PromptRequest,
	type PromptResponse,
	RequestError,
	type SessionConfigOption,
	type SetSessionConfigOptionRequest,
	type SetSessionConfigOptionResponse,
} from "@agentclientprotocol/sdk";
import { BoundClient, sortClusterModelsById } from "@bound/client";
import { getBuildInfo } from "@bound/shared";
import type { McpServerConfig } from "../config";
import { acquireLock, releaseLock } from "../lockfile";
import type { AppLogger } from "../logging";
import { McpServerManager } from "../mcp/manager";
import { defaultLessMcpAuthPath } from "../mcp/oauth";
import { HISTORY_WINDOW_MESSAGES, performAttach } from "../session/attach";
import {
	createInstalledBuildCheck,
	type InstalledBuildCheck,
	toDaemonBuild,
} from "../session/installed-build";
import { collectToolCallPairing, parseContentBlocks } from "../session/tool-call-pairing";
import { UpgradeReexecGate } from "../session/upgrade-reexec";
import { buildToolSet, keepToolSetInSync } from "../tools/registry";
import type { ResolvedSandboxConfig } from "../tools/sandbox-policy";
import { isDaemonShellToolName, isLiveShellToolName, type ResolvedShell } from "../tools/shell";
import { toolResultText } from "../tui/util/tool-result-inspect";
import { messageToSessionUpdate, promptToContent } from "./mapping";
import { acpMcpServersToConfigs, mergeMcpConfigs } from "./mcp-config";
import {
	DEFAULT_MODE_ID,
	isSessionModeId,
	MODE_CONFIG_ID,
	modeConfigOption,
	type SessionModeId,
} from "./modes";
import type { AcpResumeSession, AcpResumeState } from "./resume-state";
import { type AcpClientConn, AcpSession } from "./session";
import { listRememberedLocalSessions, rememberLocalSession } from "./session-registry";
import {
	OFFLOAD_READ_TIMEOUT_MS,
	printedJsonArray,
	resolveShellOutput,
	resultWrittenAt,
} from "./shell-output";
import { type AcpStdio, AcpWire, processStdio } from "./wire";

export interface BoundAcpAgentOptions {
	client: BoundClient;
	conn: AcpClientConn;
	mcpManager: McpServerManager;
	mcpConfigs: McpServerConfig[];
	configDir: string;
	hostname: string;
	shell: ResolvedShell;
	sandbox: ResolvedSandboxConfig;
	logger: AppLogger;
	/** Model alias to send with prompts, or null for the cluster default. */
	modelId: string | null;
	/** Clock for the load-time read allowance. */
	now?: () => number;
	/** Context files to inject into the per-session system prompt. */
	contextFiles?: string[];
	/** Thread IDs this server has acquired locks for (released on close). */
	lockedThreads?: Set<string>;
	/** Called when the number of daemon tool calls in flight changes. */
	onActivity?: () => void;
}

/** Internal per-session bookkeeping held by the agent. */
interface SessionEntry {
	session: AcpSession;
	clientToolNames: Set<string>;
	modelId: string | null;
	modeId: SessionModeId;
	cwd: string;
	mcpServers: McpServer[];
	/** Stops keeping this session's tool handlers in sync with the MCP catalog. */
	stopToolSync?: () => void;
}

/** The most one session load waits, in total, on saved outputs that never arrive. */
const LOAD_STALL_LIMIT_MS = 30_000;
const MODEL_CONFIG_ID = "model";

const DEFAULT_CLIENT_INFO: Implementation = {
	name: "unknown",
	version: "0.0.0",
};

/**
 * Implements the ACP agent methods, bridging to a bound daemon. One instance
 * owns the shared {@link BoundClient} and a map of live sessions, and routes
 * WebSocket events to the right session by thread id. {@link createBoundAcpApp}
 * registers these methods as typed handlers on an SDK agent app.
 */
export class BoundAcpAgent {
	private readonly opts: BoundAcpAgentOptions;
	private readonly sessions = new Map<string, SessionEntry>();
	private readonly lockedThreads: Set<string>;
	/** Threads whose subscription the daemon dropped on eviction (#695). */
	private readonly evictedThreads = new Set<string>();
	private routingInstalled = false;
	private clientInfo?: Implementation | null = null;
	/** The editor's last `initialize`, replayed by an upgrade replacement (#816). */
	private initializeParams: InitializeRequest | null = null;
	private activeToolCalls = 0;

	constructor(opts: BoundAcpAgentOptions) {
		this.opts = opts;
		this.lockedThreads = opts.lockedThreads ?? new Set();
		this.installEventRouting();
	}

	async initialize(params: InitializeRequest): Promise<InitializeResponse> {
		this.clientInfo = params.clientInfo;
		this.initializeParams = params;
		const { commitHash } = getBuildInfo();
		return {
			protocolVersion: PROTOCOL_VERSION,
			agentInfo: { name: "boundless", version: commitHash },
			agentCapabilities: {
				loadSession: true,
				sessionCapabilities: {
					close: {},
					list: {},
				},
				promptCapabilities: {
					image: true,
					audio: false,
					embeddedContext: true,
				},
			},
			authMethods: [],
		};
	}

	async authenticate(_params: unknown): Promise<AuthenticateResponse> {
		// boundless trusts the local bound daemon; no auth methods are advertised.
		return {};
	}

	async newSession(params: NewSessionRequest): Promise<NewSessionResponse> {
		const thread = await this.opts.client.createThread({ interface: "boundless" });
		const threadId = thread.id;
		const entry = await this.attachAndRegister(threadId, params.cwd, params.mcpServers);
		return {
			sessionId: threadId,
			configOptions: await this.sessionConfigOptions(entry),
		};
	}

	async loadSession(params: LoadSessionRequest): Promise<LoadSessionResponse> {
		const threadId = params.sessionId;
		// Validate the thread exists before attaching; a missing thread is a
		// client error, surfaced as a JSON-RPC resource-not-found.
		try {
			await this.opts.client.getThread(threadId);
		} catch (error) {
			this.opts.logger.warn("acp_load_session_unknown_thread", {
				threadId,
				error: error instanceof Error ? error.message : String(error),
			});
			throw RequestError.resourceNotFound(threadId);
		}
		const entry = await this.attachAndRegister(threadId, params.cwd, params.mcpServers);
		// Replay history so the editor can render the prior conversation.
		const messages = await this.opts.client.listMessages(threadId, {
			limit: HISTORY_WINDOW_MESSAGES,
		});
		// A tool_use whose id has no matching tool_result was dispatched but never
		// completed (interrupted turn); pass the resolved set so replay marks those
		// calls failed rather than falsely completed.
		const { resolvedByCall } = collectToolCallPairing(messages);
		// GPT-5.x (Responses API) numbers tool calls per request (call_1, call_2)
		// and resets per turn, so replaying the whole transcript in one pass would
		// collide reused ids — the editor keys tool calls by toolCallId for the
		// session, so a second `call_1` reads as an update to the first and never
		// renders. Namespace each tool round with an incrementing salt; tool_result
		// rows inherit the salt of the tool_call they follow (invariant #7: a
		// tool_result row immediately follows its originating tool_call row), so the
		// pairing survives. Anthropic ids are already unique; salting them is inert.
		let toolRoundSalt = 0;
		// Call id -> tool name, to hydrate offloaded shell results.
		const toolNames = new Map<string, string>();
		// Saved outputs are read one at a time, so stalled reads share one allowance.
		const now = this.opts.now ?? Date.now;
		let stalledMs = 0;
		// A round's rows are written after its tools ran, so the call began after the
		// loop's previous row. User rows do not count: one can be queued mid-call.
		let lastLoopRowAt = messages[0]?.role === "tool_call" ? undefined : messages[0]?.created_at;
		let startedAfter: string | undefined;
		for (let message of messages) {
			if (message.role === "tool_call") startedAfter = lastLoopRowAt;
			if (["assistant", "tool_call", "tool_result"].includes(message.role)) {
				lastLoopRowAt = message.created_at;
			}
			if (message.role === "tool_call") {
				toolRoundSalt += 1;
				for (const block of parseContentBlocks(message.content) ?? []) {
					if (block.type === "tool_use") toolNames.set(block.id, block.name);
				}
			}
			const shellName = toolNames.get(message.tool_name ?? "");
			if (message.role === "tool_result" && shellName && isLiveShellToolName(shellName)) {
				const printed = printedJsonArray(message.content);
				const text = printed ?? toolResultText(message);
				const started = now();
				const full = await resolveShellOutput(
					text,
					isDaemonShellToolName(shellName)
						? {
								kind: "daemon",
								threadId,
								callId: message.tool_name ?? "",
								client: this.opts.client,
								timeoutMs: Math.min(OFFLOAD_READ_TIMEOUT_MS, LOAD_STALL_LIMIT_MS - stalledMs),
								resultAt: resultWrittenAt(message),
								startedAfter,
							}
						: { kind: "local" },
				);
				// An unreadable output comes back as the pointer plus a note.
				if (full !== text && full.startsWith(text)) stalledMs += now() - started;
				if (printed !== null || full !== text) {
					// A block of its own, so restored JSON output is not read as blocks.
					message = { ...message, content: JSON.stringify([{ type: "text", text: full }]) };
				}
			}
			for (const update of messageToSessionUpdate(
				message,
				resolvedByCall.get(message.id),
				toolRoundSalt,
			)) {
				await this.opts.conn.sessionUpdate({ sessionId: threadId, update });
			}
		}
		return { configOptions: await this.sessionConfigOptions(entry) };
	}

	async listSessions(params: ListSessionsRequest): Promise<ListSessionsResponse> {
		const remembered = listRememberedLocalSessions(this.opts.configDir);
		const rememberedById = new Map(
			remembered
				.filter((record) => !params.cwd || record.cwd === params.cwd)
				.map((record) => [record.sessionId, record]),
		);
		if (rememberedById.size === 0) return { sessions: [] };

		const threads = await this.opts.client.listThreads({ includeEmpty: true });
		const sessions = threads
			.filter((thread) => rememberedById.has(thread.id))
			.map((thread) => {
				const record = rememberedById.get(thread.id);
				if (!record) throw new Error("missing remembered ACP session");
				return {
					sessionId: thread.id,
					cwd: record.cwd,
					title: thread.title,
					updatedAt: thread.last_message_at ?? thread.modified_at ?? record.updatedAt,
				};
			});

		const offset = params.cursor ? Number.parseInt(params.cursor, 10) : 0;
		const start = Number.isFinite(offset) && offset > 0 ? offset : 0;
		const pageSize = 100;
		const page = sessions.slice(start, start + pageSize);
		const nextOffset = start + pageSize;
		return {
			sessions: page,
			...(nextOffset < sessions.length ? { nextCursor: String(nextOffset) } : {}),
		};
	}

	async prompt(params: PromptRequest): Promise<PromptResponse> {
		const entry = this.sessions.get(params.sessionId);
		if (!entry) {
			throw RequestError.invalidParams(undefined, `Unknown session: ${params.sessionId}`);
		}
		const content = promptToContent(params.prompt);
		// A newer boundless session with this satellite ref took the thread
		// (#695). Prompting again takes it back: the subscribe re-records this
		// connection's affinity and evicts the other session.
		if (this.evictedThreads.delete(params.sessionId)) {
			this.opts.client.subscribe(params.sessionId);
		}
		return entry.session.runPrompt(content);
	}

	async cancel(params: CancelNotification): Promise<void> {
		const entry = this.sessions.get(params.sessionId);
		if (entry) {
			await entry.session.cancel();
		}
	}

	async closeSession(params: CloseSessionRequest): Promise<CloseSessionResponse> {
		await this.closeAndReleaseSession(params.sessionId);
		return {};
	}

	async setSessionConfigOption(
		params: SetSessionConfigOptionRequest,
	): Promise<SetSessionConfigOptionResponse> {
		const entry = this.sessions.get(params.sessionId);
		if (!entry) {
			throw RequestError.invalidParams(undefined, `Unknown session: ${params.sessionId}`);
		}
		if (typeof params.value !== "string") {
			throw RequestError.invalidParams(undefined, `Unknown config value: ${params.configId}`);
		}

		if (params.configId === MODEL_CONFIG_ID) {
			const models = await this.opts.client.listModels();
			const allowed = new Set(models.models.map((model) => model.id));
			if (!allowed.has(params.value)) {
				throw RequestError.invalidParams(undefined, `Unknown model: ${params.value}`);
			}
			entry.modelId = params.value;
			entry.session.setModelId(params.value);
			return { configOptions: await this.sessionConfigOptionsWithModels(models, entry) };
		}

		if (params.configId === MODE_CONFIG_ID) {
			if (!isSessionModeId(params.value)) {
				throw RequestError.invalidParams(undefined, `Unknown mode: ${params.value}`);
			}
			entry.modeId = params.value;
			entry.session.setMode(params.value);
			return { configOptions: await this.sessionConfigOptions(entry) };
		}

		throw RequestError.invalidParams(undefined, `Unknown config option: ${params.configId}`);
	}

	/** Whether a daemon tool call is executing locally. */
	get toolCallsActive(): boolean {
		return this.activeToolCalls > 0;
	}

	/** The state an upgrade replacement needs to keep serving this editor (#816). */
	exportResumeState(pendingInput: string): AcpResumeState {
		return {
			version: 1,
			initialize: this.initializeParams,
			sessions: [...this.sessions.entries()].map(([sessionId, entry]) => ({
				sessionId,
				cwd: entry.cwd,
				mcpServers: entry.mcpServers,
				modelId: entry.modelId,
				modeId: entry.modeId,
			})),
			pendingInput,
		};
	}

	/**
	 * Re-attach sessions an earlier process served, without replaying history
	 * (the editor already shows it). Throws naming the session that failed.
	 */
	async restoreSessions(sessions: readonly AcpResumeSession[]): Promise<void> {
		for (const saved of sessions) {
			let entry: SessionEntry;
			try {
				entry = await this.attachAndRegister(saved.sessionId, saved.cwd, saved.mcpServers);
			} catch (error) {
				throw new Error(
					`cannot restore ACP session ${saved.sessionId}: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
			entry.modelId = saved.modelId;
			entry.session.setModelId(saved.modelId);
			entry.modeId = saved.modeId;
			entry.session.setMode(saved.modeId);
		}
	}

	/**
	 * Release what the replacement process takes over: thread locks, MCP server
	 * processes, and the daemon connection. Sessions stay open for the editor.
	 */
	async prepareForHandoff(): Promise<void> {
		for (const entry of this.sessions.values()) entry.stopToolSync?.();
		for (const threadId of this.lockedThreads) releaseLock(this.opts.configDir, threadId);
		this.lockedThreads.clear();
		await this.opts.mcpManager.terminateAll();
		this.opts.client.disconnect();
	}

	/** Releases all session resources. Called on connection close. */
	async dispose(): Promise<void> {
		for (const threadId of this.lockedThreads) {
			releaseLock(this.opts.configDir, threadId);
		}
		this.lockedThreads.clear();
		await this.opts.mcpManager.terminateAll();
		this.opts.client.disconnect();
	}

	/**
	 * Brings up MCP servers for the session cwd, builds the boundless tool set,
	 * configures it on the shared client, acquires the per-thread lock, and
	 * registers the AcpSession. Shared by newSession and loadSession.
	 */
	private async attachAndRegister(
		threadId: string,
		cwd: string,
		mcpServers?: McpServer[],
	): Promise<SessionEntry> {
		this.opts.client.subscribe(threadId);

		// Merge any MCP servers the ACP client passed at session init/resume into
		// boundless's own config-file servers. The config-file entry wins on a name
		// collision (it's the operator's explicit local choice and may carry secrets
		// in env that a session param should not silently shadow).
		let mcpConfigs = this.opts.mcpConfigs;
		if (mcpServers && mcpServers.length > 0) {
			const { configs, warnings } = acpMcpServersToConfigs(mcpServers);
			for (const warning of warnings) {
				this.opts.logger.warn("acp_mcp_server_conversion", {
					threadId,
					name: warning.name,
					mapped: warning.mapped,
					reason: warning.reason,
				});
			}
			const { merged, collisions } = mergeMcpConfigs(this.opts.mcpConfigs, configs);
			if (collisions.length > 0) {
				this.opts.logger.warn("acp_mcp_server_name_collision", {
					threadId,
					collisions,
					note: "config-file server kept; ACP-passed server of the same name ignored",
				});
			}
			mcpConfigs = merged;
		}

		const attachResult = await performAttach({
			client: this.opts.client,
			threadId,
			mcpManager: this.opts.mcpManager,
			mcpConfigs,
			cwd,
			hostname: this.opts.hostname,
			logger: this.opts.logger,
			injectContextFiles: this.opts.contextFiles,
			shell: this.opts.shell,
			sandbox: this.opts.sandbox,
			surface: { type: "acp", clientInfo: this.clientInfo ?? DEFAULT_CLIENT_INFO },
		});

		// Resume the thread on the model it last used — the agent is the source
		// of truth for session config during resumption, so the load/new response
		// advertises this as the model option's currentValue. Adopt only aliases
		// still in the daemon's roster: prompting on a retired alias would fail
		// daemon-side, so an unknown model falls back to the configured one.
		let modelId = this.opts.modelId;
		if (attachResult.lastUsedModelId) {
			try {
				const models = await this.opts.client.listModels();
				if (models.models.some((model) => model.id === attachResult.lastUsedModelId)) {
					modelId = attachResult.lastUsedModelId;
				}
			} catch (error) {
				this.opts.logger.warn("acp_model_adoption_roster_unavailable", {
					threadId,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}

		// Rebuild the tool set/handlers against THIS session's cwd. performAttach
		// configures tools on the wire; we additionally need the local handler
		// map and the client-tool name set for permission gating + execution.
		const mcpTools = this.opts.mcpManager.getRunningTools();
		const toolSet = buildToolSet({
			hostname: this.opts.hostname,
			mcpTools,
			boundUrl: this.opts.client.getBaseUrl(),
			shell: this.opts.shell,
			mcpManager: this.opts.mcpManager,
			sandbox: this.opts.sandbox,
			logger: this.opts.logger,
			contextFiles: this.opts.contextFiles,
		});
		const clientToolNames = new Set(toolSet.tools.map((t) => t.function.name));
		const stopToolSync = keepToolSetInSync(
			this.opts.mcpManager,
			toolSet,
			{
				hostname: this.opts.hostname,
				boundUrl: this.opts.client.getBaseUrl(),
				shell: this.opts.shell,
				sandbox: this.opts.sandbox,
				logger: this.opts.logger,
				contextFiles: this.opts.contextFiles,
			},
			(current) => {
				clientToolNames.clear();
				for (const tool of current.tools) clientToolNames.add(tool.function.name);
			},
		);

		try {
			acquireLock(this.opts.configDir, threadId, cwd);
			this.lockedThreads.add(threadId);
		} catch (error) {
			// A lock conflict is non-fatal: the session still works, but we log it
			// so concurrent attaches from the same cwd are diagnosable.
			this.opts.logger.warn("acp_lock_conflict", {
				threadId,
				error: error instanceof Error ? error.message : String(error),
			});
		}
		rememberLocalSession(this.opts.configDir, threadId, cwd);

		const session = new AcpSession({
			sessionId: threadId,
			cwd,
			hostname: this.opts.hostname,
			shell: this.opts.shell,
			conn: this.opts.conn,
			client: this.opts.client,
			toolHandlers: toolSet.handlers,
			clientToolNames,
			modelId,
			logger: this.opts.logger,
			sandbox: this.opts.sandbox,
			approvalRequired: toolSet.approvalRequired,
		});
		const entry: SessionEntry = {
			session,
			clientToolNames,
			modelId,
			modeId: DEFAULT_MODE_ID,
			cwd,
			mcpServers: mcpServers ?? [],
			stopToolSync,
		};
		this.sessions.set(threadId, entry);
		return entry;
	}

	private async modelConfigOptions(currentModelId: string | null): Promise<SessionConfigOption[]> {
		try {
			return this.modelConfigOptionsFromResponse(
				await this.opts.client.listModels(),
				currentModelId,
			);
		} catch (error) {
			this.opts.logger.warn("acp_list_models_failed", {
				error: error instanceof Error ? error.message : String(error),
			});
			return [];
		}
	}

	private modelConfigOptionsFromResponse(
		models: Awaited<ReturnType<BoundClient["listModels"]>>,
		currentModelId: string | null,
	): SessionConfigOption[] {
		if (models.models.length === 0) return [];
		const currentValue =
			currentModelId && models.models.some((model) => model.id === currentModelId)
				? currentModelId
				: models.default;
		return [
			{
				id: MODEL_CONFIG_ID,
				name: "Model",
				description: "Model to use for new turns in this session.",
				category: "model",
				type: "select",
				currentValue,
				// Show the catalog display name (`Gemini 4 Neon`), never the internal id,
				// as the web UI and TUI picker do (#423). The id stays the option value —
				// the selection and routing key — and rides in the description so
				// same-named entries stay distinguishable. Older servers omit
				// display_name; fall back to the id.
				options: sortClusterModelsById(models.models).map((model) => ({
					value: model.id,
					name: model.display_name || model.id,
					description:
						model.display_name && model.display_name !== model.id
							? `${model.id} · ${model.provider} via ${model.host}`
							: `${model.provider} via ${model.host}`,
				})),
			},
		];
	}

	/**
	 * The full config-option set advertised for a session: the model selector
	 * (sourced from the daemon) followed by the mode selector (a static set
	 * defined in `./modes`). Model listing failures degrade to an empty model
	 * block, but the mode option is always present.
	 */
	private async sessionConfigOptions(entry: SessionEntry): Promise<SessionConfigOption[]> {
		const modelOptions = await this.modelConfigOptions(entry.modelId);
		return [...modelOptions, modeConfigOption(entry.modeId)];
	}

	/** Like {@link sessionConfigOptions} but reuses an already-fetched model list. */
	private sessionConfigOptionsWithModels(
		models: Awaited<ReturnType<BoundClient["listModels"]>>,
		entry: SessionEntry,
	): SessionConfigOption[] {
		return [
			...this.modelConfigOptionsFromResponse(models, entry.modelId),
			modeConfigOption(entry.modeId),
		];
	}

	private async closeAndReleaseSession(threadId: string): Promise<void> {
		const entry = this.sessions.get(threadId);
		if (entry) {
			entry.stopToolSync?.();
			await entry.session.close();
			this.sessions.delete(threadId);
		}
		if (this.lockedThreads.delete(threadId)) {
			releaseLock(this.opts.configDir, threadId);
		}
		this.opts.client.unsubscribe(threadId);
	}

	/**
	 * Wires the shared client's events to the right session by thread id. The
	 * client tool handler is registered once and dispatches to the owning
	 * session; unknown threads are ignored (no active session).
	 */
	private installEventRouting(): void {
		if (this.routingInstalled) return;
		this.routingInstalled = true;

		this.opts.client.on("stream:chunk", (data) => {
			const entry = this.sessions.get(data.thread_id);
			if (entry) void entry.session.handleStreamChunk(data.chunk, data.messages);
		});

		this.opts.client.on("thread:status", (data) => {
			const entry = this.sessions.get(data.thread_id);
			if (entry) entry.session.handleThreadStatus(data.active);
		});

		this.opts.client.on("tool:cancel", ({ callId, threadId, reason, entryId }) => {
			this.sessions.get(threadId)?.session.handleToolCancel(callId, reason, entryId);
		});

		// Daemon-run shell calls (#655). Aux threads have no session here.
		this.opts.client.on("tool:started", (data) => {
			this.sessions.get(data.thread_id)?.session.handleToolStarted(data);
		});
		this.opts.client.on("tool:output", (data) => {
			this.sessions.get(data.thread_id)?.session.handleToolOutput(data);
		});
		this.opts.client.on("background:count", (data) => {
			void this.sessions.get(data.thread_id)?.session.handleBackgroundCount();
		});
		this.opts.client.on("connection:state", (state) => {
			if (state !== "connected") return;
			for (const entry of this.sessions.values()) void entry.session.recoverShellCards();
		});

		// #695: the daemon dropped this connection's subscription because a newer
		// boundless session with the same satellite ref attached. No idle status
		// will reach us, so fail the in-flight prompt now instead of hanging.
		this.opts.client.on("session:evicted", (data) => {
			const entry = this.sessions.get(data.thread_id);
			if (!entry) return;
			this.evictedThreads.add(data.thread_id);
			entry.session.handleEvicted();
		});

		// Daemon alerts (`role: "alert"`) carry inference timeouts and
		// non-retryable LLM errors. They are broadcast as messages, NOT over the
		// response stream, so without this the editor never sees them and a failed
		// turn looks like a silent success. Route them to the session, which
		// surfaces the text and fails the prompt when the turn produced no output.
		this.opts.client.on("message:created", (msg) => {
			const entry = this.sessions.get(msg.thread_id);
			if (!entry) return;
			entry.session.noteMessage(msg.created_at);
			if (msg.role === "alert") {
				const text = typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content);
				entry.session.handleAlert(text, msg.turn_messages);
				return;
			}
			// Daemon-side (native) tool results never cross the response stream —
			// they are persisted as `tool_result` rows and broadcast here. The row's
			// `tool_name` holds the originating tool-call id (agent loop sets it to
			// `toolCall.id`), which pairs the result to the open ACP tool call so the
			// editor sees the output, not just an empty completion. Client tools
			// (`boundless_*`) report through the dispatch path and are filtered out
			// inside `handleToolResultMessage`.
			if (msg.role === "tool_result" && msg.tool_name) {
				const content = typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content);
				entry.session.handleToolResultMessage(msg.tool_name, content, msg.exit_code, msg);
			}
		});

		this.opts.client.onToolCall(async (call, signal) => {
			const entry = this.sessions.get(call.thread_id);
			if (!entry) {
				return {
					call_id: call.call_id,
					thread_id: call.thread_id,
					content: [{ type: "text", text: "No active ACP session for this thread" }],
					is_error: true,
				};
			}
			this.activeToolCalls++;
			this.opts.onActivity?.();
			try {
				return await entry.session.handleToolCall(call, signal);
			} finally {
				this.activeToolCalls--;
				this.opts.onActivity?.();
			}
		});
	}
}

export interface RunAcpServerOptions {
	url: string;
	configDir: string;
	mcpConfigs: McpServerConfig[];
	hostname: string;
	shell: ResolvedShell;
	sandbox: ResolvedSandboxConfig;
	logger: AppLogger;
	modelId: string | null;
	contextFiles?: string[];
	/** State handed over by the process this one replaced after an upgrade (#816). */
	resume?: AcpResumeState | null;
	/** Re-exec onto the upgraded build; resolves only when a supervisor ran the replacement. */
	reexec: (state: AcpResumeState) => Promise<number>;
}

/** Adapts an SDK agent-side peer context to the calls an {@link AcpSession} makes. */
function clientConnFromContext(ctx: AgentContext): AcpClientConn {
	return {
		sessionUpdate: (params) => ctx.notify(methods.client.session.update, params),
		requestPermission: (params, options) =>
			ctx.request(methods.client.session.requestPermission, params, options),
	};
}

/**
 * Builds the SDK agent app that serves a {@link BoundAcpAgent}. The agent is
 * constructed per connection in `onConnect` (which runs before the first inbound
 * message) so it holds that connection's client context.
 */
export function createBoundAcpApp(makeAgent: (conn: AcpClientConn) => BoundAcpAgent): AgentApp {
	let bound: BoundAcpAgent | undefined;
	const current = (): BoundAcpAgent => {
		if (!bound) throw RequestError.internalError(undefined, "ACP agent is not connected");
		return bound;
	};
	return acpAgent({ name: "boundless" })
		.onConnect((connection) => {
			bound = makeAgent(clientConnFromContext(connection.client));
		})
		.onRequest(methods.agent.initialize, ({ params }) => current().initialize(params))
		.onRequest(methods.agent.authenticate, ({ params }) => current().authenticate(params))
		.onRequest(methods.agent.session.new, ({ params }) => current().newSession(params))
		.onRequest(methods.agent.session.load, ({ params }) => current().loadSession(params))
		.onRequest(methods.agent.session.list, ({ params }) => current().listSessions(params))
		.onRequest(methods.agent.session.prompt, ({ params }) => current().prompt(params))
		.onRequest(methods.agent.session.close, ({ params }) => current().closeSession(params))
		.onRequest(methods.agent.session.setConfigOption, ({ params }) =>
			current().setSessionConfigOption(params),
		)
		.onNotification(methods.agent.session.cancel, ({ params }) => current().cancel(params));
}

interface ServeAcpOptions {
	stdio: AcpStdio;
	agent: Omit<BoundAcpAgentOptions, "conn" | "onActivity">;
	resume?: AcpResumeState | null;
	reexec: (state: AcpResumeState) => Promise<number>;
	/** Waits for the installed binary to report the daemon's build (#814). */
	awaitInstalledBuild?: InstalledBuildCheck;
	stderr?: (text: string) => void;
}

const RESUME_INITIALIZE_ID = "boundless-resume-initialize";

/**
 * Serves the ACP agent over `stdio` until the editor closes it (resolves null)
 * or the process handed off to an upgraded build on the supervisor path
 * (resolves with the exit code). After `daemon:version_changed`, once no editor
 * request and no daemon tool call is in flight and the installed binary
 * reports the new build, it stops reading stdin, flushes every response, and
 * re-execs with the editor's sessions in the resume state (#816). With
 * `resume`, it replays the saved `initialize` internally and re-attaches the
 * sessions before reading stdin, so the editor never repeats `initialize`.
 */
async function serveAcp(opts: ServeAcpOptions): Promise<number | null> {
	const { client, logger } = opts.agent;
	const stderr = opts.stderr ?? ((text: string) => void process.stderr.write(text));
	let agent: BoundAcpAgent | undefined;
	let gate: UpgradeReexecGate | undefined;
	const syncGate = () => gate?.setTurnActive(wire.busy || (agent?.toolCallsActive ?? false));
	const wire = new AcpWire({
		stdio: opts.stdio,
		onActivity: syncGate,
		onInvalidLine: (error) => logger.warn("acp_invalid_input_line", { error }),
	});
	const app = createBoundAcpApp((conn): BoundAcpAgent => {
		agent = new BoundAcpAgent({ ...opts.agent, conn, onActivity: syncGate });
		return agent;
	});
	const connection = app.connect(wire.stream);

	let finishReexec: (code: number) => void = () => {};
	const reexecDone = new Promise<number>((resolve) => {
		finishReexec = resolve;
	});
	const handOff = async () => {
		try {
			const pending = await wire.handOff();
			if (!agent) throw new Error("ACP agent is not connected");
			const state = agent.exportResumeState(Buffer.from(pending).toString("base64"));
			await agent.prepareForHandoff();
			logger.info("acp_upgrade_reexec", { sessions: state.sessions.length });
			finishReexec(await opts.reexec(state));
		} catch (error) {
			stderr(
				`boundless: restarting the ACP agent onto the upgraded build failed (${error instanceof Error ? error.message : String(error)}); restart the agent from the editor.\n`,
			);
			finishReexec(1);
		}
	};
	gate = new UpgradeReexecGate(() => void handOff(), {
		awaitInstalledBuild: opts.awaitInstalledBuild ?? createInstalledBuildCheck(),
		onStale: (build) => {
			logger.warn("acp_upgrade_binary_stale", {
				daemonVersion: build.version,
				daemonCommit: build.commit_hash,
				execPath: process.execPath,
			});
			stderr(
				`boundless: the daemon is on ${build.version} (${build.commit_hash}) but the installed boundless never reported that build; staying on the running build.\n`,
			);
		},
	});
	syncGate();
	const onDaemonUpgraded = (change: { current?: { version?: string; commit_hash?: string } }) => {
		logger.info("acp_daemon_upgraded", { version: change.current?.version });
		gate?.noteDaemonUpgraded(toDaemonBuild(change.current));
	};
	client.on("daemon:version_changed", onDaemonUpgraded);

	try {
		if (opts.resume) {
			const { initialize, sessions, pendingInput } = opts.resume;
			if (initialize) {
				const response = await wire.requestInternally({
					jsonrpc: "2.0",
					id: RESUME_INITIALIZE_ID,
					method: methods.agent.initialize,
					params: initialize,
				});
				if ("error" in response) {
					throw new Error(`replaying initialize failed: ${JSON.stringify(response.error)}`);
				}
			}
			if (!agent) throw new Error("ACP agent is not connected");
			await agent.restoreSessions(sessions);
			logger.info("acp_resumed_after_upgrade", { sessions: sessions.length });
			wire.startReading(new Uint8Array(Buffer.from(pendingInput, "base64")));
		} else {
			wire.startReading();
		}
		const outcome = await Promise.race([connection.closed.then(() => null), reexecDone]);
		if (outcome === null) await agent?.dispose();
		return outcome;
	} finally {
		gate.dispose();
		client.off("daemon:version_changed", onDaemonUpgraded);
	}
}

/**
 * Entry point for `boundless --acp`. Connects the shared BoundClient and
 * serves the editor over stdio (see {@link serveAcp}). Resolves null once the
 * connection closes, or with an exit code after a supervised upgrade restart.
 *
 * stdout is the JSON-RPC channel: this function must run before any other code
 * writes to stdout, and the caller must not render a TUI in this mode.
 */
export async function runAcpServer(opts: RunAcpServerOptions): Promise<number | null> {
	const client = new BoundClient(opts.url);
	client.connect();

	// stdout is the JSON-RPC channel, so authorization URLs go to the log and
	// stderr (editors surface agent stderr in their logs).
	const mcpManager = new McpServerManager(opts.logger, {
		authStorePath: defaultLessMcpAuthPath(opts.configDir),
		onAuthorizationUrl: (serverName, url) => {
			process.stderr.write(
				`MCP server '${serverName}' needs authorization. Open this URL to continue:\n  ${url}\n`,
			);
		},
	});

	opts.logger.info("acp_server_started", { url: opts.url, resumed: Boolean(opts.resume) });
	const outcome = await serveAcp({
		stdio: processStdio(),
		agent: {
			client,
			mcpManager,
			mcpConfigs: opts.mcpConfigs,
			configDir: opts.configDir,
			hostname: opts.hostname,
			shell: opts.shell,
			sandbox: opts.sandbox,
			logger: opts.logger,
			modelId: opts.modelId,
			contextFiles: opts.contextFiles,
		},
		resume: opts.resume ?? null,
		reexec: opts.reexec,
	});
	opts.logger.info("acp_server_closed", { exitCode: outcome });
	return outcome;
}
