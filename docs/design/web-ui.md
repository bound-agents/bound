# Web UI

`@bound/web` (`packages/web/src/client/`) implements Bound's operator single-page application in Svelte 5. Server bootstrap, Hono REST routes, WebSocket session handling, and platform connectors are documented in [Web and Platform Interfaces](./web-and-discord.md); OpenTelemetry span propagation and `/api/metrics` aggregation are documented in [Observability](./observability.md).

---

## Table of Contents

1. [Bundle and Entry Architecture](#bundle-and-entry-architecture)
2. [Data Fetching and State](#data-fetching-and-state)
3. [Routing and Navigation](#routing-and-navigation)
4. [Views](#views)
   - [System Map](#system-map)
   - [LineView (Thread Detail)](#lineview-thread-detail)
   - [Timetable](#timetable)
   - [Network](#network)
   - [Interchanges](#interchanges)
   - [Advisories](#advisories)
   - [Operations](#operations)
   - [Depot](#depot)
5. [Rendering Subsystems](#rendering-subsystems)
   - [Markdown Rendering](#markdown-rendering)
   - [MCP Apps Integration](#mcp-apps-integration)
6. [Design System](#design-system)
   - [Tokens and Line Palette](#tokens-and-line-palette)
   - [Typography and Monospace Rules](#typography-and-monospace-rules)
   - [Layout, SVG, and Modal Constraints](#layout-svg-and-modal-constraints)

---

## Bundle and Entry Architecture

**Source:** `packages/web/src/client/main.ts`, `packages/web/src/client/App.svelte`, `packages/web/vite.config.ts`, `scripts/embed-assets.ts`

- **Single-binary asset embedding:** `bun run --cwd packages/web build` compiles the client with Vite into `packages/web/dist/client/` and runs `scripts/embed-assets.ts`, which gzip-compresses and base64-encodes each built asset (`embedded-assets-codec.ts`) into `packages/web/src/server/embedded-assets.ts`. At startup, `createWebApp` (`packages/web/src/server/index.ts`) decodes those assets in memory so the compiled `bound` binary serves the SPA with no external files; source checkouts where the gitignored module is absent fall back to `serveStatic` over `dist/client/`.
- **Browser bundle boundary:** Because the client imports workspace packages (`@bound/client`, `@bound/shared`), three layers keep Node-only code out of browser chunks:
  1. `@bound/shared` resolves its `"browser"` export condition to `packages/shared/src/browser.ts`, omitting the Node OpenTelemetry SDK/exporters and `build-info.ts`.
  2. Client syntax highlighting (`lib/syntax-highlighter.ts`) imports `@bound/shared/syntax` directly rather than the `@bound/shared` barrel, avoiding native tree-sitter bindings.
  3. `packages/web/vite.config.ts` runs `nodeStubsPlugin()` (`enforce: "pre"`) to stub `node:*` imports and server-only logger dependencies (`pino`, `sonic-boom`, `thread-stream`), and `forbidNativeAddonLoadersPlugin()` fails `generateBundle` if `process.config` or `tree-sitter.node` reaches any emitted chunk.
- **First-paint code splitting:** The landing shell and `SystemMap` are eagerly bundled. The seven other view trees (`LineView`, `TimetableShell`, `NetworkShell`, `InterchangesShell`, `AdvisoryView`, `MetricsView`, `DepotShell`) load dynamically via `VIEW_LOADERS` in `App.svelte`. `pendingViews` shares one import per view until it settles; `resolvedViews` retains successful imports so revisiting mounts synchronously without flashing `LoadingState`. A failed import shows **Retry** and **Reload page** without replacing the app shell. Retry runs the loader again; reloading preserves the hash and gets the current app bundle when an upgrade has removed a chunk the open page still references.
- **Mount splash teardown:** Svelte 5's `mount(App, { target })` appends to `#app` instead of replacing existing children; `main.ts` clears `#app.innerHTML` first so the static `.loading-splash` element does not remain overlaid.

- **SPA browser policy:** HTML from both static backends carries an enforced CSP and `X-Frame-Options: DENY`. The CSP permits same-origin bundled modules, WebAssembly for Shiki, inline styles for Svelte, Shiki and Mermaid, the two Google Fonts hosts, and same-origin API, WebSocket, worker and frame traffic. `img-src` permits inline data, Blob previews and opted-in HTTP(S) images; `media-src` also preserves existing remote audio and video. API, OAuth and download responses do not inherit the SPA headers.

---

## Data Fetching and State

**Source:** `packages/web/src/client/lib/bound.ts`, `packages/client/src/client.ts`, `packages/web/src/client/lib/swr-cache.ts`, `packages/web/src/client/lib/api.ts`

### `BoundClient` and Shared WebSocket Lifecycle

`lib/bound.ts` instantiates a single process-wide `BoundClient` (`export const client = new BoundClient()`) from `@bound/client`. In the browser, an empty `baseUrl` resolves HTTP calls against same-origin `/api/*` and derives `ws:` / `wss:` `/ws` from `window.location`.

- **HTTP requests and errors:** Views call typed `client.*` methods (`listThreadsPage`, `getThread`, `listMessages`, `getNetwork`, `getRoutingModels`, `listMcpServers`, `listCredentials`, etc.). `BoundClient` records `bound.client.http.*` OpenTelemetry metrics on every call, throws `BoundApiError` (`status`, `details`) on non-2xx responses (`{ error: string, details?: unknown }`), and wraps network/connection failures in `BoundNotRunningError`.
- **Connection and automatic reconnect:** `connectWebSocket()` triggers `client.connect()` fire-and-forget, swallowing pre-open rejections (10s handshake timeout or offline socket) so unobserved startup failures never escape as unhandled rejections. Once `connect()` has been called, `BoundClient` owns reconnection: `ws.onclose` schedules exponential backoff (`1s` base up to `30s` max with `0.5x–1.5x` jitter), tracks `connectionState` (`"disconnected" | "connecting" | "connected"`), and on every `open` resets negotiated daemon capabilities and replays `session:configure`, `workspace:register`, and every active `thread:subscribe` in `subscriptions`.
- **Daemon upgrade tracking:** On `session:welcome`, `BoundClient` pins the first seen `{ version, commit_hash }` and emits `daemon:version_changed` if a later reconnect lands on a different daemon build.
- **Shared-socket and non-affinity rules:** `lib/bound.ts` exposes `subscribeToThread(threadId)` and intentionally omits a disconnect helper. `/ws` is shared across the entire SPA (`SystemMap` status indicators, `FilesView` reload triggers, `LineView` streams, MCP App actions); views leaving a thread call `client.unsubscribe(threadId)` and detach `client.on` listeners in `onDestroy`, never closing the socket. Because the browser registers zero `clientTools`, server-side `handleThreadSubscribe` (`packages/web/src/server/websocket.ts`) treats web subscriptions as viewports and never writes `client_sessions` affinity rows that would shadow an attached `boundless` session.
- **Outbound turn vs staged context:** `client.sendMessage(threadId, content, options)` opens a `client.send-message` span, injects a W3C `trace_context` carrier and local `tz_offset`, and sends `message:send` over `/ws` to start a turn. `client.stageContext(threadId, content)` sends `context:stage`, persisting a silent `developer`-role message merged into the next user turn without triggering inference.

### Push Events and `wsEvents`

`BoundClient` unwraps `{ type, data }` server frames (passing flat frames such as `thread:status` and `background:count` through directly). Views consume live frames through two paths:

- **Direct `client.on(event, handler)` listeners** — used for high-frequency or typed per-thread frames in `LineView`, `SystemMap`, `McpServersView`, `McpChallengeCard`, and `McpElicitationCard`: `stream:chunk`, `thread:status`, `yard:execution`, `llm:refusal`, `llm:fallback`, `llm:rate_limit_parked`, `llm:rate_limit_park_cleared`, `mcp_challenges:updated`, `mcp_elicitations:updated`, and server `error` frames.
- **`wsEvents` Svelte store (`lib/bound.ts`)** — bridges `message:created`, `file:updated`, `context:debug`, `yard:execution`, `aux:started`, `aux:completed`, and `aux:active` into a reactive `WebSocketMessage[]` ring buffer capped at `WS_EVENT_BUFFER_CAP = 100` so long-lived tabs on active threads do not copy unbounded arrays on each push. `LineView` applies each subscribe-time `aux:active` snapshot with `reconcileActiveAuxInvokes` (`lib/aux-invoke-cards.ts`), dropping running aux cards the snapshot does not name so a reconnect or daemon restart never leaves a stale Running card.

### SWR Client Cache, Polling, and Race Guards

Component state uses Svelte 5 runes (`$state`, `$derived`, `$effect`), paired with `lib/swr-cache.ts` (`DEFAULT_STALE_TIME_MS = 15_000`) and periodic background polling:

- **Synchronous hydration + deduplicated revalidation:** Views initialize `$state` from `peekCache(key)` so tab switches paint cached data immediately with no skeleton flash, then call `fetchCached(key, fetcher, options)` in `onMount`. Fresh entries return without a network trip; concurrent callers sharing a key (such as `BoundarySchematic` and `McpServersView` reading `"mcp:servers"`, or `NetworkStatus` and `CredentialsView` reading `"network"`) share one in-flight promise. Failed refreshes leave existing cached data intact.
- **Mutations and polling:** Mutations write through `setCache(key, data)` or `invalidateCache(keyOrPrefix)` (which also drops superseded `inflight` entries so an older request cannot overwrite post-mutation state). Background `setInterval` polls (`5s` on `LineView`, `Timetable`, `AdvisoryView`, `SkillsView`; `10s` on `NetworkStatus` and `TopBar` counts/rollout; `15s` on `SystemMap`; `30s` on `MetricsView`) pass `{ force: true }` to bypass the freshness window and clear their timers in `onDestroy`.
- **Stale-response guards:** Views that accept user filter/range changes or merge live WebSocket state guard async loads with monotonic sequence IDs (`loadSeq` in `MetricsStore` and `FilesView`) or ID-keyed merges (`mergeMessages` in `LineView`, `mergeBatch` in `SystemMap`) so a slow poll never overwrites a newer user selection or drops a message that arrived over `/ws` mid-flight.
- **Typed Hono RPC (`lib/api.ts`):** `createApi(fetchFn?)` wraps Hono's `hc<AppType>("/")` client for endpoints whose nested response types come directly from server route definitions (`MetricsStore` `/api/metrics`, `mcp-apps-bootstrap` `/api/mcp-apps`). Its default fetcher resolves `globalThis.fetch` per call so test stubs installed after import apply.

---

## Routing and Navigation

**Source:** `packages/web/src/client/App.svelte`, `packages/web/src/client/lib/router.ts`, `packages/web/src/client/lib/route-utils.ts`, `packages/web/src/client/components/TopBar.svelte`, `packages/web/src/client/components/SubNavStrip.svelte`

Routing is hash-based (`window.location.hash` + `hashchange`; `navigateTo(route)` in `lib/router.ts`). Multi-section tabs mount a shell component that renders `SubNavStrip` and resolves its active section via `routeSection(route, base, sections)` (bare tab hashes and unknown sub-segments resolve to the first section).

| Tab | Hash | Shell / View | Scope |
|---|---|---|---|
| `01 System Map` | `#/` (or empty / fallback) | `SystemMap` | Paginated thread directory + two-level memory schematic |
| `01 System Map` | `#/line/<thread-id>[?from=...]` | `LineView` | Conversation stream, composer, Context / Debugger side pane |
| `02 Timetable` | `#/timetable` | `TimetableShell` → `Timetable` | Signal Flow schematic, departure board, scheduled/event tasks |
| `02 Timetable` | `#/timetable/webhooks` | `TimetableShell` → `WebhookView` | Inbound HMAC/unauthenticated webhook bindings and cluster URLs |
| `02 Timetable` | `#/timetable/rss` | `TimetableShell` → `RssFeedsView` | Leader-polled RSS/Atom subscriptions |
| `02 Timetable` | `#/timetable/prechecks` | `TimetableShell` → `ChecksView` | Zero-LLM scheduled sandbox probes and manual test runs |
| `03 Network` | `#/network` | `NetworkShell` → `NetworkStatus` | Cluster topology schematic, host cards, sync mesh table |
| `03 Network` | `#/network/models` | `NetworkShell` → `SettingsModelsView` | Logical-model routing rails, drains, roles/aliases, OAuth logins |
| `04 Interchanges` | `#/interchanges` | `InterchangesShell` → `McpServersView` | Boundary & Vault schematic; local, remote HTTP, and BMS MCP servers |
| `04 Interchanges` | `#/interchanges/connectors` | `InterchangesShell` → `ConnectorBindingsView` | Platform event subscriptions (`connector_handles`) and model hints |
| `04 Interchanges` | `#/interchanges/credentials` | `InterchangesShell` → `CredentialsView` | Write-only replicated credential vault metadata and key rotation |
| `05 Advisories` | `#/advisories` | `AdvisoryView` | Operator advisories and friction triage |
| `06 Operations` | `#/operations` | `MetricsView` | Token/cost, local relay latency, and context-cache telemetry |
| `07 Depot` | `#/depot` | `DepotShell` → `PersonaView` | Cluster main-agent name and conditional-write persona editor |
| `07 Depot` | `#/depot/skills` | `DepotShell` → `SkillsView` | Local and SEP-2640 MCP skills, create/edit modals, index toggles |
| `07 Depot` | `#/depot/memory` | `DepotShell` → `MemoryView` | Semantic memory search, budget bar, prefix forget, `MemoryCurator` |
| `07 Depot` | `#/depot/files` | `DepotShell` → `FilesView` | Agent VFS browser and portaled `FilePreviewModal` |

- **Legacy hash normalization:** `ROUTE_REDIRECTS` in `App.svelte` rewrites pre-consolidation hashes (`/files`, `/persona`, `/memory`, `/skills`, `/metrics`, `/settings/models`, `/webhooks`, `/connections`, `/connections/*`) via `window.location.replace` so bookmarks land on canonical hashes without polluting browser history.
- **Cross-thread remount boundary:** `App.svelte` wraps `LineView` in `{#key lineRoute.threadId}` so navigating directly from `#/line/A` to `#/line/B` (via debugger cross-thread links, `AuxInvokeCard`, or `MemoryGraph`) tears down `A`'s subscriptions, streaming buffers, and pollers and mounts `B` cleanly.
- **`TopBar` chrome:** Highlights the owning tab (keeping `01 System Map` active on `#/line/*`), polls `countAdvisories()` (`red` operator-action and `yellow` friction badges) and `getRollout()` (compact staged-rollout progress or halted banner) every 10s, and runs a 1s local-timezone clock.

---

## Views

### System Map

**Source:** `packages/web/src/client/views/SystemMap.svelte`, `packages/web/src/client/components/ThreadList.svelte`, `packages/web/src/client/components/MemoryGraph.svelte`, `packages/web/src/client/components/MemoryCurator.svelte`

Split landing workspace pairing the thread directory (`ThreadList`) with a bounded two-level memory schematic (`MemoryGraph` + `MemoryCurator`):

- **Cursor-paginated thread map:** `SystemMap` keeps `threadsById` as a `Map<string, ThreadListEntry>`, loading `PAGE_SIZE = 50` rows per cursor page (`listThreadsPage`, total count from `X-Total-Count`). A 15s poll refreshes page 1 with `mergeBatch(..., { prunePage1Window: true })`, pruning threads deleted from the newest window (`last_message_at` is monotonic) while preserving older pages loaded via pagination and skipping map rebuilds when the serialized page-1 signature is unchanged. Per-thread `active` state updates live via `thread:status` and reconciles on each poll from the server's synced `tasks.status = 'running'` check so remote-host runs never appear stuck idle.
- **Macro/micro memory schematic:** Rather than an unbounded force canvas, `MemoryGraph` renders a macro view (pinned budget panel from `getMemoryMeta` + clustered non-pinned entries with bundled cross-cluster links; hovering a thread highlights memories it authored) and a micro view (1–2 hop ego-graph around a clicked/searched key paired with `MemoryCurator` for Markdown editing, pinning/retiering, canonical edge editing, and prefix pruning).

### LineView (Thread Detail)

**Source:** `packages/web/src/client/views/LineView.svelte`, `packages/web/src/client/components/MessageList.svelte`, `packages/web/src/client/components/MessageBubble.svelte`, `packages/web/src/client/components/ContextDebugPanel.svelte`

Two-pane thread workspace: conversation stream and composer on the left, collapsible `Context` / `Debugger` inspector on the right.

- **Message grouping and rich blocks:** `MessageList` (`lib/message-grouping.ts`) groups consecutive tool calls/results into `ToolCallCard` disclosures, renders `user`/`assistant`/`alert`/`system`/`developer` rows via `MessageBubble` (parsing structured `developer` notifications into labelled ochre cards and collapsing consecutive images/videos from prompt blocks or `show`-tool `metadata` into `MediaGallery` / `MediaAudio`), and guards truncated `[{"type":...` payloads against dumping raw JSON.
- **Streaming and live-card handoff:** `stream:chunk` events feed two buffers. `text` and `thinking` deltas go into `createStreamPreview` (`lib/stream-preview.ts`), which pairs two `StreamSmoother`s from `@bound/shared/stream-smoother` behind one `requestAnimationFrame` loop. Each frame reveals a slice of the received text sized to the recent arrival rate, snapped to a grapheme boundary (or a code-point boundary without `Intl.Segmenter`). When the backlog grows past the lag bound, the reveal speeds up to catch up. The revealed prefixes become `streamingText` and `streamingReasoning` (`ReasoningBlock`), written at most once per frame and only when they change. `applyStreamPreviewChunk` reveals everything buffered at once on `tool_use_start`, `tool_use_args`, `tool_use_end`, and `done`. `clearStreaming` resets the preview when the persisted row arrives (`message:created`) or the thread goes idle, and it also resets on thread switch. Unmount disposes it and stops the frame loop. With `prefers-reduced-motion: reduce`, without `requestAnimationFrame`, or under the test runner (`NODE_ENV=test`), `shouldSmoothWebStream()` turns smoothing off and each delta shows up as soon as it arrives. Tool-call argument previews skip the smoother: they accumulate in `streamingToolInputs` (`StreamingToolCall`). When `yard:execution` or `aux:started` arrives for an in-flight call, `handOffStreamingToolInput` (`lib/streaming-handoff.ts`) removes that call's streaming argument preview right away, so `YardExecutionPanel` or `AuxInvokeCard` takes ownership before the `tool_call` row persists at completion.
- **Boundless TUI parity:** `useStreamingOutput` (`packages/less/src/tui/hooks/useStreamingOutput.ts`) builds on the same `@bound/shared/stream-smoother` module but advances on the TUI's shared frame clock (`util/frame-clock.ts`, about 64 ms). That clock also coalesces live shell stdout and spinner repaints (#535), so streamed prose repaints at most once per clock frame and shows a rate-adapted slice each time. The TUI flushes and resets on the same events as the web view: it flushes on `tool_use_*` and `done`, and it resets on a non-user `message:created`, on idle `thread:status`, and on thread switch. `shouldSmoothTuiStream()` turns smoothing off when stdout is not a TTY or `NODE_ENV=test`; deltas then land on the next clock frame unsmoothed. Every boundless Ink root mounts with `BOUNDLESS_INK_RENDER_OPTIONS` (`util/ink-render-options.ts`), which turns on Ink's `incrementalRendering`: a clock tick while a tool, aux, or streaming-input card runs changes only that card's spinner/elapsed row, and Ink rewrites just the changed rows instead of erasing and redrawing the whole frame (#693; about 0.3 KB instead of 10.5 KB per frame at 54×175). Windows consoles still take Ink's full-clear path for frames that fill the viewport.
- **Inline execution and MCP cards:**
  - `YardExecutionPanel` renders a series-parallel SVG DAG (`layoutYardSchematic`, reflowing vertically below `640px`) linked to an untruncated step inspector with `open line` links to child `aux` threads; live `yard:execution` events reconcile against persisted messages (`reconcileYardExecutions`).
  - Completed runs rebuild from durable rows (`reconstructCompletedYardExecutions`). The root `tool_result`'s `metadata.yard_execution` snapshot is authoritative for the run's phase, timing, and runtime node tree (unfinished nodes render `settled`). A row without the snapshot falls back to static program topology (`extractYardProgramTopology`) timed by `usage.elapsed_ms`: the run is `failed` when its content starts with `Error:` or its `exit_code` is non-zero, with the error text as the run and root-node summary, and every other node renders `settled` because the failing effect is unrecorded; otherwise the run is `completed` with all nodes `settled`.
  - `McpChallengeCard` lists pending HTTP MCP OAuth challenges (`GET /api/mcp-challenges`): on loopback binds (`canResolve: true`) it claims and opens the authorize URL; on non-loopback binds (such as a remote hub) it suppresses the browser button and shows `bound login --challenge <id>`.
  - `McpElicitationCard` renders pending mid-call MCP server requests (`form` schema fields validated by `validateElicitationContent` or out-of-band `url` prompts) and posts `accept` / `decline` / `cancel` to `/api/mcp/elicitations/:id/respond`.
- **Routing provenance and notices:** `LineView` fetches `/api/threads/:id/provenance` alongside `routing:models` display labels to drive `ThreadModelChip` (`via host / provider` suffix on failover or substitution), `RouteFailoverNotice`, `ModelSubstitutionNotice` (live via `llm:fallback` and durable on saved turns, with one-click retry of the original model), and the `rateLimitPark` quota-wait banner (`llm:rate_limit_parked` / `llm:rate_limit_park_cleared`). For hintless threads, `requestedModelForNextTurn` (`lib/model-hint.ts`) keeps a one-turn refusal substitute from hijacking subsequent turns.
- **Send-time attachments and draft recovery:** Staged files (`pendingFiles`, validated via `validateAttachment` for images, audio, documents, and MP4/WebM/QuickTime/Ogg video) stay client-side until send. `handleSendMessage` uploads each via `client.uploadFile` before `client.sendMessage`. A failed upload or a socket that does not accept the frame leaves the draft and staged files in the composer. An accepted frame clears the composer and sets `lastSend`; an asynchronous server `error` can restore that snapshot if the user's message has not already been persisted.
- **Right inspector (`Context` / `Debugger`):** `Context` displays thread metadata, attached `boundless` session host badges (`lib/session-badge.ts`), and clickable user-turn stops (`scrollRequest` with monotonic `nonce`). `Debugger` mounts `ContextDebugPanel`, which fetches `/api/threads/:id/context-debug` (refreshing on `context:debug` WS events while preserving older turn selections), visualizes warm/cold cache reasons, token/section breakdowns, and cross-thread interchange sources, and scrubs `turnRange` to dim non-selected turns in `MessageList`.

### Timetable

**Source:** `packages/web/src/client/views/TimetableShell.svelte`, `packages/web/src/client/components/SignalFlow.svelte`, `packages/web/src/client/views/Timetable.svelte`, `packages/web/src/client/views/WebhookView.svelte`, `packages/web/src/client/views/RssFeedsView.svelte`, `packages/web/src/client/views/ChecksView.svelte`

`TimetableShell` pairs `SubNavStrip` and the shared 3-column `SignalFlow` SVG schematic (`Event Sources → Pre-checks & Filters → Firing Lines`) above four embedded views:

- **`Timetable` (`#/timetable`):** `DepartureBoard` countdown strip for upcoming runs, status filter tabs, and status-weighted expandable task cards (`no_history` and `allow_fallback` toggles, task cancellation, associated thread links).
- **`WebhookView` (`#/timetable/webhooks`):** CRUD, secret rotation (`SecretModal`), per-task prompt/model/`no_history` settings, cluster delivery URL enumeration (`listWebhookUrls`: hub, local, peer `sync_url`), and the cluster-wide `allow_unauthenticated` kill switch for `signature_format: "none"`.
- **`RssFeedsView` (`#/timetable/rss`):** Poll-cadence, URL, prompt, model hint, and `no_history` management for `rss_feeds`.
- **`ChecksView` (`#/timetable/prechecks`):** Shell-command pre-checks (`interval_seconds`, `timeout_seconds`, `trigger_mode`, pause/resume) and on-demand `runCheck` execution (dry-run vs live fire).

### Network

**Source:** `packages/web/src/client/views/NetworkShell.svelte`, `packages/web/src/client/views/NetworkStatus.svelte`, `packages/web/src/client/views/SettingsModelsView.svelte`

- **`NetworkStatus` (`#/network`):** Renders `TopologyDiagram` (hub interchange and spoke branches colored by sync health), per-host cards (keeping online reachability distinct from sync error state, grouping advertised models by provider via `lib/network-capabilities.ts`, and collapsing capability disclosures above `CAPABILITY_EXPAND_LIMIT = 6`), and the Sync Mesh `DataTable` (HLC cursors, PSK status, error counts).
- **`SettingsModelsView` (`#/network/models`):** Searchable logical-model list (`All` / `Roles` / `Attention` filters) paired with a detail pane showing the `RoutingRails` schematic, drag/button route ordering (`setRouteOrder`), route drain toggles (`drainRoute` / `undrainRoute`), refusal fallback policy controls (`setFallbackPolicy`), inline **Roles & aliases** editing (`default`/`heavy`/`fast`, custom role names, `model_aliases`, reasoning efforts), cluster fallback defaults, and `OAuthProvidersPanel` (device-code and PKCE browser logins scoped per `(provider, host)` via `/api/oauth/providers/*`).

### Interchanges

**Source:** `packages/web/src/client/views/InterchangesShell.svelte`, `packages/web/src/client/components/BoundarySchematic.svelte`, `packages/web/src/client/views/McpServersView.svelte`, `packages/web/src/client/views/ConnectorBindingsView.svelte`, `packages/web/src/client/views/CredentialsView.svelte`

`InterchangesShell` mounts `BoundarySchematic` — a three-zone diagram showing external MCP/platform upstreams, the `XChaCha20-Poly1305` credential vault (`AUTH / TOKENS` and `SCOPED INJECT` conduits vs `DIRECT MCP TOOL CALLS`), and execution zones including BMS-jailed unkernel MCP servers — above three sections:

- **`McpServersView` (`#/interchanges`):** Unified inventory and controls across three server sources (`source: "local" | "cluster" | "bms"`): host-local `mcp.json` servers (with cross-host capability divergence warnings), cluster-registered remote HTTP servers (`/api/mcp/remote`, supporting `auto`, static `headers`, and `oauth` modes with secrets surfaced only as booleans), and BMS-jailed local MCP servers (`/api/mcp/bms`, installed from `bms_bash` via `bms-mcp install` or uploaded from this view, exposing guest command/cwd/network policy, host connection status, and registration removal). The **Upload BMS bundle** modal takes a `.zip` / `.mcpb` file and immediately posts it to `/api/mcp/bms/bundle/inspect`; the preview reports the file count, any stripped wrapper folder, manifest warnings, and whether launch settings came from `manifest.json`, and pre-fills name, command, arguments (one per line), environment (`KEY=value` per line), and runtimes (comma-separated) from the manifest. Every field stays editable and overrides the manifest. The network select defaults to **Deny (loopback only)** regardless of the manifest, and a **Replace the existing server and its files** checkbox appears only when the preview reports the name is taken. Submitting posts to `/api/mcp/bms/bundle` and shows server-side rejections (`invalid_bundle`, `invalid_request`, `exists`, `upload_failed`) inline in the modal. Includes per-tool call counts, cluster-wide per-tool enable/disable switches (`setMcpToolEnabled`), and OAuth challenge resolution.
- **`ConnectorBindingsView` (`#/interchanges/connectors`):** Lists active `connector_handles` event subscriptions across platform MCP servers, edits backing task `model_hint`s, and detaches bindings.
- **`CredentialsView` (`#/interchanges/credentials`):** Strictly write-only vault interface (`R-CS6`): `GET /api/credentials` returns `CredentialMetadata` and vault key status (`vault_ready`, `active_key_id`), never plaintext secrets; secret inputs clear on submit. Supports `secret`, `header_map`, `oauth_client`, and `oauth_bundle` kinds, `refresh_owner` host reassignment, vault key rotation (`rotateCredentialKey`), and retired key pruning (`pruneCredentialKeys`).

### Advisories

**Source:** `packages/web/src/client/views/AdvisoryView.svelte`

Triage list over `/api/advisories` (polled every 5s). Cards are accented by `advisorySeverity` (`red` → `--err` Service Advisory; `yellow` → `--warn` Friction), collapse duplicate titles, separate unresolved (`proposed`, `approved`) from collapsible resolved (`applied`, `dismissed`, `deferred`) entries, render detail/evidence bodies through `renderMarkdown` + `use:mermaid`, and require a non-empty provenance `note` before submitting `approve`, `dismiss`, `defer`, or `apply`.

### Operations

**Source:** `packages/web/src/client/views/MetricsView.svelte`, `packages/web/src/client/lib/metrics-store.ts`

Observability view backed by `MetricsStore` (`GET /api/metrics?from=<ISO>&to=<ISO>`). `DateRangeBar` switches presets (`24h` / `7d` / `30d` / `All`) or 300ms-debounced custom ranges; when `to` includes the present (`dateRangeIncludesNow()`), a 30s interval slides the window forward in place (`refreshing: true`, preserving rendered charts while fetching). Visualizations use `d3-scale` with `observeWidth` (`lib/responsive-svg.ts`) and `DataTable`s (sorting raw numeric/ISO fields prior to display formatting) across three sections:

- **Tokens and cost:** Headline totals summing all four token classes (`tokens_in + tokens_out + cache_read + cache_write`), `TokenBarChart` per model, `CostTimeline` (with per-model fallback spend share tooltips), and `providerRows` turn/cost share table.
- **Relay performance (local node):** `relay_cycles` totals, `LatencyBarChart` per peer over non-streaming RPC kinds, `byKind` table separating cumulative streaming LLM generation durations (`stream_chunk`, `stream_end`) from RPC latency, and the 50 most recent cycles.
- **Context assembly:** `last_cache_hit_rate` (taken from the most recent qualifying turn rather than window-averaged so current cache health is immediately visible), budget-pressure count, average truncated tokens, `CacheHitTimeline`, and `MiniMetricChart` sparklines.

### Depot

**Source:** `packages/web/src/client/views/DepotShell.svelte`, `PersonaView.svelte`, `SkillsView.svelte`, `MemoryView.svelte`, `FilesView.svelte`, `components/FilePreviewModal.svelte`

Persistent agent state views under `DepotShell`:

- **`PersonaView` (`#/depot`):** Edits the cluster-wide main-agent display name (`/api/agent-name`) and shared persona Markdown (`/api/persona`) with optimistic concurrency (`expected_modified_at`, rejecting stale writes with HTTP `409`).
- **`SkillsView` (`#/depot/skills`):** Manages local skills (`/api/skills`) and SEP-2640 MCP-served skills (`/api/skills/mcp`). Supports form creation and `.md`/`.zip` upload (`SkillCreateModal`), inline editing (`SkillEditModal`), per-skill agent-index visibility toggles (`setSkillEnabled(key, enabled)` for both local names and `<server>/<name>` keys), and unified soft-deletion (`deleteSkill`, which also files advisories for referencing tasks).
- **`MemoryView` (`#/depot/memory`):** Full-table browser over `/api/memory/entries` and `/api/memory/meta` with namespace (`agent`), tier, prefix, and text filters, pinned-cap progress, bulk prefix forget, and `MemoryCurator`.
- **`FilesView` (`#/depot/files`):** Two-column explorer over the synced `files` VFS (`TreeNode` directory sidebar + inline breadcrumbs and sorted directory table), reloading automatically on `file:updated` WebSocket events. Clicking a file opens `FilePreviewModal`: code renders via `highlightCode`, Markdown via `renderMarkdown` + `use:mermaid`, images decode to revoked `Blob` URLs (handling both `is_binary = 0` raw XML SVGs and `is_binary = 1` base64 bitmaps), plain text renders in `<pre>`, and other binaries fall back to `/api/files/download`.

---

## Rendering Subsystems

### Markdown Rendering

**Source:** `packages/web/src/client/lib/markdown.ts`, `packages/web/src/client/lib/syntax-highlighter.ts`, `packages/web/src/client/lib/mermaid.ts`

`renderMarkdown(content)` converts untrusted Markdown (used in `MessageBubble`, `SkillsView`, `AdvisoryView`, `MemoryCurator`, and `FilePreviewModal`) into sanitized HTML for Svelte `{@html}`:

1. `splitOnThinkingBlocks` extracts `<thinking>...</thinking>` spans so each renders inside `<details class="thinking-block"><summary>Thinking...</summary>...</details>`.
2. `markedInstance` (`Marked` + `markedHighlight`) highlights fenced code blocks asynchronously through the lazy browser Shiki singleton (`getHighlighter()` in `lib/syntax-highlighter.ts`, Tokyo Night theme, language list from `@bound/shared/syntax`, unknown tags normalized to `plaintext`) and wraps `<table>` elements in `<div class="table-wrap">` for horizontal scrolling.
3. Fenced `mermaid` blocks bypass Shiki and emit `<pre class="mermaid">` with HTML-escaped source text.
4. DOMPurify parses into an inert fragment, forbidding `noscript`, stylesheets, form controls and the reserved image-placeholder attribute. The only inputs retained are disabled list checkboxes, rebuilt without their original attributes. The renderer strips alternate image sources and network-bearing styles, makes links open in a new tab, and replaces remote images with hostname-labelled buttons. Only a click assigns the URL, with no referrer. The gallery gates structured remote images separately, including when paging the lightbox.
5. Containers attach `use:enhanceMarkdown={renderedHtml}` to bind image buttons and render Mermaid diagrams. Mermaid runs at `securityLevel: "strict"` in a lazily loaded document whose CSP denies network access to image and stylesheet resources. Image nodes measure a local bitmap instead of their remote source. The SPA sanitizes the returned SVG, keeps scoped theme styles and local fragment references, and exposes remote diagram images as separate opt-in buttons below the SVG. Invalid diagrams show their source and a diagnostic.

### MCP Apps Integration

**Source:** `packages/web/src/server/routes/mcp-apps.ts`, `packages/agent/src/mcp-app-stdio-bridge.ts`, `packages/web/src/client/lib/mcp-apps-bootstrap.ts`, `lib/mcp-app-host.ts`, `lib/mcp-app-store.ts`, `lib/mcp-app-frame.ts`, `lib/mcp-app-bridge.ts`, `components/McpAppPanel.svelte`

The web UI is a pure [MCP Apps](https://github.com/modelcontextprotocol/ext-apps) **renderer**, never a tool provider. The agent connects to MCP servers and executes tool calls server-side; the browser never registers MCP tools on `BoundClient` (which would duplicate the tool surface and strand calls when no browser tab is open, [invariant #21](../invariants.md#21-client-tools-relay-to-the-session-host-affinity-is-an-optimization)). Only the browser client advertises `capabilities.extensions["io.modelcontextprotocol/ui"]` at `initialize` (the `MCP_APPS_HOST_EXTENSION` SDK client extension); the agent-side MCP bridge omits it so servers do not emit UI-only payloads to non-visual loops. All browser MCP App routes live on the web server (`:3001`), never on the sync server (`:3000`).

#### Discovery and Location-Transparent Proxy (`/api/mcp-apps`)

`GET /api/mcp-apps` (`routes/mcp-apps.ts`) joins synced tool→`uiResourceUri` bindings from `hosts.mcp_capabilities` against this host's live MCP config (`http`, `stdio`, and `bms`) and peer ownership from `hosts.mcp_servers`. Server identity is `(site_id, name)`; when both the local host and a peer configure the same server name, local ownership wins and suppresses duplicate peer entries. Every entry returns `{ name, transport: "http", proxyPath: "/api/mcp-apps/proxy/:site/:name", tools }`, keeping upstream URLs and credentials server-side.

`ALL /api/mcp-apps/proxy/:site/:name` validates that `(site, name)` resolves to a known server before touching the network or relay, then serves the browser's Streamable HTTP requests across three execution paths:

- **Local `http` (`:site === localSiteId`, LEG A):** Fetches the configured upstream URL directly, stripping hop-by-hop and upstream CORS headers. Injects configured static headers or refreshes/attaches the host's OAuth `Bearer` token via `getAccessTokenForServer`: explicit `auth: { type: "oauth" }` (without static `headers`) returns `401` with `challenge_id` on any missing or failed token lookup (`503` if unwired) without fetching upstream, whereas unconfigured/auto-discovery servers (`!server.auth && !server.headers`) attach `Bearer` when a grant exists, proxy unauthenticated on `no_bundle` or `not_oauth`, and return `401` with `challenge_id` on `lost_grant` or other token errors.
- **Local `stdio` and `bms` (`:site === localSiteId`, LEG A via `createStdioMcpAppProxy`):** Because OS `stdio` servers and `bms` unkernel-jailed servers have no HTTP URL, `packages/agent/src/mcp-app-stdio-bridge.ts` terminates stateless `POST` JSON-RPC requests against the host's supervised `MCPClient` (`GET` and `DELETE` return `405`, which the MCP SDK Streamable HTTP transport treats as request/response-only). Only `initialize`, `ping`, `tools/list`, `tools/call`, `resources/list`, `resources/templates/list`, and `resources/read` are served (everything else returns JSON-RPC `-32601`, blocking browser access to sampling, completions, or subscriptions), and both `allow_tools` and operator per-tool disable switches are enforced on listing and calls.
- **Peer-owned servers (`:site !== localSiteId`, LEG B):** Relays the request over `durable_work` (`kind: "mcp_app_proxy"`) to the owning host, forwarding only the body and an allowlisted MCP header set (`accept`, `content-type`, `mcp-session-id`, `mcp-protocol-version`, `last-event-id` — never cookies or `Authorization`). The owning host serves the call through its own HTTP edge (attaching its own token without moving credentials across hosts, `R-MO24` / `R-MO27b`) or its own `createStdioMcpAppProxy` handler, so `http`, `stdio`, and `bms` apps render from any host in the cluster.

#### Bootstrap and Instance Reconstruction

- **Idle bootstrap (`lib/mcp-apps-bootstrap.ts`):** `App.svelte` schedules a dynamic `import("./lib/mcp-apps-bootstrap")` via `requestIdleCallback` (`2000ms` timeout, `setTimeout` fallback) after first paint. `initMcpApps()` (idempotent) connects an SDK `Client` to each server's `proxyPath`, filters `isToolVisibilityAppOnly` widget-only tools out of model-facing `McpAppHost` maps (apps still invoke them directly through `AppBridge` over the SDK `Client`), and publishes the connected `McpAppHost` to the `mcpAppHost` store.
- **Authoritative reload and live trigger (`lib/mcp-app-store.ts`):** At tool dispatch, the agent stamps `messages.metadata.mcp_app` (`{ server, tool, uiResourceUri, input }`) onto UI-bearing `tool_result` rows. `LineView` runs `reconstructInstancesFromMessages` idempotently whenever `mcpAppHost` connects, initial messages load, polls complete, or `message:created` arrives. Keying off `metadata.mcp_app` (and stripping the dispatch layer's `[duration: N.NNNs]` footer via `stripToolDuration` before wrapping flattened JSON/text results) ensures apps mount identically across reloads and regardless of whether the tool ran via web subcommand dispatch, `boundless`, or direct tool call.

#### Single-Iframe Opaque-Origin Sandbox and `AppBridge`

- **Opaque-origin frame:** `McpAppPanel` uses one iframe without `allow-same-origin`. `mountApp` starts `PostMessageTransport` before posting the resource to `/mcp-app-frame` into that iframe. A separate HTTP document avoids inheriting the SPA policy, as a `srcdoc` frame would. The endpoint does not store HTML or fetch upstream URLs.
- **Frame response policy:** The response is not cacheable and is frameable only by the Bound origin. Sandbox flags allow scripts but not forms or same-origin access. The CSP denies network access, nested frames, base URLs and plugins by default. Valid `_meta.ui.csp` origins can widen only the matching MCP Apps directives: connections, static resources, nested frames or base URIs. Inline script and style support bundled apps. The injected `postMessage` and storage shims run before app markup; the transport still validates `event.source`.
- **Host styling, sizing, and multi-turn callbacks (`McpAppPanel.svelte`):**
  - `mountApp` applies the requested permissions policy, strips Svelte reactive proxies via `$state.snapshot(instance.input)` to avoid `DataCloneError`, and publishes Bound's CSS custom properties through `HOST_STYLE_VAR_MAP`.
  - Inline frames cap width to `640px` and height to `INLINE_MAX_VH` (`60%` of `window.innerHeight`) so container-width feedback loops cannot grow runaway iframes; `prefersBorder === false` switches `.mcp-app` to chromeless mode; and `canFullscreen` gates the header Fullscreen button on `appSupportsFullscreen(appBridge.getAppCapabilities())`, using `panelEl.requestFullscreen()` (top-layer promotion without moving the iframe in the DOM, preserving canvas state).
  - Outbound app messages split by MCP Apps intent: `ui/message` (`onMessage`) calls `client.sendMessage` (`[<server> app] ...`) to run a turn immediately, whereas `ui/update-model-context` (`onContextUpdate`) calls `client.stageContext` so context updates wait silently for the next user turn.

---

## Design System

**Source:** `packages/web/src/client/App.svelte`, `packages/web/src/client/lib/metro-lines.ts`, `packages/web/src/client/lib/responsive-svg.ts`, `packages/web/src/client/components/`

### Tokens and Line Palette

`App.svelte` defines the design tokens once on `:global(:root)` (`color-scheme: light`):

- **Signage paper and ink surfaces:** Three matte paper steps (`--paper`, `--paper-2`, `--paper-3`), four ink steps (`--ink` through `--ink-4`), hairlines (`--rule`, `--rule-soft`, `--rule-faint`), one vermilion signal accent (`--accent`, `--accent-2`, `--accent-wash`), ochre notification wash (`--notify`, `--notify-wash`), and semantic state tokens (`--ok`, `--warn`, `--err`, `--idle`, aliased to `--status-*` and `--alert-*`). Legacy `--bg-*` and `--text-*` variables alias onto the paper/ink ramp so older components stay visually coherent.
- **Line identity palette (`lib/metro-lines.ts`):** `threads.color` (`0–9`) indexes the 10 Tokyo Metro lines (`G` Ginza, `M` Marunouchi, `H` Hibiya, `T` Tozai, `C` Chiyoda, `Y` Yurakucho, `Z` Hanzomon, `N` Namboku, `F` Fukutoshin, `E` Oedo), exposed as `--line-0`..`--line-9` and `--line-G`..`--line-E`. Line colors are restricted to `LineBadge`, station dots, chart series, and thin accent rules — never full surface fills or glows.

### Typography and Monospace Rules

Font families live exclusively on `:root` tokens (`--font-body` and `--font-display` Space Grotesk, `--font-header` Helvetica Neue, `--font-mono` JetBrains Mono, `--font-serif` Fraunces); components never hardcode font names.

Use `--font-mono` (or `:global(.mono)`) **only** for literal machine text the operator may copy, diff, or read character-by-character:

- Code, shell commands, Yard programs, tool inputs/outputs, and raw file text
- Identifiers: site/thread/task/advisory IDs, `RouteId`s, model/provider IDs, MCP server/tool names, file paths, crypto suite identifiers, and build versions
- Opaque values: hashes, HLC timestamps, and raw JSON

Keep all UI chrome and prose in `--font-body` — including uppercase tracked `.kicker` headers, table headers, badges (`HUB`, `Latest`), status pills (`ONLINE`, `DEGRADED`, `warm`/`cold`), host names, thread titles, and counts/durations. When numeric columns or live clocks need fixed-width alignment without switching to monospace, apply `:global(.tnum)` (`font-variant-numeric: tabular-nums`). When a label pairs with a machine value, keep the label in `--font-body` and apply `.mono` only to the value.

### Layout, SVG, and Modal Constraints

- **1:1 pixel SVG charts (`lib/responsive-svg.ts`):** Chart components (`CostTimeline`, `CacheHitTimeline`, `TokenBarChart`, `LatencyBarChart`, `MiniMetricChart`, `ContextSparkline`) attach `use:observeWidth` (`ResizeObserver`) to measure container pixel width and render their SVG `viewBox` 1:1 with CSS pixels rather than stretching a fixed `viewBox` via `width="100%"`, preventing stretched or clipped axis labels across viewport widths.
- **Modal portaling and accessibility:** `Page.svelte` establishes `position: relative; z-index: 2` below `TopBar` (`z-index: 10`). Full-viewport modals (`FilePreviewModal`, `SecretModal`, `SkillCreateModal`, `SkillEditModal`) portal onto `#app` to escape `Page`'s stacking context while remaining inside Svelte's root, trap `Tab`/`Escape` focus (`role="dialog"`, `aria-modal="true"`), and disable view/loading animations under `@media (prefers-reduced-motion: reduce)`.
- **Responsive breakpoints:**
  - `<= 1179px`: `TopBar` drops the clock and two-digit route numbers so all seven tabs stay on one row.
  - `< 900px`: `SystemMap` collapses the memory schematic behind a header toggle.
  - `<= 640px`: `TopBar` wraps tabs into a horizontally scrolling strip; `InterchangesShell`, `FilesView`, `SystemMap` macro clusters, and `YardExecutionPanel` parallel branches stack vertically and share native scroll containers without horizontal page overflow.
