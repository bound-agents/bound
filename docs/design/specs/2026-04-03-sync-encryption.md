# RFC: Spoke-to-Hub Sync Encryption

**Supplements:** `2026-03-20-base.md` §8.4, §13.4; `2026-03-25-service-channel.md` §3 (Architecture), §4 (Wire Format); `2026-04-15-ws-sync-transport.md`
**Date:** 2026-04-03
**Status:** Draft

---

## 1. Problem Statement

### 1.1 Sync Traffic Must Be Authenticated and Confidential

Every inter-host sync connection carries the cluster's full state:

- **Changelog entries** containing `row_data` for all synced tables: messages (full conversation text), semantic_memory (the agent's entire knowledge base), tasks (schedules, results, payloads), threads (titles, summaries), users, files, hosts, skills, advisories, and cluster_config.
- **Relay payloads** including inference requests (full LLM prompts with system instructions, conversation history, and tool definitions), inference responses (model output), tool call arguments and results, and platform delivery content.
- **Relay routing metadata** including target site IDs, relay kinds, stream IDs, and idempotency keys.

A passive observer on an untrusted network (public Wi-Fi, shared hosting, internet transit) must learn nothing from this content, and an active attacker must not be able to impersonate a host, inject frames, or replay a captured session.

### 1.2 TLS Is Insufficient as the Sole Mitigation

TLS (HTTPS / WSS) provides transport-layer encryption, but relying on it alone has three weaknesses in the deployment scenarios the system targets:

**CA trust chain dependency.** TLS authentication relies on the system CA store or operator-managed certificates. A compromised or coerced CA can issue fraudulent certificates for the hub's hostname, enabling MITM. The keyring is a self-contained identity model independent of the CA ecosystem.

**TLS termination exposure.** When the hub sits behind a reverse proxy, load balancer, or CDN that terminates TLS, the proxy sees plaintext. Application-layer encryption leaves the proxy forwarding opaque ciphertext to the hub, which decrypts with its own key material.

**Deployment friction.** Obtaining and renewing TLS certificates requires public DNS (for ACME), a self-signed CA distributed to every spoke, or a tunnel service. The keyring already distributes cryptographic identity to every host; building encryption on it needs no additional infrastructure.

### 1.3 Harvest-Now, Decrypt-Later

Captured traffic must stay confidential after a large quantum computer exists. Elliptic-curve key agreement and signatures (X25519, Ed25519) fall to Shor's algorithm, so the system authenticates with ML-DSA-87 (FIPS 204) and agrees keys with ML-KEM-1024 (FIPS 203).

### 1.4 Scope: Spoke-to-Hub Only

This RFC covers spoke-to-hub and hub-to-spoke sync traffic on `/sync/ws`. It does not address:

- **End-to-end spoke-to-spoke encryption.** The hub decrypts all traffic it receives. Relay payloads routed through the hub are visible to the hub after decryption. This is deliberate: the hub inspects relay messages to route them (`target_site_id`, `kind`), applies reducers to changelog entries, records relay metrics, and fans out broadcasts. End-to-end encryption between spokes would turn the hub into a blind forwarder, which is out of scope.
- **Data at rest encryption.** The SQLite database is stored unencrypted. SQLCipher or similar is orthogonal to transport encryption.
- **The web UI WebSocket.** The `/ws` endpoint serves the localhost-only web UI and is not part of inter-host communication.

---

## 2. Proposal

### 2.1 Summary

Each host holds a long-lived ML-DSA-87 identity keypair; every peer lists its public key in `keyring.json`. A spoke opens `/sync/ws` with no credentials and runs a two-frame in-band handshake: the spoke's signed `HANDSHAKE_INIT` carries an ephemeral ML-KEM-1024 public key, and the hub's signed `HANDSHAKE_RESPONSE` carries the encapsulated ciphertext and a key confirmation. Both sides derive a per-connection 256-bit session key with HKDF-SHA512 over the KEM shared secret (optionally mixed with a per-peer pre-shared key) and the handshake transcript. Every later frame is sealed with XChaCha20-Poly1305 under that key.

This is the `mlkem1024-mldsa87` crypto suite, the only suite the system implements. `sync.crypto_suite` names it explicitly and rejects every other value, so a future suite can be added behind the same latch (§3.7).

### 2.2 Design Principles

**Encryption is mandatory, not negotiable.** There is no plaintext mode, no feature flag, and no downgrade path. A socket that sends anything but a valid `HANDSHAKE_INIT` as its first frame is closed.

**One key management surface.** The operator manages one identity keypair per host (`host.ml-dsa-87.key` / `host.ml-dsa-87.pub`) and the keyring that lists every host's public key. Session keys are ephemeral and never touch disk.

**The hub is trusted.** The hub decrypts all spoke traffic and keeps its active role in conflict resolution, relay routing, and metric recording. The encryption protects against network-level adversaries, not a compromised hub.

**Authenticate before you register.** An unauthenticated socket never reaches the connection manager or the sync transport, so it cannot displace a live spoke or trigger snapshot work.

---

## 3. Requirements (EARS Format)

Requirements use the prefix `R-SE` (Sync Encryption). Numbering is independent; gaps are reserved.

### 3.1 Ubiquitous

**R-SE3.** The system shall encrypt every sync frame after the handshake using XChaCha20-Poly1305 with the connection's session key (R-SE27) and a random 192-bit nonce generated via `crypto.getRandomValues()`. Random 192-bit nonces make reuse under one key negligible (collision at ~2^-97 after 2^48 messages). The frame layout is `[1 byte type][24 bytes nonce][N bytes ciphertext || 16-byte tag]`.

**R-SE7.** The system shall encrypt and decrypt at the transport boundary only. Changeset serialization, relay message construction, and all application logic operate on plaintext JSON; `encodeFrame` / `decodeFrame` seal and open frames.

**R-SE11.** When a post-handshake frame fails to decrypt (authentication tag mismatch, truncated frame), the receiver shall drop it without closing the connection and log the failure locally. The decryption error details shall not be echoed to the peer.

### 3.3 State-Driven

**R-SE13.** While the system is running, session keys, KEM private keys, and pre-shared keys shall be held in memory only. They shall not be written to disk, logged, or included in any diagnostic output.

### 3.4 Optional / Deferred

**R-SE15.** The system provides forward secrecy per connection: the session key comes from an ephemeral ML-KEM-1024 keypair that exists only for the duration of one handshake (R-SE27). A compromised ML-DSA-87 identity key lets an attacker impersonate the host going forward, but does not decrypt previously captured sessions.

**R-SE16.** Encryption of the web UI WebSocket (`/ws`) is deferred. It serves the localhost-only web UI (§2.3, R-U4) and is not part of inter-host communication.

**R-SE17.** Selective encryption of relay payload bodies (encrypting the inner payload for the target spoke while leaving routing metadata readable by the hub) is deferred until a concrete threat model justifies a second encryption layer.

### 3.6 Unwanted Behavior

**R-SE19.** The system shall not fall back to plaintext if encryption setup fails. If the local identity key cannot be loaded or a keyring peer's key is missing or malformed at startup, the system shall log a FATAL error and refuse to start sync. A host that cannot encrypt cannot participate in the cluster.

**R-SE20.** The system shall not log plaintext frame bodies during normal operation. An explicit `BOUND_LOG_SYNC_PLAINTEXT=1` environment variable may enable plaintext logging for local development only; this flag shall trigger a startup WARNING: `"Sync plaintext logging is enabled. Do not use in production."`

### 3.7 Crypto Suites

**R-SE23.** The system shall read `sync.json` `crypto_suite` once at startup. Its only accepted value is `mlkem1024-mldsa87`, which is also the default; config validation shall reject every other value. Every host in a cluster runs the same suite. A SIGHUP reload that changes `crypto_suite` shall log a WARNING and keep the booted suite; a change takes effect only on restart. Rationale: a live suite switch would tear down every authenticated session at once and cannot be made atomic across hosts.

**R-SE24.** The suite shall bind one host identity signature algorithm, `ml-dsa-87`. The host key lives in the data directory as `host.ml-dsa-87.key` (PKCS#8, mode 0600) and `host.ml-dsa-87.pub` (SPKI DER). Startup generates the pair when it is absent and reads no other key file; in particular `host.key` and `host.pub` are never read or written. `boundctl keygen --alg ml-dsa-87` generates a keypair and prints its base64 SPKI; `boundctl pubkey --alg ml-dsa-87` prints the public key of an existing keypair. Neither overwrites an existing keypair.

**R-SE25.** The KeyManager shall load the `ml-dsa-87` key of every keyring peer except the local host and compute its fingerprint (R-SE30). It shall hold no static per-peer symmetric key; every session key is per connection (R-SE27).

**R-SE26.** The system shall fail closed at startup when any keyring peer's `ml-dsa-87` key is not a 2,614-byte SPKI, or when the local keypair's algorithm is not `ml-dsa-87`.

**R-SE27.** The spoke and hub shall authenticate each WebSocket connection with the in-band handshake of §5.6 and encrypt frames with the 32-byte session key it derives: `HKDF-SHA512(ikm = ML-KEM shared secret [|| psk], salt = "bound", info = "sync-v2" || suite_id || SHA-512(transcript))`, where `psk` is the peer's pre-shared key under R-SE31 when one is configured.

**R-SE28.** The hub shall accept the `/sync/ws` upgrade without credentials and hold the socket in a pre-authentication state: it shall not register the socket with the connection manager or the sync transport, so an unauthenticated client cannot displace (close code 1008) a live spoke connection. A socket that does not complete the handshake within `sync.ws.handshake_timeout_ms` shall be closed with code 4008. A handshake carrying a different suite id shall be closed with code 4001 before any signature verification; a handshake addressed to a different hub site id shall be closed with code 4004 before any signature verification; every other handshake failure (malformed frame, stale timestamp, replayed nonce, unknown site, invalid signature, invalid KEM key) shall be closed with code 4003. The hub shall hold at most 64 unauthenticated sockets (pending or verifying `HANDSHAKE_INIT`) at once and close any socket opened past that cap with code 1013 before reading a frame from it, so an unauthenticated flood cannot queue unbounded ML-DSA-87 verifications.

**R-SE29.** The site id persisted in `host_meta` is the host's durable identity. The system shall derive a site id from the host's public key — SHA-512(SPKI)[0:16], hex — only when no site id is persisted yet. Rotating the identity key shall not change the site id, so keyring entries stay keyed by it.

**R-SE30.** The key fingerprint shall be SHA-512(ML-DSA-87 SPKI)[0:8] as 16 hex characters.

**R-SE31.** The handshake shall accept an optional 32-byte pre-shared key per spoke-hub pair. The spoke reads it from `<data_dir>/host.psk` (base64, mode 0600, generated by `boundctl keygen --psk`); the hub reads it from `psk.json` `peers.<spoke_site_id>`. Pre-shared keys never appear in `keyring.json`, logs, `boundctl sync-status`, or `hostinfo`. Rationale: the PSK keeps captured traffic confidential against an adversary who later breaks ML-KEM-1024, at the cost of a second secret to distribute.

**R-SE32.** When the two ends of a handshake disagree on the pre-shared key (one side has a key and the other does not, or the keys differ), the handshake shall fail closed: the spoke shall reject `HANDSHAKE_RESPONSE` as `psk_mismatch`, close the socket with code 4009, and increment `sync_state.sync_errors` for the hub. Neither side shall fall back to the no-PSK key schedule.

**R-SE33.** On SIGHUP the system shall re-read `psk.json` and `host.psk`. For every peer whose pre-shared key was added, removed, or changed, the hub shall close that spoke's live connection with code 4010 and the spoke shall reconnect, so no session outlives the key it was derived under. A reload that fails to read either source shall keep the previous key set.

**R-SE34.** `HANDSHAKE_INIT` shall carry, under the spoke's signature, the site id of the hub it is addressed to. Rationale: the hub's replay cache is per process, so without the binding an INIT captured on its way to one hub could open a session on another hub in the same keyring, or on the same hub after a restart, and evict the spoke's live connection.

**R-SE35.** Keyring validation shall reject, naming the offending host in the error message: a host entry carrying a `public_key` field, a `public_keys` entry for any algorithm other than `ml-dsa-87`, a non-base64 key, and a host with no key.

---

## 4. Data Model

### 4.1 Keyring

The keyring lists each host's public key by signature algorithm:

```json
{
  "hosts": {
    "<site_id>": {
      "public_keys": { "ml-dsa-87": "<base64 SPKI>" },
      "url": "https://host.example"
    }
  }
}
```

The value may carry an optional `ml-dsa-87:` prefix, which is stripped. Validation follows R-SE35.

Internally, the KeyManager holds per peer:

| Field | Type | Source | Notes |
|---|---|---|---|
| `signingKeySpki` | `Uint8Array` (2,614 bytes) | `public_keys.ml-dsa-87` | Verifies the peer's handshake signature |
| `fingerprint` | `string` (16 hex chars) | SHA-512(SPKI)[0:8] | Logged and reported in `WsConnectionData` |

These fields are runtime-only and never serialized. A keyring reload keeps peers whose fingerprint is unchanged, evicts removed peers, and loads new or changed keys.

---

## 5. Behavioral Descriptions

### 5.1 Startup

1. Load `host.ml-dsa-87.key` / `host.ml-dsa-87.pub` from the data directory, generating the pair when absent (R-SE24).
2. Load each keyring peer's `ml-dsa-87` key and compute its fingerprint (R-SE25). A missing or malformed key is FATAL (R-SE19, R-SE26).
3. Load pre-shared keys from `host.psk` (spoke) and `psk.json` (hub) when present (R-SE31).

### 5.6 In-Band Handshake

The spoke opens `/sync/ws` with no credentials and sends one plaintext `HANDSHAKE_INIT` frame (type `0x08`). The hub answers with one plaintext `HANDSHAKE_RESPONSE` frame (type `0x09`). Every frame after that is an XChaCha20-Poly1305 frame under the session key. Each handshake field is a 4-byte big-endian length followed by its bytes.

```
HANDSHAKE_INIT     = 0x08 || suite_id || site_id || hub_site_id || timestamp (ISO 8601)
                          || client_nonce (32 B) || ML-KEM-1024 public key (1568 B)
                          || ML-DSA-87 signature (4627 B)
HANDSHAKE_RESPONSE = 0x09 || hub_site_id || server_nonce (32 B)
                          || ML-KEM-1024 ciphertext (1568 B) || [capability]
                          || ML-DSA-87 signature (4627 B)
                          || key_confirmation (32 B)

spoke signs  "bound-sync-v2 handshake-init"     || INIT fields 1-6
transcript = full HANDSHAKE_INIT frame || 0x09 || RESPONSE fields before signature
hub signs    "bound-sync-v2 handshake-response" || transcript
ikm         = shared_secret              (no pre-shared key)
            | shared_secret || psk       (pre-shared key configured, R-SE31)
session_key = HKDF-SHA512(ikm, salt="bound",
                          info="sync-v2" || suite_id || SHA-512(transcript), 32)
confirm_key = HKDF-SHA512(session_key, salt="bound", info="sync-v2 key-confirm", 64)
key_confirmation = HMAC-SHA-512(confirm_key,
                     "bound-sync-v2 key-confirm hub" || SHA-512(transcript))[0:32]
```

Hub verification order, cheapest first:

1. Frame type and field framing (else 4003).
2. `suite_id` equals the booted suite (else 4001, no signature work).
3. `hub_site_id` equals the hub's own site id (else 4004, no signature work).
4. `timestamp` within ±5 minutes (else 4003).
5. `client_nonce` not in the replay cache (else 4003). Only fully verified INITs enter the cache, which holds them for twice the timestamp window.
6. `site_id` has an `ml-dsa-87` key in the keyring (else 4003).
7. ML-DSA-87 signature verifies against that key (else 4003).
8. Encapsulate to the ephemeral ML-KEM-1024 key, derive the session key with the PSK configured for `site_id` (if any), compute `key_confirmation`, and send `HANDSHAKE_RESPONSE`. If no capability is offered, register the connection and start the transport. Otherwise, wait for the encrypted finish described below.

Before step 1, a socket opened while 64 other sockets are unauthenticated is closed with 1013 (R-SE28).

The spoke checks that `hub_site_id` is the configured hub, verifies the hub's ML-DSA-87 signature over the transcript against the hub's keyring key, decapsulates, derives the session key with the PSK configured for the hub (if any), and recomputes `key_confirmation`. A mismatch after a valid signature means the pre-shared keys disagree; the spoke records `psk_mismatch`, closes with 4009, and backs off (R-SE32). Because the transcript contains the whole INIT, a response minted for any other INIT fails verification. Frames that arrive while the spoke is still verifying the response are queued and processed once the session key exists. A spoke that sees no valid response within `sync.ws.handshake_timeout_ms` tears the socket down and reconnects with a fresh ephemeral key.

The upgrade query parameter `sync_capability=change-log-recovery-v1` selects the optional capability field in the response. The query is not authenticated and grants no capability. A supporting hub adds the UTF-8 token `change-log-recovery-v1` to the signed transcript and key confirmation. After verification the spoke echoes that token in `HANDSHAKE_FINISH` (`0x0a`, encrypted payload `{"capability":"change-log-recovery-v1"}`) before sending regular traffic. A hub that offered the capability activates only after it authenticates this frame under the negotiated session key and rechecks the peer credentials, within the original handshake deadline. A legacy response omits the field and requires no finish. The INIT is identical in both modes.

---

## 6. Interaction with Existing Specifications

### 6.1 Base Spec (2026-03-20)

- **§8.4 (Authentication)**: Host identity is the ML-DSA-87 keypair of R-SE24; the site id rule is R-SE29.
- **§13.4 (Signed HTTP Protocol)**: Superseded for inter-host sync by the in-band handshake (§5.6). No request carries signature headers.
- **§8.3 (Event Exchange Protocol)**: Unchanged at the semantic level. Encryption is transparent to changeset serialization and reducer logic.
- **§8.5 (Live Hub Migration)**: `boundctl set-hub` drains relay messages before switching; the spoke then handshakes with the new hub, whose key is already in the keyring.

**Deployment note:** Reverse proxies in front of the hub must pass WebSocket upgrades and binary frames through unmodified.

### 6.2 Service Channel Spec (2026-03-25)

- **Relay transport**: All relay kinds are encrypted identically inside the session. The relay processor operates on decrypted payloads; encryption is invisible to relay routing logic.
- **Metrics** (§9.2): Encryption adds negligible latency and does not warrant a metrics column. Handshake failures increment `sync_state.sync_errors` for the hub peer.

### 6.3 Sync Protocol Design Doc

- **Crypto module** (`packages/sync/src/crypto.ts`): Loads and generates the host identity key. Suite primitives live behind the `CryptoSuite` interface in `packages/sync/src/suites/`; a new suite adds one implementation and one `crypto_suite` enum value. The in-band handshake is `packages/sync/src/handshake.ts`.

---

## 7. Cryptographic Choices

### 7.1 Why XChaCha20-Poly1305 over AES-256-GCM

Both are AEAD ciphers suitable for this use case. XChaCha20-Poly1305 is preferred for two reasons:

- **192-bit nonces** eliminate nonce collision risk on long-lived connections. AES-GCM's 96-bit nonces have a birthday bound at ~2^32 messages per key; XChaCha20's 192-bit random nonces have a collision probability of ~2^-97 at 2^48 messages.
- **No hardware dependency.** AES-GCM performance depends on AES-NI. XChaCha20 is fast in software on all architectures, including ARM spokes without AES acceleration.

### 7.3 Why HKDF-SHA512

The KEM shared secret and transcript are combined through HKDF-SHA512 with a fixed salt (`"bound"`) and an info string that binds the suite id and the transcript hash. SHA-512 keeps the hash output from capping the derived key's post-quantum margin, and the transcript hash binds the session key to both signed handshake messages.

### 7.4 Why ML-KEM-1024 and ML-DSA-87

ML-KEM (FIPS 203) and ML-DSA (FIPS 204) are the NIST-standardized lattice primitives; the 1024 / 87 parameter sets are the Category 5 levels, matching the 256-bit symmetric strength of XChaCha20-Poly1305. An ephemeral KEM per connection gives forward secrecy. The cost is size, paid once per connection: about 6.2 KB for `HANDSHAKE_INIT` and 6.3 KB for `HANDSHAKE_RESPONSE`, and a 2,614-byte SPKI per keyring entry. Bun's WebCrypto implements all three primitives, so the suite adds no dependency.

---

## 8. Testing Strategy

- **Unit tests**: ML-DSA-87 and ML-KEM-1024 sizes and round trips. Session-key derivation cross-checked against an independent HKDF implementation, with and without a PSK (pinned vector). Frame encrypt-decrypt round trip; a frame sealed under a PSK session fails without the PSK. Fingerprint and site id derivation. Keyring validation rejects the `public_key` form and non-`ml-dsa-87` entries with the host named. Key loading behaves identically with `host.key` / `host.pub` absent and present, and never reads or rewrites them.
- **Integration tests**: End-to-end WS sync between two in-process hosts. Suite mismatch (4001), wrong hub (4004), replay / tamper / unknown signer (4003), handshake timeout (4008), pending-socket cap (1013), PSK mismatch (4009), PSK rotation on SIGHUP (4010). An unauthenticated or replayed INIT never evicts a live spoke.
