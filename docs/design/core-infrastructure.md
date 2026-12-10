# Core Infrastructure

`@bound/shared` (`packages/shared/src/`) and `@bound/core` (`packages/core/src/`) form the bottom two layers of the monorepo. `@bound/shared` defines dependency-free domain contracts, causal clocks, typed events, logging, and closed Zod configuration schemas. `@bound/core` implements SQLite initialization, schema migrations, the transactional change-log outbox, envelope-encrypted credentials, the compile-only Kysely read repository layer, QuickJS-backed configuration loading, turn/relay metrics, and the `AppContext` bootstrap.

For subsystem mechanics built on these primitives, see [System Architecture](architecture.md), [Sync Protocol](sync-protocol.md), [Durable work spool](durable-work-spool.md), [Sandbox](sandbox.md), [Agent System](agent-system.md), and [Critical Invariants](../invariants.md).

---

## Table of Contents

1. [@bound/shared](#boundshared)
   - [Shared Primitives and Identity](#shared-primitives-and-identity)
   - [Synced Table Registry and Domain Contracts](#synced-table-registry-and-domain-contracts)
   - [Zod Config Schemas](#zod-config-schemas)
2. [@bound/core](#boundcore)
   - [Database Initialization](#database-initialization)
   - [Persistence Architecture and Table Taxonomy](#persistence-architecture-and-table-taxonomy)
   - [Change Log and Transactional Outbox](#change-log-and-transactional-outbox)
   - [Replicated Credentials and Vault Key Ring](#replicated-credentials-and-vault-key-ring)
   - [Read Repositories and Consistency Digests](#read-repositories-and-consistency-digests)
   - [Schema Evolution and Boot-Safety Gates](#schema-evolution-and-boot-safety-gates)
   - [Config Loader](#config-loader)
   - [Metrics Schema](#metrics-schema)
   - [AppContext Factory and Thread Execution](#appcontext-factory-and-thread-execution)

---

## @bound/shared

`@bound/shared` has zero workspace dependencies so every runtime package can import shared contracts without circular edges. Source files in `packages/shared/src/` are authoritative for exact union members and interface fields; `packages/shared/src/browser.ts` re-exports the browser-safe subset consumed by the Svelte web client.

### Shared Primitives and Identity

- **`Result<T, E>` (`result.ts`)**: `{ ok: true; value: T } | { ok: false; error: E }` constructed via `ok(value)` and `err(error)` (`E` defaults to `Error`). Fallible loaders, validators, and storage boundaries return `Result` values rather than throwing control-flow exceptions.
- **UUIDs (`uuid.ts`)**: `randomUUID()` wraps Web Crypto v4 UUIDs for independent entity rows (`threads`, `messages`, `tasks`, `turns`). `deterministicUUID(namespace, name)` computes an RFC 4122 v5 UUID (SHA-1 over `namespace + name`, usually under `BOUND_NAMESPACE`). Deterministic IDs let independent hosts derive the same primary key for logical singletons (`users` from allowlist usernames, `skills` from skill names, `webhooks` and `checks` from binding names, `mcp_auth_challenges` from `(owning_site_id, server_name)`), so concurrent creates converge under LWW and re-creation updates an existing tombstone in place instead of inserting a duplicate row.
- **Hybrid Logical Clocks (`hlc.ts`)**: formatted as `<iso_timestamp>_<4-hex-counter>_<site_id>` (`HLC_ZERO = "0000-00-00T00:00:00.000Z_0000_0000"`). Lexicographic byte order matches causal order. `generateHlc(wallClock, lastHlc, siteId)` resets the counter to `0000` when `wallClock > lastTs` and increments the counter on clock ties or regressions; `mergeHlc(localHlc, remoteHlc, siteId)` advances past both local and remote clocks on peer replay.
- **Typed Event Bus (`events.ts`, `event-emitter.ts`)**: `TypedEventEmitter` wraps `node:events` `EventEmitter` with `emit`, `on`, `off`, and `once` constrained by `EventMap` (`packages/shared/src/events.ts`). Notable bus contracts:
  - `message:created` wakes dispatch/loop consumers, whereas `message:broadcast` pushes locally persisted assistant output to WebSocket subscribers without re-entering the loop.
  - `changelog:written` and `durable_work:written` fire strictly after transaction commit to wake sync replication and `SPOOL_TRANSFER`; `relay:inbox` wakes durable relay consumer lanes on arrival.
  - `context:debug` keys turns by `turn_id: string` (matching `turns.id`).
- **Structured Logger (`logger.ts`)**: `createLogger(pkg, component)` returns `{ debug, info, warn, error, isLevelEnabled }` backed by a lazy singleton root `pino` logger controlled by `LOG_LEVEL` (default `"info"`). Active OpenTelemetry span context (`trace_id`, `span_id`, `trace_flags`) is mixed into every record automatically. When `LOG_LEVEL !== "silent"`, the root logger creates `logs/` relative to `process.cwd()`, opens `logs/bound.log` with `pino.destination({ sync: true })` so short-lived CLI processes flush cleanly before exit, and streams colorized `pino-pretty` output to `stderr` (fd `2`, preserving `stdout` for stdio protocols) unless `BOUND_LOG_STDERR=0`. `resetLogger()` clears the cached root instance in tests.

### Synced Table Registry and Domain Contracts

`packages/shared/src/types.ts` defines `SyncedTableName`, `SyncedTableRowMap`, and `TABLE_REDUCER_MAP: Record<SyncedTableName, ReducerType>`. `TABLE_REDUCER_MAP` is the single source of truth for which tables replicate and how incoming changelog entries merge:

| `ReducerType` | Ordering & Conflict Rule | Tables |
|---|---|---|
| `"lww"` | Last-write-wins on ISO `modified_at` (with domain guards on `mcp_auth_challenges` and relation healing on `memory_edges`; see [Sync Protocol](sync-protocol.md)). | `users`, `threads`, `semantic_memory`, `tasks`, `files`, `hosts`, `cluster_config`, `advisories`, `skills`, `agents`, `memory_edges`, `connector_handles`, `webhooks`, `rss_feeds`, `checks`, `client_sessions`, `mcp_auth_challenges`, `model_routing_rules`, `route_drains`, `model_aliases` |
| `"append-only"` | Hybrid append-only: new `id`s insert with `ON CONFLICT(id) DO NOTHING`; existing rows with a `modified_at` column apply LWW updates when incoming `modified_at` is strictly newer (supporting message metadata/redaction and post-turn `context_debug` / relay metric updates). | `messages`, `turns` |
| `"credential-generation"` | Lexicographic `(generation, modified_at, updated_by)` monotonicity; never `modified_at` alone. | `credentials` |

Every synced row interface extends `SoftDeletable` (`deleted: number`, `0` live or `1` tombstoned; Invariant #2). `SYNCED_TABLE_NAMES`, row-hash invalidation triggers, schema introspection (`getSyncedTableSchemas`), and the CI outbox/foreign-key validators all derive from `TABLE_REDUCER_MAP`, while `SNAPSHOT_TABLE_ORDER` in `@bound/sync` is checked by TypeScript for exhaustiveness against `SyncedTableName`.

`types.ts` also defines `RELAY_KIND_REGISTRY`, which assigns each cross-host `RelayKind` its `RelayDispatch` mode (`"sync"`, `"async"`, `"response"`, or scheduler-owned `"passive"`), plus `cluster_config` key constants (`persona`, `agent_name`, `webhooks_allow_unauthenticated`, `routing.model_roles`, `routing.default_fallback_models`).

### Zod Config Schemas

`packages/shared/src/config-schemas.ts` defines the Zod v4 schemas for `config.js` / `config.json` and the legacy per-section files. For operator-facing field descriptions and examples, see the [Configuration Reference](../../packages/docs/src/content/docs/reference/configuration.md); the structural invariants enforced at schema level are:

- **Closed schemas everywhere (Invariant #13)**: `unifiedConfigSchema` and every nested object or discriminated-union variant call `.strict()`, and `keyringSchema` rejects unknown per-host keys in its transform. Unrecognized keys fail startup with the offending field path instead of being stripped.
- **Unified and legacy section map**: `UNIFIED_CONFIG_SECTIONS` maps the nine unified top-level keys (`allowlist`, `models`, `network`, `platforms`, `sync`, `keyring`, `psk`, `mcp`, `memory`) to their legacy standalone basenames (`models` maps to `model_backends`; the other eight match their key names). `configSchemaMap` indexes the `<basename>.json` schemas for programmatic validation.
- **Cross-field refinements**:
  - `allowlistSchema`: requires at least one user, requires `default_web_user` to exist in `users`, rejects removed `discord_id` in favor of `platforms.discord`, and requires numeric user IDs on `platforms.telegram`.
  - `modelBackendsSchema`: `backends` may be empty (hub-only relay nodes), and `default` defaults to `""` because runtime resolution consults synced `routing.model_roles.default` before any local bootstrap default. When non-empty, `default` must match a declared `backend.id` or `<id>-*` under a self-configuring namespace entry. Omitting `model` turns an entry into a runtime-discovered namespace (which rejects top-level `context_window`, `capabilities`, and `price_per_m_*` in favor of per-model `model_overrides`; `umans` is always a namespace). Provider-specific refinements require `base_url` on `openai-compatible`, `provider_mode` on concrete `bedrock-mantle` entries, `api_key` on `cerebras` / `anthropic` / `zai` / `opencode-go` / `umans`, and valid `thinking` / `effort` combinations.
  - `keyringSchema` & `pskSchema`: `keyring` holds public `ml-dsa-87` base64 SPKI keys and URLs (rejecting legacy `public_key` strings); secret 32-byte base64 pre-shared keys live separately in `psk`.
  - `mcpSchema`: discriminated union on `transport` (`"stdio"`, `"http"`, or unkernel-jailed `"bms"`), with OAuth 2.1 `auth` restricted to `"http"` entries.
- **Durations (`durations.ts`)**: `durationMsSchema()` and `durationStringSchema()` accept ISO 8601 / shorthand duration strings alongside millisecond integers where applicable.

---

## @bound/core

### Database Initialization

`createDatabase(path)` (`packages/core/src/database.ts`) opens a single `bun:sqlite` `Database` that stores both application state and turn/relay metrics, configures connection PRAGMAs, and ensures incremental auto-vacuum:

| PRAGMA | Value | Rationale |
|---|---|---|
| `journal_mode` | `WAL` | Concurrent readers do not block writers. |
| `foreign_keys` | `ON` | Enforces FK constraints on any local table that declares them; synced tables declare **no** foreign keys (Invariant #20) because sync replay and backfill arrive out of dependency order. |
| `busy_timeout` | `5000` | Waits up to 5 s on write lock contention before raising `SQLITE_BUSY`. |
| `synchronous` | `NORMAL` | Safe durability under WAL with fewer `fsync` stalls. |
| `cache_size` | `-65536` | 64 MiB page cache so scheduler ticks, `durable_work` polls, and `change_log` scans do not thrash SQLite's ~8 MiB default cache. |
| `mmap_size` | `268435456` | Serves up to 256 MiB of hot pages from kernel-mapped memory rather than `pread` syscalls. |
| `temp_store` | `MEMORY` | Keeps transient B-trees and sorts in RAM. |

When `PRAGMA auto_vacuum` is `0` (`NONE`) on first open, `createDatabase` sets `PRAGMA auto_vacuum = INCREMENTAL` and runs a one-time `VACUUM` to rewrite page headers; subsequent boots observe `auto_vacuum = 2` and skip the rewrite. `getSiteId(db)` reads `host_meta.site_id` (falling back to `"unknown"` before bootstrap).

### Persistence Architecture and Table Taxonomy

`BOUND_TABLE_COLUMNS` in `packages/core/src/db-types.ts` is the authoritative compile-time column map for every non-shadow table created by `applySchema(db)` and `applyMetricsSchema(db)`. `packages/core/src/__tests__/db-types.test.ts` diffs `BOUND_TABLE_COLUMNS` against `PRAGMA table_info` on a fresh database in CI, failing whenever DDL adds, drops, retypes, or changes nullability on a column without updating the map. At runtime, `getSyncedTableSchemas(db)` (`schema-introspection.ts`) inspects `PRAGMA table_info` across `SYNCED_TABLE_NAMES` so the agent's system prompt reflects live columns.

Every relational table uses SQLite `STRICT` mode (`row_state_hashes` and `table_bucket_digests` also use `WITHOUT ROWID`). Tables divide into synced state and node-local state:

- **Synced tables (`SyncedTableName` in `types.ts`)**: replicated via `change_log`. Most use `id TEXT PRIMARY KEY`; `TABLE_PK_COLUMN` (`change-log.ts`, queried via `getPkColumn`) maps the five exceptions: `hosts` (`site_id`), `cluster_config` (`key`), `model_routing_rules` (`logical_model`), `route_drains` (`route_id`), and `model_aliases` (`provider_key`). Schema constraints that govern queries and sync:
  - **`skills` vs `agents` lifecycle**: `skills` has no `status` or retirement columns — rows are either live (`deleted = 0`, unique on `name` where `deleted = 0`) or tombstoned (`deleted = 1`). `agents` retains a nullable `retired_at` column distinct from `deleted` so a retired auxiliary identity disappears from `list`/`invoke` while its memory namespace remains readable, and `agents.name` intentionally carries no `UNIQUE` index so concurrent offline definitions on two hosts converge via LWW rather than failing sync replay.
  - **Auxiliary-agent memory partitioning**: `threads`, `semantic_memory`, and `memory_edges` carry nullable `agent_id` (`NULL` = main agent). Partial unique indexes on `semantic_memory(agent_id, key)` and `memory_edges(source_key, target_key, relation, agent_id)` (where `deleted = 0`) isolate namespaces so identical keys in two agents never collide or link across namespaces.
  - **Workspace files (`files`)**: backs the sandbox virtual filesystem; VFS hydration (`hydrateWorkspace`), per-loop snapshot isolation, size limits, and `BEGIN IMMEDIATE` OCC persistence (`persistWorkspaceChanges`) live in `@bound/sandbox` — see [Sandbox](sandbox.md).
- **Local-only tables (never replicated via `change_log`)**:
  - **Replication & snapshot state**: `change_log` (HLC-keyed outbox), `sync_state` (`peer_site_id` → `last_received`, optimistic `last_sent`, and peer-acknowledged `last_confirmed`, which is the sole watermark anchor for delegated history range segments under Invariant #23), and `snapshot_applied_rows` (exempts snapshot/backfill-seeded rows from outbox audits only while `modified_at` still matches the seeded value).
  - **Host identity & one-way flags**: `host_meta` (`site_id`, `host_name`, `sync_crypto_status`) and `local_flags` (host-local lifecycle markers).
  - **Consistency & search indexes**: `row_state_hashes` (per-row SHA-256 cache), `table_bucket_digests` (64-bucket table digest cache), and `semantic_memory_fts` (local `fts5` virtual table over `key`, `value`, and `agent_id UNINDEXED`, maintained by `AFTER INSERT/UPDATE/DELETE` triggers on `semantic_memory` excluding `_internal.%` keys).
  - **Host-local work, dispatch, and waiters**: `durable_work` (`durable-work.ts`) holds peer-targeted relay work (`SPOOL_TRANSFER`), passive intake (`webhook_intake`, `connector_intake`, `rss_intake`, `check_intake`, `advisory_event`), scheduled `task_fire` rows, and local thread dispatch rows (`dispatch.ts`, `kind = "dispatch_message"`, `target_site_id = "local"` for `user_message`, `notification`, `tool_result`, and connection-bound `client_tool_call`). `mcp_auth_waiters` tracks local threads awaiting terminal resolution of an `mcp_auth_challenges` row. See [Durable work spool](durable-work-spool.md).
  - **Local rollups & telemetry**: `daily_summary` (`metrics-schema.ts`) and `relay_cycles` (`relay-metrics.ts`, pruned by `pruneRelayCycles`).

### Change Log and Transactional Outbox

`packages/core/src/change-log.ts` owns all synced-table mutations (Invariant #1). Every interpolated table or column identifier passes `validateColumnName` (`/^[a-z_]+$/`, Invariant #4), and all values bind via `?` placeholders.

- **Standard write helpers**:
  - `insertRow(db, table, row, siteId)` inserts `row` and calls `createChangeLogEntry` inside `db.transaction(...)`. Writing `role: "system"` into `messages` throws immediately (Invariant #19; runtime context uses `role: "developer"`). `insertMessage` is a convenience wrapper that stamps `id`, timestamps, and nullable defaults; `readMessageMetadata` and `writeMessageMetadata` read and merge the platform-scoped `messages.metadata` JSON bag via `updateRow`.
  - `updateRow(db, table, id, updates, siteId)` stamps `modified_at = now`, runs `UPDATE`, re-queries `SELECT *` inside the same transaction (throwing if the row is missing), and writes the full post-update row snapshot to `change_log`.
  - `updateRowIf(db, table, id, where, updates, siteId)` adds `AND <col> IS ?` preconditions (`IS` matches `NULL` to `NULL`). When `result.changes === 0`, it returns `false` without writing a `change_log` entry or emitting an event, giving concurrent state machines (task eviction vs completion, credential generation CAS) atomic compare-and-swap semantics.
  - `softDelete(db, table, id, siteId)` sets `deleted = 1` and `modified_at = now`, then logs the full tombstoned row snapshot.
  - `withChangeLog(db, siteId, fn)` wraps custom synced-table SQL and `createChangeLogEntry` in one instrumented transaction (`bound.core` span `changelog.transaction` + `telemetry.ts` counters).
  - `createChangeLogEntry(db, tableName, rowId, siteId, rowData, remoteHlc?)` reads `SELECT hlc FROM change_log ORDER BY hlc DESC LIMIT 1` and assigns `generateHlc` for local writes or `mergeHlc` when `remoteHlc` is supplied.
- **Nested transactions and post-commit event FIFO (`withTx`)**: `setChangelogEventBus(eventBus)` enables `changelog:written` emission. `withTx(db, fn)` wraps `db.transaction(fn)()` (SQLite savepoints when nested) and pushes a per-`Database` `ChangeLogDispatchScope` onto `pendingChangeLogEvents`. Inner commits merge their queued events into the parent scope; only the outermost commit drains `changelog:written` events (Invariant #6). The outer scope stays registered while draining so any reentrant committed write triggered by a listener appends to the tail of the same FIFO rather than firing ahead of queued events, and `drainChangeLogEvents` attempts every queued listener notification before rethrowing the first error.
- **Sanctioned raw-SQL escapes (`scripts/validate-outbox-invariant.ts`)**: CI scans `packages/*/src/**/*.ts` and fails on direct `INSERT` / `UPDATE` / `DELETE` against any `SyncedTableName` unless the write uses one of two explicit patterns:
  1. `dangerouslyExecuteRawWrite(db, { sql, params, reason })` — requires a non-empty `reason` and **omits** `change_log` (reserved for per-host hints, `siteId`-omitted test/script fallbacks, host-scoped boot recovery, and requester-side owner-sealed credential installs; every call site is cataloged in [Critical Invariants](../invariants.md#appendix-outbox-exceptions-invariant-1)).
  2. `// outbox-routed` — marks raw SQL that is followed by an explicit `createChangeLogEntry` in the same transaction.

### Replicated Credentials and Vault Key Ring

`packages/core/src/credentials/` implements the storage and cryptographic primitives for `credentials` (`docs/design/specs/2026-12-07-replicated-credential-store.md`):

- **XChaCha20-Poly1305 envelope (`envelope.ts`)**: `sealCredentialPayload` validates the `CredentialPayload` (`secret`, `header_map`, `oauth_client`, or `oauth_bundle`) and encrypts it with a 24-byte CSPRNG nonce under a 32-byte vault key. Associated Data (`credentialAad`) binds `"bound-cred-v1\0" || id || "\0" || kind || "\0" || scope_type || "\0" || scope_id || "\0" || key_id || "\0" || decimal(generation)`, preventing cross-row, cross-scope, or cross-generation ciphertext transplant. `openCredentialPayload` recomputes the AAD from row columns and fails closed (`"tombstone"`, `"vault_key_unavailable"`, `"decryption_failed"`, or `"invalid_payload"`). `sealMutateTransitPayload` / `openMutateTransitPayload` provide separate transit AAD (`"bound-cred-mutate-v1"`) when forwarding bundle mutations to a `refresh_owner`.
- **Vault key ring (`vault-key-ring.ts`, `owner-only-acl.ts`)**: `<data_dir>/vault.key` never enters SQLite. The ring is a JSON map of `vk_<32-hex>` IDs to `active` or `pruned` entries and merges via the `mergeVaultKeyRings` semilattice: unknown IDs are adopted, `pruned` beats `active`, `created_at` / `pruned_at` take the minimum timestamp, and conflicting `active` key bytes for the same `key_id` are isolated in `conflicts` without mutating the local entry or triggering a reply. Hosts seal under `selectActiveSealingKey` (the `active` entry with greatest `(created_at, key_id)`). `writeVaultKeyRingFile` writes a sibling temp file with mode `0600`, applies `enforceOwnerOnlyAcl` on Windows (`whoami.exe` SID lookup + `icacls.exe /inheritance:r /grant:r *<SID>:(F)` before `rename`, failing closed if either command fails), and atomically renames over `vault.key`. On startup, `VaultKeyRingManager.open` fails closed (`VaultKeyRingError`) if `vault.key` is unreadable, malformed, or missing on a `hub` / `standalone` node when live `credentials` rows exist; a fresh `hub` / `standalone` node with zero live credentials mints an initial key, while a `spoke` without `vault.key` boots with an empty in-memory ring until `VAULT_KEY_SYNC` supplies keys.
- **Generation monotonicity and the raw-apply boundary (`store.ts`)**: credential versions compare on `(generation, modified_at, updated_by)` (`compareCredentialVersion`).
  - **Local and owner-originated mutations** go through the outbox: `putStaticCredential` inserts at `generation = 1` or updates/un-tombstones at `local.generation + 1` via `updateRowIf` CAS on `generation`; `deleteCredentialRow` zeroes `ciphertext`, `nonce`, and `key_id`, increments `generation`, and sets `deleted = 1`; `reSealCredentialRowWithCas` decrypts and re-seals at `expectedGeneration + 1`, returning `generation_conflict` on concurrent advance.
  - **Requester-side inline apply (`applyCredentialRowGenerationMonotonic`)** is the single non-outbox write to `credentials`: when a non-owner host invokes `credential_refresh` or `credential_mutate`, the `refresh_owner` commits the outbox write under its own `site_id` and returns the sealed row inline. The requester installs that row via `dangerouslyExecuteRawWrite` inside `withTx` iff `compareCredentialVersion(row, local) > 0`, then emits a local `changelog:written` event post-commit. Skipping `change_log` avoids echoing a duplicate entry under the requester's `site_id`, while sharing the exact `(generation, modified_at, updated_by)` ordering with the `credential-generation` sync reducer makes whichever path arrives second a deterministic no-op.
- **Webhook HMAC secrets (`webhook-secrets.ts`)**: `sealWebhookSecret` writes `webhook:<webhookId>:secret` in `credentials` and clears `webhooks.secret` to `""` in one `withTx` transaction. Offline CLI paths without `vault.key` (`boundctl`) write plaintext `webhooks.secret`, which takes read precedence in `resolveWebhookSecret` until the daemon's `migrateWebhookSecrets` sweep seals it; an unreadable sealed secret returns `null` so signature verification fails closed.

### Read Repositories and Consistency Digests

- **Compile-only Kysely (`query-builder.ts`)**: `queryBuilder` instantiates `Kysely<BoundDatabase>` with `SqliteQueryCompiler` and `DummyDriver`. Kysely never owns a connection or async driver: `getOne(db, query)` and `getAll(db, query)` compile SQL and parameters and execute synchronously via `db.query(sql).get(...)` / `.all(...)`. `getAllUncached(db, query)` uses `db.prepare(sql)` for variable-arity `IN (...)` queries so distinct list lengths do not accumulate cached statements, paired with `chunkKeys(keys, 500)` to stay well under SQLite bind-parameter ceilings. Empty `.get()` reads return `null`, never `undefined` (Invariant #8).
- **Repository organization and read ratchet (`repositories/`)**:
  - Single-table finders live in `packages/core/src/repositories/<table>.ts`; cross-table JOINs and aggregates live in `repositories/queries/*.ts`.
  - Shared domain write modules that coordinate multiple synced tables or guarded state machines across HTTP and CLI surfaces also live under `packages/core/src/`: `repositories/create-webhook-binding.ts`, `repositories/check-bindings.ts`, `repositories/mcp-auth-challenges.ts` (owner-only `raiseChallenge`, `markResolved`, and terminal-wins `markFailed`), `rollout.ts` (staged release state in `cluster_config` + halt advisories), and `platform-routing.ts` (heartbeat-freshness routing over `hosts`). All synced mutations in these modules still route through `change-log.ts`.
  - `scripts/validate-read-centralization.ts` enforces a downward-only per-file ratchet (`scripts/read-centralization-baseline.json`) on raw `db.query` / `db.prepare` calls outside `repositories/` and core storage internals; files absent from the baseline allow zero raw reads unless immediately preceded by `// Raw read justification: <reason>`.
- **Consistency ordering and digest caches (`consistency.ts`, `row-hash-cache.ts`, `row-buckets.ts`)**:
  - `CONSISTENCY_TABLES` (`change-log.ts`) is an explicit, **append-only** ordered subset of `SYNCED_TABLE_NAMES`. Peers stream consistency pages by positional `table_index` / `resume_table_index`, so new tables must be appended at the tail to preserve wire compatibility with peers running an earlier list.
  - `computeRowStateHash` hashes canonical sorted JSON of row columns, excluding `modified_at` except for `MODIFIED_AT_STATE_TABLES` (`hosts`, where heartbeat liveness updates only `modified_at`; `row_state_hashes` prefixes `hosts` entries with `rsh2:` so pre-marker cache rows miss and recompute).
  - Every row maps to one of `TABLE_DIGEST_BUCKET_COUNT` (`64`) buckets via a polynomial over the last four Unicode code points of its PK (`bucketSqlExpression` in SQL and `computePkBucket` in TypeScript, agreeing on NUL truncation and short-PK coalescing). `installRowHashInvalidationTriggers` installs `AFTER INSERT/UPDATE/DELETE` triggers on synced tables (invalidating both `NEW` and `OLD` PKs/buckets in `row_state_hashes` and `table_bucket_digests`) plus expression indexes for bucket-scoped scans.
  - `syncableRowPredicate` (`role != 'system'` on `messages`) is shared by both advertising and comparing peers so unsyncable legacy rows never trigger perpetual `remoteOnly` backfill loops. `consistencyOrderingSelect` projects `printf('%020d|%s|%s', generation, modified_at, updated_by)` for `credentials` and `modified_at` for all other tables; on mismatched hashes with equal or missing timestamps, `mergeDiffEntries` treats the hub as authoritative.

### Schema Evolution and Boot-Safety Gates

`applySchema(db)` (`packages/core/src/schema.ts`) and `applyMetricsSchema(db)` (`packages/core/src/metrics-schema.ts`) are idempotent and run on every daemon startup without external migration files. Maintaining them requires respecting four SQLite/upgrade constraints:

1. **Columns before indexes on existing databases**: `CREATE TABLE IF NOT EXISTS` is a no-op when the table already exists, so adding a column inline in `CREATE TABLE` leaves upgraded databases without it until an `ALTER TABLE` runs. Any column referenced by an index or trigger created during `applySchema` must first call `ensureColumn(db, table, col, type)` (which checks `PRAGMA table_info` rather than swallowing errors in `try/catch`) and, when widening an existing composite index, `dropIndexMissingColumn(db, index, col)` (for example `agent_id` on `idx_memory_key` and `idx_edges_triple`).
2. **Table rebuilds and column drops**: SQLite cannot alter primary keys or `CHECK` constraints in place. `migrateChangeLogToHlc`, `migrateSyncStateToHlc`, `migrateDurableWorkForConsumedState`, and `migrateTurnsIntToText` inspect `PRAGMA table_info` and rebuild legacy shapes inside `BEGIN ... COMMIT` transactions (`CREATE ..._new`, copy, `DROP`, `RENAME`) so mid-migration crashes roll back cleanly. Dropping obsolete columns (`users.discord_id`; `skills.status`, `retired_by`, `retired_reason`) drops any referencing index first (`DROP INDEX IF EXISTS`) so SQLite 3.35+ `ALTER TABLE ... DROP COLUMN` succeeds.
3. **FTS5 virtual-table upgrades**: SQLite FTS5 rejects `ALTER TABLE ADD COLUMN`. `applySchema` checks `PRAGMA table_info(semantic_memory_fts)` for `agent_id`, drops and recreates the local virtual table when absent, refreshes `memory_fts_insert` / `memory_fts_update` (scoped to `UPDATE OF key, value, deleted, agent_id` so `last_accessed_at` bumps never rewrite FTS rows) / `memory_fts_delete`, and backfills from `semantic_memory` only when `semantic_memory_fts` is empty.
4. **Boot-safety gates and self-healing**:
   - **Retired `relay_outbox` / `relay_inbox` refusal**: if either retired table still exists, `applySchema` classifies rows into provably `consumed` (`COALESCE(flag IN (1, '1'), 0)`), provably `expired` (unconsumed with full ISO-8601 `GLOB` + `datetime(expires_at) IS NOT NULL` + `<= now`), and `live = total - consumed - expired`. Tables containing only consumed or expired residue are dropped; if `live > 0` (including `NULL` flags or malformed timestamps), `applySchema` throws and prints an inspection `SELECT` built from the exact same `liveFrag` SQL predicate so the query returns the exact rows that blocked startup.
   - **Retired `dispatch_queue` drain**: `migrateAndDropLegacyDispatchQueue` transactionally copies unconsumed rows into `durable_work` (`kind = 'dispatch_message'`, `target_site_id = 'local'`), fences against existing durable twins, verifies each key landed, and drops `dispatch_queue`.
   - **Canonical edge relations (`memory-relations.ts`, `normalize-edge-relations.ts`)**: `memory_edges` enforces the 10 frozen `CANONICAL_RELATIONS` via `BEFORE INSERT` and `BEFORE UPDATE OF relation` `RAISE(ABORT, ...)` triggers (Invariant #12). After `siteId` is available, bootstrap calls `normalizeEdgeRelations(db, siteId)` to map spelling variants or move bespoke relation text into `context` across both active rows (merging collisions by `max(weight)` and `" | "`-joined distinct context) and soft-deleted tombstones (rewritten in place without merging into active edges, so tombstones never trip triggers during peer snapshot/backfill).

### Config Loader

`packages/core/src/config-loader.ts` resolves configuration asynchronously and returns `Result` values (`ConfigError` carries `{ filename, message, fieldErrors, notFound? }`). Only raw JSON file loading (`loadConfigFile`), `expandEnvVars`, `resolveRelayConfig`, and `configModuleAsExpression` are synchronous; `loadConfigSection`, `loadConfigWithPrecedence`, `resolveConfigSectionSource`, `collectConfigWarnings`, `loadModelBackendsConfig`, `loadRequiredConfigs`, and `loadOptionalConfigs` return `Promise`s because `.js` configs run in an isolated QuickJS WASM VM.

- **Per-section precedence and no-fallback failure rules**:
  1. `readUnifiedConfig(configDir)` checks `config.js` first, then `config.json`. If the selected unified file fails syntax/QuickJS evaluation, exports a non-object, or contains any top-level key outside `UNIFIED_CONFIG_SECTIONS`, **every** section lookup returns `err(ConfigError)` — the loader never falls back from a broken `config.js` to `config.json` or to legacy `<basename>.*` files.
  2. When the unified file defines a section (`!== undefined`), `loadConfigSection` expands env vars and validates just that section (labeling errors `config.js (<section>)`), and emits a shadow warning if `<basename>.js` or `<basename>.json` also exists on disk.
  3. When the unified file is absent or omits that section, `loadLegacyConfig` loads `<basename>.js` (preferred) or `<basename>.json` and emits a deprecation warning (`boundctl config consolidate`). When `<basename>.js` exists and fails evaluation or validation, it reports its own error and never falls back to `<basename>.json`.
  4. `loadRequiredConfigs` requires `allowlist` and `models` (accepting an in-memory `modelBackends` override for tests/CLI). `loadOptionalConfigs` populates `OptionalConfigMap` for `network`, `platforms`, `sync`, `keyring`, `psk`, `mcp`, and `memory`: absent sections (`notFound: true`) are omitted from the map, while present sections that fail evaluation or validation remain in the map as `err(ConfigError)`.
- **QuickJS sandbox and function policy (`quickjs-interrupt-budget.ts`)**: `configModuleAsExpression` parses ES modules with `acorn` to wrap `export default <expr>` in an IIFE while preserving module-scoped helper declarations. `evaluateJavaScriptConfig` runs that expression in a fresh QuickJS runtime capped at `8 MiB` heap, `256 KiB` stack, and `setInterruptBudget(runtime)` (`50,000` bytecode-interrupt polls — counting guest progress rather than wall-clock time so host OS descheduling on contended CI runners never triggers false timeouts while infinite loops still abort in ~1 s). On `config.js`, `UNIFIED_FUNCTION_POLICY` rejects functions anywhere except `models.backends[i].price` and `models.backends[i].model_overrides[k].price`. Because `vm.dump()` serializes plain data for Zod validation, `@bound/agent`'s `loadModelBackendsConfig` (`packages/agent/src/model-backends-config.ts`) uses `resolveConfigSectionSource` to re-evaluate the winning `.js` file in its hardened pricing VM and register compiled `price(turn)` callbacks.
- **Environment variable expansion (`expandEnvVars`)**: substitutes `${VAR}` (throws when `process.env.VAR` is `undefined`, caught into `ConfigError` per section) and `${VAR:-default}` (uses `default` only when `undefined`, preserving `""` when set empty). Expansion runs on **evaluated** string values per section rather than raw `.js` source text, so JavaScript template literals (`` `id-${x}` ``) are untouched and an unset variable in one section of `config.{js,json}` does not break sibling sections.

### Metrics Schema

`packages/core/src/metrics-schema.ts` creates two `STRICT` tables in the main `bound.db` database (not a separate database file) and calls `installRowHashInvalidationTriggers(db)` so `turns` participates in consistency digests:

- **`turns` (synced, `"append-only"` hybrid, `id TEXT PRIMARY KEY`)**: one UUID-keyed row per LLM inference attempt (`status` `"ok" | "error" | "aborted"`). `tokens_in` records **non-cached** input tokens only (`full wire prompt = tokens_in + tokens_cache_read + tokens_cache_write`). `cost_usd` is nullable `REAL` so unpriced turns remain `NULL` (unknown) rather than `$0`; `cost_breakdown` stores JSON `{ input, output, cacheRead, cacheWrite, source? }` (or `{ source }` for plain-number `price(turn)` callbacks); `route_id` and `substituted_from` persist thread-sticky routing and refusal-fallback provenance.
- **`daily_summary` (local-only, `date TEXT PRIMARY KEY`)**: per-host calendar-day aggregate (`total_tokens_in`, `total_tokens_out`, `total_cost_usd`, `turn_count`).

`recordTurn(db, turn, siteId?): string` mints a UUID `id` and executes two separate steps (not a single cross-table transaction):

1. Writes `turns` via `insertRow(db, "turns", row, siteId)` in an outbox transaction when `siteId` is supplied, or via `dangerouslyExecuteRawWrite` when `siteId` is omitted in standalone tests and scripts.
2. Updates or inserts the local `daily_summary` row for `turn.created_at.split("T")[0]` outside the outbox, coalescing `turn.cost_usd ?? 0`.

Post-turn enrichments — `recordContextDebug(db, turnId, debug, siteId?)` and `recordTurnRelayMetrics(db, turnId, relayTarget, relayLatencyMs, siteId?)` (`relay-metrics.ts`) — take the string `turnId` and call `updateRow` when `siteId` is present (bumping `modified_at` so the hybrid append-only reducer replicates the attached columns across hosts) or `dangerouslyExecuteRawWrite` when `siteId` is omitted.

### AppContext Factory and Thread Execution

- **`createAppContext(configDir, dbPath, modelBackends?): Promise<AppContext>` (`app-context.ts`)**:
  1. Awaits `loadRequiredConfigs` and throws if `allowlist` or `models` fails.
  2. Logs every shadow or deprecation notice from `await collectConfigWarnings(configDir)` (re-logged on `SIGHUP` config reloads).
  3. Opens SQLite via `createDatabase(dbPath)`, runs `applySchema(db)` and `applyMetricsSchema(db)`, and logs open/schema durations.
  4. Calls `ensureHostMetaSiteId(db, randomUUID)` to read or mint `host_meta.site_id`, setting `siteIdMinted: true` only when a placeholder UUID was just created. On first daemon boot (`packages/cli/src/commands/start/bootstrap.ts`), `siteIdMinted === true` allows bootstrap to replace that placeholder once with the `site_id` derived from the host's ML-DSA-87 public key (`SHA-512(SPKI)[0:16]`); once established, `host_meta.site_id` is never overwritten across restarts or key rotations.
  5. Awaits `loadOptionalConfigs(configDir)` and constructs `eventBus` (`TypedEventEmitter`), `hostName` (`os.hostname() || "localhost"`), `turnStateStore` (`new InMemoryTurnStateStore(55 * 60 * 1000)` — generic per-thread warm-turn cache with lazy read eviction kept shorter than upstream 1h prompt-cache TTLs; default constructor TTL is 4m for 5m caches), and `commandRegistry: []`.
- **`ThreadExecutor` (`thread-executor.ts`)**: serializes execution per `threadId` over local `dispatch_message` rows (`hasPending`). While a thread lock is held, concurrent wakeup triggers return `false` immediately because the active drain loop re-checks `hasPending` before releasing the lock (and passes `shouldYield = () => hasPending(db, threadId)` into `runFn`). The executor has no default deadline: each `execute()` caller selects an `ExecutorRunPolicy`. When a caller passes `runTimeoutMs` and `runFn` outlives it, `ThreadExecutor` aborts the run's `AbortController` with an `ExecutorTimeoutError` (naming the thread and the deadline, which then surfaces as the loop result's `abortReason`, the aux tool's abort reason, and an enclosing Yard failure) and invokes `onTimeout`, **retaining the thread lock until `runFn`'s promise settles** so a slow-unwinding turn cannot overlap a replacement run or acknowledge claims owned by that replacement. Interactive web/boundless turns (`handleThread` in `server.ts`) pass no deadline; their stall guard is `runLocalAgentLoop`'s activity-reset inactivity watchdog (35 minutes without loop activity), so a long but active turn such as an hours-long Yard is bounded only by its own deadlines. Callers without such a watchdog opt into `UNWATCHED_RUN_DEADLINE_MS` (30 minutes): background aux dispatch (with bounded timeout-attempt recovery) and `RelayProcessor` platform-intake loops. On yield or error, `resetProcessingDurableDispatchForThread` returns any `processing` dispatch rows for the thread to `pending`.
