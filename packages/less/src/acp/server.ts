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

import { Readable, Writable } from "node:stream";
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
	ndJsonStream,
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
import { collectToolCallPairing } from "../session/tool-call-pairing";
import { buildToolSet, keepToolSetInSync } from "../tools/registry";
import type { ResolvedSandboxConfig } from "../tools/sandbox-policy";
import type { ResolvedShell } from "../tools/shell";
import { messageToSessionUpdate, promptToContent } from "./mapping";
import { acpMcpServersToConfigs, mergeMcpConfigs } from "./mcp-config";
import {
	DEFAULT_MODE_ID,
	isSessionModeId,
	MODE_CONFIG_ID,
	modeConfigOption,
	type SessionModeId,
} from "./modes";
import { type AcpClientConn, AcpSession } from "./session";
import { listRememberedLocalSessions, rememberLocalSession } from "./session-registry";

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
	/** Context files to inject into the per-session system prompt. */
	contextFiles?: string[];
	/** Thread IDs this server has acquired locks for (released on close). */
	lockedThreads?: Set<string>;
}

/** Internal per-session bookkeeping held by the agent. */
interface SessionEntry {
	session: AcpSession;
	clientToolNames: Set<string>;
	modelId: string | null;
	modeId: SessionModeId;
	/** Stops keeping this session's tool handlers in sync with the MCP catalog. */
	stopToolSync?: () => void;
}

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

	constructor(opts: BoundAcpAgentOptions) {
		this.opts = opts;
		this.lockedThreads = opts.lockedThreads ?? new Set();
		this.installEventRouting();
	}

	async initialize(params: InitializeRequest): Promise<InitializeResponse> {
		this.clientInfo = params.clientInfo;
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
		for (const message of messages) {
			if (message.role === "tool_call") toolRoundSalt += 1;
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
		});
		const entry: SessionEntry = {
			session,
			clientToolNames,
			modelId,
			modeId: DEFAULT_MODE_ID,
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
			if (entry) void entry.session.handleStreamChunk(data.chunk);
		});

		this.opts.client.on("thread:status", (data) => {
			const entry = this.sessions.get(data.thread_id);
			if (entry) entry.session.handleThreadStatus(data.active);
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
			if (msg.role === "alert") {
				const text = typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content);
				entry.session.handleAlert(text);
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
				entry.session.handleToolResultMessage(msg.tool_name, content);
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
			return entry.session.handleToolCall(call, signal);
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
}

/** Adapts an SDK agent-side peer context to the calls an {@link AcpSession} makes. */
function clientConnFromContext(ctx: AgentContext): AcpClientConn {
	return {
		sessionUpdate: (params) => ctx.notify(methods.client.session.update, params),
		requestPermission: (params) => ctx.request(methods.client.session.requestPermission, params),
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

/**
 * Entry point for `boundless --acp`. Connects the shared BoundClient, wires
 * stdio into an ACP agent app, and resolves once the connection closes.
 *
 * stdout is the JSON-RPC channel: this function must run before any other code
 * writes to stdout, and the caller must not render a TUI in this mode.
 */
export async function runAcpServer(opts: RunAcpServerOptions): Promise<void> {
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

	// Node stdio → Web Streams → ndJSON ACP stream. Per the SDK, ndJsonStream
	// takes (output, input): writable stdout first, readable stdin second.
	const output = Writable.toWeb(process.stdout) as WritableStream<Uint8Array>;
	const input = Readable.toWeb(process.stdin) as unknown as ReadableStream<Uint8Array>;
	const stream = ndJsonStream(output, input);

	let agent: BoundAcpAgent | undefined;
	const app = createBoundAcpApp((conn): BoundAcpAgent => {
		agent = new BoundAcpAgent({
			client,
			conn,
			mcpManager,
			mcpConfigs: opts.mcpConfigs,
			configDir: opts.configDir,
			hostname: opts.hostname,
			shell: opts.shell,
			sandbox: opts.sandbox,
			logger: opts.logger,
			modelId: opts.modelId,
			contextFiles: opts.contextFiles,
		});
		return agent;
	});
	const connection = app.connect(stream);

	opts.logger.info("acp_server_started", { url: opts.url });
	await connection.closed;
	opts.logger.info("acp_server_closed", {});
	if (agent) {
		await agent.dispose();
	}
}
