# Bound System Architecture

## Overview

Bound is a distributed, model-agnostic personal agent daemon built as a 13-package Bun workspace monorepo (12 TypeScript runtime packages plus the `@bound/docs` Astro/Starlight operator site). Every host stores state in a local SQLite database (`bun:sqlite`, WAL mode, `STRICT` tables) and replicates synced tables across a hub-and-spoke cluster over an authenticated, encrypted WebSocket protocol.

`bun run build` (`scripts/build.ts`) compiles three standalone binaries:

- **`bound`** (`packages/cli/src/bound.ts`) — the node daemon and OS service supervisor. Under a service unit, `bound supervise` (`packages/cli/src/commands/service/supervisor.ts`) runs `bound start` as its child, respawns it on the restart exit code (re-reading `<data_dir>/service.env` first), and records its pid, start time, commit, and capabilities in `<data_dir>/supervisor.json`. `bound service upgrade` replaces a supervisor that advertises `reexec` and whose commit differs from the new build by writing `<data_dir>/supervisor.reexec`: the supervisor drains the daemon, then on POSIX `execve`s the installed binary with its own argv, keeping its pid so launchd and systemd track the same process. On Windows it exits with `SUPERVISOR_RELAUNCH_EXIT_CODE` (76) and `bound-service.exe` starts `<exec> supervise` again inside the same service process and kill-on-close job, so a detached rollout child in that job survives; the helper sets `BOUND_SERVICE_RELAUNCH=1` on every supervisor it starts, and a Windows supervisor advertises `reexec` only when that variable is present, so a supervisor under an older helper keeps the daemon-only restart. Before staging `.next` files, `service upgrade` compares `statfs` free space on the bin directory's volume with the incoming binaries plus, on POSIX, the `.prev` copies (the Windows swap renames instead of copying) and fails with both byte counts, which the rollout outcome file carries into the halt; after a verified upgrade it prunes `.next`/`.tmp`/`.failed`/`*.old` leftovers and every `.prev` outside the current rollback set. A running node (`startNode` in `packages/cli/src/commands/start/index.ts`) binds two HTTP/WebSocket listeners:
  - **Sync port** (`PORT`, default `3000`; `BIND_HOST`, default `localhost`, `0.0.0.0` on hubs) — peer WebSocket replication on `/sync/ws` and inbound webhook delivery on `POST /webhook/:name`.
  - **Web port** (`WEB_PORT`, default `3001`; `WEB_BIND_HOST`, default `localhost`) — Hono REST routes (`/api/*`), OpenAI Responses endpoint (`/v1/responses`), client WebSocket sessions (`/ws`), and the embedded Svelte 5 SPA.
- **`boundctl`** (`packages/cli/src/boundctl.ts`) — local administration CLI for keys, skills, webhooks, sync inspection, config consolidation, and backups.
- **`boundless`** (`packages/less/src/boundless.tsx`) — Ink terminal UI and stdio Agent Client Protocol (`--acp`) coding client that attaches to `bound` over `/ws` and exposes host-scoped file, tree-sitter, and sandboxed shell tools.

See [`docs/README.md`](../README.md) for how maintainer design guides, dated RFCs (`docs/design/specs/`), [`docs/invariants.md`](../invariants.md), and the public operator docs (`packages/docs/`) divide responsibility.

## Package Dependency Graph

Arrows point from importer to dependency (`A --> B` means `A` depends on `B`; redundant transitive edges are elided where reachable through an intermediate package, and the table below lists every direct workspace dependency):

```text
      @bound/less                        @bound/cli
   (boundless: TUI,               (bound, boundctl, startNode)
   ACP, OS sandboxes)                    /          \
      |          \                      v            v
      |           \               @bound/web ----> @bound/agent
      |            \           (Hono, /ws, SPA)   (loops, tools,
      |             v             /               sched, relay)
      |        @bound/client <---+           /      |       |     \
      |         (HTTP + WS)                 /       |       |      \
      |              |                     v        v       v       v
      |              |             @bound/loop  @bound/  @bound/  @bound/
      |              |              (engine)   platforms sandbox   sync
      |              |                 |      (Discord/  (VFS,   (/sync/ws,
      |              |                 |       Telegram  OCC,    reducers,
      |              |                 |      MCP, RSS) unkernel) spool)
      \              v                 v       /    \       |       |
       +--------> @bound/llm <---------+------+      +----->+       |
               (AI SDK drivers,                             v       v
               catalog, router)                            @bound/core
                      |                                  (SQLite, outbox,
                      |                                Kysely repos, config)
                      v                                         |
                      +------------> @bound/shared <------------+
                                  (types, Result, events,
                                 HLC, Zod schemas, OTel)
```

| Package | Workspace dependencies | Responsibility |
|---|---|---|
| `@bound/shared` | *(none)* | Domain types, `SyncedTableName` / `TABLE_REDUCER_MAP`, `RELAY_KIND_REGISTRY`, `Result<T, E>`, typed event bus, HLC, `.strict()` Zod config schemas, OpenTelemetry bootstrap, Shiki/tree-sitter helpers. |
| `@bound/core` | `shared` | SQLite schema and migrations, transactional `change_log` outbox, Kysely read repositories, `durable_work` and dispatch CRUD, QuickJS `config.js` loader, `AppContext`, vault key ring. See [Core Infrastructure](core-infrastructure.md). |
| `@bound/sync` | `shared`, `core` | `mlkem1024-mldsa87` handshake, XChaCha20-Poly1305 WebSocket framing on `/sync/ws`, HLC peer cursors, reducers, 64-bucket consistency digests, `SPOOL_TRANSFER`, `change_log` pruning. See [Sync Protocol](sync-protocol.md). |
| `@bound/sandbox` | `shared`, `core` | In-memory VFS (`InMemoryFs`, `MountableFs`, `ClusterFs`), SHA-256 OCC snapshot/diff persistence, `unkernel` Linux guest executor, command bridge. See [Sandbox](sandbox.md). |
| `@bound/llm` | `shared` | Provider drivers over Vercel AI SDK, `ai-sdk-bridge` message/tool-ID sanitization, `models.dev` catalog resolution, `ModelRouter`, per-route cooldown and trial tracking. See [Inference Backends](inference-backends.md). |
| `@bound/loop` | `shared`, `llm` | Reusable `ModularAgentLoop` state machine, stream parser, per-chunk silence timeouts, error classification, runaway circuit breakers. See [Agent System](agent-system.md). |
| `@bound/platforms` | `shared`, `core`, `llm` | In-process MCP platform connectors (Discord, Telegram), `PlatformMcpRegistry`, `PlatformLeaderElection`, `RssPoller`, `CheckRunner`, `connector` tool. See [Web and Platform Interfaces](web-and-discord.md). |
| `@bound/agent` | `shared`, `core`, `sync`, `sandbox`, `llm`, `loop`, `platforms` | `BoundAgentLoop` (`MainAgentLoop` / `AuxAgentLoop`), 8-stage context assembly telescope, native tools, QuickJS `yard` orchestrator, scheduler and task DAGs, MCP client/App/OAuth bridge, `RelayProcessor`, segmented delegation. See [Agent System](agent-system.md). |
| `@bound/client` | `shared`, `llm` | `BoundClient` HTTP and WebSocket SDK consumed by `@bound/web`, `@bound/less`, and `@bound/cli`. |
| `@bound/web` | `shared`, `core`, `sync`, `sandbox`, `llm`, `agent`, `client` | Hono REST and `/v1/responses` server, `/ws` session handler, sync-port `/sync/ws` and `/webhook/:name` listener, Svelte 5 SPA. See [Web and Platform Interfaces](web-and-discord.md) and [Web UI](web-ui.md). |
| `@bound/less` | `shared`, `llm`, `client` | `boundless` terminal TUI and ACP agent, host file/search/tree-sitter tools, OS write-confinement sandboxes (`@microsoft/mxc-sdk` on macOS/Linux, `bound-lowbox` AppContainer on Windows). See [Sandbox](sandbox.md#sandboxing-in-boundless). |
| `@bound/cli` | `shared`, `core`, `sync`, `sandbox`, `llm`, `platforms`, `agent`, `client`, `web` | `bound` (`init`, `start`, `service`, staged rollout) and `boundctl` entrypoints; phased subsystem bootstrap and `AsyncDisposableStack` teardown in `commands/start/`. |
| `@bound/docs` | *(none)* | Public Astro/Starlight operator documentation site (`packages/docs/`). |

## Data Flow

### Message Processing

Inbound work (a Web UI or `boundless` message, a scheduled `task_fire`, or an event wakeup from a platform connector, webhook, RSS feed, or check) enqueues a local `durable_work` row and wakes `ThreadExecutor` on the trigger host:

```text
Ingress (Web /ws, REST, boundless, scheduler task_fire, or intake wakeup)
  |
  v
Persist trigger row to messages (+ change_log) and claim per-thread turn
  |
  v
BoundAgentLoop.run() on the trigger host:
  HYDRATE_FS --------> incrementally sync files rows into ClusterFs + capture pre-snapshot
  ASSEMBLE_CONTEXT --> 8-stage pure pipeline (warm frame reuse or cold telescope rebuild)
  LLM_CALL ----------> stream from local LLMBackend
  |                    (or overlay RELAY_STREAM: ship ContextSegment[] via durable_work,
  |                     await stream_chunk / stream_end rows from remote host)
  v
  PARSE_RESPONSE
  |-- final text ----> RESPONSE_PERSIST (assistant message + turn metrics)
  |
  |-- tool_use ------> TOOL_EXECUTE via unified registry (builtin | sandbox | platform | client)
  |                    |-- remote MCP / platform / client session --> overlay RELAY_WAIT
  |                    v
  |                    TOOL_PERSIST (write tool_call + tool_result immediately)
  |                    `--> next iteration at ASSEMBLE_CONTEXT
  |
  `-- terminal err --> ERROR_PERSIST (role = "alert" row)
  |
  v
FS_PERSIST ----------> SHA-256 OCC diff in BEGIN IMMEDIATE; emit file:changed after COMMIT
  |
  v
QUEUE_CHECK ---------> drain newly queued thread dispatch or return to IDLE
```

### Sync Protocol

Spokes maintain a persistent outbound WebSocket connection (`WsSyncClient`) to the hub's `/sync/ws` endpoint on the sync listener (`:3000`). There are no HTTP push/pull/ack endpoints; authentication, replication, consistency repair, and durable-work transfers all multiplex over `/sync/ws` (see [Sync Protocol](sync-protocol.md) and [`2026-04-15-ws-sync-transport.md`](specs/2026-04-15-ws-sync-transport.md)):

```text
Spoke (WsSyncClient)                                     Hub (/sync/ws, WsTransport)
  |                                                        |
  |== WebSocket upgrade /sync/ws (unauthenticated) =======>|
  |-- HANDSHAKE_INIT (ML-DSA-87 sig + ephemeral KEM pk) -->|  verify keyring + suite + hub id
  |<-- HANDSHAKE_RESPONSE (KEM ct + sig + key confirm) ----|  derive session key (HKDF-SHA512)
  |                                                        |
  |   [All subsequent binary frames encrypted with XChaCha20-Poly1305]
  |                                                        |
  |<-> SNAPSHOT_* (initial seed) + VAULT_KEY_SYNC -------->|  seed empty spoke / sync vault keys
  |-- CHANGELOG_PUSH (missed batches) + DRAIN_COMPLETE --->|  reconnect catch-up + spool drain
  |                                                        |
  |-- local write -> changelog:written                     |
  |-- CHANGELOG_PUSH (coalesced batch, echo-suppressed) -->|  replay via TABLE_REDUCER_MAP
  |<-- CHANGELOG_ACK (applied HLC cursor) -----------------|  advance last_sent + last_confirmed
  |                                                        |
  |-- CONSISTENCY_REQUEST (64-bucket SHA-256 digests) ---->|  skip matched tables/buckets
  |<-- CONSISTENCY_RESPONSE (mismatched bucket rows) ------|
  |-- ROW_PULL_REQUEST / ROW_PULL_RESPONSE / ROW_PULL_ACK >|  heal drifted rows
```

`sync_state.last_confirmed` advances only when `CHANGELOG_ACK` (or `SNAPSHOT_ACK`) arrives — never on optimistic send. Both multi-host `change_log` pruning and unified-delegation history range pointers (`getConfirmedSyncWatermark`) gate on `last_confirmed`.

### Relay Transport (Inference & Tool Calls)

Cross-host RPCs — remote LLM inference, MCP tool/resource/prompt calls, MCP OAuth handoffs and App proxies, model-provider OAuth callbacks, credential mutations, platform requests, and remote `client_tool` calls — travel as rows in the host-local `durable_work` table rather than through `change_log`:

```text
Requester                          Hub                         Target
    |                               |                              |
    |-- insert durable_work         |                              |
    |-- SPOOL_TRANSFER -----------> |                              |
    |<-- SPOOL_TRANSFER_ACK --------|-- SPOOL_TRANSFER ----------> |
    |   (retire local row)          |<-- SPOOL_TRANSFER_ACK -------|-- RelayProcessor claims row
    |                               |                              |-- executes & writes response
    |                               |<-- SPOOL_TRANSFER -----------|
    |<-- SPOOL_TRANSFER ------------|-- SPOOL_TRANSFER_ACK ------> |
    |-- SPOOL_TRANSFER_ACK -------> |                              |
    |-- awaiter claims + acks       |                              |
```

Constraints governing the spool (see [Durable work spool](durable-work-spool.md) and [`2026-08-31-durable-work-consolidation.md`](specs/2026-08-31-durable-work-consolidation.md)):

- **Capability and fencing:** Every peer hop must advertise `hosts.work_spool_capable`; non-advertising hops fail with a typed routing error (legacy `RELAY_*` frames are warn-and-drop with no `relay_outbox` / `relay_inbox` tables). Receivers insert with `INSERT OR IGNORE` fenced by the `(kind, idempotency_key)` unique index, and senders retire a `transferring` row only when `SPOOL_TRANSFER_ACK` echoes its claim token.
- **Local sentinel:** Self-targeted work uses `LOCAL_WORK_TARGET` (`"local"`), including per-thread `dispatch_message` wakeups and `task_fire` rows. Peer-transfer selectors exclude `"local"`, and startup recovery resets any stranded local `transferring` row to `pending`.
- **Three consumer lanes** (keyed off `RELAY_KIND_REGISTRY` in `packages/shared/src/types.ts`):
  1. *Active requests (`sync` and `async`)* — claimed and executed by `RelayProcessor` on the target host.
  2. *Responses* — left in `durable_work` for the requester's token-fenced awaiter (`RELAY_WAIT` / `RELAY_STREAM`); `RelayProcessor` never claims response kinds.
  3. *Passive intake* (`webhook_intake`, `connector_intake`, `rss_intake`, `advisory_event`) — scheduler-owned mailboxes woken via `connector:event`, reconciled locally every 15 minutes regardless of current connector leadership.

## Database Schema

`applySchema` (`packages/core/src/schema.ts`) and `applyMetricsSchema` (`packages/core/src/metrics-schema.ts`) initialize one WAL-mode SQLite database per host with `STRICT` tables. Rather than maintaining a static table list here, inspect `SyncedTableName` and `TABLE_REDUCER_MAP` in `packages/shared/src/types.ts` and `BOUND_TABLE_COLUMNS` in `packages/core/src/db-types.ts` (kept in lockstep with DDL by `db-types.test.ts`).

Tables fall into two storage classes (full rules in [Core Infrastructure](core-infrastructure.md) and [Critical Invariants](../invariants.md)):

1. **Synced tables (`TABLE_REDUCER_MAP`):** Replicated across every node via the transactional `change_log` outbox (`insertRow`, `updateRow`, `updateRowIf`, `softDelete`).
   - **Reducers:** `lww` resolves row conflicts by ISO 8601 `modified_at` (with owner-only guards where blind LWW would clobber terminal state, such as `mcp_auth_challenges.status`); `append-only` (`messages`, `turns`) inserts once by UUID `id` (`ON CONFLICT(id) DO NOTHING`) when `modified_at` is absent, and when `modified_at` is set updates an existing row on a newer `modified_at` (including first update from `NULL`, supporting message redaction/metadata and post-turn `context_debug`/relay metrics); `credential-generation` orders `credentials` updates by monotonic `(generation, modified_at, updated_by)` over XChaCha20-Poly1305 ciphertext sealed with `VAULT_KEY_SYNC` keys ([`2026-12-07-replicated-credential-store.md`](specs/2026-12-07-replicated-credential-store.md)).
   - **Schema rules:** Synced rows use soft deletes (`deleted = 0 | 1`) and never declare SQL `FOREIGN KEY` constraints because replay, snapshot seeding, and bucketed backfill apply rows out of dependency order (`scripts/validate-no-fk-on-synced-tables.ts`).
   - **Read/write gates:** Feature reads go through typed Kysely repositories in `packages/core/src/repositories/` (`scripts/validate-read-centralization.ts`). Intentional changelog-exempt writes to a synced table (for example `semantic_memory.last_accessed_at` or requester-side `credentials` apply; see [Critical Invariants](../invariants.md#appendix-outbox-exceptions-invariant-1)) must call `dangerouslyExecuteRawWrite` with a documented reason (`scripts/validate-outbox-invariant.ts`).
2. **Host-local tables:** Never written to `change_log`. Hold replication state (`change_log`, `sync_state`, `host_meta`, `row_state_hashes`, `table_bucket_digests`, `row_state_hash_schemas`, `row_hash_equivalences`, `snapshot_applied_rows`), the in-place message edit log (`message_edits`), the work spool and relay telemetry (`durable_work`, `relay_cycles`), host-scoped coordination (`local_flags`, `mcp_auth_waiters`), and local metric rollups (`daily_summary`).

## Key Design Decisions

### Post-Quantum Host Identity (`mlkem1024-mldsa87`)

Each node authenticates peers using static `keyring` entries rather than TLS client certificates or trust-on-first-use writes ([`2026-04-03-sync-encryption.md`](specs/2026-04-03-sync-encryption.md)). On first boot, `loadSuiteKeypair` generates `data/host.ml-dsa-87.key` (PKCS#8, mode `0600`) and `data/host.ml-dsa-87.pub` (2,614-byte SPKI DER). A fresh host derives its `site_id` from `SHA-512(SPKI)[0:16]` (32 hex chars) and persists it in `host_meta`; established hosts retain that `site_id` across later key rotations so keyring references and historical row provenance remain stable. Each `/sync/ws` connection runs an ephemeral ML-KEM-1024 exchange signed with ML-DSA-87 and derives its session key via HKDF-SHA512 (mixing in an optional per-peer 32-byte PSK as `sharedSecret || psk`).

### Two-Layer Sandboxing and OCC Workspace Persistence

Bound separates server-side virtual execution from client-side host confinement ([Sandbox](sandbox.md)):

- **`@bound/sandbox` (daemon VFS + `unkernel`):** Agent shell commands (`bms_bash`) run inside an `unkernel` Linux guest backed by `ClusterFs` (`InMemoryFs` workspace plus a read-only `/mcp` resource mount). Guest networking is controlled by `network.jail` (`true`, or invalid `network` config, boots loopback-only without `eth0`; `false`/omitted attaches `eth0` over a per-VM Wisp relay that admits external TCP but refuses the host's own loopback, unspecified, and interface addresses; there is no URL, method, or header policy, and `networkSchema` rejects `allowedUrlPrefixes` / `allowedMethods` / `transform`). Workspace writes stay in memory until `FS_PERSIST` diffs pre- and post-run SHA-256 snapshots (`persistWorkspaceChanges`) inside `BEGIN IMMEDIATE` and emits `file:changed` after `COMMIT`.
- **`@bound/less` (`boundless` host confinement):** Terminal coding sessions operate on a real checkout using in-process file-tool guards plus OS-enforced shell sandboxes — `@microsoft/mxc-sdk` (seatbelt on macOS, bubblewrap on Linux) and `bound-lowbox` (per-command AppContainer on Windows) — confining writes to the working tree and temp directories. `.git/config` and `.git/hooks` (and related Git control surfaces, including a linked worktree's common git dir) are blocked in `boundless_*` file tools on all platforms and enforced read-only in the shell on macOS, Linux, and Windows.

### Pure Context Assembly and Prompt-Cache Partitioning

`assembleContext()` is a pure function of `(DB, AssemblyContext)`, reading wall-clock time exclusively from `AssemblyContext.clock` ([`2026-05-22-volatile-context.md`](specs/2026-05-22-volatile-context.md)). Volatile context splits into a deterministic **stable** subsection folded into `systemPrompt` (Working Knowledge bodies, Discoverable Archive titles, skill catalog) so consecutive turns and sibling threads share the provider prompt cache, and a **varying** `developer`-role tail message (Live State, turn-relevant memory titles, Working Knowledge update markers). `messages` never stores `role = "system"`. When cold history exceeds `contextWindow - maxOutputTokens` (tightened by adaptive token-inflation history), the telescope preserves recent turns in full, folds middle turns with `{m:<prefix>}` locators, and replaces ancient history with a coverage-labeled rolling summary and paged SQL recovery routes.

### Single-Path Segmented Delegation

The agent loop always executes on the host that received the trigger ([`2026-06-29-unified-delegation.md`](specs/2026-06-29-unified-delegation.md)). Whole loops never migrate between hosts, and consumers cannot call `assembleContext`. When `resolveModel()` selects a remote host, the producer splits its assembled prompt into `segments: ContextSegment[]`: at most one `range` pointer over history at or below `getConfirmedSyncWatermark` plus `inline` tail messages. The serving host reconstructs the range locally via `resolveSegments` using the producer's `AssemblyClock` timestamp, guaranteeing byte-identical context without shipping multi-megabyte transcripts or offloading prompts to `files`. Platform connector intake and `client_tool` session affinity save a relay hop when local, while any host can still run any loop over `durable_work`.

### Cluster-Wide Model Catalog and Route Resolution

Each host resolves static backend declarations against `models.dev` metadata and dynamic provider discovery, advertising `HostModelEntry[]` capabilities and reasoning support on `hosts.models` ([`2026-11-21-model-catalog.md`](specs/2026-11-21-model-catalog.md)). `resolveModel()` (`packages/agent/src/model-resolution.ts`) resolves cluster roles and aliases (`routing.model_roles`, `model_aliases`) to a logical model, filters routes across live hosts by required capabilities, operator drains (`route_drains`), and per-`RouteId` (`${site}:${provider}:${backend}`) health/half-open trial state, honors thread-sticky routing within the prompt-cache window, and orders candidates by `model_routing_rules` or local-before-remote (`RouteId` tie-break). Unavailable routes fail or fall over to another route for the *same* logical model; route failures never silently substitute a different model ([`2026-11-21-model-routing.md`](specs/2026-11-21-model-routing.md)).

### Unified Tool Dispatch, MCP Bridge, and `yard`

All agent tools register in one `Map<string, RegisteredTool>` tagged by `kind` (`builtin`, `sandbox`, `platform`, `client`), share a `{local | relay}` dispatch decision, and pass through a universal 256 KiB output backstop (`capToolResultContent`). External and cluster-registered MCP servers connect via `@modelcontextprotocol/client` (`stdio`, `http`, or `bms` unkernel-jailed servers) and expose one sandbox subcommand per server (`<server> <tool> ...`), keeping the LLM tool list compact while supporting MCP OAuth (`mcp_auth_challenges`), `io.modelcontextprotocol/ui` apps, read-only `/mcp` resources, and `<server>/<name>` skills. Multi-step fan-out runs inside `yard`, a deterministic QuickJS generator runtime with no ambient I/O that yields `tool()`, `infer()`, and `aux()` effects.

### Embedded and Synced Skills

Bundled agent skills (`bound-reference`, `bound-memory`, `aux-agents`, `yard-recipes`, `skill-authoring`) live under `packages/agent/src/bundled-skills/`, compile into `bundled-skills.generated.ts` via `scripts/embed-bundled-skills.ts`, and seed idempotently into `files` and `skills` at boot (`seedBundledSkills` updates stale file bodies without re-activating operator-deleted skill rows). At runtime, the native `skill` tool supports `activate`, `list`, `read`, and per-thread `deactivate`; operator deletion (`boundctl skill delete` or `DELETE /api/skills/:id`) is the single removal surface and can be reversed by re-importing.

## Further Reading

- **Developer docs index & rules:** [`docs/README.md`](../README.md), [`CONTRIBUTING.md`](../../CONTRIBUTING.md), [`docs/invariants.md`](../invariants.md), [`docs/gotchas.md`](../gotchas.md)
- **Living subsystem guides (`docs/design/`):**
  - [Core Infrastructure](core-infrastructure.md) — `@bound/shared` and `@bound/core` types, config loader, schema, outbox, Kysely repositories
  - [Sync Protocol](sync-protocol.md) — `/sync/ws` handshake, frame codec, reducers, bucketed consistency digests, pruning
  - [Durable work spool](durable-work-spool.md) — `durable_work` lifecycle, `workspool` command, intake and socket recovery
  - [Agent System](agent-system.md) — `@bound/loop` and `@bound/agent` state machine, context telescope, tools, `yard`, scheduler, MCP bridge
  - [Sandbox](sandbox.md) — `ClusterFs`, OCC persistence, `unkernel` guest, and `boundless` OS sandboxes
  - [Inference Backends](inference-backends.md) — `@bound/llm` drivers, AI SDK bridge, catalog, and `ModelRouter`
  - [Web and Platform Interfaces](web-and-discord.md) — `@bound/web` HTTP/WS/webhook servers and `@bound/platforms` connectors, leader election, RSS, checks
  - [Web UI](web-ui.md) — Svelte 5 SPA views, Tokyo Metro design tokens, markdown and MCP Apps rendering
  - [Observability](observability.md) — OpenTelemetry bootstrap, cross-host trace propagation, and metrics
- **Normative specifications:** [`docs/design/specs/`](specs/) — dated RFCs defining wire contracts and `R-*` requirements (including [`2026-04-03-sync-encryption.md`](specs/2026-04-03-sync-encryption.md), [`2026-04-15-ws-sync-transport.md`](specs/2026-04-15-ws-sync-transport.md), [`2026-05-22-volatile-context.md`](specs/2026-05-22-volatile-context.md), [`2026-06-29-unified-delegation.md`](specs/2026-06-29-unified-delegation.md), [`2026-08-31-durable-work-consolidation.md`](specs/2026-08-31-durable-work-consolidation.md), [`2026-09-21-mcp-oauth.md`](specs/2026-09-21-mcp-oauth.md), [`2026-11-21-model-catalog.md`](specs/2026-11-21-model-catalog.md), [`2026-11-21-model-routing.md`](specs/2026-11-21-model-routing.md), [`2026-12-07-replicated-credential-store.md`](specs/2026-12-07-replicated-credential-store.md), and [`2026-12-29-antigravity-external-turns.md`](specs/2026-12-29-antigravity-external-turns.md), which is not implemented yet)
- **Operator documentation:** [`packages/docs/`](../../packages/docs/) ([published site](https://bound-agents.github.io/bound/)) — installation, configuration reference, CLI & service operations, and integrations
