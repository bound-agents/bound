# Inference Backends

LLM driver shims and model routing — the `@bound/llm` package.

---

## @bound/llm

The LLM package provides a unified streaming interface over multiple model providers. All drivers implement the same `LLMBackend` interface, and a `ModelRouter` selects the appropriate driver at call time.

### Core Types

**Source:** `packages/llm/src/types.ts`

#### LLMBackend

```typescript
interface LLMBackend {
  chat(params: ChatParams): AsyncIterable<StreamChunk>;
  capabilities(): BackendCapabilities;
}
```

Every driver is an `LLMBackend`. `chat` returns an async iterable so callers can process tokens as they arrive without buffering the entire response.

#### ChatParams

```typescript
interface ChatParams {
  model?: string;
  messages: LLMMessage[];
  tools?: ToolDefinition[];
  max_tokens?: number;
  temperature?: number;
  system?: string;
  system_suffix?: string;
  cache_breakpoints?: number[];
  cache_ttl?: "5m" | "1h";
  thinking?: { type: "enabled"; budget_tokens: number };
  signal?: AbortSignal;
}
```

`model` is optional; if omitted, the driver uses the model from its constructor config. `system_suffix` carries varying system context placed AFTER the cached system prefix — when `cache_breakpoints` is set, it is sent as a separate uncached system block so it does not bust the prompt cache; otherwise it is appended to `system`. `cache_breakpoints` is an array of message indices at which to insert Anthropic prompt caching markers — ignored by drivers that do not support prompt caching. `cache_ttl` selects the cache-tier requested at the breakpoint; it is forwarded by `ai-sdk-bridge.toModelMessages` as `ttl` on the `cachePoint` (Bedrock) or `cache_control` (Anthropic) attribute. Bedrock `"1h"` is supported only on Claude Opus 4.5+, Sonnet 4.5+, and Haiku 4.5+; setting `"1h"` on an unsupported model falls back to default. `thinking` enables extended thinking (Anthropic / Bedrock produce reasoning content blocks; other backends silently ignore it). `signal` is an optional `AbortSignal`; all four drivers accept it and will abort the in-progress stream when it fires.

#### LLMMessage

```typescript
type LLMMessage = {
  role: "user" | "assistant" | "system" | "tool_call" | "tool_result";
  content: string | ContentBlock[];
  tool_use_id?: string;   // set on tool_result messages
  model_id?: string;
  host_origin?: string;
};
```

`tool_call` and `tool_result` are Bound-internal roles that each driver translates into its provider's native representation before sending the request.

The shared bridge `packages/llm/src/ai-sdk-bridge.ts` (`toModelMessages`, `mapChunks`) is the single hand-off point from the Bound message shape to the AI SDK / provider message shapes. It exports `sanitizeToolUseId(id)` — `[a-zA-Z0-9_-]` charset rewrite followed by `slice(0, MAX_TOOL_USE_ID_LENGTH)` (64) — and re-uses `sanitizeToolName(name)` from `stream-utils.ts` (`[a-zA-Z0-9_-]{1,64}` with `unknown` empty fallback). Both are deterministic and idempotent so pairing between a `tool_use` and its `tool_result` is preserved across rewrites. The safe charset+length envelope is a strict subset of every supported provider's accepted shape, so the rewrite is lossless on the wire and avoids per-provider branching.

Sanitization runs at two layers, both belt-and-suspenders for different reasons:

1. **Streaming boundary** (`mapChunks`): `tool-input-start` / `-delta` / `-end` events sanitize id and name before yielding the matching `StreamChunk`s, so fresh tool calls land in the DB already wire-legal. A warn log fires only when length truncation occurred (`sanitized.length < input.length`); charset-only diffs stay silent because they're expected steady state for AI SDK fallback ids.
2. **Read boundary** (`toModelMessages`): same sanitization re-applied at all four tool_use sites — assistant `tool_call`-role tool_use parts, inline assistant content tool_use parts, `tool_result.tool_use_id`, and the `toolNameById` lookup index (keys + values, so tool_result resolution returns the sanitized name). On freshly-sanitized data this is an idempotent no-op; the real value is recovery — already-poisoned historical rows self-heal on next assembly without manual DB surgery.

Two pathologies have been observed in production driving these layers:
- **Charset (Kimi/Moonshot fallback ids)**: `tool_use.id` values persist in the `messages` table and survive provider switches. A thread that accumulated ids under the OpenAI-compatible path (where the AI SDK synthesizes ids of the shape `functions.<name>:<index>` when the upstream emits no explicit id) must remain routable to a stricter provider (Anthropic enforces `^[a-zA-Z0-9_-]+$` and rejects the entire request otherwise).
- **Length+charset (Kimi/Moonshot template-token leakage, thread `81bd5e8d` 2026-05-21)**: the same path occasionally streams Moonshot's own `<|tool_call_argument_begin|>` template token mid-stream as plain text, which the AI SDK collapses into a 200+ char synthesized `tool_use.id` and `tool_use.name`. The next turn fails with 6 simultaneous Bedrock validation errors (`length less than or equal to 64`, `must satisfy regular expression pattern`) on both the `toolUse` and the matching `toolResult`. The read-boundary layer recovers such threads without manual intervention.

When adding a new id-bearing or name-bearing field at the bridge boundary, route it through `sanitizeToolUseId` / `sanitizeToolName`.

#### ContentBlock

```typescript
type ContentBlock =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | { type: "image"; source: ImageSource; description?: string }
  | { type: "document"; source: ImageSource; text_representation: string; title?: string };
```

#### ImageSource

```typescript
type ImageSource =
  | { type: "base64"; media_type: "image/jpeg" | "image/png" | "image/gif" | "image/webp"; data: string }
  | { type: "file_ref"; file_id: string };
```

`base64` is used for inline images under 1 MB. `file_ref` is used when an image is stored in the `files` table (at or above 1 MB), referencing it by its file ID rather than embedding the data directly. The context assembly pipeline substitutes unsupported blocks when `ContextParams.targetCapabilities` is set: image blocks become `[Image: description]` text annotations for non-vision backends, and document blocks always become their `text_representation` regardless of backend.

#### StreamChunk

All drivers emit the same discriminated union:

```typescript
type StreamChunk =
  | { type: "text";           content: string }
  | { type: "thinking";       content: string }
  | { type: "tool_use_start"; id: string; name: string }
  | { type: "tool_use_args";  id: string; partial_json: string }
  | { type: "tool_use_end";   id: string }
  | { type: "done"; usage: {
      input_tokens: number;
      output_tokens: number;
      cache_write_tokens: number | null;
      cache_read_tokens: number | null;
      estimated: boolean;
    }}
  | { type: "error"; error: string };
```

A complete tool call sequence is: `tool_use_start` -> one or more `tool_use_args` -> `tool_use_end`. The stream always terminates with `done`.

`cache_write_tokens` and `cache_read_tokens` are only populated by the AnthropicDriver and BedrockDriver when prompt caching is active; other drivers set them to `null`. `estimated: true` indicates the values were estimated rather than returned directly by the API.

#### BackendCapabilities

```typescript
interface BackendCapabilities {
  streaming: boolean;
  tool_use: boolean;
  system_prompt: boolean;
  prompt_caching: boolean;
  vision: boolean;
  extended_thinking: boolean;
  max_context: number;
}
```

Used by callers to determine which features are available before constructing a request.

#### LLMError

```typescript
class LLMError extends Error {
  constructor(
    message: string,
    public provider: string,
    public statusCode?: number,
    public originalError?: Error,
    public retryAfterMs?: number,
  )
}
```

All drivers throw `LLMError` on connection failures and non-2xx HTTP responses. `retryAfterMs` is populated by `checkHttpError` in `error-utils.ts`, which parses the `Retry-After` header on 429 and 529 responses (converting seconds to milliseconds, defaulting to 60 000 ms if the header is absent or non-numeric). The agent loop passes this value to `modelRouter.recordRouteFailure()` when failing over to another route. `mapError` in `bridge/errors.ts` also parses usage-limit reset times (`x-ratelimit-reset-*` and `anthropic-ratelimit-*-reset` headers, a `resets_at` / `resets_in_seconds` body field, or a "reset at <time>" message) into `LLMError.resetsAt`, appends the reset instant to the message, and uses it as `retryAfterMs` when no `Retry-After` was sent.

When the AI SDK fails while reading a 2xx body (`APICallError("Failed to process successful response", statusCode: 200)`), there is no response body to quote. `mapError` instead appends a bounded summary of the error's `cause` chain (up to three links, `code-or-name: message`), e.g. `Failed to process successful response — ECONNRESET: socket hang up`. The payload embedded in `TypeValidationError` / `JSONParseError` messages (`Value: …` / `Text: …`) is stripped. `classifyRouteError` in `@bound/loop` classifies a 2xx failure as `transport` when the message or cause chain shows a dropped socket or a terminated stream (`ECONNRESET`, `EPIPE`, `UND_ERR_SOCKET`, `terminated`, `Premature close`, `fetch failed`, `AbortError`). Any other 2xx failure, such as a schema or parse error, stays `driver_bug`.

---

### OllamaDriver

**Source:** `packages/llm/src/ollama-driver.ts`

Targets a locally running Ollama instance. Streams responses over NDJSON: the response body is read line-by-line, and each line is parsed as a separate JSON object.

```typescript
const driver = new OllamaDriver({
  baseUrl: "http://localhost:11434",  // default if using createModelRouter
  model: "llama3.2",
  contextWindow: 4096,
});
```

**Protocol details:**
- POST to `<baseUrl>/api/chat` with `stream: true`.
- Each line in the response body is a complete `OllamaStreamResponse` JSON object.
- The final object has `done: true` and carries `prompt_eval_count` / `eval_count` for token usage.
- Tool calls arrive in a single non-streaming chunk on the `message.tool_calls` array; the driver synthesises the `tool_use_start` / `tool_use_args` / `tool_use_end` sequence from them.

**Capabilities:** streaming, tool use, system prompt, extended thinking. No prompt caching or vision.

---

### AnthropicDriver

**Source:** `packages/llm/src/anthropic-driver.ts`

Targets the Anthropic Messages API at `https://api.anthropic.com/v1/messages`. Streams responses over SSE (Server-Sent Events).

```typescript
const driver = new AnthropicDriver({
  apiKey: process.env.ANTHROPIC_API_KEY!,
  model: "claude-opus-4-5",
  contextWindow: 200000,
});
```

**Protocol details:**
- POST to `https://api.anthropic.com/v1/messages` with `stream: true`.
- Headers: `x-api-key`, `anthropic-version: 2023-06-01`.
- Each SSE line prefixed with `data: ` carries an `AnthropicStreamEvent`. Relevant event types:
  - `content_block_start` with `content_block.type === "tool_use"` — emits `tool_use_start`.
  - `content_block_delta` with `delta.type === "text_delta"` — emits `text`.
  - `content_block_delta` with `delta.type === "input_json_delta"` — accumulates partial tool arguments.
  - `content_block_stop` — if a tool was in progress, emits `tool_use_args` with the accumulated JSON, then `tool_use_end`.
  - `message_stop` — emits `done`.

**Prompt caching:** When `cache_breakpoints` is set in `ChatParams`, the driver attaches `cache_control: { type: "ephemeral" }` to the messages at those indices before sending the request. This instructs Anthropic's API to cache the KV state up to those points.

**Capabilities:** streaming, tool use, system prompt, prompt caching, vision, extended thinking.

---

### BedrockDriver

**Source:** `packages/llm/src/bedrock-driver.ts`

Targets the AWS Bedrock Converse Stream API. Uses the `@aws-sdk/client-bedrock-runtime` SDK's `ConverseStreamCommand`, so the standard AWS credential chain (env vars, shared config, instance profile, etc.) applies. An optional `profile` config selects a named credentials profile.

```typescript
const driver = new BedrockDriver({
  region: "us-east-1",
  model: "anthropic.claude-opus-4-5-20251101-v1:0",
  contextWindow: 200000,
});
```

**Protocol details:**
- Uses `BedrockRuntimeClient.send(new ConverseStreamCommand(...))`; the SDK handles SigV4 signing, endpoint construction, and event-stream framing. The driver iterates the SDK's async event iterator directly.
- Events are delivered as discriminated objects with camelCase keys: `contentBlockStart` (may carry `start.toolUse`), `contentBlockDelta` (`delta.text`, `delta.toolUse.input`, or `delta.thinking.text`), `contentBlockStop`, and `metadata`.
- Token usage is reported on the `metadata` event, including `cacheWriteInputTokens` / `cacheReadInputTokens` when prompt caching is active.
- Tool ids and names are sanitised at the shared AI SDK bridge (see "Shared bridge" above for both layers and the recovery semantics) — not in the driver itself.
- `clampBedrockMaxOutputTokens` bounds the Converse `inferenceConfig.maxTokens`. Bedrock treats a 128000-token output limit as exclusive (127999 succeeds, 128000 returns HTTP 400), so a request at that limit is sent as 127999. For Anthropic `enabled` thinking, `@ai-sdk/amazon-bedrock` sends `maxTokens = maxOutputTokens + budgetTokens`; the driver lowers the visible-output share so the sum stays at or under the ceiling.

**Capabilities:** streaming, tool use, system prompt, prompt caching, vision, extended thinking.

---

### OpenAICompatibleDriver

**Source:** `packages/llm/src/openai-driver.ts`

Targets any endpoint that speaks the OpenAI Chat Completions API. Suitable for OpenAI itself, Azure OpenAI, vLLM, and other compatible servers.

```typescript
const driver = new OpenAICompatibleDriver({
  baseUrl: "https://api.openai.com/v1",
  apiKey: process.env.OPENAI_API_KEY!,
  model: "gpt-4o",
  contextWindow: 128000,
});
```

**Protocol details:**
- POST to `<baseUrl>/chat/completions` with `stream: true` and `Authorization: Bearer <apiKey>`.
- Streams SSE. The sentinel `data: [DONE]` terminates the stream.
- Tool calls stream incrementally: each chunk may carry a `tool_calls` array with a `function.arguments` fragment. The driver maintains a per-index state map and emits `tool_use_start` on the first chunk for a given tool index, `tool_use_args` for each argument fragment, and `tool_use_end` when the stream finishes (detected via `finish_reason`).

**Capabilities:** streaming, tool use, system prompt, extended thinking. No prompt caching or vision.

---

### ModelRouter

**Source:** `packages/llm/src/model-router.ts`

`ModelRouter` holds a registry of named backends and routes `chat` calls to the right one. It is constructed from a `ModelBackendsConfig` using `createModelRouter`.

#### Configuration

```typescript
interface BackendConfig {
  id: string;
  provider: string;  // "anthropic" | "bedrock" | "bedrock-mantle" | "openai-compatible" | "cerebras" | "zai" | "opencode-go" | "umans" | "chatgpt-oauth" | "github-copilot"
  providerMode?: "anthropic" | "openai_responses";  // required for bedrock-mantle
  model: string;
  baseUrl?: string;
  contextWindow?: number;
  [key: string]: unknown;  // provider-specific fields (apiKey, region, profile,
                           //   pricePerMInput, thinking, and an optional
                           //   `capabilities: Partial<BackendCapabilities>` that merges
                           //   over driver-reported capabilities)
}

interface ModelBackendsConfig {
  backends: BackendConfig[];
  default: string;  // must match one of the ids in backends
}
```

Provider-specific extra fields:

| Provider | Required extra fields | Optional extra fields |
|---|---|---|
| `anthropic` | `apiKey` | `contextWindow` (default 200 000) |
| `bedrock` | `region` | `profile`, `contextWindow` (default 200 000) |
| `bedrock-mantle` | `region`, `providerMode` | `profile`, `baseUrl`, `contextWindow` (default 272 000). `providerMode: "openai_responses"` routes to `/openai/v1/responses`; `"anthropic"` routes to `/anthropic/v1/messages`. Both use SigV4. |
| `openai-compatible` | `apiKey` | `baseUrl` (default `http://localhost:8000`), `contextWindow` (default 8 192) |
| `cerebras` | `apiKey` | `baseUrl` (default `https://api.cerebras.ai/v1`), `contextWindow` (default 128 000) |
| `zai` | `apiKey` | `baseUrl` (default `https://api.z.ai/api/coding/paas/v4`), `contextWindow` (default 128 000) |
| `umans` | `apiKey` | `baseUrl` (default `https://api.code.umans.ai`) — **no** `model`/`contextWindow`/pricing (self-configuring) |
| `chatgpt-oauth` | — (browser-flow token store) | `tokenStorePath` (default `<configDir>/chatgpt-auth.json`). No `apiKey`; no `model` means a self-configuring namespace over the Codex `/models` inventory. |
| `github-copilot` | — (device-flow token store) | `tokenStorePath` (default `<configDir>/copilot-auth.json`), `contextWindow` (default 128 000). No `apiKey`; the plan-specific API endpoint is discovered and host-validated from the account lookup. Each model is routed to Anthropic Messages, OpenAI Responses, or chat completions by its catalog `supported_endpoints` (name heuristic on catalog miss); `model: "auto"` resolves a per-request session. |

`cerebras` and `zai` are thin wrappers that delegate to `OpenAICompatibleDriver` with provider-specific defaults. A `zai` request that carries tools also sets `tool_stream: true`, because z.AI otherwise sends each tool call's arguments as one finished delta and the live tool-input preview (`tool_use_args` stream chunks) has nothing to show until the call completes. Anthropic tool calls stream incrementally without extra configuration: `@ai-sdk/anthropic` sets `eager_input_streaming` on every tool in a streaming request.

OAuth token stores: `resolveTokenStorePath(configDir, provider, explicit?)` (`packages/llm/src/token-store-path.ts`) is the one resolver for `chatgpt-oauth` / `github-copilot` store files. `bound login --token-store-path` (writer) and `toRouterConfig(raw, configDir)` (reader) both call it, so an absolute path is used as-is, a relative path resolves against `configDir`, and an omitted one becomes `<configDir>/chatgpt-auth.json` or `<configDir>/copilot-auth.json`. The factory keys one token manager per resolved path, so backends sharing a file share one refresh-token lineage, and backends on different files are independent accounts. The factory passes `originDetail: config.id` to both drivers, giving `reasoning_origin` the form `${siteId}:${provider}:${backendId}`; two accounts on one host mint distinct origins, while a namespace's expanded per-model backends inherit the namespace id and share one.

#### umans — self-configuring backend (`readiness` seam)

`umans` is the first implementer of the optional, provider-neutral
`LLMBackend.readiness` contract (`{ isReady(); start(registrar); dispose() }`)
plus the `ModelDescriptor` / `ModelRegistrar` types — all optional, so the five
existing drivers omit them and behave synchronously as before.

A umans config entry constructs ONE not-ready **namespace** placeholder under
its config `id`. The router holds a generic `notReady: Set<string>` (parallel to
`rateLimits`) seeded from any backend exposing `readiness`; not-ready ids are
excluded from `listEligible`/`listBackends` and `resolveModel` defers to them as
`transient-unavailable`. The CLI-layer helper `wireBackendReadiness`
(`packages/cli/src/commands/start/inference.ts`, called at startup and from the
SIGHUP handler) calls `readiness.start(registrar)` with a registrar bound to the
live shared config + router. The driver background-fetches `/v1/models/info` +
`/v1/models` + `/v1/usage` (with retry/backoff, AbortController-cancellable on
`dispose()`), derives the full lineup, then calls
`registrar.register(...)`. The registrar appends one snake_case pricing row per
model id to the shared config array (the source `calculateTurnCost` reads),
then uses the **provider-agnostic** router primitives
`addDynamicBackend`/`clearNotReady`/`removeBackend`/`redirectDefault` to make the
N model ids selectable and drop the placeholder, then re-advertises. The router
itself never writes `appContext.config` (package boundary: `@bound/llm` has no
`@bound/core` dependency). `reload()` disposes superseded readiness handles before
reassigning so a late fetch can't register into the live router.

The driver is routed through umans's **Anthropic Messages API** with
`cacheProvider: "anthropic"` + `usageProvider: "anthropic"` (so cache breakpoints
are emitted and cached-token usage surfaces in the debugger; `prompt_caching:
true`). Reasoning is controlled by a top-level **`reasoning_effort`** body field
(a umans extension — native Anthropic has no such field, and `@ai-sdk/anthropic`
drops unknown `providerOptions.anthropic` keys, so it is injected at the transport
layer by a per-call fetch wrapper). The value is per-call `effort` (validated
against the model's fetched `reasoning.levels`, falling back to `default_level`)
or the model's `reasoning.default_level`, else omitted. `ChatParams.effort` is a
**free-form string** (provider-validated, no longer the fixed Anthropic enum);
`BedrockDriver` only forwards it to Converse `maxReasoningEffort` when it is one
of that field's accepted values. An in-process concurrency **semaphore** (shared per account, sized from
`/v1/usage`) throttles in-flight `chat()` streams; the slot is released on every
termination path (the `withSilenceTimeout` finalization-forwarding fix in
`agent-loop.ts` ensures consumer early-`break` cancels the upstream stream so the
driver's `finally` fires). A future `boxed_until` from `/v1/usage` is surfaced as
a 429 so the router backs off rather than queuing behind a server-side pause.

#### createModelRouter

`createModelRouter(config)` instantiates all configured backends and returns a `ModelRouter` — a flat registry of local routes, one per backend `id`. Each route carries a `RouteId` (`${siteId}:${provider}:${backendId}`) for addressing, ranking, and health, and, separately, a provider `reasoningOrigin` stamp for encrypted-reasoning keep/drop (the two are never conflated). A classified route failure (429/529, 402 or a quota message, 401/403, 5xx, non-refusal 400, transport) cools that `RouteId` down with a temporary per-route cooldown and the agent loop's `onRouteFailure` hook fails the turn over to the next ranked route for the same logical model; a model refusal never does either. Server and transport errors spend the same-route transient retry budget first. When every route fails, the terminal error lists each route with its own cause (`formatRouteFailureChain`); a remote attempt that ends the chain (local route, then a peer host's route) is recorded in it too, so the local route's cause is never dropped. Same-model pooling across providers and hosts is no longer a `PooledBackend` wrapper — it is subsumed by unified candidate ranking in `resolveModel` (local routes before remote, ties broken by lexical `RouteId`, heartbeat freshness gating liveness only). As a special case, an empty `backends` array produces a hub-only router with no local backends (inference is proxied to spokes); otherwise, `createModelRouter` throws `LLMError` if the default backend ID is not present in the backends list.

```typescript
import { createModelRouter } from "@bound/llm";

const router = createModelRouter({
  backends: [
    {
      id: "primary",
      provider: "anthropic",
      model: "claude-opus-4-5",
      apiKey: process.env.ANTHROPIC_API_KEY,
    },
    {
      id: "local",
      provider: "openai-compatible",
      model: "llama3.2",
      baseUrl: "http://localhost:11434/v1",
      apiKey: "ollama",
    },
  ],
  default: "primary",
});
```

#### ModelRouter methods

| Method | Description |
|---|---|
| `getBackend(modelId?)` | Returns the backend registered under `modelId`, or the default backend if `modelId` is omitted. Throws if the ID is not found. |
| `tryGetBackend(modelId)` | Returns the backend registered under `modelId`, or `null` if not found (non-throwing variant). |
| `getDefault()` | Returns the default backend directly. |
| `getDefaultId()` | Returns the default backend ID string. |
| `listBackends()` | Returns `BackendInfo[]` — an array of `{ id, capabilities }` for every registered backend, using effective capabilities (driver baseline merged with config override). |
| `listEligible(requirements?)` | Returns backends whose route is not in route-health backoff, optionally filtered by `CapabilityRequirements`. Sorted by registration order. |
| `recordRouteFailure(id, { errorKind, retryAfterMs? })` | Records a classified route failure (`RouteErrorKind`) into the route-health backoff state machine. The backend moves to `backoff` on the exponential schedule, or for exactly `retryAfterMs` on a `429`, and is excluded from `listEligible()` until its next half-open trial. |
| `isRateLimited(id)` | Returns `true` if the backend's route is in route-health backoff (set by `recordRouteFailure`). A `half_open` or `healthy` route returns `false`. |
| `canTrialRoute(id, { coldOrNewThread, claim? })` | Whether a `half_open` route may accept this host's single trial turn from a new/cold-cache thread. A non-mutating probe by default; with `claim: true` it atomically takes the slot (returns `false` if already in flight). Only an inference caller claims (`resolveModel` with `prefs.claimTrial`); validation/listing lookups probe without claiming, so they never set `trial_in_flight`. |
| `releaseRouteTrial(id)` | Releases a claimed `half_open` trial slot WITHOUT settling the route (no success, no failure), preserving `consecutive_failures`. The claiming inference caller calls it on an exit that records neither outcome — an abort/cancel, or a model refusal (not a route failure). A no-op on a route that is not `half_open` with a trial in flight, so it is safe on any exit even after the slot already settled. |
| `getEarliestCapableRecovery(requirements?)` | Returns the earliest expiry timestamp (ms) among rate-limited backends that satisfy `requirements`, or `null` if none exists. Used by `resolveModel()` to populate `earliestRecovery` on transient-unavailable errors. |
| `getEffectiveCapabilities(id)` | Returns the merged capabilities (driver-reported baseline plus any config `capabilities` override) for the given backend ID, or `null` if not found. |
| `getEffort(id, requested?)` | Returns the effort to send for a backend, or `undefined`. `requested` is the runtime effort resolved above static config (explicit invocation > `routing.model_efforts` > `routing.default_effort`, see `resolveRequestedEffort` in `@bound/shared`); when supplied it replaces the backend's static `effort` (its own value, else `defaults.effort`). The same gates apply either way: `thinking.type: "tool"` returns `undefined`, a catalog-marked non-reasoning model returns `undefined` unless the backend sets `thinking`, and an unlisted level clamps to the nearest value on the resolved `effort_values` ladder, walking `REASONING_EFFORT_LEVELS` order. |
| `getLogicalModel(id)` | Returns the logical model a backend serves (`logicalModel` config, else the normalized provider/model key). Runtime effort resolution keys `routing.model_efforts` on it. |

#### Runtime effort vs. static `effort`

The static `model_backends` `effort` is a per-backend default fixed at load. The synced `cluster_config` rows `routing.default_effort` (JSON string) and `routing.model_efforts` (JSON object, logical model → level) override it at runtime without a reload. The host that runs the provider request resolves them: `resolveRuntimeEffort(db, router, backendId, { explicit })` in `packages/agent/src/effort-resolution.ts` for local turns and Yard `infer()`, and the relay processor for a remote `InferenceRequestPayload`. Only the invocation-level `effort` crosses the relay; the field is omitted when unset. The executing host reads levels 2–4 from its own replica, so a `cluster_config` edit reaches the next inference on every host. `parseClusterEffortConfig` drops malformed JSON, non-string defaults, non-object maps, and out-of-vocabulary entries, so a bad row falls through to the next level instead of failing the request.

#### Bedrock namespace catalog lookup

A self-configuring `bedrock` namespace entry expands one backend per callable foundation model (`BedrockNamespaceDriver`, `packages/llm/src/drivers/bedrock-namespace.ts`). An `ON_DEMAND` model calls its bare id. An `INFERENCE_PROFILE`-only model calls a `SYSTEM_DEFINED` profile covering the region's model ARN, chosen by the entry's `cross_region` (`crossRegion`, default `global`, falling back to the geo profile). The chosen id is carried as `ModelDescriptor.callableId` and `CatalogBackendInput.callableId`. It is runtime-only metadata: backend id, `providerModelId`, logical-model grouping, alias keys, and `model_overrides` keys stay on the bare id.

`lookupModelsDevScoped(index, provider, providerModelId, callableId?)` probes the callable id's exact row in the backend's own `models.dev` namespace (`amazon-bedrock`) before the bare-id chain. A blank or identical callable id is a no-op. A miss falls through to the unchanged exact → scoped-canonical chain, and a provider with no mapped namespace ignores the callable id. A `global.` profile therefore reads the global row's rate card and display name while a direct route keeps the bare row. `resolveModelMetadata` then merges layers per field:

| Field | Precedence (highest first) |
|---|---|
| Pricing (each component independently) | config (`model_overrides.<id>.price_per_m_*`, `price` callback) → provider listing → `models.dev` |
| `display_name` | config → `models.dev` → provider listing (`modelName`) → `providerModelId` (`driver_default`) |
| Capabilities, limits | config → provider → `models.dev` |

The display name prefers `models.dev` over the provider listing so names stay uniform across providers. A component no layer prices stays absent, never `0`.

#### Streaming a response

```typescript
const backend = router.getDefault();

const stream = backend.chat({
  model: "claude-opus-4-5",
  system: "You are a helpful assistant.",
  messages: [{ role: "user", content: "Explain monads in one paragraph." }],
  max_tokens: 512,
});

for await (const chunk of stream) {
  switch (chunk.type) {
    case "text":
      process.stdout.write(chunk.content);
      break;
    case "tool_use_start":
      console.log(`Tool call started: ${chunk.name} (${chunk.id})`);
      break;
    case "tool_use_args":
      // Accumulate chunk.partial_json for the tool with chunk.id
      break;
    case "tool_use_end":
      console.log(`Tool call complete: ${chunk.id}`);
      break;
    case "done":
      console.log(`\nTokens used — in: ${chunk.usage.input_tokens}, out: ${chunk.usage.output_tokens}`);
      break;
    case "error":
      console.error(`Stream error: ${chunk.error}`);
      break;
  }
}
```

To use a non-default backend by ID:

```typescript
const localBackend = router.getBackend("local");
```

To inspect available backends and their capabilities before selecting one:

```typescript
for (const { id, capabilities } of router.listBackends()) {
  console.log(id, capabilities);
}
```
