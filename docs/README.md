# Bound Developer Documentation

This directory holds maintainer-facing architecture, specification, and troubleshooting docs for the Bound monorepo. Different documentation layers carry different authority and update rules:

| Layer | Location | Audience & role | Update rule |
|---|---|---|---|
| Overview & contributor workflow | [`../README.md`](../README.md), [`../CONTRIBUTING.md`](../CONTRIBUTING.md) | Repo overview, local setup, test/lint/typecheck/build commands, recurring checklists, and PR gates. | Update whenever commands, workflows, or contributor gates change. |
| Critical invariants & gotchas | [`invariants.md`](invariants.md), [`gotchas.md`](gotchas.md) | Cross-cutting correctness rules (with sanctioned outbox exceptions) and non-obvious runtime, provider, Bun, SQLite, and OS sandbox traps. | Add or revise alongside the fix or invariant change; keep entries end-state and source-grounded. |
| Threat model | [`threat-model.md`](threat-model.md) | Threat actors, trust assumptions, per-subsystem boundaries, known gaps, and a design-review checklist. | Update when a boundary changes or a linked issue closes. |
| Living design docs | [`design/*.md`](design/) | Current package and subsystem architecture, data flow, and operational mechanics. | Edit in place so prose tracks current code; no interior changelogs. |
| Normative dated specs | [`design/specs/YYYY-MM-DD-*.md`](design/specs/) | Dated RFCs defining contracts, schemas, and EARS `R-*` requirements. | Keep final-state (no interior timelines, rollout plans, or source file paths); declare cross-RFC extensions and replacements with explicit `Supplements:` / `Supersedes:` headers. |
| Runtime agent skills | [`../packages/agent/src/bundled-skills/`](../packages/agent/src/bundled-skills/) | Markdown instruction sets read by the running agent (`bound-reference`, `bound-memory`, `aux-agents`, `yard-recipes`, `skill-authoring`), embedded into the binary. | Edit `SKILL.md` / `references/*`, then run `bun run scripts/embed-bundled-skills.ts`. |
| Operator documentation site | [`../packages/docs/`](../packages/docs/) | Public Astro/Starlight site (`https://bound-agents.github.io/bound/`) for installing, configuring, and operating Bound. | Ship in the same PR as user-facing changes; follow [`STYLE_GUIDE.md`](../packages/docs/STYLE_GUIDE.md) and run `bun run --cwd packages/docs check`. |

Local agent instruction files (`AGENTS.md`, `CLAUDE.md`, and gitignored `*.local.md` companions) orient coding agents in a checkout or subdirectory; `boundless` injects root context files at session start and subtree `AGENTS.md` / `CLAUDE.md` files on first read under that directory.

## Invariants and gotchas

- [`invariants.md`](invariants.md) — the 24 numbered architectural and storage invariants (transactional outbox writes, soft deletes, local-only `durable_work`, OCC persistence, message-role boundaries, closed Zod config schemas, single-path delegation, pure context assembly) and the appendix of changelog-exempt writes routed through `dangerouslyExecuteRawWrite`.
- [`gotchas.md`](gotchas.md) — runtime and test pitfalls across AI SDK token accounting, provider reasoning/cache wire quirks, SQLite timestamps, `mxc` / lowbox sandboxes, and Bun/Windows test execution.

## Living design (`docs/design/`)

Read [`design/architecture.md`](design/architecture.md) first for the 13-package dependency graph and end-to-end request lifecycle, then consult the subsystem doc for the area you are changing:

- [`design/architecture.md`](design/architecture.md) — monorepo package graph, request/sync/relay data flow, and database overview
- [`design/core-infrastructure.md`](design/core-infrastructure.md) — `@bound/shared` and `@bound/core`: domain types, `Result<T, E>`, events, Zod config schemas/loader, SQLite schema, Kysely read repositories, transactional outbox
- [`design/sync-protocol.md`](design/sync-protocol.md) — `@bound/sync`: `mlkem1024-mldsa87` handshake, XChaCha20-Poly1305 framing, HLC cursors, reducers, consistency digests, change-log pruning, relay transport
- [`design/durable-work-spool.md`](design/durable-work-spool.md) — host-local `durable_work` spool, `workspool` guest status and `boundctl workspool` recovery, local intake reconciliation, and transfer/socket recovery
- [`design/agent-system.md`](design/agent-system.md) — `@bound/agent` and `@bound/loop`: loop state machine, context assembly telescope, warm/cold prompt caching, native tools, scheduler, MCP bridge, single-path delegation
- [`design/sandbox.md`](design/sandbox.md) — `@bound/sandbox` VFS, OCC persistence, unkernel shell, and `boundless` OS write-confinement sandboxes (seatbelt, bubblewrap, Windows AppContainer lowbox)
- [`design/inference-backends.md`](design/inference-backends.md) — `@bound/llm`: provider drivers, AI SDK bridge, dynamic model catalog, `ModelRouter`, route health
- [`design/web-and-discord.md`](design/web-and-discord.md) — `@bound/web` server (Hono REST API, WebSocket handler, `/webhook/:name` sync-port ingress) and `@bound/platforms` (Discord/Telegram MCP connectors, leader election, RSS poller, scheduled check runner)
- [`design/web-ui.md`](design/web-ui.md) — `@bound/web` Svelte 5 SPA: Tokyo Metro design tokens, views, markdown and MCP Apps rendering, client state
- [`design/observability.md`](design/observability.md) — OpenTelemetry tracing and metrics bootstrap, cross-host relay and WebSocket span propagation, `/api/metrics`

## Normative specifications (`docs/design/specs/`)

[`design/specs/`](design/specs/) stores dated RFCs (`YYYY-MM-DD-<slug>.md`) starting from `2026-03-20-base.md`. Specs state *what* the system guarantees and *why*: design tenets, data/wire contracts, behavioral flows, and numbered EARS requirements (`R-*`), without implementation file paths or rollout timelines.

When an earlier spec and a later spec overlap, follow the `Supplements:` and `Supersedes:` headers at the top of each file (for example, `2026-06-29-unified-delegation.md` supersedes whole-loop `process` delegation in earlier transport/client-tool specs, and `2026-08-31-durable-work-consolidation.md` consolidates directed relay and intake queues onto `durable_work`). For current code locations and module wiring, read the corresponding file in [`design/`](design/).

## Operator site vs internal docs

[`../packages/docs/`](../packages/docs/) serves operators rather than Bound contributors:

- **Belongs in `packages/docs/`:** installation, quick start, `config.js` / `config.json` fields, CLI flags (`bound`, `boundctl`, `boundless`), Web UI workflows, connectors, webhooks, RSS feeds, scheduled checks, skills, HTTP/Responses APIs, and security boundaries an operator configures or troubleshoots. Every content page must appear in [`../packages/docs/src/sidebar.ts`](../packages/docs/src/sidebar.ts).
- **Stays in `docs/`:** package internals, SQLite column/trigger details, wire frame layouts, retry/cooldown constants, and bugfix edge cases. See [`../packages/docs/STYLE_GUIDE.md`](../packages/docs/STYLE_GUIDE.md) for the boundary and Vale lint rules.

## Diagnostic harnesses

Live-inference harnesses under `packages/agent/scripts/` share the hermetic in-memory loop environment in `packages/agent/src/harness/environment.ts`:

- [`../packages/agent/scripts/agent-harness/README.md`](../packages/agent/scripts/agent-harness/README.md) — multi-turn wire capture, prompt-cache marker/byte-diff inspection (`cache`), and progressive-fidelity truncation analysis (`fidelity`), with a mandatory `--budget` ceiling.
- [`../packages/agent/scripts/persona-lab/README.md`](../packages/agent/scripts/persona-lab/README.md) — side-by-side multi-model persona evaluation against deterministic seed transcripts.

The [Boundless query inspector benchmark](design/query-pane-benchmark.md) measures pane-open and scrolling costs for synthetic stored results, including the 1,000-row cap.
