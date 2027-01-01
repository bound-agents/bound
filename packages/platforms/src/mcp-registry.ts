import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import {
	countPendingIntakeDurableWork,
	emitDurableWorkWritten,
	findHostNameAndVersionById,
	findMessageById,
	findThreadOwnerId,
	hasLiveThreadRun,
	insertDurableWork,
	insertMessageRow,
	listFreshRemotePlatforms,
	softDelete,
	withTx,
} from "@bound/core";
import type { ToolDefinition } from "@bound/llm";
import {
	compareSemver,
	connectorEventSenderId,
	counter,
	type EventMap,
	histogram,
	INTAKE_FORWARD_MIN_VERSION,
	injectTraceContext,
	type Logger,
	mcpSdkOptions,
	type StatusForwardPayload,
	type TypedEventEmitter,
} from "@bound/shared";
import { Client, type McpSubscription } from "@modelcontextprotocol/client";
import type { McpServer, Server } from "@modelcontextprotocol/server";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { type StdioServerHandle, serveStdio } from "@modelcontextprotocol/server/stdio";
import { SpanStatusCode, trace } from "@opentelemetry/api";
import { z } from "zod";
import {
	type ConnectorHandleRecord,
	getAllActiveConnectorHandles,
	getConnectorHandle,
	getConnectorHandlesByServer,
	updateConnectorHandleCursor,
} from "./connector-handle.js";
import { connectorHandleId } from "./connector-handle-id.js";
import { compareCursors, isNumericCursor } from "./cursor-order.js";
import {
	ACTIVITY_NOTIFICATION,
	activeNotificationParamsSchema,
	CLIENT_POLL_FLOOR_MS,
	type DeliveryMode,
	EVENTS_EXTENSION_ID,
	EVENTS_NOTIFICATION_METHODS,
	EventsErrorCode,
	type EventsNotificationMethod,
	errorNotificationParamsSchema,
	eventNotificationParamsSchema,
	eventsClientExtension,
	eventsListResultSchema,
	eventsPollResultSchema,
	heartbeatNotificationParamsSchema,
	normalizeCursor,
	PLATFORM_MCP_PROTOCOL_VERSION,
	POLL_BACKOFF_CAP_MS,
	readSubscriptionId,
	SERVER_NEXT_POLL_MS,
	STREAM_REQUEST_TIMEOUT_MS,
	serverAdvertisesEvents,
} from "./events-protocol.js";
import { deterministicId, persistEventImageAttachments } from "./persist-event-attachments.js";
import { isSubscriptionRejected } from "./subscription-errors.js";

/** How long an opened `events/stream` may take to confirm with `notifications/events/active`. */
const STREAM_ACTIVATION_TIMEOUT_MS = 30_000;
/** Base and ceiling of the jittered backoff before reopening a failed stream. */
const STREAM_RECONNECT_BASE_MS = 1_000;
const STREAM_RECONNECT_CAP_MS = 60_000;
/** A stream silent for this many granted heartbeat intervals is treated as dead. */
const STREAM_WATCHDOG_HEARTBEATS = 3;

const mcpLifecycle = counter("bound.platform.mcp.lifecycle", {
	description: "Platform MCP connection and subscription lifecycle outcomes",
});
const mcpIntake = counter("bound.platform.mcp.intake.events", {
	description: "Platform MCP events accepted for delivery",
});
const mcpConnectDuration = histogram("bound.platform.mcp.connect.duration", {
	description: "Platform MCP connection setup duration",
	unit: "ms",
});
const mcpDeliveryDuration = histogram("bound.platform.mcp.delivery.duration", {
	description: "Platform MCP event delivery batch duration",
	unit: "ms",
});
const platformTracer = trace.getTracer("bound.platforms");

/**
 * Safety-net cadence for re-polling remote platform tool inventories over the
 * relay. Discovery is event-driven first: startup and every
 * `connector:handle_synced` trigger an immediate pass. This timer only catches
 * peers that came online or changed tools without a handle sync.
 */
const REMOTE_TOOL_REFRESH_INTERVAL_MS = 15 * 60_000;

/**
 * Safety ceiling on `tools/list` pages followed per remote server. Generous on
 * purpose: it exists only to stop a server whose cursors never terminate, and
 * hitting it logs a warning rather than silently truncating.
 */
const MAX_REMOTE_TOOL_LIST_PAGES = 1_000;

/** One tool entry as returned by a remote `tools/list` page. */
type RemoteToolListing = {
	name: string;
	description?: string;
	inputSchema?: Record<string, unknown>;
	annotations?: PlatformRegisteredTool["annotations"];
};

type RemoteDiscoveryFailureKind = "timeout" | "transport" | "remote";

/**
 * Classify a remote `tools/list` failure from the relay proxy's error text.
 * The proxy (`createRemotePlatformRequest`) throws plain Errors: a timeout
 * while awaiting the durable response, a routing/no-fresh-host failure before
 * anything is sent, or the remote host's own error payload.
 */
function classifyRemoteDiscoveryFailure(err: unknown): RemoteDiscoveryFailureKind {
	const message = err instanceof Error ? err.message : String(err);
	if (/time(d)?\s?out/i.test(message)) return "timeout";
	if (/no fresh remote host|route|routing|work_spool|transport|ECONN|socket|relay/i.test(message)) {
		return "transport";
	}
	return "remote";
}

interface PlatformSpanLike {
	setAttribute(name: string, value: string | number | boolean): void;
	addEvent(name: string, attributes?: Record<string, string | number | boolean>): void;
	recordException(error: Error): void;
	setStatus(status: { code: SpanStatusCode; message?: string }): void;
	end(): void;
}

interface PlatformTelemetry {
	withSpan<T>(
		name: string,
		attributes: Record<string, string | number | boolean>,
		operation: (span: PlatformSpanLike) => Promise<T>,
	): Promise<T>;
}

const defaultPlatformTelemetry: PlatformTelemetry = {
	withSpan: (name, attributes, operation) =>
		platformTracer.startActiveSpan(name, { attributes }, operation),
};
let platformTelemetry: PlatformTelemetry = defaultPlatformTelemetry;

export function setPlatformTelemetry(overrides?: Partial<PlatformTelemetry>): void {
	platformTelemetry = { ...defaultPlatformTelemetry, ...overrides };
}

/**
 * Whether the hub is known to deliver a relayed message to the platform's host.
 * An unknown host and a missing, dev or unparseable version count as too old: a
 * dev build says nothing about which commits it holds.
 */
function hubForwardsIntake(db: Database, hubSiteId: string): boolean {
	const version = findHostNameAndVersionById(db, hubSiteId)?.version;
	const order = version ? compareSemver(version, INTAKE_FORWARD_MIN_VERSION) : null;
	return order !== null && order >= 0;
}

function platformMetricName(name: string): string {
	return name === "discord" ||
		name === "discord-interaction" ||
		name === "rss" ||
		name === "telegram" ||
		name === "check"
		? name
		: "other";
}

export interface PlatformServerEntry {
	name: string;
	server: Server | McpServer;
	client: Client;
	clientTransport: InMemoryTransport;
	serverTransport: InMemoryTransport;
	/**
	 * Server-level instructions from the connector's `server/discover`
	 * result, captured at registration. Surfaced to threads bound to this
	 * connector via getInstructionsForThread(). Undefined when the connector
	 * declares none.
	 */
	instructions?: string;
	/** `serveStdio` connection that pins `server` for this connection's lifetime. */
	stdioHandle?: StdioServerHandle;
	/** `subscriptions/listen` stream carrying `notifications/tools/list_changed`. */
	toolsListSubscription?: McpSubscription;
	/**
	 * Registration generation for this connection. A reconnect registers a new
	 * entry with a higher generation; a `tools/list` result from an older
	 * generation is discarded instead of published.
	 */
	toolGeneration?: number;
}

/** Why a local `tools/list` refresh ran; recorded on the discovery span. */
export type LocalToolRefreshReason = "register" | "list_changed";

interface RefreshPassInfo {
	/** Reasons of every trigger this pass serves, sorted and comma-joined. */
	reasons: string;
	/** Position in the chain of back-to-back passes; 0 for a pass started from idle. */
	pass: number;
	/** Triggers served by this pass beyond the one that opened it. */
	coalesced: number;
}

interface RefreshPass {
	promise: Promise<void>;
	/** Set when the pass begins its request; later triggers need a newer pass. */
	started: boolean;
	reasons: Set<string>;
	coalesced: number;
	index: number;
}

/**
 * Coalesces refresh triggers without making any trigger wait longer than the
 * first pass that starts after it (#574). A trigger joins the open pass: the
 * active pass while it has not started its request yet, else the single queued
 * pass that starts when the active one settles. A pass that has issued its
 * request cannot reflect state that changed after it, so later triggers queue
 * a trailing pass, but triggers the active pass already serves resolve with it
 * and never wait for the trailing pass. A pass opened from idle starts one
 * microtask later, so a synchronous burst of triggers shares it.
 */
class RefreshCoalescer {
	private active: RefreshPass | null = null;
	private queued: RefreshPass | null = null;

	constructor(
		private readonly run: (info: RefreshPassInfo) => Promise<void>,
		private readonly onIdle: () => void = () => {},
	) {}

	trigger(reason: string): Promise<void> {
		const open = this.queued ?? (this.active && !this.active.started ? this.active : null);
		if (open) {
			open.reasons.add(reason);
			open.coalesced++;
			return open.promise;
		}
		const previous = this.active;
		const pass: RefreshPass = {
			promise: Promise.resolve(),
			started: false,
			reasons: new Set([reason]),
			coalesced: 0,
			index: previous ? previous.index + 1 : 0,
		};
		pass.promise = (async () => {
			if (previous) await previous.promise.catch(() => {});
			else await null;
			if (this.queued === pass) this.queued = null;
			this.active = pass;
			pass.started = true;
			try {
				await this.run({
					reasons: [...pass.reasons].sort().join(","),
					pass: pass.index,
					coalesced: pass.coalesced,
				});
			} finally {
				if (this.active === pass) this.active = null;
				if (!this.active && !this.queued) this.onIdle();
			}
		})();
		if (previous) this.queued = pass;
		else this.active = pass;
		return pass.promise;
	}
}

/**
 * An external MCP server (from `mcp.json` or the cluster registry) that
 * advertises `io.modelcontextprotocol/events`. The registry drives its
 * `events/stream` / `events/poll` subscriptions through the same machinery as
 * in-process connectors; the source owns the connection. `getClient` is read
 * per request because a reconnect swaps the SDK client, and
 * `onEventsNotification` must survive that swap.
 */
export interface ExternalEventSource {
	getClient(): Client | undefined;
	onEventsNotification(listener: (method: string, params: unknown) => void): () => void;
}

interface ExternalServerEntry {
	source: ExternalEventSource;
	unsubscribe: () => void;
}

export interface PlatformMcpRegistryDeps {
	db: Database;
	siteId: string;
	eventBus: TypedEventEmitter;
	logger: Logger;
	hubSiteId?: string;
	/** Active remote-request router supplied by @bound/agent to keep package dependencies acyclic. */
	routeRelayRequest?: (params: {
		targetSiteId: string;
		sourceSiteId: string;
		kind: "intake";
		payload: string;
		timeoutMs: number;
		idempotencyKey: string;
		traceContext?: string;
	}) => { path: "durable" | "local" | "error"; id?: string; inserted?: boolean; reason?: string };
	/** Test-only override for the initial poll delay. Production uses two seconds. */
	pollIntervalSeconds?: number;
}

/**
 * Proxies an MCP protocol request to a remote platform host via the relay.
 * Implementations are responsible for selecting the target host (typically
 * the first non-local entry in `hosts.platforms` advertising `serverName`)
 * and translating the response back into a plain JSON value.
 *
 * Used both by the connector tool (for `events/list` against a remote
 * platform) and by `PlatformMcpRegistry.discoverRemoteTools()` (for
 * `tools/list` and `tools/call` against a remote platform).
 */
export type RemotePlatformRequest = (
	serverName: string,
	method: string,
	params: Record<string, unknown>,
) => Promise<unknown>;

/**
 * Platform tool registration entry (minimal subset of RegisteredTool to avoid circular dependency).
 * Execute returns a string result (tool output) or an error message.
 */
export interface PlatformRegisteredTool {
	kind: "platform";
	toolDefinition: ToolDefinition;
	execute?: (input: Record<string, unknown>) => Promise<string>;
	/**
	 * MCP-spec annotations as captured from `listTools()`. The hint suffix
	 * matches the wire schema. The agent loop maps these onto its own
	 * `idempotent`/`readOnly` retry-policy flags during tool registration.
	 */
	annotations?: {
		readOnlyHint?: boolean;
		destructiveHint?: boolean;
		idempotentHint?: boolean;
		openWorldHint?: boolean;
	};
	/** Static idempotency hint (mirror of MCP `idempotentHint`). */
	idempotent?: boolean;
	/** Static read-only hint (mirror of MCP `readOnlyHint`). */
	readOnly?: boolean;
	/** Per-action idempotency resolver — overrides static fields when set. */
	resolveAnnotations?: (args: Record<string, unknown>) => {
		idempotent?: boolean;
		readOnly?: boolean;
	};
}

/** Event occurrence as delivered by `notifications/events/event` or an `events/poll` result. */
export interface McpEvent {
	eventId: string;
	name: string;
	timestamp: string;
	data: Record<string, unknown>;
	/** Push only (poll carries the cursor at the response level); `null`/absent = no replay. */
	cursor?: string | null;
}

/**
 * Parses a handle's `event_args` JSON into a filter object. Malformed or
 * non-object args degrade to `{}` (match-everything), logged once — a handle
 * with unreadable args should keep delivering rather than go silently dark,
 * matching the pre-filter behavior for that handle.
 */
function parseEventArgs(
	eventArgs: string,
	logger: Logger,
	handleId: string,
): Record<string, unknown> {
	try {
		const parsed = JSON.parse(eventArgs);
		if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
			return parsed as Record<string, unknown>;
		}
	} catch {
		// fall through
	}
	logger.warn(`Handle ${handleId}: event_args is not a JSON object; treating as unfiltered`);
	return {};
}

/**
 * True when every key in the subscription's filter equals the corresponding
 * field in the event's data. Same semantics as the connector-side filter
 * (discord-server.ts emitEvent): an empty filter matches everything; a filter
 * key absent from the event data fails closed.
 */
function eventMatchesParams(
	params: Record<string, unknown>,
	data: Record<string, unknown>,
): boolean {
	for (const [key, value] of Object.entries(params)) {
		if (data[key] !== value) {
			return false;
		}
	}
	return true;
}

/** Live `events/stream` request state for a push subscription. */
interface StreamState {
	controller: AbortController;
	/** JSON-RPC id of the request, learned from `notifications/events/active`. */
	streamId?: string | number;
	/** Heartbeat interval the server granted. */
	heartbeatMs?: number;
	watchdog: ReturnType<typeof setTimeout> | null;
}

/** Active subscription state (push and poll). */
interface ActiveSubscription {
	handleId: string;
	serverName: string;
	/**
	 * The MCP event name this subscription is bound to (e.g. "interaction.received").
	 */
	eventName: string;
	/**
	 * The subscription's arguments (parsed `connector_handles.event_args`,
	 * e.g. `{ channel_id: "..." }`). Sent as `arguments` on `events/stream` /
	 * `events/poll`, and re-checked against `event.data` on delivery as a
	 * defensive filter: routing is by stream id, but an event that does not
	 * match its subscription's arguments must never wake that subscription's
	 * thread.
	 */
	params: Record<string, unknown>;
	deliveryMode: DeliveryMode;
	taskId: string;
	threadId: string;
	/**
	 * Events not stored yet, in arrival order. Push: bounded by `EVENT_BUFFER_LIMIT`. Poll:
	 * those of the last page and those it no longer listed (#1023), see `delisted`.
	 */
	buffer: McpEvent[];
	/**
	 * Buffered poll events that the last page did not list. From `EVENT_BUFFER_LIMIT` on
	 * nothing new is requested, so the buffer holds at most one page more than that.
	 */
	delisted?: number;
	/** Ids on the last page the poll server returned, for `logDropped`. */
	lastPage?: Set<string>;
	flushTimer: ReturnType<typeof setTimeout> | null;
	/** Ids of events whose transaction committed, or that were given up on. */
	deduplicationSet: Set<string>;
	/**
	 * Events the database refused and that wait for a retry, with their counted
	 * attempts (#1007). Events held back by a locked or full database are not here.
	 */
	eventFailures?: Map<string, number>;
	/** Runs until the refused events are due again. Null while none waits, or once due. */
	retryTimer?: ReturnType<typeof setTimeout> | null;
	/** When `retryTimer` runs, on the `performance.now()` clock. */
	retryAt?: number;
	/** Consecutive retries that left refused events waiting; sets the retry delay. */
	retries?: number;
	/** Consecutive flushes the database was unavailable for; sets the flush delay. */
	failedFlushes?: number;
	/**
	 * Waiting events and the positions between them, in arrival order (#1011). It
	 * outlives a pass, so that giving up on one event moves the cursor up to the next
	 * waiting one. `advanceTrail` bounds it. Empty while nothing waits.
	 */
	trail?: TrailEntry[];
	/** Cursor of the newest buffered push event, stored once the buffer is empty. */
	newestCursor?: string | null;
	/** The buffer filled up, so the stream is closed until there is room again. */
	overflowed?: boolean;
	/**
	 * Last cursor written to `connector_handles.cursor`. The table is synced
	 * and LWW, so cursor-only advances (heartbeats, empty polls) are written
	 * only when the value changes.
	 */
	persistedCursor: string | null;
	stream: StreamState | null;
	reconnectTimer: ReturnType<typeof setTimeout> | null;
	reconnectAttempts: number;
	/** Set once a `NotFound`/`Unsupported` termination has triggered rediscovery. */
	rediscovered: boolean;
}

/** A waiting event (`waitingId` set), or a position whose events are all settled. */
interface TrailEntry {
	waitingId: string | null;
	cursor: string | null;
	/** Last event of the poll page the position came from, for `checkPollOrder`. */
	pageEnd?: string;
}

/** A push subscription whose `events/stream` request awaits `notifications/events/active`. */
interface PendingActivation {
	sub: ActiveSubscription;
	onActive: () => void;
}

function streamRouteKey(serverName: string, streamId: string | number): string {
	return `${serverName}\u0000${typeof streamId}:${String(streamId)}`;
}

/** Delay before buffered push events are stored, and before the first retry. */
const FLUSH_DELAY_MS = 2_000;
/** Longest delay between two attempts to store the same events. */
const FLUSH_RETRY_CAP_MS = 30_000;
/** Unstored push events held per subscription, and stored event ids remembered. */
const EVENT_BUFFER_LIMIT = 500;
/** Refused attempts before an event is given up on, if a trial write then works. */
const EVENT_MAX_ATTEMPTS = 10;
/** Thrown to undo the trial write. */
const ROLL_BACK = new Error("trial write rolled back");

function retryDelay(failed: number): number {
	return Math.min(FLUSH_DELAY_MS * 2 ** Math.min(failed, 10), FLUSH_RETRY_CAP_MS);
}

/** `error` is the first failure. It is unset when the events left were not due. */
interface DeliveryResult {
	unstored: McpEvent[];
	error?: unknown;
	/** The database could not be written at all, so the caller must back off. */
	unavailable?: boolean;
	/** An attempt was counted; other refusals repeat one already logged. */
	counted?: boolean;
	/** The events are settled, but the new position could not be written. */
	cursorFailed?: boolean;
}

/** `id` is null when nothing new was written; `local` means this host runs the event. */
interface StoredEvent {
	id: string | null;
	target: string | null;
	local: boolean;
}

/**
 * True when the event itself may be what cannot be stored. Other SQLite errors
 * (locked, full, read-only, I/O) concern the database and never cost an event.
 */
function isEventFault(err: unknown): boolean {
	const code = (err as { code?: unknown } | null)?.code;
	if (typeof code !== "string" || !code.startsWith("SQLITE_")) return true;
	return /^SQLITE_(CONSTRAINT|TOOBIG|MISMATCH)/.test(code);
}

/** True when storing the event also writes a `files` row. */
function hasInlineImage(event: McpEvent): boolean {
	try {
		return JSON.stringify(event.data).includes('"type":"base64"');
	} catch {
		return false;
	}
}

/**
 * Idempotency key for a spoke-led intake row. durable_work admits one row per
 * (kind, key), so two owner-specific handles on one event need distinct keys.
 * A handle whose id is the owner-less id (every subscription created before
 * owner-specific ids, and every system-owned one) keeps the legacy
 * `intake:<server>:<eventId>` key and sends no `handle_id`, so an upgrade,
 * replay, or mixed-version hub sees exactly the key it saw before.
 */
function spokeIntakeKey(
	sub: Pick<ActiveSubscription, "handleId" | "serverName" | "eventName" | "params">,
	eventId: string,
): { idempotencyKey: string; handleId: string | null } {
	const legacy = connectorHandleId(sub.serverName, sub.eventName, sub.params) === sub.handleId;
	if (legacy) return { idempotencyKey: `intake:${sub.serverName}:${eventId}`, handleId: null };
	return {
		idempotencyKey: `intake:${sub.serverName}:${sub.handleId}:${eventId}`,
		handleId: sub.handleId,
	};
}

/**
 * Manages MCP server instances for platform connectors.
 * Creates InMemoryTransport pairs, connects clients to servers,
 * and manages the lifecycle of platform MCP connections.
 * Also manages connector handle subscriptions (push and poll modes).
 * Also discovers and manages platform tools from MCP servers.
 */
export class PlatformMcpRegistry {
	private servers = new Map<string, PlatformServerEntry>();
	private activeSubscriptions = new Map<string, ActiveSubscription>();
	private pollTimers = new Map<string, ReturnType<typeof setTimeout>>();
	/** (serverName, stream id) → push subscription; the routing table for `notifications/events/*`. */
	private streamRoutes = new Map<string, ActiveSubscription>();
	/**
	 * Stream activations run one at a time per server: the SDK does not expose
	 * an outgoing request's id, so the first `notifications/events/active` with
	 * an unknown stream id belongs to the single pending activation.
	 */
	private pendingActivations = new Map<string, PendingActivation>();
	private activationQueues = new Map<string, Promise<void>>();
	private platformTools = new Map<string, Map<string, PlatformRegisteredTool>>(); // serverName → toolName → PlatformRegisteredTool
	// Tools advertised by remote hosts (cluster discovery via relay).
	// Populated by discoverRemoteTools(); mirrors the platformTools shape.
	// Local entries always take precedence on name collisions — see
	// getReadOnlyPlatformTools() / getAllPlatformTools().
	private remoteTools = new Map<string, Map<string, PlatformRegisteredTool>>(); // serverName → toolName → PlatformRegisteredTool
	private remotePlatformRequest: RemotePlatformRequest | null = null;
	/** Coalesces remote discovery triggers (see discoverRemoteTools). */
	private remoteDiscovery = new RefreshCoalescer(() => this.runRemoteDiscovery());
	/** Monotonic registration counter feeding {@link PlatformServerEntry.toolGeneration}. */
	private toolGenerationSeq = 0;
	/** Current tool generation per registered server name. */
	private toolGenerations = new Map<string, number>();
	/** Local `tools/list` refresh coalescer per `<server>#<generation>` (#574). */
	private localDiscovery = new Map<string, RefreshCoalescer>();
	private deps: PlatformMcpRegistryDeps;
	private readonly pollIntervalSeconds: number;
	/** `status:forward` listener; installed with the first server, removed on shutdown. */
	private statusListener: ((payload: StatusForwardPayload) => void) | null = null;
	/** `task:status` listener that ends activity for a task another host stopped running. */
	private taskStatusListener: ((payload: EventMap["task:status"]) => void) | null = null;
	/** External MCP servers offering the Events extension, keyed by mcp.json name. */
	private externalServers = new Map<string, ExternalServerEntry>();
	/** External servers whose `mcp-events:<name>` leadership this host holds. */
	private externalLeaders = new Set<string>();
	/** `connector:handle_synced` listener; installed while this host leads any external server. */
	private externalHandleSyncedListener:
		((payload: EventMap["connector:handle_synced"]) => void) | null = null;

	constructor(deps: PlatformMcpRegistryDeps) {
		this.deps = deps;
		this.pollIntervalSeconds = deps.pollIntervalSeconds ?? 2;
	}

	/**
	 * Coalesced local tool refresh (#574), one {@link RefreshCoalescer} per
	 * server generation. Triggers that arrive before a pass sends `tools/list`
	 * resolve with that pass; triggers after it share one trailing pass, so a
	 * burst of `list_changed` notifications costs at most two rounds and no
	 * trigger waits past the first pass sent after it. A newer generation
	 * (reconnect) gets its own coalescer; a superseded generation's triggers and
	 * trailing passes issue nothing, and its in-flight result is discarded at
	 * publish time. Passes never throw, so a failed refresh never blocks the next.
	 */
	private refreshServerTools(
		entry: PlatformServerEntry,
		reason: LocalToolRefreshReason,
	): Promise<void> {
		if (!this.isCurrentToolGeneration(entry)) return Promise.resolve();
		const key = `${entry.name}#${entry.toolGeneration ?? 0}`;
		let coalescer = this.localDiscovery.get(key);
		if (!coalescer) {
			const created: RefreshCoalescer = new RefreshCoalescer(
				async (info) => {
					if (!this.isCurrentToolGeneration(entry)) return;
					await this.discoverTools(entry, info);
				},
				() => {
					if (this.localDiscovery.get(key) === created) this.localDiscovery.delete(key);
				},
			);
			coalescer = created;
			this.localDiscovery.set(key, coalescer);
		}
		return coalescer.trigger(reason);
	}

	private isCurrentToolGeneration(entry: PlatformServerEntry): boolean {
		return this.toolGenerations.get(entry.name) === (entry.toolGeneration ?? 0);
	}

	/**
	 * Discovers tools from a connected MCP server and publishes them unless a
	 * newer registration of the same server superseded this one meanwhile.
	 * Failures are logged and recorded; they never throw.
	 */
	private async discoverTools(
		entry: PlatformServerEntry,
		refresh: { reasons: string; pass: number; coalesced: number },
	): Promise<void> {
		await platformTelemetry.withSpan(
			"platform.mcp.tool-discovery",
			{
				"platform.category": platformMetricName(entry.name),
				"server.category": "local",
				"discovery.reason": refresh.reasons,
				"discovery.pass": refresh.pass,
				"discovery.coalesced": refresh.coalesced,
				"discovery.generation": entry.toolGeneration ?? 0,
			},
			async (span) => {
				try {
					const serverTools = await this.listServerTools(entry);
					if (!this.isCurrentToolGeneration(entry)) {
						span.setAttribute("discovery.outcome", "stale");
						span.setStatus({ code: SpanStatusCode.OK });
						this.deps.logger.debug?.(
							`Discarded tools/list from superseded registration of server '${entry.name}'`,
						);
						return;
					}
					this.platformTools.set(entry.name, serverTools);
					span.setAttribute("discovery.outcome", "success");
					span.setAttribute("discovery.tool_count", serverTools.size);
					span.setStatus({ code: SpanStatusCode.OK });
					this.deps.logger.info(
						`Discovered ${serverTools.size} tools from server '${entry.name}' (reason: ${refresh.reasons})`,
					);
				} catch (err) {
					span.setAttribute("discovery.outcome", "error");
					span.recordException(err instanceof Error ? err : new Error(String(err)));
					span.setStatus({ code: SpanStatusCode.ERROR });
					this.deps.logger.error(
						`Failed to discover tools from server '${entry.name}' (reason: ${refresh.reasons}): ${err}`,
					);
				} finally {
					span.end();
				}
			},
		);
	}

	private async listServerTools(
		entry: PlatformServerEntry,
	): Promise<Map<string, PlatformRegisteredTool>> {
		const result = await entry.client.listTools();
		const serverTools = new Map<string, PlatformRegisteredTool>();

		for (const tool of result.tools) {
			const registeredTool: PlatformRegisteredTool = {
				kind: "platform",
				toolDefinition: {
					type: "function",
					function: {
						name: tool.name,
						description: tool.description ?? "",
						parameters: tool.inputSchema as Record<string, unknown>,
					},
				},
				execute: async (input: Record<string, unknown>) => {
					const callResult = await entry.client.callTool({
						name: tool.name,
						arguments: input,
					});
					// Convert MCP tool result to string
					// biome-ignore lint/suspicious/noExplicitAny: MCP SDK return type is any
					const content = (callResult as any).content as Array<{ type: string; text?: string }>;
					const textContent = content
						.filter((c) => c.type === "text")
						.map((c) => c.text ?? "")
						.join("\n");
					// biome-ignore lint/suspicious/noExplicitAny: MCP SDK return type is any
					const isError = (callResult as any).isError ?? false;
					return isError ? `Error: ${textContent}` : textContent || "done";
				},
				annotations: tool.annotations as PlatformRegisteredTool["annotations"],
			};
			serverTools.set(tool.name, registeredTool);
		}
		return serverTools;
	}

	/**
	 * Registers a platform MCP server and establishes an in-process connection
	 * on protocol revision 2026-07-28. `serveStdio` owns the server side of an
	 * InMemoryTransport pair (rejecting 2025-era openings), and the client is
	 * pinned to the same revision so the connect-time `server/discover` and the
	 * per-request `_meta` envelope (carrying the Events extension under
	 * `clientCapabilities.extensions`) are always in play. Also discovers the
	 * server's tools and, when it advertises `tools.listChanged`, opens a
	 * `subscriptions/listen` stream so list changes trigger re-discovery.
	 */
	async registerServer(name: string, server: Server | McpServer): Promise<PlatformServerEntry> {
		if (this.servers.has(name)) {
			throw new Error(`Platform server '${name}' already registered`);
		}

		const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

		const client = new Client(
			{ name: `bound-platform-${name}`, version: "1.0.0" },
			{
				...mcpSdkOptions(this.deps.logger, { server: name }),
				extensions: [eventsClientExtension()],
				versionNegotiation: { mode: { pin: PLATFORM_MCP_PROTOCOL_VERSION } },
			},
		);

		let stdioHandle: StdioServerHandle | undefined;
		const startedAt = performance.now();
		const span = platformTracer.startSpan("platform.mcp.connect", {
			attributes: { "platform.name": platformMetricName(name) },
		});
		try {
			stdioHandle = serveStdio(() => server, {
				transport: serverTransport,
				legacy: "reject",
				onerror: (err) => {
					this.deps.logger.warn(`Platform MCP server '${name}' transport error: ${err.message}`);
				},
			});
			await client.connect(clientTransport);
			mcpLifecycle.add(1, {
				platform: platformMetricName(name),
				operation: "connect",
				outcome: "success",
			});
			span.setStatus({ code: SpanStatusCode.OK });
		} catch (error) {
			mcpLifecycle.add(1, {
				platform: platformMetricName(name),
				operation: "connect",
				outcome: "error",
			});
			span.recordException(error instanceof Error ? error : new Error(String(error)));
			span.setStatus({ code: SpanStatusCode.ERROR });
			await client.close().catch(() => {});
			await stdioHandle?.close().catch(() => {});
			throw error;
		} finally {
			mcpConnectDuration.record(performance.now() - startedAt, {
				platform: platformMetricName(name),
			});
			span.end();
		}

		const toolGeneration = ++this.toolGenerationSeq;
		this.toolGenerations.set(name, toolGeneration);
		const entry: PlatformServerEntry = {
			name,
			server,
			client,
			clientTransport,
			serverTransport,
			// Available post-connect from the server's `server/discover` result.
			instructions: client.getInstructions(),
			stdioHandle,
			toolGeneration,
		};

		// Install notification handlers via the SDK's public API
		// (`setNotificationHandler`; the internal dispatch table is not a
		// supported seam). Every `notifications/events/*` message carries its
		// stream's request id in `_meta`; routing is by that id alone.
		const passthrough = z.object({}).passthrough();
		for (const method of EVENTS_NOTIFICATION_METHODS) {
			client.setNotificationHandler(method, { params: passthrough }, (params) =>
				this.dispatchEventsNotification(name, method, params),
			);
		}

		client.setNotificationHandler("notifications/tools/list_changed", async () => {
			// Re-discover tools when the server signals its list changed.
			await this.refreshServerTools(entry, "list_changed");
		});

		// Under 2026-07-28 change notifications flow only on an open
		// `subscriptions/listen` stream; the handler above receives them.
		if (client.getServerCapabilities()?.tools?.listChanged) {
			try {
				entry.toolsListSubscription = await client.listen({ toolsListChanged: true });
			} catch (err) {
				this.deps.logger.warn(
					`Platform MCP server '${name}' rejected subscriptions/listen for tool list changes: ${err instanceof Error ? err.message : String(err)}`,
				);
			}
		}

		this.servers.set(name, entry);
		this.deps.logger.info(`Platform MCP server '${name}' registered and connected`);
		this.listenForLoopActivity();

		// Discover tools from the server
		await this.refreshServerTools(entry, "register");

		return entry;
	}

	/**
	 * Unregisters a platform MCP server and tears down its connection: the
	 * tool-list `subscriptions/listen` stream, the client, the `serveStdio`
	 * handle, and the server instance.
	 */
	async unregisterServer(name: string): Promise<void> {
		const entry = this.servers.get(name);
		if (!entry) {
			return;
		}
		this.servers.delete(name);
		// Retire this generation so an in-flight discovery cannot publish.
		if (this.toolGenerations.get(name) === entry.toolGeneration) this.toolGenerations.delete(name);

		const { toolsListSubscription, stdioHandle } = entry;
		const teardown: Array<[string, (() => Promise<void>) | undefined]> = [
			["tool-list subscription", toolsListSubscription && (() => toolsListSubscription.close())],
			["client", () => entry.client.close()],
			["stdio handle", stdioHandle && (() => stdioHandle.close())],
			["server", () => entry.server.close()],
		];
		for (const [label, close] of teardown) {
			if (!close) continue;
			try {
				await close();
			} catch (err) {
				this.deps.logger.warn(
					`Platform MCP server '${name}': closing ${label} failed: ${err instanceof Error ? err.message : String(err)}`,
				);
			}
		}
		this.deps.logger.info(`Platform MCP server '${name}' unregistered`);
	}

	/**
	 * Returns the MCP client for a given platform server name.
	 */
	getClient(name: string): Client | undefined {
		return this.servers.get(name)?.client ?? this.externalServers.get(name)?.source.getClient();
	}

	/**
	 * Registers an external MCP server that advertises the Events extension so
	 * `connector` discovery and subscriptions reach it. Registration alone does
	 * not subscribe: handles activate only while this host holds the server's
	 * leadership ({@link setExternalEventLeadership}). An in-process connector
	 * owns its name; a colliding external server is refused (returns false).
	 */
	registerExternalEventServer(name: string, source: ExternalEventSource): boolean {
		if (this.servers.has(name)) {
			this.deps.logger.warn(
				`[platforms-mcp] External MCP server '${name}' collides with a platform connector; events disabled for it`,
			);
			return false;
		}
		this.externalServers.get(name)?.unsubscribe();
		const unsubscribe = source.onEventsNotification((method, params) => {
			if (!(EVENTS_NOTIFICATION_METHODS as readonly string[]).includes(method)) return;
			this.dispatchEventsNotification(name, method as EventsNotificationMethod, params);
		});
		this.externalServers.set(name, { source, unsubscribe });
		return true;
	}

	/** Drops an external event server: stops its subscriptions and leadership. */
	unregisterExternalEventServer(name: string): void {
		const entry = this.externalServers.get(name);
		if (!entry) return;
		this.stopSubscriptionsForServer(name);
		entry.unsubscribe();
		this.externalServers.delete(name);
		this.externalLeaders.delete(name);
		this.syncExternalHandleListener();
	}

	/** True when `name` is a registered external (mcp.json / cluster) event server. */
	isExternalEventServer(name: string): boolean {
		return this.externalServers.has(name);
	}

	/** Names of registered external event servers. */
	getExternalEventServerNames(): string[] {
		return Array.from(this.externalServers.keys());
	}

	/**
	 * Grants or revokes this host's subscription leadership for one external
	 * event server. Gaining it activates every live handle bound to the server
	 * (resuming from stored cursors) and starts activating handles that arrive
	 * via sync; losing it stops the server's subscriptions so exactly one host
	 * in the cluster delivers.
	 */
	async setExternalEventLeadership(name: string, leader: boolean): Promise<void> {
		if (!leader) {
			this.externalLeaders.delete(name);
			this.stopSubscriptionsForServer(name);
			this.syncExternalHandleListener();
			return;
		}
		if (!this.externalServers.has(name)) return;
		this.externalLeaders.add(name);
		this.syncExternalHandleListener();
		for (const handle of getConnectorHandlesByServer(this.deps.db, name)) {
			if (!handle.task_id) continue;
			try {
				await this.activateSubscription(handle);
			} catch (err) {
				// Same posture as reconnectAll: leadership gain is not the
				// subscription-creation moment, so a rejection keeps the handle.
				this.deps.logger.warn(
					`Skipping handle ${handle.id} during reconnect: ${err instanceof Error ? err.message : String(err)}`,
				);
			}
		}
	}

	/** True when this host holds subscription leadership for an external server. */
	isExternalEventLeader(name: string): boolean {
		return this.externalLeaders.has(name);
	}

	private syncExternalHandleListener(): void {
		if (this.externalLeaders.size > 0 && !this.externalHandleSyncedListener) {
			const listener = (payload: EventMap["connector:handle_synced"]) => {
				void this.activateSyncedExternalHandle(payload.handle_id);
			};
			this.externalHandleSyncedListener = listener;
			this.deps.eventBus.on("connector:handle_synced", listener);
		} else if (this.externalLeaders.size === 0 && this.externalHandleSyncedListener) {
			this.deps.eventBus.off("connector:handle_synced", this.externalHandleSyncedListener);
			this.externalHandleSyncedListener = null;
		}
	}

	/**
	 * Activates a synced handle for an external server this host leads. A
	 * permanent rejection rolls the handle and task back so the deletion
	 * propagates to the attaching host (it had no client to validate against).
	 */
	private async activateSyncedExternalHandle(handleId: string): Promise<void> {
		const handle = getConnectorHandle(this.deps.db, handleId);
		if (!handle) {
			// A detach elsewhere synced a tombstone: stop delivering here.
			const sub = this.activeSubscriptions.get(handleId);
			if (sub && this.externalServers.has(sub.serverName)) this.stopSubscription(handleId);
			return;
		}
		if (!handle.task_id || !this.externalLeaders.has(handle.server_name)) return;
		if (this.activeSubscriptions.has(handle.id)) return;
		try {
			await this.activateSubscription(handle);
		} catch (err) {
			if (isSubscriptionRejected(err)) {
				this.deps.logger.warn(
					`[platforms-mcp] Rolling back synced handle ${handle.id}: MCP server '${handle.server_name}' rejected the subscription: ${err instanceof Error ? err.message : String(err)}`,
				);
				softDelete(this.deps.db, "connector_handles", handle.id, this.deps.siteId);
				softDelete(this.deps.db, "tasks", handle.task_id, this.deps.siteId);
			} else {
				this.deps.logger.error(
					`[platforms-mcp] Failed to activate synced handle ${handle.id}: ${err instanceof Error ? err.message : String(err)}`,
				);
			}
		}
	}

	private stopSubscriptionsForServer(name: string): void {
		for (const sub of Array.from(this.activeSubscriptions.values())) {
			if (sub.serverName === name) this.stopSubscription(sub.handleId);
		}
	}

	/**
	 * Validates one `notifications/events/*` message against its method's
	 * schema and routes it. Shared by in-process connectors and external
	 * servers; a malformed message is dropped.
	 */
	private dispatchEventsNotification(
		serverName: string,
		method: EventsNotificationMethod,
		raw: unknown,
	): void {
		const drop = () =>
			this.deps.logger.debug?.(`Dropping malformed ${method} from '${serverName}'`);
		switch (method) {
			case "notifications/events/active": {
				const parsed = activeNotificationParamsSchema.safeParse(raw);
				if (!parsed.success) {
					drop();
					return;
				}
				this.onStreamActive(serverName, parsed.data);
				return;
			}
			case "notifications/events/event": {
				const parsed = eventNotificationParamsSchema.safeParse(raw);
				if (!parsed.success) {
					drop();
					return;
				}
				this.onStreamEvent(serverName, parsed.data);
				return;
			}
			case "notifications/events/heartbeat": {
				const parsed = heartbeatNotificationParamsSchema.safeParse(raw);
				if (!parsed.success) {
					drop();
					return;
				}
				const sub = this.routeStreamMessage(serverName, parsed.data);
				if (sub) this.persistCursorIfChanged(sub, parsed.data.cursor);
				return;
			}
			case "notifications/events/error": {
				const parsed = errorNotificationParamsSchema.safeParse(raw);
				if (!parsed.success) {
					drop();
					return;
				}
				const sub = this.routeStreamMessage(serverName, parsed.data);
				if (!sub) return;
				this.deps.logger.warn(
					`Stream error for handle ${sub.handleId} (${parsed.data.error.code} ${parsed.data.error.message}); stream stays open`,
				);
				return;
			}
			case "notifications/events/terminated": {
				const parsed = errorNotificationParamsSchema.safeParse(raw);
				if (!parsed.success) {
					drop();
					return;
				}
				this.onStreamTerminated(serverName, parsed.data);
				return;
			}
		}
	}

	/**
	 * Returns all registered server names.
	 */
	getServerNames(): string[] {
		return Array.from(this.servers.keys());
	}

	/**
	 * Returns a server entry by name.
	 */
	getServerEntry(name: string): PlatformServerEntry | undefined {
		return this.servers.get(name);
	}

	/**
	 * Wires the relay proxy used for cross-host platform tool calls.
	 * Must be set before discoverRemoteTools(); a no-op until then.
	 *
	 * The proxy is supplied by the caller (typically constructed in the CLI's
	 * server.ts / scheduler.ts startup code) because it depends on AppContext
	 * + the relay outbox/inbox plumbing that the registry deliberately doesn't
	 * import.
	 */
	setRemotePlatformRequest(fn: RemotePlatformRequest): void {
		this.remotePlatformRequest = fn;
	}

	/**
	 * Discovers tools advertised by remote platform connectors via the relay.
	 *
	 * For each remote host in `hosts.platforms` (excluding this site), calls
	 * `tools/list` per advertised platform server and synthesizes
	 * PlatformRegisteredTool entries whose `execute` proxies `tools/call`
	 * back through the same relay. Annotations (`readOnlyHint`,
	 * `destructiveHint`, `idempotentHint`) are preserved end-to-end so the
	 * agent's retry policy and read-only filtering apply identically to
	 * remote and local platform tools.
	 *
	 * Replaces the entire remote cache atomically: tools that disappeared on
	 * the remote since the last call are removed from the local view.
	 *
	 * Errors per server are caught and logged; a broken host does not block
	 * discovery of healthy ones.
	 *
	 * No-op when `setRemotePlatformRequest()` has not been called yet, so
	 * tests/single-host setups without a relay proxy stay quiet.
	 *
	 * Concurrent triggers coalesce through a {@link RefreshCoalescer}: a trigger
	 * before the active pass starts joins it; triggers after it share one
	 * trailing pass, so a burst of `connector:handle_synced` events costs at
	 * most two relay rounds per server, and no trigger waits past the first pass
	 * that starts after it.
	 */
	discoverRemoteTools(): Promise<void> {
		return this.remoteDiscovery.trigger("remote");
	}

	/**
	 * Starts event-driven remote tool discovery: one eager pass now, one on every
	 * `connector:handle_synced`, and a 15-minute safety-net refresh for peers
	 * whose inventory changed without a handle sync. Returns a stop function.
	 * Failures are logged here; discovery itself never throws per server.
	 */
	startRemoteToolRefresh(
		timers: {
			setInterval: (fn: () => void, ms: number) => unknown;
			clearInterval: (handle: unknown) => void;
		} = {
			setInterval: (fn, ms) => setInterval(fn, ms),
			clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
		},
	): () => void {
		const trigger = (reason: string) => {
			this.discoverRemoteTools().catch((error) => {
				this.deps.logger.warn(`[platforms-mcp] Remote tool discovery (${reason}) failed`, {
					error: error instanceof Error ? error.message : String(error),
				});
			});
		};
		const onHandleSynced = () => trigger("handle_synced");
		this.deps.eventBus.on("connector:handle_synced", onHandleSynced);
		const handle = timers.setInterval(() => trigger("periodic"), REMOTE_TOOL_REFRESH_INTERVAL_MS);
		trigger("startup");
		let stopped = false;
		return () => {
			if (stopped) return;
			stopped = true;
			timers.clearInterval(handle);
			this.deps.eventBus.off("connector:handle_synced", onHandleSynced);
		};
	}

	private async runRemoteDiscovery(): Promise<void> {
		const remotePlatformRequest = this.remotePlatformRequest;
		if (!remotePlatformRequest) return;

		// Aggregate remote platform server names across all FRESH non-local
		// hosts. A host whose `modified_at` is older than the cluster stale
		// threshold (5 minutes; see `@bound/core/platform-routing`) is excluded:
		// before this filter, a remote daemon that crashed shortly after boot
		// would leave its `hosts.platforms` advertisement live in synced state,
		// and this loop would fire a `platform_request` outbox entry every 60s
		// (with a 15s timeout each) and log an ERROR for each cycle, indefinitely.
		// Multiple fresh hosts advertising the same server are still collapsed:
		// the relay proxy itself decides which one to route to.
		const remoteServerNames = listFreshRemotePlatforms(this.deps.db, this.deps.siteId);

		// Build a fresh cache off to the side, then swap. This keeps the
		// existing cache observable to readers until discovery completes —
		// no half-applied state during a slow round-trip.
		const nextCache = new Map<string, Map<string, PlatformRegisteredTool>>();

		for (const serverName of remoteServerNames) {
			await platformTelemetry.withSpan(
				"platform.mcp.tool-discovery",
				{
					"platform.category": platformMetricName(serverName),
					"server.category": "remote",
				},
				async (span) => {
					try {
						// On-demand discovery with ONE retry (§7): a single transient relay
						// failure (e.g. the owning host mid-reconnect) should not blank out a
						// platform's tools for a whole refresh cycle, because the single
						// delegation path means a loop on any host may need this definition
						// before assembly. One immediate retry covers the common transient;
						// a persistent failure still drops the server (see catch).
						type ToolsListPage = {
							tools?: RemoteToolListing[];
							nextCursor?: string;
						};
						const requestPage = async (cursor: string | undefined): Promise<ToolsListPage> => {
							const params = cursor === undefined ? {} : { cursor };
							// Page 1 keeps the historical attempt-event shape; later pages
							// tag their events with the page number.
							const pageAttr: Record<string, number> =
								cursor === undefined ? {} : { page: pagesFetched + 1 };
							try {
								const page = (await remotePlatformRequest(
									serverName,
									"tools/list",
									params,
								)) as ToolsListPage;
								span.addEvent("platform.mcp.tool-discovery.attempt", {
									attempt: 1,
									outcome: "success",
									...pageAttr,
								});
								return page;
							} catch (firstErr) {
								span.addEvent("platform.mcp.tool-discovery.attempt", {
									attempt: 1,
									outcome: "error",
									...pageAttr,
								});
								this.deps.logger.warn(
									`Remote tools/list for platform '${serverName}' failed; retrying once: ${firstErr}`,
								);
								const page = (await remotePlatformRequest(
									serverName,
									"tools/list",
									params,
								)) as ToolsListPage;
								span.addEvent("platform.mcp.tool-discovery.attempt", {
									attempt: 2,
									outcome: "success",
									...pageAttr,
								});
								return page;
							}
						};
						// Follow nextCursor across pages: a connector may split its
						// catalog, and reading page 1 alone silently hides the rest.
						const tools: RemoteToolListing[] = [];
						const seenCursors = new Set<string>();
						let pagesFetched = 0;
						let cursor: string | undefined;
						while (true) {
							const page = await requestPage(cursor);
							pagesFetched++;
							tools.push(...(page?.tools ?? []));
							const next = page?.nextCursor;
							if (!next) break;
							if (seenCursors.has(next)) {
								this.deps.logger.warn(
									`Remote tools/list for platform '${serverName}' repeated cursor '${next}' after ${pagesFetched} page(s); stopping pagination with a partial catalog`,
								);
								span.setAttribute("platform.mcp.tool-discovery.truncated", "repeated_cursor");
								break;
							}
							if (pagesFetched >= MAX_REMOTE_TOOL_LIST_PAGES) {
								this.deps.logger.warn(
									`Remote tools/list for platform '${serverName}' still had nextCursor after ${MAX_REMOTE_TOOL_LIST_PAGES} pages; stopping pagination with a partial catalog`,
								);
								span.setAttribute("platform.mcp.tool-discovery.truncated", "page_limit");
								break;
							}
							seenCursors.add(next);
							cursor = next;
						}
						if (pagesFetched > 1) {
							span.setAttribute("platform.mcp.tool-discovery.pages", pagesFetched);
						}
						const serverTools = new Map<string, PlatformRegisteredTool>();
						for (const tool of tools) {
							serverTools.set(
								tool.name,
								this.makeRemoteTool(serverName, tool, remotePlatformRequest),
							);
						}
						nextCache.set(serverName, serverTools);
						this.deps.logger.info(
							`Discovered ${serverTools.size} remote tools from platform '${serverName}'`,
						);
						span.setAttribute("outcome", "success");
						span.setStatus({ code: SpanStatusCode.OK });
					} catch (err) {
						const failureKind = classifyRemoteDiscoveryFailure(err);
						const errorMessage = err instanceof Error ? err.message : String(err);
						span.addEvent("platform.mcp.tool-discovery.attempt", { attempt: 2, outcome: "error" });
						span.setAttribute("outcome", "error");
						span.setAttribute("error.type", failureKind);
						span.recordException(err instanceof Error ? err : new Error(errorMessage));
						span.setStatus({
							code: SpanStatusCode.ERROR,
							message: `tools/list ${failureKind} error after 2 attempts: ${errorMessage || "unknown error"}`,
						});
						this.deps.logger.error(
							`Failed to discover remote tools from platform '${serverName}': ${err}`,
						);
						// Drop this server from the cache on failure rather than holding
						// onto stale entries — a healthy local fallback is preferable to
						// pointing the agent at a relay endpoint that won't answer.
					} finally {
						span.end();
					}
				},
			);
		}

		this.remoteTools = nextCache;
	}

	/**
	 * Constructs a PlatformRegisteredTool whose `execute` relays a tools/call
	 * request to the remote host owning `serverName`. Mirrors the shape of
	 * the local-tool entry produced by discoverTools() so the rest of the
	 * agent pipeline can treat them interchangeably.
	 */
	private makeRemoteTool(
		serverName: string,
		tool: {
			name: string;
			description?: string;
			inputSchema?: Record<string, unknown>;
			annotations?: PlatformRegisteredTool["annotations"];
		},
		remotePlatformRequest: RemotePlatformRequest,
	): PlatformRegisteredTool {
		return {
			kind: "platform",
			toolDefinition: {
				type: "function",
				function: {
					name: tool.name,
					description: tool.description ?? "",
					parameters: tool.inputSchema as Record<string, unknown>,
				},
			},
			execute: async (input: Record<string, unknown>): Promise<string> => {
				const callResult = (await remotePlatformRequest(serverName, "tools/call", {
					name: tool.name,
					arguments: input,
				})) as {
					content?: Array<{ type: string; text?: string }>;
					isError?: boolean;
				};
				const content = callResult?.content ?? [];
				const textContent = content
					.filter((c) => c.type === "text")
					.map((c) => c.text ?? "")
					.join("\n");
				const isError = callResult?.isError ?? false;
				return isError ? `Error: ${textContent}` : textContent || "done";
			},
			annotations: tool.annotations,
		};
	}

	/**
	 * Delivers a batch of events to the event task thread and throws the first
	 * failure once the rest of the batch was tried. The caller can pass the same
	 * batch again: stored events are skipped.
	 * @internal Used by tests; not part of public API.
	 */
	deliverBatch(
		subscription: ActiveSubscription,
		events: McpEvent[],
		batchCursor?: string | null,
	): void {
		// A direct caller decides when to try again, so waiting events are always due.
		const { error } = this.deliverEvents(subscription, events, batchCursor, { retryNow: true });
		if (error !== undefined) throw error;
	}

	/**
	 * Stores each event in its own transaction and marks it as seen only after the
	 * commit (#1007). Both push and poll modes use this for consistent delivery.
	 * Implements AC1.2, AC1.3, AC5.4, AC5.5, and AC6.4 (cursor-based filtering).
	 * Returns the events that were not stored, in order, and the first error.
	 *
	 * A poll page need not list a waiting event again, so those are kept in `buffer` and
	 * tried along with every page until they are stored or given up on (#1023).
	 *
	 * A refused event is due again only when its retry timer has run (#1009). A pass
	 * before that is for newer events. If it has any, it first tries the waiting ones in
	 * order, in case the fault has ended, but stops at the first refusal and does not count
	 * it. `retryNow` ignores the timer.
	 *
	 * `accepted` push events passed the cursor filter when they entered the buffer. It is
	 * not applied again: the cursor may have moved past one that is still waiting.
	 * `holdCursor` stores events without moving the cursor.
	 */
	private deliverEvents(
		subscription: ActiveSubscription,
		events: McpEvent[],
		batchCursor?: string | null,
		options: { accepted?: boolean; holdCursor?: boolean; retryNow?: boolean } = {},
	): DeliveryResult {
		const startedAt = performance.now();
		const platform = platformMetricName(subscription.serverName);
		// AC6.4 - replay cursor filtering
		const handle = getConnectorHandle(this.deps.db, subscription.handleId);
		const storedCursor = handle?.cursor;

		// Filter events: only include events with cursor > stored cursor (if cursor exists).
		// Poll occurrences carry no per-event cursor (the server already filtered
		// them against the request cursor), so they pass through.
		let filteredEvents = events;
		if (storedCursor && !options.accepted) {
			filteredEvents = events.filter(
				(e) => e.cursor == null || compareCursors(e.cursor, storedCursor) > 0,
			);
		}

		// 1. Deduplicate: skip events whose eventId is in deduplicationSet (AC1.3)
		const seen = subscription.deduplicationSet;
		const poll = batchCursor !== undefined;
		const listed = new Set(events.map((e) => e.eventId));
		if (poll) {
			// An empty page shows no order, so the remembered positions stay.
			if (events.length > 0) this.checkPollOrder(subscription, events);
			const offered = new Set(filteredEvents.map((e) => e.eventId));
			const delisted = subscription.buffer.filter((e) => !offered.has(e.eventId));
			filteredEvents = [...delisted, ...filteredEvents];
		}
		const ids = new Set<string>();
		const newEvents = filteredEvents.filter((e) => {
			if (seen.has(e.eventId) || ids.has(e.eventId)) return false;
			ids.add(e.eventId);
			return true;
		});
		if (newEvents.length === 0) {
			if (poll) this.keepUnstored(subscription, [], listed);
			subscription.eventFailures?.clear();
			this.armRetry(subscription, false);
			if (!options.holdCursor) this.clearTrail(subscription);
			// A batch of replayed duplicates still advances the position. The ids are kept if
			// that fails, because the same page comes again.
			if (batchCursor !== undefined) this.storeCursor(subscription, batchCursor);
			if (!options.holdCursor) this.pruneSeen(seen, batchCursor === null ? listed : undefined);
			mcpLifecycle.add(1, { platform, operation: "delivery", outcome: "deduplicated" });
			return { unstored: [] };
		}

		// 2. Persist per EVENT, not per batch. A batch-level row keyed on the first
		// event's id would make a replay of [e1, e2] collide with e1's stored row and
		// drop e2. With per-event keys e1 is ignored and e2 survives.
		const now = new Date().toISOString();
		const traceContext = injectTraceContext();
		const serializedTraceContext = traceContext ? JSON.stringify(traceContext) : null;

		// 3. Route each event so the woken task's wakeup carries it — exactly ONE
		// delivery vehicle per event, or it would appear twice in thread history.
		// The rows of one event commit together, so a failure leaves none (#1005).
		let unstored: McpEvent[] = [];
		const faults: Array<{ event: McpEvent; err: unknown }> = [];
		subscription.eventFailures ??= new Map();
		const waiting = subscription.eventFailures;
		const due = options.retryNow || !subscription.retryTimer;
		let waitingRefused = newEvents.every((e) => waiting.has(e.eventId));
		let unavailable = false;
		let error: unknown;
		let storedCount = 0;
		let localCount = 0;
		let rewake = false;
		const store = (event: McpEvent): void => {
			const stored = withTx(
				this.deps.db,
				() => this.storeEvent(subscription, event, now, serializedTraceContext),
				{
					immediate: true,
					// The rows are committed by now, so the event counts as stored.
					onListenerError: (listenerError) =>
						this.deps.logger.warn(`[platforms-mcp] changelog listener failed: ${listenerError}`),
				},
			);
			seen.add(event.eventId);
			waiting.delete(event.eventId);
			if (stored.id !== null && stored.target !== null) {
				storedCount++;
				if (stored.local) localCount++;
				try {
					emitDurableWorkWritten([{ id: stored.id, target_site_id: stored.target }]);
				} catch (err) {
					this.deps.logger.warn(`[platforms-mcp] durable work listener failed: ${err}`);
				}
			} else if (stored.local) {
				rewake = true;
			}
		};
		for (const [index, event] of newEvents.entries()) {
			const early = !due && waiting.has(event.eventId);
			if (early && waitingRefused) {
				unstored.push(event);
				continue;
			}
			try {
				store(event);
			} catch (err) {
				error ??= err;
				if (!isEventFault(err)) {
					// The database is unavailable; the other events would fail too.
					unstored.push(...newEvents.slice(index));
					unavailable = true;
					break;
				}
				if (early) waitingRefused = true;
				else faults.push({ event, err });
				unstored.push(event);
			}
		}
		// An event is given up on only when a small write of the same kind works right after
		// its last attempt, and the event is then refused once more: the fault may have ended
		// in between. If the small write is refused too, the fault is not the event's, and the
		// count starts again (#1009).
		const trials = new Map<boolean, boolean>();
		for (const { event, err } of faults) {
			const failures = (waiting.get(event.eventId) ?? 0) + 1;
			waiting.set(event.eventId, failures);
			if (failures < EVENT_MAX_ATTEMPTS) continue;
			const image = hasInlineImage(event);
			const writable = trials.get(image) ?? this.canStoreEvents(subscription, now, image);
			trials.set(image, writable);
			if (!writable) {
				waiting.set(event.eventId, 0);
				continue;
			}
			try {
				store(event);
				unstored = unstored.filter((e) => e !== event);
				continue;
			} catch (again) {
				if (!isEventFault(again)) {
					// The database became unavailable, which never costs an event.
					unavailable = true;
					break;
				}
			}
			this.deps.logger.error(
				`[platforms-mcp] giving up on event ${event.eventId} for handle ${subscription.handleId} after ${failures} attempts; it is lost: ${err}`,
			);
			seen.add(event.eventId);
			waiting.delete(event.eventId);
			unstored = unstored.filter((e) => e !== event);
		}
		if (poll) this.keepUnstored(subscription, unstored, listed);
		if (unstored.length === 0) waiting.clear();
		this.armRetry(subscription, faults.length > 0);
		const settledCursor = this.advanceTrail(
			subscription,
			newEvents,
			batchCursor,
			events.at(-1)?.eventId,
		);

		// 4. Advance the handle's cursor (AC5.5), never past an unstored event. Failing here
		// must not cost the stored events their wake below.
		let cursorFailed = false;
		try {
			if (!options.holdCursor) {
				this.storeCursor(subscription, settledCursor);
				if (unstored.length === 0) {
					this.clearTrail(subscription);
					// Ids are kept while an earlier event waits, or while the cursor does not cover
					// this poll page: a replay from the held cursor would otherwise deliver them
					// again. If all of the page is settled by then, that replay moves the cursor.
					const covered =
						batchCursor === undefined || settledCursor === normalizeCursor(batchCursor);
					if (covered) this.pruneSeen(seen, batchCursor === null ? listed : undefined);
				}
				// Without a stored cursor the server starts from now at each poll. If it no longer
				// lists what waits, holding the cursor would only lose the events between polls.
				const noneListed = unstored.length > 0 && subscription.delisted === unstored.length;
				if (poll && subscription.persistedCursor === null && noneListed) {
					this.storeCursor(subscription, batchCursor);
					this.clearTrail(subscription);
				}
			}
		} catch (err) {
			error ??= err;
			cursorFailed = true;
		}

		// 5. Wake the SPECIFIC task (AFTER commit per invariant #6). Events relayed to a
		// hub that forwards them wake nothing: the bound task would start a second turn
		// (#995). A hub without that forward acknowledges the relay and then drops the
		// message when this host serves the platform, so the task is woken as before: a
		// first message may be answered twice, but it is not lost. A replayed event wakes
		// the task only while its row still waits, as after a crash before the wake.
		let wakeBatchSize = localCount;
		try {
			const hub = this.deps.hubSiteId;
			if (hub && hub !== this.deps.siteId && !hubForwardsIntake(this.deps.db, hub)) {
				wakeBatchSize = storedCount;
			}
			if (wakeBatchSize === 0 && rewake) {
				wakeBatchSize = countPendingIntakeDurableWork(this.deps.db, subscription.threadId);
			}
		} catch (err) {
			// The rows are committed; waking for nothing is safer than not waking.
			wakeBatchSize = Math.max(wakeBatchSize, 1);
			this.deps.logger.warn(`[platforms-mcp] could not decide whether to wake: ${err}`);
		}
		if (wakeBatchSize > 0) {
			try {
				this.deps.eventBus.emit("connector:event", {
					trigger_key: `connector:event:${subscription.handleId}`,
					task_id: subscription.taskId,
					handle_id: subscription.handleId,
					batch_size: wakeBatchSize,
				});
			} catch (err) {
				this.deps.logger.error(
					`[platforms-mcp] wake failed for handle ${subscription.handleId}: ${err}`,
				);
			}
		}
		if (storedCount > 0) {
			mcpIntake.add(storedCount, { platform, delivery_mode: subscription.deliveryMode });
		}
		mcpLifecycle.add(1, {
			platform,
			operation: "delivery",
			outcome: error === undefined ? "success" : "error",
		});
		mcpDeliveryDuration.record(performance.now() - startedAt, { platform, operation: "delivery" });
		return { unstored, error, unavailable, counted: faults.length > 0, cursorFailed };
	}

	/**
	 * Records a pass in the trail and returns the newest position that passes no waiting
	 * event: it arrived before the first of them and sorts below all of them, because
	 * cursors need not follow arrival order. Push positions are the events' own cursors. A
	 * poll has one, `batchCursor`, which covers every event up to the end of its page.
	 * An event waits until it is stored or given up on, also when a poll page omits it.
	 *
	 * Between two waiting events only two positions are kept: the newest, and the newest
	 * that sorts below every waiting event. A dropped one can only hold the cursor back.
	 * A position kept from an earlier pass does not replace a higher one, if both are
	 * numeric. The order of opaque cursors is not known.
	 *
	 * Every waiting event is also in `buffer`, which bounds the trail.
	 */
	private advanceTrail(
		sub: ActiveSubscription,
		events: McpEvent[],
		batchCursor: string | null | undefined,
		pageEnd: string | undefined,
	): string | null {
		const poll = batchCursor !== undefined;
		const trail = sub.trail ?? [];
		const known = new Set(trail.map((entry) => entry.waitingId));
		for (const { eventId, cursor } of events) {
			if (known.has(eventId)) continue;
			trail.push({ waitingId: eventId, cursor: poll ? null : normalizeCursor(cursor) });
		}
		if (poll && pageEnd !== undefined) {
			trail.push({ waitingId: null, cursor: normalizeCursor(batchCursor), pageEnd });
		}

		let lowest: string | null = null;
		const settledNow = new Set<TrailEntry>();
		for (const entry of trail) {
			if (entry.waitingId === null) continue;
			if (sub.deduplicationSet.has(entry.waitingId)) {
				entry.waitingId = null;
				settledNow.add(entry);
			} else if (entry.cursor !== null) {
				if (lowest === null || compareCursors(entry.cursor, lowest) < 0) lowest = entry.cursor;
			}
		}
		/** True when `entry` was kept from an earlier pass and would move `from` back. */
		const movesBack = (entry: TrailEntry, from: TrailEntry | null): boolean =>
			!poll &&
			!settledNow.has(entry) &&
			isNumericCursor(entry.cursor) &&
			isNumericCursor(from?.cursor) &&
			compareCursors(entry.cursor, from.cursor) < 0;

		const kept: TrailEntry[] = [];
		let settled: string | null = null;
		let newest: TrailEntry | null = null;
		let below: TrailEntry | null = null;
		let passedWaiting = false;
		const closeGap = (): void => {
			if (below) kept.push(below);
			if (newest && newest !== below) kept.push(newest);
			if (!passedWaiting) settled = below?.cursor ?? null;
			newest = null;
			below = null;
		};
		for (const entry of trail) {
			if (entry.waitingId !== null) {
				closeGap();
				passedWaiting = true;
				kept.push(entry);
			} else if (entry.cursor !== null) {
				newest = entry;
				if (lowest !== null && compareCursors(entry.cursor, lowest) >= 0) continue;
				if (!movesBack(entry, below)) below = entry;
			}
		}
		closeGap();
		sub.trail = kept;
		return settled;
	}

	/**
	 * A kept poll position covers an event that a later poll brings only if the server lists
	 * new events after all it has already sent. It is dropped, and the cursor stays, when the
	 * page no longer lists the last event of the position's own page, or lists an event before
	 * it that is not settled and did not already wait when the position was kept (#1011).
	 */
	private checkPollOrder(sub: ActiveSubscription, events: McpEvent[]): void {
		const ids = events.map(({ eventId }) => eventId);
		const earlier = new Set<string>();
		sub.trail = sub.trail?.filter(({ waitingId, pageEnd }) => {
			if (waitingId !== null) {
				earlier.add(waitingId);
				return true;
			}
			const end = pageEnd === undefined ? -1 : ids.lastIndexOf(pageEnd);
			if (end === -1) return false;
			return ids.slice(0, end).every((id) => earlier.has(id) || sub.deduplicationSet.has(id));
		});
	}

	private keepUnstored(sub: ActiveSubscription, unstored: McpEvent[], listed: Set<string>): void {
		sub.buffer = unstored;
		sub.delisted = unstored.filter((e) => !listed.has(e.eventId)).length;
	}

	private clearTrail(sub: ActiveSubscription): void {
		sub.trail = [];
	}

	/**
	 * Forgets all but the newest ids. A poll page without a cursor stores no position, so the
	 * same page can come again: its ids are passed as `page` and kept, however many (#1026).
	 */
	private pruneSeen(seen: Set<string>, page?: Set<string>): void {
		if (seen.size <= EVENT_BUFFER_LIMIT) return;
		for (const id of Array.from(seen).slice(0, -EVENT_BUFFER_LIMIT)) {
			if (!page?.has(id)) seen.delete(id);
		}
	}

	/** Starts the shared delay of the refused events, or ends it when none is left. */
	private armRetry(sub: ActiveSubscription, attempted: boolean): void {
		if (!sub.eventFailures?.size) {
			if (sub.retryTimer) clearTimeout(sub.retryTimer);
			sub.retryTimer = null;
			sub.retries = 0;
			return;
		}
		if (sub.retryTimer || !attempted) return;
		// A listener may have stopped the subscription during the pass.
		if (this.activeSubscriptions.get(sub.handleId) !== sub) return;
		const retries = sub.retries ?? 0;
		sub.retries = retries + 1;
		const delay = retryDelay(retries);
		sub.retryAt = performance.now() + delay;
		sub.retryTimer = setTimeout(() => {
			sub.retryTimer = null;
			// Poll mode asks for them again at `retryAt` at the latest, and a push flush that
			// waits for an unavailable database takes them along. If a flush is due anyway, the
			// cursor waits for it as in a burst: later events may have lower cursors.
			if (sub.deliveryMode === "push" && !sub.failedFlushes) {
				this.flushBuffer(sub, sub.flushTimer !== null);
			}
		}, delay);
	}

	/**
	 * True when a small event can be written for this subscription. Uses the same path as
	 * a real one and is always rolled back, which also drops its change-log events.
	 */
	private canStoreEvents(sub: ActiveSubscription, now: string, image: boolean): boolean {
		const event: McpEvent = {
			eventId: `trial:${randomUUID()}`,
			name: sub.eventName,
			timestamp: now,
			data: image ? { image: { type: "image", source: { type: "base64", data: "AA==" } } } : {},
		};
		try {
			withTx(
				this.deps.db,
				() => {
					this.storeEvent(sub, event, now, null);
					throw ROLL_BACK;
				},
				{ immediate: true },
			);
		} catch (err) {
			if (err === ROLL_BACK) return true;
			this.deps.logger.warn(
				`[platforms-mcp] keeping refused events for handle ${sub.handleId}; a trial write failed too: ${err}`,
			);
		}
		return false;
	}

	/** Writes a delivered position. A null cursor (no replay) is never persisted. */
	private storeCursor(sub: ActiveSubscription, cursor: string | null | undefined): void {
		const next = normalizeCursor(cursor);
		if (next === null || next === sub.persistedCursor) return;
		updateConnectorHandleCursor(this.deps.db, this.deps.siteId, sub.handleId, next);
		sub.persistedCursor = next;
	}

	/**
	 * Writes one event inside the caller's transaction. A separate hub gets a relay
	 * row and the developer message its relay-processor claims. Without one, or when
	 * the hub refuses, a passive `connector_intake` row is written here, which
	 * buildEventWakeupContent folds into the woken task's tool_result.
	 */
	private storeEvent(
		subscription: ActiveSubscription,
		event: McpEvent,
		now: string,
		traceContext: string | null,
	): StoredEvent {
		let local = event;
		const { hubSiteId, siteId, db } = this.deps;
		if (hubSiteId && hubSiteId !== siteId) {
			const refused: McpEvent[] = [];
			const id = this.storeRelayedEvent(subscription, event, now, traceContext, refused);
			if (!refused[0]) return { id, target: hubSiteId, local: false };
			local = refused[0];
		}
		const id = randomUUID();
		const idempotencyKey = `connector_intake:${subscription.handleId}:${event.eventId}`;
		// #506: never store inline base64 in durable_work; image bytes go to
		// `files` and the payload carries file_ref image blocks.
		const eventData = persistEventImageAttachments(
			db,
			siteId,
			local.data,
			idempotencyKey,
			findThreadOwnerId(db, subscription.threadId),
		);
		const inserted = insertDurableWork(db, {
			id,
			target_site_id: siteId,
			kind: "connector_intake",
			payload: JSON.stringify([eventData]),
			idempotency_key: idempotencyKey,
			expires_at: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
			ref_id: subscription.threadId,
			source_site: siteId,
			received_at: now,
		});
		return { id: inserted ? id : null, target: siteId, local: true };
	}

	/**
	 * Write one event's relay row to the hub and its message, inside the caller's
	 * transaction. Returns the id of a new relay row, or null for a replayed event and
	 * for one the hub refused, which goes to `localEvents`.
	 */
	private storeRelayedEvent(
		subscription: ActiveSubscription,
		event: McpEvent,
		now: string,
		traceContext: string | null,
		localEvents: McpEvent[],
	): string | null {
		const hubSiteId = this.deps.hubSiteId;
		if (!hubSiteId) return null;
		const { idempotencyKey, handleId } = spokeIntakeKey(subscription, event.eventId);
		// Derived from the event: the relay row is deleted once the hub has it, so a later
		// replay can relay again. The hub drops that by key, and no second message is added.
		const messageId = deterministicId(`message:${subscription.threadId}:${idempotencyKey}`, 0);
		// #506: inline-base64 images go to `files` (synced, so the hub can
		// hydrate the file_ref) before the developer message is written.
		const eventData = persistEventImageAttachments(
			this.deps.db,
			this.deps.siteId,
			event.data,
			idempotencyKey,
			findThreadOwnerId(this.deps.db, subscription.threadId),
		);
		const payload = JSON.stringify({
			platform: subscription.serverName,
			platform_event_id: event.eventId,
			// Present only with the handle-scoped key, so the hub derives the
			// same key the spoke fenced on (see spokeIntakeKey).
			...(handleId ? { handle_id: handleId } : {}),
			thread_id: subscription.threadId,
			message_id: messageId,
			content: JSON.stringify([eventData]),
			attachments: [],
		});
		// Agent wiring supplies the capability-gated durable router. Standalone
		// registries/tests that predate 4D-C route straight to durable_work.
		let relayId: string = randomUUID();
		let inserted: boolean;
		if (this.deps.routeRelayRequest) {
			const routed = this.deps.routeRelayRequest({
				targetSiteId: hubSiteId,
				sourceSiteId: this.deps.siteId,
				kind: "intake",
				payload,
				timeoutMs: 5 * 60_000,
				idempotencyKey,
				traceContext: traceContext ?? undefined,
			});
			if (routed.path === "error") {
				this.deps.logger.warn(
					`[platforms-mcp] intake relay to hub refused, delivering here: ${routed.reason ?? "unroutable"}`,
				);
				localEvents.push({ ...event, data: eventData });
				return null;
			}
			relayId = routed.id ?? relayId;
			inserted = routed.inserted ?? false;
		} else {
			inserted = insertDurableWork(this.deps.db, {
				id: relayId,
				target_site_id: hubSiteId,
				kind: "intake",
				payload,
				idempotency_key: idempotencyKey,
				expires_at: new Date(Date.now() + 5 * 60_000).toISOString(),
				ref_id: null,
				source_site: this.deps.siteId,
				received_at: now,
			});
		}
		if (!inserted) return null;
		if (findMessageById(this.deps.db, messageId)) return relayId;
		insertMessageRow(
			this.deps.db,
			{
				id: messageId,
				thread_id: subscription.threadId,
				role: "developer",
				content: JSON.stringify([eventData]),
				model_id: null,
				tool_name: null,
				created_at: now,
				modified_at: now,
				host_origin: this.deps.siteId,
				deleted: 0,
				exit_code: null,
				// #1110: the hub decides this thread's satellite access from the
				// sender of the events it is handling.
				metadata: JSON.stringify({
					connector_senders: [
						{ platform: subscription.serverName, id: connectorEventSenderId(eventData) },
					],
				}),
			},
			this.deps.siteId,
		);
		return relayId;
	}

	/**
	 * Persists a cursor-only advance (stream confirmation, heartbeat, empty
	 * poll) when it moved forward. Skipped while events wait in the buffer: a restart
	 * from a position past them would skip them. A poll without a stored cursor has no
	 * position to restart from, so its first one is stored all the same. Writes
	 * nothing on an unchanged cursor, because `connector_handles` is synced
	 * and LWW and a write per heartbeat would flood the change-log.
	 */
	private persistCursorIfChanged(sub: ActiveSubscription, cursor: string | null | undefined): void {
		const next = normalizeCursor(cursor);
		if (next === null || next === sub.persistedCursor) return;
		const firstPoll = sub.deliveryMode === "poll" && sub.persistedCursor === null;
		if (!firstPoll && (sub.buffer.length > 0 || sub.flushTimer)) return;
		if (sub.persistedCursor !== null && compareCursors(next, sub.persistedCursor) <= 0) return;
		if (this.activeSubscriptions.get(sub.handleId) !== sub) return;
		updateConnectorHandleCursor(this.deps.db, this.deps.siteId, sub.handleId, next);
		sub.persistedCursor = next;
		// Positions kept from before would move the cursor back.
		this.clearTrail(sub);
	}

	/** Resolves a stream message to its subscription by `_meta` id and feeds the watchdog. */
	private routeStreamMessage(
		serverName: string,
		params: { _meta?: Record<string, unknown> },
	): ActiveSubscription | undefined {
		const streamId = readSubscriptionId(params);
		if (streamId === undefined) return undefined;
		const sub = this.streamRoutes.get(streamRouteKey(serverName, streamId));
		if (sub) this.armWatchdog(sub);
		return sub;
	}

	private onStreamActive(
		serverName: string,
		params: {
			cursor?: string | null;
			truncated?: boolean;
			heartbeatMs: number;
			_meta?: Record<string, unknown>;
		},
	): void {
		const streamId = readSubscriptionId(params);
		if (streamId === undefined) return;
		const key = streamRouteKey(serverName, streamId);
		let sub = this.streamRoutes.get(key);
		if (!sub) {
			const pending = this.pendingActivations.get(serverName);
			if (!pending?.sub.stream) return;
			this.pendingActivations.delete(serverName);
			sub = pending.sub;
			if (!sub.stream) return;
			sub.stream.streamId = streamId;
			this.streamRoutes.set(key, sub);
			sub.reconnectAttempts = 0;
			mcpLifecycle.add(1, {
				platform: platformMetricName(serverName),
				operation: "subscribe",
				outcome: "success",
			});
			pending.onActive();
		}
		if (sub.stream) sub.stream.heartbeatMs = params.heartbeatMs;
		this.armWatchdog(sub);
		if (params.truncated) {
			this.deps.logger.warn(
				`Stream for handle ${sub.handleId} resumed past its cursor; events may have been skipped`,
			);
		}
		this.persistCursorIfChanged(sub, params.cursor);
	}

	private onStreamEvent(
		serverName: string,
		params: McpEvent & { _meta?: Record<string, unknown> },
	): void {
		const sub = this.routeStreamMessage(serverName, params);
		if (!sub) return;
		// Defensive: a stream only carries its own subscription's events, but an
		// event that does not match the subscription must never wake its thread.
		if (params.name !== sub.eventName || !eventMatchesParams(sub.params, params.data)) return;
		// A reconnect replays events that are stored or still waiting.
		if (sub.deduplicationSet.has(params.eventId)) return;
		if (sub.buffer.some((e) => e.eventId === params.eventId)) return;
		// AC6.4: filter by the stored cursor once, on arrival.
		if (
			params.cursor != null &&
			sub.persistedCursor &&
			compareCursors(params.cursor, sub.persistedCursor) <= 0
		) {
			return;
		}
		sub.buffer.push({
			eventId: params.eventId,
			name: params.name,
			timestamp: params.timestamp,
			data: params.data,
			cursor: params.cursor,
		});
		if (params.cursor != null) sub.newestCursor = params.cursor;
		if (!sub.flushTimer) {
			sub.flushTimer = setTimeout(() => this.flushBuffer(sub), FLUSH_DELAY_MS);
		}
		if (sub.buffer.length < EVENT_BUFFER_LIMIT) return;
		// A burst is stored at once, but the cursor waits for the flush timer: an event of the
		// same burst may still arrive with an equal or lower cursor (#1009). While the database
		// is unavailable the flush delay stands.
		if (!sub.failedFlushes) this.flushBuffer(sub, true);
		if (this.activeSubscriptions.get(sub.handleId) !== sub) return;
		if (sub.buffer.length < EVENT_BUFFER_LIMIT) return;
		this.deps.logger.error(
			`Handle ${sub.handleId} has ${sub.buffer.length} unstored events; closing its stream until some are stored`,
		);
		sub.overflowed = true;
		this.closeStream(sub);
	}

	private onStreamTerminated(
		serverName: string,
		params: { error: { code: number; message: string }; _meta?: Record<string, unknown> },
	): void {
		const sub = this.routeStreamMessage(serverName, params);
		if (!sub) return;
		this.closeStream(sub);
		const { code, message } = params.error;
		if (
			(code === EventsErrorCode.NotFound || code === EventsErrorCode.Unsupported) &&
			!sub.rediscovered
		) {
			// The event type was removed or changed in place: refresh the
			// descriptor and resubscribe once against it.
			sub.rediscovered = true;
			this.deps.logger.warn(
				`Stream for handle ${sub.handleId} terminated (${code} ${message}); rediscovering`,
			);
			void this.rediscoverAndReopen(sub);
			return;
		}
		// Forbidden and everything else: stop delivering but keep the handle, as
		// reconnectAll does for a rejection — access may be restored later.
		this.deps.logger.warn(
			`Stream for handle ${sub.handleId} terminated (${code} ${message}); subscription stopped`,
		);
		this.stopSubscription(sub.handleId);
	}

	private async rediscoverAndReopen(sub: ActiveSubscription): Promise<void> {
		try {
			const client = this.getClient(sub.serverName);
			if (!client) throw new Error("server disconnected");
			const list = await client.request(
				{ method: "events/list", params: {} },
				eventsListResultSchema,
			);
			const descriptor = list.events.find((e) => e.name === sub.eventName);
			if (!descriptor || !(descriptor.delivery ?? []).includes("push")) {
				throw new Error(`event ${sub.eventName} no longer offers push delivery`);
			}
			if (this.activeSubscriptions.get(sub.handleId) !== sub) return;
			await this.openStream(sub);
		} catch (err) {
			this.deps.logger.warn(
				`Could not resubscribe handle ${sub.handleId} after termination: ${err instanceof Error ? err.message : String(err)}`,
			);
			this.stopSubscription(sub.handleId);
		}
	}

	/** Treats a stream silent for three granted heartbeats as dead and reopens it. */
	private armWatchdog(sub: ActiveSubscription): void {
		const stream = sub.stream;
		if (!stream?.heartbeatMs) return;
		if (stream.watchdog) clearTimeout(stream.watchdog);
		stream.watchdog = setTimeout(() => {
			if (sub.stream !== stream) return;
			this.deps.logger.warn(`Stream for handle ${sub.handleId} went silent; reconnecting`);
			this.closeStream(sub);
			this.scheduleReconnect(sub);
		}, STREAM_WATCHDOG_HEARTBEATS * stream.heartbeatMs);
		stream.watchdog.unref?.();
	}

	/** Cancels a subscription's stream request (if any) and drops its route. */
	private closeStream(sub: ActiveSubscription): void {
		const stream = sub.stream;
		if (!stream) return;
		sub.stream = null;
		if (stream.watchdog) clearTimeout(stream.watchdog);
		if (stream.streamId !== undefined) {
			this.streamRoutes.delete(streamRouteKey(sub.serverName, stream.streamId));
		}
		stream.controller.abort();
	}

	/** Reopens a dropped stream after a jittered, doubling delay. */
	private scheduleReconnect(sub: ActiveSubscription): void {
		if (this.activeSubscriptions.get(sub.handleId) !== sub || sub.reconnectTimer) return;
		const delay =
			Math.min(STREAM_RECONNECT_BASE_MS * 2 ** sub.reconnectAttempts, STREAM_RECONNECT_CAP_MS) +
			Math.floor(Math.random() * STREAM_RECONNECT_BASE_MS);
		sub.reconnectAttempts++;
		sub.reconnectTimer = setTimeout(() => {
			sub.reconnectTimer = null;
			if (this.activeSubscriptions.get(sub.handleId) !== sub) return;
			this.openStream(sub).catch((err) => {
				this.deps.logger.warn(
					`Stream for handle ${sub.handleId} rejected on reconnect: ${err instanceof Error ? err.message : String(err)}`,
				);
				this.stopSubscription(sub.handleId);
			});
		}, delay);
		sub.reconnectTimer.unref?.();
	}

	/** Called when a confirmed stream ends without our cancellation (server close or failure). */
	private onStreamEnded(sub: ActiveSubscription, stream: StreamState, err?: unknown): void {
		if (sub.stream !== stream) return;
		this.closeStream(sub);
		this.deps.logger.warn(
			`Stream for handle ${sub.handleId} ended${err ? `: ${err instanceof Error ? err.message : String(err)}` : ""}; reconnecting`,
		);
		this.scheduleReconnect(sub);
	}

	/**
	 * Opens a push subscription's `events/stream` request. Activations are
	 * serialized per server (see `pendingActivations`). Resolves once the
	 * server confirms with `notifications/events/active`; rejects only on a
	 * permanent rejection (`isSubscriptionRejected`), so the caller can roll the
	 * handle back. Transient failures are logged and retried with backoff.
	 */
	private openStream(sub: ActiveSubscription): Promise<void> {
		const previous = this.activationQueues.get(sub.serverName) ?? Promise.resolve();
		const run = previous.then(() => this.openStreamNow(sub));
		this.activationQueues.set(
			sub.serverName,
			run.catch(() => {}),
		);
		return run;
	}

	private openStreamNow(sub: ActiveSubscription): Promise<void> {
		const client = this.getClient(sub.serverName);
		if (!client) {
			this.deps.logger.warn(`Client not found for server ${sub.serverName}`);
			return Promise.resolve();
		}
		if (this.activeSubscriptions.get(sub.handleId) !== sub) return Promise.resolve();
		this.closeStream(sub);
		const stream: StreamState = { controller: new AbortController(), watchdog: null };
		sub.stream = stream;
		const platform = platformMetricName(sub.serverName);

		return new Promise<void>((resolve, reject) => {
			let settled = false;
			const settle = (): boolean => {
				if (settled) return false;
				settled = true;
				clearTimeout(activationTimer);
				if (this.pendingActivations.get(sub.serverName)?.sub === sub) {
					this.pendingActivations.delete(sub.serverName);
				}
				return true;
			};
			const activationTimer = setTimeout(() => {
				if (!settle()) return;
				this.deps.logger.error(
					`Stream for handle ${sub.handleId} was not confirmed within ${STREAM_ACTIVATION_TIMEOUT_MS}ms`,
				);
				if (sub.stream === stream) this.closeStream(sub);
				this.scheduleReconnect(sub);
				resolve();
			}, STREAM_ACTIVATION_TIMEOUT_MS);
			activationTimer.unref?.();
			this.pendingActivations.set(sub.serverName, {
				sub,
				onActive: () => {
					if (settle()) resolve();
				},
			});

			// Fire-and-forget: the request stays open for the subscription's
			// lifetime, so it is never awaited inline and runs under a
			// non-expiring timeout (the heartbeat watchdog is the liveness signal).
			client
				.request(
					{
						method: "events/stream",
						params: {
							name: sub.eventName,
							arguments: sub.params,
							cursor: sub.persistedCursor,
						},
					},
					// MCP SDK requires a real Zod v4 schema (with `_zod`) here;
					// `{}` lands on the v3 fallback path and crashes safeParse.
					// See e028985 for the relay-processor sibling fix.
					z.object({}).passthrough(),
					{ signal: stream.controller.signal, timeout: STREAM_REQUEST_TIMEOUT_MS },
				)
				.then(
					() => {
						// The server closed the stream (StreamEventsResult).
						if (settle()) {
							if (sub.stream === stream) this.closeStream(sub);
							this.scheduleReconnect(sub);
							resolve();
							return;
						}
						this.onStreamEnded(sub, stream);
					},
					(err: unknown) => {
						if (stream.controller.signal.aborted) {
							// Our own cancellation (stop, shutdown, watchdog, termination).
							if (settle()) resolve();
							return;
						}
						if (!settle()) {
							this.onStreamEnded(sub, stream, err);
							return;
						}
						if (sub.stream === stream) sub.stream = null;
						// A permanent rejection (unknown event, bad arguments, access
						// denied, mode not offered) propagates so the caller can roll
						// the handle back. Transient failures must not tear down a
						// legitimate handle: log and retry with backoff.
						if (isSubscriptionRejected(err)) {
							mcpLifecycle.add(1, { platform, operation: "subscribe", outcome: "rejected" });
							reject(err);
							return;
						}
						mcpLifecycle.add(1, { platform, operation: "subscribe", outcome: "error" });
						this.deps.logger.error(
							`Failed to subscribe to stream for handle ${sub.handleId}: ${err}`,
						);
						this.scheduleReconnect(sub);
						resolve();
					},
				);
		});
	}

	/**
	 * Stores a push subscription's buffered events. Unstored ones stay in the
	 * buffer, in order: refused ones until `retryTimer` has run, all of them for a
	 * doubling, capped delay when the database is unavailable. Runs in a bare timer,
	 * where a throw would end the daemon, so nothing escapes (#1007). `burst` leaves
	 * the cursor and the running flush timer as they are, for that timer's own flush.
	 */
	private flushBuffer(sub: ActiveSubscription, burst = false): void {
		if (!burst) {
			if (sub.flushTimer) clearTimeout(sub.flushTimer);
			sub.flushTimer = null;
		}
		if (this.activeSubscriptions.get(sub.handleId) !== sub) return;
		let unavailable = false;
		try {
			if (!getConnectorHandle(this.deps.db, sub.handleId)) {
				this.stopSubscription(sub.handleId);
				return;
			}
			const result = this.deliverEvents(sub, sub.buffer, undefined, {
				accepted: true,
				holdCursor: burst,
			});
			if (this.activeSubscriptions.get(sub.handleId) !== sub) return;
			const { unstored, error } = result;
			sub.buffer = unstored;
			unavailable = result.unavailable === true;
			if (error !== undefined && (unavailable || result.counted || unstored.length === 0)) {
				this.logFlushFailure(sub, error);
			}
			// The last event stored may be an older one that was retried.
			if (unstored.length === 0 && !burst) {
				this.storeCursor(sub, sub.newestCursor);
				sub.newestCursor = null;
			}
		} catch (error) {
			unavailable = true;
			this.logFlushFailure(sub, error);
		}
		// Reopen as soon as there is room. Waiting for an empty buffer would let one event
		// that is never stored keep the stream closed, with no traffic to count against it.
		if (sub.overflowed && sub.buffer.length < EVENT_BUFFER_LIMIT) {
			sub.overflowed = false;
			this.scheduleReconnect(sub);
		}
		if (unavailable && sub.buffer.length > 0) {
			const failed = sub.failedFlushes ?? 0;
			sub.failedFlushes = failed + 1;
			if (sub.flushTimer) clearTimeout(sub.flushTimer);
			sub.flushTimer = setTimeout(() => this.flushBuffer(sub), retryDelay(failed));
			return;
		}
		sub.failedFlushes = 0;
	}

	private logFlushFailure(sub: ActiveSubscription, error: unknown): void {
		this.deps.logger.error(
			`[platforms-mcp] event flush failed for handle ${sub.handleId}, ${sub.buffer.length} events waiting: ${error}`,
		);
	}

	/**
	 * Stops a subscription and cleans up timers.
	 */
	/** @internal Used by tests and lifecycle operations. */
	stopSubscription(handleId: string): void {
		const subscription = this.activeSubscriptions.get(handleId);
		if (!subscription) return;

		if (subscription.flushTimer) {
			clearTimeout(subscription.flushTimer);
			subscription.flushTimer = null;
		}
		if (subscription.retryTimer) {
			clearTimeout(subscription.retryTimer);
			subscription.retryTimer = null;
		}
		const dropped = subscription.buffer;
		subscription.buffer = [];
		this.logDropped(subscription, dropped);
		if (subscription.reconnectTimer) {
			clearTimeout(subscription.reconnectTimer);
			subscription.reconnectTimer = null;
		}

		const pollTimer = this.pollTimers.get(handleId);
		if (pollTimer) {
			clearTimeout(pollTimer);
			this.pollTimers.delete(handleId);
		}

		this.activeSubscriptions.delete(handleId);
		// Cancels the events/stream request (notifications/cancelled), which
		// ends the subscription server-side.
		this.closeStream(subscription);
	}

	/**
	 * The stored cursor is still behind the waiting events, so the next leader is sent those
	 * the server can still replay. One that may never come again is logged (#1026): without a
	 * stored cursor, a push event without its own, or a poll event missing from the last page.
	 * A push server does not say how far back it can replay, so its other events are not logged.
	 */
	private logDropped(sub: ActiveSubscription, dropped: McpEvent[]): void {
		const poll = sub.deliveryMode === "poll";
		for (const { eventId, cursor } of dropped) {
			// A listener may stop the subscription during a pass that has just stored the event.
			if (sub.deduplicationSet.has(eventId)) continue;
			let reason: string;
			if (sub.persistedCursor === null) reason = "no cursor is stored";
			else if (!poll && cursor == null) reason = "it has no cursor to replay it from";
			else if (poll && !sub.lastPage?.has(eventId)) reason = "the last page did not list it";
			else continue;
			this.deps.logger.error(
				`[platforms-mcp] dropping waiting event ${eventId} for handle ${sub.handleId} because its subscription stops; ${reason}, so it may be lost`,
			);
		}
	}

	/** True when the server advertised the Events extension in its `server/discover` result. */
	private supportsEvents(client: Client): boolean {
		return serverAdvertisesEvents(client);
	}

	/**
	 * Activates a subscription for an existing connector handle.
	 * Used both for new handles and for reconnection after failover (AC6.3).
	 */
	async activateSubscription(handle: ConnectorHandleRecord): Promise<void> {
		if (!handle.task_id) {
			this.deps.logger.warn(`Cannot activate handle ${handle.id}: task_id is null`);
			return;
		}

		const task = this.deps.db
			.query("SELECT thread_id FROM tasks WHERE id = ? AND deleted = 0")
			.get(handle.task_id) as { thread_id: string } | null;

		if (!task) {
			this.deps.logger.warn(
				`Cannot activate handle ${handle.id}: task ${handle.task_id} not found`,
			);
			return;
		}

		if (
			this.externalServers.has(handle.server_name) &&
			!this.externalLeaders.has(handle.server_name)
		) {
			// Another host (or none yet) holds this server's subscription
			// leadership; it activates the handle when the row syncs there.
			this.deps.logger.debug?.(
				`Not activating handle ${handle.id} here: this host does not lead '${handle.server_name}' events`,
			);
			return;
		}

		const client = this.getClient(handle.server_name);
		if (client && !this.supportsEvents(client)) {
			this.deps.logger.warn(
				`Cannot activate handle ${handle.id}: server ${handle.server_name} does not advertise ${EVENTS_EXTENSION_ID}`,
			);
			return;
		}

		const deliveryMode: DeliveryMode = handle.delivery_mode === "poll" ? "poll" : "push";
		const subscription: ActiveSubscription = {
			handleId: handle.id,
			serverName: handle.server_name,
			eventName: handle.event_name,
			params: parseEventArgs(handle.event_args, this.deps.logger, handle.id),
			deliveryMode,
			taskId: handle.task_id,
			threadId: task.thread_id,
			buffer: [],
			flushTimer: null,
			deduplicationSet: new Set(),
			persistedCursor: handle.cursor,
			stream: null,
			reconnectTimer: null,
			reconnectAttempts: 0,
			rediscovered: false,
		};

		this.stopSubscription(handle.id);
		this.activeSubscriptions.set(handle.id, subscription);

		if (deliveryMode === "push") {
			try {
				await this.openStream(subscription);
			} catch (err) {
				// A permanent subscription rejection means this handle will never
				// deliver. Undo the in-memory registration and rethrow so the
				// caller (attach, or the handle_synced listener) can roll the
				// persisted handle/task back. Transient failures never reach here
				// — openStream retries those.
				this.stopSubscription(handle.id);
				throw err;
			}
		} else {
			this.startPollTimer(subscription, this.pollIntervalSeconds * 1000);
		}
	}

	/**
	 * Reconstitutes all active subscriptions from the database.
	 * Called on leader election / failover (AC6.3).
	 * Resumes from stored cursors (AC6.4).
	 */
	async reconnectAll(): Promise<void> {
		const handles = getAllActiveConnectorHandles(this.deps.db);
		this.deps.logger.info(`Reconnecting ${handles.length} connector handles`);
		for (const handle of handles) {
			if (!handle.task_id) continue; // orphan handle, skip
			// External event servers reconnect under their own leadership.
			if (this.externalServers.has(handle.server_name)) continue;
			try {
				await this.activateSubscription(handle);
			} catch (err) {
				// A permanent rejection here (e.g. the bot's View Channel
				// permission was revoked while we were down) must not abort the
				// whole reconnect, and — unlike attach — must not roll the handle
				// back: reconnect is not the subscription-creation moment, and the
				// permission may be restored before the next failover. Log and
				// carry on; the operator can detach if it's genuinely dead.
				this.deps.logger.warn(
					`Skipping handle ${handle.id} during reconnect: ${err instanceof Error ? err.message : String(err)}`,
				);
			}
		}
	}

	/**
	 * Schedules the next `events/poll` for a subscription (poll mode). A
	 * `hasMore` result drains immediately; otherwise the next poll waits
	 * `nextPollMs`, floored at `CLIENT_POLL_FLOOR_MS`. While a refused event waits,
	 * the next poll comes no later than its retry (#1009). Failures back off
	 * exponentially up to `POLL_BACKOFF_CAP_MS`.
	 */
	private startPollTimer(subscription: ActiveSubscription, delayMs: number): void {
		const timer = setTimeout(async () => {
			try {
				const handle = getConnectorHandle(this.deps.db, subscription.handleId);
				if (!handle || handle.deleted) {
					// The handle was deleted. A newer subscription is not this timer's to stop.
					if (this.activeSubscriptions.get(subscription.handleId) === subscription) {
						this.stopSubscription(subscription.handleId);
					}
					return;
				}

				const client = this.getClient(subscription.serverName);
				if (!client) return; // server disconnected

				// Too many waiting events are no longer listed: settle some before reading more.
				const full = (subscription.delisted ?? 0) >= EVENT_BUFFER_LIMIT;
				const result: z.infer<typeof eventsPollResultSchema> = full
					? { events: [], cursor: null, hasMore: false, truncated: false }
					: await client.request(
							{
								method: "events/poll",
								params: {
									name: subscription.eventName,
									arguments: subscription.params,
									cursor: handle.cursor ?? null,
								},
							},
							eventsPollResultSchema,
						);
				if (this.activeSubscriptions.get(subscription.handleId) !== subscription) return;
				if (!full) subscription.lastPage = new Set(result.events.map((e) => e.eventId));

				let waiting = false;
				if (result.truncated) {
					this.deps.logger.warn(
						`Poll for handle ${subscription.handleId} resumed past its cursor; events may have been skipped`,
					);
				}
				const empty = result.events.length === 0;
				if (!empty || subscription.buffer.length > 0) {
					// An empty page covers no earlier one, so the ids are kept and it moves no cursor.
					const { unstored, error, unavailable, counted, cursorFailed } = this.deliverEvents(
						subscription,
						result.events,
						result.cursor ?? null,
						{ holdCursor: empty },
					);
					// An event stored late or given up on leaves nothing to back off for.
					if (unavailable || cursorFailed) throw error;
					waiting = unstored.length > 0;
					if (counted && waiting) {
						this.deps.logger.error(
							`Poll for handle ${subscription.handleId} left ${unstored.length} events waiting: ${error}`,
						);
					}
				}
				// AC5.3: an empty response wakes no task; its cursor still advances the persisted
				// position, once nothing waits.
				if (empty && !waiting) this.clearTrail(subscription);
				if (empty) this.persistCursorIfChanged(subscription, result.cursor);

				const interval = Math.max(result.nextPollMs ?? SERVER_NEXT_POLL_MS, CLIENT_POLL_FLOOR_MS);
				let nextDelay = result.hasMore ? 0 : interval;
				if (waiting) {
					// The cursor is held, so the next page is this one again: `hasMore` must not
					// fetch it at once, and a long server interval must not delay the retry.
					const untilRetry = Math.ceil((subscription.retryAt ?? 0) - performance.now());
					nextDelay = Math.min(interval, Math.max(untilRetry, CLIENT_POLL_FLOOR_MS));
				}
				this.startPollTimer(subscription, nextDelay);
			} catch (err) {
				this.deps.logger.error(`Poll failed for handle ${subscription.handleId}: ${err}`);
				if (this.activeSubscriptions.get(subscription.handleId) !== subscription) return;
				// Exponential backoff, capped.
				this.startPollTimer(
					subscription,
					Math.min(Math.max(delayMs, CLIENT_POLL_FLOOR_MS) * 2, POLL_BACKOFF_CAP_MS),
				);
			}
		}, delayMs);

		// Store timer reference for cleanup
		this.pollTimers.set(subscription.handleId, timer);
	}

	/**
	 * Returns platform tools for a specific server (used for per-thread scoping).
	 * Returns empty map if server not found.
	 */
	/** @internal Used by tests to verify timer cleanup. */
	hasPollTimer(handleId: string): boolean {
		return this.pollTimers.has(handleId);
	}

	getToolsForServer(serverName: string): Map<string, PlatformRegisteredTool> {
		return this.platformTools.get(serverName) ?? new Map();
	}

	/**
	 * Returns ALL platform tools across local + remote servers.
	 * Local tools win on name collision (see remote-tool-relay tests).
	 */
	getAllPlatformTools(): Map<string, PlatformRegisteredTool> {
		const all = new Map<string, PlatformRegisteredTool>();
		// Remote first so local entries can overwrite on collision.
		for (const [_serverName, tools] of this.remoteTools) {
			for (const [toolName, tool] of tools) {
				all.set(toolName, tool);
			}
		}
		for (const [_serverName, tools] of this.platformTools) {
			for (const [toolName, tool] of tools) {
				all.set(toolName, tool);
			}
		}
		return all;
	}

	/**
	 * Returns platform tools annotated as read-only across local + remote servers.
	 * Tools without annotations or with readOnlyHint !== true are excluded.
	 * Local tools win on name collision.
	 */
	getReadOnlyPlatformTools(): Map<string, PlatformRegisteredTool> {
		const readOnly = new Map<string, PlatformRegisteredTool>();
		// Remote first so local entries can overwrite on collision.
		for (const [_serverName, tools] of this.remoteTools) {
			for (const [toolName, tool] of tools) {
				if (tool.annotations?.readOnlyHint === true) {
					readOnly.set(toolName, tool);
				}
			}
		}
		for (const [_serverName, tools] of this.platformTools) {
			for (const [toolName, tool] of tools) {
				if (tool.annotations?.readOnlyHint === true) {
					readOnly.set(toolName, tool);
				}
			}
		}
		return readOnly;
	}

	/**
	 * Resolves which platform tools a thread should receive.
	 * Traces: thread → task → connector_handle → server_name → tools
	 * Returns empty map for threads not bound to any connector handle.
	 * Implements AC3.4: scoping resolution through the handle chain.
	 */
	getToolsForThread(threadId: string): Map<string, PlatformRegisteredTool> {
		const serverName = this.resolveBoundServerName(threadId);
		if (!serverName) return new Map(); // AC3.3: no event task / handle → no platform tools

		// AC3.1: return only this server's tools — local OR remote. A spoke reaches
		// a connector only as a remote (the leader runs the live subscription), so
		// its tools live in remoteTools, not platformTools. getToolsForServer alone
		// reads only local, which would hand an event-bound thread whose loop runs
		// here an EMPTY scoped set — silently dropping every write tool
		// (discord_send_message, etc.) and forcing a fall-through to the read-only
		// set. Remote platform tools relay their tools/call through makeRemoteTool,
		// so they are fully invocable from any host (R-UD12: any host serves any
		// tool via relay). Local entries win on name collision, mirroring
		// getReadOnlyPlatformTools / getAllPlatformTools.
		const merged = new Map<string, PlatformRegisteredTool>();
		const remote = this.remoteTools.get(serverName);
		if (remote) {
			for (const [toolName, tool] of remote) merged.set(toolName, tool);
		}
		const local = this.platformTools.get(serverName);
		if (local) {
			for (const [toolName, tool] of local) merged.set(toolName, tool);
		}
		return merged;
	}

	/**
	 * Resolves the connector server bound to a thread via its event task.
	 * Traces: thread → event task → connector_handle → server_name.
	 * Returns undefined for threads not bound to any connector handle.
	 */
	private resolveBoundServerName(threadId: string): string | undefined {
		// Find the event task that owns this thread
		const task = this.deps.db
			.query(
				"SELECT id FROM tasks WHERE thread_id = ? AND type = 'event' AND deleted = 0 ORDER BY created_at DESC LIMIT 1",
			)
			.get(threadId) as { id: string } | null;

		if (!task) return undefined;

		// Find the connector handle for this task
		const handle = this.deps.db
			.query("SELECT server_name FROM connector_handles WHERE task_id = ? AND deleted = 0")
			.get(task.id) as { server_name: string } | null;

		return handle?.server_name;
	}

	/**
	 * Resolves the server-level instructions for a thread bound to a connector.
	 * Mirrors getToolsForThread's scoping: only event-task-bound threads receive
	 * their connector's instructions; all other threads receive undefined. The
	 * connector authors this prose itself (via its `server/discover` result), so bound
	 * core surfaces it without interpreting it.
	 */
	getInstructionsForThread(threadId: string): string | undefined {
		const serverName = this.resolveBoundServerName(threadId);
		if (!serverName) return undefined;
		return this.servers.get(serverName)?.instructions;
	}

	private listenForLoopActivity(): void {
		if (this.statusListener) return;
		const listener = (payload: StatusForwardPayload) => this.forwardLoopActivity(payload);
		this.statusListener = listener;
		this.deps.eventBus.on("status:forward", listener);
		const onTaskStatus = (payload: EventMap["task:status"]) => {
			if (payload.status === "running" || payload.status === "claimed") return;
			this.forwardTaskIdle(payload.task_id);
		};
		this.taskStatusListener = onTaskStatus;
		this.deps.eventBus.on("task:status", onTaskStatus);
	}

	/**
	 * Tells each connector bound to the thread that its loop is working or
	 * idle (`notifications/bound/activity`), so the connector can show a
	 * typing indicator in the subscription's channel. Only `message.received`
	 * subscriptions receive it: other events (interactions, reactions) carry
	 * their own acknowledgement and must not start channel typing. Only loops
	 * on this host emit `status:forward`; a scheduled run elsewhere ends through
	 * `forwardTaskIdle` when its task row syncs back. A relayed intake turn has no
	 * such row, so the connector's own cap ends its typing (#988). Routing is in-memory.
	 */
	private forwardLoopActivity(payload: StatusForwardPayload): void {
		const state = payload.status === "idle" ? "idle" : "working";
		for (const sub of this.activeSubscriptions.values()) {
			if (sub.threadId !== payload.thread_id) continue;
			this.sendActivity(sub, state);
		}
	}

	/**
	 * Sends `idle` to every `message.received` subscription bound to a task
	 * whose synced row says it stopped running. Covers an event turn that ran on
	 * another host: its `status:forward` never reaches this host, but the row
	 * (`task:status`) does. A run that is live on the thread here keeps its
	 * typing and sends its own idle when it ends (#985).
	 */
	private forwardTaskIdle(taskId: string): void {
		for (const sub of this.activeSubscriptions.values()) {
			if (sub.taskId !== taskId) continue;
			if (hasLiveThreadRun(this.deps.db, sub.threadId)) continue;
			this.sendActivity(sub, "idle");
		}
	}

	private sendActivity(sub: ActiveSubscription, state: "working" | "idle"): void {
		if (sub.eventName !== "message.received") return;
		const entry = this.servers.get(sub.serverName);
		if (!entry) return;
		entry.client
			.notification({
				method: ACTIVITY_NOTIFICATION,
				params: { params: sub.params, state },
			})
			.catch((err: unknown) => {
				this.deps.logger.debug(
					`Activity notification to '${sub.serverName}' failed for handle ${sub.handleId}: ${String(err)}`,
				);
			});
	}

	/**
	 * Tears down all registered servers. Called on shutdown or leader loss.
	 */
	async shutdown(): Promise<void> {
		if (this.statusListener) {
			this.deps.eventBus.off("status:forward", this.statusListener);
			this.statusListener = null;
		}
		if (this.taskStatusListener) {
			this.deps.eventBus.off("task:status", this.taskStatusListener);
			this.taskStatusListener = null;
		}
		// Stop platform-connector subscriptions. External event servers keep
		// theirs: they are governed by their own `mcp-events:<name>` leadership.
		for (const sub of Array.from(this.activeSubscriptions.values())) {
			if (this.externalServers.has(sub.serverName)) continue;
			const handleId = sub.handleId;
			this.stopSubscription(handleId);
		}

		const names = Array.from(this.servers.keys());
		for (const name of names) {
			await this.unregisterServer(name);
		}
	}
}

/**
 * Registers the connector:event listener that routes per-handle events to the scheduler.
 */
export function registerConnectorEventDelivery(
	eventBus: TypedEventEmitter,
	scheduler: { onEvent: (eventType: string, payload: Record<string, unknown>) => void },
): void {
	eventBus.on("connector:event", (payload) => {
		scheduler.onEvent(payload.trigger_key, payload);
	});
}
