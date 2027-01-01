# RFC: Replicated Credential Store

**Supplements:** `2026-03-20-base.md` §7.6, §8.4; `2026-04-03-sync-encryption.md`; `2026-04-15-ws-sync-transport.md`; `2026-08-31-durable-work-consolidation.md`; `2026-09-21-mcp-oauth.md`
**Date:** 2026-12-07
**Status:** Draft

---

## 1. Problem Statement

### 1.1 Motivation

Bound replicates conversation history, semantic memory, tasks, files, skills, and cluster configuration across every host in a cluster, yet application secrets remain trapped on individual hosts. An operator who adds an authenticated remote MCP server, configures a platform bot token for failover, or deploys shared web-UI authentication must manually copy environment variables and config files onto every host. When a host rotates a token or an operator updates a key, every other node drifts until manually updated.

This gap blocks cluster-wide configuration of authenticated integrations. Remote HTTP MCP servers registered in cluster configuration (#492) cannot carry static `Authorization` headers or confidential OAuth `client_secret` values without exposing them in plaintext inside the replicated database. BMS-jailed local MCP servers (#467) have no replicated mechanism to receive orchestrator-injected API keys. Shared web-UI OAuth login (#21) requires identical signing secrets and client credentials on every host serving the web router. Meanwhile, `webhooks.secret` sits in plaintext inside the synced SQLite database, readable through the agent's read-only `query` tool in tension with the agent-isolation boundary of `2026-03-20-base.md` (R-W4).

For OAuth-backed credentials, naive replication is worse than no replication. OAuth 2.1 authorization servers issue single-use rotating refresh tokens and revoke the entire grant family (`invalid_grant`) if an older refresh token is replayed. Replicating an OAuth bundle to multiple hosts without coordinating refresh causes concurrent expiry races that destroy the grant cluster-wide.

### 1.2 Context / Domain Framing

Every host in a Bound cluster belongs to a single operator's trusted computing base. Hosts authenticate to peers over `/sync/ws` using ML-DSA-87 identity keys declared in `keyring.json` and establish per-connection XChaCha20-Poly1305 session keys via ML-KEM-1024 plus an optional pre-shared key (`2026-04-03-sync-encryption.md`). Synced tables replicate through the `change_log` outbox, initial snapshot seeding, and periodic consistency backfill (`2026-04-15-ws-sync-transport.md`). Directed inter-host requests travel through the `durable_work` spool (`2026-08-31-durable-work-consolidation.md`).

The sync data layer is already symmetric at the merge level; single-hub constraints exist only in the transport star (spokes dial one hub and the hub fans frames out to its connected peers) and in star-topology liveness observation. Introducing a new single-hub authority for vault keys adds an unnecessary barrier to future multi-hub support.

The agent executes inside an isolation boundary (`2026-03-20-base.md` R-W4): it observes system capabilities and has read-only SQL access to the SQLite database via the `query` tool, while operator configuration files, host identity keys, and raw credentials remain outside its reach.

### 1.3 Design Tension

Three desirable properties pull against each other:

1. **Cluster-wide availability with zero manual key mirroring.** Any host in the cluster needs to use a registered credential—reading an API key, injecting an HTTP header, or attaching an OAuth access token—without an operator copying secret files to each machine and without a relay hop on every normal request.
2. **Strict agent and database-at-rest isolation.** Because the SQLite database is directly queryable by the agent and routinely backed up or copied, no plaintext secret may enter a synced table, `change_log` entry, snapshot frame, or log line.
3. **Single-writer OAuth refresh safety.** Static secrets are read-mostly and tolerate eventual consistency. Rotating OAuth refresh tokens are single-use state machines: two hosts refreshing concurrently or an older replica overwriting a newer refresh token via timestamp-based LWW permanently revokes the grant.

### 1.4 Scope Boundaries

This RFC defines the encrypted, replicated `credentials` table, symmetric CRDT vault-key ring synchronization over the authenticated sync channel, key rotation and pruning, generation-monotonic conflict resolution, and single-owner OAuth refresh coordination with proactive refresh and hub-mediated failover.

This RFC does not cover:

- **Full-database encryption at rest** (such as SQLCipher for conversation history or memory). Only the `credentials` payload is envelope-encrypted.
- **Sync transport credentials.** Host ML-DSA-87 identity keys (`keyring.json`) and per-peer pre-shared keys bootstrap the sync channel itself and remain out-of-band host-local files per `2026-04-03-sync-encryption.md` (R-SE24, R-SE31).
- **End-to-end spoke-to-spoke encryption opaque to the hub.** The hub participates in the same operator trust domain and holds the cluster vault key ring so it can serve credentials, run proactive refreshes, and host connectors.
- **Consensus-backed failover during hub outages.** In Bound's star topology, spokes observe peer liveness only through the hub; automatic ownership failover therefore runs only on the hub for dead spokes, never across spokes during a hub outage.
- **Migrating host-local model provider backends** (`model_backends.json` API keys and AWS credentials). Model backends remain host-local (`2026-11-21-model-routing.md`), though the credential store reserves a `provider` scope for future opt-in adoption.
- **Sandbox network header injection.** The `network` config section has no header transforms (`2026-03-20-base.md` R-S1), so it references no `credentials` entry.
- **Re-keying `webhooks.secret`.** Webhook secret storage is out of scope for this RFC (§3.4).

### 1.5 Design Tenets

This RFC is governed by four tenets. Each is a directional tradeoff that stands on its own; they are not ranked. Where two tenets pull in opposite directions for a specific decision, the decision and its reasoning are captured in §7.

**Zero-plaintext database state even over operational inspectability.** Plaintext secrets never touch SQLite, `change_log`, or snapshots—even for operators inspecting the database with standard SQL tools. Envelope encryption under an out-of-band key adds key-custody failure modes and eliminates ad-hoc SQL debugging of secret values, in exchange for guaranteeing that database copies, WAL files, and agent SQL queries never expose plaintext credentials.

**Symmetric peer-to-peer key convergence over minimal spoke blast radius.** Every keyring-authenticated peer synchronizes the cluster vault key ring automatically over `/sync/ws` as a hub-agnostic semilattice and decrypts static secrets and unexpired OAuth access tokens locally. Holding the vault key ring on every spoke widens the impact of a compromised spoke compared to a hub-only secret broker or per-host manual key provisioning, in exchange for zero-latency local reads, offline token use while access tokens remain valid, zero manual key copying on join or hub drain, and zero new single-hub authority constraints.

**Single-writer refresh safety over availability during hub outage.** Only one designated host (`refresh_owner`, defaulting to the hub) exchanges a rotating OAuth refresh token at the upstream authorization server. Non-owner hosts incur one relay hop when a token is expired or rejected rather than refreshing locally, and spokes do not self-promote or reassign ownership while the hub is offline. This sacrifices refresh availability during a hub outage to eliminate concurrent refresh-token revocation under normal operation and hub disconnects.

**Explicit generation monotonicity over generic LWW simplicity.** Credential rows resolve conflicts by an explicit integer `generation` counter across every sync ingress path (replay, snapshot seeding, and consistency backfill) rather than reusing the generic timestamp-based LWW reducer. Adding a dedicated reducer mode increases sync-layer surface area, in exchange for preventing clock skew or delayed frames from regressing a rotated OAuth refresh token.

---

## 2. Proposal

### 2.1 Summary

The system introduces a synced `credentials` table whose secret payloads are envelope-encrypted with XChaCha20-Poly1305 under a symmetric, CRDT-merged ring of 256-bit vault keys stored outside SQLite in `<data_dir>/vault.key` (mode `0600`). Each vault key carries a random 128-bit `key_id` and transitions monotonically from `active` to `pruned` (tombstone-wins), synchronized between any connected authenticated peers over the encrypted `/sync/ws` session via a single symmetric `VAULT_KEY_SYNC` (`0x50`) frame riding the existing transport fan-out. Any host can rotate or prune keys without a single-hub key authority, and sync-layer crypto migrations (`ml-dsa-87`, PSKs, `boundctl drain`) leave `vault.key` untouched. Static credentials (`secret`, `header_map`, `oauth_client`) decrypt locally on any host, while rotating OAuth credentials (`oauth_bundle`) serialize all mutations and upstream refreshes through a single `refresh_owner` host using the `durable_work` `credential_refresh` and `credential_mutate` kinds, proactive background refresh, hub-mediated failover for dead spokes, and a monotonic `generation` counter enforced across every sync apply path.

### 2.2 What This Changes

| Target | Change |
|---|---|
| `2026-03-20-base.md` (§7.6, R-W4, R-W7) | Amends R-W7 to permit envelope-encrypted application credentials in the synced `credentials` table while keeping host identity keys, PSKs, and `vault.key` strictly non-replicated; strengthens R-W4 by blocking agent `query` reads of `credentials` ciphertext/nonce, `change_log`, `durable_work`, and `webhooks.secret`, and denying `vault.key` reads in `boundless` `strict` sandboxes and file tools. |
| `2026-04-15-ws-sync-transport.md` | Adds the symmetric `VAULT_KEY_SYNC` (`0x50`) encrypted WebSocket frame riding the existing peer-link fan-out; appends `credentials` to the synced-table registry, snapshot order, and consistency-digest set; adds a generation-monotonic reducer applied across replay, snapshot seeding, and consistency backfill. |
| `2026-08-31-durable-work-consolidation.md` | Adds the `credential_refresh` and `credential_mutate` durable-work kinds and their response payloads for routing OAuth refreshes and owner-serialized mutations to `refresh_owner`. |
| `2026-09-21-mcp-oauth.md` (R-MO4, R-MO5, R-MO24) | Extends OAuth custody so cluster-registered MCP servers store `oauth_client` and `oauth_bundle` entries in `credentials` with `owning_site_id = refresh_owner` on `mcp_auth_challenges`, while host-local `mcp.json` servers retain per-host `config/mcp-auth.json` custody. |
| `@bound/shared` | Registers `credentials` in the synced-table schema and reducer map with the `credential-generation` reducer mode, adds `credential_refresh` and `credential_mutate` to the durable-work kind union, and defines credential metadata, payload, and vault-key ring schemas. |
| `@bound/core` | Adds the `credentials` STRICT table, `hosts.credentials_capable`, repository finders, and the envelope encryption/decryption and CRDT `vault.key` file contract. |
| `@bound/sync` | Implements the `VAULT_KEY_SYNC` frame codec, semilattice merge and peer fan-out, post-reconnect `credentials` catch-up state, and the generation-monotonic reducer across replay, snapshot apply, and consistency backfill. |
| `@bound/agent` | Enforces `query` tool read restrictions, handles `credential_refresh` and `credential_mutate` in the relay processor, and provides a vault-backed OAuth token-store adapter for cluster-scoped credentials. |
| `@bound/less` | Adds `<data_dir>/vault.key` (alongside host identity keys and PSKs) to the `strict` sandbox profile's read-deny list across both file tools and OS command sandboxes. |
| `@bound/web` | Exposes write-only `/api/credentials` CRUD, owner-reassignment, key-rotation, and key-pruning endpoints (web router only) and a credentials management surface in the web UI. |
| `@bound/cli` | Adds `boundctl credential` subcommands (`list`, `set`, `delete`, `set-owner`, `rotate-key`, `prune-keys`), initializes the vault key ring and proactive refresh loop on daemon startup, and checks vault readiness in `bound doctor`. |

### 2.3 Behavioral Overview

**Symmetric CRDT vault key ring.** `<data_dir>/vault.key` holds a map of random 128-bit `key_id` entries (`vk_<32 hex>`), each either `active` (carrying 32 random key bytes and `created_at`) or `pruned` (carrying `created_at` and `pruned_at`, with key bytes removed). Every host deterministically selects the `active` entry with the lexicographically greatest `(created_at, key_id)` as its sealing key. Merging two rings is a pure join semilattice: unknown entries are adopted, byte-identical active entries keep the earlier `created_at`, and `pruned` always wins over `active` so retired keys never resurrect. A standalone host or hub mints an initial key when starting with an empty ring and zero live credentials; a spoke configured with a hub starts with an empty ring and adopts the cluster ring on its first `VAULT_KEY_SYNC` exchange. Because key IDs are random and merges are symmetric, any host can run `rotate-key` or `prune-keys` and gossip the updated ring over `VAULT_KEY_SYNC`, and hub migration (`boundctl drain`) or sync crypto suite cutovers require zero vault-key changes.

**Envelope encryption and write-only operator surfaces.** Every live credential write seals the JSON payload with XChaCha20-Poly1305 using a fresh 24-byte nonce and Associated Data binding `(id, kind, scope_type, scope_id, key_id, generation)`, then writes ciphertext and non-secret metadata through the `change_log` outbox. Any host holding the required `key_id` decrypts static secrets (`secret`, `header_map`, `oauth_client`) and unexpired `oauth_bundle` access tokens locally from its SQLite replica with zero network hops. Operator APIs, `boundctl credential list`, and the web UI return metadata only and never return decrypted secrets. Deleting a credential zeroes `ciphertext`, `nonce`, and `key_id`, increments `generation`, and sets `deleted = 1` on the live row.

**Coordinated OAuth refresh and serialized writes.** Every `oauth_bundle` row names one `refresh_owner` (`site_id`, defaulting to the hub when present, otherwise the authorizing host). Every mutation to a live `oauth_bundle`—reactive refresh, proactive refresh, key-rotation re-seal, operator update, deletion, and `set-owner`—serializes through `refresh_owner`'s per-credential single-flight gate so two writers never race on `generation + 1`. `refresh_owner` runs a proactive sweep every 30 seconds (gated on post-reconnect `credentials` catch-up for spokes) to refresh tokens before expiry. When a non-owner host needs a refresh for an expired token or an upstream `401`, it dispatches `credential_refresh` to `refresh_owner` (or to the hub if a spoke `refresh_owner` is stale/unreachable), which executes at most one token-endpoint POST, persists `generation + 1` through the outbox, and returns the full sealed row so the requester applies it locally without waiting for asynchronous changelog delivery. If a spoke `refresh_owner` goes offline past 300 seconds, the hub adopts ownership and refreshes; if the hub itself is offline, spokes do not self-promote and continue using unexpired access tokens locally until the hub returns.

---

## 3. Requirements (EARS Format)

Requirements use the prefix `R-CS` (Credential Store). Numbering is contiguous and independent. Throughout these requirements, a host is **online** when its `hosts` row exists (`deleted = 0`) and `now - hosts.modified_at <= REFRESH_OWNER_FAILOVER_MS` (`300000` ms), and **stale** otherwise.

### 3.1 Ubiquitous

**R-CS1.** The system shall store all replicated credential payloads exclusively as XChaCha20-Poly1305 ciphertext in the `credentials` table. Plaintext secret material shall never be written to any SQLite table, `change_log.row_data`, `durable_work.payload`, snapshot frame, consistency digest, log line, or diagnostic output.

**R-CS2.** Every write that creates or updates a live (`deleted = 0`) `credentials` row shall seal the payload with a fresh 24-byte random nonce from a CSPRNG and Associated Data equal to the UTF-8 encoding of `"bound-cred-v1\0" || id || "\0" || kind || "\0" || scope_type || "\0" || scope_id || "\0" || key_id || "\0" || decimal(generation)`, where `decimal(...)` is the canonical base-10 ASCII encoding with no leading zeros. Decryption shall recompute this Associated Data from the row's columns and fail closed on authentication tag mismatch. Tombstone writes (`deleted = 1`, R-CS12) are exempt and carry empty `ciphertext` and `nonce`.

**R-CS3.** The system shall store the cluster vault key ring outside SQLite at `<data_dir>/vault.key` with POSIX file mode `0600` (on Windows, a non-inherited ACL granting full control to the writing account and Administrators, and read and delete to the recorded operator when the Bound service account is the writer, or to that service account when its install record names this data directory), written atomically via write-to-temp-and-rename. The file shall contain JSON `{ keys: Record<string, VaultKeyEntry> }` where each `key_id` matches `^vk_[0-9a-f]{32}$`, each `active` entry holds the base64 encoding of exactly 32 random bytes and a fixed-width ISO-8601 UTC `created_at` (`YYYY-MM-DDTHH:mm:ss.sssZ`), and each `pruned` entry holds `created_at` and `pruned_at` (both `YYYY-MM-DDTHH:mm:ss.sssZ`) with no key bytes. The active sealing key on every host shall be the `active` entry with the lexicographically greatest `(created_at, key_id)`. Only the running daemon process shall write `<data_dir>/vault.key`; CLI key-rotation and key-pruning commands shall invoke the local daemon's HTTP endpoints.

**R-CS4.** The agent's read-only `query` tool shall reject any SQL query that reads `credentials.ciphertext`, `credentials.nonce`, `webhooks.secret`, `change_log`, or `durable_work` (including unfiltered `SELECT *` against those tables), returning a permission error. Non-secret metadata columns of `credentials` remain readable when selected explicitly.

**R-CS5.** Under the `boundless` `strict` sandbox profile, both the host file tools and the OS command sandboxes (Seatbelt, bubblewrap, and Windows AppContainer lowbox) shall deny read access to `<data_dir>/vault.key`, host identity private keys, and host pre-shared keys.

**R-CS6.** All operator inspection surfaces (HTTP API, `boundctl credential list`, web UI, and `bound doctor`) shall be write-only with respect to secret values: they shall return only non-secret metadata (`id`, `kind`, `scope_type`, `scope_id`, `key_id`, `generation`, `updated_by`, `refresh_owner`, `expires_at`, `status`, `last_refreshed_at`, `last_error`, `created_at`, `modified_at`) and shall never return decrypted secret material. `/api/credentials` routes shall mount on the web router only and never on the sync router.

**R-CS7.** For every `oauth_bundle` row, the `expires_at` column shall be the canonical ISO-8601 UTC projection of the encrypted payload's `access_token_expires_at` epoch-millisecond timestamp (or `NULL` when `access_token_expires_at` is absent), written atomically whenever the row is sealed.

### 3.2 Event-Driven

**R-CS8.** When a hub or standalone host starts with no `<data_dir>/vault.key` and its local `credentials` table contains zero live rows (`deleted = 0`), the system shall generate a random `key_id` (`vk_<32 hex>`) with 32 random bytes from a CSPRNG and persist `<data_dir>/vault.key` before opening sync or web listeners. When `<data_dir>/vault.key` is absent and one or more live `credentials` rows exist, startup shall fail closed with a FATAL error.

**R-CS9.** A spoke configured with a hub shall hold a per-connection `credentials` catch-up flag initialized to incomplete at startup and immediately reset to incomplete on every `/sync/ws` disconnect, and shall not mint a local vault key on startup when `<data_dir>/vault.key` is absent. Immediately after completing the authenticated `/sync/ws` handshake on any peer link, both peers shall send a `VAULT_KEY_SYNC` frame (`0x50`) carrying their local vault key ring. If a spoke receives no `VAULT_KEY_SYNC` within `VAULT_KEY_SYNC_TIMEOUT_MS` (`10000` ms), it shall log a warning and retry on the next reconnect; if a hub receives no `VAULT_KEY_SYNC` from a connected spoke, the hub keeps the session open and takes no action. The spoke shall mark `credentials` catch-up complete for the current connection only after `VAULT_KEY_SYNC` is applied and either initial snapshot seeding completes (`SNAPSHOT_ACK`) or a `CONSISTENCY_REQUEST { tables: ["credentials"] }` exchange and any resulting row pulls complete on that connection.

**R-CS10.** When any host receives `VAULT_KEY_SYNC` on an authenticated `/sync/ws` connection, it shall merge the incoming ring into its local ring via the semilattice join:
- An unknown `key_id` shall be adopted verbatim (after validating 32-byte base64 key material for `active` entries and `YYYY-MM-DDTHH:mm:ss.sssZ` timestamps).
- When both sides hold `key_id` as `pruned`, the entry shall remain `pruned` with `created_at = min(local.created_at, incoming.created_at)` and `pruned_at = min(local.pruned_at, incoming.pruned_at)`.
- When one side holds `key_id` as `pruned` and the other as `active`, the entry shall become `pruned` (removing key bytes) with `created_at = min(local.created_at, incoming.created_at)` and the `pruned` side's `pruned_at`.
- When both sides hold `key_id` as `active` with identical key bytes, the entry shall remain `active` with `created_at = min(local.created_at, incoming.created_at)`.
- When both sides hold `key_id` as `active` with differing key bytes, the receiver shall exclude that `key_id` from the join, retain its local entry unchanged, log an ERROR, and emit one deduplicated operator advisory naming the conflicting `key_id`.

If the merge mutates the local ring, the host shall persist `<data_dir>/vault.key` atomically (`0600`) and forward `VAULT_KEY_SYNC` to all other connected peers (echo-suppressing the sender). If the merged ring differs from the incoming ring on any non-conflicted `key_id` (meaning the sender lacked entries, earlier timestamps, or prune tombstones), the host shall reply with one `VAULT_KEY_SYNC` frame to the sender so both sides converge without looping.

**R-CS11.** When an operator creates or updates a credential via `PUT /api/credentials/:id` or `boundctl credential set`:
- If no row exists for `id`, the system shall seal the validated payload under the active sealing `key_id` with `generation = 1`, `updated_by = <this host's site_id>`, `status = 'active'`, and `deleted = 0`, and write through the `change_log` outbox.
- If a tombstoned row (`deleted = 1`) exists for `id` at generation `N`, the system shall un-tombstone it by sealing with `generation = N + 1`, `deleted = 0`, and `status = 'active'` through the outbox.
- If a live static row (`secret`, `header_map`, `oauth_client`) exists for `id`, the host shall seal with `generation = local.generation + 1` locally through the outbox.
- If a live `oauth_bundle` row exists for `id`: when this host is `refresh_owner` (and caught up per R-CS9 if a spoke), it shall validate the payload and seal under R-CS2 at `generation = local.generation + 1` inside its local single-flight gate through the outbox. When this host is not `refresh_owner`, it shall seal the payload under the active sealing `key_id` with transit AAD `"bound-cred-mutate-v1\0" || id || "\0" || key_id`, dispatch `credential_mutate { action: "update_bundle", ... }` to `refresh_owner` with timeout `CREDENTIAL_MUTATE_TIMEOUT_MS` (`30000` ms), and retry once if `refresh_owner` replies `{ status: "not_owner", current_owner }`. `refresh_owner` shall verify hub catch-up if it is a spoke (returning `{ status: "transient_error", error: "owner_sync_pending" }` if not), verify it holds `key_id` as `active` (returning `{ status: "transient_error", error: "vault_key_unavailable" }` if not), decrypt under the transit AAD inside its single-flight gate, validate the payload, re-seal under R-CS2 at `generation = local.generation + 1`, commit through the outbox, and reply `{ status: "applied", row }`. Upon receiving `{ status: "applied", row }` from any `credential_mutate` call, a non-owner requester shall apply `row` locally through the generation-monotonic reducer without emitting a local `change_log` entry and emit local `changelog:written` for `tableName = "credentials"` if the row advanced. If `refresh_owner` is a stale spoke, the requester shall target the hub for R-CS22 adoption first; if the hub is unreachable, the mutation shall fail closed with `{ status: "owner_unreachable" }`.

**R-CS12.** When a credential is deleted, the system shall overwrite `ciphertext`, `nonce`, and `key_id` with `""`, increment `generation` by `1`, set `deleted = 1` and `updated_by = <this host's site_id>`, and replicate the tombstone through the `change_log` outbox. For a live `oauth_bundle`, deletion shall route through `refresh_owner`'s `credential_mutate` single-flight gate when `refresh_owner` is online, through the hub when `refresh_owner` is a stale spoke, and fail closed with `{ status: "owner_unreachable" }` when the hub is unreachable.

**R-CS13.** When an operator invokes vault-key rotation (`POST /api/credentials/rotate-key` or `boundctl credential rotate-key`) on any host with a loaded vault key ring (and caught up per R-CS9 if a spoke), the daemon shall mint a new random `key_id` (`vk_<32 hex>`) with 32 random bytes and `created_at` strictly greater than every existing entry's `created_at` (becoming the local active sealing key; concurrent rotations on two hosts converge deterministically on the greatest `(created_at, key_id)`), persist `<data_dir>/vault.key` atomically while retaining prior keys, send `VAULT_KEY_SYNC` to every connected peer, and re-seal every live `credentials` row under the active sealing key. Static rows and locally-owned `oauth_bundle` rows shall be re-sealed locally at `generation = local.generation + 1` using compare-and-swap on `generation` (re-reading and re-sealing the latest row if `generation` advanced concurrently). Remotely-owned `oauth_bundle` rows shall be re-sealed via `credential_mutate { action: "re_seal", credential_id, target_key_id }` through `refresh_owner`'s single-flight gate (or through the hub for R-CS22 adoption if `refresh_owner` is a stale spoke). If `refresh_owner` does not yet hold `target_key_id` as `active`, it shall return `{ status: "transient_error", error: "vault_key_unavailable" }`; otherwise it shall re-seal at `generation = local.generation + 1` under the active sealing key (the greater of `target_key_id` and its local active sealing key by `(created_at, key_id)`).

**R-CS13b.** When an operator invokes vault-key pruning (`POST /api/credentials/prune-keys` or `boundctl credential prune-keys`) on any host with a loaded vault key ring (and caught up per R-CS9 if a spoke), the daemon shall identify all `active` keys other than the active sealing key (or a single requested `key_id`, rejecting if it is the active sealing key), verify that zero live `credentials` rows (`deleted = 0`) on this replica reference any candidate `key_id` (rejecting with `{ status: "rejected", error: "key_in_use", count }` if any do), transition each candidate entry to `{ status: "pruned", created_at, pruned_at: now }` removing its key bytes, persist `<data_dir>/vault.key` atomically, and send `VAULT_KEY_SYNC` to every connected peer.

**R-CS14.** When an operator reassigns ownership (`POST /api/credentials/:id/owner` or `boundctl credential set-owner`), the system shall verify the target `site_id` is an online row in `hosts` advertising credential-store support (`credentials_capable = 1`), and route `credential_mutate { action: "set_owner", credential_id, target_site_id }` through the current `refresh_owner`'s single-flight gate (with `30000` ms timeout, one `not_owner` retry, and the spoke catch-up check of R-CS11), or through the hub if the current owner is a stale spoke. The executing host shall decrypt and re-seal the existing payload under R-CS2 with `refresh_owner = target_site_id` and `generation = local.generation + 1` and commit through the outbox. While the hub is offline, ownership reassignment shall fail closed with `{ status: "owner_unreachable" }`.

**R-CS15.** When an `oauth_bundle` credential is created, the system shall assign `refresh_owner` to the cluster hub's `site_id` (read from `cluster_config.cluster_hub` or the configured `sync.hub` peer) when present, or to the authoring host's `site_id` in standalone mode, unless an explicit online `refresh_owner` was supplied. On re-authorization of an existing `oauth_bundle`, the existing `refresh_owner` shall be preserved if that host is online, and defaulted to the hub otherwise. For cluster-registered MCP servers (`scope_type = 'mcp'`), `mcp_auth_challenges.owning_site_id` shall equal `refresh_owner`.

**R-CS16.** When a non-owner host requires an access token for an `oauth_bundle` whose `expires_at` is within `ACCESS_TOKEN_SKEW_MS` (`60000` ms) of the current time, or whose upstream request just returned HTTP `401`, the host shall dispatch a `credential_refresh` durable-work request with a fresh UUID `attempt_id` (`idempotency_key = cred-refresh:${credential_id}:${observed_generation}:${attempt_id}`) carrying `{ credential_id, observed_generation, reason }` and await the response up to `CREDENTIAL_REFRESH_TIMEOUT_MS` (`30000` ms). The target host shall be `refresh_owner` when `refresh_owner` is online, or the hub when `refresh_owner` is a stale spoke. If `refresh_owner` is a spoke and the request times out or fails routing, the requester shall fall back once to the hub. If the target replies `{ status: "not_owner", current_owner }` with a non-null `current_owner`, the requester shall retry once against `current_owner`.

**R-CS17.** When `refresh_owner` handles a refresh request (locally or via `credential_refresh`), it shall verify it is still `refresh_owner` (returning `{ status: "not_owner", current_owner }` if not; or adopting first if this host is the hub and `refresh_owner` is a stale spoke per R-CS22), verify post-reconnect `credentials` catch-up if it is a spoke (returning `{ status: "transient_error", error: "owner_sync_pending" }` if not), and coalesce concurrent requests for the same `credential_id` behind one in-flight refresh promise. Inside the gate:
- If `local.status === 'needs_reauth'`, return `{ status: "needs_reauth", error: local.last_error ?? "needs_reauth", generation: local.generation }` without calling the token endpoint.
- If `local.generation > observed_generation` and `local.status === 'active'` with an unexpired token (`expires_at === null` or `expires_at - now > ACCESS_TOKEN_SKEW_MS`), return `{ status: "refreshed", row }` without calling the token endpoint.
- If `reason === "unauthorized"` and `local.generation === observed_generation`, execute an upstream refresh unless a prior `unauthorized`-triggered refresh for this generation ran within `UNAUTHORIZED_REFRESH_COOLDOWN_MS` (`60000` ms), in which case return `{ status: "transient_error", error: "unauthorized_cooldown" }`.

**R-CS18.** Before calling an upstream token endpoint with a `client_secret_ref`, `refresh_owner` shall resolve the referenced `oauth_client` row, verify it shares the same `(scope_type, scope_id)`, verify `token_endpoint` uses HTTPS and matches the `oauth_client`'s `issuer` origin when `issuer` is set, and prefer `oauth_client.client_id` over `oauth_bundle.client_id` if both are present. If the referenced `oauth_client` row is soft-deleted (`deleted = 1`), `refresh_owner` shall preserve stored tokens, set `status = 'needs_reauth'` and `last_error = 'missing_oauth_client'` at `generation + 1`, and emit an operator advisory. If the referenced row is absent on the local replica or fails decryption with `vault_key_unavailable`, `refresh_owner` shall treat the error as transient (R-CS20) and shall not clear tokens or mark `needs_reauth`.

**R-CS19.** When an upstream token-endpoint refresh succeeds, `refresh_owner` shall seal the rotated bundle under the active sealing `key_id` with `generation = local.generation + 1` and `updated_by = <this host's site_id>`, persist it through the `change_log` outbox before returning, and answer any waiting `credential_refresh` request with `{ status: "refreshed", row }` carrying the complete sealed `credentials` row (zero plaintext fields). A non-owner requester receiving `{ status: "refreshed", row }` shall apply `row` locally through the generation-monotonic sync reducer without emitting a local `change_log` entry, emit the local `changelog:written` event for `tableName = "credentials"` if the row advanced, and then decrypt and return the new access token.

**R-CS20.** When an upstream token-endpoint refresh returns RFC 6749 §5.2 `invalid_grant`, `refresh_owner` shall clear `access_token` and `refresh_token` from the encrypted payload, seal the cleared payload with `generation = local.generation + 1`, set `status = 'needs_reauth'` and `last_error = 'invalid_grant'`, persist through the outbox, reply `{ status: "needs_reauth", error: "invalid_grant", generation }` to waiting requesters, and surface the demand (flipping the `mcp_auth_challenges` row to `pending` for `scope_type = 'mcp'`, or emitting an operator advisory for other scopes). When the token endpoint returns `invalid_client`, `refresh_owner` shall preserve stored tokens, set `status = 'needs_reauth'` and `last_error = 'invalid_client'` at `generation + 1`, and surface the demand. Any other failure (network error, timeout, HTTP `429`, HTTP `5xx`, or unlisted OAuth error code) shall leave the row, `generation`, and `status = 'active'` untouched, record per-credential exponential backoff (`30s`, `60s`, `120s`, capped at `300s`), and reply `{ status: "transient_error", error }`.

### 3.3 State-Driven

**R-CS21.** While a host is running with an active sealing key—and, if configured as a spoke, after post-reconnect `credentials` catch-up (R-CS9) has completed—it shall run a proactive refresh sweep every `PROACTIVE_REFRESH_INTERVAL_MS` (`30000` ms) over all live `oauth_bundle` rows where `status = 'active'`, `expires_at` is non-null and within `PROACTIVE_REFRESH_LEAD_MS` (`300000` ms) of the current time, and either `refresh_owner = <this host's site_id>` or (on the hub only) `refresh_owner` is a stale spoke. Proactive refreshes shall share the single-flight gate and backoff state of R-CS17 and R-CS20. Bundles with `expires_at = NULL` are skipped by the proactive sweep and refresh reactively on `401`.

**R-CS22.** While the hub is running with an active sealing key and a live `oauth_bundle` has a stale spoke `refresh_owner` (`now - hosts.modified_at > REFRESH_OWNER_FAILOVER_MS`, or `hosts` row absent) and requires a refresh (proactively per R-CS21 or on demand via local call or relayed `credential_refresh`) or receives a `credential_mutate` request, the hub shall adopt ownership by decrypting and re-sealing the bundle under the active sealing `key_id` with `refresh_owner = <hub site_id>` and `generation = local.generation + 1`, persisting through the outbox, and then executing the refresh or mutation. Spokes shall not automatically adopt ownership from an unreachable hub; while the hub is unreachable, spokes shall continue serving unexpired access tokens locally and return `{ status: "transient_error", error: "refresh_owner_unreachable" }` when an expired token requires refresh.

**R-CS23.** While a host lacks an `active` entry for the `key_id` required to decrypt a `credentials` row (either absent or `pruned`), the host shall store and replicate the row's ciphertext intact without error and return a typed `vault_key_unavailable` error to any local caller attempting to decrypt that row. For an absent `key_id`, decryption succeeds once an active entry arrives via `VAULT_KEY_SYNC`; for a `pruned` `key_id`, the key never returns and recovery occurs only when a higher-generation row re-sealed under an active key supersedes it.

**R-CS24.** While a daemon is running, local subsystems consuming cluster credentials (remote MCP clients, platform connectors) shall subscribe to `changelog:written` events for `tableName = "credentials"` (emitted on local outbox writes, remote sync applies, and requester-side R-CS11/R-CS19 applies) and reload affected credential bindings without requiring a daemon restart.

### 3.4 Optional / Deferred

**R-CS25.** The system shall store each webhook's HMAC secret as the `credentials` row `webhook:<webhook id>:secret` (`kind = secret`, `scope_type = webhook`, `scope_id = <webhook id>`) and hold `""` in `webhooks.secret` once that row is sealed; sealing the row and clearing the column shall commit in one outbox transaction. A process without an active sealing key (including `boundctl`, which never opens `vault.key`) shall write a new or rotated secret to `webhooks.secret` in plaintext, and the daemon shall seal every live non-empty `webhooks.secret` into its credential row at startup and every `60000` ms thereafter while it holds an active sealing key. Signature verification shall use a non-empty `webhooks.secret` when present (it is newer than any sealed row by construction), else the decrypted credential, and shall reject the delivery with the uniform `404` when neither is readable. Deleting a webhook shall tombstone its credential row (R-CS12).

### 3.5 Conflict Resolution and Sync Integration

**R-CS27.** The sync reducer for `credentials` shall enforce generation-monotonic conflict resolution across every sync ingress path—`change_log` event replay, initial snapshot seeding, consistency-backfill row pulls, and consistency-digest merge decisions. An incoming row shall overwrite the local row if and only if `(incoming.generation, incoming.modified_at, incoming.updated_by)` is strictly greater than `(local.generation, local.modified_at, local.updated_by)` in lexicographic order. Any incoming row with `incoming.generation < local.generation` shall be discarded regardless of `modified_at`.

**R-CS28.** The `credentials` table shall satisfy the synced-table registration contract: STRICT DDL, `change_log` outbox writes only for locally originated mutations, inclusion in the synced-table registry and snapshot order, and appended at the end of the consistency-digest table list so existing table indexes remain invariant across mixed-version peers.

### 3.6 Unwanted Behavior

**R-CS29.** The system shall not transmit `<data_dir>/vault.key` over any unauthenticated channel, HTTP endpoint, or plaintext WebSocket frame. `VAULT_KEY_SYNC` shall be accepted only on post-handshake encrypted `/sync/ws` connections.

**R-CS30.** A non-owner host shall not call an upstream OAuth token endpoint directly for a replicated `oauth_bundle` credential; only `refresh_owner` (or the hub after completing R-CS22 adoption) may call the token endpoint.

**R-CS31.** The system shall not fall back to plaintext storage when `<data_dir>/vault.key` is unreadable or malformed. A corrupted `<data_dir>/vault.key` shall cause daemon startup to fail closed with a FATAL error.

---

## 4. Data Model Changes

### 4.1 SQLite Schema (`credentials` table and `hosts` capability flag)

```sql
CREATE TABLE IF NOT EXISTS credentials (
    id                 TEXT PRIMARY KEY,
    kind               TEXT NOT NULL,
    scope_type         TEXT NOT NULL,
    scope_id           TEXT NOT NULL,
    ciphertext         TEXT NOT NULL,
    nonce              TEXT NOT NULL,
    key_id             TEXT NOT NULL,
    generation         INTEGER NOT NULL DEFAULT 1,
    updated_by         TEXT NOT NULL,
    refresh_owner      TEXT,
    expires_at         TEXT,
    status             TEXT NOT NULL DEFAULT 'active',
    last_refreshed_at  TEXT,
    last_error         TEXT,
    created_at         TEXT NOT NULL,
    modified_at        TEXT NOT NULL,
    deleted            INTEGER NOT NULL DEFAULT 0
) STRICT;

CREATE INDEX IF NOT EXISTS idx_credentials_scope
    ON credentials(scope_type, scope_id) WHERE deleted = 0;

CREATE INDEX IF NOT EXISTS idx_credentials_refresh
    ON credentials(refresh_owner, status, expires_at)
    WHERE deleted = 0 AND kind = 'oauth_bundle';
```

`hosts` gains one capability column:

```sql
ALTER TABLE hosts ADD COLUMN credentials_capable INTEGER NOT NULL DEFAULT 0;
```

| Column (`credentials`) | Type | Semantics |
|---|---|---|
| `id` | `TEXT PK` | Stable credential identifier (e.g. `mcp:<name>:headers`, `mcp:<name>:oauth`, `custom:<slug>`). |
| `kind` | `TEXT` | Closed union: `'secret'`, `'header_map'`, `'oauth_bundle'`, `'oauth_client'`. |
| `scope_type` | `TEXT` | Owning subsystem: `'mcp'`, `'platform'`, `'webhook'`, `'web_auth'`, `'provider'`, `'custom'`. |
| `scope_id` | `TEXT` | Subsystem-local entity identifier (MCP server name, webhook ID, platform name). |
| `ciphertext` | `TEXT` | Base64 XChaCha20-Poly1305 ciphertext + 16-byte tag; `""` when `deleted = 1`. |
| `nonce` | `TEXT` | Base64 24-byte nonce; `""` when `deleted = 1`. |
| `key_id` | `TEXT` | Vault key ID (`vk_<32 hex>`) used to seal `ciphertext`; `""` when `deleted = 1`. |
| `generation` | `INTEGER` | Monotonic write counter (`>= 1`). Governs sync conflict resolution, AAD binding, and refresh deduplication. |
| `updated_by` | `TEXT` | `site_id` of the host that produced this generation; deterministic tie-breaker for equal `(generation, modified_at)`. |
| `refresh_owner` | `TEXT` | `site_id` authorized to refresh and mutate this credential (`NULL` for non-OAuth kinds). |
| `expires_at` | `TEXT` | Canonical ISO-8601 UTC projection of `access_token_expires_at` (`NULL` for static kinds or non-expiring bundles). |
| `status` | `TEXT` | `'active'` \| `'needs_reauth'`. |
| `last_refreshed_at` | `TEXT` | ISO-8601 timestamp of last successful refresh (`NULL` if never refreshed). |
| `last_error` | `TEXT` | Sanitized non-secret error code (e.g. `'invalid_grant'`, `'invalid_client'`, `'missing_oauth_client'`); never raw HTTP bodies or tokens. |
| `created_at` | `TEXT` | ISO-8601 creation timestamp. |
| `modified_at` | `TEXT` | ISO-8601 last modification timestamp. |
| `deleted` | `INTEGER` | `0` (live) or `1` (soft-deleted tombstone). |

### 4.2 Encrypted Payload Shapes and Vault Key Ring File

**`<data_dir>/vault.key` (mode `0600`):**

```ts
type VaultKeyEntry =
  | { status: "active"; key: string; created_at: string } // base64 of 32 bytes
  | { status: "pruned"; created_at: string; pruned_at: string };

interface VaultKeyRing {
  keys: Record<string, VaultKeyEntry>; // keyed by key_id ("vk_" + 32 hex chars)
}
```

**Encrypted credential payloads (plaintext before sealing):**

```ts
type CredentialPayload =
  | { kind: "secret"; value: string }
  | { kind: "header_map"; headers: Record<string, string> }
  | {
      kind: "oauth_client";
      client_id: string;
      client_secret?: string;
      issuer?: string;
      metadata?: Record<string, unknown>;
    }
  | {
      kind: "oauth_bundle";
      access_token: string;
      refresh_token?: string;
      scopes: string;
      access_token_expires_at?: number; // epoch ms; projected to expires_at column
      token_endpoint: string;
      issuer?: string;
      client_id?: string;
      client_secret_ref?: string;       // id of a same-scope oauth_client credential
      resource?: string;                // RFC 8707 resource indicator
    };
```

### 4.3 Protocol and Relay Changes

**WebSocket sync frame** (`2026-04-15-ws-sync-transport.md`):

| Type Byte | Name | Direction | Payload |
|---|---|---|---|
| `0x50` | `VAULT_KEY_SYNC` | Bidirectional (peer ↔ peer) | `{ keys: Record<string, VaultKeyEntry> }` |

`VAULT_KEY_SYNC` travels exclusively over post-handshake XChaCha20-Poly1305 encrypted WebSocket sessions (R-CS29) and rides the same connected-peer fan-out as `CHANGELOG_PUSH`.

**Durable-work relay kinds** (`2026-08-31-durable-work-consolidation.md`):

1. **`credential_refresh`**
   - Idempotency key: `cred-refresh:${credential_id}:${observed_generation}:${attempt_id}` (fresh UUID per request).
   - Request payload:
     ```ts
     {
       credential_id: string;
       observed_generation: number;
       reason: "expired" | "unauthorized";
     }
     ```
   - Response payload (on `response:<requestId>`):
     ```ts
     | { status: "refreshed"; row: CredentialRow } // full sealed row, zero plaintext
     | { status: "needs_reauth"; error: string; generation: number }
     | { status: "transient_error"; error: string }
     | { status: "not_owner"; current_owner: string | null }
     ```

2. **`credential_mutate`**
   - Idempotency key: `cred-mutate:${credential_id}:${mutation_id}` (fresh UUID per operator/rotation action).
   - Request payload:
     ```ts
     | { action: "re_seal"; credential_id: string; target_key_id: string }
     | { action: "set_owner"; credential_id: string; target_site_id: string }
     | { action: "delete"; credential_id: string }
     | {
         action: "update_bundle";
         credential_id: string;
         sealed_payload: string; // sealed with transit AAD "bound-cred-mutate-v1\0<id>\0<key_id>"
         nonce: string;
         key_id: string;
       }
     ```
   - Response payload (on `response:<requestId>`):
     ```ts
     | { status: "applied"; row: CredentialRow }
     | { status: "not_owner"; current_owner: string | null }
     | { status: "transient_error"; error: string }
     | { status: "rejected"; error: string }
     ```

### 4.4 Affected Operator Surfaces

- **HTTP API (`/api/credentials`, web router only):**
  - `GET /api/credentials` — lists live credentials (metadata only; optional `?scope_type=` filter).
  - `PUT /api/credentials/:id` — creates or updates a credential, seals under the active sealing `key_id`, returns metadata only.
  - `DELETE /api/credentials/:id` — soft-deletes, zeroes ciphertext/nonce/key_id, increments `generation`.
  - `POST /api/credentials/:id/owner` — reassigns `refresh_owner` for an `oauth_bundle` credential.
  - `POST /api/credentials/rotate-key` — mints a new active `key_id`, gossips `VAULT_KEY_SYNC`, and re-seals all live credentials.
  - `POST /api/credentials/prune-keys` — prunes unused non-active `key_id` entries (`optional { key_id?: string }`) and gossips `VAULT_KEY_SYNC`.
- **CLI (`boundctl credential`):**
  - `boundctl credential list [--scope <type>]`
  - `boundctl credential set <id> --kind <kind> --scope <type>:<id> [--stdin]`
  - `boundctl credential delete <id>`
  - `boundctl credential set-owner <id> <host-name-or-site-id>`
  - `boundctl credential rotate-key` (dispatches `POST /api/credentials/rotate-key` to the local daemon)
  - `boundctl credential prune-keys [--key-id <id>]` (dispatches `POST /api/credentials/prune-keys` to the local daemon)

---

## 5. Behavioral Descriptions

### 5.1 Symmetric Vault Key Sync and Catch-Up on Spoke Join

When two peers authenticate over `/sync/ws`, they exchange their vault key rings symmetrically via `VAULT_KEY_SYNC` and converge via the semilattice join. A spoke also completes `credentials` consistency catch-up before allowing any local OAuth refresh to run.

1. Spoke boots with `sync.hub` configured. If `<data_dir>/vault.key` is absent, it initializes an empty in-memory ring `{ keys: {} }` rather than generating a key, and initializes `credentials` catch-up to incomplete (R-CS9).
2. Spoke connects to `/sync/ws` and completes the `mlkem1024-mldsa87` handshake (`2026-04-03-sync-encryption.md`).
3. Immediately after the handshake succeeds, both sides send `VAULT_KEY_SYNC` carrying their local ring; the spoke starts a `10000` ms timer (R-CS9).
4. Each side merges the incoming ring into its local ring (R-CS10). If the merge mutates local state, it writes `<data_dir>/vault.key` atomically with mode `0600` (R-CS3) and forwards `VAULT_KEY_SYNC` to any other connected peers.
5. If the spoke is not running an initial snapshot seed, it issues `CONSISTENCY_REQUEST { tables: ["credentials"] }` over the same connection. Once `SNAPSHOT_ACK` or the `credentials` consistency response (and any needed row pulls) completes, the spoke marks `credentials` catch-up complete for this connection (R-CS9).

**Worked example.** Spoke `laptop` (`site_id = a1b2`) joins hub `box-001` (`site_id = 6873`) at 14:00:00Z. `box-001` holds `vault.key` with one active key `vk_9f2a...` (`created_at = 2026-12-01T00:00:00.000Z`). At 14:00:01Z the handshake completes. `laptop` sends `VAULT_KEY_SYNC { keys: {} }` and `box-001` sends `VAULT_KEY_SYNC { keys: { "vk_9f2a...": { status: "active", ... } } }`. `laptop` merges `vk_9f2a...` and writes `data/vault.key` (`0600`) at 14:00:01.040Z. At 14:00:02Z initial snapshot seeding delivers 4 rows into `credentials` and `laptop` sends `SNAPSHOT_ACK`, completing catch-up. At 14:00:02.100Z `laptop` decrypts `mcp:sentry:headers` locally and connects to the remote MCP server.

**Error and edge cases.** If `laptop` previously ran standalone with its own populated `credentials` table sealed under `vk_11cc...` and then joins `box-001` (`vk_9f2a...`), the two random key IDs do not collide: the semilattice join retains both keys on both hosts, both hosts decrypt all credentials from either origin, and new writes seal under whichever key has the greater `(created_at, key_id)`. If `laptop` starts offline before ever reaching `box-001`, local credential reads return `vault_key_unavailable` (R-CS23). If `box-001` runs an older build that drops frame `0x50`, `laptop` logs a warning after `10000` ms and retries on the next reconnect (R-CS9).

### 5.2 Reactive Cross-Host OAuth Refresh

When a non-owner host needs an access token that is expired or just received an upstream `401`, it delegates the refresh to `refresh_owner` so only one host ever touches the rotating refresh token.

1. Non-owner host `spoke-a` reads `credentials` row `mcp:linear:oauth` (`generation = 7`, `expires_at = 15:00:00Z`, `refresh_owner = hub-1`). Current time is `14:59:20Z`, within `ACCESS_TOKEN_SKEW_MS` (`60000` ms).
2. `spoke-a` sees `refresh_owner !== spoke-a` and `hub-1` is online. It generates `attempt_id = "f47ac10b"` and inserts a `credential_refresh` durable-work row targeting `hub-1` with `{ credential_id: "mcp:linear:oauth", observed_generation: 7, reason: "expired" }` and awaits `response:<requestId>` up to `30000` ms (R-CS16).
3. `hub-1` claims the durable-work row, verifies it is still `refresh_owner`, and enters its per-credential single-flight gate for `mcp:linear:oauth` (R-CS17).
4. `hub-1` checks its local row. `local.status` is `'active'` and `local.generation` is still `7`, so it decrypts the bundle, resolves any `client_secret_ref` against a live same-scope `oauth_client` row and validates `token_endpoint` against `issuer` (R-CS18), and executes one RFC 6749 refresh POST using `refresh_token`.
5. The AS returns a new access token (`expires_at = 16:00:00Z`) and rotated refresh token. `hub-1` seals the new bundle under the active sealing `key_id` with `generation = 8`, `updated_by = hub-1`, and a fresh 24-byte nonce, persists it through the `change_log` outbox, and writes `{ status: "refreshed", row }` containing the full sealed row to `response:<requestId>` (R-CS19).
6. `spoke-a` receives the response, applies `row` locally via the generation-monotonic reducer without emitting a local `change_log` entry (`8 > 7`, so it commits locally and emits local `changelog:written`), decrypts the new access token, and completes its MCP call (R-CS19). When the normal `change_log` entry for `generation = 8` arrives 200 ms later, the reducer sees equal `(8, modified_at, hub-1)` and treats it as a no-op.

**Worked example (coalesced race).** At 14:59:20Z, both `spoke-a` and `spoke-b` observe `mcp:linear:oauth` at `generation = 7` within the 60 s skew window and send `credential_refresh` to `hub-1`. `spoke-a`'s request arrives at `hub-1` at 14:59:20.050Z and starts the single-flight POST. `spoke-b`'s request arrives at `hub-1` at 14:59:20.090Z and joins the same in-flight promise. At 14:59:20.410Z the AS returns the rotated bundle; `hub-1` writes `generation = 8` once and returns the sealed `generation = 8` row to both `spoke-a` and `spoke-b`. Exactly one upstream token-endpoint POST occurs.

**Error and edge cases.** If `hub-1` replies `{ status: "not_owner", current_owner: "spoke-b" }`, `spoke-a` retries once against `spoke-b` (R-CS16). If `spoke-a` sent `reason: "unauthorized"` at `generation = 7`, `hub-1` executes one refresh and enforces a `60000` ms cooldown on further `unauthorized` refreshes for that generation so a scope-denied `401` cannot storm the token endpoint (R-CS17). If `local.status` is already `'needs_reauth'`, `hub-1` returns `{ status: "needs_reauth", error, generation }` immediately without calling the AS (R-CS17). If the AS returns `invalid_grant`, `hub-1` clears the tokens, writes `generation = 8` with `status = 'needs_reauth'` and `last_error = 'invalid_grant'`, flips `mcp_auth_challenges` to `pending`, and replies `{ status: "needs_reauth", error: "invalid_grant", generation: 8 }` (R-CS20). If the AS returns `invalid_client`, `hub-1` preserves the tokens, writes `status = 'needs_reauth'` and `last_error = 'invalid_client'`, and surfaces the demand (R-CS20). If `client_secret_ref` points to a soft-deleted `oauth_client`, `hub-1` preserves the tokens, sets `status = 'needs_reauth'` with `last_error = 'missing_oauth_client'`, and emits an advisory (R-CS18). If the AS returns HTTP `503` or `client_secret_ref` fails decryption with `vault_key_unavailable`, `hub-1` leaves `generation = 7` untouched, sets 30 s backoff, and replies `{ status: "transient_error", error }` (R-CS18, R-CS20).

### 5.3 Proactive Refresh and Hub-Mediated Owner Failover

Under steady state, `refresh_owner` refreshes tokens before expiry so non-owner hosts read fresh access tokens locally without hitting the reactive relay path. When a spoke `refresh_owner` goes offline, the hub adopts ownership after `REFRESH_OWNER_FAILOVER_MS` (`300000` ms).

1. Every `30000` ms, each host with an active sealing key—and, for spokes, only after post-reconnect `credentials` catch-up (R-CS9) has finished—scans live `oauth_bundle` rows where `status = 'active'`, `expires_at` is non-null and within `300000` ms of now, and either `refresh_owner = <this host's site_id>` or (on the hub) `refresh_owner` is a stale spoke (R-CS21).
2. For each due row not in backoff, the host invokes the single-flight refresh path (R-CS17, R-CS19). The updated `generation + 1` row replicates to all peers via `change_log` before the previous access token expires.
3. If a spoke `refresh_owner` sleeps or crashes, its `hosts.modified_at` stops advancing. Once `now - hosts.modified_at > 300000` ms and a refresh or mutation is needed—either during the hub's proactive sweep or via an on-demand `credential_refresh` / `credential_mutate` routed to the hub (R-CS16, R-CS22)—the hub adopts ownership by decrypting the bundle, re-sealing it with `refresh_owner = <hub site_id>` and `generation = local.generation + 1`, committing through the outbox, and then executing the refresh or mutation to produce `generation + 2` (R-CS22).
4. Because a spoke resets its `credentials` catch-up flag immediately on disconnect (R-CS9), a waking spoke stays gated until `VAULT_KEY_SYNC` and `credentials` consistency catch-up complete. During catch-up it receives `generation + 2` with `refresh_owner = <hub site_id>` and never replays the spent refresh token.

**Worked example.** `mcp:sentry:oauth` has `refresh_owner = spoke-laptop`, `generation = 12`, `expires_at = 16:00:00Z`. `spoke-laptop` sleeps at 15:40:00Z; its last `hosts.modified_at` is `15:40:00Z`. At 15:55:30Z (within `PROACTIVE_REFRESH_LEAD_MS` of `16:00:00Z`), `box-001` (hub) observes `spoke-laptop` has been stale for 15.5 minutes (`> 5m`). `box-001` decrypts generation 12, re-seals it at `generation = 13` with `refresh_owner = box-001`, commits through the outbox, and refreshes Sentry's token to write `generation = 14` with `expires_at = 17:00:00Z`. When `spoke-laptop` wakes at 18:00:00Z, its sweep waits for `VAULT_KEY_SYNC` + `credentials` consistency catch-up, applies `generation = 14`, sees `refresh_owner = box-001`, and uses the fresh access token locally.

**Error and edge cases.** If the hub itself is `refresh_owner` and goes offline for 10 minutes, spokes do not attempt failover or ownership reassignment (R-CS14, R-CS22). While `expires_at` has not passed, spokes continue using the cached access token locally. Once `expires_at` passes, spokes return `{ status: "transient_error", error: "refresh_owner_unreachable" }` until the hub returns.

### 5.4 Vault Key Rotation, Pruning, and Credential Deletion

**Key rotation.** The operator runs `boundctl credential rotate-key` on any host (`POST /api/credentials/rotate-key` on the local daemon). The daemon mints a new random `key_id` (`vk_<32 hex>`) with `created_at` strictly greater than every existing entry's `created_at`, atomically writes `<data_dir>/vault.key` retaining prior keys, sends `VAULT_KEY_SYNC` to connected peers (which fan out to the rest of the cluster), and re-seals all live rows (R-CS13). Static rows and locally-owned `oauth_bundle` rows are re-sealed locally with compare-and-swap on `generation`; remotely-owned `oauth_bundle` rows are re-sealed via `credential_mutate { action: "re_seal", credential_id, target_key_id }` through `refresh_owner`'s single-flight gate so rotation never races an in-flight refresh. Offline peers receive the new `key_id` via `VAULT_KEY_SYNC` on reconnect.

**Key pruning.** Once live credentials have been re-sealed under the active sealing key and peers have caught up, the operator runs `boundctl credential prune-keys` on any host (`POST /api/credentials/prune-keys`). The daemon verifies zero live `credentials` rows still reference the retired `key_id`(s), flips each retired entry in `<data_dir>/vault.key` to `{ status: "pruned", created_at, pruned_at }` with key bytes removed, persists `<data_dir>/vault.key`, and gossips `VAULT_KEY_SYNC` so every peer joins the prune tombstone and zeroes those key bytes as well (R-CS13b).

**Deletion and re-creation.** Deleting a credential writes `deleted = 1`, `ciphertext = ""`, `nonce = ""`, `key_id = ""`, `generation = generation + 1`, `updated_by = <this host's site_id>` through the outbox (R-CS12). Live `oauth_bundle` deletions route through `refresh_owner`'s single-flight gate when online, or through the hub when `refresh_owner` is a stale spoke. Re-creating the same `id` later writes `generation = tombstone.generation + 1` and `deleted = 0` so replicas converge on the new live row rather than discarding it against the tombstone (R-CS11).

---

## 6. Interaction with Existing Specifications

### 6.1 Base Specification (`2026-03-20-base.md`)

- **R-W4 (Agent isolation):** Preserved and strengthened. Plaintext credentials never enter SQLite, the `query` tool blocks `credentials.ciphertext`, `credentials.nonce`, `change_log`, `durable_work`, and `webhooks.secret` (R-CS4), and the `boundless` `strict` sandbox profile denies reads of `<data_dir>/vault.key` across both file tools and OS command sandboxes (R-CS5).
- **R-W7 (No replicated auth keys):** Amended. Host identity keys, PSKs, and `<data_dir>/vault.key` remain strictly non-replicated host files; envelope-encrypted application credentials sealed under `vault.key` are permitted in the replicated `credentials` table.

### 6.2 Sync Encryption (`2026-04-03-sync-encryption.md`)

Reuses XChaCha20-Poly1305 for credential envelope encryption and relies on the mandatory `mlkem1024-mldsa87` authenticated session for `VAULT_KEY_SYNC` transport (R-CS29). `<data_dir>/vault.key` is independent of host identity keys, PSKs, and `crypto_suite`: rotating ML-DSA-87 keys, rotating PSKs, migrating `crypto_suite`, or draining to a new hub (`boundctl drain`) leaves `<data_dir>/vault.key` and all sealed `credentials` rows intact without re-encryption or manual key copying.

### 6.3 WebSocket Sync Transport (`2026-04-15-ws-sync-transport.md`)

- Adds the symmetric frame type `0x50` (`VAULT_KEY_SYNC`), riding the same peer-link fan-out as `CHANGELOG_PUSH` with zero new single-hub authority assumptions. An older peer that does not recognize `0x50` fails frame decoding with `unknown_type`, logs a warning, and drops the frame without closing the session; a spoke times out after `10000` ms, logs a warning, keeps `vault_key_unavailable`, and retries on reconnect (R-CS9).
- Uses the existing `CONSISTENCY_REQUEST { tables: ["credentials"] }` / `CONSISTENCY_RESPONSE` exchange (or `SNAPSHOT_ACK` on initial seed) to establish per-connection post-reconnect `credentials` catch-up (R-CS9).
- Appends `credentials` to the synced-table registry, snapshot order, and consistency-digest table list so existing table indexes remain invariant during mixed-version upgrades (R-CS28).
- Adds the `credential-generation` reducer mode enforced across `change_log` replay, snapshot seeding, consistency-backfill row pulls, and consistency-digest merges (R-CS27).

### 6.4 Durable Work Consolidation (`2026-08-31-durable-work-consolidation.md`)

Adds `"credential_refresh"` and `"credential_mutate"` as peer-targeted durable-work request kinds routed through the existing spool transfer and token-fenced response awaiter. Response rows remain exclusively consumed by the requester's awaiter, never by the relay processor's request loop.

### 6.5 MCP OAuth (`2026-09-21-mcp-oauth.md`)

Extends R-MO4, R-MO5, and R-MO24 for **cluster-registered** remote MCP servers (#492): their `oauth_client` and `oauth_bundle` credentials live in the replicated `credentials` table with `refresh_owner` serialization, and `mcp_auth_challenges.owning_site_id` is set to `refresh_owner` (R-CS15). Host-local servers configured in `mcp.json` keep their existing per-host `config/mcp-auth.json` custody unchanged.

### 6.6 Runtime Subsystems

- **Scheduler, Cron & Quiescence:** The proactive refresh sweep runs on a `30000` ms daemon timer (R-CS21) and does not create `tasks` rows, register cron schedules, invoke LLM inference, or update `lastUserInteractionAt`. Quiescence backoff is unaffected.
- **Event Bus:** `credentials` mutations emit standard `changelog:written` events (`{ hlc, tableName: "credentials", siteId }`) after commit on local outbox writes, remote sync applies, and requester-side R-CS11/R-CS19 applies. Credential consumers subscribe to `changelog:written` for hot updates (R-CS24). No `message:created` events are emitted.
- **Relay Processor:** Registers request consumers for `credential_refresh` and `credential_mutate` routed through the per-credential single-flight gate.
- **Heartbeats:** Host liveness (`hosts.modified_at`, `NOT NULL`) is read unchanged to evaluate `REFRESH_OWNER_FAILOVER_MS` (R-CS22). `hosts.credentials_capable` advertises vault support for `set-owner` validation (R-CS14).
- **Lockfiles & File I/O:** `<data_dir>/vault.key` is written exclusively by the daemon process via atomic write-temp-and-rename with mode `0600` (R-CS3), avoiding concurrent CLI/daemon file races without extra lockfiles.
- **Change Log & Sync:** Every locally originated credential mutation flows through the `change_log` outbox (R-CS28). `change_log.row_data` carries only encrypted `ciphertext` and `nonce`.
- **Advisory Pipeline:** Conflicting active key bytes for the same `key_id` (R-CS10, deduplicated per `key_id`), soft-deleted `client_secret_ref` references (R-CS18), and terminal refresh failures for non-MCP credentials (R-CS20) emit operator advisories. MCP OAuth terminal refresh failures use `mcp_auth_challenges`.
- **Accepted Gaps:**
  - **Historical ciphertext retention:** `change_log`, SQLite WAL/free pages, and backups retain historical encrypted ciphertext after deletion or key rotation until normal changelog pruning and SQLite vacuuming run. Tombstoning (R-CS12) zeroes only the live `credentials` row.
  - **Rotation and pruning are not upstream revocation:** Removing a host from `keyring.json`, rotating `vault.key`, and running `prune-keys` prevents that host from decrypting *future* secrets, but any secret that existed in the vault before compromise was already decryptable by that host and must still be rotated upstream.
  - **Concurrent or unpushed writes under a pruned key:** `prune-keys` checks live row references on the local replica only (R-CS13b). If an offline peer holds unpushed rows sealed under a pruned `key_id`, or if an online peer (including a remote `refresh_owner`) seals a new write or OAuth refresh under that `key_id` before receiving the rotation and prune frames, those rows become undecryptable (`vault_key_unavailable`) upon merge and require re-entry or OAuth re-authorization.
  - **Default `boundless` sandbox profile:** The default write-confinement-only `boundless` sandbox profile leaves the host filesystem readable by design; read-denial of `<data_dir>/vault.key` is enforced under the `strict` profile (R-CS5).
  - **Crash between upstream rotation and commit:** If `refresh_owner` crashes after the upstream AS rotates a single-use refresh token and before the SQLite outbox transaction commits, the rotated token is lost; the subsequent retry receives `invalid_grant` and transitions the credential to `needs_reauth` for operator re-authorization.
  - **Unpushed spoke commit before hub adoption:** If a spoke `refresh_owner` refreshes and commits locally, then disconnects before its outbox reaches the hub and remains offline past `300000` ms, the hub adopts the stale generation and replays the spent refresh token, triggering `invalid_grant` and requiring one operator re-authorization. Defaulting `refresh_owner` to the hub eliminates this case for all hub-owned credentials. (Because a disconnected spoke immediately resets its `credentials` catch-up gate on disconnect per R-CS9, an isolated spoke does not execute new refreshes while partitioned from the hub.)

---

## 7. Design Choices

### 7.1 Why Envelope Encryption Under `<data_dir>/vault.key` Over Plaintext Synced Tables

Storing secrets in plaintext inside SQLite—even behind a `query` tool filter—leaves raw API keys and refresh tokens in every SQLite backup, WAL file, `change_log` export, and diagnostic snapshot. Envelope encryption under `<data_dir>/vault.key` guarantees that `bound.db` never contains plaintext secrets while keeping the existing SQLite sync, snapshot, and consistency-backfill machinery intact. This directly implements the *zero-plaintext database state even over operational inspectability* tenet (§1.5).

### 7.2 Why a Symmetric CRDT Vault Key Ring (`key_id` + Tombstones) Over Hub-Sequential Key Versions

Sequential integer key versions (`1, 2, 3`) require a single hub to act as the sole minting and pruning authority, which conflicts with future multi-hub topologies and causes version-1 collisions when merging previously standalone nodes. Using random 128-bit `key_id`s with tombstone-wins pruning over a single symmetric `VAULT_KEY_SYNC` frame lets vault keys ride the exact same peer-link fan-out as `CHANGELOG_PUSH`: any host can rotate or prune keys, hub drains require zero vault-key choreography, and moving to multi-hub later upgrades transport fan-out for `change_log`, `durable_work`, and `vault.key` together. Meanwhile, `keyring.json` stays intentionally decoupled and out-of-band because it is the membership trust root rather than data-plane state. This implements *symmetric peer-to-peer key convergence over minimal spoke blast radius* (§1.5), accepting the spoke-compromise boundary documented in §6.6.

### 7.3 Why Single-Writer `refresh_owner` With Local Access-Token Reads Over Hub-Only Secret Brokering

A hub-only secret broker keeps `vault.key` off spokes entirely, reducing blast radius when a spoke is compromised, but forces every MCP tool call, webhook verification, and platform connector read on a spoke to make a synchronous relay round-trip to the hub—and breaks spoke-local execution during any hub outage. Conversely, letting every host refresh OAuth tokens locally causes `invalid_grant` revocations on concurrent expiry. Pairing local reads of encrypted replicas with a single `refresh_owner` for OAuth refresh and mutations resolves the tension between *symmetric peer-to-peer key convergence* and *single-writer refresh safety* (§1.5): static secrets and unexpired access tokens read locally at zero latency, while token-endpoint writes serialize on one host.

### 7.4 Why Hub-Only Failover Over Peer-to-Peer Spoke Election

In Bound's star topology, spokes observe peer liveness exclusively through the hub. When the hub goes offline, every spoke sees every other spoke's heartbeat stall while seeing itself as live; any peer-to-peer election rule therefore causes every spoke to elect itself simultaneously and race on the same rotating refresh token. Restricting automatic failover to the hub adopting dead spokes—and failing closed on ownership reassignment while the hub is offline—honors *single-writer refresh safety over availability during hub outage* (§1.5) and keeps failover aligned with the existing star-topology liveness seam shared by platform leadership.

### 7.5 Why Monotonic `generation` Ordering Over Timestamp LWW

Wall-clock LWW (`modified_at`) fails on rotating OAuth refresh tokens whenever two hosts have clock skew or when a delayed snapshot or backfill frame carries an older refresh token with a slightly newer timestamp. Comparing `(generation, modified_at, updated_by)` across every sync ingress path makes sequential token-lineage ordering immune to clock skew while keeping rare equal-generation ties deterministic across all hosts (*explicit generation monotonicity over generic LWW simplicity*, §1.5).

---

## 8. Testing Strategy

### 8.1 Unit Tests

- **Envelope crypto & AAD binding:** Round-trip encrypt/decrypt for all four payload kinds; verify authentication failure when `ciphertext`, `nonce`, `id`, `kind`, `scope_type`, `scope_id`, `key_id`, or `generation` is mutated; verify transit AAD on `credential_mutate` `update_bundle`; verify tombstone exemption (R-CS2, R-CS11, R-CS12).
- **CRDT vault key ring & startup fail-closed:** Semilattice join properties (commutativity, associativity, idempotency on all non-conflicting entries, prune-wins-over-active, `min(created_at)` / `min(pruned_at)` convergence, deterministic active sealing key selection by fixed-width `(created_at, key_id)`); conflicting active key bytes for the same `key_id` are excluded from the join, do not trigger reply loops, and emit an advisory; atomic write-temp-rename with `0600` permissions; startup mints an initial `vk_*` key when absent and `credentials` is empty, fails closed when absent with live rows, and fails closed on malformed JSON or non-32-byte keys (R-CS3, R-CS8, R-CS10, R-CS31).
- **Generation-monotonic reducer & delete/re-create:** Higher `generation` wins even with older `modified_at`; lower `generation` is discarded even with newer `modified_at`; equal `generation` breaks ties deterministically on `(modified_at, updated_by)`; deletion zeroes `ciphertext`, `nonce`, and `key_id` and increments `generation`; re-creating a deleted `id` writes `tombstone.generation + 1`; verified across replay, snapshot apply, and consistency backfill (R-CS11, R-CS12, R-CS27).
- **Agent isolation (`query` tool and `strict` sandbox policy):** Explicit queries selecting `credentials.id, credentials.status, credentials.expires_at` succeed; queries selecting `credentials.ciphertext`, `credentials.nonce`, `SELECT * FROM credentials`, `change_log`, `durable_work`, or `webhooks.secret` fail with a permission error (R-CS4). `boundless` `strict` profile tests verify `<data_dir>/vault.key` is read-denied across both file tools and OS command sandboxes (R-CS5).
- **Write-only operator surfaces & no-plaintext logging:** HTTP API and `boundctl credential list` return metadata only and never echo plaintext; `change_log.row_data`, `durable_work.payload`, and logs contain zero plaintext secret values (R-CS1, R-CS6).
- **OAuth refresh gate, validation & error classification:** Concurrent `credential_refresh` requests coalesce into one upstream POST; `local.status === 'needs_reauth'` returns `needs_reauth` without calling the AS; `local.generation > observed_generation` short-circuits without a POST; `reason: "unauthorized"` refreshes once per generation and enforces `60000` ms cooldown; `client_secret_ref` validates same-scope + `issuer` match, marks `missing_oauth_client` on soft-deleted refs, and treats absent/undecryptable refs as transient; `invalid_grant` clears tokens and flips `needs_reauth` (+ raises challenge for `mcp`, advisory for non-`mcp`); `invalid_client` preserves tokens and flips `needs_reauth`; `5xx`/`429`/network errors preserve tokens and apply `30s → 60s → 120s → 300s` backoff; `expires_at = NULL` skips proactive sweep (R-CS15–R-CS21).

### 8.2 Integration Tests

- **Symmetric vault-key sync, standalone join & frame gating:** Multi-instance WebSocket cluster where hub mints a `vk_*` key, spoke joins with no `vault.key`, exchanges `VAULT_KEY_SYNC`, completes `credentials` consistency catch-up, and decrypts locally; two previously standalone nodes with distinct `vk_*` keys and populated `credentials` tables merge without conflict and decrypt both sets of rows; pre-handshake `VAULT_KEY_SYNC` is rejected (R-CS9, R-CS10, R-CS29).
- **Cross-host reactive refresh, `not_owner` retry & dead-spoke fallback:** Two spokes and a hub; token expires; both spokes dispatch `credential_refresh` concurrently; mock AS verifies exactly one token-endpoint POST; both spokes apply the returned full sealed row without emitting local `change_log` entries, emit local `changelog:written`, and complete their calls immediately; a `not_owner` response triggers one retry against `current_owner`; a request targeting a stale spoke falls back to the hub for adoption; non-owner never calls the upstream token endpoint directly (R-CS16, R-CS19, R-CS24, R-CS30).
- **Proactive refresh, hub adoption & disconnect catch-up gate:** `refresh_owner` proactively refreshes before `expires_at`; when a spoke `refresh_owner` disconnects and goes stale past `REFRESH_OWNER_FAILOVER_MS`, the hub adopts ownership (re-sealing at `generation + 1`), refreshes (`generation + 2`), and replicates; the disconnected spoke does not refresh while offline and waits for `VAULT_KEY_SYNC` + `credentials` consistency catch-up on reconnect before sweeping, adopting `generation + 2` without replaying the old refresh token; when the hub itself is offline, spokes do not self-promote and return `refresh_owner_unreachable` on expired tokens (R-CS9, R-CS21, R-CS22).
- **Rotation, pruning & serialized mutations end-to-end:** `rotate-key` invoked on a spoke mints a new `vk_*` key, gossips `VAULT_KEY_SYNC` through the hub to all peers, re-seals static rows with generation CAS and remotely-owned `oauth_bundle` rows via `credential_mutate` without racing an in-flight refresh; `prune-keys` rejects while any live row still uses the old `key_id`, then transitions the old `key_id` to `pruned` and zeroes its bytes cluster-wide; an offline peer that reconnects later receives the prune tombstone and re-sealed rows; `set-owner` validates `credentials_capable = 1`, serializes through the current owner, and re-seals (R-CS11, R-CS13, R-CS13b, R-CS14, R-CS23).

### 8.3 Compatibility Tests

- **Mixed-version sync:** Spoke running the new build against a hub without `VAULT_KEY_SYNC` support stays connected, times out after `10000` ms with a warning, and reports `vault_key_unavailable` on credential decrypts; `set-owner` rejects targeting a host with `credentials_capable = 0`; synced-table registration and consistency-digest ordering preserve all existing table indexes (R-CS9, R-CS14, R-CS28).
- **Sync crypto migration & hub drain continuity:** Rotating ML-DSA-87 keys, rotating PSKs, or draining to a new hub preserves `<data_dir>/vault.key` and decryptability across all hosts without re-sealing.
- **Coexistence with local `mcp.json`:** Host-local OAuth servers continue using `config/mcp-auth.json` unaffected when cluster credentials are present.
