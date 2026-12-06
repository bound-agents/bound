# Contributing to Bound

Last verified: 2026-11-26

Thanks for your interest in contributing! This document is the developer-facing companion to [README.md](README.md) — if you're running `bun test` and touching SQL, this is the file you want.

## Prerequisites

- [Bun](https://bun.sh) 1.4.5+ (`bun check` and `bun fmt` first shipped in 1.4.5)
- An LLM backend for end-to-end testing (Ollama works offline; Bedrock/OpenAI-compatible also supported)
- For Playwright e2e: system dependencies per `bun run test:e2e` output

## Setup

```bash
git clone https://github.com/bound-agents/bound.git
cd bound
bun install
```

First run (pick whichever LLM backend you have credentials for):

```bash
bun run packages/cli/src/bound.ts init --ollama
bun run packages/cli/src/bound.ts start
```

Open http://localhost:3001 for the web UI. The sync protocol listens on 3000.

## Commands

```bash
# Tests
bun test --recursive                                 # All packages
bun test packages/core                               # One package
bun test packages/core/src/__tests__/schema.test.ts  # Single file
bun test --test-name-pattern "pattern"               # Filter by name
bun run test:e2e                                     # Playwright e2e

# Lint (biome) + format check (bun fmt)
bun run lint
bun run lint:fix                                     # biome --write, then bun fmt

# Typecheck with bun check (per-package — no composite mode at root)
bun check --no-script -p packages/shared
bun run typecheck                                    # All packages, sequentially

# Build (produces binaries in dist/)
bun run build

# Documentation
bun run --cwd packages/docs check                  # Lint, build, links, and structure
```

## Repo Layout

13 packages in a Bun workspace monorepo. Detailed dependency graph and per-package responsibilities live in [docs/design/architecture.md](docs/design/architecture.md).

Top-level:

```
packages/
  shared/       Types, events, Result<T,E>, Zod config schemas, HLC
  core/         SQLite schema, change-log outbox, relay CRUD
  sync/         ML-KEM/ML-DSA WS sync, XChaCha20 encryption, LWW/append reducers
  sandbox/      Native VFS (InMemoryFs/MountableFs/ClusterFs), unkernel shell, command bridge
  llm/          Driver shims (Bedrock, OpenAI-compatible) over Vercel AI SDK
  loop/         Reusable loop contracts, stream parsing, retry/timeout utilities
  agent/        Main-agent context pipeline, commands, scheduler, MCP bridge
  platforms/    MCP-based platform connectors (Discord), connector handles, connector tool
  web/          Hono API + Svelte 5 SPA
  client/       BoundClient (HTTP + WS) for external consumers
  less/         Terminal coding agent client (boundless)
  cli/          bound/boundctl/boundless binaries
  docs/         Astro/Starlight documentation site
```

For design rationale per package, see `docs/design/` — seven topic files covering core infrastructure, sync protocol, agent system, sandboxing, inference backends, web+platforms, and the top-level architecture overview.

## Tech Stack

- **Runtime**: Bun
- **Language**: TypeScript 7.x (strict, ES2022, bundler module resolution)
- **Database**: `bun:sqlite` in WAL mode with STRICT tables
- **Validation**: Zod v4
- **Typed reads**: Kysely as a compile-only SQL builder (`packages/core/src/query-builder.ts`); queries compile to SQL and run synchronously through `bun:sqlite`
- **Web**: Hono (server) + Svelte 5 (client, Vite build)
- **Linting**: Biome linter (its formatter is disabled)
- **Formatting**: `bun fmt` (tabs, 100-char lines, configured in `bunfig.toml` `[fmt]`; Markdown and YAML excluded via `.prettierignore`)
- **Typechecking**: `bun check` (tsc-compatible diagnostics, multi-threaded)
- **Testing**: `bun:test`, Playwright for e2e, `fast-check` for property-based tests across packages (in `*.property.test.ts` files)

## Testing Conventions

- **Unit tests**: `*.test.ts` — alongside the code they cover (or under `__tests__/`)
- **Integration tests**: `*.integration.test.ts`
- **Runner**: `bun:test` (`describe` / `it` / `expect`)
- **Coverage**: every package's total line and function coverage is held at a floor in `scripts/coverage-baseline.json` by `scripts/validate-coverage.ts` (the CI Coverage job). Floors ratchet up toward a 90% target and never down; a package that drops below its floor fails CI. When coverage rises, run `bun run scripts/validate-coverage.ts --measure --write-baseline` and commit the raised floors. Measure without `--parallel`, and with the Bun version CI pins (`bun-version` in `.github/workflows/ci.yml`): Bun 1.4.0 over-reports line coverage — see the gotcha below.
- **Test DBs**: prefer an in-memory DB (`new Database(":memory:")`) for unit tests that pass the `db` object directly and never reopen from a path — it sidesteps Windows `EBUSY` when a recursive `rmSync` races the still-closing SQLite WAL/SHM handle. When a file-backed DB is genuinely needed, build the path under `os.tmpdir()` (e.g. `join(tmpdir(), \`x-${randomBytes(4).toString("hex")}.db\`)`), never a hardcoded `/tmp/...` (which is not portable to Windows runners), and clean up with `cleanupTmpDir` / `cleanupTmpDirSync` from `@bound/shared/test-utils`: a bare `rmSync` with `maxRetries` still throws `EBUSY` on Windows when a closing SQLite or server handle outlives its retries, failing an otherwise-passing test.
- **Multi-instance sync tests**: bind servers to an OS-assigned ephemeral port (`Bun.serve({ port: 0 })`, then read `server.port` back) rather than picking a random port and hoping it's free. A caller-chosen port races other clusters in the same run and — especially on Windows, where a just-closed listener lingers in `TIME_WAIT` — intermittently throws `EADDRINUSE` in `beforeEach`. The OS only hands out free ports, so collisions are impossible. Still give each cluster a unique `testRunId` to keep its on-disk DB/keypair paths from colliding. See `createWsTestCluster` in `packages/sync/src/__tests__/test-harness.ts`.
- **Mock LLM**: implement the `LLMBackend` interface with `setTextResponse()` / `setToolThenTextResponse()` — see existing tests in `packages/agent`.
- **Typecheck in tests**: the typecheck config excludes `__tests__/` directories, so missing fields on test-only fixtures can be silent. Mirror production shapes precisely when constructing `StreamChunk.done.usage` etc.

## Critical Invariants

These rules exist because violating them has historically caused real production incidents (sync loss, SQL injection risk, cache misses, hot loops). The list below is the index — the full explanation, rationale, and mitigation for each lives in [docs/invariants.md](docs/invariants.md). Read the linked section before writing code that touches the subject. They're numbered flat (no category grouping), because the numbers and the old category headings disagreed about order.

1. [Change-log outbox pattern](docs/invariants.md#1-change-log-outbox-pattern) — all writes to synced tables go through `insertRow()` / `updateRow()` / `softDelete()`, never raw SQL.
2. [Soft deletes only](docs/invariants.md#2-soft-deletes-only) — flip `deleted = 0|1` via `softDelete()`; never physically `DELETE` a synced row.
3. [Durable work and relay telemetry are local-only](docs/invariants.md#3-durable-work-and-relay-telemetry-are-local-only) — `durable_work` / `relay_cycles` use dedicated CRUD, not the outbox; legacy relay tables are deleted at N+1 and populated copies refuse startup.
4. [Column-name validation](docs/invariants.md#4-column-name-validation) — any interpolated column name passes through `validateColumnName()`; values stay parameterized.
5. [OCC filesystem](docs/invariants.md#5-occ-filesystem) — compare hash-to-hash, persist inside `BEGIN IMMEDIATE`, emit `file:changed` only after commit.
6. [Events after commit](docs/invariants.md#6-events-after-commit) — `file:changed` / `changelog:written` fire after `COMMIT`, never mid-transaction.
7. [Tool-message persistence](docs/invariants.md#7-tool-message-persistence) — persist each tool message before the next LLM call; batching causes context drift.
8. [`bun:sqlite` `.get()` returns `null`](docs/invariants.md#8-empty-reads-return-null-not-undefined) — guard for `null`, not `undefined`, on empty reads.
9. [LLM message roles diverge between layers](docs/invariants.md#9-llm-message-roles-diverge-between-layers) — `MessageRole` (DB) and `LLMMessage.role` (driver) are different unions.
10. [`LLMMessage.content` can be `string | ContentBlock[]`](docs/invariants.md#10-message-content-is-string-or-contentblock-array) — handle both forms or break image/tool-use content.
11. [Model-alias passthrough](docs/invariants.md#11-model-alias-passthrough) — never pass `payload.model` to `backend.chat()` from the relay processor.
12. [Canonical edge relations](docs/invariants.md#12-canonical-edge-relations) — `memory_edges.relation` must be one of the 10 `CANONICAL_RELATIONS`.
13. [Config schemas are closed (strict mode)](docs/invariants.md#13-config-schemas-are-closed-strict-mode) — declare every config field in its Zod schema or the loader rejects the file.
14. [Hub response-kind routing](docs/invariants.md#14-hub-response-kind-routing) — response kinds remain in durable_work for the requester awaiter; they do not enter executeImmediate().
15. [Platform intake affinity (optimization)](docs/invariants.md#15-platform-intake-affinity-optimization-not-a-requirement) — `intake` with a `platform` field prefers that connector's host, but the loop runs locally there; affinity saves a round-trip, it is not required.
16. [Extended-thinking routing](docs/invariants.md#16-extended-thinking-routing) — `thinking` / `effort` fold into `reasoningConfig`; mirror new fields in `inferenceRequestPayloadSchema`.
17. [Shared-config → router hand-off](docs/invariants.md#17-shared-config-to-router-hand-off) — new per-backend fields must be copied in `toRouterConfig()` or they never reach the router.
18. [Forwarded message_id must reference a real `messages` row (RETIRED)](docs/invariants.md#18-forwarded-message_id-must-reference-a-real-messages-row-retired) — retired 2026-06-29; `ProcessPayload` / whole-loop delegation no longer exist (see #22).
19. [`role: "system"` is forbidden in the `messages` table](docs/invariants.md#19-the-system-role-is-forbidden-in-the-messages-table) — use `role: "developer"` for injected system context.
20. [No foreign key constraints on synced tables](docs/invariants.md#20-no-foreign-key-constraints-on-synced-tables) — replay inserts rows out of order; FK clauses would fail intermittently.
21. [Client tools relay to the session host](docs/invariants.md#21-client-tools-relay-to-the-session-host-affinity-is-an-optimization) — a client tool relays (`client_tool`/`client_result`) to the WS-session host; affinity is an optimization, not a must-run-here.
22. [One delegation path — consumer never re-assembles](docs/invariants.md#22-one-delegation-path--consumer-never-re-assembles) — the producer assembles + ships segments; the consumer resolves via `resolveSegments` and never re-assembles. No `process` kind, no files-offload.
23. [Relay history is one range-pointer over confirmed-synced rows](docs/invariants.md#23-relay-history-is-one-range-pointer-over-confirmed-synced-rows) — a range covers a row only if its HLC ≤ `last_confirmed`; `getConfirmedSyncWatermark` is the sole anchor.
24. [Assembly is pure over (DB, AssemblyContext)](docs/invariants.md#24-assembly-is-pure-over-db-assemblycontext) — `assembleContext` output depends only on `(DB, clock)`; "now" enters only via `AssemblyClock`.

## Common Gotchas

Accumulated the hard way — check here before writing a bug report. The list below is the index; each links to the full writeup in [docs/gotchas.md](docs/gotchas.md).

- [AI SDK `usage.inputTokens` is the summed total, not non-cached input](docs/gotchas.md#ai-sdk-inputtokens-is-the-summed-total-not-non-cached-input)
- [`global.fetch` pollution in tests](docs/gotchas.md#globalfetch-pollution-in-tests)
- [TUI frame-capture tests are sensitive to ambient stdout state](docs/gotchas.md#tui-frame-capture-tests-and-ambient-stdout-state)
- [SQLite `datetime()` vs ISO 8601](docs/gotchas.md#sqlite-datetime-vs-iso-8601)
- [Zod v4 `z.record` requires two arguments](docs/gotchas.md#zod-v4-zrecord-needs-two-arguments)
- [Typecheck is per-package](docs/gotchas.md#typecheck-is-per-package)
- [`bun test packages/cli` prints init stdout — check the exit code](docs/gotchas.md#bun-test-cli-prints-init-stdout)
- [Mixed positional + flag arg parsing in MCP bridge commands](docs/gotchas.md#mixed-positional-and-flag-arg-parsing)
- [`loopContextStorage` (AsyncLocalStorage) scope](docs/gotchas.md#loopcontextstorage-scope-asynclocalstorage)
- [bound CLI config and data dirs](docs/gotchas.md#bound-cli-config-and-data-dirs)
- [Service daemons don't see your shell environment](docs/gotchas.md#service-daemons-dont-see-your-shell-environment)
- [Stale binaries](docs/gotchas.md#stale-binaries)
- [Universal 256 KiB tool-result cap](docs/gotchas.md#universal-256-kib-tool-result-cap)
- [Oversized bash output offloads to a file](docs/gotchas.md#oversized-bash-output-offloads-to-a-file)
- [`query` accepts PRAGMAs](docs/gotchas.md#query-accepts-pragmas)
- [Thread `interface` tag](docs/gotchas.md#thread-interface-tag)
- [Cross-provider `tool_use` portability (id and name)](docs/gotchas.md#cross-provider-tool_use-portability-id-and-name)
- [`thinking`-signature portability](docs/gotchas.md#thinking-signature-portability)
- [OpenAI Responses reserves tool names (`tool_search`, `shell`, …)](docs/gotchas.md#openai-responses-reserves-tool-names-tool_search-shell-)
- [`boundless_bash` runs inside a filesystem sandbox by default](docs/gotchas.md#boundless_bash-runs-inside-a-filesystem-sandbox-by-default)
- [Sandboxed commands can kill their own processes but cannot list them](docs/gotchas.md#sandboxed-commands-can-kill-their-own-processes-but-cannot-list-them)
- [Mantle GPT-5.x automatic prompt cache is exact-match, not prefix](docs/gotchas.md#mantle-gpt-5x-automatic-prompt-cache-is-exact-match-not-prefix)
- [`@ai-sdk/openai` injects `reasoning.summary` on Mantle Responses turns](docs/gotchas.md#ai-sdkopenai-injects-reasoningsummary-on-mantle-responses-turns)
- [Encrypted reasoning is bound to the provider that minted it](docs/gotchas.md#encrypted-reasoning-is-bound-to-the-provider-that-minted-it)
- [OpenAI-compatible providers never report cache-write tokens](docs/gotchas.md#openai-compatible-providers-never-report-cache-write-tokens)
- [Importing a package can create logs/bound.log in cwd](docs/gotchas.md#importing-a-package-can-create-logsboundlog-in-cwd)
- [Yard's `input` can arrive as JSON text, not a value](docs/gotchas.md#yards-input-can-arrive-as-json-text-not-a-value)
- [`bun install` under the boundless sandbox writes its caches to tmpdir](docs/gotchas.md#bun-install-under-the-boundless-sandbox-writes-its-caches-to-tmpdir)
- [`bun --cwd <pkg> run <script>` silently no-ops](docs/gotchas.md#bun---cwd-pkg-run-script-silently-no-ops)
- [Tool-result content items must match ai@7's prompt schema](docs/gotchas.md#tool-result-content-items-must-match-ai7s-prompt-schema)
- [Bun coverage thresholds are per-file, `--parallel` under-reports, and 1.4.0 over-reports](docs/gotchas.md#bun-coverage-thresholds-are-per-file---parallel-under-reports-and-140-over-reports)
- [`.svelte` imports under `bun test` need the preloaded svelte plugin](docs/gotchas.md#svelte-imports-under-bun-test-need-the-preloaded-svelte-plugin)
- [`.rejects.toThrow` on a timer-settled promise can pin `bun test` on Windows](docs/gotchas.md#rejectstothrow-on-a-timer-settled-promise-can-pin-bun-test-on-windows)
- [Bun's `child_process.spawn` never emits `'spawn'` for 4-fd stdio on Windows](docs/gotchas.md#buns-child_processspawn-never-emits-spawn-for-4-fd-stdio-on-windows)
- [pino 10.4 crashes once `Error.prepareStackTrace` has been deleted under Bun](docs/gotchas.md#pino-104-crashes-once-errorpreparestacktrace-has-been-deleted-under-bun)

## Recurring Checklists

### Adding a new synced table

1. Declare the CREATE TABLE in `packages/core/src/schema.ts` (or `metrics-schema.ts` for observability tables) as a STRICT table with `deleted INTEGER NOT NULL DEFAULT 0` (if LWW) and `modified_at TEXT NOT NULL`. Mirror its columns in `BOUND_TABLE_COLUMNS` (`packages/core/src/db-types.ts`); `db-types.test.ts` fails on any table or column the DDL and the map disagree on.
2. Add the name to `SyncedTableName` and `TABLE_REDUCER_MAP` in `packages/shared/src/types.ts`.
3. If its primary key is not `id`, add an entry to `TABLE_PK_COLUMN` in `packages/core/src/change-log.ts`.
4. Decide the reducer (`lww` or `append-only`) — wiring lives in `packages/sync/src/reducers.ts`, keyed off `TABLE_REDUCER_MAP`.
5. Use only `insertRow` / `updateRow` / `softDelete` for writes — never raw SQL. A write that must intentionally skip the changelog (per-host hint, local-only metric, crash recovery, one-time migration) goes through `dangerouslyExecuteRawWrite(db, { sql, params, reason })` — the single bypass the outbox CI gate permits.
6. Put reads in the repository layer (`packages/core/src/repositories/`): a per-table module for single-table finders, `repositories/queries/` for cross-table JOINs. Don't inline `db.query(...)` in feature code — `scripts/validate-read-centralization.ts` ratchets inline reads down against a baseline. (Reads of non-synced tables / arbitrary SQL stay raw and are excluded from the gate.)
7. Add migration logic if upgrading existing deployments (see `metrics-schema.ts` for the `turns` INTEGER→TEXT id migration as a template).
8. Update `docs/design/sync-protocol.md` if the reducer behavior is non-obvious.
9. Add the table to `SNAPSHOT_TABLE_ORDER` in `packages/sync/src/ws-transport.ts` — this list controls the order in which tables are seeded to new spoke nodes. Typecheck fails until it lists every `SyncedTableName`.
10. Decide whether the table joins `CONSISTENCY_TABLES` in `packages/core/src/change-log.ts`, which drives cross-host consistency checks, table-state digests, and auto-backfill. Every peer compares this list, so adding a table changes wire behaviour across the cluster.

`SYNCED_TABLE_NAMES` (core), the row-hash invalidation triggers, `getSyncedTableSchemas()`, the outbox audit, and the outbox/FK validator scripts all derive from `TABLE_REDUCER_MAP` and need no edit.

### Adding a config field

1. Add the field to the Zod schema in `packages/shared/src/config-schemas.ts` (remember `.strict()` mode means you MUST declare it or startup breaks).
2. If the field propagates to the router, thread it through `toRouterConfig()` in `packages/cli/src/commands/start/inference.ts`.
3. If it forwards over the relay, mirror it in `inferenceRequestPayloadSchema`.
4. If it's per-backend, consider whether `BackendConfig`, `ModelResolution`, agent-loop, and relay-processor all need to know.
5. Update the config example in `README.md` if the field is user-facing.

### Adding an agent tool

1. Create `packages/agent/src/tools/<name>.ts` exporting a `create<Name>Tool(ctx: ToolContext): RegisteredTool` factory function.
2. Define a `ToolDefinition` with JSON schema parameters (flat params, proper types). The LLM receives structured JSON — no string parsing needed.
3. Implement the `execute` handler: `(input: Record<string, unknown>) => Promise<BuiltInToolResult>`. Access `ctx.db`, `ctx.siteId`, `ctx.eventBus`, etc. via the closure.
4. Register the factory in `packages/agent/src/tools/index.ts` by adding it to the `createAgentTools()` array.
5. Add unit tests under `packages/agent/src/tools/__tests__/` — use real temp SQLite DBs, minimal `ToolContext` stubs.
6. For grouped tools (multiple operations), use an `action` enum parameter to dispatch (see memory, skill tools).
7. You don't need a per-tool byte cap for correctness — a universal 256 KiB backstop runs at the dispatch return (see `capToolResultContent` in the Common Gotchas list). But adding a per-tool cap with a domain-specific truncation message (like `read`'s line-aware cap or `query`'s row-aware cap) gives the LLM a more actionable error than the generic middle-truncation marker, so prefer it for tools whose outputs commonly approach the cap.

## PR Expectations

- `bun run lint` clean (or `bun run lint:fix` first)
- `bun run typecheck` clean across all packages
- No machine-local home paths or personal usernames in tracked files or commit messages (`bun run scripts/validate-no-local-paths.ts`, wired into `bun check` and CI `lint`)
- Dead-code gate: `bun run knip` exits 0. Delete unused files, exports, and dependencies; if something is used dynamically (dynamic import, string-registered tool, embedded asset), suppress it in `knip.ts` with a one-line reason
- Relevant tests added or updated
- **User-facing changes ship with documentation in the same PR.** Update `packages/docs/src/content/docs/` (and `packages/docs/src/sidebar.ts` for new pages) when a change alters what an operator configures, invokes, or decides — a new or changed config field, CLI command or flag, tool action, API contract, setup step, or user-facing workflow. Follow the [documentation style guide](packages/docs/STYLE_GUIDE.md), including its boundary on what stays out of user docs: keep internal mechanics, UI micro-chrome, timing/cap constants, and bugfix edge cases in `docs/design/`, code, or tests rather than appending them to user guides. Purely internal work (refactors, test-only changes, perf, build plumbing) is exempt.
- For user-visible changes: also update `README.md` and/or `docs/design/*`
- For new invariants or gotchas: add them to [docs/invariants.md](docs/invariants.md) / [docs/gotchas.md](docs/gotchas.md) and add an index line here

See the git log for commit message style — concise, conventional-commits-ish (`feat(web):`, `fix(llm):`, etc.), present tense.

## Further Reading

- [README.md](README.md) — user-facing overview and quickstart
- [docs/invariants.md](docs/invariants.md) — full explanations of the critical invariants indexed above
- [docs/gotchas.md](docs/gotchas.md) — full writeups of the common gotchas indexed above
- [docs/design/architecture.md](docs/design/architecture.md) — package dep graph and data flow
- [docs/design/core-infrastructure.md](docs/design/core-infrastructure.md) — schema, config, outbox internals
- [docs/design/sync-protocol.md](docs/design/sync-protocol.md) — ML-KEM/ML-DSA handshake, HLC, reducers, relay
- [docs/design/agent-system.md](docs/design/agent-system.md) — agent loop, context pipeline, native tools
- [docs/design/sandbox.md](docs/design/sandbox.md) — VFS, command framework, boundless filesystem sandbox
- [docs/design/inference-backends.md](docs/design/inference-backends.md) — LLM driver shims, model routing
- [docs/design/web-and-discord.md](docs/design/web-and-discord.md) — HTTP API, WS protocol, platform connectors
- [Docs site — CLI & Operations](https://bound-agents.github.io/bound/operations/cli/) — operator-facing CLI reference
- [Docs site — Configuration Reference](https://bound-agents.github.io/bound/reference/configuration/) — per-field reference for every config file
