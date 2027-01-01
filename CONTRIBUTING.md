# Contributing to Bound

Developer setup, commands, testing rules, and change checklists for the Bound monorepo. For user-facing installation and configuration, see [README.md](README.md); for the map of design docs, specs, invariants, and operator docs, see [docs/README.md](docs/README.md).

## Prerequisites

- [Bun](https://bun.sh) 1.5.0+ (matches `bun-version` in `.github/workflows/ci.yml`; required for `bun check`, `bun fmt`, and `bun --no-orphans`)
- An LLM backend for live runs (Ollama works offline; see [README.md](README.md))
- Playwright browsers and system dependencies for E2E (`bun run test:e2e`)

## Setup

```bash
git clone https://github.com/bound-agents/bound.git
cd bound
bun install
```

`bun install` configures `.githooks` via `prepare` and builds native runtime helpers (`mxc` sandbox, `tree-sitter-kotlin`, and optional Windows lowbox/service shims) via `postinstall`.

First run (pick whichever backend you have credentials for):

```bash
bun run packages/cli/src/bound.ts init --ollama
bun run packages/cli/src/bound.ts start
```

Open `http://localhost:3001` (`WEB_PORT`) for the web UI. Sync and webhook ingress listen on `3000` (`PORT`).

## Commands

```bash
# Tests
bun test                                             # All packages (--no-orphans --recursive)
bun test packages/core                               # One package
bun test packages/core/src/__tests__/schema.test.ts  # Single file
bun test --test-name-pattern "pattern"               # Filter by test name
bun --no-orphans run scripts/test-affected.ts        # Affected packages vs HEAD (pre-commit)
bun run --cwd packages/web build && bun run test:e2e # Playwright E2E (builds embedded SPA first)

# Lint (Biome), format (bun fmt), typecheck, and static invariant gates
bun run lint
bun run lint:fix                                     # biome check --write, then bun fmt
bun check --no-script -p packages/shared             # Typecheck one package (--no-script skips root script)
bun run typecheck                                    # Typecheck all packages sequentially
bun check                                            # Full gate: lint + typecheck + scripts/validate-*.ts
bun run knip                                         # Dead-code gate

# Build binaries into dist/ (or `just install` to atomically swap into ~/.local/bin/)
bun run build

# Operator documentation site (flag order matters: `bun --cwd ... run` silently no-ops)
bun run --cwd packages/docs check                    # Markdown lint, Astro build, sidebar & link checks
```

Set `BOUND_TYPECHECK_INCREMENTAL=1` when running `bun run typecheck`, `bun check`,
or `git commit` to reuse Bun's per-package typecheck cache locally. The pre-commit
hook still runs lint, static invariant checks, and affected tests. Without the
opt-in, and always in CI, typechecking runs in full.

The affected-test step narrows each package's tests with `bun test --changed`,
which follows imports only. A test that reads package sources from disk instead
of importing them (a grep-style invariant such as the repository raw-read guard)
must start with a `// @scans-sources` comment so the gate runs it whenever its
package is affected. Append package dirs (`// @scans-sources packages/cli`) when
it also reads other packages, or `*` when it reads all of them.

## Repo Layout

13 workspace packages (12 runtime packages plus `docs`). Full dependency graph and request/sync flows live in [docs/design/architecture.md](docs/design/architecture.md).

```text
packages/
  shared/       Types, events, Result<T,E>, Zod config schemas, HLC, OpenTelemetry bootstrap
  core/         SQLite schema, Kysely read repositories, outbox, durable_work/dispatch CRUD, config & credentials
  sync/         mlkem1024-mldsa87 WS sync, XChaCha20-Poly1305 framing, reducers, consistency digests
  sandbox/      Native VFS (InMemoryFs/MountableFs/ClusterFs), OCC persistence, unkernel shell, command bridge
  llm/          Provider drivers, AI SDK bridge, dynamic model catalog, ModelRouter, route health
  loop/         Reusable agent-loop state machine, stream parsing, circuit breakers, retry/timeout utilities
  agent/        MainAgentLoop/AuxAgentLoop, context assembly, scheduler, native tools, Yard, MCP bridge, relay
  platforms/    MCP platform connectors (Discord, Telegram), leader election, RSS poller, check runner
  web/          Hono REST API, WebSocket handler, webhook ingress, Svelte 5 SPA
  client/       BoundClient (HTTP + WS) for external consumers
  less/         Terminal & ACP coding client (boundless), tree-sitter tools, OS shell sandboxes
  cli/          bound, boundctl, and boundless entrypoints, startup wiring, OS service management
  docs/         Astro/Starlight operator documentation site
```

## Tech Stack

- **Runtime & language**: Bun 1.5.0+, TypeScript 7.x (`strict`, `ES2022`, `bundler` module resolution)
- **Database**: `bun:sqlite` in WAL mode with `STRICT` tables; compile-only Kysely SQL builder (`packages/core/src/query-builder.ts`) executed synchronously via `bun:sqlite`
- **Validation**: Zod v4 (`.strict()` config schemas)
- **Web**: Hono server + Svelte 5 SPA (Vite build)
- **Lint, format & typecheck**: Biome linter (formatter disabled), `bun fmt` (tabs, 100-char width in `bunfig.toml`; Markdown/YAML excluded via `.prettierignore`), `bun check` per package
- **Testing**: `bun:test`, `fast-check` (`*.property.test.ts`), Playwright (`e2e/*.spec.ts`)

## Testing Conventions

- **File naming**: `*.test.ts` (unit, alongside source or under `__tests__/`), `*.integration.test.ts` (integration), `*.property.test.ts` (property-based), `e2e/*.spec.ts` (Playwright).
- **Coverage ratchet**: `scripts/validate-coverage.ts` holds every testable package's total line and function coverage at or above `scripts/coverage-baseline.json` (ratcheting up toward 90%, never down; unloaded `src/` files count at 0%). When coverage rises, run `bun run scripts/validate-coverage.ts --measure --write-baseline` and commit the updated baseline. Measure serially (never `--parallel`, which under-reports) on the CI-pinned Bun version (`bun-version` in `.github/workflows/ci.yml`; Bun 1.4.0 over-reports).
- **Test DBs and temp dirs**: prefer `new Database(":memory:")` when the DB is never reopened from a path. When a file-backed DB is required, allocate it under `os.tmpdir()` (never hardcoded `/tmp/...`, which fails on Windows runners) and clean up with `cleanupTmpDir` / `cleanupTmpDirSync` from `@bound/shared/test-utils`, which throw for a path outside the temp directory — bare `rmSync` with `maxRetries` still throws `EBUSY` on Windows when closing WAL/SHM or server handles outlive the retry budget. `bun scripts/test-tmp-leak-check.ts packages/core` runs a package's tests and fails if files are left in the temp directory when the run ends, naming the test file that was running when each first appeared. It is run by hand, not in CI, and does not see files written elsewhere.
- **Multi-instance sync/server tests**: bind `Bun.serve({ port: 0, hostname: "127.0.0.1" })`, dial `127.0.0.1` (not `localhost`), and read `server.port` back rather than choosing random ports (prevents `EADDRINUSE` and Windows `TIME_WAIT` collisions; without the `hostname`, macOS can assign a port [another loopback listener already answers](docs/gotchas.md#test-servers-must-bind-the-address-the-client-dials)), while assigning each cluster a unique `testRunId` for on-disk keypair/DB isolation (`createWsTestCluster` in `packages/sync/src/__tests__/test-harness.ts`).
- **Mock LLM**: implement `LLMBackend` (`setTextResponse()` / `setToolThenTextResponse()`, see `packages/agent` tests).
- **Typecheck in tests**: package `tsconfig.json` files exclude `__tests__/`, so missing fields on test fixtures do not fail `bun run typecheck`. Match production shapes (`StreamChunk.done.usage`, etc.) explicitly.

### Windows CI

`Windows test setup` builds and uploads the native helpers. `Windows test probes` runs
the lowbox oracle, PowerShell installer integration, and compiled query-worker probe once.
The `Test (windows-2022 / …)` jobs run in parallel on separate runners. Each runs its packages
serially and uploads a distinct `junit-test-results-windows-2022-<shard>` artifact.

When adding a workspace package, assign it to exactly one Windows shard in
[`.github/workflows/ci.yml`](.github/workflows/ci.yml) and add it to the Linux/macOS test list.
The Lint job rejects missing, unknown, and duplicate Windows assignments. Balance shards by the
per-package `time` in those JUnit artifacts; `cli` is the slowest package and has a shard of its own.

## Critical Invariants

Read [docs/invariants.md](docs/invariants.md) before touching SQL, sync reducers, context assembly, tool persistence, or inference/tool relay. It holds the numbered invariants (`#1`–`#24`; `#18` reserved as retired) and the `dangerouslyExecuteRawWrite` audit table, grouped into five areas:

- [Storage, schema, and replication](docs/invariants.md#storage-schema-and-replication) (`#1`–`#4`, `#8`, `#12`, `#20`) — `insertRow` / `updateRow` / `updateRowIf` / `softDelete` outbox writes (`validate-outbox-invariant.ts`), `dangerouslyExecuteRawWrite` changelog-exempt writes (see the [outbox appendix](docs/invariants.md#appendix-outbox-exceptions-invariant-1)) and `// outbox-routed` CAS writes, centralized reads in `packages/core/src/repositories/` (`validate-read-centralization.ts`), soft deletes only, local-only `durable_work` / `relay_cycles`, `validateColumnName()`, `null` empty reads, `CANONICAL_RELATIONS`, and no `FOREIGN KEY` clauses on synced tables (`validate-no-fk-on-synced-tables.ts`).
- [Transactions, events, and workspace persistence](docs/invariants.md#transactions-events-and-workspace-persistence) (`#5`, `#6`) — hash-to-hash OCC inside `BEGIN IMMEDIATE`, and emitting `file:changed` / `changelog:written` strictly after `COMMIT` (`validate-events-after-commit.ts`).
- [Agent loop, messages, and context assembly](docs/invariants.md#agent-loop-messages-and-context-assembly) (`#7`, `#9`, `#10`, `#19`, `#24`) — immediate tool-message persistence, `MessageRole` vs `LLMMessage.role` (`developer` / `cache`), `string | ContentBlock[]` handling, forbidding `role: "system"` in `messages`, and pure `assembleContext()` over `(DB, AssemblyContext)`.
- [Configuration, model routing, and LLM drivers](docs/invariants.md#configuration-model-routing-and-llm-drivers) (`#11`, `#13`, `#16`, `#17`) — logical-alias isolation on relay inference, `.strict()` Zod config schemas, `thinking` / `effort` routing, and copying every per-backend field in `toRouterConfig()`.
- [Cross-host delegation and relay](docs/invariants.md#cross-host-delegation-and-relay) (`#14`, `#15`, `#18`, `#21`–`#23`) — producer-only assembly, single range-pointer over `getConfirmedSyncWatermark` (`validate-no-files-relay-offload.ts`), awaiter-owned response rows in `durable_work`, and optional host affinity for platform intake and `client_tool` / `client_result` relay.

## Common Gotchas

Check [docs/gotchas.md](docs/gotchas.md) before debugging unfamiliar failures or filing bug reports:

- [LLM drivers, AI SDK, and prompt caching](docs/gotchas.md#llm-drivers-ai-sdk-and-prompt-caching) — summed `usage.inputTokens` vs `noCacheTokens`, cross-provider `tool_use` / `thinking`-signature / provider-minted encrypted-reasoning portability, OpenAI reserved tool names, `ai@7` tool-result schema items, Mantle GPT-5.x prompt-cache and `@ai-sdk/openai` `reasoning.summary` behavior, and missing cache-write counters on OpenAI-compatible endpoints.
- [Agent tools and runtime context](docs/gotchas.md#agent-tools-and-runtime-context) — universal 256 KiB tool-result cap, oversized bash file offloads, read-only PRAGMAs in `query`, JSON-stringified `yard` `input`, mixed positional/flag MCP arg parsing, `loopContextStorage` scope, and `threads.interface` tags.
- [Boundless filesystem sandbox](docs/gotchas.md#boundless-filesystem-sandbox) — write confinement, `boundless_processes` vs denied `ps`/`pgrep`, nested `mxc` 1.1.0 seatbelt limits (`/sandbox off`), and confined tmpdir caches for `bun install`.
- [CLI, services, logging, and data formats](docs/gotchas.md#cli-services-logging-and-data-formats) — `bound` config/data paths, service daemon env isolation (`--env`), stale binaries (`just install`), module-scope `createLogger()` creating `logs/bound.log` in `cwd`, SQLite `datetime()` vs ISO 8601, and two-argument `z.record` in Zod v4.
- [Bun, build, test, and coverage](docs/gotchas.md#bun-build-test-and-coverage) — per-package `bun check`, `bun --cwd <pkg> run` silent no-op, `node-gyp` isolated-linker races (`validate-kotlin-not-link-built.ts`), `cli` test stdout, `global.fetch` cleanup, TUI stdout/TTY sensitivity, preloaded `.svelte` plugin, serial coverage measurement, `.rejects.toThrow` timer/MessageChannel hangs, Windows 4-fd `spawn` events, and `pino` 10.3.1 pinning.

## Recurring Checklists

### Adding a new synced table

1. Declare `CREATE TABLE ... STRICT` in `packages/core/src/schema.ts` (or `metrics-schema.ts`) with `deleted INTEGER NOT NULL DEFAULT 0` and `modified_at TEXT NOT NULL`, and no `FOREIGN KEY` clauses. Mirror its columns in `BOUND_TABLE_COLUMNS` (`packages/core/src/db-types.ts`; enforced by `db-types.test.ts`).
2. Add the table to `SyncedTableName` and `TABLE_REDUCER_MAP` (`"lww" | "append-only" | "credential-generation"`) in `packages/shared/src/types.ts` (reducer logic lives in `packages/sync/src/reducers.ts`).
3. If the primary key is not `id`, add it to `TABLE_PK_COLUMN` in `packages/core/src/change-log.ts`.
4. Add the table to `SNAPSHOT_TABLE_ORDER` in `packages/sync/src/ws-transport.ts` (enforced at typecheck) and decide whether it belongs in `CONSISTENCY_TABLES` in `packages/core/src/change-log.ts` (append at the end so existing table indices stay stable across peers).
5. Route writes through `insertRow` / `updateRow` / `updateRowIf` / `softDelete` (`dangerouslyExecuteRawWrite` only for the changelog-exempt categories in the [invariants appendix](docs/invariants.md#appendix-outbox-exceptions-invariant-1): per-host hints/`siteId`-omitted fallbacks, host-scoped recovery/idempotent boot migrations, and requester-side generation-monotonic apply of an owner-sealed `credentials` row whose owner already writes `change_log`) and place reads in `packages/core/src/repositories/` (single-table module or `repositories/queries/` for JOINs).
6. Add startup migration logic if upgrading existing databases (see `metrics-schema.ts`), and update [docs/design/core-infrastructure.md](docs/design/core-infrastructure.md) or [docs/design/sync-protocol.md](docs/design/sync-protocol.md) if reducer or wire behavior is non-obvious.

`SYNCED_TABLE_NAMES`, row-hash invalidation triggers, `getSyncedTableSchemas()`, the runtime outbox audit, and the outbox/FK validator scripts derive from `TABLE_REDUCER_MAP` automatically.

### Adding a config field

1. Declare the field in `packages/shared/src/config-schemas.ts` (`.strict()` rejects undeclared keys at startup; mirror new top-level sections in `UNIFIED_CONFIG_SECTIONS` and `unifiedConfigSchema`).
2. For model/backend fields, copy snake_case → camelCase in `toRouterConfig()` (`packages/cli/src/commands/start/inference.ts`, including `model_overrides` when applicable) and assert it in `packages/cli/src/__tests__/inference-config.test.ts`.
3. Thread the field through `BackendConfig` / `ModelRouter`, `ModelResolution`, `bound-agent-loop.ts`, and `relay-processor.ts` as needed; if forwarded over the relay, mirror it in `inferenceRequestPayloadSchema` (`packages/shared/src/relay-schemas.ts`).
4. Document user-facing fields in `packages/docs/src/content/docs/reference/configuration.md` (and `README.md` for top-level section changes).

### Adding an agent tool

1. Create `packages/agent/src/tools/<name>.ts` exporting `create<Name>Tool(ctx: ToolContext): RegisteredTool` with flat JSON Schema parameters (use an `action` enum for grouped tools) and register it in `createAgentTools()` (`packages/agent/src/tools/index.ts`).
2. Add the tool's name to the `Native set:` line in `packages/agent/src/bundled-skills/bound-reference/references/tools.md` (and to `Aux exclusions:` if aux agents must not receive it), add a `### \`<name>\`` section only if the tool has guards or contracts its live schema does not state, and regenerate `bundled-skills.generated.ts` with `bun run scripts/embed-bundled-skills.ts` (enforced by `bound-reference-drift.test.ts` and `bundled-skills-sync.test.ts`).
3. Add unit tests under `packages/agent/src/tools/__tests__/` and update `packages/docs/src/content/docs/reference/agent-tools.md`.
4. A universal 256 KiB backstop (`capToolResultContent`) caps all tool outputs at dispatch, but add a domain-specific cap (row-aware or line-aware) when outputs routinely approach that limit so the model gets an actionable truncation hint.

## PR Expectations

- `bun check` passes (`lint`, `typecheck`, and all `scripts/validate-*.ts` checks, including `validate-no-local-paths.ts` — no machine-local home paths or personal usernames in tracked files or commit messages).
- `bun run knip` exits 0 (delete unused files, exports, and dependencies; if used dynamically, add a `knip.ts` suppression with a one-line reason).
- Relevant unit, integration, or property tests added or updated, and per-package coverage floors in `scripts/coverage-baseline.json` respected.
- **User-facing changes ship with operator docs in the same PR.** Update `packages/docs/src/content/docs/` (and `packages/docs/src/sidebar.ts` for new pages) whenever a change alters what an operator configures, invokes, or decides, and run `bun run --cwd packages/docs check`. Follow [packages/docs/STYLE_GUIDE.md](packages/docs/STYLE_GUIDE.md): keep internal mechanics, DB columns, timing/cap constants, and bugfix edge cases in `docs/design/`, `docs/invariants.md`, or `docs/gotchas.md`, not in user guides.
- Update `README.md`, `docs/design/*`, [docs/invariants.md](docs/invariants.md), or [docs/gotchas.md](docs/gotchas.md) when architecture, invariants, or operational traps change.
- **UI helper text adds information.** Don’t repeat nearby headings, labels, or actions. Keep format examples, keyboard hints, defaults, and consequences the controls don’t explain.
- Use concise, present-tense conventional commit subjects (`feat(web):`, `fix(llm):`, etc.).

## Further Reading

- [README.md](README.md) — user-facing overview and quickstart
- [docs/README.md](docs/README.md) — map of internal docs, normative specs, bundled skills, and operator docs
- [docs/invariants.md](docs/invariants.md) — critical invariants and `dangerouslyExecuteRawWrite` audit table
- [docs/gotchas.md](docs/gotchas.md) — runtime, provider, sandbox, and testing gotchas
- [docs/design/architecture.md](docs/design/architecture.md) — package dependency graph and data flow
- [docs/design/core-infrastructure.md](docs/design/core-infrastructure.md) — `@bound/shared` and `@bound/core` (schema, repositories, config, outbox)
- [docs/design/sync-protocol.md](docs/design/sync-protocol.md) — `@bound/sync` (`mlkem1024-mldsa87` handshake, HLC, reducers, relay)
- [docs/design/durable-work-spool.md](docs/design/durable-work-spool.md) — host-local `durable_work` spool, `workspool` command, and recovery
- [docs/design/agent-system.md](docs/design/agent-system.md) — `@bound/agent` and `@bound/loop` (state machine, context assembly, caching, tools, scheduler, MCP)
- [docs/design/sandbox.md](docs/design/sandbox.md) — `@bound/sandbox` VFS/unkernel shell and `boundless` OS sandboxes
- [docs/design/inference-backends.md](docs/design/inference-backends.md) — `@bound/llm` drivers, bridge, catalog, and model routing
- [docs/design/web-and-discord.md](docs/design/web-and-discord.md) — `@bound/web` server/WS/webhooks and `@bound/platforms` connectors
- [docs/design/web-ui.md](docs/design/web-ui.md) — `@bound/web` Svelte 5 SPA design system, views, and MCP Apps
- [docs/design/observability.md](docs/design/observability.md) — OpenTelemetry tracing, metrics, and span propagation
- [packages/docs/STYLE_GUIDE.md](packages/docs/STYLE_GUIDE.md) — style guide for the [public docs site](https://bound-agents.github.io/bound/)
