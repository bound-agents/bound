import type { AppContext } from "@bound/core";
import {
	countBackgroundToolCallsByThread,
	countToolResultRows,
	enqueueClientToolCall,
	enqueueToolResult,
	expireClientToolCallIfInFlight,
	findClientCallResult,
	findMessageById,
	findTaskById,
	findThreadOwnerId,
	findToolResultByThreadAndCallId,
	getClientToolCallStatus,
	hasMessageEditSince,
	listLiveMessageProjectionByThreadNewestFirst,
	listLiveMessagesByThreadNewestFirst,
	recordContextDebug,
	recordTurn,
	recordTurnRelayMetrics,
	resolveRelayConfig,
	takeEarlyBackgroundResult,
	updateRow,
	withTx,
} from "@bound/core";
import type {
	ChatParams,
	ContentBlock,
	InferenceRequestPayload,
	LLMBackend,
	ModelDeclinedOutcome,
	ModelRouter,
	RouteRequest,
	StreamChunk,
	ToolDefinition,
} from "@bound/llm";
import { isModelOutputChunk, LLMError, LLMRefusalError } from "@bound/llm";
import {
	classifyRouteError,
	DEFAULT_SILENCE_TIMEOUT_MS,
	getLlmRetryAfterMs,
	getLlmStatusCode,
	hasUnparseableArgs,
	isContextLengthExceededError,
	isQuotaCapMessage,
	isRouteFailure,
	type LoopGuardReason,
	type LoopModelResolution,
	type LoopModelStream,
	type LoopToolExecutionBatch,
	type LoopTurnDecision,
	type LoopWaitOutcome,
	ModularAgentLoop,
	type ParsedResponse,
	type ParsedToolCall,
	type PreparedLoopFrame,
	scaledSilenceTimeout,
	shouldRetryRelayCall,
	startLoopWait,
	type ToolExecutionResult,
	type ToolResultErrorKind,
	traceLoopWait,
} from "@bound/loop";
import type { McpAppBinding } from "@bound/sandbox";
import type {
	ClientToolPayload,
	ContextDebugInfo,
	EventMap,
	McpCallRecord,
	RelayConfig,
} from "@bound/shared";
import {
	appendToolDuration,
	capToolResultContent,
	clientResultPayloadSchema,
	countTokens,
	describeRetiredShellTool,
	errorPayloadSchema,
	formatError,
	INLINE_MEDIA_METADATA_KEY,
	injectTraceContext,
	inlineMediaReplyMarker,
	parseJsonSafe,
} from "@bound/shared";
import { createShellOutputBuffer } from "@bound/shared/shell-output";
import type { Context, Span } from "@opentelemetry/api";
import { context, SpanStatusCode, trace } from "@opentelemetry/api";
import {
	catchError,
	defaultIfEmpty,
	defer,
	EMPTY,
	filter,
	firstValueFrom,
	merge,
	type Observable,
	of,
	ReplaySubject,
	type Subscription,
	TimeoutError,
	take,
	throwError,
} from "rxjs";
import { createAdvisory } from "./advisories";
import {
	buildCommandOutput,
	clampMaxOutputTokens,
	createFileRefResolver,
	deriveCapabilityRequirements,
	getResolvedModelId,
	getResolvedRouteId,
	insertThreadMessage,
	liftMediaCommandOutput,
	parseContentBlocks,
	resolveToolAnnotations,
	serializeAssistantText,
} from "./agent-loop-utils";
import { applyActualUsageToContextDebug } from "./context-assembly";
import { findThreadWorkspaceRefString, resolveClientSessionHost } from "./delegation";
import {
	candidatesRenderSenderMetadata,
	getCandidateConfirmedWatermark,
	segmentConfirmedMessages,
} from "./delegation-segments";
import { trackFilePath } from "./file-thread-tracker";
import { reportFriction } from "./friction";
import { describeHeldDeletions, type HeldDeletions } from "./held-deletions";
import { clearStagedInlineMedia, takeStagedInlineMedia } from "./inline-media-staging.js";
import { isRelayRequest, type RelayToolCallRequest } from "./mcp-bridge";
import {
	describeIneligibleRoutes,
	isChatOnlyFallbackModel,
	MAX_MODEL_RECONNECT_WAIT_MS,
	type ModelResolution,
	openRouteRequest,
	resolveModel,
	resolveTargetCapabilities,
	waitForModelResolution,
	wrapLocalBackendLazyTrialClaim,
} from "./model-resolution";
import { recordAgentOperationalMetric, recordAgentToolDuration } from "./operational-metrics";
import { countTokensBounded } from "./provider-token-count";
import {
	type AgentRunMarker,
	cancelRateLimitParkTasks,
	createAgentRunMarker,
	decideRateLimitPark,
	describeRateLimitTerminal,
	parseRateLimitParkSpec,
	readResetsAt,
	readUsageLimitReset,
	scheduleRateLimitResume,
} from "./rate-limit-park";
import {
	type AttemptRecord,
	buildTurnCostBreakdownWithAttempts,
	type TurnCostBreakdownWithAttempts,
} from "./refusal-fallback-accounting";
import { readDurableResponseEntry } from "./relay-await-helpers";
import { createRelayBackend } from "./relay-backend";
import {
	RELAY_CLIENT_PENDING_KEY,
	reconcileRelayedClientResults,
	relayClientPendingContent,
} from "./relay-client-reconcile";
import { type EligibleHost, resolveTopologyRole, routeRelayRequest } from "./relay-router";
import {
	createRelayStream$,
	getRelayAttemptInfo,
	getRelayRouteOutcomes,
	type RelayMetadataRef,
	recordRemoteRouteOutcomes,
	relayHostRouteKey,
	servedRelayRouteKey,
} from "./relay-stream$";
import { createRelayWait$, RELAY_TOOL_WAIT_TIMEOUT_MS, type RelayWaitResult } from "./relay-wait$";
import { clientToolTargetRef, routeClientToolCall } from "./satellite-routing";
import { logSlowStep } from "./slow-step";
import { arePromptSourcesCurrent, type PromptSources } from "./stable-prefix";

/** What the tool relay wait yields when the loop is cancelled before a response. */
const RELAY_WAIT_CANCELLED: RelayWaitResult = {
	content: "Cancelled: relay request was cancelled by user",
	retriable: false,
};

/** Settle reason for a `loop.relay_wait` span. */
function relayWaitOutcome(result: RelayWaitResult): LoopWaitOutcome {
	if (result === RELAY_WAIT_CANCELLED || result.content.startsWith("Cancelled:")) return "aborted";
	if (result.content.startsWith("Timeout:")) return "timeout";
	return "resolved";
}

import { dispatchAwaitableClientTool } from "./client-tool-dispatch";
import { clientToolWaitMs } from "./client-tool-wait";
import { resolveRequestFallback } from "./resolve-request-fallback";
import {
	describeChainReset,
	formatRouteFailureChain,
	type RouteFailureStep,
} from "./route-failure-chain";
import { parseModelHint } from "./routing-preferences";
import { projectLiveToolResult } from "./row-projection";
import { observableToAsyncIterable } from "./rx-async-iterable";
import { fromAbortSignal, fromEventBus, pollUntil$ } from "./rx-utils";
import { hostOperatorUserId } from "./task-ownership";
import {
	resolveThinkToolChoice,
	THINK_FORCE_SCAN_LIMIT,
	THINK_TOOL_DEFINITION,
	THINK_TOOL_FORCE_AFTER,
} from "./think-tool-force";
import { threadReader } from "./thread-identity";
import { persistImageBlocksAsFileRefs } from "./tool-result-images";
import {
	buildOffloadMessage,
	offloadToolResultPath,
	TOOL_RESULT_OFFLOAD_THRESHOLD,
} from "./tool-result-offload";
import { suggestCorrectTool } from "./tools/tool-suggestion";
import { attachPricingSource, resolveTurnCost } from "./turn-pricing";
import type {
	AgentLoopConfig,
	AgentLoopResult,
	AgentLoopState,
	ClientToolCallRequest,
	DeferredToolResult,
} from "./types";
import { isClientToolCallRequest, isDeferredToolResult, isToolResultWithMetadata } from "./types";

export const MAX_SILENCE_RETRIES = 3;
const MAX_INLINE_THROTTLE_WAIT_MS = 5_000;

const THINK_TOOL_RESULT = "Thinking complete - please continue your work.";

/**
 * Max retries for a degenerate turn — one producing no actionable output (no
 * tool call and no text), whether truncated at the output-token limit
 * (finishReason "length") or cut off by a dropped stream.
 */
const MAX_DEGENERATE_RETRIES = 2;

/**
 * Appended to a terminal 413: the provider rejected the request body as too
 * large. Request-scoped, so no other route was tried.
 */
const PAYLOAD_TOO_LARGE_NOTE =
	"The request payload exceeded the provider's size limit (HTTP 413), usually from large or multiple image/document attachments. Other routes for this model receive the same payload, so none was tried. Remove or shrink attachments (or start a new thread) and retry.";

/**
 * Appended to a terminal prompt-too-long rejection (#748). Every route for the
 * model shares its context window, so no other route was tried.
 */
const CONTEXT_LENGTH_NOTE =
	"The prompt exceeded the model's context window. Other routes for this model share the same window, so none was tried. Shrink the oversized input (a large event payload, attachment, or tool result) or start a new thread, then retry.";

/**
 * Status wording for the driver-bug advisory: the real 4xx when the error
 * carries one, a generic "4xx" otherwise.
 */
function describeClientErrorStatus(error: unknown): string {
	const statusCode = getLlmStatusCode(error);
	return statusCode !== undefined ? `non-refusal ${statusCode} errors` : "non-refusal 4xx errors";
}

/**
 * Model-visible result for a tool call whose arguments never parsed. A
 * max_tokens diagnosis is made only when the response ended on a length stop;
 * otherwise the arguments are reported as malformed JSON. Never echoes the
 * argument text.
 */
function unparseableArgsToolResult(toolCall: ParsedToolCall): string {
	const err = toolCall.argsError;
	if (toolCall.truncated) {
		return `Error: tool call arguments were truncated (the response stopped at the output-token limit, finish_reason=length). The "${toolCall.name}" call was cut off before the full arguments could be generated and was not executed. Try breaking the operation into smaller parts, or reduce the size of the arguments.`;
	}
	const detail = err
		? ` (${err.parseError}; finish_reason=${err.finishReason ?? "unknown"}, ${err.argsLength} chars)`
		: "";
	return `Error: tool call arguments for "${toolCall.name}" were not valid JSON${detail}. The call was not executed. Re-issue it with well-formed JSON arguments.`;
}

function getTracer() {
	return trace.getTracer("bound.agent-loop");
}

/**
 * Matches the cross-tool routing suggestion produced by `suggestCorrectTool`
 * (e.g. calling `connector` with `action: "activate"`, which belongs to
 * `skill`). When the suggester names the correct tool, the model is not just
 * stuck — it is ignoring explicit corrective guidance, so the base loop's
 * routing-error breaker (short fuse) should arm. Bound-specific: the marker
 * string is defined by this repo's tool-suggestion text.
 */
const ROUTING_SUGGESTION_MARKER = /is valid for the "[^"]+" tool, not "[^"]+"\. Call /;

function containsRoutingSuggestion(content: string): boolean {
	return ROUTING_SUGGESTION_MARKER.test(content);
}

/**
 * Default wall-clock ceiling for a single bms_bash (sandbox) command, in ms.
 * Mirrors boundless_shell's DEFAULT_TIMEOUT_MS (packages/less/src/tools/bash.ts)
 * so both tools default to the same command budget. The guest executor
 * starts its watchdog after setup and stops the VM on timeout.
 */
const DEFAULT_SANDBOX_EXEC_TIMEOUT_MS = 300_000;

export interface BashLike {
	exec?: (
		cmd: string,
		options?: Record<string, unknown>,
	) => Promise<{ stdout: string; stderr: string; exitCode: number }>;
	writeFile?: (path: string, content: string) => Promise<void>;
	persistFs?: () => Promise<{
		changes: number;
		changedPaths?: string[];
		conflictPaths?: string[];
		/** Edits that could not be stored and that this thread has not been told about. */
		unsaved?: Array<{ path: string; detail: string }>;
		/** This thread's postponed deletions that it has not been told about. */
		heldDeletions?: HeldDeletions;
		/** Postponed deletions this thread was told about that gave way to a newer version. */
		abandonedDeletions?: string[];
		/** Edits this thread was told are unsaved and that have been stored since. */
		savedLater?: string[];
		markUnsavedReported?: (paths: string[]) => void;
	}>;
	checkMemoryThreshold?: () => {
		overThreshold: boolean;
		usageBytes: number;
		thresholdBytes: number;
	};
	rehydrateFs?: () => Promise<void>;
	capturePreSnapshot?: () => Promise<void>;
	builtInTools?: Map<
		string,
		{
			toolDefinition: {
				type: "function";
				function: { name: string; description: string; parameters: Record<string, unknown> };
			};
			execute: (input: Record<string, unknown>) => Promise<string | ContentBlock[]>;
		}
	>;
}

export interface BoundPreparedFrame extends PreparedLoopFrame {
	resolution: Exclude<ModelResolution, { kind: "error" }> & {
		backend?: LLMBackend;
		modelId: string;
	};
	assembled: {
		messages: import("@bound/llm").LLMMessage[];
		systemPrompt: string;
		debug: ContextDebugInfo;
		/**
		 * The AssemblyClock instant (epoch ms) this frame was assembled with. The
		 * producer puts it on the inference relay payload so the consumer's
		 * `resolveSegments` annotates range segments with the identical "now",
		 * reproducing the producer's bytes (R-UD4).
		 */
		assemblyNowMs: number;
	};
	messages: import("@bound/llm").LLMMessage[];
	toolDefinitions: ToolDefinition[];
	mergedTools: ToolDefinition[] | undefined;
	relayInfo: { remoteHost: string; localHost: string; model: string; provider: string } | undefined;
	resolvedModelForDebug: string | undefined;
	resolvedCaps: ReturnType<ModelRouter["getEffectiveCapabilities"]> | undefined;
	cacheMarkerCaps:
		| ReturnType<ModelRouter["getEffectiveCapabilities"]>
		| Exclude<ModelResolution, { kind: "local" | "error" }>["hosts"][number]["capabilities"]
		| undefined;
	contextWindow: number;
	toolTokenEstimate: number;
	truncationTargetTokens: number;
	measuredInflation: number | null;
	cacheTtl: "5m" | "1h";
}

/**
 * Extra producer-side wait on a relayed client tool beyond the session host's
 * own wait, so the session host's result-or-expiry verdict lands first.
 */
const RELAYED_CLIENT_TOOL_VERDICT_SLACK_MS = 30_000;

/**
 * #384: a background client tool call (e.g. `boundless_shell` with
 * `background: true`) waits this long past its own `timeout` arg for the
 * client's verdict; without a `timeout` arg it waits the default below.
 */
const BACKGROUND_CLIENT_TOOL_SLACK_MS = 60_000;
/** Fallback poll cadence for a relayed client_result; relay:inbox wakes it sooner. */
const CLIENT_RESULT_POLL_MS = 250;
const DEFAULT_BACKGROUND_CLIENT_TOOL_TIMEOUT_MS = 360_000;

/** A relayed client tool's verdict as the producer's wait observed it. */
interface ClientResultOutcome {
	content: string;
	isError: boolean;
	/**
	 * True for a `client_result` response: the session host relays it only after
	 * its WS handler wrote the call's synced `tool_result` row (#673).
	 */
	sessionPersisted?: boolean;
}

/**
 * A relayed client tool result. `sessionPersisted` marks a result whose synced
 * `tool_result` row the session host already wrote, so the producer pairs it
 * into the live frame without inserting a second row (#673).
 */
type RelayedClientToolResult = ToolExecutionResult & { sessionPersisted?: boolean };

/**
 * A relayed aux call may wait in the session host's per-session admission
 * queue (#315) before its execution clock starts there. The producer allows
 * this many execution windows on top of the session host's own wait so a call
 * queued behind a full cap does not expire here before it ever runs; the loop's
 * abort still cuts the wait short.
 */
const RELAYED_CLIENT_TOOL_QUEUE_HEADROOM_FACTOR = 8;

/**
 * The route-health key a resolution's claimed half-open trial slot lives under
 * (#361/#549, R-RT12): the local model id, or the remote route key. Null when
 * the resolution claimed nothing.
 */
function claimedTrialKey(resolution: ModelResolution | null): string | null {
	if (resolution?.kind === "local" && resolution.trialClaimed === true) return resolution.modelId;
	if (resolution?.kind === "remote" && resolution.trialClaimed === true) {
		return resolution.trialRouteKey ?? null;
	}
	return null;
}

/** Free the trial slot of a resolution discarded before trackClaimedTrial saw it. */
function releaseUntrackedTrial(router: ModelRouter, resolution: ModelResolution): void {
	const key = claimedTrialKey(resolution);
	if (key !== null) router.releaseRouteTrial(key);
}

/**
 * Why a turn ended with no answer and no tool call (#575):
 * - `cancellation`: this loop was aborted/cancelled while the stream ran.
 * - `output_truncated`: the provider stopped at the output-token limit.
 * - `provider_empty_completion`: the provider completed (a finish reason
 *   arrived) without producing any text or tool call.
 * - `relay_seq_loss`: the relay consumer skipped one or more sequenced rows
 *   after its gap window, so output the provider produced never reached the
 *   loop. This is relay loss, not an empty provider completion.
 * - `stream_ended_without_completion`: the stream closed with no completion at
 *   all — a relay or transport stream that ended early.
 */
export type EmptyTurnKind =
	| "cancellation"
	| "output_truncated"
	| "relay_seq_loss"
	| "provider_empty_completion"
	| "stream_ended_without_completion";

export function classifyEmptyTurn(
	parsed: Pick<ParsedResponse, "finishReason">,
	aborted: boolean,
	skippedSeqs: readonly number[] = [],
): EmptyTurnKind {
	if (aborted) return "cancellation";
	if (skippedSeqs.length > 0) return "relay_seq_loss";
	if (parsed.finishReason === "length") return "output_truncated";
	if (parsed.finishReason) return "provider_empty_completion";
	return "stream_ended_without_completion";
}

/** Everything one tool dispatch can return before relay waits and client-tool handling. */
type ToolDispatchResult =
	| {
			content: string;
			exitCode: number;
			mcpApp?: McpAppBinding;
			/** MCP dispatches a shell command made (#682), stamped as `metadata.mcp_calls`. */
			mcpCalls?: McpCallRecord[];
			metadata?: Record<string, unknown>;
	  }
	| RelayToolCallRequest
	| ClientToolCallRequest
	| DeferredToolResult;

/** A precommitted `think` call: no dispatch happens, the round answers it inline. */
const THINK_PRECOMMIT = Symbol("think-precommit");
type TimedPrecommit = { dispatch: ToolDispatchResult; durationMs: number };

/**
 * Read-only boundless client tools (#622). Their precommit start only builds
 * the ClientToolCallRequest descriptor; the client dispatch itself is still
 * enqueued after the round persists its tool_call row, so a client-written
 * tool_result can never land ahead of the tool_call it answers.
 */
const READ_ONLY_CLIENT_TOOLS: ReadonlySet<string> = new Set([
	"boundless_read",
	"boundless_read_structure",
	"boundless_search",
	"boundless_find_symbol",
	"boundless_ast_query",
]);

function formatMiB(bytes: number): string {
	return `${Math.round(bytes / (1024 * 1024))} MiB`;
}

export abstract class BoundAgentLoop extends ModularAgentLoop {
	private filesChanged = 0;
	private yielded = false;
	/** The stored `tool_call` message of the current round; its results name it (#1016). */
	protected toolCallMessageId: string | undefined;
	/** Workspace memory usage when the current tool round began (R-W2). */
	private workspaceUsageBeforeTools: number | null = null;
	/** Whether this run already told the model the workspace is over its memory limit. */
	private workspaceMemoryNoticeSent = false;
	protected lastModelResolution: ModelResolution | null = null;
	/**
	 * The current model call's claim on route health (#1003). It holds the half-open
	 * trial slot the dispatched resolution claimed (#361/#549, R-RT12), if any, and
	 * drops a result the call no longer owns.
	 */
	private routeRequest: RouteRequest | null = null;

	/**
	 * Take over the trial slot of a newly dispatched resolution (#361). Releasing
	 * first means a superseded claim (refusal substitute, failover) never leaks.
	 */
	private trackClaimedTrial(resolution: ModelResolution | null): void {
		this.releaseClaimedTrialIfUnsettled();
		this.routeRequest =
			resolution === null || resolution.kind === "error"
				? null
				: openRouteRequest(this.modelRouter, resolution);
	}

	/**
	 * Release a claimed half-open trial that never settled (#361, R-RT12): an
	 * abort, or a model refusal that skips route health. A no-op otherwise.
	 */
	private releaseClaimedTrialIfUnsettled(): void {
		this.routeRequest?.releaseRouteTrial();
	}
	/** Aborts an in-flight model-resolution wait; set only while one runs. */
	private resolutionWaitAbort: AbortController | null = null;
	/** Fired by cancel(); replays so a late subscriber still sees the cancel. */
	private readonly cancelled$ = new ReplaySubject<void>(1);
	/**
	 * Emits once (then completes) when this loop is cancelled or its parent
	 * abort signal fires — immediately on subscribe when already aborted. Every
	 * relay wait and relay stream tears down through this one observable.
	 */
	protected get aborted$(): Observable<void> {
		return merge(
			defer(() => (this.aborted ? of(undefined) : EMPTY)),
			this.cancelled$,
			fromAbortSignal(this.config.abortSignal),
		).pipe(take(1));
	}
	protected lastContextDebug?: ContextDebugInfo;

	/**
	 * Results this run relayed whose rows another host wrote; they may not have
	 * synced here yet. A row that names `callMessage` is the result's own (#1021). An older
	 * host names no call: `rowsBefore` counts the unnamed rows already stored for the call
	 * id when it was relayed, so a reused id's older rows are not taken for this one.
	 * `content` is the result text as relayed, to compare with the row on arrival.
	 * `arrivedAs` is the match that the last check found; see {@link findArrivedResults}.
	 */
	protected remotelyPersistedResults: Array<{
		message: import("@bound/llm").LLMMessage;
		callMessage: string;
		content: string;
		rowsBefore: number;
		arrivedAs?: string | null;
	}> = [];

	/** Newest message edit the accepted frame already reflects. */
	protected frameEditSeq = 0;

	/**
	 * Summaries and memories the accepted frame repeats (#909), as returned with the
	 * rendered text. Reading them again later could miss a redaction in between.
	 */
	protected frameSources: { prompt: PromptSources; tail: PromptSources } = {
		prompt: { summaries: [], memories: [] },
		tail: { summaries: [], memories: [] },
	};

	/** The varying-tail object in the accepted frame's messages; it is replaced by identity. */
	protected currentTail: import("@bound/llm").LLMMessage | undefined;

	/** Fixed cache marker index in the accepted frame; no-history frames store no warm state to ask. */
	protected currentFixedCacheIdx = -1;
	private loopStartTime = 0;
	private prevCacheReadTokens = 0;
	// Loop-guard state (consecutive*/last*Signature), length-retry, and
	// transport-retry counters are owned and reset by ModularAgentLoop.
	private requirements: ReturnType<typeof deriveCapabilityRequirements> | undefined;
	protected currentTurnId: string | null = null;
	/** Names this run on the messages it writes (#983). Replaced when the run starts. */
	private runMarker: AgentRunMarker = { id: crypto.randomUUID() };

	/** The `agent_run.id` this run stamps; no-history assembly selects its rows by it (#936). */
	protected get runId(): string {
		return this.runMarker.id;
	}

	/** Metadata naming this run. Only its first message lists the ended resumes. */
	private takeRunMarker(): { agent_run: AgentRunMarker } {
		const agent_run = this.runMarker;
		const { ended_resumes: _listed, ...rest } = agent_run;
		this.runMarker = rest;
		return { agent_run };
	}
	protected relayMetadataRef: RelayMetadataRef = {};
	private latestResult: AgentLoopResult | null = null;
	/** Set when a safety filter stopped the final reply; the next result carries it. */
	private finalRefusal: string | null = null;
	private currentDriverSpan: Span | null = null;
	private currentDriverTtftRecorded = false;

	protected override onInvalidPhaseTransition(
		previous: AgentLoopState,
		next: AgentLoopState,
		allowed: readonly AgentLoopState[],
	): void {
		this.ctx.logger.warn("[agent-loop] Invalid state transition", {
			from: previous,
			to: next,
			allowed,
			threadId: this.config.threadId,
		});
	}

	/** Resolved inference relay timeout from sync.relay config, cached on first access. */
	private _inferenceTimeoutMs: number | null = null;

	constructor(
		protected ctx: AppContext,
		protected sandbox: BashLike,
		protected modelRouter: ModelRouter,
		protected config: AgentLoopConfig,
	) {
		super({ logger: ctx.logger }, config, {
			silenceTimeoutMs: config.silenceTimeoutMs ?? DEFAULT_SILENCE_TIMEOUT_MS,
			maxTransientRetries: MAX_SILENCE_RETRIES,
			degenerateRetryMax: MAX_DEGENERATE_RETRIES,
		});
	}

	/**
	 * Output budget used by BOTH context assembly and the wire request. Local and
	 * remote resolutions carry the serving backend's advertised cap; the shared
	 * clamp still provides the conservative fallback for legacy peers that omit it.
	 */
	protected resolvedMaxOutputTokens(resolution: BoundPreparedFrame["resolution"]): number {
		const backendCap =
			resolution.kind === "local" || resolution.kind === "remote"
				? resolution.maxOutputTokens
				: undefined;
		return clampMaxOutputTokens(this.effectiveMaxOutputTokens(), backendCap);
	}

	/**
	 * Resolve the refusal-fallback chain fields to ship on the outgoing request
	 * (R-RT18, §7.3 step 2). Reads the resolved logical model's
	 * `model_routing_rules.fallback_policy` (absent row → auto) and the cluster
	 * `routing.default_fallback_models`, producing the two optional ChatParams /
	 * inference-payload fields. A local driver's inline credit redemption reads
	 * them directly; a relay carrier copies them through so the executing host's
	 * driver sees the same chain. Returns `{}` when the logical model is unknown
	 * so the request simply carries no fallback hint.
	 */
	protected resolveFallbackFields(resolution: BoundPreparedFrame["resolution"]): {
		fallback_policy?: { mode: "auto" | "never" | "custom" };
		fallback_models?: string[];
	} {
		const currentLogical = this.logicalModelOf(resolution);
		if (!currentLogical) return {};
		// On a substituted turn the chain belongs to the originally requested
		// model (R-RT17), and never re-offers a model already refused or tried.
		const requested =
			this.refusalWalk?.originalLogical ?? this.activeSubstitutedFrom ?? currentLogical;
		const fields = resolveRequestFallback(this.ctx.db, requested);
		const exclude = new Set([requested, currentLogical, ...(this.refusalWalk?.tried ?? [])]);
		return {
			...fields,
			// Credit redemption replays a bare model name inside the driver, bypassing
			// route selection. Only names known exclusively as chat can ride that path.
			// The separate refusal walk still has the full policy and can route mixed aliases.
			fallback_models: fields.fallback_models.filter(
				(m) => !exclude.has(m) && isChatOnlyFallbackModel(m, this.modelRouter, this.ctx.db),
			),
		};
	}

	/**
	 * The logical model a resolution serves (§3.1). A local resolution carries the
	 * raw backend id (`bedrock-main-anthropic.claude-opus-5-5`); fallback policy,
	 * the candidate filter, and `turns.substituted_from` key on the logical model
	 * (`claude-opus-5-5`) instead. A remote resolution already carries the logical
	 * hint it was resolved through.
	 */
	protected logicalModelOf(resolution: ModelResolution | null): string | undefined {
		if (!resolution) return undefined;
		if (resolution.kind === "local") {
			return this.modelRouter.tryGetBackend(resolution.modelId)
				? this.modelRouter.getLogicalModel(resolution.modelId)
				: resolution.modelId;
		}
		if (resolution.kind === "remote") return resolution.modelId;
		return undefined;
	}

	/** Shared, policy-free model-derived inputs for Main and Aux frame assembly. */
	protected prepareSharedFrameInputs(resolution: BoundPreparedFrame["resolution"]) {
		const firstRemoteHost = resolution.kind === "remote" ? resolution.hosts[0] : undefined;
		const resolvedCaps = resolveTargetCapabilities(resolution, this.modelRouter);
		const mergedTools = this.getMergedTools();
		const contextWindow = resolution.max_context;
		return {
			relayInfo: firstRemoteHost
				? {
						remoteHost: firstRemoteHost.host_name,
						localHost: this.ctx.hostName,
						model: resolution.modelId,
						provider: "remote",
					}
				: undefined,
			resolvedCaps,
			cacheMarkerCaps: resolvedCaps,
			contextWindow,
			mergedTools,
			toolTokenEstimate: mergedTools ? countTokens(JSON.stringify(mergedTools)) : 0,
			resolvedModelForDebug: getResolvedModelId(resolution, this.config.modelId),
			maxOutputTokens: this.resolvedMaxOutputTokens(resolution),
		};
	}

	/** Bound owns the reset/activity/phase boundary; subclasses only prepare policy state. */
	protected async prepareTurn(_turn: number, _frame: BoundPreparedFrame): Promise<void> {}

	/** Assemble the current frame again from message rows. */
	protected abstract reassembleFrame(
		frame: BoundPreparedFrame,
	): Promise<Omit<BoundPreparedFrame, "resolution">>;

	/**
	 * Rebuild the frame in place if a message was edited since it was assembled (a
	 * redaction, a background result), if a relayed result's row arrived with other
	 * content, if a summary or memory it repeats was redacted (#909), or when `force`
	 * is set. Every attempt calls this last, so a retry never resends the old text.
	 * Returns whether it rebuilt. Stops on abort, so the caller must not send the
	 * frame of an aborted run.
	 */
	protected async rebuildEditedFrame(frame: BoundPreparedFrame, force = false): Promise<boolean> {
		const canReread = this.canRereadFrame();
		let rebuilt = false;
		while (!this.aborted) {
			const rowsChanged =
				canReread &&
				(this.settleArrivedRelayedResults() ||
					(force && !rebuilt) ||
					hasMessageEditSince(this.ctx.db, this.config.threadId, this.frameEditSeq));
			if (
				!rowsChanged &&
				arePromptSourcesCurrent(this.ctx.db, this.frameSources.prompt) &&
				arePromptSourcesCurrent(this.ctx.db, this.frameSources.tail)
			)
				break;
			if (canReread) Object.assign(frame, await this.reassembleFrame(frame));
			else await this.replacePromptAndTail(frame);
			rebuilt = true;
		}
		return rebuilt;
	}

	/** A no-history frame can only be re-read from the run's captured start. */
	protected canRereadFrame(): boolean {
		return !this.config.noHistory || !!(this.config.taskId && this.config.runStartedAt);
	}

	/** For a frame whose messages cannot be re-read: keep them, and replace the text around them. */
	private async replacePromptAndTail(frame: BoundPreparedFrame): Promise<void> {
		const { messages } = frame;
		const tailAt = this.currentTail ? messages.indexOf(this.currentTail) : -1;
		const fixedCacheIdx = this.currentFixedCacheIdx;
		const fresh = await this.reassembleFrame(frame);
		this.currentFixedCacheIdx = fixedCacheIdx;
		// The tail goes last: a developer message followed by history is emitted
		// where it sits (#1066), and tool rounds were appended after the old one.
		if (this.currentTail) {
			if (tailAt >= 0) messages.splice(tailAt, 1);
			messages.push(this.currentTail);
		}
		Object.assign(frame, fresh, { messages, assembled: { ...fresh.assembled, messages } });
	}

	/**
	 * Stop tracking relayed results whose rows have arrived; later edits to them are
	 * recorded. Recovery and row pulls can insert a row already redacted or deleted,
	 * which records no edit, so returns whether the frame must be read again: a row differs
	 * from its result, or counting cannot tell which row belongs to which result.
	 *
	 * A result matched by an unnamed row stays tracked while another one with its ID waits:
	 * the row may be that one's, and the result's own named row may still come (#1021).
	 */
	private settleArrivedRelayedResults(): boolean {
		const { db } = this.ctx;
		const { threadId } = this.config;
		const arrived = this.findArrivedResults();
		const counted = new Map<string, number>();
		const waiting = new Set<string>();
		for (const result of this.remotelyPersistedResults) {
			const callId = result.message.tool_use_id ?? "";
			if (arrived.get(result) === null) counted.set(callId, (counted.get(callId) ?? 0) + 1);
			if (!arrived.has(result)) waiting.add(callId);
		}
		let reread = false;
		this.remotelyPersistedResults = this.remotelyPersistedResults.filter((result) => {
			const callId = result.message.tool_use_id ?? "";
			const before = result.arrivedAs;
			const named = arrived.get(result);
			if (named !== before) {
				result.arrivedAs = named;
				const row = findToolResultByThreadAndCallId(db, threadId, callId, named);
				if (
					before === null ||
					(named === null && (counted.get(callId) ?? 0) > 1) ||
					!row ||
					capToolResultContent(row.content) !== result.content
				)
					reread = true;
			}
			return named === undefined || (named === null && waiting.has(callId));
		});
		return reread;
	}

	/**
	 * The tracked results whose rows are stored here, deleted ones included, each with the
	 * call its row names, or null for a row of an older host. Unnamed rows go to the results
	 * in relay order, and a result with a named row takes none of them (#896, #1021). Every
	 * check starts afresh, so a named row that comes later frees the unnamed one.
	 */
	protected findArrivedResults(): Map<
		BoundAgentLoop["remotelyPersistedResults"][number],
		string | null
	> {
		const arrived = new Map<BoundAgentLoop["remotelyPersistedResults"][number], string | null>();
		const reserved = new Map<string, number>();
		for (const result of this.remotelyPersistedResults) {
			const callId = result.message.tool_use_id ?? "";
			const count = (named: string | null) =>
				countToolResultRows(this.ctx.db, this.config.threadId, callId, named);
			if (count(result.callMessage) > 0) {
				arrived.set(result, result.callMessage);
				continue;
			}
			const before = Math.max(result.rowsBefore, reserved.get(callId) ?? 0);
			reserved.set(callId, before + 1);
			if (count(null) > before) arrived.set(result, null);
		}
		return arrived;
	}

	protected override async beforeTurn(turn: number, frame: BoundPreparedFrame): Promise<void> {
		this.currentTurnId = null;
		this.relayMetadataRef = {};
		this.closedRefusalWalk = null;
		// A retry is armed and consumed within one turn (afterParse → afterRecord);
		// never let a flag stranded by an earlier error skip this turn's row.
		this.pendingRefusalRetry = false;
		// A refusal substitution (or route failover) switches lastModelResolution;
		// keep the frame on the same resolution even across a frame rebuild.
		if (this.lastModelResolution && this.lastModelResolution.kind !== "error") {
			frame.resolution = this.lastModelResolution;
			frame.resolvedModelForDebug = getResolvedModelId(
				this.lastModelResolution,
				this.config.modelId,
			);
		}
		this.config.onActivity?.();
		await this.prepareTurn(turn, frame);
		this.setPhase("LLM_CALL");
	}

	protected override beforeRun(): void {
		// Base resetResilienceState() clears loop-guard, length-retry, and
		// transport-retry counters before this runs. Reset only Bound-local state.
		this.loopStartTime = Date.now();
		this.prevCacheReadTokens = 0;
		this.requirements = undefined;
		this.currentTurnId = null;
		this.relayMetadataRef = {};
		this.latestResult = null;
		this.refusalWalk = null;
		this.closedRefusalWalk = null;
		this.pendingRefusalRetry = false;
		this.activeSubstitutedFrom = null;

		this.ctx.logger.info("[agent-loop] Starting", {
			threadId: this.config.threadId,
			taskId: this.config.taskId ?? null,
			userId: this.config.userId,
			modelHint: this.config.modelId ?? "default",
			platform: this.config.platform ?? null,
			toolCount: this.config.tools?.length ?? 0,
		});
	}

	protected override async afterRun(): Promise<void> {
		// Release any half-open trial slot this loop claimed but never settled
		// (#361, R-RT12): an aborted/cancelled run, or a surfaced refusal, records
		// neither success nor failure. A no-op once the claim already settled.
		this.releaseClaimedTrialIfUnsettled();
		this.setPhase("FS_PERSIST");
		const fsPersistSpan = getTracer().startSpan("agent-loop.fs-persist");
		try {
			if (this.sandbox.persistFs) {
				const persistResult = await this.sandbox.persistFs();
				if (persistResult && typeof persistResult.changes === "number") {
					this.filesChanged += persistResult.changes;
					if (this.latestResult) {
						this.latestResult.filesChanged = this.filesChanged;
					}
					if (persistResult.changedPaths) {
						for (const filePath of persistResult.changedPaths) {
							try {
								trackFilePath(this.ctx.db, filePath, this.config.threadId, this.ctx.siteId);
							} catch (error) {
								this.ctx.logger.warn("Failed to track file path", {
									filePath,
									threadId: this.config.threadId,
									error: error instanceof Error ? error.message : String(error),
								});
							}
						}
					}
					if (persistResult.changes > 0) {
						this.ctx.logger.info("[agent-loop] FS persisted", {
							filesChanged: persistResult.changes,
							paths: persistResult.changedPaths?.slice(0, 10) ?? [],
						});
					}
					const unsaved = persistResult.unsaved ?? [];
					const savedLater = persistResult.savedLater ?? [];
					const held = persistResult.heldDeletions;
					const abandoned = persistResult.abandonedDeletions ?? [];
					if (
						persistResult.conflictPaths?.length ||
						unsaved.length ||
						savedLater.length ||
						held ||
						abandoned.length
					) {
						const changed = new Set(persistResult.changedPaths);
						const replaced: string[] = [];
						const skipped: string[] = [];
						for (const path of persistResult.conflictPaths ?? []) {
							(changed.has(path) ? replaced : skipped).push(path);
						}
						const maxListed = 10;
						const inert = (text: string) => text.replace(/<(\/?system-context)\b/gi, "&lt;$1");
						const quote = (path: string) =>
							inert(JSON.stringify(path.length > 200 ? `${path.slice(0, 200)}…` : path));
						const summarize = (paths: string[]) => {
							const shown = paths.slice(0, maxListed).map(quote);
							if (paths.length > shown.length) shown.push(`(+${paths.length - shown.length} more)`);
							return shown.join(", ");
						};
						const listed = unsaved.slice(0, maxListed);
						this.emitDeveloperNotice(
							[
								"[Workspace file changes]",
								...(replaced.length ? [`Replaced concurrent changes: ${summarize(replaced)}`] : []),
								...(skipped.length ? [`Skipped: ${summarize(skipped)}`] : []),
								...(savedLater.length ? [`Now saved: ${summarize(savedLater)}`] : []),
								...(held ? [describeHeldDeletions(held, summarize)] : []),
								...(abandoned.length
									? [`Not deleted, because a newer version was saved: ${summarize(abandoned)}`]
									: []),
								...(listed.length
									? [
											"Not saved (in memory only, lost if this host restarts; retried after each run):",
											...listed.map(({ path, detail }) => `- ${quote(path)}: ${inert(detail)}`),
										]
									: []),
								...(unsaved.length > listed.length
									? [`(+${unsaved.length - listed.length} more, listed after the next run)`]
									: []),
							].join("\n"),
						);
						persistResult.markUnsavedReported?.(listed.map(({ path }) => path));
					}
				}
			}
		} finally {
			fsPersistSpan.end();
		}

		this.setPhase("QUEUE_CHECK");
		try {
			updateRow(
				this.ctx.db,
				"threads",
				this.config.threadId,
				{ last_message_at: new Date().toISOString() },
				this.ctx.siteId,
			);
		} catch (error) {
			this.ctx.logger.warn("Failed to update thread last_message_at", {
				threadId: this.config.threadId,
				error: error instanceof Error ? error.message : String(error),
			});
		}
		this.setPhase("IDLE");

		const totalDurationMs = Date.now() - this.loopStartTime;
		this.ctx.logger.info("[agent-loop] Completed", {
			threadId: this.config.threadId,
			taskId: this.config.taskId ?? null,
			messagesCreated: this.messagesCreated,
			toolCallsMade: this.toolCallsMade,
			filesChanged: this.filesChanged,
			totalDurationMs,
			yielded: this.yielded || false,
			aborted: this.aborted,
		});

		// Summary/memory extraction is MainAgentLoop-specific.
	}

	/**
	 * The invocation-level effort inputs this loop carries (§5.6). The cluster
	 * rows and static config are resolved by whichever host executes the request.
	 */
	protected effortRequest(): { explicit?: string } {
		return this.config.effort !== undefined ? { explicit: this.config.effort } : {};
	}

	protected override async resolveModel(): Promise<
		BoundPreparedFrame["resolution"] | (LoopModelResolution & { kind: "error"; error: string })
	> {
		this.setPhase("HYDRATE_FS");
		const hydrateSpan = getTracer().startSpan("agent-loop.hydrate-fs");
		try {
			if (this.sandbox.rehydrateFs) {
				await this.sandbox.rehydrateFs();
			}
			if (this.sandbox.capturePreSnapshot) {
				await this.sandbox.capturePreSnapshot();
			}
		} finally {
			hydrateSpan.end();
		}

		this.setPhase("ASSEMBLE_CONTEXT");
		const hasTools = !!(this.config.tools && this.config.tools.length > 0);
		this.requirements = deriveCapabilityRequirements(this.ctx.db, this.config.threadId, hasTools);
		// §5.4: a model hint of the form `logical_model@RouteId` hard-pins the route
		// (failover + substitution disabled). §5.3: an unpinned call resolves
		// thread-sticky, reusing the thread's last ok route while it is warm+eligible.
		const { logicalModel: hintedModel, pin } = parseModelHint(this.config.modelId);
		const resolvePrefs = {
			threadId: this.config.threadId,
			pin,
			claimTrial: true,
			effort: this.effortRequest(),
			onStickyUnresolvable: (info: { routeId: string; modelId: string }) => {
				this.ctx.logger.warn("[agent-loop] Sticky route unresolvable; using ranked resolution", {
					threadId: this.config.threadId,
					...info,
				});
				this.reportFriction(
					"sticky_route_unresolvable",
					`Sticky route ${info.routeId} for model ${info.modelId} could not be resolved`,
					"Ranked resolution served the requested model instead.",
				);
			},
			// A rebuilt/re-resolved call inside an active failover chain never lands
			// on a route the chain already consumed (sticky included).
			...(this.failedRouteIds.size > 0 ? { excludeRouteIds: new Set(this.failedRouteIds) } : {}),
		} as const;
		this.lastModelResolution = resolveModel(
			hintedModel,
			this.modelRouter,
			this.ctx.db,
			this.ctx.siteId,
			this.requirements,
			resolvePrefs,
		);
		// A known model with no eligible route right now (stale relay host, every
		// route in backoff, half-open trial slot taken, drained, or a warming
		// self-configuring backend) is transient-unavailable. Wait here, at
		// inference dispatch only, re-resolving until a route is eligible: route
		// health promotes backoff to half_open at expiry and a trial release frees
		// the slot, so each poll sees recovery directly. resolveModel() itself
		// remains synchronous for startup, model listing, and validation. A
		// hintless loop waits too: an omitted hint resolves the default afresh on
		// every poll (#296). Abort and cancel() end the wait.
		const waitBudgetMs = Math.min(this.inferenceTimeoutMs, MAX_MODEL_RECONNECT_WAIT_MS);
		const waitAbort = new AbortController();
		this.resolutionWaitAbort = waitAbort;
		const onAbort = () => waitAbort.abort();
		if (this.aborted || this.config.abortSignal?.aborted) waitAbort.abort();
		this.config.abortSignal?.addEventListener("abort", onAbort, { once: true });
		try {
			this.lastModelResolution = await waitForModelResolution({
				initial: this.lastModelResolution,
				resolve: () =>
					resolveModel(
						hintedModel,
						this.modelRouter,
						this.ctx.db,
						this.ctx.siteId,
						this.requirements,
						resolvePrefs,
					),
				timeoutMs: waitBudgetMs,
				signal: waitAbort.signal,
			});
		} finally {
			this.config.abortSignal?.removeEventListener("abort", onAbort);
			this.resolutionWaitAbort = null;
		}

		this.trackClaimedTrial(this.lastModelResolution);
		const unresolved = this.lastModelResolution;
		if (unresolved.kind === "error" && unresolved.reason === "transient-unavailable") {
			if (waitAbort.signal.aborted) {
				return { kind: "error", error: "Model resolution aborted", aborted: true };
			}
			// The wait ran out with the model still known but unroutable. This is not
			// a loop error. Who retries depends on the caller: the thread executor
			// re-drives an interactive thread (only when a wait budget exists, so a
			// re-drive cannot spin), the scheduler owns a task run's retry, and a
			// cache-warm poke ends quietly.
			const mode = this.routeUnavailableRetryMode(waitBudgetMs);
			return {
				kind: "error",
				error: unresolved.error,
				unavailable: {
					...(mode.kind === "quiet"
						? {}
						: {
								notice: formatRouteUnavailableNotice(
									hintedModel ?? this.config.modelId ?? "default",
									unresolved,
									waitBudgetMs,
									mode,
								),
							}),
					redrive: mode.kind === "thread",
				},
			};
		}

		if (this.lastModelResolution.kind === "error" && this.config.modelId !== undefined) {
			// No same-tier (or any-model) substitution: under the routing redesign
			// (R-RT7, R-RT8) a model whose routes are all down returns
			// transient-unavailable and is NOT substituted onto a different model.
			// Cross-model fallback happens only on a model refusal.
			//
			// §6.3/R-RT23: a `unknown-model` reason means the model is advertised by
			// no non-deleted host in the cluster — decommissioned, not momentarily
			// down. An existing thread targeting it must be prompted to pick another
			// model (never silently substituted), with language distinct from a
			// transient outage so the operator knows retrying won't help.
			if (this.lastModelResolution.reason === "unknown-model") {
				return {
					kind: "error",
					error: `Model "${this.config.modelId}" is no longer available anywhere in the cluster (decommissioned). Pick another model for this thread — Bound will not substitute one automatically. Details: ${this.lastModelResolution.error}`,
				};
			}
			return {
				kind: "error",
				error: `Failed to resolve requested model "${this.config.modelId}": ${this.lastModelResolution.error}`,
			};
		}

		this.ctx.logger.info("[agent-loop] Model resolved", {
			kind: this.lastModelResolution.kind,
			modelId: this.lastModelResolution.kind !== "error" ? this.lastModelResolution.modelId : null,
			error: this.lastModelResolution.kind === "error" ? this.lastModelResolution.error : null,
			remoteHosts:
				this.lastModelResolution.kind === "remote" ? this.lastModelResolution.hosts.length : 0,
		});

		if (this.lastModelResolution.kind === "error") {
			return { kind: "error", error: this.lastModelResolution.error };
		}
		// Thread stickiness onto a refusal substitute (R-RT20) keeps the run on the
		// substitute and keeps stamping the originally requested model.
		this.activeSubstitutedFrom = this.lastModelResolution.substitutedFrom ?? null;
		return this.lastModelResolution;
	}

	/**
	 * The operator changed the thread's model hint at a turn boundary: the
	 * request no longer asks for the model a substitute was standing in for.
	 */
	protected clearActiveSubstitution(): void {
		this.activeSubstitutedFrom = null;
	}

	protected override persistAlert(content: string): void {
		this.emitAlert(content);
	}

	/**
	 * Who retries a turn whose model had no eligible route for the whole wait.
	 * A cache-warm poke (tool-less) ends quietly. A scheduled task run is the
	 * scheduler's to retry, so the notice says the run failed and when the task
	 * fires again. An interactive thread is re-driven by the thread executor,
	 * but only when the wait budget is positive: with no wait, a re-drive would
	 * spin, so the operator retries by sending a message.
	 */
	private routeUnavailableRetryMode(waitBudgetMs: number): RouteUnavailableRetryMode {
		if (this.config.noTools) return { kind: "quiet" };
		if (this.config.taskId) return { kind: "task", taskType: this.config.taskType };
		if (waitBudgetMs <= 0) return { kind: "manual" };
		return { kind: "thread" };
	}

	/**
	 * A later round that finds the same outage does not repeat the notice: skip
	 * it when the thread's newest alert or assistant message is already this
	 * notice. Wakeup, user, and tool messages in between do not count, so a
	 * re-fired task run stays quiet too.
	 */
	protected override persistNotice(content: string): void {
		const identity = noticeIdentity(content);
		const recent = listLiveMessagesByThreadNewestFirst(this.ctx.db, this.config.threadId, 50);
		let lastSpoken: (typeof recent)[number] | undefined;
		for (let i = recent.length - 1; i >= 0; i--) {
			const message = recent[i];
			if (message.role === "alert" || message.role === "assistant") {
				lastSpoken = message;
				break;
			}
		}
		if (
			identity !== null &&
			lastSpoken?.role === "alert" &&
			noticeIdentity(lastSpoken.content) === identity
		) {
			return;
		}
		this.emitAlert(content);
	}

	protected override result(extra: Partial<AgentLoopResult> = {}): AgentLoopResult {
		// The base result also derives `abortReason` from the abort signal.
		const result = super.result({
			filesChanged: this.filesChanged,
			...(this.finalRefusal !== null && { refusal: this.finalRefusal }),
			...extra,
		});
		this.finalRefusal = null;
		this.latestResult = result;
		return result;
	}

	protected override beforeModelStreamAttempt(
		frame: BoundPreparedFrame,
		turn: number,
		attempt: number,
	): void {
		const resolution = this.lastModelResolution;
		if (!resolution || resolution.kind === "error") {
			return;
		}
		// A trial spans its retries. Any other call is judged by the health it starts in.
		if (this.routeRequest?.holdsTrial()) {
			this.routeRequest.markSent();
		} else {
			this.releaseClaimedTrialIfUnsettled();
			this.routeRequest = openRouteRequest(this.modelRouter, resolution, false);
		}
		if (attempt === 0) {
			this.ctx.logger.info("[agent-loop] LLM call starting", {
				turn,
				model: getResolvedModelId(this.lastModelResolution, this.config.modelId || "unknown"),
				messageCount: frame.messages.length,
				kind: resolution.kind,
			});
		}
		this.currentDriverSpan = null;
		this.currentDriverTtftRecorded = false;
		this.config.onActivity?.();
	}

	protected override async openModelStream(
		frame: BoundPreparedFrame,
		_turn: number,
	): Promise<LoopModelStream> {
		const resolution = this.lastModelResolution;
		if (!resolution || resolution.kind === "error") {
			throw new Error(resolution?.error ?? "Model resolution not available");
		}
		await this.rebuildEditedFrame(frame);
		if (this.aborted) return this.unsentStream();
		const forcedThinkChoice = this.resolveThinkForce(resolution);
		if (resolution.kind === "remote") {
			// Single delegation wire format (R-UD3): ship the assembled context as
			// SEGMENTS, never raw `messages` and never a `files`-table offload. The
			// producer emits at most one range-pointer over the confirmed-synced
			// history prefix plus inline segments for the tail; a range-pointer is
			// kilobytes regardless of token count, so the >2MB offload race is gone
			// (R-UD14). A row is range-coverable only if its current version, not
			// just some logged one, is at or below the confirmed watermark of EVERY
			// candidate target host, whichever one the relay stream lands on (R-UD6).
			// See segmentConfirmedMessages for deletions and shared timestamps.
			const log = (step: string, startedAt: number) =>
				logSlowStep(this.ctx.logger, "RELAY_STREAM: slow enqueue step", step, startedAt, {
					threadId: this.config.threadId,
					taskId: this.config.taskId,
				});
			const segmentFrame = () => {
				let startedAt = performance.now();
				const minConfirmedWatermark = getCandidateConfirmedWatermark(this.ctx.db, resolution.hosts);
				log("confirmed-watermarks", startedAt);
				startedAt = performance.now();
				const segments = segmentConfirmedMessages(
					{
						db: this.ctx.db,
						threadId: this.config.threadId,
						producerMessages: frame.messages,
						nowMs: frame.assembled.assemblyNowMs,
						senderMetadata: candidatesRenderSenderMetadata(this.ctx.db, resolution.hosts),
					},
					minConfirmedWatermark,
				);
				log("segment-context", startedAt);
				return segments;
			};

			const buildPayload = (): InferenceRequestPayload => ({
				threadId: this.config.threadId,
				taskId: this.config.taskId,
				model: resolution.modelId,
				segments: segmentFrame(),
				nowMs: frame.assembled.assemblyNowMs,
				tools: frame.mergedTools,
				system: frame.assembled.systemPrompt || undefined,
				max_tokens: this.resolvedMaxOutputTokens(resolution),
				temperature: undefined,
				...(resolution.thinkingConfig && { thinking: resolution.thinkingConfig }),
				// Only an invocation-level effort crosses the relay (§5.6). Cluster
				// rows and static config are resolved by the executing host from its
				// own replica. This is the ORIGINAL requested effort: createRelayStream$
				// gates it against each destination host right before serializing that
				// attempt, so a failover host never inherits the first host's clamp.
				...(this.config.effort !== undefined && { effort: this.config.effort }),
				...(forcedThinkChoice && { tool_choice: forcedThinkChoice }),
				timeout_ms: this.inferenceTimeoutMs,
				// R-RT18: the executing host's driver needs the resolved chain to decide
				// whether an inline credited retry is co-located.
				...this.resolveFallbackFields(resolution),
			});
			let inferencePayload = buildPayload();

			const previousState = this.enterPhaseOverlay("RELAY_STREAM");
			const streamWait = startLoopWait("loop.relay_stream", this.inferenceTimeoutMs, {
				"wait.first_token_timeout_ms": this.firstTokenTimeoutMs,
				"relay.eligible_hosts": new Set(resolution.hosts.map((host) => host.site_id)).size,
				"relay.eligible_routes": resolution.hosts.length,
			});
			const relayStream = createRelayStream$(
				{
					db: this.ctx.db,
					eventBus: this.ctx.eventBus,
					siteId: this.ctx.siteId,
					logger: this.ctx.logger,
					maxPayloadBytes: this.relayConfig.max_payload_bytes,
					topologyRole: resolveTopologyRole(this.ctx.optionalConfig),
				},
				inferencePayload,
				resolution.hosts,
				this.aborted$,
				this.relayMetadataRef,
				{
					taskId: this.config.taskId,
					wakeupMessageId: this.config.wakeupMessageId,
					perHostTimeoutMs: this.inferenceTimeoutMs,
					firstTokenTimeoutMs: this.firstTokenTimeoutMs,
					refreshPayload: async () => {
						if (await this.rebuildEditedFrame(frame)) inferencePayload = buildPayload();
						return inferencePayload;
					},
				},
			);
			return {
				chunks: this.withRestoredPhase(
					observableToAsyncIterable(relayStream),
					previousState,
					streamWait.settle,
				),
				useSilenceTimeout: false,
			};
		}

		const silenceAbortController = new AbortController();
		const chatParams: ChatParams = {
			threadId: this.config.threadId,
			messages: frame.messages,
			system: frame.assembled.systemPrompt || undefined,
			tools: frame.mergedTools,
			max_tokens: this.resolvedMaxOutputTokens(resolution),
			thinking: resolution.thinkingConfig,
			effort: resolution.effort,
			...(forcedThinkChoice && { tool_choice: forcedThinkChoice }),
			cache_ttl: resolution.cacheTtl,
			// Resolve the refusal-fallback chain (R-RT18) and ship it so a local
			// driver's inline credit redemption sees the policy + ordered candidate
			// list. For a remote turn the relay carrier copies these through.
			...this.resolveFallbackFields(resolution),
			resolveFileRef: createFileRefResolver(this.ctx.db, {
				threadId: this.config.threadId,
				taskId: this.config.taskId,
				operatorUserId: hostOperatorUserId(this.ctx.config),
			}),
			signal: silenceAbortController.signal,
		};
		// Pre-call budget measurement (#383): prefer the provider's exact count
		// (system + messages + tools) when the driver exposes one, bounded so a
		// slow or failing count never delays the turn past the deadline; fall back
		// to the local estimate otherwise.
		let providerCount = await countTokensBounded(resolution.backend, chatParams, {
			...(this.config.abortSignal && { signal: this.config.abortSignal }),
		});
		// The count is a network call, so an edit can land during it. The count then
		// describes the old frame; use the local estimate for the new one.
		if (await this.rebuildEditedFrame(frame)) {
			chatParams.messages = frame.messages;
			chatParams.system = frame.assembled.systemPrompt || undefined;
			chatParams.tools = frame.mergedTools;
			providerCount = null;
		}
		if (this.aborted) return this.unsentStream();
		if (this.lastContextDebug) {
			this.lastContextDebug.providerTokenCountUsed = providerCount !== null;
			if (providerCount !== null) {
				this.lastContextDebug.providerCountedTokens = providerCount;
			} else {
				delete this.lastContextDebug.providerCountedTokens;
			}
		}
		const totalEstimatedTokens =
			providerCount ?? (this.lastContextDebug?.totalEstimated ?? 0) + frame.toolTokenEstimate;
		const effectiveSilenceTimeout = scaledSilenceTimeout(
			this.config.silenceTimeoutMs ?? DEFAULT_SILENCE_TIMEOUT_MS,
			totalEstimatedTokens,
		);
		this.currentDriverSpan = getTracer().startSpan("llm-driver.chat", {
			attributes: {
				"llm.model": getResolvedModelId(this.lastModelResolution, this.config.modelId || "unknown"),
				"llm.provider": "local",
			},
		});
		const abortOnParentAbort = () => silenceAbortController.abort();
		this.config.abortSignal?.addEventListener("abort", abortOnParentAbort, { once: true });
		const source = resolution.backend.chat(chatParams);
		return {
			chunks: this.withSilenceAbort(
				source,
				effectiveSilenceTimeout,
				silenceAbortController,
				abortOnParentAbort,
			),
			useSilenceTimeout: false,
		};
	}

	/** An empty response for a run cancelled before its request was sent. */
	private unsentStream(): LoopModelStream {
		return { chunks: observableToAsyncIterable(EMPTY), useSilenceTimeout: false };
	}

	/**
	 * Restore the pre-stream phase when the relay stream ends, and settle its
	 * `loop.relay_stream` wait: a drained stream resolved, an early consumer
	 * exit (abort / yield) aborted, and a thrown all-hosts timeout timed out.
	 */
	private async *withRestoredPhase<T>(
		source: AsyncIterable<T>,
		previousState: AgentLoopState,
		settleWait?: (outcome: LoopWaitOutcome, error?: unknown) => void,
	): AsyncGenerator<T> {
		let drained = false;
		try {
			yield* source;
			drained = true;
			settleWait?.("resolved");
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			settleWait?.(
				this.aborted ? "aborted" : message.includes("timed out") ? "timeout" : "resolved",
				error,
			);
			throw error;
		} finally {
			if (!drained) settleWait?.("aborted");
			this.restorePhase(previousState);
		}
	}

	private async *withSilenceAbort<T>(
		source: AsyncIterable<T>,
		timeoutMs: number,
		controller: AbortController,
		abortOnParentAbort: () => void,
	): AsyncGenerator<T> {
		try {
			yield* super.withSilenceTimeout(
				source,
				timeoutMs,
				() => this.config.onActivity?.(),
				() => controller.abort(),
			);
		} catch (error) {
			// Abort before the timeout wrapper finalizes the iterator so a stalled
			// backend can release its pending next() call.
			controller.abort();
			throw error;
		} finally {
			this.config.abortSignal?.removeEventListener("abort", abortOnParentAbort);
		}
	}

	protected override afterModelStreamChunk(): void {
		this.config.onActivity?.();
		if (!this.currentDriverSpan || this.currentDriverTtftRecorded) return;
		this.currentDriverSpan.addEvent("time-to-first-token");
		this.currentDriverTtftRecorded = true;
	}

	protected override afterModelStreamComplete(chunks: StreamChunk[]): void {
		if (!this.currentDriverSpan) return;
		const doneChunk = chunks.find((c) => c.type === "done");
		if (doneChunk && doneChunk.type === "done") {
			const thinkingChars = chunks.reduce(
				(sum, c) => sum + (c.type === "thinking" ? c.content.length : 0),
				0,
			);
			this.currentDriverSpan.addEvent("completion", {
				"llm.input_tokens": doneChunk.usage.input_tokens,
				"llm.output_tokens": doneChunk.usage.output_tokens,
				"llm.thinking_chars": thinkingChars,
			});
		}
		this.currentDriverSpan.setStatus({ code: SpanStatusCode.OK });
		this.currentDriverSpan.end();
		this.currentDriverSpan = null;
	}

	protected override afterModelStreamError(error: unknown): void {
		if (!this.currentDriverSpan) return;
		this.currentDriverSpan.setStatus({
			code: SpanStatusCode.ERROR,
			message: error instanceof Error ? error.message : String(error),
		});
		this.currentDriverSpan.end();
		this.currentDriverSpan = null;
	}

	protected override shouldRetryModelStreamError(
		error: unknown,
		_chunks: StreamChunk[],
		_frame: BoundPreparedFrame,
		_turn: number,
		attempt: number,
	): boolean {
		const isSilenceTimeout = error instanceof Error && error.message.includes("silence timeout");
		if (isSilenceTimeout && attempt < MAX_SILENCE_RETRIES) {
			this.config.onActivity?.();
			this.ctx.logger.warn("[agent-loop] Silence timeout, retrying", {
				attempt: attempt + 1,
				max: MAX_SILENCE_RETRIES,
			});
			return true;
		}
		return false;
	}

	protected override onModelStreamYield(): void {
		this.yielded = true;
	}

	/**
	 * Bound route-failure policy (#265/#285, spec §6.1/§7.1, R-RT11–R-RT13). The
	 * base loop already spent its same-route transient retry budget; this hook
	 * fires for EVERY classified route failure — rate limit, 402/quota, auth, 5xx,
	 * driver-bug 400, transport. It records the failure against the local route's
	 * health (moving it to `backoff`) and fails over to the NEXT ranked route for
	 * the SAME logical model — local or remote (R-RT7/R-RT8). Returns a retry
	 * decision when another route is found (or when an auth refresh left the
	 * route healthy), or null to fall through to terminal handling. Only an
	 * already-active refusal walk can advance to another model after exhaustion.
	 */
	protected override async onRouteFailure(
		error: unknown,
		frame: BoundPreparedFrame,
	): Promise<LoopTurnDecision | null> {
		// A 413 is request-scoped: every route for this model gets the same
		// oversized body. The base loop already skips this hook for it
		// (isRouteFailure); guard anyway so no override path can fail it over.
		if (classifyRouteError(error) === "payload_too_large") return null;
		const resolution = this.lastModelResolution;
		if (!resolution || resolution.kind === "error") return null;
		const throttleRetry = await this.retryBriefThrottle(error, resolution);
		if (throttleRetry) return throttleRetry;
		// Every failed attempt belongs in the chain so the terminal error names
		// each route's cause (local A → remote B → local C), not only the last.
		this.routeFailureRecordedFor = error;

		let from: string;
		if (resolution.kind === "remote") {
			// The relay walked its remote candidates in rank order and kept one
			// outcome per failed attempt. Exclude exactly the routes it dispatched
			// to (every candidate when it attached no record); untried remote routes
			// and local routes stay in the walk. Each consumed route enters the chain
			// with its OWN cause (#684), never the stream's final error.
			const attempt = getRelayAttemptInfo(error);
			const consumed = attempt?.attemptedRouteKeys ?? resolution.hosts.map(relayHostRouteKey);
			const outcomes = getRelayRouteOutcomes(error, resolution.hosts);
			for (const key of consumed) this.failedRouteIds.add(key);
			for (const outcome of outcomes) {
				this.routeFailureChain.push({
					routeId: outcome.routeId ?? outcome.routeKey,
					error: formatError(outcome.error),
					requestScoped: outcome.errorKind === "payload_too_large",
					resetsAt: outcome.errorKind === "rate_limit" ? readResetsAt(outcome) : undefined,
				});
			}
			if (outcomes.length === 0) {
				this.routeFailureChain.push({
					routeId: this.currentRouteLabel() ?? resolution.modelId,
					error: formatError(error),
					resetsAt: readUsageLimitReset(error),
				});
			}
			// Remember each pre-output failure past this turn: route health is local
			// per host (R-RT11), and this host is the one that waited out the
			// remote's deadline. Later resolutions here (the next turn, another
			// thread, loop-end summary extraction) demote the route while it backs
			// off, and a provider-reported usage-limit reset holds it out until the
			// reset (#720).
			if (this.routeRequest) recordRemoteRouteOutcomes(this.routeRequest, outcomes);
			if (attempt?.delivered || this.modelCallDeliveredOutput) {
				this.ctx.logger.warn("[agent-loop] Route failure after model output; not failing over", {
					from: consumed,
					errorKind: classifyRouteError(error),
				});
				return null;
			}
			from = consumed.join(",") || resolution.modelId;
		} else {
			this.routeFailureChain.push({
				routeId: this.currentRouteLabel() ?? resolution.modelId,
				error: formatError(error),
				resetsAt: readUsageLimitReset(error),
			});
			const backendId = resolution.modelId;
			const routeId = this.modelRouter.getRouteId(backendId);
			this.failedOverBackends.add(backendId);
			if (routeId) this.failedRouteIds.add(routeId);
			// Record the failure against route health with the classified kind so the
			// backoff schedule (and R-RT13 advisory handling) react to the real error.
			// A supplied Retry-After / usage-limit reset is honored for rate limits.
			const backedOff = await this.recordRouteFailure(backendId, error);
			if (this.modelCallDeliveredOutput) {
				// Output already reached the caller: another route would replay it.
				this.ctx.logger.warn("[agent-loop] Route failure after model output; not failing over", {
					from: backendId,
					errorKind: classifyRouteError(error),
				});
				return null;
			}
			if (this.aborted) {
				return { action: "stop", outcome: "aborted", reason: "cancelled after a route failure" };
			}
			if (!backedOff) {
				// An auth refresh rotated the credentials and left the route healthy:
				// retry the same route once with the new token. The refresh is
				// single-shot per backend, so a second 401 backs off and fails over.
				this.failedOverBackends.delete(backendId);
				if (routeId) this.failedRouteIds.delete(routeId);
				this.transportRetries = 0;
				return { action: "retry" };
			}
			from = backendId;
		}

		// Re-resolve the SAME logical model over the unified ranked pool (§5.1)
		// minus every route this chain consumed: the next candidate may be another
		// local route or a remote host, whichever ranks next. When a refusal walk
		// or active substitution is serving a substitute model, fail over among
		// that substitute's routes — never bounce back to the refused original.
		const failoverHint =
			this.refusalWalk !== null || this.activeSubstitutedFrom !== null
				? (this.logicalModelOf(resolution) ?? this.config.modelId)
				: this.config.modelId;
		const resolved = resolveModel(
			failoverHint,
			this.modelRouter,
			this.ctx.db,
			this.ctx.siteId,
			this.requirements,
			{
				claimTrial: true,
				effort: this.effortRequest(),
				excludeRouteIds: new Set(this.failedRouteIds),
				// Failover stays on the same logical model (R-RT7/R-RT8): capability
				// substitution to another model is not a failover step.
				sameLogicalModelOnly: true,
			},
		);
		if (resolved.kind === "error") {
			return null;
		}
		// Never re-enter a route that already failed this turn — an exhausted
		// chain ends in terminal handling instead of cycling. Resolution already
		// excludes advertised RouteIds; this also catches a local backend with no
		// RouteId and remote hosts known only by their site-scoped placeholder.
		let newResolution: typeof resolved = resolved;
		if (newResolution.kind === "local") {
			const newRouteId = this.modelRouter.getRouteId(newResolution.modelId);
			if (
				this.failedOverBackends.has(newResolution.modelId) ||
				(newRouteId !== null && this.failedRouteIds.has(newRouteId))
			) {
				// Discarded before trackClaimedTrial: free any half-open slot it claimed (#361).
				releaseUntrackedTrial(this.modelRouter, newResolution);
				return null;
			}
		} else {
			const fresh = newResolution.hosts.filter(
				(host) => !this.failedRouteIds.has(relayHostRouteKey(host)),
			);
			if (fresh.length === 0) {
				releaseUntrackedTrial(this.modelRouter, newResolution);
				return null;
			}
			if (fresh.length !== newResolution.hosts.length) {
				// The claimed trial belonged to hosts[0]; a filtered list may lead elsewhere.
				if (fresh[0] !== newResolution.hosts[0]) {
					releaseUntrackedTrial(this.modelRouter, newResolution);
					newResolution = {
						...newResolution,
						hosts: fresh,
						trialClaimed: undefined,
						trialRouteKey: undefined,
					};
				} else {
					newResolution = { ...newResolution, hosts: fresh };
				}
			}
		}
		this.ctx.logger.warn("[agent-loop] Route failure, failing over to next route", {
			from,
			to:
				newResolution.kind === "local"
					? newResolution.modelId
					: newResolution.hosts.map(relayHostRouteKey).join(","),
			errorKind: classifyRouteError(error),
		});
		this.lastModelResolution = newResolution;
		this.trackClaimedTrial(newResolution);
		frame.resolution = newResolution;
		frame.resolvedModelForDebug = getResolvedModelId(newResolution, this.config.modelId);
		this.transportRetries = 0;
		// The replacement route may have a different context window, output cap,
		// or capability set: rebuild the frame against it instead of replaying the
		// message array and tools assembled for the failed route.
		return { action: "retry", rebuildFrame: true };
	}

	/** Retry a brief 429 only when no other route can take over. Do not park the
	 * route in cooldown before the retry: the normal failure path settles it if
	 * the retry budget runs out. Quota caps keep the failover/parking path. */
	private async retryBriefThrottle(
		error: unknown,
		resolution: Exclude<ModelResolution, { kind: "error" }>,
	): Promise<LoopTurnDecision | null> {
		if (
			!(error instanceof LLMError) ||
			error.statusCode !== 429 ||
			error.resetsAt !== undefined ||
			isQuotaCapMessage(error.message) ||
			this.modelCallDeliveredOutput ||
			this.transportRetries >= MAX_SILENCE_RETRIES ||
			parseModelHint(this.config.modelId).pin !== null
		)
			return null;

		const delay = error.retryAfterMs ?? 1_000 * 2 ** this.transportRetries;
		if (!Number.isFinite(delay) || delay < 0 || delay > MAX_INLINE_THROTTLE_WAIT_MS) return null;

		let currentKey: string;
		if (resolution.kind === "remote") {
			const host = resolution.hosts[0];
			const attempt = getRelayAttemptInfo(error);
			if (!host || resolution.hosts.length !== 1 || attempt?.delivered || attempt?.exhausted) {
				return null;
			}
			currentKey = relayHostRouteKey(host);
		} else {
			currentKey = this.modelRouter.getRouteId(resolution.modelId) ?? resolution.modelId;
		}
		const excludeRouteIds = new Set([...this.failedRouteIds, currentKey]);
		const alternative = resolveModel(
			this.logicalModelOf(resolution) ?? this.config.modelId,
			this.modelRouter,
			this.ctx.db,
			this.ctx.siteId,
			this.requirements,
			{ effort: this.effortRequest(), excludeRouteIds, sameLogicalModelOnly: true },
		);
		if (
			alternative.kind === "remote" ||
			(alternative.kind === "local" &&
				(resolution.kind !== "local" || alternative.modelId !== resolution.modelId))
		)
			return null;

		this.transportRetries++;
		this.ctx.logger.warn("[agent-loop] Transient throttle, retrying sole eligible route", {
			route: currentKey,
			attempt: this.transportRetries,
			backoffMs: delay,
		});
		if (!(await this.waitUnlessAborted(delay))) {
			return { action: "stop", outcome: "aborted", reason: "cancelled during throttle backoff" };
		}
		return { action: "retry" };
	}

	/**
	 * A relay whose every dispatched host timed out already spent each host's
	 * deadline; retrying the same resolution only repeats those deadlines. Skip
	 * the same-route transient budget so onRouteFailure excludes the consumed
	 * routes and walks to the next ranked route at once. Other transient errors
	 * (a local 5xx blip, a relayed transport error) keep the ordinary retry.
	 */
	protected override shouldRetrySameRoute(error: unknown): boolean {
		if (this.lastModelResolution?.kind !== "remote") return true;
		return getRelayAttemptInfo(error)?.exhausted !== true;
	}

	/**
	 * Loop-host refusal-fallback walk for the current turn (§7.3, R-RT17). Holds
	 * the originally requested logical model, the resolved policy and ordered
	 * candidates, the logical models already tried, and discarded inference
	 * attempts so the turn records them all in one `turns` row (R-RT21). Null
	 * when no refusal has occurred this turn.
	 */
	private refusalWalk: {
		originalLogical: string;
		policyMode: "auto" | "never" | "custom";
		candidates: string[];
		/** Candidates consumed by the walk, including ones skipped as ineligible. */
		tried: Set<string>;
		/** Logical models dispatched during the walk that refused or exhausted their routes. */
		attempted: Set<string>;
		attempts: AttemptRecord[];
		/** Candidates skipped without dispatch, with the reason each was ineligible. */
		skipped: Array<{ model: string; reason: string }>;
		/** Dispatched models' failure reasons, kept across per-model route chains. */
		failures: Array<{ model: string; reason: string; kind: "refusal" | "route-exhaustion" }>;
		lastDeclined: ModelDeclinedOutcome | null;
	} | null = null;

	/** The walk recordTurn just closed, kept so handleFinalResponse can describe it. */
	private closedRefusalWalk: BoundAgentLoop["refusalWalk"] = null;

	/** Set by afterParse when a refused 200 response is being retried on a substitute. */
	private pendingRefusalRetry = false;

	/**
	 * Run-level R-RT20 state: the originally requested logical model while the
	 * run is served by a refusal substitute — set when a walk lands on one or
	 * when thread stickiness resolves onto one, cleared when the operator
	 * changes the model hint. Every turn served by a different logical model
	 * stamps it into `turns.substituted_from`, and a later refusal walks its
	 * fallback chain rather than the substitute's (R-RT17).
	 */
	private activeSubstitutedFrom: string | null = null;

	/**
	 * Price and label parsed attempts against `resolution` — the resolution that
	 * EXECUTED them, which is no longer current once the walk switches models.
	 */
	private buildAttemptRecords(
		attempts: ParsedResponse["attempts"],
		resolution: ModelResolution | null,
		inlineServedRouteId?: string | null,
	): AttemptRecord[] {
		const backends = this.ctx.config?.modelBackends?.backends ?? [];
		const resolvedModelId = getResolvedModelId(resolution, this.config.modelId || "unknown");
		const logical = this.logicalModelOf(resolution) ?? resolvedModelId;
		const routeId = this.servedRouteId(resolution);
		const requestedPricing = this.modelRouter.getResolvedPricing(resolvedModelId);
		return attempts.map((a) => {
			// An inline credited retry served this attempt on another model: label
			// and price it as that model, not the one the request named.
			const served = a.servedModel ? this.servedModelIdentity(a.servedModel) : null;
			const isDifferentServed = served !== null && served.logical !== logical;
			const pricedModelId = served?.pricingId ?? resolvedModelId;
			const catalogPricing = served
				? this.modelRouter.getResolvedPricing(served.pricingId)
				: requestedPricing;
			const attemptCost = resolveTurnCost({
				modelId: pricedModelId,
				usage: {
					inputTokens: a.usage.inputTokens,
					outputTokens: a.usage.outputTokens,
					cacheReadTokens: a.usage.cacheReadTokens,
					cacheWriteTokens: a.usage.cacheWriteTokens,
					cacheWrite1hTokens: a.usage.cacheWrite1hTokens,
					...(a.usage.cacheWriteSplit !== undefined && {
						cacheWriteSplit: a.usage.cacheWriteSplit,
					}),
				},
				backends,
				providerCostUsd: a.costUsdFromHub ?? undefined,
				providerBreakdown: a.costBreakdownFromHub ?? undefined,
				// Price the attempt from the same catalog layer the served turn uses,
				// so an attempt whose model carries no explicit config override is
				// still priced instead of coalescing to a misleading $0.
				catalogPricing: catalogPricing?.pricing,
				catalogPricingSource: catalogPricing?.source,
			});
			return {
				model_id: served?.logical ?? logical,
				route_id: isDifferentServed ? (inlineServedRouteId ?? null) : routeId,
				outcome: a.declined || a.finishReason === "content-filter" ? "refusal" : "ok",
				refusal_category: a.declined?.category ?? null,
				credit_redeemed: a.creditRedeemed,
				tokens: {
					input: a.usage.inputTokens,
					output: a.usage.outputTokens,
					cache_read: a.usage.cacheReadTokens ?? 0,
					cache_write: a.usage.cacheWriteTokens ?? 0,
				},
				// Unknown (null) stays null, not $0: an unpriced attempt renders as an
				// em dash in the provenance footer rather than a free turn.
				cost_usd: attemptCost.cost,
			};
		});
	}

	/**
	 * The logical model and pricing id for a model an inline driver fallback
	 * served: the local backend serving it when this host has one, else the
	 * served model id as reported.
	 */
	private servedModelIdentity(servedModel: string): { logical: string; pricingId: string } {
		const backendId = this.modelRouter.tryGetBackend(servedModel)
			? servedModel
			: this.modelRouter.resolveLocalBackendIdForHint(servedModel);
		return backendId
			? { logical: this.modelRouter.getLogicalModel(backendId), pricingId: backendId }
			: { logical: servedModel, pricingId: servedModel };
	}

	/** Emit `llm:refusal` for one refused attempt, tagged with the model/route that ran it. */
	private emitRefusalEvent(declined: ModelDeclinedOutcome, record: AttemptRecord): void {
		this.ctx.eventBus.emit("llm:refusal", {
			thread_id: this.config.threadId,
			...(this.config.taskId ? { task_id: this.config.taskId } : {}),
			model: record.model_id,
			route_id: record.route_id,
			vendor: declined.vendor,
			category: declined.category,
			substitutable: declined.substitutable,
		});
	}

	/**
	 * A refusal reached the loop host (no co-located credited retry carried the
	 * turn). Walk the requested logical model's fallback chain (§7.3, R-RT17):
	 * switch `lastModelResolution` and `frame.resolution` to the next candidate
	 * that meets the turn's capability requirements and has an eligible route.
	 * Returns true when a substitute was selected and the call should retry.
	 *
	 * Never touches route health and never fails over to another route of the
	 * refused model (R-RT15). A hard pin (R-RT10), `substitutable: false`, or a
	 * `never` policy halts the walk immediately.
	 */
	private selectRefusalSubstitute(
		declined: ModelDeclinedOutcome,
		frame: BoundPreparedFrame,
	): boolean {
		const current = this.lastModelResolution;
		if (!current || current.kind === "error") return false;
		const currentLogical = this.logicalModelOf(current) ?? current.modelId;
		if (!this.refusalWalk) {
			// On a substitute (a later turn of a substituted run, or a sticky run)
			// the walk continues the REQUESTED model's chain, never the substitute's,
			// and never re-dispatches the original that already refused (R-RT17).
			const originalLogical = this.activeSubstitutedFrom ?? currentLogical;
			const fields = resolveRequestFallback(this.ctx.db, originalLogical);
			this.refusalWalk = {
				originalLogical,
				policyMode: fields.fallback_policy.mode,
				candidates: [...fields.fallback_models],
				tried: new Set([originalLogical, currentLogical]),
				attempted: new Set([originalLogical]),
				attempts: [],
				skipped: [],
				failures: [],
				lastDeclined: null,
			};
		}
		const walk = this.refusalWalk;
		walk.lastDeclined = declined;
		walk.tried.add(currentLogical);
		walk.attempted.add(currentLogical);
		const reason = declined.category ?? (declined.raw_reason || "refusal");
		walk.failures.push({ model: currentLogical, reason: `refused (${reason})`, kind: "refusal" });
		return this.advanceRefusalWalk(frame, walk, `Model ${currentLogical} refused (${reason})`);
	}

	private advanceRefusalWalk(
		frame: BoundPreparedFrame,
		walk: NonNullable<BoundAgentLoop["refusalWalk"]>,
		cause: string,
	): boolean {
		if (parseModelHint(this.config.modelId).pin !== null) return false;
		if (!walk.lastDeclined?.substitutable || walk.policyMode === "never") return false;
		while (walk.candidates.length > 0) {
			const candidate = walk.candidates.shift() as string;
			if (walk.tried.has(candidate)) continue;
			walk.tried.add(candidate);
			// No thread stickiness here: the sticky route belongs to the refused model.
			const next = resolveModel(
				candidate,
				this.modelRouter,
				this.ctx.db,
				this.ctx.siteId,
				this.requirements,
				{ claimTrial: true, effort: this.effortRequest(), sameLogicalModelOnly: true },
			);
			if (next.kind === "error") {
				walk.skipped.push({ model: candidate, reason: next.error });
				continue;
			}
			const nextLogical = this.logicalModelOf(next) ?? next.modelId;
			if (walk.tried.has(nextLogical) && nextLogical !== candidate) {
				// Discarded before trackClaimedTrial: free any half-open slot it claimed (#361).
				releaseUntrackedTrial(this.modelRouter, next);
				walk.skipped.push({
					model: candidate,
					reason: `resolves to already-tried model ${nextLogical}`,
				});
				continue;
			}
			walk.tried.add(nextLogical);
			this.ctx.logger.warn("[agent-loop] Advancing refusal fallback walk", {
				cause,
				substitute: nextLogical,
				policy: walk.policyMode,
			});
			this.reportFriction(
				"refusal_substitution",
				`${cause}; substituted ${nextLogical}`,
				"The turn continued on the substitute model.",
			);
			this.lastModelResolution = next;
			this.trackClaimedTrial(next);
			frame.resolution = next;
			frame.resolvedModelForDebug = getResolvedModelId(next, this.config.modelId);
			this.activeSubstitutedFrom = walk.originalLogical;
			this.transportRetries = 0;
			this.resetRouteFailureChain();
			return true;
		}
		return false;
	}

	/**
	 * Operator-facing refusal text, carrying category and explanation when present.
	 * `lead` replaces the opening phrase; `finishReason`, when given, is stated once
	 * and the raw reason is only added when it says something different.
	 */
	private describeRefusal(
		declined: ModelDeclinedOutcome | null,
		fallbackReason: string,
		opts: { lead?: string; finishReason?: string } = {},
	): string {
		const parts: string[] = [];
		if (opts.finishReason) parts.push(`finishReason=${opts.finishReason}`);
		const reason = declined?.raw_reason ?? fallbackReason;
		if (reason !== opts.finishReason) parts.push(`reason=${reason}`);
		if (declined?.category) parts.push(`category=${declined.category}`);
		const base = `${opts.lead ?? "Model refused the request"} (${parts.join(", ")})`;
		const explanation = declined?.explanation ? `: ${declined.explanation}` : "";
		const stop = explanation.endsWith(".") ? "" : ".";
		const walk = this.refusalWalk ?? this.closedRefusalWalk;
		let tail: string;
		if (declined && !declined.substitutable) {
			tail = " The refusal is not substitutable; fix the prompt or tool schema and retry.";
		} else if (parseModelHint(this.config.modelId).pin !== null) {
			tail = " The request is hard-pinned to a route, so no fallback model was tried.";
		} else if (walk?.policyMode === "never") {
			tail = ` The fallback policy for ${walk.originalLogical} is "never".`;
		} else if (walk && walk.attempted.size > 1) {
			tail = ` No fallback model served the turn (tried: ${[...walk.attempted].join(", ")}).`;
		} else if (walk && walk.skipped.length > 0) {
			const summary = walk.skipped.map((s) => `${s.model}: ${s.reason}`).join("; ");
			tail = ` No eligible fallback model was available (skipped ${summary}).`;
		} else {
			tail = " No eligible fallback model was available.";
		}
		return `${base}${explanation}${stop}${tail}${this.describeMixedWalkFailures(walk)}`;
	}

	private describeMixedWalkFailures(walk: BoundAgentLoop["refusalWalk"]): string {
		if (!walk?.failures.some((failure) => failure.kind === "route-exhaustion")) return "";
		const failures = walk.failures.map(({ model, reason }) => `${model}: ${reason}`);
		const skipped = walk.skipped.map(({ model, reason }) => `${model}: ${reason}`);
		return `\nFallback walk: ${failures.join("; ")}${skipped.length ? `; skipped ${skipped.join("; ")}` : ""}.`;
	}

	/**
	 * Routes that failed within the current model call's failover chain, in
	 * order, with their error text. Reported in the terminal error so the
	 * operator sees every route's cause, not only the last one (#265). Cleared
	 * on a successful turn.
	 */
	private routeFailureChain: RouteFailureStep[] = [];

	/** Local backends already failed over away from in the current chain. */
	private failedOverBackends = new Set<string>();

	/**
	 * Every route key (local RouteId, remote advertised RouteId, or the relay's
	 * site-scoped placeholder) consumed by the current chain's ranked walk.
	 * Passed to resolveModel as `excludeRouteIds` so the next ranked candidate —
	 * local or remote — is never a route that already failed this turn.
	 */
	private failedRouteIds = new Set<string>();

	/** The error onRouteFailure last recorded, so terminal handling never double-records it. */
	private routeFailureRecordedFor: unknown = undefined;

	/**
	 * Advisory-dedup set: driver-bug `400` and auth-refresh-failure advisories are
	 * raised at most once per backend per loop lifetime (R-RT13 — "a SINGLE
	 * advisory"). A fresh loop instance per turn would re-raise, so the set lives
	 * on the per-thread cached turn state is overkill here; the spec's intent is
	 * "don't spam", which the advisories layer's own idempotency does not cover.
	 * Kept instance-local: the dominant spam source is the half-open retry storm
	 * within one turn's failover chain, all on one loop instance.
	 */
	private routeAdvisoriesRaised = new Set<string>();

	/**
	 * Record a classified route failure against the local route's health (#285,
	 * spec §6.1, R-RT11/R-RT13) and apply the error-specific handling:
	 *
	 * - `auth` (401/403): attempt a silent token refresh via the driver's
	 *   `refreshAuth` hook FIRST. A successful refresh does NOT trip backoff — the
	 *   route stays healthy so the turn's transport retry re-sends with the rotated
	 *   token. Only a failed or unsupported refresh backs the route off and raises
	 *   a re-login advisory, because re-login needs a human.
	 * - `payload_too_large` (413): request-scoped — no backoff, no advisory.
	 * - `driver_bug` (sustained non-refusal 4xx): back off and raise a single
	 *   advisory while half-open recovery keeps running.
	 * - everything else: back off on the exponential schedule (or the exact
	 *   Retry-After for a rate limit).
	 *
	 * The request drops a failure this call no longer owns (#1003).
	 *
	 * Returns false if an auth refresh succeeded and the route was left healthy for
	 * an immediate retry, true otherwise.
	 */
	protected async recordRouteFailure(backendId: string, error: unknown): Promise<boolean> {
		// A model refusal (R-RT15) is NOT a route failure: the request reached the
		// model and a safety classifier declined it. It must never touch route health
		// — no backoff, no advisory — even though it arrives as a 400-shaped error.
		if (error instanceof LLMRefusalError) {
			return false;
		}
		const errorKind = classifyRouteError(error);
		// A 413 is request-scoped like a refusal: the route answered and is
		// healthy. No backoff and no driver-bug advisory; an unsettled half-open
		// trial is released by the loop-end backstop.
		if (errorKind === "payload_too_large") {
			return false;
		}
		const retryAfterMs = getLlmRetryAfterMs(error);

		if (errorKind === "auth") {
			// R-RT13: try a token refresh before tripping backoff. Attempt it at most
			// once per backend per loop — a 401 that survives a fresh token is a real
			// auth failure, not a stale-token blip.
			if (!this.authRefreshAttempted.has(backendId)) {
				this.authRefreshAttempted.add(backendId);
				const cancel = new AbortController();
				const subscription = this.aborted$.subscribe(() => cancel.abort());
				try {
					// Credentials rotated: leave the route healthy so the turn retries
					// immediately with the new token. No backoff, no advisory.
					if (await this.routeRequest?.refreshAuth(cancel.signal)) return false;
				} finally {
					subscription.unsubscribe();
				}
				// A cancelled wait says nothing about the credential.
				if (this.aborted) return true;
			}
			// No refresh hook, refresh already tried, or refresh failed → back off and
			// raise a re-login advisory (human action required).
			this.routeRequest?.recordRouteFailure(backendId, { errorKind, retryAfterMs });
			this.raiseRouteAdvisoryOnce(backendId, "auth", error);
			return true;
		}

		this.routeRequest?.recordRouteFailure(backendId, { errorKind, retryAfterMs });
		if (errorKind === "driver_bug") {
			this.raiseRouteAdvisoryOnce(backendId, "driver_bug", error);
		}
		return true;
	}

	/** Backends whose auth refresh has been attempted this loop (R-RT13 single-shot). */
	private authRefreshAttempted = new Set<string>();

	/**
	 * Raise a route-health operator advisory at most once per backend+kind per loop
	 * (R-RT13 — "a single advisory"). `auth` means a token refresh failed and
	 * re-login is required; `driver_bug` means the provider keeps returning
	 * malformed-request 4xx errors that are not refusals.
	 */
	private raiseRouteAdvisoryOnce(
		backendId: string,
		kind: "auth" | "driver_bug",
		error: unknown,
	): void {
		const dedupKey = `${kind}:${backendId}`;
		if (this.routeAdvisoriesRaised.has(dedupKey)) return;
		this.routeAdvisoriesRaised.add(dedupKey);
		const routeId = this.modelRouter.getRouteId(backendId) ?? backendId;
		const detail = error instanceof Error ? error.message : String(error);
		try {
			if (kind === "auth") {
				createAdvisory(
					this.ctx.db,
					{
						type: "route_auth_expired",
						status: "proposed",
						title: `Route ${routeId} auth expired — re-login required`,
						detail: `A token refresh for route ${routeId} failed, so the route is backing off. Re-authenticate the provider (e.g. \`bound login\`) to restore it. Underlying error: ${detail}`,
						action: null,
						impact:
							"This route is unavailable until its credentials are refreshed; turns fail over to other routes for the same model.",
						evidence: detail,
					},
					this.ctx.siteId,
					this.config.threadId,
				);
			} else {
				createAdvisory(
					this.ctx.db,
					{
						type: "route_driver_bug",
						status: "proposed",
						title: `Route ${routeId} returning malformed-request errors`,
						detail: `Route ${routeId} keeps returning ${describeClientErrorStatus(error)} (a driver/provider bug, not a safety refusal). The route backs off and keeps auto-recovering via half-open trials, so a deployed fix is picked up without operator action. Underlying error: ${detail}`,
						action: null,
						impact:
							"Turns fail over to other routes for the same model while this route recovers automatically.",
						evidence: detail,
					},
					this.ctx.siteId,
					this.config.threadId,
				);
			}
		} catch (advisoryError) {
			this.ctx.logger.warn("[agent-loop] Failed to raise route-health advisory", {
				backendId,
				kind,
				error: advisoryError instanceof Error ? advisoryError.message : String(advisoryError),
			});
		}
	}
	/**
	 * Bound terminal model-error handling: salvage any partial streamed text into
	 * a developer message so work isn't lost, then emit an alert and end the turn
	 * with an error. Runs once base retries + rate-limit fallback are exhausted.
	 */
	protected override async onModelErrorTerminal(
		error: unknown,
		chunks: StreamChunk[],
		loopFrame?: PreparedLoopFrame,
	): Promise<LoopTurnDecision> {
		const frame = loopFrame as BoundPreparedFrame | undefined;
		// A thrown error ends this attempt before afterRecord could consume an
		// armed 200-refusal retry; the error path owns the retry decision now.
		this.pendingRefusalRetry = false;
		// An error-shaped refusal (e.g. a Gemini Interactions 400 safety block) is
		// not a route failure (R-RT15): no health record, no partial salvage
		// (R-RT16). Walk the fallback chain, or surface the refusal.
		if (error instanceof LLMRefusalError && !this.aborted) {
			const refusedResolution = this.lastModelResolution;
			const partial = this.parseResponseChunks(chunks);
			const [record] = this.buildAttemptRecords(
				[
					{
						finishReason: "content-filter",
						declined: error.outcome,
						usage: partial.usage,
						costUsdFromHub: null,
						costBreakdownFromHub: null,
						servedModel: null,
						creditRedeemed: false,
					},
				],
				refusedResolution,
			);
			this.emitRefusalEvent(error.outcome, record);
			const switched = frame ? this.selectRefusalSubstitute(error.outcome, frame) : false;
			this.refusalWalk?.attempts.push(record);
			// The substitute has its own context window and caps: rebuild the frame.
			if (switched) return { action: "retry", rebuildFrame: true };
			this.setPhase("ERROR_PERSIST");
			const message = this.describeRefusal(error.outcome, error.message);
			this.emitAlert(`Error: ${message}`);
			return { action: "error", error: message };
		}
		// #748: a prompt-too-long rejection is request-scoped for every route
		// sharing this window, but a same-model route with a LARGER window can
		// still serve it. Walk there (no health record) before surfacing.
		if (frame && !this.aborted && isContextLengthExceededError(error)) {
			const larger = this.failOverToLargerWindow(error, frame);
			if (larger) return larger;
		}
		// Record the route failure against health before surfacing the error (#285,
		// R-RT11/R-RT13). onRouteFailure already recorded every route failure it saw
		// (and fell through here only when no further route existed), so record only
		// errors that bypassed it — never double-increment the same failure's backoff.
		// A local resolution is required to know which backend to cool.
		if (
			this.lastModelResolution?.kind === "local" &&
			this.routeFailureRecordedFor !== error &&
			!this.aborted
		) {
			const backendId = this.lastModelResolution.modelId;
			try {
				await this.recordRouteFailure(backendId, error);
			} catch (recordError) {
				this.ctx.logger.warn("[agent-loop] Failed to record terminal route failure", {
					backendId,
					error: recordError instanceof Error ? recordError.message : String(recordError),
				});
			}
		}
		const failureChain = [...this.routeFailureChain];
		// An error that bypassed onRouteFailure (not a classified route failure)
		// still ends a chain that earlier routes started: append it so the
		// surfaced error keeps every earlier route's cause.
		if (failureChain.length > 0 && this.routeFailureRecordedFor !== error) {
			failureChain.push({
				routeId: this.currentRouteLabel() ?? "unknown route",
				error: formatError(error),
				requestScoped: classifyRouteError(error) === "payload_too_large",
				resetsAt: readUsageLimitReset(error),
			});
		}
		const chainError = formatRouteFailureChain(
			formatError(error),
			failureChain,
			failureChain.length > 0 ? this.describeUntriedRoutes(failureChain) : [],
		);
		const chainReset = describeChainReset(failureChain, Date.now());
		const walk = this.refusalWalk;
		const currentLogical = this.logicalModelOf(this.lastModelResolution);
		// A recorded pre-output route failure reaches this point only after the
		// same-model route walk found no next route. Do not replay delivered output
		// or promote an unclassified/request-scoped error to route exhaustion.
		const exhaustedSubstitute =
			walk &&
			currentLogical &&
			currentLogical !== walk.originalLogical &&
			!this.aborted &&
			!this.modelCallDeliveredOutput &&
			!getRelayAttemptInfo(error)?.delivered &&
			this.routeFailureRecordedFor === error &&
			failureChain.length > 0;
		if (exhaustedSubstitute) {
			walk.attempted.add(currentLogical);
			for (const { routeId } of failureChain) {
				walk.attempts.push({
					model_id: currentLogical,
					route_id: routeId,
					outcome: "route-error",
					refusal_category: null,
					credit_redeemed: false,
					tokens: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
					cost_usd: null,
				});
			}
			walk.failures.push({
				model: currentLogical,
				reason: `routes exhausted: ${chainError}${chainReset ? ` ${chainReset}` : ""}`,
				kind: "route-exhaustion",
			});
			if (frame && this.advanceRefusalWalk(frame, walk, `Routes exhausted for ${currentLogical}`)) {
				return { action: "retry", rebuildFrame: true };
			}
		}
		this.resetRouteFailureChain();
		const errMsg = error instanceof Error ? error.message : String(error);
		if (chunks.length > 0) {
			try {
				const partial = this.parseResponseChunks(chunks);
				if (partial.textContent.length > 0) {
					const MAX_PARTIAL_CHARS = 2000;
					const truncated =
						partial.textContent.length > MAX_PARTIAL_CHARS
							? `${partial.textContent.slice(0, MAX_PARTIAL_CHARS)}... [truncated]`
							: partial.textContent;
					const partialId = insertThreadMessage(
						this.ctx.db,
						{
							threadId: this.config.threadId,
							role: "developer",
							content: `[Partial response - stream failed before completion] ${truncated}`,
							hostOrigin: this.ctx.siteId,
						},
						this.ctx.siteId,
					);
					this.broadcastMessage(partialId);
					this.messagesCreated++;
				}
			} catch (persistError) {
				this.ctx.logger.warn("[agent-loop] Failed to persist partial response after stream error", {
					error: persistError instanceof Error ? persistError.message : String(persistError),
					threadId: this.config.threadId,
				});
			}
		}
		// #387: a usage/rate limit on the only route left for this model (the
		// failover chain found no alternate route) parks the turn until the
		// provider-reported reset instead of failing outright, bounded by the
		// auto-park window and the per-thread park chain cap.
		let rateLimitNote: string | null = null;
		// A resume would start from the original hint, which already refused in
		// an active walk. Do not park and restart that walk on the original model.
		if (!walk && !this.aborted && failureChain.length <= 1) {
			const parked = this.tryParkOnUsageLimit(error);
			if (parked?.kind === "parked") return parked.decision;
			if (parked?.kind === "terminal") rateLimitNote = parked.note;
		}
		// #973: a limit that did not park still reports the reset any failed route
		// gave. An exhausted substitute's walk entry already carries its own.
		if (!this.aborted && !exhaustedSubstitute) rateLimitNote ??= chainReset;
		this.setPhase("ERROR_PERSIST");
		this.ctx.logger.error("[agent-loop] LLM call failed (non-retryable)", {
			error: errMsg,
			statusCode: getLlmStatusCode(error) ?? null,
			model: getResolvedModelId(this.lastModelResolution, this.config.modelId || "unknown"),
		});
		const payloadNote = isContextLengthExceededError(error)
			? CONTEXT_LENGTH_NOTE
			: classifyRouteError(error) === "payload_too_large"
				? PAYLOAD_TOO_LARGE_NOTE
				: null;
		const notes = [payloadNote, rateLimitNote].filter((n): n is string => n !== null);
		const walkError = this.describeMixedWalkFailures(walk);
		const terminalError = exhaustedSubstitute ? walkError.trimStart() : chainError + walkError;
		const finalError = notes.length > 0 ? `${terminalError}\n${notes.join("\n")}` : terminalError;
		this.emitAlert(`Error: ${finalError}`);
		return { action: "error", error: finalError };
	}

	/**
	 * The park chain length that led to this run: the resume task's recorded
	 * attempt when this run IS a usage-limit resume, else 0.
	 */
	private currentParkAttempt(): number {
		if (!this.config.taskId) return 0;
		const task = findTaskById(this.ctx.db, this.config.taskId);
		const spec = parseRateLimitParkSpec(task?.trigger_spec);
		return spec?.attempt ?? 0;
	}

	/**
	 * Park the turn on a single-route usage limit (#387): schedule a one-shot
	 * resume at `resetsAt` (+ jitter) on this thread, persist a developer status
	 * message, and emit `llm:rate_limit_parked`. Returns null for errors that are
	 * not usage limits, a terminal note when the limit cannot be parked. An aux
	 * never parks: it fails to its parent with the reset time (#969).
	 */
	private tryParkOnUsageLimit(
		error: unknown,
	): { kind: "parked"; decision: LoopTurnDecision } | { kind: "terminal"; note: string } | null {
		const model =
			this.logicalModelOf(this.lastModelResolution) ?? this.config.modelId ?? "the model";
		let decision = decideRateLimitPark(error, Date.now(), this.currentParkAttempt());
		if (decision === null) return null;
		if (decision.kind === "park" && threadReader(this.ctx.db, this.config.threadId).agentId) {
			decision = { kind: "terminal", reason: "aux_thread", resetsAt: decision.resetsAt };
		}
		if (decision.kind === "terminal") {
			return { kind: "terminal", note: describeRateLimitTerminal(decision, model) };
		}
		const routeId = this.currentRouteLabel();
		const resetsAtIso = new Date(decision.resetsAt).toISOString();
		let scheduled: { taskId: string; runAt: string };
		try {
			scheduled = scheduleRateLimitResume(this.ctx.db, this.ctx.siteId, {
				threadId: this.config.threadId,
				model,
				modelHint: this.config.modelHintBaseline ?? this.config.modelId ?? null,
				routeId,
				resetsAt: decision.resetsAt,
				attempt: this.currentParkAttempt() + 1,
			});
		} catch (scheduleError) {
			this.ctx.logger.warn("[agent-loop] Failed to schedule usage-limit resume", {
				threadId: this.config.threadId,
				error: formatError(scheduleError),
			});
			return null;
		}
		this.setPhase("ERROR_PERSIST");
		const status =
			`[Usage limit] ${model} hit its usage limit on route ${routeId ?? "unknown"} and no other route serves it. ` +
			`The turn is parked until the limit resets at ${resetsAtIso}; it resumes automatically at ${scheduled.runAt}. ` +
			"Send a message or switch models to override.";
		const statusId = insertThreadMessage(
			this.ctx.db,
			{
				threadId: this.config.threadId,
				role: "developer",
				content: status,
				hostOrigin: this.ctx.siteId,
				// findResumeEnding matches the message to its resume by this ID (#982).
				metadata: { resume_task_id: scheduled.taskId, ...this.takeRunMarker() },
			},
			this.ctx.siteId,
		);
		this.broadcastMessage(statusId);
		this.messagesCreated++;
		this.ctx.eventBus.emit("llm:rate_limit_parked", {
			thread_id: this.config.threadId,
			...(this.config.taskId ? { task_id: this.config.taskId } : {}),
			model,
			route_id: routeId,
			resets_at: resetsAtIso,
			resume_at: scheduled.runAt,
			resume_task_id: scheduled.taskId,
		});
		this.ctx.logger.warn("[agent-loop] Usage limit on the only route; turn parked", {
			threadId: this.config.threadId,
			model,
			routeId,
			resetsAt: resetsAtIso,
			resumeTaskId: scheduled.taskId,
		});
		return {
			kind: "parked",
			decision: {
				action: "stop",
				outcome: "parked",
				reason: `usage limit; resumes at ${scheduled.runAt}`,
			},
		};
	}

	/**
	 * A run on this thread supersedes any pending usage-limit resume (#387): a
	 * user message, a model switch (which arrives with a message), or any other
	 * trigger cancels the parked resume so it never fires later. The resume run
	 * itself clears the parked state instead of cancelling.
	 */
	private supersedeRateLimitPark(): void {
		try {
			const isResume = this.currentParkAttempt() > 0;
			const cancelled = isResume
				? []
				: cancelRateLimitParkTasks(this.ctx.db, this.ctx.siteId, this.config.threadId);
			if (isResume || cancelled.length > 0) {
				this.ctx.eventBus.emit("llm:rate_limit_park_cleared", {
					thread_id: this.config.threadId,
					reason: isResume ? "resumed" : "superseded",
					cancelled_task_ids: cancelled,
				});
			}
		} catch (supersedeError) {
			this.ctx.logger.warn("[agent-loop] Failed to clear usage-limit park", {
				threadId: this.config.threadId,
				error: formatError(supersedeError),
			});
		}
	}

	/**
	 * Operator-facing label for the route the current resolution targets: the
	 * local backend's RouteId, or the remote host's advertised RouteId (falling
	 * back to the candidate host names) for a relayed attempt.
	 */
	private currentRouteLabel(): string | null {
		const resolution = this.lastModelResolution;
		if (resolution?.kind === "local") {
			return this.modelRouter.getRouteId(resolution.modelId) ?? resolution.modelId;
		}
		if (resolution?.kind === "remote") {
			// The route that served (or last failed) this relay, before the first
			// advertised candidate: a multi-route stream must not be labeled by
			// whichever route ranked first.
			const observed =
				this.relayMetadataRef.routeId ??
				this.relayMetadataRef.failedAttempts?.at(-1)?.routeId ??
				this.relayMetadataRef.failedAttempts?.at(-1)?.routeKey;
			if (observed) return observed;
			const advertised = resolution.hosts.find((h) => h.routeId)?.routeId;
			if (advertised) return advertised;
			const names = resolution.hosts.map((h) => h.host_name).join("/");
			return names ? `${names}:${resolution.modelId}` : resolution.modelId;
		}
		return null;
	}

	/**
	 * Routes for the current logical model that the failover chain never tried
	 * because they were ineligible (backoff, warming up, drained, half-open, host
	 * offline), each with its reason (#684). Routes the chain already names are
	 * left out. Best-effort: a lookup failure must not mask the terminal error.
	 */
	private describeUntriedRoutes(
		chain: ReadonlyArray<{ routeId: string }>,
	): Array<{ route: string; state: string }> {
		const logical = this.logicalModelOf(this.lastModelResolution) ?? this.config.modelId;
		if (!logical) return [];
		try {
			const tried = new Set(chain.map((step) => step.routeId));
			return describeIneligibleRoutes(
				logical,
				this.modelRouter,
				this.ctx.db,
				this.ctx.siteId,
				this.requirements?.modality,
			).filter((entry) => !tried.has(entry.route));
		} catch (describeError) {
			this.ctx.logger.warn("[agent-loop] Failed to describe untried routes", {
				error: formatError(describeError),
			});
			return [];
		}
	}
	/**
	 * #748: after a prompt-too-long rejection, move to a route for the SAME
	 * logical model whose context window is strictly larger than the one that
	 * rejected the prompt. Same- or smaller-window routes would reject the same
	 * prompt, so they are skipped without dispatch. The rejecting route is not a
	 * route failure: no health record. Returns null when no larger route exists.
	 */
	private failOverToLargerWindow(
		error: unknown,
		frame: BoundPreparedFrame,
	): LoopTurnDecision | null {
		const resolution = frame.resolution;
		if (this.modelCallDeliveredOutput) return null;
		if (parseModelHint(this.config.modelId).pin !== null) return null;
		const rejectedWindow = resolution.max_context;
		const routeKeysOf = (r: ModelResolution): string[] =>
			r.kind === "remote"
				? r.hosts.map(relayHostRouteKey)
				: r.kind === "local"
					? [this.modelRouter.getRouteId(r.modelId) ?? r.modelId]
					: [];
		const rejectedKeys = routeKeysOf(resolution);
		this.routeFailureChain.push({
			routeId: this.currentRouteLabel() ?? rejectedKeys[0] ?? resolution.modelId,
			error: formatError(error),
			requestScoped: true,
		});
		this.routeFailureRecordedFor = error;
		for (const key of rejectedKeys) this.failedRouteIds.add(key);
		const hint =
			this.refusalWalk !== null || this.activeSubstitutedFrom !== null
				? (this.logicalModelOf(resolution) ?? this.config.modelId)
				: this.config.modelId;
		const exclude = new Set(this.failedRouteIds);
		// Bounded walk: each pass excludes the routes it rejected for size.
		for (let pass = 0; pass < 16; pass++) {
			const next = resolveModel(
				hint,
				this.modelRouter,
				this.ctx.db,
				this.ctx.siteId,
				this.requirements,
				{
					claimTrial: true,
					effort: this.effortRequest(),
					excludeRouteIds: new Set(exclude),
					sameLogicalModelOnly: true,
				},
			);
			if (next.kind === "error") return null;
			const keys = routeKeysOf(next);
			if (next.max_context <= rejectedWindow || keys.some((key) => exclude.has(key))) {
				releaseUntrackedTrial(this.modelRouter, next);
				if (keys.every((key) => exclude.has(key))) return null;
				for (const key of keys) exclude.add(key);
				continue;
			}
			if (next.kind === "local") this.failedOverBackends.add(resolution.modelId);
			this.ctx.logger.warn(
				"[agent-loop] Prompt exceeded the context window; moving to a larger-window route",
				{
					threadId: this.config.threadId,
					from: rejectedKeys.join(","),
					to: keys.join(","),
					fromWindow: rejectedWindow,
					toWindow: next.max_context,
				},
			);
			if (this.activeSubstitutedFrom !== null && next.substitutedFrom === undefined) {
				next.substitutedFrom = this.activeSubstitutedFrom;
			}
			this.lastModelResolution = next;
			this.trackClaimedTrial(next);
			frame.resolution = next;
			frame.resolvedModelForDebug = getResolvedModelId(next, this.config.modelId);
			this.transportRetries = 0;
			return { action: "retry", rebuildFrame: true };
		}
		return null;
	}

	/** Start a fresh failover chain (after a served turn or a surfaced terminal error). */
	/** Start a fresh failover chain (after a served turn or a surfaced terminal error). */
	private resetRouteFailureChain(): void {
		this.routeFailureChain = [];
		this.failedOverBackends.clear();
		this.failedRouteIds.clear();
		this.routeFailureRecordedFor = undefined;
	}

	protected override afterParse(
		parsed: ParsedResponse,
		_frame: BoundPreparedFrame,
		turn: number,
	): LoopTurnDecision {
		this.setPhase("PARSE_RESPONSE");
		this.ctx.logger.info("[agent-loop] LLM response received", {
			turn,
			inputTokens: parsed.usage.inputTokens,
			outputTokens: parsed.usage.outputTokens,
			cacheRead: parsed.usage.cacheReadTokens,
			cacheWrite: parsed.usage.cacheWriteTokens,
			estimated: parsed.usage.usageEstimated,
			toolCalls: parsed.toolCalls.length,
			toolNames:
				parsed.toolCalls.length > 0 ? parsed.toolCalls.map((tc) => tc.name).join(", ") : null,
			textLength: parsed.textContent.length,
			thinkingLength: parsed.thinking?.length ?? 0,
		});
		if (this.aborted && parsed.usage.inputTokens === 0 && parsed.usage.outputTokens === 0) {
			if (!this.yielded) {
				const cancelId = insertThreadMessage(
					this.ctx.db,
					{
						threadId: this.config.threadId,
						role: "developer",
						content:
							"[Turn cancelled] The previous inference was cancelled before it could complete. " +
							"No response was generated for the last user message.",
						hostOrigin: this.ctx.siteId,
					},
					this.ctx.siteId,
				);
				this.broadcastMessage(cancelId);
				this.messagesCreated++;
			}
			return { action: this.yielded ? "yield" : "stop" };
		}
		// A 200-shaped refusal that reached the loop host (§7.3): discard the
		// refused attempt (never an assistant row, R-RT16) and retry on the next
		// fallback model. recordTurn skips the row and afterRecord retries.
		if (!this.aborted && (parsed.declined !== null || parsed.finishReason === "content-filter")) {
			const declined: ModelDeclinedOutcome = parsed.declined ?? {
				kind: "model-declined",
				vendor: "other",
				category: null,
				raw_reason: "content-filter",
				substitutable: true,
			};
			const refusedResolution = this.lastModelResolution;
			if (this.selectRefusalSubstitute(declined, _frame)) {
				const records = this.buildAttemptRecords(parsed.attempts, refusedResolution);
				parsed.attempts.forEach((a, i) => {
					if (a.declined) this.emitRefusalEvent(a.declined, records[i]);
					else if (a.finishReason === "content-filter") this.emitRefusalEvent(declined, records[i]);
				});
				this.refusalWalk?.attempts.push(...records);
				this.pendingRefusalRetry = true;
			}
		}
		return { action: "continue" };
	}

	protected override recordTurn(metrics: {
		threadId: string;
		taskId?: string;
		modelId: string;
		response: ParsedResponse;
		status?: "success" | "error" | "aborted";
		contextDebug?: ContextDebugInfo;
	}): string | null {
		// The refused attempt is folded into the walk and recorded with the turn
		// that finally serves (or exhausts) it — one `turns` row per turn (R-RT21).
		if (this.pendingRefusalRetry) return null;
		try {
			const requestedModelId = getResolvedModelId(
				this.lastModelResolution,
				this.config.modelId || metrics.modelId || "unknown",
			);
			// A driver-level inline credited retry can serve the turn on another
			// model than the one dispatched. The turn then records, prices, and
			// stamps provenance for the model that actually served it (R-RT20).
			const dispatchedLogical = this.logicalModelOf(this.lastModelResolution) ?? requestedModelId;
			const lastParsedAttempt = metrics.response.attempts[metrics.response.attempts.length - 1];
			const inlineServed =
				lastParsedAttempt?.servedModel &&
				!lastParsedAttempt.declined &&
				lastParsedAttempt.finishReason !== "content-filter"
					? this.servedModelIdentity(lastParsedAttempt.servedModel)
					: null;
			const inlineSubstitute =
				inlineServed && inlineServed.logical !== dispatchedLogical ? inlineServed : null;
			const resolvedModelId = inlineSubstitute?.pricingId ?? requestedModelId;
			const backends = this.ctx.config?.modelBackends?.backends ?? [];
			// Cost precedence (CONTRIBUTING.md invariant #17). A done-chunk cost can
			// come from two places: a relay hub (remote resolution) that already
			// applied the operator-pricing-over-provider precedence before stamping,
			// OR a local provider driver (e.g. Copilot) that stamped its own catalog
			// cost. For a REMOTE turn the relayed cost is authoritative and recorded
			// verbatim — including an explicit 0 — since the executing host owns the
			// pricing config this (often hub-only) spoke may lack. For a LOCAL turn the
			// stamped cost is just a provider-reported value, so resolveTurnCost lets
			// explicit operator pricing win over it (explicit pricing > provider cost
			// > 0); absent operator pricing it falls through to the provider's cost.
			// Resolve BOTH the authoritative cost and its component breakdown so the
			// turn row records parts that sum to the recorded cost. For a REMOTE turn
			// the relayed cost+breakdown are authoritative (recorded verbatim); for a
			// LOCAL turn resolveTurnCost lets explicit operator pricing win over a
			// provider-stamped cost, and returns the matching breakdown (null when
			// the model is priced only by a plain-number price(turn) callback).
			let cost_usd: number | null;
			let cost_breakdown: {
				input?: number;
				output?: number;
				cacheRead?: number;
				cacheWrite?: number;
				// Which pricing layer priced the turn (requirement 3). Persisted inside
				// cost_breakdown so provenance survives even when there is no numeric
				// split (a plain-number price(turn) callback → source-only object).
				source?: string;
			} | null;
			if (this.lastModelResolution?.kind === "remote") {
				if (metrics.response.costUsdFromHub !== null) {
					// Hub already applied the precedence and stamped the cost; record it
					// and its relayed breakdown (which already carries the hub's source)
					// verbatim.
					cost_usd = metrics.response.costUsdFromHub;
					cost_breakdown = metrics.response.costBreakdownFromHub;
				} else {
					const catalogPricing = this.modelRouter.getResolvedPricing(resolvedModelId);
					const resolved = resolveTurnCost({
						modelId: resolvedModelId,
						usage: metrics.response.usage,
						backends,
						providerCostUsd: undefined,
						catalogPricing: catalogPricing?.pricing,
						catalogPricingSource: catalogPricing?.source,
					});
					cost_usd = resolved.cost;
					cost_breakdown = attachPricingSource(resolved.breakdown, resolved.source);
				}
			} else {
				const catalogPricing = this.modelRouter.getResolvedPricing(resolvedModelId);
				const resolved = resolveTurnCost({
					modelId: resolvedModelId,
					usage: metrics.response.usage,
					backends,
					providerCostUsd: metrics.response.costUsdFromHub,
					providerBreakdown: metrics.response.costBreakdownFromHub,
					catalogPricing: catalogPricing?.pricing,
					catalogPricingSource: catalogPricing?.source,
				});
				cost_usd = resolved.cost;
				cost_breakdown = attachPricingSource(resolved.breakdown, resolved.source);
			}

			// Per-attempt provenance (R-RT21, §7.4). A driver-level inline
			// credit redemption surfaces the refused primary attempt AND the served
			// retry as distinct `done` chunks on one stream, captured in
			// `response.attempts`. Record each separately in `cost_breakdown` (never
			// summing tokens across models) and emit the dedicated observability
			// events. A single clean attempt keeps the bare four-component breakdown,
			// byte-identical to a pre-slice-5 turn.
			const dispatchedResolution = this.lastModelResolution;
			const dispatchedRouteId = this.servedRouteId(dispatchedResolution);
			// When an inline credited retry served the turn on another model, resolve
			// that substitute so `turns.route_id` names the substitute's route (never
			// the original's) and later turns stay on the substitute (R-RT20).
			const inlineResolution = inlineSubstitute
				? resolveModel(
						inlineSubstitute.logical,
						this.modelRouter,
						this.ctx.db,
						this.ctx.siteId,
						this.requirements,
					)
				: null;
			const resolvedInlineRouteId =
				inlineResolution && inlineResolution.kind !== "error"
					? getResolvedRouteId(inlineResolution, (id) => this.modelRouter.getRouteId(id))
					: null;
			const routeId = inlineSubstitute ? resolvedInlineRouteId : dispatchedRouteId;
			const parsedAttempts = metrics.response.attempts;
			const walk = this.refusalWalk;
			this.refusalWalk = null;
			this.closedRefusalWalk = walk;
			const currentRecords = this.buildAttemptRecords(
				parsedAttempts,
				dispatchedResolution,
				resolvedInlineRouteId,
			);
			const allRecords = [...(walk?.attempts ?? []), ...currentRecords];
			let finalCostBreakdown: TurnCostBreakdownWithAttempts | typeof cost_breakdown =
				cost_breakdown;
			if (allRecords.length > 1) {
				finalCostBreakdown = buildTurnCostBreakdownWithAttempts({
					served: cost_breakdown,
					attempts: allRecords,
				});
			}
			// #736: Verify the route only from observed output, not a candidate or
			// an inline substitute whose route was resolved after the fact.
			if (
				!inlineSubstitute &&
				routeId !== null &&
				((dispatchedResolution?.kind === "local" && this.modelCallDeliveredOutput) ||
					(dispatchedResolution?.kind === "remote" &&
						this.relayMetadataRef.routeKey !== undefined &&
						this.relayMetadataRef.routeId === routeId))
			) {
				finalCostBreakdown = { ...(finalCostBreakdown ?? {}), route_source: "delivered" };
			}
			// R-RT20: a different logical model served what the thread asked for.
			const servedLogical = inlineSubstitute?.logical ?? dispatchedLogical;
			const lastRecord = allRecords[allRecords.length - 1];
			const served =
				metrics.status === "success" && lastRecord !== undefined && lastRecord.outcome === "ok";
			// The requested model is the walk's origin on the substituting turn, else
			// the run-level substitution (later turns, sticky runs).
			// An inline credited retry on a non-substituted run substitutes for the
			// model this turn dispatched.
			const requestedLogical =
				walk?.originalLogical ??
				this.activeSubstitutedFrom ??
				(inlineSubstitute ? dispatchedLogical : null);
			const substitutedFrom: string | null =
				requestedLogical !== null && served && servedLogical !== requestedLogical
					? requestedLogical
					: null;
			// Post-fallback stickiness (R-RT20): switch the run's active resolution
			// onto the substitute so later turns in this run stay on it (never paying
			// repeated refusals on the original), and keep stamping `substituted_from`.
			if (inlineSubstitute && substitutedFrom !== null) {
				this.activeSubstitutedFrom = substitutedFrom;
				if (inlineResolution && inlineResolution.kind !== "error") {
					this.lastModelResolution = inlineResolution;
				}
			}

			// Observability events for every refusal + each fallback walk (R-RT21),
			// independent of HTTP error metrics.
			this.emitRefusalAndFallbackEvents({
				parsedAttempts,
				currentRecords,
				walk,
				served,
				servedLogical,
			});
			const turnId = recordTurn(
				this.ctx.db,
				{
					thread_id: this.config.threadId,
					task_id: this.config.taskId || undefined,
					dag_root_id: undefined,
					model_id: resolvedModelId,
					tokens_in: metrics.response.usage.inputTokens,
					tokens_out: metrics.response.usage.outputTokens,
					tokens_cache_write: metrics.response.usage.cacheWriteTokens,
					tokens_cache_read: metrics.response.usage.cacheReadTokens,
					cost_usd,
					cost_breakdown: finalCostBreakdown,
					// Route provenance for thread-sticky routing (§5.3): the RouteId that
					// served this turn so the NEXT turn can reuse it while warm+eligible.
					// substituted_from records the originally requested logical model when a
					// refusal fallback substituted another model (R-RT20).
					substituted_from: substitutedFrom,
					route_id: routeId,
					status: metrics.status === "success" ? "ok" : metrics.status,
					created_at: new Date().toISOString(),
				},
				this.ctx.siteId,
			);
			this.currentTurnId = turnId;
			// Record a route SUCCESS against local health (#285, R-RT12): a completed
			// local turn is the real-traffic trial that brings a recovering route back
			// to `healthy`, and keeps a healthy route healthy. This is the ONLY live
			// success input into route health — before this wiring no live turn ever
			// recorded success, so no route could leave backoff/half_open. Remote turns
			// ran on the executing host and recorded success in ITS own loop; this host
			// only tracks health for its local routes.
			if (metrics.status === "success" && dispatchedResolution?.kind === "local") {
				this.routeRequest?.recordRouteSuccess(dispatchedResolution.modelId);
			}
			// A remote route this host backed off recovers when it serves a turn here.
			// Routes the same stream walked past before the serving one still failed:
			// record each with its own outcome (#684).
			if (
				metrics.status === "success" &&
				dispatchedResolution?.kind === "remote" &&
				this.routeRequest
			) {
				recordRemoteRouteOutcomes(this.routeRequest, this.relayMetadataRef.failedAttempts ?? []);
				const key = servedRelayRouteKey(dispatchedResolution.hosts, this.relayMetadataRef);
				if (key !== null) {
					this.routeRequest.recordRouteSuccess(key);
				}
			}
			if (metrics.status === "success") {
				this.resetRouteFailureChain();
			}
			return turnId;
		} catch (error) {
			this.ctx.logger.warn("Failed to record turn metrics", {
				threadId: this.config.threadId,
				error: error instanceof Error ? error.message : String(error),
			});
			return null;
		}
	}

	protected override afterRecord(
		parsed: ParsedResponse,
		frame: BoundPreparedFrame,
		turnId: string | null,
	): LoopTurnDecision {
		this.degenerateCandidateFrame = frame;
		if (this.pendingRefusalRetry) {
			this.pendingRefusalRetry = false;
			// Re-derive the frame against the substitute's resolution so its
			// context window, truncation target, and caps budget the retry.
			return { action: "retry", rebuildFrame: true };
		}
		if (
			turnId !== null &&
			this.relayMetadataRef.hostName !== undefined &&
			this.relayMetadataRef.firstChunkLatencyMs !== undefined
		) {
			try {
				recordTurnRelayMetrics(
					this.ctx.db,
					turnId,
					this.relayMetadataRef.hostName,
					this.relayMetadataRef.firstChunkLatencyMs,
					this.ctx.siteId,
				);
			} catch (error) {
				this.ctx.logger.warn("Failed to record turn relay metrics", {
					threadId: this.config.threadId,
					turnId,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}

		const actualTotalTokens =
			parsed.usage.inputTokens +
			(parsed.usage.cacheReadTokens ?? 0) +
			(parsed.usage.cacheWriteTokens ?? 0);
		if (this.lastContextDebug && actualTotalTokens > 0) {
			this.lastContextDebug = applyActualUsageToContextDebug(
				this.lastContextDebug,
				actualTotalTokens,
			);
		}
		if (this.lastContextDebug) {
			if (parsed.finishReason) {
				this.lastContextDebug.finishReason = parsed.finishReason;
			}
			const effectiveMaxOutputTokens = this.effectiveMaxOutputTokens();
			if (typeof effectiveMaxOutputTokens === "number") {
				this.lastContextDebug.maxOutputTokens = effectiveMaxOutputTokens;
			}
		}
		if (turnId !== null && this.lastContextDebug) {
			try {
				recordContextDebug(this.ctx.db, turnId, this.lastContextDebug, this.ctx.siteId);
				this.ctx.eventBus.emit("context:debug", {
					thread_id: this.config.threadId,
					turn_id: turnId,
					debug: this.lastContextDebug,
				});
			} catch (error) {
				this.ctx.logger.warn("Failed to record context debug", {
					threadId: this.config.threadId,
					turnId,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}

		const cacheRead = parsed.usage.cacheReadTokens ?? 0;
		const cacheWrite = parsed.usage.cacheWriteTokens ?? 0;
		this.prevCacheReadTokens =
			cacheRead > 0 ? cacheRead : cacheWrite > 0 ? cacheWrite : this.prevCacheReadTokens;

		// Degenerate-turn recovery (no tool call and no text, from either an
		// output-token truncation or a dropped stream) is handled by the base
		// loop's checkDegenerateRetry, evaluated after this hook returns. It calls
		// notifyDegenerateTurn (overridden below) to persist the notification.
		return { action: "continue" };
	}

	protected override checkDegenerateRetry(parsed: ParsedResponse): LoopTurnDecision {
		const frame = this.degenerateCandidateFrame;
		this.degenerateCandidateFrame = null;
		const degenerate = this.isDegenerateTurn(parsed);
		const kind = degenerate
			? classifyEmptyTurn(parsed, this.aborted, this.relayMetadataRef.skippedSeqs)
			: null;
		const decision = super.checkDegenerateRetry(parsed);
		if (kind !== null) {
			this.logEmptyTurnDiagnostic(kind, parsed, decision, frame);
		}
		if (decision.action === "error") {
			this.reportFriction(
				"degenerate_turn_exhausted",
				`Degenerate turn persisted after retries (finishReason=${parsed.finishReason ?? "none"}, kind=${kind ?? "unknown"})`,
				"The turn ended with an error instead of a response.",
			);
		}
		if (
			decision.action === "retry" &&
			frame !== null &&
			(kind === "provider_empty_completion" || kind === "stream_ended_without_completion")
		) {
			this.moveOffEmptyRemoteRoute(frame, kind);
		}
		return decision;
	}

	/** The frame of the turn checkDegenerateRetry is about to judge (set in afterRecord). */
	private degenerateCandidateFrame: BoundPreparedFrame | null = null;

	/**
	 * One structured record per empty turn (#575), so an audit can tell a
	 * provider that completed with nothing from a relay stream that ended without
	 * a completion and from a local cancellation, and correlate each with the
	 * route, the substitution in force, and the recovery decision.
	 */
	private logEmptyTurnDiagnostic(
		kind: EmptyTurnKind,
		parsed: ParsedResponse,
		decision: LoopTurnDecision,
		frame: BoundPreparedFrame | null,
	): void {
		const resolution = frame?.resolution ?? this.lastModelResolution;
		const servedKey = this.servedRemoteRouteKey(resolution);
		this.ctx.logger.warn("[agent-loop] Empty inference turn", {
			threadId: this.config.threadId,
			taskId: this.config.taskId ?? null,
			kind,
			finishReason: parsed.finishReason ?? null,
			outputTokens: parsed.usage.outputTokens,
			resolutionKind: resolution?.kind ?? null,
			model: resolution && resolution.kind !== "error" ? resolution.modelId : null,
			relayHost: this.relayMetadataRef.hostName ?? null,
			relayFirstChunkMs: this.relayMetadataRef.firstChunkLatencyMs ?? null,
			relaySkippedSeqs: this.relayMetadataRef.skippedSeqs ?? [],
			routeKey: servedKey,
			substitutedFrom: this.activeSubstitutedFrom ?? this.refusalWalk?.originalLogical ?? null,
			retry: this.degenerateRetries,
			decision: decision.action,
		});
	}

	/** The route key of the remote host that served the current relay, if known. */
	private servedRemoteRouteKey(resolution: ModelResolution | null | undefined): string | null {
		if (resolution?.kind !== "remote") return null;
		const served = servedRelayRouteKey(resolution.hosts, this.relayMetadataRef);
		if (served !== null) return served;
		return resolution.hosts[0] ? relayHostRouteKey(resolution.hosts[0]) : null;
	}

	/**
	 * The RouteId that served a resolution: for a relay, the route whose attempt
	 * delivered output (a stream that failed over serves on a later candidate),
	 * else the first advertised candidate.
	 */
	private servedRouteId(resolution: ModelResolution | null): string | null {
		if (resolution?.kind === "remote" && this.relayMetadataRef.routeKey !== undefined) {
			return this.relayMetadataRef.routeId ?? null;
		}
		return getResolvedRouteId(resolution, (id) => this.modelRouter.getRouteId(id));
	}

	/**
	 * Bounded empty-stream recovery (#575). A relayed turn that came back empty is
	 * retried — but not on the exact route that just produced nothing when another
	 * route serves the same logical model. The served route joins this turn's
	 * failover exclusions and the retry re-resolves the model in force (the
	 * refusal substitute when one is active, never the refused original), so a
	 * substitution never hammers one failing relayed route back to back. With no
	 * other route the retry stays put, bounded by degenerateRetryMax. Content-filter
	 * handling is untouched: a refusal is not degenerate and never reaches here.
	 */
	private moveOffEmptyRemoteRoute(frame: BoundPreparedFrame, kind: EmptyTurnKind): void {
		const resolution = frame.resolution;
		if (resolution.kind !== "remote") return;
		if (parseModelHint(this.config.modelId).pin !== null) return;
		const servedKey = this.servedRemoteRouteKey(resolution);
		if (servedKey === null) return;
		const exclude = new Set([...this.failedRouteIds, servedKey]);
		const hint =
			this.refusalWalk !== null || this.activeSubstitutedFrom !== null
				? (this.logicalModelOf(resolution) ?? this.config.modelId)
				: this.config.modelId;
		const next = resolveModel(
			hint,
			this.modelRouter,
			this.ctx.db,
			this.ctx.siteId,
			this.requirements,
			{
				claimTrial: true,
				effort: this.effortRequest(),
				excludeRouteIds: exclude,
				sameLogicalModelOnly: true,
			},
		);
		if (next.kind === "error") return;
		if (
			next.kind === "remote" &&
			next.hosts.some((host) => relayHostRouteKey(host) === servedKey)
		) {
			releaseUntrackedTrial(this.modelRouter, next);
			return;
		}
		this.failedRouteIds.add(servedKey);
		this.ctx.logger.warn("[agent-loop] Empty inference turn; retrying on another route", {
			threadId: this.config.threadId,
			kind,
			from: servedKey,
			to: next.kind === "local" ? next.modelId : next.hosts.map(relayHostRouteKey).join(","),
		});
		if (this.activeSubstitutedFrom !== null && next.substitutedFrom === undefined) {
			next.substitutedFrom = this.activeSubstitutedFrom;
		}
		this.lastModelResolution = next;
		this.trackClaimedTrial(next);
		frame.resolution = next;
		frame.resolvedModelForDebug = getResolvedModelId(next, this.config.modelId);
	}

	protected override notifyDegenerateTurn(parsed: ParsedResponse): void {
		const wasTruncated = parsed.finishReason === "length";
		const content = wasTruncated
			? "[System] Your previous response was cut off at the output-token limit before " +
				"producing any answer or tool call. Please respond again, more concisely, so the " +
				"full response fits."
			: "[System] Your previous response produced no answer or tool call (the inference " +
				"stream ended early). Please respond to the last message now.";
		try {
			this.emitDeveloperNotice(content);
		} catch (error) {
			this.ctx.logger.warn("Failed to persist degenerate-turn notification", {
				threadId: this.config.threadId,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	protected override async handleFinalResponse(
		parsed: ParsedResponse,
		frame: BoundPreparedFrame,
	): Promise<void> {
		if (parsed.finishReason === "length") {
			this.ctx.logger.warn(
				"[agent-loop] Final response truncated at output-token limit (finishReason=length)",
				{
					threadId: this.config.threadId,
					taskId: this.config.taskId ?? null,
					model: frame.resolution.modelId,
					outputTokens: parsed.usage.outputTokens,
					maxOutputTokens: this.effectiveMaxOutputTokens() ?? null,
					hadText: Boolean(parsed.textContent),
					hadThinking: Boolean(
						parsed.thinking || parsed.thinkingRedactedData || parsed.thinkingEncryptedContent,
					),
				},
			);
		}
		this.setPhase("RESPONSE_PERSIST");
		let assistantContent: string;
		if (parsed.thinking || parsed.thinkingRedactedData || parsed.thinkingEncryptedContent) {
			assistantContent = JSON.stringify(
				this.buildAssistantToolCallBlocks(
					parsed.textContent,
					{
						thinking: parsed.thinking,
						signature: parsed.thinkingSignature,
						redactedData: parsed.thinkingRedactedData,
						encryptedContent: parsed.thinkingEncryptedContent,
						reasoningOrigin: parsed.thinkingReasoningOrigin,
					},
					[],
				),
			);
		} else {
			assistantContent = serializeAssistantText(parsed.textContent || "");
		}
		// A `content-filter` finish is a model refusal: the request reached the
		// model and a safety classifier declined it. Per R-RT16 the refused
		// partial output must NEVER be persisted as an ordinary assistant
		// `messages` row — on the next turn the model would otherwise read that
		// partial as a complete reply it wrote. Surface an operator alert instead
		// and end the turn without retrying.
		if (parsed.finishReason === "content-filter" || parsed.declined !== null) {
			clearStagedInlineMedia(this.config.threadId);
			this.finalRefusal = `${this.describeRefusal(parsed.declined, "content-filter", {
				lead: "Model safety filter stopped generation",
				finishReason: parsed.finishReason ?? "refusal",
			})} The refused partial output was not persisted.`;
			this.emitAlert(this.finalRefusal);
			return;
		}
		// Media the `show` tool staged this run rides on the reply row's metadata
		// (#458); a reply that is only media still persists so the user sees it.
		// Its content is a non-empty marker naming the shown items: an empty
		// string replays as an empty text part, which Anthropic and Bedrock reject.
		const inlineMedia = takeStagedInlineMedia(this.config.threadId);
		if (inlineMedia.length > 0 && !parsed.textContent?.trim()) {
			const marker = inlineMediaReplyMarker(inlineMedia);
			assistantContent =
				parsed.thinking || parsed.thinkingRedactedData || parsed.thinkingEncryptedContent
					? JSON.stringify(
							this.buildAssistantToolCallBlocks(
								marker,
								{
									thinking: parsed.thinking,
									signature: parsed.thinkingSignature,
									redactedData: parsed.thinkingRedactedData,
									encryptedContent: parsed.thinkingEncryptedContent,
									reasoningOrigin: parsed.thinkingReasoningOrigin,
								},
								[],
							),
						)
					: serializeAssistantText(marker);
		}
		if (assistantContent || inlineMedia.length > 0) {
			const assistantMsgId = insertThreadMessage(
				this.ctx.db,
				{
					threadId: this.config.threadId,
					role: "assistant",
					content: assistantContent,
					hostOrigin: this.ctx.siteId,
					modelId: frame.resolution.modelId,
					metadata: {
						...this.takeRunMarker(),
						...(inlineMedia.length > 0 ? { [INLINE_MEDIA_METADATA_KEY]: inlineMedia } : {}),
					},
				},
				this.ctx.siteId,
			);
			this.broadcastMessage(assistantMsgId);
			this.messagesCreated++;
		}
	}

	protected override beforeToolRoundTrip(
		_parsed: ParsedResponse,
		_frame: BoundPreparedFrame,
		_turn: number,
	): LoopTurnDecision {
		this.workspaceUsageBeforeTools = this.sandbox.checkMemoryThreshold?.().usageBytes ?? null;
		// A normal queued message must not preempt a tool round after the model has
		// requested it. Finish execution and persist every tool result first; then
		// afterToolPersistence yields so the next dispatch rebuilds context with the
		// queued message. Explicit aborts still travel through abortSignal.
		return { action: "continue" };
	}

	/**
	 * Route loop-guard trips and nudges through Bound's developer-message channel
	 * (persisted + broadcast) so the model sees them, rather than the base alert.
	 */
	protected override onLoopGuardTripped(_reason: LoopGuardReason, detail: string): void {
		this.emitDeveloperNotice(detail);
	}

	protected override emitLoopGuardNudge(detail: string): void {
		this.emitDeveloperNotice(detail);
	}

	/**
	 * Classify a tool error for the base error-chain breakers. A cross-tool
	 * routing suggestion (from suggestCorrectTool) arms the short-fuse routing
	 * breaker; any other non-zero exit is a generic error.
	 */
	protected override classifyToolResultError(result: ToolExecutionResult): ToolResultErrorKind {
		if (result.exitCode === 0) return null;
		return containsRoutingSuggestion(result.content) ? "routing" : "generic";
	}

	/**
	 * Tool precommit (#604, #622): a read-only call starts dispatching as soon
	 * as its request finishes streaming, concurrently with every other eligible
	 * call of the turn. Only calls whose resolved annotations say
	 * `readOnly: true` (or the read-only boundless client tools) qualify: an
	 * abort, stream error, or refusal retry ends the attempt without a tool
	 * round, so a precommitted call may never get tool_call / tool_result rows
	 * and a refusal substitute may issue it again. Both are harmless only for a
	 * call with no side effects. Backgrounded calls (the runner outlives the
	 * turn) and unknown tools wait for the post-stream round.
	 *
	 * Boundary (docs/design/agent-system.md): `idempotent` alone is NOT enough.
	 * An idempotent write may run twice safely but still must not run before an
	 * earlier write of the same turn, nor without a persisted round. A relayed
	 * read-only call precommits its relay REQUEST only; the relay wait stays in
	 * the round, as do client dispatches.
	 */
	protected override isToolCallPrecommittable(
		call: ParsedToolCall,
		frame: BoundPreparedFrame,
	): boolean {
		if (call.name === "think" && frame.resolution.thinkingTool) return true;
		if (call.input.background === true) return false;
		return this.isReadOnlyToolCall(call);
	}

	/**
	 * A read-only call that is ineligible only for a reason unrelated to side
	 * effects (backgrounded) commutes: later read-only calls may precommit past
	 * it. Anything else (writes, unannotated or unknown tools) keeps the prefix rule.
	 */
	protected override isToolCallPrecommitReorderable(call: ParsedToolCall): boolean {
		return this.isReadOnlyToolCall(call);
	}

	private isReadOnlyToolCall(call: ParsedToolCall): boolean {
		const registry = this.config.toolRegistry;
		const tool = registry?.get(call.name);
		if (!registry || !tool) return false;
		if (tool.kind === "client") return READ_ONLY_CLIENT_TOOLS.has(call.name);
		return resolveToolAnnotations(registry, call.name, call.input).readOnly === true;
	}

	protected override async startPrecommittedToolCall(
		call: ParsedToolCall,
		frame: BoundPreparedFrame,
	): Promise<typeof THINK_PRECOMMIT | TimedPrecommit> {
		if (call.name === "think" && frame.resolution.thinkingTool) return THINK_PRECOMMIT;
		const started = performance.now();
		const dispatch = await this.raceToolAgainstAbort(
			this.executeToolCall(call, context.active()),
			call.name,
		);
		return { dispatch, durationMs: performance.now() - started };
	}

	/**
	 * A deferred placeholder means a backgrounded runner started, which an
	 * eligible call never should: stop precommitting the rest of the attempt.
	 * Relay and client requests from read-only calls do not halt: eligible calls
	 * commute, and the round performs the relay wait / client enqueue in order.
	 */
	protected override haltToolPrecommitAfter(value: unknown): boolean {
		if (value === THINK_PRECOMMIT) return false;
		return isDeferredToolResult((value as TimedPrecommit).dispatch);
	}

	protected override describePrecommittedToolResult(value: unknown): {
		complete: boolean;
		isError: boolean;
	} {
		if (value === THINK_PRECOMMIT) return { complete: true, isError: false };
		const { dispatch } = value as TimedPrecommit;
		if (
			"outboxEntryId" in dispatch ||
			isClientToolCallRequest(dispatch) ||
			isDeferredToolResult(dispatch)
		) {
			return { complete: false, isError: false };
		}
		return { complete: true, isError: dispatch.exitCode !== 0 };
	}

	protected override async executeToolRoundTrip(
		parsed: ParsedResponse,
		_frame: BoundPreparedFrame,
		turn: number,
	): Promise<LoopToolExecutionBatch> {
		this.setPhase("TOOL_EXECUTE");
		const results: LoopToolExecutionBatch["results"] = [];
		const deferred: LoopToolExecutionBatch["deferred"] = [];

		for (const toolCall of parsed.toolCalls) {
			// Claim a precommitted dispatch (#604) before anything else so an
			// executed call is never left unclaimed, then execute in order.
			const precommitted = this.takePrecommittedToolCall(toolCall);
			if (toolCall.name === "think" && _frame.resolution.thinkingTool) {
				if (precommitted) await precommitted;
				this.toolCallsMade++;
				results.push({
					toolCall,
					result: { content: THINK_TOOL_RESULT, exitCode: 0, durationMs: 0 },
				});
				continue;
			}
			this.toolCallsMade++;
			let resultContent = "";
			let exitCode = 0;
			let mcpAppBinding: McpAppBinding | undefined;
			let mcpCallRecords: McpCallRecord[] | undefined;
			let deferredPlaceholder = false;
			let toolMetadata: Record<string, unknown> | undefined;
			let toolStartTime = performance.now();
			let precommitMs = 0;

			if (hasUnparseableArgs(toolCall)) {
				results.push({
					toolCall,
					result: {
						content: unparseableArgsToolResult(toolCall),
						exitCode: 1,
						durationMs: 0,
					},
				});
				continue;
			}

			try {
				// #559: no blind heartbeat timer here. The inactivity watchdog is
				// fed by real progress — Yard lifecycle events and nested aux turns
				// report through ToolContext.onActivity, relay retries and client
				// results report below. A tool that reports nothing is bounded by
				// that watchdog: when it aborts the loop, the dispatch is released
				// here even if the tool ignores the signal, so the thread lock
				// never stays held forever.
				const MAX_RELAY_RETRIES = 1;
				let retryAttempt = 0;
				const precommitOutcome = precommitted ? await precommitted : undefined;
				if (precommitOutcome?.status === "failed") throw precommitOutcome.error;
				const early =
					precommitOutcome?.status === "executed"
						? (precommitOutcome.value as TimedPrecommit)
						: undefined;
				if (early) {
					precommitMs = early.durationMs;
					// The start-to-result time already includes any wait for this dispatch.
					toolStartTime = performance.now();
				}
				let dispatchResult =
					early?.dispatch ??
					(await this.raceToolAgainstAbort(
						this.executeToolCall(toolCall, context.active()),
						toolCall.name,
					));
				for (;;) {
					if ("outboxEntryId" in dispatchResult) {
						const relayRequest = dispatchResult;
						// A retry re-dispatches; keep the latest attempt's record so one
						// shell command counts its MCP calls once (#682).
						mcpCallRecords = (relayRequest as { mcpCalls?: McpCallRecord[] }).mcpCalls;
						const previousRelayState = this.enterPhaseOverlay("RELAY_WAIT");
						let waitResult: RelayWaitResult;
						try {
							waitResult = await traceLoopWait(
								"loop.relay_wait",
								RELAY_TOOL_WAIT_TIMEOUT_MS,
								() =>
									firstValueFrom(
										createRelayWait$(
											{
												db: this.ctx.db,
												eventBus: this.ctx.eventBus,
												siteId: this.ctx.siteId,
												logger: this.ctx.logger,
												topologyRole: resolveTopologyRole(this.ctx.optionalConfig),
											},
											{
												outboxEntryId: relayRequest.outboxEntryId,
												toolName: relayRequest.toolName,
												toolInput: toolCall.input,
												eligibleHosts: relayRequest.eligibleHosts,
												currentHostIndex: relayRequest.currentHostIndex,
												currentTurnId: this.currentTurnId,
												threadId: this.config.threadId,
											},
											this.aborted$,
										),
										{ defaultValue: RELAY_WAIT_CANCELLED },
									),
								relayWaitOutcome,
								{
									attributes: {
										"tool.name": toolCall.name,
										"tool.call_id": toolCall.id,
										"relay.retry": retryAttempt,
										"relay.eligible_hosts":
											relayRequest.eligibleHosts.length - relayRequest.currentHostIndex,
									},
									isAborted: () => this.aborted,
								},
							);
						} finally {
							this.restorePhase(previousRelayState);
						}
						if (
							shouldRetryRelayCall({
								waitResult,
								attempt: retryAttempt,
								maxAttempts: MAX_RELAY_RETRIES,
								aborted: this.aborted,
								annotations: dispatchResult.annotations,
							})
						) {
							retryAttempt++;
							await new Promise((resolve) => setTimeout(resolve, 2000 * retryAttempt));
							this.config.onActivity?.();
							dispatchResult = await this.raceToolAgainstAbort(
								this.executeToolCall(toolCall, context.active()),
								toolCall.name,
							);
							continue;
						}
						resultContent = waitResult.content;
						break;
					}
					if (isClientToolCallRequest(dispatchResult)) {
						deferred.push({ toolCall, value: dispatchResult });
						resultContent = "";
						exitCode = 0;
						break;
					}
					if (isDeferredToolResult(dispatchResult)) {
						resultContent =
							dispatchResult.description ??
							`[Background: tool "${toolCall.name}" deferred \u2014 result will arrive when complete.]`;
						exitCode = 0;
						deferredPlaceholder = true;
						// Metadata stamped on the PLACEHOLDER row survives resolution:
						// resolveDeferredToolResult drops only the `background` marker
						// and preserves sibling keys (e.g. aux_thread).
						toolMetadata = dispatchResult.metadata;
						break;
					}
					resultContent = dispatchResult.content;
					exitCode = dispatchResult.exitCode;
					mcpAppBinding = dispatchResult.mcpApp;
					mcpCallRecords = dispatchResult.mcpCalls;
					toolMetadata = dispatchResult.metadata;
					break;
				}
			} catch (error) {
				resultContent = `Error: ${formatError(error)}`;
				exitCode = 1;
			}

			if (deferred.some((pending) => pending.toolCall.id === toolCall.id)) {
				continue;
			}
			const toolDurationMs = precommitMs + performance.now() - toolStartTime;
			results.push({
				toolCall,
				result: {
					content: resultContent,
					exitCode,
					durationMs: toolDurationMs,
					mcpApp: mcpAppBinding,
					mcpCalls: mcpCallRecords,
					deferred: deferredPlaceholder || undefined,
					metadata: toolMetadata,
				},
			});
			this.config.onActivity?.();
			this.ctx.logger.info("[agent-loop] Tool completed", {
				turn,
				tool: toolCall.name,
				durationMs: toolDurationMs,
				exitCode,
				resultLength: resultContent.length,
				isError: exitCode !== 0,
			});
		}

		return { results, deferred };
	}

	protected override async afterToolExecution(
		_parsed: ParsedResponse,
		_frame: BoundPreparedFrame,
		batch: LoopToolExecutionBatch,
	): Promise<LoopTurnDecision> {
		const toolResults = batch.results;
		// Error/routing-error signature chains are recorded by the base loop's
		// recordToolErrorSignatures before this hook runs (on pre-offload content,
		// matching prior behavior). Here we only offload large results and append
		// durations.
		if (this.sandbox.writeFile) {
			for (const result of toolResults) {
				if (result.result.content.length > TOOL_RESULT_OFFLOAD_THRESHOLD) {
					const filePath = offloadToolResultPath(this.config.threadId, result.toolCall.id);
					try {
						const originalLength = result.result.content.length;
						await this.sandbox.writeFile(filePath, result.result.content);
						result.result.content = buildOffloadMessage(
							filePath,
							originalLength,
							result.toolCall.name,
						);
					} catch (offloadError) {
						this.ctx.logger.warn(
							"[agent-loop] Failed to offload large tool result; retaining inline content",
							{
								error: offloadError instanceof Error ? offloadError.message : String(offloadError),
								toolName: result.toolCall.name,
								toolCallId: result.toolCall.id,
								contentLength: result.result.content.length,
							},
						);
					}
				}
			}
		}
		for (const result of toolResults) {
			result.result.content = appendToolDuration(
				result.result.content,
				result.result.durationMs ?? 0,
			);
		}

		return { action: "continue" };
	}

	protected override async persistToolMessages(
		parsed: ParsedResponse,
		frame: BoundPreparedFrame,
		batch: LoopToolExecutionBatch,
	): Promise<void> {
		this.setPhase("TOOL_PERSIST");
		const toolCallBlocks = this.buildAssistantToolCallBlocks(
			parsed.textContent,
			{
				thinking: parsed.thinking,
				signature: parsed.thinkingSignature,
				redactedData: parsed.thinkingRedactedData,
				encryptedContent: parsed.thinkingEncryptedContent,
				reasoningOrigin: parsed.thinkingReasoningOrigin,
			},
			parsed.toolCalls,
		);
		const toolCallMsgId = insertThreadMessage(
			this.ctx.db,
			{
				threadId: this.config.threadId,
				role: "tool_call",
				content: JSON.stringify(toolCallBlocks),
				metadata: this.takeRunMarker(),
				hostOrigin: this.ctx.siteId,
				modelId: frame.resolution.modelId,
			},
			this.ctx.siteId,
		);
		this.toolCallMessageId = toolCallMsgId;
		this.broadcastMessage(toolCallMsgId);
		this.messagesCreated++;
		frame.messages.push({ role: "tool_call", content: toolCallBlocks });

		this.persistToolResultRows(frame, batch.results);

		// A placeholder just became in-flight — push the recomputed count so the
		// client's indicator lights up on dispatch, not only on completion.
		if (batch.results.some((r) => r.result.deferred)) {
			this.ctx.eventBus.emit("background:count", {
				thread_id: this.config.threadId,
				count: countBackgroundToolCallsByThread(this.ctx.db, this.config.threadId),
			});
		}
	}

	/**
	 * Persist tool results as paired `tool_result` rows and push them into the
	 * live frame. Shared by the round's own results and by client-tool results
	 * resolved in afterToolPersistence (#673), which run after persistToolMessages
	 * and would otherwise reach neither the thread nor the next inference request.
	 */
	private persistToolResultRows(
		frame: BoundPreparedFrame,
		results: LoopToolExecutionBatch["results"],
	): void {
		for (const { toolCall, result } of results) {
			// Include tool-provided metadata in the insert event. A follow-up metadata
			// update can share the insert's millisecond modified_at and be dropped by a
			// peer's LWW replay before its aux/background stamp has replicated.
			const metadata: Record<string, unknown> = { ...result.metadata };
			if (this.toolCallMessageId) metadata.call_message = this.toolCallMessageId;
			if (result.mcpApp) metadata.mcp_app = result.mcpApp;
			if (result.mcpCalls && result.mcpCalls.length > 0) metadata.mcp_calls = result.mcpCalls;
			let { content, exitCode } = result;
			const toolResultMsgId = withTx(this.ctx.db, () => {
				if (result.deferred) {
					// The work may have finished while a slower call of this turn ran (#955).
					const early = takeEarlyBackgroundResult(
						this.ctx.db,
						this.config.threadId,
						toolCall.id,
						result.metadata,
					);
					if (early) {
						({ content, exitCode } = early);
						Object.assign(metadata, early.metadata);
					} else {
						metadata.background = true;
					}
				}
				return insertThreadMessage(
					this.ctx.db,
					{
						threadId: this.config.threadId,
						role: "tool_result",
						content,
						hostOrigin: this.ctx.siteId,
						modelId: frame.resolution.modelId,
						toolName: toolCall.id,
						exitCode,
						metadata: Object.keys(metadata).length > 0 ? metadata : undefined,
					},
					this.ctx.siteId,
				);
			});
			this.broadcastMessage(toolResultMsgId);
			this.messagesCreated++;
			// Render the pointer as later turns will, so the next rebuild keeps these bytes (#895).
			frame.messages.push({
				role: "tool_result",
				content: parseContentBlocks(
					projectLiveToolResult(this.ctx.db, content, {
						threadId: this.config.threadId,
						taskId: this.config.taskId,
						operatorUserId: hostOperatorUserId(this.ctx.config),
					}),
				),
				tool_use_id: toolCall.id,
			});
		}
	}

	protected override async afterToolPersistence(
		_parsed: ParsedResponse,
		frame: BoundPreparedFrame,
		batch: LoopToolExecutionBatch,
	): Promise<LoopTurnDecision> {
		// Identical-error / routing-error hard aborts and the corrective nudge run
		// in the base loop's runPostExecutionGuards after this hook. Bound routes
		// their messages through emitDeveloperNotice via the overridden
		// onLoopGuardTripped / emitLoopGuardNudge hooks.
		if (batch.deferred.length > 0) {
			const stillDeferred: LoopToolExecutionBatch["deferred"] = [];
			// Results resolved below land after persistToolMessages ran; pair each
			// into the live frame here so the next request carries it (#673).
			const alreadyPersisted = batch.results.length;
			const rowsBeforeRelay = new Map<ParsedToolCall, number>();
			for (const pending of batch.deferred) {
				const { toolCall } = pending;
				let connectionId = this.config.connectionId;
				// #547: a `boundless_*` call runs only on the satellite its `target`
				// names; an unknown/offline target is the tool result, never a
				// fallback to another session.
				const route = routeClientToolCall(this.ctx.db, {
					threadIds: [this.config.threadId],
					localSiteId: this.ctx.siteId,
					toolName: toolCall.name,
					args: toolCall.input,
				});
				if (route.kind === "error") {
					batch.results.push({
						toolCall,
						result: { content: route.error, exitCode: 1, durationMs: 0 },
					});
					continue;
				}
				if (route.kind === "satellite-copy") {
					const copied = await dispatchAwaitableClientTool({
						db: this.ctx.db,
						eventBus: this.ctx.eventBus,
						siteId: this.ctx.siteId,
						threadId: this.config.threadId,
						toolName: toolCall.name,
						args: toolCall.input,
						originCallId: toolCall.id,
						connectionId,
						timeoutMs: this.inferenceTimeoutMs,
						signal: this.config.abortSignal,
						topologyRole: resolveTopologyRole(this.ctx.optionalConfig),
					});
					batch.results.push({
						toolCall,
						result: {
							content: capToolResultContent(copied?.content ?? "Error: copy did not complete"),
							exitCode: !copied || copied.isError ? 1 : 0,
							durationMs: 0,
							metadata: { target_host: route.source },
						},
					});
					continue;
				}
				// #673: a satellite held here but bound to another thread is
				// reached through its own connection.
				if (route.kind === "local" && route.connectionId) connectionId = route.connectionId;
				if (connectionId && route.kind !== "remote") {
					// Interactive loops stop and let the result wake the thread. A
					// scheduler firing must keep its loop and lease until the answer.
					const inlineOwned = this.config.taskId !== undefined;
					if (!inlineOwned) stillDeferred.push(pending);
					const entryId = enqueueClientToolCall(
						this.ctx.db,
						this.config.threadId,
						{
							call_id: toolCall.id,
							tool_name: toolCall.name,
							arguments: toolCall.input,
						},
						connectionId,
						{ inlineOwned, callMessage: this.toolCallMessageId },
					);
					const tracker = this.config.handleMessageTracker;
					const dispatchCtx = tracker
						? (tracker.openDispatch(
								this.config.threadId,
								toolCall.id,
								toolCall.name,
								entryId,
							) as Context)
						: context.active();
					const traceContext = context.with(dispatchCtx, () => injectTraceContext());
					this.ctx.eventBus.emit("client_tool_call:created", {
						threadId: this.config.threadId,
						callId: toolCall.id,
						entryId,
						toolName: toolCall.name,
						arguments: toolCall.input,
						traceContext,
					});
					if (inlineOwned) {
						batch.results.push({
							toolCall,
							result: await this.awaitScheduledClientTool(toolCall, entryId),
						});
					}
					continue;
				}

				const sessionHost =
					route.kind === "remote"
						? route.host
						: resolveClientSessionHost(this.ctx.db, this.config.threadId, this.ctx.siteId);
				if (!sessionHost) {
					this.ctx.logger.error("Client tool call without a live session anywhere", {
						tool: toolCall.name,
						callId: toolCall.id,
						threadId: this.config.threadId,
					});
					batch.results.push({
						toolCall,
						result: {
							content: `Error: no live boundless/client session for this thread on any host; cannot run client tool "${toolCall.name}"`,
							exitCode: 1,
							durationMs: 0,
						},
					});
					continue;
				}

				// A remote client result is awaited synchronously, so it belongs to this
				// active loop and can take the normal persistence/continuation track.
				// #673: the session host waits the call's own timeout plus grace and owns
				// its expiry; without it both sides used the 300s inference budget, so a
				// 15s probe on a stalled satellite hung for minutes and the producer's
				// timeout raced the session host's verdict.
				rowsBeforeRelay.set(
					toolCall,
					countToolResultRows(this.ctx.db, this.config.threadId, toolCall.id, null),
				);
				const remoteResult = await this.relayDeferredClientTool(
					toolCall,
					sessionHost,
					clientToolWaitMs(toolCall.input),
				);
				if (route.kind === "remote") {
					remoteResult.metadata = { ...remoteResult.metadata, target_host: route.ref };
				}
				batch.results.push({ toolCall, result: remoteResult });
			}
			for (const resolved of batch.results.slice(alreadyPersisted)) {
				if ((resolved.result as RelayedClientToolResult).sessionPersisted) {
					// The WS handler already wrote this call's synced result row;
					// another row here would duplicate it. Render it as a warm or cold
					// rebuild will, so the next turn keeps these bytes (#1034).
					const message: import("@bound/llm").LLMMessage = {
						role: "tool_result",
						content: parseContentBlocks(
							projectLiveToolResult(this.ctx.db, resolved.result.content, {
								threadId: this.config.threadId,
								taskId: this.config.taskId,
								operatorUserId: hostOperatorUserId(this.ctx.config),
							}),
						),
						tool_use_id: resolved.toolCall.id,
					};
					frame.messages.push(message);
					this.remotelyPersistedResults.push({
						message,
						callMessage: this.toolCallMessageId ?? "",
						content: resolved.result.content,
						rowsBefore: rowsBeforeRelay.get(resolved.toolCall) ?? 0,
					});
				} else {
					// Producer-local outcomes (routing error, relay-write failure, no
					// session, producer-side timeout) have no row anywhere else.
					this.persistToolResultRows(frame, [resolved]);
				}
			}
			batch.deferred.splice(0, batch.deferred.length, ...stillDeferred);
			if (stillDeferred.length > 0) return { action: "stop" };
		}

		// After deferred client calls resolve: a satellite copy into the VFS counts,
		// and every tool_use in the round is paired before any notice lands.
		const memoryDecision = await this.checkWorkspaceMemory(frame);
		if (memoryDecision) return memoryDecision;

		if (this.config.shouldYield?.()) {
			this.yielded = true;
			return { action: "yield" };
		}
		return { action: "continue" };
	}

	private async awaitScheduledClientTool(
		toolCall: ParsedToolCall,
		entryId: string,
	): Promise<RelayedClientToolResult> {
		const threadId = this.config.threadId;
		const read = () => findClientCallResult(this.ctx.db, threadId, toolCall.id, entryId);
		const waitMs = clientToolWaitMs(toolCall.input);
		// Admission can queue the call. Start its execution budget only when
		// the WS layer sends it. Polling also covers missed events and expiry.
		let deadline: number | undefined;
		const outcome = await traceLoopWait(
			"loop.client_tool_wait",
			waitMs,
			() =>
				firstValueFrom(
					pollUntil$(
						() => {
							if (read()) return "resolved" as const;
							const status = getClientToolCallStatus(this.ctx.db, entryId);
							if (status === "processing") {
								deadline ??= performance.now() + waitMs;
								if (performance.now() >= deadline) return "timeout" as const;
							} else if (status !== "pending") {
								return "dropped" as const;
							}
							return null;
						},
						{
							pollIntervalMs: 150,
							wake$: fromEventBus(this.ctx.eventBus, "message:created").pipe(
								filter((event) => event.thread_id === threadId),
							),
							aborted$: this.aborted$,
						},
					),
					{ defaultValue: "aborted" as const },
				),
			(value) => (value === "dropped" ? "aborted" : value),
			{
				attributes: { "tool.name": toolCall.name, "tool.call_id": toolCall.id },
				detachFromPhase: true,
			},
		);
		const row = read();
		if (row) {
			return {
				content: row.content,
				exitCode: row.isError ? 1 : 0,
				durationMs: 0,
				sessionPersisted: true,
			};
		}
		if (expireClientToolCallIfInFlight(this.ctx.db, entryId)) {
			this.ctx.eventBus.emit("client_tool_call:cancel", {
				threadId,
				entryId,
				callId: toolCall.id,
				reason: outcome === "aborted" ? "aborted" : "timeout",
			});
		}
		const explanation =
			outcome === "timeout"
				? "timed out; check whether it ran before repeating it"
				: outcome === "aborted"
					? "was cancelled before returning a result"
					: "lost its session before returning a result";
		return {
			content: `Error: client tool "${toolCall.name}" ${explanation}`,
			exitCode: 1,
			durationMs: 0,
		};
	}

	/**
	 * R-W2 workspace memory limit. The usage is host-wide and stays over the
	 * limit until files are deleted, so stopping on the bare condition would end
	 * every loop on the host after its first tool round. Instead the first round
	 * over the limit tells the model (persisted and in the live frame) and
	 * continues so it can free space; after that, only a round that grows the
	 * workspace again stops the loop. Rounds that delete or only read continue.
	 */
	private async checkWorkspaceMemory(frame: BoundPreparedFrame): Promise<LoopTurnDecision | null> {
		const memCheck = this.sandbox.checkMemoryThreshold?.();
		if (!memCheck?.overThreshold) return null;
		const usage = formatMiB(memCheck.usageBytes);
		const limit = formatMiB(memCheck.thresholdBytes);
		if (!this.workspaceMemoryNoticeSent) {
			this.workspaceMemoryNoticeSent = true;
			this.ctx.logger.warn("Workspace memory over threshold; notifying the model", {
				threadId: this.config.threadId,
				usage: memCheck.usageBytes,
				threshold: memCheck.thresholdBytes,
			});
			const notice =
				`[Workspace memory] Files added to the bms workspace since this host started total ${usage}, ` +
				`over its ${limit} in-memory limit. Delete files you no longer need (for example ` +
				"`rm -rf` on build trees under /tmp) before writing more: the next tool round that adds " +
				"to the workspace will stop this turn.";
			this.emitDeveloperNotice(notice);
			frame.messages.push({ role: "developer", content: notice });
			return null;
		}
		const before = this.workspaceUsageBeforeTools;
		if (before !== null && memCheck.usageBytes <= before) return null;
		this.ctx.logger.warn("Memory threshold exceeded, terminating loop", {
			threadId: this.config.threadId,
			usage: memCheck.usageBytes,
			threshold: memCheck.thresholdBytes,
		});
		return this.tripGuard(
			"workspace-memory",
			`[Agent loop aborted] The bms workspace grew to ${usage} of files added since this host started, ` +
				`over its ${limit} in-memory limit, after a warning. Delete files you no longer need before writing more.`,
			`[Agent loop guard] workspace-memory — this turn was stopped because the bms workspace is over its ${limit} ` +
				"in-memory limit and kept growing. Send a message to continue; the agent can free space by deleting files.",
		);
	}

	/**
	 * Relay a client tool to the remote host holding the thread's live WS
	 * session and wait for its result (R-UD5/R-UD8/R-UD12).
	 *
	 * Unlike the local client path, this call is synchronous from the producer's
	 * perspective: the result returns to the active loop, joins `batch.results`,
	 * and is persisted into the live frame before the next inference turn. It
	 * must not enqueue a second tool-result wakeup for work already completed.
	 */
	protected async relayDeferredClientTool(
		toolCall: ParsedToolCall,
		sessionHost: EligibleHost,
		sessionWaitMs?: number,
	): Promise<RelayedClientToolResult> {
		// `sessionWaitMs` is how long the session host waits on the client once it
		// dispatches the call; it owns that call's expiry and its single result.
		// The call may first wait in the session host's admission queue (#315),
		// so the producer allows queue headroom plus slack, letting the session
		// host's verdict (result or expiry) arrive first.
		const clientWaitMs = sessionWaitMs ?? this.inferenceTimeoutMs;
		const timeoutMs =
			sessionWaitMs === undefined
				? this.inferenceTimeoutMs
				: sessionWaitMs * RELAYED_CLIENT_TOOL_QUEUE_HEADROOM_FACTOR +
					RELAYED_CLIENT_TOOL_VERDICT_SLACK_MS;
		// The key names the call's message: under the ID alone, a later call that reuses it would
		// be dropped as a repeat of the first request and wait out its whole budget (#1016).
		// The span goes by it too, and ends here: the session host cannot close it (#1021).
		const clientToolKey = ["client-tool", this.config.threadId, this.toolCallMessageId, toolCall.id]
			.filter((part) => part !== undefined)
			.join(":");
		const tracker = this.config.handleMessageTracker;
		const dispatchCtx = tracker
			? (tracker.openDispatch(
					this.config.threadId,
					toolCall.id,
					toolCall.name,
					clientToolKey,
				) as Context)
			: context.active();
		// The one place that ends the span, so a throw anywhere after it opened ends it too (#1028).
		const end: { error?: string } = { error: "relay_failed" };
		try {
			return await this.relayClientToolInSpan(toolCall, sessionHost, {
				clientToolKey,
				clientWaitMs,
				timeoutMs,
				dispatchCtx,
				end,
			});
		} finally {
			if (end.error === undefined) tracker?.closeDispatch(clientToolKey);
			else tracker?.closeDispatch(clientToolKey, "error", end.error);
		}
	}

	/** The relay itself. Sets `end.error` to how the wait ended, or removes it after a good result. */
	private async relayClientToolInSpan(
		toolCall: ParsedToolCall,
		sessionHost: EligibleHost,
		relay: {
			clientToolKey: string;
			clientWaitMs: number;
			timeoutMs: number;
			dispatchCtx: Context;
			end: { error?: string };
		},
	): Promise<RelayedClientToolResult> {
		const { clientToolKey, clientWaitMs, timeoutMs, dispatchCtx, end } = relay;
		const traceCarrier = context.with(dispatchCtx, () => injectTraceContext());
		const workspace = findThreadWorkspaceRefString(this.ctx.db, this.config.threadId);
		const target = clientToolTargetRef(toolCall.name, toolCall.input);

		const payload: ClientToolPayload = {
			thread_id: this.config.threadId,
			call_id: toolCall.id,
			tool_name: toolCall.name,
			args: toolCall.input,
			timeout_ms: clientWaitMs,
			...(workspace ? { workspace } : {}),
			...(target ? { target } : {}),
			...(this.toolCallMessageId ? { call_message: this.toolCallMessageId } : {}),
		};
		let awaitId: string;
		try {
			const routed = context.with(dispatchCtx, () =>
				routeRelayRequest(this.ctx.db, {
					targetSiteId: sessionHost.site_id,
					sourceSiteId: this.ctx.siteId,
					kind: "client_tool",
					payload: JSON.stringify(payload),
					timeoutMs,
					idempotencyKey: clientToolKey,
					traceContext: traceCarrier ? JSON.stringify(traceCarrier) : undefined,
					topologyRole: resolveTopologyRole(this.ctx.optionalConfig),
				}),
			);
			if (routed.path === "error") throw new Error(routed.reason);
			awaitId = routed.id;
		} catch (error) {
			this.ctx.logger.error("[agent-loop] Failed to write client_tool relay request", {
				tool: toolCall.name,
				callId: toolCall.id,
				host: sessionHost.host_name,
				error: error instanceof Error ? error.message : String(error),
			});
			return {
				content: `Error: failed to relay client tool "${toolCall.name}" to session host: ${formatError(error)}`,
				exitCode: 1,
				durationMs: 0,
			};
		}

		this.ctx.logger.info("[agent-loop] Relaying client tool to session host", {
			tool: toolCall.name,
			callId: toolCall.id,
			host: sessionHost.host_name,
			outboxEntryId: awaitId,
		});
		// #559: the relay request landing on the session host is progress; the
		// wait below is bounded by `timeoutMs` and by the loop's abort.
		this.reportActivity();

		const previousRelayState = this.enterPhaseOverlay("RELAY_WAIT");
		// Undefined while the wait has not ended by itself, so also after it threw.
		let resolved: ClientResultOutcome | null | undefined;
		try {
			resolved = await traceLoopWait(
				"loop.client_tool_wait",
				timeoutMs,
				() =>
					firstValueFrom(this.createClientResultWait$(awaitId, timeoutMs, this.aborted$), {
						defaultValue: null,
					}),
				(value) => (value !== null ? "resolved" : this.aborted ? "aborted" : "timeout"),
				{
					attributes: {
						"tool.name": toolCall.name,
						"tool.call_id": toolCall.id,
						"client_tool.session_host": sessionHost.host_name,
					},
					isAborted: () => this.aborted,
				},
			);
		} finally {
			this.restorePhase(previousRelayState);
			if (resolved && !resolved.isError) end.error = undefined;
			else if (resolved) end.error = "tool_error";
			else if (this.aborted) end.error = "aborted";
			else if (resolved === null) end.error = "timeout";
		}

		// The client's verdict (result or expiry) is progress either way.
		this.reportActivity();
		if (resolved) {
			return {
				content: capToolResultContent(resolved.content),
				exitCode: resolved.isError ? 1 : 0,
				durationMs: 0,
				...(resolved.sessionPersisted ? { sessionPersisted: true } : {}),
			};
		}
		// No verdict before the wait ended (timeout or loop abort). The call may
		// still run on the session host, so its outcome is unknown, not a
		// retriable failure. The row records the relay request id so a verdict
		// that lands later settles this row in place (#788).
		return {
			content: capToolResultContent(relayClientPendingContent(toolCall.name)),
			exitCode: 1,
			durationMs: 0,
			metadata: { [RELAY_CLIENT_PENDING_KEY]: { await_id: awaitId } },
		};
	}

	/**
	 * Wait for a `client_result` (or `error`) relay response correlated to
	 * `outboxEntryId`, mirroring {@link createRelayWait$}'s inbox correlation
	 * (initial read + `relay:inbox` event wakeups, with a hard timeout). Resolves
	 * to the executed tool output, or null on timeout / abort. A deterministically
	 * unparseable payload is settled (consumed, not left claimed) and resolves to
	 * `{ content: "Error: malformed client_result payload", isError: true }` — poison
	 * is not retriable, mirroring {@link awaitPlatformRequestResponse}'s parse-failure
	 * disposition (settle-then-error) in relay-await-helpers.
	 */
	private createClientResultWait$(
		outboxEntryId: string,
		timeoutMs: number,
		aborted$: Observable<unknown>,
	): Observable<ClientResultOutcome | null> {
		const db = this.ctx.db;
		const eventBus = this.ctx.eventBus;
		// A client_result (or error) response lands in the durable spool.
		// readDurableResponseEntry claims the row under a fresh token and defers its
		// ack to settle(); we settle() only AFTER taking delivery (parse) below,
		// matching the claim → deliver → ack ordering awaitPlatformRequestResponse uses.
		const read = (): ClientResultOutcome | null => {
			const entry = readDurableResponseEntry(db, outboxEntryId, this.ctx.siteId);
			if (!entry) return null;
			// Parse + settle inside the read. Deliver BEFORE ack: settle() the row,
			// then emit its outcome. A deterministically-unparseable client_result is
			// POISON, not a transient fault: leaving it claimed would let a boot-reset
			// return it to pending and re-emit the same garbage forever until TTL.
			// Match the reference (awaitPlatformRequestResponse settle()s then throws
			// on a parse failure): settle() to consume it — it was delivered to its
			// only consumer — then emit a parse-error outcome through the same channel
			// an error-kind row uses, rather than keep waiting.
			if (entry.kind === "client_result") {
				// The session host only relays a client_result after its WS handler
				// persisted the call's tool_result row (#673).
				const parsed = parseJsonSafe(clientResultPayloadSchema, entry.payload, entry.kind);
				entry.settle();
				if (!parsed.ok)
					return {
						content: "Error: malformed client_result payload",
						isError: true,
						sessionPersisted: true,
					};
				return {
					content: parsed.value.content,
					isError: parsed.value.is_error,
					sessionPersisted: true,
				};
			}
			if (entry.kind === "error") {
				const parsed = parseJsonSafe(errorPayloadSchema, entry.payload, entry.kind);
				entry.settle();
				const message = parsed.ok ? parsed.value.error : entry.payload;
				return { content: `Error: ${message}`, isError: true };
			}
			entry.settle();
			return { content: `Error: unexpected relay response kind "${entry.kind}"`, isError: true };
		};
		return pollUntil$(read, {
			pollIntervalMs: CLIENT_RESULT_POLL_MS,
			timeoutMs,
			wake$: fromEventBus(eventBus, "relay:inbox").pipe(
				filter((event) => event.ref_id === outboxEntryId),
			),
			aborted$,
		}).pipe(
			catchError((err) => {
				if (err instanceof TimeoutError) return of(null);
				return throwError(() => err);
			}),
			defaultIfEmpty(null),
		);
	}

	/**
	 * Persist a relayed client tool's result as the thread's `tool_result`
	 * message (role + `tool_name=callId`, host-parity with the WS path) and
	 * re-wake the loop via `enqueueToolResult`. Idempotent re-drive is safe:
	 * `enqueueToolResult` is a no-op on a duplicate `(thread_id, call_id)`.
	 */
	protected persistRelayedClientToolResult(
		callId: string,
		content: string,
		isError: boolean,
		metadata?: Record<string, unknown>,
	): void {
		const capped = capToolResultContent(content);
		const linked = {
			...metadata,
			...(this.toolCallMessageId ? { call_message: this.toolCallMessageId } : {}),
		};
		const messageId = insertThreadMessage(
			this.ctx.db,
			{
				threadId: this.config.threadId,
				role: "tool_result",
				content: capped,
				hostOrigin: this.ctx.siteId,
				modelId: null,
				toolName: callId,
				exitCode: isError ? 1 : 0,
				...(Object.keys(linked).length > 0 ? { metadata: linked } : {}),
			},
			this.ctx.siteId,
		);
		this.broadcastMessage(messageId);
		this.messagesCreated++;
		enqueueToolResult(this.ctx.db, this.config.threadId, callId);
	}

	async run(): Promise<AgentLoopResult> {
		this.supersedeRateLimitPark();
		try {
			this.runMarker = createAgentRunMarker(this.ctx.db, this.config.threadId, this.config.taskId);
		} catch (markerError) {
			this.ctx.logger.warn("[agent-loop] Failed to look up ended usage-limit resumes", {
				threadId: this.config.threadId,
				error: formatError(markerError),
			});
			const { taskId } = this.config;
			this.runMarker = { id: crypto.randomUUID(), ...(taskId ? { task_id: taskId } : {}) };
		}
		// Media staged by an earlier run that never reached a final reply
		// (abort, error) must not attach to this run's reply (#458).
		clearStagedInlineMedia(this.config.threadId);
		// A relayed client call an earlier run gave up on may have a verdict in
		// the spool or a synced session row by now: settle it before assembly
		// so this run sees the known outcome, not an unknown one (#788).
		try {
			reconcileRelayedClientResults(this.ctx.db, this.ctx.siteId, this.config.threadId);
		} catch (error) {
			this.ctx.logger.warn("[agent-loop] relayed client result reconcile failed", {
				threadId: this.config.threadId,
				error: formatError(error),
			});
		}
		return super.run();
	}

	/** Broadcast a persisted message to WS clients without re-triggering the agent loop. */
	private broadcastMessage(messageId: string): void {
		const message = findMessageById(this.ctx.db, messageId);
		if (message) {
			this.ctx.eventBus.emit("message:broadcast", {
				message: message as EventMap["message:broadcast"]["message"],
				thread_id: this.config.threadId,
			});
		}
	}

	/** Create an alert message and broadcast it to WS clients so they see it immediately. */
	private emitAlert(content: string): void {
		const id = insertThreadMessage(
			this.ctx.db,
			{
				threadId: this.config.threadId,
				role: "alert",
				content,
				hostOrigin: this.ctx.siteId,
			},
			this.ctx.siteId,
		);
		this.broadcastMessage(id);
		this.reportFriction("agent_loop_alert", content, "The turn ended with an operator alert.");
	}

	/**
	 * Record a friction occurrence (#343) for this thread. Alerts call it on
	 * every write; warnings call it only at the explicit opt-in sites, so other
	 * warnings stay out of the advisories table. Never throws.
	 */
	private reportFriction(source: string, message: string, impact: string): void {
		reportFriction(this.ctx.db, {
			source,
			message,
			siteId: this.ctx.siteId,
			threadId: this.config.threadId,
			eventBus: this.ctx.eventBus,
			impact,
			logger: this.ctx.logger,
		});
	}

	/**
	 * Emit the dedicated refusal/fallback observability events (R-RT21, §7.4), independent of HTTP error-rate monitoring. Fires `llm:refusal` for
	 * every classified refusal attempt, and `llm:fallback` once per walk when a
	 * refused attempt was followed by further attempts (the substitution outcome).
	 * A clean single-attempt turn emits nothing.
	 */
	private emitRefusalAndFallbackEvents(input: {
		parsedAttempts: ParsedResponse["attempts"];
		currentRecords: AttemptRecord[];
		walk: BoundAgentLoop["refusalWalk"];
		served: boolean;
		servedLogical: string;
	}): void {
		const { parsedAttempts, currentRecords, walk, served, servedLogical } = input;
		// Refusals on attempts discarded by the walk were emitted when observed;
		// emit the ones on the recorded (final) stream here.
		let currentRefusals = 0;
		parsedAttempts.forEach((a, i) => {
			const declined =
				a.declined ??
				(a.finishReason === "content-filter"
					? ({
							kind: "model-declined",
							vendor: "other",
							category: null,
							raw_reason: "content-filter",
							substitutable: true,
						} satisfies ModelDeclinedOutcome)
					: null);
			if (!declined) return;
			currentRefusals++;
			this.emitRefusalEvent(declined, currentRecords[i]);
		});
		if (!walk && currentRefusals === 0) return;
		// Without a loop walk, the refused model is the one this stream's first
		// refused attempt ran on (an inline credited retry may have served on
		// another model).
		const firstRefused = currentRecords.find((r) => r.outcome === "refusal");
		const refusedModel = walk?.originalLogical ?? firstRefused?.model_id ?? servedLogical;
		// A served attempt after the refusal(s) carried the turn: a loop-host
		// substitute, or the driver's inline credited retry, whose attempt record
		// names the model that actually served it.
		const lastRecord = currentRecords[currentRecords.length - 1];
		const servedRecord = served && lastRecord?.outcome === "ok" ? lastRecord : undefined;
		const substitute = served ? (servedRecord?.model_id ?? servedLogical) : null;
		this.ctx.eventBus.emit("llm:fallback", {
			thread_id: this.config.threadId,
			...(this.config.taskId ? { task_id: this.config.taskId } : {}),
			refused_model: refusedModel,
			substitute_model: substitute,
			// The driver stamps credit redemption on the served attempt's done chunk;
			// a loop-host walk never redeems an endpoint credit.
			credit_redeemed: Boolean(servedRecord?.credit_redeemed),
			policy_mode:
				walk?.policyMode ?? resolveRequestFallback(this.ctx.db, refusedModel).fallback_policy.mode,
		});
	}

	private emitDeveloperNotice(content: string): void {
		const id = insertThreadMessage(
			this.ctx.db,
			{
				threadId: this.config.threadId,
				role: "developer",
				content,
				hostOrigin: this.ctx.siteId,
			},
			this.ctx.siteId,
		);
		this.broadcastMessage(id);
		this.messagesCreated++;
	}

	private get relayConfig(): RelayConfig {
		const syncResult = this.ctx.optionalConfig?.sync;
		const syncConfig = syncResult?.ok ? syncResult.value : undefined;
		return resolveRelayConfig(syncConfig);
	}

	/**
	 * Feed the dispatching loop's inactivity watchdog (#559). Callback
	 * failures are observation-only and never break the loop.
	 */
	protected reportActivity(): void {
		try {
			this.config.onActivity?.();
		} catch (activityError) {
			this.ctx.logger.debug("[agent-loop] onActivity callback threw", {
				error: activityError instanceof Error ? activityError.message : String(activityError),
				threadId: this.config.threadId,
			});
		}
	}

	/**
	 * Release a tool dispatch when the loop aborts (#559). A tool that never
	 * reports progress is bounded by the inactivity watchdog: once it aborts
	 * the loop, this resolves with an error result even if the tool itself
	 * ignores cancellation, so the turn ends and the thread lock is freed. The
	 * abandoned dispatch's eventual settlement is swallowed.
	 */
	private async raceToolAgainstAbort<T>(dispatch: Promise<T>, toolName: string): Promise<T> {
		let subscription: Subscription | undefined;
		const aborted = new Promise<T>((resolve) => {
			subscription = this.aborted$.subscribe(() => {
				const reason: unknown = this.config.abortSignal?.reason;
				const cause =
					reason instanceof Error && reason.message.length > 0 ? `: ${reason.message}` : "";
				resolve({
					content: `Error: tool "${toolName}" was aborted before it returned${cause}`,
					exitCode: 1,
				} as T);
			});
		});
		try {
			return await Promise.race([dispatch, aborted]);
		} finally {
			subscription?.unsubscribe();
			dispatch.catch(() => {});
		}
	}

	/** Read inference_timeout_ms from relay config (default 300s). */
	private get inferenceTimeoutMs(): number {
		if (this._inferenceTimeoutMs !== null) return this._inferenceTimeoutMs;
		const timeoutMs = this.relayConfig.inference_timeout_ms;
		this._inferenceTimeoutMs = timeoutMs;
		return timeoutMs;
	}

	// First-token timeout for relay streaming (#223). Relay heartbeats prove a
	// live target but no longer satisfy the first deadline — a backend that
	// heartbeats without producing a real token fails over at this deadline
	// instead of consuming the full per-chunk inference timeout.
	private get firstTokenTimeoutMs(): number {
		return this.relayConfig.first_token_timeout_ms;
	}

	// Acquires a backend for loop-end summary extraction through cluster-wide
	// resolution rather than a local-only tryGetBackend lookup. A local
	// resolution runs extraction in-process exactly as before; a remote
	// resolution wraps the relay so extraction delegates over the inference
	// relay (the case that makes extraction run on a backendless host). An
	// unresolvable model returns null and extraction is skipped.
	protected acquireSummaryBackend(modelId: string): LLMBackend | null {
		// No up-front claim (#361, R-RT12): extraction frequently returns without
		// calling chat() (no new input since the last summary), so a claim taken
		// here would leave trial_in_flight set forever. The wrapper claims a
		// half-open trial only when a chat() stream actually runs, then settles it:
		// a clean summary turn records success, a failure backs off, an abort or
		// refusal releases the slot.
		const resolution = resolveModel(modelId, this.modelRouter, this.ctx.db, this.ctx.siteId);
		switch (resolution.kind) {
			case "local":
				return wrapLocalBackendLazyTrialClaim(
					resolution.backend,
					this.modelRouter,
					resolution.modelId,
				);
			case "remote": {
				const servedRef: RelayMetadataRef = {};
				return this.summaryRelayWithLocalFailover(
					modelId,
					this.createSummaryRelay(resolution, servedRef),
					resolution.hosts,
					servedRef,
				);
			}
			case "error":
				return null;
		}
	}

	private createSummaryRelay(
		resolution: Extract<ModelResolution, { kind: "remote" }>,
		servedRef: RelayMetadataRef,
	): LLMBackend {
		return createRelayBackend(
			{
				db: this.ctx.db,
				eventBus: this.ctx.eventBus,
				siteId: this.ctx.siteId,
				logger: this.ctx.logger,
				topologyRole: resolveTopologyRole(this.ctx.optionalConfig),
			},
			resolution.hosts,
			resolution.modelId,
			this.inferenceTimeoutMs,
			{ firstTokenTimeoutMs: this.firstTokenTimeoutMs, relayMetadataRef: servedRef },
		);
	}

	/** Summary extraction walks the remaining same-model routes after pre-output failures. */
	private summaryRelayWithLocalFailover(
		modelId: string,
		relay: LLMBackend,
		hosts: EligibleHost[],
		servedRef: RelayMetadataRef = {},
	): LLMBackend {
		const modelRouter = this.modelRouter;
		const ctx = this.ctx;
		const createRelay = (
			resolution: Extract<ModelResolution, { kind: "remote" }>,
			ref: RelayMetadataRef,
		) => this.createSummaryRelay(resolution, ref);
		return {
			...relay,
			chat: (params: ChatParams): AsyncIterable<StreamChunk> => ({
				async *[Symbol.asyncIterator]() {
					const consumed = new Set<string>();
					let current = { relay, hosts, ref: servedRef };
					while (true) {
						let delivered = false;
						const request = modelRouter.openRouteRequest({
							keys: current.hosts.map(relayHostRouteKey),
						});
						try {
							let sawDone = false;
							for await (const chunk of current.relay.chat(params)) {
								if (isModelOutputChunk(chunk)) delivered = true;
								if (chunk.type === "done") sawDone = true;
								yield chunk;
							}
							if (sawDone && !params.signal?.aborted) {
								recordRemoteRouteOutcomes(request, current.ref.failedAttempts ?? []);
								const served = servedRelayRouteKey(current.hosts, current.ref);
								if (served !== null) request.recordRouteSuccess(served);
							}
							return;
						} catch (error) {
							if (params.signal?.aborted || !isRouteFailure(error)) throw error;
							const attempt = getRelayAttemptInfo(error);
							recordRemoteRouteOutcomes(request, getRelayRouteOutcomes(error, current.hosts));
							if (delivered || attempt?.delivered) throw error;
							for (const key of attempt?.attemptedRouteKeys ?? current.hosts.map(relayHostRouteKey))
								consumed.add(key);
							const next = resolveModel(modelId, modelRouter, ctx.db, ctx.siteId, undefined, {
								excludeRouteIds: consumed,
								sameLogicalModelOnly: true,
							});
							if (next.kind === "error") throw error;
							if (next.kind === "local") {
								ctx.logger.warn("[agent-loop] Summary relay failed pre-output; serving locally", {
									from: [...consumed].join(","),
									to: next.modelId,
									errorKind: classifyRouteError(error),
								});
								yield* wrapLocalBackendLazyTrialClaim(next.backend, modelRouter, next.modelId).chat(
									params,
								);
								return;
							}
							const ref: RelayMetadataRef = {};
							current = { relay: createRelay(next, ref), hosts: next.hosts, ref };
						}
					}
				},
			}),
		};
	}

	/** Merge server tools and client tool definitions into a single LLM tool list. */
	protected getMergedTools(): Array<ToolDefinition> | undefined {
		// `noTools` turns (e.g. cache-warming pokes, issue #10) run tool-less: the
		// merged list resolves to undefined and the loop ends after one response.
		if (this.config.noTools) return undefined;
		const thinkingTool =
			this.lastModelResolution !== null &&
			this.lastModelResolution.kind !== "error" &&
			this.lastModelResolution.thinkingTool === true;
		if (this.config.toolRegistry) {
			const registryTools: ToolDefinition[] = [];
			for (const registered of this.config.toolRegistry.values()) {
				registryTools.push(registered.toolDefinition);
			}
			const registryNames = new Set(this.config.toolRegistry.keys());
			const extras = (this.config.tools ?? []).filter((t) => !registryNames.has(t.function.name));
			const merged = [
				...registryTools,
				...extras,
				...(thinkingTool ? [THINK_TOOL_DEFINITION] : []),
			];
			return merged.length > 0 ? merged : undefined;
		}

		const serverTools = this.config.tools ?? [];
		const clientTools = this.config.clientTools ? Array.from(this.config.clientTools.values()) : [];
		const merged: Array<ToolDefinition> = [
			...serverTools,
			...clientTools,
			...(thinkingTool ? [THINK_TOOL_DEFINITION] : []),
		];
		return merged.length > 0 ? merged : undefined;
	}

	/**
	 * Resolve a forced `think` choice from complete persisted history. Context
	 * assembly may budget-truncate old rows, but truncation must not reset this
	 * behavioral guardrail. The same resolved value is attached to both local
	 * backend calls and relay inference payloads.
	 */
	protected resolveThinkForce(
		resolution: BoundPreparedFrame["resolution"],
	): ChatParams["tool_choice"] | undefined {
		if (this.config.noTools || resolution.thinkingTool !== true) return undefined;
		const rows = listLiveMessageProjectionByThreadNewestFirst(
			this.ctx.db,
			this.config.threadId,
			THINK_FORCE_SCAN_LIMIT,
		);
		const choice = resolveThinkToolChoice({ thinkingTool: true, rows });
		if (choice) {
			this.ctx.logger.info("[agent-loop] Forcing think tool after tool-call streak", {
				threadId: this.config.threadId,
				model: resolution.modelId,
				forceAfter: THINK_TOOL_FORCE_AFTER,
			});
		}
		return choice;
	}

	/** Owner recorded on files this loop's tools store (#865). */
	private fileOwnerId(): string | null {
		return findThreadOwnerId(this.ctx.db, this.config.threadId);
	}

	/**
	 * A shell result's persisted content: an MCP command's media ContentBlock[]
	 * stdout is lifted to light file_ref JSON so the image reaches the model;
	 * everything else is the usual stdout/stderr text.
	 */
	private commandResultContent(stdout: string, stderr: string, exitCode: number): string {
		return (
			liftMediaCommandOutput(stdout, stderr, this.ctx.db, this.ctx.siteId, this.fileOwnerId()) ??
			buildCommandOutput(stdout, stderr, exitCode)
		);
	}

	private async execSandboxWithTimeout(
		command: string,
		timeoutArg: unknown,
		cwdArg?: unknown,
		externalSignal?: AbortSignal,
		previewCallId?: string,
	): Promise<{ stdout: string; stderr: string; exitCode: number }> {
		const exec = this.sandbox.exec;
		if (!exec) {
			return { stdout: "", stderr: "sandbox execution not available", exitCode: 1 };
		}
		const timeoutMs =
			typeof timeoutArg === "number" && Number.isFinite(timeoutArg) && timeoutArg > 0
				? timeoutArg
				: DEFAULT_SANDBOX_EXEC_TIMEOUT_MS;
		// The executor applies `cwd` for this execution only, so the dedicated arg
		// gives the same one-command scope an inline `cd` would, without leaking the
		// directory into the next command.
		const cwd = typeof cwdArg === "string" && cwdArg.length > 0 ? cwdArg : undefined;
		// Only caller cancellation flows through the signal. The executor owns the
		// command deadline so boot, queueing, and guest setup cannot spend it.
		const signal = externalSignal ?? this.config.abortSignal;
		const preview =
			previewCallId &&
			createShellOutputBuffer((stream, chunk) => {
				if (signal?.aborted) return;
				this.ctx.eventBus.emit("tool:output", {
					thread_id: this.config.threadId,
					call_id: previewCallId,
					stream,
					chunk,
				});
			});
		try {
			return await exec(command, {
				timeout: timeoutMs,
				...(signal && { signal }),
				...(cwd && { cwd }),
				...(preview && { onOutput: preview.write }),
			});
		} catch (err) {
			if (signal?.aborted) return { stdout: "", stderr: "Command cancelled", exitCode: 130 };
			throw err;
		} finally {
			if (preview) preview.close();
		}
	}

	/**
	 * #384: start a `background: true` sandbox or client tool call on the
	 * dispatcher-owned runner and return its placeholder. The `background` flag
	 * is stripped before the underlying tool sees the arguments.
	 */
	private startBackgroundTool(
		toolCall: ParsedToolCall,
		kind: "sandbox" | "client",
	): DeferredToolResult | { content: string; exitCode: number } {
		const manager = this.config.backgroundTools;
		if (!manager) {
			return {
				content: `Error: background execution is not available on this host; re-run "${toolCall.name}" without background: true`,
				exitCode: 1,
			};
		}
		const { background: _background, ...args } = toolCall.input;
		const threadId = this.config.threadId;
		const writeFile = this.sandbox.writeFile;
		const finalize = async (content: string, durationMs: number): Promise<string> => {
			let out = content;
			if (writeFile && out.length > TOOL_RESULT_OFFLOAD_THRESHOLD) {
				const filePath = offloadToolResultPath(threadId, toolCall.id);
				const originalLength = out.length;
				await writeFile(filePath, out);
				out = buildOffloadMessage(filePath, originalLength, toolCall.name);
			}
			return appendToolDuration(out, durationMs);
		};

		if (kind === "sandbox") {
			const command = args.command;
			if (typeof command !== "string") {
				return { content: `Error: bash tool requires a "command" string parameter`, exitCode: 1 };
			}
			return manager.start({
				threadId,
				callId: toolCall.id,
				toolName: toolCall.name,
				finalize,
				run: async (signal) => {
					const sandboxResult = await this.execSandboxWithTimeout(
						command,
						args.timeout,
						args.cwd,
						signal,
					);
					// MCP dispatches the command made (#682) land on the row with the result.
					const mcpCalls = (sandboxResult as { mcpCalls?: McpCallRecord[] }).mcpCalls;
					const metadata = mcpCalls && mcpCalls.length > 0 ? { mcp_calls: mcpCalls } : undefined;
					if (isRelayRequest(sandboxResult)) {
						const relayed = await this.awaitBackgroundRelay(sandboxResult, toolCall, signal);
						return metadata ? { ...relayed, metadata } : relayed;
					}
					return {
						content: this.commandResultContent(
							sandboxResult.stdout,
							sandboxResult.stderr,
							sandboxResult.exitCode,
						),
						exitCode: sandboxResult.exitCode,
						...(metadata ? { metadata } : {}),
					};
				},
			});
		}

		const timeoutMs =
			typeof args.timeout === "number" && Number.isFinite(args.timeout) && args.timeout > 0
				? args.timeout + BACKGROUND_CLIENT_TOOL_SLACK_MS
				: DEFAULT_BACKGROUND_CLIENT_TOOL_TIMEOUT_MS;
		return manager.start({
			threadId,
			callId: toolCall.id,
			toolName: toolCall.name,
			finalize,
			run: async (signal) => {
				const resolved = await dispatchAwaitableClientTool({
					db: this.ctx.db,
					eventBus: this.ctx.eventBus,
					siteId: this.ctx.siteId,
					threadId,
					toolName: toolCall.name,
					args,
					originCallId: toolCall.id,
					connectionId: this.config.connectionId,
					timeoutMs,
					signal,
					topologyRole: resolveTopologyRole(this.ctx.optionalConfig),
				});
				if (!resolved) {
					return {
						content: signal.aborted
							? `Error: client tool "${toolCall.name}" was cancelled`
							: `Error: client tool "${toolCall.name}" timed out after ${timeoutMs}ms or has no live session`,
						exitCode: 1,
					};
				}
				const content =
					resolved.isError && !resolved.content.startsWith("Error:")
						? `Error: ${resolved.content}`
						: resolved.content;
				return { content, exitCode: resolved.isError ? 1 : 0 };
			},
		});
	}

	/** Await a relayed (remote MCP) sandbox command for a background run. */
	private async awaitBackgroundRelay(
		relayRequest: RelayToolCallRequest,
		toolCall: ParsedToolCall,
		signal: AbortSignal,
	): Promise<{ content: string; exitCode: number }> {
		const waitResult = await firstValueFrom(
			createRelayWait$(
				{
					db: this.ctx.db,
					eventBus: this.ctx.eventBus,
					siteId: this.ctx.siteId,
					logger: this.ctx.logger,
					topologyRole: resolveTopologyRole(this.ctx.optionalConfig),
				},
				{
					outboxEntryId: relayRequest.outboxEntryId,
					toolName: relayRequest.toolName,
					toolInput: toolCall.input,
					eligibleHosts: relayRequest.eligibleHosts,
					currentHostIndex: relayRequest.currentHostIndex,
					currentTurnId: this.currentTurnId,
					threadId: this.config.threadId,
				},
				fromAbortSignal(signal),
			),
			{ defaultValue: RELAY_WAIT_CANCELLED },
		);
		const content = waitResult.content;
		return { content, exitCode: content.startsWith("Error:") ? 1 : 0 };
	}

	/** Execute a tool call via platform tools or sandbox. Returns relay request for remote MCP tools or client tool call request. */
	private async executeToolCall(
		toolCall: ParsedToolCall,
		parentCtx?: Context,
	): Promise<ToolDispatchResult> {
		// #806: the per-platform shell names are retired. A call naming one that
		// nothing registers (a pre-#806 client still may) gets the rename, never a
		// sandbox fallback or a missing-session error.
		const registered =
			this.config.clientTools?.has(toolCall.name) || this.config.toolRegistry?.has(toolCall.name);
		const retiredShell = registered ? undefined : describeRetiredShellTool(toolCall.name);
		if (retiredShell) return { content: `Error: ${retiredShell}`, exitCode: 1 };
		// Registry-based dispatch (new path)
		if (this.config.toolRegistry) {
			const tool = this.config.toolRegistry.get(toolCall.name);
			if (!tool) {
				return {
					content: `Error: unknown tool "${toolCall.name}"`,
					exitCode: 1,
				};
			}

			// #384: opt-in background execution for sandbox (bms_bash, MCP bridge
			// commands) and client (boundless_shell, ...) tools. The placeholder
			// returns now; the dispatcher-owned runner delivers the real result.
			if (
				toolCall.input.background === true &&
				(tool.kind === "client" || tool.kind === "sandbox")
			) {
				// #576: a short dispatch span marks the hand-off so trace readers can
				// tell backgrounded calls apart; the result lands later out-of-band.
				const backgroundSpan = getTracer().startSpan(
					"tool.execute",
					{
						attributes: {
							"tool.name": toolCall.name,
							"tool.kind": tool.kind,
							"tool.call_id": toolCall.id,
							"tool.background": true,
						},
					},
					parentCtx,
				);
				try {
					const started = this.startBackgroundTool(toolCall, tool.kind);
					const failed = !isDeferredToolResult(started) && started.exitCode !== 0;
					backgroundSpan.addEvent("bound.tool.dispatch.outcome", {
						"tool.outcome": failed ? "error" : "backgrounded",
					});
					backgroundSpan.setStatus({ code: failed ? SpanStatusCode.ERROR : SpanStatusCode.OK });
					return started;
				} finally {
					backgroundSpan.end();
				}
			}

			// Client tools are deferred — no execution span here
			if (tool.kind === "client") {
				return {
					clientToolCall: true,
					toolName: toolCall.name,
					callId: toolCall.id,
					arguments: toolCall.input,
				} satisfies ClientToolCallRequest;
			}

			// Create span for all other tool kinds, parented to tool-execute span
			const toolSpan = getTracer().startSpan(
				"tool.execute",
				{
					attributes: {
						"tool.name": toolCall.name,
						"tool.kind": tool.kind,
						"tool.call_id": toolCall.id,
						"tool.background": false,
					},
				},
				parentCtx,
			);

			const toolStartedAt = performance.now();
			// #655: clients show a running card for daemon-side calls (bms_bash,
			// platform and builtin tools) before the result row lands.
			this.ctx.eventBus.emit("tool:started", {
				thread_id: this.config.threadId,
				call_id: toolCall.id,
				tool: toolCall.name,
				args: toolCall.input,
			});

			try {
				let result: {
					content: string;
					exitCode: number;
					mcpApp?: McpAppBinding;
					mcpCalls?: McpCallRecord[];
					metadata?: Record<string, unknown>;
				};

				// Normalize a tool's raw return (string | ContentBlock[]) into the
				// result shape, deriving exitCode from the Error: convention. Shared
				// by the platform and builtin arms, and by the ToolResultWithMetadata
				// unwrap below.
				const normalize = (
					raw: string | import("@bound/llm").ContentBlock[],
				): { content: string; exitCode: number } => {
					if (Array.isArray(raw)) {
						const hasError = raw.some(
							(b) => b.type === "text" && "text" in b && (b.text as string).startsWith("Error:"),
						);
						// Rewrite inline-base64 image blocks to file_ref before persist so
						// a screenshot-sized payload never hits the cap. See tool-result-images.ts.
						const lightened = persistImageBlocksAsFileRefs(
							raw,
							this.ctx.db,
							this.ctx.siteId,
							this.fileOwnerId(),
						);
						return { content: JSON.stringify(lightened), exitCode: hasError ? 1 : 0 };
					}
					return { content: raw, exitCode: raw.startsWith("Error:") ? 1 : 0 };
				};

				switch (tool.kind) {
					case "platform": {
						// Platform tools call MCP client.callTool directly via execute closure.
						// This preserves full MCP result structures and bypasses bash command parsing.
						if (!tool.execute) {
							result = {
								content: `Error: platform tool "${toolCall.name}" has no execute handler`,
								exitCode: 1,
							};
							break;
						}
						// biome-ignore lint/suspicious/noExplicitAny: tool.execute result type is either string or BuiltInToolResult
						const platformResult = await (tool.execute as any)(toolCall.input, toolCall.id);
						if (isDeferredToolResult(platformResult)) {
							return platformResult;
						}
						if (isToolResultWithMetadata(platformResult)) {
							result = { ...normalize(platformResult.content), metadata: platformResult.metadata };
							break;
						}
						// Platform tools return strings, but handle both just like builtin does
						result = normalize(platformResult);
						break;
					}

					case "sandbox": {
						if (!this.sandbox.exec) {
							result = { content: "Error: sandbox execution not available", exitCode: 1 };
							break;
						}
						const command = toolCall.input.command;
						if (typeof command !== "string") {
							result = {
								content: `Error: bash tool requires a "command" string parameter`,
								exitCode: 1,
							};
							break;
						}
						const sandboxResult = await this.execSandboxWithTimeout(
							command,
							toolCall.input.timeout,
							toolCall.input.cwd,
							undefined,
							toolCall.name === "bms_bash" ? toolCall.id : undefined,
						);
						if (isRelayRequest(sandboxResult)) {
							toolSpan.addEvent("bound.tool.dispatch.outcome", { "tool.outcome": "relayed" });
							recordAgentOperationalMetric("tool_dispatch", {
								outcome: "relayed",
								kind: tool.kind,
							});
							recordAgentToolDuration(performance.now() - toolStartedAt, {
								outcome: "relayed",
								kind: tool.kind,
								location: "relay",
							});
							toolSpan.setStatus({ code: SpanStatusCode.OK });
							return sandboxResult; // finally block ends span
						}
						result = {
							content: this.commandResultContent(
								sandboxResult.stdout,
								sandboxResult.stderr,
								sandboxResult.exitCode,
							),
							exitCode: sandboxResult.exitCode,
						};
						// MCP Apps binding: the exec wrapper lifts a UI-bearing tool's
						// {server, tool, uiResourceUri} off the loop-context side-channel
						// onto the result. Carry it through so it lands on the persisted
						// tool_result row's metadata.
						{
							const lifted = sandboxResult as {
								mcpApp?: McpAppBinding;
								mcpCalls?: McpCallRecord[];
							};
							if (lifted.mcpApp) result.mcpApp = lifted.mcpApp;
							// MCP dispatches the command made (#682), for the call counts.
							if (lifted.mcpCalls) result.mcpCalls = lifted.mcpCalls;
						}
						break;
					}

					default: {
						// "builtin" has execute handler
						if (!tool.execute) {
							result = {
								content: `Error: tool "${toolCall.name}" has no execute handler`,
								exitCode: 1,
							};
							break;
						}
						const builtinResult = await tool.execute(toolCall.input, toolCall.id);
						if (isDeferredToolResult(builtinResult)) {
							return builtinResult;
						}
						if (isToolResultWithMetadata(builtinResult)) {
							result = { ...normalize(builtinResult.content), metadata: builtinResult.metadata };
							break;
						}
						result = normalize(builtinResult);
						break;
					}
				}

				// Cross-tool suggestion. When a model calls the wrong tool, the
				// Zod error enumerates valid options for the CALLED tool but
				// never reveals the params belong to a DIFFERENT tool. Models
				// that confuse two tools re-decide the same wrong routing every
				// turn — observed spins on gpt-5.5 confusing action-value
				// parameters between two similarly-shaped tools (26+/12+ turns)
				// and confusing parameter signatures between tools (60+ turns
				// across three aborts). suggestCorrectTool tries action-value matching first,
				// then falls back to parameter-signature matching. Appended on
				// the FIRST failed call so the model gets the correct tool name
				// immediately, not after the loop guard's 5-turn threshold.
				if (result.exitCode !== 0) {
					const suggestion = suggestCorrectTool(
						toolCall.name,
						toolCall.input,
						this.config.toolRegistry,
					);
					if (suggestion) {
						result = { ...result, content: `${result.content}\n${suggestion}` };
					}
				}

				// Universal tool-result cap. Per-tool caps run first inside their
				// implementations and produce more informative truncation; this is the
				// final backstop for tools that don't enforce their own (native bash
				// passthrough, uncapped MCP-bridged results, etc.).
				const rawOutputSize = result.content.length;
				const cappedContent = capToolResultContent(result.content);
				if (cappedContent !== result.content) {
					this.ctx.logger.warn("[agent-loop] Tool result exceeded universal cap", {
						toolName: toolCall.name,
						toolKind: tool.kind,
						rawSize: rawOutputSize,
					});
					result = { ...result, content: cappedContent };
				}

				// Record I/O sizes for trace analysis — sizes only, never argument or
				// result content (#576).
				toolSpan.setAttribute("tool.input_size", JSON.stringify(toolCall.input).length);
				toolSpan.setAttribute("tool.output_size", result.content.length);
				toolSpan.setAttribute("tool.output_size_raw", rawOutputSize);
				toolSpan.setAttribute("tool.result_bytes", Buffer.byteLength(result.content, "utf8"));

				// Set span status based on execution result
				const outcome = result.exitCode !== 0 ? "error" : "success";
				toolSpan.addEvent("bound.tool.dispatch.outcome", { "tool.outcome": outcome });
				recordAgentOperationalMetric("tool_dispatch", { outcome, kind: tool.kind });
				recordAgentToolDuration(performance.now() - toolStartedAt, {
					outcome,
					kind: tool.kind,
					location: "local",
				});
				if (result.exitCode !== 0) {
					toolSpan.setStatus({
						code: SpanStatusCode.ERROR,
						message: result.content.slice(0, 256),
					});
				} else {
					toolSpan.setStatus({ code: SpanStatusCode.OK });
				}

				return result;
			} catch (err) {
				toolSpan.setAttribute("tool.input_size", JSON.stringify(toolCall.input).length);
				toolSpan.addEvent("bound.tool.dispatch.outcome", { "tool.outcome": "exception" });
				recordAgentOperationalMetric("tool_dispatch", { outcome: "exception", kind: tool.kind });
				recordAgentToolDuration(performance.now() - toolStartedAt, {
					outcome: "exception",
					kind: tool.kind,
					location: "local",
				});
				toolSpan.setStatus({
					code: SpanStatusCode.ERROR,
					message: err instanceof Error ? err.message : String(err),
				});
				return {
					content: `Error: ${err instanceof Error ? err.message : String(err)}`,
					exitCode: 1,
				};
			} finally {
				toolSpan.end();
			}
		}

		// Priority 2: Client tools (schema only, execution deferred to client)
		if (this.config.clientTools?.has(toolCall.name)) {
			return {
				clientToolCall: true,
				toolName: toolCall.name,
				callId: toolCall.id,
				arguments: toolCall.input,
			} satisfies ClientToolCallRequest;
		}

		// Built-in tools (read, write, edit) — dispatched before bash fallback
		const builtIn = this.sandbox.builtInTools?.get(toolCall.name);
		if (builtIn) {
			const result = await builtIn.execute(toolCall.input);
			if (Array.isArray(result)) {
				// ContentBlock[] — serialize for persistence, check text blocks for errors
				const hasError = result.some(
					(b) => b.type === "text" && "text" in b && (b.text as string).startsWith("Error:"),
				);
				// Rewrite inline-base64 image blocks to file_ref before persist so
				// a screenshot-sized payload never hits the cap. See tool-result-images.ts.
				const lightened = persistImageBlocksAsFileRefs(
					result,
					this.ctx.db,
					this.ctx.siteId,
					this.fileOwnerId(),
				);
				return {
					content: capToolResultContent(JSON.stringify(lightened)),
					exitCode: hasError ? 1 : 0,
				};
			}
			const exitCode = result.startsWith("Error:") ? 1 : 0;
			return { content: capToolResultContent(result), exitCode };
		}

		if (!this.sandbox.exec) {
			return { content: "Error: sandbox execution not available", exitCode: 1 };
		}

		const command = toolCall.input.command;
		if (typeof command !== "string") {
			return {
				content: `Error: unknown tool "${toolCall.name}". Use the bash tool with {"command": "${toolCall.name} ..."}`,
				exitCode: 1,
			};
		}

		const result = await this.execSandboxWithTimeout(
			command,
			toolCall.input.timeout,
			toolCall.input.cwd,
		);

		// The exec wrapper in agent-factory.ts propagates RelayToolCallRequest
		// objects from remote MCP proxy commands via loopContextStorage side-channel
		// (command results are reduced to { stdout, stderr, exitCode }).
		if (isRelayRequest(result)) {
			return result;
		}

		return {
			content: capToolResultContent(
				this.commandResultContent(result.stdout, result.stderr, result.exitCode),
			),
			exitCode: result.exitCode,
		};
	}

	cancel(): void {
		this.aborted = true;
		this.cancelled$.next();
		this.resolutionWaitAbort?.abort();
		this.ctx.logger.info("Agent loop cancelled");
	}
}

const ROUTE_UNAVAILABLE_NOTICE_PREFIX = "No route available right now for model";

type RouteUnavailableRetryMode =
	{ kind: "thread" } | { kind: "task"; taskType?: string } | { kind: "manual" } | { kind: "quiet" };

/**
 * The operator notice for a model that is known in the cluster but had no
 * eligible route for the whole wait budget. States the route conditions, the
 * earliest backoff expiry when one is known, and who retries and when.
 */
function formatRouteUnavailableNotice(
	modelId: string,
	resolution: { error: string; earliestRecovery?: number },
	waitBudgetMs: number,
	mode: Exclude<RouteUnavailableRetryMode, { kind: "quiet" }>,
): string {
	const retryAt =
		resolution.earliestRecovery !== undefined
			? ` The earliest route backoff ends at ${new Date(resolution.earliestRecovery).toISOString()}.`
			: "";
	const waited = waitBudgetMs > 0 ? ` Waited ${Math.round(waitBudgetMs / 1000)}s.` : "";
	return `${ROUTE_UNAVAILABLE_NOTICE_PREFIX} "${modelId}". ${resolution.error}${waited}${retryAt} ${routeUnavailableRetryText(mode)}`;
}

function routeUnavailableRetryText(
	mode: Exclude<RouteUnavailableRetryMode, { kind: "quiet" }>,
): string {
	switch (mode.kind) {
		case "thread":
			return "This thread retries automatically and resumes as soon as a route is eligible. Cancel the turn to stop waiting, or pick another model for this thread.";
		case "manual":
			return "Send a new message to retry once a route is eligible, or pick another model for this thread.";
		case "task": {
			const type = mode.taskType ?? "scheduled";
			const next =
				mode.taskType === "cron" || mode.taskType === "heartbeat"
					? "The scheduler runs it again at its next scheduled time."
					: mode.taskType === "deferred"
						? "The scheduler retries it with backoff a limited number of times, then leaves it failed."
						: mode.taskType === "event"
							? "It runs again on the task's next event."
							: "The scheduler's retry policy for the task decides the next run.";
			return `This ${type} task run ends as failed. ${next}`;
		}
	}
}

/** The model a route-unavailable notice names, or null for any other content. */
function noticeIdentity(content: string): string | null {
	if (!content.startsWith(ROUTE_UNAVAILABLE_NOTICE_PREFIX)) return null;
	const match = /^No route available right now for model "([^"]*)"/.exec(content);
	return match ? match[1] : null;
}
