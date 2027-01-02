import type { Database } from "bun:sqlite";
import {
	type AppContext,
	acknowledgeBatch,
	acknowledgeDurableWork,
	acknowledgeToolResultForCall,
	answerExternalWake,
	claimAndConsumeDurableWorkByIds,
	claimDurableWorkByIds,
	claimLocalDurableWork,
	claimLocalDurableWorkOutsideKinds,
	claimPending,
	consumeExternalWakeAnswers,
	DEFERRED_ACK_KINDS,
	DURABLE_WORK_MAX_ATTEMPTS,
	type DurableWorkRow,
	deadLetterClaimedDurableWork,
	EXTERNAL_WAKE_ANSWER_TTL_MS,
	EXTERNAL_WAKE_ERASED_REASON,
	EXTERNAL_WAKE_STALE_REASON,
	EXTERNAL_WAKE_TASK_DELETED_REASON,
	EXTERNAL_WAKE_TASK_LIVE_REASON,
	type ExecutorRunPolicy,
	type ExecutorRunResult,
	ExternalWakeMessageSweep,
	type ExternalWakeUnstartedProbe,
	emitDurableWorkWritten,
	endExternalTurn,
	enqueueClientToolCall,
	enqueueMessage,
	expireClientToolCallIfInFlight,
	expireClientToolCallReportingState,
	externalWakeSourcesErased,
	findChangeLogEntryByHlc,
	findClientCallResult,
	findClientToolCallByRelayRequest,
	findHostNameAndVersionById,
	findLiveThreadById,
	findMessageById,
	findOtherLiveTaskWake,
	findRunningExternalWakeForThread,
	findThreadIdById,
	getClientToolCallStatus,
	getDurableWork,
	getMcpDisabledTools,
	type HeldWork,
	hasDurableCancelForRequest,
	INTAKE_AWAITING_SYNC_LAST_ERROR,
	INTAKE_MAX_AGE_MS,
	interruptExternalWakeTurn,
	isExternalWakeTaskDeleted,
	isHostFresh,
	isMcpToolDisabled,
	LOCAL_WORK_TARGET,
	listIntakeHostCandidates,
	listPendingDurableWorkForTarget,
	listProcessingDurableWorkByKinds,
	parkIntakeAwaitingSync,
	parseExternalWakeOutcome,
	probeOrVoidExternalWake,
	REDACTED_CONTENT,
	readDurablePartsByStreamId,
	readExternalWakeTurn,
	reclaimExternalWakeStoppedByOtherHost,
	recordRelayCycle,
	refuseClaimedExternalWakes,
	releaseDurableWorkClaim,
	reopenIntakeAwaitingSync,
	retireOrphanedRunExternalWakes,
	setExternalTurnReleaseHook,
	startThreadRun,
	stopExternalWake,
	stubExternalWakeText,
	type ThreadExecutor,
	type ThreadRun,
	takeUndeliveredIntake,
	WATCHED_TURN_INACTIVITY_TIMEOUT_MS,
	withTx,
} from "@bound/core";
import type {
	DecisionParams,
	InferenceRequestPayload,
	LLMBackend,
	StreamChunk,
	StreamChunkPayload,
} from "@bound/llm";
import {
	isDecisionModality,
	isModelOutputChunk,
	isRouteFault,
	LLMError,
	LLMRefusalError,
	type ModelRouter,
	namesRetentionMode,
	type RouteRequest,
} from "@bound/llm";
import { classifyRouteError, getLlmRetryAfterMs } from "@bound/loop";
import type { PlatformMcpRegistry } from "@bound/platforms";
import {
	type GuestLayerStore,
	heldGuestLayerManifests,
	readGuestLayerObject,
} from "@bound/sandbox";
import type {
	ClientResultPayload,
	ClientToolPayload,
	CredentialMutatePayload,
	CredentialMutateResponse,
	CredentialRefreshPayload,
	CredentialRefreshResponse,
	ErrorPayload,
	ExternalNotifyWakeupPayload,
	Logger,
	PlatformRequestPayload,
	PromptInvokePayload,
	RelayConfig,
	RelayInboxEntry,
	RelayOutboxEntry,
	ResourceReadPayload,
	ResourceReadResult,
	ResultPayload,
	SerializedSpan,
	ToolCallPayload,
	TypedEventEmitter,
} from "@bound/shared";
import {
	clientToolPayloadSchema,
	compareSemver,
	createScopedTraceCollector,
	credentialMutatePayloadSchema,
	credentialRefreshPayloadSchema,
	describeRetiredShellTool,
	type ExternalWakeProbeAnswer,
	externalWakeProbePayloadSchema,
	extractTraceContext,
	formatError,
	guestLayerReadRequestPayloadSchema,
	hostMcpToolsSchema,
	hostModelsSchema,
	inferenceRequestPartPayloadSchema,
	inferenceRequestPayloadSchema,
	injectTraceContext,
	intakePayloadSchema,
	logSearchRequestPayloadSchema,
	mcpAppProxyPayloadSchema,
	mcpApprovalUnavailable,
	mcpAuthHandoffPayloadSchema,
	notifyWakeupPayloadSchema,
	type OAuthCallbackDeliverPayload,
	type OAuthCallbackListenPayload,
	type OAuthCallbackListenResult,
	type OAuthProviderRequestPayload,
	type OAuthProviderRequestResult,
	oauthCallbackDeliverPayloadSchema,
	oauthCallbackListenPayloadSchema,
	oauthProviderRequestPayloadSchema,
	type PASSIVE_INTAKE_KINDS,
	parseJsonSafe,
	parseJsonUntyped,
	parseNotifyWakeup,
	RELAY_KIND_REGISTRY,
	RESOURCE_READ_ENVELOPE_MARKER,
	type RelayRequestKind,
	resolveLogDir,
	resolveServiceLogDir,
	routeHealthRequestPayloadSchema,
	satelliteTransferPayloadSchema,
	searchLogDir,
	type ThreadCancelAnswer,
	threadCancelPayloadSchema,
} from "@bound/shared";
import type { Tool } from "@modelcontextprotocol/server";
import { type Attributes, context, type Span, SpanStatusCode, trace } from "@opentelemetry/api";
import {
	catchError,
	EMPTY,
	exhaustMap,
	filter,
	from,
	interval,
	merge,
	type SchedulerLike,
	Subscription,
	tap,
} from "rxjs";
import { MainAgentLoop } from "./agent-loop.js";
import { clampMaxOutputTokens, createFileRefResolver } from "./agent-loop-utils.js";
import { stripCacheMarkersIfUnsupported } from "./cache-marker.js";
import { isWarmPokeBatch, WARM_POKE_MAX_OUTPUT_TOKENS } from "./cache-warm-poke.js";
import { reconcileDarkConnectorHandles } from "./connector-handle-reconciler.js";
import { resolveSegments } from "./delegation-segments.js";
import { DURABLE_WORK_REGISTRY } from "./durable-work-registry.js";
import { resolveRuntimeEffort } from "./effort-resolution.js";
import { checkExternalWake } from "./external-wake-checks.js";
import {
	type InferenceRequestPart,
	InferenceRequestPartAssembler,
} from "./inference-request-parts.js";
import { coerceArgsFromSchema } from "./mcp-arg-coercion.js";
import { claimsWithoutNotifications, injectTurnNotifications } from "./notification-injection.js";
import { RELAY_CLIENT_INDETERMINATE_ERROR } from "./relay-client-reconcile.js";
import {
	resolveTopologyRole,
	routeRelayRequest,
	routeRelayResponse,
	serializeRelayTraceCarrier,
	shouldRouteRelayDurable,
} from "./relay-router.js";
import { runIntrospectResponseStamp } from "./tools/notify.js";
import { resolveTurnCost } from "./turn-pricing.js";

/**
 * Abort reason `RelayProcessor.stop()` hands each in-flight inference stream.
 * It separates executor shutdown from a requester cancel row (#510): shutdown
 * says nothing about the request, so the requester may fail it over.
 */
class ExecutorShutdownError extends Error {
	constructor() {
		super("executor shutting down");
		this.name = "ExecutorShutdownError";
	}
}

/** Relay error message for an inference stream stopped by executor shutdown. */
const EXECUTOR_SHUTDOWN_ERROR = "executor shutting down";

/**
 * Relay error for an inference request whose executor died before writing a
 * terminal response. Retriable with no provider metadata, so the requester
 * treats it as a host-scoped failure: it fails over when no output reached the
 * caller yet, and ends the turn rather than replaying output when some did.
 */
const EXECUTOR_RESTARTED_ERROR = "executor restarted before inference completed";

/**
 * First release whose callers keep resending a request while the last
 * candidate host restarts (#1075). A draining host answers such a caller's
 * pending `inference` row with {@link EXECUTOR_SHUTDOWN_ERROR} at once; an
 * older or unknown caller would fail its turn on that answer, so its row stays
 * held for the respawned daemon instead.
 */
const RELAY_RESTART_WAIT_MIN_VERSION = "0.0.377";

/** How long an executor waits for a still-loading model list before `Model not available`. */
const MODEL_LINEUP_WAIT_MS = 30_000;
const MODEL_LINEUP_POLL_MS = 100;

/** Whether the caller at `siteId` advertises a release that waits out a host restart. */
function callerWaitsForRestart(db: Database, siteId: string | null): boolean {
	if (!siteId) return false;
	const version = findHostNameAndVersionById(db, siteId)?.version;
	const order = version ? compareSemver(version, RELAY_RESTART_WAIT_MIN_VERSION) : null;
	return order !== null && order >= 0;
}

/** Durable request row whose acknowledgement a launched inference stream owns. */
interface InferenceClaimOwner {
	id: string;
	token: string;
}

/** The relay error payload for an aborted inference stream, keyed on why it aborted. */
function abortedStreamError(controller: AbortController): { error: string; retriable: boolean } {
	return controller.signal.reason instanceof ExecutorShutdownError
		? { error: EXECUTOR_SHUTDOWN_ERROR, retriable: true }
		: { error: "cancelled by requester", retriable: false };
}

/** Parse a serialized relay carrier without trusting its shape. */
function parseTraceCarrier(raw: string | null | undefined): Record<string, string> | null {
	if (!raw) return null;
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			const carrier: Record<string, string> = {};
			for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
				if (typeof value === "string") carrier[key] = value;
			}
			return Object.keys(carrier).length > 0 ? carrier : null;
		}
	} catch {
		// Trace linkage is best-effort.
	}
	return null;
}

import { acceptExternalWakeContinuation } from "./external-wake-continuation.js";
import {
	buildMCPDispatchRegistry,
	formatMcpHelp,
	formatToolParamHint,
	isModelVisibleTool,
	type MCPDispatchEntry,
} from "./mcp-bridge.js";
import type { MCPClient } from "./mcp-client.js";
import { reconcileModelReferenceAdvisories } from "./model-reference-reconciler.js";
import { RecentKeys } from "./recent-keys.js";
import { fromEventBus } from "./rx-utils.js";
import { clientToolTargetRef } from "./satellite-routing.js";
import { SatelliteTransferStore } from "./satellite-transfer.js";
import { hostOperatorUserId } from "./task-ownership.js";
import type { AgentLoopConfig } from "./types.js";
import { deliverNotificationWakeup, rerouteReleasedNotifications } from "./wakeup-routing.js";
import { reconcileStaleWebhookIntake } from "./webhook-intake-reconciler.js";

const DEFAULT_POLL_INTERVAL_MS = 500;
const IDEMPOTENCY_TTL_MS = 5 * 60 * 1000; // 5 minutes
const DURABLE_RELAY_MAX_ATTEMPTS = DURABLE_WORK_MAX_ATTEMPTS;
/** Upper bound on remembered completed multipart request ids. */
const COMPLETED_INFERENCE_PARTS_CAP = 4096;

/** #1085 R-ET174: the wake ID a task record's `external_wake` mark names, or null. */
function taskMarkWakeId(mark: unknown): string | null {
	if (typeof mark !== "string") return null;
	try {
		const wakeId = (JSON.parse(mark) as { wakeId?: unknown }).wakeId;
		return typeof wakeId === "string" ? wakeId : null;
	} catch {
		return null;
	}
}

/**
 * Cheap control/status kinds served by their own durable lane (#455). The main
 * lane awaits each handler in turn, so a slow synchronous handler (`tool_call`,
 * `platform_request`, `resource_read`, `mcp_app_proxy`) would otherwise hold a
 * `route_health` probe or a `cancel` behind it until the requester's wait
 * expires. The two lanes claim disjoint kinds, so the per-kind token-fenced
 * claim → dispatch → ack sequence is unchanged.
 */
const CONTROL_LANE_KINDS: ReadonlySet<string> = new Set([
	"route_health",
	"cancel",
	"thread_cancel",
	"external_wake_probe",
	"oauth_callback_listen",
	"oauth_provider_request",
	"credential_refresh",
	"credential_mutate",
]);

/**
 * Inference request kinds served by their own durable lane (#658). Their
 * handlers only validate the request and launch the stream without awaiting it,
 * but on the main lane they queued behind every awaited handler there. A
 * `tool_call` or `platform_request` that runs for a minute held a relayed
 * inference `pending` past the requester's 60s first-token deadline, so the
 * requester timed out `before-response` with nothing logged on the executor.
 */
const INFERENCE_LANE_KINDS: ReadonlySet<string> = new Set(["inference", "inference_part"]);

const isControlLaneKind = (kind: string): boolean => CONTROL_LANE_KINDS.has(kind);
const isInferenceLaneKind = (kind: string): boolean => INFERENCE_LANE_KINDS.has(kind);
const isMainLaneKind = (kind: string): boolean =>
	!CONTROL_LANE_KINDS.has(kind) && !INFERENCE_LANE_KINDS.has(kind);

/**
 * Every durable_work kind some consumer on this build claims. A pending row
 * addressed to this host outside this set is a newer peer's request kind.
 */
const KNOWN_DURABLE_KINDS: readonly string[] = DURABLE_WORK_REGISTRY.map((r) => r.kind);
/** Lane selector probe: only the main lane rejects unknown kinds. */
const UNKNOWN_KIND_LANE_PROBE = "\u0000unknown-kind";

/** Whether a `relay:inbox` wakeup names a request the relay consumer could claim. */
function isRelayRequestWake(kind: string): boolean {
	const meta = RELAY_KIND_REGISTRY[kind as keyof typeof RELAY_KIND_REGISTRY];
	return meta?.dispatch !== "response";
}

import { AuthChallengeRaisedError } from "./mcp-auth/oauth-provider.js";
/** Allow event handlers to claim pre-existing durable intake after daemon startup. */
export const INTAKE_RECONCILIATION_STARTUP_GRACE_MS = 20 * 60 * 1000;

/** Deadline of one `intake` relay hop. */
const INTAKE_RELAY_TIMEOUT_MS = 5 * 60 * 1000;

/** Wait before another try of an `intake` row whose handling failed (#1001). */
const INTAKE_RETRY_DELAY_MS = 30 * 1000;

const getTracer = () => trace.getTracer("bound.relay");

/**
 * Run `fn` inside an ACTIVE child span of the current context (for a relayed
 * `tool_call`, the `relay.request.receive` span), so work done inside nests
 * under it. A throw is recorded on the span and rethrown. (#411)
 */
async function inRelayChildSpan<T>(
	name: string,
	attributes: Attributes,
	fn: (span: Span) => Promise<T>,
): Promise<T> {
	return getTracer().startActiveSpan(name, { attributes }, async (span) => {
		try {
			return await fn(span);
		} catch (error) {
			span.recordException(error instanceof Error ? error : new Error(String(error)));
			span.setStatus({
				code: SpanStatusCode.ERROR,
				message: error instanceof Error ? error.message : String(error),
			});
			throw error;
		} finally {
			span.end();
		}
	});
}

/**
 * A server's policy-filtered dispatch registry, cached for relayed `tool_call`
 * (#411). Valid only for the connection generation it was listed on; a
 * `notifications/tools/list_changed` drops it outright.
 */
interface McpRegistryCacheEntry {
	generation: number;
	registry: Map<string, MCPDispatchEntry>;
}

/**
 * Handler for a relay request kind. Returns a response string (written as a
 * "result" relay response) or null (handler wrote responses directly, e.g.
 * fire-and-forget kinds like process/inference).
 */
type RelayEntryHandler = (entry: RelayInboxEntry) => Promise<string | null>;

/**
 * All request kinds that processEntry dispatches to handlers.
 * - `cancel` is excluded because it is handled in the first pass of
 *   processPendingDurableWork (needs to run before other entries to abort in-flight
 *   work).
 * - `RelayPassiveKind` (currently `webhook_intake`) is excluded because passive
 *   kinds are durable mailbox rows owned by another consumer; the
 *   relay-processor must NOT touch them. See RELAY_KIND_REGISTRY in
 *   @bound/shared types.ts for the dispatch-mode contract.
 */
type HandledRequestKind = Exclude<
	RelayRequestKind,
	"cancel" | (typeof PASSIVE_INTAKE_KINDS)[number]
>;

/**
 * Thrown by handlers when payload parsing fails and the handler has already
 * written an error response + marked the entry as processed. processEntry's
 * catch block recognizes this and skips its normal error handling.
 */
class PayloadParseError extends Error {
	constructor() {
		super("Payload parse error (already handled)");
		this.name = "PayloadParseError";
	}
}

/**
 * A typed routing failure. When {@link routeRelayRequest} or
 * {@link routeRelayResponse} returns `path: "error"` (the target/requester no longer
 * advertises `work_spool_capable`), the message cannot be delivered. A silent consume
 * of the claimed request row would strand the sender's awaiter forever with no
 * signal. Throwing this from a response writer or the intake
 * forward propagates the failure out of {@link dispatchActiveEntry} to
 * {@link processPendingDurableWork}, which dead-letters the claimed row
 * (workspool-redrivable) with {@link RelayResponseRoutingError.message} in
 * `last_error` so operators see it and can redrive after fixing capability.
 */
class RelayResponseRoutingError extends Error {
	constructor(
		readonly targetSiteId: string,
		readonly reason: string,
	) {
		super(`relay routing failed for target ${targetSiteId}: ${reason}`);
		this.name = "RelayResponseRoutingError";
	}
}

/**
 * This host must run a platform message whose thread or message has not synced yet.
 * The row is parked until {@link RelayProcessor.wakeParkedIntake} or, as a backstop,
 * {@link RelayProcessor.recoverUndeliveredIntake} finds both (#1001).
 */
class IntakeAwaitingSyncError extends Error {
	constructor(readonly missingIds: readonly string[]) {
		super(INTAKE_AWAITING_SYNC_LAST_ERROR);
		this.name = "IntakeAwaitingSyncError";
	}
}

interface IdempotencyCacheEntry {
	response: string;
	expiresAt: number;
}

/**
 * Minimal view of the web-layer WS connection registry needed to wire client
 * tools into a delegated loop (issue #91). Defined here rather than imported
 * from `@bound/web` because `web` depends on `agent`, not the reverse — the
 * concrete `ConnectionRegistry` is structurally assignable and injected at
 * startup via {@link RelayProcessor.setWsRegistry}.
 */
/**
 * ChatGPT OAuth callback capture consumer (#329), wired by the start path.
 * `listen` runs on the capture host (the machine the operator's browser runs
 * on); `deliver` runs on the host that owns the login session. `sourceSiteId`
 * is the authenticated sync peer that sent the row.
 */
export interface OAuthCallbackConsumer {
	listen(
		payload: OAuthCallbackListenPayload,
		sourceSiteId: string,
	): OAuthCallbackListenResult | Promise<OAuthCallbackListenResult>;
	deliver(payload: OAuthCallbackDeliverPayload, sourceSiteId: string): void | Promise<void>;
}

/**
 * Receiver of a forwarded thread stop (#1077), wired by the start path to this host's own
 * cancel. `cutoff` is `min(issued_at, now)` on THIS host's clock. With a boundary, the live
 * run is stopped if it took a message the boundary covers or began before `cutoff`; without
 * one, if it began before `cutoff`, and only queued work that reached this host before it is
 * retired. Never forwards. `run_spared` says a newer run was left running, which is not the
 * same as no run at all.
 */
/**
 * Step 7 (R-ET73): the external-turn provider's stop for one running turn. Resolves true
 * only once the turn has stopped and will write nothing more; anything else leaves the
 * turn running and the stop unconfirmed.
 */
export interface ExternalTurnStopper {
	stop(target: { wakeId: string; turnId: string }): Promise<boolean>;
}

/**
 * #1085 piece 14f: the route host's external-turn provider. `start` receives a wake that
 * passed every receiver check, with the claim on its queued work; it acknowledges that work
 * and writes the `open` record through `openExternalTurn(db, held, ...)`, runs the turn, and
 * ends it through `endExternalTurn`. It settles once the turn is over. A wake whose turn never
 * opened is then refused and its work consumed; a turn still open is settled interrupted.
 * When `openExternalTurn` returns null (the claim was lost or the wake already settled),
 * `start` must return without running the harness. `stop` may arrive between
 * `openExternalTurn` and the harness becoming ready, and must still stop the turn.
 */
export interface ExternalTurnProvider extends ExternalTurnStopper {
	start(wake: {
		wakeId: string;
		payload: ExternalNotifyWakeupPayload;
		held: HeldWork[];
	}): Promise<void>;
	/**
	 * #1085 R-ET155: offer a notification that reached this host while the thread's external
	 * turn runs here to the harness as a further prompt. `model` is the running turn's model
	 * when known. Accepted: the harness took it and nothing else runs it. Anything else (refused,
	 * a throw) leaves it held for the turn (R-ET156 to R-ET158). `messageId` is the relay entry's
	 * id, stable across redeliveries of the same notification, so a provider can deduplicate.
	 */
	steer?(
		threadId: string,
		prompt: { messageId: string; text: string; model?: string },
	): Promise<{ accepted: boolean; reason?: string }>;
}

/** The answer of a wake whose provider settled before its turn opened. No harness detail. */
const EXTERNAL_TURN_NOT_STARTED_ERROR = "external wake refused: the external turn did not start";

export interface ThreadCancelConsumer {
	cancel(request: {
		threadId: string;
		boundary?: { client_id: string; last_seq: number };
		cutoff: number;
	}): { found: boolean; run_stopped: boolean; run_spared?: boolean; stopped: string[] };
}

/**
 * Model provider OAuth login consumer (#448), wired by the start path. Runs on
 * the host that declares the backend: it executes the relayed login action
 * against this host's own `/api/oauth/providers` sessions and answers the HTTP
 * status + JSON body. `sourceSiteId` is the authenticated sync peer.
 */
export interface OAuthProviderRequestConsumer {
	request(
		payload: OAuthProviderRequestPayload,
		sourceSiteId: string,
	): OAuthProviderRequestResult | Promise<OAuthProviderRequestResult>;
}

/**
 * Owner-side `credential_refresh` consumer (replicated credential store
 * R-CS17–R-CS20), wired by the start path to `CredentialService`. Unset hosts
 * answer `transient_error: credentials_unavailable`.
 */
export interface CredentialRefreshConsumer {
	handleCredentialRefresh(
		payload: CredentialRefreshPayload,
	): CredentialRefreshResponse | Promise<CredentialRefreshResponse>;
}

/** Owner-side `credential_mutate` consumer (R-CS11–R-CS14, R-CS22). */
export interface CredentialMutateConsumer {
	handleCredentialMutate(
		payload: CredentialMutatePayload,
	): CredentialMutateResponse | Promise<CredentialMutateResponse>;
}

export interface ClientToolResolver {
	getClientToolsForThread(threadId: string): AgentLoopConfig["clientTools"];
	/**
	 * Live local connection holding `toolName` for `threadId`. A relayed call
	 * may pass the session thread's `workspace` ref (#421) so the resolver can
	 * attach a matching local workspace connection before the binding syncs.
	 * `target` (#547) restricts the match to the connection holding that
	 * `name@host` satellite ref.
	 */
	getConnectionForTool(
		threadId: string,
		toolName: string,
		workspace?: string,
		target?: string,
	): string | undefined;
	getSystemPromptAdditionForThread(threadId: string): string | undefined;
	/**
	 * Session-frozen prompt bytes (boundless git-context + context-files) the
	 * live session declared for this thread. Optional for resolvers that
	 * predate the field.
	 */
	getFrozenSessionPromptForThread?(threadId: string): string | undefined;
	/** The same prompt with the connection that declared it (#1085 R-ET78). */
	getFrozenSessionPromptSourceForThread?(
		threadId: string,
	): { prompt: string; connectionId: string } | undefined;
}

export class RelayProcessor {
	private idempotencyCache = new Map<string, IdempotencyCacheEntry>();
	/** When each `intake` row whose handling failed may be claimed again (#1005). */
	private readonly intakeRetryAtMs = new Map<string, number>();
	/** Writes that end an `intake` claim and failed; each pass tries them again (#1005). */
	private readonly unsettledIntake = new Map<string, () => void>();
	/** When each parked `intake` row was parked, by the thread or message it lacks (#1001). */
	private readonly parkedIntake = new Map<string, Map<string, number>>();
	/** Reopened rows the main lane still owes a pass; a wake during a pass is not queued. */
	private intakeWakes = 0;
	private pendingCancels = new Set<string>();
	private activeInferenceStreams = new Map<string, AbortController>();
	/** Graceful-restart drain (#530): skip claiming peer-addressed rows. */
	private remoteClaimsPaused = false;
	/** Peer `inference` rows left pending for the respawned daemon while draining. */
	private readonly drainHeldIds = new Set<string>();
	/** Set by `stop()`; ends waits that would otherwise outlive the processor. */
	private stopped = false;
	// Multipart request ids already launched here, so a redelivered part does not
	// re-assemble. Each id lives until its request's expires_at: past that, the
	// expiry check drops any redelivered part before it reaches the handler.
	private readonly completedInferenceParts = new RecentKeys(COMPLETED_INFERENCE_PARTS_CAP);
	// The durable inference lane records the claim token of the inference or
	// inference_part row it is dispatching, keyed by durable-work id. A launched
	// stream takes ownership of that claim and acknowledges the row once its
	// terminal response is written; handleInferencePart also uses it to retire the
	// sibling set in one transaction. Cleared by the lane after dispatch returns.
	private readonly inflightInferenceClaimTokens = new Map<string, string>();
	// Durable ids whose acknowledgement a launched stream owns. The lane skips its
	// own ack for these (and the stream acks after its terminal response), so the
	// request stays recoverable until a response exists.
	private readonly deferredInferenceAcks = new Set<string>();
	// External wakes handed to the provider (#1085 piece 14f). openExternalTurn consumes the
	// row with the turn record, or the settle path consumes it, so the lane skips its ack.
	private readonly ownedExternalWakeAcks = new Set<string>();
	// When a multipart reassembly ABORTS (a concurrent
	// claimant took a sibling), handleInferencePart releases the current part's claim
	// back to `pending` and records its id here so the durable lane skips its normal
	// consume-ack — the current part must stay recoverable, not be consumed while the
	// part set is short. Cleared by the lane after it inspects it.
	private readonly releasedPartIds = new Set<string>();
	private platformMcpRegistry: PlatformMcpRegistry | null = null;
	private wsRegistry: ClientToolResolver | null = null;
	private threadExecutor: ThreadExecutor | null = null;
	// #560: platform intake runs have the same resettable inactivity watchdog
	// as interactive turns (see runLocalLoop), so they carry no absolute
	// executor deadline — a long but active Yard from Discord survives.
	private intakeRunPolicy: ExecutorRunPolicy = {};
	private intakeInactivityTimeoutMs = WATCHED_TURN_INACTIVITY_TIMEOUT_MS;
	private readonly intakeReconciliationNotBeforeMs: number;
	private readonly now: () => number;
	private mcpConfirmGates = new Map<string, string[]>();
	/** Relayed tool_call dispatch registries, per MCP client (#411). */
	private mcpRegistryCache = new WeakMap<MCPClient, McpRegistryCacheEntry>();
	/** Clients whose tools/list_changed notification already drops their cache entry. */
	private readonly mcpToolsListWatched = new WeakSet<MCPClient>();
	/**
	 * Owner-side MCP OAuth handoff consumer (MCP OAuth RFC §8, R-MO20). Injected
	 * after startup by the connect site that holds the token store + MCP config
	 * (avoids circular init order, mirrors the other registry setters). Unset
	 * hosts dead-letter an mcp_auth_handoff row (no owner context to exchange in).
	 */
	private mcpAuthHandoffConsumer: ((payload: Record<string, unknown>) => Promise<void>) | null =
		null;

	/**
	 * Owner-side MCP-App proxy consumer (R-MO27b LEG B). Wired after startup by the
	 * connect site that holds the token store + MCP config. Left unset on hosts
	 * with no owner context — a relayed mcp_app_proxy row then relays back an error.
	 */
	private mcpAppProxyConsumer:
		| ((payload: {
				server_name: string;
				method: string;
				headers: Record<string, string>;
				body_base64: string;
		  }) => Promise<{ status: number; headers: Record<string, string>; body_base64: string }>)
		| null = null;

	/**
	 * ChatGPT OAuth callback capture consumer (#329). `listen` binds or releases a
	 * temporary 127.0.0.1:1455 listener on THIS host for a login session owned by
	 * the requesting peer; `deliver` hands a caught callback relayed back from a
	 * capture host to this host's login session. Unset hosts answer `listen` with
	 * `{listening: false}` and dead-letter `deliver`.
	 */
	private oauthCallbackConsumer: OAuthCallbackConsumer | null = null;

	/**
	 * Model provider OAuth login consumer (#448): runs a peer's relayed login
	 * action against this host's declared backends. Unset hosts answer 503.
	 */
	private oauthProviderRequestConsumer: OAuthProviderRequestConsumer | null = null;
	private threadCancelConsumer: ThreadCancelConsumer | null = null;
	/** #1085 R-ET179: see setExternalWakeEvictionRule. */
	private externalWakeEvictionRule: ((task: Record<string, unknown>) => boolean) | null = null;
	/** Answers of forwarded stops already applied, until their deadline (#1077). */
	private readonly threadCancelAnswers = new Map<
		string,
		{ answer: ThreadCancelAnswer; until: number }
	>();

	/** Replicated credential store owner-side consumers (R-CS17, R-CS11). */
	private credentialRefreshConsumer: CredentialRefreshConsumer | null = null;
	private credentialMutateConsumer: CredentialMutateConsumer | null = null;

	/**
	 * Typed handler map — every HandledRequestKind MUST have an entry.
	 * Adding a new kind to RELAY_KIND_REGISTRY with dispatch "sync" or "async"
	 * without adding a handler here is a compile error.
	 */
	private readonly handlerMap: Record<HandledRequestKind, RelayEntryHandler> = {
		tool_call: (entry) =>
			this.handleParsedPayload(entry, parseJsonUntyped, (p) =>
				this.executeToolCall(p as ToolCallPayload),
			),
		resource_read: (entry) =>
			this.handleParsedPayload(entry, parseJsonUntyped, (p) =>
				this.executeResourceRead(p as ResourceReadPayload),
			),
		prompt_invoke: (entry) =>
			this.handleParsedPayload(entry, parseJsonUntyped, (p) =>
				this.executePromptInvoke(p as PromptInvokePayload),
			),
		cache_warm: (entry) => this.executeCacheWarm(entry),
		platform_request: (entry) =>
			this.handleParsedPayload(entry, parseJsonUntyped, (p) =>
				this.executePlatformRequest(p as PlatformRequestPayload),
			),
		inference: (entry) => this.handleInference(entry, this.inferenceClaimOwner(entry.id)),
		inference_part: (entry) => this.handleInferencePart(entry),
		intake: (entry) => this.handleIntake(entry),
		notify_wakeup: (entry) => this.handleNotifyWakeup(entry),
		client_tool: (entry) => this.handleClientTool(entry),
		mcp_auth_handoff: (entry) => this.handleMcpAuthHandoff(entry),
		mcp_app_proxy: (entry) => this.handleMcpAppProxy(entry),
		route_health: (entry) => this.handleRouteHealth(entry),
		thread_cancel: (entry) => this.handleThreadCancel(entry),
		external_wake_probe: (entry) => this.handleExternalWakeProbe(entry),
		log_search: (entry) => this.handleLogSearch(entry),
		oauth_callback_listen: (entry) => this.handleOAuthCallbackListen(entry),
		oauth_callback_deliver: (entry) => this.handleOAuthCallbackDeliver(entry),
		oauth_provider_request: (entry) => this.handleOAuthProviderRequest(entry),
		credential_refresh: (entry) => this.handleCredentialRefresh(entry),
		credential_mutate: (entry) => this.handleCredentialMutate(entry),
		satellite_transfer: (entry) => this.handleSatelliteTransfer(entry),
		guest_layer_read: (entry) => this.handleGuestLayerRead(entry),
	};

	constructor(
		private db: Database,
		private siteId: string,
		private mcpClients: Map<string, MCPClient>,
		private modelRouter: ModelRouter | null,
		private logger: Logger,
		private eventBus: TypedEventEmitter,
		private appCtx: AppContext | null = null,
		_relayConfig?: RelayConfig,
		private agentLoopFactory?: (config: AgentLoopConfig) => MainAgentLoop,
		now: () => number = Date.now,
	) {
		this.now = now;
		this.intakeReconciliationNotBeforeMs = now() + INTAKE_RECONCILIATION_STARTUP_GRACE_MS;
	}

	/** Inject the agent loop factory after startup completes (avoids circular init order). */
	setMcpConfirmationGates(gates: Map<string, string[]>): void {
		this.mcpConfirmGates = gates;
		// Confirm gates are baked into each cached registry entry.
		this.mcpRegistryCache = new WeakMap();
	}

	setAgentLoopFactory(factory: (config: AgentLoopConfig) => MainAgentLoop): void {
		this.agentLoopFactory = factory;
	}

	/** Inject the platform MCP registry after startup completes (avoids circular init order). */
	setPlatformMcpRegistry(registry: PlatformMcpRegistry): void {
		this.platformMcpRegistry = registry;
	}

	/**
	 * Inject the WS connection registry so a delegated loop on this host can
	 * resolve client tools for threads whose live session lives here (issue #91).
	 */
	setWsRegistry(registry: ClientToolResolver): void {
		this.wsRegistry = registry;
	}

	/**
	 * Inject the thread executor for dispatch queue integration (avoids circular
	 * init order). Platform intake loops run under the same resettable
	 * inactivity watchdog as interactive turns (#560), so the default policy
	 * has no absolute deadline; callers may still opt into one.
	 */
	setThreadExecutor(executor: ThreadExecutor, policy: ExecutorRunPolicy = {}): void {
		this.threadExecutor = executor;
		this.intakeRunPolicy = policy;
	}

	/** Override the intake inactivity watchdog budget (tests shorten it). */
	setIntakeInactivityTimeoutMs(timeoutMs: number): void {
		this.intakeInactivityTimeoutMs = timeoutMs;
	}

	readonly satelliteTransfers = new SatelliteTransferStore();

	// biome-ignore lint/correctness/noUnusedPrivateClassMembers: wired by setFileReader; no reader consumes it yet
	private fileReader?: (path: string) => Promise<Uint8Array>;

	/** Inject the file reader (e.g. ClusterFs.readFileBuffer) for virtual FS support in platform tools. */
	setFileReader(fn: (path: string) => Promise<Uint8Array>): void {
		this.fileReader = fn;
	}

	/**
	 * Inject the owner-side MCP OAuth handoff consumer (R-MO20). Wired after
	 * startup by the connect site that holds the token store + MCP config, so the
	 * relay-processor stays free of custody concerns (mirrors the other registry
	 * setters). Left unset on hosts with no owner context.
	 */
	setMcpAuthHandoffConsumer(fn: (payload: Record<string, unknown>) => Promise<void>): void {
		this.mcpAuthHandoffConsumer = fn;
	}

	/**
	 * Inject the owner-side MCP-App proxy consumer (R-MO27b LEG B). Wired after
	 * startup by the connect site holding the token store + MCP config. Left unset
	 * on hosts with no owner context.
	 */
	setMcpAppProxyConsumer(
		fn: (payload: {
			server_name: string;
			method: string;
			headers: Record<string, string>;
			body_base64: string;
		}) => Promise<{ status: number; headers: Record<string, string>; body_base64: string }>,
	): void {
		this.mcpAppProxyConsumer = fn;
	}

	/** Inject the ChatGPT OAuth callback capture consumer (#329). */
	setOAuthCallbackConsumer(consumer: OAuthCallbackConsumer): void {
		this.oauthCallbackConsumer = consumer;
	}

	/** Inject the receiver of forwarded thread stops (#1077). */
	setThreadCancelConsumer(consumer: ThreadCancelConsumer): void {
		this.threadCancelConsumer = consumer;
	}

	/**
	 * #1085 R-ET179: the eviction rule, applied to this host's own copy of a task record (its
	 * host records read inside), that decides whether a peer other than the starting host may
	 * have its external_wake_probe answered. Without one, such a peer is always declined.
	 */
	setExternalWakeEvictionRule(rule: ((task: Record<string, unknown>) => boolean) | null): void {
		this.externalWakeEvictionRule = rule;
	}

	/** Inject the model provider OAuth login consumer (#448). */
	setOAuthProviderRequestConsumer(consumer: OAuthProviderRequestConsumer): void {
		this.oauthProviderRequestConsumer = consumer;
	}

	/** Inject the owner-side `credential_refresh` consumer (R-CS17). */
	setCredentialRefreshConsumer(consumer: CredentialRefreshConsumer): void {
		this.credentialRefreshConsumer = consumer;
	}

	/** Inject the owner-side `credential_mutate` consumer (R-CS11). */
	setCredentialMutateConsumer(consumer: CredentialMutateConsumer): void {
		this.credentialMutateConsumer = consumer;
	}

	/**
	 * Graceful-restart drain (#530): stop claiming new peer-addressed requests.
	 * Requests already running finish; LOCAL_WORK_TARGET loopback rows and
	 * `cancel` rows are still served. One-way: a paused processor is only
	 * ever stopped.
	 */
	pauseRemoteClaims(): void {
		this.remoteClaimsPaused = true;
	}

	/** True once {@link pauseRemoteClaims} has been called. */
	get isRemoteClaimsPaused(): boolean {
		return this.remoteClaimsPaused;
	}

	/** Inference streams this host is serving for a requester right now. */
	get activeInferenceCount(): number {
		return this.activeInferenceStreams.size;
	}

	/** Step 6: consume answers to wakes this host sent; a failure is logged, never thrown into a lane. */
	private consumeExternalWakeAnswersSafely(wakeId?: string): void {
		try {
			consumeExternalWakeAnswers(this.db, this.siteId, this.logger, wakeId);
		} catch (error) {
			this.logger.error("External wake answer consumer failed", { error, wakeId });
		}
	}

	start(
		pollIntervalMs: number = DEFAULT_POLL_INTERVAL_MS,
		scheduler?: SchedulerLike,
	): { stop: () => void } {
		this.recoverInterruptedInference();
		this.consumeExternalWakeAnswersSafely();
		// Piece 13: notifications released by an external turn's end are routed again, so a
		// thread with a session elsewhere runs them there and not beside it here.
		setExternalTurnReleaseHook(this.db, (wakeId) =>
			rerouteReleasedNotifications(
				this.db,
				this.eventBus,
				this.siteId,
				wakeId,
				this.appCtx ? resolveTopologyRole(this.appCtx.optionalConfig) : undefined,
			),
		);
		const sub = new Subscription();
		// Step 6 (R-ET82): message turns whose route host is gone, or whose outcome is
		// uncertain, are settled interrupted; one pass at start, then on the election's cadence.
		const messageSweep = new ExternalWakeMessageSweep(
			this.db,
			this.siteId,
			this.logger,
			undefined,
			{ probe: () => this.externalWakeUnstartedProbe },
		);
		const runMessageSweep = () => {
			try {
				messageSweep.run();
			} catch (error) {
				this.logger.error("External wake message sweep failed", { error });
			}
			// #1085 companion sweep: task and aux wakes whose owner is over are retired.
			try {
				retireOrphanedRunExternalWakes(this.db, this.siteId, this.logger);
			} catch (error) {
				this.logger.error("External wake orphan sweep failed", { error });
			}
		};
		runMessageSweep();
		sub.add(
			(scheduler
				? interval(messageSweep.intervalMs, scheduler)
				: interval(messageSweep.intervalMs)
			).subscribe(runMessageSweep),
		);

		// Durable lanes: interval + event-driven wakeup. `relay:inbox` fires when
		// the transport lands a row for this host, so incoming work is claimed
		// without waiting out the poll interval. Response kinds (stream chunks,
		// results) wake their awaiters, not this consumer, so they are filtered out.
		const tick$ = scheduler ? interval(pollIntervalMs, scheduler) : interval(pollIntervalMs);
		const inbox$ = fromEventBus(this.eventBus, "relay:inbox").pipe(
			filter((event) => isRelayRequestWake(event.kind)),
		);

		// Each lane is serial within itself (exhaustMap) but independent of the
		// other, so a slow main-lane handler cannot stall a control-lane kind.
		const lane$ = (name: string, includeKind: (kind: string) => boolean, afterPass?: () => void) =>
			merge(tick$, inbox$.pipe(filter((event) => includeKind(event.kind)))).pipe(
				exhaustMap(() =>
					from(
						(async () => {
							await this.processPendingDurableWork(includeKind);
							while (includeKind("intake") && this.intakeWakes > 0 && !sub.closed) {
								this.intakeWakes--;
								await this.processPendingDurableWork((kind) => kind === "intake");
							}
							afterPass?.();
						})(),
					).pipe(
						catchError((error) => {
							this.logger.error("Relay processor tick failed", { error, lane: name });
							return EMPTY;
						}),
					),
				),
			);

		const process$ = lane$("main", isMainLaneKind, () => this.pruneIdempotencyCache());
		const control$ = lane$("control", isControlLaneKind);
		const inference$ = lane$("inference", isInferenceLaneKind);

		// Separate prune interval (~every 60s)
		const pruneInterval$ = scheduler ? interval(60_000, scheduler) : interval(60_000);

		const prune$ = pruneInterval$.pipe(
			tap(() => {
				try {
					this.recoverUndeliveredIntake(new Date(this.now()));
					this.forgetOldParkedIntake();
				} catch (error) {
					this.logger.error("Undelivered intake recovery failed", { error });
				}
				// Catch-of-last-resort for passive intake (webhook, RSS, connector) in
				// the local durable_work spool (invariant #3): re-emit a wakeup for each
				// live binding with a stale backlog and dead-letter rows whose binding
				// is gone.
				if (this.now() >= this.intakeReconciliationNotBeforeMs) {
					try {
						const { deadLettered } = reconcileStaleWebhookIntake(this.db, {
							logger: this.logger,
							eventBus: this.eventBus,
						});
						if (deadLettered > 0) {
							this.logger.warn("[relay] Webhook intake reconcile acted", { deadLettered });
						}
					} catch (error) {
						this.logger.error("Webhook intake reconcile failed", { error });
					}
				}
				// Connector-side analogue: surface live connector-handle subscriptions
				// whose backing event task has gone dark (cancelled/deleted/missing).
				// Detector only — connector push events buffer in-memory, so there is
				// no durable backlog to dead-letter, just a dark subscription to flag.
				// Gated behind the startup grace window: during boot replay a task
				// tombstone can land before its handle tombstone (#674).
				if (this.now() >= this.intakeReconciliationNotBeforeMs) {
					try {
						const { advisoriesRaised, advisoriesRetired } = reconcileDarkConnectorHandles(
							this.db,
							this.siteId,
							{ logger: this.logger, eventBus: this.eventBus },
						);
						if (advisoriesRaised > 0 || advisoriesRetired > 0) {
							this.logger.warn("[relay] Dark connector handle reconcile acted", {
								advisoriesRaised,
								advisoriesRetired,
							});
						}
					} catch (error) {
						this.logger.error("Dark connector handle reconcile failed", { error });
					}
				}
				// Model-catalog analogue (#288, R-MC13): raise an operator advisory for
				// a cluster-role / aux-agent reference to a model no non-deleted host
				// advertises (decommissioned), and auto-resolve it when the model is
				// re-advertised. Gated behind the same startup grace window: a host
				// lineup still settling on boot would otherwise flag a transiently-absent
				// model as dangling before every host has published its `hosts.models`.
				if (this.now() >= this.intakeReconciliationNotBeforeMs) {
					try {
						const { raised, resolved } = reconcileModelReferenceAdvisories(
							this.db,
							this.siteId,
							this.eventBus,
						);
						if (raised > 0 || resolved > 0) {
							this.logger.warn("[relay] Model reference reconcile acted", {
								raised,
								resolved,
							});
						}
					} catch (error) {
						this.logger.error("Model reference reconcile failed", { error });
					}
				}
			}),
		);

		sub.add(process$.subscribe());
		sub.add(control$.subscribe());
		sub.add(inference$.subscribe());
		sub.add(prune$.subscribe());
		// Step 6 (R-ET37): answers to wakes this host sent. Only ref_ids with a
		// sent-wake record are read, so native awaiters keep their responses.
		sub.add(
			fromEventBus(this.eventBus, "relay:inbox")
				.pipe(
					filter((event) => (event.kind === "result" || event.kind === "error") && !!event.ref_id),
				)
				.subscribe((event) => this.consumeExternalWakeAnswersSafely(event.ref_id)),
		);
		sub.add(
			fromEventBus(this.eventBus, "changelog:written").subscribe((event) => {
				if (this.parkedIntake.size === 0) return;
				if (event.tableName !== "messages" && event.tableName !== "threads") return;
				const workIds = this.takeParkedIntakeFor(event.hlc);
				// Deferred: a local writer can announce a row inside its own transaction.
				if (workIds.length > 0) {
					queueMicrotask(() => {
						if (!sub.closed) this.wakeParkedIntake(workIds);
					});
				}
			}),
		);

		return {
			stop: () => {
				sub.unsubscribe();
				setExternalTurnReleaseHook(this.db, null);
				this.stopped = true;
				// Abort any in-flight inference stream so its heartbeat timer and
				// flush loop unwind through their `finally` (clearInterval +
				// activeInferenceStreams.delete) instead of continuing to write
				// stream_chunk rows after the caller tears the processor down. A
				// never-completing stream (e.g. a backend that blocks until cancelled)
				// would otherwise keep writing to a DB the owner is about to close.
				// The abort reason marks this as executor shutdown, not a requester
				// cancel: the stream reports a retriable `executor shutting down`
				// error so the requester fails over instead of ending the turn (#510).
				for (const controller of this.activeInferenceStreams.values()) {
					controller.abort(new ExecutorShutdownError());
				}
			},
		};
	}

	/**
	 * Durable-work relay consumer lane. The registry supplies the eligible relay
	 * kinds; `includeKind` narrows them to one lane's share (see
	 * {@link CONTROL_LANE_KINDS}). Rows remain local workspool entries until their
	 * handler outcome is durably acknowledged.
	 */
	private async processPendingDurableWork(
		includeKind: (kind: string) => boolean = () => true,
	): Promise<void> {
		if (includeKind("intake")) this.retryUnsettledIntake();
		for (const registration of DURABLE_WORK_REGISTRY) {
			if (!includeKind(registration.kind)) continue;
			const delayed = registration.kind === "intake" ? this.delayedIntake() : [];
			const relayKind = RELAY_KIND_REGISTRY[registration.kind as keyof typeof RELAY_KIND_REGISTRY];
			if (registration.consumer !== "relay" || !relayKind || relayKind.dispatch === "response")
				continue;

			// A relay-consumer kind can arrive here under two targets: a peer-transferred
			// row addressed to this host's own site id, and a self-targeted row written to
			// the LOCAL_WORK_TARGET sentinel (the in-process loopback path — AGENTS.md
			// "Self-targeted requests use LOCAL_WORK_TARGET and are consumed in-process").
			// mcp_auth_handoff for a self-owned challenge is the latter; claiming only
			// `this.siteId` would strand it `pending` forever. Try the site id first, then
			// the sentinel, so both land in the same per-kind dispatch below.
			// Draining for a restart (#530): a peer-addressed request stays pending for
			// the respawned daemon; `cancel` still lands so a peer can stop a stream
			// this host is serving, and loopback rows keep flowing because this host's
			// own in-flight turns depend on them to finish.
			const holdRemote =
				this.remoteClaimsPaused &&
				registration.kind !== "cancel" &&
				// A stop is about a turn running now; the respawned daemon has none (#1077).
				registration.kind !== "thread_cancel";
			// A caller new enough to wait for the restart is answered now instead (#1075):
			// it tries another host, or resends until the new daemon is up.
			const refusable =
				holdRemote && registration.kind === "inference" && this.siteId !== LOCAL_WORK_TARGET
					? this.claimDrainRefusableInference()
					: null;
			if (refusable) {
				this.refuseDrainingInference(refusable);
				continue;
			}
			const claimed =
				(holdRemote
					? null
					: claimLocalDurableWork(this.db, this.siteId, registration.kind, delayed)) ??
				(this.siteId === LOCAL_WORK_TARGET
					? null
					: claimLocalDurableWork(this.db, LOCAL_WORK_TARGET, registration.kind, delayed));
			if (!claimed) continue;

			// Cancel is deliberately excluded from HandledRequestKind: it arrives here
			// as a claimed row and must fire the abort directly — otherwise the row
			// falls through to the `!handler` branch below and dead-letters without
			// ever stopping the running stream. Abort, then consume the row
			// (token-fenced ack) since the cancel is fully handled.
			if (claimed.kind === "cancel") {
				if (claimed.ref_id) {
					this.pendingCancels.add(claimed.ref_id);
					this.activeInferenceStreams.get(claimed.ref_id)?.abort();
					this.cancelRelayedClientCall(claimed.ref_id);
				}
				if (
					!claimed.claim_token ||
					!acknowledgeDurableWork(this.db, claimed.id, claimed.claim_token)
				) {
					this.logger.warn("Lost durable relay claim before cancel acknowledgement", {
						durableWorkId: claimed.id,
					});
				}
				continue;
			}

			const handler = this.handlerMap[claimed.kind as HandledRequestKind];
			if (!handler) {
				const message = `No active relay handler for durable kind ${claimed.kind}`;
				if (claimed.attempt_count >= DURABLE_RELAY_MAX_ATTEMPTS) {
					deadLetterClaimedDurableWork(this.db, claimed.id, claimed.claim_token ?? "", message);
				} else {
					this.logger.warn(message, {
						durableWorkId: claimed.id,
						attemptCount: claimed.attempt_count,
					});
				}
				continue;
			}

			// A kind whose handler writes a response over the outbox
			// (sync dispatch) requires a source_site to address that response. A row
			// missing it is malformed producer input, not an infrastructure failure —
			// token-fenced dead-letter it immediately (workspool-redrivable after a
			// producer fix) rather than consuming it responseless or cycling forever.
			const writesResponse =
				relayKind.dispatch === "sync" ||
				claimed.kind === "inference" ||
				claimed.kind === "inference_part";
			if (writesResponse && !claimed.source_site) {
				deadLetterClaimedDurableWork(
					this.db,
					claimed.id,
					claimed.claim_token ?? "",
					`durable ${claimed.kind} row missing source_site; response cannot be addressed`,
				);
				this.logger.warn("Dead-lettered durable relay row missing source_site", {
					durableWorkId: claimed.id,
					kind: claimed.kind,
					streamId: claimed.stream_id,
				});
				continue;
			}

			if (claimed.kind === "inference" || claimed.kind === "inference_part") {
				// Executor-side receipt (#658): the first info line a relayed inference
				// leaves on this host. queuedMs separates a request that arrived late
				// (transport) from one that waited here for a lane.
				const arrivedAt = Date.parse(claimed.received_at ?? claimed.created_at);
				this.logger.info("[relay] Inference request claimed", {
					kind: claimed.kind,
					streamId: claimed.stream_id,
					requestId: claimed.ref_id ?? claimed.id,
					sourceSiteId: claimed.source_site,
					attemptCount: claimed.attempt_count,
					queuedMs: Number.isFinite(arrivedAt) ? Date.now() - arrivedAt : null,
				});
			}
			const entry: RelayInboxEntry = {
				id: claimed.id,
				source_site_id: claimed.source_site ?? "",
				kind: claimed.kind as RelayInboxEntry["kind"],
				ref_id: claimed.ref_id,
				stream_id: claimed.stream_id,
				idempotency_key: claimed.idempotency_key,
				payload: claimed.payload,
				expires_at: claimed.expires_at ?? new Date(Date.now() + 5 * 60 * 1000).toISOString(),
				received_at: claimed.received_at ?? claimed.created_at,
				processed: 0,
				trace_context: claimed.trace_context,
			};
			try {
				// dispatchActiveEntry is the shared core: it owns handler dispatch,
				// idempotency-cache fencing, error responses, and result correlation.
				// It PROPAGATES pre/post-dispatch infrastructure failures — handler
				// error-outcomes are still written and consumed inside it.
				// Expose the inference claim token: a launched stream takes ownership of
				// the row's acknowledgement, and handleInferencePart retires the whole
				// sibling set atomically before launch. Cleared after dispatch.
				if (isInferenceLaneKind(claimed.kind) && claimed.claim_token) {
					this.inflightInferenceClaimTokens.set(claimed.id, claimed.claim_token);
				}
				try {
					await this.dispatchDurableEntry(entry);
				} finally {
					this.inflightInferenceClaimTokens.delete(claimed.id);
				}
				// On multipart claim contention the handler releases this part for a later
				// tick. Leave it pending so a later claimant can finish the atomic consume.
				if (this.releasedPartIds.delete(claimed.id)) {
					continue;
				}
				// A launched inference owns this row's acknowledgement: its stream acks
				// the row after writing the terminal response, so a crash before then
				// leaves the row claimed for restart recovery instead of consumed.
				if (this.deferredInferenceAcks.delete(claimed.id)) {
					continue;
				}
				if (this.ownedExternalWakeAcks.delete(claimed.id)) {
					continue;
				}
				if (
					!claimed.claim_token ||
					(!acknowledgeDurableWork(this.db, claimed.id, claimed.claim_token) &&
						claimed.kind !== "inference_part")
				) {
					this.logger.warn("Lost durable relay claim before acknowledgement", {
						durableWorkId: claimed.id,
					});
				}
			} catch (error) {
				this.deferredInferenceAcks.delete(claimed.id);
				this.ownedExternalWakeAcks.delete(claimed.id);
				// A typed routing failure means the response (or intake forward) could not
				// be addressed — the target/requester no longer advertises capability.
				// Consuming the
				// row would strand the sender's awaiter silently; dead-letter it IMMEDIATELY
				// (workspool-redrivable) with the routing reason in last_error so an operator
				// sees it and the sender's timeout tells the truth. This is a terminal address
				// failure, not a transient infra blip, so it does not wait out the attempt budget.
				if (error instanceof RelayResponseRoutingError) {
					this.logger.error("Durable relay row unroutable; dead-lettering", {
						durableWorkId: claimed.id,
						kind: claimed.kind,
						streamId: claimed.stream_id,
						targetSiteId: error.targetSiteId,
						reason: error.reason,
					});
					deadLetterClaimedDurableWork(
						this.db,
						claimed.id,
						claimed.claim_token ?? "",
						error.message,
					);
					continue;
				}
				if (error instanceof IntakeAwaitingSyncError) {
					this.logger.info("[relay] Intake waits for its thread and message to sync", {
						durableWorkId: claimed.id,
						sourceSiteId: claimed.source_site,
					});
					const { missingIds } = error;
					this.settleIntake(claimed.id, () => {
						if (!parkIntakeAwaitingSync(this.db, claimed.id, claimed.claim_token ?? "")) return;
						this.rememberParkedIntake(claimed.id, missingIds);
						// The missing row may have landed between the check and the park.
						this.wakeParkedIntake([claimed.id]);
					});
					continue;
				}
				// Infrastructure failure: nothing was durably dispatched. Leave the row
				// `processing` (claim-owned) so boot recovery reclaims it — NO consume,
				// NO immediate dead-letter. Only after the attempt budget is exhausted
				// across successive reclaims do we token-fence it into a dead letter.
				// A platform message cannot wait for a restart: its row goes back to
				// `pending` with the attempt charged, and only that row waits (#1005).
				this.logger.error("Durable relay processing failed before dispatch completion", {
					error,
					durableWorkId: claimed.id,
					streamId: claimed.stream_id,
				});
				const spent = claimed.attempt_count >= DURABLE_RELAY_MAX_ATTEMPTS;
				const deadLetter = () =>
					deadLetterClaimedDurableWork(
						this.db,
						claimed.id,
						claimed.claim_token ?? "",
						String(error),
					);
				if (claimed.kind === "intake") {
					this.settleIntake(claimed.id, () => {
						if (spent) {
							deadLetter();
						} else if (
							releaseDurableWorkClaim(this.db, claimed.id, claimed.claim_token ?? "", true)
						) {
							this.intakeRetryAtMs.set(claimed.id, this.now() + INTAKE_RETRY_DELAY_MS);
						}
					});
				} else if (spent) deadLetter();
			}
		}
		if (includeKind(UNKNOWN_KIND_LANE_PROBE) && !this.remoteClaimsPaused) {
			this.rejectUnsupportedDurableKinds();
		}
	}

	/**
	 * Answer every pending peer request whose kind this build does not know (#745).
	 * A newer peer's relay kind would otherwise sit `pending` until its TTL while
	 * the requester waits out its whole deadline. Each row gets a non-retriable
	 * `unsupported_relay_kind` error naming this host and its version, and is
	 * dead-lettered on its first claim, so it never enters a retry cycle.
	 */
	private rejectUnsupportedDurableKinds(): void {
		for (;;) {
			const claimed = claimLocalDurableWorkOutsideKinds(this.db, this.siteId, KNOWN_DURABLE_KINDS);
			if (!claimed) return;
			const self = findHostNameAndVersionById(this.db, this.siteId);
			const message = `host ${self?.host_name ?? this.siteId} does not support relay kind ${claimed.kind} (version ${self?.version ?? "unknown"}); upgrade it`;
			this.logger.warn("Rejecting unsupported durable relay kind", {
				durableWorkId: claimed.id,
				kind: claimed.kind,
				sourceSite: claimed.source_site,
			});
			if (claimed.source_site) {
				// No `code` on the wire: requesters before 0.0.313 decode `code` as a
				// closed enum and would drop this reply, then wait out their deadline
				// (#756). `retriable: false` alone makes every requester stop.
				const errorResponse: ErrorPayload = {
					error: message,
					retriable: false,
				};
				try {
					this.writeResponse(
						{
							id: claimed.id,
							source_site_id: claimed.source_site,
							kind: claimed.kind as RelayInboxEntry["kind"],
							ref_id: claimed.ref_id,
							stream_id: claimed.stream_id,
							idempotency_key: claimed.idempotency_key,
							payload: claimed.payload,
							expires_at: claimed.expires_at ?? claimed.created_at,
							received_at: claimed.received_at ?? claimed.created_at,
							processed: 0,
							trace_context: claimed.trace_context,
						},
						"error",
						JSON.stringify(errorResponse),
					);
				} catch (error) {
					// An unaddressable requester still gets the row dead-lettered below.
					this.logger.warn("Unsupported-kind reply could not be routed", {
						durableWorkId: claimed.id,
						error,
					});
				}
			}
			deadLetterClaimedDurableWork(this.db, claimed.id, claimed.claim_token ?? "", message);
		}
	}

	/**
	 * Wrap {@link dispatchActiveEntry} in the same receive span the legacy
	 * `processEntry` opens, but WITHOUT its swallow: infrastructure failures
	 * propagate to the durable caller. Response/passive kinds never reach here
	 * (the registry filter in {@link processPendingDurableWork} excludes them).
	 */
	private async dispatchDurableEntry(entry: RelayInboxEntry): Promise<void> {
		const parentContext = extractTraceContext(parseTraceCarrier(entry.trace_context));
		const span = getTracer().startSpan(
			"relay.request.receive",
			{
				attributes: {
					"relay.kind": entry.kind,
					"relay.request.id": entry.id,
					"relay.source.site_id": entry.source_site_id,
					"relay.durable": true,
					...(entry.stream_id ? { "relay.stream.id": entry.stream_id } : {}),
				},
			},
			parentContext,
		);
		try {
			await context.with(trace.setSpan(parentContext, span), () =>
				this.dispatchActiveEntry(entry, span),
			);
		} finally {
			span.end();
		}
	}

	/**
	 * Dispatch core shared by the legacy and durable lanes. Handler-produced
	 * error responses are outcomes — written, cached, and marked processed here.
	 * Pre/post-dispatch INFRASTRUCTURE failures (a failed `writeResponse`, a
	 * malformed row that can't be adapted) propagate to the caller so the durable
	 * lane can keep the row `processing` instead of acking it consumed.
	 */
	private async dispatchActiveEntry(entry: RelayInboxEntry, receiveSpan: Span): Promise<void> {
		{
			// Authorization keys on the authenticated delivering peer, not on
			// entry.source_site_id (#50, R-SR1/R-SR2/R-SR7). The frame that produced
			// this inbox row was decoded under a keyring peer's per-peer key at the
			// transport boundary (or originated locally); its mere presence in the
			// inbox carries that delivery-time authentication. source_site_id is the
			// hub's attestation of origin, used only for response correlation and
			// audit. Re-gating on it here rejected hub-vouched spoke-to-spoke traffic
			// with "Unknown source site". See docs/design/specs/2026-06-02-spoke-relay-trust.md.

			// Step 2: Check expiry (AC9.2)
			const now = new Date();
			// A platform message still needs its turn: the sender dropped its copy when
			// this host accepted the row, so nobody else would run it (#995).
			if (entry.kind !== "intake" && new Date(entry.expires_at) < now) {
				// Expiry keeps its no-response semantics; log the last observable stage.
				if (entry.kind === "inference" || entry.kind === "inference_part") {
					this.logger.debug("[relay] Inference request expired before dispatch", {
						streamId: entry.stream_id,
						requestId: entry.ref_id ?? entry.id,
					});
				}
				return;
			}

			// Step 3: Check cancel (AC7.3)
			const clientToolCancelled =
				entry.kind === "client_tool" &&
				findClientToolCallByRelayRequest(this.db, entry.id) === null &&
				(this.pendingCancels.has(entry.id) ||
					hasDurableCancelForRequest(this.db, entry.id, this.siteId));
			if (
				clientToolCancelled ||
				(entry.kind !== "client_tool" && this.pendingCancels.has(entry.id)) ||
				(entry.kind === "inference" && hasDurableCancelForRequest(this.db, entry.id, this.siteId))
			) {
				// Skip execution; the durable lane acks the consumed row.
				this.pendingCancels.delete(entry.id);
				if (entry.kind === "inference" || entry.kind === "inference_part") {
					// #658: a request the requester cancelled before this host claimed it.
					this.logger.info("[relay] Inference request cancelled before dispatch", {
						streamId: entry.stream_id,
						requestId: entry.ref_id ?? entry.id,
					});
				}
				// #1089: a client call cancelled before it arrived is answered, never sent to the client.
				if (clientToolCancelled && entry.source_site_id) {
					this.relayClientCancelled(entry.id, entry.source_site_id, true);
				}
				return;
			}

			// Step 4: Idempotency check (AC5.1, AC5.3)
			if (entry.idempotency_key) {
				const cached = this.idempotencyCache.get(entry.idempotency_key);
				if (cached && cached.expiresAt > Date.now()) {
					// Cache hit - return cached response
					this.persistResponse(entry, "result", cached.response);
					return;
				}
				// Cache expired or not found, proceed with execution
				if (cached) {
					this.idempotencyCache.delete(entry.idempotency_key);
				}
			}

			// Step 5: Execute via typed handler map
			const executionStartTime = Date.now();
			let response: string | null;
			try {
				const handler = this.handlerMap[entry.kind as HandledRequestKind];
				if (!handler) {
					// Unknown relay kind at runtime (e.g., from a newer node version
					// during rolling upgrade). Log and skip.
					this.logger.warn("Unknown relay kind", { kind: entry.kind });
					return;
				}
				receiveSpan.addEvent("relay.handler.started");
				response = await handler(entry);
			} catch (executionError) {
				// PayloadParseError: handler already wrote error response and marked
				// processed — just record metrics and return.
				if (executionError instanceof PayloadParseError) {
					// Piece 13: a wake handled without a turn settles its claimed link, so the
					// notifications held for it are released now (a settled link is untouched).
					if (entry.kind === "notify_wakeup") {
						try {
							refuseClaimedExternalWakes(this.db, [entry.id], "handled without a turn");
						} catch (refuseError) {
							this.logger.error("Failed to settle a claimed external wake refused", {
								wakeId: entry.id,
								error: String(refuseError),
							});
						}
					}
					receiveSpan.setStatus({ code: SpanStatusCode.ERROR });
					return;
				}
				if (
					executionError instanceof RelayResponseRoutingError ||
					executionError instanceof IntakeAwaitingSyncError
				)
					throw executionError;
				// Step 5b: Handle execution errors
				receiveSpan.recordException(
					executionError instanceof Error ? executionError : new Error(String(executionError)),
				);
				receiveSpan.setStatus({
					code: SpanStatusCode.ERROR,
					message:
						executionError instanceof Error ? executionError.message : String(executionError),
				});
				// Nobody waits for an intake reply; the durable lane retries the row (#1001).
				if (entry.kind === "intake") throw executionError;
				receiveSpan.addEvent("relay.outcome", { "relay.outcome": "error" });
				const errorResponse: ErrorPayload = {
					error: String(executionError),
					retriable: true,
				};
				response = JSON.stringify(errorResponse);
				this.persistResponse(entry, "error", response);
				receiveSpan.addEvent("relay.response.enqueued", { "relay.response.kind": "error" });
				// Record relay cycle for error
				const executionMs = Date.now() - executionStartTime;
				try {
					recordRelayCycle(this.db, {
						direction: "inbound",
						peer_site_id: entry.source_site_id,
						kind: entry.kind,
						delivery_method: "sync",
						latency_ms: executionMs,
						expired: false,
						success: false,
					});
				} catch (error) {
					this.logger.warn("Failed to record relay metrics", {
						kind: entry.kind,
						direction: "inbound",
						error: error instanceof Error ? error.message : String(error),
					});
				}
				return;
			}

			// Step 6: Write response (null means handler already wrote chunks)
			if (response !== null) {
				this.persistResponse(entry, "result", response);
				receiveSpan.addEvent("relay.response.enqueued", { "relay.response.kind": "result" });
			}

			// Step 7: Cache result if idempotency key is set (AC5.1)
			if (entry.idempotency_key && response !== null) {
				this.idempotencyCache.set(entry.idempotency_key, {
					response,
					expiresAt: Date.now() + IDEMPOTENCY_TTL_MS,
				});
			}

			// Step 8: outcome recorded — the durable lane token-acks the consumed row.
			receiveSpan.addEvent("relay.outcome", { "relay.outcome": "processed" });
			receiveSpan.setStatus({ code: SpanStatusCode.OK });

			// Step 9: Record relay cycle metrics
			const executionMs = Date.now() - executionStartTime;
			try {
				recordRelayCycle(this.db, {
					direction: "inbound",
					peer_site_id: entry.source_site_id,
					kind: entry.kind,
					delivery_method: "sync",
					latency_ms: executionMs,
					expired: false,
					success: true,
				});
			} catch (error) {
				this.logger.warn("Failed to record relay metrics", {
					kind: entry.kind,
					direction: "inbound",
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
	}

	// --- Handler helpers ---

	/**
	 * Common parse-then-execute pattern for simple request kinds.
	 * Parses the payload, logs and returns an error response on failure,
	 * or calls the executor and returns its result.
	 */
	private async handleParsedPayload(
		entry: RelayInboxEntry,
		// biome-ignore lint/suspicious/noExplicitAny: parse functions have varying signatures
		parseFn: (payload: string, label: string) => { ok: boolean; value?: any; error?: string },
		executor: (parsed: unknown) => Promise<string | null>,
	): Promise<string | null> {
		const payloadResult = parseFn(entry.payload, entry.kind);
		if (!payloadResult.ok) {
			this.logger.error("Invalid relay payload", {
				kind: entry.kind,
				error: payloadResult.error,
				entryId: entry.id,
			});
			this.writeResponse(
				entry,
				"error",
				JSON.stringify({ error: `Invalid payload: ${payloadResult.error}`, retriable: false }),
			);
			// The durable lane token-acks the consumed row after this error outcome.
			throw new PayloadParseError();
		}
		return executor(payloadResult.value);
	}

	private async handleInference(
		entry: RelayInboxEntry,
		owner: InferenceClaimOwner | null,
	): Promise<null> {
		const payloadResult = parseJsonSafe(inferenceRequestPayloadSchema, entry.payload, entry.kind);
		if (!payloadResult.ok) {
			return this.rejectInferenceRequest(entry, "Invalid inference request payload");
		}
		this.requireInferenceResponseRoute(entry.source_site_id);
		this.logger.debug("[relay] Inference request validated", {
			streamId: entry.stream_id,
			requestId: entry.id,
			sourceSiteId: entry.source_site_id,
		});
		// The stream runs detached so the inference lane is never blocked on it.
		// The request row stays claimed until the stream has written its terminal
		// response; only then is it acknowledged (or dead-lettered when no response
		// could be written). The lane skips its own ack for an owned row.
		if (owner) this.deferredInferenceAcks.add(owner.id);
		this.executeInference(entry, payloadResult.value as InferenceRequestPayload).then(
			() => {
				if (owner) this.settleDeferredInferenceAck(owner, null);
			},
			(err) => {
				this.logger.error("executeInference failed", {
					errorClass: err instanceof Error ? err.name : "unknown",
					entryId: entry.id,
					streamId: entry.stream_id,
				});
				if (owner) this.settleDeferredInferenceAck(owner, err);
			},
		);
		return null;
	}

	private inferenceClaimOwner(id: string): InferenceClaimOwner | null {
		const token = this.inflightInferenceClaimTokens.get(id);
		return token ? { id, token } : null;
	}

	/**
	 * While draining (#1075), claim the oldest pending peer `inference` row whose
	 * caller waits out a restart. A row from an older or unknown caller is left
	 * pending for the respawned daemon and remembered, so later ticks skip it
	 * without looking it up again.
	 */
	private claimDrainRefusableInference(): DurableWorkRow | null {
		for (const row of listPendingDurableWorkForTarget(
			this.db,
			this.siteId,
			"inference",
			this.drainHeldIds,
		)) {
			if (!callerWaitsForRestart(this.db, row.source_site)) {
				this.drainHeldIds.add(row.id);
				continue;
			}
			const [claimed] = claimDurableWorkByIds(this.db, [row.id], this.siteId);
			if (claimed) return claimed;
		}
		return null;
	}

	/** Answer a claimed request with the retriable shutdown error and retire it. */
	private refuseDrainingInference(row: DurableWorkRow): void {
		const token = row.claim_token ?? "";
		const sourceSite = row.source_site;
		try {
			if (!sourceSite) {
				deadLetterClaimedDurableWork(
					this.db,
					row.id,
					token,
					`durable ${row.kind} row missing source_site; response cannot be addressed`,
				);
				return;
			}
			const errorResponse: ErrorPayload = { error: EXECUTOR_SHUTDOWN_ERROR, retriable: true };
			const response = this.db
				.transaction(() => {
					const written = this.writeResponse(
						{
							id: row.id,
							source_site_id: sourceSite,
							kind: "inference",
							ref_id: row.ref_id,
							stream_id: row.stream_id,
							idempotency_key: row.idempotency_key,
							payload: row.payload,
							expires_at: row.expires_at ?? row.created_at,
							received_at: row.received_at ?? row.created_at,
							processed: 0,
							trace_context: row.trace_context,
						},
						"error",
						JSON.stringify(errorResponse),
					);
					if (!acknowledgeDurableWork(this.db, row.id, token)) {
						throw new Error("Draining inference claim is no longer live");
					}
					return written;
				})
				.immediate();
			if (response) emitDurableWorkWritten([response]);
			this.logger.info("[relay] Refused inference while draining for a restart", {
				durableWorkId: row.id,
				streamId: row.stream_id,
				sourceSiteId: sourceSite,
			});
		} catch (error) {
			if (error instanceof RelayResponseRoutingError) {
				deadLetterClaimedDurableWork(this.db, row.id, token, String(error));
				return;
			}
			// Leave the request for the respawned daemon rather than losing it.
			releaseDurableWorkClaim(this.db, row.id, token);
			this.drainHeldIds.add(row.id);
			this.logger.warn("[relay] Could not refuse inference while draining; holding it", {
				durableWorkId: row.id,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	/**
	 * Retire a launched inference's request row. A stream that wrote its terminal
	 * response acknowledges the row; one whose response could not be written
	 * dead-letters it, so the failure stays visible and redrivable instead of
	 * being consumed silently.
	 */
	private settleDeferredInferenceAck(owner: InferenceClaimOwner, failure: unknown): void {
		try {
			if (failure === null) {
				if (!acknowledgeDurableWork(this.db, owner.id, owner.token)) {
					this.logger.warn("Lost durable inference claim before acknowledgement", {
						durableWorkId: owner.id,
					});
				}
				return;
			}
			deadLetterClaimedDurableWork(
				this.db,
				owner.id,
				owner.token,
				`inference response could not be written: ${failure instanceof Error ? failure.message : String(failure)}`,
			);
		} catch (error) {
			this.logger.warn("Failed to settle durable inference claim", {
				durableWorkId: owner.id,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	/**
	 * Recover inference claims left by a previous process. A multipart row
	 * whose recorded dispatch claim is still the live generation has not crossed
	 * the launch fence; release it so assembly can finish. Every other claim
	 * (retained for execution, single-row, or claimed by a build that did not
	 * record launch state) is answered with a retriable error, never replayed.
	 */
	private recoverInterruptedInference(): void {
		let rows: ReturnType<typeof listProcessingDurableWorkByKinds>;
		try {
			rows = listProcessingDurableWorkByKinds(
				this.db,
				this.siteId === LOCAL_WORK_TARGET ? [this.siteId] : [this.siteId, LOCAL_WORK_TARGET],
				DEFERRED_ACK_KINDS,
				new Date().toISOString(),
			);
		} catch (error) {
			this.logger.error("Interrupted inference recovery scan failed", { error });
			return;
		}
		for (const row of rows) {
			// A row this instance still owns is a live stream, not an abandoned one.
			if (this.deferredInferenceAcks.has(row.id) || this.inflightInferenceClaimTokens.has(row.id)) {
				continue;
			}
			const token = row.claim_token ?? "";
			const requestId = row.kind === "inference_part" ? (row.ref_id ?? row.id) : row.id;
			try {
				if (
					row.kind === "inference_part" &&
					row.claim_token !== null &&
					row.dispatch_claim_token === row.claim_token &&
					row.retained_claim_token !== row.claim_token
				) {
					releaseDurableWorkClaim(this.db, row.id, token);
					continue;
				}
				if (!row.source_site) {
					deadLetterClaimedDurableWork(
						this.db,
						row.id,
						token,
						`durable ${row.kind} row missing source_site; response cannot be addressed`,
					);
					continue;
				}
				const errorResponse: ErrorPayload = { error: EXECUTOR_RESTARTED_ERROR, retriable: true };
				const sourceSite = row.source_site;
				const response = this.db
					.transaction(() => {
						const written = this.writeResponse(
							{
								id: requestId,
								source_site_id: sourceSite,
								kind: row.kind as RelayInboxEntry["kind"],
								ref_id: row.ref_id,
								stream_id: row.stream_id,
								idempotency_key: row.idempotency_key,
								payload: row.payload,
								expires_at: row.expires_at ?? row.created_at,
								received_at: row.received_at ?? row.created_at,
								processed: 0,
								trace_context: row.trace_context,
							},
							"error",
							JSON.stringify(errorResponse),
						);
						if (!acknowledgeDurableWork(this.db, row.id, token)) {
							throw new Error("Interrupted inference claim is no longer live");
						}
						if (row.kind === "inference_part") this.retireAnsweredInferenceParts(row, requestId);
						return written;
					})
					.immediate();
				if (row.kind === "inference_part") {
					this.completedInferenceParts.add(
						requestId,
						this.dedupeExpiryMs(row.expires_at ?? row.created_at),
					);
				}
				if (response) emitDurableWorkWritten([response]);
				this.logger.warn("[relay] Answered inference interrupted by executor restart", {
					durableWorkId: row.id,
					requestId,
					streamId: row.stream_id,
					sourceSiteId: row.source_site,
				});
			} catch (error) {
				if (error instanceof RelayResponseRoutingError) {
					deadLetterClaimedDurableWork(this.db, row.id, token, String(error));
					continue;
				}
				this.logger.error("Interrupted inference recovery failed", {
					durableWorkId: row.id,
					error,
				});
			}
		}
	}

	/**
	 * Retire pending siblings in the same transaction as the recovery error and
	 * acknowledgement. A sibling another owner holds is left alone; after commit
	 * the in-memory completion fence covers this process.
	 */
	private retireAnsweredInferenceParts(row: DurableWorkRow, requestId: string): void {
		if (!row.stream_id) return;
		const byTarget = new Map<string, string[]>();
		for (const sibling of readDurablePartsByStreamId(
			this.db,
			row.stream_id,
			this.siteId,
			"inference_part",
		)) {
			if (sibling.claim_state !== "pending" || sibling.ref_id !== requestId) continue;
			const ids = byTarget.get(sibling.target_site_id) ?? [];
			ids.push(sibling.id);
			byTarget.set(sibling.target_site_id, ids);
		}
		for (const [target, ids] of byTarget) {
			if (!claimAndConsumeDurableWorkByIds(this.db, ids, target, new Map())) {
				throw new Error("Could not retire interrupted inference siblings");
			}
		}
	}

	private dedupeExpiryMs(expiresAt: string): number {
		const ms = Date.parse(expiresAt);
		return Number.isFinite(ms) ? ms : Date.now() + IDEMPOTENCY_TTL_MS;
	}

	// If the return path cannot carry even an error, leave this request in the
	// durable lane's correlated dead letter instead of consuming it silently.
	private requireInferenceResponseRoute(targetSiteId: string): void {
		if (targetSiteId === this.siteId) return;
		if (
			!shouldRouteRelayDurable(this.db, {
				targetSiteId,
				localSiteId: this.siteId,
				topologyRole: this.appCtx ? resolveTopologyRole(this.appCtx.optionalConfig) : undefined,
			})
		) {
			throw new RelayResponseRoutingError(
				targetSiteId,
				`inference response target ${targetSiteId} does not advertise work_spool_capable; no legacy fallback after release N+1 (stale hosts snapshot or version-skewed peer)`,
			);
		}
	}

	private rejectInferenceRequest(entry: RelayInboxEntry, reason: string): never {
		this.logger.warn("[relay] Inference rejected before execution", {
			kind: entry.kind,
			streamId: entry.stream_id,
			requestId: entry.id,
			sourceSiteId: entry.source_site_id,
			reason,
		});
		this.writeResponse(
			entry,
			"error",
			JSON.stringify({
				error: `${reason}${entry.stream_id ? ` (stream ${entry.stream_id})` : ""}`,
				retriable: false,
			} satisfies ErrorPayload),
		);
		throw new PayloadParseError();
	}

	private async handleInferencePart(entry: RelayInboxEntry): Promise<null> {
		// Use the logical request ID for a rejection as well as a successful reassembly.
		// Siblings reporting the same failure dedup at the response fence.
		const request = { ...entry, id: entry.ref_id ?? entry.id };
		const parsed = parseJsonSafe(inferenceRequestPartPayloadSchema, entry.payload, entry.kind);
		if (!parsed.ok || !entry.ref_id) {
			return this.rejectInferenceRequest(
				request,
				"Invalid multipart inference payload or missing ref_id",
			);
		}
		const part = parsed.value as InferenceRequestPart;
		if (part.request_id !== entry.ref_id) {
			return this.rejectInferenceRequest(request, "Multipart request_id/ref_id mismatch");
		}
		if (this.completedInferenceParts.has(part.request_id)) return null;

		// Multipart inference rides the durable spool: the parts are durable_work
		// `inference_part` REQUEST rows keyed by stream_id (set by the requester in
		// relay-stream$; ref_id carries the logical request_id). Read them by
		// stream_id through a request-kind reader — readDurableResponsesByStreamId
		// filters RELAY_RESPONSE_KINDS and can never see request rows. Assemble in
		// receive order.
		if (!entry.stream_id)
			return this.rejectInferenceRequest(request, "Multipart inference part missing stream_id");
		// A part can arrive on its own and be acknowledged before siblings land.
		// Read those staged bytes back, without trying to claim or consume them again.
		const rows = readDurablePartsByStreamId(
			this.db,
			entry.stream_id,
			this.siteId,
			"inference_part",
			true,
		);
		const assembler = new InferenceRequestPartAssembler();
		let serialized: string | null = null;
		for (const row of rows) {
			if (
				row.source_site !== entry.source_site_id ||
				row.ref_id !== part.request_id ||
				row.expires_at !== entry.expires_at
			) {
				return this.rejectInferenceRequest(
					request,
					"Conflicting multipart inference request envelope",
				);
			}
			const rowPart = parseJsonSafe(inferenceRequestPartPayloadSchema, row.payload, row.kind);
			if (!rowPart.ok || rowPart.value.request_id !== part.request_id) {
				return this.rejectInferenceRequest(request, "Invalid multipart inference payload");
			}
			try {
				const completed = assembler.add(rowPart.value);
				if (completed !== null) serialized = completed;
			} catch {
				return this.rejectInferenceRequest(request, "Invalid multipart inference assembly");
			}
		}
		// A cancel acknowledged before a restart survives only as its durable row.
		if (
			serialized === null ||
			this.pendingCancels.has(part.request_id) ||
			hasDurableCancelForRequest(this.db, part.request_id, this.siteId)
		)
			return null;
		this.requireInferenceResponseRoute(entry.source_site_id);

		// Consume the remaining live fragments atomically before launch, keeping the
		// current fragment claimed: the launched stream acknowledges it after its
		// terminal response, so a restart before then answers the request instead
		// of losing it. A restart can reread staged bytes but cannot relaunch.
		const allIds = rows.filter((row) => row.claim_state !== "consumed").map((row) => row.id);
		const target = rows.find((row) => row.id === entry.id)?.target_site_id ?? this.siteId;
		const consumed = this.consumeInferenceParts(allIds, target, entry.id);
		if (!consumed) {
			// Leave this fragment claimable if another owner held a sibling. The
			// winning claimant must consume all remaining live fragments before launch.
			const currentToken = this.inflightInferenceClaimTokens.get(entry.id);
			if (currentToken) {
				releaseDurableWorkClaim(this.db, entry.id, currentToken);
				this.releasedPartIds.add(entry.id);
			}
			return null;
		}

		this.completedInferenceParts.add(part.request_id, this.dedupeExpiryMs(entry.expires_at));
		const synthetic: RelayInboxEntry = {
			...entry,
			id: part.request_id,
			kind: "inference",
			ref_id: null,
			idempotency_key: null,
			payload: serialized,
		};
		await this.handleInference(synthetic, this.inferenceClaimOwner(entry.id));
		return null;
	}

	/**
	 * Consume the remaining live fragments in one transaction. The current
	 * fragment already has a claim token; claim the pending siblings and fence
	 * every acknowledgement. The current fragment (`retainId`) stays claimed for
	 * the launched stream to acknowledge. On contention, roll back the whole set.
	 */
	private consumeInferenceParts(
		allIds: readonly string[],
		target: string,
		retainId: string,
	): boolean {
		if (allIds.length === 0) return false;
		// The current part is already `processing` under a token the durable lane exposed via
		// inflightInferenceClaimTokens; hand it in as pre-claimed so the repository verifies it
		// under that live generation instead of trying (and failing) to re-claim it from
		// `pending`. Every other id is a `pending` sibling the repository claims itself.
		const preClaimed = new Map<string, string>();
		for (const [id, token] of this.inflightInferenceClaimTokens) {
			if (allIds.includes(id)) preClaimed.set(id, token);
		}
		const retain = new Set(preClaimed.has(retainId) ? [retainId] : []);
		return claimAndConsumeDurableWorkByIds(this.db, allIds, target, preClaimed, retain);
	}

	private async handleIntake(entry: RelayInboxEntry): Promise<null> {
		const payloadResult = parseJsonSafe(intakePayloadSchema, entry.payload, entry.kind);
		if (!payloadResult.ok) {
			this.logger.error("Invalid relay payload", {
				kind: entry.kind,
				error: payloadResult.error,
				entryId: entry.id,
			});
			throw new PayloadParseError();
		}
		const payload = payloadResult.value;
		this.logger.info("[relay] Intake received", {
			platform: payload.platform,
			threadId: payload.thread_id,
			messageId: payload.message_id,
			source: entry.source_site_id,
		});
		// A copy without its message row yet is dated by its own deadline.
		const storedAt = findMessageById(this.db, payload.message_id)?.created_at;
		const sentAtMs = storedAt
			? Date.parse(storedAt)
			: Date.parse(entry.expires_at) - INTAKE_RELAY_TIMEOUT_MS;
		if (sentAtMs < this.now() - INTAKE_MAX_AGE_MS) {
			this.logger.warn("[relay] Intake too old to answer, message kept in the thread", {
				threadId: payload.thread_id,
				messageId: payload.message_id,
				sentAt: new Date(sentAtMs).toISOString(),
			});
			return null;
		}
		// Same key the leading spoke fenced on: handle-scoped when the payload names
		// an owner-specific handle, so two subscribers to one event both pass.
		const idempotencyKey = payload.handle_id
			? `intake:${payload.platform}:${payload.handle_id}:${payload.platform_event_id}`
			: `intake:${payload.platform}:${payload.platform_event_id}`;

		// Dedup: check idempotency cache
		const cached = this.idempotencyCache.get(idempotencyKey);
		if (cached && cached.expiresAt > Date.now()) {
			return null; // Duplicate — silently discard
		}
		// Set only once the message is queued or forwarded, so a failed try can run again.
		const markHandled = () =>
			this.idempotencyCache.set(idempotencyKey, {
				response: "",
				expiresAt: Date.now() + IDEMPOTENCY_TTL_MS,
			});

		// A forwarded row runs where it lands. Selecting again could send it back to a
		// host that has already seen this key and would discard it (#995).
		const forwardKey = `forward:${idempotencyKey}`;
		// Platform affinity is handled inside selectIntakeHost (Tier 0)
		const targetSiteId =
			entry.idempotency_key === forwardKey
				? this.siteId
				: this.selectIntakeHost(
						payload.thread_id,
						payload.platform ?? undefined,
						this.justConnectedSender(entry),
					);

		this.logger.info("[relay] Intake routed", {
			platform: payload.platform,
			threadId: payload.thread_id,
			targetSiteId,
			isLocal: targetSiteId === this.siteId,
		});

		// Single delegation path (R-UD1): the selected host runs the agent loop
		// LOCALLY — it producer-assembles from its own authoritative state and
		// relays only the inference (and any tool calls) outward. There is no
		// whole-loop `process` delegation and no consumer that re-assembles from
		// an un-synced replica. When the selected host is remote, forward the
		// SAME `intake` entry to it; that host re-runs selectIntakeHost, selects
		// itself, and runs the loop locally. Affinity (platform-connector host)
		// is an optimization the selector applies, never a correctness gate
		// (R-UD12). See docs/design/specs/2026-06-29-unified-delegation.md.
		if (targetSiteId !== this.siteId) {
			// The forward needs its own key: the row being handled still holds the
			// original one, and the (kind, key) fence would swallow the forward. This
			// host is its source, also when the target is where the intake came from.
			const routed = routeRelayRequest(this.db, {
				targetSiteId,
				sourceSiteId: this.siteId,
				kind: "intake",
				payload: entry.payload,
				timeoutMs: INTAKE_RELAY_TIMEOUT_MS,
				refId: entry.id,
				idempotencyKey: forwardKey,
				traceContext: serializeRelayTraceCarrier(injectTraceContext()) ?? undefined,
				topologyRole: this.appCtx ? resolveTopologyRole(this.appCtx.optionalConfig) : undefined,
			});
			if (routed.path !== "error") {
				markHandled();
				return null;
			}
			// Affinity is an optimization (R-UD12), so a refused forward runs here.
			this.logger.warn("[relay] Intake forward refused, running here", {
				threadId: payload.thread_id,
				targetSiteId,
				reason: routed.reason,
			});
		}
		if (this.modelRouter && this.appCtx) {
			// The spool usually overtakes the changelog: the leader stores the relay row
			// first. A turn now would miss the message, or not start at all.
			const missingIds = [
				...(storedAt === undefined ? [payload.message_id] : []),
				...(findThreadIdById(this.db, payload.thread_id) ? [] : [payload.thread_id]),
			];
			if (missingIds.length > 0) throw new IntakeAwaitingSyncError(missingIds);
			this.queueIntakeMessage(payload.thread_id, payload.message_id);
		}
		markHandled();
		this.startIntakeTurn(payload);

		return null;
	}

	/** Queue only what runLocalThreadLoop will claim; it refuses other threads. */
	private queueIntakeMessage(threadId: string, messageId: string): void {
		if (this.threadExecutor && findLiveThreadById(this.db, threadId)?.agent_id === null) {
			enqueueMessage(this.db, messageId, threadId);
		}
	}

	private startIntakeTurn(payload: {
		platform: string;
		thread_id: string;
		message_id: string;
	}): void {
		this.runLocalThreadLoop({
			threadId: payload.thread_id,
			messageId: payload.message_id,
			userId: `platform:${payload.platform}`,
			platform: payload.platform,
		}).catch((err) => {
			this.logger.error("Local intake loop failed", {
				error: err,
				threadId: payload.thread_id,
			});
		});
	}

	/**
	 * End an `intake` claim. A row left `processing` waits for its deadline or a restart,
	 * so a write that fails is kept and tried again on the next pass (#1005). Each write
	 * is fenced by the claim token: it does nothing once another path ended the claim.
	 */
	private settleIntake(workId: string, settle: () => void): void {
		try {
			settle();
		} catch (error) {
			this.logger.warn("[relay] Intake row not updated, trying again", {
				error,
				durableWorkId: workId,
			});
			this.unsettledIntake.set(workId, settle);
		}
	}

	private retryUnsettledIntake(): void {
		for (const [workId, settle] of this.unsettledIntake) {
			try {
				settle();
				this.unsettledIntake.delete(workId);
			} catch {
				// Logged when it first failed; the next pass tries again.
			}
		}
	}

	/** The failed rows that may not be claimed yet. */
	private delayedIntake(): string[] {
		for (const [workId, retryAtMs] of this.intakeRetryAtMs) {
			if (retryAtMs <= this.now()) this.intakeRetryAtMs.delete(workId);
		}
		return [...this.intakeRetryAtMs.keys()];
	}

	private rememberParkedIntake(workId: string, missingIds: readonly string[]): void {
		for (const missingId of missingIds) {
			const parked = this.parkedIntake.get(missingId) ?? new Map<string, number>();
			this.parkedIntake.set(missingId, parked.set(workId, this.now()));
		}
	}

	/** The parked rows that lacked the row this change wrote: one primary-key read. */
	private takeParkedIntakeFor(hlc: string): string[] {
		try {
			const rowId = findChangeLogEntryByHlc<{ row_id: string }>(this.db, hlc)?.row_id;
			const parked = rowId === undefined ? undefined : this.parkedIntake.get(rowId);
			if (rowId === undefined || !parked) return [];
			this.parkedIntake.delete(rowId);
			return [...parked.keys()];
		} catch (error) {
			this.logger.warn("[relay] Parked intake lookup failed", { error });
			return [];
		}
	}

	/**
	 * Hand parked rows back to the main lane once their thread and message are both
	 * here (#1001). They are claimed like new rows, so the age limit and the message's
	 * dispatch fence still apply. {@link recoverUndeliveredIntake} covers what this
	 * misses: rows parked before a restart, and rows synced without a change event.
	 */
	private wakeParkedIntake(workIds: string[]): void {
		try {
			const reopened = reopenIntakeAwaitingSync(
				this.db,
				workIds,
				new Date(this.now()).toISOString(),
			);
			if (reopened === 0) return;
			this.intakeWakes += reopened;
			this.eventBus.emit("relay:inbox", { kind: "intake" });
		} catch (error) {
			this.logger.warn("[relay] Parked intake wake failed", { error });
		}
	}

	/** Forget rows whose message is too old by now to get a turn. */
	private forgetOldParkedIntake(): void {
		const oldest = this.now() - INTAKE_MAX_AGE_MS;
		for (const [missingId, parked] of this.parkedIntake) {
			for (const [workId, parkedAtMs] of parked) {
				if (parkedAtMs < oldest) parked.delete(workId);
			}
			if (parked.size === 0) this.parkedIntake.delete(missingId);
		}
	}

	/**
	 * Run platform messages here whose relay expired or was never acknowledged
	 * (#995). The message is already in the thread, and the dispatch fence on its
	 * id keeps a message this host has already run from running again. Taking the
	 * row and queueing its message commit together, so a crash between them cannot
	 * lose the turn: boot recovery runs what is queued.
	 */
	private recoverUndeliveredIntake(now: Date): void {
		if (this.remoteClaimsPaused || !this.modelRouter || !this.appCtx) return;
		const take = this.db.transaction(() => {
			const payloads = [];
			const rows = takeUndeliveredIntake(
				this.db,
				"relay failed: run on the sending host",
				new Date(now.getTime() - INTAKE_MAX_AGE_MS).toISOString(),
				now.toISOString(),
			);
			for (const row of rows) {
				const parsed = parseJsonSafe(intakePayloadSchema, row.payload, row.kind);
				if (!parsed.ok) {
					this.logger.error("Invalid relay payload", {
						kind: row.kind,
						error: parsed.error,
						entryId: row.id,
					});
					continue;
				}
				const { thread_id: threadId, message_id: messageId } = parsed.value;
				this.logger.warn("[relay] Intake relay failed, running here", {
					threadId,
					targetSiteId: row.target_site_id,
				});
				this.queueIntakeMessage(threadId, messageId);
				payloads.push(parsed.value);
			}
			return payloads;
		});
		for (const payload of take.immediate()) this.startIntakeTurn(payload);
	}

	/**
	 * Receiving side of a routed notify/introspect wakeup (#91 under unified
	 * delegation). The sender resolved THIS host as the holder of the thread's
	 * live WS session and shipped the notification payload here instead of
	 * enqueueing into its own local dispatch spool — so exactly one host wakes
	 * the thread, beside its session. Delivery is UNCONDITIONAL (no re-routing):
	 * a session row churning mid-flight must not ping-pong the wakeup between
	 * hosts. Worst case (session died in flight) the wakeup runs where the
	 * session was last seen — the pre-#91 behavior for a just-dropped client.
	 */
	private async handleNotifyWakeup(entry: RelayInboxEntry): Promise<null> {
		const classified = parseNotifyWakeup(entry.payload);
		// #1085 piece 14d (R-ET36, R-ET37): a route host returning an external turn's work.
		if (classified.form === "continuation-invalid") {
			this.logger.warn("[relay] External continuation refused: invalid", {
				entryId: entry.id,
				error: classified.error,
			});
			throw new PayloadParseError();
		}
		if (classified.form === "continuation") {
			const wake = classified.value;
			const taken = acceptExternalWakeContinuation(
				this.db,
				this.siteId,
				entry.source_site_id || null,
				wake,
			);
			// M2: a redelivered continuation whose acceptance committed before its notification
			// was queued queues it now; the same key makes a repeat add nothing.
			if (!taken.accepted && taken.redeliver !== true) {
				this.logger.warn("[relay] External continuation refused", {
					entryId: entry.id,
					wakeId: wake.wake_id,
					source: entry.source_site_id,
					reason: taken.reason,
				});
				throw new PayloadParseError();
			}
			deliverNotificationWakeup(this.db, this.eventBus, {
				thread_id: wake.thread_id,
				payload: {
					kind: "external_turn_continuation",
					continues: wake.continues,
					wake_id: wake.wake_id,
				},
				idempotency_key: `continuation:${wake.wake_id}`,
			});
			return null;
		}
		if (classified.form === "external" || classified.form === "external-invalid") {
			// Piece 13 step 3: the claim wrote this wake's link. A repeat (boot recovery,
			// a hub resend after the inbox row was pruned, a redrive) never starts a second
			// turn. A settled link sends its recorded answer again. An open link whose turn
			// is still running is consumed silently: the real outcome follows. An open link
			// whose turn record already ended is settled from that record. A claimed link
			// proves no turn was committed, so it is handled as a first claim below.
			// Step 7 (decision): a stop recorded before this wake arrived by a host other than the
			// wake's own source is void; the wake is handled as a first claim. Logged without text.
			const voided = reclaimExternalWakeStoppedByOtherHost(
				this.db,
				entry.id,
				entry.source_site_id || null,
			);
			if (voided) {
				this.logger.warn("[relay] External wake stop from a host that did not start it, ignored", {
					wakeId: entry.id,
					source: entry.source_site_id,
					stopSenders: voided.stopSenders,
				});
			}
			const link = readExternalWakeTurn(this.db, entry.id);
			// #1085 R-ET180, R-ET192: a voided wake never starts; every copy, from any host, gets
			// the refusal kept on its link.
			if (
				link &&
				(link.state === "refused" || link.state === "finished" || link.state === "voided")
			) {
				const recorded = parseExternalWakeOutcome(link);
				if (!recorded) {
					// A settled link is never refused again; an unreadable answer is not resent.
					this.logger.error("[relay] Repeated external wake has an unreadable recorded outcome", {
						entryId: entry.id,
						state: link.state,
					});
					throw new PayloadParseError();
				}
				this.logger.info("[relay] Repeated external wake answered from its link", {
					entryId: entry.id,
					state: link.state,
				});
				this.resendRecordedExternalAnswer(entry, recorded);
				throw new PayloadParseError();
			}
			if (link?.state === "open") {
				const answered = this.settleEndedExternalWakeLink(entry, link.turn_id);
				this.logger.info("[relay] Repeated external wake for an open turn", {
					entryId: entry.id,
					answered: answered !== null,
				});
				throw new PayloadParseError();
			}
			// R-ET76: an incomplete external wake is refused, never defaulted. A complete one is
			// refused too until this host has an external-turn provider, so it can never start
			// a native turn by accident. Either way the sender learns it was not accepted.
			// Step 4 (D7): a wake whose erasure arrived before it is refused as erased.
			const erased = externalWakeSourcesErased(this.db, entry.payload);
			// Step 5: agent, thread and history checks, before the unsupported refusal.
			// #1085 R-ET177, R-ET193: another wake of the same task, from any host, is claimed or
			// has an open turn here. Refused as `task_wake_live`: the starting host gives its run
			// up and never redirects it.
			const otherTaskWake =
				!erased && classified.form === "external" && classified.value.task_id
					? findOtherLiveTaskWake(this.db, classified.value.task_id, entry.id)
					: null;
			// #1085 R-ET215: a wake of a task soft-deleted here is refused, so removing the task's
			// void rows with it can never let a later copy of a voided wake start (R-ET192).
			const taskDeleted =
				!erased &&
				classified.form === "external" &&
				classified.value.task_id !== undefined &&
				classified.value.task_id !== null &&
				isExternalWakeTaskDeleted(this.db, classified.value.task_id);
			const check = taskDeleted
				? {
						error: "external wake refused: its task was deleted on this host",
						reason: EXTERNAL_WAKE_TASK_DELETED_REASON,
					}
				: otherTaskWake
					? {
							error: "external wake refused: another wake of this task is live here",
							reason: EXTERNAL_WAKE_TASK_LIVE_REASON,
						}
					: !erased && classified.form === "external"
						? checkExternalWake(this.db, classified.value, this.logger)
						: null;
			// #1085 piece 14f: a wake that passed every check goes to this host's provider, with
			// the claim that lets openExternalTurn acknowledge it. No answer is written here.
			const provider = this.externalTurnProvider;
			const accepted = provider && !erased && !check && classified.form === "external";
			const claimToken = accepted
				? this.db
						.query<{ claim_token: string | null }, [string]>(
							"SELECT claim_token FROM durable_work WHERE id = ? AND claim_state = 'processing'",
						)
						.get(entry.id)?.claim_token
				: null;
			if (accepted && claimToken) {
				this.startExternalTurn(provider, entry, classified.value, claimToken);
				return null;
			}
			const error = erased
				? "external wake refused: its text was erased"
				: check
					? check.error
					: accepted
						? // Guards the legacy lane: a row accepted without a processing claim here.
							"external wake refused: its work is not claimed on this host"
						: classified.form === "external"
							? "external wake unsupported: no external-turn provider on this host"
							: `external wake refused: ${classified.error}`;
			this.logger.warn("[relay] External wake refused", { entryId: entry.id, error });
			const body = {
				error,
				retriable: false,
				code: "external_wake_refused",
				...(erased && { reason: EXTERNAL_WAKE_ERASED_REASON }),
				...(check?.reason && { reason: check.reason }),
			};
			// The refusal and the link's record of it commit together, so a repeat sends it again.
			// A link that cannot take the refusal (gone, or no longer claimed) gets no reply.
			// Step 6: answerExternalWake writes the single answer with the long external expiry.
			const refused = withTx(
				this.db,
				() => {
					const answered = answerExternalWake(this.db, {
						wakeId: entry.id,
						state: "refused",
						outcome: { kind: "error", body },
						siteId: this.siteId,
						write: this.externalAnswerWriter(entry),
					});
					// Step 5: a (late resend of an) erased or stale wake keeps no text here.
					if (answered && (erased || check?.reason === EXTERNAL_WAKE_STALE_REASON))
						stubExternalWakeText(this.db, entry.id);
					return answered;
				},
				{ immediate: true },
			);
			if (refused?.reply) emitDurableWorkWritten([refused.reply]);
			else if (!refused)
				this.logger.warn("[relay] External wake refusal not recorded: link not claimed", {
					entryId: entry.id,
				});
			throw new PayloadParseError();
		}
		const payloadResult = parseJsonSafe(notifyWakeupPayloadSchema, entry.payload, entry.kind);
		if (!payloadResult.ok) {
			this.logger.error("Invalid relay payload", {
				kind: entry.kind,
				error: payloadResult.error,
				entryId: entry.id,
			});
			throw new PayloadParseError();
		}
		const payload = payloadResult.value;
		// Piece 13 (R-ET74): while an external turn holds this thread here, the notification is
		// queued held for it by enqueueNotification (inside deliverNotificationWakeup) and
		// starts no native turn beside it; once the turn ends it is ordinary work (R-ET157).
		this.logger.info("[relay] Notify wakeup received", {
			threadId: payload.thread_id,
			sourceSiteId: entry.source_site_id,
		});
		if (
			payload.payload &&
			(await this.steerRunningExternalTurn(entry, payload.thread_id, payload.payload))
		)
			return null;
		deliverNotificationWakeup(this.db, this.eventBus, {
			thread_id: payload.thread_id,
			payload: payload.payload,
			message_id: payload.message_id,
			idempotency_key: entry.idempotency_key ?? payload.idempotency_key,
		});
		return null;
	}

	/**
	 * #1085 R-ET155: while an external turn holds the thread here, the provider's `steer` is
	 * offered the notification first. Only a plain notification whose `content` is a string is
	 * offered; a typed payload (a background result, a silent or task-completion notice) always
	 * falls through and is stored as a row. True only when the harness accepted it; then no native
	 * turn and no held row follow. A refusal, a throw or no `steer` returns false, and the
	 * notification is held for the turn as before (R-ET156 to R-ET158). Logged without text.
	 */
	private async steerRunningExternalTurn(
		entry: RelayInboxEntry,
		threadId: string,
		notification: Record<string, unknown>,
	): Promise<boolean> {
		if (typeof notification.content !== "string") return false;
		const steer = this.externalTurnProvider?.steer;
		if (!steer) return false;
		const wakeId = findRunningExternalWakeForThread(this.db, threadId);
		if (!wakeId) return false;
		const model =
			this.db
				.query<{ model_id: string | null }, [string]>(
					`SELECT t.model_id FROM external_wake_turns l JOIN turns t ON t.id = l.turn_id
					 WHERE l.wake_id = ?`,
				)
				.get(wakeId)?.model_id ?? undefined;
		const text = notification.content;
		try {
			const answer = await steer.call(this.externalTurnProvider, threadId, {
				messageId: entry.id,
				text,
				...(model && { model }),
			});
			if (answer.accepted) return true;
			this.logger.info("[relay] External turn steer refused; notification held", {
				entryId: entry.id,
				wakeId,
				reason: answer.reason,
			});
		} catch (error) {
			this.logger.warn("[relay] External turn steer failed; notification held", {
				entryId: entry.id,
				wakeId,
				error: error instanceof Error ? error.name : "unknown",
			});
		}
		return false;
	}

	/**
	 * Owner-side MCP OAuth handoff consumer (R-MO20). The resolver caught an
	 * authorize-leg outcome and shipped it here (this host owns the challenge's
	 * server config + token custody). The injected consumer validates issuer +
	 * resource, byte-replays redirect_uri + resource on the token POST, exchanges
	 * with the owner's own credentials, saves the bundle, and flips the challenge
	 * row. A host with no owner context (consumer unset) has nothing to exchange
	 * in, so the row dead-letters via the thrown error's typed catch.
	 */
	private async handleMcpAuthHandoff(entry: RelayInboxEntry): Promise<null> {
		const payloadResult = parseJsonSafe(mcpAuthHandoffPayloadSchema, entry.payload, entry.kind);
		if (!payloadResult.ok) {
			this.logger.error("Invalid relay payload", {
				kind: entry.kind,
				error: payloadResult.error,
				entryId: entry.id,
			});
			throw new PayloadParseError();
		}
		if (!this.mcpAuthHandoffConsumer) {
			throw new Error(
				`no MCP OAuth owner-exchange consumer wired on ${this.siteId}; cannot consume mcp_auth_handoff`,
			);
		}
		await this.mcpAuthHandoffConsumer(payloadResult.value as Record<string, unknown>);
		return null;
	}

	/**
	 * Answer a peer's `route_health` request with this host's own RouteHealth
	 * snapshot (model-routing spec §6.1). The snapshot is read-only: building it
	 * never claims a half-open trial and the requester only displays it. A host
	 * without a model router serves no routes and answers with an empty list, so
	 * the requester leaves those routes `unknown`. The snapshot rides the
	 * `platform_request` result envelope (JSON in `stdout`) so the requester reuses
	 * the existing bounded response awaiter. Returns null: the handler writes its
	 * own response.
	 */
	private async handleRouteHealth(entry: RelayInboxEntry): Promise<null> {
		const started = Date.now();
		const payloadResult = parseJsonSafe(routeHealthRequestPayloadSchema, entry.payload, entry.kind);
		if (!payloadResult.ok) {
			this.writeResponse(
				entry,
				"error",
				JSON.stringify({ error: `Invalid payload: ${payloadResult.error}`, retriable: false }),
			);
			throw new PayloadParseError();
		}
		const routes = this.modelRouter?.getRouteHealthSnapshot() ?? [];
		const result: ResultPayload = {
			stdout: JSON.stringify({ routes }),
			stderr: "",
			exit_code: 0,
			execution_ms: Date.now() - started,
		};
		this.writeResponse(entry, "result", JSON.stringify(result));
		return null;
	}

	/**
	 * Apply a peer's forwarded thread stop with this host's own cancel (#1077). It never
	 * forwards again. A second delivery of one `cancel_id` gets the first answer and does
	 * nothing. `deadline` and `issued_at` are on the sender's clock (`received_at` is too: the
	 * spool copies it from the source), so neither is trusted alone. Past `deadline` the stop
	 * is `expired`; a fast sender clock only keeps it live longer, which the late-stop rules
	 * below make harmless, and a slow one makes it expire early, which the sender reports as
	 * not confirmed. The consumer gets `cutoff = min(issued_at, now)` on this host's clock and
	 * decides from it which run and which queued work the stop covers.
	 */
	private async handleThreadCancel(entry: RelayInboxEntry): Promise<null> {
		const started = Date.now();
		const parsed = parseJsonSafe(threadCancelPayloadSchema, entry.payload, entry.kind);
		if (!parsed.ok) {
			this.writeResponse(
				entry,
				"error",
				JSON.stringify({ error: `Invalid payload: ${parsed.error}`, retriable: false }),
			);
			throw new PayloadParseError();
		}
		const p = parsed.value;
		const now = this.now();
		for (const [id, kept] of this.threadCancelAnswers) {
			if (kept.until < now) this.threadCancelAnswers.delete(id);
		}
		const localDeadline = Date.parse(p.deadline);
		const issued = p.issued_at ? Date.parse(p.issued_at) : Number.NaN;
		const respond = (answer: ThreadCancelAnswer): null => {
			const result: ResultPayload = {
				stdout: JSON.stringify(answer),
				stderr: "",
				exit_code: 0,
				execution_ms: Date.now() - started,
			};
			this.writeResponse(entry, "result", JSON.stringify(result));
			return null;
		};
		const kept = this.threadCancelAnswers.get(p.cancel_id);
		if (kept) return respond(kept.answer);
		// Step 7 (R-ET73): a stop for one external wake. It never reaches cancelThread, so no
		// other run, queued work, client call or background tool on the thread is touched.
		// Handled past the deadline too: recording the stop or confirming a settled wake is
		// always safe, and a late stop must still keep an unstarted wake from starting.
		if (p.wake_id) {
			const answer = await this.stopExternalWakeTurn(
				p.wake_id,
				p.thread_id,
				entry.source_site_id,
				p.only_if_unstarted === true,
				p.cancel_id,
			);
			this.threadCancelAnswers.set(p.cancel_id, { answer, until: Math.max(localDeadline, now) });
			return respond(answer);
		}
		if (!(now <= localDeadline)) return respond({ status: "expired" });
		let answer: ThreadCancelAnswer;
		if (!this.threadCancelConsumer) {
			answer = { status: "failed", error: `thread stop is not wired on ${this.siteId}` };
		} else {
			try {
				const outcome = this.threadCancelConsumer.cancel({
					threadId: p.thread_id,
					...(p.boundary && { boundary: p.boundary }),
					cutoff: Number.isFinite(issued) ? Math.min(issued, now) : now,
				});
				answer = outcome.found
					? {
							status: "applied",
							run_stopped: outcome.run_stopped,
							...(outcome.run_spared && { run_spared: true }),
							stopped: outcome.stopped,
						}
					: { status: "failed", error: `thread ${p.thread_id} not found on ${this.siteId}` };
			} catch (err) {
				answer = { status: "failed", error: err instanceof Error ? err.message : String(err) };
			}
		}
		this.threadCancelAnswers.set(p.cancel_id, { answer, until: localDeadline });
		return respond(answer);
	}

	/**
	 * #1085 R-ET178 to R-ET181, route host: a host about to evict a task whose record names an
	 * external wake asks what became of it. The starting host (the wake link's source, or the
	 * task's lease holder here) is always answered. Any other host is answered only when this
	 * host's own copy of the task names that wake and the eviction rule, applied to this host's
	 * copies, permits the eviction (R-ET179); otherwise `declined`, and nothing changes.
	 * A wake not started here is voided for good; a running one is left alone (R-ET191).
	 */
	private async handleExternalWakeProbe(entry: RelayInboxEntry): Promise<null> {
		const started = Date.now();
		const parsed = parseJsonSafe(externalWakeProbePayloadSchema, entry.payload, entry.kind);
		if (!parsed.ok) {
			this.writeResponse(
				entry,
				"error",
				JSON.stringify({ error: `Invalid payload: ${parsed.error}`, retriable: false }),
			);
			throw new PayloadParseError();
		}
		const { wake_id: wakeId, task_id: taskId } = parsed.value;
		const answer = ((): ExternalWakeProbeAnswer => {
			const sender = entry.source_site_id;
			const link = readExternalWakeTurn(this.db, wakeId);
			// Raw read justification: this host's own copy of the task record, as R-ET179 requires.
			const task = this.db
				.query<Record<string, unknown>, [string]>(
					"SELECT * FROM tasks WHERE id = ? AND deleted = 0",
				)
				.get(taskId);
			const starter =
				!!sender &&
				(link?.source_site
					? link.source_site === sender
					: task?.claimed_by === sender && taskMarkWakeId(task.external_wake) === wakeId);
			if (!starter) {
				if (!task || taskMarkWakeId(task.external_wake) !== wakeId) return { status: "declined" };
				if (!this.externalWakeEvictionRule?.(task)) return { status: "declined" };
			}
			return probeOrVoidExternalWake(this.db, {
				wakeId,
				taskId,
				now: new Date(this.now()).toISOString(),
			});
		})();
		if (answer.status === "declined")
			this.logger.warn("[relay] External wake probe declined", {
				wakeId,
				taskId,
				sender: entry.source_site_id,
			});
		const result: ResultPayload = {
			stdout: JSON.stringify(answer),
			stderr: "",
			exit_code: 0,
			execution_ms: Date.now() - started,
		};
		this.writeResponse(entry, "result", JSON.stringify(result));
		return null;
	}

	/**
	 * Step 7 (R-ET73), route host: stop one external wake. Confirmed (`applied`, run_stopped)
	 * when the wake can no longer run here: recorded as stopped before it starts, or already
	 * ended/refused. A running turn is stopped only through the injected provider hook, and
	 * is ended (once, through endExternalTurn) only after the hook confirms; with no hook, a
	 * hook that does not confirm or throws, or a sender that is not the wake's starting host,
	 * the answer is `failed` (unconfirmed) and nothing changes.
	 */
	/**
	 * Review item 1 (R-ET73): a stop for a wake whose route host is this host, asked by this
	 * host's own forwarder. No relay row: it runs the same route-side path in process, with
	 * this host as the sender (the provider hook included).
	 */
	stopOwnExternalWake(
		wakeId: string,
		threadId: string,
		onlyIfUnstarted = false,
	): Promise<ThreadCancelAnswer> {
		return this.stopExternalWakeTurn(
			wakeId,
			threadId,
			this.siteId,
			onlyIfUnstarted,
			crypto.randomUUID(),
		);
	}

	private async stopExternalWakeTurn(
		wakeId: string,
		threadId: string,
		senderSite: string,
		onlyIfUnstarted = false,
		questionId?: string,
	): Promise<ThreadCancelAnswer> {
		const confirmed: ThreadCancelAnswer = {
			status: "applied",
			run_stopped: true,
			stopped: [wakeId],
		};
		const result = stopExternalWake(this.db, {
			wakeId,
			threadId,
			senderSite,
			siteId: this.siteId,
			...(onlyIfUnstarted && { onlyIfUnstarted: true }),
		});
		if (result.kind === "thread_deleted")
			return { status: "applied", run_stopped: false, stopped: [] };
		if (result.kind === "confirmed") {
			if (result.wake === "ended" || result.wake === "refused") {
				try {
					this.answerEndedExternalWakeAgain(
						wakeId,
						senderSite,
						`response:${wakeId}:${questionId ?? crypto.randomUUID()}`,
					);
				} catch (error) {
					this.logger.warn("[relay] Could not answer an expired external wake again", {
						wakeId,
						error: error instanceof Error ? error.message : String(error),
					});
				}
			}
			return result.wake ? { ...confirmed, wake: result.wake } : confirmed;
		}
		if (result.kind === "wrong_sender") {
			this.logger.warn("[relay] External wake stop from a host that did not start it", {
				wakeId,
				senderSite,
			});
			return { status: "failed", error: `wake ${wakeId} was not started by ${senderSite}` };
		}
		// Only if not started: a running turn is left alone and the provider is never asked.
		if (onlyIfUnstarted)
			return { status: "applied", run_stopped: false, stopped: [], wake: "running" };
		if (!this.externalTurnStopper)
			return { status: "failed", error: `no external-turn provider on ${this.siteId}` };
		// M1: settleStartedExternalWake waits for this stop, so a `start` that returns while the
		// provider's stop is still resolving is not settled interrupted before the aborted end.
		let release = () => {};
		const pending = new Promise<void>((r) => {
			release = r;
		});
		this.pendingExternalStops.set(wakeId, pending);
		try {
			let stopped = false;
			try {
				stopped = (await this.externalTurnStopper.stop({ wakeId, turnId: result.turnId })) === true;
			} catch (err) {
				return { status: "failed", error: err instanceof Error ? err.message : String(err) };
			}
			if (!stopped)
				return { status: "failed", error: `turn ${result.turnId} did not confirm a stop` };
			// The provider confirmed the turn stopped: end it through the one end path. A turn that
			// ended meanwhile keeps its own end (endExternalTurn returns false and writes nothing).
			endExternalTurn(this.db, result.turnId, { status: "aborted", prompts: [] }, this.siteId);
			return confirmed;
		} finally {
			if (this.pendingExternalStops.get(wakeId) === pending)
				this.pendingExternalStops.delete(wakeId);
			release();
		}
	}

	private externalTurnStopper: ExternalTurnStopper | null = null;

	/** M1: running-turn stops in flight, by wake ID; a settling `start` waits for its wake's. */
	private readonly pendingExternalStops = new Map<string, Promise<void>>();

	private externalTurnProvider: ExternalTurnProvider | null = null;

	private externalWakeUnstartedProbe: ExternalWakeUnstartedProbe | null = null;

	/** Message sweep: how this host asks a route host whether an expired wake started. */
	setExternalWakeUnstartedProbe(probe: ExternalWakeUnstartedProbe | null): void {
		this.externalWakeUnstartedProbe = probe;
	}

	/** Step 7 (R-ET73): inject the provider's stop for a running external turn. */
	setExternalTurnStopper(stopper: ExternalTurnStopper | null): void {
		this.externalTurnStopper = stopper;
	}

	/**
	 * #1085 piece 14f: inject this host's external-turn provider. It accepts wakes that pass the
	 * receiver checks and serves their stops; null restores the unsupported refusal.
	 */
	setExternalTurnProvider(provider: ExternalTurnProvider | null): void {
		this.externalTurnProvider = provider;
		this.externalTurnStopper = provider;
	}

	/**
	 * Piece 14f: hand an accepted wake to the provider without holding the relay lane for the
	 * turn. The lane skips the row's ack: openExternalTurn consumes it with the turn record,
	 * or {@link settleStartedExternalWake} does once `start` settles without a turn.
	 */
	private startExternalTurn(
		provider: ExternalTurnProvider,
		entry: RelayInboxEntry,
		payload: ExternalNotifyWakeupPayload,
		claimToken: string,
	): void {
		this.ownedExternalWakeAcks.add(entry.id);
		let started: Promise<void>;
		try {
			started = provider.start({ wakeId: entry.id, payload, held: [{ id: entry.id, claimToken }] });
		} catch (error) {
			started = Promise.reject(error);
		}
		started.then(
			() => this.settleStartedExternalWake(entry, claimToken, null),
			(error: unknown) => this.settleStartedExternalWake(entry, claimToken, error),
		);
	}

	/**
	 * Piece 14f: `start` settled. A link still `claimed` never opened a turn: it is refused with
	 * one answer and the wake's row consumed, in one transaction. A link still `open` whose turn
	 * record is open or missing is settled interrupted (R-ET82); one whose turn ended is settled
	 * from that record. A settled link keeps its answer; only an unconsumed row is consumed.
	 * A stop in flight for the wake is waited for first, so its aborted end is what settles.
	 */
	private async settleStartedExternalWake(
		entry: RelayInboxEntry,
		claimToken: string,
		failure: unknown,
	): Promise<void> {
		await this.pendingExternalStops.get(entry.id)?.catch(() => {});
		if (failure !== null)
			this.logger.warn("[relay] External turn provider failed", {
				wakeId: entry.id,
				error: failure instanceof Error ? failure.message : String(failure),
			});
		try {
			const link = readExternalWakeTurn(this.db, entry.id);
			if (link?.state === "open") {
				const status = link.turn_id
					? this.db
							.query<{ status: string | null }, [string]>("SELECT status FROM turns WHERE id = ?")
							.get(link.turn_id)?.status
					: undefined;
				if (!status || status === "open") interruptExternalWakeTurn(this.db, entry.id, this.siteId);
				else this.settleEndedExternalWakeLink(entry, link.turn_id);
				return;
			}
			const refused = withTx(
				this.db,
				() => {
					const answered =
						link?.state === "claimed"
							? answerExternalWake(this.db, {
									wakeId: entry.id,
									state: "refused",
									outcome: {
										kind: "error",
										body: {
											error: EXTERNAL_TURN_NOT_STARTED_ERROR,
											retriable: false,
											code: "external_wake_refused",
										},
									},
									siteId: this.siteId,
									write: this.externalAnswerWriter(entry),
								})
							: null;
					acknowledgeDurableWork(this.db, entry.id, claimToken);
					return answered;
				},
				{ immediate: true },
			);
			if (refused?.reply) emitDurableWorkWritten([refused.reply]);
		} catch (error) {
			// Left unsettled: restart recovery reclaims the open turn or the claimed row.
			if (this.stopped) return;
			this.logger.error("[relay] Could not settle an external wake after its provider", {
				wakeId: entry.id,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	/** Directory `log_search` reads; defaults to the daemon's own `<cwd>/logs`. */
	private logDir: string | null = null;

	/** Guest root layer object store `guest_layer_read` serves from (#817); null = none. */
	private guestLayerStore: GuestLayerStore | null = null;

	setGuestLayerStore(store: GuestLayerStore | null): void {
		this.guestLayerStore = store;
	}

	/**
	 * Answer a peer's `guest_layer_read` (#817): one range of one object named by
	 * a manifest this host published or holds, by hash only. The request reached
	 * this host as a durable_work row over authenticated sync, so the peer is a
	 * cluster member. Refusals are non-retriable errors.
	 */
	private async handleGuestLayerRead(entry: RelayInboxEntry): Promise<null> {
		const started = Date.now();
		const payloadResult = parseJsonSafe(
			guestLayerReadRequestPayloadSchema,
			entry.payload,
			entry.kind,
		);
		const refuse = (error: string) =>
			this.writeResponse(entry, "error", JSON.stringify({ error, retriable: false }));
		if (!payloadResult.ok) {
			refuse(`Invalid payload: ${payloadResult.error}`);
			throw new PayloadParseError();
		}
		const store = this.guestLayerStore;
		if (!store) {
			refuse(`host ${this.siteId} holds no guest layer store`);
			return null;
		}
		let range: { size: number; data: Uint8Array };
		try {
			range = readGuestLayerObject(store, heldGuestLayerManifests(store), payloadResult.value);
		} catch (error) {
			refuse(error instanceof Error ? error.message : String(error));
			return null;
		}
		const result: ResultPayload = {
			stdout: JSON.stringify({
				size: range.size,
				data: Buffer.from(range.data).toString("base64"),
			}),
			stderr: "",
			exit_code: 0,
			execution_ms: Date.now() - started,
		};
		this.writeResponse(entry, "result", JSON.stringify(result));
		return null;
	}

	/** Point `log_search` at another log directory (tests, non-default layouts). */
	setLogDir(dir: string): void {
		this.logDir = dir;
	}

	private serviceLogDir: string | null = null;

	setServiceLogDir(dir: string): void {
		this.serviceLogDir = dir;
	}

	/**
	 * Answer a peer's `log_search` request (#738) by searching THIS host's own
	 * logs (`bound.log*` or the allowlisted event view of `service.log`). The daemon reads its own files, so a
	 * Windows service host whose data dir is private to the service account still
	 * answers. Read-only and bounded by {@link searchLogDir}; the capped match set
	 * rides the `platform_request` result envelope (JSON in `stdout`).
	 */
	private async handleLogSearch(entry: RelayInboxEntry): Promise<null> {
		const started = Date.now();
		const payloadResult = parseJsonSafe(logSearchRequestPayloadSchema, entry.payload, entry.kind);
		if (!payloadResult.ok) {
			this.writeResponse(
				entry,
				"error",
				JSON.stringify({ error: `Invalid payload: ${payloadResult.error}`, retriable: false }),
			);
			throw new PayloadParseError();
		}
		const req = payloadResult.value;
		const dir =
			req.source === "supervisor_events"
				? (this.serviceLogDir ?? resolveServiceLogDir(this.db.filename))
				: (this.logDir ?? resolveLogDir());
		const answer = await searchLogDir(dir, req);
		const result: ResultPayload = {
			stdout: JSON.stringify(answer),
			stderr: "",
			exit_code: 0,
			execution_ms: Date.now() - started,
		};
		this.writeResponse(entry, "result", JSON.stringify(result));
		return null;
	}

	/**
	 * Bind or release a ChatGPT OAuth callback listener on this host for a peer's
	 * web-UI login session (#329). The answer rides the `platform_request` result
	 * envelope (JSON `{listening, error?}` in `stdout`). A host with no capture
	 * consumer answers `listening: false` so the requester falls back to paste.
	 */
	private async handleOAuthCallbackListen(entry: RelayInboxEntry): Promise<null> {
		const started = Date.now();
		const payloadResult = parseJsonSafe(
			oauthCallbackListenPayloadSchema,
			entry.payload,
			entry.kind,
		);
		if (!payloadResult.ok) {
			this.writeResponse(
				entry,
				"error",
				JSON.stringify({ error: `Invalid payload: ${payloadResult.error}`, retriable: false }),
			);
			throw new PayloadParseError();
		}
		let answer: OAuthCallbackListenResult;
		if (!this.oauthCallbackConsumer) {
			answer = {
				listening: false,
				error: `OAuth callback capture is not available on ${this.siteId}`,
			};
		} else {
			try {
				answer = await this.oauthCallbackConsumer.listen(payloadResult.value, entry.source_site_id);
			} catch (err) {
				answer = { listening: false, error: err instanceof Error ? err.message : String(err) };
			}
		}
		const result: ResultPayload = {
			stdout: JSON.stringify(answer),
			stderr: "",
			exit_code: 0,
			execution_ms: Date.now() - started,
		};
		this.writeResponse(entry, "result", JSON.stringify(result));
		return null;
	}

	/**
	 * Run a peer's relayed model provider OAuth login action against this host's
	 * declared backends (#448). The answer rides the `platform_request` result
	 * envelope (JSON `{status, body}` in `stdout`). A host with no consumer wired
	 * answers 503 so the requester reports the host as unable to sign in; a
	 * consumer throw answers 502. Nothing here logs the payload (a `complete`
	 * carries a one-time authorization code).
	 */
	private async handleOAuthProviderRequest(entry: RelayInboxEntry): Promise<null> {
		const started = Date.now();
		const payloadResult = parseJsonSafe(
			oauthProviderRequestPayloadSchema,
			entry.payload,
			entry.kind,
		);
		if (!payloadResult.ok) {
			this.writeResponse(
				entry,
				"error",
				JSON.stringify({ error: `Invalid payload: ${payloadResult.error}`, retriable: false }),
			);
			throw new PayloadParseError();
		}
		let answer: OAuthProviderRequestResult;
		if (!this.oauthProviderRequestConsumer) {
			answer = {
				status: 503,
				body: { error: `OAuth provider login is not available on ${this.siteId}` },
			};
		} else {
			try {
				answer = await this.oauthProviderRequestConsumer.request(
					payloadResult.value,
					entry.source_site_id,
				);
			} catch (err) {
				answer = {
					status: 502,
					body: { error: err instanceof Error ? err.message : String(err) },
				};
			}
		}
		const result: ResultPayload = {
			stdout: JSON.stringify(answer),
			stderr: "",
			exit_code: 0,
			execution_ms: Date.now() - started,
		};
		this.writeResponse(entry, "result", JSON.stringify(result));
		return null;
	}

	private async handleSatelliteTransfer(entry: RelayInboxEntry): Promise<null> {
		const parsed = parseJsonSafe(satelliteTransferPayloadSchema, entry.payload);
		let response: ResultPayload;
		try {
			// Do not forward JSON parser errors: they can quote the byte payload.
			if (!parsed.ok) throw new Error("Invalid satellite staging request");
			const result = this.satelliteTransfers.execute(entry.source_site_id, parsed.value);
			response = { stdout: JSON.stringify(result), stderr: "", exit_code: 0, execution_ms: 0 };
		} catch (error) {
			this.writeResponse(
				entry,
				"error",
				JSON.stringify({ error: (error as Error).message, retriable: false }),
			);
			return null;
		}
		// Write directly so the generic relay idempotency cache does not retain file bytes.
		this.writeResponse(entry, "result", JSON.stringify(response));
		return null;
	}

	/**
	 * Answer a peer's `credential_refresh` (R-CS17–R-CS20) over
	 * `response:<requestId>`. The answer rides the `platform_request` result
	 * envelope (JSON in `stdout`) and carries only the sealed row, never
	 * plaintext (R-CS1, R-CS19). Nothing here logs the payload.
	 */
	private async handleCredentialRefresh(entry: RelayInboxEntry): Promise<null> {
		const started = Date.now();
		const payloadResult = parseJsonSafe(credentialRefreshPayloadSchema, entry.payload, entry.kind);
		if (!payloadResult.ok) {
			this.writeResponse(
				entry,
				"error",
				JSON.stringify({ error: `Invalid payload: ${payloadResult.error}`, retriable: false }),
			);
			throw new PayloadParseError();
		}
		let answer: CredentialRefreshResponse;
		if (!this.credentialRefreshConsumer) {
			answer = { status: "transient_error", error: "credentials_unavailable" };
		} else {
			try {
				answer = await this.credentialRefreshConsumer.handleCredentialRefresh(payloadResult.value);
			} catch (err) {
				this.logger.warn("credential_refresh consumer threw", {
					entryId: entry.id,
					error: err instanceof Error ? err.message : String(err),
				});
				answer = { status: "transient_error", error: "internal_error" };
			}
		}
		this.writeCredentialAnswer(entry, answer, started);
		return null;
	}

	/** Answer a peer's `credential_mutate` (R-CS11–R-CS14) over `response:<requestId>`. */
	private async handleCredentialMutate(entry: RelayInboxEntry): Promise<null> {
		const started = Date.now();
		const payloadResult = parseJsonSafe(credentialMutatePayloadSchema, entry.payload, entry.kind);
		if (!payloadResult.ok) {
			this.writeResponse(
				entry,
				"error",
				JSON.stringify({ error: `Invalid payload: ${payloadResult.error}`, retriable: false }),
			);
			throw new PayloadParseError();
		}
		let answer: CredentialMutateResponse;
		if (!this.credentialMutateConsumer) {
			answer = { status: "transient_error", error: "credentials_unavailable" };
		} else {
			try {
				answer = await this.credentialMutateConsumer.handleCredentialMutate(payloadResult.value);
			} catch (err) {
				this.logger.warn("credential_mutate consumer threw", {
					entryId: entry.id,
					error: err instanceof Error ? err.message : String(err),
				});
				answer = { status: "transient_error", error: "internal_error" };
			}
		}
		this.writeCredentialAnswer(entry, answer, started);
		return null;
	}

	private writeCredentialAnswer(
		entry: RelayInboxEntry,
		answer: CredentialRefreshResponse | CredentialMutateResponse,
		started: number,
	): void {
		const result: ResultPayload = {
			stdout: JSON.stringify(answer),
			stderr: "",
			exit_code: 0,
			execution_ms: Date.now() - started,
		};
		this.writeResponse(entry, "result", JSON.stringify(result));
	}

	/**
	 * Hand a ChatGPT OAuth callback caught on a capture host to this host's login
	 * session (#329). The consumer matches session id, state, and the sending
	 * capture host before it exchanges the code; nothing here logs the payload.
	 * A host with no consumer dead-letters the row through the thrown error.
	 */
	private async handleOAuthCallbackDeliver(entry: RelayInboxEntry): Promise<null> {
		const payloadResult = parseJsonSafe(
			oauthCallbackDeliverPayloadSchema,
			entry.payload,
			entry.kind,
		);
		if (!payloadResult.ok) {
			this.logger.error("Invalid relay payload", { kind: entry.kind, entryId: entry.id });
			throw new PayloadParseError();
		}
		if (!this.oauthCallbackConsumer) {
			throw new Error(
				`no OAuth callback consumer wired on ${this.siteId}; cannot consume oauth_callback_deliver`,
			);
		}
		await this.oauthCallbackConsumer.deliver(payloadResult.value, entry.source_site_id);
		return null;
	}

	/**
	 * Send a peer's request, and once more if its credential was rejected and could be
	 * replaced (#1003). It happens here because only this host holds the credential, so a
	 * requester of any version sees one stream. Never after output, after a cancellation, or
	 * once another request has the route's trial. `credential.renewed` then says that the
	 * thrown rejection is about the old credential and not about the route.
	 */
	private async sendWithCredentialRefresh<T>(
		routeRequest: RouteRequest,
		backendId: string,
		signal: AbortSignal,
		credential: { renewed: boolean },
		hasOutput: () => boolean,
		send: () => Promise<T>,
	): Promise<T> {
		routeRequest.markSent();
		try {
			return await send();
		} catch (error) {
			if (signal.aborted || error instanceof LLMRefusalError) throw error;
			if (classifyRouteError(error) !== "auth") throw error;
			if (!(await routeRequest.refreshAuth(signal))) throw error;
			if (signal.aborted || hasOutput() || !routeRequest.mayResend(backendId)) {
				credential.renewed = true;
				throw error;
			}
		}
		this.logger.info("[relay] Credential replaced, sending the request again", { backendId });
		routeRequest.markSent();
		return send();
	}

	/**
	 * Record the outcome of an inference this host executed for a peer against its
	 * OWN route health (model-routing spec §6.1: health updates from observed local
	 * AND relayed outcomes). The executor is the only host that sees the provider's
	 * answer, so it is the only host that can record it truthfully.
	 *
	 * It is recorded through the request opened before the backend call, by the same
	 * ownership rule as a local turn (#1003): requests that fail together count once,
	 * and a late result never settles a newer pause or another request's trial.
	 *
	 * Recorded: a completed stream (success) and a failure the route is to blame for
	 * ({@link isRouteFault}). NOT recorded: a requester cancellation, a model refusal
	 * (R-RT15 — the provider answered), a request the provider or the SDK rejects
	 * (the peer could otherwise block the route for everyone), and a transport-class
	 * error (no provider status; the fault may sit anywhere on the path and is not
	 * evidence about the provider route). A 401/403 counts when the token refresh failed
	 * or the new token was rejected too, not when the refresh worked and the request
	 * could not be sent again ({@link sendWithCredentialRefresh}).
	 */
	private recordExecutorOutcome(
		routeRequest: RouteRequest,
		backendId: string,
		outcome:
			| { ok: true }
			| {
					ok: false;
					error: unknown;
					credential: { renewed: boolean };
					request: readonly unknown[];
			  },
	): void {
		try {
			if (outcome.ok) {
				routeRequest.recordRouteSuccess(backendId);
				return;
			}
			const { error, credential } = outcome;
			if (credential.renewed || error instanceof LLMRefusalError) return;
			const errorKind = classifyRouteError(error);
			if (errorKind === "transport" || errorKind === "payload_too_large") return;
			if (!isRouteFault(error, errorKind)) return;
			// This class rests on wording alone, which a provider may only be quoting.
			if (errorKind === "model_unavailable" && namesRetentionMode(outcome.request)) return;
			routeRequest.recordRouteFailure(backendId, {
				errorKind,
				retryAfterMs: getLlmRetryAfterMs(error),
			});
		} catch (recordError) {
			this.logger.warn("[relay] Failed to record executor route health", {
				backendId,
				error: recordError instanceof Error ? recordError.message : String(recordError),
			});
		}
	}

	/**
	 * Owner-side MCP-App proxy consumer (R-MO27b LEG B). The serving web host
	 * relayed a browser MCP-App proxy request here because THIS host owns the
	 * app-bearing server's config + token custody. The injected consumer resolves
	 * the upstream URL from the owner's own config, attaches the owner's own token
	 * at its own edge (tokens never move, R-MO24), performs the fetch, and returns
	 * status/headers/body. We relay that back over the `response:<requestId>`
	 * awaiter as a `result`. The browser NEVER supplied a credential (the serving
	 * host stripped cookies/authorization before relaying), so none is echoed.
	 * Returns null — the handler writes its own response (like handleClientTool).
	 */
	private async handleMcpAppProxy(entry: RelayInboxEntry): Promise<null> {
		const payloadResult = parseJsonSafe(mcpAppProxyPayloadSchema, entry.payload, entry.kind);
		if (!payloadResult.ok) {
			this.logger.error("Invalid relay payload", {
				kind: entry.kind,
				error: payloadResult.error,
				entryId: entry.id,
			});
			this.writeResponse(
				entry,
				"error",
				JSON.stringify({ error: `Invalid payload: ${payloadResult.error}`, retriable: false }),
			);
			throw new PayloadParseError();
		}
		if (!this.mcpAppProxyConsumer) {
			this.writeResponse(
				entry,
				"error",
				JSON.stringify({
					error: `no MCP-App proxy consumer wired on ${this.siteId}; cannot serve mcp_app_proxy`,
					retriable: false,
				}),
			);
			return null;
		}
		try {
			const result = await this.mcpAppProxyConsumer(payloadResult.value);
			this.writeResponse(entry, "result", JSON.stringify(result));
		} catch (err) {
			this.writeResponse(
				entry,
				"error",
				JSON.stringify({
					error: `mcp_app_proxy upstream fetch failed: ${err instanceof Error ? err.message : String(err)}`,
					retriable: true,
				}),
			);
		}
		return null;
	}

	/**
	 * Cross-host client-tool relay consumer (R-UD5/R-UD8/R-UD12).
	 *
	 * Runs on the SESSION host — the node holding the thread's live WS
	 * (boundless) connection. The producer loop on a different node relayed a
	 * `client_tool` request here because IT could not reach the client. We:
	 *   1. Verify a live LOCAL WS connection actually has this tool. If not, the
	 *      session moved/dropped between the producer's resolve and our receipt —
	 *      relay back a retriable `error` with `definitely_not_executed: true`
	 *      so the producer can re-resolve/retry safely (never ran here).
	 *   2. Enqueue the call into the LOCAL WS dispatch via the SAME machinery the
	 *      local path uses (`enqueueClientToolCall` + `client_tool_call:created`),
	 *      so `websocket.ts` pushes the `tool:call` frame to the connected client.
	 *      The enqueue is idempotent-safe under re-drive (a duplicated relay just
	 *      re-emits; the WS layer dedups on call_id).
	 *   3. Await the client's `tool_result` (the WS `handleToolResult` persists a
	 *      `messages` row with `role='tool_result'` and `tool_name=call_id`, then
	 *      calls `enqueueToolResult`). We watch for that row, then relay a
	 *      `client_result` (ClientResultPayload) back to the producer.
	 *   4. On timeout / session drop mid-call, relay a retriable `error` (AC.7b).
	 *
	 * Returns `null` — the handler writes its own response(s) directly (like
	 * `handleInference`), so processEntry must not wrap the return as a `result`.
	 */
	private async handleClientTool(entry: RelayInboxEntry): Promise<null> {
		const payloadResult = parseJsonSafe(clientToolPayloadSchema, entry.payload, entry.kind);
		if (!payloadResult.ok) {
			this.logger.error("Invalid relay payload", {
				kind: entry.kind,
				error: payloadResult.error,
				entryId: entry.id,
			});
			this.writeResponse(
				entry,
				"error",
				JSON.stringify({ error: `Invalid payload: ${payloadResult.error}`, retriable: false }),
			);
			throw new PayloadParseError();
		}
		const payload = payloadResult.value as ClientToolPayload;

		// Step 1: confirm a live LOCAL WS connection holds this tool. The producer
		// resolved us from the synced `client_sessions` table, which can lag a
		// session move/drop; the authoritative check is the in-memory registry.
		// `workspace` lets a workspace host attach the thread on demand when the
		// call outruns the binding row's sync (#421). `target` (#547) restricts
		// delivery to the connection holding the named satellite ref; a missing
		// satellite is an error, never a fallback to another session here.
		const connectionId = this.wsRegistry?.getConnectionForTool(
			payload.thread_id,
			payload.tool_name,
			payload.workspace,
			payload.target ?? clientToolTargetRef(payload.tool_name, payload.args),
		);
		if (!connectionId) {
			const targetRef = payload.target ?? clientToolTargetRef(payload.tool_name, payload.args);
			this.logger.warn("[relay] client_tool: no live local WS session for thread/tool", {
				threadId: payload.thread_id,
				tool: payload.tool_name,
				target: targetRef,
				entryId: entry.id,
			});
			// #806: name the mismatch. A retired shell name is a rename, not a
			// missing session; a targeted call names the satellite it missed.
			const retired = describeRetiredShellTool(payload.tool_name);
			this.relayClientError(
				entry,
				retired ??
					(targetRef
						? `satellite ${targetRef} is not attached to ${this.siteId} with ${payload.tool_name} (it may have disconnected, or it does not register that tool)`
						: `no live client session on ${this.siteId} registers ${payload.tool_name} for this thread`),
				{
					retriable: retired === undefined,
					definitely_not_executed: true,
				},
			);
			return null;
		}

		// Step 2: enqueue into the LOCAL WS dispatch + emit the creation event so
		// websocket.ts pushes the `tool:call` frame to the connected client. Reuse
		// the exact machinery the local (same-host) deferred path uses. Idempotent
		// under re-drive: a duplicated relay re-enqueues, and the WS handler dedups
		// the result on call_id (AC.7c) while enqueueToolResult is idempotent on
		// (thread_id, call_id).
		// A redelivered request (the inbound row went back to pending, e.g. after
		// a restart) must never run the call a second time (#786). Re-await a call
		// still in flight; otherwise answer from what is already known.
		const prior = findClientToolCallByRelayRequest(this.db, entry.id);
		if (prior) {
			if (prior.status === "pending" || prior.status === "processing") {
				const timeoutMs = payload.timeout_ms > 0 ? payload.timeout_ms : 30_000;
				this.awaitClientResult(entry, payload, timeoutMs, prior.message_id).catch(() => {});
				return null;
			}
			const known = findClientCallResult(
				this.db,
				payload.thread_id,
				payload.call_id,
				prior.message_id,
			);
			if (known) this.relayClientResult(entry, payload.call_id, known.content, known.isError);
			else this.relayClientError(entry, RELAY_CLIENT_INDETERMINATE_ERROR, { retriable: false });
			return null;
		}

		let dispatchEntryId: string;
		try {
			dispatchEntryId = enqueueClientToolCall(
				this.db,
				payload.thread_id,
				{
					call_id: payload.call_id,
					tool_name: payload.tool_name,
					arguments: payload.args,
				},
				connectionId,
				// The producer's loop owns continuation (#783): the WS result
				// handler must not wake a local loop for this call. The request
				// identity lets boot recovery answer the producer (#786).
				{
					relayOwned: true,
					relayRequestId: entry.id,
					callMessage: payload.call_message,
					...(entry.source_site_id ? { relaySourceSite: entry.source_site_id } : {}),
				},
			);
		} catch (error) {
			this.logger.error("[relay] client_tool: enqueue failed", {
				threadId: payload.thread_id,
				callId: payload.call_id,
				error: error instanceof Error ? error.message : String(error),
			});
			this.relayClientError(entry, `Failed to enqueue client tool: ${String(error)}`, {
				retriable: true,
				definitely_not_executed: true,
			});
			return null;
		}

		// The WS layer decides admission synchronously inside this emit (#315):
		// a call held behind the session's in-flight cap fires
		// `client_tool_call:queued`, and its execution timeout must not start
		// until it is dispatched to the client.
		let queued = false;
		const onQueued = (event: { entryId: string }): void => {
			if (event.entryId === dispatchEntryId) queued = true;
		};
		this.eventBus.on("client_tool_call:queued", onQueued);
		try {
			this.eventBus.emit("client_tool_call:created", {
				threadId: payload.thread_id,
				callId: payload.call_id,
				entryId: dispatchEntryId,
				toolName: payload.tool_name,
				arguments: payload.args,
				// Forward the W3C trace carrier (a {header: value} record) the producer
				// injected into the relay entry, so the WS `tool:call` frame stays on
				// the same trace. Parsed defensively — a missing/garbled carrier just
				// means no parent linkage, never a dropped tool call.
				traceContext: parseTraceCarrier(entry.trace_context),
			});
		} finally {
			this.eventBus.off("client_tool_call:queued", onQueued);
		}

		// Step 3: await the client's tool_result (persisted by WS handleToolResult
		// as a messages row with role='tool_result' and tool_name=call_id), then
		// relay a client_result back. Run async so the processor tick is not
		// blocked; we mark the inbox entry processed up front (the dispatch row is
		// the durable handoff to the WS layer) so a re-driven client_tool re-emits
		// cleanly rather than wedging here.
		const timeoutMs = payload.timeout_ms > 0 ? payload.timeout_ms : 30_000;
		this.awaitClientResult(entry, payload, timeoutMs, dispatchEntryId, queued).catch((err) => {
			this.logger.error("[relay] client_tool: awaitClientResult failed", {
				threadId: payload.thread_id,
				callId: payload.call_id,
				error: err instanceof Error ? err.message : String(err),
			});
		});
		return null;
	}

	/**
	 * Wait (event-driven, with a polling backstop and a hard timeout) for the
	 * client's tool_result, then relay a `client_result` back to the producer.
	 * On timeout — including a session dropped mid-call — relay a retriable
	 * `error` (AC.7b) so the producer's relay-wait sees a transient failure.
	 *
	 * A call the WS layer queued behind the session's in-flight cap (#315) arms
	 * its timeout only once it is dispatched to the client
	 * (`client_tool_call:dispatched`, or the entry observed `processing`).
	 */
	private async awaitClientResult(
		entry: RelayInboxEntry,
		payload: ClientToolPayload,
		timeoutMs: number,
		dispatchEntryId: string,
		queued = false,
	): Promise<void> {
		// Only an answer to this call row counts: a later call can reuse the ID (#1016).
		const read = () =>
			findClientCallResult(this.db, payload.thread_id, payload.call_id, dispatchEntryId);
		// Fast path: a re-driven client_tool whose result already landed (AC.7c).
		const existing = read();
		if (existing) {
			this.relayClientResult(entry, payload.call_id, existing.content, existing.isError);
			return;
		}

		const result = await new Promise<{ content: string; isError: boolean } | null>((resolve) => {
			let settled = false;
			let timer: ReturnType<typeof setTimeout> | undefined;
			const armTimer = (): void => {
				if (timer !== undefined || settled) return;
				timer = setTimeout(() => finish(null), timeoutMs);
			};
			const finish = (value: { content: string; isError: boolean } | null): void => {
				if (settled) return;
				settled = true;
				this.eventBus.off("message:created", onMessage);
				this.eventBus.off("client_tool_call:dispatched", onDispatched);
				clearInterval(poll);
				if (timer !== undefined) clearTimeout(timer);
				resolve(value);
			};
			const check = (): void => {
				const found = read();
				if (found) {
					finish(found);
					return;
				}
				// A relay cancel expired the call (#1089): stop waiting now, not at the timeout.
				if (this.cancelledClientCalls.has(dispatchEntryId)) {
					finish(null);
					return;
				}
				if (timer !== undefined) return;
				const status = getClientToolCallStatus(this.db, dispatchEntryId);
				if (status === "processing") armTimer();
				else if (status !== "pending") finish(null);
			};
			const onMessage = (data: { thread_id: string }): void => {
				// A notification wakes the lookup; it is not proof that the row exists.
				if (data.thread_id === payload.thread_id) check();
			};
			const onDispatched = (data: { entryId: string }): void => {
				if (data.entryId === dispatchEntryId) armTimer();
			};
			this.eventBus.on("message:created", onMessage);
			this.eventBus.on("client_tool_call:dispatched", onDispatched);
			// Polling backstop: covers the case where the WS handler persists the
			// row without an observable event reaching this listener (and any race
			// between the on() registration and the emit).
			const poll = setInterval(check, 200);
			if (!queued) armTimer();
			// Immediate re-check after wiring listeners (closes the registration
			// race above before the first poll tick).
			check();
		});

		let settled = result;
		if (!settled && !expireClientToolCallIfInFlight(this.db, dispatchEntryId)) {
			// The client's result was acknowledged between the last check and the
			// expiry attempt: it won the call, so relay it instead of an error.
			settled = read();
		}

		if (settled) {
			// The WS handler enqueues a local tool-result wake for ordinary agent
			// continuation. This relay consumer owns continuation upstream, so close
			// that wake here or the session host starts a detached second loop.
			acknowledgeToolResultForCall(this.db, payload.thread_id, payload.call_id);
			this.relayClientResult(entry, payload.call_id, settled.content, settled.isError);
		} else {
			// A relay cancel expired the call and answered the producer already (#1089).
			if (this.cancelledClientCalls.delete(dispatchEntryId)) return;
			// This wait owns the relayed call's expiry (#278/#295): the entry is now
			// expired, so the WS layer discards a late client result instead of
			// persisting a second tool_result, and the client is told to stop.
			this.eventBus.emit("client_tool_call:cancel", {
				threadId: payload.thread_id,
				entryId: dispatchEntryId,
				callId: payload.call_id,
				reason: "timeout",
			});
			this.logger.warn("[relay] client_tool: timed out waiting for client result", {
				threadId: payload.thread_id,
				callId: payload.call_id,
				timeoutMs,
			});
			this.relayClientError(entry, "Timed out waiting for client tool result", {
				retriable: true,
			});
		}
	}

	/**
	 * Relay a `client_result` only from an already-persisted session-host
	 * `tool_result` row for this thread and call. The producer skips persistence
	 * for `client_result` (including a client-reported failure); relay failures
	 * use `error` instead and remain the producer's responsibility.
	 */
	private relayClientResult(
		entry: RelayInboxEntry,
		callId: string,
		content: string,
		isError: boolean,
	): void {
		const targetSiteId = entry.source_site_id;
		if (!targetSiteId) {
			this.logger.warn("[relay] client_result: request entry has no source_site_id", {
				entryId: entry.id,
			});
			return;
		}
		const resultPayload: ClientResultPayload = { call_id: callId, content, is_error: isError };
		// client_result rides the same response transport. Key `response:<reqId>`.
		const routed = routeRelayResponse(this.db, {
			targetSiteId,
			sourceSiteId: this.siteId,
			kind: "client_result",
			refId: entry.id,
			idempotencyKey: `response:${entry.id}`,
			streamId: entry.stream_id ?? undefined,
			payload: JSON.stringify(resultPayload),
			timeoutMs: 5 * 60 * 1000,
			traceContext: serializeRelayTraceCarrier(injectTraceContext()) ?? undefined,
			topologyRole: this.appCtx ? resolveTopologyRole(this.appCtx.optionalConfig) : undefined,
		});
		if (routed.path === "error") {
			throw new RelayResponseRoutingError(routed.targetSiteId, routed.reason);
		}
	}

	/** Relay an `error` response back to the producer that sent a `client_tool`. */
	private relayClientError(
		entry: RelayInboxEntry,
		message: string,
		opts: { retriable: boolean; definitely_not_executed?: boolean },
	): void {
		const errorPayload: ErrorPayload = {
			error: message,
			retriable: opts.retriable,
			...(opts.definitely_not_executed !== undefined
				? { definitely_not_executed: opts.definitely_not_executed }
				: {}),
		};
		this.writeResponse(entry, "error", JSON.stringify(errorPayload));
	}

	/** Dispatch entries a relay cancel expired; their awaiter must not answer again (#1089). */
	private readonly cancelledClientCalls = new Set<string>();

	/**
	 * #1089: a relay `cancel` naming a client_tool request expires that call with the
	 * compare-and-set, so a later client result is discarded, tells the client to stop and
	 * answers the producer `cancelled`. When a result won the race (or a repeated cancel
	 * finds the call already expired) nothing changes: the awaiter relays what is stored.
	 * A cancel for a request not yet here is answered when the request arrives.
	 */
	private cancelRelayedClientCall(requestId: string): void {
		const call = findClientToolCallByRelayRequest(this.db, requestId);
		if (!call) return; // Not here yet: the ref stays so the request is answered on arrival.
		// The request is here, so the ref has done its job whether or not the cancel wins.
		this.pendingCancels.delete(requestId);
		const from = expireClientToolCallReportingState(this.db, call.message_id);
		if (from === null) return;
		this.cancelledClientCalls.add(call.message_id);
		let callId = "";
		try {
			callId = (JSON.parse(call.event_payload ?? "{}") as { call_id?: string }).call_id ?? "";
		} catch {
			callId = "";
		}
		this.eventBus.emit("client_tool_call:cancel", {
			threadId: call.thread_id,
			entryId: call.message_id,
			callId,
			reason: "aborted",
		});
		if (call.relay_source_site) {
			this.relayClientCancelled(requestId, call.relay_source_site, from === "pending");
		}
	}

	/** The `cancelled` answer to a client_tool request, on the request's response fence. */
	private relayClientCancelled(
		requestId: string,
		targetSiteId: string,
		notDispatched: boolean,
	): void {
		routeRelayResponse(this.db, {
			targetSiteId,
			sourceSiteId: this.siteId,
			kind: "error",
			refId: requestId,
			idempotencyKey: `response:${requestId}`,
			payload: JSON.stringify({
				error: notDispatched
					? "client tool call was cancelled before it was sent to the client"
					: "client tool call was cancelled after it was sent to the client; it may have run",
				retriable: false,
				cancelled: true,
				definitely_not_executed: notDispatched,
			}),
			timeoutMs: 5 * 60 * 1000,
			topologyRole: this.appCtx ? resolveTopologyRole(this.appCtx.optionalConfig) : undefined,
		});
	}

	private async executeToolCall(payload: ToolCallPayload): Promise<string> {
		// Under the subcommand dispatch model:
		// payload.tool = server name (e.g., "github")
		// payload.args = { subcommand: "create_issue", ...toolArgs }
		// The subcommand is dispatched to the appropriate MCP server.

		const serverName = payload.tool;
		this.logger.info("[relay] Tool call executing", {
			server: serverName,
			subcommand: payload.args.subcommand,
		});
		const client = this.mcpClients.get(serverName);
		if (!client) {
			throw new Error(`MCP server not found: ${serverName}`);
		}

		// Extract subcommand from args
		const subcommand = payload.args.subcommand;
		const hasHelp = payload.args.help !== undefined;

		// Help request — answer it here, on the host where the server actually
		// lives, from a live listTools. Renders via the shared formatMcpHelp so
		// `<server> --help` and `<server> <sub> --help` look byte-identical to the
		// local dispatch path regardless of which host executes (host-parity).
		// Triggers: missing/empty subcommand, subcommand="help", or a --help flag.
		const isHelpRequest =
			typeof subcommand !== "string" ||
			subcommand.trim().length === 0 ||
			subcommand === "help" ||
			hasHelp;
		if (isHelpRequest) {
			const helpTarget =
				hasHelp &&
				typeof subcommand === "string" &&
				subcommand.trim().length > 0 &&
				subcommand !== "help"
					? subcommand
					: undefined;
			let tools: Tool[] = [];
			try {
				tools = await client.listTools();
			} catch (error) {
				this.logger.debug("[relay] listTools failed for help request", {
					server: serverName,
					error: error instanceof Error ? error.message : String(error),
				});
			}
			// Operator-disabled tools (#513) stay out of relayed help, matching the
			// local dispatch path; an unreadable toggle row fails open.
			let disabledTools = new Set<string>();
			try {
				disabledTools = getMcpDisabledTools(this.db, serverName);
			} catch {}
			// App-only tools (#584) are hidden from the model the same way.
			const visibleTools = tools.filter((t) => !disabledTools.has(t.name) && isModelVisibleTool(t));
			const help = formatMcpHelp(serverName, visibleTools, helpTarget);
			const helpResult: ResultPayload = {
				stdout: help.stdout,
				stderr: help.stderr,
				exit_code: help.exitCode,
				execution_ms: 0,
			};
			return JSON.stringify(helpResult);
		}

		if (typeof subcommand !== "string" || subcommand.trim().length === 0) {
			throw new Error(`Missing or invalid subcommand in args for server: ${serverName}`);
		}

		// A relay request is untrusted input. Resolve it through the same filtered
		// registry as local MCP dispatch; never forward an unadvertised subcommand.
		// The registry is cached per client (#411); a subcommand absent from a
		// cached registry refreshes once before it is rejected, so a server that
		// added a tool without emitting tools/list_changed still resolves it.
		const dispatchTable = await inRelayChildSpan(
			"relay.tool_call.mcp.list_tools",
			{ "mcp.server": serverName },
			async (span) => {
				let resolved = await this.resolveMcpDispatchRegistry(serverName, client, false);
				if (resolved.cacheHit && !resolved.registry.has(subcommand)) {
					resolved = await this.resolveMcpDispatchRegistry(serverName, client, true);
					span.setAttribute("mcp.refreshed_on_miss", true);
				}
				span.setAttributes({
					"mcp.tool_count": resolved.registry.size,
					"mcp.cache_hit": resolved.cacheHit,
				});
				return resolved.registry;
			},
		);
		const { entry, coercedArgs } = await inRelayChildSpan(
			"relay.tool_call.registry",
			{ "mcp.server": serverName, "mcp.subcommand": subcommand },
			async (span) => {
				// Operator toggle (#513): the replicated cluster_config row is the
				// authority on every host, so a relayed call cannot bypass it.
				if (isMcpToolDisabled(this.db, serverName, subcommand)) {
					span.setAttribute("mcp.registry.outcome", "disabled");
					throw new Error(`Subcommand ${subcommand} is disabled by the operator`);
				}
				const found = dispatchTable.get(subcommand);
				if (!found) {
					span.setAttribute("mcp.registry.outcome", "unknown_subcommand");
					throw new Error(`Unknown subcommand: ${subcommand}`);
				}
				if (found.isConfirmed || this.mcpConfirmGates.get(serverName)?.includes(subcommand)) {
					span.setAttribute("mcp.registry.outcome", "confirmation_required");
					throw new Error(mcpApprovalUnavailable(serverName, subcommand));
				}
				span.setAttribute("mcp.registry.outcome", "admitted");
				const { subcommand: _, ...toolArgs } = payload.args;
				return {
					entry: found,
					coercedArgs: coerceArgsFromSchema(toolArgs, found.tool.inputSchema),
				};
			},
		);
		const inputSchema = entry.tool.inputSchema;
		// Span attributes carry names, outcome, and size only — never arguments
		// or result content.
		const callOutcome = await inRelayChildSpan(
			"relay.tool_call.mcp.call_tool",
			{ "mcp.server": serverName, "mcp.subcommand": subcommand },
			async (span) => {
				try {
					const result = await client.callTool(subcommand, coercedArgs);
					span.setAttributes({
						"mcp.outcome": result.isError ? "tool_error" : "ok",
						"mcp.result_bytes": Buffer.byteLength(result.content ?? "", "utf8"),
					});
					return { kind: "result" as const, result };
				} catch (error) {
					// R-MO11: an oauth-configured server on the OWNING host raised a challenge
					// instead of running. Settle the RELAYED call the same way the local path
					// does — return the actionable auth_challenge_raised text as a SUCCESS
					// result (exit_code 0), never a relay error — so the requester persists it
					// as an ordinary tool result and writes its local waiter (R-MO14/R-MO15).
					// The requester never dangles across the consent step (R-MO11). The typed
					// error class travels by name; owner and requester share @bound/agent.
					if (error instanceof AuthChallengeRaisedError) {
						span.setAttributes({
							"mcp.outcome": "auth_challenge",
							"mcp.result_bytes": Buffer.byteLength(error.outcomeText, "utf8"),
						});
						return { kind: "auth_challenge" as const, outcomeText: error.outcomeText };
					}
					span.setAttribute("mcp.outcome", "exception");
					throw error;
				}
			},
		);
		if (callOutcome.kind === "auth_challenge") {
			const settled: ResultPayload = {
				stdout: callOutcome.outcomeText,
				stderr: "",
				exit_code: 0,
				execution_ms: 0,
			};
			return JSON.stringify(settled);
		}
		const result = callOutcome.result;
		const resultPayload: ResultPayload = {
			stdout: result.content,
			// Mirror the local dispatch path: a failed call echoes the tool's
			// parameter summary so the calling host's model can self-correct
			// instead of blind-mutating args across retries.
			stderr: result.isError ? result.content + formatToolParamHint(subcommand, inputSchema) : "",
			exit_code: result.isError ? 1 : 0,
			execution_ms: 0,
		};
		return JSON.stringify(resultPayload);
	}

	/**
	 * Return `client`'s policy-filtered dispatch registry, listing tools only on
	 * a cache miss (#411). The cache entry is keyed by client identity (a config
	 * reload swaps the client, starting a fresh entry), pinned to the connection
	 * generation (an in-place reconnect invalidates it), and dropped on
	 * `notifications/tools/list_changed`. `forceRefresh` bypasses the cache.
	 */
	private async resolveMcpDispatchRegistry(
		serverName: string,
		client: MCPClient,
		forceRefresh: boolean,
	): Promise<{ registry: Map<string, MCPDispatchEntry>; cacheHit: boolean }> {
		if (!this.mcpToolsListWatched.has(client)) {
			this.mcpToolsListWatched.add(client);
			// Optional call: test doubles may lack the hook (mirrors McpResourceFs).
			client.onToolsListChanged?.(() => {
				this.mcpRegistryCache.delete(client);
			});
		}
		const generation = client.getConnectionGeneration?.() ?? 0;
		const cached = this.mcpRegistryCache.get(client);
		if (!forceRefresh && cached && cached.generation === generation) {
			return { registry: cached.registry, cacheHit: true };
		}
		const tools = await client.listTools();
		const registry = buildMCPDispatchRegistry(
			tools,
			client.getConfig(),
			this.mcpConfirmGates.get(serverName) ?? [],
		);
		this.mcpRegistryCache.set(client, { generation, registry });
		return { registry, cacheHit: false };
	}

	private async executePlatformRequest(payload: PlatformRequestPayload): Promise<string> {
		if (!this.platformMcpRegistry) {
			throw new Error("Platform MCP registry not available on this host");
		}
		const client = this.platformMcpRegistry.getClient(payload.server_name);
		if (!client) {
			throw new Error(`Platform server '${payload.server_name}' not found on this host`);
		}

		// MCP SDK client.request() requires a Zod schema as second arg for response
		// validation. Use a permissive passthrough schema to accept any response shape.
		// Must be a real Zod v4 schema (has ._zod) so the SDK's isZ4Schema check passes.
		const { z } = await import("zod");
		const result = await client.request(
			{ method: payload.method, params: payload.params },
			z.object({}).passthrough(),
		);
		const resultPayload: ResultPayload = {
			stdout: JSON.stringify(result),
			stderr: "",
			exit_code: 0,
			execution_ms: 0,
		};
		return JSON.stringify(resultPayload);
	}

	private async executeResourceRead(payload: ResourceReadPayload): Promise<string> {
		// Named server: read from exactly that client and answer with a JSON
		// envelope so binary `blob` resources (base64 + isBinary) survive the hop.
		if (payload.server_name) {
			const client = this.mcpClients.get(payload.server_name);
			if (!client?.isConnected()) {
				throw new Error(`MCP server "${payload.server_name}" is not connected on this host`);
			}
			const resource = await client.readResource(payload.resource_uri);
			const envelope: ResourceReadResult = {
				[RESOURCE_READ_ENVELOPE_MARKER]: 1,
				uri: resource.uri,
				content: resource.content,
				isBinary: resource.isBinary,
				...(resource.mimeType ? { mimeType: resource.mimeType } : {}),
			};
			const resultPayload: ResultPayload = {
				stdout: JSON.stringify(envelope),
				stderr: "",
				exit_code: 0,
				execution_ms: 0,
			};
			return JSON.stringify(resultPayload);
		}

		// Legacy unnamed read: scan every client, answer with the raw content.
		let lastError: Error | null = null;
		for (const client of this.mcpClients.values()) {
			try {
				const resource = await client.readResource(payload.resource_uri);
				const resultPayload: ResultPayload = {
					stdout: resource.content,
					stderr: "",
					exit_code: 0,
					execution_ms: 0,
				};
				return JSON.stringify(resultPayload);
			} catch (error) {
				lastError = error as Error;
			}
		}

		throw lastError || new Error(`Could not read resource: ${payload.resource_uri}`);
	}

	private async executePromptInvoke(payload: PromptInvokePayload): Promise<string> {
		// Prompt names typically include server prefix (e.g., "server-name:prompt-name")
		// Try each client
		let lastError: Error | null = null;
		for (const client of this.mcpClients.values()) {
			try {
				const result = await client.invokePrompt(
					payload.prompt_name,
					payload.prompt_args as Record<string, string>,
				);
				const resultPayload: ResultPayload = {
					stdout: result.messages.map((m) => `${m.role}: ${m.content}`).join("\n"),
					stderr: "",
					exit_code: 0,
					execution_ms: 0,
				};
				return JSON.stringify(resultPayload);
			} catch (error) {
				lastError = error as Error;
			}
		}

		throw lastError || new Error(`Could not invoke prompt: ${payload.prompt_name}`);
	}

	private async executeCacheWarm(_entry: RelayInboxEntry | RelayOutboxEntry): Promise<string> {
		// Prompt-cache warming is performed by local cache_warm_poke notification turns.
		// This legacy relay request deliberately ignores payload data: a relay peer
		// must never turn it into a host filesystem read.
		const resultPayload: ResultPayload = {
			stdout: "cache_warm acknowledged",
			stderr: "",
			exit_code: 0,
			execution_ms: 0,
		};
		return JSON.stringify(resultPayload);
	}

	/**
	 * Write a relay response; for a `tool_call`, inside a
	 * `relay.tool_call.response.persist` child of the receive span (#411).
	 */
	private persistResponse(entry: RelayInboxEntry, kind: "result" | "error", payload: string): void {
		if (entry.kind !== "tool_call") {
			this.writeResponse(entry, kind, payload);
			return;
		}
		const span = getTracer().startSpan("relay.tool_call.response.persist", {
			attributes: {
				"relay.response.kind": kind,
				"relay.response.bytes": Buffer.byteLength(payload, "utf8"),
			},
		});
		try {
			this.writeResponse(entry, kind, payload);
		} catch (error) {
			span.recordException(error instanceof Error ? error : new Error(String(error)));
			span.setStatus({
				code: SpanStatusCode.ERROR,
				message: error instanceof Error ? error.message : String(error),
			});
			throw error;
		} finally {
			span.end();
		}
	}

	/** Step 6: writes an external wake's single answer through writeResponse, with the long external expiry. */
	private externalAnswerWriter(
		requestEntry: RelayInboxEntry,
		idempotencyKey?: string,
	): NonNullable<Parameters<typeof answerExternalWake>[1]["write"]> {
		return (_db, _wakeId, _source, _site, kind, body) =>
			this.writeResponse(
				requestEntry,
				kind,
				JSON.stringify(body),
				EXTERNAL_WAKE_ANSWER_TTL_MS,
				idempotencyKey,
			);
	}

	/**
	 * The repeat-answer path: a settled link's recorded answer is written again (same body,
	 * EXTERNAL_WAKE_ANSWER_TTL_MS) to `entry.source_site_id`, under `idempotencyKey` (default
	 * `response:<wake id>`, whose fence keeps a repeated wake's copy single). An erased or
	 * stale wake keeps no text here: the reply and the stub commit together, announced after.
	 */
	private resendRecordedExternalAnswer(
		entry: RelayInboxEntry,
		recorded: { kind: "result" | "error"; body: Record<string, unknown> },
		idempotencyKey?: string,
	): void {
		const reason = recorded.kind === "error" ? recorded.body.reason : undefined;
		const textless =
			reason === EXTERNAL_WAKE_ERASED_REASON || reason === EXTERNAL_WAKE_STALE_REASON;
		const resent = withTx(
			this.db,
			() => {
				const written = this.writeResponse(
					entry,
					recorded.kind,
					JSON.stringify(recorded.body),
					EXTERNAL_WAKE_ANSWER_TTL_MS,
					idempotencyKey,
				);
				if (textless) stubExternalWakeText(this.db, entry.id);
				return written;
			},
			{ immediate: true },
		);
		if (resent) emitDurableWorkWritten([resent]);
	}

	/**
	 * An open link whose turn record ended is settled from that record and answered once.
	 * Null when the turn still runs or its record is not here: nothing changes, nothing is sent.
	 */
	private settleEndedExternalWakeLink(
		entry: RelayInboxEntry,
		turnId: string | null,
		idempotencyKey?: string,
	): ReturnType<typeof answerExternalWake> {
		const answered = withTx(
			this.db,
			() => {
				const status = turnId
					? this.db
							.query<{ status: string | null }, [string]>("SELECT status FROM turns WHERE id = ?")
							.get(turnId)?.status
					: undefined;
				if (!status || status === "open") return null;
				const body = { wake_id: entry.id, turn_id: turnId, status, final_message_id: null };
				return answerExternalWake(this.db, {
					wakeId: entry.id,
					state: "finished",
					outcome: { kind: "result", body },
					siteId: this.siteId,
					write: this.externalAnswerWriter(entry, idempotencyKey),
				});
			},
			{ immediate: true },
		);
		if (answered?.reply) emitDurableWorkWritten([answered.reply]);
		return answered;
	}

	/**
	 * Item 1 (decision): the only_if_unstarted question found a wake that ended or was refused.
	 * Its stored answer goes again to the wake's starting host only (`starter`, the stop's
	 * verified sender), under the question's own key, so no older copy on any host fences it.
	 * No turn, no notice; an open link whose turn ended is settled, as a repeated wake would
	 * settle it, and one whose turn record is missing here is settled interrupted (R-ET82).
	 */
	private answerEndedExternalWakeAgain(wakeId: string, starter: string, key: string): void {
		const link = readExternalWakeTurn(this.db, wakeId);
		if (!link) return;
		const entry = {
			id: wakeId,
			source_site_id: starter,
			kind: "notify_wakeup",
			ref_id: null,
			idempotency_key: `notify:${wakeId}`,
			stream_id: null,
			payload: "{}",
			expires_at: null,
			received_at: new Date().toISOString(),
			processed: 0,
			trace_context: null,
		} as unknown as RelayInboxEntry;
		if (link.state === "open") {
			const status = link.turn_id
				? this.db
						.query<{ status: string | null }, [string]>("SELECT status FROM turns WHERE id = ?")
						.get(link.turn_id)?.status
				: undefined;
			if (!status) interruptExternalWakeTurn(this.db, wakeId, this.siteId);
			else this.settleEndedExternalWakeLink(entry, link.turn_id, key);
			return;
		}
		const recorded = parseExternalWakeOutcome(link);
		if (!recorded) {
			this.logger.error("[relay] Expired external wake has an unreadable recorded outcome", {
				wakeId,
				state: link.state,
			});
			return;
		}
		this.resendRecordedExternalAnswer(entry, recorded, key);
	}

	private writeResponse(
		requestEntry: RelayInboxEntry | RelayOutboxEntry,
		kind: "result" | "error",
		payload: string,
		timeoutMs = 5 * 60 * 1000,
		idempotencyKey = `response:${requestEntry.id}`,
	): { id: string; target_site_id: string } | null {
		const targetSiteId = requestEntry.source_site_id;
		if (!targetSiteId) {
			throw new Error("Request entry has no source_site_id");
		}
		// Responses ride the same durable transport as requests. The durable dedup key is `response:<requestId>` — one
		// request yields exactly one response outcome (result XOR error), so a
		// redelivered transfer of the SAME row is fenced by (kind, idempotency_key).
		const routed = routeRelayResponse(this.db, {
			targetSiteId,
			sourceSiteId: this.siteId,
			kind,
			refId: requestEntry.id,
			idempotencyKey,
			streamId: requestEntry.stream_id ?? undefined,
			payload,
			timeoutMs,
			traceContext:
				serializeRelayTraceCarrier(parseTraceCarrier(requestEntry.trace_context)) ?? undefined,
			topologyRole: this.appCtx ? resolveTopologyRole(this.appCtx.optionalConfig) : undefined,
		});
		if (routed.path === "error") {
			throw new RelayResponseRoutingError(routed.targetSiteId, routed.reason);
		}
		// Standalone writes emit inline; transactional callers emit this receipt after commit.
		return routed.inserted
			? {
					id: routed.id,
					target_site_id: routed.path === "local" ? LOCAL_WORK_TARGET : targetSiteId,
				}
			: null;
	}

	private writeStreamChunk(
		requestEntry: RelayInboxEntry,
		kind: "stream_chunk" | "stream_end",
		streamId: string,
		seq: number,
		chunks: StreamChunk[],
	): void {
		if (!requestEntry.source_site_id) return;
		const chunkPayload: StreamChunkPayload = { chunks, seq };
		// Chunk rows are seq-scoped (stream:<streamId>:<seq>) so distinct seqs
		// coexist while a redelivered chunk transfer dedupes on the fence. Chunk rows
		// are kind-scoped short-TTL (5min registry class); the consumer
		// (relay-stream$) folds the durable rows into its seq-dedup loop.
		const routed = routeRelayResponse(this.db, {
			targetSiteId: requestEntry.source_site_id,
			sourceSiteId: this.siteId,
			kind,
			refId: requestEntry.id,
			idempotencyKey: `stream:${streamId}:${seq}`,
			streamId,
			payload: JSON.stringify(chunkPayload),
			timeoutMs: 10 * 60 * 1000, // 10 min expiry for chunks
			traceContext:
				serializeRelayTraceCarrier(parseTraceCarrier(requestEntry.trace_context)) ?? undefined,
			topologyRole: this.appCtx ? resolveTopologyRole(this.appCtx.optionalConfig) : undefined,
		});
		if (routed.path === "error") {
			throw new RelayResponseRoutingError(routed.targetSiteId, routed.reason);
		}
	}

	private pruneIdempotencyCache(): void {
		const now = Date.now();
		for (const [key, value] of this.idempotencyCache) {
			if (value.expiresAt <= now) {
				this.idempotencyCache.delete(key);
			}
		}
	}

	/**
	 * The sender of an `intake` row that reached this host within the liveness window.
	 * It was connected then, even if its heartbeat is still behind in the changelog
	 * (#1001). The row's local insert time decides, so a row that waited here proves
	 * nothing about its sender now.
	 */
	private justConnectedSender(entry: RelayInboxEntry): string | undefined {
		const arrivedAt = getDurableWork(this.db, entry.id)?.created_at ?? null;
		const fresh = isHostFresh({ modified_at: arrivedAt, online_at: null }, this.now());
		return fresh ? entry.source_site_id : undefined;
	}

	/**
	 * Select the best host to process an intake message.
	 * Tiers (in order): platform affinity → model match → tool match → first live host.
	 *
	 * Every tier picks from the same live hosts: this one, the sender of a row that just
	 * arrived ({@link justConnectedSender}), and peers whose heartbeat is fresh
	 * ({@link isHostFresh}). With no other candidate the message runs here (#1001).
	 */
	private selectIntakeHost(threadId: string, platform?: string, liveSender?: string): string {
		const hosts = listIntakeHostCandidates(this.db).filter(
			(host) =>
				host.site_id === this.siteId ||
				host.site_id === liveSender ||
				isHostFresh(host, this.now()),
		);

		// Tier 0: Platform affinity — if the intake specifies a platform, route to
		// the host that advertises it so platform tools are available locally.
		if (platform) {
			for (const host of hosts) {
				if (!host.platforms) continue;
				try {
					const platforms = JSON.parse(host.platforms) as unknown;
					if (Array.isArray(platforms) && platforms.includes(platform)) return host.site_id;
				} catch {
					// Corrupted JSON — skip this host
				}
			}
		}

		// Tier 2: Model match — use threads.model_hint (authoritative model preference)
		try {
			const threadHint = this.db
				.query<{ model_hint: string | null }, [string]>(
					"SELECT model_hint FROM threads WHERE id = ?",
				)
				.get(threadId);

			if (threadHint?.model_hint) {
				for (const host of hosts) {
					if (!host.models) continue;
					const modelsResult = parseJsonSafe(hostModelsSchema, host.models, "Tier 2 models");
					if (!modelsResult.ok) {
						this.logger.warn(
							`selectIntakeHost Tier 2: Skipping host ${host.site_id} with corrupted models`,
							{ error: modelsResult.error },
						);
						continue;
					}
					const models = modelsResult.value;
					// Check if any model entry matches (handle both string[] and HostModelEntry[] formats)
					const hasMatch = models.some((m) =>
						typeof m === "string" ? m === threadHint.model_hint : m.id === threadHint.model_hint,
					);
					if (hasMatch) return host.site_id;
				}
			}
		} catch {
			// turns table missing or other error — fall through
		}

		// Tier 3: Tool match — find the host with the most tools matching this thread's tool usage.
		// Uses the tool_name column on messages (populated for role='tool' result messages).
		let threadTools: string[] = [];
		try {
			threadTools = this.db
				.query<{ tool_name: string }, [string]>(
					`SELECT DISTINCT tool_name
					 FROM messages
					 WHERE thread_id = ? AND role = 'tool' AND tool_name IS NOT NULL
					 LIMIT 50`,
				)
				.all(threadId)
				.map((r) => r.tool_name);
		} catch {
			// messages table missing or other error — fall through
		}

		if (threadTools.length > 0) {
			let bestHost: string | null = null;
			let bestScore = 0;
			for (const host of hosts) {
				if (!host.mcp_tools) continue;
				const toolsResult = parseJsonSafe(hostMcpToolsSchema, host.mcp_tools, "Tier 3 mcp_tools");
				if (!toolsResult.ok) {
					this.logger.warn(
						`selectIntakeHost Tier 3: Skipping host ${host.site_id} with corrupted mcp_tools`,
						{ error: toolsResult.error },
					);
					continue;
				}
				const hostToolNames = toolsResult.value;
				const score = threadTools.filter((t) => hostToolNames.includes(t)).length;
				if (score > bestScore) {
					bestScore = score;
					bestHost = host.site_id;
				}
			}
			if (bestHost) return bestHost;
		}

		// Tier 4: fallback to the first live host.
		return hosts[0]?.site_id ?? this.siteId;
	}

	/**
	 * Serve a relayed decide() call on this host's decision backend. The answer
	 * rides the stream lane as one `stream_end` frame holding a single `done`
	 * chunk: `usage` carries input tokens with `output_tokens: 0` (decision
	 * models bill input only), `cost_usd` / `cost_breakdown` / `pricing_source`
	 * are priced here under the shared precedence rule, and `decision` carries
	 * the answers. Route health settles exactly like a chat relay.
	 */
	private async executeDecision(
		entry: RelayInboxEntry,
		payload: InferenceRequestPayload,
		streamId: string,
		resolvedModelId: string,
		decision: NonNullable<InferenceRequestPayload["decision"]>,
		decide: NonNullable<LLMBackend["decide"]>,
		routeRequest: RouteRequest,
	): Promise<void> {
		const abortController = new AbortController();
		this.activeInferenceStreams.set(entry.id, abortController);
		const startedAt = Date.now();
		const heartbeatTimer = setInterval(() => {
			this.writeStreamChunk(entry, "stream_chunk", streamId, seq++, []);
		}, 1_000);
		let seq = 0;
		const parentContext = extractTraceContext(parseTraceCarrier(entry.trace_context));
		const tracer = trace.getTracer("bound.relay-hub");
		const span = tracer.startSpan(
			"llm.decision.request",
			{ attributes: { "llm.model": payload.model, "llm.modality": "decision" } },
			parentContext,
		);
		const credential = { renewed: false };
		try {
			this.logger.info("[relay] Inference started", {
				streamId,
				requestId: entry.id,
				sourceSiteId: entry.source_site_id,
			});
			const result = await this.sendWithCredentialRefresh(
				routeRequest,
				resolvedModelId,
				abortController.signal,
				credential,
				() => false,
				() =>
					decide({
						threadId: payload.threadId ?? `legacy-relay-${streamId}`,
						state: decision.state,
						questions: decision.questions as DecisionParams["questions"],
						signal: abortController.signal,
					}),
			);
			if (abortController.signal.aborted) {
				this.writeResponse(entry, "error", JSON.stringify(abortedStreamError(abortController)));
				return;
			}
			const catalogPricing = this.modelRouter?.getResolvedPricing(resolvedModelId);
			const resolved = resolveTurnCost({
				modelId: resolvedModelId,
				usage: {
					inputTokens: result.usage.input_tokens,
					outputTokens: 0,
					cacheReadTokens: result.usage.cache_read_tokens,
					cacheWriteTokens: result.usage.cache_write_tokens,
					cacheWrite1hTokens: null,
				},
				backends: this.appCtx?.config.modelBackends.backends ?? [],
				providerCostUsd: result.cost_usd,
				providerBreakdown: result.cost_breakdown ?? null,
				catalogPricing: catalogPricing?.pricing,
				catalogPricingSource: catalogPricing?.source,
			});
			const done: StreamChunk = {
				type: "done",
				usage: {
					input_tokens: result.usage.input_tokens,
					output_tokens: 0,
					cache_read_tokens: result.usage.cache_read_tokens,
					cache_write_tokens: result.usage.cache_write_tokens,
					estimated: false,
				},
				...(resolved.cost !== null && { cost_usd: resolved.cost }),
				...(resolved.breakdown && { cost_breakdown: resolved.breakdown }),
				...(resolved.source !== "unknown" && { pricing_source: resolved.source }),
				decision: {
					model: result.model,
					answers: result.answers,
					...(result.id !== undefined && { id: result.id }),
				},
			};
			this.writeStreamChunk(entry, "stream_end", streamId, seq++, [done]);
			span.setAttribute("llm.usage.input_tokens", result.usage.input_tokens);
			span.setStatus({ code: SpanStatusCode.OK });
			this.recordExecutorOutcome(routeRequest, resolvedModelId, { ok: true });
		} catch (err) {
			const error = err instanceof Error ? err : new Error(String(err));
			span.recordException(error);
			span.setStatus({ code: SpanStatusCode.ERROR, message: error.message });
			if (!abortController.signal.aborted) {
				this.recordExecutorOutcome(routeRequest, resolvedModelId, {
					ok: false,
					error: err,
					credential,
					request: [decision],
				});
			}
			this.logger.error("[relay] Decision failed", {
				model: payload.model,
				source: entry.source_site_id,
				streamId,
				elapsedMs: Date.now() - startedAt,
				error: error.message,
			});
			this.writeResponse(
				entry,
				"error",
				JSON.stringify(
					abortController.signal.aborted
						? abortedStreamError(abortController)
						: { error: String(err), retriable: true, ...llmErrorRelayMetadata(err) },
				),
			);
		} finally {
			span.end();
			clearInterval(heartbeatTimer);
			this.activeInferenceStreams.delete(entry.id);
		}
	}

	private async executeInference(
		entry: RelayInboxEntry,
		payload: InferenceRequestPayload,
	): Promise<void> {
		const FLUSH_INTERVAL_MS = 200;
		const FLUSH_BUFFER_BYTES = 4096;

		// Extract trace context from relay entry if present (AC5.2)
		const traceContextStr = entry.trace_context;
		let traceCarrier: Record<string, string> | null = null;
		if (traceContextStr) {
			try {
				traceCarrier = JSON.parse(traceContextStr) as Record<string, string>;
			} catch {
				this.logger?.warn("relay-processor: malformed trace_context, skipping tracing", {
					entryId: entry.id,
				});
			}
		}
		const parentContext = extractTraceContext(traceCarrier);
		let collectedSpans: SerializedSpan[] = [];

		// stream_id comes from the inbox entry (set by the requester in RELAY_STREAM)
		const streamId = entry.stream_id;
		if (!streamId) {
			this.writeResponse(
				entry,
				"error",
				JSON.stringify({ error: "Missing stream_id on inference request", retriable: false }),
			);
			return;
		}

		// Check model availability
		if (!this.modelRouter) {
			this.writeResponse(
				entry,
				"error",
				JSON.stringify({ error: "No model router configured on this host", retriable: false }),
			);
			return;
		}

		const router = this.modelRouter;
		const wantsDecision = payload.decision !== undefined;
		const isDecisionBackend = (id: string) =>
			isDecisionModality(router.getEffectiveCapabilities(id));
		const resolveModelId = (): string | undefined => {
			if (payload.route_id !== undefined) {
				// The requester already selected this route. A stale advertisement must
				// not silently send the request to a different backend under the alias.
				return router
					.listAllBackendIds()
					.find((id) => router.getRouteId(id) === payload.route_id && !router.isNotReady(id));
			}
			if (router.tryGetBackend(payload.model)) {
				// Legacy literal IDs are explicit too; never reinterpret a mismatch as
				// permission to use a modality-compatible sibling.
				return router.isNotReady(payload.model) ? undefined : payload.model;
			}
			// Legacy logical hints have no selected route. Filter before ranking;
			// prefer a healthy compatible route, then preserve lexical tie-breaking.
			const matches = router.listLocalBackendIdsForHint(payload.model);
			const compatible = matches.filter((id) => isDecisionBackend(id) === wantsDecision);
			return compatible.find((id) => !router.isRateLimited(id)) ?? compatible[0] ?? matches[0];
		};
		let resolvedModelId = resolveModelId();
		// Right after a restart the model list may still be loading (#1075): wait a
		// bounded time for it rather than answering `Model not available`. This runs
		// on the detached stream, so other requests keep flowing meanwhile.
		if (resolvedModelId === undefined && router.listPendingLineupIds().length > 0) {
			const deadline = Date.now() + MODEL_LINEUP_WAIT_MS;
			while (
				resolvedModelId === undefined &&
				router.listPendingLineupIds().length > 0 &&
				Date.now() < deadline &&
				!this.stopped
			) {
				await Bun.sleep(MODEL_LINEUP_POLL_MS);
				if (
					this.pendingCancels.has(entry.id) ||
					hasDurableCancelForRequest(this.db, entry.id, this.siteId)
				) {
					this.pendingCancels.delete(entry.id);
					this.logger.info("[relay] Inference request cancelled while the model list loaded", {
						streamId,
						requestId: entry.id,
					});
					this.writeResponse(
						entry,
						"error",
						JSON.stringify({ error: "cancelled by requester", retriable: false }),
					);
					return;
				}
				resolvedModelId = resolveModelId();
			}
			if (resolvedModelId === undefined && this.stopped) {
				this.writeResponse(
					entry,
					"error",
					JSON.stringify({ error: EXECUTOR_SHUTDOWN_ERROR, retriable: true }),
				);
				return;
			}
		}
		const backend = resolvedModelId === undefined ? null : router.tryGetBackend(resolvedModelId);
		if (resolvedModelId === undefined || !backend) {
			this.writeResponse(
				entry,
				"error",
				JSON.stringify({
					error: `Model not available on this host: ${payload.model}${payload.route_id ? ` (route ${payload.route_id})` : ""}`,
					retriable: false,
				}),
			);
			return;
		}

		const backendCaps = router.getEffectiveCapabilities(resolvedModelId) ?? backend.capabilities();
		const decide = backend.decide?.bind(backend);
		if (wantsDecision !== isDecisionModality(backendCaps) || (wantsDecision && !decide)) {
			this.writeResponse(
				entry,
				"error",
				JSON.stringify({
					error: `Model "${payload.model}" on this host is not a ${wantsDecision ? "decision" : "chat"} model for this request (backend "${resolvedModelId}")`,
					retriable: false,
					code: "inference_modality_mismatch",
				} satisfies ErrorPayload),
			);
			return;
		}
		// R-ET21: an external route runs whole turns, so it cannot serve a request
		// whose caller runs the tools, or a decision call (R-ET20). Reuse the
		// request-scoped rejection code every peer already decodes: it backs off no
		// route and is never retried on the same route.
		if (
			router.getTurnMode(resolvedModelId) === "external" &&
			(wantsDecision || (Array.isArray(payload.tools) && payload.tools.length > 0))
		) {
			this.writeResponse(
				entry,
				"error",
				JSON.stringify({
					error: `Model "${payload.model}" on this host runs whole turns in an external harness and does not serve ${wantsDecision ? "decision calls" : "requests with tool definitions"} (backend "${resolvedModelId}")`,
					retriable: false,
					code: "inference_modality_mismatch",
				} satisfies ErrorPayload),
			);
			return;
		}
		// The request's claim on this host's route health, opened in the same tick as the
		// backend call. A peer's request never holds a trial: only this host claims one.
		const openRequest = () => router.openRouteRequest({ keys: [resolvedModelId], backend });
		if (payload.decision && decide) {
			await this.executeDecision(
				entry,
				payload,
				streamId,
				resolvedModelId,
				payload.decision,
				decide,
				openRequest(),
			);
			return;
		}

		// Resolve the delegated context from segments (R-UD2 / R-UD10). The
		// consumer NEVER re-assembles: it resolves inline segments verbatim and
		// rebuilds each range segment byte-for-byte from its OWN confirmed-synced
		// message rows via the same Stage-1 finder + annotator the producer used.
		// `resolveSegments` has no access to assembleContext / an AssemblyAuthority
		// — consumer re-assembly is structurally unrepresentable. A range that
		// points past available rows throws (cannot happen by construction since
		// the producer gates on last_confirmed, R-UD6).
		let messages: ReturnType<typeof resolveSegments>;
		try {
			messages = resolveSegments(payload.segments, this.db, payload.nowMs);
		} catch {
			this.logger.warn("[relay] Failed to resolve inference context segments", {
				streamId,
				requestId: entry.id,
			});
			this.writeResponse(
				entry,
				"error",
				JSON.stringify({
					error: `Failed to resolve context segments (stream ${streamId})`,
					// Retriable: a range row may simply not have synced yet on this
					// consumer. By construction (last_confirmed gate) this should not
					// happen, but if it does, a retry after sync converges can succeed.
					retriable: true,
				}),
			);
			return;
		}

		// Defense-in-depth: strip `{role:"cache"}` markers if the local backend
		// can't cache. Requesters gate placement on the remote host's advertised
		// capabilities, but stale hosts-table data or pre-fix requester binaries
		// can still send markers to a non-caching backend. Without this strip,
		// those markers reach AWS as providerOptions.bedrock.cachePoint and
		// trigger 403 "unsupported model or your request did not allow prompt
		// caching." See docs/design/sync-protocol.md for the capability flow.
		messages = stripCacheMarkersIfUnsupported(messages, backendCaps);

		// R-ET14, beside R-ET21: an external route serves no one-off call with an image. The
		// same request-scoped rejection code: it backs off no route and is never retried here.
		if (
			router.getTurnMode(resolvedModelId) === "external" &&
			messages.some(
				(m) => typeof m.content !== "string" && m.content.some((b) => b.type === "image"),
			)
		) {
			this.writeResponse(
				entry,
				"error",
				JSON.stringify({
					error: `Model "${payload.model}" on this host runs whole turns in an external harness and does not serve a call with an image (backend "${resolvedModelId}")`,
					retriable: false,
					code: "inference_modality_mismatch",
				} satisfies ErrorPayload),
			);
			return;
		}

		// AC4.3: Record relay cycle for inference request receipt
		try {
			recordRelayCycle(this.db, {
				direction: "inbound",
				peer_site_id: entry.source_site_id,
				kind: "inference",
				delivery_method: "sync",
				latency_ms: null, // not known yet at request start
				expired: false,
				success: true,
			});
		} catch (error) {
			this.logger.warn("Failed to record relay metrics", {
				kind: "inference",
				direction: "inbound",
				error: error instanceof Error ? error.message : String(error),
			});
		}
		// Set up AbortController for cancel support (AC3.4)
		const abortController = new AbortController();
		this.activeInferenceStreams.set(entry.id, abortController);

		let seq = 0;
		let chunkBuffer: StreamChunk[] = [];
		let bufferBytes = 0;
		let lastFlushTime = Date.now();
		const inferenceStartTime = Date.now();
		const heartbeatTimer = setInterval(() => {
			// Empty sequenced payload: proves the relay consumer and backend call are
			// alive without fabricating a model chunk. The requester consumes it as
			// first/in-flight activity and emits nothing to the agent loop.
			this.writeStreamChunk(entry, "stream_chunk", streamId, seq++, []);
		}, 1_000);

		const flush = (isFinal: boolean): void => {
			if (chunkBuffer.length === 0 && !isFinal) return;
			const kind = isFinal ? "stream_end" : "stream_chunk";
			this.logger.info("[relay] Inference flush", {
				kind,
				seq,
				chunks: chunkBuffer.length,
				bytes: bufferBytes,
				streamId,
				elapsedMs: Date.now() - inferenceStartTime,
			});
			this.writeStreamChunk(entry, kind, streamId, seq, [...chunkBuffer]);
			// Record relay cycle for each flush
			try {
				recordRelayCycle(this.db, {
					direction: "inbound",
					peer_site_id: entry.source_site_id,
					kind,
					delivery_method: "sync",
					latency_ms: Date.now() - inferenceStartTime,
					expired: false,
					success: true,
				});
			} catch (error) {
				this.logger.warn("Failed to record relay metrics", {
					kind,
					direction: "inbound",
					error: error instanceof Error ? error.message : String(error),
				});
			}
			seq++;
			chunkBuffer = [];
			bufferBytes = 0;
			lastFlushTime = Date.now();
		};
		const routeRequest = openRequest();
		const credential = { renewed: false };
		let hasOutput = false;

		// Set up scoped trace collector if trace context is present (AC5.2, AC5.3)
		const runInferenceWithTracing = async (): Promise<void> => {
			// Do not pass payload.model to chat() — it's a logical ID (e.g., "opus")
			// that the model router already resolved to this backend. The backend has
			// its own configured model identifier (e.g., the full Bedrock ARN).
			// Passing the alias would override the ARN and cause Bedrock to reject it.
			// Fall back to the local model router's thinking / effort config when
			// the requester doesn't include them in the payload — the remote host
			// knows its own backend capabilities better than a distant caller.
			if (!this.modelRouter) {
				throw new Error("Model router is not available");
			}
			const effectiveThinking =
				payload.thinking ?? this.modelRouter.getThinkingConfig(resolvedModelId);
			// Effort resolves HERE, on the executing host (§5.6): an invocation-level
			// payload.effort wins, then this host's replica of routing.model_efforts
			// / routing.default_effort, then the static backend config. The router's
			// reasoning gates apply to whichever level won.
			const effectiveEffort = resolveRuntimeEffort(this.db, this.modelRouter, resolvedModelId, {
				...(payload.effort !== undefined && { explicit: payload.effort }),
			});
			// Defense-in-depth: clamp the requester's max_tokens to this host's
			// per-backend cap. Without this, a stale requester binary (or a hub
			// routing decision made against stale peer capabilities) can send an
			// invalid ceiling. When both values are absent, the helper supplies the
			// same conservative 8k fallback reserved by context assembly — never a
			// provider-defined model maximum.
			const localMaxOutputTokens = this.modelRouter.getMaxOutputTokens(resolvedModelId);
			const effectiveMaxTokens = clampMaxOutputTokens(payload.max_tokens, localMaxOutputTokens);
			this.logger.info("[relay] Inference started", {
				streamId,
				requestId: entry.id,
				sourceSiteId: entry.source_site_id,
				backendId: resolvedModelId,
				routeId: this.modelRouter.getRouteId(resolvedModelId) ?? null,
				requestedRouteId: payload.route_id ?? null,
			});
			const openStream = () =>
				backend.chat({
					// Compatibility-only fallback for requests spooled before threadId existed.
					// New producers always preserve the originating Bound thread exactly.
					threadId: payload.threadId ?? `legacy-relay-${streamId}`,
					messages,
					tools: payload.tools,
					system: payload.system,
					max_tokens: effectiveMaxTokens,
					temperature: payload.temperature,
					top_p: payload.top_p,
					tool_choice: payload.tool_choice,
					thinking: effectiveThinking,
					effort: effectiveEffort,
					cache_ttl: payload.cache_ttl ?? router.getCacheTtl(resolvedModelId),
					// R-RT18 / §7.3 step 2: forward the resolved fallback chain so the
					// executing driver can run inline credit redemption on a remote turn.
					// Without these the driver sees fallback_models === undefined and
					// resolveFallbackTargetFromParams returns null. Not subject to the
					// invariant #11 model-alias passthrough rule — these are logical IDs
					// the driver compares against its own endpoint, not a backend model.
					fallback_policy: payload.fallback_policy,
					fallback_models: payload.fallback_models,
					// R-ET12: the answer's schema, for a harness that takes one.
					...(payload.output_schema !== undefined && { outputSchema: payload.output_schema }),
					resolveFileRef: createFileRefResolver(this.db, {
						threadId: payload.threadId,
						taskId: payload.taskId,
						operatorUserId: hostOperatorUserId(this.appCtx?.config),
					}),
					signal: abortController.signal,
				});

			const relayStream = async (): Promise<void> => {
				for await (const chunk of openStream()) {
					// AC3.4: Check abort signal (cancel from requester)
					if (abortController.signal.aborted) break;
					if (chunk.type === "error" || isModelOutputChunk(chunk)) hasOutput = true;

					// Stamp authoritative cost on the done chunk before it leaves the hub
					// under one precedence rule, shared with the local loop: explicit
					// operator pricing wins (the hub holds the real pricing config; the
					// initiating spoke is often hub-only mode with none), otherwise a
					// provider-reported cost already on the chunk (e.g. the Copilot driver's
					// catalog pricing), otherwise 0. Mirrors the per-backend hand-off pattern
					// for cache_ttl/thinking/effort/max_tokens (CONTRIBUTING.md invariant #17).
					let outChunk: StreamChunk = chunk;
					if (chunk.type === "done") {
						const backends = this.appCtx?.config.modelBackends.backends ?? [];
						// The hub serves this turn; price it from its own catalog-resolved
						// pricing when the operator set no explicit override. The requesting
						// spoke is often hub-only and holds no pricing config of its own.
						// An inline credited retry served this attempt on another model: price
						// it against that model's local backend when this host has one.
						const servedBackendId = chunk.served_model
							? this.modelRouter?.resolveLocalBackendIdForHint(chunk.served_model)
							: null;
						const pricedModelId = servedBackendId ?? resolvedModelId;
						const catalogPricing = this.modelRouter?.getResolvedPricing(pricedModelId);
						const resolved = resolveTurnCost({
							modelId: pricedModelId,
							usage: {
								inputTokens: chunk.usage.input_tokens,
								outputTokens: chunk.usage.output_tokens,
								cacheReadTokens: chunk.usage.cache_read_tokens,
								cacheWriteTokens: chunk.usage.cache_write_tokens,
								cacheWrite1hTokens: chunk.usage.cache_write_1h_tokens ?? null,
								...(chunk.usage.cache_write_split !== undefined && {
									cacheWriteSplit: chunk.usage.cache_write_split,
								}),
							},
							backends,
							providerCostUsd: chunk.cost_usd,
							// A Copilot-driver done chunk already carries its catalog breakdown;
							// carry it through when the provider cost wins the precedence.
							providerBreakdown: chunk.cost_breakdown ?? null,
							catalogPricing: catalogPricing?.pricing,
							catalogPricingSource: catalogPricing?.source,
						});
						// Stamp the pricing source on the done chunk so the requester records it
						// into turns.cost_breakdown.source (requirement 3). The source rides as a
						// separate top-level field, independent of cost_breakdown, so it survives
						// even when the cost has no component split (a plain-number price(turn)
						// callback). An unknown source leaves pricing_source absent.
						const stampedSource = resolved.source !== "unknown" ? resolved.source : undefined;
						outChunk = resolved.breakdown
							? {
									...chunk,
									cost_usd: resolved.cost ?? undefined,
									cost_breakdown: resolved.breakdown,
									pricing_source: stampedSource,
								}
							: { ...chunk, cost_usd: resolved.cost ?? undefined, pricing_source: stampedSource };
					}

					chunkBuffer.push(outChunk);
					const chunkBytes = new TextEncoder().encode(JSON.stringify(outChunk)).byteLength;
					bufferBytes += chunkBytes;

					const elapsed = Date.now() - lastFlushTime;
					if (elapsed >= FLUSH_INTERVAL_MS || bufferBytes >= FLUSH_BUFFER_BYTES) {
						flush(false);
					}
				}
			};
			await this.sendWithCredentialRefresh(
				routeRequest,
				resolvedModelId,
				abortController.signal,
				credential,
				() => hasOutput,
				relayStream,
			);

			if (abortController.signal.aborted) {
				// AC3.4: Write error response indicating cancellation — or, when the
				// executor itself is stopping, a retriable shutdown error (#510).
				this.writeResponse(entry, "error", JSON.stringify(abortedStreamError(abortController)));
			} else {
				// Normal completion — final flush as stream_end (AC3.3)
				flush(true);
				this.recordExecutorOutcome(routeRequest, resolvedModelId, { ok: true });
			}
		};

		try {
			if (traceCarrier) {
				// Create scoped collector for hub-side tracing (AC5.2, AC5.3).
				// Stamp the executing hub's site ID on every span (issue #152) so the
				// re-exported delegated-inference spans arrive on the requesting spoke
				// tagged with the site that actually ran the loop.
				const collector = createScopedTraceCollector(this.appCtx?.siteId);
				const tracer = collector.getTracer("bound.relay-hub");

				await context.with(parentContext, async () => {
					const span = tracer.startSpan("relay.hub-inference");
					await context.with(trace.setSpan(context.active(), span), async () => {
						const providerSpan = tracer.startSpan("llm.provider.request", {
							attributes: { "llm.model": payload.model },
						});
						try {
							await context.with(trace.setSpan(context.active(), providerSpan), () =>
								runInferenceWithTracing(),
							);
							providerSpan.setStatus({ code: SpanStatusCode.OK });
							span.setStatus({ code: SpanStatusCode.OK });
						} catch (inferenceErr) {
							const error =
								inferenceErr instanceof Error ? inferenceErr : new Error(String(inferenceErr));
							providerSpan.recordException(error);
							providerSpan.setStatus({ code: SpanStatusCode.ERROR, message: error.message });
							span.recordException(error);
							span.setStatus({ code: SpanStatusCode.ERROR, message: error.message });
							throw inferenceErr;
						} finally {
							providerSpan.end();
							span.end();
						}
					});
				});

				collectedSpans = await collector.flush();
			} else {
				await runInferenceWithTracing();
			}
		} catch (err) {
			// A requester cancel aborts the provider stream; the resulting error says
			// nothing about the provider route, so it never touches route health.
			if (!abortController.signal.aborted) {
				this.recordExecutorOutcome(routeRequest, resolvedModelId, {
					ok: false,
					error: err,
					credential,
					request: [payload, messages],
				});
			}
			this.logger.error("[relay] Inference failed", {
				model: payload.model,
				source: entry.source_site_id,
				streamId: entry.stream_id,
				elapsedMs: Date.now() - inferenceStartTime,
				error: err instanceof Error ? err.message : String(err),
				statusCode: err instanceof LLMError ? err.statusCode : undefined,
			});
			// A backend that honours the abort signal throws instead of returning;
			// executor shutdown still reports the retriable shutdown error (#510).
			const isShutdown = abortController.signal.reason instanceof ExecutorShutdownError;
			this.writeResponse(
				entry,
				"error",
				JSON.stringify(
					isShutdown
						? abortedStreamError(abortController)
						: { error: String(err), retriable: true, ...llmErrorRelayMetadata(err) },
				),
			);
			try {
				recordRelayCycle(this.db, {
					direction: "inbound",
					peer_site_id: entry.source_site_id,
					kind: "inference",
					delivery_method: "sync",
					latency_ms: Date.now() - inferenceStartTime,
					expired: false,
					success: false,
				});
			} catch (error) {
				this.logger.warn("Failed to record relay metrics", {
					kind: "inference",
					direction: "inbound",
					error: error instanceof Error ? error.message : String(error),
				});
			}
		} finally {
			clearInterval(heartbeatTimer);
			this.activeInferenceStreams.delete(entry.id);
			// Write trace_data response if spans were collected (AC5.3)
			if (collectedSpans.length > 0) {
				if (entry.source_site_id) {
					// trace_data rides the same response transport. Key `response:<reqId>`
					// — one trace_data per request, redelivered transfer fenced.
					routeRelayResponse(this.db, {
						targetSiteId: entry.source_site_id,
						sourceSiteId: this.siteId,
						kind: "trace_data",
						refId: entry.id,
						idempotencyKey: `response:${entry.id}`,
						streamId: entry.stream_id ?? undefined,
						payload: JSON.stringify(collectedSpans),
						timeoutMs: 5 * 60 * 1000,
						traceContext:
							serializeRelayTraceCarrier(parseTraceCarrier(entry.trace_context)) ?? undefined,
						topologyRole: this.appCtx ? resolveTopologyRole(this.appCtx.optionalConfig) : undefined,
					});
				}
			}
		}
	}

	/**
	 * Run an agent loop LOCALLY for an intake-routed thread (R-UD1). This is the
	 * platform-intake leg of the single delegation path: the host the intake
	 * selector chose (the platform-connector host as an optimization, R-UD12)
	 * runs the whole loop here, against its OWN authoritative state. It assembles
	 * locally (so it can never re-assemble from an un-synced replica — the old
	 * `process` bug class) and relays only the inference outward.
	 *
	 * Unlike the deleted `process` consumer, there is no waiting cross-host
	 * requester: platform intake is fire-and-forget, so there is no
	 * status_forward / result relayed back. The loop's own output (assistant
	 * messages, platform tool calls) is the observable effect.
	 */
	private async runLocalThreadLoop(req: {
		threadId: string;
		messageId: string;
		userId: string;
		platform: string | null;
	}): Promise<void> {
		if (!this.modelRouter) {
			this.logger.error("[relay] Local intake loop: no model router configured", {
				threadId: req.threadId,
			});
			return;
		}

		if (!this.appCtx) {
			this.logger.error("[relay] Local intake loop: AppContext not available", {
				threadId: req.threadId,
			});
			return;
		}
		const localCtx = this.appCtx;

		/** Find the thread and queue the message. False when no turn may run; throws on a read error. */
		const prepare = (): boolean => {
			const thread = this.db
				.query("SELECT id, agent_id FROM threads WHERE id = ? AND deleted = 0")
				.get(req.threadId) as { id: string; agent_id: string | null } | null;
			if (!thread) {
				this.logger.error("[relay] Local intake loop: thread not found", {
					threadId: req.threadId,
				});
				return false;
			}
			// This path builds a main loop, which must never run on an aux thread (#968). No
			// platform binds intake to one. The message is already stored; nothing is claimed.
			if (thread.agent_id !== null) {
				this.logger.error("[relay] Local intake loop: refusing an aux thread", {
					threadId: req.threadId,
					messageId: req.messageId,
				});
				return false;
			}
			// A message deleted or redacted while a failed lookup waited gets no turn.
			const stored = findMessageById(this.db, req.messageId);
			if (stored && (stored.deleted !== 0 || stored.content === REDACTED_CONTENT)) return false;
			if (this.threadExecutor) enqueueMessage(this.db, req.messageId, req.threadId);
			return true;
		};

		// Thread executor serializes concurrent intakes for the same thread
		// (prevents N concurrent inferences when N rapid platform messages
		// arrive). Mirrors the prior executeProcess concurrency control.
		const executor = this.threadExecutor;
		if (executor) {
			// A failed thread lookup or queue write is retried with the executor's backoff,
			// so the message is answered once reads work again (#975, #1005). The first try
			// runs here: a thread with a live run does not call drive's attempt.
			let prepared: boolean | undefined;
			try {
				prepared = prepare();
			} catch (error) {
				this.logger.warn("[relay] Local intake loop: thread lookup failed, trying again", {
					threadId: req.threadId,
					error: formatError(error),
				});
			}
			if (prepared === false) return;
			// The turn shows the thread as busy from its first loop until it ends, also
			// across a yield (#985).
			let run: ThreadRun | undefined;
			// Only the turn's first loop starts its run; a loop after a yield continues it (#936).
			let continuesTurn = false;
			const endRun = (): void => {
				run?.end();
				run = undefined;
			};
			const executeOnce = () =>
				executor.execute(
					req.threadId,
					async (shouldYield, abortSignal, onCancel) => {
						const claimed = claimPending(this.db, req.threadId, this.siteId);
						// A yielded turn whose wakes are gone ends, unless another has come since (#1002).
						if (claimed.length === 0) return { noTurn: true };
						let acknowledgeable = claimsWithoutNotifications(claimed);
						try {
							// The claim takes the thread's notifications too, and their text exists
							// only in the claimed rows, so write it before the loop runs (#957).
							const injected = injectTurnNotifications({
								db: this.db,
								siteId: this.siteId,
								hostName: localCtx.hostName,
								threadId: req.threadId,
								claimed,
								logger: this.logger,
								eventBus: this.eventBus,
							});
							acknowledgeable = injected.acknowledgeable;
							if (injected.input.length === 0) {
								// Nothing claimed could be written, so there is nothing to answer (#962).
								executor.settle(req.threadId, () => acknowledgeBatch(this.db, acknowledgeable));
								if (injected.retry) return { retry: injected.retry };
								// Held tool results go back to the queue (#966).
								return { noTurn: true, yielded: injected.held.length > 0 };
							}
							// A cancelled message must not run again, also after a yield (#987).
							onCancel(() =>
								executor.settle(req.threadId, () => acknowledgeBatch(this.db, acknowledgeable)),
							);
							// Reported for every batch, as handleThread does: a prompt the turn
							// yielded to waits for an active status of its own.
							run ??= startThreadRun(this.db, this.eventBus, req.threadId);
							run.thinking();
							const anchorMessageId = continuesTurn ? undefined : req.messageId;
							continuesTurn = true;
							const result = await this.runLocalLoop(
								req,
								localCtx,
								shouldYield,
								abortSignal,
								isWarmPokeBatch(injected.input),
								anchorMessageId,
							);
							if (abortSignal.aborted) return {};
							if (result.yielded) return { yielded: true };
							await runIntrospectResponseStamp({
								db: this.db,
								siteId: this.siteId,
								threadId: req.threadId,
								turnStartAt: injected.turnStartAt,
							});
							if (abortSignal.aborted) return {};
							executor.settle(req.threadId, () => acknowledgeBatch(this.db, acknowledgeable));
							endRun();
							return result;
						} catch (error) {
							// The executor handles a timeout; a cancel has settled the batch (#987).
							if (abortSignal.aborted) return {};
							executor.settle(req.threadId, () => acknowledgeBatch(this.db, acknowledgeable));
							// The batch is settled, so the executor has nothing to reset or re-run. The turn
							// can hold a client's prompt, which fails with this error (#1002). An empty text
							// would read as success.
							const message =
								formatError(error) || (error instanceof Error && error.name) || "Unknown error";
							this.logger.error("Local intake loop failed", {
								threadId: req.threadId,
								error: message,
							});
							endRun();
							return { error: message };
						}
					},
					async () => {},
					undefined,
					this.intakeRunPolicy,
				);
			// Every other exit: timeout, abort, drain, stop, or nothing left after a yield.
			// A throw from prepare() is a failure the executor backs off from and retries.
			await executor.drive(req.threadId, async () => {
				if (!prepared) {
					if (!prepare()) return false;
					prepared = true;
				}
				return executeOnce().finally(endRun);
			});
			return;
		}

		// Fallback: no executor (tests / standalone relay).
		if (!prepare()) return;
		const run = startThreadRun(this.db, this.eventBus, req.threadId);
		try {
			run.thinking();
			await this.runLocalLoop(req, localCtx);
		} finally {
			run.end();
		}
	}

	/**
	 * Run a single local agent loop for an intake-routed thread. The loop reads
	 * the thread's authoritative state from the local DB and assembles its own
	 * context — never re-assembling from a relay payload (R-UD1/R-UD2).
	 */
	private async runLocalLoop(
		req: { threadId: string; messageId: string; userId: string; platform: string | null },
		localCtx: AppContext,
		shouldYield?: () => boolean,
		abortSignal?: AbortSignal,
		isCacheWarmPoke = false,
		/** The run's anchor row; undefined for a loop that continues a yielded turn (#936). */
		anchorMessageId: string | undefined = req.messageId,
	): Promise<ExecutorRunResult> {
		const entryId = req.messageId;
		// Resolve thread's preferred model from the authoritative threads.model_hint column.
		let threadModelId: string | undefined;
		const threadRow = this.db
			.query("SELECT model_hint FROM threads WHERE id = ?")
			.get(req.threadId) as { model_hint: string | null } | null;
		if (threadRow?.model_hint) {
			threadModelId = threadRow.model_hint;
		}

		// Resolve task-level settings (type, no_history, system_prompt_addition) from the owning task, if any.
		const owningTask = this.db
			.query(
				"SELECT id, type, no_history, system_prompt_addition, claimed_at FROM tasks WHERE thread_id = ? AND deleted = 0 ORDER BY created_at DESC LIMIT 1",
			)
			.get(req.threadId) as {
			id: string;
			type: string;
			no_history: number;
			system_prompt_addition: string | null;
			claimed_at: string | null;
		} | null;

		// #560: same resettable inactivity watchdog as interactive turns
		// (runLocalAgentLoop). The run is aborted only after a full budget with
		// no agent activity; the executor's own signal still cancels it.
		const watchdog = new AbortController();
		const abortFromExecutor = (): void => watchdog.abort(abortSignal?.reason);
		if (abortSignal?.aborted) abortFromExecutor();
		else abortSignal?.addEventListener("abort", abortFromExecutor, { once: true });
		const inactivityMs = this.intakeInactivityTimeoutMs;
		const abortForInactivity = (): void => {
			watchdog.abort(new Error(`LLM response timeout: no agent activity for ${inactivityMs}ms`));
		};
		let inactivityTimer = setTimeout(abortForInactivity, inactivityMs);
		const resetInactivity = (): void => {
			clearTimeout(inactivityTimer);
			if (!watchdog.signal.aborted) {
				inactivityTimer = setTimeout(abortForInactivity, inactivityMs);
			}
		};
		const disposeWatchdog = (): void => {
			clearTimeout(inactivityTimer);
			abortSignal?.removeEventListener("abort", abortFromExecutor);
		};

		const loopConfig: AgentLoopConfig = {
			threadId: req.threadId,
			userId: req.userId,
			taskId: owningTask?.id ?? `intake-${entryId}`,
			// Surface-gating for volatile rendering (#70): a delegated heartbeat
			// keeps its resolved-advisory operator-acks; all other surfaces strip
			// them. Undefined when no owning task row resolves.
			taskType: owningTask?.type,
			modelId: threadModelId,
			noHistory: owningTask?.no_history === 1,
			// Captured so a no-history frame can be re-read mid-run (#884).
			runStartedAt: owningTask?.claimed_at ?? new Date().toISOString(),
			// The intake message that started this turn. A no-history turn keeps what the
			// clock selects and adds this message and its run's rows when a peer's skewed clock
			// dates them before the start (#936). A loop continuing a yielded turn has none.
			intakeMessageId: anchorMessageId,
			systemPromptAddition: owningTask?.system_prompt_addition ?? undefined,
			shouldYield,
			abortSignal: watchdog.signal,
			onActivity: resetInactivity,
			onStreamChunk: resetInactivity,
			noTools: isCacheWarmPoke,
			maxOutputTokens: isCacheWarmPoke ? WARM_POKE_MAX_OUTPUT_TOKENS : undefined,
		};

		if (req.platform) {
			loopConfig.platform = req.platform;
		}

		// Inject platform tools if registry is available
		if (this.platformMcpRegistry) {
			const platformToolsMap = this.platformMcpRegistry.getToolsForThread(req.threadId);
			if (platformToolsMap.size > 0) {
				loopConfig.platformTools = Array.from(platformToolsMap.values());
			}
		}

		// Inject client tools when a live WS session for this thread lives on
		// THIS host (issue #91). Client tool calls defer over this host's local
		// event bus + dispatch queue, so the loop must run where the connection
		// is — which is why handleThread routed the wakeup here. Mirrors the
		// local-path resolution in start/server.ts.
		if (this.wsRegistry) {
			const clientToolsFromRegistry = this.wsRegistry.getClientToolsForThread(req.threadId);
			if (clientToolsFromRegistry && clientToolsFromRegistry.size > 0) {
				loopConfig.clientTools = clientToolsFromRegistry;
				const firstToolName = clientToolsFromRegistry.keys().next().value;
				loopConfig.connectionId = firstToolName
					? this.wsRegistry.getConnectionForTool(req.threadId, firstToolName)
					: undefined;
			}
			// A live boundless session's per-connection systemPromptAddition is
			// more current than any owning-task value; prefer it when present.
			const sessionSysPrompt = this.wsRegistry.getSystemPromptAdditionForThread(req.threadId);
			if (sessionSysPrompt !== undefined) {
				loopConfig.systemPromptAddition = sessionSysPrompt;
			}
			const frozenSource = this.wsRegistry.getFrozenSessionPromptSourceForThread?.(req.threadId);
			const frozenSessionPrompt =
				frozenSource?.prompt ?? this.wsRegistry.getFrozenSessionPromptForThread?.(req.threadId);
			if (frozenSessionPrompt !== undefined) {
				loopConfig.frozenSessionPrompt = frozenSessionPrompt;
				loopConfig.frozenSessionPromptConnectionId = frozenSource?.connectionId;
			}
		}

		const agentLoop = this.agentLoopFactory
			? this.agentLoopFactory(loopConfig)
			: new MainAgentLoop(
					localCtx,
					{/* sandbox not available — no tools in context */} as object,
					// biome-ignore lint/style/noNonNullAssertion: modelRouter checked before entering runLocalThreadLoop
					this.modelRouter!,
					loopConfig,
				);

		const tracer = getTracer();
		const rootSpan = tracer.startSpan("relay.run-local-thread-loop", {
			attributes: {
				"thread.id": req.threadId,
				"user.id": req.userId ?? "",
				platform: req.platform ?? "",
			},
		});

		let result: Awaited<ReturnType<typeof agentLoop.run>>;
		try {
			result = await context.with(trace.setSpan(context.active(), rootSpan), () => agentLoop.run());
			rootSpan.setStatus({ code: SpanStatusCode.OK });
		} catch (err) {
			rootSpan.setStatus({
				code: SpanStatusCode.ERROR,
				message: err instanceof Error ? err.message : String(err),
			});
			throw err;
		} finally {
			disposeWatchdog();
			rootSpan.end();
		}

		return {
			yielded: result.yielded,
			error: result.error,
			outcome: result.outcome,
			abortReason: result.abortReason,
			refusal: result.refusal,
			messagesCreated: result.messagesCreated,
		};
	}
}

/**
 * Typed LLMError metadata carried on a relayed inference error so the
 * requester can rebuild an LLMError: without it, rate-limit classification
 * and auto-parking on the requesting host lose `statusCode` / `resetsAt`.
 * Only finite numbers and non-empty strings are copied.
 */
export function llmErrorRelayMetadata(err: unknown): {
	provider?: string;
	status_code?: number;
	retry_after_ms?: number;
	resets_at?: number;
	wording_ignored?: true;
	declined?: NonNullable<ErrorPayload["declined"]>;
} {
	if (typeof err !== "object" || err === null) return {};
	const source = err as {
		provider?: unknown;
		statusCode?: unknown;
		retryAfterMs?: unknown;
		resetsAt?: unknown;
		wordingIgnored?: unknown;
	};
	const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
	const meta: ReturnType<typeof llmErrorRelayMetadata> = {};
	if (typeof source.provider === "string" && source.provider.length > 0) {
		meta.provider = source.provider;
	}
	if (finite(source.statusCode) && Number.isInteger(source.statusCode)) {
		meta.status_code = source.statusCode;
	}
	if (finite(source.retryAfterMs)) meta.retry_after_ms = source.retryAfterMs;
	if (finite(source.resetsAt)) meta.resets_at = source.resetsAt;
	if (source.wordingIgnored === true) meta.wording_ignored = true;
	if (err instanceof LLMRefusalError) {
		// The credit token is bound to the executor's endpoint, so it stays behind.
		const { credit: _credit, ...declined } = err.outcome;
		meta.declined = declined;
	}
	return meta;
}
