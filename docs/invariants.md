# Critical Invariants

Violating these invariants causes silent replication loss, SQL injection hazards, prompt-cache misses, or cross-host request failures. [CONTRIBUTING.md](../CONTRIBUTING.md#critical-invariants) summarizes the core rules; read the full section here before changing the subsystem it governs.

Each invariant keeps a permanent global number (`#1`–`#24`; `#18` is reserved as retired) so code comments, CI validators, and external links never shift when sections are grouped by topic.

## Storage, schema, and replication

### 1. Change-log outbox pattern

All writes to synced tables must go through `insertRow()`, `updateRow()`, `updateRowIf()`, or `softDelete()` (or a `withChangeLog()` transaction) in `@bound/core` (`packages/core/src/change-log.ts`). Direct SQL mutations skip `change_log`, so peer hosts never replicate the change.

`SyncedTableName` and `TABLE_REDUCER_MAP` in `packages/shared/src/types.ts` are the single source of truth for the synced table set; `SYNCED_TABLE_NAMES`, row-hash triggers, schema introspection, and `scripts/validate-outbox-invariant.ts` all derive from `TABLE_REDUCER_MAP`.

**Reads** are centralized separately in `packages/core/src/repositories/` (exported from `@bound/core`). `scripts/validate-read-centralization.ts` ratchets inline `db.query(...)` and `db.prepare(...)` calls down against `scripts/read-centralization-baseline.json`. Non-synced tables (`change_log`, `sync_state`, `host_meta`, `durable_work`, `relay_cycles`, `sync_recovery_obligations`, `sync_recovery_conflicts`, `sync_recovery_conflict_overflow`, `sync_recovery_verification_failures`, `sync_recovery_retry`, `sync_recovery_timeout_epochs`, `sqlite_master`, PRAGMAs, FTS5 virtual tables) and dynamic SQL (`query` tool, `restore`) stay raw and are excluded from that gate.

**Two sanctioned raw-SQL paths** are recognized by `scripts/validate-outbox-invariant.ts`:

- **Changelog-exempt writes (`dangerouslyExecuteRawWrite`)**: a write that intentionally omits a `change_log` entry must call `dangerouslyExecuteRawWrite(db, { sql, params, reason })` from `@bound/core`. Every production call site and its justification is indexed in the [outbox appendix](#appendix-outbox-exceptions-invariant-1).
- **Explicit changelog writes (`// outbox-routed`)**: raw SQL that *does* sync pairs the statement with an explicit `createChangeLogEntry()` or `withChangeLog()` call in the same transaction and marks the SQL line `// outbox-routed` (used for scheduler task CAS transitions, startup `hosts` registration, and `cluster_config` platform leader election).

### 2. Soft deletes only

Every synced table carries `deleted` (`0` live, `1` tombstoned; `SoftDeletable` in `@bound/shared`). Always call `softDelete()` instead of physical `DELETE FROM` so tombstones replicate through LWW and generation-monotonic reducers. When re-creating a row keyed by a natural or deterministic primary key (`files` workspace paths, `skills`, `cluster_config`, `credentials`), update the existing tombstoned row back to `deleted = 0` rather than inserting a duplicate key.

### 3. Durable work and relay telemetry are local-only

`durable_work` (transfer, claim, and dead-letter state) and `relay_cycles` are host-local tables managed through their dedicated helpers in `@bound/core`, never through the change-log outbox. `sync_recovery_obligations` is also host-local: the sync layer records which peers must recover before incremental replication can resume, without writing to the outbox. `sync_recovery_conflicts`, `sync_recovery_conflict_overflow`, `sync_recovery_verification_failures`, `sync_recovery_retry`, `sync_recovery_timeout_epochs`, and `sync_recovery_transfer` are bounded per peer and host-local: never replicate them, store row images in them, or use them to retire an obligation or advance a cursor. Keyring removal deletes that peer's timeout epoch, retry, verification diagnostic and transfer status. Startup discovers former peers across epochs, verification failures and retries, including first timeouts without an epoch. A single host-local membership revision in `host_meta` changes on removal, conservatively fencing all outstanding recovery verifiers and receipts even if the same identity is re-added with an absent timeout epoch; no per-former-peer tombstones remain. Transfer state is replaced on a new advertised gap and cleared on authenticated nonempty hub replay beyond its pruned-through endpoint, including after reconnect. The hub's obligation and the spoke's transfer observation reside in separate databases. This diagnostic cleanup grants no replication authority. `change_log` and `sync_state` carry replicated entity state, whereas directed cross-host work moves over `SPOOL_TRANSFER`. A redaction erases text in `durable_work` payloads only through `eraseQueuedText`, inside its own transaction, and changes no other column. A client call still in flight is only marked there, and loses its arguments when it is acknowledged or expires (#958).

`sync_replay_holes` is also host-local and excluded from the read gate, but it is authority, not a diagnostic. Each row records incoming changes this host could not store because another row holds a unique value: one hole per peer and row, with the earliest held HLC and the newest held `modified_at`. Credentials and changes without a version keep one hole each, because `modified_at` does not order them. No `CHANGELOG_ACK` and no `last_received` may reach a peer's first hole. Retire a shared hole only when the stored row is at least as new as the newest version held, and a separate one only when its own event replays without a conflict or the stored row satisfies it, never because a pull, page or snapshot finished. Never evict one to make room: refuse the batch instead. Only keyring removal of the peer deletes unresolved holes. Store no row contents in it. See [held incoming changes](design/sync-protocol.md#held-incoming-changes).

The legacy `relay_outbox` and `relay_inbox` tables are retired. During `applySchema()`, empty legacy tables and tables holding only consumed or validly expired residue are dropped; if any live or indeterminate row remains, startup refuses with inspection SQL so the operator can drain or clear the rows explicitly.

### 4. Column-name validation

Any SQL that interpolates a table or column identifier must pass it through `validateColumnName()` (`/^[a-z_]+$/`, `@bound/core`). Values always bind through `?` parameters. Enforce both wherever JSON row data or metadata drives SQL generation, including outbox writes, sync reducers, snapshot restore, consistency digests, and trigger installation.

### 8. Empty reads return null, not undefined

`bun:sqlite` `.get()` returns `null` when a query matches zero rows. Guard empty reads with `=== null` or nullish checks (`!row`, `??`) rather than `=== undefined`.

### 12. Canonical edge relations

`memory_edges.relation` is restricted to the 10 frozen values in `CANONICAL_RELATIONS` (`packages/core/src/memory-relations.ts`). `upsertEdge()` throws `InvalidRelationError` on unknown relations, and SQLite `BEFORE INSERT` / `BEFORE UPDATE` triggers enforce the same set at the schema boundary. Put free-form relationship phrasing in `memory_edges.context`. Incoming sync events and snapshots pass through `normalizeRelationValue()` so spelling variants and legacy labels heal to a canonical relation instead of failing replay.

### 20. No foreign key constraints on synced tables

Connections enable `PRAGMA foreign_keys = ON`, and synced tables must never declare `REFERENCES` or `FOREIGN KEY` clauses (`scripts/validate-no-fk-on-synced-tables.ts`). Changelog replay, snapshot seeding, and consistency backfill apply rows in non-deterministic order — a `messages` row can land before its parent `threads` row, or a `memory_edges` row before its endpoint nodes. Enforce referential integrity in application write helpers instead.

## Transactions, events, and workspace persistence

### 5. OCC filesystem

`persistWorkspaceChanges()` (`packages/sandbox/src/fs-persist.ts`) compares pre-snapshot and stored SHA-256 content hashes (hash-to-hash, never hash against raw text), writes updates inside `BEGIN IMMEDIATE`, and emits `file:changed` only after `COMMIT`. A change it could not store keeps its old baseline and is reported; live-workspace callers go through `saveWorkspaceEdits()`, which tracks that.

### 6. Events after commit

`file:changed`, `changelog:written`, and other state-transition events must fire after `COMMIT` (or after the outer `withTx()` scope commits). Emitting inside an open transaction exposes uncommitted or soon-to-rollback state to in-process listeners. `scripts/validate-events-after-commit.ts` checks `BEGIN` / `COMMIT` blocks statically in `bun check`.

## Agent loop, messages, and context assembly

### 7. Tool-message persistence

Persist `tool_call` and `tool_result` messages in `TOOL_PERSIST` immediately after each tool execution batch finishes and before the next LLM call starts. Deferring persistence across turns causes context drift and duplicate tool executions.

### 9. LLM message roles diverge between layers

Persisted storage and driver input use distinct role unions:

- `MessageRole` in `@bound/shared` (database + event bus): `user | assistant | system | developer | alert | tool_call | tool_result | purge`
- `LLMMessage.role` in `@bound/llm` (bridge input): `user | assistant | system | tool_call | tool_result | developer | cache`

In `toModelMessages()` (`packages/llm/src/bridge/messages.ts`), `developer` carries volatile or injected operational context: unless the target driver opts into `midConversationSystem` at a legal system position, `developer` blocks are wrapped in `<system-context>...</system-context>` and merged into an adjacent `user` message, or emitted as a synthetic head/tail `user` turn when no `user` message sits in the window (preserving scheduler wakeups and avoiding assistant-prefill rejections). `cache` is a zero-content marker instructing the bridge to attach a prompt-cache breakpoint to the preceding wire-expressible slot.

### 10. Message content is string or ContentBlock array

`LLMMessage.content` has type `string | ContentBlock[]`. Every consumer that inspects, counts, sanitizes, or renders messages must handle both forms; assuming a bare string breaks `image`, `document`, `thinking`, and `tool_use` content.

### 19. The system role is forbidden in the messages table

`role: "system"` is reserved for the driver-level `system` prompt parameter (the stable prefix). Context assembly drops `system` rows from `messages`, so persisting one hides it from the model. Write injected runtime context (wakeups, notifications, interruption notices, rate-limit park notices) with `role: "developer"`. `insertRow()` throws if `table === "messages"` and `role === "system"`, and sync reducers plus snapshot apply in `packages/sync/src/reducers.ts` drop and warn on incoming `system` rows from peers. Store opaque per-message state invisible to the agent in `messages.metadata` through `readMessageMetadata()` and `writeMessageMetadata()` (`@bound/core`), using `<surface>_*` key prefixes.

### 24. Assembly is pure over (DB, AssemblyContext)

`assembleContext()` is a pure function of `(DB, AssemblyContext)`, with current time entering solely via `AssemblyContext.clock` (`AssemblyClock`: `realTimeClock()` or `frozenClock(ms)`). Purity covers the stable volatile subsection (`composeStableVolatileSubsection`), varying Live State, and timestamp formatting — no wall-clock or environment read may influence prompt bytes. On delegated turns, the producer captures one `nowMs` and sends it on `inferenceRequestPayloadSchema` so `resolveSegments()` on the consumer reproduces message annotations byte-for-byte. Guarded by `packages/agent/src/__tests__/assembly-determinism.property.test.ts` and `packages/agent/src/stable-prefix/__tests__/compose.property.test.ts`.

## Configuration, model routing, and LLM drivers

### 11. Model-alias passthrough

`RelayProcessor.executeInference()` must omit `model` when calling `backend.chat()`. `payload.model` carries the logical model or backend alias resolved by the router; the target `LLMBackend` already holds its provider-callable identifier (such as a Bedrock inference-profile ID or ARN), and passing the alias overrides it and triggers provider 400s. (`payload.fallback_models` is separate: it forwards logical candidate IDs for refusal-fallback resolution rather than setting `ChatParams.model`.)

### 13. Config schemas are closed (strict mode)

`unifiedConfigSchema` (`config.js` / `config.json`) and every per-section schema in `configSchemaMap` (`packages/shared/src/config-schemas.ts`) enforce `.strict()` (with `keyringSchema` rejecting unrecognized per-host keys in its transform), so unknown keys fail startup validation immediately. Declare any new config field in its Zod schema before wiring consumers.

### 16. Extended-thinking routing

`ChatParams.thinking` (`enabled` | `adaptive` | `disabled`) and free-form `ChatParams.effort` map per driver: `BedrockDriver` folds them into `providerOptions.bedrock.reasoningConfig` (`buildReasoningConfig`), `AnthropicDriver` splits `thinking` and `effort` under `providerOptions.anthropic` (`buildAnthropicReasoningOptions`), and Claude 4.7+ upgrades `enabled` to `adaptive`. Drivers omit `temperature` whenever reasoning is active on providers that disallow sampling alongside thinking. Mirror any new reasoning, sampling, or fallback field on `inferenceRequestPayloadSchema` (`packages/shared/src/relay-schemas.ts`) so remote inference preserves it.

### 17. Shared-config to router hand-off

`toRouterConfig()` in `packages/cli/src/commands/start/inference.ts` is the single translation boundary from snake_case `ModelBackendsConfig` (including `defaults` and `model_overrides` on self-configuring namespaces) to camelCase `BackendConfig` for `createModelRouter()`. Copy every new per-backend field there, cover it in `packages/cli/src/__tests__/inference-config.test.ts`, surface it on `ModelResolution`, and thread it through `bound-agent-loop.ts` and `relay-processor.ts`. For `cache_ttl`, `executeInference` honors `payload.cache_ttl` and falls back to the executing host's `modelRouter.getCacheTtl(resolvedModelId)`. In the reverse direction, `executeInference` resolves authoritative turn cost (`resolveTurnCost` across operator backend config, provider-reported cost, and catalog pricing) and stamps `cost_usd`, `cost_breakdown`, and `pricing_source` onto the terminal `done` `StreamChunk` (`costUsdFromHub`) so hub-only spokes without local pricing config record accurate `turns` costs.

## Cross-host delegation and relay

### 22. One delegation path — consumer never re-assembles

The host that receives a trigger (the **producer**) always runs the agent loop locally against its authoritative state and relays only **inference** and **tool calls** (`docs/design/specs/2026-06-29-unified-delegation.md`). Consumers never call `assembleContext()` against their own replica. Inference history travels as `segments: ContextSegment[]` (`packages/agent/src/delegation-segments.ts`): `segmentAssembledMessages()` emits at most one `range` pointer over the confirmed-synced prefix plus `inline` tail segments, and `resolveSegments()` rebuilds the prefix on the consumer with the same Stage-1 projection and annotator. Relay paths never offload context to the `files` table (`scripts/validate-no-files-relay-offload.ts`).

### 23. Relay history is one range-pointer over confirmed-synced rows

A delegation `range` segment may cover a `messages` row only when that row's current version is confirmed on the target: its latest `change_log` HLC is `<= getConfirmedSyncWatermark(db, peer)` (exported from `@bound/sync`), and that entry describes the stored row rather than a version since replaced by recovery or a row pull, which write no `change_log` entry. A range must also end before any deletion in the thread that the target has not confirmed, because the target still counts that row.

A range must never end between live, non-Yard rows that share a `created_at`, and must stop before the first such group whose order matters, even when every row in it is confirmed. Each host orders ties by local insertion, which can put a tool result before its call and make the model bridge discard the result. A tied group may stay in the range only when it consists entirely of tool results that each answer, by ID, a different call in the nearest preceding `tool_call` row, with only that row's other results in between. The target may then return those results in another order, but each still pairs with its own call.

Stopping early costs payload: everything after that point travels inline on every delegated call, however much of it is confirmed, so one early tie can make most of a long thread inline. Writers therefore avoid creating ties. Every message written on this host goes through `insertMessageRow()` (`packages/core/src/change-log.ts`), which dates the row at least 1 ms after the newest row in its thread. If that row came from a host whose clock runs ahead, new rows follow it in 1 ms steps until the local clock passes it; `modified_at` stays on the local clock so that later edits are not rejected. Ties remain in rows stored before this rule and between rows written concurrently on two hosts.

The watermark uses `sync_state.last_confirmed` only if it is strictly below the first missed HLC of any pending recovery gap for that peer. `last_confirmed` advances solely when the peer acknowledges a changelog batch or snapshot, never on `last_sent` or `last_received`. Everything newer than the watermark travels as `inline` segments. If there is no confirmation or the stored confirmation reaches a pending gap, the watermark is `HLC_ZERO` and the entire history travels inline.

These rules make a range safe only as far as the watermark is accurate: every entry at or below it must have reached the target. The sender keeps that true for retained entries by sending a peer everything the peer neither wrote nor supplied. A spoke records in `host_meta` which hub supplied each stretch of its `change_log` (`recordChangeLogSupplier`), so after it moves to another hub and back, it sends the first hub what the other one supplied, in HLC order with its own writes. An acknowledgement stored by a build without that record can still cover an unsent entry until backfill pushes the row. The rules do not cover rows the target holds and the producer has not received. Inline transport preserves the producer's assembled order, not an inferred causal order: local assembly after row pulls or recovery still uses local insertion order for timestamp ties, so a result already preceding its call at the producer can still be lost. Correcting that requires a separate local ordering policy; the range codec does not reorder conversation text.

Both ends must also annotate a range the same way. A range's user envelopes include sender metadata (name, role, timezone) only when the segment carries `sender_metadata: true`; `resolveSegments()` ignores the replicated rows' metadata otherwise. The producer sets the flag only when every candidate host advertises release `SENDER_METADATA_MIN_VERSION` or later (`candidatesRenderSenderMetadata()`; missing, dev, and unparseable versions count as older). When any candidate is older, the producer omits sender metadata from the range and from inline user messages that have a source row, so a row keeps its bytes when it moves from the inline tail into the range. Folded history is exempt: it never enters a range, and envelopes quoted in it keep their sender details. Any change to what annotation reads from a row needs an equivalent gate.

### 14. Hub response-kind routing

Response relay kinds (`RELAY_RESPONSE_KINDS` in `packages/shared/src/types.ts`: `result`, `error`, `client_result`, `stream_chunk`, `stream_end`, `status_forward`, `trace_data`) stay `pending` in `durable_work` for the requester's awaiter (`readDurableResponseByRefId` / `readDurableResponsesByStreamId`) to claim, deliver, and acknowledge. `RelayProcessor.processPendingDurableWork()` skips `dispatch === "response"` (and scheduler-owned `passive` kinds) so the relay execution lane never steals response rows from awaiting callers.

### 15. Platform intake affinity (optimization, not a requirement)

Inbound `intake` work carrying a `platform` field prefers the host running that connector so the agent loop runs locally alongside the connector's tools (invariant #22). If the loop runs on another host instead, platform tools remain reachable over `platform_request` relay; affinity saves a network hop without gating correctness.

### 21. Client tools relay to the session host (affinity is an optimization)

`client`-kind tools (`boundless_*`) execute on the host holding the thread's live WebSocket session or bound workspace. When a loop woken elsewhere (`notify` / scheduled task) has no local connection, `resolveClientSessionHost()` (`packages/agent/src/delegation.ts`) locates the live remote host from `client_sessions` (falling back to remote workspace advertisements) and relays `client_tool` → `client_result` over `durable_work`. `enqueueToolResult()` is idempotent on the row of the client call it answers, or on `(thread_id, call_id)` for a caller without one, so redeliveries never double-run and a reused call ID still wakes its thread (#1006). Keep `client_sessions` in `TABLE_REDUCER_MAP` and `SNAPSHOT_TABLE_ORDER`; `isClientSessionLive()`, `getClientSessions()`, and `clientSessionWakeupWarning()` back `clusterinfo` and sessionless-wakeup warnings.

The session host must persist the matching `tool_result` row before emitting `client_result`, including when the client reports a tool failure. A `message:created` notification wakes the relay awaiter but does not prove the row exists. The producer skips appending a result for `client_result`; it still owns persistence for routing or relay-write failures, missing sessions, relayed `error` responses, and producer timeouts.

### 18. Forwarded message_id must reference a real messages row (RETIRED)

Reserved retired ID. Whole-loop `ProcessPayload` delegation was removed in favor of the single delegation path (invariant #22); loops run on the trigger host and no `message_id` is forwarded to start a remote loop.

---

## Appendix: outbox exceptions (invariant #1)

### Changelog-exempt writes (routed through `dangerouslyExecuteRawWrite`)

Every intentional changelog-exempt write to a synced table funnels through `dangerouslyExecuteRawWrite(db, { sql, params, reason })` (`packages/core/src/change-log.ts`), the sole bypass accepted by `scripts/validate-outbox-invariant.ts`. Production call sites fall into three distinct categories:

1. **Per-host hints and `siteId`-omitted test/utility fallbacks** — local signals with no cross-host invariant, where calling `updateRow()` would either bump `modified_at` (breaking staleness heuristics) or emit noise, or where no `siteId` exists outside a booted node.
2. **Host-scoped startup recovery and idempotent local flag migrations** — crash recovery scoped to the booting host's own claims (`claimed_by = ?siteId`), or deterministic `UPDATE ... WHERE flag = 0` migrations that converge independently on every host at boot.
3. **Owner-originated cross-host state applied on a requester** — the row *is* cross-host state, and its `refresh_owner` already wrote the authoritative `change_log` entry under the owner's `site_id`; applying the returned sealed row on the requester via the outbox would echo a duplicate `change_log` entry under a second `site_id`.

Do not add a new `dangerouslyExecuteRawWrite` call without a self-contained `reason` at the call site and a matching entry in the table below.

| Call site | Write target | Category & justification |
|-----------|--------------|--------------------------|
| `packages/agent/src/summary-extraction.ts` (`bumpRenderedDetailEntries`) | `semantic_memory.last_accessed_at` | **Per-host hint.** Debounced 1h relevance bump on cold context assembly; `updateRow()` would advance `modified_at`, causing `buildStaleChildrenMap()` to misclassify rendered detail entries as stale and flooding `change_log`. |
| `packages/core/src/relay-metrics.ts` (`recordTurnRelayMetrics`, no-`siteId` branch) | `turns.relay_target`, `turns.relay_latency_ms` | **Test/utility fallback.** Production callers (`bound-agent-loop.ts`, `relay-wait$.ts`) pass `siteId` and replicate via `updateRow()`; omitting `siteId` keeps standalone tests/scripts local. |
| `packages/core/src/metrics-schema.ts` (`recordTurn`, `recordContextDebug`, no-`siteId` branches) | `turns` (insert), `turns.context_debug` | **Test/utility fallback.** Production callers pass `siteId` and write through `insertRow()` / `updateRow()`; omitting `siteId` writes locally in tests and utility scripts. |
| `packages/agent/src/task-resolution.ts` (`seedHeartbeat`, `seedConsolidation`) | `tasks.no_history` | **Idempotent startup migration.** Sets `no_history = 1` where `no_history = 0` on system `heartbeat` and `consolidation` tasks; deterministic and self-converging on each host. |
| `packages/core/src/credentials/store.ts` (`applyCredentialRowGenerationMonotonic`) | `credentials` (sealed-row upsert) | **Owner-sealed RPC apply.** Installs the sealed row returned inline by `credential_refresh` / `credential_mutate` iff `(generation, modified_at, updated_by)` strictly advances the local row — matching the `credential-generation` sync reducer so the owner's replicated `change_log` entry becomes a no-op rather than echoing under the requester's `site_id`. Emits local `changelog:written` post-commit when applied. |

Raw SQL writes that *do* replicate (`scheduler.ts` task CAS transitions, `bootstrap.ts` host registration via `withChangeLog`, and `leader-election.ts` `cluster_config` leader claim) are not bypasses: they emit an explicit `createChangeLogEntry` in the same transaction and carry `// outbox-routed`.
