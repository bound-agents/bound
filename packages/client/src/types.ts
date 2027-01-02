import type { ContentBlock } from "@bound/llm";
import type {
	AgentFile,
	ClusterBmsMcpServerMetadata,
	ContextDebugInfo,
	MemoryTier,
	Message,
	NumberedMessage,
	PendingMcpElicitation,
	SessionWelcome,
	Task,
	Thread,
	TurnEnd,
	WsStreamChunk,
	YardExecutionEvent,
} from "@bound/shared";

/** Thread with computed fields from GET /api/threads listing. */
export interface ThreadListEntry extends Thread {
	messageCount: number;
	lastModel: string | null;
	/** Host display names for live boundless / external client sessions attached to this thread. */
	attachedSessionHosts: string[];
	/** Whether the thread currently has an active agent loop or running task.
	 *  Server-side derived so clients don't need to poll /status per-thread. */
	active: boolean;
}

/** Thread with computed fields from GET /api/threads/:id. */
export interface ThreadDetail extends Thread {
	/** Host display names for live boundless / external client sessions attached to this thread. */
	attachedSessionHosts: string[];
	/** The thread owner's `users.display_name`; null when the user row is missing. */
	userDisplayName: string | null;
	/** The main agent's configured name (#339); null when unset. */
	agentName: string | null;
	/** In an aux thread, the aux identity's name; null otherwise. */
	auxAgentName: string | null;
}

/** One live child thread from GET /api/threads/:id/children (#418). */
export interface ChildThreadSummary {
	id: string;
	title: string | null;
	/** The owning aux identity; null for a non-aux child thread. */
	agent_id: string | null;
	/** That identity's name; null when there is none. */
	agent_name: string | null;
	created_at: string;
	last_message_at: string;
}

/** GET /api/threads/:id/status */
export interface ThreadStatus {
	active: boolean;
	state: string | null;
	detail: unknown | null;
	tokens: number;
	model: string | null;
	/** The model the operator asked for (#391); absent on older servers. */
	requested_model?: string | null;
	/** The model that served the latest ok turn (#391); absent on older servers. */
	serving_model?: string | null;
	/** RouteId that served the latest ok turn (#391). */
	serving_route?: string | null;
	/** The original model when the latest ok turn was a refusal substitute (#391). */
	substituted_from?: string | null;
}

/** WS `llm:refusal` frame payload (#391). */
export interface LlmRefusalEvent {
	thread_id: string;
	task_id?: string;
	model: string;
	route_id: string | null;
	vendor: string;
	category: string | null;
	substitutable: boolean;
}

/** WS `llm:fallback` frame payload (#391). */
export interface LlmFallbackEvent {
	thread_id: string;
	task_id?: string;
	refused_model: string;
	substitute_model: string | null;
	credit_redeemed: boolean;
	policy_mode: "auto" | "never" | "custom";
}

/** WS `llm:rate_limit_parked` frame payload (#387). */
export interface LlmRateLimitParkedEvent {
	thread_id: string;
	task_id?: string;
	model: string;
	route_id: string | null;
	/** ISO instant the provider reported the usage limit resets. */
	resets_at: string;
	/** ISO instant the parked turn resumes automatically. */
	resume_at: string;
	resume_task_id: string;
}

/** WS `llm:rate_limit_park_cleared` frame payload (#387). */
export interface LlmRateLimitParkClearedEvent {
	thread_id: string;
	reason: "resumed" | "superseded" | "cancelled";
	cancelled_task_ids: string[];
}

export interface CreateThreadOptions {
	/**
	 * Optional interface/surface tag for the new thread. Must match
	 * `/^[a-z0-9-]+$/i` and be <= 32 chars. Defaults to `"web"` on the
	 * server when omitted. Typical values: `"web"`, `"boundless"`.
	 */
	interface?: string;
}

export interface SendMessageOptions {
	modelId?: string;
	fileId?: string;
	/** Multiple uploaded file attachments. Takes precedence over fileId when present. */
	fileIds?: string[];
	/**
	 * Sender's UTC offset in minutes, east-of-UTC positive (EDT=-240, JST=+540).
	 * Defaults to the host's local offset (`-new Date().getTimezoneOffset()`),
	 * which is correct for interactive clients running on the user's machine
	 * (browser, boundless). Override for non-interactive / proxied senders.
	 * Pass `null` to suppress stamping entirely.
	 */
	tzOffsetMinutes?: number | null;
	/**
	 * Called at most once, when a cancel dropped this message so that no turn answers it
	 * (#993). Kept only for the last message sent on a thread. Older daemons never drop one.
	 */
	onCancelled?: () => void;
	/**
	 * The turn that took this message started, or was running when the client reconnected
	 * (#986). Can repeat. Only from a daemon for which `reportsTurns` is true. `messages` are
	 * the client messages the turn has taken; output frames that name their run carry the same
	 * list (#1002).
	 */
	onTurnStarted?: (messages: NumberedMessage[]) => void;
	/**
	 * Called at most once, when that turn is over or the daemon refused the message (#986).
	 * Not called after `onCancelled`. Kept only for the last message sent on a thread.
	 */
	onTurnEnded?: (end: TurnEnd) => void;
}

export interface RedactMessageResult {
	redacted: true;
	messageId: string;
}

export interface RedactThreadResult {
	redacted: true;
	threadId: string;
	messagesRedacted: number;
	memoriesAffected: number;
}

/** File metadata without content, from GET /api/files listing. */
export type FileListEntry = Omit<AgentFile, "content">;

/** Task with computed fields from GET /api/tasks listing. */
export interface TaskListEntry extends Task {
	displayName: string;
	schedule: string | null;
	hostName: string | null;
	lastDurationMs: number | null;
}

/** Proposed advisories split by severity (`advisorySeverity` from `@bound/shared`). */
export interface AdvisoryCount {
	/** Advisories that need the operator. */
	red: number;
	/** Untriaged friction entries. */
	yellow: number;
}

export interface HostStatus {
	host_info: {
		uptime_seconds: number;
		active_loops: number;
	};
}

/** One `hosts` row as returned by `GET /api/status/network`. */
export interface NetworkHost {
	site_id: string;
	host_name: string;
	/** Raw `{"suite","pskPeers"}` JSON advertisement; null when the host publishes none. */
	sync_crypto?: string | null;
	/** The host's booted sync `crypto_suite`; null when it advertises none. */
	crypto_suite?: string | null;
	/** Peer site ids the host holds a pre-shared key for; null when it advertises none. */
	psk_peers?: string[] | null;
	[column: string]: unknown;
}

interface NetworkClientSession {
	connection_id: string;
	site_id: string;
}

/** One peer's host-local sync recovery state, as `boundctl sync-status` reports it. */
interface NetworkSyncRecovery {
	peer_site_id: string;
	/** Outbound replay to the peer is held until recovery completes. */
	replay_paused: boolean;
	first_missed_at: string | null;
	verification_blocked: string | null;
	merge_blocked: string | null;
}

export interface NetworkStatus {
	hosts: NetworkHost[];
	hub: { siteId: string; hostName: string } | null;
	syncState: Record<string, unknown>[];
	/** Host-local sync recovery state per peer (#1125). Absent on older servers. */
	syncRecovery?: NetworkSyncRecovery[];
	localSiteId: string;
	/** Distinct live boundless/client connections across the cluster. Absent on older servers. */
	clientSessions?: NetworkClientSession[];
}

export interface ClusterModelInfo {
	id: string;
	/**
	 * Logical model this row's backend serves (spec §2.1) — the selection key and
	 * a valid model hint. Optional because older servers omit it.
	 */
	logical_model?: string;
	/**
	 * User-facing display name (spec §2.1); the UI shows this, never the internal
	 * id. Optional because servers older than this field omit it.
	 */
	display_name?: string;
	provider: string;
	host: string;
	via: "local" | "relay";
	status: "local" | "online" | "offline?";
	/**
	 * Reasoning surface merged across the logical model's chat routes (any route
	 * supports it; union of ladders). Absent when unknown, including on older servers.
	 */
	reasoning?: ModelReasoningInfo;
}

/** A logical model's reasoning surface (`mergeRouteReasoning` in @bound/shared). */
export interface ModelReasoningInfo {
	supported: boolean;
	/** Union of supporting routes' ladders, ascending; absent when no ladder bounds it. */
	effort_values?: string[];
}

export interface ModelsResponse {
	models: ClusterModelInfo[];
	default: string;
}

/** One advertised route for a logical model, with supply + drain + health. */
export interface RouteSupplyInfo {
	route_id: string;
	site_id: string;
	host_name: string;
	provider: string | null;
	/** Output modality of this route; older servers omit it for chat routes. */
	modality?: "chat" | "decision";
	/** This route's user-facing display name (spec §2.1), or null when unadvertised. */
	display_name: string | null;
	/** The raw provider model id (e.g. `anthropic.claude-opus-5-5`), or null when unadvertised. */
	provider_model_id: string | null;
	drained: boolean;
	/** Operator reason recorded with the drain. Absent on older servers. */
	drain_reason?: string | null;
	/** ISO time the route was drained. Absent on older servers. */
	drained_at?: string | null;
	/**
	 * `healthy` | `backoff` | `half_open` as observed by the host that serves the
	 * route, else `unknown` (no observation: see `health_unknown_reason`).
	 */
	health: "healthy" | "backoff" | "half_open" | "unknown";
	/** Epoch-ms of the next half-open trial when `health === "backoff"`, else null. */
	next_trial_at: number | null;
	/** `local` (this host's router), `remote` (the serving host's snapshot), or null. Absent on older servers. */
	health_source?: "local" | "remote" | null;
	/** Epoch-ms when the observation was taken, on the answering server's clock. Absent on older servers. */
	health_observed_at?: number | null;
	/** Why `health` is `unknown`; null when known. Absent on older servers. */
	health_unknown_reason?: RouteHealthUnknownReason | null;
}

/** Why a route's health reads `unknown` (see GET /api/routing/models). */
export type RouteHealthUnknownReason =
	| "no_local_backend"
	| "peer_health_unavailable"
	| "heartbeat_stale"
	| "no_snapshot_yet"
	| "fetch_failed"
	| "fetch_timed_out"
	| "route_not_in_snapshot";

/** A dormant `route_order` entry whose RouteId is advertised nowhere. */
export interface StaleRouteInfo {
	/** Removal key only; never rendered. */
	route_id: string;
	host_name: string | null;
	provider: string | null;
}

/** Per-model refusal-fallback policy (mirrors ModelFallbackPolicy in @bound/shared). */
export type FallbackPolicyInfo =
	{ mode: "auto" } | { mode: "never" } | { mode: "custom"; models: string[] };

/** The per-model block the Settings › Models page renders. */
export interface ModelRoutingInfo {
	logical_model: string;
	/** The one user-facing name for this logical model (spec §2.1); never the grouping key. */
	display_name: string;
	route_order: string[] | null;
	fallback_policy: FallbackPolicyInfo;
	routes: RouteSupplyInfo[];
	stale_routes: StaleRouteInfo[];
	/** Merged reasoning surface; absent when unknown, including on older servers. */
	reasoning?: ModelReasoningInfo;
}

export interface RoutingModelsResponse {
	models: ModelRoutingInfo[];
}

/** The cluster-default fallback list, model roles, and alias overrides. */
export interface ClusterDefaultsResponse {
	default_fallback_models: string[];
	/**
	 * Cluster model-role / alias map (routing.model_roles). The built-in roles
	 * (default/heavy/fast for chat, decision for typed decisions) and custom
	 * aliases share this map from name to logical model.
	 */
	roles: {
		default?: string;
		heavy?: string;
		fast?: string;
		decision?: string;
		[name: string]: string | undefined;
	};
	aliases: Array<{ provider_key: string; logical_model: string | null }>;
	/** Logical model → reasoning effort (`routing.model_efforts`). */
	model_efforts: Record<string, string>;
}

/** One model group (`GET /api/routing/prompt-additions`, #568). */
export interface ModelGroupInfo {
	id: string;
	label: string;
	/** Seeded from `models.dev` family metadata. */
	seeded: boolean;
	members: string[];
	seed_members: string[];
	added: string[];
	excluded: string[];
}

/** A reusable system prompt addition and its attachments (#568). */
export interface PromptAdditionInfo {
	id: string;
	name: string;
	text: string;
	groups: string[];
	models: string[];
}

export interface PromptAdditionsResponse {
	groups: ModelGroupInfo[];
	additions: PromptAdditionInfo[];
}

/** Stale/dangling routing reference report (`GET /api/routing/references`). */
export interface ModelReferenceReportInfo {
	staleRouteOrderEntries: Array<{ logicalModel: string; routeId: string }>;
	staleRouteDrains: string[];
	staleModelAliases: Array<{ providerKey: string; logicalModel: string }>;
	staleFallbackModels: string[];
	danglingRoles: Array<{ role: string; logicalModel: string }>;
	danglingAgents: Array<{ agentName: string; logicalModel: string }>;
	/** `parked` is true when the scheduler poison-pill parked the task on its dead model. */
	danglingTasks: Array<{ taskId: string; logicalModel: string; parked: boolean }>;
	/** Parked tasks whose model is advertised again; they stay parked until resumed. */
	resumableParkedTasks: Array<{ taskId: string; logicalModel: string }>;
}

/** One recorded inference attempt within a turn (per-turn provenance footer). */
export interface TurnAttemptInfo {
	model_id: string;
	route_id: string | null;
	outcome: "ok" | "route-error" | "refusal";
	refusal_category: string | null;
	credit_redeemed: boolean;
	cost_usd: number;
}

/** A turn's provenance for the per-message footer. */
export interface TurnProvenanceInfo {
	id: string;
	created_at: string;
	model_id: string;
	route_id: string | null;
	/**
	 * `verified` (the route was observed delivering output), `uncertain` (a
	 * route was recorded without execution evidence), or `none`.
	 * Absent on older servers.
	 */
	route_attribution?: "verified" | "uncertain" | "none";
	substituted_from: string | null;
	status: string | null;
	cost_usd: number | null;
	/** Every attempt executed this turn, when the turn ran more than one; else null. */
	attempts: TurnAttemptInfo[] | null;
}

export interface ThreadProvenanceResponse {
	turns: TurnProvenanceInfo[];
}
export interface CancelResult {
	cancelled: true;
	thread_id: string;
	/**
	 * False when the host that answered stopped no run, waiting turn or background tool.
	 * Absent from older daemons.
	 */
	run_stopped?: boolean;
	/**
	 * What was stopped: a `run`, a `waiting_turn` (for client calls or a usage limit), a
	 * `background_tool`, or `queued_work` that will not start a turn. Absent from older daemons.
	 */
	stopped?: string[];
	/** Notifications kept for the thread's next turn. Absent when none wait (#998). */
	waiting_notifications?: number;
	/** Steps that failed after the run was told to stop. Absent when none did. */
	failed_steps?: string[];
	/**
	 * Other hosts asked to stop the turn (#1077), each with its own answer. Absent when no
	 * other host may run it, and from older daemons. `run_stopped`/`stopped` above already
	 * include what hosts that answered stopped.
	 */
	hosts?: HostCancelReport[];
}

/** One other host's answer to a forwarded stop (#1077). */
export interface HostCancelReport {
	site_id: string;
	host: string;
	/** Only `answered` confirms anything; every other status means not confirmed there. */
	status: "answered" | "unreachable" | "no_answer" | "unsupported" | "failed" | "expired";
	run_stopped?: boolean;
	/** A turn newer than the stop was left running there. */
	run_spared?: boolean;
	stopped?: string[];
	/** Answer to a stop sent only if the wake had not started (external wakes). */
	wake?: "void" | "ended" | "refused" | "running";
}

/** Launch defaults a BMS MCP bundle's `manifest.json` proposes (#589). */
export interface BmsMcpBundleManifest {
	name?: string;
	command?: string;
	args?: string[];
	env?: Record<string, string>;
	runtimes?: string[];
}

/** `POST /api/mcp/bms/bundle/inspect`: a preview of an uploaded bundle. */
export interface BmsMcpBundleInspection {
	/** The server name the upload would use, when valid; else null. */
	name: string | null;
	manifest: BmsMcpBundleManifest | null;
	files: number;
	total_bytes: number;
	stripped_prefix: string | null;
	warnings: string[];
	/** Whether a BMS server with `name` is already registered. */
	exists: boolean;
}

/** Operator overrides for a bundle upload; omitted launch fields use the manifest. */
export interface BmsMcpBundleUploadInput {
	name?: string;
	command?: string;
	args?: string[];
	env?: Record<string, string>;
	/** Pass an empty array to clear any runtimes declared by the manifest. */
	runtimes?: string[];
	/** Guest network access; defaults to `deny`. */
	network?: "deny" | "allow";
	/** Overwrite an existing server of the same name. */
	replace?: boolean;
}

/** `POST /api/mcp/bms/bundle` result. */
export interface BmsMcpBundleUploadResult {
	server: ClusterBmsMcpServerMetadata;
	files: number;
	stripped_prefix: string | null;
	warnings: string[];
}

export interface MemoryGraphNode {
	key: string;
	value: string;
	tier: MemoryTier;
	source: string | null;
	sourceThreadTitle: string | null;
	lineIndex: number | null;
	modifiedAt: string;
}

export interface MemoryGraphEdge {
	sourceKey: string;
	targetKey: string;
	relation: string;
	modifiedAt: string;
}

export interface MemoryGraphResponse {
	nodes: MemoryGraphNode[];
	edges: MemoryGraphEdge[];
	/** Live main-namespace nodes, before the overview limit. */
	totalNodes: number;
	/** Live edges whose endpoints are live main-namespace nodes, before overview limits. */
	totalEdges: number;
}

/** One curated memory entry (#469). `agent` is the aux namespace name, null = main. */
export interface MemoryEntry {
	key: string;
	value: string;
	tier: MemoryTier;
	source: string | null;
	agent: string | null;
	created_at: string;
	modified_at: string;
	last_accessed_at: string | null;
}

export interface MemoryEntryEdge {
	source_key: string;
	target_key: string;
	relation: string;
	weight: number;
	context: string | null;
	direction: "out" | "in";
	modified_at: string;
}

export interface MemoryListFilter {
	tier?: MemoryTier;
	/** Literal key prefix. */
	prefix?: string;
	/** Case-insensitive substring over key and value. */
	q?: string;
	/** Aux-agent namespace name; omitted = main agent. */
	agent?: string;
	limit?: number;
	offset?: number;
}

export interface MemoryListResponse {
	entries: MemoryEntry[];
	total: number;
	limit: number;
	offset: number;
}

export interface MemoryEntryDetail {
	entry: MemoryEntry;
	edges: MemoryEntryEdge[];
}

export interface MemorySetRequest {
	key: string;
	value?: string;
	tier?: MemoryTier;
	agent?: string;
}

export interface MemorySetResult {
	entry: MemoryEntry;
	created: boolean;
}

export interface MemoryForgetResult {
	deleted: number;
	edges_removed: number;
	keys: string[];
}

export interface MemoryConnectRequest {
	source_key: string;
	target_key: string;
	relation: string;
	weight?: number;
	context?: string;
	agent?: string;
}

export interface MemoryDisconnectRequest {
	source_key: string;
	target_key: string;
	relation?: string;
	agent?: string;
}

export interface MemoryCurationMeta {
	tiers: MemoryTier[];
	relations: string[];
	agents: string[];
	pinned: { count: number; count_cap: number; size_cap: number };
}

export type {
	CacheMarker,
	ContextDebugInfo,
	ContextSection as ContextDebugSection,
	CrossThreadSource,
} from "@bound/shared";

export interface ContextDebugTurn {
	turn_id: string;
	model_id: string;
	tokens_in: number;
	tokens_out: number;
	/**
	 * Cache-read tokens reported by the LLM driver for this turn. Sum of cache
	 * hits across all breakpoints (the AI SDK aggregates). Null on rows from
	 * before cache reporting was wired up; 0 on turns with no cache hits.
	 */
	tokens_cache_read: number | null;
	/**
	 * Cache-write tokens reported by the LLM driver for this turn. Indicates a
	 * breakpoint seeded a fresh cache entry. Null on rows from before cache
	 * reporting was wired up; 0 on turns with no cache writes.
	 */
	tokens_cache_write: number | null;
	context_debug: ContextDebugInfo;
	created_at: string;
}

/**
 * Payload of the `context:debug` WebSocket event. Matches the wire shape the
 * server broadcasts (see `handleContextDebug` in web/src/server/websocket.ts
 * and `BoundEvents["context:debug"]` in @bound/shared): the debug info for
 * ONE just-recorded turn, not the full ContextDebugTurn REST row.
 */
export interface ContextDebugEvent {
	thread_id: string;
	turn_id: string;
	debug: ContextDebugInfo;
}

/**
 * Cluster-wide token/cost totals for a time range, as served by
 * `GET /api/metrics` (the `tokens.totals` slice). The spoke's own web server
 * aggregates these from the synced `turns` table, so the numbers cover the
 * whole cluster without any hub round-trip.
 */
export interface MetricsTokenTotals {
	tokens_in: number;
	tokens_out: number;
	cache_read: number;
	cache_write: number;
	cost_usd: number;
	turn_count: number;
	error_count: number;
}

export interface ConnectorBindingEntry {
	id: string;
	server_name: string;
	event_name: string;
	event_args: unknown;
	event_args_raw: string;
	delivery_mode: string;
	cursor: string | null;
	task_id: string | null;
	created_at: string;
	modified_at: string;
	task_status: string | null;
	task_thread_id: string | null;
	task_trigger_spec: string | null;
	/**
	 * Model that runs deliveries for this binding. Stored on the backing event
	 * task's `model_hint` (mirrored onto its delivery thread), since
	 * `connector_handles` has no model column. Null means "use the cluster default".
	 */
	model_hint: string | null;
	thread_title: string | null;
}

export interface ConnectorBindingsResponse {
	bindings: ConnectorBindingEntry[];
}

export interface UpdateConnectorBindingOptions {
	/**
	 * Three-state, matching the webhook and RSS PATCH contract:
	 *   omitted        → leave the existing model alone
	 *   null or ""     → clear back to the cluster default
	 *   non-empty str  → set the model
	 */
	model_hint?: string | null;
}

export interface WebhookListEntry {
	id: string;
	name: string;
	signature_format: string;
	description: string | null;
	task_id: string;
	thread_id: string;
	created_at: string;
	modified_at: string;
	/**
	 * Custom system prompt addition for the webhook's event handler.
	 * Stored on the linked event task (`tasks.system_prompt_addition`) and
	 * surfaced here by the server so the UI can pre-populate edit forms.
	 * Null when no custom prompt has been configured.
	 */
	prompt: string | null;
	/**
	 * Model hint applied to the webhook's event task (and its delivery thread).
	 * Stored on `tasks.model_hint`; null means "use the cluster default model".
	 */
	model_hint: string | null;
	/**
	 * When true, the webhook's event task runs with conversation history
	 * suppressed — each delivery starts from a clean context window. Saves
	 * tokens for stateless webhook handlers and partially mitigates the
	 * retrieve_task spin pattern (#51) by removing the prior-cycle echo.
	 * Stored as 0/1 on `tasks.no_history` and coerced to a boolean here.
	 */
	no_history: boolean;
	/** ISO 8601 timestamp of the linked event task's last run, or null if never fired. */
	last_run_at?: string | null;
}

export interface WebhookCreateResponse extends WebhookListEntry {
	secret: string; // Only present on create
}

export interface WebhookRotateResponse {
	secret: string;
}

/**
 * One entry in the cluster-wide webhook URL enumeration. See #36.
 *
 * `source` distinguishes:
 *   - `hub`: derived from `sync.hub` config (only present on spokes — the
 *     hub's webhook URL is typically the public surface external services
 *     should use).
 *   - `local`: derived from this host's sync server bind config. May appear
 *     more than once when the bind host expands (e.g. `0.0.0.0` → both the
 *     bind address and a `localhost` alias for convenience).
 *   - `cluster`: derived from a peer host's announced `sync_url`. The local
 *     site_id is excluded to avoid duplicating the local entry.
 */
interface WebhookUrlEntry {
	url: string;
	source: "hub" | "local" | "cluster";
	/** Cluster source: the peer host's display name. Local: this host's name. */
	host_name?: string;
	/** Cluster source: the peer host's site_id. */
	site_id?: string;
}

export interface WebhookUrlsResponse {
	name: string;
	urls: WebhookUrlEntry[];
}

/**
 * State of the cluster-wide unauthenticated-webhook kill switch (#195).
 * When false (the default), `signature_format: "none"` webhooks cannot be
 * created and existing ones receive no deliveries.
 */
export interface WebhookUnauthenticatedSwitch {
	allow_unauthenticated: boolean;
}

export interface CreateWebhookOptions {
	name: string;
	format?: string;
	description?: string;
	prompt?: string;
	/**
	 * Optional model hint for the webhook's event task. Omit / null / empty
	 * string all leave the task on the cluster default model.
	 */
	model_hint?: string | null;
	/**
	 * When true, the webhook's event task is created with no_history=1.
	 * Defaults to false (history enabled). See WebhookListEntry.no_history.
	 */
	no_history?: boolean;
}

export interface UpdateWebhookOptions {
	description?: string;
	prompt?: string;
	format?: string;
	/**
	 * Three-state semantics, mirroring the server PATCH route:
	 *   omitted        → leave existing model_hint alone
	 *   null or ""     → clear back to the cluster default
	 *   non-empty str  → set the model_hint
	 */
	model_hint?: string | null;
	/**
	 * Two-state semantics on PATCH:
	 *   omitted   → leave the no_history flag alone
	 *   true/false → set the flag explicitly
	 * Non-boolean values are rejected by the server with HTTP 400.
	 */
	no_history?: boolean;
}

export interface RssFeedListEntry {
	id: string;
	name: string;
	url: string;
	description: string | null;
	poll_interval_seconds: number;
	task_id: string;
	thread_id: string;
	created_at: string;
	modified_at: string;
	/** task.system_prompt_addition surfaced on the feed (see WebhookListEntry.prompt). */
	prompt: string | null;
	/** tasks.model_hint; null means "use the cluster default model". */
	model_hint: string | null;
	/** tasks.no_history coerced to a boolean (see WebhookListEntry.no_history). */
	no_history: boolean;
	/** ISO 8601 timestamp of the linked event task's last run, or null if never fired. */
	last_run_at?: string | null;
	/** ISO 8601 timestamp of the poller's latest attempt, or null before the first poll. */
	last_polled_at?: string | null;
	/** Why the latest poll failed; null after a healthy poll (including a valid empty feed). */
	last_error?: string | null;
}

export interface CreateRssFeedOptions {
	name: string;
	/** Feed URL — must be http(s). */
	url: string;
	description?: string;
	prompt?: string;
	/** Poll cadence in seconds; server default 900, floor 60. */
	poll_interval_seconds?: number;
	/** See CreateWebhookOptions.model_hint. */
	model_hint?: string | null;
	/** See CreateWebhookOptions.no_history. */
	no_history?: boolean;
}

export interface UpdateRssFeedOptions {
	url?: string;
	description?: string;
	prompt?: string;
	poll_interval_seconds?: number;
	/** Three-state semantics — see UpdateWebhookOptions.model_hint. */
	model_hint?: string | null;
	/** Two-state semantics — see UpdateWebhookOptions.no_history. */
	no_history?: boolean;
}

export type CheckTriggerModeName = "on_nonzero" | "on_change" | "on_nonempty";

/** A scheduled pre-check (#473) as served by `/api/checks`. */
export interface CheckListEntry {
	id: string;
	name: string;
	description: string | null;
	command: string;
	interval_seconds: number;
	timeout_seconds: number;
	trigger_mode: CheckTriggerModeName;
	last_run_at: string | null;
	last_exit_code: number | null;
	last_error: string | null;
	last_fired_at: string | null;
	task_id: string | null;
	thread_id: string | null;
	created_at: string;
	modified_at: string;
	prompt: string | null;
	model_hint: string | null;
	no_history: boolean;
	/** Operator-paused: the runner skips it on cadence (#491). */
	paused: boolean;
	/** Headless `boundless --workspace` target (`name` / `name@host`), or null (#491). */
	workspace: string | null;
}

export interface CreateCheckOptions {
	name: string;
	command: string;
	trigger_mode?: CheckTriggerModeName;
	/** Cadence in seconds; server default 300, floor 60. */
	interval_seconds?: number;
	timeout_seconds?: number;
	description?: string;
	prompt?: string;
	model_hint?: string | null;
	no_history?: boolean;
	/** `name` or `name@host`; omit or empty for no workspace. */
	workspace?: string | null;
	paused?: boolean;
}

export interface UpdateCheckOptions {
	command?: string;
	trigger_mode?: CheckTriggerModeName;
	interval_seconds?: number;
	timeout_seconds?: number;
	description?: string;
	prompt?: string;
	/** Three-state semantics — see UpdateWebhookOptions.model_hint. */
	model_hint?: string | null;
	no_history?: boolean;
	/** Present sets the workspace; null or `""` clears it. */
	workspace?: string | null;
	paused?: boolean;
}

/** Result of `POST /api/checks/:id/run` (the runner's CheckRunResult). */
export interface CheckRunResult {
	check: string;
	ran_at: string;
	exit_code: number | null;
	timed_out: boolean;
	stdout: string;
	stderr: string;
	stdout_truncated: boolean;
	stderr_truncated: boolean;
	output_hash: string | null;
	fired: boolean;
	delivered: boolean;
	seeded: boolean;
	error: string | null;
}

export interface ApiErrorBody {
	error: string;
	details?: unknown;
}

export interface ToolDefinition {
	type: "function";
	function: {
		name: string;
		description: string;
		parameters: Record<string, unknown>;
	};
}

export interface ToolCallRequest {
	call_id: string;
	/**
	 * Names this one call; two calls can share a `call_id` (#1012). The client adds it to
	 * the result itself. Absent from older daemons.
	 */
	entry_id?: string;
	thread_id: string;
	tool_name: string;
	arguments: Record<string, unknown>;
	trace_context?: string; // W3C trace context JSON (optional)
	/** The client messages of the turn that made the call, naming its run (#1002). Absent from older daemons. */
	messages?: NumberedMessage[];
}

export interface ToolCallResult {
	call_id: string;
	thread_id: string;
	content: string | ContentBlock[];
	is_error?: boolean;
	trace_data?: string; // serialized span array JSON (optional)
}

export interface ToolCancelEvent {
	callId: string;
	threadId: string;
	/** The `entry_id` of the cancelled call, if the daemon sent one. */
	entryId?: string;
	reason?: string;
}

/**
 * Connection state of a BoundClient's WebSocket.
 *
 * - `connecting`: a connection attempt is in flight (initial connect, or a
 *   reconnect after a drop). The socket exists but `onopen` has not fired.
 * - `connected`: the socket is open and ready to send/receive.
 * - `disconnected`: no socket, or the socket closed and we are in the
 *   reconnect backoff window before the next attempt is scheduled.
 */
export type ConnectionState = "connecting" | "connected" | "disconnected";

/** A daemon-owned terminal tab (#613). */
export interface TerminalSessionInfo {
	id: string;
	title: string;
	cols: number;
	rows: number;
	created_at: string;
	status: "running" | "exited";
	exit_code: number | null;
}

export interface BoundClientEvents {
	/** `turn_messages`, on an alert: the client messages of the turn that wrote it (#1002). */
	"message:created": (msg: Message & { turn_messages?: NumberedMessage[] }) => void;
	"file:updated": (data: { path: string; operation: string }) => void;
	"mcp_challenges:updated": (data: Record<string, never>) => void;
	"mcp_elicitations:updated": (
		data:
			| { kind: "created"; elicitation: PendingMcpElicitation }
			| { kind: "resolved"; id: string; action: "accept" | "decline" | "cancel" },
	) => void;
	"context:debug": (data: ContextDebugEvent) => void;
	"thread:status": (data: {
		thread_id: string;
		active: boolean;
		state: string | null;
		tokens: number;
		model: string | null;
	}) => void;
	/** `messages`: the client messages of the turn that streamed it, naming its run (#1002). */
	"stream:chunk": (data: {
		thread_id: string;
		chunk: WsStreamChunk;
		messages?: NumberedMessage[];
	}) => void;
	"aux:started": (data: {
		thread_id: string;
		parent_thread_id: string;
		agent_name: string;
		call_id?: string;
		background?: boolean;
	}) => void;
	"aux:completed": (data: {
		thread_id: string;
		parent_thread_id: string;
		call_id?: string;
	}) => void;
	/**
	 * The aux runs still executing under a thread, sent on every subscribe
	 * (empty included) so a reconnecting client drops cards whose
	 * `aux:completed` it missed (#1063).
	 */
	"aux:active": (data: {
		type: "aux:active";
		thread_id: string;
		runs: Array<{
			thread_id: string;
			parent_thread_id: string;
			agent_name: string;
			call_id?: string;
			background?: boolean;
		}>;
	}) => void;
	"yard:execution": (data: YardExecutionEvent) => void;
	/** A classified model refusal on a thread (#391), broadcast live to its subscribers. */
	"llm:refusal": (data: LlmRefusalEvent) => void;
	/** The outcome of a refusal-fallback walk on a thread (#391). */
	"llm:fallback": (data: LlmFallbackEvent) => void;
	/** A turn parked on a single-route usage limit until its reset (#387). */
	"llm:rate_limit_parked": (data: LlmRateLimitParkedEvent) => void;
	/** A parked turn resumed or its resume was superseded/cancelled (#387). */
	"llm:rate_limit_park_cleared": (data: LlmRateLimitParkClearedEvent) => void;
	/**
	 * Number of background (deferred, #76) tool calls in flight on a thread.
	 * Server-recomputed on every change, so a client that missed a frame resyncs
	 * to truth rather than drifting the way local tallying would.
	 */
	"background:count": (data: { thread_id: string; count: number }) => void;
	/**
	 * A thread's title changed (#540): generated, renamed, or synced from
	 * another host. Sent to the thread's subscribers.
	 */
	"thread:updated": (data: {
		type: "thread:updated";
		thread_id: string;
		title: string | null;
	}) => void;
	/** Live `notifications/progress` update for an in-flight MCP tool call (#521). */
	"mcp:progress": (data: {
		thread_id: string;
		server: string;
		tool: string;
		progress: number;
		total?: number;
		message?: string;
	}) => void;
	/** A daemon-side tool call started on a thread (#655); clears when its tool_result lands. */
	"tool:output": (data: import("@bound/shared/shell-output").ToolOutputEvent) => void;
	"tool:started": (data: {
		thread_id: string;
		call_id: string;
		tool: string;
		args: Record<string, unknown>;
	}) => void;
	"tool:call": (call: ToolCallRequest) => void;
	"tool:cancel": (event: ToolCancelEvent) => void;
	/** A thread was bound to this headless workspace session (#342). */
	"workspace:thread_bound": (event: { type: string; thread_id: string }) => void;
	/** A thread's workspace binding went away (unbound, rebound, or thread deleted). */
	"workspace:thread_unbound": (event: { type: string; thread_id: string }) => void;
	/**
	 * The daemon dropped this connection's subscription to `thread_id` (#695):
	 * a newer tool-bearing session with the same satellite ref took over the
	 * thread. No further live frames for that thread reach this connection.
	 */
	"session:evicted": (event: { type: string; thread_id: string; reason: string }) => void;
	/** The daemon's terminal sessions (#613): a `terminal:list` reply or a list change. */
	"terminal:sessions": (event: { type: string; sessions: TerminalSessionInfo[] }) => void;
	/** A `terminal:create` succeeded; `request_id` echoes the request. */
	"terminal:created": (event: {
		type: string;
		session: TerminalSessionInfo;
		request_id?: string;
	}) => void;
	/** Attached to a session: `replay` is its scrollback, oldest first. */
	"terminal:attached": (event: {
		type: string;
		session: TerminalSessionInfo;
		replay: string;
	}) => void;
	"terminal:output": (event: { type: string; session_id: string; data: string }) => void;
	"terminal:notice": (event: { type: string; session_id: string; message: string }) => void;
	/** The session's shell ended; the session stays listed until closed. */
	"terminal:exit": (event: {
		type: string;
		session_id: string;
		session: TerminalSessionInfo;
	}) => void;
	"terminal:closed": (event: { type: string; session_id: string }) => void;
	"terminal:error": (event: {
		type: string;
		code: string;
		message: string;
		session_id?: string;
		request_id?: string;
	}) => void;
	error: (err: Event | Error | { code: string; message: string }) => void;
	open: () => void;
	close: () => void;
	/** Fires whenever the client's connection state transitions. */
	"connection:state": (state: ConnectionState) => void;
	/** A reconnect reached a daemon build other than the one this client started against (#344). */
	"daemon:version_changed": (data: { previous: SessionWelcome; current: SessionWelcome }) => void;
}
// --- OAuth provider login (#329) ---

/** OAuth providers the web UI can sign in. */
export type OAuthProviderKind = "github-copilot" | "chatgpt-oauth";

/** Lifecycle of one web-UI OAuth login session. */
export type OAuthSessionStatus = "pending" | "completed" | "error" | "cancelled";

/** One login session, as `GET /api/oauth/providers/:id/status` returns it. */
export interface OAuthLoginSession {
	sessionId: string;
	backendId: string;
	flow: "device_code" | "pkce";
	status: OAuthSessionStatus;
	error?: string;
	/** Tokens saved, but the running backend did not pick them up. */
	warning?: string;
	accountLabel?: string;
	startedAt: string;
	finishedAt?: string;
	verificationUri?: string;
	userCode?: string;
	expiresAt?: string;
	authorizeUrl?: string;
	callbackListening?: boolean;
	/** The host catching the localhost:1455 callback, while `callbackListening`. */
	callbackHost?: OAuthCaptureHost;
	/** Why no callback listener runs (port busy, peer unreachable); paste instead. */
	callbackError?: string;
}

/**
 * A host that can catch the ChatGPT localhost:1455 redirect: the serving host
 * (`remote: false`) or an online peer that relays the callback back (#329).
 */
export interface OAuthCaptureHost {
	siteId: string;
	hostName: string;
	remote: boolean;
}

/** A declared OAuth backend on the serving host. */
export interface OAuthProviderInfo {
	id: string;
	provider: OAuthProviderKind;
	authenticated: boolean;
	/** Access-token expiry (ISO). The backend refreshes it automatically. */
	expiresAt?: string;
	accountLabel?: string;
	/** True when the web server is loopback-bound, so a callback listener is reachable. */
	loopback: boolean;
	/** The latest login session for this backend, if any. */
	session: OAuthLoginSession | null;
	/**
	 * The host that declares the backend (#448): the serving host
	 * (`remote: false`) or an online peer that runs the login on the serving
	 * host's behalf. Absent from daemons that predate cross-host login.
	 */
	host?: OAuthCaptureHost;
}

export interface OAuthProvidersResponse {
	/** False when the host runs no OAuth login support. */
	available: boolean;
	/** Declared backends, then Antigravity when the Antigravity leader lists it. */
	providers: Array<OAuthProviderInfo | AntigravityProviderInfo>;
	/** Where a ChatGPT callback can be caught: the serving host first, then online peers. */
	captureHosts?: OAuthCaptureHost[];
	/** Online peers whose OAuth backends could not be listed (#448). */
	unreachableHosts?: Array<{ siteId: string; hostName: string; error: string }>;
}

/** `POST /api/oauth/providers/:id/start` for a github-copilot backend. */
export interface OAuthDeviceCodeStart {
	flow: "device_code";
	sessionId: string;
	verificationUri: string;
	userCode: string;
	/** Seconds until the device code expires. */
	expiresIn: number;
}

/** `POST /api/oauth/providers/:id/start` for a chatgpt-oauth backend. */
export interface OAuthPkceStart {
	flow: "pkce";
	sessionId: string;
	authorizeUrl: string;
	/** True when a 127.0.0.1:1455 callback listener will complete the login on its own. */
	callbackListening: boolean;
	/** The host catching the callback, while `callbackListening`. */
	callbackHost?: OAuthCaptureHost;
	/** Why no callback listener runs; the paste fallback is the way in. */
	callbackError?: string;
	supportsPasteFallback: true;
}

/** Options for `POST /api/oauth/providers/:id/start`. */
export interface OAuthLoginStartOptions {
	/** `local`, a peer site id, or `auto` (default): where to catch the ChatGPT callback. */
	captureHost?: string;
	/** Site id of the host that declares the backend (#448). Omit for the serving host. */
	host?: string;
}

export type OAuthLoginStart = OAuthDeviceCodeStart | OAuthPkceStart;

// --- Antigravity sign-in (2026-12-29-antigravity-external-turns.md R-ET24, R-ET67-R-ET69) ---

/** Phase of the one Antigravity sign-in on the leader. */
export type AntigravitySignInStatus =
	"idle" | "awaiting_code" | "awaiting_confirmation" | "signed_in" | "failed" | "cancelled";

/** `GET /api/oauth/providers/antigravity/status` and the other sign-in actions. */
export interface AntigravitySignInView {
	sessionId: string;
	backendId: string;
	flow: "agy_login";
	status: AntigravitySignInStatus;
	/** The `agy login --no-browser` sign-in link, while `awaiting_code`. */
	url?: string;
	/** The R-ET24 telemetry notice, while signing in. */
	notice?: string;
	/** The account `agy login --status` names (R-ET68). */
	account?: string;
	/** Signed in, but the sign-in layer was not deleted. */
	warning?: string;
	error?: string;
}

/** The Antigravity entry in `GET /api/oauth/providers`, listed once, by the leader. */
export interface AntigravityProviderInfo {
	id: string;
	provider: "antigravity";
	authenticated: boolean;
	/** Bound cannot change the account's Enable Telemetry setting (R-ET24). */
	notice: string;
	loopback: boolean;
	session: AntigravitySignInView | null;
	/** The leader that listed it. */
	host?: OAuthCaptureHost;
}

/** `POST /api/oauth/providers/antigravity/start`. */
export interface AntigravitySignInStart {
	flow: "agy_login";
	sessionId: string;
	url: string;
	notice: string;
}

/** `POST /api/oauth/providers/antigravity/sign_out`. */
export interface AntigravitySignOutResult {
	backendId: string;
	authenticated: false;
}
