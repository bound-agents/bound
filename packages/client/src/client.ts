import type { ContentBlock } from "@bound/llm";
import type {
	Advisory,
	AdvisoryStatus,
	AgentFile,
	ClusterBmsMcpServerMetadata,
	ClusterBmsMcpServerStatus,
	ClusterRemoteMcpServerInput,
	ClusterRemoteMcpServerMetadata,
	CredentialKind,
	CredentialMetadata,
	CredentialPayload,
	CredentialScopeType,
	ElicitationResponse,
	McpSkillResponse,
	Message,
	NumberedMessage,
	PendingMcpElicitation,
	RolloutView,
	SessionWelcome,
	Skill,
	SkillResponse,
	Task,
	Thread,
	TurnEnd,
} from "@bound/shared";
import {
	ROLLOUT_CONTROL_HEADER,
	SESSION_CAPABILITIES_FRAME,
	SESSION_CAPABILITY_FROZEN_SESSION_PROMPT,
	SESSION_CAPABILITY_TURN_FRAMES,
	SESSION_WELCOME_FRAME,
} from "@bound/shared";
import {
	SESSION_CAPABILITY_TOOL_OUTPUT,
	SHELL_OUTPUT_WS_BUFFER_LIMIT,
	SHELL_TAIL_CHARS,
	type ToolOutputEvent,
} from "@bound/shared/shell-output";
import { counter, histogram } from "@bound/shared/telemetry-api";
import { injectTraceContext } from "@bound/shared/trace-collector";
import { context, SpanStatusCode, trace } from "@opentelemetry/api";
import { z } from "zod";
import { type ClientTracingSession, createClientTracingSession } from "./tracing.js";
import type {
	AdvisoryCount,
	AntigravitySignInStart,
	AntigravitySignInView,
	AntigravitySignOutResult,
	ApiErrorBody,
	BmsMcpBundleInspection,
	BmsMcpBundleUploadInput,
	BmsMcpBundleUploadResult,
	BoundClientEvents,
	CancelResult,
	CheckListEntry,
	CheckRunResult,
	ChildThreadSummary,
	ClusterDefaultsResponse,
	ConnectionState,
	ConnectorBindingEntry,
	ConnectorBindingsResponse,
	ContextDebugTurn,
	CreateCheckOptions,
	CreateRssFeedOptions,
	CreateThreadOptions,
	CreateWebhookOptions,
	FallbackPolicyInfo,
	FileListEntry,
	HostStatus,
	MemoryConnectRequest,
	MemoryCurationMeta,
	MemoryDisconnectRequest,
	MemoryEntryDetail,
	MemoryForgetResult,
	MemoryGraphResponse,
	MemoryListFilter,
	MemoryListResponse,
	MemorySetRequest,
	MemorySetResult,
	MetricsTokenTotals,
	ModelReferenceReportInfo,
	ModelsResponse,
	NetworkStatus,
	OAuthLoginSession,
	OAuthLoginStart,
	OAuthLoginStartOptions,
	OAuthProvidersResponse,
	PromptAdditionsResponse,
	RedactMessageResult,
	RedactThreadResult,
	RoutingModelsResponse,
	RssFeedListEntry,
	SendMessageOptions,
	TaskListEntry,
	ThreadDetail,
	ThreadListEntry,
	ThreadProvenanceResponse,
	ThreadStatus,
	ToolCallRequest,
	ToolCallResult,
	ToolDefinition,
	UpdateCheckOptions,
	UpdateConnectorBindingOptions,
	UpdateRssFeedOptions,
	UpdateWebhookOptions,
	WebhookCreateResponse,
	WebhookListEntry,
	WebhookRotateResponse,
	WebhookUnauthenticatedSwitch,
	WebhookUrlsResponse,
} from "./types.js";

type MessageCallbacks = Pick<SendMessageOptions, "onCancelled" | "onTurnStarted" | "onTurnEnded">;

function stripTrailingSlashes(s: string): string {
	let end = s.length;
	while (end > 0 && s.charCodeAt(end - 1) === 47) end--;
	return s.slice(0, end);
}

export class BoundNotRunningError extends Error {
	constructor(url: string, options?: { cause?: unknown }) {
		super(`Bound agent is not running at ${url}.`, options);
		this.name = "BoundNotRunningError";
	}
}

export class BoundApiError extends Error {
	readonly status: number;
	readonly details?: unknown;

	constructor(message: string, status: number, details?: unknown) {
		super(message);
		this.name = "BoundApiError";
		this.status = status;
		this.details = details;
	}
}

const threadStatusSchema = z.object({
	active: z.boolean(),
	state: z.string().nullable(),
	detail: z.unknown().nullable(),
	tokens: z.number(),
	model: z.string().nullable(),
});

type EventName = keyof BoundClientEvents;

const RECONNECT_BASE_MS = 1000;
const RECONNECT_MAX_MS = 30_000;
/**
 * Application-level heartbeat (#673). The daemon flags a connection that pings
 * as liveness-tracked (its sweep reaps a wedged editor's in-flight call) and
 * answers each ping with a pong. 15s lands at least two beats inside the
 * daemon's 45s staleness window.
 */
const HEARTBEAT_INTERVAL_MS = 15_000;
/**
 * Silence after which the client treats its socket as dead and reconnects. A
 * daemon restart can leave a half-open socket that never fires `close`; without
 * this the client keeps a socket no `tool:call` will ever reach and never
 * re-sends `session:configure` / `workspace:register`.
 */
const HEARTBEAT_STALE_MS = 45_000;

export interface BoundClientOptions {
	/** Override the heartbeat ping cadence (tests). */
	heartbeatIntervalMs?: number;
	/** Override the inbound-silence window that forces a reconnect (tests). */
	heartbeatStaleMs?: number;
}
const httpRequestCounter = counter("bound.client.http.requests", {
	description: "Bound client HTTP requests by method and outcome",
});
const httpRequestDuration = histogram("bound.client.http.request.duration", {
	description: "Bound client HTTP request duration",
	unit: "ms",
});
const wsLifecycleCounter = counter("bound.client.websocket.lifecycle", {
	description: "Bound client WebSocket lifecycle events",
});
const wsTerminalOutcomeCounter = counter("bound.client.websocket.terminal_outcomes", {
	description: "Exclusive terminal outcome for each Bound client WebSocket attempt",
});
const wsReconnectCounter = counter("bound.client.websocket.reconnects", {
	description: "Bound client WebSocket reconnect attempts",
});
const wsConnectionDuration = histogram("bound.client.websocket.connection.duration", {
	description: "Bound client WebSocket connection lifetime",
	unit: "ms",
});

interface McpChallengeView {
	challengeId: string;
	serverName: string;
	scopeDemand: string;
	failureReason: string | null;
}

export interface McpChallengesResponse {
	challenges: McpChallengeView[];
	loopback: boolean;
	canResolve: boolean;
}

export interface McpChallengesByServerResponse {
	servers: Record<string, McpChallengeView & { status: string }>;
	loopback: boolean;
	canResolve: boolean;
}

export interface McpElicitationsResponse {
	elicitations: PendingMcpElicitation[];
}

export interface McpChallengeClaim {
	authorizeUrl: string;
	challengeId: string;
}

export interface PersonaResponse {
	persona: string;
	modified_at: string | null;
	max_bytes: number;
}

export interface PersonaSaveResult {
	ok: true;
	bytes: number;
	modified_at: string | null;
}

export interface AgentNameResponse {
	agent_name: string | null;
	modified_at: string | null;
	max_length: number;
}

export interface AgentNameSaveResult {
	ok: true;
	agent_name: string | null;
}

/** `GET /api/credentials` — metadata only, never secret material (R-CS6). */
export interface CredentialListResponse {
	credentials: CredentialMetadata[];
	vault_ready: boolean;
	active_key_id: string | null;
}

/** Body of `PUT /api/credentials/:id` (write-only; the response is metadata). */
export interface PutCredentialOptions {
	kind: CredentialKind;
	scope_type: CredentialScopeType;
	scope_id: string;
	payload: CredentialPayload;
	refresh_owner?: string;
}

export interface CredentialRotateKeyResponse {
	key_id: string;
	re_sealed: string[];
	failed: Array<{ id: string; error: string }>;
}

export interface CredentialPruneKeysResponse {
	pruned_key_ids: string[];
}

/** Per-session prompt context for {@link BoundClient.configureTools}. */
export interface SessionConfigureOptions {
	/** Varying per-session text; rides the daemon's varying tail. */
	systemPromptAddition?: string;
	/**
	 * Bytes the session holds frozen for its lifetime (boundless git-context +
	 * context files). Sent as its own field only to a daemon advertising
	 * `frozen-session-prompt`, which places it in the cached system prompt.
	 */
	frozenSessionPrompt?: string;
	/**
	 * The exact combined text an older daemon expects in `systemPromptAddition`
	 * (frozen blocks inline). Used only when the daemon does not advertise the
	 * split; when absent the client joins frozen + varying with a newline.
	 */
	legacySystemPromptAddition?: string;
	/**
	 * Satellite identity (#547): `name` (basename of the session cwd) becomes
	 * the `name` half of the session's `name@host` ref; `cwd`, `os`, and `shell`
	 * render in the daemon's live satellite roster.
	 */
	satellite?: { name?: string; cwd?: string; os?: string; shell?: string; features?: string[] };
}

/** The `thread:subscribe` frame; `observe` only rides when set (#759). */
function subscribeFrame(threadId: string, observe: boolean): Record<string, unknown> {
	return observe
		? { type: "thread:subscribe", thread_id: threadId, observe: true }
		: { type: "thread:subscribe", thread_id: threadId };
}

/** Names one running call. A daemon that sends no `entry_id` tells calls apart by call ID only. */
function toolReplyKey(call: { thread_id: string; call_id: string; entry_id?: string }): string {
	return JSON.stringify([call.thread_id, call.call_id, call.entry_id]);
}

export class BoundClient {
	private readonly baseUrl: string;
	private ws: WebSocket | null = null;
	private readonly wsUrl: string;
	/** Subscribed threads; `true` marks a read-only observer subscription (#759). */
	private readonly subscriptions = new Map<string, boolean>();
	/** Latest server-derived in-flight count, retained for listeners that mount after subscribe. */
	private readonly backgroundCounts = new Map<string, number>();
	private clientTools: ToolDefinition[] = [];
	private toolCallHandler:
		((call: ToolCallRequest, signal: AbortSignal) => Promise<ToolCallResult>) | null = null;
	/** Running tool calls by {@link toolReplyKey}, so calls that share a call ID stay apart (#1012). */
	private readonly toolReplies = new Map<string, AbortController>();
	private readonly listeners = new Map<string, Set<(...args: unknown[]) => void>>();
	private shouldReconnect = false;
	private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
	private reconnectAttempt = 0;
	private wsOpenedAt: number | null = null;
	private wsAttemptHadError = false;
	private wsAttemptFinished = false;
	private configureOptions?: SessionConfigureOptions;
	/** Headless workspace name (#342), re-registered on every new socket. */
	private workspaceName: string | null = null;
	/** Terminal sessions this client streams (#613), reattached on every new socket. */
	private terminalAttachments = new Map<string, { cols?: number; rows?: number }>();
	/**
	 * Capabilities the daemon advertised on THIS connection (`session:capabilities`).
	 * Reset on every new socket: a reconnect may land on a different daemon build.
	 */
	private daemonCapabilities = new Set<string>();
	/** The daemon build first seen on this client (`session:welcome`), and the latest. */
	private initialDaemonBuild: SessionWelcome | null = null;
	private latestDaemonBuild: SessionWelcome | null = null;
	private _connectionState: ConnectionState = "disconnected";
	/**
	 * This client's name for itself and the number of its last message, so that the daemon
	 * can order a cancel against messages it may handle first (#993). No clock is involved.
	 */
	private readonly clientId = crypto.getRandomValues(new Uint32Array(4)).join("-");
	private lastSeq = 0;
	/** Per thread, the last message sent with a callback about its fate. */
	private readonly awaiting = new Map<string, { seq: number } & MessageCallbacks>();
	/**
	 * Long-lived tracing session for the current WS connection. Lazy-initialized
	 * on the first `tool:call` that carries a trace_context, ended on disconnect /
	 * ws.onclose. Holds one `TracerProvider` for the connection's lifetime
	 * so parallel client tool calls under one agent turn share a `boundless.session`
	 * parent (and don't dangle under `web.handle-message` on the server trace).
	 */
	private tracingSession: ClientTracingSession | null = null;
	private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
	/** When the oldest ping still awaiting any inbound frame was sent; null when answered. */
	private firstUnansweredPingAt: number | null = null;
	private readonly heartbeatIntervalMs: number;
	private readonly heartbeatStaleMs: number;

	/** Public read-only accessor for the bound API base URL (trailing slash stripped). */
	getBaseUrl(): string {
		return this.baseUrl;
	}

	/** Latest server-derived background-operation count for a thread. */
	getBackgroundCount(threadId: string): number {
		return this.backgroundCounts.get(threadId) ?? 0;
	}

	/**
	 * @param baseUrl Base URL for the Bound API. Defaults to "" (empty string)
	 *   for browser usage with relative URLs. Server consumers should pass the
	 *   full URL, e.g. "http://localhost:3001".
	 */
	constructor(baseUrl = "", options: BoundClientOptions = {}) {
		// Strip trailing slash for consistent path joining
		this.baseUrl = stripTrailingSlashes(baseUrl);
		this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS;
		this.heartbeatStaleMs = options.heartbeatStaleMs ?? HEARTBEAT_STALE_MS;

		// Derive WebSocket URL from baseUrl
		if (baseUrl) {
			this.wsUrl = `${stripTrailingSlashes(baseUrl.replace(/^http/, "ws"))}/ws`;
		} else if (typeof window !== "undefined") {
			const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
			this.wsUrl = `${protocol}//${window.location.host}/ws`;
		} else {
			this.wsUrl = "ws://localhost:3001/ws";
		}
	}

	private async fetchOk(path: string, options?: RequestInit): Promise<Response> {
		const startedAt = performance.now();
		const attributes = { method: options?.method ?? "GET" };
		let outcome = "error";
		try {
			const res = await fetch(`${this.baseUrl}${path}`, options);
			outcome = res.ok ? "success" : "error";
			httpRequestCounter.add(1, { ...attributes, outcome });
			if (!res.ok) {
				let body: ApiErrorBody | undefined;
				try {
					body = (await res.json()) as ApiErrorBody;
				} catch {
					/* Response may not be JSON */
				}
				throw new BoundApiError(body?.error ?? `HTTP ${res.status}`, res.status, body?.details);
			}
			return res;
		} catch (e) {
			if (!(e instanceof BoundApiError))
				httpRequestCounter.add(1, { ...attributes, outcome: "error" });
			if (e instanceof BoundApiError) throw e;
			throw new BoundNotRunningError(this.baseUrl, { cause: e });
		} finally {
			httpRequestDuration.record(performance.now() - startedAt, { ...attributes, outcome });
		}
	}

	private async fetchJson<T>(path: string, options?: RequestInit): Promise<T> {
		const res = await this.fetchOk(path, options);
		return res.json() as Promise<T>;
	}

	private json<T>(
		path: string,
		method: string,
		body?: unknown,
		extraHeaders?: Record<string, string>,
	): Promise<T> {
		const headers: Record<string, string> = {
			...(extraHeaders ?? {}),
			...(body === undefined ? {} : { "Content-Type": "application/json" }),
		};
		return this.fetchJson(path, {
			method,
			...(Object.keys(headers).length > 0 ? { headers } : {}),
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});
	}

	/** Mutating `/api/rollout` call; carries the header the server requires (#623). */
	private rolloutControl<T>(path: string, method: string, body?: unknown): Promise<T> {
		return this.json(path, method, body, { [ROLLOUT_CONTROL_HEADER]: "1" });
	}

	/**
	 * Open a WebSocket connection and resolve when the handshake completes.
	 * Rejects on timeout (10 s) or if the socket errors before the first
	 * `open` event.  Subsequent errors are handled by the internal reconnect
	 * loop and do not reject the returned promise.
	 */
	connect(): Promise<void> {
		if (this.ws) return Promise.resolve();
		this.shouldReconnect = true;
		this.createConnection();

		return new Promise<void>((resolve, reject) => {
			const timeout = setTimeout(() => {
				cleanup();
				reject(new Error("Connection timeout"));
			}, 10_000);

			const onOpen = () => {
				cleanup();
				resolve();
			};

			const onError: BoundClientEvents["error"] = (err) => {
				// Only reject on errors that happen before the connection is
				// established.  After the socket opens, errors are non-fatal
				// (the reconnect loop handles them).
				if (this._connectionState !== "connected") {
					cleanup();
					// Bun and Node put the URL and reason on the event; browsers hide both.
					const reason = "message" in err ? err.message : undefined;
					reject(
						new Error(
							"WebSocket connection failed",
							reason ? { cause: new Error(String(reason)) } : undefined,
						),
					);
				}
			};

			const cleanup = () => {
				clearTimeout(timeout);
				this.off("open", onOpen);
				this.off("error", onError);
			};

			this.on("open", onOpen);
			this.on("error", onError);
		});
	}

	disconnect(): void {
		this.shouldReconnect = false;
		this.stopHeartbeat();
		if (this.reconnectTimer) {
			clearTimeout(this.reconnectTimer);
			this.reconnectTimer = null;
		}
		// Each `client-tool.execute` ships its serialized span on tool:result via
		// SimpleSpanProcessor at span.end(); there is no trailing parent span to
		// flush. Just shut down the provider so we don't leak it.
		const session = this.tracingSession;
		this.tracingSession = null;
		if (session) {
			session.end();
		}
		if (this.ws) {
			this.ws.close();
			this.ws = null;
		}
	}

	/**
	 * Subscribe to a thread's live frames. `observe` (#759) subscribes read-only:
	 * the daemon never makes this connection the thread's tool session, so it
	 * neither takes over nor evicts the session that runs the thread's tools.
	 */
	subscribe(threadId: string, options?: { observe?: boolean }): void {
		const observe = options?.observe === true;
		this.subscriptions.set(threadId, observe);
		this.subscribeTo(threadId, observe);
	}

	unsubscribe(threadId: string): void {
		this.subscriptions.delete(threadId);
		this.sendWsMessage({ type: "thread:unsubscribe", thread_id: threadId });
	}

	/**
	 * Register client tools and per-session prompt context. `systemPromptAddition`
	 * rides the daemon's varying tail; `frozenSessionPrompt` declares bytes the
	 * session holds frozen for its lifetime (boundless git-context + context
	 * files), which the daemon places in the cached system prompt. Omitting a
	 * field clears any value the session sent before.
	 */
	configureTools(tools: ToolDefinition[], options?: SessionConfigureOptions): void {
		this.clientTools = tools;
		this.configureOptions = options;
		this.sendWsMessage(this.buildSessionConfigure());
	}

	/**
	 * Build `session:configure` for the daemon on the current connection. The
	 * split `frozenSessionPrompt` field goes only to a daemon that advertised
	 * `frozen-session-prompt`; an older daemon strips unknown fields, so it gets
	 * the legacy combined text in `systemPromptAddition` instead. Either way the
	 * frozen bytes appear exactly once in the frame.
	 */
	private buildSessionConfigure(): Record<string, unknown> {
		const msg: Record<string, unknown> = { type: "session:configure", tools: this.clientTools };
		const options = this.configureOptions;
		const frozen = options?.frozenSessionPrompt;
		if (
			frozen !== undefined &&
			this.daemonCapabilities.has(SESSION_CAPABILITY_FROZEN_SESSION_PROMPT)
		) {
			if (options?.systemPromptAddition !== undefined) {
				msg.systemPromptAddition = options.systemPromptAddition;
			}
			msg.frozenSessionPrompt = frozen;
		} else if (frozen !== undefined) {
			msg.systemPromptAddition =
				options?.legacySystemPromptAddition ??
				[frozen, options?.systemPromptAddition].filter((p) => p !== undefined).join("\n");
		} else if (options?.systemPromptAddition !== undefined) {
			msg.systemPromptAddition = options.systemPromptAddition;
		}
		if (options?.satellite !== undefined) msg.satellite = options.satellite;
		return msg;
	}

	/**
	 * Register this connection as the headless workspace session `name`
	 * (`boundless --workspace`, #342). The daemon then attaches the connection to
	 * every thread bound to that workspace and emits `workspace:thread_bound` /
	 * `workspace:thread_unbound` as bindings change. Re-sent after reconnect,
	 * following the session configure, so the tools are in place first.
	 */
	registerWorkspace(name: string): void {
		this.workspaceName = name;
		this.sendWsMessage({ type: "workspace:register", name });
	}

	/**
	 * Start a daemon-owned terminal tab (#613). The daemon answers with
	 * `terminal:created` (carrying `request_id`) or `terminal:error`; call
	 * {@link attachTerminal} to stream it.
	 */
	createTerminal(options: {
		cols: number;
		rows: number;
		title?: string;
		requestId?: string;
	}): void {
		this.sendWsMessage({
			type: "terminal:create",
			cols: options.cols,
			rows: options.rows,
			...(options.title !== undefined && { title: options.title }),
			...(options.requestId !== undefined && { request_id: options.requestId }),
		});
	}

	/** Ask for the live terminal sessions; the daemon answers `terminal:sessions`. */
	listTerminals(): void {
		this.sendWsMessage({ type: "terminal:list" });
	}

	/**
	 * Stream a terminal session: `terminal:attached` carries the scrollback
	 * replay, then `terminal:output` frames follow. The attachment is resent
	 * on every reconnect until {@link detachTerminal} or {@link closeTerminal}.
	 */
	attachTerminal(sessionId: string, size?: { cols: number; rows: number }): void {
		this.terminalAttachments.set(sessionId, size ? { cols: size.cols, rows: size.rows } : {});
		this.sendWsMessage({ type: "terminal:attach", session_id: sessionId, ...size });
	}

	detachTerminal(sessionId: string): void {
		this.terminalAttachments.delete(sessionId);
		this.sendWsMessage({ type: "terminal:detach", session_id: sessionId });
	}

	sendTerminalInput(sessionId: string, data: string): void {
		if (data.length === 0) return;
		this.sendWsMessage({ type: "terminal:input", session_id: sessionId, data });
	}

	resizeTerminal(sessionId: string, cols: number, rows: number): void {
		if (this.terminalAttachments.has(sessionId)) {
			this.terminalAttachments.set(sessionId, { cols, rows });
		}
		this.sendWsMessage({ type: "terminal:resize", session_id: sessionId, cols, rows });
	}

	/** Hang up a terminal session; the daemon answers `terminal:closed`. */
	closeTerminal(sessionId: string): void {
		this.terminalAttachments.delete(sessionId);
		this.sendWsMessage({ type: "terminal:close", session_id: sessionId });
	}

	onToolCall(
		handler: (call: ToolCallRequest, signal: AbortSignal) => Promise<ToolCallResult>,
	): void {
		this.toolCallHandler = handler;
	}

	on<E extends EventName>(event: E, handler: BoundClientEvents[E]): void {
		let set = this.listeners.get(event);
		if (!set) {
			set = new Set();
			this.listeners.set(event, set);
		}
		set.add(handler as (...args: unknown[]) => void);
	}

	off<E extends EventName>(event: E, handler: BoundClientEvents[E]): void {
		const set = this.listeners.get(event);
		if (set) {
			set.delete(handler as (...args: unknown[]) => void);
			if (set.size === 0) this.listeners.delete(event);
		}
	}

	/** Whether this daemon says which turn took a message and how it ended (#986). */
	get reportsTurns(): boolean {
		return this.daemonCapabilities.has(SESSION_CAPABILITY_TURN_FRAMES);
	}

	/**
	 * Current connection state of the underlying WebSocket. Mirrors the
	 * `connection:state` event but lets callers read a snapshot synchronously
	 * (e.g. on React mount, before any transition events have a chance to fire
	 * for already-attached clients).
	 */
	get connectionState(): ConnectionState {
		return this._connectionState;
	}

	private setConnectionState(state: ConnectionState): void {
		if (this._connectionState === state) return;
		this._connectionState = state;
		this.emit("connection:state", state);
	}

	private createConnection(): void {
		// Handle case where WebSocket is not available (e.g., in tests)
		if (typeof WebSocket === "undefined") {
			return;
		}

		this.setConnectionState("connecting");
		this.wsAttemptHadError = false;
		this.wsAttemptFinished = false;
		const ws = new WebSocket(this.wsUrl);
		// A new socket may reach a different daemon build; start from legacy.
		this.daemonCapabilities = new Set();

		ws.onopen = () => {
			this.reconnectAttempt = 0;
			this.wsOpenedAt = performance.now();
			wsLifecycleCounter.add(1, { event: "opened" });
			this.firstUnansweredPingAt = null;
			this.startHeartbeat(ws);
			this.sendSessionConfigure();
			if (this.workspaceName !== null) {
				this.sendWsMessage({ type: "workspace:register", name: this.workspaceName });
			}
			this.resendSubscriptions();
			this.setConnectionState("connected");
			this.emit("open");
		};

		ws.onmessage = (event) => {
			this.firstUnansweredPingAt = null;
			this.handleWsMessage(event.data as string);
		};

		ws.onerror = (event) => {
			this.wsAttemptHadError = true;
			this.emit("error", event);
		};

		ws.onclose = () => {
			this.finishSocket(ws);
		};

		this.ws = ws;
	}

	/**
	 * Tear down one socket attempt exactly once (its `close` event, or a
	 * heartbeat timeout on a half-open socket that never closes) and reconnect.
	 */
	private finishSocket(ws: WebSocket): void {
		// A superseded socket's late close must not tear down its replacement;
		// `this.ws === null` (disconnect, or a timed-out attempt) still finishes once.
		if ((this.ws !== null && this.ws !== ws) || this.wsAttemptFinished) return;
		this.wsAttemptFinished = true;
		this.stopHeartbeat();
		if (this.wsOpenedAt !== null) {
			wsConnectionDuration.record(performance.now() - this.wsOpenedAt);
			this.wsOpenedAt = null;
		}
		wsTerminalOutcomeCounter.add(1, { outcome: this.wsAttemptHadError ? "error" : "closed" });
		this.ws = null;
		this.toolReplies.clear();
		// End any active tracing session — children have already been shipped per-call.
		// Trailing `boundless.session` span is lost on unclean close (we can't send
		// over a closing socket); the children still group on the session traceID.
		if (this.tracingSession) {
			this.tracingSession.end();
			this.tracingSession = null;
		}
		this.setConnectionState("disconnected");
		this.emit("close");
		if (this.shouldReconnect) {
			this.scheduleReconnect();
		}
	}

	/**
	 * Ping on a timer and force a reconnect once the daemon has been silent past
	 * `heartbeatStaleMs` (#673). Any inbound frame counts as life; the daemon
	 * answers every ping with a pong, so a live daemon is never silent that long.
	 */
	private startHeartbeat(ws: WebSocket): void {
		this.stopHeartbeat();
		this.heartbeatTimer = setInterval(() => {
			if (this.ws !== ws) {
				this.stopHeartbeat();
				return;
			}
			// Measure from the oldest unanswered ping, not the last inbound frame, so
			// a throttled timer (a hidden browser tab ticks about once a minute) never
			// reads an answered quiet period as a dead socket.
			const unanswered = this.firstUnansweredPingAt;
			if (unanswered !== null && Date.now() - unanswered > this.heartbeatStaleMs) {
				wsLifecycleCounter.add(1, { event: "heartbeat_timeout" });
				this.wsAttemptHadError = true;
				try {
					ws.close();
				} catch {
					// A half-open socket may refuse; finishSocket below is what matters.
				}
				this.finishSocket(ws);
				return;
			}
			if (unanswered === null) this.firstUnansweredPingAt = Date.now();
			this.sendWsMessage({ type: "ping" });
		}, this.heartbeatIntervalMs);
	}

	private stopHeartbeat(): void {
		if (this.heartbeatTimer) {
			clearInterval(this.heartbeatTimer);
			this.heartbeatTimer = null;
		}
	}

	/** Parse and dispatch a raw WS message. Extracted for testability. */
	handleWsMessage(raw: string): void {
		try {
			const msg = JSON.parse(raw) as {
				type: string;
				data?: unknown;
				[key: string]: unknown;
			};

			// Handle tool:call specially - auto-respond if handler is registered
			if (msg.type === "tool:call" && this.toolCallHandler) {
				const toolCall = msg as unknown as ToolCallRequest;
				const handler = this.toolCallHandler;
				const key = toolReplyKey(toolCall);
				const reply = new AbortController();
				const socket = this.ws;
				this.toolReplies.set(key, reply);
				if (!this.tracingSession) {
					this.tracingSession = createClientTracingSession();
				}
				this.tracingSession
					.wrapToolCall(toolCall.trace_context, () => handler(toolCall, reply.signal), {
						toolName: toolCall.tool_name,
					})
					.then(({ result, traceData }) => {
						if (reply.signal.aborted || this.ws !== socket || this.toolReplies.get(key) !== reply)
							return;
						this.sendWsMessage({
							type: "tool:result",
							...result,
							...(toolCall.entry_id !== undefined && { entry_id: toolCall.entry_id }),
							...(traceData ? { trace_data: traceData } : {}),
						});
					})
					.catch((err) => {
						if (reply.signal.aborted || this.ws !== socket || this.toolReplies.get(key) !== reply)
							return;
						this.emit("error", {
							code: "TOOL_CALL_ERROR",
							message: String(err),
						});
					})
					.finally(() => {
						if (this.toolReplies.get(key) === reply) this.toolReplies.delete(key);
					});
				return;
			}

			// Daemon build identity (#344): pin the first build, flag a later change.
			if (msg.type === SESSION_WELCOME_FRAME) {
				const version = typeof msg.version === "string" ? msg.version : null;
				const commitHash = typeof msg.commit_hash === "string" ? msg.commit_hash : null;
				if (version !== null && commitHash !== null) {
					this.noteDaemonBuild({ version, commit_hash: commitHash });
				}
				return;
			}

			// Capability advertisement (sent once per connection by daemons that
			// understand newer session:configure fields). Upgrade an already-sent
			// legacy configure to the split form; the daemon replaces both fields on
			// every configure, so the switch never duplicates or drops a block.
			if (msg.type === SESSION_CAPABILITIES_FRAME) {
				const caps = Array.isArray(msg.capabilities)
					? msg.capabilities.filter((c): c is string => typeof c === "string")
					: [];
				const hadSplit = this.daemonCapabilities.has(SESSION_CAPABILITY_FROZEN_SESSION_PROMPT);
				this.daemonCapabilities = new Set(caps);
				const hasSplit = this.daemonCapabilities.has(SESSION_CAPABILITY_FROZEN_SESSION_PROMPT);
				if (hadSplit !== hasSplit && this.configureOptions?.frozenSessionPrompt !== undefined) {
					this.sendSessionConfigure();
				}
				this.emit(msg.type, msg);
				return;
			}

			if (msg.type === "messages:cancelled") {
				this.takeAwaited(msg)?.onCancelled?.();
				return;
			}
			if (msg.type === "turn:started") {
				if (!this.reportsTurns) return;
				this.findAwaited(msg)?.onTurnStarted?.(msg.messages as NumberedMessage[]);
				return;
			}
			if (msg.type === "turn:ended") {
				if (!this.reportsTurns) return;
				this.takeAwaited(msg)?.onTurnEnded?.({
					outcome: msg.outcome as TurnEnd["outcome"],
					...(typeof msg.error === "string" && { error: msg.error }),
				});
				return;
			}
			// The daemon refused a message (#986). Other listeners still see the error.
			if (msg.type === "error" && Array.isArray(msg.messages)) {
				this.takeAwaited(msg)?.onTurnEnded?.({ outcome: "failed", error: String(msg.message) });
			}

			// Handle tool:cancel
			if (msg.type === "tool:cancel") {
				const entryId = typeof msg.entry_id === "string" ? msg.entry_id : undefined;
				this.toolReplies
					.get(
						toolReplyKey({
							thread_id: String(msg.thread_id),
							call_id: String(msg.call_id),
							entry_id: entryId,
						}),
					)
					?.abort();
				this.emit("tool:cancel", {
					callId: msg.call_id,
					threadId: msg.thread_id,
					...(entryId !== undefined && { entryId }),
					reason: msg.reason as string | undefined,
				});
				return;
			}

			// A subscribe seed can arrive before the corresponding React view mounts.
			// Retain it so late listeners hydrate from the same server-derived state.
			if (
				msg.type === "background:count" &&
				typeof msg.thread_id === "string" &&
				typeof msg.count === "number"
			) {
				this.backgroundCounts.set(msg.thread_id, msg.count);
			}

			// The daemon already dropped this subscription (#695). Forget it so a
			// reconnect does not resubscribe and evict the session that took over.
			if (msg.type === "session:evicted" && typeof msg.thread_id === "string") {
				this.subscriptions.delete(msg.thread_id);
			}

			// Terminal frames (#613) are flat; `terminal:output` carries its text in a
			// `data` field that must not be unwrapped like the envelope events below.
			if (msg.type.startsWith("terminal:")) {
				this.emit(msg.type, msg);
				return;
			}

			// For events that wrap their payload under `data`, unwrap before emitting.
			// The server uses this pattern for: message:created, file:updated,
			// context:debug, alert.
			// Events like thread:status use flat format (no `data` wrapper).
			if ("data" in msg) {
				this.emit(msg.type, msg.data);
			} else {
				this.emit(msg.type, msg);
			}
		} catch {
			// Ignore malformed messages
		}
	}

	private emit(event: string, data?: unknown): void {
		const set = this.listeners.get(event);
		if (set) {
			for (const handler of set) {
				handler(data);
			}
		}
	}

	/** The awaited message, if the frame names it. */
	private findAwaited(msg: Record<string, unknown>): MessageCallbacks | undefined {
		const waiting = this.awaiting.get(String(msg.thread_id));
		const messages = msg.messages as NumberedMessage[];
		return waiting &&
			messages.some((m) => m.client_id === this.clientId && m.client_seq === waiting.seq)
			? waiting
			: undefined;
	}

	/** The same, and stop waiting: its fate is settled. */
	private takeAwaited(msg: Record<string, unknown>): MessageCallbacks | undefined {
		const waiting = this.findAwaited(msg);
		if (waiting) this.awaiting.delete(String(msg.thread_id));
		return waiting;
	}

	private subscribeTo(threadId: string, observe: boolean): void {
		const seq = this.awaiting.get(threadId)?.seq;
		this.sendWsMessage({
			...subscribeFrame(threadId, observe),
			...(seq !== undefined && { awaiting: { client_id: this.clientId, client_seq: seq } }),
		});
	}

	/**
	 * Best-effort preview for a call still owned by this socket. Never queues a retry.
	 * Pass the call's `entry_id` if it has one; without it nothing is sent for that call.
	 */
	sendToolOutput(data: ToolOutputEvent & { entry_id?: string }): void {
		const reply = this.toolReplies.get(toolReplyKey(data));
		const ws = this.ws;
		if (
			!reply ||
			reply.signal.aborted ||
			!ws ||
			ws.readyState !== WebSocket.OPEN ||
			ws.bufferedAmount >= SHELL_OUTPUT_WS_BUFFER_LIMIT ||
			data.chunk.length > SHELL_TAIL_CHARS ||
			!this.daemonCapabilities.has(SESSION_CAPABILITY_TOOL_OUTPUT)
		)
			return;
		this.sendWsMessage({ type: "tool:output", ...data });
	}

	private sendWsMessage(msg: Record<string, unknown>): boolean {
		const ws = this.ws;
		if (!ws || ws.readyState !== WebSocket.OPEN) return false;
		ws.send(JSON.stringify(msg));
		return true;
	}

	private sendSessionConfigure(): void {
		if (this.clientTools.length > 0 || this.configureOptions !== undefined) {
			this.sendWsMessage(this.buildSessionConfigure());
		}
	}

	private resendSubscriptions(): void {
		for (const [threadId, observe] of this.subscriptions) {
			this.subscribeTo(threadId, observe);
		}
		// Daemon-owned terminal sessions (#613) survive the socket; reattach them.
		for (const [sessionId, size] of this.terminalAttachments) {
			this.sendWsMessage({ type: "terminal:attach", session_id: sessionId, ...size });
		}
	}

	private scheduleReconnect(): void {
		const delay = Math.min(RECONNECT_BASE_MS * 2 ** this.reconnectAttempt, RECONNECT_MAX_MS);
		// Add jitter: 0.5x to 1.5x of computed delay
		const jitteredDelay = delay * (0.5 + Math.random());
		this.reconnectAttempt++;
		wsReconnectCounter.add(1);
		this.reconnectTimer = setTimeout(() => {
			this.reconnectTimer = null;
			this.createConnection();
		}, jitteredDelay);
	}

	async listThreads(opts?: {
		includeEmpty?: boolean;
		/**
		 * Maximum number of threads to return. Server caps at 200. Omit to
		 * receive the full set (back-compat default).
		 */
		limit?: number;
		/**
		 * Cursor for the next page. Pass `(last_message_at, id)` of the last
		 * thread from the previous page; the server returns rows strictly
		 * before that cursor in `(last_message_at DESC, id DESC)` order.
		 */
		before?: { last_message_at: string; id: string };
	}): Promise<ThreadListEntry[]> {
		return (await this.listThreadsPage(opts)).threads;
	}

	/**
	 * Like {@link listThreads} but also returns `total` — the server's count
	 * of threads matching the same filter, independent of the cursor/limit
	 * window, read from the `X-Total-Count` response header. Use this when
	 * rendering a "N threads" total alongside a paginated list so the count
	 * reflects the full set rather than the loaded page. Falls back to the
	 * returned page length if the header is missing.
	 */
	async listThreadsPage(opts?: {
		includeEmpty?: boolean;
		limit?: number;
		before?: { last_message_at: string; id: string };
	}): Promise<{ threads: ThreadListEntry[]; total: number }> {
		const params = new URLSearchParams();
		if (opts?.includeEmpty) params.set("include_empty", "true");
		if (opts?.limit !== undefined) params.set("limit", String(opts.limit));
		if (opts?.before) {
			params.set("before_ts", opts.before.last_message_at);
			params.set("before_id", opts.before.id);
		}
		const qs = params.toString();
		const res = await this.fetchOk(`/api/threads${qs ? `?${qs}` : ""}`);
		const threads = (await res.json()) as ThreadListEntry[];
		const headerValue = res.headers.get("X-Total-Count");
		const parsed = headerValue !== null ? Number.parseInt(headerValue, 10) : Number.NaN;
		const total = Number.isFinite(parsed) ? parsed : threads.length;
		return { threads, total };
	}

	/**
	 * Creates a new thread on the connected bound daemon. Callers may tag
	 * the thread with an `interface` value (e.g., "boundless") so the agent
	 * can inject the right platform context on every turn. Omitting the
	 * option results in `interface: "web"`, preserving prior behavior.
	 */
	async createThread(options?: CreateThreadOptions): Promise<Thread> {
		const body: Record<string, unknown> = {};
		if (options?.interface) {
			body.interface = options.interface;
		}
		return this.json("/api/threads", "POST", body);
	}

	async renameThread(id: string, title: string): Promise<ThreadDetail> {
		return this.json(`/api/threads/${encodeURIComponent(id)}`, "PATCH", { title });
	}

	async getThread(id: string): Promise<ThreadDetail> {
		return this.fetchJson(`/api/threads/${encodeURIComponent(id)}`);
	}

	/** Live child threads (aux invocations) of a thread, oldest first (#418). */
	async listChildThreads(threadId: string): Promise<ChildThreadSummary[]> {
		const data = await this.fetchJson<{ children: ChildThreadSummary[] }>(
			`/api/threads/${encodeURIComponent(threadId)}/children`,
		);
		return data.children;
	}

	async getThreadStatus(id: string): Promise<ThreadStatus> {
		const data = await this.fetchJson(`/api/threads/${encodeURIComponent(id)}/status`);
		return threadStatusSchema.parse(data);
	}

	async getContextDebug(threadId: string): Promise<ContextDebugTurn[]> {
		return this.fetchJson(`/api/threads/${encodeURIComponent(threadId)}/context-debug`);
	}

	/**
	 * Whole-life spend for one thread, from `GET /api/threads/:id/cost`.
	 * Summed over the synced `turns` table locally on the spoke, so the number
	 * is cluster-wide truth without a hub round-trip (#236).
	 */
	async getThreadCost(threadId: string): Promise<number> {
		const data = await this.fetchJson<{ cost_usd: number }>(
			`/api/threads/${encodeURIComponent(threadId)}/cost`,
		);
		return data.cost_usd;
	}

	/**
	 * Cluster-wide token/cost totals for a time range, from `GET /api/metrics`.
	 * The spoke's web server aggregates the synced `turns` table locally, so
	 * this answers for the whole cluster without a hub round-trip. Returns just
	 * the `tokens.totals` slice — the full response (timelines, relay stats)
	 * stays a web-UI concern.
	 */
	async getMetricsTotals(from: Date, to: Date): Promise<MetricsTokenTotals> {
		const params = new URLSearchParams({ from: from.toISOString(), to: to.toISOString() });
		const data = await this.fetchJson<{ tokens: { totals: MetricsTokenTotals } }>(
			`/api/metrics?${params}`,
		);
		return data.tokens.totals;
	}

	async listMessages(threadId: string, options?: { limit?: number }): Promise<Message[]> {
		const params = new URLSearchParams();
		if (options?.limit) params.set("limit", String(options.limit));
		const qs = params.toString();
		return this.fetchJson(
			`/api/threads/${encodeURIComponent(threadId)}/messages${qs ? `?${qs}` : ""}`,
		);
	}

	/**
	 * Returns true when the local WebSocket accepts the frame, not when the server
	 * receives it. Returns false if the socket is not open; no retry is queued.
	 */
	sendMessage(
		threadId: string,
		content: string | ContentBlock[],
		options?: SendMessageOptions,
	): boolean {
		// Open a span for the user-facing send so the server-side
		// `web.handle-message` becomes a child of this client root. When OTEL
		// is not initialized the API returns no-op spans and `injectTraceContext`
		// returns null, so the wire shape is unchanged. The span is closed
		// synchronously after writing to the WS — we don't have a useful end
		// signal on the WS protocol, so this span only covers the local
		// preparation and the wire write. Server-side spans inherit the
		// parent context via the injected trace_context carrier.
		const tracer = trace.getTracer("bound.client");
		const span = tracer.startSpan("client.send-message", {
			attributes: {
				"thread.id": threadId,
				"message.content_length": content.length,
				"model.id": options?.modelId ?? "",
			},
		});
		try {
			const accepted = context.with(trace.setSpan(context.active(), span), () => {
				const traceContext = injectTraceContext();
				const msg: Record<string, unknown> = {
					type: "message:send",
					thread_id: threadId,
					content,
					client_id: this.clientId,
					client_seq: this.lastSeq + 1,
					...(traceContext ? { trace_context: JSON.stringify(traceContext) } : {}),
				};
				if (options?.modelId) msg.model_id = options.modelId;
				if (options?.fileIds?.length) msg.file_ids = options.fileIds;
				else if (options?.fileId) msg.file_ids = [options.fileId];
				// Stamp the sender's UTC offset (minutes, east-of-UTC positive) so the
				// server can render the user-message timestamp prefix in local wall-clock.
				// getTimezoneOffset() returns minutes WEST of UTC (positive for west), so
				// negate it. `null` suppresses; a number overrides; undefined auto-derives
				// from the host's local tz (correct for browser + boundless, which run on
				// the user's machine).
				const tzOffset =
					options?.tzOffsetMinutes === undefined
						? -new Date().getTimezoneOffset()
						: options.tzOffsetMinutes;
				if (typeof tzOffset === "number" && Number.isFinite(tzOffset)) {
					msg.tz_offset = tzOffset;
				}
				return this.sendWsMessage(msg);
			});
			if (accepted) {
				this.lastSeq++;
				if (options?.onCancelled || options?.onTurnEnded) {
					const { onCancelled, onTurnStarted, onTurnEnded } = options;
					this.awaiting.set(threadId, {
						seq: this.lastSeq,
						onCancelled,
						onTurnStarted,
						onTurnEnded,
					});
				} else {
					this.awaiting.delete(threadId);
				}
			}
			span.setStatus(
				accepted
					? { code: SpanStatusCode.OK }
					: { code: SpanStatusCode.ERROR, message: "WebSocket is not open" },
			);
			return accepted;
		} catch (err) {
			span.setStatus({
				code: SpanStatusCode.ERROR,
				message: err instanceof Error ? err.message : String(err),
			});
			throw err;
		} finally {
			span.end();
		}
	}

	/**
	 * Silently stage volatile context onto a thread WITHOUT firing a turn.
	 *
	 * This is the spec-correct counterpart to `sendMessage` for an MCP App's
	 * `ui/update-model-context`: the text is persisted as a `developer`-role
	 * message that context assembly merges into the NEXT user turn (wrapped in
	 * `<system-context>`, per invariant #9). Because no `message:created` event
	 * is emitted, no inference runs now — the staged context is seen the next
	 * time the user (or anything else) drives a turn, and a stage with no
	 * following user turn is naturally dropped. Use `sendMessage` instead when
	 * the intent is `ui/message` (make the model respond now).
	 */
	stageContext(threadId: string, content: string | ContentBlock[]): void {
		this.sendWsMessage({
			type: "context:stage",
			thread_id: threadId,
			content,
		});
	}

	async redactMessage(threadId: string, messageId: string): Promise<RedactMessageResult> {
		return this.fetchJson(
			`/api/threads/${encodeURIComponent(threadId)}/messages/${encodeURIComponent(messageId)}/redact`,
			{
				method: "POST",
			},
		);
	}

	async redactThread(threadId: string): Promise<RedactThreadResult> {
		return this.fetchJson(`/api/threads/${encodeURIComponent(threadId)}/redact`, {
			method: "POST",
		});
	}

	async listFiles(): Promise<FileListEntry[]> {
		return this.fetchJson("/api/files");
	}

	async getFile(path: string): Promise<AgentFile> {
		return this.fetchJson(`/api/files/${path.split("/").map(encodeURIComponent).join("/")}`);
	}

	async downloadFile(path: string): Promise<Response> {
		const res = await fetch(`${this.baseUrl}/api/files/download?path=${encodeURIComponent(path)}`);
		if (!res.ok) {
			let body: ApiErrorBody | undefined;
			try {
				body = (await res.json()) as ApiErrorBody;
			} catch {
				// noop
			}
			throw new BoundApiError(body?.error ?? `HTTP ${res.status}`, res.status, body?.details);
		}
		return res;
	}

	/** Raw bytes of a `files` row by id (inline media, #458). */
	async downloadFileById(id: string): Promise<Uint8Array> {
		const res = await fetch(`${this.baseUrl}/api/files/download?id=${encodeURIComponent(id)}`);
		if (!res.ok) {
			let body: ApiErrorBody | undefined;
			try {
				body = (await res.json()) as ApiErrorBody;
			} catch {
				// noop
			}
			throw new BoundApiError(body?.error ?? `HTTP ${res.status}`, res.status, body?.details);
		}
		return new Uint8Array(await res.arrayBuffer());
	}

	async uploadFile(file: Blob, filename: string): Promise<AgentFile> {
		const formData = new FormData();
		formData.append("file", file, filename);
		return this.fetchJson("/api/files/upload", {
			method: "POST",
			body: formData,
		});
	}

	async listTasks(options?: { status?: string }): Promise<TaskListEntry[]> {
		const params = new URLSearchParams();
		if (options?.status) params.set("status", options.status);
		const qs = params.toString();
		return this.fetchJson(`/api/tasks${qs ? `?${qs}` : ""}`);
	}

	async getTask(id: string): Promise<TaskListEntry> {
		return this.fetchJson(`/api/tasks/${encodeURIComponent(id)}`);
	}

	async cancelTask(id: string): Promise<Task> {
		return this.fetchJson(`/api/tasks/${encodeURIComponent(id)}/cancel`, { method: "POST" });
	}
	async updateTask(
		id: string,
		updates: {
			no_history?: boolean;
			model_hint?: string;
			alert_threshold?: number;
			allow_fallback?: boolean;
		},
	): Promise<Task> {
		return this.json(`/api/tasks/${encodeURIComponent(id)}`, "PATCH", updates);
	}

	async listAdvisories(options?: { status?: AdvisoryStatus }): Promise<Advisory[]> {
		const params = new URLSearchParams();
		if (options?.status) params.set("status", options.status);
		const qs = params.toString();
		return this.fetchJson(`/api/advisories${qs ? `?${qs}` : ""}`);
	}

	async countAdvisories(): Promise<AdvisoryCount> {
		return this.fetchJson("/api/advisories/count");
	}

	async approveAdvisory(id: string, note: string): Promise<Advisory> {
		return this.json(`/api/advisories/${encodeURIComponent(id)}/approve`, "POST", { note });
	}

	async dismissAdvisory(id: string, note: string): Promise<Advisory> {
		return this.json(`/api/advisories/${encodeURIComponent(id)}/dismiss`, "POST", { note });
	}

	async deferAdvisory(id: string, note: string): Promise<Advisory> {
		return this.json(`/api/advisories/${encodeURIComponent(id)}/defer`, "POST", { note });
	}

	async applyAdvisory(id: string, note: string): Promise<Advisory> {
		return this.json(`/api/advisories/${encodeURIComponent(id)}/apply`, "POST", { note });
	}

	async listWebhooks(): Promise<WebhookListEntry[]> {
		return this.fetchJson("/api/webhooks");
	}

	async getWebhook(id: string): Promise<WebhookListEntry> {
		return this.fetchJson(`/api/webhooks/${encodeURIComponent(id)}`);
	}

	async createWebhook(options: CreateWebhookOptions): Promise<WebhookCreateResponse> {
		return this.json("/api/webhooks", "POST", options);
	}

	async updateWebhook(id: string, options: UpdateWebhookOptions): Promise<WebhookListEntry> {
		return this.json(`/api/webhooks/${encodeURIComponent(id)}`, "PATCH", options);
	}

	async deleteWebhook(id: string): Promise<void> {
		await this.fetchOk(`/api/webhooks/${encodeURIComponent(id)}`, { method: "DELETE" });
	}

	async rotateWebhookSecret(id: string): Promise<WebhookRotateResponse> {
		return this.fetchJson(`/api/webhooks/${encodeURIComponent(id)}/rotate`, { method: "POST" });
	}

	/**
	 * Enumerate webhook delivery URLs across the cluster (#36). Returns the
	 * webhook's name and an array of URL entries — hub URL (if this node is
	 * a spoke), local URL(s) from the sync server bind config, and one URL
	 * per peer host with a non-empty `sync_url`.
	 */
	async listWebhookUrls(id: string): Promise<WebhookUrlsResponse> {
		return this.fetchJson(`/api/webhooks/${encodeURIComponent(id)}/urls`);
	}

	/**
	 * Read the cluster-wide unauthenticated-webhook kill switch (#195).
	 * `allow_unauthenticated: false` (the default) blocks creating and
	 * delivering `signature_format: "none"` webhooks.
	 */
	async getWebhookUnauthenticatedSwitch(): Promise<WebhookUnauthenticatedSwitch> {
		return this.fetchJson("/api/webhooks/unauthenticated-switch");
	}

	/** Flip the cluster-wide unauthenticated-webhook kill switch (#195). */
	async setWebhookUnauthenticatedSwitch(allow: boolean): Promise<WebhookUnauthenticatedSwitch> {
		return this.json("/api/webhooks/unauthenticated-switch", "PUT", {
			allow_unauthenticated: allow,
		});
	}

	async listRssFeeds(): Promise<RssFeedListEntry[]> {
		return this.fetchJson("/api/rss-feeds");
	}

	async getRssFeed(id: string): Promise<RssFeedListEntry> {
		return this.fetchJson(`/api/rss-feeds/${encodeURIComponent(id)}`);
	}

	async createRssFeed(options: CreateRssFeedOptions): Promise<RssFeedListEntry> {
		return this.json("/api/rss-feeds", "POST", options);
	}

	async updateRssFeed(id: string, options: UpdateRssFeedOptions): Promise<RssFeedListEntry> {
		return this.json(`/api/rss-feeds/${encodeURIComponent(id)}`, "PATCH", options);
	}

	async deleteRssFeed(id: string): Promise<void> {
		await this.fetchOk(`/api/rss-feeds/${encodeURIComponent(id)}`, { method: "DELETE" });
	}

	async listChecks(): Promise<CheckListEntry[]> {
		return this.fetchJson("/api/checks");
	}

	async createCheck(options: CreateCheckOptions): Promise<CheckListEntry> {
		return this.json("/api/checks", "POST", options);
	}

	async updateCheck(id: string, options: UpdateCheckOptions): Promise<CheckListEntry> {
		return this.json(`/api/checks/${encodeURIComponent(id)}`, "PATCH", options);
	}

	async deleteCheck(id: string): Promise<void> {
		await this.fetchOk(`/api/checks/${encodeURIComponent(id)}`, { method: "DELETE" });
	}

	/** Test-run a check on the server host; `fire` runs for real. */
	async runCheck(id: string, options: { fire?: boolean } = {}): Promise<CheckRunResult> {
		return this.json(`/api/checks/${encodeURIComponent(id)}/run`, "POST", {
			fire: options.fire === true,
		});
	}

	/** Live credential metadata (R-CS6: never secret material). */
	async listCredentials(options?: {
		scopeType?: CredentialScopeType;
	}): Promise<CredentialListResponse> {
		const query = options?.scopeType ? `?scope_type=${encodeURIComponent(options.scopeType)}` : "";
		return this.fetchJson(`/api/credentials${query}`);
	}

	/** Create or update a credential; the daemon seals it and answers metadata only. */
	async putCredential(id: string, options: PutCredentialOptions): Promise<CredentialMetadata> {
		return this.json(`/api/credentials/${encodeURIComponent(id)}`, "PUT", options);
	}

	async deleteCredential(id: string): Promise<{ deleted: true; credential: CredentialMetadata }> {
		return this.fetchJson(`/api/credentials/${encodeURIComponent(id)}`, { method: "DELETE" });
	}

	/** Reassign an `oauth_bundle`'s `refresh_owner` (R-CS14). */
	async setCredentialOwner(id: string, targetSiteId: string): Promise<CredentialMetadata> {
		return this.json(`/api/credentials/${encodeURIComponent(id)}/owner`, "POST", {
			target_site_id: targetSiteId,
		});
	}

	/** Mint a new vault sealing key and re-seal live credentials (R-CS13). */
	async rotateCredentialKey(): Promise<CredentialRotateKeyResponse> {
		return this.json("/api/credentials/rotate-key", "POST");
	}

	/** Prune retired vault keys no live credential references (R-CS13b). */
	async pruneCredentialKeys(keyId?: string): Promise<CredentialPruneKeysResponse> {
		return this.json(
			"/api/credentials/prune-keys",
			"POST",
			keyId === undefined ? {} : { key_id: keyId },
		);
	}

	/** Cluster-registered remote MCP servers (#492); secrets surface as booleans only. */
	async listRemoteMcpServers(): Promise<{ servers: ClusterRemoteMcpServerMetadata[] }> {
		return this.fetchJson("/api/mcp/remote");
	}

	/** Register or replace a cluster remote MCP server; headers/client_secret are sealed daemon-side. */
	async putRemoteMcpServer(
		name: string,
		input: ClusterRemoteMcpServerInput,
	): Promise<{ server: ClusterRemoteMcpServerMetadata }> {
		return this.json(`/api/mcp/remote/${encodeURIComponent(name)}`, "PUT", input);
	}

	/** Remove a cluster remote MCP server and its credentials. */
	async deleteRemoteMcpServer(name: string): Promise<{ deleted: true; name: string }> {
		return this.fetchJson(`/api/mcp/remote/${encodeURIComponent(name)}`, { method: "DELETE" });
	}

	/** BMS-jailed local MCP servers (#467), with this host's connection state. */
	async listBmsMcpServers(): Promise<{
		servers: Array<
			ClusterBmsMcpServerMetadata & { connection: ClusterBmsMcpServerStatus["connection"] }
		>;
	}> {
		return this.fetchJson("/api/mcp/bms");
	}

	/** One BMS-jailed MCP server's config, directory, and connection/tool status. */
	async getBmsMcpServer(name: string): Promise<{ server: ClusterBmsMcpServerStatus }> {
		return this.fetchJson(`/api/mcp/bms/${encodeURIComponent(name)}`);
	}

	/** Remove a BMS-jailed MCP server's registration; its files stay in the workspace. */
	async deleteBmsMcpServer(name: string): Promise<{ deleted: true; name: string }> {
		return this.fetchJson(`/api/mcp/bms/${encodeURIComponent(name)}`, { method: "DELETE" });
	}

	/** Preview a `.zip` / `.mcpb` server bundle: file count and `manifest.json` launch defaults. */
	async inspectBmsMcpBundle(
		file: Blob,
		filename: string,
		name?: string,
	): Promise<BmsMcpBundleInspection> {
		const formData = new FormData();
		formData.append("bundle", file, filename);
		if (name) formData.append("name", name);
		return this.fetchJson("/api/mcp/bms/bundle/inspect", { method: "POST", body: formData });
	}

	/**
	 * Install a `.zip` / `.mcpb` bundle under `/home/user/mcp-servers/<name>/` and
	 * register it. Omitted launch fields fall back to the bundle's `manifest.json`;
	 * `network` defaults to `deny`.
	 */
	async uploadBmsMcpBundle(
		file: Blob,
		filename: string,
		input: BmsMcpBundleUploadInput = {},
	): Promise<BmsMcpBundleUploadResult> {
		const formData = new FormData();
		formData.append("bundle", file, filename);
		if (input.name) formData.append("name", input.name);
		if (input.command) formData.append("command", input.command);
		if (input.args) formData.append("args", JSON.stringify(input.args));
		if (input.env) formData.append("env", JSON.stringify(input.env));
		if (input.runtimes !== undefined) formData.append("runtimes", JSON.stringify(input.runtimes));
		if (input.network) formData.append("network", input.network);
		if (input.replace) formData.append("replace", "true");
		return this.fetchJson("/api/mcp/bms/bundle", { method: "POST", body: formData });
	}

	async listConnectorBindings(): Promise<ConnectorBindingsResponse> {
		return this.fetchJson("/api/connectors/bindings");
	}

	async detachConnectorBinding(id: string): Promise<void> {
		await this.fetchOk(`/api/connectors/bindings/${encodeURIComponent(id)}`, { method: "DELETE" });
	}

	/**
	 * Update a connector binding's model. The model lives on the binding's backing
	 * event task (mirrored onto its delivery thread), since `connector_handles` has
	 * no model column of its own.
	 */
	async updateConnectorBinding(
		id: string,
		options: UpdateConnectorBindingOptions,
	): Promise<ConnectorBindingEntry> {
		return this.json(`/api/connectors/bindings/${encodeURIComponent(id)}`, "PATCH", options);
	}

	async getStatus(): Promise<HostStatus> {
		return this.fetchJson("/api/status");
	}

	async getNetwork(): Promise<NetworkStatus> {
		return this.fetchJson("/api/status/network");
	}

	async listModels(): Promise<ModelsResponse> {
		return this.fetchJson("/api/status/models");
	}

	async getRoutingModels(): Promise<RoutingModelsResponse> {
		return this.fetchJson("/api/routing/models");
	}

	async getClusterDefaults(): Promise<ClusterDefaultsResponse> {
		return this.fetchJson("/api/routing/cluster-defaults");
	}

	// --- Model groups and prompt additions (#568) ---

	async getPromptAdditions(): Promise<PromptAdditionsResponse> {
		return this.fetchJson("/api/routing/prompt-additions");
	}

	async saveModelGroup(
		id: string,
		group: { label?: string; members: string[]; excluded?: string[] },
	): Promise<{ ok: true }> {
		return this.fetchJson(`/api/routing/model-groups/${encodeURIComponent(id)}`, {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(group),
		});
	}

	async deleteModelGroup(id: string): Promise<{ ok: true }> {
		return this.fetchJson(`/api/routing/model-groups/${encodeURIComponent(id)}`, {
			method: "DELETE",
		});
	}

	async savePromptAddition(
		id: string,
		addition: { name: string; text: string; groups: string[]; models: string[] },
	): Promise<{ ok: true }> {
		return this.fetchJson(`/api/routing/prompt-additions/${encodeURIComponent(id)}`, {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(addition),
		});
	}

	async deletePromptAddition(id: string): Promise<{ ok: true }> {
		return this.fetchJson(`/api/routing/prompt-additions/${encodeURIComponent(id)}`, {
			method: "DELETE",
		});
	}

	/** Attach (or detach) a prompt addition to exactly one group or logical model. */
	async setPromptAdditionAttachment(
		id: string,
		target: { group: string } | { model: string },
		attached: boolean,
	): Promise<{ ok: true }> {
		const op = attached ? "attach" : "detach";
		return this.fetchJson(`/api/routing/prompt-additions/${encodeURIComponent(id)}/${op}`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(target),
		});
	}

	// --- OAuth provider login (#329) ---

	/** Declared OAuth backends on the serving host, with auth status and the latest session. */
	async listOAuthProviders(): Promise<OAuthProvidersResponse> {
		return this.fetchJson("/api/oauth/providers");
	}

	/**
	 * Start a login: a device-code grant (github-copilot) or a PKCE authorize URL
	 * (chatgpt-oauth). `options.host` names the peer that declares the backend (#448).
	 */
	async startOAuthLogin(
		backendId: string,
		options: OAuthLoginStartOptions = {},
	): Promise<OAuthLoginStart> {
		return this.json(oauthProviderPath(backendId, "start", options.host), "POST", {
			...(options.captureHost && { captureHost: options.captureHost }),
		});
	}

	/** Finish a pending chatgpt-oauth login from the redirect URL pasted out of the browser. */
	async completeOAuthLogin(
		backendId: string,
		sessionId: string,
		redirectUrl: string,
		host?: string,
	): Promise<OAuthLoginSession> {
		return this.json(oauthProviderPath(backendId, "complete", host), "POST", {
			sessionId,
			redirectUrl,
		});
	}

	async getOAuthLoginStatus(
		backendId: string,
		sessionId: string,
		host?: string,
	): Promise<OAuthLoginSession> {
		const path = oauthProviderPath(backendId, "status", host);
		const sep = path.includes("?") ? "&" : "?";
		return this.fetchJson(`${path}${sep}sessionId=${encodeURIComponent(sessionId)}`);
	}

	async cancelOAuthLogin(
		backendId: string,
		sessionId: string,
		host?: string,
	): Promise<OAuthLoginSession> {
		return this.json(oauthProviderPath(backendId, "cancel", host), "POST", { sessionId });
	}

	// Antigravity sign-in (R-ET67-R-ET69). Never host-scoped: the routes run the
	// action on the Antigravity leader, forwarding there from any host.

	/** Start `agy login --no-browser` on the leader; answers the sign-in link. */
	async startAntigravitySignIn(): Promise<AntigravitySignInStart> {
		return this.json(antigravityPath("start"), "POST", {});
	}

	/** Hand the pasted one-time code to `agy login`; answers the account to confirm. */
	async completeAntigravitySignIn(sessionId: string, code: string): Promise<AntigravitySignInView> {
		return this.json(antigravityPath("complete"), "POST", { sessionId, code });
	}

	/** Confirm the account shown; the login is written only after this (R-ET68). */
	async confirmAntigravitySignIn(
		sessionId: string,
		account: string,
	): Promise<AntigravitySignInView> {
		return this.json(antigravityPath("confirm"), "POST", { sessionId, account });
	}

	async getAntigravitySignInStatus(sessionId: string): Promise<AntigravitySignInView> {
		return this.fetchJson(
			`${antigravityPath("status")}?sessionId=${encodeURIComponent(sessionId)}`,
		);
	}

	async cancelAntigravitySignIn(sessionId: string): Promise<AntigravitySignInView> {
		return this.json(antigravityPath("cancel"), "POST", { sessionId });
	}

	/** Tombstone the Antigravity login; every host deletes its copies (R-ET69). */
	async signOutAntigravity(): Promise<AntigravitySignOutResult> {
		return this.json(antigravityPath("sign_out"), "POST", {});
	}

	async getModelReferences(): Promise<ModelReferenceReportInfo> {
		return this.fetchJson("/api/routing/references");
	}

	async setRouteOrder(logicalModel: string, routeOrder: string[]): Promise<{ ok: true }> {
		return this.fetchJson(`/api/routing/models/${encodeURIComponent(logicalModel)}/route-order`, {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ route_order: routeOrder }),
		});
	}

	async setFallbackPolicy(logicalModel: string, policy: FallbackPolicyInfo): Promise<{ ok: true }> {
		return this.fetchJson(
			`/api/routing/models/${encodeURIComponent(logicalModel)}/fallback-policy`,
			{
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(policy),
			},
		);
	}

	async drainRoute(routeId: string, reason?: string): Promise<{ ok: true }> {
		return this.fetchJson(`/api/routing/routes/${encodeURIComponent(routeId)}/drain`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ reason: reason ?? null }),
		});
	}

	async undrainRoute(routeId: string): Promise<{ ok: true }> {
		return this.fetchJson(`/api/routing/routes/${encodeURIComponent(routeId)}/drain`, {
			method: "DELETE",
		});
	}

	async setModelAlias(providerKey: string, logicalModel: string | null): Promise<{ ok: true }> {
		return this.fetchJson(`/api/routing/aliases/${encodeURIComponent(providerKey)}`, {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ logical_model: logicalModel }),
		});
	}

	async clearModelAlias(providerKey: string): Promise<{ ok: true }> {
		return this.fetchJson(`/api/routing/aliases/${encodeURIComponent(providerKey)}`, {
			method: "DELETE",
		});
	}

	async setClusterDefaults(payload: {
		default_fallback_models?: string[];
		/** Reserved roles (default/heavy/fast) and custom alias names → logical model. */
		roles?: Record<string, string>;
		/** Cluster default reasoning effort; null clears it. */
		default_effort?: string | null;
		/** Patch of logical model → effort; a null value clears that entry. */
		model_efforts?: Record<string, string | null>;
	}): Promise<{ ok: true }> {
		return this.fetchJson("/api/routing/cluster-defaults", {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(payload),
		});
	}

	async getThreadProvenance(threadId: string): Promise<ThreadProvenanceResponse> {
		return this.fetchJson(`/api/threads/${encodeURIComponent(threadId)}/provenance`);
	}

	async listMcpChallenges(): Promise<McpChallengesResponse> {
		return this.fetchJson("/api/mcp-challenges");
	}

	async listMcpChallengesByServer(): Promise<McpChallengesByServerResponse> {
		return this.fetchJson("/api/mcp-challenges/by-server");
	}

	/** Mint a per-attempt authorize URL for a pending challenge (loopback binds only). */
	async claimMcpChallenge(challengeId: string): Promise<McpChallengeClaim> {
		return this.json(`/api/mcp-challenges/${encodeURIComponent(challengeId)}/claim`, "POST", {});
	}

	/** Pending MCP elicitations (#525) awaiting an operator answer on this host. */
	async listMcpElicitations(): Promise<McpElicitationsResponse> {
		return this.fetchJson("/api/mcp/elicitations");
	}

	/** Answer a pending MCP elicitation with `accept` (plus form content), `decline`, or `cancel`. */
	async respondToMcpElicitation(id: string, response: ElicitationResponse): Promise<{ ok: true }> {
		return this.json(`/api/mcp/elicitations/${encodeURIComponent(id)}/respond`, "POST", response);
	}

	async getPersona(): Promise<PersonaResponse> {
		return this.fetchJson("/api/persona");
	}

	/**
	 * Replace the persona. `expectedModifiedAt` makes the write conditional; a
	 * stale value rejects with a 409 {@link BoundApiError}.
	 */
	async setPersona(
		persona: string,
		expectedModifiedAt?: string | null,
	): Promise<PersonaSaveResult> {
		return this.json("/api/persona", "POST", {
			persona,
			...(expectedModifiedAt ? { expected_modified_at: expectedModifiedAt } : {}),
		});
	}

	/**
	 * Records a `session:welcome` build. The first one seen pins the build this
	 * client started against; a later one that differs means the daemon was
	 * upgraded (#344) and emits `daemon:version_changed` with both builds.
	 */
	private noteDaemonBuild(build: SessionWelcome): void {
		this.latestDaemonBuild = build;
		if (this.initialDaemonBuild === null) {
			this.initialDaemonBuild = build;
			return;
		}
		if (this.daemonVersionChanged) {
			this.emit("daemon:version_changed", {
				previous: this.initialDaemonBuild,
				current: build,
			});
		}
	}

	/** The daemon build on the current connection, from `session:welcome`, or null. */
	get daemonBuild(): SessionWelcome | null {
		return this.latestDaemonBuild;
	}

	/** True once a reconnect reached a daemon build other than the one this client started with. */
	get daemonVersionChanged(): boolean {
		const first = this.initialDaemonBuild;
		const latest = this.latestDaemonBuild;
		if (first === null || latest === null) return false;
		return first.version !== latest.version || first.commit_hash !== latest.commit_hash;
	}

	/** Staged rollout status (#344): target, canary order with per-host state, and any halt. */
	async getRollout(): Promise<RolloutView> {
		return this.fetchJson("/api/rollout");
	}

	/** Set the staged rollout target (#623); same fields as `boundctl rollout set`. */
	async setRollout(body: {
		version: string;
		hub_first?: boolean;
		hub_only?: boolean;
		repo?: string;
	}): Promise<RolloutView> {
		return this.rolloutControl("/api/rollout", "POST", body);
	}

	/** Lift a rollout halt so the failed host retries the same target (#623). */
	async resumeRollout(): Promise<RolloutView & { resumed: boolean }> {
		return this.rolloutControl("/api/rollout/resume", "POST");
	}

	/** Abandon the rollout: clear the target, any halt, and every host status (#623). */
	async clearRollout(): Promise<RolloutView> {
		return this.rolloutControl("/api/rollout/clear", "POST");
	}

	/** Replicated cluster dev-mode (`cluster.dev_mode`, #623). */
	async getClusterDevMode(): Promise<{ enabled: boolean }> {
		return this.fetchJson("/api/rollout/dev-mode");
	}

	async setClusterDevMode(enabled: boolean): Promise<{ enabled: boolean }> {
		return this.rolloutControl("/api/rollout/dev-mode", "PUT", { enabled });
	}

	async getAgentName(): Promise<AgentNameResponse> {
		return this.fetchJson("/api/agent-name");
	}

	/** Set the main agent's name; null or "" clears it. An invalid name rejects with a 400 {@link BoundApiError}. */
	async setAgentName(name: string | null): Promise<AgentNameSaveResult> {
		return this.json("/api/agent-name", "POST", { agent_name: name });
	}

	async listMcpServers<TServer = unknown>(): Promise<{ servers: TServer[] }> {
		return this.fetchJson("/api/mcp/servers");
	}

	/** Per-tool MCP call counts, keyed `server → tool → calls` (#512). */
	async getMcpToolCallCounts(): Promise<{ counts: Record<string, Record<string, number>> }> {
		return this.fetchJson("/api/mcp/tool-calls");
	}

	/** Enable or disable one MCP tool cluster-wide (#513). */
	async setMcpToolEnabled(
		server: string,
		tool: string,
		enabled: boolean,
	): Promise<{ server: string; tool: string; enabled: boolean; disabled_tools: string[] }> {
		return this.json(
			`/api/mcp/servers/${encodeURIComponent(server)}/tools/${encodeURIComponent(tool)}`,
			"PUT",
			{ enabled },
		);
	}

	/** Switch a whole MCP server on or off cluster-wide (#167). */
	async setMcpServerEnabled(
		server: string,
		enabled: boolean,
	): Promise<{ server: string; enabled: boolean; changed: boolean }> {
		return this.json(`/api/mcp/servers/${encodeURIComponent(server)}/enabled`, "PUT", {
			enabled,
		});
	}

	/** Messages this client sends after the call are not affected, whatever arrives first (#993). */
	async cancelThread(threadId: string): Promise<CancelResult> {
		return this.json(`/api/status/cancel/${encodeURIComponent(threadId)}`, "POST", {
			client_id: this.clientId,
			last_seq: this.lastSeq,
		});
	}

	async getMemoryGraph(): Promise<MemoryGraphResponse> {
		return this.fetchJson("/api/memory/graph");
	}

	/** Picker metadata for memory curation: tiers, relations, namespaces, pinned budget. */
	async getMemoryMeta(agent?: string): Promise<MemoryCurationMeta> {
		return this.fetchJson(`/api/memory/meta${memoryQuery({ agent })}`);
	}

	/** List live memory entries filtered by tier / prefix / substring / namespace. */
	async listMemory(filter: MemoryListFilter = {}): Promise<MemoryListResponse> {
		return this.fetchJson(`/api/memory/entries${memoryQuery({ ...filter })}`);
	}

	/** One entry with its connected edges. A missing key rejects with a 404 {@link BoundApiError}. */
	async getMemoryEntry(key: string, agent?: string): Promise<MemoryEntryDetail> {
		return this.fetchJson(`/api/memory/entry${memoryQuery({ key, agent })}`);
	}

	/** Create or edit an entry's value and/or tier. Pinned-cap violations reject with 409. */
	async setMemoryEntry(request: MemorySetRequest): Promise<MemorySetResult> {
		return this.json("/api/memory/entry", "PUT", request);
	}

	/** Soft-delete one entry and its edges. */
	async forgetMemoryEntry(key: string, agent?: string): Promise<MemoryForgetResult> {
		return this.fetchJson(`/api/memory/entry${memoryQuery({ key, agent })}`, {
			method: "DELETE",
		});
	}

	/** Soft-delete every entry whose key starts with `prefix`. */
	async forgetMemoryPrefix(prefix: string, agent?: string): Promise<MemoryForgetResult> {
		return this.json("/api/memory/forget", "POST", { prefix, ...(agent && { agent }) });
	}

	/** Connect two entries with a canonical relation. */
	async connectMemory(request: MemoryConnectRequest): Promise<{ id: string }> {
		return this.json("/api/memory/edges", "POST", request);
	}

	/** Remove edges source → target (one relation, or all when omitted). */
	async disconnectMemory(request: MemoryDisconnectRequest): Promise<{ removed: number }> {
		return this.fetchJson(`/api/memory/edges${memoryQuery({ ...request })}`, {
			method: "DELETE",
		});
	}

	async listSkills(): Promise<SkillResponse[]> {
		return this.fetchJson("/api/skills");
	}

	async getSkill(
		id: string,
	): Promise<{ skill: SkillResponse; content: string; files: { path: string; size: number }[] }> {
		return this.fetchJson(`/api/skills/${encodeURIComponent(id)}`);
	}

	async createSkill(
		data:
			| FormData
			| {
					name: string;
					description: string;
					body: string;
					allowed_tools?: string;
					compatibility?: string;
			  },
	): Promise<{ skill: Skill }> {
		if (data instanceof FormData) {
			return this.fetchJson("/api/skills", {
				method: "POST",
				body: data,
			});
		}
		return this.json("/api/skills", "POST", data);
	}

	async updateSkill(
		id: string,
		data: {
			description?: string;
			body?: string;
			allowed_tools?: string;
			compatibility?: string;
		},
	): Promise<{ skill: Skill }> {
		return this.json(`/api/skills/${encodeURIComponent(id)}`, "PATCH", data);
	}

	/** Skills served by connected MCP servers across the cluster (SEP-2640). */
	async listMcpSkills(): Promise<McpSkillResponse[]> {
		return this.fetchJson("/api/skills/mcp");
	}

	/** Include (`enabled: true`) or exclude a skill key from the agent's skill index. */
	async setSkillEnabled(
		key: string,
		enabled: boolean,
	): Promise<{ key: string; enabled: boolean; disabled_skills: string[] }> {
		return this.json("/api/skills/enabled", "PUT", { key, enabled });
	}

	async deleteSkill(id: string): Promise<void> {
		await this.fetchOk(`/api/skills/${encodeURIComponent(id)}`, { method: "DELETE" });
	}
}

/** Query string for memory routes; empty and undefined values are omitted. */
function memoryQuery(params: Record<string, string | number | undefined>): string {
	const search = new URLSearchParams();
	for (const [name, value] of Object.entries(params)) {
		if (value !== undefined && value !== "") search.set(name, String(value));
	}
	const text = search.toString();
	return text ? `?${text}` : "";
}

/** `/api/oauth/providers/:id/:action`, scoped to the declaring host when it is a peer (#448). */
function oauthProviderPath(backendId: string, action: string, host?: string): string {
	const path = `/api/oauth/providers/${encodeURIComponent(backendId)}/${action}`;
	return host ? `${path}?host=${encodeURIComponent(host)}` : path;
}

/** `/api/oauth/providers/antigravity/:action`. */
function antigravityPath(action: string): string {
	return `/api/oauth/providers/antigravity/${action}`;
}
