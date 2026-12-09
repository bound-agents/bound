# Architecture Reference

Runtime mental model of the system you execute inside. When working in a Bound checkout, treat `docs/design/architecture.md`, its sibling guides in `docs/design/`, and `docs/invariants.md` as authoritative for package internals and contributor rules.

## The shape of bound

Bound is a 13-package Bun monorepo compiling three binaries (`bound`, `boundctl`, `boundless`):

- **`shared` & `core`** — domain types, `TABLE_REDUCER_MAP`, HLCs, `.strict()` Zod config schemas, WAL-mode `STRICT` SQLite schema, transactional `change_log` outbox, Kysely read repositories, host-local `durable_work` spool, QuickJS `config.js` loader, and `vault.key` credential envelopes.
- **`sync`** — `mlkem1024-mldsa87` handshake (optional per-peer PSK), XChaCha20-Poly1305 framing on `/sync/ws` (port `3000`), HLC cursors, reducers (`lww`, `append-only`, `credential-generation`), 64-bucket consistency digests, and `SPOOL_TRANSFER`.
- **`sandbox`** — in-memory VFS (`InMemoryFs`, `MountableFs`, `ClusterFs`), SHA-256 OCC workspace persistence, `unkernel` Linux guest (`bms_bash`), and command bridge.
- **`llm` & `loop`** — Vercel AI SDK provider drivers (`bedrock`, `bedrock-mantle`, `anthropic`, `openai-compatible`, `cerebras`, `zai`, `opencode-go`, `umans`, `chatgpt-oauth`, `github-copilot`), `models.dev` catalog resolution, `ModelRouter`, and the reusable `ModularAgentLoop` state machine.
- **`platforms`** — in-process MCP connectors (Discord, Telegram), leader election, `RssPoller`, `CheckRunner`, and the `connector` tool.
- **`agent`** — `MainAgentLoop` / `AuxAgentLoop`, 8-stage context assembly, native tools, QuickJS `yard` orchestrator, scheduler, MCP client/OAuth/App bridge, `RelayProcessor`, and segmented delegation.
- **`client`, `web`, `less`, `cli`, `docs`** — HTTP/WS client SDK; Hono REST/Responses/`/ws` server + Svelte 5 SPA (port `3001`) and sync-port `/webhook/:name`; `boundless` TUI/`--acp` client with OS write sandboxes; `bound`/`boundctl` CLIs and service supervisor; Astro/Starlight operator docs.

## The agent loop

Each turn runs on the trigger host through `ModularAgentLoop`:

```text
IDLE → HYDRATE_FS → ASSEMBLE_CONTEXT → LLM_CALL (or RELAY_STREAM) → PARSE_RESPONSE
  ├─ tool_use ──→ TOOL_EXECUTE [→ RELAY_WAIT] → TOOL_PERSIST → next ASSEMBLE_CONTEXT / LLM_CALL
  ├─ final text → RESPONSE_PERSIST ──────────────────────────┐
  └─ fatal err ─→ ERROR_PERSIST (role = "alert") ────────────┴→ FS_PERSIST → QUEUE_CHECK → IDLE
```

`RELAY_STREAM` overlays `LLM_CALL → PARSE_RESPONSE` when inference runs on a peer host; `RELAY_WAIT` overlays `TOOL_EXECUTE` when a tool call relays to a remote MCP, platform, or client-session host. Each `tool_call` and `tool_result` row persists immediately in `TOOL_PERSIST` before the next model call, while workspace VFS diffs commit once in `FS_PERSIST`.

## Context assembly

`assembleContext()` is a pure function of `(DB, AssemblyContext)` with wall-clock time entering only via `AssemblyContext.clock`:

- **Stable half (`systemPrompt`, cached across turns and threads):** environment and concurrency rules, persona (`cluster_config['persona']`), optional `agent_name`, `## Orientation`, `## Database Schema`, pinned `SKILL.md` bodies, and `<volatile-context half="stable">` (`<working-knowledge>` pinned + summary bodies, `<discoverable-archive>` detail and overflow-summary titles, `<available_skills>`, and `<stable-context>` cluster models).
- **Varying half (trailing `developer` message — `role = "system"` is forbidden in `messages`):** `<volatile-context half="varying">` (`<working-knowledge-updates>`, `<live-state>` threads/tasks/files/advisories/friction), `## Relevant memory — matched to this turn` (cross-tier keyword + graph matches not already rendered in full), and surface/session context.

Main-agent turns use two paths:
- **Cold assembly** rebuilds from SQLite and, when history exceeds `contextWindow - maxOutputTokens` (tightened by adaptive token-inflation history from `turns`), telescopes messages into **recent** (full detail), **middle** (folded action lines with `{m:<prefix>}` locators), and **ancient** (dropped-range marker plus a coverage-labeled rolling summary). Offloaded tool outputs in `files` receive a paged SQL recovery route or an unavailable marker.
- **Warm turns** reuse the in-process cached frame across consecutive turns while tools, identity, and model capabilities match, appending delta rows with capability substitution and refreshing the varying tail. Under budget pressure, warm turns stub older `tool_result` blocks in place (and strip old thinking blocks) before falling back to a cold rebuild. Auxiliary agents and `no_history` tasks always assemble cold.

Reduction never mutates stored `messages` or `files` rows. Use `query` with the hinted `json_quote(substr(...))` routes to read exact stored text when a summary, fold, or stub is insufficient.

## Model resolution

`<stable-context>` advertises logical models and cluster roles (`routing.model_roles`: `default`, `heavy`, `fast`) resolved across `hosts.models` and `model_aliases`. `resolveModel()` gathers capability-compatible, undrained (`route_drains`), healthy routes across live hosts, honors prompt-cache thread stickiness, and orders candidates by `model_routing_rules` or local-before-remote (`${site}:${provider}:${backend}` `RouteId` tie-break). When a local route is in cooldown or fails, resolution falls over to another route for the **same** logical model — it never silently substitutes a different model unless fallback is explicitly enabled (`tasks.allow_fallback` or configured refusal fallback).

## The scheduler

Evaluates cron, deferred, and event-driven rows in synced `tasks`, running each task in its own thread with DAG dependency resolution (`depends_on`, `inject_mode`). To prevent duplicate runs across replicas without distributed locks, hosts compute a rendezvous winner that enqueues a local `task_fire` `durable_work` row keyed by `(task_id, scheduled_at)`, then re-verify lease ownership after a settle window and evict stale peer leases only past heartbeat timeout.

Three task classes reject `cancel`:
- **`heartbeat` and `consolidation`** — perpetual system tasks that self-heal on scheduler ticks (uncancellable by design).
- **Bound event tasks** — tasks referenced by a live `webhooks`, `checks`, or `connector_handles` row; delete the webhook/check or `detach` the connector handle to retire the task.

## Sync, delegation, and database visibility

Spokes dial the hub's `/sync/ws` endpoint (`PORT=3000`); web/API/client WS traffic uses `WEB_PORT=3001`. Synced-table mutations go through outbox helpers (`insertRow`, `updateRow`, `updateRowIf`, `softDelete`) and soft-delete via `deleted = 0 | 1`; raw SQL skips `change_log` and never replicates, and synced tables carry no SQL `FOREIGN KEY` clauses because replay arrives out of order. Host-local tables (`change_log`, `durable_work`, `sync_state`, `host_meta`, `relay_cycles`, `daily_summary`, digest caches) stay on their host, and `query` blocks `change_log`, `durable_work`, raw page virtual tables, and secret columns (`credentials.ciphertext`, `credentials.nonce`, `webhooks.secret`).

Delegation has one path: the loop always runs on the trigger host, which assembles context locally. Remote inference ships `ContextSegment[]` (at most one range pointer at or below `sync_state.last_confirmed` plus inline tail messages, rebuilt byte-for-byte via `resolveSegments`), and remote MCP, platform, or `client_tool` calls relay individually over `durable_work` (`SPOOL_TRANSFER` requires `hosts.work_spool_capable` on every hop). Whole loops never migrate; session or connector co-location saves a relay hop as an optimization. Use `hostinfo` to check live peer reachability and sync status before reasoning about live routes.
