import type { ContentBlock, LLMMessage, StreamChunk, ToolDefinition } from "@bound/llm";
import { isModelOutputChunk } from "@bound/llm";
import { counter, histogram, upDownCounter } from "@bound/shared";
import { context, type Span, SpanStatusCode, trace } from "@opentelemetry/api";
import {
	getLlmStatusCode,
	isConnectionLevelError,
	isRateLimitStatus,
	isRouteFailure,
	isTransientLLMError,
} from "./error-classification";
import type {
	LoopContextAssemblyResult,
	LoopModelResolution,
	LoopRuntime,
	LoopTurnMetrics,
} from "./extensions";
import {
	DEFAULT_LOOP_GUARD_THRESHOLDS,
	type LoopGuardThresholds,
	toolCallSignature,
	toolErrorSignature,
	truncateForNudge,
} from "./loop-guards";
import { type OpenLoopPhase, openLoopPhase, traceLoopPhase } from "./phase-spans";
import { withSilenceTimeout } from "./silence-timeout";
import {
	hasUnparseableArgs,
	type ParsedResponse,
	type ParsedToolCall,
	parseResponseChunks,
} from "./stream-parser";
import { ToolCallPrecommitter, type ToolPrecommitOutcome } from "./tool-precommit";
import {
	type AgentLoopConfig,
	type AgentLoopResult,
	type AgentLoopState,
	type LoopTerminalOutcome,
	type ToolExecutionResult,
	VALID_TRANSITIONS,
} from "./types";
export interface ModularAgentLoopOptions {
	/**
	 * Optional hard cap on turn count. Unset by default: the loop's actual
	 * runaway protection is the set of targeted circuit breakers in
	 * loop-guards.ts (duplicate tool calls, identical tool errors, truncated
	 * turns, routing errors) plus the degenerate-turn retry bound — each keyed
	 * to a specific, previously-observed spin signature. A blanket turn-count
	 * ceiling (`DEFAULT_MAX_TURNS=16`) was tried and then removed: it caught
	 * no failure mode the breakers above didn't already catch, while aborting
	 * legitimate long-running tool-use
	 * sessions (research/investigation work spanning 16+ distinct, non-repeating
	 * calls) that were making real progress. Pass a value here only when a
	 * specific caller has a real reason to bound turns (e.g. a hard cost/latency
	 * ceiling for a particular extension agent) — it is no longer a loop-wide
	 * default.
	 */
	maxTurns?: number;
	/** Per-chunk silence timeout for local backend streams. */
	silenceTimeoutMs?: number;
	/** Max transient-error retries (with backoff) in the base handleModelError. */
	maxTransientRetries?: number;
	/**
	 * Base delay for transient retries that back off (5xx and DNS/connection
	 * failures); doubles per attempt. Defaults to 1000ms.
	 */
	transientBackoffBaseMs?: number;
	/**
	 * Max retries for a degenerate turn — one that produced no actionable output
	 * (no tool call and no text), whether the cause was output-budget truncation
	 * (finishReason="length") or a dropped stream (finishReason="stop"/absent).
	 */
	degenerateRetryMax?: number;
	/** Tool-call circuit-breaker thresholds (defaults from loop-guards). */
	loopGuards?: Partial<LoopGuardThresholds>;
}

export const DEFAULT_SILENCE_TIMEOUT_MS = 600_000;
const DEFAULT_MAX_TRANSIENT_RETRIES = 3;
const DEFAULT_TRANSIENT_BACKOFF_BASE_MS = 1000;
const DEFAULT_DEGENERATE_RETRY_MAX = 2;

const loopRuns = counter("bound.loop.runs", {
	description: "Agent loop runs by outcome",
});
const loopTurns = counter("bound.loop.turns", {
	description: "Agent loop turns by outcome",
});
const loopRunDuration = histogram("bound.loop.run.duration", {
	description: "Agent loop run duration",
	unit: "s",
});
const loopTurnDuration = histogram("bound.loop.turn.duration", {
	description: "Agent loop turn duration",
	unit: "s",
});
const loopInFlight = upDownCounter("bound.loop.in_flight", {
	description: "Agent loop runs currently in flight",
});
type LoopMetricName = "run" | "turn" | "run_duration" | "turn_duration" | "in_flight";
type LoopMetricRecorder = (
	name: LoopMetricName,
	value: number,
	attributes: Record<string, string>,
) => void;
let testLoopMetricRecorder: LoopMetricRecorder | undefined;

export function setLoopMetricRecorderForTest(recorder?: LoopMetricRecorder): void {
	testLoopMetricRecorder = recorder;
}

export function recordLoopOperationalMetric(
	name: LoopMetricName,
	attributes: Record<string, string>,
	value = 1,
): void {
	testLoopMetricRecorder?.(name, value, attributes);
	if (name === "run") loopRuns.add(value, attributes);
	else if (name === "turn") loopTurns.add(value, attributes);
	else if (name === "run_duration") loopRunDuration.record(value, attributes);
	else if (name === "turn_duration") loopTurnDuration.record(value, attributes);
	else loopInFlight.add(value, attributes);
}
/** Reason codes for a tripped loop-guard, surfaced to onLoopGuardTripped. */
export type LoopGuardReason =
	"truncated" | "duplicate" | "identical-error" | "routing-error" | "workspace-memory";

/** Classification of a tool result for the error-chain circuit breakers. */
export type ToolResultErrorKind = "routing" | "generic" | null;

export interface PreparedLoopFrame {
	resolution: Exclude<LoopModelResolution, { kind: "error" }> & {
		backend?: LoopModelResolution["backend"];
		modelId: string;
		// Required at the frame boundary: a resolution with an unknown context
		// window never reaches a prepared frame — run() turns it into an error
		// result first, so prepareFrame can budget against a real number.
		max_context: number;
	};
	assembled: LoopContextAssemblyResult;
	messages: LLMMessage[];
	toolDefinitions: ToolDefinition[];
}

export type LoopTurnDecision =
	| { action: "continue" }
	// `rebuildFrame` re-runs prepareFrame before the retried turn so freshly
	// persisted context (e.g. a degenerate-turn notification) is re-assembled
	// into the message array. Omitted/false reuses the in-memory frame.
	| { action: "retry"; rebuildFrame?: boolean }
	| { action: "stop"; outcome?: LoopTerminalOutcome; reason?: string }
	| { action: "yield" }
	| { action: "error"; error: string };

export interface LoopToolResult {
	toolCall: ParsedToolCall;
	result: ToolExecutionResult;
}

export interface LoopDeferredToolCall {
	toolCall: ParsedToolCall;
	value?: unknown;
}

export interface LoopToolExecutionBatch {
	results: LoopToolResult[];
	deferred: LoopDeferredToolCall[];
}

export interface LoopModelStream {
	chunks: AsyncIterable<StreamChunk>;
	silenceTimeoutMs?: number;
	onSilenceHeartbeat?: () => void;
	useSilenceTimeout?: boolean;
}

type LoopDecisionOutcome =
	| { action: "continue" }
	| { action: "retry"; rebuildFrame?: boolean }
	| { action: "return"; result: AgentLoopResult };

interface LoopDecisionSpans {
	loopSpan?: Span;
	turnSpan?: Span;
}

const BLOCK_ARRAY_PREFIX = /^\s*\[\s*\{\s*"type"\s*:/;

/**
 * True when `text` opens like a serialized `ContentBlock[]` (`[{"type":...`)
 * but does not parse as JSON. A model that imitates the persisted transcript
 * format and runs into its output cap produces exactly this shape (#340); it is
 * never a usable answer.
 */
export function isTruncatedBlockArrayText(text: string): boolean {
	if (!BLOCK_ARRAY_PREFIX.test(text)) return false;
	try {
		JSON.parse(text);
		return false;
	} catch {
		return true;
	}
}

/** Assembles one assistant turn's `ContentBlock[]` — leading text (if any), thinking/redacted-thinking blocks, then a `tool_use` block per call — in the fixed order every supported provider expects. */
export function buildAssistantToolCallBlocks(
	textContent: string,
	thinking: {
		thinking: string | null;
		signature: string | null;
		redactedData: string | null;
		encryptedContent: string | null;
		/** Deployment that minted encryptedContent; stitched on as reasoning_origin. */
		reasoningOrigin?: string | null;
	},
	toolCalls: Array<{ id: string; name: string; input: Record<string, unknown> }>,
): ContentBlock[] {
	const blocks: ContentBlock[] = [];
	if (thinking.thinking || thinking.redactedData || thinking.encryptedContent) {
		const thinkingBlock: ContentBlock = {
			type: "thinking",
			thinking: thinking.thinking ?? "",
		};
		if (thinking.signature) thinkingBlock.signature = thinking.signature;
		if (thinking.redactedData) thinkingBlock.redacted_data = thinking.redactedData;
		if (thinking.encryptedContent) {
			thinkingBlock.reasoning_encrypted_content = thinking.encryptedContent;
		}
		if (thinking.reasoningOrigin) {
			thinkingBlock.reasoning_origin = thinking.reasoningOrigin;
		}
		blocks.push(thinkingBlock);
	}
	if (textContent) {
		blocks.push({ type: "text", text: textContent });
	}
	for (const toolCall of toolCalls) {
		blocks.push({
			type: "tool_use",
			id: toolCall.id,
			name: toolCall.name,
			input: toolCall.input,
		});
	}
	return blocks;
}

/**
 * Minimal reusable multi-turn loop for non-main agents.
 *
 * It owns the LLM/tool response cycle and tracing shape, while callers provide
 * context assembly, model resolution, tool execution, and persistence hooks.
 * The Bound main agent still uses its richer adapter in `@bound/agent`, but
 * this runner gives extension agents a concrete loop without depending on the
 * main agent's database, context pipeline, scheduler, or native tools.
 */
export abstract class ModularAgentLoop {
	protected aborted = false;
	protected messagesCreated = 0;
	protected toolCallsMade = 0;
	protected phase: AgentLoopState = "IDLE";

	// Resilience state — reset per run() in resetResilienceState().
	protected transportRetries = 0;
	protected degenerateRetries = 0;
	protected consecutiveTruncatedTurns = 0;
	protected lastTruncatedToolName: string | null = null;
	protected consecutiveDuplicateToolCalls = 0;
	protected lastToolCallSignature: string | null = null;
	protected duplicateNudgeInjected = false;
	protected consecutiveErrorSignature = 0;
	protected lastErrorSignature: string | null = null;
	protected errorNudgeInjected = false;
	protected consecutiveRoutingErrorSignature = 0;
	protected lastRoutingErrorSignature: string | null = null;
	/**
	 * True once the current model call forwarded any chunk downstream
	 * (onStreamChunk). Reset at the start of each callModel. After that point
	 * no retry of any kind — silence, same-route transient, or route failover —
	 * may re-issue the call: the caller already saw output, so a second stream
	 * would replay it. Terminal handling salvages the partial instead.
	 */
	protected modelCallDeliveredOutput = false;

	/**
	 * The current turn's tool precommitter (#604): created when a model call
	 * opens, fed every delivered chunk, and closed when the turn ends. Null
	 * outside a turn.
	 */
	protected toolPrecommit: ToolCallPrecommitter | null = null;
	/** The turn's `loop.tool_execute` phase, opened early by the first precommitted call. */
	private toolPrecommitPhase: OpenLoopPhase | null = null;

	protected readonly guardThresholds: LoopGuardThresholds;

	constructor(
		protected readonly runtime: LoopRuntime,
		protected readonly loopConfig: AgentLoopConfig,
		protected readonly loopOptions: ModularAgentLoopOptions = {},
	) {
		this.guardThresholds = { ...DEFAULT_LOOP_GUARD_THRESHOLDS, ...loopOptions.loopGuards };
		// A signal that is already aborted at construction never fires its
		// listener — check the current state too, or a loop dispatched under an
		// aborted parent (e.g. a sync aux invoke after agent:cancel) runs anyway.
		if (loopConfig.abortSignal?.aborted) {
			this.aborted = true;
		}
		loopConfig.abortSignal?.addEventListener("abort", () => {
			this.aborted = true;
			this.wakeAbortWaiters();
		});
	}

	/** Wakers for in-flight abortable waits; drained by cancel() and the abort signal. */
	private readonly abortWaiters = new Set<() => void>();

	private wakeAbortWaiters(): void {
		for (const wake of [...this.abortWaiters]) wake();
	}

	/**
	 * Sleep for `ms`, ending early when the run is aborted (abort signal or
	 * cancel()). Resolves true when the full delay elapsed, false when aborted.
	 */
	protected waitUnlessAborted(ms: number): Promise<boolean> {
		if (this.aborted) return Promise.resolve(false);
		return new Promise((resolve) => {
			const wake = () => {
				clearTimeout(timer);
				this.abortWaiters.delete(wake);
				resolve(false);
			};
			const timer = setTimeout(() => {
				this.abortWaiters.delete(wake);
				resolve(!this.aborted);
			}, ms);
			this.abortWaiters.add(wake);
		});
	}

	/**
	 * Reset per-run resilience counters so a reused loop instance starts each
	 * run cold. Called from run() before beforeRun(); subclasses that override
	 * beforeRun must not duplicate this.
	 */
	protected resetResilienceState(): void {
		this.transportRetries = 0;
		this.degenerateRetries = 0;
		this.consecutiveTruncatedTurns = 0;
		this.lastTruncatedToolName = null;
		this.consecutiveDuplicateToolCalls = 0;
		this.lastToolCallSignature = null;
		this.duplicateNudgeInjected = false;
		this.consecutiveErrorSignature = 0;
		this.lastErrorSignature = null;
		this.errorNudgeInjected = false;
		this.consecutiveRoutingErrorSignature = 0;
		this.lastRoutingErrorSignature = null;
	}

	/**
	 * Output-token budget for the next model call — the per-model cap resolved
	 * upstream (clamped against the provider limit at the call site). A
	 * degenerate-turn retry does NOT alter it: the request already carries the
	 * model's full budget, so a length-truncation here means the model couldn't
	 * finish even with its entire output allowance — an unanswerable turn that
	 * retrying at the same (already-maximal) budget cannot fix, so the bounded
	 * retry surfaces an error rather than bumping a budget the call-site clamp
	 * would pin right back to the cap.
	 */
	protected effectiveMaxOutputTokens(): number | undefined {
		return this.loopConfig.maxOutputTokens;
	}

	async run(): Promise<AgentLoopResult> {
		let result: AgentLoopResult | undefined;
		const runStartedAt = performance.now();
		recordLoopOperationalMetric("in_flight", {}, 1);
		const tracer = trace.getTracer("bound.loop");
		const loopSpan = tracer.startSpan("loop.run", {
			attributes: {
				"thread.id": this.loopConfig.threadId,
				"task.id": this.loopConfig.taskId ?? "",
			},
		});
		const loopCtx = trace.setSpan(context.active(), loopSpan);
		try {
			this.resetResilienceState();
			await this.beforeRun();
			const resolution = await this.resolveModel();
			if (resolution.kind === "error" && resolution.endRun) {
				result = this.result(resolution.endRun);
				return result;
			}
			if (resolution.kind === "error" && resolution.aborted) {
				result = this.result({ outcome: "aborted" });
				return result;
			}
			if (resolution.kind === "error" && resolution.unavailable) {
				const { notice, redrive } = resolution.unavailable;
				const error = resolution.error ?? notice ?? "model unavailable";
				if (notice !== undefined) await this.persistNotice(notice);
				result = this.result({
					error,
					outcome: "model-unavailable",
					...(redrive ? { yielded: true } : {}),
				});
				return result;
			}
			if (resolution.kind === "error" || !resolution.modelId) {
				const error = resolution.error ?? "model resolution failed";
				await this.persistAlert(`Loop error: ${error}`);
				loopSpan.setStatus({ code: SpanStatusCode.ERROR, message: error });
				result = this.result({ error, outcome: "model-resolution-failed" });
				return result;
			}
			if (resolution.max_context === undefined) {
				// No advertised context window means the loop can't budget the
				// frame. Surface it as an error rather than dispatch a turn on a
				// guessed default — the same contract the agent resolution enforces.
				const error = `Model "${resolution.modelId}" resolved but advertises no context window`;
				await this.persistAlert(`Loop error: ${error}`);
				loopSpan.setStatus({ code: SpanStatusCode.ERROR, message: error });
				result = this.result({ error, outcome: "model-resolution-failed" });
				return result;
			}

			const frameResolution = {
				...resolution,
				backend: resolution.backend,
				modelId: resolution.modelId,
				max_context: resolution.max_context,
			};
			let frame: PreparedLoopFrame = {
				resolution: frameResolution,
				...(await this.prepareFrame({ resolution: frameResolution })),
			};
			let currentDebug = frame.assembled.debug;
			// No default cap: see the ModularAgentLoopOptions.maxTurns doc comment.
			// Runaway protection is the targeted circuit breakers (loop-guards.ts)
			// plus the degenerate-turn retry bound, not a blanket turn count.
			const maxTurns = this.loopOptions.maxTurns;

			for (let turn = 1; maxTurns === undefined || turn <= maxTurns; turn++) {
				const turnOutcome = await this.runTurn({
					turn,
					frame,
					currentDebug,
					tracer,
					loopCtx,
					loopSpan,
				});
				if (turnOutcome.action === "retry") {
					if (turnOutcome.rebuildFrame) {
						// Re-assemble the frame so context written during this turn
						// (e.g. a persisted degenerate-turn notification) is included
						// in the retried request rather than relying on the stale
						// in-memory message array. beforeFrameRebuild lets a subclass
						// reset per-turn assembly caches first so the rebuild takes a
						// clean path instead of reusing warm-cache state captured for
						// the pre-retry message set. The rebuild budgets against the
						// frame's CURRENT resolution: a turn that switched models (a
						// refusal substitute, a route failover) keeps the new model's
						// context window and caps instead of snapping back to run start.
						await this.beforeFrameRebuild();
						const rebuildResolution = frame.resolution;
						frame = {
							resolution: rebuildResolution,
							...(await this.prepareFrame({ resolution: rebuildResolution })),
						};
						currentDebug = frame.assembled.debug;
					}
					turn--;
					continue;
				}
				if (turnOutcome.action === "return") {
					result = turnOutcome.result;
					return result;
				}
				currentDebug = { ...currentDebug, totalEstimated: currentDebug.totalEstimated };
			}

			const error = `Loop exceeded maxTurns=${maxTurns}`;
			await this.persistAlert(error);
			loopSpan.setStatus({ code: SpanStatusCode.ERROR, message: error });
			result = this.result({ error, outcome: "max-turns" });
			return result;
		} finally {
			try {
				await this.afterRun();
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				loopSpan.setStatus({ code: SpanStatusCode.ERROR, message });
				result = this.result({ error: message, outcome: "after-run-failed" });
			}
			const outcome = result?.outcome ?? "error";
			if (result) {
				this.recordLoopOutcome(loopSpan, result);
				recordLoopOperationalMetric("run", { outcome });
			}
			recordLoopOperationalMetric(
				"run_duration",
				{ outcome },
				Math.max(0, performance.now() - runStartedAt) / 1000,
			);
			recordLoopOperationalMetric("in_flight", {}, -1);
			loopSpan.end();
		}
	}

	cancel(): void {
		this.aborted = true;
		this.wakeAbortWaiters();
	}

	protected setPhase(next: AgentLoopState, options: { validate?: boolean } = {}): void {
		const previous = this.phase;
		const validate = options.validate !== false;
		if (validate) {
			const allowed = VALID_TRANSITIONS[previous];
			if (!allowed.includes(next)) {
				this.onInvalidPhaseTransition(previous, next, allowed);
			}
		}
		this.phase = next;
		this.onPhaseChange(previous, next);
	}

	protected enterPhaseOverlay(overlay: AgentLoopState): AgentLoopState {
		const previous = this.phase;
		this.setPhase(overlay, { validate: false });
		return previous;
	}

	protected restorePhase(previous: AgentLoopState): void {
		this.setPhase(previous, { validate: false });
	}

	protected onPhaseChange(_previous: AgentLoopState, _next: AgentLoopState): void {}

	protected onInvalidPhaseTransition(
		_previous: AgentLoopState,
		_next: AgentLoopState,
		_allowed: readonly AgentLoopState[],
	): void {}

	protected beforeRun(): Promise<void> | void {}

	protected afterRun(): Promise<void> | void {}

	protected async runTurn(input: {
		turn: number;
		frame: PreparedLoopFrame;
		currentDebug: LoopContextAssemblyResult["debug"];
		tracer: ReturnType<typeof trace.getTracer>;
		loopCtx: ReturnType<typeof context.active>;
		loopSpan: Span;
	}): Promise<LoopDecisionOutcome> {
		const { turn, frame, currentDebug, tracer, loopCtx, loopSpan } = input;
		if (this.shouldAbort()) {
			await this.recordTurn({
				threadId: this.loopConfig.threadId,
				taskId: this.loopConfig.taskId,
				modelId: frame.resolution.modelId,
				response: this.parseResponseChunks([]),
				status: "aborted",
				contextDebug: currentDebug,
			});
			return {
				action: "return",
				result: this.result({
					outcome: this.shouldYield() ? "yielded" : "aborted",
					yielded: this.shouldYield() || undefined,
				}),
			};
		}
		if (this.shouldYield()) {
			return { action: "return", result: this.result({ yielded: true, outcome: "yielded" }) };
		}

		const turnSpan = tracer.startSpan(
			"loop.turn",
			{
				attributes: {
					"thread.id": this.loopConfig.threadId,
					"task.id": this.loopConfig.taskId ?? "",
					"model.id": frame.resolution.modelId,
					"loop.turn": turn,
				},
			},
			loopCtx,
		);
		const chunks: StreamChunk[] = [];
		const turnStartedAt = performance.now();
		let turnMetricRecorded = false;
		const recordTurnMetric = (outcome: string): void => {
			if (turnMetricRecorded) return;
			turnMetricRecorded = true;
			recordLoopOperationalMetric("turn", { outcome });
			recordLoopOperationalMetric(
				"turn_duration",
				{ outcome },
				Math.max(0, performance.now() - turnStartedAt) / 1000,
			);
		};
		// Activate the turn span as the current context for the whole turn body so
		// downstream spans (model call, tool dispatch) nest under loop.turn.
		const turnCtx = trace.setSpan(loopCtx, turnSpan);
		try {
			return await context.with(turnCtx, async (): Promise<LoopDecisionOutcome> => {
				await this.beforeTurn(turn, frame);
				const callOutcome = await this.callModelForTurn(frame, chunks, turn, currentDebug, {
					loopSpan,
					turnSpan,
				});
				if (callOutcome.action !== "continue") {
					return callOutcome;
				}

				const parsed = this.parseResponseChunks(chunks);
				const { parseDecision, recordDecision } = await traceLoopPhase(
					"loop.record_turn",
					async () => {
						const parseDecision = await this.afterParse(parsed, frame, turn);
						const turnId = await this.recordParsedTurn(parsed, frame, currentDebug, turnSpan);
						const recordDecision = await this.afterRecord(parsed, frame, turnId, turn);
						return { parseDecision, recordDecision };
					},
				);
				// A turn afterParse already ended (yield to queued work, cancellation)
				// is not degenerate: it stopped on purpose, so it must not persist an
				// empty-stream notice and retry a frame the yield is about to re-batch
				// (#737).
				const degenerateDecision: LoopTurnDecision =
					parseDecision.action === "continue"
						? this.checkDegenerateRetry(parsed)
						: { action: "continue" };
				const decision =
					recordDecision.action !== "continue"
						? recordDecision
						: degenerateDecision.action !== "continue"
							? degenerateDecision
							: parseDecision;
				const decisionOutcome = await this.applyTurnDecision(
					decision,
					{ loopSpan, turnSpan },
					recordTurnMetric,
				);
				if (decisionOutcome.action !== "continue") {
					return decisionOutcome;
				}

				if (parsed.toolCalls.length === 0) {
					await traceLoopPhase("loop.response_persist", () =>
						this.handleFinalResponse(parsed, frame),
					);
					turnSpan.addEvent("bound.loop.turn.outcome", { "loop.turn.outcome": "completed" });
					recordTurnMetric("completed");
					turnSpan.setStatus({ code: SpanStatusCode.OK });
					turnSpan.end();
					return { action: "return", result: this.result({ outcome: "completed" }) };
				}

				const toolDecision = await this.handleToolCalls(parsed, frame, turn);
				const toolOutcome = await this.applyTurnDecision(
					toolDecision,
					{ loopSpan, turnSpan },
					recordTurnMetric,
				);
				if (toolOutcome.action !== "continue") {
					return toolOutcome;
				}
				turnSpan.addEvent("bound.loop.turn.outcome", { "loop.turn.outcome": "tools_dispatched" });
				recordTurnMetric("tools_dispatched");
				turnSpan.setStatus({ code: SpanStatusCode.OK });
				turnSpan.end();
				return { action: "continue" };
			});
		} catch (error) {
			recordTurnMetric(this.aborted ? "aborted" : "error");
			return {
				action: "return",
				result: await this.handleTurnError(error, frame, chunks, currentDebug, {
					loopSpan,
					turnSpan,
				}),
			};
		} finally {
			// Every precommitted dispatch settles before the turn hands control back
			// (an abort-released dispatch counts as settled; see close()).
			await this.closeToolPrecommit();
		}
	}

	protected async callModelForTurn(
		frame: PreparedLoopFrame,
		chunks: StreamChunk[],
		turn: number,
		currentDebug: LoopContextAssemblyResult["debug"],
		spans: LoopDecisionSpans,
	): Promise<LoopDecisionOutcome> {
		try {
			chunks.push(...(await this.callModel(frame, turn)));
			return { action: "continue" };
		} catch (error) {
			const decision = await this.handleModelError(error, frame, chunks, turn);
			if (decision.action === "continue") {
				throw error;
			}
			// A handled terminal model error (e.g. a host that salvaged a partial
			// response and returned { action: "error" }) still bypasses
			// handleTurnError, so record the failed/aborted turn here for
			// observability. Parses any partial chunks for token attribution.
			if (decision.action === "error") {
				await this.recordTurn({
					threadId: this.loopConfig.threadId,
					taskId: this.loopConfig.taskId,
					modelId: frame.resolution.modelId,
					response: this.parseResponseChunks(chunks),
					status: this.aborted ? "aborted" : "error",
					contextDebug: currentDebug,
				});
			}
			return this.applyTurnDecision(decision, spans);
		}
	}

	protected async recordParsedTurn(
		parsed: ParsedResponse,
		frame: PreparedLoopFrame,
		currentDebug: LoopContextAssemblyResult["debug"],
		turnSpan: Span,
	): Promise<string | null> {
		const turnId = await this.recordTurn({
			threadId: this.loopConfig.threadId,
			taskId: this.loopConfig.taskId,
			modelId: frame.resolution.modelId,
			response: parsed,
			// Status is the turn's true outcome, not an optimistic default:
			//  - abort: a mid-stream abort breaks collection before the done chunk,
			//    leaving a 0/0 parse. afterParse still runs to emit any cancel notice.
			//  - error: a TERMINAL degenerate turn — no tool call and no text (at
			//    most thinking) WITH retries exhausted, so checkDegenerateRetry will
			//    surface an error instead of retrying. Recording it as success would
			//    be the silent-'ok' bug that let dropped streams read as completed.
			//  - success: produced a tool call or text, OR a degenerate turn that
			//    will still be retried — a transient blip the loop recovers from, so
			//    it must not read as a terminal failure (otherwise introspect's
			//    latest-status check and error_count count a recovered turn as a
			//    hard error).
			status: this.shouldAbort()
				? "aborted"
				: this.isTerminalDegenerateTurn(parsed)
					? "error"
					: "success",
			contextDebug: currentDebug,
		});
		const thinkingChars = parsed.thinking?.length ?? 0;
		turnSpan.setAttributes({
			"turn.id": turnId ?? "",
			"llm.input_tokens": parsed.usage.inputTokens,
			"llm.output_tokens": parsed.usage.outputTokens,
			"llm.cache_read_tokens": parsed.usage.cacheReadTokens ?? 0,
			"llm.cache_write_tokens": parsed.usage.cacheWriteTokens ?? 0,
			"llm.thinking_chars": thinkingChars,
			"context.messages_in_flight": frame.messages.length,
		});
		return turnId;
	}

	protected async handleTurnError(
		error: unknown,
		frame: PreparedLoopFrame,
		chunks: StreamChunk[],
		currentDebug: LoopContextAssemblyResult["debug"],
		spans: Required<LoopDecisionSpans>,
	): Promise<AgentLoopResult> {
		const message = error instanceof Error ? error.message : String(error);
		await this.recordTurn({
			threadId: this.loopConfig.threadId,
			taskId: this.loopConfig.taskId,
			modelId: frame.resolution.modelId,
			response: this.parseResponseChunks(chunks),
			status: this.aborted ? "aborted" : "error",
			contextDebug: currentDebug,
		});
		await this.persistAlert(`Loop error: ${message}`);
		const outcome = this.aborted ? "aborted" : "error";
		spans.turnSpan.addEvent("bound.loop.turn.outcome", { "loop.turn.outcome": outcome });
		spans.turnSpan.setStatus({ code: SpanStatusCode.ERROR, message });
		spans.turnSpan.end();
		spans.loopSpan.setStatus({ code: SpanStatusCode.ERROR, message });
		return this.result({ error: message, outcome: "model-failed" });
	}

	protected async applyTurnDecision(
		decision: LoopTurnDecision,
		spans: LoopDecisionSpans = {},
		recordMetric?: (outcome: string) => void,
	): Promise<LoopDecisionOutcome> {
		switch (decision.action) {
			case "continue":
				return { action: "continue" };
			case "retry":
				recordMetric?.("retry");
				spans.turnSpan?.setStatus({ code: SpanStatusCode.OK });
				spans.turnSpan?.end();
				return { action: "retry", rebuildFrame: decision.rebuildFrame };
			case "yield":
				recordMetric?.("yielded");
				spans.turnSpan?.setStatus({ code: SpanStatusCode.OK });
				spans.turnSpan?.end();
				return { action: "return", result: this.result({ yielded: true, outcome: "yielded" }) };
			case "stop": {
				const outcome = decision.outcome ?? "completed";
				recordMetric?.(outcome);
				const isGuard = outcome.startsWith("guard:");
				spans.turnSpan?.setStatus(
					isGuard
						? { code: SpanStatusCode.ERROR, message: decision.reason }
						: { code: SpanStatusCode.OK },
				);
				spans.turnSpan?.end();
				if (isGuard)
					spans.loopSpan?.setStatus({ code: SpanStatusCode.ERROR, message: decision.reason });
				return {
					action: "return",
					result: this.result({
						outcome,
						...(isGuard ? { error: decision.reason ?? outcome } : {}),
					}),
				};
			}
			case "error":
				recordMetric?.("error");
				spans.turnSpan?.setStatus({ code: SpanStatusCode.ERROR, message: decision.error });
				spans.turnSpan?.end();
				spans.loopSpan?.setStatus({ code: SpanStatusCode.ERROR, message: decision.error });
				return { action: "return", result: this.result({ error: decision.error }) };
		}
	}

	protected beforeTurn(_turn: number, _frame: PreparedLoopFrame): Promise<void> | void {}

	/**
	 * Called immediately before a `rebuildFrame` retry re-runs prepareFrame.
	 * Base is a no-op; subclasses that carry per-turn context-assembly caches
	 * (e.g. the warm/cold prompt-cache turn state) override this to reset them so
	 * the rebuild reflects the post-retry message set rather than reusing state
	 * captured for the message set that produced the degenerate turn.
	 */
	protected beforeFrameRebuild(): Promise<void> | void {}

	protected afterParse(
		_parsed: ParsedResponse,
		_frame: PreparedLoopFrame,
		_turn: number,
	): Promise<LoopTurnDecision> | LoopTurnDecision {
		return { action: "continue" };
	}

	protected afterRecord(
		_parsed: ParsedResponse,
		_frame: PreparedLoopFrame,
		_turnId: string | null,
		_turn: number,
	): Promise<LoopTurnDecision> | LoopTurnDecision {
		return { action: "continue" };
	}

	protected abstract resolveModel(): LoopModelResolution | Promise<LoopModelResolution>;

	protected abstract prepareFrame(input: {
		resolution: PreparedLoopFrame["resolution"];
	}): Promise<Omit<PreparedLoopFrame, "resolution">>;

	protected async callModel(frame: PreparedLoopFrame, _turn: number): Promise<StreamChunk[]> {
		const chunks: StreamChunk[] = [];
		let attempt = 0;
		this.modelCallDeliveredOutput = false;
		this.toolPrecommit = this.createToolPrecommitter(frame, _turn);
		for (;;) {
			const requestSpan = trace.getTracer("bound.loop").startSpan(
				"llm.request",
				{
					attributes: {
						"llm.provider": frame.resolution.modelId,
						"llm.retry": attempt,
					},
				},
				context.active(),
			);
			const startedAt = performance.now();
			let firstChunkAt: number | null = null;
			let chunkCount = 0;
			await this.beforeModelStreamAttempt(frame, _turn, attempt);
			try {
				const stream = await this.openModelStream(frame, _turn, attempt);
				const source =
					stream.useSilenceTimeout === false
						? stream.chunks
						: this.withSilenceTimeout(
								stream.chunks,
								stream.silenceTimeoutMs ??
									this.loopOptions.silenceTimeoutMs ??
									DEFAULT_SILENCE_TIMEOUT_MS,
								stream.onSilenceHeartbeat ?? this.loopConfig.onActivity,
							);
				for await (const chunk of source) {
					if (firstChunkAt === null) firstChunkAt = performance.now();
					chunkCount++;
					if (this.shouldAbort()) break;
					// A queued message never preempts a tool round the model already
					// started: once a call was precommitted, the stream runs to its end
					// and the host yields after the round persists.
					if (this.shouldYield() && !this.toolPrecommit?.hasPending()) {
						this.onModelStreamYield(frame, _turn, attempt);
						this.aborted = true;
						break;
					}
					if (chunk.type === "heartbeat") {
						this.loopConfig.onActivity?.();
						continue;
					}
					await this.afterModelStreamChunk(chunk, chunks, frame, _turn, attempt);
					// Only a chunk carrying output blocks failover; a contentless
					// stream-start part before a route error does not (#768).
					if (isModelOutputChunk(chunk)) this.modelCallDeliveredOutput = true;
					this.loopConfig.onStreamChunk?.(chunk);
					chunks.push(chunk);
					// Observed only after delivery: a delivered call is never retried,
					// so a precommitted tool can't be replayed by a second stream.
					this.toolPrecommit?.observe(chunk);
				}
				this.toolPrecommit?.stopAccepting();
				requestSpan.setAttributes({
					"llm.chunk_count": chunkCount,
					"llm.first_chunk_delay_ms":
						firstChunkAt === null ? -1 : Math.round(firstChunkAt - startedAt),
				});
				requestSpan.setStatus({ code: SpanStatusCode.OK });
				requestSpan.end();
				await this.afterModelStreamComplete(chunks, frame, _turn, attempt);
				return chunks;
			} catch (error) {
				const statusCode = getLlmStatusCode(error);
				const retryable = isTransientLLMError(error) || isRateLimitStatus(statusCode, "");
				requestSpan.setAttributes({
					"llm.chunk_count": chunkCount,
					"llm.first_chunk_delay_ms":
						firstChunkAt === null ? -1 : Math.round(firstChunkAt - startedAt),
					"llm.error.class":
						statusCode === 401 || statusCode === 403
							? "auth"
							: isRateLimitStatus(statusCode, "")
								? "rate_limit"
								: "provider",
					"llm.retryable": retryable,
				});
				requestSpan.setStatus({ code: SpanStatusCode.ERROR, message: "provider stream failed" });
				requestSpan.end();
				this.toolPrecommit?.halt();
				await this.afterModelStreamError(error, chunks, frame, _turn, attempt);
				if (
					!this.modelCallDeliveredOutput &&
					(await this.shouldRetryModelStreamError(error, chunks, frame, _turn, attempt))
				) {
					attempt++;
					chunks.length = 0;
					continue;
				}
				throw error;
			}
		}
	}

	protected beforeModelStreamAttempt(
		_frame: PreparedLoopFrame,
		_turn: number,
		_attempt: number,
	): Promise<void> | void {}

	protected async openModelStream(
		frame: PreparedLoopFrame,
		_turn: number,
		_attempt: number,
	): Promise<LoopModelStream> {
		if (!frame.resolution.backend) {
			throw new Error("Loop model resolution did not provide a backend");
		}
		return {
			chunks: frame.resolution.backend.chat({
				threadId: this.loopConfig.threadId,
				messages: frame.messages,
				system: frame.assembled.systemPrompt || undefined,
				tools: frame.toolDefinitions.length > 0 ? frame.toolDefinitions : undefined,
				max_tokens: this.effectiveMaxOutputTokens(),
				signal: this.loopConfig.abortSignal,
			}),
			silenceTimeoutMs: this.loopOptions.silenceTimeoutMs ?? DEFAULT_SILENCE_TIMEOUT_MS,
			onSilenceHeartbeat: this.loopConfig.onActivity,
		};
	}

	protected afterModelStreamChunk(
		_chunk: StreamChunk,
		_chunks: StreamChunk[],
		_frame: PreparedLoopFrame,
		_turn: number,
		_attempt: number,
	): Promise<void> | void {}

	protected afterModelStreamComplete(
		_chunks: StreamChunk[],
		_frame: PreparedLoopFrame,
		_turn: number,
		_attempt: number,
	): Promise<void> | void {}

	protected afterModelStreamError(
		_error: unknown,
		_chunks: StreamChunk[],
		_frame: PreparedLoopFrame,
		_turn: number,
		_attempt: number,
	): Promise<void> | void {}

	protected shouldRetryModelStreamError(
		_error: unknown,
		_chunks: StreamChunk[],
		_frame: PreparedLoopFrame,
		_turn: number,
		_attempt: number,
	): Promise<boolean> | boolean {
		return false;
	}

	protected onModelStreamYield(_frame: PreparedLoopFrame, _turn: number, _attempt: number): void {}

	/**
	 * Generic model-error recovery. First retries transient transport faults with
	 * exponential backoff (5xx) or no backoff (timeouts), bounded by
	 * maxTransientRetries, on the SAME route so a blip keeps its prompt cache.
	 * Once that budget is spent — or immediately for a non-transient route
	 * failure (rate limit, quota, auth, driver-bug 400) — delegates to the
	 * overridable onRouteFailure hook (host route-failover policy, spec §7.1).
	 * A model refusal is not a route failure and never reaches the hook.
	 * Everything unrecovered is terminal via onModelErrorTerminal.
	 *
	 * Once the failed call delivered output downstream, nothing is retried: a
	 * same-route retry and a failover alike would replay that output. The error
	 * goes straight to terminal handling. A host can also decline the same-route
	 * transient retry for a failure that already exhausted the route
	 * (shouldRetrySameRoute), sending it to onRouteFailure immediately.
	 *
	 * Returning { action: "continue" } means "I did not handle this" — the base
	 * turn loop then rethrows the original error so it surfaces as a turn failure.
	 */
	protected async handleModelError(
		error: unknown,
		frame: PreparedLoopFrame,
		chunks: StreamChunk[],
		_turn: number,
	): Promise<LoopTurnDecision> {
		if (this.modelCallDeliveredOutput) {
			return this.onModelErrorTerminal(error, chunks, frame);
		}
		const maxTransientRetries =
			this.loopOptions.maxTransientRetries ?? DEFAULT_MAX_TRANSIENT_RETRIES;
		if (
			isTransientLLMError(error) &&
			this.transportRetries < maxTransientRetries &&
			this.shouldRetrySameRoute(error, frame)
		) {
			this.transportRetries++;
			const statusCode = getLlmStatusCode(error);
			const isServerFault = statusCode !== undefined && statusCode >= 500;
			// A DNS or refused-connection failure resent immediately hits the same
			// dead resolver or port, so it waits like a 5xx. A timeout already spent
			// its wait on the wire and retries at once.
			const backs = isServerFault || isConnectionLevelError(error);
			const baseMs = this.loopOptions.transientBackoffBaseMs ?? DEFAULT_TRANSIENT_BACKOFF_BASE_MS;
			const backoffMs = backs ? baseMs * 2 ** (this.transportRetries - 1) : 0;
			this.runtime.logger.warn("[loop] Transient model error, retrying", {
				attempt: this.transportRetries,
				max: maxTransientRetries,
				backoffMs,
				statusCode: statusCode ?? null,
				error: error instanceof Error ? error.message : String(error),
			});
			if (backoffMs > 0 && !(await this.waitUnlessAborted(backoffMs))) {
				return { action: "stop", outcome: "aborted", reason: "cancelled during transient backoff" };
			}
			if (this.aborted) {
				return { action: "stop", outcome: "aborted", reason: "cancelled before transient retry" };
			}
			return { action: "retry" };
		}

		if (!this.aborted && isRouteFailure(error)) {
			const failoverDecision = await this.onRouteFailure(error, frame);
			if (failoverDecision) {
				return failoverDecision;
			}
		}

		return this.onModelErrorTerminal(error, chunks, frame);
	}

	/**
	 * Whether a transient failure should be retried on the SAME route before
	 * route failover. Default true (a blip keeps its prompt cache). A host returns
	 * false when the failure already spent the route's own wait — e.g. a relay
	 * whose every dispatched host timed out — so retrying it only repeats the
	 * same deadline.
	 */
	protected shouldRetrySameRoute(_error: unknown, _frame: PreparedLoopFrame): boolean {
		return true;
	}

	/**
	 * Host hook for a classified route failure (spec §7.1): rate limit, quota,
	 * 5xx, auth, driver-bug 400, or transport. Return a decision (typically
	 * { action: "retry" } after switching to the next route for the same model)
	 * to recover, or null to fall through to terminal handling. Default: no
	 * failover available.
	 */
	protected onRouteFailure(
		_error: unknown,
		_frame: PreparedLoopFrame,
	): Promise<LoopTurnDecision | null> | LoopTurnDecision | null {
		return null;
	}

	/**
	 * Terminal model-error handling once retries and fallback are exhausted.
	 * Default returns { action: "continue" }, signalling "not specially handled"
	 * — the base turn loop then rethrows the original error into handleTurnError,
	 * which records the failed turn and persists a "Loop error: …" alert. Hosts
	 * override to salvage partial responses, emit richer alerts, and return an
	 * explicit { action: "error" } to take over terminal handling.
	 */
	protected onModelErrorTerminal(
		_error: unknown,
		_chunks: StreamChunk[],
		_frame: PreparedLoopFrame,
	): Promise<LoopTurnDecision> | LoopTurnDecision {
		return { action: "continue" };
	}

	/**
	 * A turn is degenerate when the model emitted THINKING but then produced no
	 * actionable output — no tool call and no text. Two distinct causes share
	 * this symptom: an output-budget truncation (finishReason="length") and a
	 * dropped inference stream (finishReason="stop" or absent, e.g. relay /
	 * transport death). Both leave the model cut off mid-reasoning with nothing
	 * the loop can act on.
	 *
	 * The thinking requirement is the discriminator that separates this failure
	 * from a legitimate empty completion: a model that returns no thinking, no
	 * text, and no tool call has deliberately ended (e.g. an empty-text turn
	 * after a tool round-trip), which the loop treats as a clean stop. A
	 * fully-empty completion (no thinking either) from a store:false provider is
	 * handled at the driver layer (withEmptyRetry), not here.
	 *
	 * A `content-filter` finish is a deliberate safety termination, not a
	 * truncation or dropped stream, so it is never degenerate — retrying would
	 * re-prompt the model past its own safety stop. handleFinalResponse surfaces
	 * it instead.
	 *
	 * Pure predicate over the parsed response — no host dependencies.
	 */
	protected isDegenerateTurn(parsed: ParsedResponse): boolean {
		if (parsed.finishReason === "content-filter") {
			return false;
		}
		if (parsed.toolCalls.length > 0) {
			return false;
		}
		// A length-truncated turn whose only text is a cut-off imitation of the
		// persisted content-block format (`[{"type":...` that no longer parses) is a
		// runaway, not an answer: the model spent its whole output budget forging a
		// transcript row. Treat it like a thinking-only truncation.
		if (parsed.finishReason === "length" && isTruncatedBlockArrayText(parsed.textContent)) {
			return true;
		}
		const hadThinking = Boolean(
			parsed.thinking || parsed.thinkingRedactedData || parsed.thinkingEncryptedContent,
		);
		return hadThinking && !parsed.textContent;
	}

	/**
	 * A degenerate turn is TERMINAL when its retry budget is exhausted, i.e.
	 * checkDegenerateRetry will surface an error instead of retrying. Used to
	 * decide turn status at record time: an intermediate degenerate turn that
	 * will be retried is a transient blip recorded as success, so a recovered
	 * thread never leaves an "error" turn row for introspect / error_count to
	 * misread as a hard failure. Mirrors the bound used in checkDegenerateRetry.
	 */
	protected isTerminalDegenerateTurn(parsed: ParsedResponse): boolean {
		if (!this.isDegenerateTurn(parsed)) {
			return false;
		}
		const degenerateRetryMax = this.loopOptions.degenerateRetryMax ?? DEFAULT_DEGENERATE_RETRY_MAX;
		return this.degenerateRetries >= degenerateRetryMax;
	}

	/**
	 * Degenerate-turn recovery: notify the model that its previous response
	 * produced no actionable output and retry the SAME output-token budget,
	 * bounded by degenerateRetryMax. We do NOT bump the budget — the provider's
	 * real output ceiling is unknown, so doubling risks a request-time 400; the
	 * model is instead asked (via the persisted notification) to respond, more
	 * concisely if it was truncated. On exhaustion, returns { action: "error" }
	 * so the loop surfaces a terminal failure rather than silently going IDLE.
	 */
	protected checkDegenerateRetry(parsed: ParsedResponse): LoopTurnDecision {
		if (!this.isDegenerateTurn(parsed)) {
			return { action: "continue" };
		}
		const degenerateRetryMax = this.loopOptions.degenerateRetryMax ?? DEFAULT_DEGENERATE_RETRY_MAX;
		if (this.degenerateRetries >= degenerateRetryMax) {
			this.runtime.logger.warn(
				"[loop] Degenerate turn (no actionable output) persisted after retries; surfacing error",
				{
					finishReason: parsed.finishReason ?? null,
					retries: this.degenerateRetries,
					maxRetries: degenerateRetryMax,
				},
			);
			const retryWord = this.degenerateRetries === 1 ? "retry" : "retries";
			return {
				action: "error",
				error: `Inference produced no actionable output (no text or tool call) after ${this.degenerateRetries} ${retryWord}.`,
			};
		}
		this.degenerateRetries++;
		this.runtime.logger.warn(
			"[loop] Degenerate turn (no actionable output), notifying and retrying with same budget",
			{
				finishReason: parsed.finishReason ?? null,
				retry: this.degenerateRetries,
				maxRetries: degenerateRetryMax,
			},
		);
		this.notifyDegenerateTurn(parsed);
		return { action: "retry", rebuildFrame: true };
	}

	/**
	 * Inject a notification, visible to the model on the retry, that the previous
	 * turn produced no actionable output. The base implementation is a no-op
	 * (the mock/test loop has no persistence semantics for this); production
	 * subclasses persist a developer-role message that the next rebuilt frame
	 * re-assembles into context.
	 */
	protected notifyDegenerateTurn(_parsed: ParsedResponse): void {}

	/** Persist a terminal assistant response using the host's complete response strategy. */
	protected abstract handleFinalResponse(
		parsed: ParsedResponse,
		frame: PreparedLoopFrame,
	): Promise<void>;

	protected async handleToolCalls(
		parsed: ParsedResponse,
		frame: PreparedLoopFrame,
		turn: number,
	): Promise<LoopTurnDecision> {
		const preGuardDecision = await this.runPreExecutionGuards(parsed);
		if (preGuardDecision.action !== "continue") {
			return preGuardDecision;
		}

		const beforeDecision = await this.beforeToolRoundTrip(parsed, frame, turn);
		if (beforeDecision.action !== "continue") {
			return beforeDecision;
		}

		const precommitPhase = this.toolPrecommitPhase;
		this.toolPrecommitPhase = null;
		const batch = precommitPhase
			? await this.runOpenPhase(precommitPhase, () =>
					this.executeToolRoundTrip(parsed, frame, turn),
				)
			: await traceLoopPhase("loop.tool_execute", () =>
					this.executeToolRoundTrip(parsed, frame, turn),
				);
		this.recordToolErrorSignatures(batch);
		const executionDecision = await traceLoopPhase("loop.tool_post_execute", () =>
			this.afterToolExecution(parsed, frame, batch, turn),
		);
		if (executionDecision.action !== "continue") {
			return executionDecision;
		}

		await traceLoopPhase("loop.tool_persist", () =>
			this.persistToolMessages(parsed, frame, batch, turn),
		);
		const persistenceDecision = await traceLoopPhase("loop.post_persist", () =>
			this.afterToolPersistence(parsed, frame, batch, turn),
		);
		if (persistenceDecision.action !== "continue") {
			return persistenceDecision;
		}
		return traceLoopPhase("loop.post_execution_guards", () =>
			this.runPostExecutionGuards(batch, frame),
		);
	}

	/**
	 * Pre-execution circuit breakers: abort runaway loops where the model keeps
	 * emitting truncated tool calls or byte-identical calls turn after turn.
	 * Runs before any tool executes, so it costs nothing when it fires.
	 */
	protected async runPreExecutionGuards(parsed: ParsedResponse): Promise<LoopTurnDecision> {
		const firstTruncated = parsed.toolCalls.find((tc) => hasUnparseableArgs(tc));
		if (firstTruncated) {
			if (this.lastTruncatedToolName === firstTruncated.name) {
				this.consecutiveTruncatedTurns++;
			} else {
				this.consecutiveTruncatedTurns = 1;
				this.lastTruncatedToolName = firstTruncated.name;
			}
			if (this.consecutiveTruncatedTurns >= this.guardThresholds.maxConsecutiveTruncatedTurns) {
				return this.tripGuard(
					"truncated",
					`[Agent loop aborted] Detected ${this.consecutiveTruncatedTurns} consecutive turns with ${firstTruncated.truncated ? "truncated" : "unparseable"} "${firstTruncated.name}" tool-call arguments. Aborting to prevent runaway token usage.`,
				);
			}
		} else {
			this.consecutiveTruncatedTurns = 0;
			this.lastTruncatedToolName = null;
		}

		const turnSignature = toolCallSignature(parsed.toolCalls);
		if (this.lastToolCallSignature === turnSignature) {
			this.consecutiveDuplicateToolCalls++;
		} else {
			this.consecutiveDuplicateToolCalls = 1;
			this.lastToolCallSignature = turnSignature;
			this.duplicateNudgeInjected = false;
		}
		if (
			this.consecutiveDuplicateToolCalls >= this.guardThresholds.maxConsecutiveDuplicateToolCalls
		) {
			const dupToolNames = [...new Set(parsed.toolCalls.map((tc) => tc.name))].join(", ");
			return this.tripGuard(
				"duplicate",
				`[Agent loop aborted] Detected ${this.consecutiveDuplicateToolCalls} consecutive turns issuing the identical tool call(s) ("${dupToolNames}"). Aborting to prevent runaway token usage.`,
				`[Agent loop guard] duplicate — this turn was stopped after the same "${dupToolNames}" call repeated ${this.consecutiveDuplicateToolCalls} times in a row without progress. No further work is running for it; send a message to continue or re-plan.`,
			);
		}

		return { action: "continue" };
	}

	/**
	 * Update the identical-error and routing-error signature chains from a
	 * completed tool batch. The routing chain only advances for results the host
	 * classifies as routing errors (classifyToolResultError); the base classifier
	 * never returns "routing", so the routing breaker is inert unless overridden.
	 */
	protected recordToolErrorSignatures(batch: LoopToolExecutionBatch): void {
		const results = batch.results;
		const turnErrorSignature = toolErrorSignature(results);
		if (turnErrorSignature !== null && turnErrorSignature === this.lastErrorSignature) {
			this.consecutiveErrorSignature++;
		} else {
			this.consecutiveErrorSignature = turnErrorSignature !== null ? 1 : 0;
			this.lastErrorSignature = turnErrorSignature;
			this.errorNudgeInjected = false;
		}

		const allRoutingErrors =
			results.length > 0 &&
			results.every((r) => this.classifyToolResultError(r.result) === "routing");
		const turnRoutingErrorSignature = allRoutingErrors ? toolErrorSignature(results) : null;
		if (
			turnRoutingErrorSignature !== null &&
			turnRoutingErrorSignature === this.lastRoutingErrorSignature
		) {
			this.consecutiveRoutingErrorSignature++;
		} else {
			this.consecutiveRoutingErrorSignature = turnRoutingErrorSignature !== null ? 1 : 0;
			this.lastRoutingErrorSignature = turnRoutingErrorSignature;
		}
	}

	/**
	 * Post-execution circuit breakers: hard-abort on a routing-error or
	 * identical-error chain, and inject a single corrective nudge before the
	 * generic error abort. Runs after persistence so tool results are recorded.
	 */
	protected async runPostExecutionGuards(
		batch: LoopToolExecutionBatch,
		frame: PreparedLoopFrame,
	): Promise<LoopTurnDecision> {
		const results = batch.results;
		if (
			this.consecutiveRoutingErrorSignature >=
			this.guardThresholds.maxConsecutiveRoutingErrorToolCalls
		) {
			const lastResult = results[results.length - 1];
			const errToolNames = [...new Set(results.map((r) => r.toolCall.name))].join(", ");
			return this.tripGuard(
				"routing-error",
				`[Agent loop aborted] The "${errToolNames}" tool returned a cross-tool routing error ${this.consecutiveRoutingErrorSignature} turns in a row. Last error: ${truncateForNudge(lastResult?.result.content ?? "")}`,
			);
		}
		if (this.consecutiveErrorSignature >= this.guardThresholds.maxConsecutiveErrorToolCalls) {
			const lastResult = results[results.length - 1];
			const errToolNames = [...new Set(results.map((r) => r.toolCall.name))].join(", ");
			return this.tripGuard(
				"identical-error",
				`[Agent loop aborted] The "${errToolNames}" tool returned the identical error ${this.consecutiveErrorSignature} turns in a row. Last error: ${truncateForNudge(lastResult?.result.content ?? "")}`,
			);
		}
		if (
			!this.errorNudgeInjected &&
			this.consecutiveErrorSignature >= this.guardThresholds.errorSignatureNudgeAt
		) {
			const lastResult = results[results.length - 1];
			const errToolNames = [...new Set(results.map((r) => r.toolCall.name))].join(", ");
			const nudge = `[Loop guard] The "${errToolNames}" tool has returned the same error ${this.consecutiveErrorSignature} times in a row. Stop and re-read the error. Error: ${truncateForNudge(lastResult?.result.content ?? "")}`;
			this.emitLoopGuardNudge(nudge);
			// Inject into the live message array too, so the model actually reads
			// the corrective nudge on the next turn — not just the persisted log.
			frame.messages.push({ role: "developer", content: nudge });
			this.errorNudgeInjected = true;
		}
		// The duplicate-call chain is counted pre-execution, but its nudge lands
		// here — after the tool results are persisted — so the developer message
		// never splits an assistant tool_use from its tool_result.
		if (
			!this.duplicateNudgeInjected &&
			this.consecutiveDuplicateToolCalls >= this.guardThresholds.duplicateToolCallNudgeAt &&
			this.consecutiveDuplicateToolCalls < this.guardThresholds.maxConsecutiveDuplicateToolCalls
		) {
			const dupToolNames = [...new Set(results.map((r) => r.toolCall.name))].join(", ");
			const remaining =
				this.guardThresholds.maxConsecutiveDuplicateToolCalls - this.consecutiveDuplicateToolCalls;
			const nudge = `[Loop guard] You have issued the same "${dupToolNames}" call with the same arguments ${this.consecutiveDuplicateToolCalls} turns in a row. Repeating it is not making progress, and the turn will be aborted after ${remaining} more repeat(s). Change strategy now: if you are waiting on external state, schedule a deferred \`task\` to check back later instead of polling inline; delegate the work; or stop and tell the user the current status and what you are waiting on.`;
			this.emitLoopGuardNudge(nudge);
			frame.messages.push({ role: "developer", content: nudge });
			this.duplicateNudgeInjected = true;
		}
		return { action: "continue" };
	}

	/**
	 * Notify that a circuit breaker tripped and the loop is stopping. Default
	 * surfaces the message as an alert so resilient extension agents see trips
	 * without extra wiring; hosts override to persist a developer message, etc.
	 */
	protected onLoopGuardTripped(_reason: LoopGuardReason, _detail: string): void {}

	/**
	 * Stop the turn on a tripped breaker. `alert` is the user-visible status line
	 * persisted via persistAlert (defaults to the bare `[Agent loop guard] <reason>`
	 * marker); `detail` goes to onLoopGuardTripped for the model-facing log.
	 */
	protected async tripGuard(
		reason: LoopGuardReason,
		detail: string,
		alert: string = `[Agent loop guard] ${reason}`,
	): Promise<LoopTurnDecision> {
		try {
			await this.persistAlert(alert);
		} catch (error) {
			this.runtime.logger.warn("[loop] Failed to persist guard alert", {
				reason,
				error: error instanceof Error ? error.message : String(error),
			});
		}
		this.onLoopGuardTripped(reason, detail);
		return { action: "stop", outcome: `guard:${reason}`, reason: `loop guard tripped: ${reason}` };
	}

	/**
	 * Emit the one-shot corrective nudge before a hard error abort. Default
	 * surfaces it as an alert; hosts override to inject a developer message into
	 * the conversation so the model actually sees it next turn.
	 */
	protected emitLoopGuardNudge(detail: string): void {
		void this.persistAlert(detail);
	}

	/**
	 * Classify a tool result for the error-chain breakers. The base loop has no
	 * cross-tool routing knowledge, so it only distinguishes generic errors from
	 * success. Hosts override to detect routing/redirect errors and arm the
	 * short-fuse routing breaker.
	 */
	protected classifyToolResultError(result: ToolExecutionResult): ToolResultErrorKind {
		return result.exitCode !== 0 ? "generic" : null;
	}

	/**
	 * Tool precommit (#604). A host opts in per call by overriding
	 * isToolCallPrecommittable + startPrecommittedToolCall; the base default
	 * precommits nothing. An eligible call starts as soon as its tool_use_end
	 * streams in, while later calls or text are still arriving. The host claims
	 * the outcome with takePrecommittedToolCall inside executeToolRoundTrip and
	 * persists it through the normal round, so message ordering is unchanged.
	 *
	 * Precommit is disabled for a turn whose pre-execution guards could trip
	 * (toolPrecommitAllowedThisTurn): a stopped turn must never have executed
	 * a tool the post-stream path would have refused.
	 *
	 * Replay safety is the host's contract: isToolCallPrecommittable must only
	 * accept calls that may run without a persisted tool round. An abort, a
	 * stream error, or a refusal retry ends the attempt with no round, so its
	 * precommitted calls have no tool_call / tool_result rows, and a refusal
	 * substitute may issue the same call again.
	 */
	protected isToolCallPrecommittable(_call: ParsedToolCall, _frame: PreparedLoopFrame): boolean {
		return false;
	}

	protected startPrecommittedToolCall(
		_call: ParsedToolCall,
		_frame: PreparedLoopFrame,
		_turn: number,
	): Promise<unknown> {
		return Promise.reject(new Error("tool precommit not supported by this loop"));
	}

	/** True when a precommitted value means no further call of this attempt may be accepted or started. */
	protected haltToolPrecommitAfter(_value: unknown): boolean {
		return false;
	}

	/**
	 * For a call isToolCallPrecommittable refused: true when it has no side
	 * effects either, so later eligible calls may still precommit past it (and
	 * run before it). The default keeps the prefix rule.
	 */
	protected isToolCallPrecommitReorderable(
		_call: ParsedToolCall,
		_frame: PreparedLoopFrame,
	): boolean {
		return false;
	}

	/**
	 * Whether a settled precommitted value is a finished tool result (as opposed
	 * to a request the round still has to wait on, like a relay or client
	 * dispatch), and whether it is an error. Drives the mid-stream
	 * `tool_use_complete` chunk.
	 */
	protected describePrecommittedToolResult(_value: unknown): {
		complete: boolean;
		isError: boolean;
	} {
		return { complete: true, isError: false };
	}

	/**
	 * Surface a precommitted call that finished while the model may still be
	 * streaming siblings, so chat surfaces can mark it complete before the
	 * round persists its tool_result.
	 */
	protected onPrecommittedToolCallSettled(
		call: ParsedToolCall,
		outcome: ToolPrecommitOutcome,
	): void {
		if (outcome.status === "skipped") return;
		const described =
			outcome.status === "failed"
				? { complete: true, isError: true }
				: this.describePrecommittedToolResult(outcome.value);
		if (!described.complete) return;
		this.loopConfig.onStreamChunk?.({
			type: "tool_use_complete",
			id: call.id,
			is_error: described.isError,
		});
	}

	/**
	 * Whether this turn's pre-execution guards are certain not to trip. The
	 * truncated and duplicate chains each grow by at most one per turn, so a
	 * chain at least two short of its threshold cannot stop this turn.
	 */
	protected toolPrecommitAllowedThisTurn(): boolean {
		const thresholds = this.guardThresholds;
		return (
			this.consecutiveTruncatedTurns + 1 < thresholds.maxConsecutiveTruncatedTurns &&
			this.consecutiveDuplicateToolCalls + 1 < thresholds.maxConsecutiveDuplicateToolCalls
		);
	}

	protected createToolPrecommitter(
		frame: PreparedLoopFrame,
		turn: number,
	): ToolCallPrecommitter | null {
		if (!this.toolPrecommitAllowedThisTurn()) return null;
		// Captured inside loop.turn: the tool phase opens as its child, as the
		// post-stream round would (#413 span shape).
		const turnContext = context.active();
		return new ToolCallPrecommitter({
			eligible: (call) => this.isToolCallPrecommittable(call, frame),
			commutes: (call) => this.isToolCallPrecommitReorderable(call, frame),
			start: (call) => {
				this.toolPrecommitPhase ??= context.with(turnContext, () =>
					openLoopPhase("loop.tool_execute"),
				);
				return this.toolPrecommitPhase.run(() => this.startPrecommittedToolCall(call, frame, turn));
			},
			canStart: () => !this.shouldAbort(),
			haltAfter: (value) => this.haltToolPrecommitAfter(value),
			onSettled: (call, outcome) => {
				try {
					this.onPrecommittedToolCallSettled(call, outcome);
				} catch (error) {
					this.runtime.logger.warn("[loop] Failed to surface precommitted tool completion", {
						tool: call.name,
						callId: call.id,
						error: error instanceof Error ? error.message : String(error),
					});
				}
			},
		});
	}

	/** The precommitted outcome for `call`, or undefined when it must execute normally. */
	protected takePrecommittedToolCall(
		call: ParsedToolCall,
	): Promise<ToolPrecommitOutcome> | undefined {
		return this.toolPrecommit?.take(call);
	}

	private async runOpenPhase<T>(phase: OpenLoopPhase, fn: () => Promise<T>): Promise<T> {
		try {
			const value = await phase.run(fn);
			phase.end();
			return value;
		} catch (error) {
			phase.end(error);
			throw error;
		}
	}

	protected async closeToolPrecommit(): Promise<void> {
		const precommit = this.toolPrecommit;
		if (!precommit) return;
		this.toolPrecommit = null;
		const unclaimed = await precommit.close();
		this.toolPrecommitPhase?.end();
		this.toolPrecommitPhase = null;
		if (unclaimed.length > 0) {
			this.runtime.logger.warn("[loop] Precommitted tool calls ended without a tool round", {
				tools: unclaimed.map((call) => call.name),
				callIds: unclaimed.map((call) => call.id),
				aborted: this.aborted,
			});
		}
	}

	protected beforeToolRoundTrip(
		_parsed: ParsedResponse,
		_frame: PreparedLoopFrame,
		_turn: number,
	): Promise<LoopTurnDecision> | LoopTurnDecision {
		return { action: "continue" };
	}

	/** Execute a complete tool round, including host-specific dispatch and awaits. */
	protected abstract executeToolRoundTrip(
		parsed: ParsedResponse,
		frame: PreparedLoopFrame,
		turn: number,
	): Promise<LoopToolExecutionBatch>;

	protected afterToolExecution(
		_parsed: ParsedResponse,
		_frame: PreparedLoopFrame,
		_batch: LoopToolExecutionBatch,
		_turn: number,
	): Promise<LoopTurnDecision> | LoopTurnDecision {
		return { action: "continue" };
	}

	/** Persist a complete tool round before another model request may begin. */
	protected abstract persistToolMessages(
		parsed: ParsedResponse,
		frame: PreparedLoopFrame,
		batch: LoopToolExecutionBatch,
		turn: number,
	): Promise<void>;

	protected afterToolPersistence(
		_parsed: ParsedResponse,
		_frame: PreparedLoopFrame,
		_batch: LoopToolExecutionBatch,
		_turn: number,
	): Promise<LoopTurnDecision> | LoopTurnDecision {
		return { action: "continue" };
	}

	protected abstract recordTurn(metrics: LoopTurnMetrics): Promise<string | null> | string | null;

	protected abstract persistAlert(content: string): Promise<void> | void;

	/**
	 * Persist an operator notice that does not end the thread's work (a model
	 * with no eligible route yet). Defaults to the alert channel.
	 */
	protected persistNotice(content: string): Promise<void> | void {
		return this.persistAlert(content);
	}

	protected shouldAbort(): boolean {
		return this.aborted;
	}

	protected shouldYield(): boolean {
		return this.loopConfig.shouldYield?.() === true;
	}

	protected parseResponseChunks(chunks: StreamChunk[]) {
		return parseResponseChunks(chunks, { logger: this.runtime.logger });
	}

	protected withSilenceTimeout<T>(
		source: AsyncIterable<T>,
		timeoutMs: number,
		onHeartbeat?: () => void,
		onTimeout?: () => void,
	): AsyncGenerator<T> {
		return withSilenceTimeout(source, timeoutMs, onHeartbeat, undefined, onTimeout);
	}

	protected buildAssistantToolCallBlocks(
		textContent: string,
		thinking: {
			thinking: string | null;
			signature: string | null;
			redactedData: string | null;
			encryptedContent: string | null;
			reasoningOrigin?: string | null;
		},
		toolCalls: Array<{ id: string; name: string; input: Record<string, unknown> }>,
	): ContentBlock[] {
		return buildAssistantToolCallBlocks(textContent, thinking, toolCalls);
	}

	protected recordLoopOutcome(loopSpan: Span, result: AgentLoopResult): void {
		loopSpan.addEvent("bound.loop.outcome", { "loop.outcome": result.outcome });
		loopSpan.setAttribute("loop.outcome", result.outcome);
	}

	protected result(extra: Partial<AgentLoopResult> = {}): AgentLoopResult {
		const result: AgentLoopResult = {
			messagesCreated: this.messagesCreated,
			toolCallsMade: this.toolCallsMade,
			filesChanged: 0,
			outcome: "completed",
			...extra,
		};
		if (result.outcome === "aborted" && result.abortReason === undefined) {
			const abortReason = describeAbortReason(this.loopConfig.abortSignal);
			if (abortReason !== undefined) result.abortReason = abortReason;
		}
		return result;
	}
}

/**
 * Human-readable cause of an aborted signal, or undefined when the abort
 * carried no descriptive reason. A bare `AbortController.abort()` sets a
 * generic `AbortError` DOMException; that names no cause, so it is omitted.
 */
export function describeAbortReason(signal: AbortSignal | undefined): string | undefined {
	if (!signal?.aborted) return undefined;
	const reason: unknown = signal.reason;
	if (reason === undefined || reason === null) return undefined;
	if (reason instanceof Error) {
		if (reason.name === "AbortError") return undefined;
		return reason.message.length > 0 ? reason.message : reason.name;
	}
	if (typeof reason === "string") return reason.length > 0 ? reason : undefined;
	return String(reason);
}
