import type { CredentialRow } from "./credentials.js";

export type MessageRole =
	"user" | "assistant" | "system" | "developer" | "alert" | "tool_call" | "tool_result" | "purge";

export type TaskType = "cron" | "deferred" | "event" | "heartbeat" | "consolidation";

/** Perpetual system task types the scheduler re-arms; no cancel path accepts them (#1032). */
export const UNCANCELLABLE_TASK_TYPES = ["heartbeat", "consolidation"] as const;

export function isUncancellableTaskType(type: string): boolean {
	return (UNCANCELLABLE_TASK_TYPES as readonly string[]).includes(type);
}

export type TaskStatus = "pending" | "claimed" | "running" | "completed" | "failed" | "cancelled";

export type InjectMode = "results" | "status" | "file";

export type AdvisoryType =
	| "cost"
	| "frequency"
	| "memory"
	| "model"
	| "general"
	// Staged rollout halted after a host failed to upgrade (#344).
	| "rollout"
	// Route-health advisories (#285, R-RT13): auth refresh failed (re-login
	// required) and sustained non-refusal driver-bug 400s on a route.
	| "route_auth_expired"
	| "route_driver_bug"
	// Route/model removal lifecycle (#288, R-MC13): a cluster role or aux-agent
	// model_hint points at a logical model advertised by no non-deleted host
	// (decommissioned). Auto-resolves when the model is re-advertised.
	| "model_reference_dangling"
	// Friction entries (#343): a non-blocking error or warning signature, deduped
	// by its normalized title. `action` empty = untriaged.
	| "friction";

export type AdvisoryStatus = "proposed" | "approved" | "dismissed" | "deferred" | "applied";

export type MemoryTier = "pinned" | "summary" | "default" | "detail";

export type SyncedTableName =
	| "users"
	| "threads"
	| "messages"
	| "semantic_memory"
	| "tasks"
	| "files"
	| "hosts"
	| "cluster_config"
	| "advisories"
	| "skills"
	| "agents"
	| "memory_edges"
	| "connector_handles"
	| "webhooks"
	| "rss_feeds"
	| "checks"
	| "client_sessions"
	| "mcp_auth_challenges"
	| "model_routing_rules"
	| "route_drains"
	| "model_aliases"
	| "turns"
	| "credentials"
	| "api_usage";
/**
 * Reducer modes. `credential-generation` (R-CS27) orders rows by
 * `(generation, modified_at, updated_by)` instead of `modified_at` alone.
 */
export type ReducerType = "lww" | "append-only" | "credential-generation";

/**
 * Base shape for every synced-table row. All synced tables soft-delete:
 * `deleted = 0` is live, `deleted = 1` is tombstoned (invariant #2 — physical
 * DELETE is forbidden on synced tables). Stored as INTEGER; bun:sqlite reads it
 * back as `number`, so the type is `number` rather than a `0 | 1` literal union
 * to avoid casts at every read boundary.
 */
export interface SoftDeletable {
	deleted: number;
}

export interface User extends SoftDeletable {
	id: string;
	display_name: string;
	platform_ids: string | null;
	first_seen_at: string;
	modified_at: string;
}

export interface Thread extends SoftDeletable {
	id: string;
	user_id: string;
	interface: string;
	host_origin: string;
	color: number;
	title: string | null;
	summary: string | null;
	summary_through: string | null;
	summary_model_id: string | null;
	extracted_through: string | null;
	/** #480: JSON summary coverage record (cursor, input accounting, retry state). */
	summary_coverage?: string | null;
	created_at: string;
	last_message_at: string;
	modified_at: string;
	model_hint: string | null;
	/** #201: NULL = main agent; non-null = auxiliary-agent identity */
	agent_id?: string | null;
	/** #201: dispatching parent thread for aux conversations */
	parent_thread_id?: string | null;
}

export interface Message extends SoftDeletable {
	id: string;
	thread_id: string;
	role: MessageRole;
	content: string;
	model_id: string | null;
	tool_name: string | null;
	created_at: string;
	modified_at: string | null;
	host_origin: string;
	exit_code: number | null;
	metadata: string | null;
}

export interface SemanticMemory extends SoftDeletable {
	id: string;
	key: string;
	value: string;
	source: string | null;
	created_at: string;
	modified_at: string;
	last_accessed_at: string | null;
	tier: MemoryTier;
	/** #201: NULL = main agent; auxiliary-agent namespace partition. */
	agent_id?: string | null;
}

export interface Task extends SoftDeletable {
	id: string;
	type: TaskType;
	status: TaskStatus;
	trigger_spec: string;
	payload: string | null;
	thread_id: string | null;
	origin_thread_id: string | null;
	claimed_by: string | null;
	claimed_at: string | null;
	lease_id: string | null;
	next_run_at: string | null;
	last_run_at: string | null;
	run_count: number;
	max_runs: number | null;
	requires: string | null;
	model_hint: string | null;
	no_history: number;
	inject_mode: InjectMode;
	depends_on: string | null;
	require_success: number;
	alert_threshold: number;
	consecutive_failures: number;
	event_depth: number;
	no_quiescence: number;
	/** 1 when the task opts into its model's fallback chain if the primary model_hint is unresolvable (model-routing §6.3). */
	allow_fallback: number;
	/**
	 * Durable user identity the task runs as: a `users.id`, or
	 * `SYSTEM_TASK_OWNER` for system-produced tasks. Set by the producer from
	 * a trusted caller, never from caller-supplied context. NULL only on rows
	 * written before the column existed; the scheduler resolves those
	 * fail-closed.
	 */
	owner_user_id: string | null;
	/** Ordering keys (#1112). NULL on rows written before they existed; set by the core write helpers. */
	settings_modified_at?: string | null;
	run_epoch?: number | null;
	run_gen?: number | null;
	run_gen_key?: string | null;
	run_modified_at?: string | null;
	/** #1085 R-ET174: JSON `{wakeId, routeSiteId}` of the run's current external wake; NULL when none. */
	external_wake?: string | null;
	system_prompt_addition: string | null;
	heartbeat_at: string | null;
	result: string | null;
	error: string | null;
	created_at: string;
	created_by: string | null;
	modified_at: string;
}

/**
 * Owner of system-produced tasks (heartbeat, consolidation, webhook / check /
 * RSS / connector event bindings). Matches the `user_id` those producers give
 * their delivery threads. Never assigned from agent tool input.
 */
export const SYSTEM_TASK_OWNER = "system";

export interface Webhook extends SoftDeletable {
	id: string;
	name: string;
	secret: string;
	signature_format: SignatureFormat;
	description: string | null;
	task_id: string;
	thread_id: string;
	created_at: string;
	modified_at: string;
}

/**
 * A polled RSS/Atom feed bound to a thread + event task, mirroring the
 * webhook three-row pattern (feed row + delivery thread + `event` task with
 * `trigger_spec: rss:<name>`). Unlike webhooks (push), feeds are PULLED by
 * the leader-gated poller in @bound/platforms, which writes one passive
 * `rss_intake` relay_inbox row per new item and emits `connector:event` so
 * the scheduler folds items into the task wakeup via buildEventWakeupContent.
 */
export interface RssFeed extends SoftDeletable {
	id: string;
	name: string;
	/** Feed URL (http/https). */
	url: string;
	description: string | null;
	/** Poll cadence in seconds (poller enforces a 60s floor). */
	poll_interval_seconds: number;
	/**
	 * JSON array of item GUIDs already delivered, newest last, capped at
	 * RSS_SEEN_GUIDS_CAP. This is the durable dedup cursor: relay_inbox
	 * idempotency keys are pruned with the inbox, so seen-state must live on
	 * the synced row to survive leader failover without re-delivering the
	 * whole feed.
	 */
	seen_guids: string | null;
	/** When the poller last attempted this feed (ISO 8601), or null before the first poll. */
	last_polled_at: string | null;
	/**
	 * Why the latest poll failed (HTTP status, network error, or a body that is
	 * not an RSS/Atom document); null after a healthy poll, including a valid
	 * feed with no items.
	 */
	last_error: string | null;
	task_id: string;
	thread_id: string;
	created_at: string;
	modified_at: string;
}

/** Cap on the seen_guids dedup window persisted per feed. */
export const RSS_SEEN_GUIDS_CAP = 500;

/**
 * When a scheduled pre-check wakes its event task:
 * - `on_nonzero`: the command exited non-zero (or timed out).
 * - `on_change`: stdout's hash differs from the stored cursor. The first run
 *   seeds the cursor without waking.
 * - `on_nonempty`: stdout is non-empty after trimming whitespace.
 */
export type CheckTriggerMode = "on_nonzero" | "on_change" | "on_nonempty";

export const CHECK_TRIGGER_MODES: readonly CheckTriggerMode[] = [
	"on_nonzero",
	"on_change",
	"on_nonempty",
];

/** Floor on per-check cadence — a check is a sandbox boot, not a busy-loop. */
export const MIN_CHECK_INTERVAL_SECONDS = 60;
export const DEFAULT_CHECK_INTERVAL_SECONDS = 300;
export const DEFAULT_CHECK_TIMEOUT_SECONDS = 60;
export const MAX_CHECK_TIMEOUT_SECONDS = 600;

/**
 * A zero-LLM scheduled pre-check bound to a thread + event task, mirroring the
 * RSS feed three-row pattern (check row + delivery thread + `event` task with
 * `trigger_spec: check:<name>`). The leader-gated check runner executes
 * `command` in the unkernel sandbox on its cadence and only writes a passive
 * `check_intake` durable-work row (and emits `connector:event`) when the
 * trigger mode fires, so a quiet check costs no inference.
 */
export interface Check extends SoftDeletable {
	id: string;
	name: string;
	description: string | null;
	/** Shell command run in the unkernel sandbox guest. */
	command: string;
	/** Run cadence in seconds (runner enforces MIN_CHECK_INTERVAL_SECONDS). */
	interval_seconds: number;
	/** Per-run wall-clock limit in seconds. */
	timeout_seconds: number;
	trigger_mode: CheckTriggerMode;
	/**
	 * sha256 of the last observed stdout. The durable `on_change` cursor: it
	 * lives on the synced row so a failed-over leader compares against the same
	 * baseline instead of re-seeding or re-firing. Null means "never ran".
	 */
	last_output_hash: string | null;
	/** ISO time of the last completed run; also the cluster-wide cadence anchor. */
	last_run_at: string | null;
	last_exit_code: number | null;
	/** Sandbox/infrastructure failure from the last run (not a command failure). */
	last_error: string | null;
	/** ISO time the check last woke its task. */
	last_fired_at: string | null;
	task_id: string;
	thread_id: string;
	created_at: string;
	modified_at: string;
	/** 1 when an operator paused the check: the runner skips it (#491). */
	paused: number;
}

export type SignatureFormat = "github" | "stripe" | "slack" | "raw" | "none";

export interface AgentFile extends SoftDeletable {
	id: string;
	path: string;
	content: string | null;
	is_binary: number;
	size_bytes: number;
	created_at: string;
	modified_at: string;
	created_by: string | null;
	host_origin: string | null;
}

export interface Host extends SoftDeletable {
	site_id: string;
	host_name: string;
	version: string | null;
	sync_url: string | null;
	mcp_servers: string | null;
	mcp_tools: string | null;
	mcp_tool_annotations: string | null;
	mcp_capabilities: string | null;
	work_spool_capable: number;
	/** 1 when the host runs the replicated credential store (R-CS14). */
	credentials_capable?: number;
	/** 1 when every `tasks` write on the host keeps the row ordering keys (#1112). */
	task_row_keys_capable?: number;
	models: string | null;
	online_at: string | null;
	modified_at: string;
	platforms: string | null;
	commit_hash: string | null;
	/**
	 * Booted sync crypto status as `{"suite": string, "pskPeers": string[]}` JSON:
	 * the active `crypto_suite` and the peer site ids this host holds a
	 * pre-shared key for. Never key material. NULL when sync is not configured.
	 */
	sync_crypto: string | null;
	/**
	 * The host's `bound supervise` process as `{"pid", "startedAt", "commit",
	 * "capabilities"}` JSON (#754). NULL when unsupervised or predating the column.
	 */
	supervisor?: string | null;
}

/**
 * Object format for hosts.models entries. Carries capability metadata alongside the
 * model ID. The legacy string format (plain model ID) is parsed by relay-router.ts
 * without capability metadata (treated as "unverified").
 *
 * The `capabilities` shape mirrors Partial<BackendCapabilities> from @bound/llm, defined
 * inline to avoid a circular dependency. If BackendCapabilities gains new fields, this
 * type MUST be updated to match.
 */
export interface HostModelEntry {
	id: string;
	/**
	 * Route identity (`${siteId}:${provider}:${backendId}`, R-RT1/R-RT2). Absent
	 * on legacy advertisements and on dynamic backends registered without a site
	 * id; readers tolerate its absence.
	 */
	route_id?: string;
	/** Canonical logical model ID this route serves, or absent/unassigned. */
	logical_model?: string;
	/**
	 * User-facing display name for this route (spec §2.1). Provider-published >
	 * `models.dev` name > provider model id. Advertised so a reader never shows
	 * the internal `logical_model` grouping key as a model name.
	 */
	display_name?: string;
	/**
	 * `models.dev` family this route's model belongs to (`claude-opus`, `gpt`, …).
	 * Seeds the default model groups prompt additions attach to (#568). Absent
	 * when the registry publishes none or on older advertisements.
	 */
	family?: string;
	/** Raw upstream / auto-registered provider model id. */
	provider_model_id?: string;
	/** Per-response output-token ceiling advertised by the serving backend. */
	max_output_tokens?: number;
	/** Prompt-cache TTL hint this route applies ("5m" / "1h"). */
	cache_ttl?: string;
	/** Bound-side reasoning transport selected by this host's backend config. */
	thinking_mode?: "tool";
	/**
	 * How this route serves a turn (R-ET2). Absent means `native`, which is
	 * also how a host that predates the field reads every route.
	 */
	turn_mode?: "native" | "external";
	/**
	 * Reasoning surface this route applies: `supported` is false when the
	 * serving host would suppress every effort, `effort_values` the resolved
	 * ladder. Absent on older advertisements; a requester then sends no effort.
	 */
	reasoning?: { supported: boolean; effort_values?: string[] };
	/**
	 * Set while the host is restarting: this entry is carried over from its
	 * previous advertisement while the namespace that serves it is still loading.
	 * The host cannot serve it yet; peers count it as known in the cluster until
	 * this ISO deadline, then treat it as absent.
	 */
	loading_until?: string;
	capabilities?: {
		streaming?: boolean;
		tool_use?: boolean;
		system_prompt?: boolean;
		prompt_caching?: boolean;
		vision?: boolean;
		max_context?: number;
		/**
		 * Output modality of the route; absent means `chat`. A `decision` route
		 * serves `decide()` only and never appears in chat selection or pickers.
		 */
		modality?: "chat" | "decision";
	};
}

export interface ClusterConfigEntry extends SoftDeletable {
	key: string;
	value: string;
	modified_at: string;
}

export interface ChangeLogEntry {
	hlc: string;
	table_name: SyncedTableName;
	row_id: string;
	site_id: string;
	timestamp: string;
	row_data: string;
}

export interface SyncState {
	peer_site_id: string;
	last_received: string;
	last_sent: string;
	/**
	 * Highest HLC this peer has ACKNOWLEDGED receiving from us, advanced ONLY in
	 * handleChangelogAck (never on the optimistic send-side write). This is the
	 * sole anchor authority for delegation range segments: a range may cover a
	 * row only if that row's change_log HLC <= last_confirmed for the consumer.
	 * Distinct from last_sent (optimistic, advanced on send) — see R-UD7/R-UD11
	 * in docs/design/specs/2026-06-29-unified-delegation.md.
	 */
	last_confirmed: string;
	last_sync_at: string | null;
	sync_errors: number;
}

export interface Advisory extends SoftDeletable {
	id: string;
	type: AdvisoryType;
	status: AdvisoryStatus;
	title: string;
	detail: string;
	action: string | null;
	impact: string | null;
	evidence: string | null;
	proposed_at: string;
	defer_until: string | null;
	resolved_at: string | null;
	created_by: string | null;
	/** Thread the advisory originated from (null for advisories with no source thread). #93 */
	thread_id: string | null;
	/** Actor that last changed the advisory's state: "agent" or an operator user id. #192 */
	resolved_by: string | null;
	/** Rationale / outcome recorded at the state transition. #192 */
	resolution_note: string | null;
	modified_at: string;
}

export interface Skill extends SoftDeletable {
	id: string;
	name: string;
	description: string;
	skill_root: string;
	content_hash: string | null;
	allowed_tools: string | null;
	compatibility: string | null;
	metadata_json: string | null;
	activated_at: string | null;
	created_by_thread: string | null;
	activation_count: number;
	last_activated_at: string | null;
	modified_at: string;
}

/**
 * A skill as returned by the web `/api/skills` routes: the DB row plus a
 * computed `is_builtin` flag (true for bundled skills, whose deletion control
 * the UI hides). Not a stored column — derived from the deterministic ID via
 * `isBuiltinSkillId` in the server route.
 */
export interface SkillResponse extends Skill {
	is_builtin: boolean;
	/** Operator excluded this skill from the agent's skill index (#514). */
	disabled?: boolean;
}

/**
 * A skill served by a connected MCP server (SEP-2640), as returned by
 * `GET /api/skills/mcp`. `key` is the source-qualified `<server>/<name>` the
 * agent sees and the operator toggles.
 */
export interface McpSkillResponse {
	key: string;
	server: string;
	name: string;
	description: string;
	uri: string;
	/** `verified`: files carry size + digest; `dynamic`: unlisted, unverified. */
	mode: "verified" | "dynamic";
	/** Site ids of the hosts connected to the serving MCP server. */
	hosts: string[];
	/** A snapshot was activated into the local skill store. */
	activated: boolean;
	disabled: boolean;
}

/**
 * A durable, persona-scoped auxiliary-agent identity (#201). Each invocation is
 * ephemeral, but the identity — its persona, tool allowlist, default model, and
 * memory namespace — persists across invocations and syncs cluster-wide (shaped
 * like `Skill`). `retired_at` is domain state (hidden from list/invoke, its
 * namespace still readable to the main agent) and is distinct from `deleted`,
 * the pure sync tombstone. `tools` is a JSON array of allowed tool names, or
 * null for unrestricted (structural denials still apply). `name` is not unique:
 * synced tables can't enforce cluster-wide uniqueness, so dispatch resolves a
 * name to its non-retired/non-deleted definition with a modified_at tiebreak.
 */
export interface Agent extends SoftDeletable {
	id: string;
	name: string;
	persona: string;
	tools: string | null;
	model_hint: string | null;
	retired_at: string | null;
	created_by_thread: string | null;
	created_at: string;
	modified_at: string;
}

export interface SkillFileEntry {
	path: string;
	/** UTF-8 text, or base64-encoded bytes when `isBinary` is true. */
	content: string;
	/** True for binary assets; `content` is then base64 and persists with `files.is_binary = 1`. */
	isBinary?: boolean;
}

export interface ImportSkillOptions {
	threadId?: string;
	/**
	 * Store the skill under this name instead of the frontmatter `name` — used for
	 * source-qualified MCP skill snapshots (`<server>/<name>`, #514).
	 */
	name?: string;
	/** Storage root for a new skill's files (default `/home/user/skills/<name>`). */
	skillRoot?: string;
	/** Extra metadata merged into `metadata_json` (e.g. upstream MCP provenance). */
	metadata?: Record<string, unknown>;
}

export type ImportSkillResult =
	{ ok: true; skillId: string; name: string } | { ok: false; error: string };

export interface MemoryEdge extends SoftDeletable {
	id: string;
	source_key: string;
	target_key: string;
	relation: string;
	weight: number;
	created_at: string;
	modified_at: string;
	/** Optional free-text context for the edge (added via ALTER TABLE migration). */
	context: string | null;
	/** #201: NULL = main agent; edges never cross namespaces. */
	agent_id?: string | null;
}

export interface ConnectorHandleRow extends SoftDeletable {
	id: string;
	server_name: string;
	event_name: string;
	event_args: string; // JSON string of event subscription arguments
	delivery_mode: string; // "push" | "poll"
	cursor: string | null;
	task_id: string | null;
	created_at: string; // ISO 8601
	modified_at: string; // ISO 8601
}

/**
 * client_sessions (synced, LWW): records which host holds the live WS
 * connection (boundless / external BoundClient) subscribed to a thread.
 * Notify/introspect wakeups consult this to route to the host that can
 * supply the thread's client tools (issue #91, invariant #21). One row per
 * (connection_id, thread_id) subscription; `id` is `${connection_id}::${thread_id}`.
 */
export interface ClientSession extends SoftDeletable {
	id: string;
	connection_id: string;
	thread_id: string;
	site_id: string;
	/** JSON ToolDefinition[] registered by the session's client, or null. */
	client_tools?: string | null;
	/** `name@host` satellite ref of the session's client (#547), or null for a legacy row. */
	satellite_ref?: string | null;
	/** JSON `{ cwd, os, shell }` satellite descriptor (#547), or null. */
	satellite_meta?: string | null;
	created_at: string; // ISO 8601
	modified_at: string; // ISO 8601
}

/**
 * A synced (LWW) row recording an unmet OAuth authorization demand for an http
 * MCP server. MCP OAuth RFC docs/design/specs/2026-09-21-mcp-oauth.md, §5,
 * R-MO6/R-MO7. Challenge identity is one deterministic row per
 * `(owning site_id, MCP server name)`. Carries the DEMAND, never a secret
 * (R-MO7): no `client_secret`, PKCE verifier, authorization code, or token.
 * `status` transitions are owner-only and guarded/terminal-wins (R-MO8a) —
 * see packages/core/src/repositories/mcp-auth-challenges.ts.
 */
export interface McpAuthChallenge extends SoftDeletable {
	id: string;
	server_name: string;
	owning_site_id: string;
	server_url: string;
	/** Space-delimited scope demand parsed from the 401/403. */
	scope_demand: string;
	/** Space-delimited scope set currently granted at raise time (empty for a first-use 401). */
	granted_scopes: string;
	/** RFC 9728 `resource_metadata` hint if the challenge advertised one, else null. */
	resource_metadata_hint: string | null;
	/** Config-declared `client_id` if any (R-MO3, non-secret), else null. */
	client_id: string | null;
	status: "pending" | "resolved" | "failed";
	/** Terminal OAuth error code when `status` is `failed`, else null. */
	failure_reason: string | null;
	modified_at: string; // ISO 8601
}

export interface Turn extends SoftDeletable {
	id: string;
	thread_id: string | null;
	task_id: string | null;
	dag_root_id: string | null;
	model_id: string;
	tokens_in: number;
	tokens_out: number;
	tokens_cache_write: number | null;
	tokens_cache_read: number | null;
	cost_usd: number | null;
	created_at: string;
	status: string | null;
	relay_target: string | null;
	relay_latency_ms: number | null;
	context_debug: string | null;
	/** JSON `{ input, output, cacheRead, cacheWrite }` in USD; null when unknown. */
	cost_breakdown: string | null;
	/**
	 * The `RouteId` (`${siteId}:${provider}:${backendId}`) that served this turn,
	 * or null for legacy / pre-identity rows. Read on the next turn for
	 * thread-sticky routing (2026-11-21-model-routing.md §5.3).
	 */
	route_id: string | null;
	/**
	 * Originally-requested logical model when a refusal fallback substituted
	 * another model (§5.3); null on a normal turn.
	 */
	substituted_from: string | null;
	/**
	 * Harness session of an external turn (2026-12-29-antigravity-external-turns.md
	 * R-ET105); null or absent on native turns and on rows from older hosts.
	 */
	session_id?: string | null;
	host_origin: string | null;
	modified_at: string | null;
}

/**
 * `api_usage` row (#615): one Responses-API call (`POST /v1/responses`) with
 * its usage and cost. Append-only and replicated; kept out of `turns` so API
 * traffic never counts toward thread cost or daily budgets.
 */
export interface ApiUsage extends SoftDeletable {
	id: string;
	/** The API path served, e.g. `/v1/responses`. */
	endpoint: string;
	/** `http`: the web port. `bms`: the internal listener behind `http://bound`. */
	source: "http" | "bms";
	model_id: string;
	route_id: string | null;
	host_origin: string | null;
	relay_target: string | null;
	relay_latency_ms: number | null;
	tokens_in: number;
	tokens_out: number;
	tokens_cache_read: number | null;
	tokens_cache_write: number | null;
	cost_usd: number | null;
	/** JSON `{ input, output, cacheRead, cacheWrite, source? }` in USD; null when unknown. */
	cost_breakdown: string | null;
	status: "ok" | "error" | "aborted";
	created_at: string;
	modified_at: string;
}

/**
 * Per-model refusal-fallback policy (2026-11-21-model-catalog.md §7.1).
 * Serialized into `model_routing_rules.fallback_policy`. An absent row means
 * `{ mode: "auto" }`.
 */
export type ModelFallbackPolicy =
	{ mode: "auto" } | { mode: "never" } | { mode: "custom"; models: string[] };

/**
 * `model_routing_rules` row: per-logical-model route priority and refusal-
 * fallback override (synced, LWW; 2026-11-21-model-routing.md §4.2). Both JSON
 * payload columns are nullable so an operator can set just one. `route_order`
 * serializes a `RouteId[]`; `fallback_policy` serializes a `ModelFallbackPolicy`.
 */
export interface ModelRoutingRuleRow extends SoftDeletable {
	logical_model: string;
	/** JSON `RouteId[]` of preferred routes in declared order, or null. */
	route_order: string | null;
	/** JSON `ModelFallbackPolicy` refusal-fallback override, or null. */
	fallback_policy: string | null;
	modified_at: string;
}

/**
 * `route_drains` row: an operator drain keyed by `RouteId` (synced, LWW;
 * §6.2). A live row (deleted = 0) excludes the route from all candidate lists
 * and half-open trials; re-enabling soft-deletes the row.
 */
export interface RouteDrainRow extends SoftDeletable {
	route_id: string;
	drained_at: string;
	reason: string | null;
	modified_at: string;
}

/**
 * `model_aliases` row: a cluster-global alias override keyed by `provider_key`
 * (`${provider}:${provider_model_id}`; synced, LWW; §4.2). `logical_model` may
 * be null to keep a provider model deliberately ungrouped.
 */
export interface ModelAliasRow extends SoftDeletable {
	provider_key: string;
	logical_model: string | null;
	modified_at: string;
}

export interface SyncedTableRowMap {
	users: User;
	threads: Thread;
	messages: Message;
	semantic_memory: SemanticMemory;
	tasks: Task;
	files: AgentFile;
	hosts: Host;
	cluster_config: ClusterConfigEntry;
	advisories: Advisory;
	skills: Skill;
	agents: Agent;
	memory_edges: MemoryEdge;
	connector_handles: ConnectorHandleRow;
	webhooks: Webhook;
	rss_feeds: RssFeed;
	checks: Check;
	client_sessions: ClientSession;
	mcp_auth_challenges: McpAuthChallenge;
	model_routing_rules: ModelRoutingRuleRow;
	route_drains: RouteDrainRow;
	model_aliases: ModelAliasRow;
	turns: Turn;
	credentials: CredentialRow;
	api_usage: ApiUsage;
}

/** Maximum file size (in bytes) for storage in the synced files table. */
export const MAX_FILE_STORAGE_BYTES = 50 * 1024 * 1024; // 50 MB

/**
 * `cluster_config` key under which the synced operator persona lives. The
 * persona was historically a per-host `config/persona.md` file read off disk
 * at context-assembly time, which silently diverged across the cluster (a
 * relayed turn assembled on a peer used that peer's file). It now lives as a
 * single synced LWW row so an edit on any host propagates everywhere; it is
 * set after initialization via `boundctl set-persona` or `POST /api/persona`.
 */
export const PERSONA_CLUSTER_CONFIG_KEY = "persona";

/**
 * Maximum persona size (in bytes) accepted by the set-persona write surfaces
 * (`boundctl set-persona`, `POST /api/persona`). A backstop against pasting an
 * unbounded blob into a row that ships in full on every changelog frame — a
 * persona is realistically a few KB.
 */
export const MAX_PERSONA_BYTES = 64 * 1024; // 64 KB

/**
 * `cluster_config` key under which the synced main-agent name lives (#339).
 * Operators and aux identities have names; this gives the main agent one.
 * Set via `boundctl set-agent-name` or `POST /api/agent-name`, read live (no
 * cache) wherever it is shown or stamped, and frozen onto each main→aux seed
 * message as `user_name` at insert time.
 */
export const AGENT_NAME_CLUSTER_CONFIG_KEY = "agent_name";

/** Maximum main-agent name length (in characters) accepted by the write surfaces. */
export const MAX_AGENT_NAME_LENGTH = 64;

/**
 * `cluster_config` key gating unauthenticated webhook creation and delivery
 * (#195). Webhooks may be created with `signature_format: "none"`, which
 * skips HMAC validation entirely — anyone who can reach the sync server's
 * `/webhook/:name` endpoint can trigger the bound task. That is a broad
 * surface for arbitrary external data to reach the agent, so it is gated
 * behind an explicit, operator-controlled kill switch that defaults to
 * disabled (row absent or value !== "true").
 *
 * Checked at two points, both defense-in-depth against the switch being
 * flipped after a `"none"` webhook already exists:
 *  - Webhook create/update (`POST /api/webhooks`, `PATCH /api/webhooks/:id`,
 *    `boundctl webhook create/update`) refuse to set `signature_format:
 *    "none"` while the switch is off.
 *  - Webhook delivery (`handleWebhookRequest`) re-checks the switch live for
 *    every request to a `"none"`-format webhook, so disabling it also stops
 *    delivery to webhooks created while it was on — no restart required.
 */
export const WEBHOOKS_ALLOW_UNAUTHENTICATED_KEY = "webhooks_allow_unauthenticated";

/**
 * `cluster_config` key holding the ordered cluster-default refusal-fallback list
 * (JSON `LogicalModelId[]`; 2026-11-21-model-routing.md §4.2). Consulted when a
 * model has no per-model `fallback_policy` override.
 */
export const ROUTING_DEFAULT_FALLBACK_MODELS_KEY = "routing.default_fallback_models";

/**
 * Reason recorded when the scheduler poison-pill parks a task whose literal
 * `model_hint` is unresolvable cluster-wide (2026-11-21-model-routing.md §6.3).
 * The parked row's `error` reads `parked (<reason>): <detail>`; the dangling-
 * reference analyzer matches that prefix to keep surfacing the task and to
 * report when its model is advertised again.
 */
export const MODEL_UNRESOLVABLE_PARK_REASON = "model unresolvable cluster-wide";

/**
 * `cluster_config` key holding the cluster model-role map (JSON `ClusterModelRoles`).
 * The three reserved roles (`default`, `heavy`, `fast`) keep their documented
 * semantics — an omitted/"default" model resolves to `routing.model_roles.default`
 * before the per-host `model_backends.default` bootstrap fallback (R-RT9/R-RT14).
 * Beyond those, the map holds arbitrary operator-named **aliases**: a role and an
 * alias are the same mechanism (a cluster-wide name → logical model), differing
 * only in intent — operators repoint `default`, while an alias like `opus` is a
 * stable second name for one logical model. A hint naming any entry follows the
 * mapping; a name pointing at a model no host serves raises the dangling advisory.
 */
export const ROUTING_MODEL_ROLES_KEY = "routing.model_roles";

/**
 * Shape of the JSON stored under {@link ROUTING_MODEL_ROLES_KEY}. The three
 * reserved roles are named for their documented semantics; the index signature
 * admits arbitrary alias names (validated by {@link isValidModelRoleName}).
 */
export interface ClusterModelRoles {
	default?: string;
	heavy?: string;
	fast?: string;
	[name: string]: string | undefined;
}

/**
 * Role/alias name validation and resolution ({@link RESERVED_MODEL_ROLES},
 * `isValidModelRoleName`, `resolveModelRoleTarget`) live in `./model-hint-match`
 * beside the hint-matching family they belong to.
 */

export const TABLE_REDUCER_MAP: Record<SyncedTableName, ReducerType> = {
	users: "lww",
	threads: "lww",
	messages: "append-only",
	semantic_memory: "lww",
	tasks: "lww",
	files: "lww",
	hosts: "lww",
	cluster_config: "lww",
	advisories: "lww",
	skills: "lww",
	agents: "lww",
	memory_edges: "lww",
	connector_handles: "lww",
	webhooks: "lww",
	rss_feeds: "lww",
	checks: "lww",
	client_sessions: "lww",
	mcp_auth_challenges: "lww",
	model_routing_rules: "lww",
	route_drains: "lww",
	model_aliases: "lww",
	// turns are append-only facts about what the model did on a given host.
	// Post-insert writes (recordContextDebug, recordTurnRelayMetrics) bump
	// modified_at, and every column replicates.
	turns: "append-only",
	// Generation-monotonic ordering across every sync ingress path (R-CS27).
	credentials: "credential-generation",
	// One row per Responses-API call (#615); never updated after insert.
	api_usage: "append-only",
};

/**
 * Relay dispatch modes (CQRS-inspired):
 *
 * - "sync":     Query-like. Returns results in the same HTTP response during
 *               the sync relay phase. Only used for MCP-style request/response
 *               tool calls. Handled by executeImmediate() on the hub.
 *
 * - "async":    Command-like. Fire-and-forget. Inserted into relay_inbox and
 *               processed by the relay processor's periodic tick via
 *               processEntry(). Results (if any) travel back as separate
 *               response-kind entries.
 *
 * - "response": Callback from a prior request. Inserted into relay_inbox for
 *               the polling loop (RELAY_WAIT / RELAY_STREAM) to consume.
 *               Never executed — just stored and read.
 *
 * Adding a new kind? Pick the right dispatch mode here and the routing in
 * routes.ts + relay-processor.ts derives automatically. If you need a handler,
 * add it to RelayProcessor.processEntry() — the exhaustive switch will remind
 * you at compile time if you forget.
 */
/**
 * Relay-processor dispatch mode for a given relay kind.
 *
 * - "sync": handled synchronously by the relay-processor; result returned in
 *   the same WS exchange.
 * - "async": handled asynchronously by the relay-processor; the row is pulled
 *   from `relay_inbox` and `markProcessed`-ed once a handler completes.
 * - "response": NOT handled by the relay-processor; produced as a callback to
 *   a prior request, consumed elsewhere by RELAY_WAIT polling. The
 *   relay-processor `markProcessed`-es these rows on sight as a cleanup step
 *   (the consumer has already read them by the time the poll loop sees them).
 * - "passive": NOT handled by the relay-processor AND NOT cleaned up by it.
 *   The row is a durable mailbox entry owned by a non-relay-processor
 *   consumer (currently: the scheduler's event-task wakeup path, which reads
 *   webhook envelopes via `buildEventWakeupContent`). The relay-processor
 *   must leave passive rows untouched — `markProcessed`-ing them would steal
 *   the row from the rightful consumer, producing the "agent woke up with
 *   `Execute scheduled task.` and no envelope" symptom observed pre-fix.
 *   Drainage is the consumer's responsibility (scheduler.ts:925 calls
 *   `markProcessed` after the wakeup messages are durably persisted).
 */
export type RelayDispatch = "sync" | "async" | "response" | "passive";

export interface RelayKindMeta {
	readonly dispatch: RelayDispatch;
}

/** Single source of truth for relay kind definitions and their dispatch mode. */
export const RELAY_KIND_REGISTRY = {
	// Sync request kinds — hub can return results in the same sync response
	tool_call: { dispatch: "sync" },
	resource_read: { dispatch: "sync" },
	prompt_invoke: { dispatch: "sync" },
	cache_warm: { dispatch: "sync" },

	// Platform MCP request — proxies arbitrary MCP protocol requests to a platform server on the target host
	platform_request: { dispatch: "sync" },

	// Client-tool request — relays a client (boundless/WS) tool call to the host
	// holding the thread's live WS session, so the loop can run on ANY host and
	// still serve client tools (R-UD5/R-UD8). The session host enqueues the call
	// into its local WS dispatch, awaits the client's execution, and returns a
	// `client_result`. async (not sync): the client may take arbitrarily long to
	// execute, so the result returns out-of-band via relay_inbox polling.
	client_tool: { dispatch: "async" },

	// Async request kinds — fire-and-forget, processed via relay_inbox
	cancel: { dispatch: "async" },
	inference: { dispatch: "async" },
	// Transport-sized pieces of one serialized inference request. The receiver
	// reassembles all parts before invoking the normal inference handler.
	inference_part: { dispatch: "async" },
	intake: { dispatch: "async" },

	// Notification wakeup routed to the thread's live WS-session host (#91
	// regression under unified delegation). dispatch is local-only, so a
	// notify/introspect enqueued where it was SENT wakes a loop on that host
	// even when the thread's live boundless session (and its active loop) is
	// on another host — two hosts, two loops, one thread. The sender routes
	// the wakeup here instead; the receiving host enqueues into its LOCAL
	// dispatch spool unconditionally (no re-routing — a churning session row
	// must not ping-pong the wakeup) and wakes the loop beside the session.
	notify_wakeup: { dispatch: "async" },

	// `mcp_auth_handoff` carries a resolver's caught OAuth outcome (code + PKCE
	// verifier + exact redirect_uri + canonical resource + issuer + registration
	// client_id, OR an authorize-leg error code) to the owning host, which alone
	// performs the code-for-token exchange with its own client credentials
	// (MCP OAuth RFC docs/design/specs/2026-09-21-mcp-oauth.md §8, R-MO19/R-MO20).
	// NEVER a token and NEVER a client_secret. async: the owner exchanges and
	// flips the challenge row out-of-band; no synchronous response rides back.
	mcp_auth_handoff: { dispatch: "async" },

	// `mcp_app_proxy` relays a browser MCP-App proxy request (JSON-RPC body + an
	// allow-listed MCP header subset, NEVER a browser credential) to the OWNING
	// host of an app-bearing http server, so the owner resolves the upstream URL +
	// token from its own config/store and attaches the token at its own edge
	// (MCP OAuth RFC docs/design/specs/2026-09-21-mcp-oauth.md §11, R-MO27b; tokens
	// never move, R-MO24). async: the owner fetches and ships back status/headers/
	// body over the `response:<requestId>` awaiter, same as platform_request.
	mcp_app_proxy: { dispatch: "async" },

	// `route_health` asks a peer for a read-only snapshot of ITS OWN provider-route
	// health (RouteHealth, model-routing spec §6.1). The snapshot is observational:
	// the requester renders it in Settings › Models and the model picker and never
	// folds it into its own circuit-breaker state, routing preferences, or
	// `hosts.models`. async: the owner answers over the `response:<requestId>`
	// awaiter like platform_request, and the requester bounds the wait.
	route_health: { dispatch: "async" },

	// `thread_cancel` asks the host that may run a thread's turn to stop it with
	// its own local cancel (#1077). A new kind rather than `cancel`, which older
	// hosts ack silently: an unknown kind gets the #745 unsupported error. The
	// receiver answers `{status, run_stopped, stopped}` over the
	// `response:<requestId>` awaiter and never forwards the stop again.
	thread_cancel: { dispatch: "async" },

	// `external_wake_probe` asks the host of an external wake's route, before a peer evicts
	// the task that sent it, what became of the wake (#1085 R-ET178). The route host voids a
	// wake that has not started and leaves a running one alone; it answers over the
	// `response:<requestId>` awaiter. An older host answers `unsupported_relay_kind`.
	external_wake_probe: { dispatch: "async" },

	// `log_search` asks a peer to search ITS OWN `bound.log*` (current and
	// rotated) for a pattern within an optional time window (#738). Read-only and
	// bounded: the owner reads its own log dir (which can be private to a service
	// account) and answers capped matches over the `response:<requestId>` awaiter.
	log_search: { dispatch: "async" },

	// `oauth_callback_listen` asks a capture host (the machine the operator's
	// browser runs on) to bind or release a temporary 127.0.0.1:1455 ChatGPT
	// OAuth callback listener for a web-UI login session owned by the requester
	// (#329). The PKCE verifier stays on the requester. async: the capture host
	// answers `{listening, error?}` over the `response:<requestId>` awaiter.
	oauth_callback_listen: { dispatch: "async" },

	// `oauth_callback_deliver` carries the caught callback (`code` + `state`, or
	// an authorize-leg `error`) from the capture host back to the session owner,
	// which performs the PKCE token exchange (#329). NEVER a token. async:
	// fire-and-forget; the owner flips its session out-of-band.
	oauth_callback_deliver: { dispatch: "async" },

	// `oauth_provider_request` relays one web-UI model provider OAuth login
	// action (list / start / complete / status / cancel) to the host that
	// declares the backend (#448). The owner runs the login against its own
	// token store; the verifier, device code, and tokens never leave it. async:
	// the owner answers `{status, body}` over the `response:<requestId>` awaiter.
	oauth_provider_request: { dispatch: "async" },

	// `credential_refresh` asks a credential's `refresh_owner` (or the hub for
	// stale-spoke adoption) to refresh an `oauth_bundle` (R-CS16/R-CS17). The
	// owner answers with the full sealed row over the `response:<requestId>`
	// awaiter; no plaintext ever rides the payload.
	credential_refresh: { dispatch: "async" },

	// `credential_mutate` serializes re-seal / set-owner / delete /
	// update_bundle through the owner's single-flight gate (R-CS11–R-CS14).
	credential_mutate: { dispatch: "async" },

	// Private staging operations for cross-daemon boundless_copy (#637).
	satellite_transfer: { dispatch: "sync" },

	// `guest_layer_read` asks a guest root layer's origin for one byte range of
	// one content-addressed object named by a manifest the owner published or
	// holds (#817). Read-only and bounded; the base64 slice rides the
	// `response:<requestId>` awaiter like log_search.
	guest_layer_read: { dispatch: "async" },

	// Passive kinds — durable mailbox rows owned by a non-relay-processor
	// consumer. The relay-processor must NOT markProcessed these.
	//
	// `webhook_intake` carries the raw HTTP envelope written by the
	// `/webhook/:name` handler. Its payload shape is
	// {method, path, headers, content_type, body} — distinct from the
	// platform-MCP `intake` shape (intakePayloadSchema).
	webhook_intake: { dispatch: "passive" },

	// `connector_intake` carries a platform push-connector event batch
	// written by `deliverBatch` (packages/platforms). Like `webhook_intake`
	// it is a passive mailbox row owned by the scheduler's event-task wakeup
	// path (buildEventWakeupContent), NOT the relay-processor: it exists so a
	// leader-local connector wakeup carries the triggering event in its
	// tool_result rather than falling back to the bare static task payload.
	// Its payload is the connector's own batch content (opaque to bound),
	// distinct from the platform-MCP `intake` shape (intakePayloadSchema).
	connector_intake: { dispatch: "passive" },

	// `rss_intake` carries one polled RSS/Atom feed item written by the
	// leader-gated RSS poller (@bound/platforms rss-poller.ts). Same passive
	// ownership contract as `webhook_intake`: the scheduler's event-task
	// wakeup path (buildEventWakeupContent) folds + drains it; the
	// relay-processor must leave it untouched. Payload shape is the poller's
	// item envelope {feed, title, link, published, summary} — distinct from
	// both the webhook HTTP envelope and the platform-MCP `intake` schema.
	rss_intake: { dispatch: "passive" },

	// `check_intake` carries one fired scheduled pre-check result written by
	// the leader-gated check runner (@bound/platforms check-runner.ts). Same
	// passive ownership contract as `rss_intake`: the scheduler's event-task
	// wakeup path folds + drains it. Payload is the runner's result envelope
	// {check, command, trigger_mode, exit_code, timed_out, stdout, stderr, ...}.
	check_intake: { dispatch: "passive" },

	// `advisory_event` carries one advisory transition (#343) delivered to a
	// waiting `advisory:*` event task on its home host. Same passive ownership
	// contract as the other intake kinds: the scheduler's event-task wakeup
	// path folds + drains it. Payload is {id, type, title, status, transition,
	// resolved_by, resolution_note, trigger_key}.
	advisory_event: { dispatch: "passive" },

	// Response kinds — stored in relay_inbox for polling loops
	result: { dispatch: "response" },
	error: { dispatch: "response" },
	// Client-tool result — the session host's response to a `client_tool`
	// request, carrying the executed client tool's output back to the loop that
	// relayed the call. Mirrors `result`/`error` but distinct so the relay-wait
	// stream can correlate it to the originating `client_tool` request.
	client_result: { dispatch: "response" },
	stream_chunk: { dispatch: "response" },
	stream_end: { dispatch: "response" },
	status_forward: { dispatch: "response" },
	trace_data: { dispatch: "response" },
} as const satisfies Record<string, RelayKindMeta>;

export type RelayKind = keyof typeof RELAY_KIND_REGISTRY;

export type {
	ErrorPayload,
	PlatformRequestPayload,
	PromptInvokePayload,
	ResourceReadPayload,
	ResourceReadResult,
	ResultPayload,
	StatusForwardPayload,
	ToolCallPayload,
} from "./relay-schemas.js";

export const RELAY_REQUEST_KINDS = (
	Object.entries(RELAY_KIND_REGISTRY) as [RelayKind, RelayKindMeta][]
)
	.filter(([, meta]) => meta.dispatch !== "response")
	.map(([kind]) => kind);

export const RELAY_RESPONSE_KINDS = (
	Object.entries(RELAY_KIND_REGISTRY) as [RelayKind, RelayKindMeta][]
)
	.filter(([, meta]) => meta.dispatch === "response")
	.map(([kind]) => kind);

export const RELAY_PASSIVE_KINDS = (
	Object.entries(RELAY_KIND_REGISTRY) as [RelayKind, RelayKindMeta][]
)
	.filter(([, meta]) => meta.dispatch === "passive")
	.map(([kind]) => kind);

export const RELAY_KINDS = Object.keys(RELAY_KIND_REGISTRY) as RelayKind[];

// RelayRequestKind mirrors RELAY_REQUEST_KINDS — every non-response kind. This
// includes passive kinds because they still flow through the same value-level
// surfaces (e.g. self-targeted-outbox loopback into inbox in
// relay-processor.ts). Consumers that want only the kinds that actually need a
// processEntry handler should use Exclude<RelayRequestKind, "cancel" |
// RelayPassiveKind> — see HandledRequestKind in relay-processor.ts.
export type RelayRequestKind = {
	[K in RelayKind]: (typeof RELAY_KIND_REGISTRY)[K]["dispatch"] extends "response" ? never : K;
}[RelayKind];
export type RelayPassiveKind = {
	[K in RelayKind]: (typeof RELAY_KIND_REGISTRY)[K]["dispatch"] extends "passive" ? K : never;
}[RelayKind];

export const PASSIVE_INTAKE_KINDS = [
	"webhook_intake",
	"connector_intake",
	"rss_intake",
	"check_intake",
	"advisory_event",
] as const satisfies readonly RelayPassiveKind[];

/** Retention assigned by every passive-intake producer. */
export const PASSIVE_INTAKE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * RPC-class TTL for relay request kinds (bounded by the ~300s relay inference
 * timeout) so the expiry sweep dead-letters a stale request before it can be
 * dispatched — an expired durable request must never execute.
 */
export const RPC_REQUEST_TTL_MS = 5 * 60 * 1000;

/** Window a stream response row stays claimable. */
export const STREAM_RESPONSE_TTL_MS = 5 * 60 * 1000;

export interface RelayOutboxEntry {
	id: string;
	source_site_id: string;
	target_site_id: string;
	kind: RelayKind;
	ref_id: string | null;
	idempotency_key: string | null;
	stream_id: string | null;
	payload: string;
	created_at: string;
	expires_at: string;
	delivered: number;
	trace_context: string | null;
}

export interface RelayInboxEntry {
	id: string;
	source_site_id: string;
	kind: RelayKind;
	ref_id: string | null;
	idempotency_key: string | null;
	stream_id: string | null;
	payload: string;
	expires_at: string;
	received_at: string;
	processed: number;
	trace_context: string | null;
}

/**
 * `client_tool` relay request: relays a client (boundless/WS) tool call to the
 * host holding the thread's live WS session. `thread_id` resolves the session
 * host from the synced `client_sessions` table; `call_id` is the tool-call id
 * (the idempotency key for the returned result, R-UD9).
 */
export interface ClientToolPayload {
	thread_id: string;
	call_id: string;
	tool_name: string;
	args: Record<string, unknown>;
	timeout_ms: number;
	/** Workspace ref (`name` / `name@host`) the session thread is bound to (#421). */
	workspace?: string;
	/** Satellite ref (`name@host`, #547) the call must run on. */
	target?: string;
	/** The `tool_call` message that made the call; its stored result names it (#1016). */
	call_message?: string;
}

/**
 * `client_result` relay response: the session host's reply to a `client_tool`
 * request, carrying the executed client tool's output (or an error) back to the
 * loop that relayed the call.
 */
export interface ClientResultPayload {
	call_id: string;
	content: string;
	is_error: boolean;
}

/**
 * The SINGLE wire representation of a delegated context (R-UD3). The inference
 * relay payload carries a list of these in place of raw `messages`. There are
 * exactly two shapes:
 *
 *   - `inline` — one fully-assembled message carried verbatim on the wire. The
 *     new tail (the triggering user message, the volatile developer tail, any
 *     unsynced or non-verbatim rows like truncation markers / purge stubs) ships
 *     this way.
 *   - `range` — a pointer to a contiguous, confirmed-synced leading run of the
 *     thread's message rows that the consumer rebuilds by re-running the same
 *     Stage-1 projection finder + annotation the producer used. There is AT MOST
 *     ONE range (R-UD3). It may stop short of the confirmed prefix, and
 *     it never covers a row whose change_log HLC exceeds the consumer's confirmed
 *     watermark (R-UD6) — so the pointed rows are guaranteed present on the
 *     consumer (a missing row is a hard error that cannot happen by construction,
 *     R-UD10).
 *
 * This replaces both the old `messages` inline array and the `messages_file_ref`
 * files-table offload — a single range-pointer is kilobytes regardless of token
 * count, so the >2MB offload race is deleted, not relocated. See
 * docs/design/specs/2026-06-29-unified-delegation.md §3/§4.
 */
export type ContextSegment =
	| {
			kind: "inline";
			/** A fully-assembled LLMMessage, JSON-shaped (driver-agnostic). */
			message: unknown;
	  }
	| {
			kind: "range";
			thread_id: string;
			/**
			 * Inclusive upper bound of the range: the `created_at` of the last
			 * message row the range covers. The consumer loads live message rows
			 * with `created_at <= anchor_created_at` (ASC), takes the leading
			 * `count`, and annotates them. Paired with `count` so a mid-thread
			 * truncation window resolves to exactly the producer's prefix.
			 */
			anchor_created_at: string;
			/**
			 * Number of leading rows (oldest-first) the range covers. The producer's
			 * truncation telescope may drop the very oldest rows; `count` pins the
			 * window so the consumer reproduces the same prefix length.
			 */
			count: number;
			/**
			 * The range's user envelopes include sender metadata (name, role,
			 * timezone). Absent: the consumer renders them without it.
			 */
			sender_metadata?: boolean;
	  };

export interface ContextSection {
	name: string;
	tokens: number;
	children?: ContextSection[];
}

export interface CrossThreadSource {
	threadId: string;
	title: string;
	color: number;
	messageCount: number;
	lastMessageAt: string;
}

/**
 * Title-only projection of one R-VC27 relevant-memory entry as it was injected
 * into a turn's volatile tail. Mirrors what `formatRelevantMemoryTitleLine`
 * renders (key + tier/forgotten + recency) without carrying the heavy `value`
 * body, so the persisted `context_debug` row stays compact. Surfaced in the web
 * debugger (#179) so memory tuning can spot relevant — or poor — injections.
 */
export interface RelevantMemoryDebugEntry {
	key: string;
	/** Actual storage tier — where the body lives (what the injected line shows). */
	tier: MemoryTier;
	/** Retrieval-stage tag, e.g. "[graph]" / "[recency]" — how the entry surfaced. */
	tag: string;
	modifiedAt: string;
	/** 1 when soft-deleted; the injected line renders it as `[forgotten]`. Omitted for live entries. */
	deleted?: number;
}

/**
 * #483: one reduction contract across warm and cold assembly. Warm and cold
 * may differ in bytes and marker placement; what each path dropped, folded,
 * stubbed or substituted is reported here in the same vocabulary.
 */
export interface ContextReductionReport {
	path: "warm" | "cold";
	/** Why the history looks the way it does this turn. */
	reason: "no-history" | "under-target" | "tiered" | "warm-under-target" | "warm-compacted";
	/** Live rows loaded by Stage 1 (cold) or carried + delta rows (warm). */
	retrievedRows: number;
	/** Rows older than the history load cap that never reached accounting. */
	retrievalCapOmitted: number;
	/** Tier partition of the Stage 7 input (cold `tiered` only). */
	tiers?: {
		ancientDropped: number;
		middleFolded: number;
		middleSkipped: number;
		recentKept: number;
	};
	/** Summary coverage state rendered alongside the ancient marker. */
	summaryState?: string;
	/** Warm-path reductions applied to carried messages this turn. */
	warm?: {
		stubbedToolResults: number;
		thinkingStripped: number;
		deltaMessages: number;
		deltaSubstituted: number;
	};
	/** Fixed (non-history) token costs the history budget was sized against. */
	fixedCostTokens?: number;
	/** The soft target the reduction aimed for. */
	effectiveTarget: number;
	/** Permitted budget/shape exceptions; empty when every limit held. */
	exceptions: string[];
}

/**
 * #750: context-assembly phase durations in milliseconds. Cold turns take the
 * phase figures from `assembleContext`'s own phase brackets; warm turns measure
 * the same three phases around the warm-path rebuild.
 */
export interface ContextAssemblyTiming {
	/** History preparation: load, purge substitution, pairing, annotation (cold Stages 1–5b; warm delta load + substitution). */
	historyMs: number;
	/** Volatile tail and system-prompt composition (cold Stage 6 + 5.5; warm `buildVolatileContext`). */
	volatileTailMs: number;
	/** Budget/digest fit: budget-pressure rebuild and tiered truncation (cold Stage 7; warm in-place compaction). */
	budgetMs: number;
	/** Whole assembly, measured by the caller around the assembly call. */
	totalMs: number;
}

export interface ContextDebugInfo {
	contextWindow: number;
	/**
	 * Safety margin (in tokens) subtracted from contextWindow before the truncation
	 * gate fires. Absorbs variance between the cl100k_base estimator and the backend's
	 * real tokenizer. Optional so older context_debug rows predating this field still parse.
	 */
	safetyMargin?: number;
	/**
	 * contextWindow - safetyMargin. The gate that actually triggers truncation compares
	 * the token estimate against this value, NOT against contextWindow. Optional so older
	 * context_debug rows predating this field still parse.
	 */
	effectiveBudget?: number;
	totalEstimated: number;
	/**
	 * Actual LLM-reported total input tokens for this turn (input_tokens +
	 * cache_read_tokens + cache_write_tokens). Set post-LLM-call by
	 * applyActualUsageToContextDebug; undefined for assembly-only debug
	 * snapshots that haven't been correlated with an LLM response yet.
	 *
	 * Preserving this separately from totalEstimated lets us compute the
	 * tiktoken-vs-actual inflation ratio per turn, which the adaptive
	 * truncation ratio depends on. Optional so older context_debug rows
	 * predating this field still parse.
	 */
	actualTotalTokens?: number;
	/**
	 * Exact input-token count reported by the provider's free counting endpoint
	 * (Anthropic `count_tokens`, Bedrock `CountTokens`) right before the local
	 * model call (#383). Covers system + messages + tools. Absent when the
	 * backend has no counting endpoint, the count failed, or it timed out.
	 */
	providerCountedTokens?: number;
	/**
	 * True when `providerCountedTokens` was obtained and used for the pre-call
	 * budget measurement; false when the loop fell back to the local estimator.
	 * Absent on remote (relayed) turns and on rows predating #383.
	 */
	providerTokenCountUsed?: boolean;
	model: string;
	sections: ContextSection[];
	budgetPressure: boolean;
	truncated: number;
	/**
	 * The LLM-reported finish reason for this turn's response: `"stop"`,
	 * `"length"`, `"tool-calls"`, `"content-filter"`, etc. Recorded so
	 * output-token truncation is queryable from `turns.context_debug`
	 * (`json_extract(context_debug,'$.finishReason')`) instead of requiring
	 * a log grep. A `"length"` value means the model hit its output-token
	 * ceiling and the response was cut off — the signature of the
	 * "streaming interrupted" symptom.
	 *
	 * Optional so older `context_debug` rows predating this field still
	 * parse, and absent on assembly-only snapshots not yet correlated with
	 * a response.
	 */
	finishReason?: string;
	/**
	 * The effective `max_tokens` budget sent to the provider for this turn
	 * (`config.maxOutputTokens`). `undefined` /
	 * absent means no budget was configured and the request OMITTED
	 * `max_tokens`, so the provider applied its own default — which for
	 * Bedrock Converse is 4096, low enough to truncate large
	 * thinking+text turns. Recording it lets a `finishReason: "length"`
	 * row be read together with the budget that produced it.
	 *
	 * Optional so older `context_debug` rows predating this field still parse.
	 */
	maxOutputTokens?: number;
	crossThreadSources?: CrossThreadSource[];
	/**
	 * R-VC27 relevant-memory selection injected into this turn's volatile tail,
	 * title-only (#179). Lets the web debugger show which memories were matched
	 * to a turn — and flag poor ones (e.g. resurfaced `[forgotten]` entries) —
	 * for memory tuning. Omitted on older rows and on paths that match nothing.
	 */
	relevantMemory?: RelevantMemoryDebugEntry[];
	/**
	 * Which assembly path produced this turn's wire payload.
	 *
	 * - `"warm"` — `CachedTurnState` was reused; only the volatile-tail
	 *   developer message and (when caching is supported) a rolling cache
	 *   marker were rebuilt.
	 * - `"cold"` — full `assembleContext()` ran. The next warm turn will
	 *   read this turn's stored state.
	 *
	 * Optional so older `context_debug` rows predating this field still parse.
	 */
	cachePath?: "warm" | "cold";
	/**
	 * Why `cachePath` resolved the way it did. Mirrors the
	 * `[agent-loop] Cache path selected` log line so post-hoc analysis of
	 * cache-thrash threads doesn't require log scraping.
	 *
	 * Cold-side reasons:
	 * - `"no-stored-state"` — first turn on this thread, or warm cache evicted.
	 *   Also covers thread idle past the turn-state store TTL: eviction makes
	 *   getCachedTurnState return undefined, so the long-idle case lands here.
	 * - `"cache-expired"` — RETIRED. Previously set when `predictCacheState()`
	 *   returned `"cold"` while cached state still existed. That heuristic gate
	 *   was removed (it produced frequent false colds on active threads while
	 *   the store TTL already handled idle eviction); no longer emitted. Kept in
	 *   the union so historical `context_debug` rows still parse.
	 * - `"tool-change"` — `computeToolFingerprint` mismatch with cached state.
	 * - `"orphaned-tool-call"` — warm path detected an unanswered `tool_use`
	 *   and bailed so Stage 3 sanitization could synthesize the missing
	 *   `tool_result`. Distinct from `"budget-exceeded"` because the remedy
	 *   is structural, not size-driven.
	 * - `"purge-message"` — the delta contained a purge instruction, requiring
	 *   cold Stage 2 substitution to remove cached targets and insert its summary.
	 * - `"budget-exceeded"` — warm-path estimate exceeded
	 *   `truncationTargetTokens` even after in-place compaction fired (or
	 *   none was applicable).
	 * - `"no-history"` — `noHistory` task threads always cold-assemble.
	 * - `"session-prompt-change"` — the session-frozen prompt bytes or the
	 *   model's prompt suffix/additions changed, appeared, or were cleared since
	 *   the cached turn state was built.
	 * - `"persona-change"` — the persona or configured agent name changed.
	 * - `"model-change"` — the resolved model or its vision support changed.
	 * - `"history-changed"` — a message the cached state already covers was
	 *   edited, redacted or removed, or an older one arrived late.
	 * - `"read-scope-change"` — the caller's effective file read scope changed.
	 * - `"source-redacted"` — a memory or another thread's summary that the
	 *   cached prompt repeats was redacted.
	 *
	 * Warm-side reasons:
	 * - `"warm-eligible"` — warm path ran to completion within budget.
	 *
	 * Optional so older `context_debug` rows predating this field still parse.
	 */
	cachePathReason?:
		| "no-stored-state"
		| "cache-expired"
		| "tool-change"
		| "session-prompt-change"
		| "persona-change"
		| "model-change"
		| "history-changed"
		| "read-scope-change"
		| "source-redacted"
		| "orphaned-tool-call"
		| "purge-message"
		| "budget-exceeded"
		| "no-history"
		| "warm-eligible";
	/**
	 * Per-thread adaptive truncation target (tokens) resolved at the start of
	 * this assembly: `contextWindow - maxOutputTokens` (the exact room the
	 * upcoming model call needs to reserve for its own response), divided by
	 * the EMA of actual/estimated inflation over the recent `turns` lookback
	 * window (clamped so inflation < 1.0 doesn't loosen the gate). Falls back
	 * to the unadjusted base target on threads with insufficient samples.
	 *
	 * Recording it lets us correlate budget-gate decisions with the target
	 * that drove them on the same turn — without it, debugging "why didn't
	 * truncation fire?" requires re-running the EMA computation against
	 * the same row history.
	 *
	 * Replaces the old ratio-based `effectiveTruncationRatio` field (see
	 * `computeBaseTruncationTarget` in context-assembly.ts).
	 * Optional so older `context_debug` rows still parse.
	 */
	truncationTargetTokens?: number;
	/**
	 * The raw inflation EMA (mean of `actual / estimated` over recent valid
	 * turns) that fed into `truncationTargetTokens`. `null` when the
	 * thread has fewer than the minimum sample count and the resolver fell
	 * back to the unadjusted base target. Storing it separately from
	 * `truncationTargetTokens` lets us tell "estimator is accurate" from
	 * "we don't know yet".
	 *
	 * Optional so older `context_debug` rows predating this field still parse.
	 */
	measuredInflation?: number | null;
	/**
	 * Tokens saved by `compactStoredMessagesInPlace` on this warm turn.
	 * `0` when compaction was not invoked (warm path stayed under budget
	 * before compaction was considered). `undefined` on cold turns and on
	 * older rows.
	 *
	 * Visible warm-path compaction is the signal that the high-water gate
	 * fired without forcing a cold rebuild — the prefix stayed byte-stable
	 * and the cache survived. Without this field, that successful path is
	 * indistinguishable from "warm path stayed comfortably under budget".
	 */
	warmCompactionTokensSaved?: number;
	/**
	 * #750: wall-clock milliseconds spent assembling this turn's context, per
	 * phase. Present on every turn assembled since #750 (cold, warm, and aux);
	 * absent on older rows. Read p50/p95 straight from the synced `turns` table
	 * with `json_extract(context_debug, '$.timing.totalMs')`.
	 */
	timing?: ContextAssemblyTiming;
	/**
	 * #483: shared warm/cold reduction and coverage report, present on every
	 * assembled turn (not only when the middle tier fires). Content-safe:
	 * counts, ranges and reasons only, never payload copies.
	 */
	reduction?: ContextReductionReport;
	/**
	 * Progressive fidelity tier breakdown. Present on cold-path turns
	 * where tiered truncation fired (totalTokens > effectiveBudget and
	 * the middle tier had messages to fold). Absent on warm turns, on
	 * turns that didn't truncate, and on older rows.
	 */
	progressiveFidelity?: {
		ancientDropped: number;
		middleFolded: number;
		recentKept: number;
		tierBudgets: { ancient: number; middle: number; recent: number };
		tierTokens: { ancient: number; middle: number; recent: number };
	};
	/**
	 * SHA-256 (first 16 hex chars) of the final `systemPrompt` byte
	 * string for this cold rebuild — i.e. the bytes that ride the
	 * system-level cache breakpoint on the wire.
	 *
	 * The drift detector at
	 * `packages/agent/src/validation/run-stable-prefix-drift-validation.ts`
	 * compares `stableSubsectionHash` (not this whole-prompt hash)
	 * against `stablePrefixInputFingerprint`; this value remains for
	 * whole-prompt cache diagnostics.
	 *
	 * `undefined` on warm turns (the warm path reuses the cached
	 * `systemPrompt` and recording the hash again would just
	 * duplicate the cold-turn value). `undefined` on rows persisted
	 * before this field was added.
	 */
	stablePrefixHash?: string;
	/**
	 * SHA-256 (first 16 hex chars) of a deterministic
	 * canonicalization of the `StableVolatileInputs` object that fed
	 * `composeStableVolatileSubsection` for this cold rebuild.
	 *
	 * Diagnosis lever: when `stableSubsectionHash` differs between two
	 * cold rebuilds but `stablePrefixInputFingerprint` matches, the
	 * divergence cannot have come from a declared input change. By
	 * elimination, the renderer is reading some undeclared signal
	 * (e.g., wall-clock, `process.env`, etc.). That points the
	 * smoking gun straight at `stable-prefix/compose.ts` or its
	 * delegated renderers without needing log scraping.
	 *
	 * `undefined` on warm turns and on older rows.
	 */
	stablePrefixInputFingerprint?: string;
	/**
	 * SHA-256 (first 16 hex chars) of the stable volatile subsection bytes
	 * sent on this cold rebuild — the output that
	 * `stablePrefixInputFingerprint` describes. On a stable-subsection cache
	 * hit both values come from the cached snapshot. The drift detector
	 * compares this hash, not `stablePrefixHash`, because static system
	 * parts (persona, command registry, suffix) move the whole-prompt hash
	 * without moving the fingerprint.
	 *
	 * `undefined` on warm turns and on older rows.
	 */
	stableSubsectionHash?: string;
	/**
	 * ISO instant at which the stable subsection bytes and
	 * `stablePrefixInputFingerprint` were collected. Equals assembly time on a
	 * fresh render; on a stable-subsection cache hit it is the cached render's
	 * time, which can precede the turn by up to the cache TTL. The drift
	 * detector bounds its change_log coverage window by these instants, not
	 * by `turns.created_at`.
	 *
	 * `undefined` on warm turns and on older rows.
	 */
	stablePrefixRenderedAt?: string;
	/**
	 * Generation of the renderer/fingerprint scope that produced
	 * `stableSubsectionHash` and `stablePrefixInputFingerprint`
	 * (`STABLE_PREFIX_DRIFT_VERSION` in `@bound/agent`). The drift detector
	 * only pairs turns carrying the current value.
	 */
	stablePrefixDriftVersion?: number;
	/**
	 * Cache breakpoint descriptors for this turn. Up to two entries:
	 *
	 * - `kind: "system"` — boundary at the end of the stable system-prompt prefix
	 *   (system + skill-context + volatile-prefix per R-VC24). The system-level
	 *   `cache_control` / `cachePoint` rides this boundary on every turn.
	 * - `kind: "message"` — boundary placed by `maybePlaceCacheMarker` at
	 *   `messages[length - 2]`, just before the volatile-tail developer message.
	 *   `variant: "fixed"` for cold-path placements; `variant: "rolling"` for
	 *   warm-path re-placements.
	 *
	 * `positionTokens` is a cumulative-token offset into the breakdown bar so the
	 * UI can render a tick at the correct percentage of `contextWindow` without
	 * having to re-derive it from `sections`.
	 *
	 * Absent (undefined) on rows persisted before this field was added; absent on
	 * turns where the resolved backend has `prompt_caching: false` and the loop
	 * skipped placement entirely. When the backend supports caching but a marker
	 * was structurally suppressed (e.g., `messages.length < 2`), the loop still
	 * records the descriptor with `capabilityEnabled: true` so the UI can show
	 * the intended position with a disabled state if needed.
	 */
	cacheMarkers?: CacheMarker[];
}

export interface CacheMarker {
	kind: "system" | "message";
	/**
	 * Cumulative-token offset (0..contextWindow) at the breakpoint boundary,
	 * measured against the same totals shown in the breakdown bar. The UI
	 * converts to a percentage as `positionTokens / contextWindow`.
	 *
	 * - System markers: sum of `system + skill-context + volatile-prefix` section tokens.
	 * - Message markers: above plus `history.tokens` (the boundary sits just before
	 *   the volatile-tail developer message).
	 */
	positionTokens: number;
	/**
	 * `"fixed"` for cold-path placements (the marker is part of a freshly assembled
	 * prefix and seeds a write); `"rolling"` for warm-path placements (the marker
	 * is rewritten each turn just before the volatile tail). System markers are
	 * always `"fixed"` — the system prefix doesn't roll.
	 */
	variant: "fixed" | "rolling";
	/**
	 * Resolved cache TTL for the turn. Sourced from the agent loop's resolved
	 * cache_ttl (per critical invariant #17). Stored on the marker so the UI
	 * can label the tier without re-resolving backend config.
	 */
	ttl: string;
	/**
	 * `true` when the resolved backend's `prompt_caching` capability is on AND
	 * a marker was actually emitted on the wire. `false` when caching was
	 * gated out (e.g., MiniMax on Bedrock). The UI renders disabled markers
	 * as informational ticks only.
	 */
	capabilityEnabled: boolean;
}

/**
 * MCP Apps binding for a UI-bearing tool call. When an MCP tool carries
 * `_meta.ui.resourceUri` (the `io.modelcontextprotocol/ui` capability), the
 * command handler records this triple so the agent loop can stamp it onto the
 * persisted tool_result row's metadata — letting a UI-capable surface render
 * the tool result as an interactive app, independent of where the call came
 * from.
 */
export interface McpAppBinding {
	server: string;
	tool: string;
	uiResourceUri: string;
	/** Native arguments dispatched to the MCP tool, used to reconstruct the app after reload. */
	input?: Record<string, unknown>;
}

/**
 * One MCP tool dispatch made by a shell command (#682). MCP bridge command
 * handlers record one entry per dispatched call on the loop-context store; the
 * agent loop stamps the list onto the persisted tool_result row as
 * `metadata.mcp_calls`, which the per-tool call counts read.
 */
export interface McpCallRecord {
	server: string;
	tool: string;
}

/** Minimal shape for commands displayed in the agent's orientation block. */
export interface CommandRegistryEntry {
	readonly name: string;
	readonly description: string;
}

/**
 * Name of the sandbox shell tool — the one that runs commands inside the
 * database-backed VFS and dispatches MCP server commands. Single source of
 * truth so the agent-factory registration and the orientation prose that names
 * it (see `buildOrientationBlock` in `packages/agent`) never drift apart. NOT
 * `boundless_shell`, which a boundless session surfaces separately and which
 * targets the host's real working directory rather than the sandbox.
 */
export const SANDBOX_BASH_TOOL_NAME = "bms_bash";

/**
 * Call-id prefix for client tools dispatched from inside a Yard run
 * (`dispatchAwaitableClientTool` in `@bound/agent`). Shared so UI surfaces
 * can recognize Yard-origin dispatches: boundless suppresses the standalone
 * streaming ToolCallCard for these (the Yard execution card already renders
 * the effect as a graph node), and the agent's context pipeline filters the
 * bookkeeping result rows these calls persist.
 */
export const YARD_CLIENT_CALL_ID_PREFIX = "yard-client-";

export type YardExecutionNode =
	| { kind: "run"; depth: number }
	| { kind: "tool"; name: string }
	| { kind: "inference"; model: string }
	/** `decide()` call against a decision model. */
	| { kind: "decision"; model: string }
	/** `all()` / `sequence()` container span: structure that groups its leaves, never a counted effect. */
	| { kind: "all" }
	| { kind: "sequence" };

export type YardExecutionEvent = {
	thread_id: string;
	trace_id: string;
	run_id: string;
	node_id: string;
	parent_id: string | null;
	seq: number;
	phase: "started" | "completed" | "failed";
	node: YardExecutionNode;
	started_at?: string;
	finished_at?: string;
	input_preview?: string;
	/**
	 * Bounded preview of the generator source, carried on the tree-root
	 * started event only. Lets the boundless committed card render the
	 * program (highlighted) without reaching back to the persisted tool_call
	 * row — which the card replaces.
	 */
	program_preview?: string;
	result_preview?: string;
	/** Child thread an `aux` effect ran on: set on a dispatch-time `started` update once the thread exists, and on the terminal event. */
	aux_thread_id?: string;
	summary?: string;
	tool_call_id?: string;
};

/**
 * Daemon → client WebSocket capability frame (`session:capabilities`), sent
 * once when a client connection opens. A client gates newer `session:configure`
 * fields on it; a daemon that sends no frame is treated as advertising nothing.
 */
export const SESSION_CAPABILITIES_FRAME = "session:capabilities";

/**
 * Daemon → client WebSocket frame (`session:welcome`) sent once when a client
 * connection opens, carrying the daemon's release `version` and `commit_hash`.
 * A client that reconnects to a different build learns the daemon was
 * upgraded (#344) and can re-exec itself so its tool schemas match.
 */
export const SESSION_WELCOME_FRAME = "session:welcome";

/** Payload of {@link SESSION_WELCOME_FRAME}. */
export interface SessionWelcome {
	version: string;
	commit_hash: string;
}

/**
 * The daemon accepts `session:configure.frozenSessionPrompt` and places it in the
 * cached system prompt. Without it, a client sends the legacy combined
 * `systemPromptAddition` (git-context and context-files inline).
 */
export const SESSION_CAPABILITY_FROZEN_SESSION_PROMPT = "frozen-session-prompt";

/** The daemon sends `turn:started` and `turn:ended` for numbered client messages (#986). */
export const SESSION_CAPABILITY_TURN_FRAMES = "turn-frames";
