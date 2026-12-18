# Durable work spool and recovery

**Sources:** `packages/core/src/durable-work.ts`, `packages/core/src/repositories/durable-work.ts`, `packages/core/src/dispatch.ts`, `packages/agent/src/durable-work-registry.ts`, `packages/agent/src/workspool-command.ts`, `packages/sync/src/ws-transport.ts`

`durable_work` is the per-host SQLite spool for directed cross-host relay requests and responses, passive event intake, local thread dispatch wakeups, and scheduled task firings. It is strictly host-local ([invariant #3](../invariants.md#3-durable-work-and-relay-telemetry-are-local-only)): writes use dedicated helpers in `@bound/core` instead of `change_log`, rows never replicate through sync reducers, and the agent `query` tool blocks reads against the table.

For normative requirements, see [`specs/2026-08-31-durable-work-consolidation.md`](specs/2026-08-31-durable-work-consolidation.md) and [`specs/2026-06-29-unified-delegation.md`](specs/2026-06-29-unified-delegation.md). For wire framing (`SPOOL_TRANSFER` / `SPOOL_TRANSFER_ACK`) and segmented relay execution, see [Sync Protocol](sync-protocol.md#websocket-frames) and [Agent System](agent-system.md#durable-work-relay-streams-and-execution).

## Lifecycle and fencing

Every row moves through `claim_state IN ('pending', 'processing', 'transferring', 'consumed', 'dead_letter')`:

- **Idempotent insert and post-commit wakeups:** `idx_durable_work_kind_key` enforces uniqueness on `(kind, idempotency_key)`. `insertDurableWork` runs `INSERT OR IGNORE` and emits `durable_work:written` only when a new row commits; callers inside an explicit transaction flush `emitDurableWorkWritten` after `COMMIT` ([invariant #6](../invariants.md#6-events-after-commit)).
- **Token-fenced local consumption (`pending -> processing -> consumed`):** `claimLocalDurableWork` and `claimDurableWorkByIds` run inside `BEGIN IMMEDIATE`, mint a UUID `claim_token`, stamp `claimed_at`, and increment `attempt_count`. `acknowledgeDurableWork(db, id, claimToken)` transitions `processing -> consumed` only when `claim_token` matches. `releaseDurableWorkClaim` returns a retryable claim to `pending` under the same token fence and decrements `attempt_count` (`MAX(attempt_count - 1, 0)`) so non-failure deferrals do not burn retry budget. Multipart `inference_part` reassembly uses `claimAndConsumeDurableWorkByIds` to claim pending siblings and consume the full part set in one `BEGIN IMMEDIATE` transaction.
- **Peer transfer double-acknowledgement (`pending -> transferring -> DELETE`):** Peer-targeted rows require `hosts.work_spool_capable` on every hop, including the hub hop on spoke-to-spoke traffic (`shouldRouteRelayDurable` in `packages/agent/src/relay-router.ts`); non-advertising hops fail immediately with `RouteRelayError`. Self-targeted relay traffic uses `LOCAL_WORK_TARGET` (`"local"`) for in-process loopback and is excluded from peer-transfer selectors. On send, `beginDurableWorkTransfer` flips `pending -> transferring` with a transfer `claim_token` without incrementing `attempt_count`. The receiver inserts into its own `durable_work` (`INSERT OR IGNORE`) and echoes `{ id, token }` in `SPOOL_TRANSFER_ACK`; `acknowledgeDurableWorkTransfer` then physically `DELETE`s the sender copy under `(id, 'transferring', token)`. On spoke-to-spoke hops, the hub inserts the row with its original `target_site_id` (`pending`), acknowledges the upstream spoke, and forwards via its own sender drain.
- **Terminal TTL floor (`durableExpiresAt`):** When routing a relay request or response, `durableExpiresAt` clamps the caller's `timeoutMs` up to the kind's declared TTL in `DURABLE_WORK_REGISTRY` (5 minutes for RPC and stream kinds). Short caller timeouts (~15s on `platform_request` or `client_tool`) therefore stay live long enough for 30-second transfer reclaim to run, while longer timeouts (such as extended inference) and kinds with `ttlMs: null` keep the caller's value.
- **Dead-lettering and periodic pruning:** Terminal failures and expiries transition to `dead_letter` with `dead_lettered_at = now` and `expires_at = now + 7d`. `startPruningLoop` (`packages/sync/src/pruning.ts`, every 5 minutes) physically deletes `consumed` rows older than 1 hour (`pruneConsumedDurableWork`, preserving the `(kind, idempotency_key)` fence during that window) and `dead_letter` rows past `expires_at` (`pruneExpiredDeadLetters`). Unclaimed `pending` rows are never age-pruned automatically.

An incomplete inference part is acknowledged, but its bytes stay available until the request expires even if the consumed-row cutoff passes first. Once all parts are present, the executor atomically consumes the remaining live siblings before starting inference. A malformed or conflicting set returns a redacted stream error when the requester can be reached.

## Work kinds and consumer ownership

`DURABLE_WORK_REGISTRY` (`packages/agent/src/durable-work-registry.ts`) partitions spool kinds across dedicated consumers so lanes never steal each other's rows:

| Category | Kinds | Target | Declared TTL | Consumer |
|---|---|---|---|---|
| Active relay requests | `dispatch: "sync"` (`tool_call`, `resource_read`, `prompt_invoke`, `cache_warm`, `platform_request`) and `dispatch: "async"` (`inference`, `inference_part`, `client_tool`, `cancel`, `intake`, `notify_wakeup`, `mcp_auth_handoff`, `mcp_app_proxy`, `route_health`, `log_search`, `oauth_callback_listen`, `oauth_callback_deliver`, `oauth_provider_request`, `credential_refresh`, `credential_mutate`) | Peer `site_id` or `local` | 5m floor (`RPC_REQUEST_TTL_MS`) | `RelayProcessor` (`control` and `main` lanes) |
| Relay responses | `result`, `error`, `client_result`, `stream_chunk`, `stream_end`, `status_forward`, `trace_data` (`RELAY_RESPONSE_KINDS`) | Requester `site_id` or `local` | 5m floor (`STREAM_RESPONSE_TTL_MS` / `RPC_REQUEST_TTL_MS`) | Requester awaiters (`readDurableResponseByRefId` / `readDurableResponsesByStreamId`, [invariant #14](../invariants.md#14-hub-response-kind-routing)) |
| Passive intake | `webhook_intake`, `connector_intake`, `rss_intake`, `check_intake`, `advisory_event` (`PASSIVE_INTAKE_REGISTRY`) | Owning `site_id` (`ref_id = thread_id`) | 7d (`PASSIVE_INTAKE_TTL_MS`) | `Scheduler` event-task wakeup fold (`buildEventWakeupContent`) |
| Thread dispatch | `dispatch_message` (`user_message`, `notification`, `tool_result`, `client_tool_call`) | `local` | `null` | `ThreadExecutor`, nested aux loop (`claimPendingNotifications`), WS client-tool dispatch |
| Scheduled task fire | `task_fire` (`{ task_id, scheduled_at }`) | Owning `site_id` | `null` in registry; producer stamps 5m | `Scheduler.processPendingTaskFire` |

Kind-specific ownership rules:

- **Active relay failure dispositions:** `sync` request rows missing `source_site` (where responses cannot be addressed) and requests throwing `RelayResponseRoutingError` dead-letter immediately under their claim token. Inbound `SPOOL_TRANSFER` on a hub backfills a missing `source_site` only when `senderIsOriginator` is true (direct spoke-to-hub hop). Transient handler infrastructure throws leave the row `processing` for crash recovery until `attempt_count >= DURABLE_WORK_MAX_ATTEMPTS` (3), then dead-letter it.
- **Dispatch and `client_tool_call` rows (`packages/core/src/dispatch.ts`):** `claimPending` and `hasPending` claim only `user_message`, `notification`, and `tool_result` rows. When a nested aux loop resolves a client tool inline without yielding, `consumePendingDispatchByIdempotencyKey` retires the un-claimed `tool_result` wakeup directly (`pending -> consumed`). `client_tool_call` rows store their bound WebSocket session in `payload.connection_id`; acknowledged calls retire to `consumed` (`last_error = NULL`), while timed-out, disconnected, or cancelled calls retire to `consumed` with `last_error = 'client_tool_call expired'` so late client results are ignored (`hasExpiredClientToolCall`) and `workspool redrive` cannot resend them.
- **Scheduled `task_fire` dispositions (`packages/agent/src/scheduler.ts`):** The rendezvous winner enqueues a `task_fire` row keyed by `task-fire:<task_id>:<scheduled_at>`. On claim, `processPendingTaskFire` re-reads the live `tasks` row: malformed payloads dead-letter immediately; deleted, paused, moved-on, or peer-claimed bindings acknowledge as stale no-ops; a binding still `claimed` or `running` under *this* host (crash window before task eviction) releases back to `pending` attempt-neutrally to retry after eviction; live due bindings execute `pending -> claimed` CAS and `runTask` before acknowledging.

## Recovery mechanics

### Startup crash recovery

During `initBootstrap` (`packages/cli/src/commands/start/bootstrap.ts`), each booting host repairs local rows stranded by its previous process:

1. `resetProcessingClientToolCalls` returns `processing` `client_tool_call` rows to `pending` and clears `payload.connection_id` so reconnecting clients can claim them (running before the generic `local` reset so dead connection IDs do not stay attached).
2. `resetProcessingDurableWork(db, "local")` returns remaining `local`-targeted `processing` rows to `pending`, clearing `claim_token` and `claimed_at` while preserving `attempt_count`. (When an individual thread loop yields or errors mid-process, `resetProcessingDurableDispatchForThread` releases only that thread's executor claims.)
3. `resetTransferringLocalDurableWork` resets any `local`-targeted row found in `transferring` back to `pending` and logs a `[recovery]` warning. Peer-targeted `transferring` rows are left untouched across restarts so `drainDurableWorkSpool` resends them under their retained `claim_token` on peer connect.

### Local intake reconciliation

After a 20-minute startup grace window (`INTAKE_RECONCILIATION_STARTUP_GRACE_MS`), `RelayProcessor` runs `reconcileStaleWebhookIntake` (`packages/agent/src/webhook-intake-reconciler.ts`) every 60 seconds across all five `PASSIVE_INTAKE_REGISTRY` kinds (`webhook_intake`, `connector_intake`, `rss_intake`, `check_intake`, `advisory_event`). Any `pending` row whose `COALESCE(received_at, created_at)` is older than 15 minutes (`RECONCILE_STALE_AFTER_MS`) is grouped by `ref_id` (the handler `thread_id`):

- **Live binding:** Emits one local `connector:event` wakeup for the binding. Repeated emissions are idempotent because `Scheduler` CAS-claims the task and acknowledges intake rows only after the wakeup message commits.
- **Orphaned binding (deleted feed, webhook, check, handle, or task):** Calls `deadLetterPendingDurableWork` (`pending`-fenced) so un-drainable rows surface for operator inspection or purge.

Reconciliation runs on every host regardless of platform connector leadership, so a host that accepted intake before losing leadership still drains or dead-letters its local backlog.

### Transfer recovery and dead-socket detection

A peer-targeted row can stall in `transferring` if `SPOOL_TRANSFER` leaves the host and `SPOOL_TRANSFER_ACK` never returns. `WsTransport` and `WsSyncClient` recover stalled transfers without restarting:

- **Terminal expiry first (`deadLetterExpiredDurableWork`):** Every 30 seconds (`sweepAndRedriveStaleDurableWork`), Bound dead-letters any non-`dead_letter`, non-`consumed` row (`pending`, `processing`, or `transferring`) past `expires_at` (`COALESCE(last_error, 'expired')`, 7-day retention). `consumed` rows are excluded so completed RPCs do not turn into dead letters before hourly consumed-row pruning runs.
- **Stale-transfer reclaim (`sweepStaleTransferringDurableWork`):** On the same 30-second sweep, still-live `transferring` rows with `claimed_at <= now - 30s` (`DURABLE_WORK_TRANSFER_STALE_MS`) either dead-letter with `last_error = 'transfer retries exhausted (no SPOOL_TRANSFER_ACK)'` once `attempt_count >= 3` (`DURABLE_WORK_MAX_ATTEMPTS`) or return to `pending` with `attempt_count + 1` and `claim_token` cleared, followed by a spool drain across connected peers. Live `processing` rows are never auto-reclaimed by timer because the handler may still be running external side effects.
- **Flip-only-when-sendable and per-peer backoff:** If `sendSpoolTransfer` returns `false` (socket backpressured or send refused), newly begun transfers roll back to `pending` via `rollbackUnsentDurableWorkTransfer` under their generation token without charging an attempt, and `scheduleSpoolBackoffRetry` schedules an exponential per-peer retry drain (`drainDurableWorkSpool(..., "backoff")`) so pending rows retry on persistent connections. Write-triggered pushes and periodic sweeps fold into an armed retry; a backpressure-recovery notification (`drainDurableWorkSpool(..., "writable")` from the hub's `resumeWrites` or the spoke's liveness tick) fires it at once, before the changelog re-drain resumes, so bulk replication cannot refill the socket ahead of relay rows. Because client WebSockets lack a `drain` event, liveness ticks re-poll `bufferedAmount` and clear stale backpressure latches.
- **Dead-but-OPEN socket detection and reconnect auto-redrive:** A TCP-dead spoke socket can report `WebSocket.OPEN` while parking writes in `bufferedAmount`. `WsSyncClient.checkDeadButOpenSocket` samples every 30 seconds and force-closes an `OPEN`, non-pressured (`sendState === "ready"`) socket whose `bufferedAmount > 0` is non-decreasing across two consecutive checks (~60 seconds). On a genuine peer reconnect (`drainDurableWorkSpool(peer, "reconnect")`, never on timer sweeps), `reclassifyTransferExhaustedDeadLetters` runs before draining and returns `dead_letter` rows targeted at that peer with `last_error = 'transfer retries exhausted (no SPOOL_TRANSFER_ACK)'` from the last 15 minutes (`DEAD_SOCKET_REDRIVE_WINDOW_MS`) back to `pending` with `attempt_count = 0`, bounded at 3 reconnect reclassifications per row (`reclassify_count < 3`).

### Receiver fault classification

`WsTransport.handleSpoolTransfer` separates peer payload bugs from local storage faults:

- **Validation failure (`InvalidDurableWorkRowError` — missing identity field or invalid/empty JSON payload):** Logged and skipped per entry without aborting the batch or closing the socket. Valid siblings insert and ack normally; the malformed entry goes unacknowledged and hits the sender's 3-attempt transfer cap.
- **Local storage failure (SQLite I/O error, full disk, corruption, schema drift, closed DB):** Rethrown to the WebSocket server dispatch catch, which closes the connection with code `1011`.
- **Unknown request kind (a newer peer's relay kind during a mixed-version rollout):** The row inserts normally. On each `main`-lane pass `RelayProcessor` claims pending rows addressed to this host whose `kind` is absent from `DURABLE_WORK_REGISTRY` (`claimLocalDurableWorkOutsideKinds`), answers each with a `retriable: false` `error` response naming this host and its `hosts.version`, and dead-letters it on the first claim. The reply carries no `code`: requesters before 0.0.313 decode `code` as a closed enum and would discard a payload naming an unknown one. Current requesters decode an unknown `code` as absent. The requester's awaiter rejects immediately instead of waiting out its deadline, and the row never enters a retry cycle.

## `workspool` command

Use `workspool` in the `bms_bash` sandbox shell (`packages/agent/src/workspool-command.ts`) to inspect this host's `durable_work` table, redrive recoverable failures, or purge local residue. It operates only on the host executing the command.

```text
workspool list [--stale-ms MS]
workspool redrive --id ROW_ID
workspool redrive --kind KIND --all-dead-lettered
workspool purge [--kind KIND] --dead-lettered [--older-than MS]
workspool purge [--kind KIND] --all-unclaimed [--older-than MS] [--force]
```

- **`list`** (read-only) returns JSON rows (`id`, `kind`, `age_ms`, `idempotency_key`, `claim_state`, `attempt_count`, `last_error`, and a 512-char `payload_preview`) for all `dead_letter` rows, `pending` or `processing` rows with `created_at` older than `--stale-ms` (default `3600000` / 1 hour), and `transferring` rows with `claimed_at` older than `--stale-ms`.
- **`redrive`** reopens failed or wedged rows after the underlying cause (offline capability advertisement, broken handler, or dropped transfer ack) is fixed:
  - *`dead_letter` rows* (`--id` or `--kind KIND --all-dead-lettered`): requires `kind` to exist in `DURABLE_WORK_REGISTRY` (unregistered kinds fail with `"rejected: unknown kind has no registered TTL"`). Returns the row to `pending`, preserves `attempt_count` and `reclassify_count`, clears `dead_lettered_at`, and resets `expires_at` from the kind's registered TTL (`null` for `dispatch_message` and `task_fire`).
  - *`transferring` rows* (`--id` only): calls `redriveTransferringDurableWork` with no registered-TTL gate (keeping the producer's `expires_at`), charging `+1` attempt if `attempt_count < 3` or dead-lettering with `transfer retries exhausted (no SPOOL_TRANSFER_ACK)` at the cap.
  - *`consumed`, `pending`, or `processing` rows:* `consumed` rows report `"not found or already consumed"`; `pending` and `processing` rows report `"not dead-lettered"`. Do not manually mutate `processing` rows while the daemon is up — if the consumer is genuinely hung rather than running a long call, restart the host so startup recovery releases the claim cleanly.
- **`purge`** runs a physical `DELETE FROM durable_work` (safe on a non-synced table) and never touches `processing`, `transferring`, or `consumed` rows:
  - `--dead-lettered`: deletes `dead_letter` rows of any `target_site_id` (`--older-than MS` filters `created_at` with no minimum floor).
  - `--all-unclaimed`: deletes `dead_letter` rows of any target plus eligible `pending` rows. Without `--force`, `pending` deletion is restricted to `target_site_id = 'local'` and gated by a hard 1-hour age floor (`PURGE_UNCLAIMED_FLOOR_MS`; `--older-than` can only narrow to older rows), protecting peer-targeted `pending` rows queued for an offline peer. `--force` lifts both the `local`-target restriction and the 1-hour floor.

## Legacy table migration and startup refusal

`applySchema()` (`packages/core/src/schema.ts`) enforces upgrade safety against retired pre-spool tables on every boot:

- **`relay_outbox` and `relay_inbox` startup refusal:** Bound never creates either table. If a leftover table exists, `applySchema()` classifies its rows into `consumed` (`COALESCE(delivered|processed IN (1, '1'), 0)`), `expired` (`COALESCE(delivered|processed = 0, 0)` with a full ISO-8601 `expires_at` matching `YYYY-MM-DDTHH:MM:SS*` where `datetime(expires_at) IS NOT NULL AND datetime(expires_at) <= datetime(now)`), and `live = total - consumed - expired` (which captures undelivered/unprocessed work as well as `NULL` or malformed flags and timestamps). When `live === 0`, Bound logs a `[schema]` warning (if `total > 0`) and drops the table. When `live > 0`, startup refuses with an error containing the exact `SELECT ... WHERE <liveFrag>` query built from the same SQL predicate so the operator can inspect, export, or delete the rows before restarting.
- **`dispatch_queue` drain-and-drop (`migrateAndDropLegacyDispatchQueue`):** If a leftover `dispatch_queue` table exists, `applySchema()` drains `pending` and `processing` rows into `local` `dispatch_message` rows in a single transaction — deriving matching idempotency keys, skipping rows that already have a `durable_work` twin, and preserving `claimed_by` as `payload.connection_id` (with the entry ID as row `id`) on `client_tool_call` rows — verifies every row is covered, and drops `dispatch_queue`. Any uncovered row aborts the transaction and keeps `dispatch_queue` intact.
