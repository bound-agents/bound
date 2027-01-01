import type { Database } from "bun:sqlite";
import {
	countActiveMemory,
	countLiveMessagesByThread,
	findActiveSkillIdAndRootByName,
	findActiveTaskPayloadById,
	findClusterConfigValueByKey,
	findFileContentByPathActive,
	findLatestLiveUserMessageByThread,
	findTaskClaimedAtById,
	findThreadParentIdById,
	findThreadSummaryById,
	findThreadSummaryStateById,
	listCrossThreadSummaries,
	listLiveMessageProjectionByThreadNewestFirst,
	listLiveMessageProjectionByThreadSince,
	listMemoryDeltaKeysSince,
} from "@bound/core";
import type { BackendCapabilities, LLMMessage } from "@bound/llm";
import type {
	CommandRegistryEntry,
	ContextAssemblyTiming,
	ContextDebugInfo,
	ContextReductionReport,
	ContextSection,
	CrossThreadSource,
	Message,
	RelevantMemoryDebugEntry,
} from "@bound/shared";
import {
	countContentTokens,
	countTokens,
	createLogger,
	PERSONA_CLUSTER_CONFIG_KEY,
} from "@bound/shared";
import {
	type Context,
	context,
	createContextKey,
	type SpanStatus,
	SpanStatusCode,
	trace,
} from "@opentelemetry/api";
import { DEFAULT_MAX_OUTPUT_TOKENS } from "./agent-loop-utils";
import { loadAgentName } from "./agent-name";
import { annotateMessagesWithTokens } from "./annotation";
import { type AnnotationState, createAnnotationState } from "./annotation/annotate";
import { formatInstant } from "./annotation/format-instant";
import { projectBackgroundDeliveries } from "./background-delivery";
import { createInlineImageBudget, substituteUnsupportedBlocks } from "./content-substitution";
import { listThreadSatellites } from "./delegation";
import { buildErrandPin, loadCurrentErrand } from "./errand-pin";
import { listAgentSkillIndex } from "./mcp-skills";
import { loadNotificationInputs, renderNotifications } from "./notifications";
import {
	ANCIENT_RATIO,
	MIDDLE_RATIO,
	RECENT_RATIO,
	tieredHistoryTruncation,
} from "./progressive-fidelity";
import { listSkippedIndices } from "./progressive-fidelity/tool-cycle-fold";
import { substitutePurgedMessages } from "./purge-substitution";
import { projectToolResultRows } from "./row-projection";
import { getMessageSourceId, recordMessageSourceId } from "./source-locator";
import {
	type ClusterModelView,
	composeStableVolatileSubsection,
	fingerprintWithStableSeed,
	hashStableVolatileInputs,
	hashSystemPromptString,
	loadClusterModels,
	memorySources,
	type PromptSources,
	projectStableVolatileInputs,
	quoteSummaries,
	STABLE_PREFIX_DRIFT_VERSION,
	type StableSubsectionCache,
} from "./stable-prefix";
import {
	describeSummaryState,
	type LabeledThreadSummary,
	labelThreadSummaries,
} from "./summary-extraction";
import {
	buildCrossThreadDigest,
	buildParentSummaryMap,
	buildStaleChildrenMap,
	buildVolatileEnrichment,
	bumpRenderedDetailEntries,
	computeBaseline,
	computeSynthesisBacklogCount,
	extractAssistantSeedText,
	flattenRecencyEntries,
	formatRelevantMemoryTitleLine,
	type LiveStateSatellite,
	type LiveStateTaskEntry,
	loadAppliedAdvisoriesForLiveState,
	loadDetailEntries,
	loadFileModificationsForLiveState,
	loadFrictionForLiveState,
	loadPinnedEntries,
	loadSummaryEntries,
	RELEVANT_MEMORY_FOOTER,
	RELEVANT_MEMORY_HEADER,
	renderCrossThreadSummaries,
	renderLiveState,
	renderWorkingKnowledgeUpdates,
	resolveVc15Tunables,
	resolveVc27Cap,
	type StageEntry,
	selectRelevantMemory,
	shouldInjectCrossThreadSummaries,
	type TieredEnrichment,
	toRelevantMemoryDebug,
	UNTITLED_THREAD,
	wrapVolatileContext,
} from "./summary-extraction.js";
import { buildStaticSystemParts } from "./system-parts";
import { collapseTaskWakeups, isTaskWakeupLLMMessage, parseTaskWakeup } from "./task-wakeup";
import { sanitizeToolPairs } from "./tool-pair-sanitize";
import { collectThreadPinnedSkills } from "./tools/skill-utils";
import { buildVaryingPrefix } from "./varying-prefix";
import { isYardClientBookkeepingRow } from "./yard-client-rows";

/** Lazily get the tracer to ensure tests can register their provider first */
function getTracer() {
	return trace.getTracer("bound.context-assembly");
}

const CONTEXT_EVENT_OWNER = createContextKey("bound.context-assembly.event-owner");

const logger = createLogger("@bound/agent", "context-assembly");

type ContextEventAttributes = Record<string, string | number | boolean>;

/**
 * Assemblies faster than this keep only the caller's `agent-loop.assemble-context`
 * span (decorated with per-phase timings); slower or failed assemblies also
 * export the three detailed phase spans with their stage events (#576).
 */
export const CONTEXT_DETAIL_SPAN_THRESHOLD_MS = 500;

/** The subset of the span surface context stages write to. */
interface ContextEventSink {
	addEvent(name: string, attributes?: ContextEventAttributes): unknown;
	setAttribute(key: string, value: string | number | boolean): unknown;
	recordException(exception: Error | string): unknown;
	setStatus(status: SpanStatus): unknown;
}

function epochNowMs(): number {
	return performance.timeOrigin + performance.now();
}

/**
 * Buffers one phase's telemetry so the exporter only sees the phase as a real
 * span when the whole assembly turns out slow (or fails). Timestamps are
 * captured at record time and replayed verbatim on materialization.
 */
class DeferredPhaseSpan implements ContextEventSink {
	readonly startMs = epochNowMs();
	endMs: number | undefined;
	failed = false;
	readonly attributes: ContextEventAttributes = {};
	private readonly events: Array<{
		name: string;
		attributes: ContextEventAttributes | undefined;
		time: number;
	}> = [];
	private readonly exceptions: Array<{ exception: Error | string; time: number }> = [];
	private status: SpanStatus | undefined;

	constructor(readonly name: string) {}

	addEvent(name: string, attributes?: ContextEventAttributes): this {
		this.events.push({ name, attributes, time: epochNowMs() });
		return this;
	}

	setAttribute(key: string, value: string | number | boolean): this {
		this.attributes[key] = value;
		return this;
	}

	recordException(exception: Error | string): this {
		this.failed = true;
		this.exceptions.push({ exception, time: epochNowMs() });
		return this;
	}

	setStatus(status: SpanStatus): this {
		if (status.code === SpanStatusCode.ERROR) this.failed = true;
		this.status = status;
		return this;
	}

	end(): void {
		if (this.endMs === undefined) this.endMs = epochNowMs();
	}

	durationMs(): number {
		return Math.max(0, (this.endMs ?? epochNowMs()) - this.startMs);
	}

	materialize(parent: Context): void {
		const span = getTracer().startSpan(
			this.name,
			{ startTime: this.startMs, attributes: this.attributes },
			parent,
		);
		for (const event of this.events) span.addEvent(event.name, event.attributes, event.time);
		for (const { exception, time } of this.exceptions) span.recordException(exception, time);
		if (this.status) span.setStatus(this.status);
		span.end(this.endMs ?? epochNowMs());
	}
}

/**
 * Own one context stage's event. Completion always emits exactly one event;
 * failures also decorate the durable owner before the original exception
 * continues outward.
 */
function startContextStage(
	span: ContextEventSink,
	name: string,
	attributes?: ContextEventAttributes,
) {
	const startedAt = performance.now();
	let finished = false;
	return {
		finish(error?: unknown, completionAttributes?: ContextEventAttributes) {
			if (finished) return;
			finished = true;
			const failed = error !== undefined;
			if (failed) {
				span.recordException(error instanceof Error ? error : String(error));
				span.setStatus({ code: SpanStatusCode.ERROR, message: String(error) });
			}
			span.addEvent(name, {
				...attributes,
				...completionAttributes,
				"context.elapsed_ms": Math.max(0, performance.now() - startedAt),
				"context.outcome": failed ? "error" : "ok",
				...(failed ? { "context.error": String(error) } : {}),
			});
		},
	};
}

/** Record a synchronous helper stage as a failure-aware durable-span event. */
function recordContextEvent<T>(
	span: ContextEventSink,
	name: string,
	fn: () => T,
	attributes?: ContextEventAttributes,
): T {
	const stage = startContextStage(span, name, attributes);
	try {
		return fn();
	} catch (error) {
		stage.finish(error);
		throw error;
	} finally {
		stage.finish();
	}
}

/**
 * Legacy helper seam. Context assembly now records helper work as events on a
 * durable owning span; callers without an owner keep their behavior but emit no
 * detached telemetry.
 */
function withChildSpan<T>(
	name: string,
	fn: () => T,
	attributes?: Record<string, string | number | boolean>,
): T {
	const owner = context.active().getValue(CONTEXT_EVENT_OWNER) as
		{ span: ContextEventSink } | undefined;
	return owner ? recordContextEvent(owner.span, name, fn, attributes) : fn();
}

/**
 * Fallback output-token reserve when the target backend has no configured cap.
 * This is the same value `clampMaxOutputTokens` sends on the wire when neither
 * side advertises a budget; assembly and dispatch must never disagree about
 * how much of the context window generation owns.
 */
const DEFAULT_OUTPUT_TOKEN_RESERVE = DEFAULT_MAX_OUTPUT_TOKENS;

/**
 * The cold path targets `contextWindow - maxOutputTokens` tokens of history —
 * the exact amount of room the upcoming model call needs to reserve for its own
 * response, rather than an arbitrary headroom fraction. Replaces the old
 * ratio-based `TRUNCATION_TARGET_RATIO` (a fixed 0.85 of contextWindow): a
 * fixed ratio doesn't know how large the model's actual output
 * budget is, so it either wastes headroom (small max_tokens, big context) or
 * under-reserves it (large max_tokens relative to context). Subtracting the
 * real reserve guarantees space for generation regardless of context-window
 * size.
 *
 * The per-thread inflation EMA still divides this base target down (see
 * `resolveAdaptiveTruncationTarget` in inflation-ratio.ts) — tiktoken's
 * cl100k_base under-counts thinking-heavy threads by 1.5-2x, so the effective
 * budget the agent loop resolves and passes in as `effectiveTruncationBudget` is
 * tighter than this raw subtraction on threads with measured inflation.
 */
export function computeBaseTruncationTarget(
	contextWindow: number,
	maxOutputTokens: number | undefined,
): number {
	return Math.max(0, contextWindow - (maxOutputTokens ?? DEFAULT_OUTPUT_TOKEN_RESERVE));
}

/**
 * Safety margin between the estimated token count and the backend's true context window.
 *
 * tiktoken's cl100k_base is an APPROXIMATION of the actual tokenizers used by Claude, GLM,
 * qwen, etc. — variance is typically 5-10%, but for short payloads it can be as small as
 * 0.6%, which is exactly enough to slip past a zero-margin gate and overflow on the wire.
 *
 * The gate in assembleContext compares the estimate against
 *   effectiveBudget = contextWindow - safetyMargin(contextWindow)
 * rather than contextWindow directly, so any undercount up to the margin is absorbed before
 * the backend sees the payload. The ratio is conservative (2%) with a floor (512 tokens) so
 * small contexts still get meaningful headroom.
 *
 * Note: `computeBaseTruncationTarget` (contextWindow - maxOutputTokens) is a separate
 * concept — it controls how aggressively truncation cuts once it fires. The safety
 * margin controls WHEN truncation fires.
 */
const CONTEXT_SAFETY_MARGIN_RATIO = 0.02;
export const CONTEXT_SAFETY_MARGIN_FLOOR = 512;

export function computeSafetyMargin(contextWindow: number): number {
	return Math.max(
		CONTEXT_SAFETY_MARGIN_FLOOR,
		Math.floor(contextWindow * CONTEXT_SAFETY_MARGIN_RATIO),
	);
}

/**
 * The ONLY source of "now" permitted inside `assembleContext`. Every wall-clock
 * read in the assembly tree — `buildVolatileContext`'s relative-time anchor, the
 * `formatInstant` year branch, the `bumpRenderedDetailEntries` debounce, and the
 * Live State subsystems — draws its instant from this clock, so the produced
 * `{messages, systemPrompt}` is a pure function of `(DB state, AssemblyContext)`
 * (R-UD4 / AC.3). This extends the R-VC25 stable-prefix purity invariant to the
 * *varying* Live State half: the producer assembles the whole context and ships
 * it (segments), and no consumer ever re-renders Live State, so the producer's
 * render must itself be deterministic given a fixed clock.
 *
 * Production callers pass `realTimeClock()` (delegates to `Date.now()`); tests
 * pass `frozenClock(ms)` so two runs at different real times agree byte-for-byte.
 */
export interface AssemblyClock {
	/** Milliseconds since the Unix epoch. The single ambient-time read. */
	nowMs(): number;
}

/** A clock backed by the real wall clock. The production default. */
export function realTimeClock(): AssemblyClock {
	return { nowMs: () => Date.now() };
}

/** A clock frozen at a fixed instant. Used by determinism tests and any caller
 * that needs two assemblies to agree byte-for-byte. */
export function frozenClock(ms: number): AssemblyClock {
	return { nowMs: () => ms };
}

/**
 * The explicit assembly environment threaded into `assembleContext`. Bundles the
 * three signals that make assembly a pure function of `(DB, AssemblyContext)`:
 * the clock (sole "now"), the target backend capabilities (drives content-block
 * substitution), and host identity (rendered into orientation). Capabilities and
 * host are carried as individual `ContextParams` fields for backward compat; this
 * type documents that together with `clock` they constitute the assembly context.
 * See docs/design/specs/2026-06-29-unified-delegation.md §2.
 */
export interface AssemblyContext {
	clock: AssemblyClock;
	capabilities?: BackendCapabilities;
	host?: { hostName?: string; siteId?: string; topologyRole?: "hub" | "spoke" };
}

export interface ContextParams {
	db: Database;
	threadId: string;
	taskId?: string;
	/** This host's operator, so offload recovery offers only what the thread's `query` can read (#865). */
	operatorUserId?: string;
	userId: string;
	currentModel?: string;
	contextWindow?: number;
	noHistory?: boolean;
	/**
	 * ISO instant the current task run started (its captured `claimed_at`).
	 * `noHistory` assembly loads this run's rows from here. Falls back to the
	 * live `tasks.claimed_at` only when omitted: a mid-run `rebuildFrame` must
	 * not lose the run's wakeup and tool history when a peer clears that
	 * column (#619).
	 */
	runStartedAt?: string;
	/**
	 * `agent_run.id` of the current run and its scheduler wakeup row. `noHistory` assembly
	 * picks rows that name a run by these, not by clock, so a peer's skewed clock neither
	 * drops this run's rows nor adds an earlier run's (#936).
	 */
	runId?: string;
	wakeupMessageId?: string;
	/**
	 * The claimed intake message that started a relayed intake turn. `noHistory` assembly
	 * keeps what the clock selects and adds this message and the run's own rows when a
	 * skewed clock dates them before the run start (#936).
	 */
	intakeMessageId?: string;
	hostName?: string;
	siteId?: string;
	/** Cluster topology role ("hub" | "spoke"), rendered on the orientation Host line. See #68. */
	topologyRole?: "hub" | "spoke";
	/**
	 * Originating task type (`"heartbeat"`, `"cron"`, `"event"`, `"deferred"`),
	 * when this assembly is driven by a scheduled task. Drives surface-specific
	 * volatile rendering — currently the resolved-advisory operator-ack
	 * notifications, which are restricted to the heartbeat surface (#70).
	 * Undefined for user-facing (web/discord/boundless) assemblies.
	 */
	taskType?: string;
	relayInfo?: {
		remoteHost: string;
		localHost: string;
		model: string;
		provider: string;
	};
	/**
	 * When set, context assembly performs in-place substitution of content blocks
	 * that the target backend does not support. Image blocks are replaced with text
	 * annotations when vision is not supported. Document blocks are always replaced
	 * with their text_representation.
	 */
	targetCapabilities?: BackendCapabilities;
	/** Estimated token count for tool definitions (counted by caller since tools are at ChatParams level) */
	toolTokenEstimate?: number;
	/** Whether the aux's effective tool set includes the persisted errand recovery route. */
	errandQueryAvailable?: boolean;
	/** Model-resolved text appended to the stable system prompt. */
	systemPromptSuffix?: string;
	/** Optional system prompt addition from client connection. Appended to system suffix. */
	systemPromptAddition?: string;
	/**
	 * Session-frozen prompt bytes supplied explicitly by the client session
	 * (boundless: the exact `<git-context>` + `<context-files>` blocks read once
	 * at attach). Rendered verbatim as its own part of `systemPrompt`, exactly
	 * once, before history, outside the R-VC25 stable volatile subsection.
	 * Never parsed out of `systemPromptAddition` — the producer declares it
	 * frozen. Empty string is treated as absent.
	 */
	frozenSessionPrompt?: string;
	/**
	 * Replaces the persona slot in the stable system prompt. The slot
	 * otherwise loads the MAIN persona from cluster_config — which meant
	 * every aux agent spoke as the main agent, with its own persona merely
	 * appended after the full main identity (live bug: aux bug-sweeper
	 * threads opened reports in the main persona's voice). An aux loop
	 * passes its identity's persona here; empty string renders no persona
	 * slot; undefined keeps the main persona.
	 */
	personaOverride?: string;
	/**
	 * Server-level instructions authored by the connector this thread is bound
	 * to, resolved via PlatformMcpRegistry.getInstructionsForThread(). Surfaced
	 * verbatim on the varying side. bound core does not interpret it — the
	 * connector owns the prose. Undefined for threads not bound to a connector.
	 */
	platformInstructions?: string;
	/** MCP commands to display in orientation block. Passed explicitly from AppContext. */
	commandRegistry?: readonly CommandRegistryEntry[];
	/**
	 * Precomputed truncation target (tokens) for the Stage 7 telescope gate and
	 * the soft history budget derived from it. This is the amount of
	 * context-window room reserved for system + tools + history — i.e.
	 * `contextWindow` MINUS the room the upcoming model call needs to reserve
	 * for its own output.
	 *
	 * Defaults to `computeBaseTruncationTarget(contextWindow, maxOutputTokens)`
	 * when omitted — the raw physical constraint with no per-thread inflation
	 * adjustment. The agent loop supplies a per-thread adaptive value instead:
	 * the same base target further divided by the measured tiktoken-vs-actual
	 * inflation EMA (`resolveAdaptiveTruncationTarget`), so threads with
	 * thinking-heavy content (cl100k_base under-counts by 2x+) don't blow the
	 * configured context window.
	 */
	truncationTargetTokens?: number;
	/**
	 * Output-token budget reserved for the upcoming model call. Used ONLY to
	 * derive the default `truncationTargetTokens` when the caller omits it —
	 * once `truncationTargetTokens` is supplied directly (the agent loop's
	 * production path), this field has no further effect. See
	 * `computeBaseTruncationTarget`.
	 */
	maxOutputTokens?: number;
	/**
	 * Scaling factor (≤ 1) applied to the PHYSICAL `recentHardCeiling`
	 * (derived from `effectiveBudget`, i.e. `contextWindow - safetyMargin`) so
	 * it is expressed in the same tiktoken-estimate units as
	 * `truncationTargetTokens` when the latter has been tightened by
	 * per-thread inflation. Equals `1 / measuredInflationEMA` clamped to ≤ 1;
	 * defaults to 1 (no tightening) when the caller has no inflation
	 * measurement or the estimator over-counts (inflation < 1).
	 */
	recentHardCeilingDeflator?: number;
	/**
	 * #483: Stage 1 load ceiling (newest live rows). Defaults to
	 * MESSAGE_LOAD_HARD_CEILING; injectable so the omission path is testable.
	 * Rows beyond it are counted and surfaced in the prompt and debug.
	 */
	historyLoadCap?: number;
	/**
	 * Per-process cache for the rendered R-VC25 stable volatile subsection.
	 * When supplied, the cold-path stable bytes pushed onto `systemParts`
	 * come from `cache.get(...)` rather than from a freshly-rendered
	 * `volatileCtx.stableContent`. Insulates the on-wire bytes from
	 * `last_accessed_at` bumps and other within-TTL collect-side
	 * mutations that the change-log doesn't track (CONTRIBUTING.md narrow
	 * exception #1) — pinning K1 of `stable-prefix/cache.ts`.
	 *
	 * Optional. When omitted, the renderer falls back to the freshly-
	 * rendered bytes. Tests omit this; the agent loop passes a singleton
	 * instance per process.
	 */
	stableSubsectionCache?: StableSubsectionCache;
	/**
	 * The sole source of "now" for this assembly (R-UD4 / AC.3). When supplied,
	 * EVERY wall-clock read in the assembly tree draws from it, so the produced
	 * `{messages, systemPrompt}` is a pure function of `(DB, clock)`. Defaults to
	 * `realTimeClock()` when omitted, preserving current production behavior.
	 * Determinism tests pass `frozenClock(ms)`; the single-delegation producer
	 * passes `realTimeClock()` so its assembled output is reproducible from the
	 * same `(DB, clock)` on any host.
	 */
	clock?: AssemblyClock;
	/**
	 * Wall-time threshold above which detailed `context.*` phase spans are
	 * exported. Defaults to {@link CONTEXT_DETAIL_SPAN_THRESHOLD_MS}; tests pass
	 * `0` to force detail.
	 */
	detailSpanThresholdMs?: number;
	/**
	 * #750: receives the per-phase durations once assembly finishes (or
	 * throws). A side channel only: the returned `{messages, systemPrompt,
	 * debug}` never depends on wall time, so purity over `(DB, clock)` holds.
	 * The caller adds its own total and stores the result on
	 * `context_debug.timing`.
	 */
	onPhaseTimings?: (timings: ContextAssemblyPhaseTimings) => void;
	/**
	 * #1088 (R-ET78, R-ET79): also return `parts`, the assembled context split
	 * into its parts with the stored rows the history came from. Off by
	 * default, so a native turn hashes nothing; the bytes in `systemPrompt`
	 * and `messages` are the same either way.
	 */
	withParts?: boolean;
	/**
	 * Satellite (`name@host`) and directory that `frozenSessionPrompt` was read
	 * in. Copied into `parts.project`; assembly does not derive it.
	 */
	projectInstructionsOrigin?: { satellite: string; directory: string };
	/**
	 * #1085: an external turn's assembly reads only, so it passes `false` and rendered
	 * detail entries keep their `last_accessed_at`. Native assembly bumps (default).
	 */
	bumpDetailAccess?: boolean;
}

/** One stored row an assembled history was made from (R-ET79). */
interface AssembledHistorySource {
	id: string;
	/** SHA-256/16-hex of role, tool name, and content; an edit or redaction changes it. */
	contentHash: string;
	/**
	 * `message`: shown as (part of) a history message, including the errand
	 * row an errand pin repeats. `folded`: its text survives only inside
	 * another message, as an action line of the middle digest or as the
	 * payload of a merged task wakeup. `purged`: replaced by a purge summary.
	 * `purge-record`: a purge record, never shown. `not-shown`: loaded but its
	 * text is absent, e.g. dropped by truncation (the ancient marker carries
	 * only the thread summary), a developer row the digest skips, or a forged
	 * wakeup call.
	 */
	use: "message" | "folded" | "purged" | "purge-record" | "not-shown";
}

/** #1088: the parts of an assembled context, kept separate (R-ET78). */
interface AssembledContextParts {
	/** Persona, operating instructions, skill bodies, and the model-resolved suffix. */
	identity: string;
	/** The stable volatile subsection as sent (envelope included when one is sent). */
	stable: string;
	/** Session-frozen project instructions, or undefined when the session supplied none. */
	project?: { text: string; satellite?: string; directory?: string };
	/** History messages as sent, without the varying tail. */
	history: LLMMessage[];
	/** Stored rows the history was made from, oldest first. */
	historySources: AssembledHistorySource[];
	/** The varying tail as sent. */
	varying: LLMMessage["content"];
	/**
	 * Index in `history` of the ancient truncation marker, the message that
	 * carries the summary of older messages, when one was sent. A renderer that
	 * places the summary on its own takes this message out of `history`.
	 */
	summaryIndex?: number;
	/** The thread summary the marker at `summaryIndex` rendered, when it rendered one. */
	ownSummary?: string;
	/**
	 * Summaries and memories whose text the context repeats, in the system
	 * prompt, history, or tail (R-ET106). `thread:<id>` is a thread's summary or
	 * title, `memory:<id>` a semantic_memory row. `known: false` when a repeated
	 * memory has no ID to list; such a context is never resumable.
	 */
	repeated: { known: true; keys: string[] } | { known: false };
}

/** The key `repeated` and the agy session ledger use; defined in shared so core can match it. */
import { repeatedSourceKey } from "@bound/shared";

export { repeatedSourceKey };

/**
 * Task types whose wakeup payload copies other stored text without its key: a
 * heartbeat copies `_heartbeat_instructions` and other threads' titles, a
 * consolidation copies memory values. Redacting those sources leaves the stored
 * wakeup row as it was, so a context that shows one cannot list what it repeats.
 */
const UNKEYED_WAKEUP_TYPES = new Set(["heartbeat", "consolidation"]);

/** The `repeated` part from the sources the context repeats (R-ET106). */
function repeatedKeys(
	threadId: string,
	ownSummaryShown: boolean,
	sources: readonly PromptSources[],
	unkeyedWakeupShown: boolean,
): AssembledContextParts["repeated"] {
	if (unkeyedWakeupShown || sources.some((s) => s.untracked)) return { known: false };
	const keys = new Set<string>();
	if (ownSummaryShown) keys.add(repeatedSourceKey("thread", threadId));
	for (const s of sources) {
		for (const q of s.summaries) keys.add(repeatedSourceKey("thread", q.threadId));
		for (const m of s.memories) keys.add(repeatedSourceKey("memory", m.id));
		for (const t of s.titles ?? []) keys.add(repeatedSourceKey("thread", t.threadId));
	}
	return { known: true, keys: [...keys].sort() };
}

/** R-ET79: the content hash of a stored history row, as `history_sources` carries it. */
export function hashStoredRow(row: Pick<Message, "role" | "tool_name" | "content">): string {
	return hashSystemPromptString(JSON.stringify([row.role, row.tool_name ?? null, row.content]));
}

function buildAssembledParts(input: {
	systemParts: readonly string[];
	identityPartCount: number;
	suffix: string | undefined;
	stable: string;
	frozen: string | undefined;
	origin: ContextParams["projectInstructionsOrigin"];
	sent: readonly LLMMessage[];
	tail: LLMMessage;
	storedRows: readonly Message[];
	afterPurge: readonly Message[];
	folded: ReadonlySet<string>;
	pinned: string | undefined;
	threadId: string;
	summaryMarker: LLMMessage | undefined;
	ownSummary: string | undefined;
	sources: readonly PromptSources[];
}): AssembledContextParts {
	const history = input.sent.filter((m) => m !== input.tail);
	const shown = new Set<string>();
	for (const m of history) {
		const id = getMessageSourceId(m);
		if (id) shown.add(id);
	}
	if (input.pinned) shown.add(input.pinned);
	const survived = new Set(input.afterPurge.map((m) => m.id));
	const historySources = input.storedRows.map((row): AssembledHistorySource => {
		const use =
			row.role === "purge"
				? "purge-record"
				: !survived.has(row.id)
					? "purged"
					: shown.has(row.id)
						? "message"
						: input.folded.has(row.id)
							? "folded"
							: "not-shown";
		return { id: row.id, contentHash: hashStoredRow(row), use };
	});
	const unkeyedWakeupShown = input.storedRows.some((row, i) => {
		const use = historySources[i]?.use;
		if (use !== "message" && use !== "folded") return false;
		const type = parseTaskWakeup(row)?.type;
		return type !== undefined && UNKEYED_WAKEUP_TYPES.has(type);
	});
	const identityParts = input.systemParts.slice(0, input.identityPartCount);
	if (input.suffix) identityParts.push(input.suffix);
	return {
		identity: identityParts.join("\n\n"),
		stable: input.stable,
		...(input.frozen
			? {
					project: {
						text: input.frozen,
						...(input.origin
							? { satellite: input.origin.satellite, directory: input.origin.directory }
							: {}),
					},
				}
			: {}),
		history,
		historySources,
		varying: input.tail.content,
		...(input.summaryMarker && history.includes(input.summaryMarker)
			? {
					summaryIndex: history.indexOf(input.summaryMarker),
					...(input.ownSummary ? { ownSummary: input.ownSummary } : {}),
				}
			: {}),
		repeated: repeatedKeys(
			input.threadId,
			Boolean(input.ownSummary),
			input.sources,
			unkeyedWakeupShown,
		),
	};
}

/** #750: the three phase durations `assembleContext` reports to its caller. */
export type ContextAssemblyPhaseTimings = Omit<ContextAssemblyTiming, "totalMs">;

function roundTimingMs(ms: number): number {
	return Math.round(Math.max(0, ms) * 1000) / 1000;
}

/**
 * #750: build the `context_debug.timing` record from phase durations and the
 * caller-measured total. Missing phases (assembly threw early) count as 0.
 */
export function buildAssemblyTiming(
	phases: ContextAssemblyPhaseTimings | undefined,
	totalMs: number,
): ContextAssemblyTiming {
	return {
		historyMs: roundTimingMs(phases?.historyMs ?? 0),
		volatileTailMs: roundTimingMs(phases?.volatileTailMs ?? 0),
		budgetMs: roundTimingMs(phases?.budgetMs ?? 0),
		totalMs: roundTimingMs(totalMs),
	};
}

export interface ContextAssemblyResult {
	messages: LLMMessage[];
	/** Row-projection continuation, captured before history reduction. */
	annotationState?: AnnotationState;
	/** Stable system prompt (persona + orientation + skill body). Passed as the `system` param to drivers. */
	systemPrompt: string;
	debug: ContextDebugInfo;
	/**
	 * The varying-tail object in `messages`, for callers that replace it by
	 * identity.
	 */
	tailMessage: LLMMessage;
	/**
	 * Stored text `systemPrompt` repeats (#909). A caller that keeps the prompt
	 * for later calls must drop it once `arePromptSourcesCurrent` fails.
	 */
	promptSources: PromptSources;
	/** The same for `tailMessage`, for a caller that sends this frame again. */
	tailSources: PromptSources;
	/** Volatile context token estimate for warm-path reuse */
	volatileTokenEstimate?: number;
	/** Present only when `ContextParams.withParts` was set (#1088). */
	parts?: AssembledContextParts;
	/** #1099: delivered background rows projected as developer messages, and the latest instant. */
	projectedDeliveries?: { ids: string[]; through: string };
}

export interface VolatileContext {
	/**
	 * Joined content string of all volatile context lines (stable + varying
	 * concatenated). Retained for snapshot tests and any consumer that only
	 * needs a single rendered string.
	 */
	content: string;
	/**
	 * Stable lines: thread-agnostic content that does not change turn-to-turn
	 * under steady state. Working Knowledge bodies, Discoverable Archive
	 * titles, and the skill index. Joined and emitted as a developer message
	 * BEFORE history so prompt caching can reuse the prefix across turns and
	 * across threads (cross-thread cache reuse for cron tasks in the same TTL
	 * window).
	 */
	stableContent: string;
	/**
	 * Scenario A's rendered sibling-summary seed lines, present only when
	 * Scenario A folded them into `stableContent`. The cold path hands these to
	 * the per-thread `StableSubsectionCache`, which freezes them with the rest
	 * of the stable subsection for the TTL window.
	 */
	stableCrossThreadSeedLines: string[] | undefined;
	/** Stored text `stableContent` repeats (#909). */
	stableSources: PromptSources;
	/** Stored text `varyingContent` repeats. */
	varyingSources: PromptSources;
	/**
	 * Varying lines: per-thread / per-turn content. Working Knowledge update
	 * markers, Live State (cross-thread digest, task digest, file
	 * modifications, applied advisories), advisory feedback
	 * notifications, inactive-skill references, the
	 * User/Thread ID line, relay/platform/model context, and any
	 * systemPromptAddition. Emitted as a developer message AFTER history;
	 * uncached.
	 */
	varyingContent: string;
	/** Token estimate for the combined volatile context (stable + varying). */
	tokenEstimate: number;
	/** Token estimate for the stable portion only (for cache accounting). */
	stableTokenEstimate: number;
	/** Token estimate for the varying portion only (driver suffix budgeting). */
	varyingTokenEstimate: number;
	/**
	 * Enrichment section start index in `allVolatileLines` (combined buffer).
	 */
	enrichmentStartIdx: number;
	/** Enrichment section end index in `allVolatileLines` (combined buffer). */
	enrichmentEndIdx: number;
	/**
	 * Enrichment section start/end indices into the varying buffer alone.
	 * Used to split the tail's token accounting.
	 */
	varyingEnrichmentStartIdx: number;
	varyingEnrichmentEndIdx: number;
	/** Snapshot of combined volatile lines (stable then varying). */
	allVolatileLines: string[];
	/** Snapshot of varying-only volatile lines (mirror of `varyingContent`). */
	allVaryingLines: string[];
	/** Task digest lines for budget accounting (see `taskDigestLinesSnapshot`) */
	taskDigestLines: string[];
	/** Tiered enrichment structure for shedding */
	tiers?: TieredEnrichment;
	/** Cross-thread sources for debug */
	crossThreadSources?: CrossThreadSource[];
	/** Total memory count for header reconstruction */
	totalMemCount: number;
	/**
	 * SHA-256/16-hex of the `StableVolatileInputs` snapshot that fed
	 * the R-VC24 stable subsection rendering on this assembly. The
	 * hash covers Working Knowledge inputs (pinned + summary), the
	 * Discoverable Archive inputs (detail entries + parent-summary
	 * map + stale-child exclusions + tunables + budgetPressure), and
	 * the skill-index inputs.
	 *
	 * Propagated up to `ContextDebugInfo.stablePrefixInputFingerprint`
	 * by `assembleContext`. Used by the drift detector at
	 * `validation/run-stable-prefix-drift-validation.ts` to localize
	 * leaks: matching fingerprint with diverging output hash means
	 * the drift is in the renderer (not in input collection).
	 */
	stablePrefixInputFingerprint: string;
	/**
	 * R-VC27 relevant-memory selection rendered into this turn's varying tail,
	 * projected to the title-only debug shape (#179). Propagated up to
	 * `ContextDebugInfo.relevantMemory` by `assembleContext` (cold) and read
	 * directly by the agent loop's warm path. Empty array when no entry matched.
	 */
	relevantMemory: RelevantMemoryDebugEntry[];
}

/**
/**
 * Live satellites (#547) for the Live State roster: the thread's own
 * satellite sessions plus, for an aux thread, its parent's (which serve it).
 * Varying tail only, so a satellite connecting, dropping, or being targeted
 * never touches the cached prefix.
 */
function loadSatellitesForLiveState(
	db: Database,
	threadId: string,
	siteId: string | undefined,
	nowMs: number,
): LiveStateSatellite[] {
	try {
		const parent = findThreadParentIdById(db, threadId)?.parent_thread_id;
		const threadIds = parent ? [threadId, parent] : [threadId];
		// Invariant #24: liveness is judged against the assembly clock, never
		// the wall clock, so prompt bytes depend only on (DB, AssemblyContext).
		return listThreadSatellites(db, threadIds, siteId ?? "", undefined, nowMs).map((s) => ({
			ref: s.ref,
			hostName: s.hostName,
			live: s.live,
			...(s.meta.cwd ? { cwd: s.meta.cwd } : {}),
			...(s.meta.os ? { os: s.meta.os } : {}),
			...(s.meta.shell ? { shell: s.meta.shell } : {}),
		}));
	} catch {
		return [];
	}
}

/**
 * Scenario A starts an un-compacted thread with a frozen sibling-summary seed
 * it remains on the varying tail.
 */
function splitCrossThreadSummaryPlacement(
	threadState: ReturnType<typeof findThreadSummaryStateById>,
	nowMs: number,
	siblingSummaries: LabeledThreadSummary[],
): Pick<
	ComposeVolatileSectionsParams,
	"stableCrossThreadSummaries" | "varyingCrossThreadSummaries"
> {
	if (
		!threadState ||
		!shouldInjectCrossThreadSummaries({
			threadSummaryThrough: threadState.summary_through,
			threadLastMessageAt: threadState.last_message_at ?? new Date(nowMs).toISOString(),
			nowMs,
			siblingSummaries,
		})
	) {
		return { stableCrossThreadSummaries: [], varyingCrossThreadSummaries: [] };
	}

	return threadState.summary_through === null
		? { stableCrossThreadSummaries: siblingSummaries, varyingCrossThreadSummaries: [] }
		: { stableCrossThreadSummaries: [], varyingCrossThreadSummaries: siblingSummaries };
}

/**
 * Hashes the exact set of inputs that are allowed to influence the stable
 * volatile subsection's bytes (R-VC25). Compared cold-assembly to
 * cold-assembly: an unchanged fingerprint with changed output bytes means a
 * renderer leaked an unlisted input; a changed fingerprint with no covering
 * change-log row means a collector leaked one. See the R-VC25 drift
 * detector in `validation/run-stable-prefix-drift-validation.ts`.
 */
function computeStablePrefixInputFingerprint(args: {
	pinned: ReadonlyArray<StageEntry>;
	summaries: ReadonlyArray<StageEntry>;
	detailEntries: ReadonlyArray<{ key: string; last_accessed_at: string | null }>;
	parentSummaryMap: ReadonlyMap<string, string>;
	staleChildrenMap: ReadonlyMap<string, ReadonlyArray<{ key: string }>>;
	budgetPressure: boolean;
	activeSkills: ReadonlyArray<{ name: string; description: string }>;
	clusterModels: ReadonlyArray<ClusterModelView>;
	stableCrossThreadSummaries: LabeledThreadSummary[];
}): string {
	// Route every fingerprint computation through the same pure
	// projector (`projectStableVolatileInputs` in `stable-prefix/`).
	// Without this seam, each call site reimplemented the projection
	// inline and silently diverged — the drift detector's "leak in
	// compose" classification would then false-positive when paths
	// disagreed.
	const baseFingerprint = hashStableVolatileInputs(
		projectStableVolatileInputs({
			pinned: args.pinned,
			summaries: args.summaries,
			detailEntries: args.detailEntries,
			parentSummaryMap: args.parentSummaryMap,
			staleChildrenMap: args.staleChildrenMap,
			budgetPressure: args.budgetPressure,
			activeSkills: args.activeSkills,
			tunables: resolveVc15Tunables(),
			clusterModels: args.clusterModels,
		}),
	);

	if (args.stableCrossThreadSummaries.length === 0) return baseFingerprint;
	return fingerprintWithStableSeed(baseFingerprint, {
		crossThreadLines: renderCrossThreadSummaries(args.stableCrossThreadSummaries).lines,
	});
}

/**
 * Shared empty stale-children map for the active-conversation render path
 * (#69). `composeVolatileSections` passes this to `renderWorkingKnowledge`
 * when `includeStaleChildren` is false, suppressing the off-topic
 * `[stale child of _summary:X]` bullets while leaving the surface-independent
 * Discoverable-Archive drop intact.
 */
const NO_STALE_CHILDREN: ReturnType<typeof buildStaleChildrenMap> = new Map();

interface ComposeVolatileSectionsParams {
	db: Database;
	pinned: ReturnType<typeof loadPinnedEntries>["entries"];
	summaries: ReturnType<typeof loadSummaryEntries>["entries"];
	detailEntries: ReturnType<typeof loadDetailEntries>["entries"];
	staleChildrenMap: ReturnType<typeof buildStaleChildrenMap>;
	/**
	 * When false, the "Working Knowledge — updates" (varying) block omits the
	 * `[stale child of _summary:X]` re-summarization bullets (#69). Stale-child
	 * entries are an off-topic memory-consolidation signal; they belong on the
	 * heartbeat surface where consolidation runs, not in active-conversation
	 * contexts where they crowd out relevant attention. This is the ~5K-token /
	 * ~50-entry block the issue measured.
	 *
	 * SCOPE — this flag gates exactly two surfaces, both of which read the FULL
	 * `staleChildrenMap`:
	 *   1. the varying `[stale child of _summary:X]` bullets (gated here, omitted
	 *      on active);
	 *   2. the Discoverable-Archive drop of the same keys, which is deliberately
	 *      NOT gated (see `staleChildKeysInWorkingKnowledge` below) so a stripped
	 *      child is not re-surfaced as a DA title and the stable channel stays
	 *      byte-identical across surfaces.
	 *
	 * It does NOT gate the stable "Working Knowledge — operational and durable"
	 * body: `loadSummaryEntries` independently promotes each stale child into
	 * `summaries` as a `[stale-detail]`-tagged entry, and `renderWorkingKnowledge`
	 * renders every summary entry as an unlabeled `- key: gloss` line on the
	 * stable channel. That line rides the summary list identically on both
	 * surfaces, so it is intentionally left in place — narrowing it would diverge
	 * the stable channel across surfaces and shift the drift fingerprint. In practice the residual is a handful of
	 * recent children (the bulk of the measured ~5K lived in the varying bullets).
	 */
	includeStaleChildren: boolean;
	parentSummaryMap: ReturnType<typeof buildParentSummaryMap>;
	deltaKeys: Set<string>;
	/** Scenario A's frozen new-thread seed, rendered before history. */
	stableCrossThreadSummaries: LabeledThreadSummary[];
	/** Scenario B's idle-thread delta, rendered in the developer tail. */
	varyingCrossThreadSummaries: LabeledThreadSummary[];
	digest: ReturnType<typeof buildCrossThreadDigest>;
	taskDigestEntries: LiveStateTaskEntry[];
	fileEntries: ReturnType<typeof loadFileModificationsForLiveState>;
	advisories: ReturnType<typeof loadAppliedAdvisoriesForLiveState>;
	friction: ReturnType<typeof loadFrictionForLiveState>;
	/** Live satellites on the thread (#547). */
	satellites?: LiveStateSatellite[];
	/**
	 * L2 (graph-seeded) + L3 (recency) entries. Filter to `tier='default'`
	 * before rendering to avoid double-rendering entries already handled by
	 * renderWorkingKnowledge (pinned/summary) or renderDiscoverableArchive (detail).
	 */
	recencyEntries: StageEntry[];
	budgetPressure: boolean;
	/** Rendered into the stable skill index; empty renders no index. */
	activeSkills: ReadonlyArray<{ name: string; description: string }>;
	/** Rendered into the stable `<stable-context>` block; empty renders none. */
	clusterModels: ReadonlyArray<ClusterModelView>;
	nowMs: number;
	/**
	 * Current host's `host_name`. Threaded into `renderLiveState` to resolve
	 * the `local` attribute on thread/session/file pointers. Undefined
	 * resolves every `local` to false (conservative).
	 */
	currentHost: string | undefined;
}

/**
 * Section composer behind {@link buildVolatileContext}.
 *
 * Composes the three volatile renderers (Working Knowledge, Discoverable
 * Archive, Live State) into stable and varying line buffers per the
 * suffix-prefix split (RFC 2026-05-22-volatile-context).
 *
 *   stableLines  — content that does not change turn-to-turn under steady
 *                  state. Working Knowledge bodies (pinned + summary, no
 *                  markers) and Discoverable Archive titles. Sits before
 *                  history as a cacheable developer prefix.
 *   varyingLines — content that does change turn-to-turn: Working Knowledge
 *                  delta markers and stale-child references, plus the entire
 *                  Live State section (cross-thread digest, task digest, file
 *                  modifications, applied advisories, synthesis backlog).
 *                  Sits after history; uncached.
 *
 * Section ordering inside each buffer mirrors R-VC1 (WK → DA → LS), so
 * concatenating stableLines + varyingLines produces the same logical
 * sequence the agent saw before the split.
 */
function composeVolatileSections(params: ComposeVolatileSectionsParams): {
	stableLines: string[];
	varyingLines: string[];
	synthesisBacklogCount: number | null;
} {
	const varyingLines: string[] = [];

	// The stable channel reads the FULL stale map regardless of
	// `includeStaleChildren`: a stale child dropped from the Discoverable
	// Archive stays dropped on the active surface, so the stable bytes are
	// identical across heartbeat and active turns (cross-thread cache reuse).
	const stableLines = composeStableVolatileSubsection(
		projectStableVolatileInputs({
			pinned: params.pinned,
			summaries: params.summaries,
			detailEntries: params.detailEntries,
			parentSummaryMap: params.parentSummaryMap,
			staleChildrenMap: params.staleChildrenMap,
			budgetPressure: params.budgetPressure,
			activeSkills: params.activeSkills,
			tunables: resolveVc15Tunables(),
			clusterModels: params.clusterModels,
		}),
		params.stableCrossThreadSummaries.length > 0
			? { crossThreadLines: renderCrossThreadSummaries(params.stableCrossThreadSummaries).lines }
			: {},
	);
	const synthesisBacklogCount = computeSynthesisBacklogCount({
		entries: params.detailEntries,
		parentSummaryByKey: params.parentSummaryMap,
		staleChildKeysInWorkingKnowledge: new Set(
			Array.from(params.staleChildrenMap.values())
				.flat()
				.map((e) => e.key),
		),
		budgetPressure: params.budgetPressure,
		tunables: resolveVc15Tunables(),
	});

	varyingLines.push(
		...renderWorkingKnowledgeUpdates({
			pinned: params.pinned,
			summaries: params.summaries,
			// #69: stale-child bullets render only on the heartbeat surface.
			staleChildrenBySummary: params.includeStaleChildren
				? params.staleChildrenMap
				: NO_STALE_CHILDREN,
			deltaKeys: params.deltaKeys,
		}),
	);

	// Recency block: L2 (graph-seeded) + L3 (recency) entries with
	// `tier='default'` that loadRecencyEntries / loadGraphEntries
	// surfaced. These are the entries the post-R-VC24 pipeline
	// otherwise has no rendering path for: WK owns pinned + summary,
	// DA owns detail, LS doesn't read semantic_memory. We filter to
	// `tier='default'` rather than rendering everything in tiers.L2 +
	// tiers.L3 because:
	// R-VC27: turn-relevant cross-tier retrieval. `params.recencyEntries`
	// arrives PRE-SELECTED at the call site (selectRelevantMemory: deduped
	// against the full-body stable prefix, capped at BOUND_VC27_K). The dedup
	// lives upstream because it needs the full pinned/summary key set, which
	// the varying renderer does not carry —
	// so here we only title-only format. Detail entries and demoted
	// summary-overflow titles stay eligible by design: re-surfacing a
	// relevance-ranked shortlist adjacent to the conversation is the value.
	if (params.recencyEntries.length > 0) {
		varyingLines.push("");
		varyingLines.push(RELEVANT_MEMORY_HEADER);
		for (const entry of params.recencyEntries) {
			varyingLines.push(formatRelevantMemoryTitleLine(entry, params.nowMs));
		}
		varyingLines.push(RELEVANT_MEMORY_FOOTER);
	}

	if (params.varyingCrossThreadSummaries.length > 0) {
		varyingLines.push(...renderCrossThreadSummaries(params.varyingCrossThreadSummaries).lines);
	}

	const ls = renderLiveState({
		crossThreadEntries: params.digest.entries,
		taskEntries: params.taskDigestEntries,
		fileEntries: params.fileEntries,
		advisories: params.advisories,
		friction: params.friction,
		synthesisBacklogCount,
		budgetPressure: params.budgetPressure,
		nowMs: params.nowMs,
		currentHost: params.currentHost,
		satellites: params.satellites,
	});
	varyingLines.push(...ls.lines);

	return {
		stableLines,
		varyingLines,
		synthesisBacklogCount,
	};
}

/**
 * Wraps the internal portion of a varying developer-message line array in the
 * `<volatile-context half="varying">` envelope, leaving any trailing
 * operator/platform instruction OUTSIDE the envelope as the final word.
 *
 * {@link buildVolatileContext} appends `platformInstructions` then
 * `systemPromptAddition` LAST, each as a `["",
 * content]` pair. Those are user intent, not internal state to downplay, so the
 * envelope must not swallow them — the note ("don't mention unless relevant,
 * confirm against canonical source") is wrong for an operator's task
 * instruction. Splitting by trailing line count keeps them after the closing
 * tag for every call type.
 */
function envelopeVaryingTail(
	rawLines: string[],
	params: { platformInstructions?: string; systemPromptAddition?: string },
): string {
	let trailingLineCount = 0;
	if (params.platformInstructions) trailingLineCount += 2; // "" + content
	if (params.systemPromptAddition) trailingLineCount += 2;

	const splitAt = rawLines.length - trailingLineCount;
	const internalLines = trailingLineCount > 0 ? rawLines.slice(0, splitAt) : rawLines;
	const trailingLines = trailingLineCount > 0 ? rawLines.slice(splitAt) : [];

	const internalContent = internalLines.join("\n");
	const outLines: string[] = [];
	if (internalContent.length > 0) {
		outLines.push(wrapVolatileContext("varying", internalContent));
	}
	for (const line of trailingLines) outLines.push(line);
	// If there was no internal content, the trailing block's leading "" would
	// produce a spurious leading blank line — trim it.
	while (outLines.length > 0 && outLines[0] === "") outLines.shift();
	return outLines.join("\n");
}

/**
 * The one builder of the varying `developer` tail (#882): cold, warm,
 * inner-loop refresh, no-history and budget-pressure calls all use it, so the
 * tail can differ between two calls of a run only through `noHistory`,
 * `budgetPressure`, and state that really changed.
 *
 * When no assembly already owns them, helper stages record as events on the
 * caller's active span (the warm `agent-loop.assemble-context` span).
 */
export function buildVolatileContext(params: BuildVolatileContextParams): VolatileContext {
	const active = context.active();
	const span = trace.getSpan(active);
	if (!span || active.getValue(CONTEXT_EVENT_OWNER)) return buildVolatileContextInner(params);
	return context.with(active.setValue(CONTEXT_EVENT_OWNER, { span }), () =>
		buildVolatileContextInner(params),
	);
}

/**
 * The tail inputs that hold for a whole run. A loop creates this once and
 * passes it to every build, so no call can omit one. Anything read from the
 * database (latest user message, thread summary, task skill) is looked up by the
 * builder instead of being passed in.
 */
export type VaryingTailInput = Pick<
	ContextParams,
	| "db"
	| "threadId"
	| "taskId"
	| "taskType"
	| "userId"
	| "siteId"
	| "hostName"
	| "noHistory"
	| "platformInstructions"
	| "systemPromptAddition"
>;

type BuildVolatileContextParams = VaryingTailInput &
	Pick<ContextParams, "currentModel" | "relayInfo" | "bumpDetailAccess"> & {
		/**
		 * Recent assistant-side text + reasoning, for keyword seeding on
		 * tool-loop / keyword-barren-user turns. See `extractAssistantSeedText`.
		 */
		assistantMessageText?: string;
		/** Build the reduced tail: 3 memories, 3 tasks, 3 rows per Live State subsystem. */
		budgetPressure?: boolean;
		/** The assembly clock's instant; the only source of "now" here (invariant #24). */
		nowMs: number;
	};

/** The skill a task's payload names, if any. */
function findTaskSkillName(db: Database, taskId: string): string | undefined {
	const payload = findActiveTaskPayloadById(db, taskId)?.payload;
	if (!payload) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(payload);
	} catch (error) {
		logger.debug("Malformed task payload; ignoring its skill reference", {
			taskId,
			error: error instanceof Error ? error.message : String(error),
		});
		return undefined;
	}
	if (typeof parsed !== "object" || parsed === null) return undefined;
	const skill = (parsed as Record<string, unknown>).skill;
	return typeof skill === "string" ? skill : undefined;
}

/** The task's referenced skill when it is not active, for the tail's note. */
function findInactiveTaskSkill(db: Database, taskId: string | undefined): string | undefined {
	if (!taskId) return undefined;
	try {
		const name = findTaskSkillName(db, taskId);
		return name && !findActiveSkillIdAndRootByName(db, name) ? name : undefined;
	} catch (error) {
		logger.debug("Task skill lookup failed; skipping the inactive-skill note", {
			taskId,
			error: error instanceof Error ? error.message : String(error),
		});
		return undefined;
	}
}

/** Memory and task caps per call type; undefined keeps the enrichment default. */
function enrichmentCaps(
	noHistory: boolean,
	budgetPressure: boolean,
): { maxMemory?: number; maxTasks?: number; maxPinned?: number } {
	if (budgetPressure) return { maxMemory: 3, maxTasks: 3 };
	return noHistory ? { maxMemory: 10, maxTasks: 5, maxPinned: 10 } : {};
}

function buildVolatileContextInner(params: BuildVolatileContextParams): VolatileContext {
	const { nowMs, noHistory = false, budgetPressure = false } = params;
	// Suffix-prefix split (RFC 2026-05-22-volatile-context):
	//   varyingLines  — per-thread / per-turn content. Driver places these
	//                   AFTER history; uncached. Includes the User/Thread ID
	//                   line, relay/model context, Live State,
	//                   Working Knowledge update markers, advisory and skill
	//                   notifications, inactive-skill references, and any
	//                   systemPromptAddition.
	//   stableLines   — content that does not change turn-to-turn under
	//                   steady state. Driver places these BEFORE history so
	//                   prompt caching reuses the prefix across turns and
	//                   across threads (cron-task cache reuse in the same
	//                   TTL window). Includes Working Knowledge bodies,
	//                   Discoverable Archive titles, and the skill index.
	//
	// During this build we accumulate into both arrays plus a combined
	// `suffixLines` array so existing single-message consumers (snapshot
	// fixtures, debug accounting) keep working.
	const stableLines: string[] = [];
	const varyingLines: string[] = [];
	const suffixLines: string[] = [];

	// Varying: User/Thread ID, relay info, current model.
	// Pure projection in `varying-prefix/build.ts`; pinned by V1-V8 props.
	// A no-history run gets none of these: its tail is state, not identity.
	const prefixLines = noHistory
		? []
		: buildVaryingPrefix({
				userId: params.userId,
				threadId: params.threadId,
				relayInfo: params.relayInfo,
				currentModel: params.currentModel,
			});
	suffixLines.push(...prefixLines);
	varyingLines.push(...prefixLines);

	// Stage 5.5: VOLATILE ENRICHMENT
	// One read serves the baseline and the keyword seeds. No-history runs carry
	// no conversation to seed from.
	const latestUser = noHistory
		? null
		: findLatestLiveUserMessageByThread(params.db, params.threadId);
	const enrichmentBaseline = computeBaseline(
		params.db,
		params.threadId,
		params.taskId,
		noHistory,
		nowMs,
		latestUser,
	);

	// Compute delta-key set from R-MV1 baseline + delta query
	const allDeltaKeys = listMemoryDeltaKeysSince(params.db, enrichmentBaseline);
	const deltaKeys = new Set(allDeltaKeys.map((r) => r.key));

	// Load inputs for renderers
	const { pinned, summaries, detailEntries } = withChildSpan(
		"context.helper.load-memory-entries",
		() => {
			const p = loadPinnedEntries(params.db);
			return {
				pinned: p,
				summaries: loadSummaryEntries(params.db, p.exclusionSet),
				detailEntries: loadDetailEntries(params.db),
			};
		},
	);

	// Bump last_accessed_at for detail entries that are about to
	// be rendered into Discoverable Archive. The DA sort key and
	// per-entry `(last accessed Nd ago)` fragment depend on this
	// column; without a render-time bump the agent reads its own
	// actively-used memory as stale (observed: an entry rendered on
	// every cold assembly for weeks still showed "26d ago" because
	// nothing on the read path advanced the column). Debounced to
	// one bump per entry per hour. Direct SQL write (not via the
	// outbox) — see bumpRenderedDetailEntries for the documented
	// exception to invariant #1.
	// No-history runs never bump.
	if (!noHistory && params.bumpDetailAccess !== false) {
		withChildSpan(
			"context.helper.bump-rendered-detail-entries",
			() => bumpRenderedDetailEntries(params.db, detailEntries.entries, nowMs),
			{ entry_count: detailEntries.entries.length },
		);
	}

	const { staleChildrenMap, parentSummaryMap } = withChildSpan(
		"context.helper.build-summary-maps",
		() => ({
			staleChildrenMap:
				summaries.staleChildrenBySummary ?? buildStaleChildrenMap(params.db, summaries.entries),
			parentSummaryMap: buildParentSummaryMap(
				params.db,
				detailEntries.entries.map((e) => e.key),
			),
		}),
	);
	const digest = withChildSpan("context.helper.build-cross-thread-digest", () =>
		buildCrossThreadDigest(params.db, params.userId, params.threadId, nowMs),
	);

	// #178: Scenario A gets a frozen stable seed; Scenario B gets a varying
	// freshness delta after inactivity.
	const coldThreadState = findThreadSummaryStateById(params.db, params.threadId);
	const coldRecencyCutoff = new Date(nowMs - 24 * 60 * 60 * 1000).toISOString();
	const coldAllSiblingSummaries = labelThreadSummaries(
		params.db,
		listCrossThreadSummaries(params.db, params.userId, params.threadId, coldRecencyCutoff),
		params.threadId,
	);
	const { stableCrossThreadSummaries, varyingCrossThreadSummaries } =
		splitCrossThreadSummaryPlacement(coldThreadState, nowMs, coldAllSiblingSummaries);
	const advisories = loadAppliedAdvisoriesForLiveState(params.db, nowMs);
	const friction = loadFrictionForLiveState(params.db);
	const satellites = loadSatellitesForLiveState(params.db, params.threadId, params.siteId, nowMs);

	// Keyword seeds, read per call so every call type ranks memory the same way.
	const userMessageText = latestUser?.content;
	const threadSummary = noHistory
		? undefined
		: (findThreadSummaryById(params.db, params.threadId)?.summary ?? undefined);
	const caps = enrichmentCaps(noHistory, budgetPressure);

	// Compute task and file entries
	const {
		taskDigestEntries,
		taskDigestLines,
		tiers: enrichmentTiers,
	} = withChildSpan("context.helper.build-volatile-enrichment", () =>
		buildVolatileEnrichment(
			params.db,
			enrichmentBaseline,
			nowMs,
			caps.maxMemory,
			caps.maxTasks,
			userMessageText,
			threadSummary,
			noHistory ? undefined : params.assistantMessageText,
			caps.maxPinned,
			{ pinned, summaries },
		),
	);
	const fileEntries = loadFileModificationsForLiveState(
		params.db,
		params.threadId,
		params.siteId,
		params.hostName,
		params.userId,
	);

	// Query total memory count for VolatileContext return
	const totalMemCount = countActiveMemory(params.db);

	const enrichmentStartIdx = suffixLines.length;
	const varyingEnrichmentStartIdx = varyingLines.length;
	// Hoisted so the R-VC27 selection can ride onto the returned VolatileContext
	// (and from there onto ContextDebugInfo.relevantMemory, #179) without
	// re-running the keyword+graph pipeline at the debug-construction site.
	const relevantMemorySelection = withChildSpan("context.helper.select-relevant-memory", () =>
		selectRelevantMemory(
			flattenRecencyEntries(enrichmentTiers),
			pinned.entries,
			summaries.entries,
			budgetPressure ? 3 : resolveVc27Cap(),
		),
	);
	let activeSkills: Array<{ name: string; description: string }> = [];
	if (!noHistory) {
		try {
			activeSkills = listAgentSkillIndex(params.db);
		} catch (error) {
			logger.debug("Active skill index query failed; rendering no skill index", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
	const clusterModels = loadClusterModels(params.db, params.siteId);
	const { stableLines: enrichmentStableLines, varyingLines: enrichmentVaryingLines } =
		composeVolatileSections({
			db: params.db,
			pinned: pinned.entries,
			summaries: summaries.entries,
			detailEntries: detailEntries.entries,
			staleChildrenMap,
			// #69: gate stale-child bullets to the heartbeat surface.
			includeStaleChildren: params.taskType === "heartbeat",
			parentSummaryMap,
			deltaKeys,
			stableCrossThreadSummaries,
			varyingCrossThreadSummaries,
			digest,
			taskDigestEntries,
			fileEntries,
			advisories,
			friction,
			satellites,
			recencyEntries: relevantMemorySelection,
			budgetPressure,
			activeSkills,
			clusterModels: noHistory ? [] : clusterModels,
			nowMs,
			currentHost: params.hostName,
		});
	const enrichmentLines: string[] = [...enrichmentStableLines, ...enrichmentVaryingLines];
	stableLines.push(...enrichmentStableLines);
	varyingLines.push(...enrichmentVaryingLines);
	suffixLines.push(...enrichmentLines);
	const enrichmentEndIdx = suffixLines.length;
	const varyingEnrichmentEndIdx = varyingLines.length;

	let crossThreadSources: CrossThreadSource[] | undefined;
	if (digest.sources.length > 0) {
		crossThreadSources = digest.sources;
	}

	// Operator-feedback notifications (24h window). Surfaces
	// recent operator actions on this site's skills so the agent learns when
	// its skill proposals were acted on. See `notifications/`.
	//
	// Resolved-advisory operator-acks load only for heartbeat tasks (#70): they
	// are post-resolution maintenance signals with no attached decision, and
	// surfacing them in this privileged-attention position elsewhere primes a
	// false "advisories are happening right now" framing that competes with the
	// live `tasks.error` column. Advisory hygiene is part of the heartbeat role,
	// so its acks survive budget pressure too.
	const notifInputs = loadNotificationInputs({
		db: params.db,
		siteId: params.siteId,
		includeResolvedAdvisories: params.taskType === "heartbeat",
		nowMs,
	});
	const notifLines = renderNotifications({ ...notifInputs, nowMs });
	for (const line of notifLines) {
		suffixLines.push("");
		suffixLines.push(line);
		varyingLines.push("");
		varyingLines.push(line);
	}

	const inactiveSkillRef = noHistory ? undefined : findInactiveTaskSkill(params.db, params.taskId);
	if (inactiveSkillRef) {
		const line = `Referenced skill '${inactiveSkillRef}' is not active.`;
		suffixLines.push("");
		suffixLines.push(line);
		varyingLines.push("");
		varyingLines.push(line);
	}

	// Connector-authored orientation for connector-bound threads. Varying
	// because the bound connector can change between runs and the connector
	// may revise its own instructions; placing it in the cached prefix would
	// silently freeze old text. Ordered before systemPromptAddition so an
	// operator's per-task instruction remains the last word.
	if (params.platformInstructions) {
		suffixLines.push("");
		suffixLines.push(params.platformInstructions);
		varyingLines.push("");
		varyingLines.push(params.platformInstructions);
	}

	// Operator-supplied per-task instruction. Treated as varying because a
	// task can be reconfigured between runs; placing it in the cached prefix
	// would silently freeze old text. Keeps it as the trailing element of the
	// varying tail (user intent, not internal state).
	if (params.systemPromptAddition) {
		suffixLines.push("");
		suffixLines.push(params.systemPromptAddition);
		varyingLines.push("");
		varyingLines.push(params.systemPromptAddition);
	}

	const allVolatileLines = [...suffixLines];
	const allVaryingLines = [...varyingLines];
	const content = suffixLines.join("\n");
	const stableContent = stableLines.join("\n");
	// `<volatile-context half="varying">` envelope wraps the internal
	// volatile lines; trailing operator/platform instructions stay outside it.
	const varyingContent = envelopeVaryingTail(varyingLines, {
		platformInstructions: params.platformInstructions,
		systemPromptAddition: params.systemPromptAddition,
	});

	const tokenEstimate = countTokens(content);
	const stableTokenEstimate = stableContent.length > 0 ? countTokens(stableContent) : 0;
	const varyingTokenEstimate = varyingContent.length > 0 ? countTokens(varyingContent) : 0;

	// Stable-prefix input fingerprint — see ContextDebugInfo for
	// rationale. Hashed at the same level as the renderer so the
	// captured snapshot is byte-equivalent to what the renderer
	// actually consumed (R-VC24 stable-side inputs only).
	const stablePrefixInputFingerprint = computeStablePrefixInputFingerprint({
		pinned: pinned.entries,
		summaries: summaries.entries,
		detailEntries: detailEntries.entries,
		parentSummaryMap,
		staleChildrenMap,
		budgetPressure,
		activeSkills,
		clusterModels,
		stableCrossThreadSummaries,
	});

	return {
		content,
		stableContent,
		stableCrossThreadSeedLines:
			stableCrossThreadSummaries.length > 0
				? renderCrossThreadSummaries(stableCrossThreadSummaries).lines
				: undefined,
		stableSources: {
			summaries: quoteSummaries(params.db, stableCrossThreadSummaries),
			...memorySources({ pinned: pinned.entries, summaries: summaries.entries }),
		},
		varyingSources: {
			summaries: quoteSummaries(params.db, varyingCrossThreadSummaries),
			// Only heartbeats show stale children's text in the tail.
			...memorySources({
				pinned: params.taskType === "heartbeat" ? [...staleChildrenMap.values()].flat() : [],
				summaries: [],
			}),
			// An untitled thread shows a placeholder or its id, which repeats no text.
			titles: [
				...digest.entries.map(({ threadId, title }) => ({ threadId, title })),
				...fileEntries.map(({ threadId, threadTitle }) => ({ threadId, title: threadTitle })),
			].filter(({ threadId, title }) => title !== UNTITLED_THREAD && title !== threadId),
		},
		varyingContent,
		tokenEstimate,
		stableTokenEstimate,
		varyingTokenEstimate,
		enrichmentStartIdx,
		enrichmentEndIdx,
		varyingEnrichmentStartIdx,
		varyingEnrichmentEndIdx,
		allVolatileLines,
		allVaryingLines,
		taskDigestLines,
		tiers: enrichmentTiers,
		crossThreadSources,
		totalMemCount,
		stablePrefixInputFingerprint,
		relevantMemory: toRelevantMemoryDebug(relevantMemorySelection),
	};
}

/**
 * Load the operator persona from the synced `cluster_config` row.
 *
 * Historically this read `config/persona.md` off disk and memoized per
 * configDir. That diverged silently across the cluster: a relayed turn
 * assembled on a peer used the peer's file, not the editing host's. The
 * persona now lives as a single synced LWW row, set via `boundctl
 * set-persona` or `POST /api/persona`, so an edit on any host propagates
 * everywhere.
 *
 * No cache by design: the source is a one-row primary-key lookup on the local
 * SQLite, cheaper than the file `stat`+read it replaces, and memoizing a
 * synced value would reintroduce exactly the staleness this move kills — a
 * peer's edit lands via changelog replay with no local signal to invalidate a
 * configDir-keyed cache.
 */
export function loadPersona(db: Database): string | null {
	const row = findClusterConfigValueByKey(db, PERSONA_CLUSTER_CONFIG_KEY);
	return row?.value ?? null;
}

// Kept as an export for existing consumers; the annotator must not import this pipeline.
export { formatInstant } from "./annotation/format-instant";

/**
 * Formats a timestamp as an absolute short date for context annotations.
 * Cache-friendly: output is deterministic for a given (isoTimestamp, offsetMinutes)
 * pair (never changes between turns), which preserves the byte-stable user-message
 * annotation rule (see annotation/annotate.ts).
 *
 * Without an offset, components are read in UTC:
 *   same-year "[Apr 4, 14:30]", different year "[Jan 15 '25, 09:45]".
 *
 * With `offsetMinutes` (the standard UTC offset, east-of-UTC positive — EDT=-240,
 * JST=+540, IST=+330), the instant is shifted into the sender's local wall-clock
 * and a `UTC±HH:MM` suffix is appended so the local time is unambiguous:
 *   "[Jun 5, 18:38 UTC-04:00]". The year-variant check uses the shifted (local) year.
 */
export function formatTimestamp(
	isoTimestamp: string,
	offsetMinutes?: number,
	nowMsRef?: number,
): string {
	return `[${formatInstant(isoTimestamp, offsetMinutes, nowMsRef)}]`;
}

/**
 * Assembles the context for an LLM call using the 8-stage pipeline from spec §13.1:
 * 1. MESSAGE_RETRIEVAL - Fetch messages by thread_id
 * 2. PURGE_SUBSTITUTION - Replace targeted IDs with summaries
 * 3. TOOL_PAIR_SANITIZATION - Ensure tool_call/tool_result pairs are correct
 * 4. MESSAGE_QUEUEING - Exclude non-tool messages during active tool-use
 * 5. ANNOTATION - Add model/host/timestamp annotations
 * 6. ASSEMBLY - Compose system prompt + persona + orientation + history + volatile
 * 7. BUDGET_VALIDATION - Check token count, truncate if needed
 * 8. METRIC_RECORDING - Record tokens (deferred to Phase 8)
 */
export function assembleContext(params: ContextParams): ContextAssemblyResult {
	// Each phase brackets only its own stages: history (1–5b), then
	// contextualize (6 + 5.5 + system join), then budget (7–8). A later phase
	// starts only once the previous one has ended, so an early failure never
	// opens phases that did not run. Phases buffer their telemetry and are only
	// exported as spans when the assembly is slow or fails (#576).
	const parentContext = context.active();
	const phases: ContextPhaseSpans = {
		history: new DeferredPhaseSpan("context.history.prepare"),
	};
	const eventOwner: { span: ContextEventSink; stage?: ReturnType<typeof startContextStage> } = {
		span: phases.history,
	};
	let threw = false;
	try {
		return context.with(parentContext.setValue(CONTEXT_EVENT_OWNER, eventOwner), () => {
			try {
				return assembleContextInner(params, phases, eventOwner);
			} catch (error) {
				threw = true;
				eventOwner.stage?.finish(error);
				throw error;
			}
		});
	} finally {
		// end is idempotent; this also closes whichever phase was open when
		// assembly threw.
		const ordered = [phases.history, phases.contextualize, phases.budget].filter(
			(phase): phase is DeferredPhaseSpan => phase !== undefined,
		);
		for (const phase of ordered) phase.end();
		if (params.onPhaseTimings) {
			try {
				params.onPhaseTimings({
					historyMs: phases.history.durationMs(),
					volatileTailMs: phases.contextualize?.durationMs() ?? 0,
					budgetMs: phases.budget?.durationMs() ?? 0,
				});
			} catch {
				// Timing is observability only; never mask the assembly outcome.
			}
		}
		publishContextPhaseTelemetry(
			parentContext,
			ordered,
			threw,
			params.detailSpanThresholdMs ?? CONTEXT_DETAIL_SPAN_THRESHOLD_MS,
		);
	}
}

/**
 * Fast assemblies decorate the caller's span with per-phase timings; slow or
 * failed assemblies additionally export each phase as a child span.
 */
function publishContextPhaseTelemetry(
	parentContext: Context,
	phases: DeferredPhaseSpan[],
	threw: boolean,
	thresholdMs: number,
): void {
	const first = phases[0];
	const last = phases[phases.length - 1];
	if (!first || !last) return;
	const totalMs = Math.max(0, (last.endMs ?? epochNowMs()) - first.startMs);
	const detailed = threw || phases.some((phase) => phase.failed) || totalMs >= thresholdMs;
	const parent = trace.getSpan(parentContext);
	if (parent) {
		const summary: ContextEventAttributes = {
			"context.assembly_ms": totalMs,
			"context.detail_spans": detailed,
		};
		for (const phase of phases) {
			summary[`${phase.name.replace(/\.prepare$/, "")}_ms`] = phase.durationMs();
		}
		if (!detailed) {
			for (const phase of phases) Object.assign(summary, phase.attributes);
		}
		parent.setAttributes(summary);
	}
	if (detailed) for (const phase of phases) phase.materialize(parentContext);
}

interface ContextPhaseSpans {
	history: DeferredPhaseSpan;
	contextualize?: DeferredPhaseSpan;
	budget?: DeferredPhaseSpan;
}

function assembleContextInner(
	params: ContextParams,
	phases: ContextPhaseSpans,
	eventOwner: { span: ContextEventSink; stage?: ReturnType<typeof startContextStage> },
): ContextAssemblyResult {
	const historySpan = phases.history;
	const {
		db,
		threadId,
		userId,
		noHistory = false,
		currentModel,
		contextWindow = 200_000,
		hostName,
		siteId,
		relayInfo,
		targetCapabilities,
		truncationTargetTokens = computeBaseTruncationTarget(contextWindow, params.maxOutputTokens),
		recentHardCeilingDeflator = 1,
	} = params;

	// The sole source of "now" for this assembly (R-UD4 / AC.3). Resolved ONCE
	// here and threaded into every wall-clock-dependent subtree (annotation year
	// branch, volatile context, Live State, last_accessed_at debounce). Defaults
	// to the real clock for production callers that have not been threaded yet.
	const assemblyNowMs = (params.clock ?? realTimeClock()).nowMs();

	const sections: ContextSection[] = [];
	let budgetPressure = false;
	let truncatedCount = 0;
	let summaryStateLabel: string | undefined;

	// Stage 1: MESSAGE_RETRIEVAL
	// Load the entire thread. Stage 7's backward-fill truncation is the
	// authoritative budget gate and emits a user-visible truncation marker
	// telling the agent to use `query` for older content; an upstream cap
	// here would silently amputate messages and bypass that signal,
	// producing the sliding-context-loss sawtooth on threads larger than
	// the cap.
	//
	// The hard ceiling below is a defensive belt against catastrophic
	// scenarios (e.g. a restored thread with millions of rows) — set well
	// above any realistic working thread so it never fires under normal
	// operation. Real DB cost on `(thread_id, created_at)` for tens of
	// thousands of rows in `bun:sqlite` is in the low-hundreds of ms; the
	// downstream tiktoken cost is bounded by Stage 7's post-truncation set,
	// not the raw load.
	const stage1 = startContextStage(historySpan, "context.stage-1-message-retrieval");
	eventOwner.stage = stage1;
	const MESSAGE_LOAD_HARD_CEILING = 100_000;
	const historyLoadCap = Math.max(1, params.historyLoadCap ?? MESSAGE_LOAD_HARD_CEILING);
	let messages: Message[] = [];
	// #483: rows beyond the load cap never reach tier accounting. Count them so
	// the omission is visible in the prompt and debug instead of silent.
	let retrievalCapOmitted = 0;
	let retrievedRows = 0;
	if (!noHistory) {
		const rows = listLiveMessageProjectionByThreadNewestFirst(db, threadId, historyLoadCap);
		if (rows.length >= historyLoadCap) {
			retrievalCapOmitted = Math.max(0, countLiveMessagesByThread(db, threadId) - rows.length);
		}
		retrievedRows = rows.length;
		rows.reverse();
		// Yard client-dispatch bookkeeping rows (tool_name `yard-client-<uuid>`)
		// have no declaring tool_call and their content already rides inside the
		// aggregate yard tool_result — see yard-client-rows.ts for the incident
		// this prevents (duplicate tool_result ids on the wire).
		messages.push(...rows.filter((row) => !isYardClientBookkeepingRow(row)));
	} else if (params.taskId) {
		// noHistory tasks still need the current run's injected messages (wakeup
		// + tool history). Load messages created at or after the run start: the
		// caller's captured instant when supplied (#619), else the task's live
		// claimed_at.
		const runStartedAt =
			params.runStartedAt ?? findTaskClaimedAtById(db, params.taskId)?.claimed_at ?? null;
		if (runStartedAt) {
			const rows = listLiveMessageProjectionByThreadSince(db, threadId, runStartedAt, {
				runId: params.runId,
				wakeupMessageId: params.wakeupMessageId,
				intakeMessageId: params.intakeMessageId,
			});
			retrievedRows = rows.length;
			messages.push(...rows.filter((row) => !isYardClientBookkeepingRow(row)));
		}
	}
	stage1.finish(undefined, { message_count: messages.length });
	eventOwner.stage = undefined;

	// Stage 1.5: RETROACTIVE_RESULT_TRUNCATION + OFFLOAD_POINTER_RESOLUTION
	// Truncate oversized tool_result content in-memory (does not modify DB).
	// This is a second guard behind the agent-loop offloading: historical results
	// persisted before offloading was introduced still get capped here.
	// #482: offload pointers are resolved against the synced `files` table — a
	// live payload gains an exact SQL recovery route that works without the
	// sandbox (e.g. after a restart); a deleted or never-persisted payload is
	// rewritten to an explicit "unavailable" note instead of a dead path.
	const stage1_5 = startContextStage(
		historySpan,
		"context.stage-1.5-retroactive-result-truncation",
	);
	eventOwner.stage = stage1_5;
	// #1088: the rows as stored, before any projection, for R-ET79 hashes.
	const storedRows = params.withParts ? messages.slice() : [];
	messages = projectToolResultRows(messages, db, {
		taskId: params.taskId,
		operatorUserId: params.operatorUserId,
	});
	stage1_5.finish();
	eventOwner.stage = undefined;

	// History compaction is handled exclusively by the Stage 7 telescope
	// (tieredHistoryTruncation), which folds old tool cycles cache-stably and
	// fires at the soft target. The legacy Stage 1.7 in-place stubbing was
	// removed: it mutated cached prefix bytes (busting the provider cache) and
	// duplicated the telescope's middle-tier fold on the same message region.

	// Stage 2: PURGE_SUBSTITUTION
	// Replace purge-targeted messages with summary developer stubs.
	// Tool-pair symmetric expansion + provenance prefix on the
	// summary live in `purge-substitution/`. Property-tested for
	// purge-message dropout, symmetric expansion, single-summary-
	// per-group, provenance prefix, non-purged survival,
	// determinism, malformed-metadata graceful skip, and empty
	// input — see purge-substitution/__tests__/purge.property.test.ts.
	const stage2 = startContextStage(historySpan, "context.stage-2-purge-substitution");
	eventOwner.stage = stage2;
	// #1099: a delivered background result keeps its placeholder in place and is
	// shown as a later developer message. After purge, so a purged row shows neither.
	const deliveries = projectBackgroundDeliveries(substitutePurgedMessages({ messages, threadId }));
	const messagesAfterPurge = deliveries.messages;
	stage2.finish();
	eventOwner.stage = undefined;

	// Stage 2.5: NON-LLM ROLE HANDLING
	// Two roles are genuinely non-LLM and get dropped: 'purge' (a tombstone
	// consumed by Stage 2 substitution, never shown) and 'system' (forbidden in
	// the messages table per Invariant #19 — any row here is legacy/corrupt).
	//
	// 'alert' is different. Alert rows (non-retryable inference failures, fatal
	// loop errors — see emitAlert in agent-loop.ts) render inline in the
	// conversation on every human-facing surface, so dropping them from the
	// agent's context creates an asymmetry: the operator can point to an error
	// the agent cannot see on the next turn. Instead, surface them in place as
	// developer-role messages (Invariant #9 — 'alert' is not a wire role;
	// Invariant #19 — 'developer' is the role for injected system context). The
	// label keeps them distinguishable from operator-authored developer context.
	const stage2_5 = startContextStage(historySpan, "context.stage-2.5-role-filtering");
	eventOwner.stage = stage2_5;
	const DROP_ROLES = new Set(["purge", "system"]);
	// #1088: rows whose content is carried into another row (R-ET79 `folded`),
	// and the errand row whose content the pin repeats.
	const foldedSourceIds = new Set<string>();
	let pinnedSourceId: string | undefined;
	// The ancient marker, and whether it carries this thread's summary (R-ET94).
	let summaryMarker: LLMMessage | undefined;
	let ownSummary: string | undefined;
	const messagesFiltered = collapseTaskWakeups(
		messagesAfterPurge
			.filter((m) => !DROP_ROLES.has(m.role))
			.map((m): Message => {
				if (m.role !== "alert") return m;
				const labeled = typeof m.content === "string" ? `[system alert] ${m.content}` : m.content;
				return { ...m, role: "developer", content: labeled };
			}),
		params.withParts ? (id) => foldedSourceIds.add(id) : undefined,
	);
	stage2_5.finish();
	eventOwner.stage = undefined;

	// Stage 3: TOOL_PAIR_SANITIZATION
	// Two-pass tool-pair sanitization. See `tool-pair-sanitize/index.ts`
	// for the full architectural rationale and post-condition contract.
	//
	// Pass 1 (reorder) hoists non-tool messages out from between a
	// tool_call and its tool_results so the pair is wire-adjacent.
	// Pass 2 (structural repair) synthesizes stubs for unclosed
	// tool_calls and orphaned tool_results.
	//
	// Property-tested at
	// `tool-pair-sanitize/__tests__/sanitize.property.test.ts`.
	const stage3 = startContextStage(historySpan, "context.stage-3-tool-pair-sanitization");
	eventOwner.stage = stage3;
	const sanitized = sanitizeToolPairs({
		messages: messagesFiltered,
		threadId,
	});

	stage3.finish();
	eventOwner.stage = undefined;

	// Stage 4: MESSAGE_QUEUEING
	// Already handled by filtering - skip messages that were persisted during active tool-use
	const stage4 = startContextStage(historySpan, "context.stage-4-message-queueing", {
		"stage.implicit": true,
	});
	stage4.finish();

	// Stage 5: ANNOTATION — model-switch markers, tool_use_id
	// propagation, content-block parsing, user-message timestamp
	// annotation. See `annotation/` for the full contract;
	// property-tested at annotation/__tests__/annotate.property.test.ts.
	const stage5 = startContextStage(historySpan, "context.stage-5-annotation");
	eventOwner.stage = stage5;
	// Annotation also returns an aligned per-message token count (computed once,
	// keyed by each row's stable identity) so Stage 6/7 reuse it instead of
	// re-tokenizing the full history 2-3x per cold rebuild — the fix for the
	// ~100s cold-assembly CPU peg on large threads.
	const annotationState = createAnnotationState();
	const {
		messages: annotated,
		perMessageTokens: annotatedTokens,
		sourceIds: annotatedSourceIds,
	} = withChildSpan(
		"context.helper.annotate-with-tokens",
		() =>
			annotateMessagesWithTokens({
				messages: sanitized,
				nowMs: assemblyNowMs,
				state: annotationState,
			}),
		{ message_count: sanitized.length },
	);
	stage5.finish();
	eventOwner.stage = undefined;

	// Stage 5b: CONTENT_SUBSTITUTION
	// Replace image/document blocks in assembled messages when the target backend lacks vision support.
	// This modifies the LLMMessage[] only — the persisted messages.content is never changed.
	const stage5b = startContextStage(historySpan, "context.stage-5b-content-substitution");
	eventOwner.stage = stage5b;
	// `substituteUnsupportedBlocks` returns the SAME object reference when it
	// makes no change (the common case), and a new object only when it actually
	// rewrites content (image→text, file_ref→base64 hydration). Recount ONLY the
	// rewritten messages so the token array stays exact without re-encoding the
	// untouched history.
	//
	// One request-wide image budget spans the whole history, walked
	// newest-to-oldest: the newest images stay inline and older ones degrade
	// to placeholders once the aggregate cap is spent, so several individually
	// valid images cannot sum past a provider's request-body limit (HTTP 413).
	const finalTokens = annotatedTokens.slice();
	let finalAnnotated = annotated;
	if (targetCapabilities) {
		const imageBudget = createInlineImageBudget();
		const caller = { threadId, taskId: params.taskId, operatorUserId: params.operatorUserId };
		finalAnnotated = annotated.slice();
		for (let i = annotated.length - 1; i >= 0; i--) {
			const msg = annotated[i];
			const substituted = substituteUnsupportedBlocks({
				msg,
				targetCapabilities,
				db,
				caller,
				imageBudget,
			});
			if (substituted !== msg) finalTokens[i] = countContentTokens(substituted.content);
			finalAnnotated[i] = substituted;
		}
	}
	stage5b.finish();
	eventOwner.stage = undefined;

	// Identity map from each annotated history message to its precomputed token
	// count. Downstream stages (history sizing, budget gate, tier allocation) look
	// up this map instead of re-tokenizing — collapsing the 2-3 full-history
	// tiktoken passes per cold rebuild to zero. Messages NOT in the map (small
	// injected developer/volatile tail messages built later) fall back to a live
	// count via `tokensForMessage`, which is cheap for those short strings.
	const historyTokenByMessage = new WeakMap<LLMMessage, number>();
	for (let i = 0; i < finalAnnotated.length; i++) {
		historyTokenByMessage.set(finalAnnotated[i], finalTokens[i]);
	}
	// #482: source locator per history message, keyed by identity so it
	// survives Stage 6 reordering/injection. Injected messages map to nothing.
	// Recorded in the shared registry so warm turns that reuse these message
	// objects can still stub/locate by exact row id.
	for (let i = 0; i < finalAnnotated.length; i++) {
		recordMessageSourceId(finalAnnotated[i], annotatedSourceIds[i]);
	}
	const tokensForMessage = (msg: LLMMessage): number => {
		const cached = historyTokenByMessage.get(msg);
		return cached !== undefined ? cached : countContentTokens(msg.content);
	};

	// Stage 6: ASSEMBLY
	historySpan.end();
	const contextualizeSpan = new DeferredPhaseSpan("context.contextualize");
	phases.contextualize = contextualizeSpan;
	eventOwner.span = contextualizeSpan;
	const stage6 = startContextStage(contextualizeSpan, "context.stage-6-assembly");
	eventOwner.stage = stage6;
	// Build stable system prompt as a string (returned separately, not in messages array).
	// Drivers receive this via the `system` param, keeping it out of the message prefix.
	//
	// Static parts (env paragraph + concurrency paragraph + persona +
	// orientation + database schema) live in `system-parts/`. Property-
	// tested for byte-stability — see `system-parts/__tests__/static-parts.property.test.ts`.
	const systemParts: string[] = buildStaticSystemParts({
		db,
		// An aux loop replaces the persona slot with its own identity; the
		// main persona must NOT ride underneath it (aux threads spoke as the
		// main agent — see ContextParams.personaOverride). Empty string means
		// "no persona slot at all".
		persona:
			params.personaOverride !== undefined ? params.personaOverride || null : loadPersona(db),
		// #349: the configured display name rides beside the main persona only;
		// an aux identity (personaOverride set) is not the main agent.
		agentName: params.personaOverride === undefined ? loadAgentName(db) : null,
		commandRegistry: params.commandRegistry ?? [],
		hostName,
		siteId,
		topologyRole: params.topologyRole,
	});

	const assembled: LLMMessage[] = [];

	const systemPartCountBeforeSkill = systemParts.length;

	// The skill injected via the task payload (if any), excluded from the
	// thread-pinned block below so it is not duplicated.
	let taskReferencedSkillName: string | undefined;

	// Inject task-referenced skill body into system prompt
	// Must be outside the !noHistory guard so it works when noHistory = true
	if (params.taskId) {
		try {
			// A referenced but inactive skill is noted in the varying tail instead.
			const skillName = findTaskSkillName(db, params.taskId);
			const skillRow =
				skillName !== undefined ? findActiveSkillIdAndRootByName(db, skillName) : null;
			if (skillRow) {
				const skillMdPath = skillRow.skill_root
					? `${skillRow.skill_root}/SKILL.md`
					: `skills/${skillName}/SKILL.md`;
				const skillMdRow = findFileContentByPathActive(db, skillMdPath);

				if (skillMdRow?.content) {
					systemParts.push(skillMdRow.content);
					taskReferencedSkillName = skillName;
				}
			}
		} catch (error) {
			logger.debug("Task skill injection failed; skipping", {
				taskId: params.taskId,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	// Inject thread-pinned activated skills (issue #173). Aggressive
	// context-slicing drops activated skills out of the rolling window; pinning
	// their SKILL.md bodies into the stable prefix keeps them in context across
	// cold rebuilds. Gated to history threads — noHistory tasks rely on the
	// task-referenced skill above and intentionally carry minimal context.
	if (!noHistory && threadId) {
		try {
			const pinned = collectThreadPinnedSkills(db, threadId, taskReferencedSkillName);
			if (pinned.block) {
				systemParts.push(pinned.block);
			}
		} catch (error) {
			logger.debug("Thread-pinned skill injection failed; skipping", {
				threadId,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	// Track system section tokens (parts before skill injection).
	// Build the system prompt string AFTER the volatile-context build so the
	// stable prefix (Working Knowledge bodies + Discoverable Archive titles +
	// skill index) can be folded into systemParts. That gets it onto the
	// `system` provider param where the existing system-level cache breakpoint
	// covers it cross-thread (the cron-task cache reuse goal). The bridge
	// would otherwise merge a pre-history developer message into the first
	// user message and lose cross-thread byte stability.
	// #1088: everything before this index is persona and operating instructions.
	const identityPartCount = systemParts.length;
	let stablePart = "";
	const systemTokens = systemParts
		.slice(0, systemPartCountBeforeSkill)
		.reduce((sum, part) => sum + countTokens(part), 0);
	sections.push({ name: "system", tokens: systemTokens });

	// Track skill section if any skill parts were added (task-referenced body
	// and/or thread-pinned bodies). Sum all of them, not just the last.
	if (systemParts.length > systemPartCountBeforeSkill) {
		const skillTokens = systemParts
			.slice(systemPartCountBeforeSkill)
			.reduce((sum, part) => sum + countTokens(part), 0);
		if (skillTokens > 0) {
			sections.push({ name: "skill-context", tokens: skillTokens });
		}
	}

	// Reserve a placeholder index for the stable volatile prefix (folded into
	// systemParts below in Stage 6). Pushed pre-history per R-VC24 so the
	// debugger renders stable subsections in the same physical position the
	// LLM driver receives them.
	const volatilePrefixSectionIndex = sections.length;
	sections.push({ name: "volatile-prefix", tokens: 0 });

	// Session-frozen prompt (boundless git-context + context-files). Joins
	// systemParts after the stable volatile fold (see the final system-prompt
	// build below); its debug section sits pre-history in the same position.
	const frozenSessionPrompt = params.frozenSessionPrompt || undefined;
	const frozenSessionTokens = frozenSessionPrompt ? countTokens(frozenSessionPrompt) : 0;
	if (frozenSessionPrompt) {
		sections.push({ name: "session-frozen", tokens: frozenSessionTokens });
	}

	assembled.push(...finalAnnotated);

	const historyChildren: ContextSection[] = [];
	let userTokens = 0;
	let assistantTokens = 0;
	let toolResultTokens = 0;
	// #748: scheduler wakeups are developer rows that carry folded event
	// payloads. They count toward history under their own child section.
	let wakeupTokens = 0;

	for (const msg of finalAnnotated) {
		const tokens = tokensForMessage(msg);
		if (msg.role === "user") userTokens += tokens;
		else if (msg.role === "assistant" || msg.role === "tool_call") assistantTokens += tokens;
		else if (msg.role === "tool_result") toolResultTokens += tokens;
		else if (isTaskWakeupLLMMessage(msg)) wakeupTokens += tokens;
	}

	if (userTokens > 0) historyChildren.push({ name: "user", tokens: userTokens });
	if (assistantTokens > 0) historyChildren.push({ name: "assistant", tokens: assistantTokens });
	if (toolResultTokens > 0) historyChildren.push({ name: "tool_result", tokens: toolResultTokens });
	if (wakeupTokens > 0) historyChildren.push({ name: "task-wakeup", tokens: wakeupTokens });

	sections.push({
		name: "history",
		tokens: userTokens + assistantTokens + toolResultTokens + wakeupTokens,
		children: historyChildren.length > 0 ? historyChildren : undefined,
	});

	// Add volatile context. Per R-VC24 (suffix-prefix split):
	//   - Stable lines (Working Knowledge bodies + Discoverable Archive titles
	//     + skill index) fold into systemParts and ride the system-level cache
	//     breakpoint. This is what enables cross-thread cache reuse for cron
	//     tasks in the same TTL window — the prefix is byte-identical across
	//     threads.
	//   - Varying lines (WK update markers, Live State, advisory and skill
	//     notifications, User/Thread ID, relay/platform/model context, and
	//     systemPromptAddition) ride as a developer-role message after history.
	//     The bridge merges them into the next adjacent user message wrapped
	//     in <system-context>; uncached.
	// `suffixContent` below tracks the varying tail's content for budget
	// accounting and warm-path token reuse.
	let crossThreadSources: CrossThreadSource[] | undefined;
	let suffixContent: string | undefined;
	// Stable-prefix fingerprints for the drift detector.
	let stablePrefixInputFingerprint: string | undefined;
	// Hash of the stable volatile subsection bytes the fingerprint describes.
	let stableSubsectionHash: string | undefined;
	// Epoch ms at which the stable subsection bytes (and therefore the
	// fingerprint) were collected. A cache hit carries the original render
	// time; the drift detector opens its change_log window there (#303).
	let stableRenderedAtMs: number | undefined;
	let promptSources: PromptSources = { summaries: [], memories: [] };

	const tailParams: BuildVolatileContextParams = {
		db,
		threadId,
		taskId: params.taskId,
		taskType: params.taskType,
		userId,
		siteId,
		hostName,
		noHistory,
		currentModel,
		relayInfo,
		platformInstructions: params.platformInstructions,
		systemPromptAddition: params.systemPromptAddition,
		assistantMessageText: extractAssistantSeedText(messages),
		nowMs: assemblyNowMs,
		bumpDetailAccess: params.bumpDetailAccess,
	};
	const volatileCtx = buildVolatileContext(tailParams);
	let tailSources = volatileCtx.varyingSources;
	// R-VC27 selection surfaced into ContextDebugInfo.relevantMemory (#179).
	const relevantMemoryDebug: RelevantMemoryDebugEntry[] = volatileCtx.relevantMemory;

	// VARYING TAIL: developer message after history. Bridge merges it into
	// an adjacent user message wrapped in <system-context>; uncached. The
	// `<volatile-context half="varying">` envelope is already applied, with any
	// operator/platform instruction outside it as the last word. Budget pressure
	// replaces this object by identity.
	let tailMessage: LLMMessage = { role: "developer", content: volatileCtx.varyingContent };
	assembled.push(tailMessage);

	if (!noHistory) {
		// STABLE PREFIX: fold WK bodies + DA titles + skill index into systemParts.
		// Sits behind the system-level cache breakpoint, so steady-state runs reuse
		// the prefix across turns and across threads.
		//
		// The per-thread stable cache freezes the whole subsection for its TTL
		// window, Scenario A's sibling-summary seed included: an aux or new
		// thread rebuilds cold every turn, and re-rendering the seed (or any
		// memory write) mid-thread would orphan its provider prompt cache. The
		// seed is passed so a miss renders it; a hit serves the seed frozen at
		// render time.
		//
		// The recorded fingerprint must describe the snapshot actually sent
		// (#303): a cache hit returns the fingerprint captured when its bytes were
		// rendered, never a fresh fingerprint of inputs that did not render them.
		const cachedStable = params.stableSubsectionCache?.getSnapshot({
			db,
			threadId,
			budgetPressure: false,
			siteId,
			seed:
				volatileCtx.stableCrossThreadSeedLines !== undefined
					? { crossThreadLines: volatileCtx.stableCrossThreadSeedLines }
					: {},
			quotes: volatileCtx.stableSources.summaries,
			// The assembly clock, not the wall clock, decides cache
			// freshness and stamps the render time (R-UD4 purity).
			nowMs: assemblyNowMs,
		});
		const stableContentForWire = cachedStable
			? cachedStable.lines.join("\n")
			: volatileCtx.stableContent;
		if (stableContentForWire.length > 0) {
			// `<volatile-context half="stable">` envelope. Applied here,
			// at the channel boundary, NOT inside the cached subsection: the inner
			// bytes ride the per-process cache and the R-VC25 drift
			// byte-comparisons untouched, while the constant wrapper stays
			// prefix-stable so the system-level cache breakpoint still hits.
			const wrappedStable = wrapVolatileContext("stable", stableContentForWire);
			systemParts.push(wrappedStable);
			stablePart = wrappedStable;
			sections[volatilePrefixSectionIndex] = {
				name: "volatile-prefix",
				tokens: cachedStable ? countTokens(wrappedStable) : volatileCtx.stableTokenEstimate,
			};
		}
		// Fingerprint and output hash share one scope: the stable volatile
		// subsection. Static system parts (persona, command registry, pinned
		// skills, suffix) sit outside both, so editing them can no longer pair an
		// unchanged fingerprint with a changed hash (#303, superseding the #173
		// pinned-skill fold).
		stablePrefixInputFingerprint =
			cachedStable?.inputFingerprint ?? volatileCtx.stablePrefixInputFingerprint;
		stableSubsectionHash = hashSystemPromptString(stableContentForWire);
		stableRenderedAtMs = cachedStable?.renderedAtMs ?? assemblyNowMs;
		promptSources = cachedStable?.sources ?? volatileCtx.stableSources;

		suffixContent = volatileCtx.varyingContent;
		crossThreadSources = volatileCtx.crossThreadSources;
		// Track volatile-tail tokens (the trailing developer message that
		// follows history, uncached). See computeVolatileTailSection for
		// the shape and accounting rules — shared with rebuildWarmSections
		// and agent-loop's per-inner-loop refresh.
		const tailSection = computeVolatileTailSection(volatileCtx);
		if (tailSection) sections.push(tailSection);
	}

	const toolTokens = params.toolTokenEstimate ?? 0;
	if (toolTokens > 0) sections.push({ name: "tools", tokens: toolTokens });
	stage6.finish();
	eventOwner.stage = undefined;

	// Stage 5.5: VOLATILE_ENRICHMENT
	const stage5_5 = startContextStage(contextualizeSpan, "context.stage-5.5-volatile-enrichment");
	eventOwner.stage = stage5_5;

	// Stage 5.5 (noHistory path): fold the stable half into systemParts. These
	// runs bypass the stable cache and send the bytes without an envelope.
	if (noHistory) {
		stablePrefixInputFingerprint = volatileCtx.stablePrefixInputFingerprint;
		stableSubsectionHash = hashSystemPromptString(volatileCtx.stableContent);
		stableRenderedAtMs = assemblyNowMs;
		promptSources = volatileCtx.stableSources;
		if (volatileCtx.stableContent.length > 0) {
			systemParts.push(volatileCtx.stableContent);
			stablePart = volatileCtx.stableContent;
		}
		// Stable and varying enrichment combined, for debug parity.
		sections.push({ name: "volatile-enrichment", tokens: countEnrichmentTokens(volatileCtx) });
	}
	stage5_5.finish();
	eventOwner.stage = undefined;

	// Build the final system prompt string. Deferred until after both Stage 6
	// (history path) and Stage 5.5 (noHistory path) have appended any stable
	// volatile content (Working Knowledge bodies + Discoverable Archive titles
	// + skill index). Folding these into the `system` provider param keeps
	// them inside the system-level cache breakpoint, so steady-state turns
	// reuse the prefix across turns AND across threads (cron-task cache reuse).
	// Session-frozen bytes ride after every cross-thread-stable part (static
	// prefix, pinned skills, stable volatile subsection) and before the
	// model-resolved suffix, so the shared prefix stays byte-identical across
	// sessions while the per-session block stays inside the system breakpoint.
	if (frozenSessionPrompt) systemParts.push(frozenSessionPrompt);
	if (params.systemPromptSuffix) systemParts.push(params.systemPromptSuffix);
	const systemPrompt = systemParts.join("\n\n");
	const partsFor = (sent: readonly LLMMessage[]): { parts?: AssembledContextParts } =>
		params.withParts
			? {
					parts: buildAssembledParts({
						systemParts,
						identityPartCount,
						suffix: params.systemPromptSuffix,
						stable: stablePart,
						frozen: frozenSessionPrompt,
						origin: params.projectInstructionsOrigin,
						sent,
						tail: tailMessage,
						storedRows,
						afterPurge: messagesAfterPurge,
						folded: foldedSourceIds,
						pinned: pinnedSourceId,
						threadId: params.threadId,
						summaryMarker,
						ownSummary,
						sources: [promptSources, tailSources],
					}),
				}
			: {};
	// Drift-detector provenance, recorded on every debug return site. The
	// detector compares `stableSubsectionHash` against the fingerprint (same
	// scope, same rendered snapshot); `stablePrefixHash` is the whole-prompt
	// hash kept for cache diagnostics only (#303).
	const driftDebug: Pick<
		ContextDebugInfo,
		| "stablePrefixHash"
		| "stablePrefixInputFingerprint"
		| "stableSubsectionHash"
		| "stablePrefixRenderedAt"
		| "stablePrefixDriftVersion"
	> = {
		stablePrefixHash: hashSystemPromptString(systemPrompt),
		...(stablePrefixInputFingerprint !== undefined &&
		stableSubsectionHash !== undefined &&
		stableRenderedAtMs !== undefined
			? {
					stablePrefixInputFingerprint,
					stableSubsectionHash,
					stablePrefixRenderedAt: new Date(stableRenderedAtMs).toISOString(),
					stablePrefixDriftVersion: STABLE_PREFIX_DRIFT_VERSION,
				}
			: {}),
	};

	// Stage 7: BUDGET_VALIDATION
	// Budget pressure check: reduce enrichment caps if headroom < 2,000 tokens.
	// Use non-history token count (system prompt + varying tail + tools +
	// wakeup) so that long threads with truncation don't permanently trigger
	// budget pressure. History overflow is handled by truncation — budget
	// pressure should only fire when the fixed-size context genuinely crowds
	// the window. The system prompt rides beside `assembled`, so it is counted
	// from the final string (persona, stable subsection, session-frozen block,
	// model suffix) exactly once (#885).
	contextualizeSpan.end();
	const budgetSpan = new DeferredPhaseSpan("context.budget");
	phases.budget = budgetSpan;
	eventOwner.span = budgetSpan;
	const stage7 = startContextStage(budgetSpan, "context.stage-7-budget-validation");
	eventOwner.stage = stage7;

	const stablePrefixTokensForBudget = withChildSpan(
		"context.helper.tokenize-system-prompt",
		() => countTokens(systemPrompt),
		{ system_prompt_chars: systemPrompt.length },
	);
	const suffixTokens = suffixContent ? countTokens(suffixContent) : 0;
	const nonHistoryTokens = stablePrefixTokensForBudget + suffixTokens + toolTokens + wakeupTokens;
	if (contextWindow - nonHistoryTokens < 2000) {
		budgetPressure = true;
		// Rebuild the tail with reduced caps (R-VC14). All three sections stay
		// (R-VC1). The stable half is already in systemPrompt and is not edited.
		const reduced = buildVolatileContext({ ...tailParams, budgetPressure: true });
		const reducedTail: LLMMessage = { role: "developer", content: reduced.varyingContent };
		assembled[assembled.indexOf(tailMessage)] = reducedTail;
		tailMessage = reducedTail;
		tailSources = reduced.varyingSources;
		const enrichmentSection = sections.find((s) => s.name === "volatile-enrichment");
		if (enrichmentSection) enrichmentSection.tokens = countEnrichmentTokens(reduced);
	}

	// Token count estimate via tiktoken cl100k_base encoding.
	// IMPORTANT: include every component the server will bill against the
	// context window — messages, system prompt, AND tool schemas. Omitting
	// tools here was the root cause of multi-K overshoots on small-context
	// backends: the gate saw ~content-only~ tokens, decided "fits", and
	// shipped a payload that exceeded the real limit by exactly the tool
	// schema size.
	//
	// The volatile varying tail is NOT added separately: it rides inside
	// `assembled` as the trailing developer message, so the reduce below
	// already counts it. Adding
	// `suffixContent` tokens on top double-counted the tail and fired
	// truncation early by exactly the tail size.
	const toolTokensForBudget = params.toolTokenEstimate ?? 0;
	// The stable system prompt is sent to the LLM separately from
	// `assembled` but still counts against the context window on the
	// backend; `stablePrefixTokensForBudget` (Stage 7) keeps the gate honest
	// regardless of stable-prefix size. Pressure never edits it.
	const totalTokens =
		withChildSpan(
			"context.helper.sum-history-tokens",
			() => assembled.reduce((sum, msg) => sum + tokensForMessage(msg), 0),
			{ message_count: assembled.length },
		) +
		stablePrefixTokensForBudget +
		toolTokensForBudget;

	// Compute the safety-margined gate. The estimator (tiktoken cl100k_base) is an
	// approximation of each backend's real tokenizer; a zero-margin gate would allow
	// undercounts of even 1% to overflow the backend's true window. Subtracting
	// safetyMargin before comparing gives the estimator room to be wrong.
	const safetyMargin = computeSafetyMargin(contextWindow);
	const effectiveBudget = Math.max(0, contextWindow - safetyMargin);

	// Gate on the SOFT target (truncationTarget — contextWindow minus the
	// model's output reserve), not effectiveBudget (~100% of contextWindow).
	// The telescope is the sole history compressor now — the legacy in-place
	// Stage 1.7 stubbing was removed — so it must engage across the whole
	// band between the soft target and effectiveBudget. In that band the old
	// code leaned on Stage 1.7 to shrink tool_results, but that mutated
	// cached prefix bytes and busted the provider cache every other
	// inner-loop turn. The telescope folds the same region cache-stably
	// (RECENT anchored to the latest user message, MIDDLE a byte-stable
	// digest), so firing at the soft target shrinks context without
	// thrashing the cache. truncationTarget is defined just inside this
	// block; hoist it above the gate so the condition can reference it.
	const truncationTarget = Math.min(truncationTargetTokens, effectiveBudget);
	if (totalTokens > truncationTarget) {
		// Truncate history from front — token-aware backward fill.
		// Instead of keeping a hardcoded last-N messages, we fill from the end
		// until we hit the remaining token budget. This ensures recent conversations
		// survive even when bulky tool exchanges sit between them.
		//
		// CACHE-FRIENDLY HEADROOM: target `contextWindow - maxOutputTokens`
		// tokens of history+system+tools so the model's own response always
		// has the room it needs, rather	an arbitrary fixed fraction. Each
		// truncation shifts the message prefix, breaking Bedrock/Anthropic's
		// automatic prefix caching, so leaving genuine output-reserve headroom
		// (rather than none) keeps the prefix stable for many turns between
		// truncations, enabling 90%+ cache hit rates on long threads.
		// Additionally, tiktoken cl100k_base underestimates Claude's actual token
		// count — typically by 10-15%, but for thinking-heavy threads we've measured
		// 2x+ inflation. The agent loop supplies a per-thread adaptive target
		// (tightened by the historical actual/estimated mean via
		// `resolveAdaptiveTruncationTarget`) so the post-truncation payload
		// genuinely fits the configured window even when the estimator runs
		// far below reality.
		//
		// (truncationTarget is hoisted above the gate so the condition can
		// reference it; the clamp-to-effectiveBudget rationale lives there.)

		// The volatile varying tail (trailing developer message) must SURVIVE
		// truncation: it carries Live State,
		// WK update markers, platform instructions, and systemPromptAddition
		// for this turn. Detach it before tiering and re-append it after
		// `remaining` — the same treatment system messages get. Its tokens still
		// count against the window (see volatileTailTokens below) — it is exempt
		// from truncation, not from budget.
		const volatileTail = tailMessage;
		const volatileTailTokens = countContentTokens(volatileTail.content);
		const bodyMessages = assembled.filter((m) => m !== volatileTail);

		const systemMessages = bodyMessages.filter((m) => m.role === "system");
		const historyMessages = bodyMessages.filter((m) => m.role !== "system");

		if (historyMessages.length > 0) {
			const systemMsgTokens = systemMessages.reduce((sum, m) => sum + tokensForMessage(m), 0);
			// The stable system prompt (environment + concurrency + persona +
			// orientation + schema + skill) is returned separately from
			// `assembled` but still consumes window budget for the LLM call.
			// Fold its token cost into the truncation calculation so the 15%
			// headroom invariant holds regardless of stable-prefix size.
			// Reuse the already-computed count — `systemPrompt` is a large string
			// (schema + persona + volatile-prefix, ~20k tokens on active threads)
			// rebuilt fresh each turn, so re-encoding it here is a redundant
			// multi-hundred-ms tiktoken pass on the cold path.
			const stablePrefixTokens = stablePrefixTokensForBudget;
			const toolTokens = params.toolTokenEstimate ?? 0;
			// The volatile tail is detached above (re-appended post-truncation), so
			// it no longer competes inside `historyMessages` — subtract its fixed
			// cost here so the tiers are sized against true history-only budget.
			const historyBudget = Math.max(
				0,
				truncationTarget - systemMsgTokens - stablePrefixTokens - toolTokens - volatileTailTokens,
			);

			// Physical-window headroom for the recent tier — the HARD ceiling,
			// distinct from the soft `historyBudget`. `historyBudget` derives from
			// `truncationTarget` (≤ contextWindow * truncationRatio) and sizes the
			// tiers; `recentHardCeiling` derives from `effectiveBudget`
			// (contextWindow − safetyMargin) and is the absolute limit the recent
			// tier may never cross. The gap between them is the headroom that lets
			// the recent tier stay anchored to the latest user message (cache
			// stability) when an inner-loop run modestly overshoots the soft
			// target, while still folding the tail into the middle tier when a
			// single user turn genuinely overflows the window. The volatile tail
			// also consumes window on the wire, so it is part of the physical
			// fixed cost subtracted from both budgets (it is detached from the
			// truncation set above and re-appended after).
			//
			// INFLATION CONSISTENCY. The tier function bounds the recent tier using
			// `countContentTokens` (tiktoken cl100k_base) estimates, but the real
			// wire prompt inflates above that — typically 10-15%, but 1.5-2x on
			// thinking-heavy threads. If the ceiling were the raw tiktoken
			// `effectiveBudget`, a recent tier "fitting" the ceiling in estimator
			// units could occupy far more real tokens and breach the window. The
			// agent loop already measures this as an EMA and passes the resulting
			// factor down as `recentHardCeilingDeflator` (`1 / inflationEMA`,
			// clamped to ≤ 1 so an over-counting estimator never loosens the
			// ceiling). Scaling the physical budget by that factor expresses the
			// ceiling in the SAME estimator units the tier function compares
			// against, so "recent fits the ceiling (estimated)" implies "recent
			// fits the window (real)".
			const physicalHistoryHeadroom =
				effectiveBudget - systemMsgTokens - stablePrefixTokens - toolTokens - volatileTailTokens;
			const recentHardCeiling = Math.max(
				0,
				Math.floor(physicalHistoryHeadroom * recentHardCeilingDeflator),
			);

			// Progressive fidelity: three-tier truncation replaces the binary cliff.
			// Property-tested for budget compliance, coverage, wire-legal openers,
			// recency preservation, monotonicity, determinism, graceful degradation,
			// and chronological ordering — see
			// `progressive-fidelity/__tests__/tier-allocation.property.test.ts`.
			const threadRow = findThreadSummaryById(params.db, params.threadId);
			summaryStateLabel = describeSummaryState(params.db, params.threadId).label;

			const runTiers = (history: LLMMessage[], reservedTokens = 0) =>
				withChildSpan(
					"context.helper.tiered-history-truncation",
					() =>
						tieredHistoryTruncation({
							historyMessages: history,
							historyTokenCounts: history.map(tokensForMessage),
							historyBudget: Math.max(0, historyBudget - reservedTokens),
							threadId: params.threadId,
							threadSummary: threadRow?.summary ?? undefined,
							recentHardCeiling: recentHardCeiling - reservedTokens,
							historySourceIds: history.map((m) => getMessageSourceId(m) ?? null),
							summaryState: summaryStateLabel,
							olderOmittedCount: retrievalCapOmitted,
						}),
					{ history_message_count: history.length },
				);

			let tieredResult = runTiers(historyMessages);
			let tieredHistory = historyMessages;
			let errandPin: ReturnType<typeof buildErrandPin> = null;
			let reservedTokens = 0;
			const current = noHistory ? null : loadCurrentErrand(params.db, params.threadId);
			if (current) {
				const id = current.errand.id;
				const isErrand = (m: LLMMessage) => getMessageSourceId(m) === id;
				// Do not resurrect explicitly purged instructions from the stored row.
				const purged =
					messages.some((m) => m.id === id) && !messagesAfterPurge.some((m) => m.id === id);
				if (!purged && !tieredResult.recentMessages.some(isErrand)) {
					const unpinnedHistory = historyMessages.filter((m) => !isErrand(m));
					const recentFloorTokens = unpinnedHistory
						.slice(-2)
						.reduce((sum, m) => sum + tokensForMessage(m), 0);
					const recentFloor = Math.max(1, recentFloorTokens);
					const fitWithMarker = (markerTokens: number) => {
						// Zero disables the allocator's clamp. Reserve the recent floor and
						// the ancient marker, which can exceed its nominal allocation.
						const pin = buildErrandPin({
							threadId: params.threadId,
							...current,
							queryAvailable: params.errandQueryAvailable === true,
							tokenBudget: recentHardCeiling - recentFloor - markerTokens,
						});
						if (!pin) return null;
						const reserved = pin.tokens + markerTokens;
						const tiers = runTiers(unpinnedHistory, reserved);
						const { ancient, middle, recent } = tiers.tierTokens;
						return {
							pin,
							reserved,
							tiers,
							fits:
								pin.tokens +
									ancient +
									middle +
									recent +
									tiers.pinnedUsers.reduce((s, m) => s + tokensForMessage(m), 0) <=
								physicalHistoryHeadroom,
						};
					};
					let fit = fitWithMarker(tieredResult.tierTokens.ancient);
					if (fit && !fit.fits) fit = fitWithMarker(fit.tiers.tierTokens.ancient);
					if (fit?.fits) {
						errandPin = fit.pin;
						reservedTokens = fit.reserved;
						tieredResult = fit.tiers;
						tieredHistory = unpinnedHistory;
					}
				}
			}

			const remaining = tieredResult.recentMessages;
			truncatedCount = tieredResult.ancientDropped + tieredResult.middleFolded;
			if (params.withParts) {
				// #1088: the digest renders an action line for every non-skipped row
				// of [ancientDropped, ancientDropped + middleFolded) of the array the
				// tiers ran on, so the IDs come from that same array.
				const start = tieredResult.ancientDropped;
				const end = start + tieredResult.middleFolded;
				const skipped = new Set(listSkippedIndices(tieredHistory, start, end));
				for (let i = start; i < end; i++) {
					const id = skipped.has(i) ? undefined : getMessageSourceId(tieredHistory[i]);
					if (id) foldedSourceIds.add(id);
				}
				if (errandPin && current) pinnedSourceId = current.errand.id;
			}

			// Byte-stability requirement. The marker messages ride the cached
			// prefix of every message-level cachePoint. The ancient marker's
			// byte content is stable between truncation events (ancientDropped
			// count + thread summary are both byte-stable per the same reasoning
			// documented in the original truncation marker). The middle-tier
			// digest is a pure function of immutable historical messages and
			// is also byte-stable between cold-path rebuilds.
			const truncationMarker: LLMMessage[] = [];
			if (tieredResult.ancientMarker) {
				truncationMarker.push(tieredResult.ancientMarker);
				summaryMarker = tieredResult.ancientMarker;
				ownSummary = threadRow?.summary || undefined;
			}
			if (tieredResult.middleDigestMsg) truncationMarker.push(tieredResult.middleDigestMsg);
			if (errandPin) truncationMarker.push({ role: "developer", content: errandPin.content });
			// #1090: a stale-anchor fold keeps the latest user messages in full, once:
			// when one is the errand row, the errand pin already carries it.
			const pinnedUsers = tieredResult.pinnedUsers.filter(
				(m) => !(errandPin && current && getMessageSourceId(m) === current.errand.id),
			);
			truncationMarker.push(...pinnedUsers);

			// Re-append the detached volatile tail so it ALWAYS survives
			// truncation, regardless of how aggressively the tiers cut history.
			const truncatedMessages = [
				...systemMessages,
				...truncationMarker,
				...remaining,
				volatileTail,
			];

			// Recalculate history section tokens from the KEPT messages, not the
			// pre-truncation total. Without this, context_debug reports wildly inflated
			// token counts (e.g. 3M instead of 5k when thousands of messages were dropped).
			if (truncatedCount > 0 || errandPin) {
				let postTruncUserTokens = 0;
				let postTruncAssistantTokens = 0;
				let postTruncToolResultTokens = 0;
				let postTruncWakeupTokens = 0;
				for (const m of pinnedUsers) postTruncUserTokens += tokensForMessage(m);
				for (const msg of remaining) {
					const tokens = tokensForMessage(msg);
					if (msg.role === "user") postTruncUserTokens += tokens;
					else if (msg.role === "assistant" || msg.role === "tool_call")
						postTruncAssistantTokens += tokens;
					else if (msg.role === "tool_result") postTruncToolResultTokens += tokens;
					else if (isTaskWakeupLLMMessage(msg)) postTruncWakeupTokens += tokens;
				}

				const histIdx = sections.findIndex((s) => s.name === "history");
				if (histIdx >= 0) {
					const postTruncChildren: Array<{ name: string; tokens: number }> = [];
					if (postTruncUserTokens > 0)
						postTruncChildren.push({ name: "user", tokens: postTruncUserTokens });
					if (postTruncAssistantTokens > 0)
						postTruncChildren.push({ name: "assistant", tokens: postTruncAssistantTokens });
					if (postTruncToolResultTokens > 0)
						postTruncChildren.push({ name: "tool_result", tokens: postTruncToolResultTokens });
					if (postTruncWakeupTokens > 0)
						postTruncChildren.push({ name: "task-wakeup", tokens: postTruncWakeupTokens });

					// Replace the pre-truncation history section with post-truncation
					// values. When the middle tier is active, also insert sections for
					// the ancient marker and middle digest ahead of the history section.
					const newSections: ContextSection[] = [];
					if (tieredResult.tierTokens.ancient > 0) {
						newSections.push({ name: "ancient-marker", tokens: tieredResult.tierTokens.ancient });
					}
					if (tieredResult.tierTokens.middle > 0) {
						newSections.push({ name: "middle-digest", tokens: tieredResult.tierTokens.middle });
					}
					if (errandPin) newSections.push({ name: "errand-pin", tokens: errandPin.tokens });
					newSections.push({
						name: "history",
						tokens:
							postTruncUserTokens +
							postTruncAssistantTokens +
							postTruncToolResultTokens +
							postTruncWakeupTokens,
						children: postTruncChildren.length > 0 ? postTruncChildren : undefined,
					});

					sections.splice(histIdx, 1, ...newSections);
				}
			}

			const totalEstimated = sections.reduce((sum, s) => sum + s.tokens, 0);

			// Must end on all return paths — span is used for truncation event visibility.
			budgetSpan.setAttribute("context.total_tokens", totalEstimated);
			budgetSpan.setAttribute("context.headroom", effectiveBudget - totalEstimated);
			budgetSpan.setAttribute("context.truncated_messages", truncatedCount);
			stage7.finish();
			eventOwner.stage = undefined;
			// Metric recording is a no-op, but remains visible even when the
			// budget gate returns through its truncation path.
			startContextStage(budgetSpan, "context.stage-8-metric-recording").finish();

			// Progressive fidelity debug info — present when the middle tier fired.
			const tierBudget = Math.max(0, historyBudget - reservedTokens);
			const progressiveFidelity =
				tieredResult.middleFolded > 0
					? {
							ancientDropped: tieredResult.ancientDropped,
							middleFolded: tieredResult.middleFolded,
							recentKept: tieredResult.recentKept,
							tierBudgets: {
								ancient: Math.floor(tierBudget * ANCIENT_RATIO),
								middle: Math.floor(tierBudget * MIDDLE_RATIO),
								recent: Math.floor(tierBudget * RECENT_RATIO),
							},
							tierTokens: tieredResult.tierTokens,
						}
					: undefined;

			const reduction: ContextReductionReport = {
				path: "cold",
				reason: "tiered",
				retrievedRows,
				retrievalCapOmitted,
				tiers: {
					ancientDropped: tieredResult.ancientDropped,
					middleFolded: tieredResult.middleFolded,
					middleSkipped: tieredResult.middleSkipped,
					recentKept: tieredResult.recentKept,
				},
				summaryState: summaryStateLabel,
				fixedCostTokens:
					totalTokens -
					historyTokensBeforeReduction(bodyMessages, tokensForMessage) +
					(errandPin?.tokens ?? 0),
				effectiveTarget: truncationTarget,
				exceptions: [...tieredResult.exceptions],
			};

			// #97: tools ride in the cached prefix — render the slice after system.
			placeToolsAfterSystem(sections);
			budgetSpan.end();

			return {
				messages: truncatedMessages,
				annotationState,
				systemPrompt,
				tailMessage,
				promptSources,
				tailSources,
				...partsFor(truncatedMessages),
				...(deliveries.projected ? { projectedDeliveries: deliveries.projected } : {}),
				...(suffixContent !== undefined
					? { volatileTokenEstimate: countTokens(suffixContent) }
					: {}),
				debug: {
					contextWindow: contextWindow,
					safetyMargin,
					effectiveBudget,
					totalEstimated,
					model: params.currentModel ?? "unknown",
					sections,
					budgetPressure,
					truncated: truncatedCount,
					...(crossThreadSources ? { crossThreadSources } : {}),
					...driftDebug,
					...(progressiveFidelity ? { progressiveFidelity } : {}),
					...(relevantMemoryDebug ? { relevantMemory: relevantMemoryDebug } : {}),
					reduction,
				},
			};
		}
	}

	// Stage 8: METRIC_RECORDING
	// No-op — metrics recorded by caller after LLM response
	const stage8 = startContextStage(budgetSpan, "context.stage-8-metric-recording");

	const totalEstimated = sections.reduce((sum, s) => sum + s.tokens, 0);

	// Add attributes to stage 7 before ending it (no-truncation path)
	budgetSpan.setAttribute("context.total_tokens", totalEstimated);
	budgetSpan.setAttribute("context.headroom", effectiveBudget - totalEstimated);
	budgetSpan.setAttribute("context.truncated_messages", truncatedCount);
	stage7.finish();
	eventOwner.stage = undefined;
	stage8.finish();
	budgetSpan.end();

	// #97: tools ride in the cached prefix — render the slice after system.
	placeToolsAfterSystem(sections);

	// #483: a load-cap omission must be visible even when Stage 7 did not
	// need to reduce anything. Prepend a content-safe note ahead of history.
	let outMessages = assembled;
	if (retrievalCapOmitted > 0) {
		const firstNonSystem = assembled.findIndex((m) => m.role !== "system");
		const at = firstNonSystem < 0 ? assembled.length : firstNonSystem;
		outMessages = [
			...assembled.slice(0, at),
			{ role: "developer", content: buildLoadCapNote(retrievalCapOmitted, threadId) },
			...assembled.slice(at),
		];
	}
	const reduction: ContextReductionReport = {
		path: "cold",
		reason: noHistory ? "no-history" : "under-target",
		retrievedRows,
		retrievalCapOmitted,
		effectiveTarget: Math.min(truncationTargetTokens, effectiveBudget),
		exceptions: [],
	};

	return {
		messages: outMessages,
		annotationState,
		systemPrompt,
		tailMessage,
		promptSources,
		tailSources,
		...partsFor(outMessages),
		...(deliveries.projected ? { projectedDeliveries: deliveries.projected } : {}),
		...(suffixContent !== undefined ? { volatileTokenEstimate: countTokens(suffixContent) } : {}),
		debug: {
			contextWindow: contextWindow,
			safetyMargin,
			effectiveBudget,
			totalEstimated,
			model: params.currentModel ?? "unknown",
			sections,
			budgetPressure,
			truncated: truncatedCount,
			...(crossThreadSources ? { crossThreadSources } : {}),
			...driftDebug,
			...(relevantMemoryDebug ? { relevantMemory: relevantMemoryDebug } : {}),
			reduction,
		},
	};
}

/** Prompt-visible note for rows beyond the Stage 1 load cap (#483). */
function buildLoadCapNote(omitted: number, threadId: string): string {
	return `[Context note: ${omitted} older messages in this conversation exceeded the history load cap and were not loaded. List them page by page with: query "SELECT id, role, created_at, length(content) AS chars FROM messages WHERE thread_id = '${threadId}' AND deleted = 0 ORDER BY created_at, id LIMIT 100 OFFSET 0"]`;
}

/** Tokens of the stable and varying enrichment together (no-history debug section). */
function countEnrichmentTokens(ctx: VolatileContext): number {
	return countTokens(
		ctx.allVolatileLines.slice(ctx.enrichmentStartIdx, ctx.enrichmentEndIdx).join("\n"),
	);
}

/** History-only token sum of the Stage 7 input (fixed costs = total − this). */
function historyTokensBeforeReduction(
	messages: ReadonlyArray<LLMMessage>,
	tokensForMessage: (m: LLMMessage) => number,
): number {
	let sum = 0;
	for (const m of messages) if (m.role !== "system") sum += tokensForMessage(m);
	return sum;
}

/**
 * Build the `volatile-tail` ContextSection from a freshly-rendered
 * VolatileContext. Returns null when the varying half is empty (no tail
 * section should be emitted).
 *
 * The varying tail is rendered as a parent `volatile-tail` section with
 * memory/task-digest/volatile-other children that drill down into the
 * three subsystem token totals. The web debugger sums TOP-LEVEL section
 * tokens only — children render expandable but don't contribute to the
 * total — so this nesting avoids the double-count that flat peers would
 * produce.
 *
 * Notes that protect against off-by-one accounting:
 *  - Slices `allVaryingLines` (not `allVolatileLines`) using the varying-
 *    relative indices (`varyingEnrichmentStartIdx/EndIdx`). The
 *    union-relative indices would over-count stable Working Knowledge
 *    bodies that have been promoted into the prefix.
 *  - `volatile-other = varyingTokenEstimate - memory - task-digest`. Using
 *    `tokenEstimate` (the union including the stable prefix) would leak
 *    the stable Working Knowledge slab into volatile-other.
 *
 * Used by cold-path assembleContext, rebuildWarmSections, and the
 * per-inner-loop refresh in agent-loop's refreshVolatileTailForNextTurn.
 */
/**
 * Reorder `sections` in place so the `tools` section renders immediately after
 * `system` (#97).
 *
 * Tool definitions ride in the cacheable prefix on the wire (Anthropic/Bedrock
 * order: tools → system → messages), so a system-level cache breakpoint caches
 * them. The context-debug visualization previously pushed `tools` last, drawing
 * it at the far right after BOTH cachePoints and implying tools were uncached.
 * Moving the slice next to `system` places it inside the cached region; the
 * complementary offset fix in `buildCacheMarkers` folds tool tokens into the
 * system-prefix offset so the cachePoint ticks land to the right of the slice.
 *
 * No-op when there is no `tools` section. When there is no `system` section
 * (defensive — assembly always emits one), the slice is inserted at the front.
 */
export function placeToolsAfterSystem(sections: ContextSection[]): void {
	const toolsIdx = sections.findIndex((s) => s.name === "tools");
	if (toolsIdx < 0) return;
	const [toolsSection] = sections.splice(toolsIdx, 1);
	const sysIdx = sections.findIndex((s) => s.name === "system");
	sections.splice(sysIdx + 1, 0, toolsSection);
}

export function computeVolatileTailSection(volatileCtx: VolatileContext): ContextSection | null {
	if (volatileCtx.varyingTokenEstimate <= 0) return null;
	const memoryLines = volatileCtx.allVaryingLines.slice(
		volatileCtx.varyingEnrichmentStartIdx,
		volatileCtx.varyingEnrichmentEndIdx,
	);
	const memoryTokens = memoryLines.length > 0 ? countTokens(memoryLines.join("\n")) : 0;
	const taskDigestTokens =
		volatileCtx.taskDigestLines.length > 0
			? countTokens(volatileCtx.taskDigestLines.join("\n"))
			: 0;
	const volatileOtherTokens = volatileCtx.varyingTokenEstimate - memoryTokens - taskDigestTokens;
	const tailChildren: ContextSection[] = [];
	if (memoryTokens > 0) tailChildren.push({ name: "memory", tokens: memoryTokens });
	if (taskDigestTokens > 0) tailChildren.push({ name: "task-digest", tokens: taskDigestTokens });
	if (volatileOtherTokens > 0)
		tailChildren.push({ name: "volatile-other", tokens: volatileOtherTokens });
	return {
		name: "volatile-tail",
		tokens: volatileCtx.varyingTokenEstimate,
		children: tailChildren.length > 0 ? tailChildren : undefined,
	};
}

/**
 * Rebuild context_debug.sections for a warm-path turn. Reuses stable-prefix
 * sections from the cold-path snapshot (system, skill-context, volatile-prefix,
 * session-frozen, tools) and
 * recomputes the dynamic ones (history, memory, task-digest, volatile-other)
 * from the freshly-built volatile context and current stored messages.
 *
 * Mirrors the per-section computation in assembleContext so warm hits report
 * the same shape as cold builds, just with current-turn token counts.
 */
export function rebuildWarmSections(params: {
	cachedSections: ContextSection[];
	storedMessages: LLMMessage[];
	volatileCtx: VolatileContext;
}): ContextSection[] {
	const sections: ContextSection[] = [];

	// Stable-prefix sections from the cold-path snapshot. These are baked
	// into systemPrompt and never change between turns while warm.
	for (const s of params.cachedSections) {
		if (
			s.name === "system" ||
			s.name === "skill-context" ||
			s.name === "volatile-prefix" ||
			s.name === "session-frozen"
		) {
			sections.push(s);
		}
	}

	// Cold compression sections (ancient marker, middle digest, errand pin):
	// their developer messages ride unchanged in the carried prefix, so their
	// cold token counts still hold (#885). They sit before history as on cold.
	for (const s of params.cachedSections) {
		if (s.name === "ancient-marker" || s.name === "middle-digest" || s.name === "errand-pin") {
			sections.push(s);
		}
	}

	// History: recompute from storedMessages, excluding the trailing volatile
	// dev message at length-1 and any cache-role markers (zero-token splice
	// markers placed by maybePlaceCacheMarker).
	const historyChildren: ContextSection[] = [];
	let userTokens = 0;
	let assistantTokens = 0;
	let toolResultTokens = 0;
	let wakeupTokens = 0;
	const historyEnd = params.storedMessages.length - 1; // exclude trailing volatile dev
	for (let i = 0; i < historyEnd; i++) {
		const msg = params.storedMessages[i];
		if (msg.role === "cache") continue;
		const tokens = countContentTokens(msg.content);
		if (msg.role === "user") userTokens += tokens;
		else if (msg.role === "assistant" || msg.role === "tool_call") assistantTokens += tokens;
		else if (msg.role === "tool_result") toolResultTokens += tokens;
		else if (isTaskWakeupLLMMessage(msg)) wakeupTokens += tokens;
	}
	if (userTokens > 0) historyChildren.push({ name: "user", tokens: userTokens });
	if (assistantTokens > 0) historyChildren.push({ name: "assistant", tokens: assistantTokens });
	if (toolResultTokens > 0) historyChildren.push({ name: "tool_result", tokens: toolResultTokens });
	if (wakeupTokens > 0) historyChildren.push({ name: "task-wakeup", tokens: wakeupTokens });

	sections.push({
		name: "history",
		tokens: userTokens + assistantTokens + toolResultTokens + wakeupTokens,
		children: historyChildren.length > 0 ? historyChildren : undefined,
	});

	// Volatile sections: recompute from the freshly-built volatile context.
	const tailSection = computeVolatileTailSection(params.volatileCtx);
	if (tailSection) sections.push(tailSection);

	// Tools: copy from cached snapshot — toolFingerprint match in the warm
	// gate guarantees the tool set is unchanged from the cold build.
	for (const s of params.cachedSections) {
		if (s.name === "tools") {
			sections.push(s);
		}
	}

	// #97: tools ride in the cached prefix — render the slice after system.
	placeToolsAfterSystem(sections);

	return sections;
}

/**
 * Applies actual LLM-reported token counts to a previously-built ContextDebugInfo,
 * returning a deep-cloned snapshot.
 *
 * `totalEstimated` stays as the pre-LLM tiktoken estimate; `actualTotalTokens`
 * carries the LLM-reported number. Both live independently so visualizers can
 * compute `actualTotalTokens / totalEstimated` as the inflation ratio.
 *
 * The deep-clone (via structuredClone) is essential: the agent loop holds a
 * reference to lastContextDebug across concurrent iterations, and without the
 * clone, a later iteration's delta could retroactively alter an earlier
 * iteration's section breakdown.
 */
export function applyActualUsageToContextDebug(
	debug: ContextDebugInfo,
	actualTokens: number,
): ContextDebugInfo {
	return {
		...debug,
		actualTotalTokens: actualTokens,
		sections: structuredClone(debug.sections),
	};
}
