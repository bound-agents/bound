# Web and Platform Interfaces

`@bound/web`, `@bound/client`, and `@bound/platforms` form Bound's external interface layer:

- **`@bound/web` (`packages/web/src/server/`)** — runs the loopback-guarded Hono REST/Responses server and `/ws` client session handler on `WEB_PORT` (`3001`), plus the peer `/sync/ws` and `POST /webhook/:name` listener on `PORT` (`3000`). The Svelte 5 operator SPA in `packages/web/src/client/` is documented in [Web UI](web-ui.md); OpenTelemetry instrumentation and `GET /api/metrics` aggregation are documented in [Observability](observability.md).
- **`@bound/client` (`packages/client/src/`)** — provides `BoundClient`, the typed HTTP and `/ws` SDK shared by the browser SPA, `boundless` (`@bound/less`), and CLI commands (`@bound/cli`).
- **`@bound/platforms` (`packages/platforms/src/`)** — runs in-process MCP platform connectors (Discord and Telegram), bridges external MCP Events servers, elects per-platform cluster leaders (`PlatformLeaderElection`), and executes leader-gated RSS polling (`RssPoller`) and zero-LLM scheduled pre-checks (`CheckRunner`).

---

## Table of Contents

1. [`@bound/web` Server](#boundweb-server)
   - [Two-Listener Bootstrap and Loopback Guard](#two-listener-bootstrap-and-loopback-guard)
   - [HTTP Route Surface and Key Boundaries](#http-route-surface-and-key-boundaries)
   - [MCP Apps Server Proxy (`http`, `stdio`, and `bms`)](#mcp-apps-server-proxy-http-stdio-and-bms)
   - [Local Thread Cancellation](#local-thread-cancellation)
   - [Webhook Ingress (`/webhook/:name`)](#webhook-ingress-webhookname)
2. [Client WebSocket Protocol (`/ws`)](#client-websocket-protocol-ws)
   - [Connection Lifecycle and Liveness Reapers](#connection-lifecycle-and-liveness-reapers)
   - [Inbound Client Frames](#inbound-client-frames)
   - [Session Configure and Capability Fallback](#session-configure-and-capability-fallback)
   - [Client Tool Dispatch, Aux Admission, and Workspaces](#client-tool-dispatch-aux-admission-and-workspaces)
   - [Server-Push Frames](#server-push-frames)
3. [`@bound/client` SDK Boundary](#boundclient-sdk-boundary)
4. [`@bound/platforms`](#boundplatforms)
   - [`PlatformMcpRegistry` and MCP Events](#platformmcpregistry-and-mcp-events)
   - [`PlatformLeaderElection`](#platformleaderelection)
   - [Platform-Native Commands (`PlatformCommandSpec`)](#platform-native-commands-platformcommandspec)
   - [Discord MCP Connector](#discord-mcp-connector)
   - [Telegram MCP Connector](#telegram-mcp-connector)
   - [Connector Handles and the `connector` Tool](#connector-handles-and-the-connector-tool)
   - [RSS Feed Poller (`RssPoller`)](#rss-feed-poller-rsspoller)
   - [Scheduled Pre-Check Runner (`CheckRunner`)](#scheduled-pre-check-runner-checkrunner)

---

## `@bound/web` Server

### Two-Listener Bootstrap and Loopback Guard

**Source:** `packages/web/src/server/start.ts`, `packages/web/src/server/index.ts`, `packages/web/src/server/lib/loopback.ts`

`packages/web/src/server/start.ts` exports two independent `Bun.serve` factories so unauthenticated local operator surfaces and network-facing replication/webhook endpoints never share middleware or bind defaults:

- **`createWebServer(db, eventBus, config)`** — binds `WEB_PORT` (default `3001`) on `WEB_BIND_HOST` (default `localhost`) with `idleTimeout: 255` (Bun's maximum, preventing slow first-token SSE streams on `/v1/responses` from timing out while `SseEmitter` heartbeats keep the socket active). Upgrades `GET /ws` to `createWebSocketHandler` and delegates all other requests to the Hono app built by `createWebApp`. If `packages/web/src/server/embedded-assets.ts` was generated at build time (`scripts/embed-assets.ts`), `createWebApp` gzip-decodes and serves the SPA from memory; source checkouts fall back to `serveStatic({ root: "./dist/client" })`.
- **`createSyncServer(db, eventBus, config)`** — binds `PORT` (default `3000`) on `BIND_HOST` (default `localhost`, `0.0.0.0` on hubs) with `maxRequestBodySize: MAX_WEBHOOK_BODY_BYTES` (`1 MiB`). Routes `/sync/ws` WebSocket upgrades to `@bound/sync`'s ML-KEM-1024 / ML-DSA-87 handshake handler (`instrumentSyncWebSocketHandlers(createWsHandlers(...))`), `POST /webhook/:name` (`^[a-z0-9][a-z0-9_-]{0,63}$`) to `handleWebhookRequest`, and everything else to `404`.

Both `WebServer` handles expose `start()`, `stop()` (`server.stop(true)`), `address()`, and `port()` (reading back the live OS-assigned port when started with `port: 0` in tests).

Because `/api/*`, `/v1/responses`, and `/ws` carry no bearer authentication, `createWebServer` enforces two loopback guards:

1. **Bind-host refusal (`assertSafeWebBindHost`):** Startup throws unless `host` is in `LOOPBACK_HOSTS` (`localhost`, `127.0.0.1`, `::1`, `[::1]`) or `BOUND_ALLOW_UNSAFE_WEB_BIND=1` is set explicitly.
2. **DNS-rebinding `Host` check (`hasLoopbackHostHeader`):** Both Hono's global `app.use("*")` middleware and the `/ws` WebSocket upgrade branch strip any `:port` suffix (preserving IPv6 brackets) and reject requests whose `Host` header resolves outside `LOOPBACK_HOSTS` with `400 Invalid Host header`. Requests with no `Host` header pass.

### HTTP Route Surface and Key Boundaries

**Source:** `packages/web/src/server/routes/index.ts`, `packages/web/src/server/routes/*.ts`

`mountRoutes(registerRoutes(db, eventBus, config))` in `packages/web/src/server/routes/index.ts` is the canonical route table and exports `AppType = ReturnType<typeof mountRoutes>` for Hono's typed `hc<AppType>()` client. JSON errors across `/api/*` use `{ error: string, details?: unknown }`.

Rather than duplicating per-endpoint schemas defined in `routes/*.ts` and `packages/client/src/types.ts`, the table below summarizes the mounted route groups and their architectural invariants:

| Prefix | Source | Architectural role & invariants |
|---|---|---|
| `/api/threads` | `threads.ts`, `messages.ts` | Cursor-paginated thread list (`X-Total-Count`, `active` merged from `activeLoops` + `tasks.status = 'running'` + `statusForwardCache`, `attachedSessionHosts`), thread/child-thread lookup, per-turn `provenance` and `context-debug`, REST message list/send, and single-message or whole-thread redaction. |
| `/api/files`, `/api/sandbox` | `files.ts`, `sandbox.ts` | `/api/files` reads and uploads rows in the synced `files` table (end-of-turn OCC snapshots and prompt/connector media blobs). `/api/sandbox/file` (`GET`/`PUT ?path=...`) streams raw `application/octet-stream` bytes directly against this host's live `MountableFs` (`clusterFs`) so `boundless_copy` moves files between host disk and the sandbox VFS without LLM context round-trips or UTF-8 re-encoding. |
| `/api/status`, `/api/rollout` | `status.ts`, `rollout.ts` | Host uptime, `/network` topology (expanding `hosts.sync_crypto` and live `client_sessions`), `/models` logical-model supply deduplication, `/cancel/:threadId`, `/consistency` table-digest diffing, `/sync-reconnect` (`WsSyncClient.forceReconnect`), `/catalog-refresh` (`models.dev` pass), and `/api/rollout` staged-upgrade status. |
| `/api/routing`, `/api/oauth/providers` | `routing.ts`, `oauth-providers.ts`, `oauth-callback-capture.ts` | Logical-model route ordering, refusal-fallback policies, `route_drains`, `cluster-defaults` (`roles`, `aliases`, `default_effort`, `model_efforts`), dangling-reference reports, and display-only remote `RouteHealth` snapshots fetched via the `route_health` `durable_work` kind (4s timeout, 15s cache). `/api/oauth/providers` signs in `github-copilot` (device code) and `chatgpt-oauth` (PKCE) backends locally or on a peer via `oauth_provider_request`, catching `127.0.0.1:1455` redirects locally or through a peer `oauth_callback_listen` / `oauth_callback_deliver` relay so PKCE verifiers and tokens stay on the backend owner. |
| `/api/mcp`, `/api/mcp-challenges`, `/oauth/mcp`, `/api/mcp/elicitations` | `mcp.ts`, `mcp-remote.ts`, `mcp-bms.ts`, `bms-bundle.ts`, `bms-bundle-store.ts`, `mcp-challenges.ts`, `oauth-mcp.ts`, `mcp-elicitations.ts` | `/api/mcp/servers` aggregates `hosts.mcp_capabilities` by server (`source: "local" \| "cluster" \| "bms"`) and computes cross-host tool/prompt/resource/version divergence across capability-bearing hosts; `/tool-calls` counts invocations; `PUT /servers/:server/tools/:tool` toggles synced per-tool disable flags. `/api/mcp/remote` manages cluster-registered HTTP MCP servers, sealing headers and `client_secret` values into `credentials` and returning boolean presence flags only. `/api/mcp/bms` lists, inspects, and deletes `bms`-jailed MCP servers, whether installed from `bms_bash` (`bms-mcp install`) or uploaded as a bundle. `POST /api/mcp/bms/bundle/inspect` previews a multipart `.zip` / `.mcpb` archive without writing anything (file count, extracted bytes, stripped wrapper directory, `manifest.json` launch defaults with `${__dirname}` resolved, and whether the name is taken); `POST /api/mcp/bms/bundle` installs it into `/home/user/mcp-servers/<name>/` and upserts the cluster registration (`409 exists` unless `replace=true`; `503` when the host has no ClusterFs). Form fields (`name`, `command`, `args`, `env`) override the manifest's MCPB `server.mcp_config` or minimal `{ command, args, env }` defaults; `network` comes only from the form and defaults to `deny`. `bms-bundle.ts` parses the ZIP central directory itself and rejects archives over 25 MiB, more than 5000 entries, ZIP64, encrypted entries, unsupported compression, symlinks and special files (by external attributes), empty, NUL-bearing, absolute, drive-letter, `..`, or backslash paths (zip-slip), and duplicate entries; it checks declared sizes against the 10 MiB per-file and 50 MiB total caps before inflating, and rejects any entry that inflates past its declared size. macOS `__MACOSX/` and `.DS_Store` entries are dropped and a single top-level wrapper directory is stripped. `bms-bundle-store.ts` makes the upload a full replacement of the directory in the live ClusterFs and records the difference through `persistWorkspaceChanges` into the replicated `files` table, so every host stages the same tree on its next BMS guest boot; when persistence fails (OCC conflict, size limit, or a thrown error) it restores the directory's pre-upload contents before the route returns `500` without registering the server. `/api/mcp-challenges` and `/oauth/mcp` drive MCP OAuth (`2026-09-21-mcp-oauth.md`): interactive web consent claims (`POST /api/mcp-challenges/:id/claim`) require a loopback `WEB_BIND_HOST` (`409` otherwise), and `GET /oauth/mcp/callback` validates `state` against the live `OauthMcpResolverBridge` attempt before forwarding `{ code, iss }` or `{ error }` to the owning host over `durable_work` without exchanging tokens locally. `/api/mcp/elicitations` exposes pending `elicitation/create` requests queued while `hasThreadSubscribers` reports an attached WS client. |
| `/api/credentials` | `credentials.ts` | Web-router-only surface for the replicated credential vault (`2026-12-07-replicated-credential-store.md`, R-CS6): lists `CredentialMetadata` and `vaultStatus`, seals writes (`PUT /:id`), tombstones (`DELETE /:id`), transfers `refresh_owner` (`POST /:id/owner`), rotates keys (`POST /rotate-key`), and prunes retired keys (`POST /prune-keys`). Never returns ciphertext, nonces, key bytes, or plaintext secrets. |
| `/api/tasks`, `/api/webhooks`, `/api/rss-feeds`, `/api/checks`, `/api/connectors` | `tasks.ts`, `webhooks.ts`, `rss.ts`, `checks.ts`, `connectors.ts` | Task listing/cancellation/patching plus CRUD for event-driven bindings (webhooks, RSS feeds, scheduled pre-checks, and `connector_handles` bindings). Webhook secrets seal into `credentials` (`webhook:<id>:secret`) when the vault key is loaded. |
| `/api/memory`, `/api/skills`, `/api/advisories`, `/api/persona`, `/api/agent-name`, `/api/metrics` | `memory.ts`, `skills.ts`, `advisories.ts`, `persona.ts`, `agent-name.ts`, `metrics.ts` | Memory graph/curation (enforcing `memory.json` pinned caps), local + SEP-2640 MCP skills and `importSkillFromFiles` / `deleteSkill`, advisory state transitions, conditional `expected_modified_at` persona writes (`409` on conflict), cluster `agent_name`, and SQLite turn/relay/context metrics ([Observability](observability.md)). |
| `/v1/responses` | `responses.ts` | Stateless OpenAI Responses API shim (`POST /v1/responses`, JSON or SSE `stream: true`) directly over `resolveModel()` + local `backend.chat()` or relayed `createRelayInferenceStream` — no context assembly, thread persistence, or server-side `previous_response_id` state (`400` if requested). |

### MCP Apps Server Proxy (`http`, `stdio`, and `bms`)

**Source:** `packages/web/src/server/routes/mcp-apps.ts`, `packages/agent/src/mcp-app-stdio-bridge.ts`

The browser renders `io.modelcontextprotocol/ui` tool results as interactive iframes ([Web UI — MCP Apps Integration](web-ui.md#mcp-apps-integration)), while the agent executes all MCP tools server-side. `/api/mcp-apps` (mounted only on the web router) supplies discovery and a location-transparent, same-origin Streamable HTTP proxy so upstream URLs, static headers, and OAuth tokens never enter browser memory:

- **Discovery (`GET /api/mcp-apps`):** Collects `(toolName -> uiResourceUri)` bindings across every host's synced `hosts.mcp_capabilities` and resolves server ownership `(site_id, name)` from this host's live MCP config (`http`, `stdio`, and `bms` transports when `serveStdioMcpApp` is wired) plus peer `hosts.mcp_servers` advertisements. If both this host and a peer configure the same server name, local ownership wins and suppresses duplicate peer entries. Every returned server exposes `{ name, transport: "http", proxyPath: "/api/mcp-apps/proxy/:site/:name", tools }`.
- **Proxy (`ALL /api/mcp-apps/proxy/:site/:name`):** Rejects unknown `(site, name)` selectors with `404` before touching any transport, then dispatches across three paths (`2026-09-21-mcp-oauth.md` R-MO24 / R-MO27b):
  1. **Local `http` (`:site === localSiteId`):** Forwards the request to `server.url` (stripping hop-by-hop request/response headers and upstream `access-control-*` headers) and injects credentials at the fetch edge — either static `server.headers` or a refreshed OAuth `Bearer` token from `getAccessTokenForServer`. Explicit `auth.type === "oauth"` (without static `headers`) fails closed: any token error (including `no_bundle` or `lost_grant`) returns `401` with `challenge_id` (`503` if no token accessor is wired) without fetching upstream. Unconfigured/auto-discovery servers (`!server.auth && !server.headers`, such as cluster-registered remote servers in `auto` mode) attach `Bearer` when a grant exists, pass through unauthenticated on `no_bundle` or `not_oauth` so no-auth upstreams still proxy, and return `401` with `challenge_id` on `lost_grant` or other token errors.
  2. **Local `stdio` and `bms` (`:site === localSiteId` via `createStdioMcpAppProxy`):** OS `stdio` processes and `bms` unkernel-jailed servers have no HTTP endpoint. `mcp-app-stdio-bridge.ts` terminates stateless `POST` JSON-RPC requests against the host's supervised `MCPClient` (`GET` and `DELETE` return `405 Allow: POST`, which the SDK's `StreamableHTTPClientTransport` treats as request/response-only). Only `initialize`, `ping`, `tools/list`, `tools/call`, `resources/list`, `resources/templates/list`, and `resources/read` are served (any other method returns JSON-RPC `-32601`), and both `allow_tools` and synced per-tool disable toggles filter `tools/list` and gate `tools/call`.
  3. **Peer-owned server (`:site !== localSiteId`):** Relays `{ server_name, method, headers, body_base64 }` to the owning `site_id` over `durable_work` (`kind: "mcp_app_proxy"`), forwarding only `accept`, `content-type`, `mcp-session-id`, `mcp-protocol-version`, and `last-event-id` (never cookies or `Authorization`). The owner serves the request through its own HTTP fetch edge or its own `createStdioMcpAppProxy` handler, keeping credentials immobilized on the owner while allowing `http`, `stdio`, and `bms` apps to render on any host (`504` on relay timeout, `502` on upstream/routing failure).

### Local Thread Cancellation

**Source:** `packages/web/src/server/routes/status.ts` (`POST /api/status/cancel/:threadId`)

Under single-path delegation (`2026-06-29-unified-delegation.md`, R-UD1), a thread's agent loop always runs locally on the trigger host — whole loops never migrate to peers, so cancellation never writes a cross-host loop-cancel outbox row. `POST /api/status/cancel/:threadId`:

1. Verifies the thread exists (`404` otherwise).
2. Reads any pending client tool calls (`getPendingClientToolCalls`) before expiring them via `cancelClientToolCalls`, emits `tool:cancel` (`reason: "thread_canceled"`) to the claiming `/ws` connection, and — when at least one call was cancelled — inserts a `role: "developer"` interruption notice (`[Client tool calls cancelled] ...`).
3. Persists `Agent cancelled by user on host <hostName>` with `role: "developer"` ([invariant #19](../invariants.md#19-the-system-role-is-forbidden-in-the-messages-table)).
4. Emits `agent:cancel` (`{ thread_id }`) on the local `eventBus`. The running loop aborts immediately and cancels any in-flight relayed inference or tool request through its own relay abort path.
5. Calls `cancelRateLimitParkTasks(db, siteId, threadId)` and, if any usage-limit resume tasks were pending, emits `llm:rate_limit_park_cleared` (`reason: "cancelled"`) so a rate-limit-parked turn cannot wake back up after operator cancellation.

### Webhook Ingress (`/webhook/:name`)

**Source:** `packages/web/src/server/webhook-handler.ts`, `packages/web/src/server/webhook-hmac.ts`, `packages/core/src/credentials/webhook-secrets.ts`

External services deliver webhooks to **`POST /webhook/:name` on the sync listener (`:3000`)**, never on the web server (`:3001`). `handleWebhookRequest` enforces constant-shape rejection and durable local intake:

1. **Anti-enumeration `404` contract:** Non-`POST` requests, unknown webhook names, missing/empty/oversized (`> 1 MiB`) bodies, disabled unauthenticated webhooks, unreadable secrets, and invalid signatures all return `404` so an unauthenticated caller cannot distinguish a live webhook name from an unknown one. Name lookup runs before body streaming so unknown names cannot force memory allocation.
2. **Signature and secret verification (`validateWebhookSignature`):**
   - `github` (`X-Hub-Signature-256: sha256=<hex>`), `stripe` (`Stripe-Signature: t=<unix>,v1=<hex>`, supporting multiple live `v1` keys during rotation), `slack` (`X-Slack-Signature: v0=<hex>` + `X-Slack-Request-Timestamp`), and `raw` (`X-Webhook-Signature: <hex>` + `X-Webhook-Timestamp`) verify SHA-256 HMAC digests with `timingSafeEqual`; timestamped formats enforce a 5-minute replay window (`REPLAY_TOLERANCE_MS`).
   - Secrets are resolved via `resolveWebhookSecret`: sealed webhooks store `webhooks.secret = ""` and keep the secret in replicated `credentials` (`webhook:<id>:secret`, kind `secret`, scope `webhook`, R-CS25); non-empty `webhooks.secret` values are read only until the daemon's vault migration sweep seals and clears them. If no plaintext exists and the vault key cannot open the credential row, resolution returns `null` and delivery fails closed (`404`).
   - `none` skips HMAC and is gated both at creation/update (`/api/webhooks`) and live on every delivery by `cluster_config['webhooks_allow_unauthenticated'] === "true"`. Flipping the switch off (`PUT /api/webhooks/unauthenticated-switch`) stops existing `none` webhooks immediately without a restart.
3. **Passive `durable_work` intake:** Builds a JSON envelope (`method`, `path`, `content_type`, `body`, and filtered event headers — preserving `content-type`, `x-github-*`, `x-stripe-event*`, and `x-slack-request-timestamp` while stripping signature and transport headers) and calls `insertDurableWork` with `kind: "webhook_intake"`, `target_site_id = siteId`, `ref_id = webhook.thread_id`, a 7-day `expires_at`, and `idempotency_key` derived from `X-GitHub-Delivery`, `Stripe-Idempotency-Key`, `X-Idempotency-Key`, or `<name>-<timestamp>-<rand>`.
4. **Scheduler wakeup and reconciliation:** `webhook_intake` is a passive spool kind ([Durable work spool](durable-work-spool.md)): `RelayProcessor` skips it, duplicate deliveries (`inserted === false`) return `202` immediately, and new inserts emit `connector:event` (`{ trigger_key: "webhook:<name>", handle_id: webhook.id, task_id: webhook.task_id, batch_size: 1 }`) before returning `202`. `Scheduler` folds pending rows into the bound event task's wakeup via `buildEventWakeupContent`, and the 15-minute local intake reconciler re-emits stale live-binding rows or dead-letters orphaned ones.

---

## Client WebSocket Protocol (`/ws`)

**Source:** `packages/web/src/server/websocket.ts`, `packages/web/src/server/client-session-reaper.ts`, `packages/web/src/server/start.ts`, `packages/cli/src/commands/start/server.ts`

`createWebSocketHandler` multiplexes live conversation streams, session prompt/tool registration, deferred client tool execution, and headless workspace bindings over `/ws`.

### Connection Lifecycle and Liveness Reapers

- **`open(ws)`:** Allocates a `ClientConnection` (`connectionId = crypto.randomUUID()`) with empty `subscriptions` and `clientTools` sets and immediately sends two flat handshake frames:
  - `{ "type": "session:capabilities", "capabilities": ["frozen-session-prompt"] }`
  - `{ "type": "session:welcome", "version": "<semver>", "commit_hash": "<sha>" }`
- **`message(ws, raw)`:** Ignores non-string frames, updates `conn.lastSeenAt = Date.now()`, parses JSON, and validates against the `wsClientMessageSchema` discriminated union on `type`. Invalid JSON returns `{ "type": "error", "code": "invalid_json", "message": "Invalid JSON" }`; schema failures return `{ "type": "error", "code": "invalid_message", "message": "<zod details>" }`.
- **`close(ws)` (`closeConnection`):** Idempotently expires all `pending` and `processing` `client_tool_call` dispatch rows claimed by `conn.connectionId` (`expireClientToolCallsForConnection`), synthesizes error `tool_result` rows (`session_reset`), calls `enqueueToolResult`, and emits `message:created` so waiting turns resume cleanly instead of wedging on an unanswered tool barrier. Also soft-deletes all `client_sessions` rows for the connection and withdraws any workspace advertisement.
- **Background reapers (`createWebServer` and `server.ts`):**
  - *Orphaned-session reaper (`reapStaleSessions`, startup + every 60s):* Soft-deletes local (`site_id`-scoped) `client_sessions` and workspace advertisements whose `connection_id` is not in the live `clients` map, cleaning up rows left behind by crashes or silent TCP drops without touching remote hosts' rows.
  - *Wedged-client liveness sweep (`sweepUnresponsiveConnections`, every 15s, `WS_LIVENESS_STALE_MS = 45_000`):* Force-closes a connection through `closeConnection` **only** when (1) `conn.heartbeatSeen` is true (it participates in application-level `ping`/`pong`, leaving non-heartbeating browser tabs untouched), (2) `now - conn.lastSeenAt > 45s` (3 missed 15s client heartbeats, proving the client's JS event loop stalled rather than merely running a long `boundless_bash`), and (3) the connection currently holds an in-flight client tool call.
  - *Workspace reconciler (`reconcileWorkspaceSessions`, every 10s + coalesced on `cluster_config` / `threads` changelog writes):* Attaches and detaches headless workspace connections as thread bindings sync in.
  - *TTL expiry scan (`server.ts`, every 60s, `CLIENT_TOOL_CALL_TTL_MS = 5m`):* Expires orphaned `client_tool_call` rows (`dispatch_expired`) while sparing threads with a live `client_sessions` row (and their aux children) as well as running nested aux loops, so human permission prompts and long local commands are never reaped out from under a live client.

### Inbound Client Frames

Every client-to-server frame is a typed JSON object discriminated by `type`:

| `type` | Payload fields | Behavior |
|---|---|---|
| `session:configure` | `tools: ToolDefinition[]`, `systemPromptAddition?: string`, `frozenSessionPrompt?: string` | Replaces the connection's tool map and per-session prompt fields (omitted fields clear prior values across all subscribed threads), updates `client_sessions` affinity rows for subscribed threads (`clientTools.size > 0` records affinity and evicts competing tool sessions; `0` clears it), re-delivers pending client tool calls, and updates workspace advertisements if registered. |
| `thread:subscribe` | `thread_id: string` | Adds `thread_id` to `conn.subscriptions`. Records `client_sessions` affinity (and evicts prior tool-bearing sessions on that thread) **only** if `conn.clientTools.size > 0`, so browser viewports never shadow a `boundless` session. Copies session prompt fields onto the thread, re-delivers pending client tool calls, seeds the thread's current `thread:status` (the latest non-idle frame from `liveThreadStatus`, or an idle frame so a reconnecting client clears a stale spinner), replays active `yard:execution` and in-flight foreground and background `aux:started` frames, and sends `{ type: "background:count", thread_id, count }` (including `0` to clear stale reconnect counts). |
| `thread:unsubscribe` | `thread_id: string` | Removes `thread_id` from `conn.subscriptions`, soft-deletes this connection's `client_sessions` row for the thread, and clears per-thread prompt state. |
| `message:send` | `thread_id: string`, `content: string \| ContentBlock[]`, `file_ids?: string[]`, `model_id?: string`, `trace_context?: string`, `tz_offset?: number` | Validates thread existence, `MAX_FILE_IDS` (`20`), text cap (`512 KiB`), and media caps (`MAX_IMAGE_ATTACHMENT_BYTES` / `MAX_VIDEO_ATTACHMENT_BYTES`). Resolves `file_ids` via `resolveFileAttachmentBlocks` (sniffed JPEG/PNG/GIF/WebP -> `file_ref` image block; MP4/WebM/QuickTime/Ogg -> `file_ref` document block; other files -> text line) and offloads inline base64 prompt blocks to `files` via `storeFile`. Stamps immutable sender metadata (`tz_offset`, `user_id`, `user_name`), updates `threads.model_hint` when `model_id` is supplied, inserts the `user` message, and emits `message:created`. |
| `context:stage` | `thread_id: string`, `content: string \| ContentBlock[]` | Flattens text blocks and inserts a `role: "developer"` message **without** emitting `message:created`. Backs MCP Apps `ui/update-model-context`: context assembly merges staged `developer` rows into the next user turn (`<system-context>`, [invariant #9](../invariants.md#9-llm-message-roles-diverge-between-layers)) without firing inference immediately. |
| `tool:result` | `call_id: string`, `thread_id: string`, `content: string \| ContentBlock[]`, `is_error?: boolean`, `trace_data?: string` | Silently drops late arrivals for `expired` calls (no arrival-time wall-clock cutoff is applied to still-live calls). Rewrites inline base64 images to `files` (`persistImageBlocksAsFileRefs`), appends `[duration: ...]` (`appendToolDuration`), enforces the 256 KiB backstop (`capToolResultContent`), and atomically inserts the `tool_result` row + `acknowledgeClientToolCall` + `enqueueToolResult` inside `withTx`. Frees the connection's admission slot, re-exports `trace_data` spans (`reExportSpans`), closes `HandleMessageTracker`'s `tool.dispatch` span, and emits `message:created` (resuming `handleThread` once `hasPendingClientToolCalls` clears across parallel calls). |
| `workspace:register` | `name: string` (`^[A-Za-z0-9._-]{1,64}$`) | Marks the connection as headless workspace `name` (`boundless --workspace`), publishes its tools and host via `advertiseWorkspaceSession`, and runs `reconcileWorkspaceSessions()`. |
| `ping` | *(none)* | Marks `conn.heartbeatSeen = true` and answers `{ "type": "pong" }`. Rides the client's JS timer loop rather than transport-level WebSocket ping frames that the runtime can answer while the JS thread is wedged. |

### Session Configure and Capability Fallback

`session:configure` splits per-session prompt context into `systemPromptAddition` (varying text placed in the `developer`-role tail message) and `frozenSessionPrompt` (bytes held constant for the session's lifetime — in `boundless`, `<git-context>` and `<context-files>` — placed in the cached `systemPrompt`; see [Agent System — Session-frozen prompt](agent-system.md#session-frozen-prompt)). Every `session:configure` replaces both fields, clearing either when omitted.

`BoundClient.configureTools(tools, { systemPromptAddition, frozenSessionPrompt, legacySystemPromptAddition })` negotiates the split per socket using `session:capabilities`:

- **Before `session:capabilities` arrives (or against a daemon that omits `"frozen-session-prompt"`):** Sends only `systemPromptAddition`, populated from `legacySystemPromptAddition` (or `[frozenSessionPrompt, systemPromptAddition].join("\n")`).
- **Once `session:capabilities` advertises `"frozen-session-prompt"`:** Sends `systemPromptAddition` and `frozenSessionPrompt` as separate fields. If `onopen` already replayed the legacy form before the capability frame arrived, `BoundClient` immediately resends `session:configure` in the split form; replace-all semantics on the server guarantee the frozen block is stored once without duplication.

On every reconnect, `BoundClient` resets `daemonCapabilities` to empty so landing on an older daemon build never leaks a capability negotiated on a prior socket.

### Client Tool Dispatch, Aux Admission, and Workspaces

- **Single tool provider per thread (`evictOtherToolBearingSessions`):** At most one tool-bearing connection may hold a thread at a time. When a connection with `clientTools.size > 0` subscribes or configures tools on `threadId`, any earlier tool-bearing subscriber on that thread has its subscription, prompt additions, and `client_sessions` row removed and receives `{ "type": "session:evicted", "thread_id": threadId, "reason": "superseded_by_new_tool_session" }`. Unacknowledged tool calls claimed by the evicted connection are immediately re-delivered to the new connection via `redeliverPendingToolCalls`. `BoundClient` drops the evicted thread from its subscription set so a reconnect does not resubscribe and evict the newer session back. The `boundless` TUI shows an error banner; re-selecting the same thread in `/attach` sends a fresh `thread:subscribe`, which (with the connection's `session:configure` still on file) re-records affinity and evicts the other session in turn. `boundless --acp` rejects the in-flight prompt on eviction (no idle status would ever resolve it) and resubscribes on the session's next prompt.
- **Parent-session inheritance and FIFO admission for aux threads:** Auxiliary child threads (`threads.parent_thread_id IS NOT NULL`) have no direct `/ws` subscribers. `subscriptionCandidates(threadId)` resolves client tools and dispatches `tool:call` frames through the parent thread's subscribed connection (one hop; nested aux dispatch is excluded). While the parent thread's own client tool calls dispatch immediately, child-thread calls share a per-connection in-flight cap (`maxInflightClientToolsPerSession`, defaulting to `DEFAULT_MAX_INFLIGHT_CLIENT_TOOLS_PER_SESSION`) and wait in a FIFO queue (`assignQueuedClientToolCallConnection` + `drainQueueForConnection`) so concurrent `yard` / background-aux fan-outs cannot overwhelm a single `boundless` client or starve the operator's foreground turn.
- **Cross-host client tools ([invariant #21](../invariants.md#21-client-tools-relay-to-the-session-host-affinity-is-an-optimization)):** When no local connection holds tools for `threadId`, `ConnectionRegistry.getClientToolsForThread` falls back to synced remote `client_sessions.client_tools` (`listRemoteClientToolsForThreads`) and synced workspace advertisements (`listRemoteWorkspaceSessionsForThreads`). Executing such a tool relays `client_tool` over `durable_work` to the session host and awaits `client_result`.
- **Headless workspaces (`workspace:register`):** `reconcileWorkspaceSessions` reads `listLiveThreadWorkspaceBindings` (`name` or `name@host`), server-subscribes matching workspace connections (`attachWorkspaceThread`, emitting `workspace:thread_bound`), and detaches unbound threads (`workspace:thread_unbound`). Interactive tool-bearing sessions always take precedence over workspace sessions in either attach order. If a relayed `client_tool` call naming a `workspace` arrives before its binding row has replicated, `attachWorkspaceOnDemand` attaches the local workspace immediately and holds it for `WORKSPACE_ON_DEMAND_GRACE_MS` (`5m`) while replication catches up.

### Server-Push Frames

Frames are pushed only to sockets with `readyState === 1` (`WebSocket.OPEN`). Wire shapes fall into two conventions — `{ type, data }` envelopes (which `BoundClient` unwraps to `data` on emit) and flat frames:

| Frame `type` | Wire shape | Scope | Source & payload summary |
|---|---|---|---|
| `session:capabilities` | Flat | Connection (`open`) | `{ capabilities: ["frozen-session-prompt"] }`. |
| `session:welcome` | Flat | Connection (`open`) | `{ version, commit_hash }` from `getBuildInfo()`. |
| `session:evicted` | Flat | Evicted connection | `{ thread_id, reason: "superseded_by_new_tool_session" }`. |
| `pong` | Flat | Connection | Reply to client `ping`. |
| `error` | Flat | Connection | `{ code, message, call_id? }` validation or handler error. |
| `message:created` | `{ type, data }` | Thread subscribers | Full `Message` row (from `message:created` or assistant re-emit `message:broadcast`); assistant rows are enriched with `metadata.cache_usage` (`{ read, write }`) from the latest `turns` row when nonzero. |
| `stream:chunk` | Flat | Thread subscribers | `{ thread_id, chunk: WsStreamChunk }` (`text`, `thinking`, `tool_use_start`, `tool_use_args`, `tool_use_end`, `done`), serialized once per chunk across viewports. |
| `thread:status` | Flat | Thread subscribers | `{ thread_id, active, state, tokens, model }` derived from `status:forward`; the latest non-idle frame per thread is cached and seeded on `thread:subscribe` (idle when no turn is live). |
| `context:debug` | `{ type, data }` | Thread subscribers | `{ thread_id, turn_id, debug: ContextDebugInfo }`. |
| `alert` | `{ type, data }` | Thread subscribers | Persisted `alert` `Message` row. |
| `aux:started` / `aux:completed` | `{ type, data }` | Parent thread subscribers | Lifecycle of child aux invocations (`{ thread_id, parent_thread_id, agent_name?, call_id?, background? }`); in-flight foreground and background `aux:started` frames replay on `thread:subscribe` until their `aux:completed`. |
| `yard:execution` | Flat | Thread subscribers | `{ type: "yard:execution", ...YardExecutionEvent }`; active non-terminal traces are cached in `YardExecutionCache` and replayed on `thread:subscribe`. |
| `background:count` | Flat | Thread subscribers | `{ thread_id, count }` server-recomputed in-flight background tool count; also seeded on `thread:subscribe`. |
| `mcp:progress` | Flat | Thread subscribers | `{ thread_id, server, tool, progress, total?, message? }` forwarded from MCP `notifications/progress`. |
| `llm:refusal` / `llm:fallback` | `{ type, data }` | Thread subscribers | Classified provider refusal and refusal-fallback substitution outcome. |
| `llm:rate_limit_parked` / `llm:rate_limit_park_cleared` | `{ type, data }` | Thread subscribers | Single-route usage-limit park (`resets_at`, `resume_at`, `resume_task_id`) and its resolution (`resumed \| superseded \| cancelled`). |
| `tool:call` / `tool:cancel` | Flat | Claiming connection | Client tool invocation (`{ call_id, thread_id, tool_name, arguments, trace_context? }`) and cancellation (`{ call_id, thread_id, reason }`). |
| `workspace:thread_bound` / `workspace:thread_unbound` | Flat | Workspace connection | `{ thread_id }` notifications when `reconcileWorkspaceSessions` attaches or detaches a bound thread. |
| `task:updated` | `{ type, data }` | All connections | `{ taskId, status: "completed" }` on `task:completed`. |
| `file:updated` | `{ type, data }` | All connections | `{ path, operation: "created" \| "modified" \| "deleted" }` on post-commit `file:changed`. |
| `mcp_challenges:updated` | `{ type, data }` | All connections | `{}` whenever `change_log` records a write to `mcp_auth_challenges`. |
| `mcp_elicitations:updated` | `{ type, data }` | All connections | `{ kind: "created", elicitation }` or `{ kind: "resolved", id, action }`. |

---

## `@bound/client` SDK Boundary

**Source:** `packages/client/src/client.ts`, `packages/client/src/types.ts`, `packages/client/src/tracing.ts`

`@bound/client` isolates consumers (`@bound/web` SPA, `@bound/less`, `@bound/cli`) from raw REST paths, WebSocket reconnect state machines, and client-tool trace propagation:

- **Origin resolution and typed errors:** `new BoundClient(baseUrl = "")` strips trailing slashes and derives `wsUrl` (`${baseUrl}/ws` when given, `ws(s)://${window.location.host}/ws` in browsers, or `ws://localhost:3001/ws` in non-browser runtimes). Non-2xx HTTP responses parse `{ error, details }` and throw `BoundApiError(message, status, details)`; network/socket failures throw `BoundNotRunningError(baseUrl, { cause })`. Every HTTP call records `bound.client.http.requests` and `bound.client.http.request.duration` metrics. (Browser views that consume deeply nested Hono route types directly — `/api/metrics` and `/api/mcp-apps` — additionally use `hc<AppType>("/")` in `packages/web/src/client/lib/api.ts`; see [Web UI — Data Fetching and State](web-ui.md#data-fetching-and-state).)
- **Connection state and reconnect replay:** `connect()` resolves on the first `open` and rejects only if the initial handshake times out (`10s`) or errors before opening. Thereafter `BoundClient` owns automatic reconnection (`RECONNECT_BASE_MS = 1_000` doubling to `RECONNECT_MAX_MS = 30_000` with `0.5x–1.5x` jitter, until `disconnect()` sets `shouldReconnect = false`), exposes synchronous `connectionState` (`"disconnected" | "connecting" | "connected"`) alongside `"connection:state"` events, and on every `onopen` replays state in strict order: `sendSessionConfigure()` -> `workspace:register` (if `registerWorkspace(name)` was called) -> `thread:subscribe` for every ID in `subscriptions`.
- **Daemon build tracking and cached state:** On `session:welcome`, `noteDaemonBuild` pins `initialDaemonBuild` and updates `daemonBuild`; if a later reconnect reports a different `version` or `commit_hash`, `daemonVersionChanged` turns `true` and `"daemon:version_changed"` fires (`boundless` uses this to re-exec cleanly between turns). `background:count` frames are cached in `backgroundCounts` (`getBackgroundCount(threadId)`) so components mounting after `subscribe()` read current server state immediately.
- **Outbound turn and context helpers:** `sendMessage(threadId, content, options)` opens a `bound.client` `client.send-message` span, injects W3C `trace_context`, computes `tz_offset` (`-new Date().getTimezoneOffset()` unless overridden or suppressed with `null`), normalizes `fileId`/`fileIds`, and sends `message:send`. `stageContext(threadId, content)` sends `context:stage`.
- **Client-tool execution and span shipping (`ClientTracingSession`):** When `onToolCall(handler)` is registered, incoming `tool:call` frames execute automatically through a per-connection `ClientTracingSession` (`tracing.ts`, lazily created and closed on socket teardown). When `trace_context` carries a `traceparent`, `wrapToolCall` parents an `INTERNAL` `client-tool.execute` span (`bound.client-tool` tracer, `InMemorySpanExporter` + `SimpleSpanProcessor`) directly under the server's `tool.dispatch` `SpanContext` — intentionally omitting a redundant OTel `Link` that would demote `CHILD_OF` to `FOLLOWS_FROM` in Jaeger — and attaches the finished `SerializedSpan[]` JSON as `trace_data` on `tool:result` for server-side `reExportSpans`.

---

## `@bound/platforms`

`packages/platforms/src/` connects Bound to external messaging services and scheduled/polled event sources without coupling `@bound/agent` to platform SDKs.

### `PlatformMcpRegistry` and MCP Events

**Source:** `packages/platforms/src/mcp-registry.ts`, `packages/platforms/src/events-protocol.ts`, `packages/platforms/src/persist-event-attachments.ts`, `packages/cli/src/commands/start/mcp-events.ts`

`PlatformMcpRegistry` manages every in-process platform MCP server on a host (`registerServer` / `unregisterServer`), external MCP servers that advertise the MCP Events extension (`registerExternalEventServer` + `McpEventServerSync`), active event subscriptions (`activateSubscription`, `stopSubscription`, `reconnectAll`), cross-host tool discovery (`startRemoteToolRefresh`), and per-thread tool/instruction scoping (`getToolsForThread`, `getReadOnlyPlatformTools`, `getInstructionsForThread`).

- **Protocol `2026-07-28` and SEP-3415 (`io.modelcontextprotocol/events`):** `registerServer(name, server)` links an `InMemoryTransport` pair, serves the connector via `serveStdio(..., { legacy: "reject" })`, and pins its SDK `Client` to protocol revision `2026-07-28` with `capabilities.extensions["io.modelcontextprotocol/events"]`. `server/discover` supplies capabilities and server-authored `instructions` (surfaced only to threads bound to that connector), and if `tools.listChanged` is advertised, the registry opens a `subscriptions/listen` stream for `notifications/tools/list_changed`. External `mcp.json` and cluster-registered MCP servers advertising `io.modelcontextprotocol/events` join the same subscription and `connector` tool machinery via `McpEventServerSync` (refusing any external server whose name collides with an in-process platform connector).
- **Push and poll subscriptions:**
  - *Push (`events/stream`):* Opens one long-lived, non-expiring request per handle under an `AbortController` (serialized per server so the first unclaimed `notifications/events/active` binds the pending request's `_meta["io.modelcontextprotocol/subscriptionId"]`). Subsequent `event`, `heartbeat`, `error`, and `terminated` notifications route strictly by subscription ID, with `eventMatchesParams` re-verified defensively before buffering. Buffered events flush every `2s` through `deliverBatch()`. A 3-heartbeat silence watchdog or unexpected stream end reopens with jittered exponential backoff (`1s`..`60s`); `terminated` with `NotFound` or `Unsupported` re-runs `events/list` and resubscribes once, while other termination codes (such as `Forbidden`) stop the in-memory stream without deleting the synced handle.
  - *Poll (`events/poll`):* Polls with `{ name, arguments, cursor }`; `hasMore: true` re-polls immediately, otherwise waits `max(nextPollMs, 1000)` with exponential error backoff up to `60s`.
- **Image offloading and single-vehicle intake (`deliverBatch`):**
  1. Filters events with `compareCursors(cursor, storedCursor) > 0`, deduplicates against a 500-entry `eventId` window, and rewrites any inline-base64 image blocks (at any nesting depth) to synced `files` rows (`connector-attachment/<deterministic-uuid>/<filename>`) + `{ type: "file_ref", file_id, media_type }` blocks via `persistEventImageAttachments` (keyed deterministically from the intake idempotency key and block index so crash replays never duplicate blobs).
  2. Delivers each event through **one** path so events never double-appear in history:
     - *Leader-local (`!hubSiteId || hubSiteId === siteId`):* Inserts passive `durable_work` rows (`kind: "connector_intake"`, `target_site_id = siteId`, `ref_id = threadId`, 7-day TTL, `idempotency_key = connector_intake:<handleId>:<eventId>`), consumed when `Scheduler` builds the woken task's `tool_result` via `buildEventWakeupContent`.
     - *Spoke leader in a hub cluster (`hubSiteId !== siteId`):* Routes an active `kind: "intake"` `durable_work` request to `hubSiteId` (`idempotency_key = intake:<server>:<eventId>`, 5-minute TTL) first; only when that idempotency fence inserts does it write the synced `role: "developer"` `messages` row that the hub's `RelayProcessor` claims.
  3. Advances `connector_handles.cursor` (skipping `null` or unchanged cursors and suppressing heartbeat-only writes while push events sit unflushed so LWW `change_log` traffic stays bounded), then emits `connector:event` (`trigger_key: "connector:event:<handleId>"`).
- **Remote tool discovery and loop activity:** `startRemoteToolRefresh` runs on every host (eagerly at startup, on `connector:handle_synced`, and every `15m`, coalescing concurrent passes) over fresh remote hosts in `hosts.platforms` (`listFreshRemotePlatforms`, 5-minute freshness window), paging `tools/list` via `platform_request` relay with one transient retry and preserving MCP annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`). For typing indicators, the registry forwards local `status:forward` events as `notifications/bound/activity { params, state: "working" | "idle" }` to matching `message.received` subscriptions, and listens to `task:status` / `task:completed` so turns executed on another host clear typing as soon as the replicated task row leaves `running`/`claimed`.

### `PlatformLeaderElection`

**Source:** `packages/platforms/src/leader-election.ts`, `packages/cli/src/commands/start/server.ts`, `packages/cli/src/commands/start/mcp-events.ts`

`PlatformLeaderElection` coordinates eventual single-leader ownership per intake seat through an LWW `cluster_config` row (`key = "platform_leader:<seat>"`, written through `withChangeLog` with a `deleted = 0` conflict reset). `withChangeLog` emits `changelog:written` after `COMMIT`, which queues the claim for `WsTransport` push; a bare `createChangeLogEntry` would leave claims to the periodic consistency backfill (#659). Because `cluster_config` is replicated asynchronously via LWW rather than a distributed mutual-exclusion lock, concurrent claims (cold cluster boot, partition/reconnect, or standby takeover before a sleeping host wakes) can briefly overlap until sync converges and the losing host demotes itself:

- **Cluster seats:** `startNode` runs independent elections for `platform_leader:mcp-platforms` (in-process Discord and Telegram servers, when `platforms` config has connectors), `platform_leader:mcp-events:<server>` (one per connected external MCP server advertising `io.modelcontextprotocol/events`), `platform_leader:rss` (`RssPoller`), and `platform_leader:check` (`CheckRunner`). RSS and pre-checks therefore run even when no `platforms` config exists.
- **Liveness, promotion, and convergence/demotion:** Host freshness comes from `hosts.modified_at` (refreshed every `HOST_HEARTBEAT_INTERVAL` = 120s by `startHostHeartbeat` in `@bound/core`). The effective threshold is `max(failover_threshold_ms, 2.5 × HOST_HEARTBEAT_INTERVAL)` (`effectiveFailoverThresholdMs`; default threshold `300s`): a threshold at or below the heartbeat interval made live leaders look stale for most of each heartbeat period, so standbys took the seat from healthy leaders and the two hosts swapped it indefinitely (#659). A raised value logs one warning at construction. On `start()`, a host claims the seat if unset or already self-owned, and otherwise polls the leader's `hosts.modified_at` every `threshold / 3`, promoting itself once stale. Both immediately after `connect()` in `claimLeadership` and every `threshold / 3` in `startOwnershipWatch`, the host re-reads `cluster_config`: if another `site_id` won or replaced the seat via LWW, the superseded host logs `Platform leadership lost to rival` with `rival_site_id`, calls `disconnect()`, and returns to standby so ownership converges to one active leader.

### Platform-Native Commands (`PlatformCommandSpec`)

**Source:** `packages/platforms/src/platform-commands.ts`, `packages/cli/src/commands/start/server.ts`

`PlatformCommandSpec` (`{ name, description, options, restricted, handler }`) decouples deterministic slash commands (such as `/model`, constructed by `createModelCommandSpec` in `@bound/agent`) from LLM inference. Connectors register or parse the command shape and invoke `handler` directly on the leader with zero agent-loop or model involvement, ensuring an operator can switch models from Discord or Telegram when the currently selected model is failing. When `restricted: true`, connectors enforce their `allowed_users` gate before calling `handler`.

### Discord MCP Connector

**Source:** `packages/platforms/src/setup-platform-servers.ts`, `packages/platforms/src/connectors/discord-server.ts`, `packages/platforms/src/connectors/discord-typing.ts`

`setupDiscordServers` dynamically imports `discord.js`, constructs a client with `DirectMessages`, `MessageContent`, `Guilds`, and `GuildMessages` intents, and calls `discordClient.login(token)` **before** `registry.registerServer` so a bad token fails fast without advertising dead tools to the cluster. After initial login succeeds, `wireGatewaySessionRecovery` guards against terminal gateway deaths while leadership is held: both the `invalidated` event and a 60s `isReady()` watchdog (`notReadyThresholdMs = 5m`) run a serialized `destroy() -> exponential backoff (5s, 5 attempts) -> login()` recovery loop that re-arms on later watchdog cycles if an outage outlasts one round. Managed `PlatformCommandSpec` entries are registered via `upsertManagedCommands` (`fetch` + per-command `edit`/`create` on `CHAT_INPUT` type `1`, never bulk `PUT` `set()`), preserving out-of-band global commands such as message context menus.

`createDiscordServer` maintains a 1,000-event replay buffer keyed by Discord snowflake cursors (`msg.id` / `interaction.id`, monotonic across restarts):

- **Events (`push` and `poll`):**
  - `message.received` (requires `{ channel_id }`): Drops bot authors and non-text channels. `allowed_users` gates **DMs only**; guild text channels are gated by the explicit channel subscription plus `assertBotCanViewChannel` (which rejects with `Forbidden` *only* when guild, bot member, and channel permissions all resolve and `ViewChannel` is definitively absent, avoiding false rollbacks on cold failover caches). Attachments are fetched from the Discord CDN (30s timeout): sniffable images whose base64 fits `PROVIDER_IMAGE_BASE64_MAX_BYTES` become image blocks (rewritten to `files` `file_ref`s by the registry), while oversized images and non-images `>= 1 MiB` become metadata `file_ref`s.
  - `interaction.received` (`{}`): Unmatched slash commands and context-menu commands defer ephemerally (`deferReply({ ephemeral: true })`), store the interaction under a UUID `callback_id` (14-minute TTL), and emit `{ callback_id, interaction_type, user, channel_id, command?, target_message? }`.
- **Tools and typing:** Exposes `discord_send_message` (`<= 2000` chars, text-based channels), `discord_respond_interaction` (edits the stored ephemeral reply), and `discord_list_channels` (`readOnlyHint: true`, combining `allowed_users` DM resolutions with visible guild text channels). `createTypingTracker` pulses `sendTyping()` every `8s` (120s cap) when a subscribed `message.received` stream receives a message or `notifications/bound/activity` signals `"working"`, re-pulsing after `discord_send_message` while active and stopping on `"idle"` or `close()`.

### Telegram MCP Connector

**Source:** `packages/platforms/src/setup-platform-servers.ts`, `packages/platforms/src/connectors/telegram-api.ts`, `packages/platforms/src/connectors/telegram-server.ts`

`setupTelegramServers` builds a fetch-backed `TelegramApi` (`POST https://api.telegram.org/bot<token>/<method>`; `TelegramApiError` strips URLs so bot tokens never leak into logs or tool errors) and validates credentials via `getMe` before calling `createTelegramServer` and `registry.registerServer` (closing any started poller if registration throws). Because Telegram rejects concurrent `getUpdates` callers with HTTP `409`, `setupTelegramServers` runs exclusively inside the `platform_leader:mcp-platforms` `connect()` hook.

`createTelegramServer` long-polls `getUpdates` (`30s` timeout, confirming processed offsets on the next poll and on `close()`, with `1s`..`60s` retry backoff) and maintains a 1,000-event replay buffer:

- **Sender gate and cursors:** Unlike Discord guild channels, Telegram bots are publicly addressable by username and cannot rely on chat membership alone. `allowedUsers` unions `config.allowed_users` with `telegramIdentitiesFromAllowlist(allowlist)` (`allowlist.users.<name>.platforms.telegram`) and gates **both private chats and groups/supergroups** (`channel` posts are ignored; an empty allowlist denies everyone). Event IDs are `<chat_id>:<message_id>`, while replay cursors use a monotonic microsecond receive-time string (`nextCursor()`) rather than Telegram's `update_id`, which the Bot API resets after idle periods.
- **Commands, events, and attachments:** Leading `/command` or `/command@bot` messages matching a `PlatformCommandSpec` execute deterministically and reply inline without emitting an MCP event. Remaining messages emit `message.received` (filtered by numeric string `chat_id`, offering `push` and `poll`; `assertAccess` rejects non-allowlisted private chats and definitive `400`/`403` `getChat` failures with `Forbidden`). Photos and image documents `< 1 MiB` are downloaded via `getFile` and rewritten to `files` `file_ref` blocks by the registry; larger images and `audio`/`video`/`voice`/`sticker`/documents surface as `{ type: "file_ref", file_id, filename, size }` carrying Telegram's reusable `file_id`.
- **Tools and typing:** Exposes `telegram_list_chats` (`readOnlyHint: true`, pairing allowlisted private chats with groups seen since startup — the Bot API has no chat-enumeration endpoint), `telegram_get_chat` (`readOnlyHint: true`), `telegram_send_message` (`<= 4096` chars, optional `HTML` / `MarkdownV2` `parse_mode` and `reply_to_message_id`), `telegram_send_photo` and `telegram_send_document` (`<= 1024`-char caption, HTTPS URL or Telegram `file_id`), `telegram_send_chat_action`, and `telegram_set_reaction`. Typing pulses `sendChatAction("typing")` every `4.5s` (10-minute cap) and re-pulses after outbound sends while active.

### Connector Handles and the `connector` Tool

**Source:** `packages/platforms/src/connector-tool.ts`, `packages/platforms/src/connector-handle.ts`, `packages/web/src/server/routes/connectors.ts`

Non-event-task threads receive read-only platform tools (`readOnlyHint === true`) plus the unified `connector` tool (`action: "list" | "channels" | "attach" | "detach"`), while event-task threads receive their bound server's full tool set via `getToolsForThread(threadId)`:

- `list` — unions local and synced `hosts.platforms` platform servers alongside local and fresh-peer external MCP servers advertising `io.modelcontextprotocol/events`.
- `channels` — follows `events/list` pagination (up to `MAX_EVENT_LIST_PAGES = 50`, appending an explicit `truncationNotice` on cursor loops or page-cap stops) locally or via `remotePlatformRequest`, annotating each event descriptor with its bound `connector_handles`.
- `attach` — derives a deterministic `connectorHandleId(server, event, args)`, validates `delivery_mode` against the event's `delivery` array (defaulting to `"push"` when offered), inserts the delivery `threads` row (`interface: "platform"`), `event` `tasks` row (`trigger_spec: "connector:event:<handleId>"`), and `connector_handles` row, and activates immediately if local. Permanent subscription rejections (`InvalidParams`, `NotFound`, `Forbidden`, `Unsupported`) soft-delete all three rows immediately (or handle + task when rejected asynchronously on leader sync via `activateSyncedHandle` / `activateSyncedExternalHandle`).
- `detach` (and `DELETE /api/connectors/bindings/:id`) — soft-deletes `connector_handles` and its `tasks` row and stops any local subscription. `PATCH /api/connectors/bindings/:id` updates `model_hint` on the backing `tasks` and `threads` rows (`409` if the backing task row is missing).

### RSS Feed Poller (`RssPoller`)

**Source:** `packages/platforms/src/rss-poller.ts`, `packages/web/src/server/routes/rss.ts`

`RssPoller` is the pull-side sibling of webhook ingress, running under `platform_leader:rss`. Creating a feed (`POST /api/rss-feeds` or `boundctl rss`) provisions a delivery `threads` row (`interface: "rss"`), an `event` `tasks` row (`trigger_spec: "rss:<name>"`), and a deterministic `rss_feeds` row (`deterministicUUID(BOUND_NAMESPACE, "rss:<name>")`, default cadence `900s`, floor `MIN_POLL_INTERVAL_SECONDS = 60s`).

- **Cadence and SSRF-pinned fetching:** `tick()` scans active feeds every `30s` (skipping overlapping ticks) and polls due feeds. On each hop (up to `MAX_REDIRECTS = 10` manual redirects under a shared `30s` `AbortSignal` deadline), `validateDestination` enforces `http:`/`https:`, races DNS resolution against the abort signal, and rejects private/loopback/reserved addresses (`isBlockedAddress`); `fetchValidatedUrl` then issues the request through `node:http` / `node:https` with a custom `lookup` pinned to that validated IP so DNS rebinding cannot switch targets between validation and connect while preserving `Host` and TLS SNI. Responses are capped at `5 MiB` (`MAX_RSS_BODY_BYTES`), honor in-memory `ETag` / `Last-Modified` validators (`304 Not Modified`), and retry failed fetches in `min(cadence, 5m)` (`FAILURE_RETRY_MS`).
- **Lenient parsing, seeding, and post-commit wakeups:** `parseFeed` extracts RSS 2.0 `<item>` and Atom `<entry>` blocks without external XML dependencies (stripping tags, decoding entities, capping summaries at `4096` chars, and deriving `guid` from `<guid>`/`<id>`, `<link>`, or `title|published`). When `rss_feeds.seen_guids === null` (first poll of a new feed, or after `PATCH /api/rss-feeds/:id` changes `url`), the poller seeds `seen_guids` without delivering backlog items; if a `2xx` body on an unseeded feed parses to zero items, it logs a diagnostic head preview and schedules a 5-minute retry. On subsequent polls, unseen items are ordered oldest-first, written to `durable_work` (`kind: "rss_intake"`, `idempotency_key = rss:["<name>","<guid>"]`, 7-day TTL, `ref_id = feed.thread_id`) alongside the updated `seen_guids` array (capped at `RSS_SEEN_GUIDS_CAP`) in one SQLite transaction, flushed via `emitDurableWorkWritten` after `COMMIT` ([invariant #6](../invariants.md#6-events-after-commit)), and signaled with `connector:event` (`trigger_key: "rss:<name>"`).

### Scheduled Pre-Check Runner (`CheckRunner`)

**Source:** `packages/platforms/src/check-runner.ts`, `packages/core/src/repositories/check-bindings.ts`, `packages/web/src/server/routes/checks.ts`, `packages/cli/src/commands/start/server.ts`

`CheckRunner` executes zero-LLM scheduled probes under `platform_leader:check`, waking an agent turn only when a probe's condition trips. Both `/api/checks` and `boundctl check` share `createCheckBinding` / `updateCheckBinding` / `deleteCheckBinding` in `@bound/core`, provisioning a delivery `threads` row (`interface: "check"`), an `event` `tasks` row (`trigger_spec: "check:<name>"`), an optional headless `workspace` binding (`setTaskWorkspaceBinding`, `name` or `name@host`), and a deterministic `checks` row (`deterministicUUID(BOUND_NAMESPACE, "check:<name>")`, `command <= 8192` chars, cadence floor `MIN_CHECK_INTERVAL_SECONDS = 60s`, timeout clamped to `1..MAX_CHECK_TIMEOUT_SECONDS`).

- **Sandboxed execution (`createCheckExec`):** Every `15s`, `tick()` scans non-paused (`paused === 0`) checks whose synced `last_run_at` is past `interval_seconds` (preventing early re-runs across leader failovers and guarding per-check concurrency via `running`). Commands run inside the host's `unkernel` sandbox guest wrapped in `loopContextStorage.run({ threadId: check.thread_id })` — never in a host shell — so bridged MCP commands resolve thread context. `stdout` and `stderr` are capped at `16 KiB` (`MAX_CHECK_OUTPUT_CHARS`) after computing the SHA-256 `output_hash` of full `stdout`. Sandbox unavailability or infrastructure throws stamp `last_run_at` and `last_error` without waking the task so broken hosts do not spin.
- **Trigger evaluation, seeding, and dry runs:**
  - `on_nonzero` fires when `exitCode !== 0 || timedOut`.
  - `on_nonempty` fires when `stdout.trim().length > 0`.
  - `on_change` compares `output_hash` against `checks.last_output_hash`; when `last_output_hash === null` (first run, or after `updateCheckBinding` changes `command` or `trigger_mode`), it seeds `last_output_hash` without firing.
  - Quiet and seeded runs update `checks` (`last_run_at`, `last_exit_code`, `last_error = null`, and `last_output_hash` for `on_change`) and spend zero LLM tokens. Fired runs write a passive `durable_work` row (`kind: "check_intake"`, `idempotency_key = check-<name>-<slot>`, 7-day TTL, `ref_id = check.thread_id`) and update `checks` (`last_fired_at`) in one transaction, flush `emitDurableWorkWritten` after `COMMIT`, and emit `connector:event` (`trigger_key: "check:<name>"`).
  - `POST /api/checks/:id/run` invokes `runCheck(check, { dryRun: !fire })`: by default (`fire` omitted or `false`) it executes the command and returns the `CheckRunResult` preview without mutating `checks` or enqueuing intake; `{ "fire": true }` runs the full persistence and wakeup path.
