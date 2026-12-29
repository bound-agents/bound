# Observability

OpenTelemetry tracing and metrics across `bound`, `boundless`, and the sync/relay and WebSocket protocols, plus SQLite-backed operational aggregations served by `GET /api/metrics`.

Telemetry export is opt-in via `OTEL_ENABLED=1` (or `true`). When unset, the OpenTelemetry API returns no-op spans and instruments. When enabled, OTLP/HTTP exporters send traces and metrics to `OTEL_EXPORTER_OTLP_ENDPOINT` (`/v1/traces` and `/v1/metrics`, defaulting to `http://localhost:4318/v1/{traces,metrics}`); `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` and `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` override each signal's full URL.

## Bootstrap

`@bound/shared` owns SDK provider setup, `AsyncLocalStorage` context propagation, W3C `traceparent` propagation, and OTLP/HTTP exporters. Long-lived binaries initialize telemetry at startup with their own `service.name`:

- `bound` — Phase 0 of `bootNode()` in `packages/cli/src/commands/start/index.ts`, before config and database bootstrap
- `boundless` — startup in `packages/less/src/boundless.tsx`, followed by `configureLessTelemetryFromOpenTelemetry()`

`boundctl` is a short-lived admin CLI and does not call `initTelemetry`; any `@bound/core` or `@bound/shared` helpers it imports execute against no-op OpenTelemetry instruments.

`initTelemetry(serviceName, options?)` accepts `TelemetryOptions` (`{ enabled, traceExporter, metricReader, resourceAttributes }`) and registers:

- a `TracerProvider` with `SiteIdSpanProcessor` and `BatchSpanProcessor` (or `SimpleSpanProcessor` when `options.traceExporter` is supplied for tests)
- a `MeterProvider` with `PeriodicExportingMetricReader` (unless `options.metricReader` is supplied)
- `AsyncLocalStorageContextManager` and `W3CTraceContextPropagator`

Both providers share one `Resource` merging `defaultResource()` with `service.name` and `options.resourceAttributes`. `shutdownTelemetry()` deduplicates concurrent calls, force-flushes and shuts down both providers, disables only the global registrations owned by `initTelemetry`, clears cached metric instruments and the global trace-exporter reference, and is idempotent when uninitialized.

### Manual instrumentation policy

Bound registers no `@opentelemetry/instrumentation-*` or `@opentelemetry/auto-instrumentations-node` packages. All spans and metrics are placed manually through `@opentelemetry/api` and `@bound/shared`:

- **HTTP and `fetch`:** Inbound servers run on `Bun.serve` and outbound requests use Bun's native global `fetch`. Neither crosses `node:http`, `node:https`, or the npm `undici` package that Node auto-instrumentations patch.
- **Filesystem:** Patching `node:fs` would emit per-syscall spans that flood traces and duplicate domain boundaries (`agent-loop.hydrate-fs`, `agent-loop.fs-persist`, `sandbox.command`, context assembly).
- **Bun-native runtimes:** `Bun.serve`, `Bun.file`, `Bun.write`, and `bun:sqlite` expose no npm auto-instrumentation hooks and require explicit boundary spans.

Providers are registered once in `@bound/shared` so manual spans and instruments across packages share one global tracer provider, meter provider, and `AsyncLocalStorage` context manager. Revisit auto-instrumentation only if production traffic moves onto `node:http` or Bun ships a documented native `fetch` hook; any future instrumentation belongs in `@bound/shared` and must prove emitted spans in an integration test on the pinned Bun version before activation.

### Metric API

Domain packages declare instruments through `@bound/shared` rather than importing `@opentelemetry/sdk-metrics`:

```ts
import { counter, histogram, meter, upDownCounter } from "@bound/shared";

const loopInFlight = upDownCounter("bound.loop.in_flight", {
	description: "Agent loop runs currently in flight",
});
const schedulerOutcomes = counter("bound.scheduler.outcomes", {
	description: "Scheduler task executions by outcome and type",
});
const schedulerDuration = histogram("bound.scheduler.execution.duration", {
	description: "Scheduler task execution duration",
	unit: "s",
});
const customMeter = meter("bound.custom");
```

`counter(name, options?)`, `histogram(name, options?)`, and `upDownCounter(name, options?)` memoize by instrument name on the default `"bound"` meter and bind lazily on first recording (`metrics.getMeter("bound").create*`). Module-scope declarations evaluated before `initTelemetry()` runs remain safe no-ops when telemetry is disabled and bind to the real `MeterProvider` once initialized. `meter(name?)` caches `Meter` instances for custom scopes. Keep metric attributes bounded and low-cardinality (outcomes, kinds, provider/model names); high-cardinality identifiers (`thread_id`, `call_id`, `task_id`, URLs) belong on spans or logs.

### Site ID span tag (`bound.site_id`)

Every span is stamped at creation with the executing host's `site_id` on the `bound.site_id` span attribute (`SITE_ID_ATTR`). Trace consumers fed by multiple hosts — or inspecting remote spans re-exported by a requester — filter on `bound.site_id` to identify which host executed a span.

`bound.site_id` is a span attribute rather than a resource attribute because `reExportSpans()` builds a fresh `Resource` (`service.name: "bound-client"`) and drops the origin resource, whereas span attributes survive `serializeReadableSpan()` → `reExportSpans()`. A hub-executed inference span re-exported by a requesting spoke therefore keeps the hub's `bound.site_id`.

`bootNode()` calls `setTelemetrySiteId(appContext.siteId)` immediately after Phase 1 derives `siteId` from the host keypair; Phase 0 bootstrap spans created before `siteId` exists carry no `bound.site_id`. Remote scoped collectors pass `siteId` directly to `createScopedTraceCollector(siteId)`.

## Instrumentation layers

| Tracer | Primary spans |
|--------|---------------|
| `bound.loop` | `loop.run`, `loop.turn`, phase children (`loop.record_turn`, `loop.response_persist`, `loop.tool_execute`, `loop.tool_post_execute`, `loop.tool_persist`, `loop.post_persist`, `loop.post_execution_guards`), `llm.request` per stream attempt, and bounded wait spans (`loop.relay_stream`, `loop.relay_wait`, `loop.client_tool_wait` with `wait.timeout_ms` and `wait.outcome`). The aux inline `loop.client_tool_wait` is a sibling of `loop.post_persist` (same `loop.turn` parent, `loop.detached_from` attribute, link back to the phase); the phase records `loop.detached_wait_ms` and `loop.self_ms` so client latency is not counted as post-persist work |
| `bound.agent-loop` | `agent.handle-message` and `tool.dispatch` (`HandleMessageTracker`), `agent-loop.hydrate-fs`, `agent-loop.assemble-context`, `agent-loop.fs-persist`, `llm-driver.chat` (local inference with `time-to-first-token` and `completion` events), `tool.execute` (non-client tools, plus a short dispatch span for `background: true` calls) carrying `tool.name`, `tool.kind`, `tool.background`, size attributes, and UTF-8 `tool.result_bytes` — never argument or result content |
| `bound.context-assembly` | `context.history.prepare`, `context.contextualize`, `context.budget` — exported only for slow (≥500 ms) or failed assemblies |
| `bound.llm` | `llm.provider.request` per physical provider stream attempt (including empty-completion retries; captures `context.active()` before entering the lazy `async function*` generator so attempts stay parented under `loop.turn`) |
| `bound.web` | `web.handle-message`, `webhook.delivery`, `sync.websocket.connection`, one `SERVER` span per `/api/*` request (see [Web API request spans](#web-api-request-spans)), plus conditional client-tool boundary spans (`client-tool.session-host.handoff`, `client-tool.result.receive` — emitted only on error, trace-carrier/trace-data presence, or ≥100 ms slow paths) |
| `bound.scheduler` | `scheduler.execute-task` root span per scheduled task run; startup summary recovery uses `bound.cli` (`startup.summary-recovery`, `startup.summary-extraction`) |
| `bound.relay` / `bound.relay-hub` | `relay.request.receive` per claimed `durable_work` request, relayed MCP sub-spans (`relay.tool_call.mcp.list_tools`, `relay.tool_call.registry`, `relay.tool_call.mcp.call_tool`, `relay.tool_call.response.persist`), `relay.run-local-thread-loop` for local platform-intake loops, and `relay.hub-inference` → `llm.provider.request` on `bound.relay-hub` |
| `bound.yard` | `yard.run` (root and nested runs linked by `yard.trace_id`) and `yard.effect` per dispatched tool, `infer()`, or `aux()` effect |
| `bound.sync` | `ws.handshake` (attributes `sync.peer`, `ws.handshake.outcome` ∈ `success`/`timeout`/`error`/`close`, terminal `ws.handshake.phase` ∈ `connect`/`upgrade`/`protocol`, `ws.handshake.duration_ms`; `bound.sync.ws.handshake.duration` histogram grouped the same way), `replication.drain`, `relay.operation`, `sync.backfill`, `sync.consistency`, `sync.consistency.serve`, `sync.row-pull` |
| `bound.core` | `changelog.transaction`, and `durable_work.operation` (emitted only when `trace.getActiveSpan()` is defined so idle spool polls never create standalone root traces) |
| `bound.platforms` / `bound.sandbox` / `bound.client` / `bound.less` | `platform.leadership.claim`, `platform.mcp.connect` and connector calls, `platform.mcp.tool-discovery` (remote and local; local passes record `discovery.reason`, `discovery.generation`, `discovery.pass`, `discovery.coalesced`, `discovery.outcome`), `rss.poll`, `check.run`; `sandbox.command`; `client.send-message` and `client-tool.execute` (`bound.client-tool`); `boundless.transport.attach` and `boundless.tool.call` |
| `@modelcontextprotocol/client` / `@modelcontextprotocol/server` | MCP SDK spans per request and notification (except `notifications/message`), plus `mcp.client.operation.duration` / `mcp.server.operation.duration` histograms. Every Bound-constructed `Client` / `McpServer` passes `mcpSdkOptions()` (`@bound/shared`), which sets `openTelemetry` only while `initTelemetry()` owns a provider, so a host with telemetry off sends unchanged MCP messages. When on, W3C trace context (and baggage, if the propagator writes it) rides `params._meta` to MCP peers, including third-party servers. |

OTLP operational metrics mirror these boundaries: loop/turn/tool/scheduler counters and duration histograms (`@bound/loop`, `@bound/agent`), physical LLM attempt/retry/TTFT/duration/token/cost instruments (`@bound/llm`), outbox transaction counters (`@bound/core`), sync handshake/drain/backfill/WebSocket connection instruments (`@bound/sync`, `@bound/web`), platform leadership/MCP/RSS/check metrics (`@bound/platforms`), sandbox command metrics (`@bound/sandbox`), and client HTTP/WS/boundless operation metrics (`@bound/client`, `@bound/less`).

### Web API request spans

`apiTracingMiddleware()` (`packages/web/src/server/lib/api-tracing.ts`) is mounted on `/api/*` in `createWebApp()` ahead of the loopback Host-header guard, so rejected requests are traced too. Each request opens one `SERVER` span on `bound.web`:

- **Name:** `<METHOD> <route template>` (e.g. `GET /api/threads/:threadId/messages`). Bound records the responding concrete handler's registered template during dispatch, not the last matching pattern. A Host-header rejection or wildcard-only response keeps the bare `<METHOD>` name. Raw IDs never appear in span names.
- **Attributes:** `http.request.method`, `http.route` (template, only when resolved), `http.response.status_code`, and `url.path` (raw path, span-only).
- **Status:** `ERROR` on any 5xx response. A handler exception that Hono routes through `onError` also records an `exception` event with the error message as the status message. 4xx responses leave status `UNSET`.
- **Parent:** an incoming W3C `traceparent` (and `tracestate`) header continues the caller's trace through `extractTraceContext()`; otherwise the span is a root.

Handlers behind page navigation wrap their DB and aggregation steps in `traceApiStep(name, fn, attributes?)` child spans (sync or promise-returning; throws and rejections record an exception and `ERROR` status). Current step spans:

| Endpoint | Step spans |
|----------|------------|
| `GET /api/threads` | `web.api.threads.list` (`bound.web.threads.include_empty`), `web.api.threads.count` |
| `GET /api/threads/:id` | `web.api.threads.decorate` |
| `GET /api/threads/:id/cost` | `web.api.threads.cost` |
| `GET /api/threads/:id/context-debug` | `web.api.threads.context_debug` |
| `GET /api/threads/:threadId/messages` | `web.api.threads.lookup`, `web.api.messages.list` (`bound.web.messages.limited`) |
| `GET /api/threads/:threadId/provenance` | `web.api.threads.lookup`, `web.api.messages.provenance` |
| `GET /api/memory/graph` | `web.api.memory.graph.overview` |
| `GET /api/memory/meta`, `/entries`, `/entry` | `web.api.memory.meta`, `web.api.memory.entries`, `web.api.memory.entry` |
| `GET /api/tasks` | `web.api.tasks.list`, `web.api.tasks.enrich` (`bound.web.tasks.count`) |
| `GET /api/status/network` | `web.api.status.network.hosts`, `web.api.status.network.sync_state` |
| `GET /api/status/models` | `web.api.status.models.supply` |
| `GET /api/mcp/servers` | `web.api.mcp.servers.hosts` |
| `GET /api/mcp/tool-calls` | `web.api.mcp.tool_calls.count` |
| `GET /api/files` | `web.api.files.list` |

Slow navigation shows up as a long `SERVER` span. If one step span dominates it, the backend step is the stall; a short `SERVER` span points at the frontend or the network instead.

### Context assembly phase spans

`assembleContext` buffers three sequential, non-overlapping phases under `agent-loop.assemble-context`: `context.history.prepare` (Stages 1–5b), `context.contextualize` (Stage 6, Stage 5.5, system-prompt join), and `context.budget` (Stages 7–8). Each phase starts only after the previous phase ends, so an early failure leaves downstream phases unstarted. Individual stages and helpers attach timed events (`context.elapsed_ms`, `context.outcome`) to their owning phase. Every assembly stamps `context.assembly_ms`, `context.history_ms`, `context.contextualize_ms`, `context.budget_ms`, and `context.detail_spans` on the parent span. Assemblies under `CONTEXT_DETAIL_SPAN_THRESHOLD_MS` (500 ms) export no phase spans and copy the budget attributes (`context.total_tokens`, `context.headroom`, `context.truncated_messages`) onto the parent; slow or failed assemblies replay each phase as a real child span with its original timestamps and events. On the warm path, `buildVolatileContext` runs inside the warm `agent-loop.assemble-context` context so its helper events attach there.

## Cross-handler-invocation spans

A single user turn with client-deferred tool calls spans multiple `handleThread` batches because `MainAgentLoop` stops after enqueuing local WS `tool:call` frames and resumes on a later `tool_result` batch. `HandleMessageTracker` (`packages/agent/src/handle-message-tracker.ts`) holds two in-memory span families across those handler gaps so the entire turn lands on one trace.

### `agent.handle-message`

One span per logical message-handling cycle, keyed by `thread_id`:

- **Open / resume:** `handleThread` treats a claimed batch as a tool-result resume only when `claimed` contains `tool_result` and no `user_message`. New cycles call `openTurn(threadId, inboundCtx)` (closing any stale open turn for that thread with `OK` first); `tool_result` resumes reuse `getTurnContext(threadId)`.
- **Parentage isolation:** `extractInboundTurnContext(traceContext)` extracts the inbound JSON carrier onto `ROOT_CONTEXT`, and `openTurn` defaults `parentContext ?? ROOT_CONTEXT` — never `context.active()` — so event-bus listeners and async callbacks cannot fuse unrelated threads onto an ambient span. `web.handle-message` always parents under `turnCtx`, producing `client.send-message` (when present) → `agent.handle-message` → `web.handle-message` → `loop.run` → `loop.turn`.
- **Close (`maybeCloseTurnIfIdle`):** If the loop yields (`result.yielded`), `handleThread` returns before acknowledging the batch and leaves the turn open. Otherwise, after `acknowledgeBatch`, `handleMessageTracker.maybeCloseTurnIfIdle(db, threadId, "ok")` closes `agent.handle-message` only when zero local `dispatch_message` rows remain in `durable_work` with `claim_state IN ('pending', 'processing')` for that thread. Enqueued `client_tool_call` rows stay in `pending`/`processing` until `acknowledgeClientToolCall` transitions them to `consumed` in `handleToolResult`, keeping the turn span open across the WS round-trip. Uncaught handler errors call `closeTurn(threadId, "error", reason)` directly.

### `tool.dispatch`

One span per deferred client tool call, keyed by the durable row of the call (#1016), or by the relay request key (`client-tool:<thread>:<message>:<call_id>`) for a call relayed to another host (#1021). Opened by `MainAgentLoop` (`openDispatch(threadId, callId, toolName, entryId)`) under the thread's `agent.handle-message` context (falling back to `context.active()`, i.e. `loop.tool_execute`, if no turn is open). Capturing the outbound W3C carrier from `tool.dispatch` rather than `loop.tool_execute` keeps the parent span open for the full out-of-process execution window. On the WS session host, `handleToolResult` closes the span via `closeDispatch(entryId, isError ? "error" : "ok", ...)` and `emitToolCancel` closes cancelled/expired calls with `"error"` and the cancel reason (`closeDispatchesForThread` closes all open dispatches on bulk thread cancellation). For a relayed call the producer loop closes the span itself when its wait ends: `ok`, or `"error"` with `tool_error`, `timeout`, `aborted` or `relay_failed`. A throw also ends the span at once: as `relay_failed` while the wait has no outcome yet (`aborted` if the loop was aborted during the wait), or with the outcome already recorded, such as `ok`, once the wait has ended (#1028).

### Storage and lifecycle

`HandleMessageTracker` stores `Map<thread_id, OpenTurnState>` and `Map<dispatch_id, OpenDispatchState>` in memory on the host running `handleThread`; process restarts drop in-flight tracker state. A periodic watchdog (`watchdogIntervalMs` default 60 s, `watchdogTimeoutMs` default 15 min) closes inactive turns and dispatches with `ERROR` (`error.reason = "watchdog_timeout"`). During graceful teardown in `bootNode()`, the `AsyncDisposableStack` runs `stopWatchdog()` and `endAllOpenSpans("shutdown")` after the web and sync servers stop accepting traffic and before `shutdownTelemetry()` flushes `BatchSpanProcessor`.

## Cross-host trace propagation (relay protocol)

- **Outbound carrier (`durable_work.trace_context`):** `serializeRelayTraceCarrier` (`packages/agent/src/relay-router.ts`) validates that `carrier.traceparent` is a well-formed non-zero W3C traceparent, copies at most `traceparent` and a 512-char `tracestate`, and drops baggage or unknown keys so unrelated context never crosses host boundaries. The JSON string travels with the `durable_work` row over `SPOOL_TRANSFER`.
- **Remote execution and `ScopedTraceCollector`:** `RelayProcessor` extracts the carrier as the parent of `relay.request.receive`. When `executeInference` receives a `trace_context` carrier, it creates an in-memory `createScopedTraceCollector(siteId)` — independent of whether `OTEL_ENABLED` is set on the executing host — runs `relay.hub-inference` and `llm.provider.request` under that parent context, and writes the flushed `SerializedSpan[]` back to the requester as a `trace_data` durable response row (`idempotencyKey: response:<requestId>`).
- **Spoke re-export and late drain:** `relay-stream$.ts` claims `trace_data` rows, passes `SerializedSpan[]` to `reExportSpans(..., getTraceExporter(), logger)`, and acknowledges them under their claim token. Because the executing host writes `trace_data` in its `finally` block after `stream_end` or `error`, a terminal tick that has not yet seen `trace_data` spawns `startLateTraceDrain` — a detached subscription bounded by `lateTraceDrainMs` (default 60 s) that stops at the first consumed `trace_data` batch without delaying stream completion. Cancelled and timed-out streams do not start a late drain.
- **Sync consistency serving:** `ws-transport.ts` validates optional `trace_context` (`{ traceparent, tracestate? }`) on consistency requests, collects `sync.consistency.serve` spans via `createScopedTraceCollector(siteId)`, and returns size- and count-bounded `trace_data` in-band for `reExportSpans()`.

## Client tool trace propagation (WS protocol)

- **Capture at emit:** When `MainAgentLoop` emits `client_tool_call:created`, it captures `context.with(dispatchCtx, () => injectTraceContext())` synchronously and attaches `traceContext` to the event payload (`AuxAgentLoop` captures from its active loop context; cross-host `client_tool` relays forward the parsed carrier on the session host). The WS listener must never call `injectTraceContext()` itself because event-bus listeners run outside the emitter's async context.
- **Client execution (`@bound/client`):** `createClientTracingSession()` maintains one in-memory `TracerProvider` (`SimpleSpanProcessor` + `InMemorySpanExporter`) per WebSocket connection and emits no session-level container span. Each `wrapToolCall` extracts `traceparent` and parents `client-tool.execute` (`bound.client-tool`) directly under the server `SpanContext`, then drains finished spans synchronously into `tool:result.trace_data`. No OTel `Link` is attached to that same `SpanContext`: Jaeger's OTLP receiver promotes an overlapping parent + `Link` into `FOLLOWS_FROM`, turning child spans into orphan roots.
- **Server re-export and failure deduplication:** `handleToolResult` feeds `trace_data` into `reExportSpans()`, which stamps `service.name: "bound-client"` and scope `"bound.remote-reexport"` while preserving span attributes. Exporter errors are deduplicated per `(exporter, result_code, error_class)` episode: the first failure logs `Remote span re-export failed`, repeats increment `suppressed_failures` silently, and the next successful export logs `Remote span re-export recovered` once per open episode. `error_class` records only validated identifier error names plus up to four allowlisted symbolic errno codes or HTTP statuses (100–599) from `AggregateError` members and `cause` chains; messages, URLs, headers, and span payloads are never logged.

## Client-to-server trace propagation (WS `message:send`)

`BoundClient.sendMessage` opens a short `client.send-message` span (`bound.client`) around local message preparation and the WebSocket write, injecting `trace_context` into the `message:send` frame when telemetry is active. The web server forwards `trace_context` on `EventMap["message:created"]` into `handleThread`, where `extractInboundTurnContext` parents `agent.handle-message` under `client.send-message`.

When `boundless` runs with `OTEL_ENABLED=1` against the same OTLP collector as `bound`, client and server spans join one trace rooted at `client.send-message`. When `boundless` runs without `OTEL_ENABLED=1`, `injectTraceContext()` returns `null` and the server starts a root `agent.handle-message` span; if `boundless` enables OTel without exporting to the same store, the server trace references a remote parent span ID the store never receives.

## Logger enrichment

`@bound/shared` configures Pino (`packages/shared/src/logger.ts`) with a `traceMixin` that injects `trace_id`, `span_id`, and `trace_flags` from `trace.getActiveSpan()` onto every log record emitted inside an active recording or non-recording span.

## Event loop diagnostics

`bound start` publishes a heartbeat once a second to a shared buffer. A worker polls it once a second, reports a stall after five seconds without a heartbeat, repeats roughly every five seconds, and reports the observed heartbeat gap on recovery. Reports go directly to stderr without waiting for the daemon loop or touching the rotating log. An uninstrumented stall reports `unlabeled work`.

The same buffer holds one atomic operation label with an optional eight-hex-digit thread ID prefix. SQLite transactions, typed repository reads, in-memory query snapshots, and selected large JSON parses mark only their synchronous work. Nested scopes restore the enclosing label; no label contains SQL or payload text. The native `query` tool executes its statements in a subprocess and does not label that wait as a main-loop stall.

With OpenTelemetry enabled, `bound.event_loop.delay` reports `min`, `max`, `mean`, `p50`, and `p99` in milliseconds via the `statistic` attribute. The native histogram uses a 100 ms sampling interval and resets on collection; empty windows emit nothing. Timer samples include the sampling interval and a stall is measurable only once the main loop runs again.

## Memory diagnostics (opt-in)

`packages/cli/src/commands/start/memory-diagnostics.ts` (#662) is off unless the daemon environment enables it:

- `BOUND_MEMORY_LOG_MS=<ms>` logs one `memory_sample` line per interval: RSS, `heapUsed`/`heapTotal`, `external`, `arrayBuffers` (`process.memoryUsage()`), JSC heap size, extra memory, and object count (`bun:jsc` `heapStats()`), plus the running RSS peak and trough.
- `BOUND_HEAP_SNAPSHOT_DIR=<dir>` writes V8-format `Bun.generateHeapSnapshot("v8")` files into `<dir>` when `<dir>/snapshot.request` appears (the file is consumed) and, with `BOUND_HEAP_SNAPSHOT_RSS_MB=<mb>`, once per upward crossing of that RSS threshold. Without `BOUND_MEMORY_LOG_MS` it polls every 5 s.

On macOS, RSS is a residency figure: pages the kernel compresses or swaps leave RSS without being freed. Compare `vmmap --summary <pid>` "Physical footprint" (and its peak) against RSS before attributing an RSS swing to allocation. Service daemons only see these variables when installed with `bound service install --env KEY`.

## Key exports

- **`@bound/shared`:** `initTelemetry`, `setTelemetrySiteId`, `shutdownTelemetry`, `TelemetryOptions`, `meter`, `counter`, `histogram`, `upDownCounter`, `SITE_ID_ATTR`, `SiteIdSpanProcessor`, `createScopedTraceCollector`, `serializeReadableSpan`, `extractTraceContext`, `injectTraceContext`, `reExportSpans`, `setTraceExporter`, `getTraceExporter`, `SerializedSpan`, `SerializedLink`
- **`@bound/client`:** `createClientTracingSession`, `ClientTracingSession`, `ClientToolTracingResult`, `WrapToolCallOptions`
- **`@bound/agent`:** `HandleMessageTracker`, `HandleMessageTrackerOptions`, `extractInboundTurnContext`

---

## Metrics Dashboard

`GET /api/metrics?from=<ISO>&to=<ISO>` (`packages/web/src/server/routes/metrics.ts`) backs the Web UI Operations view with server-side SQLite aggregations across `turns` and `relay_cycles`. Front-end layout, stores, and chart components are documented in [`web-ui.md`](./web-ui.md#operations).

### API Endpoint

Both `from` and `to` query parameters are required ISO 8601 timestamps; missing, malformed, or inverted ranges (`to <= from` after clamping future `to` to `now`) return `400`. Time-series bucketing is chosen server-side from `to - from`:

- **Ranges ≤ 48 hours:** hourly UTC buckets via `strftime('%Y-%m-%dT%H:00:00Z', created_at)` (explicit `Z` suffix so clients parse UTC instants rather than local wall-clock)
- **Ranges > 48 hours:** calendar-day buckets via `date(created_at)`

All `turns` queries filter `deleted = 0`.

### Token Usage and Cost

`MetricsResponse["tokens"]` aggregates the synced `turns` table:

- **Canonical model key:** `byModel`, `costByModelTimeline`, and `fallbackAttribution` group by the `backendId` segment of `turns.route_id` (`${siteId}:${provider}:${backendId}`) when parseable, falling back to `turns.model_id`, so local turns (which store backend IDs) and relayed turns (which store logical model names) on the same route merge into one bucket.
- **`byModel`:** per-model `tokens_in`, `tokens_out`, `cache_read`, `cache_write`, `cost_usd`, `turn_count`, plus fallback share (`substituted_turns`, `substituted_tokens`, `substituted_cost_usd` where `substituted_from IS NOT NULL AND substituted_from != model_id`).
- **`costByModelTimeline`:** per-`(date, model_id)` bucket `cost_usd` (`SUM(turns.cost_usd)`), token sums, and per-class `cost_{input,output,cache_read,cache_write}_usd`. Component costs sum authoritative write-time `turns.cost_breakdown` JSON (`input`, `output`, `cacheRead`, `cacheWrite`) first; only rows with `cost_breakdown IS NULL` fall back to current static `price_per_m_*` backend rates (when any nonzero static rate is configured) or a token-proportional split of `legacy_cost_usd`.
- **`byProvider`:** sums grouped by the `provider` segment of `turns.route_id`, sorted by `turn_count` descending with the unattributed `provider: null` bucket last.
- **`fallbackAttribution`:** aggregate `substituted_{turns,tokens,cost_usd}` and `byRequestedModel` (`requested_model` → serving canonical `model_id`).
- **`totals`:** aggregate token counts, `cost_usd`, `turn_count`, and `error_count` (`turns.status = 'error'`).

### Relay Performance

`MetricsResponse["relay"]` queries the host-local (unsynced) `relay_cycles` table, reflecting only relay traffic observed by the queried node:

- **Streaming vs RPC latency:** `stream_chunk` and `stream_end` rows stamp cumulative remote LLM generation time on every flush rather than transport RPC latency. They are excluded from `totals.{avg_latency_ms,p95_latency_ms}` and `byHost.{avg_latency_ms,p95_latency_ms}` (nearest-rank P95) and isolated in their own `byKind` rows (`streaming: true`).
- **`byHost`:** per-`peer_site_id` RPC `avg_latency_ms` / `p95_latency_ms` (`null` when the peer has no RPC samples) plus `success_count`, `failure_count`, and `expired_count` across all cycles.
- **`byKind`:** per-`kind` `streaming`, `cycles`, `samples`, `avg_latency_ms`, `p95_latency_ms`, `failure_count`, and `expired_count`, ordered RPC kinds before streaming kinds.
- **`recentCycles` and `totals`:** the 50 most recent rows, plus `total_cycles`, `success_rate`, and `expired_count` over all cycles alongside RPC-only `avg_latency_ms` and `p95_latency_ms`.

### Context Assembly Metrics

`MetricsResponse["context"]` queries non-deleted `turns` rows with `context_debug IS NOT NULL`:

- **`totals`:** `last_cache_hit_rate` (`tokens_cache_read / (tokens_cache_read + tokens_in)` from the most recent turn in range with a positive denominator, `0` when none exists), `budget_pressure_count` (`$.budgetPressure = 1`), `avg_truncated_messages` (mean of `$.truncated`, a message count of dropped/folded history messages rather than tokens), and `total_turns_with_debug`.
- **`timeline`:** per-bucket mean `cache_hit_rate`, `budget_pressure_pct`, and `avg_context_utilization` (`$.totalEstimated / $.contextWindow`).
