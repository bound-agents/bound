import {
	acknowledgeBatch,
	acknowledgeToolResultForCall,
	claimPendingNotifications,
	enqueueClientToolCall,
	expireClientToolCallIfInFlight,
	findClientCallResult,
	findLatestMessageEditSeq,
	findThreadParentIdById,
	getClientToolCallStatus,
	resolveModelPromptAdditionText,
} from "@bound/core";
import type { LoopToolExecutionBatch, LoopTurnDecision, ParsedResponse } from "@bound/loop";
import { type LoopWaitOutcome, traceLoopWait } from "@bound/loop";
import type { ContextDebugInfo } from "@bound/shared";
import { composeModelSystemPromptSuffix, countTokens, injectTraceContext } from "@bound/shared";
import { context } from "@opentelemetry/api";

import { parseContentBlocks } from "./agent-loop-utils";
import { BoundAgentLoop, type BoundPreparedFrame } from "./bound-agent-loop";
import { buildCacheMarkers, coldPathPlaceCacheMarker } from "./cache-marker";
import { CACHE_TTL } from "./cache-prediction";
import { dropWarmPokes } from "./cache-warm-poke";
import { dispatchAwaitableClientTool } from "./client-tool-dispatch";
import {
	CLIENT_TOOL_TIMEOUT_GRACE_MS,
	clientToolWaitMs,
	requestedClientToolTimeoutMs,
} from "./client-tool-wait";
import {
	assembleContext,
	buildAssemblyTiming,
	type ContextAssemblyPhaseTimings,
	type ContextParams,
	computeBaseTruncationTarget,
	frozenClock,
	realTimeClock,
} from "./context-assembly";
import { resolveClientSessionHost } from "./delegation";
import { resolveDelegationMessageId } from "./notification-injection";
import { resolveTopologyRole } from "./relay-router";
import { routeClientToolCall } from "./satellite-routing";
import { sharedStableSubsectionCache } from "./stable-prefix";
import { hostOperatorUserId } from "./task-ownership";
import type { AgentLoopResult } from "./types";

/** Poll cadence for the inline client-tool wait. */
const CLIENT_TOOL_POLL_MS = 150;

type ClientToolWaitOutcome =
	| { kind: "result"; content: string; isError: boolean }
	| { kind: "timeout" }
	| { kind: "aborted" }
	| { kind: "dropped" };

/** Settle reason recorded on the `loop.client_tool_wait` span; a dropped session ended the wait early. */
function clientToolWaitOutcome(outcome: ClientToolWaitOutcome): LoopWaitOutcome {
	if (outcome.kind === "result") return "resolved";
	if (outcome.kind === "timeout") return "timeout";
	return "aborted";
}

/** The result text for a call the aux stopped waiting on, naming the real reason. */
export function describeClientToolGiveUp(
	toolName: string,
	reason: "timeout" | "aborted" | "dropped",
	waitMs: number,
	input: Record<string, unknown>,
): string {
	if (reason === "aborted") {
		return `Error: client tool "${toolName}" was cancelled because the aux loop was aborted before it returned`;
	}
	if (reason === "dropped") {
		return `Error: client tool "${toolName}" lost its client session before returning a result`;
	}
	const requested = requestedClientToolTimeoutMs(input);
	const budget =
		requested === null
			? `the ${Math.round(waitMs / 1000)}s default wait`
			: `its ${Math.round(requested / 1000)}s timeout plus ${Math.round(CLIENT_TOOL_TIMEOUT_GRACE_MS / 1000)}s grace`;
	return `Error: client tool "${toolName}" exceeded ${budget} with the session still connected; the call was cancelled on the client`;
}

/**
 * Aux threads with a nested loop running in THIS process. The dispatcher never
 * claims for an aux thread (its nested loop owns it), so `notify` uses this to
 * tell a deliverable target from one whose notification would strand (#294).
 */
const runningAuxLoops = new Map<string, number>();

export function isAuxLoopRunning(threadId: string): boolean {
	return (runningAuxLoops.get(threadId) ?? 0) > 0;
}

/** Thread ids with a nested aux loop running in this process. */
export function listRunningAuxLoopThreadIds(): string[] {
	return [...runningAuxLoops.keys()];
}

/**
 * Inject an aux thread's pending notifications as `developer` rows and ack those
 * written. Claims notification entries ONLY: tool_result re-wakes belong to the
 * inline client-tool resolver and must never be consumed here. Cache-warm pokes
 * are dropped (#965). Returns the ids of the rows delivered, in claim order.
 * Shared by the aux loop between turns and a background aux run's external turn
 * (#1085 S5f), so both deliver by one rule.
 */
export function deliverPendingAuxNotifications(ctx: {
	db: import("bun:sqlite").Database;
	siteId: string;
	hostName: string;
	threadId: string;
	logger: import("@bound/shared").Logger;
	eventBus?: import("@bound/shared").TypedEventEmitter;
}): string[] {
	const { db, threadId } = ctx;
	const claimed = dropWarmPokes(db, claimPendingNotifications(db, threadId, ctx.siteId));
	if (claimed.length === 0) return [];
	const { insertedMessageIds, acknowledgeable } = resolveDelegationMessageId({
		db,
		siteId: ctx.siteId,
		hostName: ctx.hostName,
		threadId,
		claimed,
		logger: ctx.logger,
		...(ctx.eventBus && { eventBus: ctx.eventBus }),
	});
	acknowledgeBatch(db, acknowledgeable);
	ctx.logger.info("[aux-agent-loop] Delivered notifications between turns", {
		threadId,
		count: insertedMessageIds.length,
	});
	return insertedMessageIds;
}

/** Mark a nested aux loop live on `threadId`; the returned function releases it. */
export function registerRunningAuxLoop(threadId: string): () => void {
	runningAuxLoops.set(threadId, (runningAuxLoops.get(threadId) ?? 0) + 1);
	let released = false;
	return () => {
		if (released) return;
		released = true;
		const remaining = (runningAuxLoops.get(threadId) ?? 1) - 1;
		if (remaining > 0) runningAuxLoops.set(threadId, remaining);
		else runningAuxLoops.delete(threadId);
	};
}

export class AuxAgentLoop extends BoundAgentLoop {
	override async run(): Promise<AgentLoopResult> {
		const release = registerRunningAuxLoop(this.config.threadId);
		try {
			return await super.run();
		} finally {
			release();
		}
	}

	/** {@link deliverPendingAuxNotifications} for this loop's thread; returns how many. */
	protected drainPendingNotifications(): number {
		return deliverPendingAuxNotifications({
			db: this.ctx.db,
			siteId: this.ctx.siteId,
			hostName: this.ctx.hostName,
			threadId: this.config.threadId,
			logger: this.ctx.logger,
			eventBus: this.ctx.eventBus,
		}).length;
	}

	/**
	 * A notification that lands while the model writes its final answer would
	 * strand once the loop exits. Deliver it and run one more turn instead of
	 * completing.
	 */
	protected override async runTurn(
		input: Parameters<BoundAgentLoop["runTurn"]>[0],
	): ReturnType<BoundAgentLoop["runTurn"]> {
		const outcome = await super.runTurn(input);
		if (
			outcome.action === "return" &&
			outcome.result.outcome === "completed" &&
			!this.aborted &&
			this.drainPendingNotifications() > 0
		) {
			return { action: "retry", rebuildFrame: true };
		}
		return outcome;
	}

	protected prepareAuxCacheMarker(
		messages: import("@bound/llm").LLMMessage[],
		cacheMarkerCaps: BoundPreparedFrame["cacheMarkerCaps"],
	) {
		return coldPathPlaceCacheMarker(
			messages,
			{
				estimateTokens: (message) => countTokens(JSON.stringify(message.content)),
			},
			cacheMarkerCaps ?? undefined,
		);
	}
	protected override async prepareFrame(input: {
		resolution: BoundPreparedFrame["resolution"];
	}): Promise<Omit<BoundPreparedFrame, "resolution">> {
		const resolution = input.resolution;
		// Between-turn steering (#294): every frame build (start + each
		// rebuildFrame retry) delivers queued notifications before assembly.
		this.drainPendingNotifications();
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
		const truncationTargetTokens = computeBaseTruncationTarget(contextWindow, maxOutputTokens);
		const cacheTtl = CACHE_TTL;
		const assemblyClock = realTimeClock();
		const assemblyNowMs = assemblyClock.nowMs();

		// #583: model-group and logical-model prompt additions (#568) ride the aux
		// system prompt exactly as they do in MainAgentLoop. Every aux frame is a
		// cold build, so re-resolving here per frame is the cache invalidation: an
		// edit to `routing.prompt_additions` lands on the next frame's prefix.
		const systemPromptSuffix = composeModelSystemPromptSuffix(
			this.lastModelResolution?.kind === "local"
				? this.lastModelResolution.systemPromptSuffix
				: undefined,
			resolveModelPromptAdditionText(this.ctx.db, this.logicalModelOf(resolution)),
		);

		// #750: wall time is measured here, outside the pure assembly.
		let phaseTimings: ContextAssemblyPhaseTimings | undefined;
		const assemblyStartedAt = performance.now();
		this.frameEditSeq = findLatestMessageEditSeq(this.ctx.db, this.config.threadId);
		const result = assembleContext({
			...this.coldAssemblyParams({
				currentModel: resolvedModelForDebug,
				contextWindow,
				targetCapabilities: resolvedCaps ?? undefined,
				toolTokenEstimate,
				errandQueryAvailable: mergedTools?.some((tool) => tool.function.name === "query"),
				truncationTargetTokens,
				systemPromptSuffix,
				clock: assemblyClock,
			}),
			onPhaseTimings: (timings) => {
				phaseTimings = timings;
			},
		});
		this.currentTail = result.tailMessage;
		this.frameSources = { prompt: result.promptSources, tail: result.tailSources };
		const timing = buildAssemblyTiming(phaseTimings, performance.now() - assemblyStartedAt);

		const fixedPlacement = this.prepareAuxCacheMarker(result.messages, cacheMarkerCaps);
		const contextDebug: ContextDebugInfo = {
			...result.debug,
			cacheMarkers: buildCacheMarkers({
				sections: result.debug.sections,
				messagePlacement: fixedPlacement,
				ttl: cacheTtl,
			}),
			cachePath: "cold",
			cachePathReason: "no-stored-state",
			truncationTargetTokens,
			measuredInflation: null,
			timing,
		};
		this.lastContextDebug = contextDebug;

		this.ctx.logger.info("[aux-agent-loop] Context assembled", {
			threadId: this.config.threadId,
			messageCount: result.messages.length,
			contextWindow,
			toolTokenEstimate,
			totalEstimatedTokens: contextDebug.totalEstimated,
		});

		return {
			assembled: {
				messages: result.messages,
				systemPrompt: result.systemPrompt,
				debug: contextDebug,
				assemblyNowMs,
			},
			messages: result.messages,
			toolDefinitions: mergedTools ?? [],
			mergedTools,
			relayInfo,
			resolvedModelForDebug,
			resolvedCaps,
			cacheMarkerCaps,
			contextWindow,
			toolTokenEstimate,
			truncationTargetTokens,
			measuredInflation: null,
			cacheTtl,
		};
	}

	/**
	 * The parameters of a cold assembly, shared by `prepareFrame` and
	 * `assembleExternalContext` so the two cannot drift (#1085 S5d).
	 */
	private coldAssemblyParams(
		p: Pick<
			ContextParams,
			| "currentModel"
			| "contextWindow"
			| "targetCapabilities"
			| "toolTokenEstimate"
			| "errandQueryAvailable"
			| "truncationTargetTokens"
			| "systemPromptSuffix"
			| "clock"
		>,
	): ContextParams {
		const syncResult = this.ctx.optionalConfig?.sync;
		const syncConfig = syncResult?.ok ? syncResult.value : undefined;
		return {
			...p,
			db: this.ctx.db,
			threadId: this.config.threadId,
			taskId: this.config.taskId,
			operatorUserId: hostOperatorUserId(this.ctx.config),
			userId: this.config.userId,
			noHistory: this.config.noHistory,
			hostName: this.ctx.hostName,
			siteId: this.ctx.siteId,
			topologyRole: syncConfig?.hub ? "spoke" : "hub",
			recentHardCeilingDeflator: 1,
			platformInstructions: this.config.platformInstructions,
			systemPromptAddition: this.config.systemPromptAddition,
			// Inherited session-frozen bytes (boundless git-context +
			// context-files) ride the aux system prompt once, like the parent's.
			frozenSessionPrompt: this.config.frozenSessionPrompt,
			// The aux identity IS the persona: replaces the main persona in the
			// stable prefix instead of riding as a suffix under it.
			personaOverride: this.config.personaOverride,
			commandRegistry: this.ctx.commandRegistry,
			stableSubsectionCache: sharedStableSubsectionCache,
		};
	}

	/**
	 * #1085 S5d: the cold assembly of `prepareFrame` with parts, for an external turn.
	 * Same parameters (`coldAssemblyParams`); reads only. Pending notifications are not
	 * drained, no detail entry's access time is bumped, and no tail, edit seq, frame
	 * sources or context debug are written.
	 */
	protected override assembleExternalContext(resolution: BoundPreparedFrame["resolution"]) {
		const {
			resolvedCaps,
			contextWindow,
			mergedTools,
			toolTokenEstimate,
			resolvedModelForDebug,
			maxOutputTokens,
		} = this.prepareSharedFrameInputs(resolution);
		const nowMs = realTimeClock().nowMs();
		const assembled = assembleContext({
			...this.coldAssemblyParams({
				currentModel: resolvedModelForDebug,
				contextWindow,
				targetCapabilities: resolvedCaps ?? undefined,
				toolTokenEstimate,
				errandQueryAvailable: mergedTools?.some((tool) => tool.function.name === "query"),
				truncationTargetTokens: computeBaseTruncationTarget(contextWindow, maxOutputTokens),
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

	protected override reassembleFrame(
		frame: BoundPreparedFrame,
	): Promise<Omit<BoundPreparedFrame, "resolution">> {
		return this.prepareFrame({ resolution: frame.resolution });
	}

	/**
	 * Resolve client (WS) tools INLINE instead of deferring the turn.
	 *
	 * The main-agent track defers: it enqueues the call, returns `{action:"stop"}`,
	 * and relies on `enqueueToolResult` waking the thread through `handleThread`.
	 * A nested aux loop cannot use that path — it runs inside the dispatching
	 * thread's turn, and a re-wake would construct a fresh MainAgentLoop on the aux
	 * thread, losing the persona, the `agentId` memory scoping, AND the
	 * `EXCLUDED_TOOLS` capability boundary. So the aux loop drives the same WS
	 * dispatch machinery and then blocks on the result, keeping one loop in charge
	 * of the thread for its whole lifetime.
	 *
	 * Delivery reaches the operator's client because the WS layer falls back to the
	 * PARENT thread's subscriptions — nothing ever subscribes to an aux thread.
	 */
	protected override async afterToolPersistence(
		parsed: ParsedResponse,
		frame: BoundPreparedFrame,
		batch: LoopToolExecutionBatch,
	): Promise<LoopTurnDecision> {
		if (batch.deferred.length === 0) {
			const decision = await super.afterToolPersistence(parsed, frame, batch);
			if (decision.action !== "continue") return decision;

			// Aux loops used to keep appending tool results to one in-memory frame
			// forever. Reassemble after every completed tool round so Stage 6 can
			// truncate against the CURRENT transcript rather than the invocation's
			// opening size. Run the normal post-execution guards here first because
			// returning retry makes the base runTurn skip its guard call.
			const guardDecision = await this.runPostExecutionGuards(batch, frame);
			if (guardDecision.action !== "continue") return guardDecision;
			return { action: "retry", rebuildFrame: true };
		}

		for (const { toolCall } of batch.deferred) {
			let connectionId = this.config.connectionId;
			const parentThreadId = findThreadParentIdById(
				this.ctx.db,
				this.config.threadId,
			)?.parent_thread_id;
			// #547: route strictly by the call's satellite `target`; the parent's
			// sessions serve an aux thread.
			const route = routeClientToolCall(this.ctx.db, {
				threadIds: parentThreadId ? [this.config.threadId, parentThreadId] : [this.config.threadId],
				localSiteId: this.ctx.siteId,
				toolName: toolCall.name,
				args: toolCall.input,
			});
			if (route.kind === "error" || route.kind === "satellite-copy") {
				const outcome =
					route.kind === "error"
						? { content: route.error, isError: true }
						: ((await dispatchAwaitableClientTool({
								db: this.ctx.db,
								eventBus: this.ctx.eventBus,
								siteId: this.ctx.siteId,
								threadId: this.config.threadId,
								sessionThreadId: parentThreadId ?? undefined,
								toolName: toolCall.name,
								args: toolCall.input,
								originCallId: toolCall.id,
								connectionId,
								timeoutMs: clientToolWaitMs(toolCall.input),
								signal: this.config.abortSignal,
								topologyRole: resolveTopologyRole(this.ctx.optionalConfig),
							})) ?? { content: "Error: copy did not complete", isError: true });
				this.persistRelayedClientToolResult(toolCall.id, outcome.content, outcome.isError);
				// Like the no-session failure below, a routing error leaves the frame
				// unpaired; a completed copy pairs its result in-frame.
				if (route.kind === "satellite-copy") {
					frame.messages.push({
						role: "tool_result",
						content: parseContentBlocks(outcome.content),
						tool_use_id: toolCall.id,
					});
				}
				acknowledgeToolResultForCall(this.ctx.db, this.config.threadId, toolCall.id);
				continue;
			}
			// #673: a satellite held here but bound to another thread is reached
			// through its own connection.
			if (route.kind === "local" && route.connectionId) connectionId = route.connectionId;
			if (!connectionId || route.kind === "remote") {
				// No local WS connection. The parent's session may live on another
				// host (#295): relay the call there (invariant #21). The session
				// host's WS layer routes an aux thread's call to the parent's
				// subscriptions, so the aux thread id rides the payload unchanged.
				const sessionHost =
					route.kind === "remote"
						? route.host
						: parentThreadId
							? resolveClientSessionHost(this.ctx.db, parentThreadId, this.ctx.siteId)
							: null;
				if (sessionHost) {
					// The session host waits as long as a local aux would (#278) and
					// owns the call's expiry there.
					const relayed = await this.relayDeferredClientTool(
						toolCall,
						sessionHost,
						clientToolWaitMs(toolCall.input),
					);
					const isError = relayed.exitCode !== 0;
					// A relayed client_result's tool_result row was already written (and
					// synced) by the session host's WS handler; writing another here
					// would duplicate it cluster-wide (#673).
					if (!(relayed as { sessionPersisted?: boolean }).sessionPersisted) {
						this.persistRelayedClientToolResult(
							toolCall.id,
							relayed.content,
							isError,
							relayed.metadata,
						);
					}
					frame.messages.push({
						role: "tool_result",
						content: parseContentBlocks(relayed.content),
						tool_use_id: toolCall.id,
					});
					acknowledgeToolResultForCall(this.ctx.db, this.config.threadId, toolCall.id);
					continue;
				}
				// No session anywhere: this tool can never execute. Persist the
				// failure as the result so the model reacts instead of stalling.
				this.persistRelayedClientToolResult(
					toolCall.id,
					`Error: client tool "${toolCall.name}" needs a live client session; the dispatching thread has none`,
					true,
				);
				acknowledgeToolResultForCall(this.ctx.db, this.config.threadId, toolCall.id);
				continue;
			}

			// This loop awaits the call, so it is `inline_owned`: a restart expires it
			// instead of sending it again beside the rerun errand (#950).
			const entryId = enqueueClientToolCall(
				this.ctx.db,
				this.config.threadId,
				{ call_id: toolCall.id, tool_name: toolCall.name, arguments: toolCall.input },
				connectionId,
				{ inlineOwned: true, callMessage: this.toolCallMessageId },
			);
			// The session host's WS layer decides admission synchronously inside the
			// created emit (#315): a call held behind the per-session cap fires
			// `client_tool_call:queued`, and its wait clock must not start yet.
			let queuedInitially = false;
			const onQueued = (event: { entryId: string }): void => {
				if (event.entryId === entryId) queuedInitially = true;
			};
			this.ctx.eventBus.on("client_tool_call:queued", onQueued);
			try {
				this.ctx.eventBus.emit("client_tool_call:created", {
					threadId: this.config.threadId,
					callId: toolCall.id,
					entryId,
					toolName: toolCall.name,
					arguments: toolCall.input,
					traceContext: context.with(context.active(), () => injectTraceContext()),
				});
			} finally {
				this.ctx.eventBus.off("client_tool_call:queued", onQueued);
			}

			const waitMs = this.resolveClientToolWaitMs(toolCall.input);
			const outcome = await traceLoopWait(
				"loop.client_tool_wait",
				waitMs,
				() => this.awaitClientToolResultInline(toolCall.id, entryId, waitMs, queuedInitially),
				clientToolWaitOutcome,
				{
					attributes: { "tool.name": toolCall.name, "tool.call_id": toolCall.id },
					isAborted: () => this.aborted,
					// #576: the inline wait is client latency, not post-persist work —
					// record it beside `loop.post_persist` (linked back to it) and
					// subtract it from the phase's self time.
					detachFromPhase: true,
				},
			);
			let resolved: { content: string; isError: boolean } | null =
				outcome.kind === "result" ? outcome : null;
			let giveUpReason: string | null = null;
			if (outcome.kind !== "result") {
				// Timeout-vs-real-return arbitration (#278): whoever moves the entry
				// out of flight owns the call's single result. Winning the expiry means
				// the WS handler will discard a late client result; losing it means
				// the real result was acknowledged first and is already persisted.
				const won =
					outcome.kind !== "dropped" && expireClientToolCallIfInFlight(this.ctx.db, entryId);
				if (won) {
					giveUpReason = describeClientToolGiveUp(
						toolCall.name,
						outcome.kind,
						waitMs,
						toolCall.input,
					);
					this.persistRelayedClientToolResult(toolCall.id, giveUpReason, true, {
						call_row: entryId,
					});
					this.ctx.eventBus.emit("client_tool_call:cancel", {
						threadId: this.config.threadId,
						entryId,
						callId: toolCall.id,
						reason: outcome.kind === "aborted" ? "aborted" : "timeout",
					});
				} else {
					resolved = this.readClientToolResult(toolCall.id, entryId);
					if (!resolved) {
						// Someone else (connection-close or TTL reaper) expired the entry
						// without a result row: the session is gone.
						giveUpReason = describeClientToolGiveUp(
							toolCall.name,
							"dropped",
							waitMs,
							toolCall.input,
						);
						this.persistRelayedClientToolResult(toolCall.id, giveUpReason, true, {
							call_row: entryId,
						});
					}
				}
			}
			const content = resolved ? resolved.content : (giveUpReason ?? "");
			const isError = resolved ? resolved.isError : true;

			// Pair the result into the IN-MEMORY frame, not just the DB.
			//
			// `persistToolMessages` pushes a tool_result onto `frame.messages` only
			// for `batch.results`; deferred calls live in `batch.deferred` and never
			// enter `results`. The main-agent track gets away with that because it
			// returns {action:"stop"} and the next turn re-assembles from the DB,
			// discarding this frame. We CONTINUE on the same frame, so an unpaired
			// tool_call reaches the provider and the bridge's orphan repair
			// (packages/llm/src/bridge/messages.ts) substitutes "[no tool result
			// recorded: the call did not complete]". Observed live: a scout read the
			// probe file three times, every call returned exit_code 0 with correct
			// content, and the model still reported total failure — because its
			// context said so.
			frame.messages.push({
				role: "tool_result",
				content: parseContentBlocks(content),
				tool_use_id: toolCall.id,
			});
			this.ctx.logger.debug("[aux-agent-loop] Client tool resolved inline", {
				threadId: this.config.threadId,
				tool: toolCall.name,
				callId: toolCall.id,
				isError,
				timedOut: !resolved,
			});

			// The result row is already persisted (by the WS handler on success, or
			// by the branch above on failure) and the loop continues in-process. An
			// `inline_owned` call queues no re-wake; retire one an older build's call
			// with this id may have left, or crash recovery re-dispatches it.
			acknowledgeToolResultForCall(this.ctx.db, this.config.threadId, toolCall.id);
		}

		// Every deferred call now has a persisted result AND an in-frame pairing.
		// Check the ordinary loop guards, then discard the growing live frame and
		// reassemble from persisted rows so context budgeting runs before the next
		// inference call.
		const guardDecision = await this.runPostExecutionGuards(batch, frame);
		if (guardDecision.action !== "continue") return guardDecision;
		return { action: "retry", rebuildFrame: true };
	}

	/** The inline wait budget for one client tool call; overridable in tests. */
	protected resolveClientToolWaitMs(input: Record<string, unknown>): number {
		return clientToolWaitMs(input);
	}

	/** The answer to this call row, never one to another call with the same ID (#1016). */
	private readClientToolResult(
		callId: string,
		entryId: string,
	): { content: string; isError: boolean } | null {
		return findClientCallResult(this.ctx.db, this.config.threadId, callId, entryId);
	}

	/**
	 * Block until the WS layer persists this call's `tool_result` row (it writes
	 * `role='tool_result'`, `metadata.call_row=entryId`), the wait budget elapses, the
	 * loop aborts, or the dispatch entry leaves flight without a result (the
	 * session dropped and a reaper expired it).
	 *
	 * Event-driven with a polling backstop, mirroring
	 * `RelayProcessor.awaitClientResult`: the event alone would be enough in the
	 * happy path, but the poll covers a result that landed between the enqueue and
	 * the subscription.
	 *
	 * A call the session host queued behind its per-session cap (#315) does not
	 * burn its budget while it waits in line: the timeout arms when the call is
	 * dispatched to the client (`client_tool_call:dispatched`, or the entry
	 * observed `processing`). Abort and session drop still apply while queued.
	 */
	private async awaitClientToolResultInline(
		callId: string,
		entryId: string,
		waitMs: number,
		queuedInitially = false,
	): Promise<ClientToolWaitOutcome> {
		const settledOutcome = (): ClientToolWaitOutcome | null => {
			const found = this.readClientToolResult(callId, entryId);
			if (found) return { kind: "result", ...found };
			const status = getClientToolCallStatus(this.ctx.db, entryId);
			if (status !== "pending" && status !== "processing" && status !== "acknowledged") {
				return { kind: "dropped" };
			}
			return null;
		};

		const existing = settledOutcome();
		if (existing) return existing;

		return new Promise((resolve) => {
			let settled = false;
			let timer: ReturnType<typeof setTimeout> | undefined;
			const armTimer = (): void => {
				if (timer !== undefined || settled) return;
				timer = setTimeout(() => finish({ kind: "timeout" }), waitMs);
			};
			const finish = (value: ClientToolWaitOutcome): void => {
				if (settled) return;
				settled = true;
				this.ctx.eventBus.off("message:created", onMessage);
				this.ctx.eventBus.off("client_tool_call:dispatched", onDispatched);
				clearInterval(poll);
				if (timer !== undefined) clearTimeout(timer);
				resolve(value);
			};
			const check = (): void => {
				if (this.aborted) {
					finish({ kind: "aborted" });
					return;
				}
				const outcome = settledOutcome();
				if (outcome) {
					finish(outcome);
					return;
				}
				if (timer === undefined && getClientToolCallStatus(this.ctx.db, entryId) === "processing") {
					armTimer();
				}
			};
			const onMessage = (event: { thread_id: string }): void => {
				if (event.thread_id === this.config.threadId) check();
			};
			const onDispatched = (event: { entryId: string }): void => {
				if (event.entryId === entryId) armTimer();
			};

			this.ctx.eventBus.on("message:created", onMessage);
			this.ctx.eventBus.on("client_tool_call:dispatched", onDispatched);
			const poll = setInterval(check, CLIENT_TOOL_POLL_MS);
			if (!queuedInitially) armTimer();
			check();
		});
	}
}
