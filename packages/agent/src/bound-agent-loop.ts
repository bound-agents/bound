import type { AppContext } from "@bound/core";
import {
	countBackgroundToolCallsByThread,
	countToolResultRows,
	enqueueClientToolCall,
	enqueueToolResult,
	findClientSessionOriginByConnectionId,
	findMessageById,
	findTaskById,
	findToolResultByThreadAndCallId,
	hasMessageEditSince,
	listLiveMessageProjectionByThreadNewestFirst,
	listLiveMessagesByThreadNewestFirst,
	recordContextDebug,
	recordTurn,
	recordTurnRelayMetrics,
	resolveRelayConfig,
	updateRow,
} from "@bound/core";
import type {
	ChatParams,
	InferenceRequestPayload,
	LLMBackend,
	ModelDeclinedOutcome,
	ModelRouter,
	RouteRequest,
	StreamChunk,
	ToolDefinition,
} from "@bound/llm";
import { LLMError, LLMRefusalError } from "@bound/llm";
import {
	classifyRouteError,
	DEFAULT_SILENCE_TIMEOUT_MS,
	getLlmRetryAfterMs,
	getLlmStatusCode,
	hasUnparseableArgs,
	isContextLengthExceededError,
	isQuotaCapMessage,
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
	startLoopWait,
	type ToolExecutionResult,
	type ToolResultErrorKind,
} from "@bound/loop";
import type { ContextDebugInfo, EventMap, RelayConfig } from "@bound/shared";
import {
	capToolResultContent,
	countTokens,
	formatError,
	INLINE_MEDIA_METADATA_KEY,
	injectTraceContext,
	inlineMediaReplyMarker,
	isReasoningEffortLevel,
} from "@bound/shared";
import type { Context, Span } from "@opentelemetry/api";
import { context, SpanStatusCode, trace } from "@opentelemetry/api";
import {
	defer,
	EMPTY,
	merge,
	type Observable,
	of,
	ReplaySubject,
	type Subscription,
	take,
} from "rxjs";
import { createAdvisory } from "./advisories";
import {
	clampMaxOutputTokens,
	createFileRefResolver,
	deriveCapabilityRequirements,
	getResolvedModelId,
	getResolvedRouteId,
	insertThreadMessage,
	markAgentLoop,
	parseContentBlocks,
	resolveToolAnnotations,
	serializeAssistantText,
} from "./agent-loop-utils";
import type { BashLike } from "./bash-like";
import { dispatchAwaitableClientTool } from "./client-tool-dispatch";
import { clientToolWaitMs } from "./client-tool-wait";
import { applyActualUsageToContextDebug, type ContextAssemblyResult } from "./context-assembly";
import {
	candidatesRenderSenderMetadata,
	getCandidateConfirmedWatermark,
	segmentConfirmedMessages,
} from "./delegation-segments";
import {
	areTurnToolOutcomesKnown,
	type ExternalTurnAssembleCaller,
	type ExternalTurnHook,
	type ExternalTurnHookInput,
	type ExternalTurnRunResult,
	externalFailureNext,
	externalTurnLoopEnd,
	hasUnknownToolOutcomeSince,
} from "./external-turn-runner";
import type { ExternalWakeBuildInput } from "./external-wake-builder";
import { takeOverExternalWakeContinuation } from "./external-wake-continuation";
import { trackFilePath } from "./file-thread-tracker";
import { reportFriction } from "./friction";
import { describeHeldDeletions } from "./held-deletions";
import { clearStagedInlineMedia, takeStagedInlineMedia } from "./inline-media-staging.js";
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
import { createRelayBackend } from "./relay-backend";
import { reconcileRelayedClientResults } from "./relay-client-reconcile";
import { type EligibleHost, resolveTopologyRole } from "./relay-router";
import {
	consumedRelayRouteKeys,
	createRelayStream$,
	getRelayAttemptInfo,
	getRelayRouteOutcomes,
	type RelayMetadataRef,
	recordRemoteRouteOutcomes,
	relayHostRouteKey,
	servedRelayRouteKey,
} from "./relay-stream$";
import { resolveRequestFallback } from "./resolve-request-fallback";
import {
	describeChainReset,
	formatRouteFailureChain,
	type RouteFailureStep,
} from "./route-failure-chain";
import { parseModelHint } from "./routing-preferences";
import { projectLiveToolResult } from "./row-projection";
import { observableToAsyncIterable } from "./rx-async-iterable";
import { fromAbortSignal } from "./rx-utils";
import { logSlowStep } from "./slow-step";
import { arePromptSourcesCurrent, type PromptSources } from "./stable-prefix";
import { createSummaryFailoverBackend } from "./summary-failover";
import { hostOperatorUserId } from "./task-ownership";
import {
	resolveThinkToolChoice,
	THINK_FORCE_SCAN_LIMIT,
	THINK_TOOL_DEFINITION,
	THINK_TOOL_FORCE_AFTER,
} from "./think-tool-force";
import { threadReader } from "./thread-identity";
import {
	type ClientResultOutcome,
	ToolCallDispatcher,
	type ToolDispatchResult,
} from "./tool-call-dispatcher";
import { attachPricingSource, resolveTurnCost } from "./turn-pricing";
import type { AgentLoopConfig, AgentLoopResult, AgentLoopState } from "./types";
import { isClientToolCallRequest, isDeferredToolResult } from "./types";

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

export type { BashLike } from "./bash-like";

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
 * A relayed client tool result. `sessionPersisted` marks a result whose synced
 * `tool_result` row the session host already wrote, so the producer pairs it
 * into the live frame without inserting a second row (#673).
 */
type RelayedClientToolResult = ToolExecutionResult & { sessionPersisted?: boolean };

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

/** A precommitted `think` call: no dispatch happens, the round answers it inline. */
const THINK_PRECOMMIT = Symbol("think-precommit");
type TimedPrecommit = { dispatch: ToolDispatchResult; durationMs: number };
/** S5f: a resumed redirect carried into the first resolution's external branch. */
type BranchStart = {
	redirected: boolean;
	redirectedFrom: string | null;
	excludedSite: string | null;
	/** #1085 piece 14d (R-ET38): the external turn continues a failed native turn. */
	continuationCue?: string;
};

/** #1085 piece 14d (R-ET38): the cue a continuing external turn's prompt carries. */
const EXTERNAL_CONTINUATION_CUE =
	"The previous attempt at this work stopped partway because its model route failed. The completed steps are in the session above; continue the work from there without repeating them.";

/** #1085 piece 14d: mode switches one run may make, so turn modes never ping-pong. */
const MAX_TURN_MODE_SWITCHES = 1;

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
				// A named row moves an unnamed one with its ID to another call in cold assembly (#896).
				const moves = typeof named === "string" && (counted.get(callId) ?? 0) > 0;
				if (
					before === null ||
					moves ||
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
		// Marked as a loop's turn, not inferred from its tools (S5b, R-ET20).
		this.requirements = markAgentLoop(
			deriveCapabilityRequirements(this.ctx.db, this.config.threadId, hasTools),
			this.config.noTools === true,
		);
		// §5.4: a model hint of the form `logical_model@RouteId` hard-pins the route
		// (failover + substitution disabled). §5.3: an unpinned call resolves
		// thread-sticky, reusing the thread's last ok route while it is warm+eligible.
		const { logicalModel: hintedModel, pin } = parseModelHint(this.config.modelId);
		const waitBudgetMs = Math.min(this.inferenceTimeoutMs, MAX_MODEL_RECONNECT_WAIT_MS);
		// #1085 S5d: only a run's first resolution may ask for a whole turn, and only
		// when the caller's hook admits one. Consumed here, so a changed hint, an inline
		// substitute or a failover walk never carries it.
		const hook = this.config.externalTurn;
		const mayAsk = this.externalTurnPending && this.config.noTools !== true;
		// S5f: a restarted task or aux run first resumes the record it left, whatever its
		// first resolution would pick. No hook, no seam or no record: exactly as before.
		let carried: BranchStart | undefined;
		if (mayAsk && hook?.resume !== undefined) {
			let resumed: Awaited<ReturnType<NonNullable<ExternalTurnHook["resume"]>>>;
			try {
				resumed = await hook.resume();
			} catch (error) {
				// As a throw from run: a wake may be live, so no native turn and no rerun.
				this.ctx.logger.error("[agent-loop] external turn resume threw; run ended", {
					threadId: this.config.threadId,
					errorName: error instanceof Error ? error.name : typeof error,
				});
				this.externalTurnPending = false;
				this.externalTurnEnded = true;
				const end = {
					outcome: "aborted" as const,
					error: "External turn could not be run; it may have run on the route host",
					abortReason: "external turn threw",
					mayHaveRun: true as const,
				};
				return { kind: "error", error: end.error, endRun: end };
			}
			if (resumed !== null) {
				const { routeSiteId: resumedSite, ...outcome } = resumed;
				if (outcome.kind === "redirect") {
					this.externalTurnOutcome = outcome;
					if (outcome.routeId !== null) this.failedRouteIds.add(outcome.routeId);
					carried = {
						redirected: true,
						redirectedFrom: outcome.take,
						excludedSite: outcome.routeId === null ? (resumedSite ?? null) : null,
					};
				} else if (outcome.kind !== "stale") {
					this.externalTurnOutcome = outcome;
					this.externalTurnPending = false;
					this.externalTurnEnded = true;
					const end = externalTurnLoopEnd(outcome);
					return {
						kind: "error",
						error: end.error ?? `external turn ${outcome.kind}`,
						endRun: end,
					};
				}
				// A resumed stale goes on as a fresh run: the next attempt rebuilds it once.
			}
		}
		const wholeTurn = mayAsk && hook?.admits() === true;
		this.externalTurnPending = false;
		let waitAborted = await this.resolveAndWait(hintedModel, pin, wholeTurn, waitBudgetMs);
		if (wholeTurn && hook !== undefined && !waitAborted) {
			const branch = await this.branchExternalTurn(hook, hintedModel, pin, waitBudgetMs, carried);
			if (branch.ended) {
				this.externalTurnEnded = true;
				return branch.ended;
			}
			waitAborted = branch.waitAborted;
		}
		// An abort during or after a whole-turn resolution, or while a redirect came back,
		// ends the run: an external pick must never reach prepareFrame or runTurn.
		if (wholeTurn && (waitAborted || this.aborted || this.config.abortSignal?.aborted === true)) {
			return { kind: "error", error: "Model resolution aborted", aborted: true };
		}
		// resolveAndWait always sets it; the guard restores the narrowing lost across the calls.
		if (this.lastModelResolution === null) {
			return { kind: "error", error: "Model resolution produced no result" };
		}
		const unresolved = this.lastModelResolution;
		if (unresolved.kind === "error" && unresolved.reason === "transient-unavailable") {
			if (waitAborted) {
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
	 * A cold assembly with parts for an external turn, from the inputs a native cold
	 * assembly of `resolution` would use, writing no loop, cache or database state
	 * (#1085 S5d). `nowMs` is the one instant the assembly was annotated with.
	 */
	protected assembleExternalContext(_resolution: BoundPreparedFrame["resolution"]): {
		assembled: ContextAssemblyResult;
		nowMs: number;
		tools: ToolDefinition[] | undefined;
	} {
		throw new Error("external turn assembly is not supported by this loop");
	}

	/**
	 * Where the session's frozen prompt was read (R-ET78): the satellite ref and `cwd`
	 * of the connection that declared it (`frozenSessionPromptConnectionId`), never the
	 * tool-routing connection. Undefined without a frozen prompt or its source
	 * connection; the wake is then refused as `invalid` rather than given an invented origin.
	 */
	protected projectInstructionsOrigin(): { satellite: string; directory: string } | undefined {
		const source = this.config.frozenSessionPromptConnectionId;
		if (!this.config.frozenSessionPrompt || source === undefined) return undefined;
		return findClientSessionOriginByConnectionId(this.ctx.db, source) ?? undefined;
	}

	/** The hook's `assemble`: the builder input for one external attempt (#1085 S5d). */
	private externalWakeInput(
		res: ExternalTurnHookInput["resolution"],
		routeId: string | null,
		routeSiteId: string,
		caller: ExternalTurnAssembleCaller,
		continuationCue?: string,
	): ExternalWakeBuildInput {
		if (routeId === null) throw new Error("external turn: the resolved route has no RouteId");
		const { assembled, nowMs, tools } = this.assembleExternalContext(res);
		const agentId = threadReader(this.ctx.db, this.config.threadId).agentId;
		const effort = (res as { effort?: unknown }).effort;
		return {
			...caller,
			assembled,
			threadId: this.config.threadId,
			model: this.logicalModelOf(res) ?? res.modelId,
			routeId,
			routeHostSiteId: routeSiteId,
			thinkingLevel: isReasoningEffortLevel(effort) ? effort : caller.thinkingLevel,
			agent: agentId ? { kind: "aux", id: agentId } : { kind: "main" },
			tools: (tools ?? []).map((t) => ({
				name: t.function.name,
				description: t.function.description,
				parameters: t.function.parameters,
			})),
			...(continuationCue ? { continuationCue } : {}),
			nowMs,
			noHistory: this.config.noHistory === true,
		};
	}

	/** Set by `run()`; consumed by the run's first resolution (#1085 S5d). */
	private externalTurnPending = false;
	/** Set when the run ended through the hook; read by afterRun's summary selection. */
	protected externalTurnEnded = false;

	/**
	 * The model whose backend runs this run's summary and memory extraction. After a run
	 * that ended through an external turn this is the thread's requested model, resolved
	 * afresh by the normal selection, never the run's external backend ID (#1085 S5d).
	 */
	protected summaryModelId(): string {
		if (this.externalTurnEnded) return parseModelHint(this.config.modelId).logicalModel ?? "";
		return getResolvedModelId(this.lastModelResolution, this.config.modelId ?? "");
	}
	/**
	 * The external outcome of this run's hook, or null when the run never reached it.
	 * The caller marks its `take` (or retires the owner's records) in the transaction
	 * that ends the run; on `released` it touches nothing. A redirect followed by a
	 * native run leaves the redirect here, whose `take` is still the caller's to mark.
	 */
	externalTurnOutcome: ExternalTurnRunResult | null = null;

	/** One resolution plus its transient-unavailable wait; true when the wait was aborted. */
	private async resolveAndWait(
		hintedModel: ReturnType<typeof parseModelHint>["logicalModel"],
		pin: ReturnType<typeof parseModelHint>["pin"],
		wholeTurn: boolean,
		waitBudgetMs: number,
	): Promise<boolean> {
		const requirements = wholeTurn ? { ...this.requirements, whole_turn: true } : this.requirements;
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
			...(wholeTurn ? { firstResolution: true as const } : {}),
		} as const;
		this.lastModelResolution = resolveModel(
			hintedModel,
			this.modelRouter,
			this.ctx.db,
			this.ctx.siteId,
			requirements,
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
						requirements,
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
		return waitAbort.signal.aborted;
	}

	/**
	 * #1085 S5d (R-ET70, D9-2): the run's first resolution asked for a whole turn. A
	 * native pick continues as today. An external pick whose route host fails the path
	 * gate resolves again without the flag. Otherwise the hook runs the turn and its
	 * outcome ends the run, with no model request. One redirect resolves once more with
	 * the route excluded (by RouteId, or by route host when the record names none) and
	 * hands `redirectedFrom` to the next external attempt.
	 */
	private async branchExternalTurn(
		hook: ExternalTurnHook,
		hintedModel: ReturnType<typeof parseModelHint>["logicalModel"],
		pin: ReturnType<typeof parseModelHint>["pin"],
		waitBudgetMs: number,
		start?: BranchStart,
	): Promise<{
		ended?: LoopModelResolution & { kind: "error"; error: string };
		waitAborted: boolean;
	}> {
		let redirected = start?.redirected ?? false;
		let redirectedFrom: string | null | undefined = start?.redirectedFrom;
		let excludedSite: string | null = start?.excludedSite ?? null;
		for (;;) {
			const res = this.lastModelResolution;
			if (res === null) return { waitAborted: false };
			if (res.kind === "error" || res.turnMode !== "external") return { waitAborted: false };
			const routeSiteId =
				res.kind === "local" ? this.ctx.siteId : (res.hosts[0]?.site_id ?? this.ctx.siteId);
			if (routeSiteId === excludedSite || !hook.pathSupported(routeSiteId)) {
				return { waitAborted: await this.resolveAndWait(hintedModel, pin, false, waitBudgetMs) };
			}
			const routeId = getResolvedRouteId(res, (id) => this.modelRouter.getRouteId(id));
			// The external turn settles no route health: release a claimed trial slot.
			this.trackClaimedTrial(null);
			let outcome: ExternalTurnRunResult;
			try {
				outcome = await hook.run({
					resolution: res,
					routeId,
					routeSiteId,
					redirected,
					redirectedFrom,
					...(start?.continuationCue ? { continuationCue: start.continuationCue } : {}),
					assemble: (caller) =>
						this.externalWakeInput(res, routeId, routeSiteId, caller, start?.continuationCue),
				});
			} catch (error) {
				// A wake may already be queued: end the run with no retry and no native turn,
				// and leave the send record as it is for a resume. IDs only, never turn text.
				this.ctx.logger.error("[agent-loop] external turn hook threw; run ended", {
					threadId: this.config.threadId,
					routeId,
					routeSiteId,
					redirected,
					errorName: error instanceof Error ? error.name : typeof error,
				});
				const end = {
					outcome: "aborted" as const,
					error: "External turn could not be run; it may have run on the route host",
					abortReason: "external turn threw",
					mayHaveRun: true as const,
				};
				return { ended: { kind: "error", error: end.error, endRun: end }, waitAborted: false };
			}
			this.externalTurnOutcome = outcome;
			if (outcome.kind === "redirect" && !redirected) {
				redirected = true;
				redirectedFrom = outcome.take;
				if (outcome.routeId !== null) this.failedRouteIds.add(outcome.routeId);
				else excludedSite = routeSiteId;
				if (this.aborted || this.config.abortSignal?.aborted === true) return { waitAborted: true };
				if (await this.resolveAndWait(hintedModel, pin, true, waitBudgetMs)) {
					return { waitAborted: true };
				}
				continue;
			}
			// #1085 piece 14d (R-ET33 to R-ET35, R-ET18, R-ET19): the external route failed.
			if (outcome.kind === "failed" && outcome.reason === "failed") {
				const next = externalFailureNext({
					toolOutcomesKnown: areTurnToolOutcomesKnown(
						this.ctx.db,
						this.ctx.siteId,
						this.config.threadId,
						outcome.wakeId,
					),
					switchesUsed: this.turnModeSwitches,
					maxSwitches: MAX_TURN_MODE_SWITCHES,
				});
				if (next === "interrupted" && outcome.wakeId !== null) {
					// R-ET35: a tool call's outcome is unknown, so the work does not continue.
					const interrupted: ExternalTurnRunResult = {
						kind: "interrupted",
						wakeId: outcome.wakeId,
						take: outcome.take,
					};
					this.externalTurnOutcome = interrupted;
					const end = externalTurnLoopEnd(interrupted);
					return {
						ended: { kind: "error", error: end.error ?? "external turn interrupted", endRun: end },
						waitAborted: false,
					};
				}
				if (next === "continue_native") {
					// R-ET34: a new native turn on the next eligible route. The failed prompt is
					// never sent again (R-ET18); what the turn recorded stays in the thread
					// (R-ET19), so the native assembly continues from it. `take` is still marked.
					if (outcome.routeId !== null) this.failedRouteIds.add(outcome.routeId);
					this.turnModeSwitches++;
					this.ctx.logger.warn("[agent-loop] External route failed; continuing natively", {
						threadId: this.config.threadId,
						wakeId: outcome.wakeId,
						routeId: outcome.routeId,
					});
					if (this.aborted || this.config.abortSignal?.aborted === true)
						return { waitAborted: true };
					return { waitAborted: await this.resolveAndWait(hintedModel, pin, false, waitBudgetMs) };
				}
			}
			// M1 (R-ET36): the route host returned the work as a continuation while this run
			// waited. Within the switch budget the run takes it over (consuming the
			// `continuation:<wakeId>` notification, so no second turn starts) and continues
			// natively here, so its caller sees the real outcome. Otherwise it ends quietly and
			// the notification drives the continuing turn.
			if (
				outcome.kind === "continued" &&
				this.turnModeSwitches < MAX_TURN_MODE_SWITCHES &&
				takeOverExternalWakeContinuation(this.ctx.db, this.config.threadId, outcome.wakeId)
			) {
				if (routeId !== null) this.failedRouteIds.add(routeId);
				this.turnModeSwitches++;
				if (this.aborted || this.config.abortSignal?.aborted === true) return { waitAborted: true };
				return { waitAborted: await this.resolveAndWait(hintedModel, pin, false, waitBudgetMs) };
			}
			const end = externalTurnLoopEnd(outcome);
			return {
				ended: { kind: "error", error: end.error ?? `external turn ${outcome.kind}`, endRun: end },
				waitAborted: false,
			};
		}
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
			// #1085 S5d: kind and take only, so no wake text reaches a caller's result.
			...(this.externalTurnOutcome !== null && {
				externalTurn: { kind: this.externalTurnOutcome.kind, take: this.externalTurnOutcome.take },
			}),
			// #1085 piece 14d: an external handoff's end, which a `stop` decision cannot carry.
			...(this.externalHandoffEnd ?? {}),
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
			const consumed = consumedRelayRouteKeys(error, resolution.hosts);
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

		// #1085 piece 14d (R-ET33, R-ET34, R-ET38): at a step boundary the work may continue
		// in a new turn on an external route. Bounded so turn modes never ping-pong.
		const handoff = await this.failOverToExternalTurn();
		if (handoff) return handoff;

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

	/** #1085 piece 14d: turn-mode switches this run made (bounded by MAX_TURN_MODE_SWITCHES). */
	private turnModeSwitches = 0;
	/** #1085 piece 14d: the end of an external turn a failover handed off to, merged into the result. */
	private externalHandoffEnd: Partial<AgentLoopResult> | null = null;
	/** #1085 piece 14d (R-ET35): when this run started; its own tool rows are those since. */
	private runStartedIso = new Date().toISOString();

	/**
	 * #1085 piece 14d (R-ET33, R-ET34, R-ET38): a native route failed at a step boundary
	 * (no model output reached the caller; every earlier tool call's result is stored, since
	 * a round persists its results before the next model call). When the failover walk,
	 * excluding every failed route, lands on a `whole_turn` external route, the work
	 * continues there in a new turn carrying the continuation cue. Null leaves the ordinary
	 * native walk in charge. At most MAX_TURN_MODE_SWITCHES per run: no ping-pong.
	 */
	private async failOverToExternalTurn(): Promise<LoopTurnDecision | null> {
		const hook = this.config.externalTurn;
		if (!hook || this.config.noTools === true) return null;
		if (this.modelCallDeliveredOutput) return null;
		if (this.turnModeSwitches >= MAX_TURN_MODE_SWITCHES) return null;
		const { logicalModel, pin } = parseModelHint(this.config.modelId);
		if (pin !== null || !hook.admits()) return null;
		const resolved = resolveModel(
			this.config.modelId,
			this.modelRouter,
			this.ctx.db,
			this.ctx.siteId,
			{ ...this.requirements, whole_turn: true },
			{
				threadId: this.config.threadId,
				claimTrial: true,
				effort: this.effortRequest(),
				excludeRouteIds: new Set(this.failedRouteIds),
				sameLogicalModelOnly: true,
				atStepBoundary: true,
			},
		);
		if (resolved.kind === "error") return null;
		if (resolved.turnMode !== "external") {
			releaseUntrackedTrial(this.modelRouter, resolved);
			return null;
		}
		// R-ET35: a call of this run whose outcome is unknown keeps the work off an external
		// route. The next eligible route is external, so the run ends interrupted; no request
		// is sent to any route.
		if (hasUnknownToolOutcomeSince(this.ctx.db, this.config.threadId, this.runStartedIso)) {
			releaseUntrackedTrial(this.modelRouter, resolved);
			this.externalTurnEnded = true;
			this.externalHandoffEnd = {
				error: "Turn interrupted: a tool call's outcome is unknown, so the work does not continue",
				abortReason: "turn interrupted",
				mayHaveRun: true as const,
			};
			return { action: "stop", outcome: "aborted", reason: "turn interrupted" };
		}
		this.turnModeSwitches++;
		this.lastModelResolution = resolved;
		this.trackClaimedTrial(resolved);
		const branch = await this.branchExternalTurn(hook, logicalModel, pin, 0, {
			redirected: false,
			redirectedFrom: null,
			excludedSite: null,
			continuationCue: EXTERNAL_CONTINUATION_CUE,
		});
		if (!branch.ended) return null;
		this.externalTurnEnded = true;
		const end = branch.ended.endRun;
		// A `stop` decision carries only outcome and reason: keep the rest for the result.
		this.externalHandoffEnd = {
			...(end?.error !== undefined && { error: end.error }),
			...(end?.abortReason !== undefined && { abortReason: end.abortReason }),
			...(end?.mayHaveRun === true && { mayHaveRun: true as const }),
		};
		return {
			action: "stop",
			outcome: end?.outcome ?? "model-failed",
			reason: end?.abortReason ?? end?.error ?? "external continuation",
		};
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

			// #559: no blind heartbeat timer here. The inactivity watchdog is
			// fed by real progress — Yard lifecycle events and nested aux turns
			// report through ToolContext.onActivity, relay retries and client
			// results report below. A tool that reports nothing is bounded by
			// that watchdog: when it aborts the loop, the dispatch is released
			// here even if the tool ignores the signal, so the thread lock
			// never stays held forever.
			const resolution = await this.toolDispatcher.resolve(toolCall, {
				start: async () => {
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
					return (
						early?.dispatch ??
						(await this.raceToolAgainstAbort(
							this.executeToolCall(toolCall, context.active()),
							toolCall.name,
						))
					);
				},
				redispatch: () =>
					this.raceToolAgainstAbort(
						this.executeToolCall(toolCall, context.active()),
						toolCall.name,
					),
				aborted$: () => this.aborted$,
				isAborted: () => this.aborted,
				duringRelayWait: async (wait) => {
					const previousRelayState = this.enterPhaseOverlay("RELAY_WAIT");
					try {
						return await wait();
					} finally {
						this.restorePhase(previousRelayState);
					}
				},
			});
			if (resolution.kind === "client") {
				deferred.push({ toolCall, value: resolution.request });
				continue;
			}
			const {
				content: resultContent,
				exitCode,
				mcpApp: mcpAppBinding,
				mcpCalls: mcpCallRecords,
				metadata: toolMetadata,
				deferred: deferredPlaceholder,
			} = resolution;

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
		// Error/routing-error signature chains are recorded by the base loop's
		// recordToolErrorSignatures before this hook runs (on pre-offload content,
		// matching prior behavior). Here we only offload large results and append
		// durations.
		for (const result of batch.results) {
			await this.toolDispatcher.finishResult(result.toolCall, result.result);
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
			const { messageId, content } = this.toolDispatcher.persistToolResultRow(toolCall, result, {
				modelId: frame.resolution.modelId,
				callMessage: this.toolCallMessageId,
			});
			this.broadcastMessage(messageId);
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
				// #547: a `boundless_*` call runs only on the satellite its `target`
				// names; an unknown/offline target is the tool result, never a
				// fallback to another session. #673: a satellite held here but bound
				// to another thread is reached through its own connection.
				const route = this.toolDispatcher.routeClientInline(toolCall, {
					connectionId: this.config.connectionId,
				});
				if (route.kind === "error") {
					batch.results.push({
						toolCall,
						result: { content: route.content, exitCode: 1, durationMs: 0 },
					});
					continue;
				}
				if (route.kind === "copy") {
					const copied = await dispatchAwaitableClientTool({
						db: this.ctx.db,
						eventBus: this.ctx.eventBus,
						siteId: this.ctx.siteId,
						threadId: this.config.threadId,
						toolName: toolCall.name,
						args: toolCall.input,
						originCallId: toolCall.id,
						connectionId: this.config.connectionId,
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
				if (route.kind === "local") {
					const { connectionId } = route;
					// Interactive loops stop and let the result wake the thread. A
					// scheduler firing must keep its loop and lease until the answer.
					if (this.config.taskId !== undefined) {
						batch.results.push({
							toolCall,
							result: await this.awaitScheduledClientTool(toolCall, connectionId),
						});
						continue;
					}
					stillDeferred.push(pending);
					const entryId = enqueueClientToolCall(
						this.ctx.db,
						this.config.threadId,
						{
							call_id: toolCall.id,
							tool_name: toolCall.name,
							arguments: toolCall.input,
						},
						connectionId,
						{ inlineOwned: false, callMessage: this.toolCallMessageId },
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
					continue;
				}

				if (route.kind === "none") {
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
					route.host,
					clientToolWaitMs(toolCall.input),
				);
				if (route.ref !== undefined) {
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

	/**
	 * A task loop's client call (#1089): the dispatcher waits on it inline under
	 * the model's call ID. The wait ends on this loop's abort, cancel() included.
	 */
	private async awaitScheduledClientTool(
		toolCall: ParsedToolCall,
		connectionId: string,
	): Promise<RelayedClientToolResult> {
		const stop = new AbortController();
		const sub = this.aborted$.subscribe(() => stop.abort());
		try {
			return await this.toolDispatcher.awaitClientInline(toolCall, {
				connectionId,
				signal: stop.signal,
				callMessage: this.toolCallMessageId,
			});
		} finally {
			sub.unsubscribe();
		}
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
	 * session and wait for its result (R-UD5/R-UD8/R-UD12), through the
	 * dispatcher (#1089) with this loop's abort, RELAY_WAIT phase and watchdog.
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
		return this.toolDispatcher.relayClientTool(toolCall, sessionHost, {
			callMessage: this.toolCallMessageId,
			sessionWaitMs,
			defaultTimeoutMs: this.inferenceTimeoutMs,
			aborted$: this.aborted$,
			isAborted: () => this.aborted,
			duringWait: async (wait) => {
				const previousRelayState = this.enterPhaseOverlay("RELAY_WAIT");
				try {
					return await wait();
				} finally {
					this.restorePhase(previousRelayState);
				}
			},
			onActivity: () => this.reportActivity(),
			resultWait$: (awaitId, timeoutMs, aborted$) =>
				this.createClientResultWait$(awaitId, timeoutMs, aborted$),
		});
	}

	/** The relayed client_result wait; the dispatcher owns it (tests replace it here). */
	private createClientResultWait$(
		outboxEntryId: string,
		timeoutMs: number,
		aborted$: Observable<unknown>,
	): Observable<ClientResultOutcome | null> {
		return this.toolDispatcher.clientResultWait$(outboxEntryId, timeoutMs, aborted$);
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
		this.externalTurnPending = true;
		this.externalTurnOutcome = null;
		this.externalTurnEnded = false;
		this.turnModeSwitches = 0;
		this.externalHandoffEnd = null;
		this.runStartedIso = new Date().toISOString();
		return super.run();
	}

	/** Broadcast a persisted message to WS clients without re-triggering the agent loop. */
	private broadcastMessage(
		messageId: string,
		turnMessages?: EventMap["message:broadcast"]["turn_messages"],
	): void {
		const message = findMessageById(this.ctx.db, messageId);
		if (message) {
			this.ctx.eventBus.emit("message:broadcast", {
				message: message as EventMap["message:broadcast"]["message"],
				thread_id: this.config.threadId,
				...(turnMessages && { turn_messages: turnMessages }),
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
		this.broadcastMessage(id, this.config.turnMessages?.());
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
		resolution: Pick<Extract<ModelResolution, { kind: "remote" }>, "hosts" | "modelId">,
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
		return createSummaryFailoverBackend(
			{
				db: this.ctx.db,
				siteId: this.ctx.siteId,
				logger: this.ctx.logger,
				modelRouter: this.modelRouter,
				localFailover: false,
				createRelay: (route, ref) => this.createSummaryRelay(route, ref),
			},
			modelId,
			{ kind: "remote", hosts, modelId },
			{ relay, ref: servedRef },
		);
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

	/** One dispatcher per loop; it reads this loop's state on every call (#1089). */
	private readonly toolDispatcher = new ToolCallDispatcher({
		ctx: () => this.ctx,
		sandbox: () => this.sandbox,
		config: () => this.config,
		currentTurnId: () => this.currentTurnId,
	});

	/** Execute a tool call via platform tools or sandbox. Returns relay request for remote MCP tools or client tool call request. */
	private async executeToolCall(
		toolCall: ParsedToolCall,
		parentCtx?: Context,
	): Promise<ToolDispatchResult> {
		return this.toolDispatcher.dispatch(toolCall, { parentCtx, signal: this.config.abortSignal });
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
