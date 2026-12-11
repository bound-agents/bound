# Agent System

Runtime map for `@bound/loop` (`packages/loop/src/`) and `@bound/agent` (`packages/agent/src/`), plus the daemon wiring in `packages/cli/src/commands/start/` that connects them to `@bound/sandbox`, `@bound/llm`, `@bound/platforms`, and `@bound/sync`.

For foundational storage and transport contracts referenced below, see [Core Infrastructure](core-infrastructure.md), [Sandbox](sandbox.md), [Inference Backends](inference-backends.md), [Sync Protocol](sync-protocol.md), [Durable work spool](durable-work-spool.md), and [Critical Invariants](../invariants.md).

---

## Table of Contents

1. [Loop Architecture](#loop-architecture)
   - [Reusable Engine vs Bound Adapter](#reusable-engine-vs-bound-adapter)
   - [Agent Loop State Machine](#agent-loop-state-machine)
   - [Resilience, Retries, and Circuit Breakers](#resilience-retries-and-circuit-breakers)
   - [Main Loop vs Auxiliary Loop](#main-loop-vs-auxiliary-loop)
2. [Context Assembly Pipeline](#context-assembly-pipeline)
   - [Purity and the Context Telescope](#purity-and-the-context-telescope)
   - [Cold Pipeline Stages](#cold-pipeline-stages)
   - [Rolling Summary Production and Coverage](#rolling-summary-production-and-coverage)
   - [Warm State and Prompt Caching](#warm-state-and-prompt-caching)
   - [Session-Frozen Prompt](#session-frozen-prompt)
3. [Tools, Backgrounding, and Orchestration](#tools-backgrounding-and-orchestration)
   - [Unified Tool Registry and Dispatch](#unified-tool-registry-and-dispatch)
   - [Tool Schemas](#tool-schemas)
   - [Cross-Tool Constraints](#cross-tool-constraints)
   - [Deferred Execution and Backgrounding](#deferred-execution-and-backgrounding)
   - [Auxiliary Agents and Yard Orchestration](#auxiliary-agents-and-yard-orchestration)
4. [Scheduler](#scheduler)
   - [Tick Phases and the Task-Fire Spool](#tick-phases-and-the-task-fire-spool)
   - [Leases, Eviction, and Stuck-Row Recovery](#leases-eviction-and-stuck-row-recovery)
   - [Wakeup Synthesis, Quiescence, and System Tasks](#wakeup-synthesis-quiescence-and-system-tasks)
   - [Event-Driven Tasks and Passive Intake](#event-driven-tasks-and-passive-intake)
5. [MCP Bridge](#mcp-bridge)
   - [Transports and Client Capabilities](#transports-and-client-capabilities)
   - [Subcommand Dispatch and Discovery](#subcommand-dispatch-and-discovery)
   - [Read-Only /mcp Resource Mount](#read-only-mcp-resource-mount)
6. [Model Resolution, Relay, and Delegation](#model-resolution-relay-and-delegation)
   - [Model Resolution](#model-resolution)
   - [Segmented Unified Delegation](#segmented-unified-delegation)
   - [Durable-Work Relay Streams and Execution](#durable-work-relay-streams-and-execution)
7. [Supporting Subsystems](#supporting-subsystems)
   - [Advisories](#advisories)
   - [Message Redaction, Titles, and File-Thread Tracking](#message-redaction-titles-and-file-thread-tracking)

---

## Loop Architecture

### Reusable Engine vs Bound Adapter

Bound splits turn execution across two packages so the response/tool cycle can be tested and embedded without SQLite, the virtual filesystem, or the scheduler:

| Layer | Package & Entry Points | Owns |
|---|---|---|
| Reusable engine | `@bound/loop` (`modular-agent-loop.ts`, `stream-parser.ts`, `loop-guards.ts`, `error-classification.ts`, `silence-timeout.ts`, `retry-policy.ts`, `types.ts`) | Multi-turn `run()` lifecycle, `VALID_TRANSITIONS` phase table, `StreamChunk` assembly, aggressive per-chunk silence timeouts, transport vs route-failure classification, relay retry eligibility, degenerate-turn recovery, targeted runaway circuit breakers, and `bound.loop.*` OpenTelemetry spans/metrics. |
| Bound adapter | `@bound/agent` (`bound-agent-loop.ts`, `agent-loop.ts`, `aux-agent-loop.ts`) + `@bound/cli` (`commands/start/agent-factory.ts`) | Per-invocation VFS hydration and OCC snapshot persistence, cluster-wide model resolution, route-health settlement and failover, refusal fallback walks, single-route usage-limit parking, `think`-tool streak forcing, unified tool dispatch (`sandbox`, `builtin`, `platform`, `client`), message/turn/cost persistence, and post-run summary extraction. |

`ModularAgentLoop` (`packages/loop/src/modular-agent-loop.ts`) leaves `resolveModel`, `prepareFrame`, `handleFinalResponse`, `executeToolRoundTrip`, `persistToolMessages`, `recordTurn`, and `persistAlert` abstract. `BoundAgentLoop` (`packages/agent/src/bound-agent-loop.ts`) implements those hooks over `AppContext`, `ModelRouter`, and a per-invocation `BashLike` sandbox adapter (`createLoopSandbox` in `packages/cli/src/commands/start/agent-factory.ts`), then splits policy between `MainAgentLoop` and `AuxAgentLoop`.

### Agent Loop State Machine

`AgentLoopState` and `VALID_TRANSITIONS` live in `packages/loop/src/types.ts`. A single `run()` invocation returns `AgentLoopResult` (`{ messagesCreated, toolCallsMade, filesChanged, outcome: LoopTerminalOutcome, error?, yielded? }`), accumulating counters even when the run exits early.

```text
IDLE -> HYDRATE_FS -> ASSEMBLE_CONTEXT -> LLM_CALL -> PARSE_RESPONSE
                                            |               |
                              (overlay: RELAY_STREAM)       +-> RESPONSE_PERSIST -> FS_PERSIST -> QUEUE_CHECK -> IDLE
                                            |               |
                                            |               +-> TOOL_EXECUTE (overlay: RELAY_WAIT) -> TOOL_PERSIST
                                            |                                                              |
                                            +<------------------------- next turn -------------------------+
                                            |
                                    [terminal error] -> ERROR_PERSIST -> FS_PERSIST -> QUEUE_CHECK -> IDLE
```

- **`HYDRATE_FS` and `FS_PERSIST`:** `BoundAgentLoop.resolveModel()` runs incremental VFS re-hydration (`createVfsRehydrator`, pulling post-boot `files` uploads and synced peer writes into the host singleton `ClusterFs`) before `capturePreSnapshot()` records this loop's baseline. `afterRun()` always runs `FS_PERSIST` in `finally`, diffing against that per-invocation snapshot so concurrent main and nested aux loops never mix baselines (see [Sandbox — Per-loop snapshot isolation](sandbox.md#per-loop-snapshot-isolation)).
- **Overlay states (`RELAY_STREAM`, `RELAY_WAIT`, `AWAIT_POLL`):** Remote inference and remote tool waits enter their phase via `enterPhaseOverlay()` and restore the enclosing phase on exit, preserving transition validation on the outer state machine.
- **Cancellation and cooperative yield:** `loop.cancel()` and `AgentLoopConfig.abortSignal` set `aborted`, wake abortable sleeps (`waitUnlessAborted`), and emit on `BoundAgentLoop.aborted$` to tear down in-flight local streams or write `cancel` rows on the durable-work spool. If a turn aborts with zero input/output tokens (before provider completion) and was not a cooperative `shouldYield()` stop, `afterParse` persists a `[Turn cancelled]` `developer` notice so the transcript explains the unanswered user message. `shouldYield()` stops between tool persistence and the next model call (or mid-stream), returning `outcome: "yielded"` so `ThreadExecutor` can re-batch newly arrived messages.
- **Alert role isolation:** Terminal loop errors write `role = "alert"` rows to `messages` for operator visibility and friction tracking; Stage 2.5 of context assembly projects prior `alert` rows as `[system alert]` `developer` messages on subsequent turns.

### Resilience, Retries, and Circuit Breakers

`ModularAgentLoop` sets no default `maxTurns` ceiling — a fixed turn cap aborts long, non-repeating investigations while catching nothing the signature-keyed guards below miss. Callers pass `ModularAgentLoopOptions.maxTurns` only when an embedder requires a hard cost or latency ceiling.

- **Stream parsing and unparseable tool arguments (`packages/loop/src/stream-parser.ts`):** `parseResponseChunks` remaps duplicate provider `tool_use` IDs within a turn (reserving all original IDs up front so synthetic IDs cannot collide), drops superseded same-tool drafts (`dropSupersededToolCallDrafts`), and validates argument JSON. Any call whose arguments fail `JSON.parse` is marked non-executable (`hasUnparseableArgs`) with a content-free `ToolArgsError` (quoted input spans elided) that sets `truncated: true` only when `finishReason === "length"` and `kind: "invalid_json"` otherwise, giving the model an accurate diagnosis without executing partial arguments.
- **Aggressive per-chunk silence deadline (`packages/loop/src/silence-timeout.ts`):** Local streams wrap their async iterator in `withSilenceTimeout` (`DEFAULT_SILENCE_TIMEOUT_MS = 600_000`, scaled by `scaledSilenceTimeout` at +60s per 50k estimated tokens above 100k). On expiry, `BoundAgentLoop` aborts the backend's `AbortController` *before* finalizing the generator so a wedged `iterator.next()` cannot block `iterator.return()`, and retries up to `MAX_SILENCE_RETRIES` (3).
- **Same-route transport retries vs route failover (`packages/loop/src/error-classification.ts`):** `handleModelError` retries transient transport faults (`5xx`, `ENOTFOUND`/`ECONNREFUSED`/`ECONNRESET`, mid-body stream terminations, socket timeouts) up to `maxTransientRetries` (3) on the *same* route to preserve its warm prompt cache — backing off exponentially on `5xx` and connection-level failures while retrying wire timeouts immediately. `collectErrorSignals` strips AI SDK `Value:`/`Text:` echoes and halts at payload-parse errors so model output text never triggers transport matching. Once retries are exhausted (or immediately on `429`/`529`/`402`, `401`/`403`, or non-refusal `4xx`), `isRouteFailure` delegates to `BoundAgentLoop.onRouteFailure` (see [Model Resolution](#model-resolution)). Two request-scoped outcomes are never route failures and never back off or fail over: `LLMRefusalError` and HTTP `413` (`payload_too_large`).
- **Degenerate-turn recovery:** A turn that emits thinking (or a length-truncated `[{"type":...` block-array imitation) with no text and no tool calls is retried up to `degenerateRetryMax` (2) at the *same* `maxOutputTokens` budget with `rebuildFrame: true` after persisting a `[System]` `developer` notice asking for a concise response. Intermediate retries record `status: "ok"` so recovered turns do not trip synchronous `notify` error checks; a `content-filter` finish is a deliberate safety stop and is never retried as degenerate.
- **Tool-call circuit breakers (`packages/loop/src/loop-guards.ts`):**
  - *Pre-execution:* `MAX_CONSECUTIVE_TRUNCATED_TURNS` (5) on consecutive unparseable calls to the same tool; `MAX_CONSECUTIVE_DUPLICATE_TOOL_CALLS` (12) on byte-identical `[name, rawArgs]` tuples across consecutive turns.
  - *Post-execution:* Tracks turns where *every* tool call exited non-zero (mixed turns indicate partial progress and reset the chain). Injects one `[Loop guard]` `developer` nudge into both the DB and live `frame.messages` at `ERROR_SIGNATURE_NUDGE_AT` (5) identical error signatures, hard-aborts at `MAX_CONSECUTIVE_ERROR_TOOL_CALLS` (12), and hard-aborts at `MAX_CONSECUTIVE_ROUTING_ERROR_TOOL_CALLS` (3) when `BoundAgentLoop.classifyToolResultError` detects a cross-tool routing suggestion from `suggestCorrectTool`.
- **Tool-mode `think` forcing (`packages/agent/src/think-tool-force.ts`):** On backends configured for tool-based reasoning (`thinkingTool: true`, which disables native provider reasoning and therefore unlocks `tool_choice`), `resolveThinkForce` scans the newest 120 persisted rows and sets `tool_choice: { type: "tool", toolName: "think" }` once `THINK_TOOL_FORCE_AFTER` (10) `tool_use` blocks have executed without a `think` call. Reading persisted rows rather than `frame.messages` keeps Stage 7 truncation from resetting the streak.

### Main Loop vs Auxiliary Loop

| Dimension | `MainAgentLoop` (`agent-loop.ts`) | `AuxAgentLoop` (`aux-agent-loop.ts`) |
|---|---|---|
| Persona & identity | Injects `cluster_config['persona']` + `cluster_config['agent_name']`. | Passes `personaOverride` (replaces main persona slot; omits `agent_name`). |
| Context & warm cache | Reuses per-thread `CachedTurnState` in `ctx.turnStateStore` across turns; refreshes varying tail and rolling cache markers in place on `turn > 1`. | Always cold-assembles (`recentHardCeilingDeflator = 1`); returns `{ action: "retry", rebuildFrame: true }` after every tool round so Stage 7 budgets against the growing transcript. |
| Turn-boundary hint | Re-reads `resolveEffectiveModelHint` on `turn > 1`; clears substitution and warm state if changed. | Fixed to the invocation's `model` / `agent.model_hint` for the run. |
| Client (`boundless_*`) tools | Local WS session: enqueues `client_tool_call` and returns `{ action: "stop" }`, resuming on a new loop when WS `handleToolResult` re-wakes `handleThread`. Remote session: relays synchronously. | Resolves **inline** (local WS poll or cross-host relay via `parentThreadId`), appends `tool_result` to `frame.messages`, and calls `acknowledgeToolResultForCall` so `handleThread` never spawns a `MainAgentLoop` on the aux thread. |
| Mid-run `notify` steering | Handled by `ThreadExecutor` / `shouldYield` dispatch queue. | `registerRunningAuxLoop` marks the thread live in-process; `drainPendingNotifications` injects pending `notification` entries as `developer` messages before each frame build and before final completion. |
| Post-run hook | Triggers async `extractSummaryAndMemories`. | None (ephemeral invocation thread). |

---

## Context Assembly Pipeline

**Canonical specs:** `docs/design/specs/2026-05-22-volatile-context.md` (R-VC*) and `docs/design/specs/2026-06-29-unified-delegation.md` (R-UD4).
**Source:** `packages/agent/src/context-assembly.ts`, `packages/agent/src/stable-prefix/`, `packages/agent/src/progressive-fidelity/`.

### Purity and the Context Telescope

`assembleContext(params: ContextParams): ContextAssemblyResult` is synchronous and pure over `(DB, AssemblyContext)` ([invariant #24](../invariants.md#24-assembly-is-pure-over-db-assemblycontext)). Wall-clock time enters exclusively through `ContextParams.clock` (`AssemblyClock`: `realTimeClock()` or `frozenClock(ms)`), including Live State relative ages and the `formatInstant` year check. When `BoundAgentLoop` relays inference, it stamps the frame's `assemblyNowMs` onto `InferenceRequestPayload.nowMs` (reusing `cached.assemblyNowMs` on warm hits) so the remote consumer's `resolveSegments` produces identical bytes.

Within `systemPrompt`, the volatile stable subsection (`packages/agent/src/stable-prefix/compose.ts`, `composeStableVolatileSubsection`) enforces stricter purity by type: its `StableVolatileInputs` accept no clock, DB handle, or environment read. Working Knowledge `modified` attributes format `semantic_memory.modified_at` as literal `YYYY-MM-DD` strings, all lists sort bytewise (`compareBytewise`) rather than by ICU locale, and Discoverable Archive access timestamps (`last_accessed_at`, bumped via `dangerouslyExecuteRawWrite` in `bumpRenderedDetailEntries`) select Tier-3 entries without appearing in rendered text. Hourly `runStablePrefixDriftValidation` in `heartbeat-context.ts` compares `stableSubsectionHash` against `stablePrefixInputFingerprint` across consecutive cold turns to flag `compose` (renderer) or `collect` (input) leaks.

To support arbitrarily long threads without silent amnesia, the **Context Telescope** separates four concerns:

1. **Stored sources:** Immutable/LWW rows in `messages` (soft-deleted excluded) and offloaded tool outputs in `files` (`/home/user/.tool-results/<callId>.txt`). Assembly never mutates DB rows.
2. **Presented detail:** `systemPrompt` (provider `system` parameter) plus `messages` (containing zero `system`-role entries per [invariant #19](../invariants.md#19-the-system-role-is-forbidden-in-the-messages-table)).
3. **Lossy projections:** Stage 7 middle-tier action folds (`tool-cycle-fold.ts`), warm-path `tool_result` stubs (`warm-compaction.ts`), purge stubs, Stage 5b capability placeholders, and rolling `threads.summary`.
4. **Exact recovery:** Paged read-only SQL routes (`query` with `json_quote(substr(content, 1, 4000))`, JSON-decoded to preserve tabs/newlines inside TSV framing) embedded in every fold, stub, load-cap notice, and ancient marker — or `[Tool result unavailable: ...]` when an offloaded `files` row was deleted or never persisted.

### Cold Pipeline Stages

Cold assembly runs eight stages in fixed order:

1. **Stage 1 — `MESSAGE_RETRIEVAL`:** Loads live rows for `threadId` newest-first up to `historyLoadCap` (`MESSAGE_LOAD_HARD_CEILING = 100_000`), reverses to chronological order, and strips Yard client-dispatch bookkeeping rows (`yard-client-rows.ts`). Records `retrievalCapOmitted` when capped. Under `noHistory: true`, loads only rows created at or after `task.claimed_at`.
2. **Stage 1.5 — Retroactive truncation & offload resolution (`offload-recovery.ts`):** In memory only, replaces inline `tool_result`s exceeding `TOOL_RESULT_OFFLOAD_THRESHOLD` (50,000 chars) with a paged `messages` SQL route, and resolves `.tool-results` offload pointers against `files` — appending a hydration-independent `files` SQL query when live or replacing dead pointers with `[Tool result unavailable: ...]`.
3. **Stage 2 & 2.5 — `PURGE_SUBSTITUTION` & role projection (`purge-substitution/`):** Expands `role = "purge"` target IDs symmetrically across `tool_call`/`tool_result` pairs into a single `developer` summary stub, drops `purge` and forbidden `system` rows, and projects `alert` rows as `[system alert] ` `developer` messages.
4. **Stage 3 & 4 — `TOOL_PAIR_SANITIZATION` & `MESSAGE_QUEUEING` (`tool-pair-sanitize/`):** Hoists interleaved non-tool messages out from between `tool_call` and `tool_result` rows so pairs stay wire-adjacent, and synthesizes stub counterparts for orphaned calls or results. Stage 4 is an implicit telemetry marker covered by Stage 3 reordering.
5. **Stage 5 & 5b — `ANNOTATION` (`annotation/annotate.ts`) & `CONTENT_SUBSTITUTION` (`content-substitution/`):** Maps rows to `LLMMessage[]` with pre-counted `perMessageTokens` and WeakMap `source-locator.ts` row IDs, wrapping user messages in `<user-message>` envelopes and inserting up to `MODEL_SWITCH_CAP` (3) model-switch `developer` notices. When `targetCapabilities` is present, Stage 5b walks **newest-to-oldest** with one request-wide `InlineImageBudget`: `vision` backends hydrate `file_ref` images to base64 until per-image or aggregate byte caps are exhausted (older images degrade to `[Image: ...]`), non-vision backends replace all images with `[Image: ...]`, and `document` blocks always become `text_representation`.
6. **Stage 5.5 & 6 — `VOLATILE_ENRICHMENT` & `ASSEMBLY`:** Partitions context into `systemPrompt` and a single trailing `developer` tail message:

   ```text
   systemPrompt (provider `system` param — cached prefix):
     1. Static system parts: environment + concurrency + persona (or personaOverride)
        + main-agent display name (`cluster_config['agent_name']`)
        + `## Orientation` (MCP commands, host identity/capabilities) + live `## Database Schema`
     2. Skill bodies: task-referenced skill + thread `<pinned-skills>` (when !noHistory)
     3. R-VC25 stable volatile subsection (`StableSubsectionCache`):
        `<working-knowledge>` (pinned + capped summary bodies), `<discoverable-archive>`
        (detail titles in 3-tier compression + `<older-summaries>`), `<available_skills>`,
        `<stable-context>` (cluster logical models, roles, windows, capabilities)
     4. `frozenSessionPrompt` (client-declared `<git-context>` + `<context-files>`)
     5. Model-resolved `systemPromptSuffix`

   messages (zero `system`-role entries):
     [ ... Stage 5b history (or Stage 7 ANCIENT + MIDDLE + RECENT) ... ]
     [ developer: `<identity>`, `Current Model`, `<working-knowledge-updates>`,
       `<live-state>` (cross-thread digest, tasks, file edits, applied advisories, friction),
       R-VC27 turn-relevant memory titles (`selectRelevantMemory`, cap 15),
       `platformInstructions`, `systemPromptAddition` ]
   ```

7. **Stage 7 — `BUDGET_VALIDATION` & tiered history truncation (`progressive-fidelity/tier-allocation.ts`):** If non-history headroom falls below 2,000 tokens, volatile enrichment rebuilds with `budgetPressure: true`. Compares total tokens against `min(truncationTargetTokens, contextWindow - max(512, floor(contextWindow * 0.02)))`, where `truncationTargetTokens` starts at `contextWindow - maxOutputTokens` and is tightened per thread by dividing by the 10-turn actual/estimated token inflation EMA (`>= 1.0`, `inflation-ratio.ts`). When over target, detaches the trailing varying `developer` tail (re-appended afterward so it always survives) and splits history into **RECENT (~65%)** (backward-filled and anchored to the latest user message so inner-loop tool turns do not shift boundaries, clamped to `recentHardCeiling` with wire-legal opener backoff), **MIDDLE (~30%)** (deterministic `foldMessages` one-liners carrying `{m:<prefix>}` row locators, trimmed at `groupStart` boundaries, min 3 lines), and **ANCIENT (~5%)** (`developer` marker with dropped count/range, paged SQL routes, and `threads.summary` labeled by `describeSummaryState`). Every budget relaxation is recorded in `debug.reduction.exceptions`.
8. **Stage 8 — `METRIC_RECORDING`:** Post-call `BoundAgentLoop.recordTurn` and `afterRecord` persist `turns` and `turns.context_debug` (preferring `countTokensBounded` provider token counts before local calls when exposed by the driver).

### Rolling Summary Production and Coverage

Ancient-tier orientation reads `threads.summary`, maintained asynchronously by `extractSummaryAndMemories` (`packages/agent/src/summary-extraction.ts`) from `MainAgentLoop.afterRun()` and `runStartupSummaryRecovery` (`selectThreadsNeedingSummary` in `packages/cli/src/commands/start/inference.ts`):

- **Input-derived composite cursor:** Stores `SummaryCoverage` (`throughCreatedAt`, `throughId`, `status`, `failures`) in `threads.summary_coverage` and mirrors `throughCreatedAt` to `threads.summary_through`. Rows written while extraction inference is in flight sort after `(throughCreatedAt, throughId)` and are picked up on the next pass; concurrent completions never overwrite a newer cursor.
- **Throttle, caps, and seed facts:** Once a summary exists, extraction skips assistant/tool-only deltas until a new `user` or `developer` boundary arrives (or retries `status === "failed"` up to `MAX_SUMMARY_RETRIES = 3`). `formatDeltaMessages` keeps `user`/`assistant` text, compresses `tool_call`s to `[tool_call: <name>]`, truncates `tool_result`s to 200 chars, drops plumbing roles, and front-crops deltas at 15,000 chars (`max_tokens: 800`). One-time seed fact extraction (`max_tokens: 200`, up to 3 `default`-tier `semantic_memory` rows) runs only when `countLiveAssistantMessagesByThread > 0`.
- **Relay-backed execution and state labels:** `acquireSummaryBackendWithFallback` resolves cluster-wide and wraps remote targets in `createRelayBackend` (`relay-backend.ts`) so backendless hosts still summarize. `describeSummaryState` labels the ancient marker `absent`, `current`, `stale`, `partial`, or `failed` (`"current"` attests cursor position, not lossless retention).

### Warm State and Prompt Caching

In-process turn state (`CachedTurnState` in `InMemoryTurnStateStore`, constructed with `ttlMs = 55m` in `createAppContext()`) avoids full DB re-assembly on consecutive `MainAgentLoop` turns and keeps prefix bytes stable for upstream prompt caches (`cachePoint` / `cache_control`).

- **Warm eligibility (`MainAgentLoop.prepareFrame`):** Requires `!noHistory`, a stored `CachedTurnState`, and exact matches on `toolFingerprint` (canonicalized, bytewise-sorted SHA-256 over merged tools in `cached-turn-state.ts`), `agentName`, `frozenSessionPrompt`, `modelId`, and `vision`. Warm eligibility never consults `predictCacheState()` — noisy token-count heuristics would force false cold rebuilds, whereas the 55m store TTL handles idle eviction. (`predictCacheState()` is used only by `selectWarmPokeTargets` in `cache-warm-poke.ts`, which dispatches tool-less `WARM_POKE_MAX_OUTPUT_TOKENS = 16` notifications just before TTL expiry, bounded by per-backend `cache_warming.max_pokes` and skipped for sessionless `boundless` threads.)
- **Warm delta and in-place compaction (`warm-reduction.ts`, `warm-compaction.ts`):** Loads delta rows since `lastMessageCreatedAt`, runs `substituteWarmDelta` on the delta only (charging carried inline images against `InlineImageBudget`), and bails to cold if the delta contains a `purge` row (`"purge-message"`) or leaves an unclosed tool call (`"orphaned-tool-call"`). Appends a rolling cache marker and fresh varying tail; if total tokens exceed `truncationTargetTokens`, `compactStoredMessagesInPlace` compacts messages prior to `lastUserIdx` — first replacing non-offload `tool_result`s > 500 chars with idempotent 200-char preview + SQL recovery stubs, then stripping `thinking`/`redacted_thinking` blocks from older `tool_call`s, or bailing to cold (`"budget-exceeded"`). Both cold and warm turns emit a unified `ContextReductionReport` on `debug.reduction`.
- **Inner-loop refresh (`turn > 1`):** `refreshVolatileTailForNextTurn` replaces only the *last* `developer` message in `frame.messages` (leaving head ancient/middle/purge `developer` messages untouched) and updates section estimates via linear-time `fastApproxContentTokens` (4 chars/token fallback above 32 KB).
- **Cache marker placement (`cache-marker.ts`) and TTL:** Cold assembly places a `"fixed"` semantic-anchor marker (`coldPathPlaceCacheMarker`) immediately before the latest `user` message — or advances past `user_1` when only `developer` messages precede it so the AI SDK bridge does not drop a marker with zero preceding wire messages, and backs off before any user message that `appendDevToUser` will mutate with the trailing `developer` tail (`computeCacheMarkerIndex`). Inside multi-turn tool loops, `refreshInnerLoopRollingMarker` keeps a bounded trailing pair (the previous iteration's write position plus the new tip, evicting older rolling markers) so caches keyed on exact byte offset hit without relying on block lookback while never exceeding Anthropic/Bedrock's 4-breakpoint limit (`1 system + 1 fixed + 2 rolling`). `stripCacheMarkersIfUnsupported` removes `role: "cache"` when a target backend reports `prompt_caching: false`. Per [invariant #17](../invariants.md#17-shared-config-to-router-hand-off), relayed inference resolves `cache_ttl` (`"5m" | "1h"`) from the *executing* host's local backend config rather than trusting the requester's payload.

### Session-Frozen Prompt

Client sessions declare lifetime-frozen prompt bytes via `session:configure.frozenSessionPrompt` (for `boundless`, the `<git-context>` and `<context-files>` blocks captured at attach; see [Web and Discord — Session configure](web-and-discord.md#session-configure-and-capability-fallback)). `assembleContext` places `frozenSessionPrompt` inside `systemPrompt` after the R-VC25 stable volatile subsection and before `systemPromptSuffix` so those bytes ride the system cache breakpoint rather than the varying `developer` tail. `AuxAgentLoop` inherits its parent's `frozenSessionPrompt` verbatim; appearing, changing, or clearing the value invalidates warm state (`cachePathReason = "session-prompt-change"`).

---

## Tools, Backgrounding, and Orchestration

### Unified Tool Registry and Dispatch

`createToolRegistry` (`packages/cli/src/commands/start/agent-factory.ts`) merges every tool available to a loop into a single `Map<string, RegisteredTool>` keyed by tool name (first registration wins on collision). Every `RegisteredTool` carries a `kind` discriminant routed through one uniform `{ local | relay }` contract in `BoundAgentLoop.executeToolCall()`:

- **`"sandbox"`:** `bms_bash` — executes shell commands, MCP server subcommands, `workspool`, and `bms-mcp` inside the unkernel Linux guest (`DEFAULT_SANDBOX_EXEC_TIMEOUT_MS = 300_000`; exit `124` on timeout, `130` on external abort). Remote MCP proxy commands lift a `RelayToolCallRequest` out of `loopContextStorage` and enter `RELAY_WAIT`.
- **`"builtin"`:** VFS file and tree-sitter code-intelligence tools (`packages/agent/src/built-in-tools.ts`) plus the native agent tools registered in `createAgentTools()` (`packages/agent/src/tools/index.ts`), executing in-process against `ToolContext` (`db`, `siteId`, `eventBus`, `fs`, `modelRouter`, `mcpClients`, `backgroundTools`).
- **`"platform"`:** In-process MCP platform connector tools from `PlatformMcpRegistry` (`@bound/platforms`). Event-task threads receive full tools for their bound connector; all other threads receive read-only connector tools (`annotations.readOnlyHint === true`) plus the unified `connector` tool (`list | channels | attach | detach`). Calls targeting a connector running on another host proxy over `platform_request`.
- **`"client"`:** WebSocket client tools (`boundless_*`, `BoundClient`). `executeToolCall` returns a `ClientToolCallRequest`; if this host holds the WS `connectionId`, `MainAgentLoop` enqueues `client_tool_call` and stops to await the re-wake; otherwise `resolveClientSessionHost` (`delegation.ts`) locates the live remote session host (or headless `boundless --workspace` advertisement) and relays `client_tool` / `client_result` synchronously ([invariant #21](../invariants.md#21-client-tools-relay-to-the-session-host-affinity-is-an-optimization)).

### Tool Schemas

JSON Schema `ToolDefinition`s are generated directly from Zod v4 schemas via `defineToolSchema` / `zodToToolParams` (`packages/agent/src/tools/tool-schema.ts`). Consult the source files below for exact parameter fields and per-action `resolveAnnotations` (`idempotent`, `readOnly`) metadata:

| Tool(s) | Source File | Role & Actions |
|---|---|---|
| `bms_bash` | `packages/cli/src/commands/start/agent-factory.ts` | Unkernel guest shell (`command`, `timeout`, `cwd`, `background`); dispatches MCP subcommands, `workspool`, and `bms-mcp`. |
| `bms_read`, `bms_read_structure`, `bms_write`, `bms_edit`, `bms_search`, `bms_find_symbol`, `bms_ast_query`, `retrieve_task` | `packages/agent/src/built-in-tools.ts` | Sandbox VFS hashline file I/O, regex search, tree-sitter symbol/AST queries, and the no-op `retrieve_task` reflex absorber. |
| `memory` | `packages/agent/src/tools/memory.ts` | Cross-session knowledge graph (`store`, `forget`, `search`, `connect`, `disconnect`, `traverse`, `neighbors`; optional `agent_name`). |
| `skill` | `packages/agent/src/tools/skill.ts` | Skill catalog and per-thread pinning (`activate`, `list`, `read`, `deactivate`; supports `<server>/<name>` MCP skills). |
| `task`, `cancel`, `model_hint` | `packages/agent/src/tools/{task,cancel,model-hint}.ts` | `task` (`schedule`, `update`), `cancel` (`task_id`, `payload_match`, `background_id`), and running-task `model_hint` (`model`, `reset`). |
| `query` | `packages/agent/src/tools/query.ts` | Single-statement read-only SQL / inspection `PRAGMA` runner returning TSV (capped at 1,000 rows / 1 MB). |
| `advisory` | `packages/agent/src/tools/advisory.ts` | Operator advisories (`create`, `list`, `approve`, `apply`, `dismiss`, `defer`; `general` vs `friction`). |
| `notify` | `packages/agent/src/tools/notify.ts` | Cross-thread messaging: correlated request/response polling by default (`introspect` wakeup payload), fire-and-forget `proactive` enqueue with `background: true`. |
| `purge`, `archive` | `packages/agent/src/tools/{purge,archive}.ts` | Non-destructive context stubbing (`purge`) and soft-deletion of inactive/targeted threads (`archive`). |
| `clusterinfo`, `show` | `packages/agent/src/tools/{clusterinfo,show}.ts` | Cluster/sync/session topology readout (`clusterinfo`) and post-reply inline media staging (`show`). |
| `aux`, `yard` | `packages/agent/src/tools/{auxiliary,yard}.ts` | Persona-scoped auxiliary agents (`define`, `update`, `retire`, `list`, `invoke`) and QuickJS effect orchestration (`yard`). |

### Cross-Tool Constraints

- **Layered output caps, offload, and image `file_ref` persistence:** Domain caps run first inside tools (`bms_read` 2,000 lines / 50 KB; `query` 1,000 rows / 1 MB; `bms_search` and code-intel skip files > 2 MiB with an explicit `[skipped ...]` footer so skipped blobs are never misread as zero matches). At dispatch return, inline base64 image blocks are persisted to `files` and rewritten to `file_ref` (`persistImageBlocksAsFileRefs` in `tool-result-images.ts`), text results exceeding 50,000 chars (`TOOL_RESULT_OFFLOAD_THRESHOLD`) are written to `/home/user/.tool-results/<callId>.txt` and replaced with an offload pointer (`afterToolExecution`), and `capToolResultContent` enforces the universal 256 KiB ceiling across all tool kinds (including WS `handleToolResult`).
- **VFS host-path and read-only mount guards (`built-in-tools.ts`):** `bms_*` tools reject backslashes and Windows drive-letter paths before path resolution so host paths never silently create literal filenames in the VFS root. Write paths normalize `..` and enforce writable roots (`/home/user`, `/tmp`, plus non-`readOnly` mounts), rejecting `/mcp` up front.
- **Cross-tool routing suggestions (`tools/tool-suggestion.ts`):** When a tool call exits non-zero, `suggestCorrectTool` checks whether a rejected `action` value (`suggestToolForAction`) or the full input key set (`suggestToolByParams`) belongs to another tool in the registry and appends an immediate redirect hint on the first failure, arming the 3-turn `routing-error` breaker.
- **Read-only SQL and VDBE secret guard (`tools/query.ts`, R-CS4):** `query` opens a short-lived `SQLITE_OPEN_READONLY` connection (`PRAGMA query_only = ON; PRAGMA trusted_schema = OFF`), rejects multi-statement inputs and setter `PRAGMA`s (allowing only `PARENTHESIZED_INSPECTION_PRAGMAS` and bare `PRAGMA journal_mode`), blocks raw-page virtual tables (`sqlite_dbpage`, `dbstat`), and inspects `EXPLAIN` VDBE opcodes (`OpenRead`/`ReopenIdx` + `Column` mapped through `sqlite_schema` root pages) to forbid any read of `change_log` or `durable_work` and any column read of `credentials.{ciphertext,nonce}` or `webhooks.secret` — catching `SELECT *`, aliases, views, and CTEs alike.
- **Memory tiers, namespaces, and edge cascades (`tools/memory.ts`, `memory-curation.ts`):** `tier` (`pinned | summary | default | detail`) is the sole pinning mechanism (key names never auto-pin), enforced by `checkPinnedCaps` (`pinned_count_cap` default 10, `pinned_size_cap` default 2,000 chars). Edges require one of the 10 `CANONICAL_RELATIONS` ([invariant #12](../invariants.md#12-canonical-edge-relations)); connecting a `summarizes` edge demotes a `default` target to `detail`, while disconnecting the last `summarizes` edge or forgetting a `summary` promotes its `detail` children back to `default`. When `ctx.agentId` is non-null (`AuxAgentLoop`), memory operations are walled to that aux namespace (`deterministicUUID` seeded with `${key}\x00${agentId}`, `agent_name` ignored); the main agent (`ctx.agentId === null`) can target an active aux namespace via `agent_name`. FTS5 `search` auto-quotes punctuation-bearing tokens (`quoteFtsToken`) so colon/hyphen memory keys match as phrases rather than failing FTS5 column syntax.
- **Skill pinning vs operator deletion (`tools/skill.ts`, `tools/skill-utils.ts`):** `skill` (`activate | list | read | deactivate`) enforces SEP-2640 `SKILL_LIMITS` (512 files, 16 MiB total, no line cap) and supports source-qualified MCP skills (`<server>/<name>`, snapshotted under `/home/user/skills/.mcp/<server>/<name>`). `deactivate` writes no DB row — `observeThreadActivatedSkills` replays the thread's `skill` `tool_call` history on the next cold rebuild to populate `<pinned-skills>`. Deleting a skill (`deleteSkill`) is an operator-only action (`boundctl skill delete` / `DELETE /api/skills/:id`) that soft-deletes the row and files and raises advisories for active tasks referencing `"skill": "<name>"`; re-importing undeletes the deterministic-UUID tombstone.
- **Task, cancel, and archive referential guards (`tools/task.ts`, `tools/cancel.ts`, `tools/archive.ts`):** Synced tables carry no SQLite foreign keys ([invariant #20](../invariants.md#20-no-foreign-key-constraints-on-synced-tables)), so tools enforce bindings in application code: `cancel` refuses perpetual `heartbeat`/`consolidation` tasks and event tasks backing live `webhooks`, `checks`, or `connector_handles`; `archive` skips threads bound to live connectors, webhooks, RSS feeds, checks, or active tasks. `task` `schedule` folds `task_description` into `payload` when `payload` is blank, and `task` `update` refuses self-modification (`ctx.taskId === task_id`; running tasks use `model_hint` instead).
- **Cross-thread wakeup routing (`tools/notify.ts`, `wakeup-routing.ts`):** `notify` rejects self-calls and cross-user targets. To an aux thread it requires `isAuxLoopRunning(threadId)` on the current host so notifications cannot strand on a finished aux thread, and always delivers as `background` because aux loops never stamp correlated replies. Synchronous calls poll synced `messages` for the correlated reply until `timeout` (default 300000 ms) or a target turn with status `error`/`aborted`. For main threads, `routeNotificationWakeup` relays `notify_wakeup` to `resolveClientSessionHost` when a remote host holds the live WS session (preventing a second detached loop on the caller's host), and `clientSessionWakeupWarning` appends a non-fatal notice when waking a sessionless `boundless` thread. `runIntrospectResponseStamp` stamps `metadata.introspect_response_id` onto the target turn's final assistant message after its loop drains.
- **Post-reply media staging (`tools/show.ts`):** Copies VFS files into `files` (`shown-media/<id>/<name>`) or validates `http(s)` URLs (up to `MAX_INLINE_MEDIA_ITEMS`), staging them per thread. `BoundAgentLoop.handleFinalResponse` attaches staged items to `metadata.inline_media` on the assistant row (synthesizing a non-empty text marker if the reply had no text) and clears stray staged media on run start or refusal.

### Deferred Execution and Backgrounding

Tools that support non-blocking execution (`aux` `invoke`, `bms_bash`, `boundless_bash`) declare `background: boolean` in their own schema — the loop never injects or mutates `background` on tools that do not opt in. Returning `DeferredToolResult` (`{ deferred: true, description?, metadata? }`) causes `TOOL_PERSIST` to write an immediate placeholder `tool_result` (`exit_code = 0`, `metadata.background = true`, keeping tool pairs wire-legal for Stage 3) and continue the turn. When background work finishes, `resolveDeferredToolResult` (`@bound/core`) updates the newest matching `(thread_id, tool_name = callId)` row in place (preserving sibling metadata such as `aux_thread`, clearing `background`, and stamping `delivered` so duplicate wakeups cannot clobber a delivered result), then calls idempotent `enqueueToolResult` + `notify:enqueued`.

Two execution paths back deferred placeholders:

1. **In-process `BackgroundToolManager` (`packages/agent/src/background-tools.ts`):** Shared per daemon process for `bms_bash` (including MCP commands) and `client` tools. Assigns `bg-<uuid>`, polls up to `placeholderWaitMs` (120s) so fast jobs do not resolve before `TOOL_PERSIST` writes the placeholder row, runs offload/duration finalization + 256 KiB cap, and aborts on `cancel(background_id)`, `agent:cancel`, or daemon shutdown. Because child processes die on restart, `reapOrphans()` resolves leftover host-owned placeholders with an explicit restart error at boot.
2. **Dispatcher-owned background `aux` (`tools/auxiliary.ts`, `commands/start/server.ts`):** Durable across daemon restarts. `aux` `invoke` with `background: true` stamps `metadata.background_parent` (`{ thread_id, call_id, agent_name }`) onto the child thread's seed message and enqueues a `dispatch_message` row. In `server.ts`, `handleThread` checks `agent_id IS NOT NULL`: foreground aux threads (no `background_parent` seed) are skipped so their in-process nested loop retains ownership, whereas background-seeded threads run a capability-scoped `AuxAgentLoop` and resolve the parent placeholder on completion. Boot recovery resets interrupted `dispatch_message` rows to `pending`, re-driving the child from its durable seed.

### Auxiliary Agents and Yard Orchestration

- **Auxiliary agent identities (`tools/auxiliary.ts`, `commands/start/agent-factory.ts`):** `agents` rows store durable, persona-scoped identities (`define | update | retire | list | invoke`; `retire` sets `retired_at`, hiding the identity from `list`/`invoke` while keeping its memory namespace readable to the main agent). `createAuxLoopRunner` enforces a per-host `ConcurrentCap(20)`, strips `EXCLUDED_TOOLS` (`aux`, `task`, `cancel`, `notify`) before applying any per-agent `tools` allowlist, couples the parent's `abortSignal`, and refuses dispatch up front (`AUX_DISPATCH_REJECTED_KEY`) if the parent is bound to `client_sessions` and the aux needs client tools that no live local or remote session can serve.
- **Yard (`tools/yard.ts`, `yard/driver.ts`):** Executes a bounded generator `function* main(input)` inside a fresh bare QuickJS-WASM context per run (`@jitl/quickjs-singlefile-cjs-release-sync`; `eval`, `Function`, `Date`, and `Math.random` disabled; 128 MiB memory, 1 MiB stack, 2s per-entry CPU interrupt slice, 512 KiB source cap, 4 MiB JSON bridge cap; `normalizeYardInput` unwraps JSON-stringified object/array `input` params while leaving scalar strings intact).
  - *Branded effects:* Guest constructors (`tool`, `infer`, `aux`, `all`, `sequence`) stamp a closure-private `Symbol` so forged plain objects are rejected at `yield`; `background: true` is rejected across all effects inside Yard (`all()` provides concurrency).
  - *Tree-wide scope and nesting:* Root invocations establish an `AsyncLocalStorage` `YardRunScope` (`MAX_YARD_DEPTH = 4`, default `timeout_seconds = 300` firing a shared `AbortController` at the deadline, and leaf `Semaphore` default `concurrency = 4`). Nested `tool("yard", ...)` calls must omit `budget` and acquire no leaf permit so waiting parents cannot starve children.
  - *`infer()` and `aux()` semantics:* `dispatchInference` resolves models via `resolveModel` (local or `createRelayBackend` bounded by remaining root deadline), settles half-open route trials via `withRouteTrialSettlement`, and validates replies against optional JSON `schema` with bounded repair re-asks (`schema_retries` default 1, max 2). Inside an aux loop (`ctx.agentId` set), `aux()` throws at construction and dispatch. Unbindable-session rejections (`AUX_DISPATCH_REJECTED_KEY`) and parent-loop aborts (`AUX_LOOP_ABORTED_KEY`) throw `YardFatalDispatchError`, aborting the entire Yard tree rather than surfacing as catchable guest errors. The failure carries the abort's cause from the loop result's `abortReason` (e.g. `auxiliary agent loop was aborted: thread executor run deadline of …ms exceeded`), and a root-deadline expiry names its `timeout_seconds`. Root runs stream `yard:execution` lifecycle events (output previews only, never effect arguments) and attach metadata to their `tool_result` row (`withRootMetadata`) on both success and failure:
    - `yard_execution` (`YARD_EXECUTION_METADATA_KEY`, `@bound/shared/yard-execution-snapshot`): a bounded `YardExecutionSnapshot` of the runtime node tree — `version`, `trace_id`, `run_id`, optional `tool_call_id`, terminal `phase` (`completed` | `failed`), root `started_at` / `finished_at` / `summary`, and every node's lifecycle phase, sequence, and previews. Always present on root runs; nested runs return bare content and contribute their nodes through the shared scope.
    - `aux_threads`: every aux child thread the tree ran, when any; kept for clients that predate the snapshot.

    The LLM-visible content is unchanged: a completed root is `{ result, trace_id, usage }` JSON, and a failed root is `Error: …` text. Rows persisted before the snapshot existed carry only that content (and the row's `exit_code`), which is what clients fall back to.

---

## Scheduler

**Canonical specs:** `docs/design/specs/2026-04-04-heartbeat-task.md`, `docs/design/specs/2026-05-26-task-lifecycle-resilience.md`, and `docs/design/specs/2026-08-31-durable-work-consolidation.md`.
**Source:** `packages/agent/src/scheduler.ts`, `packages/agent/src/task-ownership.ts`, `packages/agent/src/task-resolution.ts`, `packages/cli/src/commands/start/scheduler.ts`.

### Tick Phases and the Task-Fire Spool

`Scheduler` drives five task types: `cron`, `deferred`, `event`, `heartbeat`, and `consolidation`. `start()` runs two unref'd timers: a self-rescheduling `tick()` timer (`30s` base in `initScheduler`, `5s` class default, scaled by `getEffectivePollInterval()`) and a `30s` `updateHeartbeats()` interval (complemented by progress-driven `onActivity` lease refreshes inside `runTask`). When `cluster_config['emergency_stop']` is live (`deleted = 0`), `tick()` returns immediately.

```text
tick()
  -> phase0Eviction()          expire stale claims, evict dead/orphaned running leases, healStuckTasks()
  -> phase1Schedule()          shouldDispatchHere() (canRunHere + HRW rendezvous) -> enqueue local `task_fire`
  -> phase3Run()               run `claimed` rows owned by this host (event tasks + recovered claims)
  -> processPendingTaskFire()  async durable-work consumer: staleness check -> pending->claimed CAS -> runTask()
```

- **Leaderless rendezvous (`task-resolution.ts`):** For scheduled firings (`next_run_at IS NOT NULL`), `shouldDispatchHere` filters live hosts (`FIRING_HOST_STALE_MS = 5m`, always including self) that satisfy `canRunHere` (`isDependencySatisfied` over `depends_on` / `require_success`, plus `requires.host` glob/list and `requires.site_id`), then scores `deterministicUUID(BOUND_NAMESPACE, "${firingKey}:${siteId}")` (`selectFiringHost`). Every converged peer picks the same winner without a network round-trip, and membership churn redistributes only the departed host's firings.
- **`task_fire` durable-work bridge:** `phase1Schedule` writes an identity-only `{ task_id, scheduled_at }` row (`idempotency_key = "task-fire:<id>:<scheduled_at>"`, 5m TTL) to `durable_work`. `processPendingTaskFire` claims the row, re-reads the live `tasks` row, and consumes stale firings (deleted, non-pending on another host, or `next_run_at` advanced) as no-ops — except in the self-owned crash window (`claimed`/`running` by this host), where it releases the claim attempt-neutrally until Phase 0 eviction resets the binding. Valid firings perform an outbox-routed `pending -> claimed` CAS, check the autonomous `daily_budget_usd` gate (releasing both claims attempt-neutrally if today's `turns` spend meets the cap), invoke `runTask`, and ack the `task_fire` row.

### Leases, Eviction, and Stuck-Row Recovery

- **Split-brain mitigation (`verifyLeaseStillHeld` and firing-key convergence):** `runTask` transitions `claimed -> running` with a fresh `leaseId`, waits `LEASE_VERIFY_SETTLE_MS` (250ms), and re-reads the row to bail if a peer's LWW write won a concurrent multi-master claim. Every scheduled firing also derives deterministic UUIDs from `firing:<taskId>:<next_run_at>` (`deriveFiringWakeupIds`, `deriveFiringArtifactId`): if any wakeup-triplet row already exists in `messages`, `releaseAlreadyDispatchedFiring` releases the claim cleanly (advancing cron/heartbeat, closing one-shot deferred, or re-pending event) instead of hitting a `UNIQUE` error, and racing peers LWW-collapse identical wakeup/quiescence/failalert rows on sync.
- **Phase 0 eviction (`EVICTION_SELECTOR_SQL`):** Resets `claimed` rows older than `LEASE_DURATION` (5m) to `pending`. Evicts `running` rows whose `heartbeat_at` is older than `EVICTION_TIMEOUT` (10m) when either (a) the lease-holder host is missing or stale past `HOST_OFFLINE_TIMEOUT` (`max(EVICTION_TIMEOUT, 2 * HOST_HEARTBEAT_INTERVAL)` = 10m) OR (b) `heartbeat_at` is older than `ORPHAN_HEARTBEAT_TIMEOUT` (`2 * EVICTION_TIMEOUT` = 20m, catching a host that restarted and kept heartbeating `hosts.modified_at` after abandoning its in-memory task). Eviction computes type-specific `next_run_at` and commits a single `updateRowIf` gated on `status = 'running'`.
- **Stuck-row healer (`healStuckTasks`):** Sweeps rows with `claimed_by IS NOT NULL` and `claimed_at < now - STUCK_THRESHOLD` (20m) stranded between a terminal status write and its reschedule write: `heartbeat`/`consolidation` in `failed | cancelled | completed`; `event` in `failed | completed` (recovering `resetEventTask` writes overwritten by a peer's stale LWW `completed` snapshot); `cron` in `failed`; and `deferred` in `failed` with `consecutive_failures < DEFERRED_MAX_RETRIES` (2).
- **Completion, retries, and poison-pill parking:** Completion and failure updates are CAS-gated on `lease_id` (including `rescheduleCronTask` so an evicted runner cannot resurrect a peer's state). Failed `deferred` tasks retry with linear backoff (`5s * consecutive_failures`, max 2 retries). Before constructing the loop, `validateTaskModelWithFallback` checks `model_hint` (walking `fallback_models` when `allow_fallback = 1` without rewriting the stored hint); a permanent `unknown-model` failure parks the task via `parkTask` (`status = 'failed'`, `next_run_at = null`, claims cleared) unless the task is `heartbeat`/`consolidation` or targets a cluster role/alias (`isRoleTargetedHint`). Tasks bound to soft-deleted threads park similarly before any intake is claimed. Connectivity-classified errors (`isConnectivityFailure`) skip `alert_threshold` failure advisories to avoid offline alert floods.
- **Task ownership provenance (`task-ownership.ts`, `tools/task.ts`, `rate-limit-park.ts`):** Producers stamp `tasks.owner_user_id` from trusted authority — `task` `schedule` (`resolveCallerOwner`) reads the live calling thread's `user_id` and requires any explicit `thread_id` (`origin_thread_id`) to be live and owned by that same user; `scheduleRateLimitResume` copies the parked thread's live `user_id`; and system producers (`seedHeartbeat`, `seedConsolidation`, plus webhook, check, RSS, and connector-handle bindings) stamp `SYSTEM_TASK_OWNER` (`"system"`). In `runTask`, `resolveTaskExecutionOwnership` validates provenance fail-closed before minting a thread or writing wakeup rows: user-owned tasks require a live `users` row and reject any bound `thread_id` owned by another user, minting execution threads (initial firings, `CRON_THREAD_ROTATION_THRESHOLD` rotations, and cross-host retries) with `threads.user_id = owner_user_id` so descendant tasks inherit the same user and same-user `notify` succeeds while cross-user guards stay enforced. `SYSTEM_TASK_OWNER` tasks mint execution threads under the executing host's `operatorUserId` (`default_web_user`). Legacy `owner_user_id IS NULL` rows backfill `SYSTEM_TASK_OWNER` only when `resolveLegacyOwner` verifies `heartbeat`/`consolidation` or a live `findSystemProducerBindingForTask` match whose delivery thread (when present) matches `task.thread_id` and is owned by `SYSTEM_TASK_OWNER`; `origin_thread_id` and legacy scheduler threads are never trusted, and unresolved rows park via `parkTask` (`TASK_OWNERSHIP_PARK_REASON = "task ownership unresolved"`).

### Wakeup Synthesis, Quiescence, and System Tasks

- **Synthetic wakeup triplet:** `runTask` delivers instructions as `developer` (`[Task wakeup] ...`) -> synthetic assistant `tool_call` (`retrieve_task({})`) -> `tool_result` prefixed with a `[System-injected on task wakeup ...]` banner instructing the model not to re-call `retrieve_task` (if it still does, the built-in `retrieve_task` stub returns a reminder without burning a loop error). Cron threads exceeding `CRON_THREAD_ROTATION_THRESHOLD` (200 messages) rotate to a fresh `thread_id`, and tasks configured with `workspace` bind each thread to `name` / `name@host` before dispatch.
- **Graduated quiescence:** User inactivity (`message:created` resets `lastUserInteractionAt` and `eventDepth`) stretches `getEffectivePollInterval()` and `heartbeat` boundaries by `×1` (0–30m), `×2` (30m–1h), `×3` (1–4h), `×5` (4–12h), and `×10` (12h+), injecting a `[System note: Quiescence is active ...]` `developer` row on `heartbeat`/`cron` runs after 30m idle.
- **Seeded perpetual system tasks (`task-resolution.ts`):** Both are seeded idempotently with deterministic UUIDs and `no_history = 1`, and are uncancellable by design:
  - **`heartbeat` (`DEFAULT_HEARTBEAT_INTERVAL_MS = 30m`, `heartbeat-context.ts`):** Prunes resolved advisories (7d applied / 1d dismissed) and stale `/tmp` + `.tool-results` files (>48h), runs daily R-VC9 memory validation and hourly outbox + stable-prefix drift audits (logging findings rather than writing to `semantic_memory`), and renders `_heartbeat_instructions` alongside advisory, anomaly-detector, task, and thread digests.
  - **`consolidation` (`DEFAULT_CONSOLIDATION_INTERVAL_MS = 4h`, `consolidation-context.ts`):** Runs at fixed `×1` cadence (unaffected by quiescence) over the main-agent memory namespace (`agent_id IS NULL`), clustering uncovered `default`-tier entries (`MIN_CLUSTER_SIZE = 3`), surfacing stale summaries whose children changed, and flagging `summary`-tier overflow past `WORKING_KNOWLEDGE_SUMMARY_CAP` under `_consolidation_instructions`.

### Event-Driven Tasks and Passive Intake

`PASSIVE_INTAKE_REGISTRY` (`packages/agent/src/intake-kind-registry.ts`) is the single registration point for scheduler-owned `durable_work` mailbox kinds (`webhook_intake`, `connector_intake`, `rss_intake`, `check_intake`, `advisory_event`, all keyed by `ref_id = thread_id` with 7-day TTL).

- **Wakeup claim -> persist -> ack (`event-payload.ts`):** `Scheduler.onEvent` (`MAX_EVENT_DEPTH = 5`, gated by local `modelValidator` so backendless hosts decline claims they cannot serve) transitions matching `pending` event tasks to `claimed`. In `runTask`, `buildEventWakeupContent` claims pending intake rows under fresh tokens, formats `<connector-events>` (inlining JSON webhook `body` strings, rendering `<advisory>` XML nodes, and extracting connector images into `file_ref` `ContentBlock`s), and returns the claims; `runTask` calls `acknowledgeDurableWork` *only after* the wakeup triplet commits, so a crash mid-write leaves intake recoverable on boot.
- **Re-arm discipline (`resetEventTask`):** Completed event tasks reset to `status = 'pending'` with `next_run_at = NULL` so `phase1Schedule` never phantom-fires them — unless `countPendingIntakeDurableWork(db, threadId) > 0` (events arrived mid-run, or a prior wakeup failed before ack), which re-arms immediately on completion or with a 60s backoff (up to `MAX_EVENT_TASK_FAILURE_BACKOFFS = 5`) on failure. If a peer claims a synced re-armed event task without holding the local intake rows (`run_count > 0` and zero local claims), `runTask` skips execution and resets to `pending` so the host holding the local rows drains them.
- **Advisory event delivery (`advisory-events.ts`):** Local mutations and remote `WsTransport` `onApplied` callbacks emit deduplicated `advisory:changed` events (detecting `applied -> proposed` friction recurrences via `isAdvisoryReopen` on `previousRowData` or `modified_at > proposed_at` with `resolution_note`). `registerAdvisoryEventDelivery` maps transitions to `advisory:created:<type>`, `advisory:<status>:<id>`, and `advisory:resolved:<id>` keys on each task's home host, writing `advisory_event` intake rows and emitting `connector:event`.

---

## MCP Bridge

**Canonical specs:** `docs/design/specs/2026-05-08-mcp-platform-connectors.md`, `docs/design/specs/2026-09-21-mcp-oauth.md`, and `docs/design/specs/2026-12-07-replicated-credential-store.md`.
**Source:** `packages/agent/src/mcp-client.ts`, `mcp-bridge.ts`, `mcp-resource-fs.ts`, `mcp-skills.ts`, `mcp-tasks.ts`, `mcp-elicitation.ts`, `bms-mcp-command.ts`, `mcp-auth/`.

### Transports and Client Capabilities

`MCPClient` (`packages/agent/src/mcp-client.ts`) wraps `@modelcontextprotocol/client` across three transports:

- **`stdio`:** Host subprocess with safe environment inheritance plus `env` overrides and optional `roots` (`file://` URIs with `roots/list_changed`).
- **`http`:** Streamable HTTP with either static `headers` or OAuth 2.1 + PKCE (`auth: { type: "oauth" }` wired to `McpOAuthProvider` and `ClusterAwareMcpTokenStore` in `mcp-auth/`). On a `401`/`403` without a valid grant, `McpOAuthProvider` records/refreshes an owner-guarded `mcp_auth_challenges` row and throws `AuthChallengeRaisedError` rather than opening a browser; `mcp-bridge.ts` settles the tool call as `exitCode: 0` with actionable login instructions and records `(challenge_id, thread_id)` via `upsertWaiter` so consent completion wakes the waiting thread.
- **`bms` (`mcp-bms-transport.ts`, `bms-mcp-command.ts`):** Stdio JSON-RPC over an unkernel guest subprocess (`BmsClientTransport`) whose files live in `/home/user/mcp-servers/<name>/` and whose registration replicates via `cluster_config['mcp.bms:<name>']` (`network` defaulting to `"deny"`). Agents manage these from `bms_bash` via `bms-mcp install | list | inspect | remove` without touching host config.

Connected clients also wire:
- **MCP Tasks (`mcp-tasks.ts`):** `McpTaskRunner` wraps task-capable tools (`execution.taskSupport` `"optional" | "required"`), persisting host-scoped references in `cluster_config` (`mcp.task:<siteId>:<server>:<taskId>`) so tasks survive disconnects/restarts (`detached` on close) and are controllable via `<server> --tasks | --task-resume <id> | --task-cancel <id>`.
- **Elicitation (`mcp-elicitation.ts`):** `McpElicitationBroker` serves `elicitation/create` (`form` and `url` modes, 10m timeout) when the calling thread has an active interactive web/WS subscriber, and immediately answers `{ action: "decline" }` on headless or background task threads so servers never hang.
- **Progress & cancellation:** Bridge calls forward `ctx.signal` (`notifications/cancelled`) and emit `mcp:progress` events for `notifications/progress` and task state updates.

### Subcommand Dispatch and Discovery

MCP commands (plus `workspool` and `bms-mcp`) are the sole commands registered in the `bms_bash` `CommandDefinition` dispatcher (see [Sandbox — Command Framework](sandbox.md#command-framework)).

- **One command per server:** `generateMCPCommands` builds a policy-filtered `buildMCPDispatchRegistry` (`allow_tools`, `confirm`) per local server, plus four global discovery commands (`prompts`, `prompt`, `resource-templates`, `complete`). `generateRemoteMCPProxyCommands` adds proxy commands for servers advertised in peer `hosts.mcp_tools` not present locally; invoking one routes a `tool_call` durable-work request (30s per-host timeout) and enters `RELAY_WAIT`.
- **Host-parity help, coercion, and gates:** `<server>` (no args), `<server> --help`, and `<server> <sub> --help` render identical output locally and over the relay via `formatMcpHelp`. Arguments parsed from bash flags are coerced against the tool's JSON Schema (`coerceArgsFromSchema` in `mcp-arg-coercion.ts`); failed calls append `formatToolParamHint`. Operator per-tool disables (`getMcpDisabledTools` in `cluster_config`) are checked live at dispatch, and `confirm`-gated subcommands fail with exit code `1` on autonomous task runs (`ctx.taskId` not prefixed `"interactive-"`). Mixed media results encode images inline, binary documents as `files`-backed `file_ref` blocks, and `resource_link`s as `/mcp/<server>/...` text pointers; tools advertising `_meta.ui.resourceUri` lift an `McpAppBinding` onto `tool_result` metadata via `loopContextStorage`.
- **Replicated inventory (`updateHostMCPInfo`):** Writes `hosts.mcp_servers` (all configured), `hosts.mcp_tools` (connected server names), `hosts.mcp_tool_annotations` (used by `shouldRetryRelayCall` to allow safe relay retries on `readOnlyHint` / `idempotentHint` tools), and bounded `hosts.mcp_capabilities` (`serverInfo`, tools, prompts, up to 10,000 resource URIs, resource templates, SEP-3415 `events`, and SEP-2640 `skills` consumed by `mcp-skills.ts`).

### Read-Only /mcp Resource Mount

`initSandbox` (`packages/cli/src/commands/start/sandbox.ts`) mounts `McpResourceFs` (`packages/agent/src/mcp-resource-fs.ts`) at `/mcp` after workspace hydration, exposing every cluster MCP resource as a POSIX file readable by `bms_read`, `bms_search`, and guest `cat`/`grep`/`find`:

- **Safe path bijection (`mcp-resource-paths.ts`):** Maps URIs to `/mcp/<server>/<scheme>/<authority-or-_>/<path...>`, percent-encoding unsafe characters, encoding queries/fragments before file extensions so `bms_read` recognizes media types, and resolving prefix/decode collisions deterministically with `~N` suffixes.
- **Cluster inventory and caching:** Lists local connected servers live (invalidated on reload, OAuth reconnect generation bump, or `notifications/resources/list_changed`, which also republishes `updateHostMCPInfo`) and remote servers from synced `hosts.mcp_capabilities.resources` (local shadows remote). Reads fetch locally or via `createRelayResourceReader` (`resource_read` relay with `server_name`) behind a 2s per-URI cache invalidated by `notifications/resources/updated`.
- **Read-only isolation:** `McpResourceFs.readOnly === true` throws `EROFS` on mutations, `bms_write`/`bms_edit` reject `/mcp`, the unkernel guest mounts `/mcp` as read-only 9p, and `ClusterFs` snapshots exclude `/mcp` so resource bytes never enter `files`.

---

## Model Resolution, Relay, and Delegation

**Canonical specs:** `docs/design/specs/2026-11-21-model-routing.md`, `docs/design/specs/2026-11-21-model-catalog.md`, `docs/design/specs/2026-06-29-unified-delegation.md`, `docs/design/specs/2026-08-31-durable-work-consolidation.md`, and [Durable work spool](durable-work-spool.md).

### Model Resolution

`resolveModel(modelId, modelRouter, db, localSiteId, requirements?, prefs?)` (`packages/agent/src/model-resolution.ts`) runs a synchronous `identify -> qualify -> dispatch` pipeline returning `{ kind: "local" }`, `{ kind: "remote" }`, or `{ kind: "error", reason?: "capability-mismatch" | "transient-unavailable" | "unknown-model", earliestRecovery? }`:

- **Candidate pooling and ranking:** Pools local routes (`ModelRouter`) and fresh remote advertisements (`findEligibleHostsByModel`, `isHostFresh` within 5m, excluding `route_drains`). Literal backend ID matches take precedence over normalized `logical_model` matches; `"default"` and `undefined` resolve through `cluster_config['routing.model_roles'].default` (falling back to local bootstrap default or `findAnyRemoteModel` on backendless hubs). Unpinned calls reuse the thread's last `ok` route while warm and eligible (`resolveStickyRoute`); otherwise candidates rank by `model_routing_rules.route_order`, local before remote (unless the local route is in cooldown/backoff), verified capabilities before unverified, and lexical `RouteId` (`${site}:${provider}:${backend}`). Heartbeat timestamps gate liveness only and never affect rank; model `tier` does not exist, and route outages never substitute another model. Every live resolution requires a known `max_context`.
- **Reconnect wait and half-open trials:** At turn start, `BoundAgentLoop.resolveModel()` waits up to `min(inference_timeout_ms, MAX_MODEL_RECONNECT_WAIT_MS)` on `transient-unavailable` so expiring backoffs and freed half-open trial slots recover inline; if the wait expires, interactive threads yield a deduplicated notice for `ThreadExecutor` redrive, scheduled tasks return a failed firing to `Scheduler`, and warm pokes exit quietly. Claimed half-open `trialClaimed` slots are settled by `recordRouteSuccess` / `recordRouteFailure` (or `withRouteTrialSettlement` / `wrapLocalBackendLazyTrialClaim` for Yard and summary streams) and released on abort or refusal so `trial_in_flight` never leaks.
- **Same-model route failover, auth refresh, and usage-limit parking:** `onRouteFailure` records the classified error on local `RouteHealth` — attempting one silent `backend.refreshAuth()` per backend per loop before backing off on `401`/`403`, and raising at most one `route_auth_expired` or `route_driver_bug` advisory per backend per loop — then re-resolves the *same* logical model onto the next ranked local or remote route, accumulating `routeFailureChain` for terminal diagnostics. When a single-route model hits a `rate_limit` with a provider-reported `resetsAt` within `RATE_LIMIT_PARK_MAX_MS` (6h, max `RATE_LIMIT_PARK_MAX_CHAIN = 3` chained parks in `rate-limit-park.ts`), `tryParkOnUsageLimit` schedules a one-shot deferred resume at `resetsAt + 2s` and returns `outcome: "parked"`; any newer run on the thread cancels pending park tasks (`supersedeRateLimitPark`).
- **Refusal fallback and per-attempt accounting (`refusal-fallback-accounting.ts`):** Only a model refusal (`LLMRefusalError` or `finishReason === "content-filter"` / `parsed.declined`) walks `model_routing_rules.fallback_policy` / `routing.default_fallback_models` (`selectRefusalSubstitute`, skipped when hard-pinned `logical_model@RouteId`, `substitutable === false`, or policy `"never"`). Refused partial text is never persisted as an assistant row, and refusals never touch `RouteHealth`. All refused attempts (including driver-level inline credit redemptions) fold into one `turns` row's `cost_breakdown` and stamp `turns.substituted_from`, keeping subsequent turns in the run sticky on the substitute.
- **Runtime effort (`effort-resolution.ts`):** Resolved on the *executing* host per inference under `explicit invocation (aux / Yard) > routing.model_efforts[logical] > routing.default_effort > static backend effort`, then clamped/suppressed by `ModelRouter.getEffort`. Remote requests omit `effort` unless explicitly set at invocation, and `createRelayStream$` gates `effort` per destination host (`payloadForHost`) right before serialization.

### Segmented Unified Delegation

Bound has **one delegation path** (`docs/design/specs/2026-06-29-unified-delegation.md`, [invariants #22–#23](../invariants.md#22-one-delegation-path--consumer-never-re-assembles)):

- **Loop runs locally:** Every loop executes on the host that received the trigger (or the host selected by `RelayProcessor.handleIntake` for inbound platform events). Whole-loop `process` delegation is gone; only **inference** and **tool calls** cross hosts, and affinity (platform connector host, WS session host) is a round-trip optimization.
- **Producer-assembled segments (`packages/agent/src/delegation-segments.ts`):** `InferenceRequestPayload` carries `segments: ContextSegment[]` (`{ kind: "range", thread_id, anchor_created_at, count }` | `{ kind: "inline", message }`) plus `nowMs`. `segmentAssembledMessages` compresses the longest leading prefix of `producerMessages` that matches `annotateMessages` over rows whose latest `change_log` HLC is `<= min(getConfirmedSyncWatermark(db, peer))` across *every* candidate target host into at most **one** kilobyte-sized `range` pointer, shipping newer or rewritten tail messages `inline` (cold start `HLC_ZERO` ships all inline). On the target host, `resolveSegments` rebuilds the exact `LLMMessage[]` from its confirmed replica using the producer's `nowMs` without importing `assembleContext` — making consumer re-assembly over unconverged replicas structurally unrepresentable. Relay payloads never offload messages to `files` (enforced by `scripts/validate-no-files-relay-offload.ts`).

### Durable-Work Relay Streams and Execution

All cross-host requests and responses travel over the local-only `durable_work` spool via `routeRelayRequest` and `routeRelayResponse` (`packages/agent/src/relay-router.ts`, transferred by `@bound/sync` `SPOOL_TRANSFER` / `SPOOL_TRANSFER_ACK`; see [Durable work spool](durable-work-spool.md)):

- **Capability gate, loopback, and TTL floor:** Every peer hop (including the hub hop on spoke-to-spoke traffic) must advertise `hosts.work_spool_capable` or routing returns `path: "error"`. Self-targeted requests and responses use `LOCAL_WORK_TARGET` (`"local"`) for in-process loopback. `durableExpiresAt` clamps caller `timeoutMs` up to each kind's declared TTL floor in `DURABLE_WORK_REGISTRY` (300s for RPC kinds) so short caller timeouts cannot expire rows before 30s transfer reclaim runs.
- **Claim -> deliver -> ack response consumption (`relay-stream$.ts`, `relay-wait$.ts`, `relay-await-helpers.ts`):** `RelayProcessor` never claims response kinds ([invariant #14](../invariants.md#14-hub-response-kind-routing)); requester awaiters are their sole consumers. Every awaiter claims a response row under a fresh token, delivers chunks or scalar results downstream first, and runs token-fenced `acknowledgeDurableWork` only post-emission (replays after a crash are absorbed by `seq < nextExpectedSeq` dedup on streams or TTL expiry on completed `take(1)` scalars; unparseable `client_result` poison rows settle immediately as errors).
- **Streaming inference (`createRelayStream$`):** Splits serialized requests exceeding `max_payload_bytes` (2 MiB) into part-keyed `inference_part` envelopes sharing one `expires_at` (`inference-request-parts.ts`). Separates `first_token_timeout_ms` (default 60s; executor heartbeats reset per-chunk `inference_timeout_ms` default 300s during long thinking, but only a real model chunk clears the first-token deadline), reorders `stream_chunk`/`stream_end` by `seq` (skipping missing gaps after `MAX_GAP_CYCLES = 6`), fails over lazily across `eligibleHosts` on timeouts or pre-delivery host-scoped errors (`executor shutting down`, `Model not available on this host`), sends `cancel` rows on abort/failover, and runs a detached 60s `startLateTraceDrain` for post-`finally` `trace_data` spans.
- **Two-lane `RelayProcessor` (`packages/agent/src/relay-processor.ts`):** Runs two independent serial `exhaustMap` lanes woken by `relay:inbox` and 500ms polls:
  - *`control` lane:* `cancel` (aborts `activeInferenceStreams`), `route_health`, `oauth_callback_listen`, `oauth_provider_request`, `credential_refresh`, and `credential_mutate` — keeping health probes, stream cancels, and credential operations unblocked by slow tool calls.
  - *`main` lane:* `inference` / `inference_part` (flushes `stream_chunk` at 200ms or 4 KB, stamps hub authoritative `cost_usd`/`cost_breakdown` on `done`, and reads local `cache_ttl` and runtime `effort`), `tool_call`, `resource_read`, `prompt_invoke`, `cache_warm`, `platform_request`, `client_tool` (enqueues into local WS dispatch with per-session admission awareness and relays `client_result`), `intake` (selects platform/thread/model/tool-affine host to run the loop locally), `notify_wakeup`, `mcp_auth_handoff`, and `mcp_app_proxy`.
  - *60s reconciler sweep:* After a 20m startup grace window, reconciles stale local passive intake (`reconcileStaleWebhookIntake`), raises advisories for live `connector_handles` whose backing event task went dark (`reconcileDarkConnectorHandles`), and raises/auto-resolves advisories for cluster roles or aux agents referencing decommissioned models (`reconcileModelReferenceAdvisories`).

---

## Supporting Subsystems

### Advisories

`packages/agent/src/advisories.ts` and `packages/agent/src/friction.ts` manage operator-reviewed recommendations in the synced `advisories` table:

- **Lifecycle and provenance:** `proposed -> (approved | dismissed | deferred) -> applied`. `approveAdvisory`, `dismissAdvisory`, `deferAdvisory`, and `applyAdvisory` all require `AdvisoryResolution` (`{ by, note }`) and enforce allowed source-status transitions (`ALLOWED_FROM` in `tools/advisory.ts`). `getPendingAdvisories` returns `proposed` rows plus `deferred` rows past `defer_until`; `pruneResolvedAdvisories` soft-deletes `applied` rows after 7 days and `dismissed` rows after 1 day without emitting `advisory:changed`. `hasAdvisoryWithTitle` deduplicates infrastructure reconcilers across all non-deleted statuses so applying an advisory does not re-raise it on the next sweep.
- **Friction aggregation (`reportFriction`):** Alerts and opted-in loop/scheduler warnings normalize dynamic spans (quoted strings, UUIDs, 8+ char hex IDs, numbers) via `normalizeFrictionSignature` into a deterministic `friction: <signature>` title. New signatures create an untriaged (`action: ""`) `type = "friction"` advisory (waking `advisory:created:friction` listeners); repeats on open or `dismissed` rows write nothing to avoid changelog churn; repeats on `applied` rows reopen the advisory to `proposed` with the current build version/commit in `resolution_note` and emit `emitAdvisoryReopened`. Agent-authored friction via the `advisory` tool requires `detail`, `recommended_action`, and `impact` up front, landing pre-triaged.

### Message Redaction, Titles, and File-Thread Tracking

- **Message redaction (`packages/agent/src/redaction.ts`):** `redactMessage` overwrites `messages.content` with `"[redacted]"` via `updateRow` (replicated by the append-only reducer's `modified_at` redaction branch; see [Sync Protocol — Reducers](sync-protocol.md#reducers)). `redactThread` redacts every message in the thread and soft-deletes `semantic_memory` rows with `source = threadId` plus their `memory_edges` (callers needing all-or-nothing semantics wrap in `withTx`).
- **Thread title generation (`packages/agent/src/title-generation.ts`):** `generateThreadTitle` is at-most-once (no-ops if `threads.title` is non-null), prompting with the first user and optional first assistant message (`max_tokens: 100`), stripping markdown/quotes, capping at 80 chars, and falling back on empty/error responses to `fallbackTitleFromContent` (extracting `topic`/`instructions`/`prompt`/`task` from JSON task payloads or word-boundary truncating at 50 chars).
- **File-thread tracking (`packages/agent/src/file-thread-tracker.ts`):** `BoundAgentLoop.afterRun()` calls `trackFilePath` for each path mutated during `FS_PERSIST`, upserting `_internal.file_thread.<normalizedPath> -> threadId` in `semantic_memory` (undeleting tombstones to avoid key collisions, stripping spurious leading `/` on Windows drive paths via `normalizeFilePathForKey`, and skipping ephemeral `/tmp/`, `/private/tmp/`, `/dev/`, `.tool-results/`, and `.cache/` writes) so Live State surfaces cross-thread file edits.
