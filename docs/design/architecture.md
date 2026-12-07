# Bound System Architecture

## Overview

Bound is a distributed, model-agnostic personal agent system built as a Bun monorepo with 13 packages (12 runtime packages plus the `@bound/docs` site). All state lives in a SQLite database that replicates across hosts via an event-sourced sync protocol.

```
                         +------------------+
                         |   @bound/cli     |
                         |  init / start    |
                         +--------+---------+
                                  |
              +-------------------+-------------------+
              |                   |                   |
     +--------v--------+ +-------v--------+ +--------v--------+
     |  @bound/web     | | @bound/platforms | |  @bound/agent   |
     |  Hono + Svelte  | | connector fwk  | | Sched + tools   |
     +--------+--------+ +-------+--------+ +----+-------+----+
              |                   |               |       |
              +-------------------+-------+-------+       |
                                          |               |
                                 +--------v--------+  +---v-----------+
                                 |  @bound/sandbox | |  @bound/loop   |
                                 |  ClusterFs/Bash | | loop contracts |
                                 +--------+--------+ +---+------------+
                                          |               |
                                          |          +----v-----------+
                                          |          |  @bound/llm    |
                                          |          |  4 LLM drivers |
                                          |          +----+-----------+
                                          |               |
                              +-----------v---------------v-----------+
                              |            @bound/core                 |
                              |      SQLite      |       Config       |
                              +-----------+---------------+-----------+
                                          |
                              +-----------v-----------+
                              |      @bound/shared    |
                              |  Types | Events | Zod |
                              +------------------------+
                                          |
                              +-----------v-----------+
                              |      @bound/sync      |
                              |   ML-DSA-87 WS Sync   |
                              +-----------+-----------+
```

## Package Dependency Graph

```
shared  <--  core  <--  sync
  ^           ^
  |           |
  +----+------+----------+
       |      |          |
    sandbox  llm       loop  <--  agent  <--  web
       ^      ^          ^          ^         ^
       |      |          |          |         |
       +------+----------+----------+---------+
                              |
                           platforms
                              |
                             cli  (imports all)
```

## Data Flow

### Message Processing

```
User sends message (web UI / Discord DM)
  |
  v
Persist to messages table + change_log
  |
  v
Agent Loop activates:
  HYDRATE_FS --> load files into virtual filesystem
  ASSEMBLE_CONTEXT --> 8-stage pipeline builds LLM prompt
  LLM_CALL --> stream response from configured backend
  |
  +-- (remote model) --> RELAY_STREAM --> await stream_chunk/stream_end durable_work rows
  |
  PARSE_RESPONSE --> detect text vs tool_use
  |
  +-- text --> RESPONSE_PERSIST --> save assistant message
  |
  +-- tool_use --> TOOL_EXECUTE --> run command in sandbox
                    |
                    +-- (remote MCP tool) --> RELAY_WAIT --> await result durable_work row
                    |
                    v
                  TOOL_PERSIST --> save tool_call + tool_result
                    |
                    v
                  Back to ASSEMBLE_CONTEXT (include tool result)
  |
  v
FS_PERSIST --> OCC diff + write changed files to DB
  |
  v
QUEUE_CHECK --> any new messages? loop or return to IDLE
```

### Sync Protocol

```
Spoke                              Hub
  |                                 |
  |-- POST /sync/push [signed] --> |  (spoke sends its events)
  |                                |-- replay events via reducers
  |                                |-- update peer cursor
  |                                |
  |-- POST /sync/pull [signed] --> |  (spoke requests hub's events)
  |                                |-- fetch with echo suppression
  | <-- changeset response --------|
  |-- replay events locally        |
  |                                |
  |-- POST /sync/ack [signed] -->  |  (spoke confirms receipt)
  |                                |-- update peer cursor
  |                                |
  |-- SPOOL_TRANSFER ----------->  |  (peer-targeted durable_work rows)
  | <-- SPOOL_TRANSFER_ACK --------|
  |                                |
```

### Relay Transport (Inference & Tool Calls)

Cross-host operations (MCP tool calls, LLM inference, client tools, intake) travel as rows in the local-only `durable_work` spool. The requester writes a row targeted at the peer; the sync transport moves it with `SPOOL_TRANSFER` and the receiver acks with `SPOOL_TRANSFER_ACK` after a durable insert fenced by the `(kind, idempotency_key)` unique index:

```
Requester                          Hub                         Target
    |                               |                              |
    |-- insert durable_work ------->|                              |
    |-- SPOOL_TRANSFER -----------> |                              |
    |                               |-- SPOOL_TRANSFER ----------> |
    |                               |                              |-- relay lane claims request
    |                               |                              |-- inserts response rows
    |                               | <-- SPOOL_TRANSFER ----------|
    | <-- SPOOL_TRANSFER -----------|                              |
    |-- awaiter claims + acks       |                              |
```

Every peer hop must advertise `hosts.work_spool_capable`. Self-targeted work uses the `LOCAL_WORK_TARGET` sentinel and is consumed in-process.

Relay kinds (`RELAY_KIND_REGISTRY` in `@bound/shared`):
- Sync request kinds: `tool_call`, `resource_read`, `prompt_invoke`, `cache_warm`, `platform_request`
- Async request kinds: `client_tool`, `cancel`, `inference`, `inference_part`, `intake`, `notify_wakeup`, `mcp_auth_handoff`, `mcp_app_proxy`, `route_health`, `oauth_callback_listen`, `oauth_callback_deliver`, `oauth_provider_request`
- Passive kinds (scheduler-owned mailboxes): `webhook_intake`, `connector_intake`, `rss_intake`, `advisory_event`
- Response kinds: `result`, `error`, `client_result`, `stream_chunk`, `stream_end`, `status_forward`, `trace_data`

The spool also holds two local kinds: `dispatch_message` (per-thread dispatch wakeups and client tool calls) and `task_fire` (scheduled task firing). See [Durable work spool](durable-work-spool.md).

`intake` routes an inbound platform message to the host with platform affinity, which runs the loop locally. `platform_request` proxies an MCP platform request (for example the Events extension's `events/list`) to the host running that connector. Outbound assistant responses use the connector's tool (for example `discord_send_message`), relayed to the leader host through uniform tool dispatch when needed.

## Database Schema

31 STRICT tables in WAL mode: 29 from `applySchema` (`schema.ts`) plus `turns` and `daily_summary` from `metrics-schema.ts`.

| Table | Purpose | Reducer |
|-------|---------|---------|
| `users` | Operator and allowlisted users | LWW |
| `threads` | Conversation threads (web/discord) | LWW |
| `messages` | All messages (user, assistant, tool, alert, purge) | Append-only |
| `semantic_memory` | Key-value persistent memory | LWW |
| `tasks` | Scheduled/deferred/event-driven tasks | LWW |
| `files` | Virtual filesystem contents | LWW |
| `hosts` | Known hosts in the cluster (includes `models` JSON array) | LWW |
| `cluster_config` | Cluster-wide settings (hub, emergency_stop) | LWW |
| `advisories` | Cost/frequency/model advisories | LWW |
| `skills` | Operator-defined skill prompts injected into agent context | LWW |
| `agents` | Auxiliary agent identities | LWW |
| `memory_edges` | Typed relations between semantic_memory keys | LWW |
| `connector_handles` | Platform connector event subscriptions | LWW |
| `webhooks` | Registered inbound webhooks | LWW |
| `rss_feeds` | Polled RSS feeds | LWW |
| `client_sessions` | Client connections bound to threads (client tool affinity) | LWW |
| `mcp_auth_challenges` | MCP OAuth challenges | LWW |
| `model_routing_rules` | Per-logical-model route order and fallback policy | LWW |
| `route_drains` | Operator-drained inference routes | LWW |
| `model_aliases` | Provider model to logical model overrides | LWW |
| `turns` | Per-turn token, cost, and routing metrics | Append-only |
| `change_log` | Event-sourced outbox for sync | Local only |
| `sync_state` | Per-peer replication cursors | Local only |
| `host_meta` | Local host identity (site_id, keys) | Local only |
| `local_flags` | Host-local flags | Local only |
| `row_state_hashes` | Per-row hashes for consistency digests | Local only |
| `durable_work` | Work spool: relay, dispatch, intake, task-fire rows | Local only |
| `relay_cycles` | Per-cycle relay metrics (latency, success) | Local only |
| `mcp_auth_waiters` | Threads waiting on an MCP OAuth challenge | Local only |
| `snapshot_applied_rows` | Provenance markers for snapshot-applied rows | Local only |
| `daily_summary` | Daily metrics rollup | Local only |

Every write to a synced table also writes to `change_log` via the transactional outbox pattern, ensuring atomic event production. `durable_work` and `relay_cycles` are local-only and use dedicated CRUD helpers in `@bound/core`. `durable_work.stream_id` correlates streaming inference chunks and `durable_work.trace_context` carries the W3C trace carrier.

## Key Design Decisions

**Event-sourced sync over CRDTs.** The change_log acts as an append-only event stream. LWW (last-writer-wins by `modified_at`) resolves conflicts for most tables. Messages use append-only (insert, never update) with dedup by ID.

**SQLite over Postgres/distributed DB.** Single-file database simplifies deployment. WAL mode enables concurrent reads. The sync protocol handles distribution.

**Sandbox isolation via unkernel.** The agent executes commands in an unkernel Linux guest over a virtual filesystem (InMemoryFs), not on the real host. Network access is restricted to allowlisted URLs.

**OCC for filesystem persistence.** Pre-execution and post-execution snapshots are compared. If another writer modified a file between snapshot and persist, LWW timestamp resolution applies.

**Context assembly pipeline.** 8 stages transform raw message history into an optimized LLM prompt, handling purge substitution, tool pair sanitization, budget validation, persona injection, and stable orientation (available commands, model info, host identity).

**MCP integration via the `@modelcontextprotocol/client` / `@modelcontextprotocol/server` packages.** Agent tools are implemented as native `RegisteredTool` factories with structured JSON schemas, dispatched through a unified tool registry. MCP server tools are exposed via subcommand dispatch through the bash sandbox: one `CommandDefinition` per MCP server (named by server, e.g. `github`), with a `subcommand` parameter selecting the individual tool. This reduces LLM tool definition count and simplifies cross-host delegation tracking. Cross-host tool proxying uses the relay transport (`tool_call` relay kind).

**Inference relay over the durable-work spool.** Remote LLM inference writes an `inference` request row (large requests split into `inference_part` rows); the target writes `stream_chunk`/`stream_end` response rows that transfer back over the spool. The agent loop enters `RELAY_STREAM` during remote inference and its awaiter claims chunks from `durable_work`. Chunks carry a monotonic `seq` field for reordering. Failover retries on the next eligible host after a configurable per-host timeout (default 300s).

**Cluster-wide model resolution.** Each host advertises its available models in `hosts.models` as `HostModelEntry[]` objects (with `id`, `logical_model`, and `capabilities`). `resolveModel()` is a three-phase pipeline (identify → qualify → dispatch) that supports capability-aware routing: if the primary backend lacks required capabilities (vision, tool_use, etc.), it re-routes to eligible alternatives. Returns `{ kind: "local" }`, `{ kind: "remote" }`, or `{ kind: "error" }` with `reason` (`"capability-mismatch"` | `"transient-unavailable"`), `unmetCapabilities`, and `earliestRecovery` fields. `ModelSelector` in the web UI shows all cluster models with relay/offline annotations.

**One delegation path.** The agent loop always runs on the host that handles the thread. Only individual operations (inference, tool calls, client tools) cross hosts as durable-work requests; the producer assembles and ships context segments and the consumer resolves them with `resolveSegments` without re-assembling.

**Agent skills system.** Skills are operator-defined SKILL.md files stored in the `skills` table (synced via LWW). When a task's payload specifies a skill name, its body is injected as a system message into the context assembly pipeline. Skills include frontmatter with name, description, and activation triggers. Four built-in commands (`skill-activate`, `skill-list`, `skill-read`, `skill-retire`) manage the lifecycle. A bundled skill-authoring skill is seeded idempotently on startup via `seedSkillAuthoring()`.

**ML-DSA-87 cryptographic identity.** A new host's site_id is derived from its ML-DSA-87 public key (first 16 bytes of SHA-512 over the SPKI, hex) and then persisted in `host_meta`. Keypair stored at `data/host.ml-dsa-87.key` (mode 0600) and `data/host.ml-dsa-87.pub`.

## Further Reading

- [Core Infrastructure](core-infrastructure.md) -- `@bound/shared` types and config schemas, `@bound/core` SQLite schema and change log
- [Sync Protocol](sync-protocol.md) -- ML-KEM-1024 / ML-DSA-87 handshake, reducers, three-phase sync
- [Sandbox](sandbox.md) -- virtual filesystem, command framework, boundless filesystem sandbox
- [Inference Backends](inference-backends.md) -- LLM driver shims, capabilities, model routing
- [Agent System](agent-system.md) -- agent loop, scheduler, commands, MCP bridge
- [Web and Discord](web-and-discord.md) -- HTTP API, WebSocket, Svelte UI, Discord bot
- [CLI and Operations](https://bound-agents.github.io/bound/operations/cli/) -- init, start, management commands, binary build
