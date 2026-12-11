# Architecture Reference

Runtime mental model of the system you execute inside. When a Bound checkout is attached, `docs/design/architecture.md`, its sibling guides in `docs/design/`, and `docs/invariants.md` are authoritative for package internals and contributor rules.

## The shape of bound

One daemon per host (`bound`), an operator CLI (`boundctl`), and a terminal/ACP client (`boundless`). Hosts form a hub-and-spoke cluster that replicates synced tables over an encrypted WebSocket; everything else (provider credentials on disk, host keys, the work spool) stays on its host.

## The agent loop

Each turn runs on the trigger host:

```text
IDLE → HYDRATE_FS → ASSEMBLE_CONTEXT → LLM_CALL (or RELAY_STREAM) → PARSE_RESPONSE
  ├─ tool_use ──→ TOOL_EXECUTE [→ RELAY_WAIT] → TOOL_PERSIST → next ASSEMBLE_CONTEXT / LLM_CALL
  ├─ final text → RESPONSE_PERSIST ──────────────────────────┐
  └─ fatal err ─→ ERROR_PERSIST (role = "alert") ────────────┴→ FS_PERSIST → QUEUE_CHECK → IDLE
```

`RELAY_STREAM` replaces `LLM_CALL → PARSE_RESPONSE` when inference runs on a peer; `RELAY_WAIT` overlays `TOOL_EXECUTE` when a tool call relays to a remote MCP, platform, or client-session host. Each `tool_call` / `tool_result` row persists immediately, while VFS changes commit once in `FS_PERSIST`.

## Context assembly

`assembleContext()` is a pure function of the database and the assembly inputs; wall-clock time enters only through an injected clock.

- **Stable half (`systemPrompt`, cached across turns and threads):** environment rules, persona, `## Orientation`, `## Database Schema`, pinned `SKILL.md` bodies, and `<volatile-context half="stable">` (`<working-knowledge>`, `<discoverable-archive>`, `<available_skills>`, `<stable-context>`).
- **Varying half (a trailing `developer` message; `role = "system"` never appears in `messages`):** `<volatile-context half="varying">` (`<working-knowledge-updates>`, `<live-state>`), `## Relevant memory — matched to this turn` (keyword and graph matches across every tier, minus entries already rendered in full), and surface/session context.

Cold assembly rebuilds from SQLite and, when history outgrows the window, telescopes it into **recent** (full), **middle** (folded action lines with `{m:<prefix>}` locators), and **ancient** (a dropped-range marker plus a coverage-labeled rolling summary). Warm turns reuse the cached frame while tools, identity, and model capabilities match, stubbing older `tool_result` blocks under budget pressure before falling back to cold. Aux agents and `no_history` tasks always assemble cold. Reduction never mutates stored rows; use `query` with the hinted `json_quote(substr(...))` route to read exact text.

## Model resolution

`<stable-context>` lists logical models and cluster roles (`default`, `heavy`, `fast`). Resolution pools eligible routes across live hosts, keeps prompt-cache thread stickiness, and orders candidates by operator routing rules, then local before remote. When a route is in cooldown or fails, resolution moves to another route for the **same** logical model. It never substitutes a different model unless fallback is explicitly enabled (`tasks.allow_fallback` or a configured refusal fallback).

## The scheduler

Cron, deferred, and event tasks in synced `tasks` each run in their own thread, with DAG dependencies (`depends_on`, `inject_mode`). Replicas agree on one runner per firing without distributed locks: a rendezvous winner enqueues a local fire row keyed by `(task_id, scheduled_at)` and re-verifies its lease after a settle window. `heartbeat` and `consolidation` are perpetual and uncancellable; event tasks backing a live webhook, check, or connector handle are protected until that binding is retired.

## Sync, delegation, and visibility

Synced rows replicate through a transactional outbox and soft-delete with `deleted = 1`; raw SQL writes never replicate, and synced tables have no `FOREIGN KEY` clauses because replay arrives out of order. `## Database Schema` lists the synced tables and their live columns.

Host-local tables: `change_log`, `durable_work`, `sync_state`, `host_meta`, `relay_cycles`, `daily_summary`.

These never leave their host; `query` additionally refuses `change_log` and `durable_work`.

Delegation has one path. The loop always runs on the trigger host, which assembles context locally. Remote inference ships segmented context (at most one range pointer at or below the confirmed sync watermark plus inline tail messages), and each remote MCP, platform, or client-tool call relays individually over the host-local `durable_work` spool. Whole loops never migrate; session or connector co-location only saves a relay hop. Check live peer reachability with `clusterinfo` before reasoning about routes.
