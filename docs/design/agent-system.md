# Agent System

This document describes the `@bound/agent` package — the runtime core of Bound. It covers the agent loop state machine, context assembly pipeline, built-in commands, scheduler, MCP bridge, and the supporting subsystems that round out the package.

---

## Table of Contents

1. [Agent Loop State Machine](#agent-loop-state-machine)
2. [Context Assembly Pipeline](#context-assembly-pipeline)
3. [In-Process Turn State and Provider Prompt Caching (warm / cold)](#in-process-turn-state-and-provider-prompt-caching-warm--cold)
4. [Built-in Commands](#built-in-commands)
5. [Scheduler](#scheduler)
6. [MCP Bridge](#mcp-bridge)
7. [Advanced Features](#advanced-features)
   - [Advisories](#advisories)
   - [Message Redaction](#message-redaction)
   - [Thread Title Generation](#thread-title-generation)
   - [Summary Extraction](#summary-extraction)
   - [File-Thread Tracking](#file-thread-tracking)

---

## Agent Loop State Machine

### States

The `AgentLoopState` union enumerates every phase the loop can occupy:

```typescript
type AgentLoopState =
  | "IDLE"
  | "HYDRATE_FS"
  | "ASSEMBLE_CONTEXT"
  | "LLM_CALL"
  | "PARSE_RESPONSE"
  | "TOOL_EXECUTE"
  | "RELAY_WAIT"
  | "RELAY_STREAM"
  | "TOOL_PERSIST"
  | "RESPONSE_PERSIST"
  | "FS_PERSIST"
  | "QUEUE_CHECK"
  | "ERROR_PERSIST"
  | "AWAIT_POLL";
```

| State | Description |
|---|---|
| `IDLE` | Initial state before run begins; also the terminal state after a successful run. |
| `HYDRATE_FS` | Loads workspace files into the sandbox before the LLM call. |
| `ASSEMBLE_CONTEXT` | Runs the 8-stage context assembly pipeline (see below). Model resolution also happens here. |
| `LLM_CALL` | Streams tokens from the LLM backend (local) or enters `RELAY_STREAM` (remote). |
| `PARSE_RESPONSE` | Iterates accumulated chunks to extract text content and detect tool-use starts. |
| `TOOL_EXECUTE` | Dispatches tool calls via the sandbox. Remote MCP tools enter `RELAY_WAIT`. A tool returning a `DeferredToolResult` gets a placeholder `tool_result` and the loop continues without blocking (see Deferred Tool Results below). |
| `RELAY_WAIT` | Polls `relay_inbox` for a tool result from a remote host (event-driven with 500ms fallback polls, 30s timeout per host, automatic failover). |
| `RELAY_STREAM` | Polls `relay_inbox` for streaming inference chunks from a remote host. Reorders by `seq`, handles gaps, fails over after `inference_timeout_ms` (default 300s) per host. |
| `TOOL_PERSIST` | Writes tool call and tool result messages to the database. |
| `RESPONSE_PERSIST` | Persists the assembled assistant message to `messages`. |
| `FS_PERSIST` | Flushes workspace file mutations back to the database. |
| `QUEUE_CHECK` | Checks for newly queued messages before returning. |
| `ERROR_PERSIST` | Persists an `alert` role message when an unrecoverable error occurs mid-run. |
| `AWAIT_POLL` | Used in polling contexts while waiting for an external condition. |

### Configuration and Result Types

```typescript
interface AgentLoopConfig {
  threadId: string;
  taskId?: string;   // task IDs not prefixed "interactive-" block confirmed MCP tools (autonomous mode)
  userId: string;
  modelId?: string;  // resolved cluster-wide via resolveModel(); routes to RELAY_STREAM if remote
  modelTier?: number;
  abortSignal?: AbortSignal;
  // ... additional optional fields: onActivity, tools, platform, platformTools, shouldYield
}

interface AgentLoopResult {
  messagesCreated: number;
  toolCallsMade: number;
  filesChanged: number;
  error?: string;
}
```

### `run()` Lifecycle

`AgentLoop.run()` is the single entry point. It sequences through states in order and returns an `AgentLoopResult`. The internal counters `messagesCreated`, `toolCallsMade`, and `filesChanged` accumulate across the run and are always included in the return value, even on error.

```
IDLE
  -> HYDRATE_FS       (workspace hydration)
  -> ASSEMBLE_CONTEXT (8-stage pipeline + model resolution)
  -> LLM_CALL         (local: streams from LLMBackend)
     |                (remote: enters RELAY_STREAM, polls relay_inbox for chunks)
     [on error] -> ERROR_PERSIST -> FS_PERSIST -> return with error field
  -> PARSE_RESPONSE
  -> TOOL_EXECUTE     (local tools: sandbox dispatch)
     |                (remote MCP tools: enters RELAY_WAIT, polls relay_inbox for result)
  -> RESPONSE_PERSIST (writes assistant message row)
  -> FS_PERSIST       (workspace flush)
  -> QUEUE_CHECK
  -> IDLE             (return result)
```

During `LLM_CALL`, model resolution determines the execution path:
- **Local model** — `StreamChunk`s collected directly from the local `LLMBackend.chat()` call.
- **Remote model** — loop enters `RELAY_STREAM`: writes an `inference` outbox entry with a UUID `stream_id`, then waits for `relay:inbox` events (with 500ms fallback polling) for `stream_chunk` and `stream_end` inbox entries. Chunks are reordered by `seq`. Gaps are skipped after 6 polling cycles (~3s) with a warning. Per-host timeout is `inference_timeout_ms` (default 300s); the loop fails over to the next eligible host on timeout.

If `this.aborted` is set during streaming, `RELAY_STREAM` writes a `cancel` outbox entry (with `ref_id` pointing to the original `inference` entry) and exits cleanly.

If the LLM backend throws, the loop transitions to `ERROR_PERSIST`, writes an `alert`-role message to `messages` with the error text, runs the `FS_PERSIST` workspace flush (`ERROR_PERSIST → FS_PERSIST` is a modeled transition), and returns with the error populated in the result.

Any other unhandled error caught by the outer `try/catch` also transitions to `ERROR_PERSIST` and returns with the error field set.

### Cancel Support

```typescript
const ac = new AbortController();
const loop = new AgentLoop(ctx, sandbox, modelRouter, {
  threadId: "t-123",
  userId:   "u-456",
  abortSignal: ac.signal,
});

// Cancel from outside — safe to call at any time
ac.abort();

// Alternatively, call directly on the instance
loop.cancel();
```

`cancel()` sets the internal `aborted` flag. The streaming loop checks this flag on every chunk. The `AbortSignal` listener wires `abort` events to the same flag, so either approach has the same effect. Cancellation is cooperative — the loop finishes its current in-progress step before stopping.

### Error Handling

| Error source | Transition | Outcome |
|---|---|---|
| LLM backend throws | `ERROR_PERSIST` | `alert` message row inserted; result returned with `error` field |
| Any other unhandled throw | `ERROR_PERSIST` | No alert row; result returned with `error` field |

The `alert` role is a reserved message role visible in the thread but excluded from LLM context during subsequent calls.

A tool call whose arguments fail `JSON.parse` never executes. `parseResponseChunks` attaches a content-free `argsError` (`kind`, `finishReason`, `argsLength`, bounded `parseError`) and sets `truncated` only when the response ended with `finishReason === "length"`. The model receives a max_tokens diagnosis for a length stop and an invalid-JSON error for every other finish. Both kinds feed the consecutive-unparseable-call guard (`MAX_CONSECUTIVE_TRUNCATED_TURNS`).

### Deferred Tool Results — Backgrounding (#76)

**Source:** `packages/loop/src/types.ts` (`DeferredToolResult` / `isDeferredToolResult`), `packages/agent/src/bound-agent-loop.ts` (`executeToolCall`, `executeToolRoundTrip`), `packages/core/src/dispatch.ts` (`resolveDeferredToolResult`)

A tool's `execute` may return `{ deferred: true, description? }` instead of a result. The loop then writes a **placeholder** `tool_result` (content = `description`, `exit_code = 0`) and **continues** — no block, no `RELAY_WAIT`. The tool owns its background work; when that work lands it calls `resolveDeferredToolResult(db, threadId, callId, content, isError, siteId)`, which overwrites the placeholder's content in place (via `updateRow`, so the edit syncs) and re-wakes the loop through `enqueueToolResult`.

This is distinct from `ClientToolCallRequest`, which also defers but *stops* the turn to wait for a WS round-trip. A `DeferredToolResult` defers **and continues**: the model sees the placeholder on the next LLM call and can keep working while the tool runs.

| Concern | Resolution |
|---|---|
| Wire legality | The placeholder pairs the `tool_call` immediately, so Stage 3 (`TOOL_PAIR_SANITIZATION`) never sees an orphan and never drops the call. |
| Parallelism | N deferrals in one turn each get their own placeholder; all N run concurrently and resolve independently. |
| `call_id` reuse | Resolution targets the newest live `tool_result` for `(thread_id, tool_name = callId)`, since boundless reuses `call_1`, `call_2`, … every turn. |
| Result arrives before the placeholder | `resolveDeferredToolResult` still enqueues the re-wake, so the loop never stalls waiting on a row it already passed. |
| Repeat resolution | `enqueueToolResult` is idempotent on `(thread_id, call_id)` while a re-drive is in flight (R-UD9). |
| Failure | A rejected background promise resolves the placeholder with `exit_code = 1`, so the model reads the error rather than a permanent "still running". |
| Restart | Durable for dispatcher-owned work (background aux): the seed rides the local dispatch spool (`durable_work` kind `dispatch_message`), bootstrap resets interrupted entries to pending, and recovery re-dispatches the thread — the errand re-runs from its durable seed. A tool that instead fires a bare in-process promise remains non-durable by construction. |

**Which tools can defer is the tool's call, not the loop's.** The loop never injects, merges, or strips a `background` parameter — a tool that supports deferral declares the parameter in **its own** schema, so an MCP Task tool arriving with its own `background` field keeps it unmolested, and a tool like `write` (where fire-and-forget would race the model's next read) simply never offers the option. The per-call decision is then the model's: the same tool can be deferred on one call and awaited on the next.

First consumer: the `aux` tool's `invoke` action (`packages/agent/src/tools/auxiliary.ts`). With `background: true` and a `callId` in hand it seeds the child thread — stamping `metadata.background_parent` (parent thread id + placeholder call_id + agent name) on the seed message — enqueues that seed through the dispatch spool (`enqueueMessage` + `notify:enqueued`), and returns a `DeferredToolResult`. The server dispatcher (`handleThread` in `packages/cli/src/commands/start/server.ts`) recognizes the correlation via `findBackgroundAuxSeed`: an aux thread WITH a correlated seed is dispatcher-owned — it runs a capability-scoped `AuxAgentLoop` built by `agentLoopFactory.createAuxLoopRunner()` (client tools resolved through the parent thread's live session) and resolves the parent's placeholder via `resolveDeferredToolResult`, guarded by `findBackgroundPlaceholderDeliveryState` — resolution stamps `background_delivered` on the row, so the guard keys on proof-of-delivery rather than on the in-flight `background` marker (which has been observed missing, #220) and a spurious re-wake can't clobber a delivered result while a stamp-less placeholder still receives its only delivery. An aux thread WITHOUT the correlation belongs to a foreground nested loop and is never claimed. Restart durability is the ordinary dispatch machinery — no bespoke journal, no scheduler task. Without a `callId` the invoke falls back to the blocking path.


---

## Context Assembly Pipeline

`assembleContext(params: ContextParams): ContextAssemblyResult` is a synchronous, pure function of `(DB, AssemblyContext)` (invariant #24) that builds the cold-path payload sent to the LLM, returning `{ messages, systemPrompt, debug, volatileTokenEstimate? }`.

### The Context Telescope Model

Bound separates four distinct concepts that a long conversation cannot safely conflate:

1. **Stored sources** — persisted rows in `messages` (soft-deleted rows excluded) and offloaded tool payloads in `files` (`/home/user/.tool-results/...`). Context assembly never mutates persisted rows.
2. **Currently presented detail** — the assembled `systemPrompt` and `messages` actually sent to the model on this turn.
3. **Lossy representations** — mechanical middle-tier action folds (`tool-cycle-fold.ts`), warm-path in-place tool-result stubs (`warm-compaction.ts`), purge stubs, capability substitutions (`[Image: ...]`), and the asynchronously generated rolling thread summary (`threads.summary`).
4. **Supported recovery** — explicit, bounded, read-only SQL routes (`query` with `json_quote(substr(content, 1, 4000))`) embedded in markers, digest headers, and warm stubs so the agent can recover exact retained bytes page by page — or receive an explicit unavailable notice when an offloaded file was deleted or never persisted.

```typescript
interface ContextParams {
  db:                         Database;
  threadId:                   string;
  taskId?:                    string;
  taskType?:                  string;
  userId:                     string;
  currentModel?:              string;
  contextWindow?:             number;                // default: 8000 (loop overrides from backend max_context)
  noHistory?:                 boolean;               // skip full history load (default: false)
  hostName?:                  string;
  siteId?:                    string;
  topologyRole?:              "hub" | "spoke";
  relayInfo?: {
    remoteHost: string;
    localHost:  string;
    model:      string;
    provider:   string;
  };
  targetCapabilities?:        BackendCapabilities;   // enables Stage 5b content substitution
  toolTokenEstimate?:         number;
  systemPromptSuffix?:        string;
  systemPromptAddition?:      string;
  frozenSessionPrompt?:       string;                // client-declared frozen blocks (<git-context>, <context-files>)
  personaOverride?:           string;                // aux loop replaces main persona slot
  platformInstructions?:      string;
  commandRegistry?:           readonly CommandRegistryEntry[];
  truncationTargetTokens?:    number;                // per-thread adaptive soft target
  maxOutputTokens?:           number;                // used to derive default base target when truncationTargetTokens omitted
  recentHardCeilingDeflator?: number;                // min(1, 1 / inflationEMA) scaling for physical recent ceiling
  historyLoadCap?:            number;                // Stage 1 ceiling (default: MESSAGE_LOAD_HARD_CEILING = 100_000)
  stableSubsectionCache?:     StableSubsectionCache;
  clock?:                     AssemblyClock;         // sole "now" source (realTimeClock() or frozenClock(ms))
}
```

### Pipeline Stages

Cold assembly executes these stages in fixed order:

#### Stage 1 — MESSAGE_RETRIEVAL

Loads the newest live (`deleted = 0`) rows for `threadId` up to `historyLoadCap` (default `MESSAGE_LOAD_HARD_CEILING = 100_000`) via `listLiveMessageProjectionByThreadNewestFirst`, reverses them into chronological order, and filters out Yard client-dispatch bookkeeping rows (`isYardClientBookkeepingRow`).

- **Load-cap omission accounting:** If the query hits `historyLoadCap`, `retrievalCapOmitted = max(0, countLiveMessagesByThread - rows.length)` is recorded in `debug.reduction.retrievalCapOmitted`. When `retrievalCapOmitted > 0`, a prompt-visible omission note with a paged `query` route is emitted even if Stage 7 does not tier history (and is folded into the ancient marker when Stage 7 does tier).
- **`noHistory` mode:** Skips full history retrieval. When `taskId` is present, loads only live rows created at or after `task.claimed_at` (the current run's wakeup and synthetic tool pairs). `debug.reduction.reason` is `"no-history"`.

#### Stage 1.5 — RETROACTIVE_RESULT_TRUNCATION and OFFLOAD_POINTER_RESOLUTION

Scans loaded `tool_result` rows in memory (never modifying the DB):

- Any `tool_result` exceeding `TOOL_RESULT_OFFLOAD_THRESHOLD` (50,000 chars) is replaced with a truncation notice carrying a paged exact-body SQL query (`SELECT json_quote(substr(content, 1, 4000)) AS body_json FROM messages WHERE id = '<id>'`).
- Any `tool_result` containing an offload pointer (`buildOffloadMessage`) is resolved against the synced `files` table via `resolveOffloadPointer(db, content)` (`packages/agent/src/offload-recovery.ts`):
  - **Live `files` row (`deleted = 0`):** Keeps the pointer and appends a paged SQL recovery route over `files.content` (`SELECT length(content) AS chars, json_quote(substr(content, 1, 4000)) AS body_json FROM files WHERE path = '...' AND deleted = 0`) that works without sandbox hydration (e.g. after a restart).
  - **Soft-deleted or missing `files` row:** Replaces the pointer with an explicit `[Tool result unavailable: ...]` notice stating whether the file was deleted or never persisted, so the model does not chase a dead sandbox path.

*(Cold assembly performs no in-place Stage 1.7 tool-result stubbing; all cold history compression is owned by the Stage 7 telescope.)*

#### Stage 2 — PURGE_SUBSTITUTION

`substitutePurgedMessages` (`packages/agent/src/purge-substitution/`) scans for `role = "purge"` rows, expands targeted IDs symmetrically across tool-call/tool-result pairs so no orphan wire pairs are created, and replaces each purged group with a single provenance-prefixed `developer` summary stub. Malformed purge payloads are skipped gracefully.

#### Stage 2.5 — NON-LLM ROLE HANDLING

- Drops `purge` rows (already consumed by Stage 2) and any legacy/corrupt `system` rows (forbidden in `messages` per invariant #19).
- Projects `alert` rows in place as `developer`-role messages prefixed with `[system alert] ` so errors rendered to humans are equally visible to the agent on the next turn.

#### Stage 3 — TOOL_PAIR_SANITIZATION

`sanitizeToolPairs` (`packages/agent/src/tool-pair-sanitize/`) runs two passes:

1. **Reorder:** Hoists non-tool messages out from between a `tool_call` and its `tool_result`s so every tool pair is wire-adjacent.
2. **Structural repair:** Synthesizes stub `tool_call`s for orphaned `tool_result`s and stub `tool_result`s for unclosed `tool_call`s.

#### Stage 4 — MESSAGE_QUEUEING

An implicit no-op telemetry marker (`stage.implicit: true`); messages persisted during an active tool-use window are handled by Stage 3 Pass 1 reordering.

#### Stage 5 — ANNOTATION

`annotateMessagesWithTokens` (`packages/agent/src/annotation/annotate.ts`) maps each sanitized row to an `LLMMessage` and returns aligned per-message token counts (`perMessageTokens`, avoiding redundant full-history re-tokenization) and `sourceIds`:

- Wraps user messages in an immutable `<user-message [from="..."] [role="..."] [sent="..."]>` envelope derived solely from once-written row columns (`created_at`, `metadata.tz_offset`, `metadata.user_name`, `metadata.sender_role`) and `AssemblyClock`.
- Injects up to `MODEL_SWITCH_CAP` (3) `developer` markers when `model_id` changes across turns.
- Propagates `tool_use_id` from `tool_name` and parses JSON `ContentBlock[]` payloads.
- Records each projected `LLMMessage` → `messages.id` mapping in the identity-keyed WeakMap registry (`packages/agent/src/source-locator.ts`) so downstream reducers (Stage 7 middle/ancient locators and warm compaction stubs) point to the exact persisted row.

#### Stage 5b — CONTENT_SUBSTITUTION

When `targetCapabilities` is set, `substituteUnsupportedBlocks` (`packages/agent/src/content-substitution/`) walks `annotated` **newest-to-oldest** with a single request-wide `InlineImageBudget`:

- On backends without `vision`, replaces `image` blocks with `[Image: <description>]` text placeholders.
- On `vision` backends, hydrates `file_ref` image sources from `files` into inline base64 up to the per-image and aggregate request-wide byte budget (newest images stay inline; older images degrade to placeholders once the budget is spent).
- Always replaces `document` blocks with their `text_representation`.
- Re-counts tokens only for rewritten messages and preserves source locators. Persisted `messages.content` rows are never altered.

#### Stage 6 — ASSEMBLY and Stage 5.5 VOLATILE_ENRICHMENT

Partitions assembled context into a **stable** `systemPrompt` string (passed via the provider `system` parameter) and a `messages` array containing no `system`-role entries:

- **`systemPrompt` (`systemParts.join("\n\n")`):**
  1. Static parts (`buildStaticSystemParts`): `ENVIRONMENT_PARAGRAPH`, `CONCURRENCY_PARAGRAPH`, persona (`cluster_config['persona']`, or `personaOverride` for aux loops), configured display name (`cluster_config['agent_name']`, main agent only), `## Orientation` (MCP bridge commands, Host Identity, Host Capabilities), and live `## Database Schema`.
  2. Skill bodies: task-referenced active skill body (outside `noHistory` guard) and thread-pinned skill bodies (when `!noHistory`).
  3. R-VC25 stable volatile subsection (`composeStableVolatileSubsection`, optionally served from `StableSubsectionCache`): `<working-knowledge>` (pinned + summary bodies), `<discoverable-archive>` (`detail`-tier titles), `<available_skills>`, and `<stable-context>` cluster model topology.
  4. Optional `frozenSessionPrompt` (client-declared `<git-context>` and `<context-files>` blocks).
  5. Optional model-resolved `systemPromptSuffix`.
- **`messages`:**
  1. Annotated history messages from Stage 5b.
  2. One trailing `developer`-role message carrying the **varying** volatile half: `<identity>`, `Current Model`, `<working-knowledge-updates>`, `<live-state>` (cross-thread activity, task runs, file modifications, applied advisories, friction), R-VC27 turn-relevant memory titles, `platformInstructions`, and `systemPromptAddition`.

```
systemPrompt (provider `system` param):
  [ static parts: env + concurrency + persona + display name + orientation + schema ]
  [ skill bodies: task-referenced / thread-pinned ]
  [ volatile stable subsection: working-knowledge + discoverable-archive + skills + models ]
  [ session-frozen prompt ]      <- boundless git-context + context-files
  [ systemPromptSuffix ]         <- model-resolved suffix

messages (no `system`-role entries):
  [ ... Stage 5b history messages (or Stage 7 ancient + middle + recent) ... ]
  [ developer: varying volatile tail ]
```

#### Stage 7 — BUDGET_VALIDATION and Tiered History Truncation

1. **Enrichment budget pressure:** If `contextWindow - nonHistoryTokens < 2000`, volatile enrichment is rebuilt with reduced caps (`budgetPressure: true`) before history sizing.
2. **Budget gate:** Computes `totalTokens = history + volatileTail + systemPrompt + toolTokenEstimate`. Compares against `truncationTarget = min(truncationTargetTokens, effectiveBudget)`, where:
   - `effectiveBudget = max(0, contextWindow - safetyMargin)` (`safetyMargin = max(512, floor(contextWindow * 0.02))`).
   - `truncationTargetTokens` defaults to `computeBaseTruncationTarget(contextWindow, maxOutputTokens) = max(0, contextWindow - maxOutputTokens)` and is tightened per-thread by `resolveAdaptiveTruncationTarget` (dividing by the EMA of `actualTotalTokens / totalEstimated` over the last 10 valid turns, clamped so inflation < 1.0 never loosens the target).
3. **Under target (`totalTokens <= truncationTarget`):** History is kept intact. If `retrievalCapOmitted > 0`, a `developer` load-cap note is prepended ahead of history. `debug.reduction` reports `reason: noHistory ? "no-history" : "under-target"`.
4. **Over target (`totalTokens > truncationTarget`):** Detaches the trailing varying `developer` tail (re-appended after tiering so it always survives, while its tokens remain subtracted from `historyBudget`) and invokes `tieredHistoryTruncation` (`packages/agent/src/progressive-fidelity/tier-allocation.ts`) with ratios **RECENT 65% / MIDDLE 30% / ANCIENT 5%**:
   - **RECENT (≈65%):** Backward-filled from the tail and anchored to the **latest user message** so inner-loop tool turns do not shift the ancient/middle boundary. Re-asserts a ≥ 2-message floor after wire-legal boundary adjustment. May exceed the soft `historyBudget` to preserve the user-turn anchor, but is clamped against the physical `recentHardCeiling = max(0, floor(physicalHistoryHeadroom * recentHardCeilingDeflator))` (targeting the soft 65% `recentBudget` when triggered so the shed tail can fold into MIDDLE). Prefers a wire-legal opener by backing off a leading `tool_result` while it still fits `recentHardCeiling`; otherwise keeps the opener and records `non-wire-legal-opener`.
   - **MIDDLE (≈30%):** Deterministically folds `[0, recentSliceStart)` via `foldMessages` (`tool-cycle-fold.ts`) into compact action one-liners (`[tool] name(arg-hint) → <result summary>`, `[read] <path> lines A-B`, etc.) without LLM calls. Each `FoldedLine` tracks exact `sourceStart`, `sourceEnd`, and `groupStart`. Skipped roles (`developer`/`system`/`cache`) emit no placeholder and are counted in `middleSkipped`. Selection walks backward from the newest folded line within `remainingBudgetForMiddle = min(middleBudget, max(0, historyBudget - recentTokens))`, trims only at `groupStart` boundaries, renders the selected lines directly (no re-folding), and re-checks the rendered digest token count against `remainingBudgetForMiddle`. Requires at least `MIN_MIDDLE_LINES` (3) lines; otherwise degrades cleanly to ancient-only (`middle-below-min-lines`). Each rendered line carries `{m:<prefix>}` (or `{m:<first>}..{m:<last>}` for collapsed runs, `{synthetic}`, or `{injected}`). `[read]` lines explicitly note that re-reading returns the *current* file while the `{m:<prefix>}` locator retrieves the *historical* tool output.
   - **ANCIENT (≈5%):** Emits a `developer` marker when `ancientDropped > 0 || middleFolded > 0 || olderOmitted > 0`. Reports the exact dropped count, `{m:<first>}..{m:<last>}` range, any `olderOmitted` load-cap rows, paged listing + exact-body `query` routes, and the thread's rolling summary labeled with `describeSummaryState(db, threadId).label`. Because the ancient marker is fixed text plus the summary (not clamped), exceeding 5% records `ancient-over-allocation`.
   - **Permitted exceptions:** Every budget or wire-shape relaxation is reported explicitly in `debug.reduction.exceptions` (`recent-floor`, `recent-anchor-over-soft-budget`, `nonpositive-hard-ceiling`, `non-wire-legal-opener`, `middle-below-min-lines`, `ancient-over-allocation`).
   - **Exact partition:** `ancientDropped + middleFolded + recentKept === historyMessages.length`, with `middleSkipped` accounting for skipped non-digest roles inside `[middleSliceStart, recentSliceStart)`.

#### Stage 8 — METRIC_RECORDING

No-op placeholder in assembly; actual token usage and inflation ratios are recorded by the agent loop after the LLM call completes.

### Rolling Summary Production and Coverage

Ancient-tier consumption depends on `threads.summary`, which is produced asynchronously by `extractSummaryAndMemories` (`packages/agent/src/summary-extraction.ts`) after `MainAgentLoop.afterRun()` completes and during bounded post-restart recovery (`selectThreadsNeedingSummary` / `runStartupSummaryRecovery` in `packages/cli/src/commands/start/inference.ts`):

- **Input-derived composite cursor:** Each successful run records `threads.summary_coverage` (JSON v1 `SummaryCoverage`) containing `throughCreatedAt` and `throughId` of the last live input row consumed, and mirrors `throughCreatedAt` into `threads.summary_through`. Because the cursor comes from the input rows rather than wall-clock time, rows persisted while summarization inference is in flight sort after `(throughCreatedAt, throughId)` and remain eligible for the next run. Deleted rows (`deleted = 1`) are excluded. Late-arriving synced rows whose `(created_at, id)` sorts below the cursor are not retroactively re-covered.
- **Boundary-aware throttle and retries:** When a summary already exists, extraction skips assistant/tool-only deltas unless a new `user` or `developer` input boundary arrived — or the previous attempt failed (`status === "failed"` and `failures < MAX_SUMMARY_RETRIES`, default `3`).
- **Filtering and input cap (`formatDeltaMessages`):** `user` and `assistant` rows are included in full; `tool_call` rows compress to `[tool_call: <name>]`; `tool_result` rows truncate to `TOOL_RESULT_TRUNCATE` (200 chars, counted in `toolPreviewRows`); `developer`/`system`/other plumbing rows are excluded (counted in `filteredRows`). Total formatted delta text is capped at `DELTA_MESSAGE_CAP` (15,000 chars) by dropping oldest whole messages from the front (counted in `cappedRows`).
- **Model budgets and seed facts:** Rolling summary generation uses `max_tokens: 800` (targeting ~500-token first-person orientation notes). One-time seed fact extraction runs only when no `thread_<threadId>_fact_%` rows exist and `countLiveAssistantMessagesByThread > 0` (confabulation guard), using `max_tokens: 200` to store up to 3 `default`-tier `semantic_memory` rows.
- **Failure preservation and concurrency ordering:** Empty responses or thrown errors preserve the existing `threads.summary` and cursor, increment `failures` in `summary_coverage` with `status: "failed"`, and return `{ ok: false, error }` (logged by `afterRun` and startup recovery). An older concurrent extraction whose `endCursor` is `<=` the currently stored successful cursor will not overwrite newer coverage.
- **Startup recovery:** `selectThreadsNeedingSummary(db, limit = 10)` selects live threads with at least one live `assistant` row whose summary is absent, failed, or stale (a live `user` or `assistant` row has `created_at > summary_through`), ordered by priority `absent → failed → stale` and most recent activity.
- **Coverage state surfaced to assembly:** `describeSummaryState(db, threadId)` classifies the summary as `absent`, `current`, `stale`, `partial`, or `failed` and renders a human-readable label next to the ancient marker. `"current"` means only that no live row sorts after the input cursor; it never certifies complete semantic retention.

### Shared Reduction Contract and Path Comparison

Every turn — cold or warm — emits a `ContextReductionReport` (`packages/shared/src/types.ts`) on `debug.reduction`:

| Execution path | Assembly path | `debug.reduction.reason` | History reduction | Capability substitution |
| --- | --- | --- | --- | --- |
| **Main cold** (`MainAgentLoop`) | `assembleContext()` | `"under-target"` or `"tiered"` | Stage 7 telescope when over `truncationTarget`; Stage 1.5 offload resolution | Stage 5b newest-first over full history |
| **Main warm** (`MainAgentLoop`) | Reuse `CachedTurnState` + delta | `"warm-under-target"` or `"warm-compacted"` | Carries prior cold tier partition; `compactStoredMessagesInPlace` only if over target | `substituteWarmDelta` on delta only (charges carried images against request-wide budget) |
| **Aux cold** (`AuxAgentLoop`) | `assembleContext()` with `personaOverride` | `"under-target"`, `"tiered"`, or `"no-history"` | Stage 7 telescope (base target, `recentHardCeilingDeflator = 1`, no warm state) | Stage 5b newest-first over full history |
| **`noHistory`** (scheduled tasks) | `assembleContext({ noHistory: true })` | `"no-history"` | Current run rows since `task.claimed_at` only; never warm | Stage 5b over loaded rows |

### Walkthrough: Tracing a Discovery 500 Messages Back

Backed by the executable contract and integration fixtures (`packages/agent/src/__tests__/telescope-contract.test.ts`, `telescope-loop-integration.test.ts`, `offload-recovery.test.ts`, `summary-coverage.test.ts`, `warm-reduction.test.ts`, and `progressive-fidelity/__tests__/tier-source-accounting.test.ts`):

1. **What is stored:** Every non-deleted message row remains in `messages` (indexed by `id`, `thread_id`, `created_at`). Any tool result above 50,000 characters was persisted in `messages` as an offload pointer and written to `files` at `/home/user/.tool-results/<callId>.txt` during `FS_PERSIST`.
2. **What is visible in the prompt:** On a cold tiered turn over a 300-cycle (~600-message) run, the discovery sits in either:
   - **MIDDLE:** a folded one-liner carrying its exact row prefix `{m:<8-char-prefix>}`, or
   - **ANCIENT:** omitted from inline messages, covered by the dropped-count range `({m:<first>}..{m:<last>})` and the lossy rolling summary (labeled with its `absent` / `current` / `stale` / `partial` / `failed` state).
   On a subsequent **warm** turn under budget pressure, a large older `tool_result` in the carried/delta prefix is stubbed in place by `compactStoredMessagesInPlace` with a 200-char preview and a thread-scoped SQL query targeting its exact `messages.id` (from `source-locator.ts`, falling back to a thread-scoped `tool_name` listing ordered by `created_at` if the row ID is unavailable).
3. **What the summary covers:** Only live rows up to `(throughCreatedAt, throughId)`, excluding `developer`/`system` rows, truncating tool results to 200 chars, and front-truncating deltas above 15,000 chars. The summary is a lossy orientation anchor, not a complete record.
4. **How retained detail is recovered (or reported unavailable):**
   - From **MIDDLE** or a **warm stub**: run the hinted `query "SELECT ... json_quote(substr(content, 1, 4000)) AS body_json FROM messages WHERE thread_id = '...' AND id LIKE '<prefix>%'"` (or `id = '<exact-id>'`), JSON-decoding `body_json` so tabs and newlines do not collide with the `query` tool's TSV framing, and advancing the `substr` offset by 4,000 for multi-page bodies.
   - From **ANCIENT** (or beyond the 100,000-row load cap): page the thread index with the hinted `LIMIT 100 OFFSET N` query to find the row ID, then fetch exact bytes with the `json_quote(substr(...))` query.
   - From an **offloaded tool result**: if the `files` row is live, Stage 1.5 appends a paged `json_quote(substr(content, 1, 4000))` query against `files` (working even without sandbox hydration); if the `files` row was deleted or never persisted before a crash, Stage 1.5 replaces the pointer with `[Tool result unavailable: ...]` so the agent knows recovery is impossible and must re-run the tool.

### Persona Injection

The persona is a single cluster-wide value stored in the synced `cluster_config['persona']` row, injected into `systemPrompt` after the base paragraphs (or replaced by `personaOverride` on aux loops). It is set with `boundctl set-persona` (file or stdin) or `POST /api/persona` — a fresh install starts with no persona until one is set. The value is capped at 64 KB and read live on cold assembly.

```
cluster_config['persona']    <- injected into systemPrompt after base paragraphs
                                (set via `boundctl set-persona` / web UI)
cluster_config['agent_name'] <- `Configured display name: <name>` after persona,
                                main agent only (set via `boundctl set-agent-name`)
```

`agent_name` names the main agent inside Bound: errand sender labels, web UI turn labels, and the line above. Platform connector accounts (such as a Discord bot's username) come from platform configuration rather than this row.

---

## In-Process Turn State and Provider Prompt Caching (warm / cold)

Reusable **in-process turn state** (`CachedTurnState` in `InMemoryTurnStateStore`) and **upstream provider prompt caching** (`cachePoint` / `cache_control`) are separate mechanisms. In-process state avoids re-reading and re-assembling the full thread on consecutive main-agent turns and aims to keep prefix bytes stable so providers can serve cache hits — but provider cache hits, retention, and eviction are controlled by the upstream backend and are not guaranteed by Bound.

`InMemoryTurnStateStore` is constructed with `ttlMs = 55 * 60 * 1000` in `createAppContext()` (matching the 1h upstream cache tier; the class default of 4 minutes is unused in production).

- **Cold (`assembleContext()`):** Runs the full pipeline (Stages 1–8), places a fixed `cache` marker (`coldPathPlaceCacheMarker`), and stores `CachedTurnState` (messages, `systemPrompt`, `fixedCacheIdx`, `lastMessageCreatedAt`, `toolFingerprint`, `frozenSessionPrompt`, `agentName`, `modelId`, `vision`, `debugSections`, `assemblyNowMs`, and `reduction`).
- **Warm (`MainAgentLoop.prepareFrame`):** Eligible when `!noHistory`, `CachedTurnState` is present, and `toolFingerprint`, `agentName`, `frozenSessionPrompt`, `modelId`, and `vision` capability all match the current turn. Warm eligibility does **not** consult `predictCacheState()` (idle eviction is handled by the 55m `InMemoryTurnStateStore` TTL; `predictCacheState()` is used only for cache-warm pokes).
  1. Fetches live delta rows since `lastMessageCreatedAt` (`listLiveMessageDeltaByThreadSince`).
  2. Runs `substituteWarmDelta` (`packages/agent/src/warm-reduction.ts`) on the **delta only**, charging carried inline images against the request-wide `InlineImageBudget` so warm deltas follow the same capability policy as cold Stage 5b without re-substituting carried messages.
  3. Strips prior rolling cache markers and the old trailing varying `developer` message, then appends the delta.
  4. Bails to cold (clearing `CachedTurnState`) if `deltaRequiresColdReassembly` detects a purge (`"purge-message"`) or `hasOrphanedToolCall` detects an unclosed tool call (`"orphaned-tool-call"`).
  5. Places a rolling cache marker and appends a freshly built varying volatile tail (`buildVolatileContext`).
  6. **High-water budget gate:** Computes `estimatedTotal = storedTokens + systemTokens + toolTokenEstimate`. If `estimatedTotal > truncationTargetTokens`, runs `compactStoredMessagesInPlace` (`packages/agent/src/warm-compaction.ts`):
     - Anchors its compaction boundary at `lastUserIdx` (fallback `max(0, messages.length - computeRecentWindow(contextWindow))` when no user message exists) so repeated inner-loop rounds do not drift the boundary.
     - **Step 1:** Replaces `tool_result` messages before the boundary that exceed 500 chars (`COLD_COMPACTION_THRESHOLD`) with an idempotent recovery stub carrying a 200-char preview and a thread-scoped exact `id = '<sourceId>'` SQL query (or a thread-scoped `tool_name` fallback listing). Never stubs offload pointers or messages without `tool_use_id`.
     - **Step 2:** If the post-Step-1 estimate still exceeds `truncationTargetTokens`, strips `thinking`/`redacted_thinking` blocks from older `tool_call` messages until the estimate fits.
     - If `estimatedTotal` still exceeds `truncationTargetTokens` after compaction, clears `CachedTurnState` and bails to cold (`"budget-exceeded"`).
  7. Records `buildWarmReductionReport` on `debug.reduction`, preserving the carried cold tier partition and summary state while reporting `deltaMessages`, `deltaSubstituted`, `stubbedToolResults`, and `thinkingStripped`.

Other cold-path reasons recorded on `debug.cachePathReason`: `"no-history"`, `"no-stored-state"`, `"tool-change"`, `"session-prompt-change"`. A model or `vision` capability change (even on the same model ID) also disqualifies warm so carried images are re-projected on cold assembly.

### Per-inner-loop volatile-tail refresh

Within the inner `while (continueLoop)` tool-roundtrip loop (`turnCount > 1`), `refreshVolatileTailForNextTurn` replaces only the **last** `developer`-role message in `llmMessages` (leaving any head ancient/middle/purge `developer` messages byte-stable) using `buildVolatileContext` and `computeVolatileTailSection`, and updates `lastContextDebug.{totalEstimated, sections}` using `fastApproxContentTokens()`.

### Session-frozen prompt

A client session can declare prompt bytes held frozen for its lifetime (`session:configure.frozenSessionPrompt` — for `boundless`, the `<git-context>` and `<context-files>` blocks read at attach). Non-frozen session metadata stays in `systemPromptAddition` on the varying tail. `assembleContext` appends `frozenSessionPrompt` verbatim into `systemPrompt` after the R-VC25 stable volatile subsection and before `systemPromptSuffix`; an aux loop inherits its parent's value. Changing or clearing `frozenSessionPrompt` invalidates warm state (`"session-prompt-change"`).

### Cache markers

`maybePlaceCacheMarker()` (`packages/agent/src/cache-marker.ts`) places message-level markers at three sites: warm-path entry (rolling at `messages[length - 2]`), cold-path entry (fixed marker via `coldPathPlaceCacheMarker`), and `refreshInnerLoopRollingMarker` inside the cold inner loop. `buildCacheMarkers({ sections, messagePlacement, ttl })` attaches descriptor metadata to `contextDebug.cacheMarkers` (returning `[]` when `capability-disabled`). Per-marker cache read/write attribution in the UI is heuristic because providers report aggregate totals per request.

### Per-backend cache TTL

`model_backends.json` accepts an optional `cache_ttl: "5m" | "1h"` field propagated through `toRouterConfig()` → `ModelRouter` → `ChatParams.cache_ttl` → driver (`cachePoint.ttl` on Bedrock, `cache_control.ttl` on Anthropic). Relay targets read `cache_ttl` from their local backend config rather than trusting the requester's payload. Bedrock `"1h"` applies only to supported Claude 4.5+ models and falls back to default otherwise.
---

## Native Agent Tools

Agent tools are implemented as `RegisteredTool` factories in `packages/agent/src/tools/`. Each factory closes over a `ToolContext` (db, siteId, eventBus, logger, threadId, taskId, modelRouter, fs) and returns a `RegisteredTool` with a JSON schema `ToolDefinition` and an `execute` handler.

The 15 native tools replace the previous 20 bash-dispatched commands:

| Tool | Actions / Params | Kind |
|------|-----------------|------|
| `memory` | action: store, forget, search, connect, disconnect, traverse, neighbors | Grouped |
| `cache` | action: warm, pin, unpin, evict | Grouped |
| `skill` | action: activate, list, read, retire | Grouped |
| `task` | action: schedule, update | Grouped |
| `cancel` | task_id, payload_match | Standalone |
| `query` | sql | Standalone |
| `emit` | event, payload | Standalone |
| `await_event` | task_ids, timeout | Standalone |
| `purge` | message_ids, last_n, thread_id | Standalone |
| `advisory` | action (create/list/approve/apply/dismiss/defer), title, detail, recommended_action, impact, list_status, id, note, defer_until | Standalone |
| `notify` | thread_id, message | Standalone |
| `introspect` | thread_id, message, timeout | Standalone |
| `archive` | thread_id, older_than | Standalone |
| `model_hint` | model, reset | Standalone |
| `hostinfo` | (no params) | Standalone |

Tools dispatch through the unified tool registry (`Map<string, RegisteredTool>`) in the agent loop's `executeToolCall()` method. The registry replaces the previous waterfall dispatch pattern.

---

### `query`

Execute a read-only SQL query against the agent database.

| Parameter | Required | Type | Description |
|---|---|---|---|
| `sql` | yes | string | A SQL `SELECT` statement or read-only `PRAGMA` |

Only `SELECT` statements and read-only `PRAGMA` introspection queries are permitted. Results are printed as tab-separated values with a header row.

Example invocation:
```json
{
  "sql": "SELECT id, status FROM tasks WHERE status = 'pending'"
}
```

---

### `memory`

Native memory tool dispatched by action parameter: `store`, `forget`, `search`, `connect`, `disconnect`, `traverse`, `neighbors`.

| Action | Parameters | Description |
|---|---|---|
| `store` | key, value, tier | Upsert a key/value pair in `semantic_memory`. The explicit `tier` argument (`pinned`, `summary`, `default`, `detail`) is the only way to set durability — to pin a memory across context compaction, pass `tier: "pinned"`. Key naming alone never auto-pins. Row ID is a deterministic UUID derived from the key using `BOUND_NAMESPACE`. |
| `forget` | key_match, prefix | Soft-delete an entry by `key_match` or batch-delete by `prefix`. Cascades to memory edges; retiring a `summary` promotes its `detail` children back to `default`. |
| `search` | query | Keyword search over memory keys and values (stop-word filtered, limit 20, ordered by `modified_at DESC`). |
| `connect` / `disconnect` | source, target, relation, weight | Upsert or remove `memory_edges` rows. `summarizes` edges drive tier transitions. |
| `traverse` / `neighbors` | node_id, direction | Graph queries over the memory edge graph. |

---

### `task`

Manage scheduled tasks via an `action` parameter: `schedule` (create) or `update` (mutate an existing task).

#### `action: "schedule"`

Create a new task in the `tasks` table. Exactly one of `delay`, `cron`, or `on_event` must be provided.

| Parameter | Required | Type | Description |
|---|---|---|---|
| `task_description` | yes | string | What the task should do |
| `delay` | one-of | string | Deferred time offset: `5m`, `2h`, `1d` |
| `cron` | one-of | string | Cron expression (5-field) for recurring tasks |
| `on_event` | one-of | string | Event name for event-driven trigger |
| `payload` | no | string | Task payload as JSON string |
| `model_hint` | no | string | Model ID, logical model, or alias to suggest to scheduler |
| `thread_id` | no | string | Thread ID for task context |
| `no_history` | no | boolean | Skip loading conversation history |
| `allow_fallback` | no | boolean | Run a firing on the model's fallback chain when `model_hint` is unresolvable, instead of parking; the stored hint is unchanged (default `false`, model-routing §6.3) |
| `after` | no | string | Task ID this task depends on |
| `require_success` | no | boolean | Require dependency to succeed |
| `inject_mode` | no | string | How to inject dependency results: `results`, `all`, or `file` |
| `alert_threshold` | no | integer | Consecutive failures before advisory (default 3) |

Returns the new task UUID.

Example invocations:
```json
{
  "action": "schedule",
  "task_description": "Run nightly cleanup",
  "delay": "30m",
  "payload": "{\"action\":\"sweep\"}"
}
```

```json
{
  "action": "schedule",
  "task_description": "Hourly digest",
  "cron": "0 * * * *",
  "model_hint": "opus"
}
```

#### `action: "update"`

Mutate the config of an existing task in place — the original motivation (#100) was toggling `no_history` without forcing the agent to recreate the task. Updatable fields are limited to task *configuration*; lifecycle/scheduling fields (`status`, trigger, `payload`) are not mutable here (use `cancel` to stop a task).

| Parameter | Required | Type | Description |
|---|---|---|---|
| `task_id` | yes | string | ID of the task to update |
| `no_history` | no | boolean | `true` disables history, `false` re-enables it; omit to leave unchanged |
| `allow_fallback` | no | boolean | `true` opts into the fallback chain, `false` opts out; omit to leave unchanged |
| `model_hint` | no | string | Set the hint; empty string clears it back to the system default |
| `alert_threshold` | no | integer | Consecutive failures before advisory (must be > 0) |

Omitted fields are left unchanged. At least one updatable field is required. Returns a confirmation string naming the fields that changed.

Example invocation:
```json
{
  "action": "update",
  "task_id": "a83b945f-...",
  "no_history": true
}
```

```json
{
  "task_description": "Process on deploy",
  "on_event": "deploy:finished",
  "after": "task-uuid-abc",
  "require_success": true
}
```

---

### `cancel`

Cancel a pending or running task.

| Parameter | Required | Type | Description |
|---|---|---|---|
| `task_id` | no | string | UUID of the task to cancel |
| `payload_match` | no | string | Cancel all pending/claimed tasks whose payload contains this string |

One of `task_id` or `payload_match` must be provided. When `task_id` is supplied, that specific task is cancelled. When `payload_match` is supplied, all tasks in `pending` or `claimed` status whose `payload` field contains the match string are cancelled.

Example invocations:
```json
{"task_id": "550e8400-e29b-41d4-a716-446655440000"}
```

```json
{"payload_match": "cleanup:urgent"}
```

---

### `emit`

Publish an event on the application event bus.

| Parameter | Required | Type | Description |
|---|---|---|---|
| `event` | yes | string | Event name to emit |
| `payload` | no | string | Event payload as JSON string (default: `{}`) |

The payload is parsed and passed to `ctx.eventBus.emit`. Event-driven tasks whose `trigger_spec` matches the event name will be claimed by the scheduler on the next tick. If a hub is configured, the event is broadcast to all spokes via relay.

Example invocation:
```json
{
  "event": "data:ready",
  "payload": "{\"sourceId\":\"ds-42\"}"
}
```

---

### `purge`

Insert a `purge`-role message that causes the context assembly pipeline to drop the targeted messages from subsequent LLM calls. One of `message_ids` or (`last_n` with optional `thread_id`) must be provided.

| Parameter | Required | Type | Description |
|---|---|---|---|
| `message_ids` | one-of | string | Comma-separated message IDs to purge |
| `last_n` | one-of | integer | Purge the last N messages from the thread |
| `thread_id` | with `last_n` | string | Thread ID (defaults to current thread) |
| `summary` | no | string | Optional summary text for the purge record |

The purge message content is stored as:

```json
{ "target_ids": ["..."], "summary": "..." }
```

Stage 2 of context assembly reads this structure and excludes the listed IDs from the LLM context. The original message rows are not modified or deleted.

Example invocations:
```json
{
  "last_n": 10,
  "thread_id": "t-abc123",
  "summary": "Purged outdated context"
}
```

```json
{
  "message_ids": "msg-1,msg-2,msg-3",
  "summary": "Removed duplicate messages"
}
```

---

### `await_event`

Poll until a set of tasks reach a terminal state (`completed`, `failed`, or `cancelled`).

| Parameter | Required | Type | Description |
|---|---|---|---|
| `task_ids` | yes | string | Comma-separated task UUIDs |
| `timeout` | no | integer | Timeout in milliseconds (default: 300000) |

Polls every 2 seconds until all tasks reach a terminal state. Returns a JSON object keyed by task ID, each containing `status`, `result`, and `error`. If the aggregated JSON exceeds 50 KB, the output is truncated to 50 KB.

Example invocation:
```json
{
  "task_ids": "task-1,task-2,task-3",
  "timeout": 600000
}
```

---

### `cache`

Consolidated cache operations: warm, pin, unpin, or evict.

| Parameter | Required | Type | Description |
|---|---|---|---|
| `action` | yes | string | Cache operation: `warm`, `pin`, `unpin`, or `evict` |
| `path` | with `pin`/`unpin` | string | File path to pin or unpin |
| `pattern` | with `warm`/`evict` | string | Glob pattern for paths to warm or evict |

**Actions:**

- `warm`: Pre-populate the file cache for paths matching the glob pattern (requires MCP proxy connectivity).
- `pin`: Mark a file as pinned so it is not evicted by cache pressure. Looks up the file by path in the `files` table.
- `unpin`: Remove the pinned mark from a file, making it eligible for eviction.
- `evict`: Immediately soft-delete files from the cache that match a glob pattern. Glob patterns use `*` → `%` and `?` → `_` for SQL `LIKE` translation.

Example invocations:
```json
{
  "action": "warm",
  "pattern": "src/**/*.ts"
}
```

```json
{
  "action": "pin",
  "path": "src/critical-module.ts"
}
```

```json
{
  "action": "unpin",
  "path": "src/critical-module.ts"
}
```

```json
{
  "action": "evict",
  "pattern": "dist/**"
}
```

---

### `model_hint`

Set or clear the preferred model for the current task. Requires `taskId` to be present in the command context.

| Parameter | Required | Type | Description |
|---|---|---|---|
| `model` | one-of | string | Model ID, logical model, or alias to switch to |
| `reset` | one-of | boolean | Pass `true` to clear the hint |

Updates `model_hint` on the task row (the task row must already exist — the command fails if it does not). When a `modelRouter` is available, the requested model is validated against the cluster-wide pool. Capability requirements are derived from recent thread history (e.g., `vision` when the recent thread contains image blocks); capability mismatches log a warning but the hint is still accepted.

Example invocations:
```json
{"model": "opus"}
```

```json
{"reset": true}
```

---

### `archive`

Soft-delete one or more threads. One of `thread_id` or `older_than` must be provided.

| Parameter | Required | Type | Description |
|---|---|---|---|
| `thread_id` | one-of | string | Specific thread UUID to archive |
| `older_than` | one-of | string | Archive threads inactive for this long (e.g., `7d`, `2w`, `3m`) |

For `older_than`, threads whose `last_message_at` is before the computed cutoff date are soft-deleted. Supports units: `d` (days), `w` (weeks), `m` (months).

Example invocations:
```json
{"thread_id": "t-abc123"}
```

```json
{"older_than": "30d"}
```

---

### `skill`

Consolidated skill management: activate, list, read, or retire.

| Parameter | Required | Type | Description |
|---|---|---|---|
| `action` | yes | string | Skill operation: `activate`, `list`, `read`, or `retire` |
| `name` | with `activate`/`read`/`retire` | string | Skill name (must match `^[a-z0-9]+(-[a-z0-9]+)*$`) |
| `status` | with `list` | string | Filter by status: `active` or `retired` |
| `verbose` | with `list` | boolean | Show additional columns: `allowed_tools`, `compatibility`, `content_hash`, `retired_reason` |
| `reason` | with `retire` | string | Reason for retiring the skill |

**Actions:**

- `activate`: Activate a skill from the virtual filesystem. Reads `/home/user/skills/{name}/SKILL.md`, parses its YAML frontmatter, validates the SEP-2640 `SKILL_LIMITS` (at most 512 files and 16 MiB total per skill; SKILL.md bodies carry no line cap, and there is no active-skill cap), persists all files to `files` table, and upserts the skill record into `skills` table. Skill ID is a deterministic UUID derived from the name. Requires `ctx.fs` to be set. MCP-served skills (`<server>/<name>`) are fetched from their server and snapshotted under `/home/user/skills/.mcp/<server>/<name>`, a root no local skill name can overlap.

- `list`: List skills with status, activation count, last-used timestamp, and description. Optional `status` filter shows `active` or `retired` only. Optional `verbose` flag adds more columns.

- `read`: Read the full SKILL.md content of a skill, along with a status header showing activation count, last-used timestamp, and content hash. Content is read from `files` table (path `/home/user/skills/{name}/SKILL.md`).

- `retire`: Retire a skill by name (soft-update status to `"retired"`). After retiring, scans all tasks whose `payload` JSON contains `"skill": "{name}"` and creates an advisory for each, prompting the operator to update or remove the reference.

Example invocations:
```json
{
  "action": "activate",
  "name": "code-reviewer"
}
```

```json
{
  "action": "list",
  "status": "active"
}
```

```json
{
  "action": "read",
  "name": "code-reviewer"
}
```

```json
{
  "action": "retire",
  "name": "old-formatter",
  "reason": "replaced by format-v2"
}
```

---

### `advisory`

Manage advisories (structured recommendations for operator review). Supports creating, listing, and transitioning the lifecycle of advisories.

| Parameter | Required | Type | Description |
|---|---|---|---|
| `title` | with create | string | Advisory title |
| `detail` | with create | string | Advisory detail/description |
| `action` | no | string | Recommended corrective action |
| `impact` | no | string | Impact description |
| `list` | no | boolean | List advisories |
| `list_status` | no | string | Filter by status: `proposed`, `approved`, `deferred`, `applied`, `dismissed` |
| `approve` | no | string | Advisory ID prefix to approve |
| `apply` | no | string | Advisory ID prefix to apply |
| `dismiss` | no | string | Advisory ID prefix to dismiss |
| `defer` | no | string | Advisory ID prefix to defer |
| `defer_until` | no | string | ISO 8601 date to defer until (default: 24h from now) |

**Lifecycle:** `proposed` → (`approved` | `dismissed` | `deferred`) → `applied`. All transitions set `resolved_at` timestamps or `defer_until` for deferred advisories.

Example invocations:
```json
{
  "title": "Enable rate limiting",
  "detail": "Current config has no rate limits on the public API",
  "action": "Set RATE_LIMIT_RPM=100",
  "impact": "Prevents abuse and reduces LLM costs"
}
```

```json
{
  "list": true,
  "list_status": "proposed"
}
```

```json
{
  "approve": "550e8400"
}
```

---

### `notify`

Send a proactive notification to another thread. Enqueues a message and triggers inference on the target thread.

| Parameter | Required | Type | Description |
|---|---|---|---|
| `thread_id` | yes | string | Target thread ID |
| `message` | yes | string | Notification message content |

Enqueues a proactive notification to the specified thread. The target thread runs inference upon delivery, allowing it to act on the notification using whatever tools are available in its context (e.g., platform tools on event-task threads).

When the target is a `boundless` thread (an interface in `CLIENT_TOOL_INTERFACES`) with no live client session anywhere in the cluster, the result appends a non-fatal warning: the message still enqueues and is delivered when the client reconnects, but the woken loop cannot run client tools (`boundless_*`) until then (issue #96). The warning is advisory — the enqueue is correct on its own terms.

Example invocation:

```json
{
  "thread_id": "thread-abc123",
  "message": "Your deployment completed successfully"
}
```

---

### `introspect`

Introspect on a question by consulting another thread. Dispatches a notification to the target thread and polls for the stamped response.

| Parameter | Required | Type | Description |
|---|---|---|---|
| thread_id | Yes | string | Target thread to introspect |
| message | Yes | string | Question or request to send |
| timeout | No | number | Timeout in ms (default 300000) |

Mechanism: enqueues an `introspect`-type notification to the target thread, emits `notify:enqueued`, then polls every 2s for an assistant message whose `metadata.introspect_response_id` matches the correlation ID. Aborts early on target turn error/abort. A post-loop hook (`runIntrospectResponseStamp`) stamps the correlation ID onto the target thread's response after its turn completes.

Guards: self-introspect (same thread) is rejected; target must exist and not be deleted.

Like `notify`, an introspect to a `boundless` thread with no live client session prepends the same non-fatal warning (issue #96) to whatever the call returns (response, target error/abort, or timeout) — the request still dispatches and the target can answer, but its client tools won't run until it reconnects.

Example invocation:
```json
{
  "thread_id": "abc-123",
  "message": "What do you know about the sync protocol?"
}
```

---

### `hostinfo`

Read operational information about the current host.

| Parameter | Required | Type | Description |
|---|---|---|---|
| (no params) | - | - | Read-only operation |

Returns host identity, model availability, MCP server status, and cluster configuration. No parameters required.

It also surfaces a **Client Sessions** section (issue #96): one line per distinct (thread, host) live `boundless` / `BoundClient` WS session, tagged `live` or `stale` (the holding host's heartbeat is past `CLIENT_SESSION_HOST_STALE_MS`). This makes the routing-affinity state behind invariant #21 queryable — the agent can see which boundless threads have a session that can run client tools before issuing a `notify` / `introspect`.

Example invocation:
```json
{}
```

---

## Scheduler

The `Scheduler` class drives all autonomous agent execution. It polls a task queue at a configurable interval and runs tasks via the `AgentLoop`.

### Construction and Startup

```typescript
const scheduler = new Scheduler(ctx, agentLoopFactory, { pollInterval: 5000 });
const { stop } = scheduler.start();
// ...later
stop();
```

`agentLoopFactory` is a `(config: AgentLoopConfig) => AgentLoop` callback. The scheduler uses it to instantiate a fresh `AgentLoop` for each task, keeping each run isolated.

The scheduler starts two timers on `start()`:

- **Main tick** — runs `tick()` via a self-rescheduling `setTimeout`, pacing on the current `getEffectivePollInterval()` (base default 5 seconds, subject to quiescence multiplier).
- **Heartbeat** — runs `updateHeartbeats()` every 30 seconds via `setInterval`, updating `heartbeat_at` for all currently running tasks to prevent eviction.

### 4-Phase Tick

Each tick invokes phases in sequence:

```
tick()
  -> phase0Eviction()
  -> phase1Schedule()
  -> [phase2Sync() — reserved]
  -> phase3Run()
```

#### Phase 0 — Eviction

Two sweeps:

1. **Lease expiry** — any task in `claimed` status whose `claimed_at` is older than 5 minutes is reset to `pending` (lease cleared). This recovers tasks that were claimed but never started.
2. **Heartbeat timeout** — any task in `running` status whose `heartbeat_at` is older than 5 minutes is marked `failed` with error `"evicted due to heartbeat timeout"` (and `consecutive_failures` is incremented). This reclaims tasks from crashed workers.

```
LEASE_DURATION    = 300_000 ms  (5 minutes)
EVICTION_TIMEOUT  = 300_000 ms  (5 minutes)
```

#### Phase 1 — Schedule

Fetches up to 100 tasks in `pending` status whose `next_run_at <= now`, ordered by `next_run_at ASC`. For each, `canRunHere()` is called to check:

- All dependencies listed in `depends_on` are `completed` (or don't exist, which is treated as failed).
- If `require_success` is set, no dependency may be in `failed` state.
- If `requires.host` is specified, it must match `ctx.hostName` (exact or glob), or be a matching array; `requires.site_id` is also honored.

Tasks that pass are updated to `claimed` with `claimed_by = ctx.siteId`.

#### Phase 2 — Sync

Reserved for cross-host synchronisation (not yet active).

#### Phase 3 — Run

Fetches up to 10 tasks in `claimed` status owned by this host (by `ctx.siteId`), ordered by `created_at ASC`. Each is dispatched asynchronously to avoid blocking the tick. The run sequence for each task:

1. Generate a `leaseId` (UUID) and set `status = 'running'`, `heartbeat_at = now`.
2. Record the task in `runningTasks` map for heartbeat updates.
3. Instantiate an `AgentLoop` via the factory and call `run()`.
4. On completion, verify `lease_id` still matches (guards against concurrent eviction).
5. If the lease is still valid, set `status = 'completed'`, store `result`, increment `run_count`.
6. For `cron` tasks, compute the next `next_run_at` via `computeNextRunAt()` and reset status to `pending`.
7. On error, if the lease is still valid, set `status = 'failed'` with the error string.

### Cron Parsing

`computeNextRunAt(cronExpr, from)` parses a 5-field cron expression:

```
<minute> <hour> <day> <month> <weekday>
```

Supported field syntax:

| Syntax | Example | Meaning |
|---|---|---|
| Wildcard | `*` | Every value in range |
| Single value | `5` | Exact match |
| Range | `1-5` | Inclusive range |
| Step | `*/15` or `0-30/5` | Every N within range |
| List | `1,3,5` | Enumerated values |

Day-of-month and day-of-week fields are evaluated with OR semantics (a match on either satisfies the date check), consistent with standard cron behaviour.

The parser scans forward from `from + 1 minute` up to 4 years. If no matching time is found within that window, an error is thrown.

```typescript
// Every weekday at 09:30
computeNextRunAt("30 9 * * 1-5")

// Every 15 minutes
computeNextRunAt("*/15 * * * *")

// First day of each month at midnight
computeNextRunAt("0 0 1 * *")
```

### DAG Resolution

`isDependencySatisfied(db, task)` implements the dependency gate:

- `depends_on` is a JSON array of task UUIDs (or a bare UUID string for single-dependency shorthand).
- A missing dependency (row not found) is treated as `failed`.
- If `task.require_success` is truthy, any dependency in `failed` state blocks the task.
- Otherwise, the task proceeds once all dependencies are `completed`.

`canRunHere` calls `isDependencySatisfied` as its first check before evaluating host affinity.

### Quiescence

The scheduler adjusts its effective poll interval based on user inactivity using a graduated-tier table. The `message:created` event resets the inactivity clock (and also resets `eventDepth`).

```
0-30m idle   : ×1
30m-1h idle  : ×2
1-4h idle    : ×3
4-12h idle   : ×5
12-24h idle  : ×10
```

`getEffectivePollInterval()` exposes this value. If any pending task has `no_quiescence = 1`, the base interval is used unconditionally. The interval is recomputed after every tick so changes take effect without restarting the scheduler.

### Event-Driven Tasks

A scheduler-run loop emits `status:forward` with `status: "thinking"` before `agentLoop.run()` and `status: "idle"` in its `finally` block. Besides the web UI indicator, `PlatformMcpRegistry` maps these to `notifications/bound/activity` for connectors bound to the thread, which is how Discord shows typing while an event task works (see `docs/design/web-and-discord.md`).

`onEvent(eventType, payload)` is the entry point for reactive tasks. It queries for `pending` tasks of `type = 'event'` whose `trigger_spec` matches the event name, then claims them for this host (subject to the same `canRunHere` checks).

A re-entrancy guard (`eventDepth`) prevents cascading event chains from growing deeper than 5 levels:

```typescript
const MAX_EVENT_DEPTH = 5;
```

`onUserInteraction()` (wired to `message:created`) resets `eventDepth` to 0 on every user turn, ensuring the guard does not permanently block event processing after a burst.

`trigger_spec` holds the raw event key. `listEventTasksByTrigger` also matches the legacy `{"type":"event","event":<key>}` shape the `task` tool stored before #343, so those rows still fire.

#### Advisory transition events

The advisory helpers in `packages/agent/src/advisories.ts` (`createAdvisory`, `approve/dismiss/defer/applyAdvisory`, `softDeleteAdvisory`) take an optional `eventBus`. After the write commits they re-read the row and emit `advisory:changed` (`{ id, type, title, status, transition, resolved_by, resolution_note, stamp }`). On a remote host, `WsTransport`'s `onApplied` branch for `advisories` classifies the committed row with `classifyAppliedAdvisory` and emits the same event, deduplicated by a bounded `<id>:<transition>:<status>:<stamp>` set. `stamp` is `resolved_at ?? defer_until ?? proposed_at`. A soft-delete of an `applied` or `dismissed` row emits nothing (`pruneResolvedAdvisories` included); any other soft-delete emits `transition: "deleted"`.

A friction recurrence reopens an `applied` row to `proposed` (`reportFriction` in `packages/agent/src/friction.ts`). `classifyAppliedAdvisory` folds that into a plain `status` change, which never wakes an `advisory:created:friction` triager — the signal a recurrence must raise. So on a remote host (#348) the `onApplied` branch carries the pre-overwrite row (`AppliedEventInfo.previousRowData`, captured by the LWW reducer) and `isAdvisoryReopen` (in `@bound/shared`) flags an `applied -> proposed` transition — or, on a backfill/snapshot seed where no prior row was observed, a `proposed` row whose `modified_at` has advanced past its `proposed_at` and which carries a `resolution_note`. On a reopen it emits a second `created` event stamped with the reopen's `modified_at` (not `proposed_at`), so the dedup key and the downstream `advisory_event` idempotency key are distinct from the original creation and from a later cycle, while a replay of the same reopen and a subsequent `proposed -> proposed` edit collapse to an already-seen key and do not re-wake. This mirrors the local `emitAdvisoryReopened` path.

`registerAdvisoryEventDelivery` (wired in `cli/src/commands/start/scheduler.ts`) maps each event to trigger keys with `deriveAdvisoryEventKeys`: `advisory:created:<type>`; `advisory:<status>:<id>` plus `advisory:resolved:<id>` for approved, dismissed, applied, and deferred; `advisory:resolved:<id>` for deletes. For each `pending`, `claimed`, or `running` event task on that key whose home host is this host (`created_by` equals the site id, or is not a cluster host), `deliverAdvisoryEvent` assigns a thread id when the task has none, writes a passive `advisory_event` intake row (`target_site_id` = this site, `ref_id` = thread id, idempotency key `advisory_event:<taskId>:<key>:<transition>:<status>:<stamp>`), and emits `connector:event` only when the row is new. `buildEventWakeupContent` renders the row as an `<advisory>` node with the title and note; `resetEventTask` re-arms a task whose row arrived mid-run.

### Seeding Cron Tasks

`seedCronTasks(db, cronConfigs, siteId)` inserts cron task rows on startup using deterministic UUIDs (`INSERT OR IGNORE`), so repeated calls are idempotent:

```typescript
seedCronTasks(db, [
  { name: "nightly-sweep",  cron: "0 2 * * *" },
  { name: "hourly-digest",  cron: "0 * * * *", payload: '{"mode":"summary"}' },
], siteId);
```

Task IDs are derived as `deterministicUUID(BOUND_NAMESPACE, "cron-{name}")`. Cron `trigger_spec` is stored as the raw expression (e.g. `"0 * * * *"`); the scheduler uses `extractCronExpression()` to handle both raw-string and JSON-wrapped forms at read time.

---

## MCP Bridge

The MCP bridge connects external [Model Context Protocol](https://modelcontextprotocol.io) servers to the Bound command system. It has two components: `MCPClient` (connection lifecycle) and `generateMCPCommands` (command generation).

### MCPClient Lifecycle

`MCPClient` manages a single server connection and its discovered capabilities.

```typescript
const client = new MCPClient({
  name:      "my-server",
  transport: "stdio",
  command:   "my-mcp-server",
  args:      ["--port", "3000"],
  allow_tools: ["search", "fetch"],  // optional allowlist
  confirm:     ["delete"],           // tools requiring confirmation
  // HTTP transport alternative:
  // transport: "http", url: "https://host/mcp", headers: { Authorization: "..." }
});

await client.connect();
// ... use client
await client.disconnect();
```

**Configuration fields:**

| Field | Description |
|---|---|
| `name` | Logical name used to prefix generated command names |
| `transport` | `"stdio"` (subprocess) or `"http"` (Streamable HTTP) |
| `command` | Executable to spawn (stdio only) |
| `args` | Arguments for the subprocess |
| `url` | Endpoint URL (http only) |
| `headers` | Optional request headers for the http transport |
| `allow_tools` | If set, only tools in this list are exposed as commands |
| `confirm` | Tools that require explicit confirmation in autonomous mode |

**Methods:**

| Method | Description |
|---|---|
| `connect()` | Establishes the transport connection and loads capabilities |
| `disconnect()` | Closes the connection and clears all cached tools/resources/prompts |
| `listTools()` | Returns discovered `ToolDefinition[]`; throws if not connected |
| `listResources()` | Returns discovered `ResourceDefinition[]`; throws if not connected |
| `listPrompts()` | Returns discovered `PromptDefinition[]`; throws if not connected |
| `callTool(name, args)` | Invokes a tool and returns `ToolResult` |
| `readResource(uri)` | Fetches resource content by URI |
| `invokePrompt(name, args)` | Invokes a prompt template with argument substitution |
| `isConnected()` | Returns current connection state |
| `getConfig()` | Returns the `MCPServerConfig` used at construction |


### Auto-Generated Commands from MCP Tools

MCP bridge commands are the only commands still dispatched through the bash sandbox via `CommandDefinition` handlers. All other agent tools use the native `RegisteredTool` architecture described above.

`generateMCPCommands(clients, confirmGates)` iterates all connected clients and creates **one `CommandDefinition` per MCP server** (not one per tool). The command name is the server name (e.g., `"github"`). It returns an `MCPCommandsResult`:

```typescript
interface MCPCommandsResult {
  commands:    CommandDefinition[];
  serverNames: Set<string>; // server-level command names (excludes meta-commands)
}
```

Each server command accepts an optional `subcommand` parameter that selects the tool within that server (e.g., `github --subcommand create_issue`). Tool-specific arguments pass through alongside `subcommand`.

When no `subcommand` is provided (or `subcommand="help"`), the command prints a listing of all available subcommands for that server. Tools not in `allow_tools` (if configured) are silently excluded from the dispatch table.

**Confirmation gate:** If a subcommand appears in the server's `confirm` list and the current execution context has a `taskId` that does not start with `"interactive-"` (indicating autonomous mode), the command returns exit code 1 with an error message rather than invoking the tool.

```typescript
const { commands: mcpCommands, serverNames } = await generateMCPCommands(clients, confirmGates);
setCommandRegistry(mcpCommands, serverNames);
```

### Host MCP Info

`updateHostMCPInfo(db, siteId, clients)` writes the current server names to the `hosts` table:

```sql
UPDATE hosts
SET mcp_servers = ?,    -- JSON array of all server names (connected or not)
    mcp_tools   = ?,    -- JSON array of connected server names (flat string[])
    modified_at = ?
WHERE site_id = ?
```

Under the subcommand dispatch model, `mcp_tools` stores **server names** (e.g., `["github", "slack"]`), not individual `"{server}-{tool}"` strings. Delegation affinity is evaluated at the server level: `getDelegationTarget()` checks whether a candidate host's `mcp_tools` contains the server names used in the thread's recent tool calls, not the individual tool names. Only connected clients contribute to `mcp_tools`; `mcp_servers` lists all configured servers regardless of connection state.

Call this after all clients have connected to keep the host record current.

### Command Discovery and Help

The orientation block (in the system prompt's `## Orientation` section) enumerates all available commands in the sandbox, auto-generated from the live `CommandDefinition` registry at sandbox boot. Built-in commands and MCP server-level commands appear together, sorted alphabetically. The registry is exposed via `getCommandRegistry()` exported from `packages/agent/src/commands/registry.ts`; context assembly renders it as `  <name> — <description>` lines with no hand-maintained constant. MCP commands are included automatically — one command per connected server (not per tool).

Every registered sandbox command responds to `<cmd> --help` and `<cmd> -h`, intercepted at the dispatcher level by `createDefineCommands`. Built-in commands render usage from their `args` schema unless they provide a `helpText` override; subcommand-dispatched commands like `memory` and `advisory` supply custom help text enumerating their subcommands and argument signatures. MCP commands set `customHelp: true` to opt out of dispatcher interception and handle `--help` dynamically inside their handler, preserving the existing pattern that queries the live MCP client to list available subcommands. The interception fires only when `argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")`; additional arguments bypass the interception and pass through to normal parsing.

Missing-argument errors in the dispatcher include a usage hint pointing to `<cmd> --help`. When a command invocation fails with `Missing required argument: X`, the stderr output includes the line `(run '<cmd> --help' for usage)` immediately below the error, so the agent knows where to find the complete argument signature.

The `context` flag on MCP command `CommandDefinition` objects carries bespoke phrasing specific to subcommand dispatch, replacing the generic `context` field on individual tool commands. This allows MCP bridge commands to inject usage hints that reference the `subcommand` parameter explicitly (e.g., `"Call with subcommand='help' to list available tools."`).

### MCP Resources: the read-only `/mcp` mount

MCP resources are files, not commands. `initSandbox` mounts a `McpResourceFs` (`packages/agent/src/mcp-resource-fs.ts`) at `/mcp` on the ClusterFs after workspace hydration. Every resource of every MCP server in the cluster appears at `/mcp/<server>/<scheme>/<authority-or-_>/<path...>`, so `bms_read`, `bms_search`, and the bash `ls` / `cat` / `grep` / `find` builtins read them unchanged.

**Path mapping** (`mcp-resource-paths.ts`). Each segment is percent-encoded to a POSIX- and shell-safe alphabet, so a URI cannot inject `/`, `..`, NUL, or a backslash. Opaque URIs (`memo:notes`) put `_` in the authority slot; an empty final segment (`https://h/docs/`) becomes a leaf named `_`. Query and fragment encode into the leaf before the extension (`img.png?size=2` → `img%3Fsize=2.png`), so the read and search tools see the real file type. `buildResourcePathIndex` sorts the inventory by `(server, uri)` and resolves collisions (a file that is also another resource's directory prefix, or two URIs that decode alike) with a `~N` suffix before the extension. The index maps both directions.

**Inventory.** Local connected clients are listed live; each server's listing is cached and re-listed when its client instance changes (hot reload), its connection generation rises (in-place OAuth reconnect), or it sends `notifications/resources/list_changed`. A `list_changed` also republishes this host's `hosts.mcp_capabilities` through `updateHostMCPInfo`. Servers owned by another host are listed from that host's synced `hosts.mcp_capabilities.resources`, re-read on every listing call; a local server shadows a remote one with the same name. `updateHostMCPInfo` publishes up to 10,000 resources per server (descriptions only for the first 200) so peers can list every URI.

**Contents** are fetched on read: from the local client, or over the relay with a `resource_read` request carrying `server_name` (`createRelayResourceReader`). A 2-second per-URI cache keeps one `grep -r` or `bms_search` pass from re-fetching a resource. `notifications/resources/updated` drops that URI's cache entry, and on servers advertising `capabilities.resources.subscribe` every listed URI is subscribed.

**Binary resources.** A `blob` resource reads as its exact bytes (`readFileBuffer` / `readFileBytes`, and a latin1 binary string from `readFile`), the same representation as a hydrated binary VFS file. `bms_read` returns PNG/JPEG/GIF/WebP as an image block and rejects other binary types; `bms_search` skips binary resources.

**Read-only.** `McpResourceFs.readOnly === true`. The built-in write guard never treats a read-only mount as a writable root, and `bms_write` / `bms_edit` reject any `/mcp` path before touching the filesystem. Every mutating `IFileSystem` method throws `EROFS`. Inside the unkernel guest `/mcp` is a read-only 9p mount, so a write fails in the guest kernel with `Read-only file system`. ClusterFs snapshots cover only its in-memory base and `/home/user` filesystems, so no `/mcp` path reaches the `files` table.

A tool result's `resource_link` renders as a text annotation naming the link's `/mcp/<server>/...` path (`Read with: bms_read /mcp/...`).

### Prompt Commands

`generateMCPCommands` also registers two fixed commands for MCP prompt templates:

#### `prompts`

List all prompt templates across connected servers.

| Argument | Required | Description |
|---|---|---|
| `server` | no | Filter output to a single server |

Output format: `{server}: {name} ({description})`, one entry per line.

#### `prompt`

Invoke a prompt template. The name argument uses the format `{server}/{prompt-name}`.

| Argument | Required | Description |
|---|---|---|
| `name` | yes | `{server}/{prompt-name}` |
| `...` | no | Additional key-value pairs passed as prompt arguments |

```
prompt --name "docs/summarize" --topic "agent loop"
```

---

## Advanced Features

### Advisories

Advisories are structured recommendations that the agent (or external systems) can propose for human review. They are stored in the `advisories` table and follow a lifecycle: `proposed -> approved | dismissed | deferred -> applied`.

```typescript
import {
  createAdvisory,
  approveAdvisory,
  dismissAdvisory,
  deferAdvisory,
  applyAdvisory,
  getPendingAdvisories,
} from "@bound/agent/advisories";
```

**Creating an advisory:**

```typescript
const id = createAdvisory(db, {
  type:     "config-change",
  status:   "proposed",          // always overwritten to "proposed" in insert
  title:    "Enable rate limiting",
  detail:   "Current config has no rate limits on the public API.",
  action:   "Set RATE_LIMIT_RPM=100 in environment",
  impact:   "Prevents abuse and reduces LLM costs",
  evidence: "task-id-xyz produced 800 calls in 60 seconds",
}, siteId);
```

The `advisory` native tool exposes the same lifecycle via parameters (see [Native Agent Tools — advisory](#advisory) for details).

**Lifecycle transitions:**

| Function | New status | Notes |
|---|---|---|
| `approveAdvisory` | `approved` | Sets `resolved_at` |
| `dismissAdvisory` | `dismissed` | Sets `resolved_at` |
| `deferAdvisory` | `deferred` | Sets `defer_until` instead of `resolved_at` |
| `applyAdvisory` | `applied` | Sets `resolved_at` |

All mutating functions return `Result<void, Error>` from `@bound/shared`.

**Fetching actionable advisories:**

```typescript
const pending = getPendingAdvisories(db);
```

Returns all advisories in `proposed` status, plus `deferred` advisories whose `defer_until` timestamp is in the past. Results are ordered by `proposed_at ASC, rowid ASC`.

---

### Message Redaction

`redactMessage` and `redactThread` overwrite message content in-place with the literal string `"[redacted]"`.

```typescript
import { redactMessage, redactThread } from "@bound/agent/redaction";

// Redact a single message
redactMessage(db, messageId, siteId);

// Redact every message in a thread (and tombstone related memories)
const result = redactThread(db, threadId, siteId);
// result.value = { messagesRedacted: number, memoriesAffected: number, edgesAffected?: number }
```

**Thread redaction cascade:**

1. All `messages` rows where `thread_id` matches have their `content` set to `"[redacted]"` via `updateRow` (so a change-log entry is created and the redaction propagates via sync).
2. All `semantic_memory` rows where `source` matches the thread ID are soft-deleted (`deleted = 1`), and edges referencing those keys are cascade-tombstoned. This removes any facts the agent extracted from that conversation.

Both functions return `Result<void | RedactionResult, Error>`. The cascade is non-atomic — if the process is interrupted partway through, some messages may be redacted while others are not. Callers that require atomicity should wrap calls in a SQLite transaction.

---

### Thread Title Generation

`generateThreadTitle` uses the LLM to produce a concise title for a thread, storing it in the `threads` table.

```typescript
import { generateThreadTitle } from "@bound/agent/title-generation";

const result = await generateThreadTitle(db, threadId, llmBackend, siteId);
if (result.ok) {
  console.log(result.value); // "Refactoring the agent loop scheduler"
}
```

**Behaviour:**

- If `threads.title` is already non-null, the function returns the existing title immediately without calling the LLM (at-most-once guarantee).
- If no user message exists in the thread, the function returns an error.
- The LLM is called with `max_tokens: 100` and prompted to return only the title (5–10 words) with no additional text.
- The generated title is persisted to `threads.title` before returning.

The prompt structure:

```
Generate a short, single-line title (5-10 words) for this conversation.
No markdown, no quotes, no punctuation at the start. Return ONLY the title text on one line.

User: {first user message}
Assistant: {first assistant message}   <- omitted if not yet available
```

After the LLM responds, the output is sanitized (newlines collapsed, leading markdown/quote characters stripped) and capped at 80 characters. If the LLM returns empty output or throws, a fallback derives the title from the first user message (either via `titleFromPayload` for JSON task payloads or the first 50 characters).

---

### Summary Extraction

Thread summary production, composite `(created_at, id)` cursor tracking, `threads.summary_coverage` metadata, filtering/cap rules (`DELTA_MESSAGE_CAP = 15_000`, `TOOL_RESULT_TRUNCATE = 200`), token budgets (`800` for rolling summary, `200` for one-time seed fact extraction), retry bounds (`MAX_SUMMARY_RETRIES = 3`), and startup recovery (`selectThreadsNeedingSummary` / `runStartupSummaryRecovery`) are documented alongside ancient-tier consumption in [Rolling Summary Production and Coverage](#rolling-summary-production-and-coverage).

```typescript
import { extractSummaryAndMemories } from "@bound/agent/summary-extraction";

const result = await extractSummaryAndMemories(db, threadId, llmBackend, siteId);
// result = Result<{ summaryGenerated: boolean; memoriesExtracted: number }, Error>
```

**Relay-backed extraction:**

At loop end (`MainAgentLoop.afterRun()`), the loop acquires a summary backend through cluster-wide `resolveModel` (`acquireSummaryBackendWithFallback`), preferring the router's configured default and falling back to the turn's model or other registered backends. When resolution returns `kind: "remote"`, a relay-backed `LLMBackend` (`packages/agent/src/relay-backend.ts`) wraps `createRelayStream$` so `extractSummaryAndMemories` consumes remote inference through the same `chat()` interface without blocking loop completion. Failures (including `{ ok: false }` results and empty responses) leave the existing summary and cursor intact, record a retryable failure in `summary_coverage`, and log a warning.

**Cross-thread digest:**

`buildCrossThreadDigest(db, userId)` produces a plain-text summary of the user's 5 most recently active threads for injection into Live State:

```
Recent Activity Digest:

- Refactoring the agent loop: 47 messages (last updated 2026-03-22T18:00:00Z)
- API design discussion: 12 messages (last updated 2026-03-21T09:15:00Z)
```
---

### File-Thread Tracking

The file-thread tracker records which thread last modified each file path. This enables the system to notify the agent when a file it is working with was also touched by a different thread.

```typescript
import {
  trackFilePath,
  getLastThreadForFile,
  getFileThreadNotificationMessage,
} from "@bound/agent/file-thread-tracker";
```

Storage uses `semantic_memory` with keys prefixed `_internal.file_thread.{filePath}`. The value is the `threadId`.

**Recording a file write:**

```typescript
trackFilePath(db, "/workspace/src/agent-loop.ts", currentThreadId, siteId);
```

Upserts the mapping. If an entry already exists for the path, its value is updated; otherwise a new row is inserted.

**Querying the last thread:**

```typescript
const lastThread = getLastThreadForFile(db, "/workspace/src/agent-loop.ts");
if (lastThread && lastThread !== currentThreadId) {
  const threadTitle = /* look up thread title */;
  const msg = getFileThreadNotificationMessage(
    "/workspace/src/agent-loop.ts",
    threadTitle,
  );
  // msg = 'File /workspace/src/agent-loop.ts was modified from thread "...".'
}
```

`getFileThreadNotificationMessage` returns a human-readable warning string intended to be surfaced to the user or appended to the volatile context before an LLM call.

---

## Relay Transport

The agent package contains all requester-side and target-side relay logic for cross-host operations.

### Model Resolution

**Source:** `packages/agent/src/model-resolution.ts`

`resolveModel(modelId, modelRouter, db, localSiteId, requirements?)` uses a three-phase pipeline to return a `ModelResolution` discriminated union:

```typescript
interface CapabilityRequirements {
  vision?:          boolean;
  tool_use?:        boolean;
  system_prompt?:   boolean;
  prompt_caching?:  boolean;
}

type ModelResolution =
  | { kind: "local";  backend: LLMBackend; modelId: string; reResolved?: boolean }
  | { kind: "remote"; hosts: EligibleHost[]; modelId: string; reResolved?: boolean }
  | { kind: "error";  error: string;
      reason?: "capability-mismatch" | "transient-unavailable";
      unmetCapabilities?: string[];
      alternatives?: string[];
      earliestRecovery?: number };
```

The three phases:

- **identify** — gathers every eligible route for the model across the loop host's router and the live remote hosts (via `findEligibleHostsByModel()`) into one candidate pool, ranked local-before-remote with ties broken by lexical `RouteId`. A local route on an active per-`RouteId` cooldown falls through to a remote route for the same model. If `modelId` is undefined, it resolves through the cluster `default` role (bootstrap fallback: the local router default).
- **qualify** — if `requirements` is provided, checks the identified backend's effective capabilities. On mismatch, attempts to re-route to an eligible alternative from `modelRouter.listEligible(requirements)`. Distinguishes permanent capability mismatch (no backend in the cluster has the required capability) from transient rate-limit unavailability (capable backends exist but are all rate-limited, `earliestRecovery` is set to the soonest recovery timestamp). When re-routing succeeds, the result carries `reResolved: true`. When `requirements` is omitted, this phase is a no-op (backward-compatible).
- **dispatch** — returns the qualified resolution.

**Runtime effort (§5.6).** `ResolveModelPrefs.effort` carries the invocation-level input (`{ explicit?: string }`). A **local** resolution's `effort` comes from `resolveRuntimeEffort` (`effort-resolution.ts`) on this host at call time. It reads the synced `routing.model_efforts` and `routing.default_effort` rows from the local replica on every call, picks one level under explicit > per-logical-model > cluster default > static `model_backends` `effort` (`resolveRequestedEffort` in `@bound/shared`), and passes it to `ModelRouter.getEffort(backendId, requested)`. That call applies the same tool-thinking suppression, non-reasoning suppression, and ladder clamp as a static value. A **remote** resolution carries no effort. `BoundAgentLoop` puts only `config.effort` on `InferenceRequestPayload.effort`, omitting the field when unset so the payload stays byte-identical, and the relay processor on the executing host resolves the rest from its own replica. Invalid stored values parse to nothing, and resolution falls through to the next level.

Invocation sources: aux `invoke` `effort` (a `REASONING_EFFORT_LEVELS` enum in the tool schema, passed to `auxLoopRunner` and recorded on the seed message metadata so a background or recovered run applies the same level), and Yard `infer()` `effort`. The guest bootstrap throws a `TypeError` for a level outside the vocabulary, and host-side `validateEffectPayload` rejects the same before dispatch. Neither `agents` nor `threads` stores a persistent effort.

The agent loop derives `CapabilityRequirements` before `ASSEMBLE_CONTEXT` on each turn: `tool_use` is set when tools are configured; `vision` is set when recent messages contain image content blocks. These requirements are passed to `resolveModel()`. On an `LLM_CALL` failure, the loop classifies the error and records it through route health with `modelRouter.recordRouteFailure(backendId, { errorKind, retryAfterMs })`. The route moves to `backoff` on an exponential schedule, or for exactly `LLMError.retryAfterMs` (the parsed `Retry-After` header) on a `429`. An `auth` failure first attempts one token refresh per backend per loop, and a model refusal (`LLMRefusalError`) never touches route health.

`findEligibleHostsByModel(db, modelId, localSiteId, requirements?)` queries the `hosts` table for hosts whose `models` JSON column contains the requested model ID. Hosts with `online_at` older than 5 minutes are excluded. When `requirements` is provided, hosts with verified capability metadata are filtered to those meeting all requirements; unverified hosts are included as a fallback. Results are ordered by the model's synced `route_order` first, then verified before unverified hosts, then lexical `RouteId` (falling back to `site_id` when no `route_id` is advertised); `online_at` gates liveness only and never affects ranking.

### `RELAY_STREAM` — Remote Inference

**Source:** `packages/agent/src/agent-loop.ts`, method `relayStream()`

When `resolveModel()` returns `kind: "remote"`, `LLM_CALL` constructs an `InferenceRequestPayload` and enters `RELAY_STREAM`:

1. Writes an `inference` outbox entry with a UUID `stream_id`.
2. Waits for `relay:inbox` events (with a 500ms fallback timer) so sync-delivered chunks are processed immediately.
3. Reads `stream_chunk` / `stream_end` inbox entries via `readInboxByStreamId()`.
4. Buffers received `stream_chunk` entries by `seq`; yields contiguous chunks in order.
5. Gaps (missing seq) are skipped after `MAX_GAP_CYCLES = 6` polling cycles (~3s) with a warning log.
6. `stream_end` closes the generator.
7. On abort, writes a `cancel` outbox entry with `ref_id = inference outbox entry ID`.
8. Per-host timeout: `inference_timeout_ms` (default 300s, configurable via `sync.relay.inference_timeout_ms`). On timeout, generates a new `stream_id` and retries on the next eligible host.
9. After the first chunk, records `relay_target` and `relay_latency_ms` on the turn row via `recordTurnRelayMetrics`.

**Segmented context wire format (`docs/design/specs/2026-06-29-unified-delegation.md`, R-UD3/R-UD6):** The `InferenceRequestPayload` carries `segments: ContextSegment[]` instead of `messages`. A segment is `{kind:"inline"; message}` | `{kind:"range"; thread_id; anchor_created_at; count}`. The producer (`segmentAssembledMessages` in `packages/agent/src/delegation-segments.ts`) emits at most ONE range-pointer covering the confirmed-synced history prefix plus inline segments for the tail; the consumer (`resolveSegments`, same file) rebuilds history byte-for-byte by re-running the same Stage-1 projection finder + annotator. The consumer cannot import `assembleContext`, so consumer re-assembly is structurally unrepresentable (R-UD2). A single range-pointer is kilobytes regardless of token count, so the prior `messages_file_ref` / >2MB `files`-table offload is removed (an audit script, `scripts/validate-no-files-relay-offload.ts` wired into `bun check`, asserts no relay payload path writes the `files` table — R-UD14).

### `RELAY_WAIT` — Remote Tool Calls

**Source:** `packages/agent/src/agent-loop.ts`, method `relayWait()`

When a tool call targets a remote host (detected via `isRelayRequest()` in the MCP bridge), `TOOL_EXECUTE` enters `RELAY_WAIT`. The loop polls `relay_inbox` for a `result` or `error` response keyed by the outbox entry's `idempotency_key`. Per-host timeout: 30s; failover to next eligible host.

### `RelayProcessor` — Target-Side Execution

**Source:** `packages/agent/src/relay-processor.ts`

`RelayProcessor` runs on the target host, polling `relay_inbox` for unprocessed entries. It handles:

| Kind | Handler | Behaviour |
|------|---------|-----------|
| `tool_call` | `executeToolCall()` | Calls local MCP server via subcommand dispatch, writes `result`/`error` |
| `resource_read` | `executeResourceRead()` | Reads an MCP resource. With `server_name`, reads from exactly that client and answers with a `{uri, content, isBinary, mimeType}` JSON envelope in `stdout` (base64 `content` for `blob` resources), backing remote reads on the `/mcp` mount. Without it, scans every client and answers with the raw content string. |
| `prompt_invoke` | `executePromptInvoke()` | Invokes MCP prompt |
| `cache_warm` | `executeCacheWarm()` | Warms the file cache for requested paths. |
| `inference` | `executeInference()` | Runs local `LLMBackend.chat()`, writes streaming `stream_chunk`/`stream_end` outbox entries. Its request fence is `inference-stream:${stream_id}`. |
| `client_tool` | (client dispatch) | Request: relays a client (WS) tool call to the session host, which enqueues it into its local WS dispatch and returns a `client_result`. Its request fence is `client-tool:${thread_id}:${call_id}`. |
| `client_result` | (client dispatch) | Response: carries the result/error of a relayed `client_tool` call back to the loop host. `enqueueToolResult` is idempotent on `(thread_id, call_id)`. |
| `notify_wakeup` | (session wakeup) | Routes a notification to the live session host. Producer-minted notifications use `notify:${notification_id}`; legacy senders without an ID retain unkeyed, duplicate-accepting delivery. |
| `intake` | `handleIntake()` | Routes inbound platform messages to the appropriate spoke via a five-tier algorithm (platform affinity → thread affinity → model match → tool match → least-loaded fallback); the selected host then runs the loop locally (no `process` entry). |
| `platform_request` | `executePlatformRequest()` | Proxies an MCP platform request (e.g. `events/list`) to the connector running on this host and returns the result — the relay side of `PlatformMcpRegistry`'s `remotePlatformRequest`. |
| `webhook_intake`, `rss_intake`, `connector_intake` | (none — passive) | Scheduler-owned durable mailbox rows. `PASSIVE_INTAKE_REGISTRY` is the sole intake-kind registration and derives relay exclusion, event-wakeup folding, and stale-row recovery. |

The `process` relay kind is **removed** (`docs/design/specs/2026-06-29-unified-delegation.md`, R-UD13): there is no whole-loop delegation. The loop always runs on the trigger host, which relays only inference (as segments) and tool calls.

`cancel` entries are special-cased: when encountered in the inbox, they abort any active inference stream for the referenced `ref_id` and are not routed through the dispatch table.

**`executeInference` buffering:** Chunks are flushed to outbox at 200ms timer OR 4KB buffer threshold, whichever fires first. The final flush is always `stream_end`. Each flush records a `relay_cycles` row. Cancel aborts the `for await` loop via `AbortController.signal.aborted` and writes an `error` response.

**`setPlatformMcpRegistry(registry)`:** Wired at startup (after `PlatformMcpRegistry` is created) to avoid circular initialization order, so the relay-processor can resolve platform tools (`getToolsForThread`) for relayed inference. The `setAgentLoopFactory(factory)` method is wired similarly.

**Constructor:** `new RelayProcessor(db, siteId, mcpClients, modelRouter, keyringSiteIds, logger, eventBus, appCtx?, relayConfig?, threadAffinityMap?, agentLoopFactory?)`

### Delegation — One Path

**Source:** `packages/agent/src/delegation-segments.ts`, `packages/cli/src/commands/start/server.ts`

**Canonical spec:** `docs/design/specs/2026-06-29-unified-delegation.md` (R-UD requirement numbers below).

There is **one delegation path** (R-UD1/R-UD13). The whole-loop `process` path, the `getDelegationTarget()` ≥50%-tool-affinity heuristic, and `getClientSessionDelegationTarget`/`hasLocalClientSession` are all deleted. `server.ts handleThread` no longer has a delegate-vs-local branch: the loop ALWAYS runs locally on the trigger host (the producer that received the trigger and owns authoritative state), and platform intake likewise runs the loop locally on the selected host. The producer assembles context locally — where the data provably exists — and relays only **inference** (as segments, see `RELAY_STREAM` above) and **tool calls**. No consumer ever re-assembles context from its own replica; because the inference consumer cannot import `assembleContext`, consumer re-assembly is structurally unrepresentable (R-UD2).

This closes the `history: 0` bug class: previously a fresh web thread's first message could be whole-loop-delegated to a host whose replica had not converged, producing an empty-history model call. Now the consumer resolves a range only over rows it has *confirmed* receiving (see the confirmed-sync watermark in `docs/design/sync-protocol.md`).

**Affinity is an optimization, not a requirement (R-UD12).** Running a loop or serving a tool on the host that owns the data/connection saves round-trips, but is never required for correctness; when the affine host is unreachable, the work proceeds elsewhere via relay.

**`AssemblyContext` / clock purity (R-UD4).** `assembleContext()` takes an `AssemblyClock` (via `ContextParams.clock`); its output is a pure function of `(DB, clock)` — including the varying Live State half and the `formatInstant` year branch — so no wall-clock or environment read influences byte output. `realTimeClock()` / `frozenClock(ms)` helpers exist. The producer captures one `nowMs` and ships it on the relay payload, so the consumer's range re-annotation in `resolveSegments` matches the producer's byte-for-byte (R-UD10). This extends the R-VC25 stable-prefix purity invariant to the full assembled context.
