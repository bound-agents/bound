# Inference Backends

`@bound/llm` (`packages/llm/src/`) implements Bound's provider driver shims, Vercel AI SDK wire bridge, dynamic model catalog, and host-local `ModelRouter`. It has no dependency on `@bound/core` or SQLite: database-backed config translation, cross-host model advertisement, and cluster-wide route selection live in the layers above it.

**Normative specifications:**
- [`specs/2026-11-21-model-catalog.md`](specs/2026-11-21-model-catalog.md) — layered metadata resolution, provider discovery, `models.dev` fallback cache, structural logical-model grouping, and driver fallback capabilities (`R-MC*`).
- [`specs/2026-11-21-model-routing.md`](specs/2026-11-21-model-routing.md) — `RouteId` vs logical model identity, candidate ranking, thread stickiness, local route health, and route-failure vs model-refusal handling (`R-RT*`).

For cross-cutting rules and provider wire traps, see [Critical Invariants](../invariants.md) (`#9`–`#11`, `#13`, `#16`–`#17`) and [Common Gotchas](../gotchas.md#llm-drivers-ai-sdk-and-prompt-caching).

---

## Table of Contents

1. [Layer Boundaries](#layer-boundaries)
2. [Core Contracts](#core-contracts)
3. [Backend Factory and Provider Drivers](#backend-factory-and-provider-drivers)
4. [AI SDK Wire Bridge](#ai-sdk-wire-bridge)
5. [Dynamic Catalog and Self-Configuration](#dynamic-catalog-and-self-configuration)
6. [ModelRouter and Local Route Health](#modelrouter-and-local-route-health)
7. [Higher-Layer Resolution and Daemon Wiring](#higher-layer-resolution-and-daemon-wiring)

---

## Layer Boundaries

Inference responsibilities split across three packages so `@bound/llm` stays storage-agnostic and testable without a database:

| Layer | Entry points | Owns |
|---|---|---|
| Driver, bridge, catalog & local registry | `@bound/llm` (`backend-factory.ts`, `drivers/`, `bridge/`, `catalog/`, `model-router.ts`, `route-health.ts`) | `LLMBackend` streaming shims, `LLMMessage` <-> AI SDK conversion, pure catalog/grouping resolution, local `ModelsDevCache`, `ModelRouter` backend map, and host-local `RouteHealth`. |
| Daemon bootstrap & hot reload | `@bound/cli` (`commands/start/inference.ts`, `commands/start/oauth-providers.ts`) | `toRouterConfig()` (`snake_case` -> `camelCase` hand-off), `wireBackendReadiness()` (`ModelRegistrar`), coalesced `resolveGateApplyAdvertise()` catalog passes, `hosts.models` advertisement, and OAuth token-store wiring. |
| Cluster routing & turn execution | `@bound/agent` (`model-resolution.ts`, `effort-resolution.ts`, `bound-agent-loop.ts`, `relay-processor.ts`) + `@bound/loop` (`error-classification.ts`) | `resolveModel()` candidate pooling across local `ModelRouter` and remote `hosts.models`, `routing.model_roles` lookup, thread stickiness, route drains, same-route retries vs failover, refusal fallback walks, and runtime effort resolution. |

---

## Core Contracts

**Source:** `packages/llm/src/types.ts`, `fallback-policy.ts`, `model-declined.ts`, `image-utils.ts`

Every provider driver implements `LLMBackend`:

- **`chat(params: ChatParams): AsyncIterable<StreamChunk>`** — streams normalized `StreamChunk` events (`heartbeat`, `text`, `thinking`, `tool_use_start`, `tool_use_args`, `tool_use_end`, `error`, and terminal `done`). `ChatParams` carries `messages`, `system`, `tools`, `tool_choice`, `max_tokens`, `temperature`, `top_p`, `thinking` (`enabled` | `adaptive` | `disabled`), free-form `effort`, `cache_ttl`, `threadId`, `fallback_policy`, `fallback_models`, `resolveFileRef`, and `signal`.
- **`capabilities(): BackendCapabilities`** — baseline flags (`streaming`, `tool_use`, `system_prompt`, `prompt_caching`, `vision`, `extended_thinking`) plus optional `max_context`. Static backends constructed without `context_window` in local config receive `UNRESOLVED_CONTEXT_WINDOW = 0` (`max_context: 0`), keeping them ineligible until catalog resolution supplies a window.
- **`fallbackSupport(): DriverFallbackSupport`** — static protocol flags (`server_side_auto`, `publishes_allowed_targets`, `supports_fallback_credit`) so refusal-fallback planning branches on declared capabilities rather than provider names.
- **`readiness?: BackendReadiness`** — present on self-configuring namespace backends (`isReady()`, `start(registrar)`, `dispose()`).
- **`refreshAuth?(): Promise<boolean>`** — implemented by token-store OAuth drivers (`chatgpt-oauth`, `github-copilot`). On `401`/`403`, the agent loop attempts one silent credential refresh before recording route backoff or filing a re-login advisory.
- **`countTokens?(params, options?): Promise<number | null>`** — implemented on Anthropic Messages and Bedrock Claude routes (`drivers/token-count.ts`). Captures the exact outgoing `streamText` request body through a non-sending `fetch` (`captureProviderRequest`), reshapes it for Anthropic `POST /v1/messages/count_tokens` or Bedrock Runtime `POST /model/{modelId}/count-tokens` (with Mantle fallback when configured with a bearer token), and returns `null` on unsupported models or errors so callers fall back to character estimation.
- **`discoverModels?(signal?): Promise<DiscoveredModel[]>` (`SupportsModelDiscovery`)** — queries the provider's live inventory endpoint with the host's own credentials to supply entitlement-scoped lineup and metadata for catalog layer 2.
- **`decide?(params: DecisionParams): Promise<DecisionResult>`** — one System One decision call (`drivers/system-one.ts`): a shared `state` plus a question map keyed by caller ids (`noul` probability, `choice` over fixed options, `score` on an ordered rubric, `box` forwarded verbatim), answered in one non-streaming JSON response read by id. `opencode-go` posts to `api.systemone.base_url` with `Authorization: Bearer`, `User-Agent: bound`, and `x-opencode-session`; `github-copilot` posts to `${apiEndpoint}/v1/systemone` through the Copilot fetch wrapper. A decision-only backend reports `capabilities().modality === "decision"` and rejects `chat()` with an `LLMError`; a chat backend rejects `decide()` the same way.

**Decision modality.** `BackendCapabilities.modality`, `ResolvedCapabilities.modality`, and `hosts.models[].capabilities.modality` carry `"decision"` for System One routes (absent means `chat`). `opencode-go` keeps `type: "decision"` rows that publish `api.systemone` (input-only pricing, context tiers included); `github-copilot` keeps entries with `capabilities.type: "decisions"` or a `/v1/systemone`-only endpoint list (`CopilotRoute` `"systemone"`). `ModelRouter.listEligible()`, `findEligibleHostsByModel()`, and `resolveModel()` admit decision routes only for `CapabilityRequirements.modality: "decision"`; a chat caller naming a decision model (or the reverse) resolves to a `capability-mismatch` error and is never substituted onto another model. An omitted or `default` decision hint resolves `routing.model_roles.decision`. The `/api/status/models` picker feed drops decision routes, and `<stable-context>` tags them `modality="decision"`. `runDecision()` (`packages/agent/src/decision-inference.ts`) resolves, dispatches locally or through `createRelayBackend().decide()`, settles half-open trials, records a `turns` row with `tokens_out: 0` and input-only cost, and emits an `llm.decision.request` / `llm.decision.relay` span. On the relay, `inferenceRequestPayloadSchema.decision` carries `{ state, questions }` with empty `segments`; the executing host answers with one `stream_end` `done` chunk whose `decision` field holds the answers and whose `cost_usd` / `cost_breakdown` / `pricing_source` it priced locally.

### Message, Media, and Outcome Shapes

- **Roles (`LLMMessage.role`):** `"user" | "assistant" | "system" | "tool_call" | "tool_result" | "developer" | "cache"`. `{ role: "cache", content: "" }` is an in-band prompt-cache marker placed by the context pipeline; `developer` carries injected runtime context ([invariant #9](../invariants.md#9-llm-message-roles-diverge-between-layers)).
- **Content blocks (`ContentBlock`):** `text`, `tool_use`, `thinking` (carrying Anthropic/Bedrock `signature` and `redacted_data`, or OpenAI Responses `reasoning_encrypted_content` and deployment `reasoning_origin`), `image` (`base64` or `file_ref` over `image/jpeg | image/png | image/gif | image/webp`), and `document` (`base64` or `file_ref` with open IANA `media_type` and optional `text_representation`).
- **Image limits (`image-utils.ts`):** `PROVIDER_IMAGE_BASE64_MAX_BYTES` (`5 MiB` encoded), `PROVIDER_IMAGE_RAW_MAX_BYTES` (`3.75 MiB` raw), and `PROVIDER_REQUEST_IMAGE_BASE64_MAX_BYTES` (`4 MiB` aggregate inline base64 per request). `sniffImageMediaType` checks magic bytes when upstream MIME metadata disagrees with payload bytes. If a `file_ref` reaches the bridge unresolved, `ChatParams.resolveFileRef` hydrates it or emits an explicit `[Image unavailable: ...]` / document placeholder rather than dropping the part.
- **Errors vs refusals:** Transport and HTTP failures throw `LLMError` (`statusCode`, `retryAfterMs`, `resetsAt`). Model safety/policy declines normalize to `ModelDeclinedOutcome` (`vendor`, `category`, `raw_reason`, `substitutable`, optional `credit` token + minting `endpoint`): 200-shaped stops ride on `StreamChunk.done.declined` (`finish_reason: "content-filter"`), while HTTP 400 safety blocks (such as Gemini Interactions API blocks) throw `LLMRefusalError` so route health never penalizes a working endpoint for a content refusal.

---

## Backend Factory and Provider Drivers

**Source:** `packages/llm/src/backend-factory.ts`, `packages/llm/src/drivers/`

`createBackendFromConfig(config, logger?, fetch?, siteId?)` constructs an `LLMBackend` from one `BackendConfig` row. The closed `modelBackendSchema` (`packages/shared/src/config-schemas.ts`) accepts ten `provider` values; omitting `model` on any provider constructs a self-configuring namespace (`umans` is always a namespace and rejects `model`). Local runtimes such as Ollama, vLLM, or `llama.cpp` connect through `provider: "openai-compatible"` pointed at `<host>/v1`.

| Provider | Driver class | Underlying SDK / wire surface | Auth & notable mechanics |
|---|---|---|---|
| `anthropic` | `AnthropicDriver` | `@ai-sdk/anthropic` (`/v1/messages`, `/v1/models`) | `apiKey`. `requiresAdaptiveClaudeThinking()` upgrades `enabled` thinking to `{ type: "adaptive", display: "summarized" }` on Claude 4.7+ and 5.x+. Declares all three `fallbackSupport` flags (`server_side_auto`, `publishes_allowed_targets`, `supports_fallback_credit`). Supports `countTokens`. |
| `bedrock` | `BedrockDriver` (concrete) / `BedrockNamespaceDriver` (no `model`) | `@ai-sdk/amazon-bedrock` (Converse Stream; namespace also builds runtime `/openai/v1` Responses drivers) | `region` + optional `profile` (`AWS_BEARER_TOKEN_BEDROCK` -> `fromIni` -> node provider chain). `markAwsCredentialCacheStale()` (`aws-credential-cache.ts`) busts `@smithy/shared-ini-file-loader`'s memoized `filePromises` once on SIGHUP. `clampBedrockMaxOutputTokens()` caps Converse `maxTokens` at `127_999` (`128_000` is exclusive) and subtracts `budgetTokens` on Anthropic `enabled` thinking. `bedrock-reasoning-guards.ts` (`amazon.ergo-1.0`) maps disabled/`none` thinking to `"low"` and floors positive `max_tokens` at `4096`. `supports_fallback_credit: true`; Claude models support `countTokens`. |
| `bedrock-mantle` | `BedrockMantleDriver` (concrete) / `BedrockNamespaceDriver` (`mantle: true`, no `model`) | `@ai-sdk/openai` `.responses()` (`/openai/v1`) or `@ai-sdk/anthropic` (`/anthropic/v1`) over `bedrock-mantle.<region>.api.aws` | `region`, optional `profile`, and `providerMode` (`"openai_responses" \| "anthropic"`, inferred automatically on namespaces by joining Mantle `GET /v1/models` with `ListFoundationModels`). Signs every request via `createSigV4Fetch` (`aws4fetch`, service `"bedrock"`). Responses mode sets `store: false`, `promptCacheRetention: "24h"`, `reasoningSummary: null`, and up to four explicit `prompt_cache_breakpoint`s. `supports_fallback_credit: true`. |
| `openai-compatible`, `cerebras`, `zai` | `OpenAICompatibleDriver` | `@ai-sdk/openai-compatible` (`/chat/completions`, `/models`) | `apiKey`, `baseUrl` defaults (`http://localhost:8000`, `https://api.cerebras.ai/v1`, `https://api.z.ai/api/coding/paas/v4`), optional host-local `additionalHeaders`. Baseline capabilities set `vision: true`, `prompt_caching: false`, `extended_thinking: false`. Forwards `effort` as `reasoningEffort`; `zai` adds `tool_stream: true` when tools are present so tool arguments stream incrementally. |
| `opencode-go` | `OpenCodeGoDriver` | `@ai-sdk/openai-compatible` (`/chat/completions`), `@ai-sdk/anthropic` (`/messages`), `@ai-sdk/openai` (`/responses`) | `apiKey`, default `https://opencode.ai/zen/go/v1`. Routes each model to the protocol and `apiBaseUrl` published in `/models` (falling back to model-family selection on static entries). |
| `umans` | `UmansDriver` | `@ai-sdk/anthropic` (`/v1/messages`) | `apiKey` (namespace-only). Fetches `/v1/models/info`, `/v1/models`, and `/v1/usage`. Emits Anthropic cache breakpoints/usage, injects top-level `reasoning_effort` via a fetch wrapper (validated against per-model `reasoning.levels`), throttles streams with a per-account FIFO `Semaphore` sized from `/v1/usage` (default `3`), and surfaces future `boxed_until` timestamps as HTTP `429`. |
| `chatgpt-oauth` | `ChatGptOAuthDriver` | `@ai-sdk/openai` `.responses()` (Codex backend) | PKCE browser-flow token store (`<configDir>/chatgpt-auth.json` default). Calls Codex Responses with `store: false` and `promptCacheKey` + `session-id`/`thread-id` headers bound to `ChatParams.threadId`; omits `temperature`, `top_p`, and `max_output_tokens` (rejected by the Codex parameter allowlist). Implements `refreshAuth()`. |
| `github-copilot` | `GitHubCopilotDriver` | `@ai-sdk/anthropic` (`/v1/messages`), `@ai-sdk/openai` (`.responses` / `.chat`) | Device-flow token store (`<configDir>/copilot-auth.json` default). Discovers and host-validates the plan-specific API endpoint from account lookup, routes per model by `/models` `supported_endpoints` (name heuristic on miss), and resolves `model: "auto"` via `POST /auto` with `Copilot-Session-Token`. Implements `refreshAuth()` and `countTokens` (Messages leg). |

### OAuth Token Stores and Account Isolation

`resolveTokenStorePath(configDir, provider, explicit?)` (`packages/llm/src/token-store-path.ts`) resolves OAuth token files identically for `bound login` and `toRouterConfig`: absolute paths pass through, relative paths resolve against `configDir`, and omitted paths default to `<configDir>/chatgpt-auth.json` or `<configDir>/copilot-auth.json`. Because OAuth refresh rotates the refresh token, `backend-factory.ts` keys one `TokenManager` / `CopilotTokenManager` per resolved file path so expanded namespace models sharing a file share one refresh lineage. Both drivers receive `originDetail: config.id`, stamping `reasoning_origin` as `${siteId}:${provider}:${backendId}` so separate accounts on one host never replay each other's encrypted reasoning while siblings expanded from one namespace share an origin.

### Shared Driver Wrappers

`packages/llm/src/drivers/` factors cross-driver runtime behavior into shared helpers:

- **Request logging and TTFB deadlines (`fetch-logger.ts`, `drivers/shared.ts`):** `resolveProviderFetch` prefers a test/harness `fetch` override (`fetchByBackendId`) and otherwise wraps `globalThis.fetch` with `createLoggingFetch`. At `LOG_LEVEL=debug`, it logs structural request summaries (`bodyKind`, `bodySize`, `model`, `roleCounts`, `toolCount`, and up to `MAX_TOOL_NAMES = 10` tool names — never prompt text). When `connectTimeoutMs` is positive, it composes a headers-scoped `AbortController` via `AbortSignal.any` and clears the timer as soon as response headers arrive, leaving body streaming to the agent loop's per-chunk silence timeout.
- **Empty-completion retry and OTel metrics (`drivers/shared.ts`):** `runProviderStream` yields an initial `{ type: "heartbeat" }`, preserves the caller's OpenTelemetry context across generator startup (`bindAsyncIterable`), records `bound.llm.*` counters/histograms, and wraps streams in `withEmptyRetry` (`EMPTY_COMPLETION_MAX_RETRIES = 2`). A turn that finishes with `output_tokens === 0` and zero yielded content chunks is re-issued cleanly unless `signal` is aborted; once any text, thinking, or tool chunk streams out, `sawContent` latches so partial output is never duplicated.
- **Prompt-cache field recovery (`drivers/cache-field-recovery.ts`):** `withCacheFieldRecovery` catches HTTP `400`/`403` responses and local `@ai-sdk` `AI_InvalidArgumentError` / `AI_TypeValidationError` rejections naming a wire cache field (`prompt_cache_options.ttl`, `prompt_cache_options`, `prompt_cache_breakpoint`, `cache_control`, `cachepoint`). It retries once with the provider-advertised supported value (if valid) or with the field stripped, memoizing that decision in per-route `CacheFieldRecoveryState` so later turns skip the rejected field without tripping `RouteHealth`.
- **Encrypted-reasoning retry (`drivers/shared.ts`):** On OpenAI Responses surfaces, `withEncryptedReasoningRetry` catches `isEncryptedReasoningRejection` (`bridge/request-diagnostics.ts`) and re-runs once with `stripEncryptedReasoning: true` to recover from unstamped legacy or cross-deployment blobs.
- **Inline fallback-credit redemption (`drivers/credit-redemption.ts`, `fallback-credit.ts`):** `redeemFallbackCredit` streams the primary attempt while buffering chunks; if the stream ends in a 200-shaped refusal carrying a `fallback_credit_token` whose next fallback target is co-located on the same `executingEndpoint`, `planCreditRedemption` walks `continuation-body` -> `unchanged-plus-token` -> `drop-token` (or `server-side-fallback` on `server_side_auto` drivers) with preserved beta flags and unstripped thinking. Transient redemption errors retry up to 3 times (`cockatiel`); if billed server tools already executed in the refused attempt, it throws `ServerToolsRanRefusalError` rather than re-running them uncredited.
- **SDK warning routing (`ai-sdk-warning-hook.ts`):** `installAiSdkWarningHook(logger)` binds `globalThis.AI_SDK_LOG_WARNINGS` so AI SDK feature and compatibility warnings land in Bound's structured Pino log stream instead of raw `console.warn`.

---

## AI SDK Wire Bridge

**Source:** `packages/llm/src/bridge/` (`messages.ts`, `tools.ts`, `stream.ts`, `errors.ts`, `request-diagnostics.ts`)

All drivers convert between Bound's internal types and the Vercel AI SDK through `packages/llm/src/bridge/`:

- **Message projection (`toModelMessages` in `bridge/messages.ts`):**
  - *`developer` folding:* When `midConversationSystem: true` and the message sits immediately before an `assistant` turn or at the end of the array (without interrupting a `tool_call` -> `tool_result` pair), it emits a native `{ role: "system" }` `ModelMessage` (paired with `allowSystemInMessages: true` on `streamText`). Otherwise it wraps the text in `<system-context>` and merges into the adjacent `user` message — or emits a synthetic head/tail `user` turn discriminated positionally by whether `result` was empty when the `developer` batch began, preserving scheduler wakeups and avoiding assistant-prefill rejections on truncated windows.
  - *Tool pairing & cache markers:* Consecutive `tool_result` messages fold into one `role: "tool"` `ModelMessage` so a trailing `{ role: "cache" }` marker attaches to the combined tool message rather than getting orphaned. `cacheProvider` maps `{ role: "cache" }` to `providerOptions.bedrock.cachePoint`, `providerOptions.anthropic.cacheControl`, or `attachOpenAIPromptCacheBreakpoint` (walking backwards to the nearest markable `system`, `user` text part, or content-shaped `tool-result` item, capped at `MAX_OPENAI_MESSAGE_BREAKPOINTS = 3`). Anthropic and Bedrock system-prompt cache anchors are prepended at message index 0 by `buildCachedSystemMessage` (`drivers/system-cache.ts`) because `streamText({ system })` strips `providerOptions`.
  - *Wire-envelope tool sanitization:* `mapChunks` streams tool IDs and names into storage untouched (logging a warning only past `MAX_TOOL_USE_ID_LENGTH = 64`), preserving model-native ID formats on same-model turns. At the read boundary, `toModelMessages` rewrites IDs and names *only* when they violate the target `(provider, model)` `WireEnvelope` (`sanitizeToolUseId`, `sanitizeToolNameForEnvelope`), applying the identical deterministic transform across `tool_use` parts, `tool_result.tool_use_id`, `toolNameById`, and `toToolSet`:

    | Envelope | Used by | ID / name charset & cap | Reserved server-tool names |
    |---|---|---|---|
    | `ANTHROPIC_ENVELOPE` | `AnthropicDriver`, Claude on `BedrockDriver` / Mantle / Copilot / `umans` | `^[a-zA-Z0-9_-]+$`, 64 chars | None |
    | `BEDROCK_PERMISSIVE_ENVELOPE` | Non-Anthropic `BedrockDriver` Converse models | ID `[a-zA-Z0-9_.:-]`, name `[a-zA-Z0-9_-]`, 64 chars | None |
    | `PERMISSIVE_ENVELOPE` | `/chat/completions` drivers, `ChatGptOAuthDriver` | Unrestricted charset (`/(?!)/g`), 256 chars | None |
    | `OPENAI_RESPONSES_ENVELOPE` | Mantle, Bedrock Runtime, Copilot, and OpenCode Go `/responses` legs | Unrestricted charset, 256 chars | Suffixed `_fn`: `tool_search`, `shell`, `local_shell`, `apply_patch`, `computer` |

  - *Reasoning replay & tool-result media:* `reasoningProviderOptions` (`"bedrock" | "anthropic" | "openai" | null`) drops unsigned thinking blocks on Anthropic/Bedrock Claude targets and drops foreign-origin (`reasoning_origin !== reasoningOrigin`) or unencrypted thinking blocks on OpenAI/chat-completions targets so prior chains-of-thought neither 400 the turn nor bloat context. `toolResultMedia: "text-only"` replaces `tool_result` binary files with text placeholders on `@ai-sdk/openai-compatible` legs (which otherwise JSON-stringify base64 into the prompt). Finally, `guardPromptSchema` validates every emitted message against `modelMessageSchema`, replacing any malformed part with a warning placeholder.
- **Tool schemas (`toToolSet` in `bridge/tools.ts`):** Wraps `ToolDefinition.function.parameters` directly via AI SDK `jsonSchema()` with no Zod conversion.
- **Stream translation (`mapChunks` in `bridge/stream.ts`):** Maps `fullStream` parts to `StreamChunk`s. Accumulates `cacheWriteTokens` and per-TTL `cacheWriteSplit` (`ephemeral_<ttl>_input_tokens` on Anthropic, `cacheDetails` on Bedrock) across every `finish-step` in a multi-step turn; reads non-cached `inputTokenDetails.noCacheTokens` so `input_tokens`, `cache_read_tokens`, and `cache_write_tokens` remain disjoint ([AI SDK `inputTokens` gotcha](../gotchas.md#ai-sdk-inputtokens-is-the-summed-total-not-non-cached-input)); falls back to character estimation when text, reasoning, or tool-input bytes streamed with zero reported usage; deduplicates Mantle prefix-extending message items when `coalescePrefixItems: true`; throws HTTP 500 `LLMError` on mid-stream `finishReason === "error"`; and classifies 200-shaped refusals onto `done.declined`.
- **Error normalization (`mapError` in `bridge/errors.ts`):** Unwraps `RetryError.lastError`, extracts HTTP status codes, parses `Retry-After` headers and usage-limit reset times (rate-limit headers, JSON `resets_at`/`resets_in_seconds`, or quota message text) into `retryAfterMs` and `resetsAt`, promotes HTTP 400 Gemini Interactions safety blocks to `LLMRefusalError`, surfaces JSON `responseBody` error details, and — when a 2xx stream fails mid-body with no error body — appends a bounded 3-link `cause` summary (`MAX_CAUSE_DETAIL_CHARS = 400`) with `Value:` / `Text:` payload echoes stripped so `@bound/loop`'s `classifyRouteError` can distinguish socket drops (`transport`) from schema mismatches (`driver_bug`).

---

## Dynamic Catalog and Self-Configuration

**Source:** `packages/llm/src/catalog/`, `packages/llm/src/drivers/namespace-readiness.ts`, `packages/cli/src/commands/start/inference.ts`

Normative catalog rules, normalization grammar, and `R-MC*` requirements live in [`specs/2026-11-21-model-catalog.md`](specs/2026-11-21-model-catalog.md). In code, catalog resolution is split between pure merge/grouping functions in `@bound/llm` and side-effecting registration/advertisement passes in `@bound/cli`.

### Self-Configuring Namespaces (`BackendReadiness`)

Any backend entry configured without `model` constructs a namespace placeholder exposing `readiness` (`NamespaceLineupReadiness` across Anthropic, Bedrock, Bedrock Mantle, OpenAI-compatible/Cerebras/z.AI, OpenCode Go, ChatGPT OAuth, and GitHub Copilot; `UmansReadiness` on `umans`). At router construction, `ModelRouter` seeds every unready backend ID into `notReady`, excluding it from `listBackends()`, `listEligible()`, and `hosts.models` while `resolveModel()` returns retryable `transient-unavailable`.
While any placeholder's discovery is still unsettled (`ModelRouter.listPendingLineupIds()`), the local inventory is partial, so `resolveModel()` reports a model found nowhere — and a hard pin on a route nobody advertises — as `transient-unavailable` rather than `unknown-model` (#667). A thread replayed at startup waits for discovery instead of receiving a decommissioned alert, and the scheduler validator does not park a task on a model the lineup is about to register. Discovery settles (`BackendReadiness.isSettled()`) when the first lineup fetch attempt finishes — registered, failed, or empty — or when `LINEUP_SETTLE_GRACE_MS` (30s) passes after `start()` with that fetch still in flight. A provider whose fetch keeps failing therefore keeps retrying in the background without deferring verdicts: once every placeholder has settled, a still-missing model resolves `unknown-model` as before. Catalog-gated static backends (R-MC4) carry no `readiness` and never hold this state open.

`wireBackendReadiness()` (`packages/cli/src/commands/start/inference.ts`, invoked at startup and after SIGHUP) binds a `ModelRegistrar` to the live `appContext.config.modelBackends` and `modelRouter` and calls `readiness.start(registrar)`. Failed or empty lineup fetches retry with capped exponential backoff (`1s` base, `60s` cap) and abort cleanly on `dispose()`. When the lineup lands, `registrar.register(providerId, models)` executes synchronously:

1. Replaces this namespace's prior expanded rows in `appContext.config.modelBackends.backends` (cloning shared credentials/endpoints and propagating namespace-level request controls and `model_overrides` price/capability pins; missing price components stay omitted rather than defaulting to `0`).
2. Translates the expanded rows through `toRouterConfig()` ([invariant #17](../invariants.md#17-shared-config-to-router-hand-off)) and registers each concrete per-model `LLMBackend` on `ModelRouter` via `addDynamicBackend(..., ownerNamespaceId)` + `clearNotReady()`. Expanded IDs take the form `${namespaceId}-${providerModelId}` (or bare model IDs on `umans`).
3. Redirects `defaultId` (`redirectDefault`) if `model_backends.default` pointed at the namespace placeholder, removes the placeholder (`removeBackend`), caches per-model `DiscoveredModel` and `callableId` records so catalog passes do not re-hit N control-plane endpoints, advertises immediately, and schedules the coalesced catalog pass.

On `BedrockNamespaceDriver` (`drivers/bedrock-namespace.ts`), `selectBedrockLineup` (`catalog/bedrock-lineup.ts`) keeps `ACTIVE` text-in/text-only-out models advertising `openAiResponses` or `converse.streaming`. Models callable `ON_DEMAND` use their bare ID; `INFERENCE_PROFILE`-only models select a covering `SYSTEM_DEFINED` profile matching `cross_region` (default `"global"`, falling back to geo scope) and carry it as runtime-only `callableId`, leaving backend IDs, `providerModelId`, grouping, and `model_overrides` keys on the bare foundation-model ID.

### Metadata Merge, `ModelsDevCache`, and Readiness Gating

`resolveCatalog()` (`catalog/resolve-catalog.ts`) is pure and runs in two passes: Pass 1 collects canonical keys confirmed by `model_aliases` or local `logical_model` pins across all local backends, and Pass 2 runs `resolveModelMetadata()` + `resolveLogicalModel()` per backend:

- **Logical-model grouping (`resolve-grouping.ts`):** `synced model_aliases` (including explicit `null` to keep a backend ungrouped) > local config `logical_model` > structural `normalizeModelKey(provider, providerModelId)` when the provider is a recognized namespace and the normalized key matches `models.dev` or a Pass-1 confirmed key; otherwise `logical_model: null` (`unassigned`).
- **`ModelsDevCache` (`catalog/models-dev-cache.ts`):** Host-local disk snapshot (`models-dev-cache.json` beside the SQLite DB, never synced), refreshed every 24h via conditional ETag requests. Startup loads the disk cache and fires a detached refresh (`modelsDevRefresh`) that never blocks boot. `lookupModelsDevScoped(index, provider, providerModelId, callableId?)` probes four keys from most to least specific: exact `(namespace, callableId ?? providerModelId)` (preserving distinct pricing between Bedrock `global.` and regional profiles), provider-scoped canonical key, cross-provider canonical key, and — for Bedrock-style providers only — launch-day aggregator aliases (`openrouter`, `vercel`, `kilo`) stripped to capabilities and token limits only.
- **Per-field precedence (`resolve-metadata.ts`):** `config > provider > models_dev` for capabilities, context/output limits, `vendor`, `allowed_fallback_models`, and each pricing component independently (including context-size `tiers`). `display_name` merges `config > models_dev > provider > providerModelId (driver_default)` so model names stay uniform across providers.
- **Coalesced `resolveGateApplyAdvertise()` (`inference.ts`):** Serialized per router by `createCoalescedPass` across boot, namespace expansion, SIGHUP reload, and `models.dev` updates:
  1. `gateUnreadyBackends()` marks any backend lacking a resolved `max_context` across all three layers `notReady` (`markNotReady`) with a logged `configGap`, and clears `notReady` (`clearNotReady`) if a later `models.dev` refresh supplies the missing window.
  2. `modelRouter.applyResolvedCatalog()` writes resolved `max_context`, non-overridden `vision`/`extended_thinking`, `max_output_tokens` (capping non-config values at `MAX_OUTPUT_CONTEXT_FRACTION = 0.25` of `max_context` so output reservations cannot starve prompt budget), catalog `resolvedPricing`, and `resolvedReasoning` onto ready router entries.
  3. `advertiseLocalModels()` writes the ready `HostModelEntry[]` snapshot to `hosts.models`.

---

## ModelRouter and Local Route Health

**Source:** `packages/llm/src/model-router.ts`, `packages/llm/src/route-health.ts`

`ModelRouter` (built via `createModelRouter(config, options?)`) is a flat host-local registry of one route per local backend `id`. It does not pool backends under duplicate IDs and does not query SQLite or remote peers. Each registered backend carries two distinct identities when `siteId` is supplied:

- **`RouteId` (`${siteId}:${provider}:${backendId}`):** Routing, health, thread-stickiness, drain, and `turns.route_id` provenance identity.
- **`reasoningOrigin` (`${siteId}:${provider}[:${detail}]`):** Deployment mint-provenance stamp for encrypted reasoning blocks.

### Router Responsibilities

- **Lookup and bootstrap default:** `tryGetBackend(id)`, `getBackend(id?)`, `listBackends()` (ready backends with effective capabilities = driver baseline merged with config `capabilities` + applied catalog), `listAllBackendIds()` (includes `notReady` so catalog refreshes re-examine gated static rows), and `listEligible(requirements?)` (ready, non-backoff backends matching `CapabilityRequirements`). An empty `backends` array constructs a valid hub-only router (`defaultId = ""`). If `config.default` names an unexpanded `<namespaceId>-<model>` ID, `buildRouterState` matches the longest-prefix namespace owner (`findNamespacePrefixOwner`), holds the namespace placeholder as `defaultId` while `notReady`, and switches to `pendingDefault.id` once `addDynamicBackend` registers it.
- **Local hint matching:** `resolveLocalBackendIdForHint(hint)` returns an exact ready backend ID first, otherwise the ready local backend whose `logicalModel` (`config.logicalModel ?? normalizeModelKey(provider, model).key`) matches `hint`, sorting routes in backoff behind available siblings and breaking ties lexically. `listLocalBackendIdsForHint(hint)` returns all ready local siblings serving that logical model.
- **Request-control derivation:**
  - `getThinkingConfig(id)` returns explicit config (`true` -> `{ type: "enabled", budget_tokens: 10000 }`, `{ type: "tool" }` -> `{ type: "disabled" }`, `{ type: "adaptive", display ?? "summarized" }`, or `{ type: "enabled", budget_tokens }`), and when unset derives from catalog `resolvedReasoning` (`supported: false` -> `disabled`, `adaptive: true` -> `adaptive`, else `enabled`).
  - `getEffort(id, requested?)` suppresses effort when `usesThinkingTool(id)` is true or when catalog metadata marks `supported: false` without explicit `config.thinking`, and clamps `requested ?? config.effort` onto `resolvedReasoning.effort_values` via `clampEffortToLadder`. `getAdvertisedReasoning(id)` publishes `{ supported, effort_values? }` onto `hosts.models` so remote callers apply the same gate before relaying.
  - `getCacheTtl(id)` returns explicit `config.cacheTtl`, defaulting to `"5m"` whenever `effectiveCaps.prompt_caching === true` so caching-capable backends anchor their system prefix without requiring manual per-backend `cache_ttl` config.
  - `getMaxOutputTokens(id)`, `getSystemPromptSuffix(id)`, `getCacheWarmConfig(id)`, and `getResolvedPricing(id)` expose per-backend execution and cost metadata.
- **Zero-blackout `reload(config)`:** Rebuilds router state atomically on SIGHUP or post-OAuth login, disposes superseded `readiness` handles first so stale fetches cannot register into the live router, carries previously expanded `dynamicOwners` (`carriedDynamic`) forward while their replacement namespace placeholder warms up (dropping any stale IDs once `removeBackend(namespaceId)` completes), and resets `RouteHealth`.

### Per-Host `RouteHealth`

`RouteHealth` (`route-health.ts`) tracks transient failure state per local `backendId` (1:1 with `RouteId`) in memory only — never replicated through `change_log` ([invariant #3](../invariants.md#3-durable-work-and-relay-telemetry-are-local-only)):

```text
healthy  --recordFailure()-->  backoff  --(clock >= next_trial_at)-->  half_open
   ^                              ^                                        |
   +------- recordSuccess() ------+------------ recordFailure() -----------+
```

- **Backoff schedule:** `recordRouteFailure(id, { errorKind, retryAfterMs? })` increments `consecutive_failures` and sets `next_trial_at = now + waitMs`, where `waitMs` is `retryAfterMs` when supplied on `errorKind === "rate_limit"`, `BACKOFF_CAP_MS` (4h) on `errorKind === "model_unavailable"`, and `computeBackoffMs(n) = min(30s * 2^(n - 1), 4h)` otherwise. `RouteErrorKind` classifies `rate_limit`, `auth`, `payload_too_large` (request-scoped 413, never recorded against health), `model_unavailable`, `driver_bug`, `server`, `transport`, and `unknown`.
- **Route-level model unavailability:** `isModelRouteUnavailableError()` (`model-route-unavailable.ts`) matches a provider rejection that is deterministic for one (route, model) pair while the same logical model may work on another route: Bedrock/Mantle's `ValidationException` "data retention mode '<x>' is not available for this model", raised when the account/project retention policy does not permit the model. `@bound/loop`'s `classifyRouteError` checks it before the status partition and returns `model_unavailable`, so the agent loop, the relay executor, and `/v1/responses` fail the same request over to the next route for the logical model, cool the failed route down for the backoff ceiling, and raise no driver-bug advisory. Bound never sends or changes a retention mode. Mantle discovery drops `/v1/models` rows marked `status: "unavailable"` (`parseMantleModelsList`), so an account that cannot serve a model never advertises that route; the request-time classification covers models whose listing does not mark them.
- **Half-open trials without synthetic pings:** Once `clock() >= next_trial_at`, `getState()` promotes the route to `half_open` (`isRateLimited()` returns `false`, while `isHealthyForSticky()` remains `false` so warm sticky threads stay on their working route). `canTrialRoute(id, { coldOrNewThread, claim })` admits at most one concurrent real turn per host from a cold/new thread: listing and validation callers probe with `claim: false`, while inference dispatch claims `trial_in_flight = true` and must settle the claim via `recordRouteSuccess(id)` (restores `healthy`), `recordRouteFailure(id, ...)` (doubles backoff up to `4h`), or `releaseRouteTrial(id)` on neutral exits (abort/cancel or model refusal).
- **Diagnostics and snapshots:** `getEarliestCapableRecovery(requirements?)` returns the earliest `next_trial_at` across backing-off capable routes for `transient-unavailable` responses. `getRouteHealthSnapshot()` reports `{ route_id, status, next_trial_in_ms }` without claiming trials, backing `route_health` relay queries and the Settings > Models UI.

---

## Higher-Layer Resolution and Daemon Wiring

Callers in `@bound/agent` never call `router.getDefault()` to route a turn. Instead, `resolveModel()` (`packages/agent/src/model-resolution.ts`) combines local `ModelRouter` state with synced cluster tables (`hosts.models`, `cluster_config['routing.model_roles']`, `model_routing_rules`, `route_drains`, and `turns`):

- **Default, role, and candidate resolution:** Omitted or `"default"` hints resolve through `routing.model_roles.default` first, falling back to `model_backends.default` only when the cluster role is unset (or to any live remote model on backendless hubs). Other role/alias names in `routing.model_roles` resolve after literal backend/advertised ID checks. Eligible local routes and fresh (`<= 5m`) remote `hosts.models` routes pool under one logical model: a route in `backoff` or `route_drains` falls through to healthy local siblings or remote peers for the *same* logical model rather than shadowing them. Backoff applies to remote routes too: when a relayed attempt fails before delivering output, the loop host records the failure against each remote route key it dispatched to in its own `RouteHealth`, so later resolutions on that host demote the cooling remote route instead of spending another first-token deadline on it; while `logical_model@RouteId` pins bypass stickiness and failover.
- **Runtime effort resolution (`packages/agent/src/effort-resolution.ts`):** Resolved on the *executing* host (locally in `resolveModel()` or on the serving peer in `RelayProcessor.executeInference`) in precedence order: explicit invocation (`aux` / Yard `infer()`) > `cluster_config['routing.model_efforts'][logicalModel]` > `cluster_config['routing.default_effort']` > static backend `effort`, then gated and clamped by `modelRouter.getEffort()`. Only explicit invocation effort crosses the relay wire.
- **Relay execution boundary:** When `resolveModel()` returns `{ kind: "remote" }`, `RelayProcessor.executeInference` resolves the target backend locally and omits `ChatParams.model` ([invariant #11](../invariants.md#11-model-alias-passthrough)) so the driver uses its own provider-callable ID, computes authoritative turn cost via `resolveTurnCost` (config override > provider cost > `modelRouter.getResolvedPricing()`), and stamps `cost_usd`, `cost_breakdown`, and `pricing_source` onto the terminal `done` chunk.

For the full loop retry, reconnect-wait, usage-limit parking, refusal-fallback, and segmented delegation mechanics, see [Agent System — Model Resolution, Relay, and Delegation](agent-system.md#model-resolution-relay-and-delegation).
