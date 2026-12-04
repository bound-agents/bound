# Sync Protocol

The `@bound/sync` package implements event-sourced synchronisation between distributed Bound instances. Each instance maintains a local SQLite change log and exchanges changesets with a designated hub over a persistent WebSocket connection. Authentication and key agreement follow the boot-time crypto suite (`sync.crypto_suite`): `ed25519-x25519` signs the WebSocket upgrade with Ed25519 and derives a per-peer key via static ECDH; `mlkem1024-mldsa87` runs an in-band ML-DSA-87 / ML-KEM-1024 handshake and derives a per-connection key. Every frame is encrypted with XChaCha20-Poly1305. Merge conflicts are resolved through deterministic LWW or append-only reducers.

---

## Table of Contents

1. [Overview](#overview)
2. [Host Keys and Crypto Suites](#host-keys-and-crypto-suites)
3. [Request Signing](#request-signing)
4. [Reducers](#reducers)
5. [Peer Cursors](#peer-cursors)
6. [WebSocket Sync Protocol](#websocket-sync-protocol)
7. [WebSocket Frames](#websocket-frames)
8. [Change Log Pruning](#change-log-pruning)
9. [Relay Transport](#relay-transport)

---

## Overview

Bound uses a hub-and-spoke topology. Each spoke instance runs a `WsSyncClient` that maintains a persistent WebSocket connection to its hub at `/sync/ws`. Replication is event-driven rather than polled: whenever a local change log entry is written, a `changelog:written` event triggers the `WsTransport` to coalesce recent entries and send a `changelog_push` frame to every connected peer.

The exchange consists of frame kinds that move in both directions:

1. **`changelog_push`** — sender transmits change log entries the peer has not yet seen. Entries originating from the destination peer are filtered out (echo suppression).
2. **`changelog_ack`** — receiver confirms the highest HLC it has applied, allowing the sender to advance its `last_sent` cursor and prune accordingly.
3. **`spool_transfer`** — a peer-targeted `durable_work` row travels host-to-host. Active relay traffic — remote tool calls, inference requests (including multi-part `inference_part` requests), responses (`result`/`error`/`client_result`/`trace_data`), and stream chunks — rides the durable-work spool, not a dedicated relay frame. The sender begins a transfer (`pending` → `transferring`, retaining its claim token), ships immutable work identity only, and retires its copy on ack.
4. **`spool_transfer_ack`** — the receiver, having durably inserted each transferred row (`INSERT OR IGNORE` fenced by the `(kind, idempotency_key)` unique index), echoes each id plus the sender's transfer token so the sender retires the source row exactly-once.

A received `relay_send` frame is logged and dropped. Hosts carry no `relay_outbox` / `relay_inbox` tables and no legacy relay fallback; a sender re-reads this host's `work_spool_capable` advertisement and sends over the spool.

On reconnection, the transport drains any changelog entries missed while disconnected and resumes the spool transfer of pending and in-flight peer-targeted `durable_work` rows, then resumes event-driven replication.


Identity is entirely key-based: each side verifies the other against the public key listed in a shared `keyring` configuration file, so no pre-shared passwords or TLS client certificates are required. On `ed25519-x25519` the WebSocket upgrade request is signed with the caller's Ed25519 private key and frames use the per-peer static key. On `mlkem1024-mldsa87` the spoke and hub exchange signed `handshake_init` / `handshake_response` frames after the upgrade and frames use the session key that exchange derives. Either way, once authenticated no further per-message signatures are used.

The change log is append-only at the SQLite level. Rows are never mutated in the log itself; instead, reducers apply log entries to the live application tables using either last-write-wins (LWW) or append-only semantics. The log accumulates until a pruning pass removes entries that all known peers have confirmed receiving.

---

## Host Keys and Crypto Suites

**Source:** `packages/sync/src/crypto.ts`, `packages/sync/src/suites/`, `packages/sync/src/handshake.ts`

A host boots one crypto suite, read from `sync.json` `crypto_suite` at startup and never changed by SIGHUP (a changed value logs a warning and is ignored until restart). Each suite authenticates with one signature algorithm:

| Suite | Identity key | Session key | Fingerprint |
|---|---|---|---|
| `ed25519-x25519` (default) | Ed25519 | Static per peer: X25519 ECDH + HKDF-SHA256 | SHA-256(X25519 pub)[0:8] |
| `mlkem1024-mldsa87` | ML-DSA-87 | Per connection: ephemeral ML-KEM-1024 + HKDF-SHA512 over the handshake transcript | SHA-512(ML-DSA-87 SPKI)[0:8] |

Suite primitives sit behind the `CryptoSuite` interface (`suites/types.ts`); a new suite adds one implementation and one `crypto_suite` enum value. `KeyManager` reads only the keyring keys for the booted suite's algorithm, so keys for another suite can be staged in `keyring.json` without affecting live sync. On `mlkem1024-mldsa87`, startup fails closed when the local `ml-dsa-87` key or any peer's `ml-dsa-87` key is missing, and no Ed25519 or X25519 material is loaded.

Host keys live in the data directory as `host.<alg>.key` (PKCS#8, mode `0600`) and `host.<alg>.pub` (SPKI DER). Ed25519 also uses the legacy `host.key` / `host.pub` pair (`host.pub` holds `ed25519:<base64 SPKI>`), which is what first boot generates. `loadKeypair(dataDir, alg)` loads without generating, `generateHostKeypair(dataDir, alg)` refuses to overwrite, and `loadSuiteKeypair(dataDir, suite)` is the boot entry point. Operators stage keys with `boundctl keygen --alg ml-dsa-87` and print them for peers' keyrings with `boundctl pubkey --alg ml-dsa-87`.

The site ID persisted in `host_meta` is the host's durable identity. A site ID derived from the active public key (SHA-256(SPKI)[0:16] for Ed25519, SHA-512(SPKI)[0:16] for ML-DSA-87) is adopted only when no site ID is persisted yet, so rotating keys or switching suites keeps the site ID and the keyring entries keyed by it.

The Ed25519 helpers below implement the `ed25519-x25519` suite and the signed upgrade headers.

### Functions

#### `generateKeypair(): Promise<{ publicKey: CryptoKey; privateKey: CryptoKey }>`

Generates a new Ed25519 keypair using the Web Crypto API. Both keys are marked exportable.

```typescript
const { publicKey, privateKey } = await generateKeypair();
```

#### `exportPublicKey(key: CryptoKey): Promise<string>`

Exports a public key in SPKI format and returns it as a prefixed Base64 string.

```typescript
const encoded = await exportPublicKey(publicKey);
// "ed25519:MFIwEwYHKoZIzj0CAQYIKoZIzj0DAQcDOwAE..."
```

The `ed25519:` prefix is mandatory. `importPublicKey` will reject any string that does not begin with it.

#### `importPublicKey(encoded: string): Promise<CryptoKey>`

Parses an `ed25519:<base64>` string and returns a `CryptoKey` with the `verify` usage.

```typescript
const publicKey = await importPublicKey("ed25519:MFIwEw...");
```

Throws if the string does not carry the `ed25519:` prefix.

#### `importPrivateKey(bytes: Uint8Array): Promise<CryptoKey>`

Parses raw PKCS#8 bytes and returns a `CryptoKey` with the `sign` usage.

#### `deriveSiteId(publicKey: CryptoKey): Promise<string>`

Derives a 32-character hex site ID by taking the first 16 bytes of the SHA-256 hash of the key's SPKI encoding.

```typescript
const siteId = await deriveSiteId(publicKey);
// "a3f1c8b2e4d07f91a3f1c8b2e4d07f91"
```

The site ID is used as the key into the keyring and as the `peer_site_id` in `sync_state`.

#### `ensureKeypair(dataDir: string, alg = "ed25519"): Promise<HostKeypair>`

Loads the keypair for `alg` (for Ed25519: `host.ed25519.key`/`.pub`, else the legacy `host.key`/`host.pub`); if none exists, generates one, writes the private key as binary with mode `0600` and the public key (for Ed25519 as the legacy `ed25519:`-prefixed text file), then returns `{ algorithm, publicKey, privateKey, publicKeySpki, siteId }`. `siteId` is the key-derived ID; bootstrap adopts it only when `host_meta` has none.

```typescript
const { publicKey, privateKey, siteId } = await ensureKeypair("/var/lib/bound");
// Subsequent calls with the same dataDir return the same siteId.
```

The `dataDir` is created recursively if it does not exist. The private key file is written with mode `0600` to restrict read access to the owning user.

---

## Request Signing

**Source:** `packages/sync/src/signing.ts`

The WebSocket upgrade request (and any other authenticated request built on the same primitive, such as command-line tooling) carries four custom headers that together constitute a signed proof of identity. The scheme is intentionally simple — no HTTP Signatures draft, no JWT — to keep the dependency surface small.

### Signing Scheme

The signed message (the "signing base") is a newline-separated concatenation of four fields:

```
<METHOD>\n<PATH>\n<ISO-TIMESTAMP>\n<SHA-256-HEX-OF-BODY>
```

For example, the signing base for the WebSocket upgrade request (method `GET`, path `/sync/ws`, empty body):

```
GET
/sync/ws
2026-03-23T14:05:00.000Z
e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855
```

The signing base is UTF-8 encoded and signed with Ed25519. The resulting signature bytes are hex-encoded.

### Headers

| Header | Description |
|---|---|
| `X-Site-Id` | The sender's site ID (32-char hex) |
| `X-Timestamp` | The current time as an ISO 8601 string |
| `X-Signature` | Hex-encoded Ed25519 signature of the signing base |
| `X-Agent-Version` | Protocol version string (currently `0.0.1`) |

### Functions

#### `signRequest(privateKey, siteId, method, path, body): Promise<{ "X-Site-Id": string; "X-Timestamp": string; "X-Signature": string; "X-Agent-Version": string }>`

Computes the signing base from the provided arguments, signs it, and returns the four headers ready to attach to a WebSocket upgrade request (or other signed request).

```typescript
const headers = await signRequest(privateKey, siteId, "GET", "/sync/ws", "");

const ws = new WebSocket(wsUrl, { headers } as any);
```

#### `verifyRequest(keyring, method, path, headers, body): Promise<Result<{ siteId: string; hostName: string }, SignatureError>>`

Verifies an incoming request. The steps are:

1. Extract `X-Site-Id`, `X-Timestamp`, and `X-Signature` from the headers (case-insensitive lookup).
2. Look up the site ID in `keyring.hosts`. If not found, return `{ code: "unknown_site" }`.
3. Check that the timestamp is within **5 minutes** of the server's local time. If not, return `{ code: "stale_timestamp" }`.
4. Reconstruct the signing base and verify the signature with the host's public key. If verification fails, return `{ code: "invalid_signature" }`.
5. On success, return `{ siteId, hostName }`.

```typescript
const result = await verifyRequest(keyring, "GET", "/sync/ws", headers, "");
if (!result.ok) {
  // result.error.code is "unknown_site" | "invalid_signature" | "stale_timestamp"
}
```

#### `detectClockSkew(localTimestamp: string, remoteTimestamp: string): number | null`

Compares two ISO timestamps and returns the absolute skew in **seconds** if it exceeds 30 seconds, or `null` otherwise. Exposed as a utility for callers that want to diagnose NTP drift; the current WebSocket transport does not itself propagate clock skew back to peers.

```typescript
const skew = detectClockSkew(new Date().toISOString(), remoteTimestamp);
if (skew !== null) {
  // skew is in seconds
}
```

### `SignatureError`

```typescript
interface SignatureError {
  code: "unknown_site" | "invalid_signature" | "stale_timestamp";
  message: string;
}
```

---

## Reducers

**Source:** `packages/sync/src/reducers.ts`

Reducers apply incoming `ChangeLogEntry` records to the live application tables. Two strategies are supported. Which strategy applies to a given table is determined by `TABLE_REDUCER_MAP` from `@bound/shared` — the sync package consults this map at apply time rather than requiring callers to choose a strategy manually.

### Security

Before touching the database, every entry is validated:

- **Table name** — must be a key in `TABLE_REDUCER_MAP`. Any unknown table name causes the entry to be silently skipped.
- **Column names** — must match `/^[a-z_]+$/`. Columns with uppercase letters, digits, or special characters are excluded from inserts and updates, preventing SQL injection through column identifiers.

Column names for LWW tables are additionally cross-referenced against the live schema via `PRAGMA table_info`. Columns present in the event but absent from the schema are dropped before the statement is constructed.

### Column Cache

`getTableColumns` caches the result of `PRAGMA table_info` in a module-level object keyed by table name. Call `clearColumnCache()` between tests or after schema migrations to avoid stale results.

### `applyLWWReducer(db, event): { applied: boolean }`

Last-write-wins strategy. Behaviour depends on whether the row already exists:

- **Row does not exist** — inserts using only columns that are both present in the event and present in the schema.
- **Row exists** — compares `modified_at` fields. The update is applied only if `event.row_data.modified_at` is strictly greater than the stored value. Columns not in the schema are ignored; only non-PK columns are updated. The PK column is `id` for most tables, `site_id` for `hosts`, `key` for `cluster_config`, `logical_model` for `model_routing_rules`, `route_id` for `route_drains`, and `provider_key` for `model_aliases`.

Returns `{ applied: true }` if the underlying SQL statement changed at least one row.

```typescript
const result = applyLWWReducer(db, {
  hlc: "2026-03-23T14:00:00.000Z-0000-a3f1c8b2e4d07f91",
  table_name: "users",
  row_id: "abc123",
  site_id: "a3f1c8b2...",
  timestamp: "2026-03-23T14:00:00.000Z",
  row_data: JSON.stringify({ id: "abc123", display_name: "Ada", modified_at: "2026-03-23T14:00:00.000Z" }),
});
// { applied: true }
```

### Guarded status on `mcp_auth_challenges` (owner-only, terminal-wins)

The `mcp_auth_challenges` table (MCP OAuth RFC `docs/design/specs/2026-09-21-mcp-oauth.md`, §5, R-MO8a) is a plain LWW synced table at the reducer level, but its `status` column is **not** written by blind LWW from arbitrary hosts. Every `status` transition is written **by the owning host alone** — the host that owns the MCP server config and holds the token — through the guarded transition API in `packages/core/src/repositories/mcp-auth-challenges.ts` (`raiseChallenge` / `markResolved` / `markFailed` / `reRaise`). Resolvers (the hosts that catch the OAuth callback) never write `status`; they only feed an attempt outcome to the owner over a `durable_work` handoff, and the owner performs the transition.

The legal transitions are:

| From | To | Guard |
|---|---|---|
| `pending` | `resolved` | successful code-for-token exchange (idempotent on an already-`resolved` row) |
| `pending` | `failed` | terminal authorization-server rejection; **dropped without effect if the row is already `resolved`** |
| `failed` | `pending` | a later use of the server raises a fresh demand |
| `resolved` | `pending` | grant death the owner itself observes on refresh (`invalid_grant` / `invalid_client`) |

`resolved` is **terminal-wins**: the `markFailed` guard reads the current row and refuses to overwrite a `resolved` row, so a stale or concurrent attempt's failure can never un-resolve a grant the owner already obtained. Once one consent attempt resolves, a later attempt's decline is inert. The single exception is the owner flipping `resolved → pending` when its own refresh proves the grant dead — that reflects authorization-server ground truth, not a race.

Why plain LWW blind-write is not used for `status`: a resolver-fed `failed` outcome arriving later (higher `modified_at`) than a concurrent `resolved` would win under raw LWW and silently un-resolve a live grant, wasting the operator's consent. The guard runs before the write, on the owner, so the terminal-wins rule holds regardless of `modified_at` ordering. The demand fields (`server_url`, `scope_demand`, `granted_scopes`, `resource_metadata_hint`, `client_id`) are likewise owner-written; a re-raise refreshes them so a resolver reads the demand as the owner sees it now, rather than a stale snapshot. The row carries **no secret** (R-MO7): no `client_secret`, PKCE verifier, authorization code, or token.

### `applyAppendOnlyReducer(db, event): { applied: boolean }`

Append-only strategy, with a hybrid path for redaction events that include `modified_at`.

- **No `modified_at` in event** — standard append-only: `INSERT ... ON CONFLICT(id) DO NOTHING`. Once a row exists it is never updated.
- **`modified_at` present in event** — treated as a redaction. The row must already exist; `modified_at` is compared and the update is applied only if the incoming value is strictly newer. This enables targeted content redaction without violating the append-only invariant for normal inserts.

### `applyEvent(db, event): { applied: boolean }`

Dispatches to the correct reducer based on `TABLE_REDUCER_MAP[event.table_name]`. Use this function instead of calling the individual reducers directly.

```typescript
const { applied } = applyEvent(db, entry);
```

### `replayEvents(db, events): { applied: number; skipped: number }`

Iterates a list of `ChangeLogEntry` records in order, calling `applyEvent` for each. The entire batch runs inside a single SQLite transaction, which is rolled back if `applyEvent` throws. When an event is applied successfully, a new change log entry is written to the local `change_log` table (via `createChangeLogEntry`) with the **original** `site_id` and remote HLC preserved. This is important: the log must record where each change originated so that echo suppression works correctly when this instance later replicates to other peers.

```typescript
const { applied, skipped } = replayEvents(db, inbound.events);
console.log(`Applied ${applied}, skipped ${skipped}`);
```

### `getTableColumns(db, tableName): string[]`

Returns column names for a known synced table, hitting the cache when available. Throws on an unknown table name.

### `clearColumnCache(): void`

Clears the module-level column name cache. Intended for use in tests.

---

## Peer Cursors

**Source:** `packages/sync/src/peer-cursor.ts`

Peer cursors track synchronisation progress per peer in the `sync_state` table. Each row holds a `peer_site_id` (primary key) along with `last_received`, `last_sent`, `last_confirmed`, `last_sync_at`, and `sync_errors`.

This is a **three-cursor model** (`docs/design/specs/2026-06-29-unified-delegation.md`, R-UD7/R-UD11):

| Field | Meaning |
|---|---|
| `last_received` | Highest `hlc` this instance has **received and applied** from the peer (inbound) |
| `last_sent` | Highest `hlc` this instance has **pushed** to the peer (optimistic; the send/catch-up cursor) |
| `last_confirmed` | Highest `hlc` the peer has **acknowledged receiving** from us; advanced ONLY on changelog ack (and snapshot ack), never on the optimistic send |
| `last_sync_at` | ISO timestamp of the most recent successful cursor update |
| `sync_errors` | Count of consecutive sync failures for this peer |

`last_confirmed` is the sole authority for which rows a delegation range-pointer may cover: a row is coverable only if its latest `change_log` HLC ≤ `last_confirmed`. `getConfirmedSyncWatermark(db, peer)` (exported from `@bound/sync`) reads `last_confirmed`, defaulting to `HLC_ZERO` (cold start ⇒ all context segments inline ⇒ safe). See the segmented delegation wire format in `docs/design/agent-system.md`.

#### `getPeerCursor(db, peerSiteId): SyncState | null`

Returns the full `SyncState` row for a peer, or `null` if none exists.

#### `updatePeerCursor(db, peerSiteId, updates): void`

Upserts `sync_state` for the given peer. Accepted fields in `updates` are `last_received`, `last_sent`, `last_confirmed`, and `sync_errors`. `last_sync_at` is always set to the current time. On insert, omitted HLC fields default to `HLC_ZERO` and omitted `sync_errors` defaults to `0`.

```typescript
updatePeerCursor(db, hubSiteId, { last_sent: outbound.source_hlc_end });
updatePeerCursor(db, hubSiteId, { last_received: newLastReceivedHlc });
updatePeerCursor(db, hubSiteId, { last_confirmed: ackCursor }); // only on changelog/snapshot ack
```

#### `resetSyncErrors(db, peerSiteId): void`

Sets `sync_errors` to `0` for the given peer. Called after a successful exchange with that peer.

#### `incrementSyncErrors(db, peerSiteId): void`

Atomically increments `sync_errors` by 1, inserting the row first if it does not exist.

#### `getMinConfirmedHlc(db): string`

Returns `MIN(last_received)` across all rows in `sync_state`, or `HLC_ZERO` if the table is empty. Used by the pruning logic to determine the lowest HLC that every peer has confirmed receiving — entries at or below this threshold are safe to delete.

---

## WebSocket Sync Protocol

**Sources:** `packages/sync/src/ws-client.ts`, `packages/sync/src/ws-server.ts`, `packages/sync/src/ws-transport.ts`

### `WsSyncClient`

`WsSyncClient` manages the persistent WebSocket connection from a spoke to its hub.

```typescript
const client = new WsSyncClient({
  hubUrl,         // e.g. "https://polaris.example.com"
  privateKey,
  siteId,
  keyManager,
  hubSiteId,
  wsTransport,    // optional: WsTransport instance for dispatching received frames
  logger,
  reconnectMaxInterval,  // seconds, default 60
  backpressureLimit,     // bytes, default 2097152 (2 MB)
});

await client.connect();
```

On `connect()`, the client:

1. Derives the WebSocket URL from `hubUrl` by rewriting `https://` → `wss://` (or `http://` → `ws://`) and replacing the path with `/sync/ws`.
2. Calls `signRequest(privateKey, siteId, "GET", "/sync/ws", "")` to build the signed upgrade headers.
3. Retrieves the per-peer XChaCha20-Poly1305 symmetric key from the `KeyManager` using the hub's site ID.
4. Opens the WebSocket with the signed headers.
5. On `open`, registers the hub as a peer in the `WsTransport` and drains any pending changelog and relay-outbox entries accumulated while disconnected.

**Reconnection:** After any disconnect (close or error), the client reconnects using exponential backoff with 0–25% jitter, starting at 1 second and doubling until `reconnectMaxInterval` (default 60 s). `close()` marks the client as stopped and cancels any pending reconnect timer.

**Backpressure:** `send()` checks `ws.bufferedAmount` against `backpressureLimit` before writing. If the limit is exceeded the client marks itself as `pressured` and returns `false` so callers can shed load. Each liveness tick clears a stale latch, re-drives the durable-work spool, and calls `WsTransport.resumeChangelogDrain(hub)` whenever the socket accepts writes.

### Hub Upgrade

On the server side, the sync listener mounts a WebSocket upgrade handler at `/sync/ws`. For each upgrade request it calls:

**`authenticateWsUpgrade(request, keyring, keyManager, logger)`**

1. Verifies the signed headers with `verifyRequest` (method `"GET"`, path `"/sync/ws"`, empty body).
2. Maps the signature error code to an HTTP status:

   | Error code | Status |
   |---|---|
   | `unknown_site` | `403 Forbidden` |
   | `invalid_signature` | `401 Unauthorized` |
   | `stale_timestamp` | `408 Request Timeout` |

3. Looks up the per-peer symmetric key and fingerprint via `KeyManager`. Missing entries fail with `403`.
4. Returns a `WsConnectionData` record containing `{ siteId, symmetricKey, fingerprint, sendState }` which Bun attaches to the upgraded socket as `ws.data`.

The `WsConnectionManager` tracks one connection per `siteId`; a fresh upgrade from the same site closes the prior connection with code `1008` ("Duplicate connection").

On `mlkem1024-mldsa87`, `handleUpgrade` skips `authenticateWsUpgrade` and upgrades the socket in a `pending` phase. The socket is not registered with `WsConnectionManager` or `WsTransport` until its `handshake_init` verifies, so only an authenticated reconnect can trigger the `1008` replacement above. At most `maxPendingHandshakes` (default 64) sockets may be unauthenticated at once; a socket opened past the cap closes `1013` before any frame is read. Verification order: suite id (mismatch closes `4001` before any signature work), addressed hub site id (an INIT signed for a different hub closes `4004`, so a captured INIT cannot be replayed to another hub or across a restart), timestamp within ±5 minutes, client-nonce replay cache, keyring `ml-dsa-87` key, ML-DSA-87 signature; any other failure closes `4003`. A socket that does not authenticate within `ws.handshake_timeout_ms` closes `4008`. On success the hub encapsulates to the spoke's ephemeral ML-KEM-1024 key, derives the session key with HKDF-SHA512 over the transcript, sends `handshake_response` signed over the full transcript with a key-confirmation tag, and only then registers the peer and starts seeding and drains. The spoke verifies the hub's signature against the hub's keyring key, decapsulates, derives the same key, checks the key confirmation, and queues any frames that arrive before it finishes.

**Pre-shared keys.** `KeyManager.setPsks()` holds an optional 32-byte key per peer: on the hub, every `psk.json` `peers.<site_id>` entry; on a spoke, `data/host.psk` under the hub's site id (`buildPskMap` / `loadLocalPsk` in `packages/sync/src/psk.ts`). A configured key is appended to the ML-KEM shared secret as HKDF input (`ss || psk`). When the two sides disagree, the spoke's key-confirmation check fails as `psk_mismatch`: it closes `4009`, increments `sync_state.sync_errors`, and exposes the reason as `WsSyncClient.lastHandshakeError`. SIGHUP re-resolves the key set; `setPsks` returns the peers whose key changed, and the hub closes their sessions with `4010` (the spoke force-reconnects when its own key changes). The wire format is in the sync-encryption spec §5.6.

### `WsTransport`

`WsTransport` is the event-driven replication engine. A single instance handles all peers on one process.

```typescript
const transport = new WsTransport({
  db,
  siteId,
  eventBus,
  logger,
  isHub: true,  // true on the hub, false on a spoke
});
transport.start();
```

On `start()`, `WsTransport` registers listeners for two event bus events:

- `changelog:written` — fired whenever the local `change_log` table gains a row. The handler loads the full entry and hands it to a `MicrotaskCoalescer` that batches entries arriving in the same microtask, then flushes each batch as a `changelog_push` frame to every connected peer (with echo suppression).
- `durable_work:written` — fired whenever a peer-targeted `durable_work` row is inserted. The handler resolves the row's next hop and begins a `spool_transfer` toward it (spoke → hub, or hub → the spoke that routes to the final destination). A row targeted at the `LOCAL_WORK_TARGET` sentinel is consumed in-process and never transferred.

### `drainChangelog(peerSiteId)` / `drainDurableWorkSpool(peerSiteId, reason)`

Called when a peer connects or reconnects. `drainChangelog` queries `change_log WHERE hlc > last_sent AND site_id != peerSiteId`, batches the results in chunks of 100, and sends each as a `changelog_push` frame, updating `last_sent` after each successful batch and emitting a final `drain_complete` frame. A refused `changelog_push` frame — live or drained — marks the peer as having an unsent range after `last_sent`. Until a drain completes, live pushes to that peer are held back, so no later entry reaches the receiver ahead of the refused range, and `changelog_ack` cursors are clamped to `last_sent`, so `last_confirmed` never covers an undelivered row. `resumeChangelogDrain(peerSiteId)` re-runs the drain for a marked peer and is a no-op otherwise. The hub calls it from Bun's `drain` event and, when `ws.send` throws (nothing was queued, so no `drain` event follows), from a per-connection retry timer (`sendRetryMs`, default 1 s) that the throw arms while latching the connection `pressured`; closing the connection cancels the timer. The client calls it from its liveness tick. `drainDurableWorkSpool` carries relay reconnect recovery: it re-sends any `durable_work` rows already `transferring` whose next hop is this peer (retaining their transfer token), then begins transfers for pending peer-targeted rows whose next hop is this peer, batched 100 per frame. It runs on both spokes and hubs — the push-on-write path only covers rows written while connected, so reconnect must drain what accumulated while the link was dark.


### Consistency exchange and table digests

A spoke's periodic backfill asks the hub for a state-aware advertisement of every synced table (`consistency_request` → paginated `consistency_response` frames carrying `pks` plus per-row `entries` of `{pk, hash, modified_at}`). The spoke diffs that advertisement against its own rows, pushes local-only and locally-newer rows as fabricated change-log entries, and pulls the rest with `row_pull_request`. Both sides apply the same syncable-row filter (`syncableWhereClause`, which drops `messages.role = 'system'`), and row hashes come from the `row_state_hashes` cache, which write triggers invalidate per row.

Unchanged tables short-circuit on a per-table state digest. `computeTableStateDigest(db, table)` in `@bound/core` walks the eligible rows in primary-key order, resolves each row's state hash through the cache (hashing full rows only on a miss, which it writes back), and returns `v1:<sha256 hex>` over the `(pk, hash)` pairs. Two tables digest equal exactly when the row comparison would find no drift: `modified_at` is outside the row hash, while soft-delete flags, tier and value changes, and added or removed rows all change it.

- The spoke sends `table_digests: { [table]: digest }` on `consistency_request`. A table whose digest it cannot compute is left out.
- For each table it starts from the beginning, the hub compares the spoke's digest with its own. On a match it sends a single frame with `digest_match: true`, its own `digest`, the row `count`, and empty `pks`/`entries`, then moves to the next table. On a mismatch, or when the digest is absent or malformed, it streams that table's rows as before. A table resumed mid-stream through `resume_table_index`/`resume_offset` keeps streaming rows; pagination and resume cursors are unchanged.
- The spoke accepts a `digest_match` frame only when its `digest` equals the one the spoke sent for that table, and it never diffs a digest-matched table. A match it cannot verify skips that table for the cycle, so an empty advertisement never makes every local row look local-only.
- Both fields are optional. A hub that predates digests ignores `table_digests` and streams every table. A spoke that predates them sends none and gets the full stream. Either pairing converges through the row-level path.

#### Bucketed table digests

A whole-table digest flips on any write to the table, and `messages` and `turns` take writes on every turn, so busy tables split into fixed digest buckets and stream only the buckets that differ.

- **Bucket function.** Each row of a `CONSISTENCY_TABLES` table belongs to one of `TABLE_DIGEST_BUCKET_COUNT` (64) buckets, computed from its primary key as a polynomial over the Unicode code points of the key's last four characters, mod 64 (`packages/core/src/row-buckets.ts`). The same function exists as a SQLite expression (`bucketSqlExpression`) and in TypeScript (`computePkBucket`), and the two agree for every string. Hashing the key tail instead of bucketing by key range is deliberate: `messages.id` and `turns.id` are random v4 UUIDs, so a range split would not keep appends local either. A one-row change dirties exactly one bucket; k concurrent writes dirty about min(k, 64).
- **Storage.** Every consistency table carries a local expression index `idx_<table>_digest_bucket` on `(bucket expr, pk)`, so a bucket's rows are read without a table scan. `row_state_hashes.bucket` records each cached row's bucket under the `(table_name, bucket, pk)` index. The local-only `table_bucket_digests` table caches one `b1:<sha256 hex>` digest and row count per `(table, bucket)`. A bucket digest hashes the same `(pk, row state hash)` lines as the v1 digest, limited to that bucket's syncable rows in primary-key order, so it applies the same `syncableRowPredicate` as `getBackfillableEntriesSorted`.
- **Invalidation.** `tbd_inv_<table>_<op>` triggers delete the affected bucket's cache row on every insert, update (old and new key), and delete, raw SQL included. `computeTableBucketDigests` reuses a cached bucket in O(1) and rebuilds a missing one from its rows inside one IMMEDIATE transaction. A cached digest older than `BUCKET_DIGEST_MAX_AGE_MS` (one hour) is rebuilt regardless, so a missed invalidation hides drift for at most that long.
- **Request.** The spoke sends `table_bucket_digests: { [table]: string[64] }`. It also sends the v1 `table_digests` until a response on the current connection proves the hub understands buckets (a `bucket_scope` frame or a `bt1:` match), and for any table whose bucket digests it cannot compute. A reconnect starts that negotiation over.
- **Response.** At the start of a table with well-formed bucket digests, the hub compares all 64. If every bucket matches, it answers with one `digest_match` frame whose `digest` is the `bt1:` summary (SHA-256 over the 64 bucket digests), which the spoke verifies against what it sent. Otherwise it streams only the mismatched buckets' rows, ordered by `(bucket, pk)`, and every frame of that table carries `bucket_scope` (the ascending mismatched bucket list). A missing, malformed, or locally uncomputable bucket list falls back to the v1 digest and then to the full table stream.
- **Diff.** The spoke trusts a `bucket_scope` only for a table it sent bucket digests for, and only in canonical form. It then diffs the advertisement against its own rows in the same buckets (`getBackfillableEntriesSorted(db, table, scope)`). An unverifiable scope, or a scope that changes mid-table, skips the table for the cycle.
- **Resume.** A cursor inside a bucket-scoped table keeps its scope. On reconnect the spoke sends `resume_bucket_scope` with `resume_table_index`/`resume_offset`, and the hub resumes at that offset in the same `(bucket, pk)` order.

A warm, converged cluster therefore exchanges one small frame per synced table and no per-row frames, and a table with a few fresh writes streams only the buckets those writes landed in. Telemetry makes regressions visible: `sync.consistency` records `consistency.digest_sent_count`, `consistency.digest_match_count`, and `consistency.row_advertisement_count`; `sync.consistency.serve` records `consistency.serve.digest_match_count`, `consistency.serve.digest_mismatch_count`, `consistency.serve.digest_duration_ms`, and the digest pass's own `consistency.serve.digest_cache_hit_count`/`digest_cache_miss_count`, next to the existing row and backpressure counters. A bucket comparison counts as one digest match or mismatch per table.

---

## WebSocket Frames

**Source:** `packages/sync/src/ws-frames.ts`

All sync traffic after the upgrade flows as binary WebSocket frames. Every frame is encrypted with XChaCha20-Poly1305 using the per-peer symmetric key derived by `KeyManager` during the upgrade.

### Frame Layout

```
[1 byte type][24 bytes nonce][N bytes ciphertext (includes 16-byte Poly1305 tag)]
```

The plaintext is UTF-8 encoded JSON. Minimum valid frame size is 41 bytes (1 + 24 + 16). `encodeFrame` / `decodeFrame` perform the encryption, decryption, and payload-shape validation.

### Message Types

| Byte | Name | Direction | Purpose |
|------|------|-----------|---------|
| `0x01` | `CHANGELOG_PUSH` | both | Batch of change log entries the sender wants the receiver to apply. |
| `0x02` | `CHANGELOG_ACK` | both | Confirms the highest HLC the receiver has applied. |
| `0x03` | `RELAY_SEND` | legacy | Legacy wire-compat only. Once carried relay outbox entries for the hub to route; after the release-N+1 legacy-relay demolition the receiver warns and drops it. Kept solely so a stale release-N peer that still emits it is not connection-flapped. |
| `0x04` | `RELAY_DELIVER` | legacy | Legacy wire-compat only. Once carried relay inbox entries to a spoke; now warn-and-drop on receipt, kept only for stale-peer compatibility. |
| `0x05` | `RELAY_ACK` | legacy | Legacy wire-compat only. Once acknowledged delivery of relay entries by ID; now warn-and-drop on receipt, kept only for stale-peer compatibility. |
| `0x06` | `DRAIN_REQUEST` | legacy | Legacy wire-compat only. Once requested a peer drain missed relay entries on reconnect; now warn-and-drop, kept only for stale-peer compatibility. |
| `0x07` | `DRAIN_COMPLETE` | sender → peer | Sent after a reconnect changelog drain completes successfully (see `drainChangelog`), signalling the peer that catch-up is done. Payload is `{ success: boolean }`. Active, not legacy. |
| `0x40` | `SPOOL_TRANSFER` | sender → peer | Durable-work transfer: peer-targeted `durable_work` rows shipped to the target's spool for its durable-work relay lane to claim and dispatch. The active replacement for `RELAY_SEND`/`RELAY_DELIVER`. |
| `0x41` | `SPOOL_TRANSFER_ACK` | peer → sender | Token-fenced acknowledgement of a `SPOOL_TRANSFER`: confirms the receiver durably accepted the shipped generation so the sender retires only the rows it shipped (R-DW10). |
| `0xff` | `ERROR` | either | Advisory error payload. |

### `CHANGELOG_PUSH`

```typescript
type ChangelogPushPayload = {
  entries: Array<{
    hlc: string;
    table_name: string;
    row_id: string;
    site_id: string;
    timestamp: string;
    row_data: Record<string, unknown>;
  }>;
};
```

On receipt, `WsTransport.handleChangelogPush` calls `replayEvents(db, entries)` to apply each entry through the appropriate reducer, updates `last_received` to the highest HLC in the batch, and sends a `CHANGELOG_ACK` back.

### `CHANGELOG_ACK`

```typescript
type ChangelogAckPayload = { cursor: string };  // HLC
```

On receipt, `WsTransport.handleChangelogAck` advances `sync_state.last_sent` for the acknowledging peer to `cursor`, and also advances `sync_state.last_confirmed` to `cursor` — `last_confirmed` is advanced ONLY here (and on snapshot ack), never on the optimistic send (`docs/design/specs/2026-06-29-unified-delegation.md`, R-UD7).

### `RELAY_SEND` / `RELAY_DELIVER` / `RELAY_ACK`

The relay frame family remains decodable. Hosts own no relay tables and route no relay payloads: a received `RELAY_SEND` is logged and dropped without acknowledgement, and the connection stays open while the sender refreshes its work-spool capability view. Cross-host work uses `SPOOL_TRANSFER` / `SPOOL_TRANSFER_ACK`, and local loopback uses the `LOCAL_WORK_TARGET` durable-work sentinel.

### `DRAIN_COMPLETE`

Sent by the sender after a reconnect drain finishes successfully, allowing the peer to know the catch-up is complete. Payload is `{ success: boolean }`.

### Wiring the WebSocket Handler

```typescript
import { createWsHandlers, WsConnectionManager } from "@bound/sync";

const { websocket, handleUpgrade } = createWsHandlers({
  connectionManager: new WsConnectionManager(),
  keyring,
  keyManager,
  wsTransport,
  logger,
});

Bun.serve({
  port,
  fetch(req, server) {
    if (new URL(req.url).pathname === "/sync/ws") {
      return handleUpgrade(req, server);
    }
    // ...
  },
  websocket,
});
```

---

## Change Log Pruning

**Source:** `packages/sync/src/pruning.ts`

The `change_log` table grows indefinitely unless pruned. The pruning strategy depends on whether the instance has any peers.

### `determinePruningMode(db): "multi-host" | "single-host"`

Checks whether `sync_state` contains any rows:

- **No rows** — returns `"single-host"`. The instance has no known peers, but the change log is still retained (capped) so it remains available if multi-host sync is enabled later.
- **One or more rows** — returns `"multi-host"`. Entries must be retained until all peers have confirmed receipt.

### `pruneChangeLog(db, mode, logger?): { deleted: number }`

Deletes change log entries according to the mode.

**Single-host mode:** Retains the most recent `100_000` entries and deletes anything older. If the table holds fewer than the cap, no rows are deleted.

```typescript
pruneChangeLog(db, "single-host", logger);
// Older change_log rows removed once the 100k cap is exceeded
```

**Multi-host mode:** Calls `getMinConfirmedHlc` to find the lowest `last_received` HLC across all peers. Deletes entries with `hlc <= minHlc`. If `minHlc` is `HLC_ZERO` (no peer has acknowledged anything yet), no rows are deleted.

```typescript
pruneChangeLog(db, "multi-host", logger);
// Only entries confirmed by every peer are removed
```

Returns `{ deleted: N }` where `N` is the number of rows removed.

### `startPruningLoop(db, intervalMs, logger?): { stop: () => void }`

Starts a `setInterval`-based loop. Each tick:

1. Calls `determinePruningMode` and `pruneChangeLog`. Single-host mode keeps the newest 100,000 `change_log` entries; multi-host mode deletes entries at or below `getMinConfirmedHlc`.
2. Prunes `relay_cycles` rows older than 30 days (`pruneRelayCycles`).
3. Deletes `durable_work` rows consumed more than one hour ago (`pruneConsumedDurableWork`).
4. Deletes `durable_work` dead letters past their `expires_at` (`pruneExpiredDeadLetters`; dead-letter writers stamp `dead_lettered_at + 7d`). Pending rows are never age-pruned; `workspool purge` handles pending residue.
5. Runs `runIncrementalVacuum` (`PRAGMA incremental_vacuum(8192)`, 32 MB per cycle at 4 KB pages).

At startup, `drainFreelistOnStartup` drains the whole freelist when it holds 1,000 or more pages.

```typescript
const pruner = startPruningLoop(db, 60_000, logger); // prune every minute

// During shutdown:
pruner.stop();
```

Pruning failures are non-fatal and the fixed interval is sufficient; no backoff is applied.

### Safety Invariant

The combination of `getMinConfirmedHlc` (taking the minimum across all peers) and the `CHANGELOG_ACK` mechanism ensures that an entry is only deleted after every registered peer has sent an acknowledgement for an HLC at or above that entry's `hlc`. A peer that falls behind — for example due to an extended outage — will hold the minimum at a low value and effectively block pruning until it catches up.

---

## Relay Transport

Directed work is local durable-work spool state, not changelog state. `durable_work` holds peer-targeted requests and responses; `relay_cycles` remains local telemetry. The transport transfers peer-targeted work with `SPOOL_TRANSFER` / `SPOOL_TRANSFER_ACK`; the receiver claims request kinds in its relay lane. Response kinds remain pending durable rows for the requester's awaiter and never enter `executeImmediate()`.

Every peer hop must advertise work-spool capability. A non-advertising target or hub hop is a typed routing error. A self-targeted request uses `LOCAL_WORK_TARGET` and is consumed in-process, never transferred. Deterministic `(kind, idempotency_key)` fences duplicate transfers; awaiters token-claim, deliver, then ack durable response rows.

`RELAY_SEND`, `RELAY_DELIVER`, and `RELAY_ACK` stay in the frame codec for wire compatibility only. A received `RELAY_SEND` frame is logged and dropped; the socket stays open and no legacy routing runs.

### Relay Kinds

Request and response kinds retain their registry dispatch roles. Requests are claimed by the durable relay lane; responses (`result`, `error`, `stream_chunk`, `stream_end`, `client_result`, and `status_forward`) are consumed by the requester awaiter.
