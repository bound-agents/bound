# Sync Protocol

`@bound/sync` (`packages/sync/src/`) implements authenticated WebSocket replication and durable-work wire transfer between Bound hosts, backed by the change-log, consistency, and spool primitives in `@bound/core`. For SQLite schemas and outbox helpers see [Core Infrastructure](core-infrastructure.md); for host-local `durable_work` recovery and `workspool` operations see [Durable work spool](durable-work-spool.md); for request/response relay execution see [Agent System](agent-system.md#model-resolution-relay-and-delegation).

---

## Table of Contents

1. [Overview](#overview)
2. [Host Keys and Crypto Suites](#host-keys-and-crypto-suites)
3. [Reducers](#reducers)
4. [Peer Cursors](#peer-cursors)
5. [WebSocket Sync Protocol](#websocket-sync-protocol)
6. [WebSocket Frames](#websocket-frames)
7. [Change Log Pruning](#change-log-pruning)
8. [Relay Transport](#relay-transport)

---

## Overview

Bound replicates state across a hub-and-spoke topology over persistent WebSocket connections to `/sync/ws` on the hub's sync listener (default port `3000`). Spokes dial out with `WsSyncClient`; the hub accepts upgrades with `createWsHandlers` and tracks one active socket per peer `siteId` in `WsConnectionManager`.

The HTTP upgrade carries no credentials. Immediately after upgrade, spoke and hub run an in-band `mlkem1024-mldsa87` handshake (`HANDSHAKE_INIT` / `HANDSHAKE_RESPONSE`) verified against operator-configured `keyring` public keys, deriving a fresh per-connection symmetric key via ephemeral ML-KEM-1024 and HKDF-SHA512. Every subsequent binary frame is encrypted with XChaCha20-Poly1305 without per-frame signatures.

Three traffic planes share the encrypted session:

1. **Event-driven changelog replication (`CHANGELOG_PUSH`, `CHANGELOG_ACK`, `DRAIN_COMPLETE`):** Local writes to synced tables append immutable rows to `change_log` inside the same SQLite transaction ([invariant #1](../invariants.md#1-change-log-outbox-pattern)). `changelog:written` events feed a microtask coalescer in `WsTransport` that pushes batches to connected peers with echo suppression; receivers apply entries through deterministic table reducers and return HLC acknowledgements.
2. **State convergence and key-ring sync (`CONSISTENCY_*`, `ROW_PULL_*`, `SNAPSHOT_*`, `VAULT_KEY_SYNC`):** Spokes run state-aware consistency exchanges on initial connect, after reconnect, and every `sync.ws.backfill_interval` (default `300s`), short-circuiting unchanged tables and buckets via cached SHA-256 digests. Authenticated links also exchange symmetric credential-vault key rings (`VAULT_KEY_SYNC`) when a vault is configured.
3. **Directed durable-work transfer (`SPOOL_TRANSFER`, `SPOOL_TRANSFER_ACK`):** Peer-targeted `durable_work` rows (remote inference, tool calls, OAuth handoffs, responses, and stream chunks) hop host-to-host between local spools with token-fenced acknowledgements, bypassing `change_log` ([invariant #3](../invariants.md#3-durable-work-and-relay-telemetry-are-local-only)).

---

## Host Keys and Crypto Suites

**Canonical spec:** `docs/design/specs/2026-04-03-sync-encryption.md` (§5.6 for handshake framing and KDF)
**Source:** `packages/sync/src/crypto.ts`, `packages/sync/src/key-manager.ts`, `packages/sync/src/psk.ts`, `packages/sync/src/handshake.ts`, `packages/sync/src/suites/`

### Suite Selection and Primitives

Each host boots a single crypto suite from `sync.crypto_suite` (`CRYPTO_SUITE_IDS` in `packages/shared/src/config-schemas.ts`). `mlkem1024-mldsa87` is both the default and the only accepted value; config parsing rejects unknown suite IDs, and `SIGHUP` reload warns and keeps the boot-time suite until restart (`packages/cli/src/sighup.ts`). Suite implementations conform to `CryptoSuite` (`suites/types.ts`):

| Suite | Identity signature | Key agreement & KDF | Key fingerprint | Initial site ID |
|---|---|---|---|---|
| `mlkem1024-mldsa87` | ML-DSA-87 (`2,614`-byte SPKI, `4,627`-byte signature) | Ephemeral ML-KEM-1024 (`1,568`-byte public key & ciphertext) + HKDF-SHA512 (`salt = "bound"`, `info = "sync-v2" \|\| suiteId \|\| SHA-512(transcript)`) -> 32-byte key | `SHA-512(SPKI)[0:8]` (16 hex chars) | `SHA-512(SPKI)[0:16]` (32 hex chars) |

### Host Key Storage and Keyring Validation

`loadSuiteKeypair(dataDir, suiteId)` (`crypto.ts`) loads or generates `<data_dir>/host.ml-dsa-87.key` (PKCS#8, mode `0600`) and `<data_dir>/host.ml-dsa-87.pub` (SPKI DER) on first boot; no other key filenames are read. `loadKeypair` loads without generating, `generateHostKeypair` refuses to overwrite existing files, and `encodeKeyringPublicKey` formats the base64 SPKI advertised under `keyring.hosts.<site_id>.public_keys["ml-dsa-87"]` (`boundctl keygen`, `boundctl pubkey`).

`host_meta` persists the host's durable `site_id`. The key-derived `deriveSiteId(spki)` value is adopted only when `host_meta` has no `site_id` yet, so rotating a host's ML-DSA-87 keypair preserves its `site_id` and peer keyring keys.

`KeyManager.init(keyring)` validates the local key algorithm against the booted suite and loads every non-self peer's `ml-dsa-87` public key from `keyring.hosts` (an optional `ml-dsa-87:` prefix is stripped at schema load; the removed `public_key` string field is rejected). Startup fails closed if any peer lacks a valid `2,614`-byte SPKI or the booted suite cannot import it. The key manager reuses byte-identical keys on reload.

### Optional Pre-Shared Keys

Operators can mix a per-peer 32-byte pre-shared key into session derivation (`psk.ts`):

- **Storage:** Spokes store base64(32 bytes) in `<data_dir>/host.psk` (`loadLocalPsk` enforces mode `0600` on POSIX; `generateLocalPsk` refuses to overwrite). Hubs map spoke site IDs to base64 keys in `psk` config (`psk.peers.<site_id>`), keeping `keyring` public-only.
- **Derivation and mismatch detection:** `buildPskMap` feeds `KeyManager.setPsks()`. When present for a peer, `deriveSessionKey` appends the PSK to the KEM shared secret (`sharedSecret || psk`). The hub includes a 32-byte HMAC-SHA-512 `keyConfirmation` tag in `HANDSHAKE_RESPONSE`; if only one side configured a PSK or the keys differ, the spoke's confirmation check fails after signature verification as `psk_mismatch`, closes the socket with `4009` (`PSK_MISMATCH`), increments `sync_state.sync_errors`, and exposes the reason on `WsSyncClient.lastHandshakeError`.
- **Hot reload:** On a valid reload, the daemon installs the new keyring and PSKs before closing sessions for removed peers or peers whose public key or PSK changed. Deleting the keyring file revokes every peer if no other keyring configuration takes precedence or remains as a fallback. Other sessions stay open. Handshakes that were verifying during the reload recheck the credentials they used before registering a peer. The normal disconnect paths settle consistency requests and leave unacknowledged spool work eligible for retry. An invalid config or unreadable `host.psk` leaves the active sync credentials and sessions untouched.

---

## Reducers

**Source:** `packages/sync/src/reducers.ts`, `packages/shared/src/types.ts` (`TABLE_REDUCER_MAP`), `packages/core/src/change-log.ts` (`TABLE_PK_COLUMN`)

`applyEvent(db, event, options)` dispatches each incoming `ChangeLogEntry` to the strategy declared in `TABLE_REDUCER_MAP[event.table_name]`: `"lww"`, `"append-only"`, or `"credential-generation"`.

### Input Validation and Receive Guards

Every reducer enforces four checks before executing SQL:

- **Known table:** `validateTableName` requires `event.table_name` to be a key of `TABLE_REDUCER_MAP`; unknown tables and malformed `row_data` JSON return `{ applied: false }`.
- **Identifier and forward-compatible schema filtering:** Column names must match `/^[a-z_]+$/` ([invariant #4](../invariants.md#4-column-name-validation)) and appear in `getTableColumns(db, tableName)`, which caches `PRAGMA table_info` per table (call `clearColumnCache()` in tests or after migrations). Dropping columns absent from the local schema lets an older node apply rows from a peer that has already migrated a new column without aborting the replay batch.
- **Message role boundary:** `violatesMessageRoleInvariant` drops incoming `messages` rows with `role === "system"` ([invariant #19](../invariants.md#19-the-system-role-is-forbidden-in-the-messages-table)) and logs `row_id`, `site_id`, and `hlc` in both changelog replay and `applySnapshotRows`.
- **Edge relation healing:** On `memory_edges`, both `applyLWWReducer` and `applySnapshotRows` pass `rowData.relation` through `normalizeRelationValue` (`@bound/core`) before writing so legacy non-canonical relations self-heal on receive instead of tripping the canonical-relation SQLite trigger ([invariant #12](../invariants.md#12-canonical-edge-relations)). Replay normalization writes no new `change_log` entry, avoiding echo loops.

### `applyLWWReducer(db, event, options)`

Used by all `"lww"` tables. Looks up the primary key via `getPkColumn(table)` (`id` by default; `site_id` on `hosts`, `key` on `cluster_config`, `logical_model` on `model_routing_rules`, `route_id` on `route_drains`, and `provider_key` on `model_aliases`):

- **Row absent:** Inserts the filtered columns. If a partial update (for example, a heartbeat-only `hosts.modified_at` bump) lacks `NOT NULL` columns for a missing row, the `INSERT` error is caught, logged once per `(table, reason)` per batch, and skipped (`{ applied: false }`) until a full row arrives.
- **Row present:** Updates non-PK columns only when incoming `modified_at` is strictly greater (`>`) than the stored `modified_at`. Returns `{ applied, previousRow }` so post-commit hooks can inspect state transitions.

### `applyAppendOnlyReducer(db, event): { applied: boolean }`

Used by `"append-only"` tables (`messages` and `turns`):

- **Without `modified_at`:** Runs `INSERT INTO <table> ... ON CONFLICT(id) DO NOTHING`; existing rows are immutable.
- **With `modified_at` (redaction and post-turn metadata):** Inserts with `ON CONFLICT(id) DO NOTHING` when the row is absent; when present, updates non-`id` columns only if incoming `modified_at` is strictly newer than stored `modified_at`. Used by message redaction (`redactMessage` in `@bound/agent`) and post-insert `turns` updates (`recordContextDebug`, `recordTurnRelayMetrics`).

### Redacted Rows

Redaction is permanent for `messages` (`content = '[redacted]'`), for offloaded tool results in `files` (deleted, `content = '[redacted]'`, under `.tool-results/`), and for `semantic_memory` (deleted, `value = '[redacted]'`). `mergeRedaction` (`packages/core/src/redaction-merge.ts`, #914) runs before the table's reducer, and in snapshot, row-pull and recovery-page apply, when exactly one of the stored and incoming rows is redacted:

- **Text older than the redaction:** the redacted row stands unchanged. Text without a `modified_at` counts as older. Backfill always pulls such a copy and never pushes over it, so snapshot and row-pull apply also log the stored redaction for sending.
- **Text as new or newer:** the result takes the redaction's text columns and every other column from the newer version, with `modified_at` one millisecond after it. The host logs the result under its own `site_id`, so it also returns to the host that sent the text. Hosts that merge the same pair store identical rows, so digests converge and nothing is sent again.

Two redacted rows follow the table's ordinary rules. If they carry the same `modified_at` but differ in other columns, replay keeps the stored row, and the hosts agree once backfill takes the hub's row.

Local `updateRow` and `updateRowIf` calls keep a redacted row's text columns too. A background tool result that arrives after its placeholder was redacted is therefore dropped; its exit code and metadata are still stored. `boundctl restore` skips redacted rows. A host on a build without this rule can restore the text locally, but any host with the rule that holds the redaction sends back a version that wins there.

The rule follows the row ID. A file saved at the same path under a different ID is a separate row and is not covered.

#### Memories

A redaction owns a memory's `value`, `deleted` and `last_accessed_at`; its tier, source and other columns still merge. `last_accessed_at` is included because hosts change it without syncing, so taking it from the newer version could leave two hosts with different rows. A memory that was only forgotten keeps its text and is not permanent, unless that text was exactly `[redacted]`.

Writers find their row with `findMemoryWriteTarget`, within one agent namespace: a live row first, then a forgotten one. If the key has only a redacted row, the `memory` tool and operator curation return an error, and the file tracker and validators skip the write. Seed facts take the next `thread_<id>_fact_<n>` whose key is not redacted, because a redaction erases all of a thread's facts (#917). There is no replacement row for a redacted key yet, so the key stays unusable in that namespace.

A new seed fact row takes the ID derived from its key (`memoryEntryId`, the one the `memory` tool uses), so two hosts that summarize a thread before receiving each other's facts write one row per key and last-writer-wins keeps one text (#1074). A fact a peer has already redacted is merged back to the redaction as above. Rows written earlier, or by a host on an older build, have random IDs and can still leave two live rows under one key.

The `threads` summary columns are last-writer-wins too, so a summary from an older cursor that is written later replaces a newer one on every host. Nothing is lost for good: the cursor moves back with it, and the next extraction, which needs a new user or developer message to run, reads the uncovered messages again.

A host on a build without this rule can still write to a redacted key. The first host with the rule that receives the write restores the redaction and sends it back, once per write. **The older host's new text is lost**; its other columns are kept. The same happens to a write from a current host that has not received the redaction yet. The text cannot be kept, because the row does not say whether it is new or the redacted original.

#### Thread summaries

A thread can legitimately take a new summary after a redaction, so its row is not permanent. The summary records which redactions its input already reflected (`summary_coverage.redactions`). `withoutOutdatedSummary` drops a summary that covers a message this host knows to be redacted but does not list it:

- It runs on each `threads` row that replay, snapshot, row pull or a recovery page stores, and on the thread of each redacted message they store, so arrival order does not matter.
- The `summary*` columns are cleared and every other column is kept. `modified_at` becomes one millisecond later, and the host logs the row as its own write. The result depends only on the dropped row, so hosts that drop the same summary store identical rows.
- `summary_coverage` becomes a mark, `{"outdated":true,"throughCreatedAt":<end of the dropped summary>}`. `clearStaleSummary` then checks the title and seed facts the same writer may have stored, and removes the mark. The mark lists no redactions, so v0.0.349, which does not know it, also finds the thread outdated and does the same.
- A mark can arrive before its redaction. It then stays until the redaction does: a failed extraction does not overwrite it, and a new summary is stored only if it ends at least as late as the dropped one, because the redaction then makes that summary outdated too. v0.0.349 can overwrite a mark in this window.
- A summary that lists every redaction this host knows is accepted, as is one that lists more. A row with a summary but no `summary_coverage` column counts as listing none.

Above 256 redactions the record is a single digest, so a host whose redactions differ drops the summary even if the writer knew more. A host that is still joining can therefore clear a valid summary. The cleanup that follows also clears the title if a message it is generated from is redacted, even one typed later, and the seed facts written since the first redacted message. All of this replicates to every host.

`boundctl restore` applies the same check. A host on a build without this rule can restore a summary locally, but a host with the rule that holds the redaction sends back a version that wins there.

Thread titles are not covered. A title can be written again, and nothing in the row says whether the writer had seen the redaction.

### Generation-Monotonic `credentials` Reducer

`credentials` maps to `"credential-generation"` (`applyCredentialGenerationReducer`, `docs/design/specs/2026-12-07-replicated-credential-store.md` R-CS27). Rows must carry a positive safe integer `generation` plus string `modified_at` and `updated_by`; rows missing any ordering field are rejected with a bounded constraint warning. An incoming row overwrites an existing row iff `(generation, modified_at, updated_by)` compares strictly greater via `compareCredentialVersion`, preventing clock-skewed lower generations from regressing rotated ciphertext.

### Guarded Status on `mcp_auth_challenges`

`mcp_auth_challenges` (`docs/design/specs/2026-09-21-mcp-oauth.md` §5, R-MO6–R-MO9) uses `"lww"` at the reducer layer with one deterministic UUID per `(owning_site_id, server_name)`, but arbitrary hosts never write `status`. Only the **owning host** (which holds the MCP server config and token) mutates the row through `packages/core/src/repositories/mcp-auth-challenges.ts` (`raiseChallenge`, `markResolved`, `markFailed`); callback-catching resolver hosts send outcomes to the owner via `mcp_auth_handoff` on `durable_work`.

| Transition | Writer | Guard |
|---|---|---|
| `(absent \| pending \| failed) -> pending` | Owner (`raiseChallenge`) | Refreshes all demand fields (`server_url`, `scope_demand`, `granted_scopes`, `resource_metadata_hint`, `client_id`), clears `failure_reason`, and restores soft-deleted tombstones |
| `pending -> resolved` | Owner (`markResolved`) | Successful token exchange; idempotent on `resolved`, rejected on `failed` |
| `(pending \| failed) -> failed` | Owner (`markFailed`) | Terminal authorization rejection; **no-op if already `resolved`** |
| `resolved -> pending` | Owner (`raiseChallenge`) | Only when the owner's own token refresh fails (`invalid_grant` / `invalid_client`) |

Running the guard on the owner before `updateRow` makes `resolved` terminal-wins regardless of `modified_at` ordering: a late or concurrent resolver failure cannot clobber a live grant. Rows store demand metadata only and never carry secrets (`client_secret`, PKCE verifier, authorization code, or token; R-MO7).

### Batch Replay vs Snapshot Upsert

- **`replayEvents(db, events, options)`:** Wraps an entire `CHANGELOG_PUSH` batch in one `BEGIN` / `COMMIT` transaction (rolling back via `rollbackKeepingOriginalError` if an unexpected SQLite error escapes). Each applied event writes a local `change_log` row via `createChangeLogEntry` with the **original** `event.site_id` (preserving echo suppression when a hub forwards spoke A's write to spoke B) while advancing the local HLC past `event.hlc`. Both `changelog:written` and `onApplied` notifications (`message:broadcast`, FIFO-deduplicated `advisory:changed` including `applied -> proposed` reopen detection from `previousRow`, `connector:handle_synced`, and `task:status`) fire **after `COMMIT`** ([invariant #6](../invariants.md#6-events-after-commit)).
- **`applySnapshotRows(db, tableName, rows, logger)`:** Used by snapshot seeding and `ROW_PULL_RESPONSE`. It writes no `change_log` entries for rows it takes from the peer (preventing echo loops), and records `(table_name, row_id, modified_at)` in local `snapshot_applied_rows` for rows actually written so the outbox audit exempts seeded/pulled row images. The exception is a [redacted row](#redacted-rows) the peer does not have, which is logged under this host's own `site_id`. Each row is written with its own column list, so rows in one chunk may differ; a column the local table lacks is dropped and the rest stored, and a column name that fails validation rejects the chunk. Uses column-preserving `INSERT ... ON CONFLICT(pk) DO UPDATE SET <incoming cols>` rather than `INSERT OR REPLACE` so an older peer's narrower row never resets newer local columns to `DEFAULT`. Conflict updates require `modified_at IS NULL OR excluded.modified_at >= modified_at` (ties go to the hub so backfill converges) or strict `(generation, modified_at, updated_by)` superiority on `credentials`. `BEGIN IMMEDIATE` runs before the `try` block, so an error acquiring the write transaction propagates directly; only a failure inside the started batch rolls back and retries per row so one constraint failure does not drop valid siblings.
- **`applyColumnChunk(db, tableName, pkValue, columnName, chunkIndex, chunkData, logger)`:** Reassembles oversized (`> 1 MiB`) TEXT columns split across `col_chunk_*` frames after the skeleton row is inserted. Validates table and column identifiers and ignores a chunk for a column the local table lacks, then runs a direct `UPDATE` (`SET col = ?` at `chunkIndex === 0`, `SET col = col || ?` thereafter) with no `change_log` write, `snapshot_applied_rows` provenance write, or version guard.

### Adding a Synchronized Column

Hosts upgrade one at a time, so a synchronized table runs with two column sets for the length of a rollout. What each path does with a peer's extra column:

| Path | Receiver on a current build | Receiver on a build before #1068 |
|---|---|---|
| Changelog replay | Drops the column, stores the rest | Same |
| Snapshot chunk, row pull | Drops the column, stores the rest | Rejects every row of the chunk; the snapshot is not acknowledged and the backfill is incomplete for that table |
| Recovery page | `schema-mismatch`: the page and the recovery pass stop | Same |

Row hashes cover every column of the stored row, a NULL one included, so while two hosts disagree on a table's columns every row of it mismatches and bucket digests never match. Each backfill pass (every 5 minutes by default) pulls the whole table from the hub without converging. A current receiver rewrites every pulled row, records its provenance and invalidates its cached hash, so a pass costs a table transfer plus a write and rehash of every row; a receiver before #1068 fails the pull on every pass. The pulls add nothing to `change_log`. The partial-wedge detector counts each such pass as drift, so it can force a reconnect, and with it another full pull, after three passes in which the hub's changelog cursor did not move. All of this ends when the last host has migrated: startup discards the cached hashes of a table whose columns changed.

The rule follows from that:

1. A new synchronized column is nullable or has a `DEFAULT`, so a row written by an older host is still valid here.
2. Its migration ships only once every host runs a build that drops unknown snapshot columns (the first release that contains #1068). Senders do not filter columns by peer.
3. A column on a large table such as `turns` waits for #1083, which tracks the repeated full pull. A host that is offline or halted during the rollout prolongs it, so finishing the rollout quickly is not a sufficient limit.
4. A recovery pass between hosts on different schemas stops with `schema-mismatch` and resumes after both are upgraded.

---

## Peer Cursors

**Source:** `packages/sync/src/peer-cursor.ts`

Per-peer checkpoints live in the local-only `sync_state` table (`peer_site_id` primary key), implementing a three-cursor model (`docs/design/specs/2026-06-29-unified-delegation.md`, R-UD7/R-UD11):

| Column | Role | Advancement rule |
|---|---|---|
| `last_received` | Inbound HLC watermark | Highest `hlc` stored from this peer by `CHANGELOG_PUSH` that is below its first [held change](#held-incoming-changes); written in the replay transaction |
| `last_sent` | Optimistic outbound send cursor | Highest `hlc` written to the peer's current socket; a new socket replays from `last_confirmed` |
| `last_confirmed` | Authoritative peer-ack watermark | Monotonic (`MAX(last_confirmed, excluded.last_confirmed)`); advanced **only** on `CHANGELOG_ACK` and `SNAPSHOT_ACK`, never on optimistic send |
| `last_sync_at` | Wall-clock ISO 8601 timestamp | Updated on every `updatePeerCursor` upsert |
| `sync_errors` | Consecutive failure counter | Incremented on handshake/transport errors (`incrementSyncErrors`); zeroed on handshake success (`resetSyncErrors`) |

### Held Incoming Changes

**Source:** `packages/sync/src/replay-holes.ts`

An incoming change can need a unique value, such as a file path, that a different row holds here. `replayEvents` with a `peerSiteId` runs each event in a savepoint covering reducer writes, derived redaction writes, `change_log` entries and queued notifications. A `SQLiteError` with code `SQLITE_CONSTRAINT_UNIQUE` undoes that event alone and records it in the host-local `sync_replay_holes` table: peer, first held HLC, table, row ID, newest held `modified_at` and first-seen time, never contents. Any other error, including a failed journal or cursor write, undoes the batch, and no acknowledgement is sent.

- **Acknowledgement:** `CHANGELOG_ACK` carries the highest HLC of the current batch below the peer's first hole. If there is none, no ACK is sent. Later batches still apply. The sender therefore keeps the held change and everything after it in `change_log`, and its delegation watermark stays below the hole. A hole on the hub also delays that spoke's gap recovery, which waits for the hub to acknowledge the spoke's own changes.
- **One hole per row:** Held versions of one row from one peer share a hole. It keeps the earliest HLC, which limits the acknowledgement, and the newest `modified_at`, which decides when the hole is settled. That is enough because replay discards any version no newer than the stored row. A deletion is a version like any other, and a deleted or redacted row never needs the unique value, so it is not held. If the stored row already satisfies the hole when a newer version conflicts, a new hole starts at that version's HLC. A spoke backfill does not log a row again while the hub has yet to acknowledge that same version, so an unresolved conflict does not grow the log.
- **Separate holes:** A credential orders on its generation, which the journal does not store, and a change without a version cannot be ordered at all. Each of these keeps a hole of its own, so repeated ones can still reach the limit. No current unique index covers credentials.
- **Older journals:** Holes that an earlier build recorded per version are merged when the row conflicts again, and for the whole peer before a batch is refused at the limit.
- **Row IDs:** An ID over 1,024 bytes is journaled as a SHA-256 digest. Only an event for that row can retire such a hole; a row pull or recovery page cannot.
- **Retirement:** A shared hole goes when the stored row's `modified_at` is at least the newest held one, whether that came from replay, a newer event, a row pull or a recovery page. Storing an earlier held version is not enough. A row pull checks this only for tables with no failed row. A held credential, or a change without a version, goes when its own event replays without a conflict and the row exists; an append-only row that exists also settles a change without a version. A change that a stored redaction merges or discards counts as replayed.
- **Retry:** The sender replays its unacknowledged suffix on reconnect. On an open socket, `retryUnacknowledgedChangelog` replays it after 5 minutes without ACK progress, doubling to at most one hour. Each retry resends the whole suffix, not only the held change, so its cost grows with the time a conflict stays unresolved.
- **Failed batches:** When a frame fails, both sides ignore frames already queued on that socket and close it, so a later batch cannot acknowledge past the failed one. The spoke redials with backoff, which carries over when the next socket fails within a minute of opening.
- **Limit:** At 10,000 holes for one peer, a batch with another new conflict fails as a whole without an ACK. Holes are never evicted. Only keyring removal of the peer deletes them unresolved.
- **Diagnostics:** `sync-status` and `clusterinfo` list up to 64 holes per peer and count the rest. The log warns at most once per hour per peer.
- **Snapshots:** `SNAPSHOT_ACK` does not move `last_received`, and a spoke that rejected a snapshot row does not send it.
- **Partial-wedge detector:** It watches the endpoint of the last stored push, since a hole pins `last_received` while pushes still arrive.

Recovery pages stay atomic: a conflict there rejects the page and grants no receipt.

Two read helpers govern safety-critical boundaries:

- **`getConfirmedSyncWatermark(db, peerSiteId)`:** Returns `last_confirmed`, or `HLC_ZERO` if absent or at or beyond a pending recovery gap. Sole anchor authority for segmented delegation ([invariant #23](../invariants.md#23-relay-history-is-one-range-pointer-over-confirmed-synced-rows)): a delegation `range` segment may cover a message only when its latest `change_log` HLC is at or below the watermark across candidate targets (`HLC_ZERO` forces all segments inline). That entry must also describe the stored row, not a version since replaced through `applySnapshotRows` or recovery.
- **`getMinConfirmedHlc(db)`:** Takes the minimum safe outbound acknowledgement across tracked peers. A cursor at or beyond a pending gap, or an obligation without a cursor, contributes `HLC_ZERO`. A cursor strictly below its gap still counts.

---

## WebSocket Sync Protocol

**Sources:** `packages/sync/src/ws-client.ts`, `packages/sync/src/ws-server.ts`, `packages/sync/src/ws-transport.ts`, `packages/sync/src/partial-wedge.ts`, `packages/sync/src/ws-coalescer.ts`

### Hub Upgrade and Mutual Handshake

`createWsHandlers({ connectionManager, keyManager, wsTransport, ... })` mounts at `/sync/ws`. `handleUpgrade` upgrades every request into `WsConnectionData` with `phase: "pending"` without registering the socket in `WsConnectionManager` or `WsTransport`, preventing unauthenticated dials from evicting a live spoke (`1008`).

1. **Pending-socket caps:** `open(ws)` enforces `maxPendingHandshakes` (default `64`, closing excess sockets with `1013` before reading any frame) and arms `handshakeTimeoutMs` (default `20,000ms`, closing stalled sockets with `4008`). A new socket accepts only `HANDSHAKE_INIT` (`0x08`; unexpected frames close `4003`). If the hub offers the recovery capability, the pending socket then requires a valid `HANDSHAKE_FINISH` before activation.
2. **Cheapest-first verification (`acceptHandshakeInit`):** Framing -> `suiteId === suite.id` (mismatch closes `4001` before signature work) -> `addressedHub === hubSiteId` (closes `4004`, preventing cross-hub or drain-cutover replay) -> timestamp within `±5m` -> `HandshakeReplayCache` (10-minute client-nonce window) -> `keyring` `ml-dsa-87` SPKI lookup -> ML-DSA-87 signature verification (failures close `4003`). The sync listener starts before sync init builds the `WsTransport`, so a verified handshake then waits on `transportReady` (resolved by `wireWsTransportHolder`) before it replies and activates the peer; the socket stays open and its `handshakeTimeoutMs` deadline still applies.
3. **Key agreement:** The hub encapsulates to the spoke's ephemeral ML-KEM-1024 key and derives the 32-byte session key. `HANDSHAKE_RESPONSE` (`0x09`) carries the hub's transcript signature and 32-byte `keyConfirmation`. The spoke verifies both before sending regular traffic. The spoke queues frames arriving during verification and processes them in order after `handleOpen`.
4. **Recovery capability:** Spokes advertise `sync_capability=change-log-recovery-v1`; spokes that can receive gap notices also advertise `sync_recovery_notice=change-log-recovery-notice-v1`. The hub selects the notice capability only when both hints are present; hubs that know only the base capability ignore the notice hint. Neither hint grants a capability on its own. The signed response and key confirmation cover the selected capability, and the spoke echoes that exact value in an encrypted `HANDSHAKE_FINISH` (`0x0a`) before normal traffic. The hub verifies the finish under that socket's session key and checks that the accepted credentials are still current. Until then the socket remains pending under the handshake deadline and cannot replace an active session. Without the base hint, the hub sends the original five fields and expects no finish. The INIT format stays unchanged. A spoke sends no finish to a hub that replies in the original format.
5. **Peer activation:** The hub registers the authenticated socket in `WsConnectionManager` (closing any superseded connection for that `siteId` with `1008`), calls `wsTransport.addPeer`, records the negotiated capability if present, calls `seedNewPeer`, and drains changelog and durable work.

### `WsSyncClient` Lifecycle, Reconnection, and Watchdogs

`WsSyncClient` rewrites `sync.hub` (`http(s)://` -> `ws(s)://.../sync/ws`) and manages the spoke session:

- **Open sequence (`handleOpen`):** Clears handshake errors (`resetSyncErrors`), registers the hub in `WsTransport` (which immediately starts `VAULT_KEY_SYNC` if configured), replays the changelog from `last_confirmed`, and drains the durable work spool. With `reseed: true` it clears the original reseed table set (the consistency list through `api_usage`) once. It runs `runBackfill` immediately on first connect or after a `15s` settle timer (`reconnectBackfillDelayMs`) on reconnects.
- **Reconnect backoff:** After close or dial failure, `scheduleReconnect()` waits `reconnectInterval + 0–25% jitter` (starting at `1s`, doubling up to `sync.ws.reconnect_max_interval`, default **`10s`**). The interval resets to `1s` only after a post-handshake frame decodes (`markConnectionHealthy`). `forceReconnect(reason)` cycles the current socket and dials on the next tick (`0ms`) without altering the backoff interval.
- **Four liveness watchdogs:**
  - *Handshake deadline (`sync.ws.handshake_timeout_ms`, default `20,000ms`):* Tears down half-open `CONNECTING` or unverified sockets that fire neither `open` nor `close` and schedules reconnect. A socket `error` before `open` ends the attempt immediately instead: `handleError()` records the reason on the `ws.handshake` span (`outcome: error`, phase `upgrade`) and `sync_state.sync_errors`, detaches the socket, and schedules reconnect without waiting for `close`; a late `close` from that socket is ignored.
  - *Receive watchdog (`sync.ws.receive_timeout_ms`, default `300,000ms`, checked every `min(timeout/2, 60s)`):* Forces reconnect if no hub frame arrives within the window (hub heartbeats replicate every ~2m), and runs `recoverRefusedSends()` on each check.
  - *Dead-but-`OPEN` socket check (`30s` cadence):* Force-closes when `ws.bufferedAmount > 0` and non-decreasing across two consecutive ticks (`~60s`) while `sendState === "ready"`, catching silently dead TCP connections where client `ws.send()` queues without throwing.
  - *Partial-wedge detector (`sync.ws.partial_wedge_threshold`, default `3`, `PartialWedgeDetector`):* Seeds `sync_state.last_received` on socket open and observes each completed periodic backfill; if `3` consecutive passes pull remote drift while `last_received` never advances, hub->spoke `CHANGELOG_PUSH` is wedged and the client triggers `forceReconnect("partial_wedge")`.

### Push Coalescing, Ordered Drains, and Backpressure

`WsTransport.start()` subscribes to `changelog:written` and `durable_work:written` on the process `eventBus` and starts a `30s` stale-spool recovery timer:

- **Coalesced push and 4 MiB splitting:** `changelog:written` loads the `change_log` row into `MicrotaskCoalescer`; each flush pushes every outbound entry after the peer's `last_sent` (a live `drainChangelog` pass without `DRAIN_COMPLETE`), not just the coalesced batch, skipping peers mid-snapshot. Rows another process committed (`boundctl`) fire no in-process event, so pushing only the batch would let `last_sent` and the ACK pass them; the `30s` timer also runs `drainUnsentChangelog()` so such rows go out without waiting for a daemon write. A completed drain remembers in memory, per peer, the `change_log` tip it read before scanning (`changelogScannedThrough`); while `last_sent` is unchanged (and, on a spoke, the supplier record is unchanged), the next live pass starts at that tip instead of walking again rows that were not outbound to the peer. An entry committed after the tip read gets a later HLC, so it lies past the remembered tip and is still read. The memo never moves `last_sent`, `last_confirmed` or pruning, a reconnect or catch-up drain ignores it, and `addPeer`/`removePeer` clear it. Echo suppression depends on role (`isOutboundChangelogEntry`): a hub forwards every entry except those with `site_id === peerSiteId`, while a spoke sends its own entries plus remote ones that this hub neither wrote nor supplied (see [Hub Changes](#hub-changes)). `encodeChangelogFrames` recursively halves batches until each encrypted frame is `<= 4 MiB` (`MAX_CHANGELOG_FRAME_BYTES`, well under Bun's `16 MiB` limit).
- **Ordered gap protection (`changelogResendNeeded`):** `drainChangelog(peerSiteId)` streams `change_log WHERE hlc > last_sent ORDER BY hlc ASC` in 100-entry batches with the same role-dependent selection (hub: `site_id != peerSiteId` via `listChangeLogEntriesAfterHlcForPeer`; spoke: `listSpokeChangeLogEntriesAfterHlc`), advancing `last_sent` after each sent batch and finishing with `DRAIN_COMPLETE`. `handleChangelogAck` only moves `last_sent` and `last_confirmed` forward (`advancePeerCursorFromAck`), so a delayed ACK for an earlier frame cannot rewind the drain cursor. If any live push or drain batch is refused, the peer enters `changelogResendNeeded`: subsequent live pushes hold back so later HLCs cannot arrive ahead of the gap, and `handleChangelogAck` clamps incoming `cursor` values to `last_sent` so `last_confirmed` never covers undelivered rows.
- **Asymmetric backpressure recovery (`sync.ws.backpressure_limit`, default `2 MiB`):**
  - *Hub (`ws-server.ts`):* `ws.send(frame, true)` returning `>= 1` succeeds; `-1` reports `true` (frame queued by Bun) while latching `sendState = "pressured"` and arming a deduplicated `1s` `sendRetryMs` timer alongside Bun's `drain(ws)` hook to call `resumeWrites` (`drainDurableWorkSpool(peer, "writable")` first, then `continueSnapshotSeed`, `continueRowPull`, `continueConsistencyStream`, `resumeChangelogDrain`); a thrown `ws.send` returns `false`, latches `pressured`, and arms `sendRetryMs`; `0` closes `1011`.
  - *Spoke (`ws-client.ts`):* Client WebSockets expose no `drain` event, so `send()` re-polls `ws.bufferedAmount <= backpressureLimit` on every write to self-clear stale latches. Every refused or thrown `send()` arms one deduplicated resume poll (first check after `25ms`, doubling to `1s` while the buffer stays over the limit); when the buffer is back under the limit it calls `recoverRefusedSends()`: a `"writable"` spool drain, then `resumeChangelogDrain()`. The poll is cleared once it fires and on close, open and `close()`, so an idle or disconnected client holds no timer. The liveness timer also calls `recoverRefusedSends()` as a backstop. The latch warning and the changelog refusal warnings log at most once per minute per peer and fall to debug in between.
  - *Spool before bulk replication:* a `"writable"` spool drain fires an armed spool backoff retry immediately instead of folding into it (sweeps and write pushes still fold), keeping the ladder delay so a refusal keeps backing off. `drainChangelog` writes at most `changelogDrainSliceBytes` (default `1 MiB`) per synchronous pass; a spent slice keeps the peer in `changelogResendNeeded` and continues on the next event-loop turn through `resumePeerWrites` (spool drain, then changelog). A sustained changelog backlog therefore cannot fill every writable window ahead of relay traffic.
- **Recovery gap discovery:** If a durable recovery obligation fences the hub's outbound drain, the hub sends `RECOVERY_GAP` to a socket that negotiated the notice capability and whose credentials are still current. It sends each distinct obligation once per socket, retrying refused sends on the writable path. The spoke records the notice only for the current connection; reconnecting rediscovers it from the hub's durable obligation. If both sides negotiated pages, the notice starts a page pass. It neither advances a cursor nor blocks outbound spoke replay and ACKs. The hub sends no notice when a gap clears. The spoke's pending gap is therefore only a hint: the hub checks the current obligation on each page request.

### Hub Changes

**Source:** `packages/core/src/repositories/change-log-suppliers.ts` (#916)

An acknowledgement is cumulative, so a spoke must send a hub every retained entry the hub neither wrote nor supplied. With one hub, those are the entries the spoke wrote. After a hub change, they also include remote entries that arrived through the other hub.

`recordChangeLogSupplier` keeps a host-local list in `host_meta` (`change_log_suppliers`) of `{ after, hub }` stretches in HLC order. It runs before each received push is replayed and before each spoke drain, and writes only when the supplier changes. A host serving as a hub records `null`, because its entries come from many spokes. Entries in a `null` stretch go to every hub except their author.

- **Echoes:** A hub never gets back what it supplied. A hub that already holds a version skips it without logging it. A hub that applies one forwards it to its spokes, including the sender, which skips it.
- **Upgrade:** Entries logged before the first record are credited to the current hub if `sync_state` shows no push received from any other peer, and are `null` otherwise. False acknowledgements stored before the upgrade remain; backfill repairs the affected rows.
- **Downgrade:** An older build keeps no record. If a spoke is downgraded and changes hubs on that build, the entries it receives there can be credited to the wrong hub after it upgrades again.
- **Bounds:** Stretches whose entries have all been pruned are dropped at the next hub change. Beyond 64, the oldest merge into one `null` stretch, which can cause redundant sends but never skips an entry.
- **Recovery:** A spoke asks for a recovery proof only after the hub has acknowledged everything this selection owes it.

The hub receives ordinary `CHANGELOG_PUSH` frames, so older hubs need no change.

### Vault Key Sync and `credentials` Catch-Up

When `WsTransportConfig.vaultKeyRing` is provided (`docs/design/specs/2026-12-07-replicated-credential-store.md` R-CS9/R-CS10/R-CS29), `addPeer` immediately sends `VAULT_KEY_SYNC` (`0x50`) over the encrypted session, and local key rotation/pruning calls `broadcastVaultKeySync()`. `handleVaultKeySync` validates and merges incoming ring entries, fans mutations out to other peers (echo-suppressed), replies once if the sender was behind, and fires `onVaultKeyConflict` once per `key_id` with conflicting active key bytes.

Hubs always report `isCredentialsCatchUpComplete() === true`. On a spoke, credential refreshes stay gated per connection until **both** `VAULT_KEY_SYNC` has been applied and `credentials` rows have caught up via `runCredentialsCatchUp` (`CONSISTENCY_REQUEST { tables: ["credentials"] }`), a full backfill, or `SNAPSHOT_ACK`. If an older peer never answers `0x50` within `10s` (`VAULT_KEY_SYNC_TIMEOUT_MS`), the spoke logs a warning and keeps the session open.

### Consistency Exchange, Seeding, and Bucketed Digests

`seedNewPeer` on the hub initializes the spoke's `sync_state` row and delegates initial hydration to spoke-initiated `runBackfill` (`SNAPSHOT_*` and `RESEED_REQUEST` remain supported, splitting rows whose TEXT columns exceed `1 MiB` into a skeleton row plus binary-searched `<= 4 MiB` `col_chunk_*` frames; `removePeer` deletes `sync_state` if a peer disconnects mid-snapshot so `HLC_ZERO` cannot block pruning). `runBackfill` enforces a `5m` cooldown (`BACKFILL_COOLDOWN_MS`) and `5m` request timeout, saving partial pages and `(tableIndex, offset, bucketScope)` in `consistencyResumeState` if a stream times out or disconnects.

Full backfills name every consistency table, including `agents`, `connector_handles`, `webhooks`, `rss_feeds`, `checks`, and `client_sessions`. An older spoke's empty table request still selects the original prefix ending at `api_usage`. Consistency compares tombstones as well as live rows. It does not prove a changelog prefix was delivered, so completion never advances sync checkpoints.

The spoke counts applied, skipped, and failed rows per table and in aggregate. A version-guarded no-op is skipped, not failed. A rejected or missing requested row makes the backfill incomplete, and a failed `credentials` apply cannot satisfy credential catch-up. A connected spoke schedules a fresh pass after the five-minute cooldown, with at most one retry timer; repeating failures do not trigger a reconnect or a tight loop. On `webhooks`, `rss_feeds`, and `checks`, live rows wait until all overlapping pulls for that table have delivered their tombstones, including when the tombstone and replacement arrive on different pages or streams. The receiver drops frames for expired or unknown pulls.

A requested consistency check or row pull has no total time limit. Each has a five-minute no-progress deadline, which restarts only when a response makes progress: for a consistency check, a cursor past the furthest one that request has reached; for a row pull, a page carrying at least one requested row not yet received. Repeated, rewound, or unrequested pages do not restart it, so a hub that keeps sending without advancing still ends the request. On expiry the spoke rejects the request, sends `SYNC_STREAM_CANCEL`, and keeps the consistency cursor and partial pages as resume state; rows a pull already applied stay applied, and the next pass's diff requests only what is still missing. A closed connection settles its requests at once without a cancel frame, since the hub drops that connection's streams itself. The deadline is local to the requester and needs no wire change: an older hub's pages restart it the same way, and an older hub that ignores the cancel keeps serving until the connection closes. An older spoke keeps its fixed deadlines against a current hub.

Outcome ACKs require bilateral opt-in: a request sets `apply_report: true` and a supporting hub echoes it on the terminal response. A spoke still counts local outcomes when the field is absent, but sends no ACK: v0.0.333 interpreted even a bare ACK as permission to advance its optimistic cursors, and already drains its changelog on socket open. A current hub accepts the original bare ACK from an older spoke without advancing cursors. Even an outcome ACK with zero failures does not prove replica convergence or delivery of earlier changelog entries. Changelog retention must not rely on it.

- **Table list and row hashes (`packages/core/src/change-log.ts`, `consistency.ts`, `row-hash-cache.ts`):** `CONSISTENCY_TABLES` has append-only ordering because `table_index`, `next_table_index`, and `resume_table_index` index into it; peers running different lengths ignore unknown trailing tables rather than treating them as drift. Both sides filter rows via `syncableWhereClause` (`messages.role != 'system'`). Row hashes come from the trigger-invalidated `row_state_hashes` cache: SHA-256 over canonical column JSON excluding `modified_at` on every table **except `hosts`** (`MODIFIED_AT_STATE_TABLES`, cached with `"rsh2:"`), where heartbeat-only `modified_at` updates carry liveness state. `mergeDiffEntries` compares `consistencyOrderingSelect` (`modified_at`, or fixed-width `printf('%020d|%s|%s', generation, modified_at, updated_by)` on `credentials`), fabricating `change_log` entries in `1,000`-row batches for local-only and strictly-newer local rows and pulling remote-only, remote-newer, and tied rows via `ROW_PULL_REQUEST` (`100` PKs/batch).
- **Whole-table (`v1:`) and 64-bucket (`b1:` / `bt1:`) digests (`packages/core/src/row-buckets.ts`):**
  - *Bucket assignment:* Every `CONSISTENCY_TABLES` row maps to one of `TABLE_DIGEST_BUCKET_COUNT` (`64`) buckets via a polynomial (`[1, 37, 1369, 50653]`) over the last four Unicode code points of its PK mod 64, implemented identically in SQL (`bucketSqlExpression`, indexed by `idx_<table>_digest_bucket`) and TypeScript (`computePkBucket`), keeping random v4 UUID writes localized to one bucket per row. `idx_<table>_digest_bucket` is `(<bucket expr>, <pk>, modified_at)` (`messages` adds `role`; `credentials` carries `generation, modified_at, updated_by`) so `getBucketScopePage` is a covering-index scan with no per-row heap lookups; `installRowHashInvalidationTriggers` drops and rebuilds an older index missing those columns. Bucket-scoped pages resolve `row_state_hashes` per bucket through `idx_row_state_hashes_bucket` bounded by each bucket's own PK range (`getCachedRowStateHashes(..., "by-pk")`), because one PK range over a hash-spread page spans the whole table's cache.
  - *Cache and invalidation:* Local `table_bucket_digests` stores one `b1:<sha256>` digest and row count per `(table, bucket)` over `(pk, state_hash)` lines in PK order. `tbd_inv_<table>_<op>` triggers invalidate dirty buckets on every SQL insert/update/delete, and `computeTableBucketDigests` recomputes missing or `> 1h` (`BUCKET_DIGEST_MAX_AGE_MS`) buckets inside one `BEGIN IMMEDIATE` transaction.
  - *Wire negotiation and verification:* `CONSISTENCY_REQUEST` sends `table_bucket_digests` (`string[64]` per table) alongside `v1:<sha256>` `table_digests` until a response from that peer site proves bucket support (`bucketDigestPeers`, keyed by `peerSiteId` so a WebSocket reconnect does not resend `v1:` digests; a response that ignores the bucket digests sent clears the entry). At table start (`offset === 0`), if all 64 buckets match, the hub sends one row-free `CONSISTENCY_RESPONSE` with `digest_match: true` and `digest: "bt1:<sha256>"`; otherwise it streams `5,000`-row pages only for mismatched buckets in `(bucket, pk)` order with `bucket_scope` on every frame (falling back to `v1:` digest, then full-table stream, when buckets are absent). The spoke verifies echoed `v1:`/`bt1:` digests and canonical `bucket_scope` against what it sent; unverifiable matches or mid-table scope changes mark `digestRejected` and skip the table for that cycle rather than diffing an empty advertisement.

---

## WebSocket Frames

**Source:** `packages/sync/src/ws-frames.ts`, `packages/sync/src/encryption.ts`, `packages/sync/src/handshake.ts`

### Frame Layout

Pre-authentication frames (`0x08`, `0x09`) carry a 1-byte type prefix followed by 4-byte big-endian length-prefixed binary fields (`MAX_FIELD_LENGTH = 64 KiB`). Every post-handshake frame uses `encodeFrame` / `decodeFrame`:

```text
[1 byte plaintext type][24 bytes random nonce][N bytes XChaCha20-Poly1305 ciphertext + 16-byte tag]
```

Plaintext is UTF-8 JSON; minimum encrypted frame length is `41` bytes (`1 + 24 + 16`). Keeping `frame[0]` plaintext lets transport canaries (`isSpoolFrameByte`) log `0x40`/`0x41` arrivals before decryption. Text frames close `1003` on the hub and are ignored on the client. `decodeFrame` returns `Result<WsFrame, "frame_too_short" | "unknown_type" | "decryption_failed" | "invalid_payload">` without throwing; decode failures warn and drop the frame, whereas unhandled local exceptions inside a hub dispatch handler close the socket with `1011`.

### Message Types

| Byte | `WsMessageType` | Direction | Purpose |
|---|---|---|---|
| `0x01` | `CHANGELOG_PUSH` | both | `{ entries }` batch of `change_log` records (`<= 4 MiB` per frame) |
| `0x02` | `CHANGELOG_ACK` | both | `{ cursor }` highest HLC applied by receiver; advances `last_sent` and `last_confirmed` |
| `0x03`–`0x06` | `RELAY_SEND`, `RELAY_DELIVER`, `RELAY_ACK`, `DRAIN_REQUEST` | legacy | Retained in codec only so stale peers do not flap; receivers warn/debug-log and drop without acking |
| `0x07` | `DRAIN_COMPLETE` | sender -> peer | `{ success: boolean }` end-of-catch-up marker after `drainChangelog` finishes |
| `0x08` | `HANDSHAKE_INIT` | spoke -> hub | Plaintext signed ML-DSA-87 + ephemeral ML-KEM-1024 init bound to `hubSiteId` |
| `0x09` | `HANDSHAKE_RESPONSE` | hub -> spoke | Plaintext signed ML-KEM-1024 ciphertext, optional recovery capability, and 32-byte HMAC key confirmation |
| `0x0a` | `HANDSHAKE_FINISH` | spoke -> hub | Encrypted confirmation of the offered recovery capability, not an acknowledgement of replicated state |
| `0x10` | `SNAPSHOT_BEGIN` | hub -> spoke | `{ snapshot_hlc, tables }` start of full-DB snapshot stream |
| `0x11` | `SNAPSHOT_CHUNK` | hub -> spoke | `{ table_name, offset, rows, last, col_chunk_*? }` row batch or oversized-column chunk |
| `0x12` | `SNAPSHOT_END` | hub -> spoke | `{ table_count, row_count }` end of snapshot stream |
| `0x13` | `SNAPSHOT_ACK` | spoke -> hub | `{ snapshot_hlc }` confirms every row applied; advances `last_sent` and `last_confirmed` |
| `0x14` | `RESEED_REQUEST` | spoke -> hub | `{ reason }` resets peer cursors on the hub and triggers snapshot seeding |
| `0x20` | `CONSISTENCY_REQUEST` | spoke -> hub | `{ tables, request_id?, resume_*, trace_context?, table_digests?, table_bucket_digests? }` |
| `0x21` | `CONSISTENCY_RESPONSE` | hub -> spoke | Paginated `{ table, pks, entries?, count, has_more, all_done, digest_match?, digest?, bucket_scope?, trace_data? }` |
| `0x22` | `SYNC_STREAM_CANCEL` | spoke -> hub | `{ stream: "consistency" \| "row_pull", request_id }`; sent on requester timeout, scoped to the current connection and request. Older hubs ignore unknown frame types. |
| `0x30` | `ROW_PULL_REQUEST` | spoke -> hub | `{ request_id, tables: [{ table, pks }], apply_report? }` pull of missing/remote-newer rows |
| `0x31` | `ROW_PULL_RESPONSE` | hub -> spoke | `{ request_id, table_name, rows, last, apply_report? }` pulled row batch |
| `0x32` | `ROW_PULL_ACK` | spoke -> hub | `{ request_id, applied?, skipped?, failed?, by_table? }` receiver outcome; nudges normal changelog drain without advancing a cursor |
| `0x40` | `SPOOL_TRANSFER` | sender -> peer | `{ entries }` immutable `durable_work` row identity plus sender generation `token` |
| `0x41` | `SPOOL_TRANSFER_ACK` | peer -> sender | `{ entries: [{ id, token }] }` token-fenced durability confirmation |
| `0x50` | `VAULT_KEY_SYNC` | both | `{ keys }` encrypted-session exchange of symmetric credential-vault key rings |
| `0x51` | `RECOVERY_PROOF` | both | Encrypted verify request, one-use receipt, exact-gap acceptance or result; negotiated recovery sessions only |
| `0x52` | `RECOVERY_GAP` | hub -> spoke | `{ first_missed_hlc, pruned_through_hlc }` for the current recovery obligation; notice capability only |
| `0x53` | `RECOVERY_PAGE_REQUEST` | spoke -> hub | Exact advertised gap and sequence; no peer-selected table or seek anchor |
| `0x54` | `RECOVERY_PAGE_REPLY` | hub -> spoke | Gap and sequence echoed with a bounded page or typed failure |
| `0xff` | `ERROR` | either | `{ code, message, request_id?, trace_data? }` advisory protocol error |

---

## Change Log Pruning

**Source:** `packages/sync/src/pruning.ts` (`initSync` in `packages/cli/src/commands/start/sync.ts` runs `startPruningLoop` every `300,000ms` / 5 minutes)

Freelist reclamation never runs on the startup path (#1039). `startPruningLoop` owns a `createFreelistReclaimer(db)` that, only when `PRAGMA auto_vacuum = 2` (`INCREMENTAL`) and the freelist is non-empty, schedules its first pass 10 s after startup on an unref'd timer, so the web server, health check, and sync come up without waiting for it. Each pass is one `PRAGMA incremental_vacuum(n)` write transaction. A single call cannot be interrupted, so the time budget (50 ms) is enforced by prediction: the first pass of a backlog is a 64-page probe, and `nextPassPages` scales the next count by budget / measured time, never more than doubling per step, clamped to `8`–`1,024` pages. The 1,024-page ceiling also bounds the WAL frames one pass appends before the next autocheckpoint. After each pass the reclaimer yields `max(100 ms, 4 × pass time)` (at most a 20% duty cycle), which releases the event loop and the write lock to health checks, heartbeats, sync, and other writers. Passes never overlap: a pending timer makes further kicks no-ops. An empty freelist, or a pass that frees nothing, ends the backlog with no timer left behind; a failed pass logs one warning and also stops. `stop()` cancels the pending pass and ignores later kicks. Backlogs of at least 1,000 pages log one start line, a progress line at most once a minute, and one completion line; smaller backlogs reclaim silently. Databases in `NONE` or `FULL` auto-vacuum mode are left alone. Each `startPruningLoop` tick then executes five local cleanup steps (pruning failures are non-fatal; `change_log` and `durable_work` are local tables, so physical `DELETE` is valid):

1. **`pruneChangeLog(db, determinePruningMode(db))`:** Deletes at most `1,000` entries per statement, oldest HLC first. A saturated batch schedules another batch on the next event-loop turn. Each batch recalculates its deletion limit.
   - *`"single-host"` (no tracked peers or pending obligations):* Keeps the newest `100,000` `change_log` entries so history remains available if multi-host sync is enabled later, deleting older HLCs.
   - *`"multi-host"` (tracked peers or pending obligations):* Deletes only through the minimum safe outbound acknowledgement, including disconnected peers. A zero watermark pins pruning. There is no multi-host entry cap.
2. **`pruneRelayCycles(db, 30)`:** Deletes local `relay_cycles` telemetry older than 30 days.
3. **`pruneConsumedDurableWork(db, cutoff)`:** Deletes `consumed` `durable_work` rows older than 1 hour.
4. **Dead-letter cleanup:** `pruneMisfiledConsumedDeadLetters(db)` removes pre-fix consumed rows mis-classified as dead letters, and `pruneExpiredDeadLetters(db)` deletes `dead_letter` rows past `expires_at` (`dead_lettered_at + 7d`). Unclaimed `pending` rows are never age-pruned; operator cleanup goes through `boundctl workspool purge`.
5. **Freelist reclamation:** Kicks the reclaimer, which starts a new paced backlog if pages were freed since the last one finished. It is a no-op while a backlog is in progress.

### Durable recovery obligation

Normal pruning does not consult capability advertisements and never deletes past a tracked peer's acknowledgement. A negotiated capability is local to the hub and remembered across socket disconnects only while the handshake's credentials still match the keyring and PSK. A replacement socket must negotiate again; after a hub restart there is no cached capability. Connected and non-capable peers pin the test deletion path as well.

The deletion fixture lives under `packages/sync/src/__tests__/` and accepts an explicit candidate cutoff. It clamps that cutoff to the acknowledgements of peers that still pin retention, then selects at most 1,000 HLCs. In one immediate write transaction it records each affected peer's first unacknowledged deleted HLC and the last HLC actually deleted in `sync_recovery_obligations`. Later batches can widen but never shrink that gap. If deletion rolls back, so does the obligation write. The table is host-local and carries no foreign key to `sync_state`: deleting or recreating a cursor cannot erase the obligation. An obligation with no cursor pins the test deletion path.

Recording a gap also rewinds any optimistic send cursor that crossed it. Until recovery is verified, the hub pauses outbound live changelog pushes and reconnect drains for that spoke, without sending `DRAIN_COMPLETE` or treating the pause as backpressure. Normal changelog and snapshot acknowledgements and optimistic outbound writes cannot advance its checkpoints. The fence does not stop inbound spoke writes, consistency requests, or durable work. The hub warns once per connection for any paused peer; peers that do not negotiate recovery stay pinned after disconnect because the replacement handshake discarded the old capability evidence.

Task rendezvous treats a gap on the winner's sync path as unreplicated even when no local task entry survives. If the winner has no cursor, any pending gap on that path counts as unreplicated. The outbox audit skips while any local gap is pending: the remaining wall-clock timestamp horizon cannot distinguish a deleted entry from a bypassed outbox write. If a gap appears between audit batches, the audit discards that pass without advancing its scan positions or publishing coverage.

On the host that holds an obligation, `boundctl sync-status` and `clusterinfo` show the peer, timestamp of the first missed write, and that outbound replay is paused. This status is not replicated to the returning peer or to any other host.

An interrupted or incomplete row pull, bare ACK, or zero-failure outcome ACK proves neither convergence nor delivery of the pruned prefix. The production pruning loop has no caller or flag for the test entry point. Beyond-ACK pruning requires a distinct verified recovery ACK and a retention cap.

### Recovery state primitives

The in-process recovery merge walks every consistency table in primary-key order, including tombstones. It visits at most 32 rows per page. A page carries at most 4 MiB of projected SQLite values, except that a single oversized row travels alone, marked `oversized`. That singleton is an in-process merge input, not a frame. The local scan rejects concurrent database mutation without pinning a snapshot across consumer work.

The bounded transfer page primitive checks the authenticated peer's exact obligation in the same short read transaction as the length probe and page read. Its caller must separately establish the peer's identity and table admission. It limits each key window to 32 positions and limits both the projected SQLite values and encoded JSON body to 1 MiB. It scans tombstones first, then live rows, with a hub-local continuation in SQLite BINARY primary-key order. Filtered rows do not enter the reply; an empty or short page can still have a continuation. An oversized eligible row stops the transfer at that position; no row is skipped to make the page fit. The spoke persists `row-too-large` and the hub records a keyless `source-row-too-large` diagnosis for the affected table in its bounded conflict store. The parent writes it only after the isolated reader has exited and the authenticated socket, credentials and exact gap still match. The diagnosis loads no additional row body or key and never goes onto the wire. Repeated failures deduplicate; overflow retains the table and reason. A subsequent complete live-table read retires only that table's source-size diagnosis, without granting delivery or convergence authority. Large rows require a supported source repair or remain blocked; there is no chunk-staging protocol. These outcomes use the existing negotiated page capability and failure code; older sessions receive no new behavior.

The receiver rejects oversized bodies before decoding and checks UTF-8, table, columns, value types, phase, key order and row limits before invoking the transactional reducer. Reapplying a committed page is safe under the same version rules. Each page has its own read view, so an update behind the continuation can be missed until a new pass. Neither a committed page nor the end of the pass establishes convergence or authorizes a cursor advance.

The separately negotiated page capability extends gap discovery. The spoke requests one page at a time, beginning only after a gap notice on that socket. The hub stores the continuation on the authenticated connection and checks the exact obligation before reading and replying. A widened gap discards the old continuation. Reconnection starts at the beginning; previously committed pages remain. Older peers do not send page requests.

Page reads use a one-shot subprocess with the recovery watchdog and release the slot only after it exits. The watchdog's wall-clock limit applies to them too: a forward clock step larger than the read's remaining time ends the reader, the hub answers `read-failed`, and the spoke stops the transfer until it reconnects. The hub drops a repeat page request less than 125 ms after the last paced request to that transfer, including one that received `busy`. After a page read, either kind of reader waits 125 ms; a page waits 250 ms after proof verification, matching the verifier's checkpoint window.

Pages and proofs share a single reader slot and a first-in, first-out reservation queue. A busy reply to a valid request reserves at most one turn per authenticated peer and exact gap; it never queues the request itself or starts a reader. The head gets five seconds to come back once the slot and page pacing allow a read. Retries do not extend the turn. Disconnects, credential invalidation and changes to the gap invalidate its reservation. When the reader is idle, elapsed turns are skipped even if no request arrived during them.

The spoke retries the same sequence on `busy` or a refused send at 250 ms, doubling up to 2 seconds, while the authenticated socket, credentials and exact gap remain current. The episode's cumulative admission budget bounds busy waiting, allowing several earlier readers to hold the slot through their watchdog budgets. Each accepted send still has a reply deadline. A single missing page reply can produce `timeout`. Other failures stop the pass without retrying the sequence; after resolving the cause, the operator runs `boundctl sync-reconnect` on the spoke to request a fresh pass. A resident spoke image over 1 MiB stops with `resident-row-too-large`; several smaller resident images can instead exhaust the page's aggregate read budget (`resident-read-budget`). Both record the table and failing key in the local conflict store after rollback, without row contents. Neither case changes the failing page or its continuation. The queue provides an admission opportunity, not guaranteed progress: event-loop stalls, network delay or repeated send refusal can outlast a turn.

The receiver keeps one `sync_recovery_transfer` row per peer with both gap endpoints and the latest status: waiting, transferring, complete, or a fixed stop reason. It writes only on change and stores no row key or contents. A new advertised gap replaces the record, disconnect stops an active pass, startup marks abandoned passes interrupted, and keyring removal clears the record. The obligation lives on the hub, so its local triggers cannot clear a spoke's observation. After handling an authenticated nonempty hub `CHANGELOG_PUSH` whose last HLC exceeds the observed pruned-through endpoint, the spoke clears the obsolete persisted observation and any matching in-memory pass and gap. This also handles a persisted observation after reconnect without another gap notice. ACKs, page completion, ordinary repair and empty drain markers are insufficient. This evidence changes only local diagnostics, never an obligation, cursor or retention policy. `boundctl sync-status` and `clusterinfo` show it on the spoke. Complete means the page pass ended, not that verification ran or replay resumed.

Verification opens its own read-only connection and walks one file-backed UTF-8 WAL read transaction. `recovery-v2` hashes the version followed by JSON table headers and typed row values in primary-key order. Text uses a byte-length prefix and raw UTF-8 bytes, numbers use a tagged JSON number and terminator, and null has a distinct tag. Oversized text supplies those same bytes in ranges, so page and range sizes do not affect the digest. Both peers must select the same digest version before comparing proofs; an unsupported version fails closed. This digest does not use the consistency cache and excludes legacy `messages.role = 'system'` rows and the host-local `semantic_memory.last_accessed_at` hint.

The length probe and payload read both use the primary-key index: the first page walks from the start and subsequent pages seek strictly after the previous key. The payload's projected values do not participate in ordering. Normal pages return at most 4 MiB of projected values to JS; ranges return at most 4 MiB at a time. SQLite's `substr(CAST(column AS BLOB), ...)` rereads the entire source value for each range. The byte budget bounds what these reads return to JS, not SQLite's memory use, I/O, or time spent in one statement.

The verifier runs in a one-shot subprocess, like the query worker: terminating a Bun thread Worker cannot stop a native SQLite call. It starts by path in source builds and by self re-exec from the compiled daemon binary, with a minimal environment. The worker owns its deadline from receipt of the job: 10 seconds until page metadata is available, then 10 seconds plus one second per 8 MiB of snapshot pages, capped at 120 seconds from the same start. An explicit timeout replaces both values and cannot exceed the cap. The parent validates bounded replies and reaps the subprocess before releasing the database slot on any outcome. There is a 250 ms checkpoint window before another read view in the same daemon. WAL frames can still accumulate at the write rate while the view is pinned; the pause neither forces a checkpoint nor caps WAL bytes.

Before opening SQLite, the subprocess starts a watchdog thread and waits until it is listening on a dedicated stdin pipe. The parent holds the only write end and sends no data on it. When the parent dies, the kernel closes that end; the watchdog observes EOF and kills its own process even if SQLite is blocked. It does not rely on parent IDs or on JavaScript running on the SQLite thread.

Extension, completion and expiry each claim the shared deadline with a compare-and-swap, so exactly one side writes the final result. The winner writes one bounded result synchronously to stdout; expiry then kills the process even inside a native step. Completion checks its own deadline before publishing a proof and exits after the snapshot connection has closed. The parent drains the pipe after process exit, including after its own backstop kill, so a completed proof survives a blocked parent and timer/IPC callback ordering.

The deadline has a monotonic and a wall-clock limit, and either one ends the view. Only a monotonic overrun by a process that kept running is `deadline-exceeded`. Expiry on the wall clock alone, or after a gap of more than one second between the watchdog's 25 ms ticks, is `clock-expired`: a clock step, system sleep or suspended process says nothing about verifier cost. The wall limit allows one extra second for clock adjustment.

The parent bounds the two phases separately. The worker has 15 seconds from spawn to report ready; no read view is open during that time, and exceeding it is `startup-timeout`. When the parent sends the job, it starts a backstop of the current budget plus five seconds for the watchdog to report and exit. If the backstop fires and the pipe holds no result, the outcome is `parent-stalled`. That outcome records only that no result arrived: either the parent was delayed or the watchdog could not report. It neither establishes nor rules out a slow verifier, so it never creates an operator-reset timeout.

`clock-expired` and `parent-stalled` store no verification diagnostic, and `startup-timeout` stores `read-failed`. The session charges all three to the existing read-failure backoff; the verifier never starts a retry internally. Because they share that stored reason, the hub also logs `[sync] Recovery verification failed` with the peer and the exact code, and no error text. A fresh daemon does not inherit the old slot map; pipe closure requests prompt reader termination, not a cross-daemon mutual-exclusion guarantee. This is a local subprocess protocol and does not affect peer negotiation or wire messages.

For a named peer, verification may persist a fixed reason in `sync_recovery_verification_failures` after the reader is gone. A diagnostic write requires a caller-supplied synchronous check that the original session and trust generation are still current. The verifier captures the exact obligation when it starts and rechecks it under a write lock before recording or clearing a reason. An unavailable diagnostic store does not replace the typed outcome. Shutdown leaves existing diagnostics intact; crashes and invalid replies map to `read-failed`. Keyring removal clears the peer's diagnostic and timeout epoch; ordinary disconnect and key rotation do not. A single host-local membership nonce changes on removal, conservatively invalidating all outstanding recovery results and receipts on this host. Re-adding the same identity cannot revive an old attempt, even when both its old and new timeout epochs are absent.

`deadline-exceeded` is a blocked outcome, not a proof. The verifier never retries internally. The recovery driver does not retry that peer on a timer or on reconnect after a deadline failure, including after restart. `boundctl sync-recovery-reset <peer-site-id> --yes` clears the local timeout after an operator addresses the cause. It requires direct write access to the host's database; there is no agent tool or daemon endpoint. The command compares the exact peer, deadline diagnostic revision, and observed gap under a short write lock. Removing or replacing the timeout advances a host-local per-peer epoch. Work started in an older epoch cannot rewrite verification diagnostics or reserve a receipt. The reset neither schedules verification nor changes the obligation, any cursor, the HLC floor, or the retry record (including any outstanding receipt reservation). A later request still goes through normal admission and backoff.

The result pairs the digest with the latest retained `change_log` HLC and the host-local HLC floor (both nullable) and, if requested and present, the peer's exact recovery gap. These are read from the same view as the rows. This describes the state visible in that snapshot, not delivery of any history or permission to advance a cursor. Later commits are outside the proof.

The recovery page reducer runs in an immediate transaction. A constraint failure, ignored write, or row that does not round-trip aborts the page. The source streams tombstones before live replacements so a partial unique index cannot strand a replacement behind a stale live row. A newer `modified_at` wins, including when the newer version restores a tombstone; at equal versions a tombstone wins, then the hub. A versionless append-only image does not overwrite an existing row, and differing versionless images fail closed. Credentials order by `(generation, modified_at, updated_by)` and fail closed on differing images at the same tuple. The hub records accepted spoke images in its outbox with the spoke's identity; the spoke records snapshot provenance for installed hub images without altering its own outbox.

Recovery normalizes legacy `memory_edges` relations and context with the same helper as the LWW reducer before comparison, application, round-trip checks, and outbox recording. An otherwise identical canonical image may heal a local legacy copy without changing its version. Normal startup healing also canonicalizes source rows.

The receiver records schema mismatches, secondary unique collisions, invalid or divergent credential versions, divergent versionless append-only images, invalid row images, and other rejected or rewritten rows. It records apply failures after rollback and malformed source rows when the ordered scan stops. Detailed diagnostics contain only the sending peer, table, primary key if usable, fixed reason, and first-seen timestamp. No row contents are retained. A failure to save a diagnostic does not replace the merge error.

The host-local store keeps the first 64 unresolved details per peer without eviction. The overflow store keeps one conservative primary-key interval, a flag for unavailable keys, and a first-omitted timestamp per peer, table, and reason. Retrying an omitted key does not add a record or increment a counter. A committed page clears diagnostics for the keys it processed, including singleton overflow, and clears schema diagnostics when the table matches. Otherwise a keyed detail or range can retire once the ordered scan has committed the entire tombstone pass and the live-pass prefix through its key or range upper bound. A sparse standalone page proves no such coverage. Completing both passes for a table also retires the remaining diagnostics, including keys no longer present and diagnostics without a usable key. Neither store goes into the outbox or snapshots. `boundctl sync-status` and `clusterinfo` identify omitted details without guessing a count, alongside any local obligation. See [Resolve a blocked recovery merge](../../packages/docs/src/content/docs/operations/cli.md#resolve-a-blocked-recovery-merge) for operator actions.

The recovery acceptor holds at most one receipt in memory per authenticated socket. It issues the receipt from the local verification result, ties it to the peer, both gap endpoints and the versioned digest, and consumes it before attempting acceptance. Expired, cancelled, replaced and restarted attempts cannot authorize a write. Under `BEGIN IMMEDIATE` it also rejects a receipt from an older timeout epoch: clearing a timeout does not let a previously issued proof clear the obligation or advance cursors. The acceptor compares the exact obligation, requires the HLC floor to cover pruned-through both in the pinned proof and in the current database, and rejects cursors already beyond the checkpoint rather than skipping or rewinding them. On success it deletes the obligation and verification diagnostic and sets both outbound cursors to pruned-through, not the verifier's retained tip. It leaves the inbound cursor untouched.

The deletion fixture raises the host-local HLC floor in the same transaction that creates or widens the obligation. Every local changelog append, including one forwarding a remote event, allocates an HLC above the greater of the retained tip and this floor. The floor persists across restarts and does not depend on retained rows, wall-clock advance or the continued existence of the obligation. For any accepted attempt, an append outside the proof cannot sort at or below the resume point: the proof saw a gap whose creation transaction had already installed the floor, and acceptance rejects a changed gap. The returning peer's own entries still follow ordinary echo suppression. This guarantee covers writes in the changelog, not mutations that intentionally bypass it.

The separately negotiated `change-log-recovery-proof-v1` capability includes notices and pages. The spoke advertises `sync_recovery_proof` only when its launcher can dispatch the verifier; the hub selects it only when pages and verification are available. The signed response and encrypted finish bind that selection to the socket. Page-only peers run a bounded page episode without proof or acceptance; older notice-only peers do not start page transfers.

After a complete page pass on that session, the spoke waits until every outbox entry the hub is owed (see [Hub Changes](#hub-changes)) has an ordinary hub acknowledgement, including remote entries that another hub supplied, driving the existing outbound drain while waiting. It preserves the outbox and both inbound cursors. It then runs the existing isolated snapshot verifier and sends a verify request naming its authenticated site ID, the exact gap and versioned digest. A matching hub proof yields a one-use receipt, which the spoke immediately submits through the existing acceptance path. Only successful hub acceptance advances the outbound recovery cursor and triggers ordered retained-tail replay.

A connected proof episode permits at most three complete catch-up and proof passes, with one- and two-second backoff after the first two digest mismatches. Each pass takes a fresh local snapshot only after the current outbound selection is acknowledged; a busy or durable-backoff reply reuses that pass's claim. The hub drops its completed page continuation only when the independent comparison returns digest-mismatch, allowing the next pass to start at sequence zero without accepting a caller-selected seek. Existing frames and capability negotiation are unchanged. An older proof hub may reject that restart as invalid-sequence; reconnect then starts a fresh pass. Older clients still stop on their first mismatch. A page-only episode ends at page completion, without acknowledging the gap or moving any cursor.

Both page-only and proof-capable episodes use a fifteen-minute transfer inactivity deadline, refreshed only after a page has applied successfully, including empty incomplete pages. Honest phase-filtered scans can emit many such pages: each page scans at most 32 keys and may return no rows. Advancing keys are not evidence against an unbounded supplier. A separate seven-day cumulative active-work budget spans the entire episode (all three passes for proof-capable peers), including proof and inter-pass backoff, and is never reset by pages, proof entry or a new pass. Exhaustion ends as timeout during transfer or proof-timeout during proof; neither outcome acknowledges the gap. The seven-day allowance permits about 3.2 million small rows over all three two-phase passes at a conservative one second per 32-key page, including phase-filtered empty pages (about 100,000 rows if byte limits force one row per page). This is a throughput extrapolation, not a production-size performance guarantee; large values and slower disks reduce the supported size.

Entering proof starts a fresh fifteen-minute active-work deadline for outbound draining, snapshots and receipt exchange, within the unchanged cumulative work budget. Authenticated busy/backoff waits use a separate cumulative twenty-four-hour admission budget on both page-only and proof-capable connections. Each request's start is recorded; a busy reply restores its round-trip time to both active-work budgets and charges it to admission instead. Retry delays while waiting also consume admission, and polling cannot reset that budget. Admission exhaustion always ends as proof-timeout, even in the page-only transfer phase, rather than implying hub unavailability. Each sent page or proof request retains its own finite reply deadline. Limits are per connection and per exact gap: a reconnect or different gap starts new budgets. A limit stops automatic waiting on the current connection and persists its fixed reason. After addressing the cause, the operator can reconnect the spoke; an ordinary network drop and subsequent reconnect also restarts a stopped transfer. These budgets are not durable cross-connection limits.

Repeated passes are full ordered walks, not changed-rows-only transfers. The hub and spoke each verify an independent full database view; no comparison is weakened to accept churn. An older proof-capable hub may return invalid-sequence on the first page request of a repeated pass; only that case preserves the preceding proof-digest-mismatch diagnosis. Once any page in that pass has applied, invalid-sequence retains its own diagnosis. Final mismatch retains proof-digest-mismatch; proof or admission exhaustion retains proof-timeout. Operator instructions request an explicit spoke reconnect after fixing the cause or settling writes. No production path creates gaps, prunes past acknowledgements or enables a retention cap.

Disconnect, replacement, credential change, widened gap, resumed replay and shutdown cancel the local verifier and its receipt exchange. Shutdown awaits its subprocess exit before releasing the database. The hub retains its existing one-reader admission, proof freshness, exact-gap, timeout-epoch, durable retry and single-use receipt checks. A lost acceptance reply carries no local authority; reconnect relies on the hub's persisted obligation/cursors and ordinary replay. No production path creates a gap or deletes beyond an acknowledgement; oversized-row recovery, audit provenance and the retention cap remain separate.

The hub admits one recovery reader at a time. An eligible page or proof denied the slot gets its respective busy reply without a retry penalty. Both kinds share one arrival-ordered reservation list, with one entry per connected peer for its exact gap. A peer has five seconds to retry once it reaches the front and the slot can take its turn; retries neither renew the turn nor add another entry. Disconnect, credential invalidation, and removal or replacement of the gap disqualify an entry. A silent peer can delay its successor by at most its five-second turn. A peer ahead that uses its turn can also hold the slot for up to the reader watchdog budget, plus process reaping and checkpoint pacing. The queue does not launch work or keep a reader open.

`sync_recovery_retry` retains one local record per peer for the exact gap, with a fixed reason, saturated consecutive failure count and millisecond delay anchor. Digest mismatches, read failures (including worker crashes) and disconnects that cancel an active attempt impose a delay of one second, doubling to at most one minute. These failures still count if the verification spans an operator reset: the read consumed resources and the reset clears only the timeout. The retry write checks the exact current gap atomically. A matching proof barred from reserving a receipt solely by the reset is not a peer failure. The hub replies `verification-backoff` with a positive integer `retryAfterMs` before starting the worker. If the clock is behind the stored anchor at admission, the hub reanchors one full delay at the new time without changing the count. The separate deadline diagnostic still blocks verification. Ordinary sync does not consult the retry store.

A matching proof reserves the receipt durably before sending it; it neither increments nor clears the failure count. A refused send, rejected acceptance, disconnect, socket replacement or expiry counts once for the same peer and exact gap, provided the session credentials are still current. An idle expired receipt is settled no later than the next verification request on that socket. Credential changes invalidate the worker and receipt without charging the superseded credentials or clearing prior failures on key rotation. A proof for a widened or removed gap cannot issue a receipt or charge the new gap. A gap change or keyring removal retires the corresponding record. Successful acceptance deletes the obligation and its retry record in the same transaction.

Shutdown and crash both discard the in-memory receipt without clearing its durable reservation. Before starting another reader for that peer, the hub settles an abandoned reservation once, anchored at reconnect admission or the original 30-second expiry, whichever came first. A quick restart may cost one bounded backoff; time spent offline past expiry counts toward the delay. Restarting cannot reset the failure count or authorize a stale receipt. A daemon shutdown before issuing a receipt is not counted as a peer failure.

---

## Relay Transport

**Canonical specs:** `docs/design/specs/2026-06-29-unified-delegation.md`, `docs/design/specs/2026-08-31-durable-work-consolidation.md`
**Source:** `packages/sync/src/ws-transport.ts` (`sendDurableWorkToPeer`, `drainDurableWorkSpool`, `handleSpoolTransfer`, `handleSpoolTransferAck`)

`@bound/sync` owns only the **wire hop** for peer-targeted `durable_work` rows; spool recovery and CLI inspection live in [Durable work spool](durable-work-spool.md), and request/response execution lives in [Agent System — Durable-Work Relay Streams and Execution](agent-system.md#durable-work-relay-streams-and-execution).

- **Capability gate and next-hop routing:** Every peer hop must advertise `hosts.work_spool_capable = 1` (alongside the synced `hosts` capability columns `models`, `platforms`, `mcp_tools`, `mcp_tool_annotations`, `mcp_capabilities`, `credentials_capable`, and `sync_crypto` that gate remote model/tool routing and defense-in-depth prompt-cache marker stripping; `hosts.supervisor` is advertised beside them for diagnostics only and gates nothing). Spokes route all peer-targeted rows to their connected hub; the hub inserts spoke->spoke rows into its own `durable_work` table under their original `target_site_id`, acks the upstream spoke once durable, and forwards them when the destination spoke is connected and advertising. Rows targeted at `LOCAL_WORK_TARGET` (`"local"`) stay in-process and never enter `WsTransport`.
- **Token-fenced transfer and send rollback:** `beginDurableWorkTransfer` flips a `pending` row to `transferring` and mints a generation `token` shipped in `SPOOL_TRANSFER` (`0x40`, carrying immutable row identity plus W3C `trace_context`, never mutable `attempt_count` or `claim_state`). If `sendFrame` refuses a newly begun transfer, `rollbackUnsentDurableWorkTransfer` immediately restores `pending` under that token without charging an attempt and schedules per-peer exponential backoff (`200ms` doubling to `5s`). A drain refusal rolls back every begun row whose frame never left, not only the refused frame's rows.
- **Encoded-byte frame budget:** `drainDurableWorkSpool` reads at most `100` rows per pass, but frame boundaries come from measured encoded size: `encodeSpoolTransferFrames` halves a batch until each multi-row frame fits `1 MiB` (`MAX_SPOOL_FRAME_BYTES`, below the `2 MiB` backpressure limit). Re-serialized JSON payloads plus the envelope and XChaCha20-Poly1305 framing can outgrow the stored row size, so row count never bounds a frame. A lone row may exceed the budget up to Bun's `16 MiB` WebSocket `maxPayloadLength` (`SPOOL_TRANSFER_MAX_FRAME_BYTES`); past that the row is dead-lettered with `last_error = 'spool transfer frame too large: ...'` naming the encoded size, limit, peer, and kind, and logged at error, since the receiving socket would reject it on every retry.
- **Idempotent receive and `source_site` skew guard:** `handleSpoolTransfer` inserts each entry as `pending` via `INSERT OR IGNORE` under the `(kind, idempotency_key)` unique index, echoes `{ id, token }` in `SPOOL_TRANSFER_ACK` (`0x41`) for both fresh inserts and duplicates, and emits `relay:inbox` when `target_site_id === siteId`. On first-hop spoke->hub links (`senderIsOriginator = true`), a missing `source_site` is backfilled with the authenticated spoke's `siteId`; hub->spoke deliveries never backfill `source_site` so forwarded multi-hop requests cannot misaddress responses to the hub. On ack receipt, `acknowledgeDurableWorkTransfer` matches `(id, 'transferring', echoedToken)` so a stale ack from an earlier generation is a no-op.
- **Legacy wire frames and tables:** `RELAY_SEND` (`0x03`), `RELAY_DELIVER` (`0x04`), `RELAY_ACK` (`0x05`), and `DRAIN_REQUEST` (`0x06`) decode and drop with a warning so a peer with a stale `hosts` snapshot stays connected until it re-reads `work_spool_capable` and resends via `SPOOL_TRANSFER`. No `relay_outbox` or `relay_inbox` tables exist; startup drops empty/expired legacy relay tables and refuses boot if any live rows remain (see [Durable work spool — Legacy table migration and startup refusal](durable-work-spool.md#legacy-table-migration-and-startup-refusal)).
- **Consumer split (`RELAY_KIND_REGISTRY` in `packages/shared/src/types.ts`):** Request kinds (`dispatch: "sync" | "async"`) are claimed by `RelayProcessor` (`control` and `main` lanes); response kinds (`result`, `error`, `client_result`, `stream_chunk`, `stream_end`, `status_forward`, `trace_data`) stay `pending` for token-fenced requester awaiters ([invariant #14](../invariants.md#14-hub-response-kind-routing)); passive intake kinds (`webhook_intake`, `connector_intake`, `rss_intake`, `check_intake`, `advisory_event`) stay local for the scheduler's event-task wakeup path.
