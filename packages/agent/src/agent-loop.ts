import {
	DEFAULT_MODEL_HINT,
	isThreadRowCountUnchanged,
	listLiveMessageDeltaByThreadSince,
	readThreadHistoryMark,
	resolveEffectiveModelHint,
	resolveModelPromptAdditionText,
} from "@bound/core";
import type { ContentBlock, LLMMessage } from "@bound/llm";
import type { ContextDebugInfo, ContextSection } from "@bound/shared";
import { composeModelSystemPromptSuffix, countContentTokens, formatError } from "@bound/shared";
import { context, SpanStatusCode, trace } from "@opentelemetry/api";
import {
	acquireSummaryBackendWithFallback,
	convertDeltaMessages,
	deltaRequiresColdReassembly,
	hasOrphanedToolCall,
	refreshModelHintAtTurnBoundary,
} from "./agent-loop-utils";
import { loadAgentName } from "./agent-name";
import {
	acceptableDeliveryEdits,
	mergeProjectedDeliveries,
	type ProjectedDeliveries,
} from "./background-delivery";
import { BoundAgentLoop, type BoundPreparedFrame } from "./bound-agent-loop";
import {
	buildCacheMarkers,
	coldPathPlaceCacheMarker,
	maybePlaceCacheMarker,
	refreshInnerLoopRollingMarker,
} from "./cache-marker";
import { CACHE_TTL } from "./cache-prediction";
import {
	type CachedTurnState,
	computeToolFingerprint,
	type WarmStateKey,
	warmStateStaleReason,
} from "./cached-turn-state";
import {
	type AssemblyClock,
	assembleContext,
	buildAssemblyTiming,
	buildVolatileContext,
	type ContextAssemblyPhaseTimings,
	type ContextParams,
	computeBaseTruncationTarget,
	computeVolatileTailSection,
	frozenClock,
	loadPersona,
	realTimeClock,
	rebuildWarmSections,
	type VaryingTailInput,
} from "./context-assembly";
import { fileReadScopeKey } from "./file-access";
import { resolveAdaptiveTruncationTarget } from "./inflation-ratio";
import { getMessageSourceId } from "./source-locator";
import { arePromptSourcesCurrent, sharedStableSubsectionCache } from "./stable-prefix";
import { extractAssistantSeedText, extractSummaryAndMemories } from "./summary-extraction";
import { hostOperatorUserId } from "./task-ownership";
import { isTaskWakeupLLMMessage } from "./task-wakeup";
import { compactStoredMessagesInPlace, computeRecentWindow } from "./warm-compaction";
import { buildWarmReductionReport, substituteWarmDelta } from "./warm-reduction";

const FAST_TOKEN_APPROX_THRESHOLD = 32_000;

/**
 * Cheap token count for content that may be pathologically slow under
 * tiktoken. Falls back to a 4-char-per-token approximation when content
 * exceeds {@link FAST_TOKEN_APPROX_THRESHOLD}; uses real tiktoken
 * otherwise for fidelity.
 *
 * The approximation matches tiktoken's typical 3.5–4 chars/token on
 * diverse English content within ±15%; under-estimates on highly
 * repetitive content (where tiktoken can produce ~1 token/char) but
 * that mismatch is acceptable for per-turn debug accounting and avoids
 * the worst-case hang.
 */
function fastApproxContentTokens(content: string | ContentBlock[]): number {
	if (typeof content === "string") {
		if (content.length > FAST_TOKEN_APPROX_THRESHOLD) {
			return Math.ceil(content.length / 4);
		}
		return countContentTokens(content);
	}
	let sum = 0;
	for (const block of content) {
		const blockJson = JSON.stringify(block);
		if (blockJson.length > FAST_TOKEN_APPROX_THRESHOLD) {
			sum += Math.ceil(blockJson.length / 4);
		} else {
			sum += countContentTokens([block]);
		}
	}
	return sum;
}

/** Per-message token estimator passed to `coldPathPlaceCacheMarker`. */
function estimateMessageTokens(msg: import("@bound/llm").LLMMessage): number {
	return fastApproxContentTokens(msg.content);
}

/** Lazily get the tracer to ensure tests can register their provider first */
function getTracer() {
	return trace.getTracer("bound.agent-loop");
}

export class MainAgentLoop extends BoundAgentLoop {
	protected _visionAdvisoryEmitted?: Set<string>;

	/** Every tail input that holds for the run; cold, warm and refresh builds all spread it. */
	private readonly tailInput: VaryingTailInput = {
		db: this.ctx.db,
		threadId: this.config.threadId,
		taskId: this.config.taskId,
		taskType: this.config.taskType,
		userId: this.config.userId,
		siteId: this.ctx.siteId,
		hostName: this.ctx.hostName,
		noHistory: this.config.noHistory,
		platformInstructions: this.config.platformInstructions,
		systemPromptAddition: this.config.systemPromptAddition,
	};

	/** Source of "now" for every frame and tail this loop builds (invariant #24). */
	protected assemblyClock: AssemblyClock = realTimeClock();

	/**
	 * Accessor for this thread's cached turn state. Lives in ctx.turnStateStore
	 * so it survives MainAgentLoop instance teardown (e.g. across client-tool
	 * defer/wakeup cycles). Previously an instance field, which meant every
	 * fresh MainAgentLoop started cold regardless of upstream cache liveness.
	 */
	private getCachedTurnState(): CachedTurnState | undefined {
		return this.ctx.turnStateStore?.get(this.config.threadId) as CachedTurnState | undefined;
	}

	private setCachedTurnState(state: CachedTurnState): void {
		if (this.ctx.turnStateStore) {
			this.ctx.turnStateStore.set(this.config.threadId, state);
		}
	}

	private clearCachedTurnState(): void {
		this.ctx.turnStateStore?.delete(this.config.threadId);
	}

	/**
	 * Inner-loop volatile-tail refresh.
	 *
	 * Cold-path entry (assembleContext) and warm-path entry both produce a
	 * developer-role volatile-tail message inserted into llmMessages. The
	 * inner `while (continueLoop)` loop then appends tool_call/tool_result
	 * pairs after each LLM response, but does NOT rebuild the volatile
	 * content. Across multi-call inner-loop runs, the tail's snapshot ages
	 * relative to the agent's own state mutations (memorize, file writes,
	 * applied advisories, purges, etc.), and the next LLM call reads the
	 * stale snapshot. (Observed in production: the agent kept re-stating
	 * a stale file-deletion request on every inner-loop turn even after
	 * its own tool calls had already deleted the row.)
	 *
	 * The recorded `context_debug.totalEstimated` and section breakdown
	 * suffer the same staleness: every inner-loop turn writes the cold-
	 * frame estimate while `actualTotalTokens` climbs with each appended
	 * tool roundtrip. The mismatch poisons the per-thread inflation EMA
	 * (see resolveAdaptiveTruncationRatio) and drives the adaptive ratio
	 * down for no real reason.
	 *
	 * This helper rebuilds the varying volatile tail and refreshes
	 * `lastContextDebug.{totalEstimated,sections}` to reflect the current
	 * wire payload. The tail object is moved to the end of the list, after
	 * the tool rounds appended since it was built. Stable prefix sections
	 * (system, skill-context, volatile-prefix, tools) are preserved unchanged.
	 *
	 * Called from the top of each inner-loop iteration after the first
	 * (turnCount > 1), no-history runs included. The first iteration uses the
	 * cold/warm-path snapshot directly. A frame assembled under budget pressure
	 * keeps its reduced caps.
	 */
	private refreshVolatileTailForNextTurn(
		llmMessages: import("@bound/llm").LLMMessage[],
		relayInfo:
			{ remoteHost: string; localHost: string; model: string; provider: string } | undefined,
		resolvedModelForDebug: string | undefined,
		budgetPressure: boolean,
	): void {
		const freshVol = buildVolatileContext({
			...this.tailInput,
			currentModel: resolvedModelForDebug,
			relayInfo,
			assistantMessageText: extractAssistantSeedText(llmMessages),
			budgetPressure,
			nowMs: this.assemblyClock.nowMs(),
		});

		// Replace the tail by identity, never by role or position. Other developer
		// messages must survive: telescope markers and purge stubs at the head are
		// cached prefix bytes, and loop-guard warnings stay where they were pushed.
		// The tool round just appended sits after the old tail, and the bridge
		// emits a developer message followed by history where it is (#1066), so
		// the fresh tail moves to the end: its changing bytes stay after every
		// cached byte, and it appears once.
		const freshTail: LLMMessage = { role: "developer", content: freshVol.varyingContent };
		const oldTailIdx = this.currentTail ? llmMessages.indexOf(this.currentTail) : -1;
		if (oldTailIdx >= 0) llmMessages.splice(oldTailIdx, 1);
		const tailDevIdx = llmMessages.push(freshTail) - 1;
		this.currentTail = freshTail;
		this.frameSources = { ...this.frameSources, tail: freshVol.varyingSources };

		if (!this.lastContextDebug) return;

		// Recompute history. Excludes cache markers AND the dev tail
		// wherever it sits — the dev's tokens are accounted for under
		// volatile-tail below. Uses the cheap-on-pathological-content
		// helper because tool_result payloads can occasionally be near
		// the offload threshold (50k chars), and tiktoken's BPE has
		// pathological O(n²)-ish behavior on highly-repetitive content
		// (e.g. mostly-whitespace tool dumps). The character-based
		// fallback caps refresh latency at O(n) regardless of content
		// shape; accuracy stays ±15% for typical diverse content.
		let userTokens = 0;
		let assistantTokens = 0;
		let toolResultTokens = 0;
		let wakeupTokens = 0;
		for (let i = 0; i < llmMessages.length; i++) {
			const m = llmMessages[i];
			if (m.role === "cache") continue;
			// #748: a scheduler wakeup is a developer row but carries the folded
			// event payload; count it. The dev tail is accounted below.
			if (m.role === "developer") {
				if (i !== tailDevIdx && isTaskWakeupLLMMessage(m)) {
					wakeupTokens += fastApproxContentTokens(m.content);
				}
				continue;
			}
			const tokens = fastApproxContentTokens(m.content);
			if (m.role === "user") userTokens += tokens;
			else if (m.role === "assistant" || m.role === "tool_call") assistantTokens += tokens;
			else if (m.role === "tool_result") toolResultTokens += tokens;
		}

		const historyChildren: ContextSection[] = [];
		if (userTokens > 0) historyChildren.push({ name: "user", tokens: userTokens });
		if (assistantTokens > 0) historyChildren.push({ name: "assistant", tokens: assistantTokens });
		if (toolResultTokens > 0)
			historyChildren.push({ name: "tool_result", tokens: toolResultTokens });
		if (wakeupTokens > 0) historyChildren.push({ name: "task-wakeup", tokens: wakeupTokens });
		const historyTokens = userTokens + assistantTokens + toolResultTokens + wakeupTokens;

		// Volatile-tail subsection: shared with cold-path and warm-rebuild
		// via computeVolatileTailSection (memory + task-digest +
		// volatile-other under a parent). When the rebuild yields a null
		// tail (varyingTokenEstimate is 0), preserve the existing section
		// shape to avoid spurious churn in the recorded debug breakdown.
		const tailSection = computeVolatileTailSection(freshVol);

		const newSections = this.lastContextDebug.sections.map((s) => {
			if (s.name === "history") {
				return {
					name: "history",
					tokens: historyTokens,
					children: historyChildren.length > 0 ? historyChildren : undefined,
				};
			}
			if (s.name === "volatile-tail" && tailSection) {
				return tailSection;
			}
			return s;
		});

		const newTotalEstimated = newSections.reduce((sum, s) => sum + s.tokens, 0);

		this.lastContextDebug = {
			...this.lastContextDebug,
			totalEstimated: newTotalEstimated,
			sections: newSections,
		};
	}

	protected override async afterRun(): Promise<void> {
		await super.afterRun();

		const turnModelId = this.summaryModelId();
		const defaultModelId = this.modelRouter.getDefaultId();
		const extractionBackend = acquireSummaryBackendWithFallback(
			turnModelId,
			defaultModelId,
			this.modelRouter.listBackends().map((backend) => backend.id),
			(modelId) => this.acquireSummaryBackend(modelId),
		);
		if (extractionBackend) {
			extractSummaryAndMemories(
				this.ctx.db,
				this.config.threadId,
				extractionBackend,
				this.ctx.siteId,
			)
				.then((result) => {
					// #480: extraction reports ordinary failures as `{ok:false}`
					// (recorded as a retryable failure in summary_coverage); a
					// bare `.catch` never saw them.
					if (!result.ok) {
						this.ctx.logger.warn("Summary/memory extraction failed", {
							threadId: this.config.threadId,
							error: formatError(result.error),
						});
					}
				})
				.catch((err) => {
					this.ctx.logger.warn("Summary/memory extraction failed", {
						threadId: this.config.threadId,
						error: formatError(err),
					});
				});
		} else {
			this.ctx.logger.info("Skipping summary extraction \u2014 model unresolvable cluster-wide", {
				threadId: this.config.threadId,
				summaryModelId: turnModelId || defaultModelId,
			});
		}
	}

	/** Set once this run has folded its event wakeup (#748); a rebuild never re-folds. */
	private eventWakeupFolded = false;

	/**
	 * #748: an event firing folds its intake here, after the rest of the turn is
	 * assembled. The room left for the wakeup is the turn's truncation target
	 * (window minus output reserve, inflation-adjusted, clamped to the
	 * safety-margined budget) minus everything already assembled: stable system
	 * prompt, tool schemas, history after normal reduction, and the varying
	 * tail. The fold persists the wakeup row; the frame is then re-assembled so
	 * the turn carries it. Assembly stays pure: the fold is a DB write between
	 * two assemblies, not a side effect inside one.
	 */
	protected override async prepareFrame(input: {
		resolution: BoundPreparedFrame["resolution"];
	}): Promise<Omit<BoundPreparedFrame, "resolution">> {
		const frame = await this.assembleFrame(input);
		const wakeup = this.config.eventWakeup;
		if (!wakeup || this.eventWakeupFolded) return frame;
		this.eventWakeupFolded = true;
		const debug = frame.assembled.debug;
		const target = Math.min(
			frame.truncationTargetTokens,
			debug.effectiveBudget ?? frame.truncationTargetTokens,
		);
		const { folded } = wakeup.fold(Math.max(0, target - debug.totalEstimated));
		this.ctx.logger.info("[agent-loop] Event wakeup folded", {
			threadId: this.config.threadId,
			folded,
			roomTokens: target - debug.totalEstimated,
		});
		this.clearCachedTurnState();
		return this.assembleFrame(input);
	}

	private async assembleFrame(input: {
		resolution: BoundPreparedFrame["resolution"];
	}): Promise<Omit<BoundPreparedFrame, "resolution">> {
		const resolution = input.resolution;
		const {
			relayInfo,
			resolvedCaps,
			cacheMarkerCaps,
			contextWindow,
			mergedTools,
			toolTokenEstimate,
			resolvedModelForDebug,
			maxOutputTokens,
		} = this.prepareSharedFrameInputs(resolution);
		const cacheTtl = CACHE_TTL;
		const baseTruncationTarget = computeBaseTruncationTarget(contextWindow, maxOutputTokens);
		const { target: truncationTargetTokens, inflation: measuredInflation } =
			resolveAdaptiveTruncationTarget(this.ctx.db, this.config.threadId, baseTruncationTarget);
		// Scaling factor for the physical `recentHardCeiling` (see context-assembly.ts
		// comment at its use site): 1 / measuredInflation, clamped to ≤ 1 so an
		// over-counting estimator (inflation < 1.0) never loosens the ceiling.
		// Defaults to 1 (no tightening) on cold-start threads with no EMA yet.
		const recentHardCeilingDeflator =
			measuredInflation !== null ? Math.min(1, 1 / Math.max(1.0, measuredInflation)) : 1;
		// Fingerprint the merged set the model actually receives — registry
		// (built-ins + native agent tools) + client + platform + config extras —
		// not the partial config.tools slice. Otherwise client/registry tool
		// changes go undetected while the warm/cold decision keys off a set that
		// doesn't match what was sent.
		const currentFingerprint = computeToolFingerprint(mergedTools);
		let cachePathReason: ContextDebugInfo["cachePathReason"];
		// Warm-path eligibility does NOT consult predictCacheState. That heuristic
		// guesses warm/cold from the prior turn's cache-token counts, which is
		// noisy on an active thread: it flipped to "cold" on turns where the
		// provider prefix cache was in fact still warm, discarding usable cached
		// state and forcing an expensive cold rebuild (observed live: 77 such
		// false-cold turns in one thread). The TTL concern it nominally guarded —
		// a thread idle past the prompt-cache lifetime — is already handled, and
		// more precisely, by the turn-state store's own eviction (constructed at
		// 55m, shorter than the 1h upstream cache TTL): an idle thread's state is
		// evicted, so getCachedTurnState returns undefined and the path falls to
		// "no-stored-state" cold. predictCacheState remains for cache-warm-poke.
		const cachedForWarm = this.getCachedTurnState();
		// Everything the cached prompt and message projection were built from,
		// except the message rows, which `history` covers. Edits to synced inputs
		// (persona, agent name, prompt additions) can land from any host.
		// MainAgentLoop never carries a personaOverride (aux loops override
		// prepareFrame), so the main persona and name always apply.
		const currentFrozenSessionPrompt = this.config.frozenSessionPrompt || undefined;
		const systemPromptSuffix = composeModelSystemPromptSuffix(
			this.lastModelResolution?.kind === "local"
				? this.lastModelResolution.systemPromptSuffix
				: undefined,
			resolveModelPromptAdditionText(this.ctx.db, this.logicalModelOf(resolution)),
		);
		const warmKey: WarmStateKey = {
			toolFingerprint: currentFingerprint,
			persona: loadPersona(this.ctx.db),
			agentName: loadAgentName(this.ctx.db),
			frozenSessionPrompt: currentFrozenSessionPrompt,
			systemPromptSuffix: systemPromptSuffix || undefined,
			modelId: resolvedModelForDebug,
			vision: resolvedCaps?.vision,
			readScope: fileReadScopeKey(this.ctx.db, {
				threadId: this.config.threadId,
				taskId: this.config.taskId,
				operatorUserId: hostOperatorUserId(this.ctx.config),
			}),
		};
		// #1099: edits to cached rows are accepted only when each is a fresh background delivery.
		let acceptedDeliveries: import("@bound/shared").Message[] = [];
		const staleReason = this.config.noHistory
			? "no-history"
			: warmStateStaleReason(
					cachedForWarm,
					warmKey,
					(history) => {
						if (!isThreadRowCountUnchanged(this.ctx.db, this.config.threadId, history))
							return false;
						const accepted = acceptableDeliveryEdits(
							this.ctx.db,
							this.config.threadId,
							history,
							cachedForWarm?.projectedDeliveries,
						);
						if (accepted === null) return false;
						acceptedDeliveries = accepted;
						return true;
					},
					(sources) => arePromptSourcesCurrent(this.ctx.db, sources),
				);

		if (staleReason === undefined && cachedForWarm) {
			const assembleContextSpan = getTracer().startSpan("agent-loop.assemble-context", {
				attributes: {
					"context.cache_path": "warm",
					"context.truncation_target_tokens": truncationTargetTokens,
				},
			});
			// Every exit from the warm block ends this span exactly once: bail-outs
			// end it cleanly before the cold span starts; any throw records the
			// exception, marks ERROR, and ends it before propagating.
			let warmSpanEnded = false;
			const endWarmSpan = () => {
				if (warmSpanEnded) return;
				warmSpanEnded = true;
				assembleContextSpan.end();
			};
			try {
				const cached = cachedForWarm;
				// #750: warm-path phase timing, measured in the caller.
				const warmStartedAt = performance.now();
				const history = readThreadHistoryMark(this.ctx.db, this.config.threadId);
				const deltaRows = listLiveMessageDeltaByThreadSince(
					this.ctx.db,
					this.config.threadId,
					cached.history.lastMessageCreatedAt,
				);
				const deltaRequiresCold = deltaRequiresColdReassembly(
					deltaRows,
					cached.messages,
					cached.annotationState,
				);
				const annotationState = cached.annotationState
					? {
							...cached.annotationState,
							toolCallIdToToolUseId: new Map(cached.annotationState.toolCallIdToToolUseId),
							knownToolUseIds: new Set(cached.annotationState.knownToolUseIds),
						}
					: undefined;
				const warmAssemblyNowMs = cached.assemblyNowMs ?? Date.now();
				// #484: warm deltas get the same capability policy cold Stage 5b
				// applies (image→text without vision, file_ref hydration, the
				// per-image and request-wide image caps). Only the DELTA is
				// substituted — carried messages were already projected on an
				// earlier turn and are never re-substituted.
				let deltaProjected: ProjectedDeliveries | null = null;
				const rawDelta = convertDeltaMessages(deltaRows, {
					db: this.ctx.db,
					nowMs: warmAssemblyNowMs,
					taskId: this.config.taskId,
					operatorUserId: hostOperatorUserId(this.ctx.config),
					state: annotationState,
					deliveries: acceptedDeliveries,
					onProjected: (p) => {
						deltaProjected = p;
					},
				});
				// Cold orders a row at or before an already-sent projected result ahead of it.
				const sentThrough = cached.projectedDeliveries?.through;
				const deliverySkew =
					sentThrough !== undefined && deltaRows.some((row) => row.created_at <= sentThrough);
				const { messages: deltaMessages, substituted: deltaSubstituted } = substituteWarmDelta({
					delta: rawDelta,
					carried: cachedForWarm.messages,
					targetCapabilities: resolvedCaps ?? undefined,
					db: this.ctx.db,
					caller: {
						threadId: this.config.threadId,
						taskId: this.config.taskId,
						operatorUserId: hostOperatorUserId(this.ctx.config),
					},
				});
				const storedMessages: import("@bound/llm").LLMMessage[] = [];
				for (let i = 0; i < cached.messages.length; i++) {
					const message = cached.messages[i];
					if (message.role === "cache" && i !== cached.fixedCacheIdx) continue;
					storedMessages.push(message);
				}
				if (storedMessages[storedMessages.length - 1]?.role === "developer") {
					storedMessages.pop();
				}
				storedMessages.push(...deltaMessages);

				if (deltaRequiresCold || deliverySkew) {
					// Both missing and late results require full-history tool-pair repair.
					cachePathReason = deltaRequiresCold
						? deltaRows.some((row) => row.role === "purge")
							? "purge-message"
							: "orphaned-tool-call"
						: "history-changed";
					assembleContextSpan.setAttribute("context.warm_bail_reason", cachePathReason);
					this.clearCachedTurnState();
					endWarmSpan();
				} else if (hasOrphanedToolCall(storedMessages)) {
					cachePathReason = "orphaned-tool-call";
					assembleContextSpan.setAttribute("context.warm_bail_reason", cachePathReason);
					this.clearCachedTurnState();
					endWarmSpan();
				} else {
					const rollingPlacement = maybePlaceCacheMarker(
						storedMessages,
						"rolling",
						cacheMarkerCaps ?? undefined,
					);
					const warmHistoryMs = performance.now() - warmStartedAt;
					const warmVolatileStartedAt = performance.now();
					// Parent the volatile rebuild's helper spans and core reads under the
					// warm assemble-context span, as the cold path does for assembleContext.
					// #885: a frame first built under budget pressure keeps its reduced
					// caps on warm turns, matching the inner-loop refresh.
					const warmBudgetPressure = cached.budgetPressure ?? false;
					const volatileContext = context.with(
						trace.setSpan(context.active(), assembleContextSpan),
						() =>
							buildVolatileContext({
								...this.tailInput,
								currentModel: resolvedModelForDebug,
								relayInfo,
								assistantMessageText: extractAssistantSeedText(storedMessages),
								budgetPressure: warmBudgetPressure,
								nowMs: this.assemblyClock.nowMs(),
							}),
					);
					const warmTail: LLMMessage = {
						role: "developer",
						content: volatileContext.varyingContent,
					};
					storedMessages.push(warmTail);
					const warmVolatileTailMs = performance.now() - warmVolatileStartedAt;
					const warmBudgetStartedAt = performance.now();

					const storedTokens = storedMessages.reduce(
						(sum, msg) => sum + countContentTokens(msg.content),
						0,
					);
					const systemTokens = cached.systemPrompt ? countContentTokens(cached.systemPrompt) : 0;
					let estimatedTotal = storedTokens + systemTokens + toolTokenEstimate;
					const warmEffectiveBudget = truncationTargetTokens;
					let warmCompactionTokensSaved = 0;
					let warmStubbed = 0;
					let warmThinkingStripped = 0;
					if (estimatedTotal > warmEffectiveBudget) {
						const compactionResult = compactStoredMessagesInPlace(storedMessages, {
							recentWindow: computeRecentWindow(contextWindow),
							contextWindow,
							truncationTargetTokens,
							precomputedEstimate: storedTokens,
							// #885: the target covers the whole request, so thinking is
							// stripped until history fits beside the system prompt and tools.
							fixedCostTokens: systemTokens + toolTokenEstimate,
							threadId: this.config.threadId,
						});
						if (compactionResult.compacted) {
							estimatedTotal -= compactionResult.tokensSaved;
							warmCompactionTokensSaved = compactionResult.tokensSaved;
							warmStubbed = compactionResult.stubbedToolResults;
							warmThinkingStripped = compactionResult.thinkingStripped;
						}
					}

					const warmBudgetMs = performance.now() - warmBudgetStartedAt;
					if (estimatedTotal <= warmEffectiveBudget) {
						const fixedIdx = cached.fixedCacheIdx;
						const rollingIdx = storedMessages.length - 2;
						const newCachePositions: number[] = [];
						if (fixedIdx >= 0 && fixedIdx < storedMessages.length) {
							newCachePositions.push(fixedIdx);
						}
						if (rollingIdx !== fixedIdx && rollingIdx >= 0) {
							newCachePositions.push(rollingIdx);
						}
						this.setCachedTurnState({
							...cached,
							messages: [...storedMessages],
							annotationState,
							cacheMessagePositions: newCachePositions,
							history,
							projectedDeliveries: mergeProjectedDeliveries(
								cached.projectedDeliveries,
								deltaProjected,
							),
						});
						const warmSections = cached.debugSections
							? rebuildWarmSections({
									cachedSections: cached.debugSections,
									storedMessages,
									volatileCtx: volatileContext,
								})
							: [];
						const contextDebug: ContextDebugInfo = {
							contextWindow,
							totalEstimated: estimatedTotal,
							model: resolvedModelForDebug ?? "unknown",
							sections: warmSections,
							budgetPressure: warmBudgetPressure,
							truncated: 0,
							cachePath: "warm",
							cachePathReason: "warm-eligible",
							truncationTargetTokens,
							measuredInflation,
							warmCompactionTokensSaved,
							timing: buildAssemblyTiming(
								{
									historyMs: warmHistoryMs,
									volatileTailMs: warmVolatileTailMs,
									budgetMs: warmBudgetMs,
								},
								performance.now() - warmStartedAt,
							),
							relevantMemory: volatileContext.relevantMemory,
							// #483: same reduction vocabulary as cold. Warm never
							// re-tiers; it carries the cold projection (whose tier
							// partition is in `cached.reduction`) plus deltas and
							// any stubs/strips applied this turn.
							reduction: buildWarmReductionReport({
								cachedReduction: cached.reduction,
								storedMessageCount: storedMessages.length,
								deltaMessages: deltaMessages.length,
								deltaSubstituted,
								stubbedToolResults: warmStubbed,
								thinkingStripped: warmThinkingStripped,
								effectiveTarget: warmEffectiveBudget,
								fixedCostTokens: systemTokens + toolTokenEstimate,
							}),
							cacheMarkers: buildCacheMarkers({
								sections: warmSections,
								messagePlacement: rollingPlacement,
								ttl: cacheTtl,
							}),
						};
						this.lastContextDebug = contextDebug;
						this.currentTail = warmTail;
						this.currentFixedCacheIdx = fixedIdx;
						this.frameEditSeq = history.editSeq;
						this.frameSources = {
							prompt: cached.promptSources,
							tail: volatileContext.varyingSources,
						};
						this.ctx.logger.info("[agent-loop] Cache path selected", {
							path: "warm",
							reason: "warm-eligible",
							storedMessageCount: cached.messages.length,
							deltaMessageCount: deltaMessages.length,
							cacheMessagePositions: newCachePositions,
						});
						this.ctx.logger.info("[agent-loop] Context assembled", {
							messageCount: storedMessages.length,
							contextWindow,
							toolTokenEstimate,
							totalEstimatedTokens: contextDebug.totalEstimated,
							headroom: contextWindow - contextDebug.totalEstimated - toolTokenEstimate,
							budgetPressure: contextDebug.budgetPressure ?? false,
							truncatedMessages: contextDebug.truncated ?? 0,
							sections: contextDebug.sections.map((s) => `${s.name}:${s.tokens}`).join(", "),
						});
						endWarmSpan();
						return {
							assembled: {
								messages: storedMessages,
								systemPrompt: cached.systemPrompt,
								debug: contextDebug,
								// Reuse the cold-path assembly instant so a delegated warm turn
								// ships the same nowMs the stored history was annotated under,
								// keeping the consumer's range re-annotation byte-identical (R-UD4).
								assemblyNowMs: warmAssemblyNowMs,
							},
							messages: storedMessages,
							toolDefinitions: mergedTools ?? [],
							mergedTools,
							relayInfo,
							resolvedModelForDebug,
							resolvedCaps,
							cacheMarkerCaps,
							contextWindow,
							toolTokenEstimate,
							truncationTargetTokens,
							measuredInflation,
							cacheTtl,
						};
					}

					cachePathReason = "budget-exceeded";
					assembleContextSpan.setAttribute("context.warm_bail_reason", cachePathReason);
					this.clearCachedTurnState();
					endWarmSpan();
				}
			} catch (error) {
				if (!warmSpanEnded) {
					assembleContextSpan.recordException(error as Error);
					assembleContextSpan.setStatus({ code: SpanStatusCode.ERROR });
					endWarmSpan();
				}
				throw error;
			}
		} else {
			cachePathReason = staleReason;
			if (!this.config.noHistory) this.clearCachedTurnState();
		}

		const assembleContextSpan = getTracer().startSpan("agent-loop.assemble-context", {
			attributes: {
				"context.cache_path": "cold",
				"context.cold_reason": cachePathReason,
				"context.truncation_target_tokens": truncationTargetTokens,
			},
		});
		// One clock per assembly (R-UD4). The instant is captured so the producer
		// can stamp it onto the inference relay payload — the consumer threads the
		// SAME nowMs into resolveSegments so range bytes match the producer's.
		const assemblyClock = this.assemblyClock;
		const assemblyNowMs = assemblyClock.nowMs();
		// #750: wall time is measured here, outside the pure assembly.
		let phaseTimings: ContextAssemblyPhaseTimings | undefined;
		const assemblyStartedAt = performance.now();
		// Same synchronous block as the row read, so nothing in this process can
		// change a message between the two.
		const history = readThreadHistoryMark(this.ctx.db, this.config.threadId);
		const result = await context.with(
			trace.setSpan(context.active(), assembleContextSpan),
			async () =>
				assembleContext({
					...this.coldAssemblyParams({
						currentModel: resolvedModelForDebug,
						contextWindow,
						relayInfo,
						targetCapabilities: resolvedCaps ?? undefined,
						toolTokenEstimate,
						truncationTargetTokens,
						recentHardCeilingDeflator,
						systemPromptSuffix,
						clock: assemblyClock,
					}),
					onPhaseTimings: (timings) => {
						phaseTimings = timings;
					},
				}),
		);
		assembleContextSpan.end();
		const assemblyTiming = buildAssemblyTiming(phaseTimings, performance.now() - assemblyStartedAt);

		const messages = result.messages;
		const fixedPlacement = coldPathPlaceCacheMarker(
			messages,
			{ estimateTokens: estimateMessageTokens },
			cacheMarkerCaps ?? undefined,
		);
		const fixedCacheIdx = fixedPlacement.placed ? fixedPlacement.index : -1;
		const contextDebug = {
			...result.debug,
			cacheMarkers: buildCacheMarkers({
				sections: result.debug.sections,
				messagePlacement: fixedPlacement,
				ttl: cacheTtl,
			}),
			cachePath: "cold" as const,
			cachePathReason,
			truncationTargetTokens,
			measuredInflation,
			timing: assemblyTiming,
		};
		const cacheMessagePositions = fixedPlacement.placed ? [fixedCacheIdx] : [];
		// A no-history frame holds only this run's rows; a normal turn must not start from it.
		if (!this.config.noHistory) {
			this.setCachedTurnState({
				messages: [...messages],
				systemPrompt: result.systemPrompt,
				cacheMessagePositions,
				fixedCacheIdx,
				history,
				key: warmKey,
				promptSources: result.promptSources,
				debugSections: contextDebug.sections,
				reduction: contextDebug.reduction,
				assemblyNowMs,
				budgetPressure: contextDebug.budgetPressure ?? false,
				annotationState: result.annotationState,
				projectedDeliveries: result.projectedDeliveries,
			});
		}
		this.lastContextDebug = contextDebug;
		this.currentTail = result.tailMessage;
		this.currentFixedCacheIdx = fixedCacheIdx;
		this.frameEditSeq = history.editSeq;
		this.frameSources = { prompt: result.promptSources, tail: result.tailSources };
		this.ctx.logger.info("[agent-loop] Cache path selected", {
			path: "cold",
			reason: cachePathReason,
			storedMessageCount: messages.length,
			deltaMessageCount: 0,
			cacheMessagePositions,
		});

		this.ctx.logger.info("[agent-loop] Context assembled", {
			messageCount: messages.length,
			contextWindow,
			toolTokenEstimate,
			totalEstimatedTokens: contextDebug.totalEstimated,
			headroom: contextWindow - contextDebug.totalEstimated - toolTokenEstimate,
			budgetPressure: contextDebug.budgetPressure ?? false,
			truncatedMessages: contextDebug.truncated ?? 0,
			sections: contextDebug.sections.map((s) => `${s.name}:${s.tokens}`).join(", "),
		});

		if (resolvedCaps && !resolvedCaps.vision) {
			const advisoryKey = `${this.config.threadId}::vision:false`;
			if (!this._visionAdvisoryEmitted?.has(advisoryKey)) {
				if (!this._visionAdvisoryEmitted) this._visionAdvisoryEmitted = new Set();
				this._visionAdvisoryEmitted.add(advisoryKey);
				this.ctx.logger.info(
					"[agent-loop] Image blocks replaced with text annotations (backend lacks vision)",
					{ backendId: resolution.kind === "local" ? resolution.modelId : undefined },
				);
			}
		}

		return {
			assembled: {
				messages,
				systemPrompt: result.systemPrompt,
				debug: contextDebug,
				assemblyNowMs,
			},
			messages,
			toolDefinitions: mergedTools ?? [],
			mergedTools,
			relayInfo,
			resolvedModelForDebug,
			resolvedCaps,
			cacheMarkerCaps,
			contextWindow,
			toolTokenEstimate,
			truncationTargetTokens,
			measuredInflation,
			cacheTtl,
		};
	}

	protected override async prepareTurn(turn: number, frame: BoundPreparedFrame): Promise<void> {
		if (turn > 1) {
			const changed = refreshModelHintAtTurnBoundary(
				this.config,
				() =>
					resolveEffectiveModelHint(
						this.ctx.db,
						this.config.threadId,
						DEFAULT_MODEL_HINT,
						this.config.taskId,
					),
				() => this.clearCachedTurnState(),
			);
			let rebuild = false;
			if (changed) {
				this.clearActiveSubstitution();
				const resolution = await this.resolveModel();
				if (resolution.kind !== "error") {
					frame.resolution = resolution;
					frame.resolvedModelForDebug = resolution.modelId;
					// Image handling, budget and tool estimates were projected for the old model.
					rebuild = true;
				}
			}
			const rebuilt = await this.rebuildEditedFrame(frame, rebuild);
			// A frame that kept its messages still needs its estimates and marker refreshed.
			if (rebuilt && this.canRereadFrame()) return;
			this.refreshVolatileTailForNextTurn(
				frame.messages,
				frame.relayInfo,
				frame.resolvedModelForDebug,
				frame.assembled.debug.budgetPressure ?? false,
			);
			const fixedIdxForRolling = this.currentFixedCacheIdx;
			refreshInnerLoopRollingMarker(
				frame.messages,
				fixedIdxForRolling,
				frame.cacheMarkerCaps ?? undefined,
			);
		}
	}

	/**
	 * The parameters of a cold assembly, shared by `assembleFrame` and
	 * `assembleExternalContext` so the two cannot drift (#1085 S5d).
	 */
	private coldAssemblyParams(
		p: Pick<
			ContextParams,
			| "currentModel"
			| "contextWindow"
			| "relayInfo"
			| "targetCapabilities"
			| "toolTokenEstimate"
			| "truncationTargetTokens"
			| "recentHardCeilingDeflator"
			| "systemPromptSuffix"
			| "clock"
		>,
	): ContextParams {
		const syncResult = this.ctx.optionalConfig?.sync;
		const syncConfig = syncResult?.ok ? syncResult.value : undefined;
		return {
			...this.tailInput,
			...p,
			operatorUserId: hostOperatorUserId(this.ctx.config),
			topologyRole: syncConfig?.hub ? "spoke" : "hub",
			runStartedAt: this.config.runStartedAt,
			runId: this.runId,
			wakeupMessageId: this.config.wakeupMessageId,
			intakeMessageId: this.config.intakeMessageId,
			frozenSessionPrompt: this.config.frozenSessionPrompt || undefined,
			commandRegistry: this.ctx.commandRegistry,
			stableSubsectionCache: sharedStableSubsectionCache,
		};
	}

	/**
	 * #1085 S5d: the cold assembly of `assembleFrame` with parts, for an external turn.
	 * Same parameters (`coldAssemblyParams`); reads only. No cached turn state, context
	 * debug, tail, edit seq or frame sources are written, no detail entry's access time
	 * is bumped, and no event intake is folded.
	 */
	protected override assembleExternalContext(resolution: BoundPreparedFrame["resolution"]) {
		const {
			relayInfo,
			resolvedCaps,
			contextWindow,
			mergedTools,
			toolTokenEstimate,
			resolvedModelForDebug,
			maxOutputTokens,
		} = this.prepareSharedFrameInputs(resolution);
		const base = computeBaseTruncationTarget(contextWindow, maxOutputTokens);
		const { target: truncationTargetTokens, inflation } = resolveAdaptiveTruncationTarget(
			this.ctx.db,
			this.config.threadId,
			base,
		);
		const nowMs = this.assemblyClock.nowMs();
		const assembled = assembleContext({
			...this.coldAssemblyParams({
				currentModel: resolvedModelForDebug,
				contextWindow,
				relayInfo,
				targetCapabilities: resolvedCaps ?? undefined,
				toolTokenEstimate,
				truncationTargetTokens,
				recentHardCeilingDeflator:
					inflation !== null ? Math.min(1, 1 / Math.max(1.0, inflation)) : 1,
				systemPromptSuffix: composeModelSystemPromptSuffix(
					this.lastModelResolution?.kind === "local"
						? this.lastModelResolution.systemPromptSuffix
						: undefined,
					resolveModelPromptAdditionText(this.ctx.db, this.logicalModelOf(resolution)),
				),
				clock: frozenClock(nowMs),
			}),
			withParts: true,
			bumpDetailAccess: false,
			projectInstructionsOrigin: this.projectInstructionsOrigin(),
		});
		return { assembled, nowMs, tools: mergedTools };
	}

	protected override async reassembleFrame(
		frame: BoundPreparedFrame,
	): Promise<Omit<BoundPreparedFrame, "resolution">> {
		const rebuilt = await this.assembleFrame({ resolution: frame.resolution });
		this.restoreUnsyncedResults(rebuilt.messages);
		return rebuilt;
	}

	/**
	 * A rebuilt frame reads rows, so a relayed result whose row has not synced
	 * yet comes back as a repair stub. Put the real result back, but only while no
	 * row exists for the call. A stub also appears when the row was deleted or
	 * sorts before its call, and then the row's state must win. The stub's ID holds
	 * its call's row, so calls that share an ID are told apart (#1021).
	 */
	private restoreUnsyncedResults(messages: LLMMessage[]): void {
		const arrived = this.findArrivedResults();
		const pending = this.remotelyPersistedResults.filter((result) => !arrived.has(result));
		if (pending.length === 0) return;
		for (const [i, message] of messages.entries()) {
			if (message.role !== "tool_result") continue;
			const source = getMessageSourceId(message);
			if (!source?.startsWith("synthetic-")) continue;
			const result = pending.find(
				(r) => r.message.tool_use_id === message.tool_use_id && source.includes(r.callMessage),
			);
			if (result) messages[i] = result.message;
		}
	}

	/**
	 * Persist a developer-role notification telling the model its previous turn
	 * produced no actionable output. checkDegenerateRetry then returns a
	 * frame-rebuilding retry, so the next turn's context-assembly picks this
	 * message up from the thread — the model reads it and responds (concisely, if
	 * it was truncated) on the retry.
	 */
	protected override beforeFrameRebuild(): void {
		// Drop the warm-path prompt-cache turn state so the rebuilt frame takes
		// the cold path and recomputes cache-marker placement against the
		// post-retry message set (which now includes the degenerate-turn
		// notification), instead of reusing positions captured for the prior set.
		this.clearCachedTurnState();
	}
}
