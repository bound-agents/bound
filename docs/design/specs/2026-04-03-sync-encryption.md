# RFC: Spoke-to-Hub Sync Encryption

**Supplements:** `2026-03-20-base.md` §8.4, §13.4; `2026-03-25-service-channel.md` §3 (Architecture), §4 (Wire Format)
**Date:** 2026-04-03
**Status:** Draft

---

## 1. Problem Statement

### 1.1 Sync Traffic Is Authenticated but Not Confidential

The sync protocol (§8.4, §13.4) authenticates every inter-host HTTP request with Ed25519 signatures. The signature covers method, path, timestamp, and a SHA-256 hash of the body, ensuring integrity and preventing impersonation. The body itself — serialized JSON containing changelog entries, relay payloads, and relay inbox messages — travels in plaintext.

On a trusted network (localhost, private LAN, VPN), this is sufficient. On an untrusted network (public Wi-Fi, shared hosting, internet transit without TLS), a passive observer sees the full content of every sync cycle:

- **Changelog entries** containing `row_data` for all synced tables: messages (full conversation text), semantic_memory (the agent's entire knowledge base), tasks (schedules, results, payloads), threads (titles, summaries), users, files, hosts, skills, advisories, overlay_index, and cluster_config.
- **Relay payloads** including inference requests (full LLM prompts with system instructions, conversation history, and tool definitions), inference responses (model output), tool call arguments and results, process delegation payloads, and platform delivery content.
- **Relay routing metadata** including target site IDs, relay kinds, stream IDs, and idempotency keys.

The signing headers (`X-Site-Id`, `X-Timestamp`, `X-Signature`) are also plaintext, revealing which hosts are communicating and when sync cycles occur. This is acceptable — the headers contain no sensitive content, and traffic analysis is out of scope for this RFC.

### 1.2 TLS Is Insufficient as the Sole Mitigation

TLS (HTTPS) provides transport-layer encryption and is the standard recommendation for protecting HTTP traffic. However, relying exclusively on TLS for sync confidentiality has three weaknesses in the deployment scenarios the system targets:

**CA trust chain dependency.** TLS authentication relies on the system CA store or operator-managed certificates. A compromised or coerced CA can issue fraudulent certificates for the hub's hostname, enabling MITM. The system already has a self-contained identity model (Ed25519 keyring) that is independent of the CA ecosystem — but the signing protocol only uses it for authentication, not encryption.

**TLS termination exposure.** When the hub sits behind a reverse proxy, load balancer, or CDN that terminates TLS, the proxy sees plaintext request bodies before forwarding to the hub process. The sync traffic — including all conversation content and memory — is visible to the proxy operator. Application-layer encryption eliminates this exposure: the proxy forwards opaque ciphertext to the hub, which decrypts with its own key material.

**Deployment friction.** Obtaining and renewing TLS certificates for spoke-to-hub communication requires either public DNS (for ACME/Let's Encrypt), self-signed CA infrastructure (with distribution to all spokes), or a tunnel service. For a laptop-to-VPS deployment — the primary multi-host scenario — this is achievable but adds operational overhead that many operators will skip. The keyring already distributes cryptographic identity to all hosts; extending it to provide encryption requires zero additional infrastructure.

### 1.3 Scope: Spoke-to-Hub Only

This RFC covers encryption of spoke-to-hub and hub-to-spoke HTTP traffic. It does not address:

- **End-to-end spoke-to-spoke encryption.** The hub decrypts all traffic it receives. Relay payloads routed through the hub are visible to the hub in plaintext after decryption. This is a deliberate design choice: the hub must inspect relay messages to perform routing (reading `target_site_id`, `kind`), apply reducers (LWW conflict resolution on changelog entries), record relay metrics (`relay_cycles`), and execute broadcast fan-out (`event_broadcast` with target `*`). End-to-end encryption between spokes would require rearchitecting the hub from an active participant to a blind forwarder, which is out of scope.
- **Data at rest encryption.** The SQLite database is stored unencrypted. SQLCipher or similar is orthogonal to transport encryption and is not addressed here.
- **WebSocket encryption.** The `/ws` endpoint serves the localhost-only web UI and is not part of inter-host communication.

### 1.4 Timing: Clean Break

The system has not yet deployed a second node. Encryption can be introduced as a mandatory protocol feature rather than an optional upgrade. No backward-compatible plaintext fallback or rolling upgrade mechanism is required. This simplifies the protocol and eliminates the risk of downgrade attacks.

---

## 2. Proposal

### 2.1 Summary

Layer authenticated encryption on top of the existing Ed25519 signing protocol. Each spoke and the hub derive an X25519 key pair from their Ed25519 identity at startup. Spoke-hub pairs compute a static ECDH shared secret from their respective X25519 keys — the spoke uses its X25519 private key and the hub's X25519 public key; the hub uses its X25519 private key and the spoke's X25519 public key. Both arrive at the same shared secret. Request and response bodies are encrypted with XChaCha20-Poly1305 using the shared secret and a random 192-bit nonce.

The signing protocol (§13.4) remains unchanged. Signing headers continue to authenticate identity and provide replay protection. The encrypted body replaces the plaintext JSON body. The hub uses the `X-Site-Id` header (plaintext) to look up the correct shared secret for decryption.

The scheme above is the `ed25519-x25519` crypto suite. A host boots exactly one suite, selected by `sync.crypto_suite` (§3.7). The post-quantum `mlkem1024-mldsa87` suite replaces the static ECDH key with a per-connection ML-KEM-1024 exchange mutually authenticated by ML-DSA-87 signatures inside the WebSocket (§3.7, §5.6); frame encryption (XChaCha20-Poly1305) is identical across suites.

### 2.2 What This Changes

| Section | Change |
|---|---|
| §8.4 (Authentication) | Extended with X25519 key derivation at startup. Keypair management produces both Ed25519 (signing) and X25519 (encryption) keys from the same seed material. |
| §13.4 (Signed HTTP Protocol) | Request and response bodies are encrypted. New headers: `X-Encryption: xchacha20`, `X-Nonce`, `X-Key-Fingerprint`. |
| §8.3 (Event Exchange Protocol) | Push, pull, ack, and relay phase bodies are encrypted/decrypted at the transport boundary. Internal changeset serialization is unchanged. |
| Eager push (`/api/relay-deliver`) | Same encryption scheme as sync phases. |
| Keyring (`config/keyring.json`) | Extended with X25519 public keys (derived, not manually configured). |
| CLI | New `boundcurl` diagnostic tool for inspecting encrypted sync traffic. |

### 2.3 Design Principles

**Encryption is mandatory, not negotiable.** Once deployed, all inter-host HTTP traffic must be encrypted. There is no plaintext mode, no feature flag, and no downgrade path. A spoke that sends plaintext to an encryption-expecting hub receives a clear rejection. This eliminates configuration drift as a failure mode.

**Identity and encryption share one root.** The X25519 encryption key is deterministically derived from the Ed25519 signing key. One keypair generates both capabilities. The operator never manages encryption keys separately — the existing `host.key`/`host.pub` and keyring workflow is the only key management surface.

**The hub is trusted.** The hub decrypts all spoke traffic and has full visibility into sync content. This preserves the existing hub role: active participant in conflict resolution, relay routing, and metric recording. The encryption protects against network-level adversaries, not a compromised hub.

**Encrypt the body, sign the envelope.** The signing headers (`X-Site-Id`, `X-Timestamp`, `X-Signature`, `X-Agent-Version`) remain plaintext. They authenticate the sender and the encrypted body (the signature covers the SHA-256 of the ciphertext, not the plaintext). The hub verifies the signature before attempting decryption, so invalid or unknown senders are rejected without any decryption work.

---

## 3. Requirements (EARS Format)

Requirements use the prefix `R-SE` (Sync Encryption). Numbering is independent.

### 3.1 Ubiquitous

**R-SE1.** The system shall derive an X25519 key pair from the host's Ed25519 identity key pair at startup. The derivation shall be deterministic: the same Ed25519 private key always produces the same X25519 private key. The X25519 public key shall be computable from the Ed25519 public key. The derived X25519 keys shall not be persisted to disk — they are re-derived on each startup from the existing `data/host.key` and `data/host.pub` files.

**R-SE2.** The system shall compute a static ECDH shared secret for each spoke-hub pair. Each host derives shared secrets with every other host in the keyring at startup, using its own X25519 private key and the peer's X25519 public key (derived from the peer's Ed25519 public key in the keyring). The shared secret shall be passed through HKDF-SHA256 with a fixed application-specific salt (`"bound"`) and context info string (`"sync-v1"`) to produce a 256-bit symmetric key. (A non-empty salt follows RFC 5869's recommendation for the extract step, even though the X25519 shared secret has sufficient entropy for an empty salt to be safe.) Derived symmetric keys shall be cached in memory for the lifetime of the process and recomputed when the keyring is reloaded (R-SE14).

**R-SE3.** The system shall encrypt the body of every inter-host HTTP request and response using XChaCha20-Poly1305 with the derived symmetric key (R-SE2) and a random 192-bit nonce generated via `crypto.getRandomValues()`. The system shall not reuse a nonce with the same symmetric key; random generation with 192-bit nonces provides this property with overwhelming probability (collision at ~2^-97 after 2^48 messages). The nonce shall be transmitted in the `X-Nonce` header as a hex-encoded string. The ciphertext shall replace the plaintext JSON body. The `Content-Type` header shall be `application/octet-stream` for encrypted bodies. Empty bodies (e.g., ack phase) shall still be encrypted — XChaCha20-Poly1305 produces a 16-byte authentication tag even for zero-length plaintext, and the `X-Encryption` and `X-Nonce` headers shall be present.

**R-SE4.** The system shall include an `X-Encryption: xchacha20` header on every encrypted request and response to signal that the body is encrypted. A receiver that expects encryption and does not find this header shall reject the request with HTTP 400 and a diagnostic message indicating that plaintext sync is not accepted.

**R-SE5.** The system shall include an `X-Key-Fingerprint` header on every encrypted request. The fingerprint is the first 8 bytes (16 hex characters) of the SHA-256 hash of the sender's X25519 public key in raw form. The receiver shall compare this fingerprint against its locally derived X25519 public key for the claimed `X-Site-Id`. A mismatch shall produce an HTTP 400 response with a diagnostic message: `"Key fingerprint mismatch for site {site_id}: expected {expected}, got {actual}. Keyring may be out of sync."` This enables early detection of keyring inconsistencies before decryption is attempted.

**R-SE6.** The Ed25519 signature (§13.4) shall cover the ciphertext, not the plaintext. Specifically, the `BODY_SHA256` component of the signing base (`METHOD\nPATH\nTIMESTAMP\nBODY_SHA256`) shall be the SHA-256 hash of the encrypted body (ciphertext + authentication tag as transmitted on the wire). This ensures the hub can verify the signature before decrypting — rejecting unknown or tampered requests without spending decryption cycles. The XChaCha20-Poly1305 authentication tag provides a second integrity check on the plaintext after decryption.

**R-SE7.** The system shall encrypt and decrypt at the transport boundary only. Internal changeset serialization (`serializeChangeset`, `deserializeChangeset`), relay message construction, and all application logic shall continue to operate on plaintext JSON. Encryption is applied as the final step before `fetch()` and decryption as the first step after receiving the response body. This keeps the encryption layer independent of the sync protocol's data model.

**R-SE8.** Response bodies from the hub to the spoke shall be encrypted using the same shared secret and scheme. The hub includes `X-Encryption` and `X-Nonce` headers on its responses. `X-Key-Fingerprint` is not required on responses — the spoke implicitly authenticates the hub because only the hub possesses the X25519 private key needed to produce valid ciphertext under the shared secret. If the spoke successfully decrypts the response, the hub's identity is confirmed. The spoke decrypts the response body using the shared secret it derived for the hub. This ensures confidentiality in both directions.

### 3.2 Event-Driven

**R-SE10.** When the system receives an inter-host HTTP request without the `X-Encryption` header (plaintext body), it shall reject the request with HTTP 400 and the message: `"Plaintext sync requests are not accepted. Upgrade to a version with sync encryption."` The rejection shall be logged at WARN level with the sender's site ID. This enforces mandatory encryption with a clear upgrade signal.

**R-SE11.** When decryption of an incoming request body fails (invalid ciphertext, wrong key, corrupted nonce), the system shall reject the request with HTTP 400 and a structured error: `{ "error": "decryption_failed", "site_id": "{sender}", "hint": "Check that keyring.json is identical on both hosts." }` The system shall NOT include the decryption error details (which could serve as an oracle) in the response. The full error shall be logged locally at ERROR level for operator diagnosis.

**R-SE12.** When the `X-Key-Fingerprint` check fails (R-SE5), the system shall reject the request before attempting decryption. The response shall use HTTP 400 with a structured error: `{ "error": "key_mismatch", "site_id": "{sender}", "expected_fingerprint": "{expected}", "received_fingerprint": "{actual}" }`. This is safe to include in the response because key fingerprints are derived from public keys which are already distributed in the keyring.

### 3.3 State-Driven

**R-SE13.** While the system is running, derived X25519 keys and cached shared secrets shall be held in memory only. They shall not be written to disk, logged, or included in any diagnostic output. The `boundcurl` tool (R-SE18) derives keys transiently for each invocation and does not cache them.

**R-SE14.** While the keyring contains a host entry whose Ed25519 public key has changed (e.g., a host regenerated its keypair), the system shall re-derive the X25519 public key and recompute the shared secret for that host on the next process restart or SIGHUP config reload. Stale cached secrets for the old key shall be evicted. This also applies when the hub identity changes via `boundctl set-hub` — the spoke already has the new hub's key in the keyring (it is just another host entry), so the shared secret is already cached; the spoke only needs to switch which cached secret it uses for sync requests. Until the keyring is updated on all hosts, requests from the rekeyed host will fail fingerprint validation (R-SE5) with a clear diagnostic.

### 3.4 Optional / Deferred

**R-SE15.** The `ed25519-x25519` suite does not provide forward secrecy: static ECDH means a compromised Ed25519 private key allows decryption of all past captured traffic encrypted with that key pair. The `mlkem1024-mldsa87` suite provides forward secrecy per connection (R-SE27): its session key comes from an ephemeral ML-KEM-1024 keypair that exists only for the duration of one handshake.

**R-SE16.** Encryption of the WebSocket transport (`/ws`) is deferred. The WebSocket serves the localhost-only web UI (§2.3, R-U4) and is not part of inter-host communication. If the web UI is ever extended to support remote access, WebSocket encryption should be revisited.

**R-SE17.** Selective encryption of relay payload bodies (encrypting the inner payload for the target spoke while leaving routing headers readable by the hub) is deferred. This would provide limited end-to-end confidentiality for relay content without requiring the hub to become a blind forwarder. The hub would still see routing metadata but not payload content. This is architecturally compatible with the current design but adds encryption complexity (two layers: outer spoke-to-hub, inner spoke-to-spoke) and is deferred until a concrete threat model justifies it.

### 3.5 Tooling

**R-SE18.** The system shall include a `boundcurl` CLI tool that provides authenticated, encrypted HTTP access to sync endpoints for diagnostic purposes. It shall load the local host's keypair from `data/host.key`, derive the X25519 key, compute the shared secret for the target host (looked up from the keyring), encrypt the request body, sign the request, send it, decrypt the response, and display the plaintext JSON. Usage: `boundcurl POST /sync/push --data @payload.json [--config-dir ./config] [--data-dir ./data]`. The tool shall also support an offline decrypt mode: `boundcurl --decrypt --peer {site_id} [--nonce <hex>] < captured.bin`. In decrypt mode, if `--nonce` is omitted, the tool shall interpret the first 24 bytes of stdin as the nonce and the remainder as ciphertext (the "nonce-prefixed" wire format). If `--nonce` is provided, the entire stdin is treated as ciphertext. This accommodates both raw capture (where the operator extracts the body and supplies the nonce from the `X-Nonce` header separately) and a convenience format where `nonce || ciphertext` is a single blob.

### 3.6 Unwanted Behavior

**R-SE19.** The system shall not fall back to plaintext transmission if encryption fails. If key derivation fails at startup (e.g., the Ed25519-to-X25519 conversion is unsupported by the runtime's crypto implementation), the system shall log a FATAL error and refuse to start sync. A host that cannot encrypt cannot participate in the cluster.

**R-SE20.** The system shall not log plaintext request or response bodies during normal operation. Debug-level logging of sync traffic shall log ciphertext length, nonce, site ID, and endpoint — not the decrypted content. An explicit `BOUND_LOG_SYNC_PLAINTEXT=1` environment variable may enable plaintext body logging for local development only; this flag shall trigger a startup WARNING: `"Sync plaintext logging is enabled. Do not use in production."`

**R-SE21.** The system shall not accept partially encrypted requests. A request with `X-Encryption: xchacha20` but a missing or malformed `X-Nonce` header shall be rejected with HTTP 400 before any decryption is attempted. A request with `X-Nonce` but no `X-Encryption` header shall be rejected as ambiguous.

**R-SE22.** Error responses for encryption-layer failures (R-SE10 plaintext rejection, R-SE11 decryption failure, R-SE12 fingerprint mismatch) shall be sent as plaintext JSON with `Content-Type: application/json`. The encryption channel is broken in these cases — the hub may not be able to produce ciphertext the spoke can decrypt (e.g., keyring mismatch means different shared secrets). Error responses for application-layer failures (sync logic errors, malformed changesets) shall be encrypted normally, since the encryption channel is intact. The spoke shall detect plaintext error responses by the absence of the `X-Encryption` header and parse them as JSON directly.

### 3.7 Crypto Suites

**R-SE23.** The system shall select its sync crypto suite from `sync.json` `crypto_suite`, one of `ed25519-x25519` (default) and `mlkem1024-mldsa87`, once at startup. Every host in a cluster runs the same suite. A SIGHUP reload that changes `crypto_suite` shall log a WARNING and keep the booted suite; the change takes effect only on restart. Rationale: a live suite switch would tear down every authenticated session at once and cannot be made atomic across hosts.

**R-SE24.** Each suite shall bind one host identity signature algorithm: `ed25519` for `ed25519-x25519`, `ml-dsa-87` for `mlkem1024-mldsa87`. Host keys live in the data directory as `host.<alg>.key` (PKCS#8, mode 0600) and `host.<alg>.pub` (SPKI DER). For `ed25519` the legacy pair `host.key` (PKCS#8) and `host.pub` (text `ed25519:<base64 SPKI>`) is read when no tagged pair exists, and is the pair generated on first boot. `boundctl keygen --alg <alg>` generates a keypair without touching the running suite and prints its base64 SPKI; `boundctl pubkey --alg <alg>` prints the public key of a staged keypair. Neither overwrites an existing keypair.

**R-SE25.** The KeyManager shall read only the keyring entries for the booted suite's signature algorithm. Keys for other algorithms may be present in `keyring.json` and reloaded on SIGHUP without affecting live sync.

**R-SE26.** While booted on `mlkem1024-mldsa87`, the system shall fail closed at startup when the local `ml-dsa-87` keypair is missing or when any keyring peer lacks an `ml-dsa-87` key. It shall not generate keys implicitly, read `host.key`, or derive X25519 keys.

**R-SE27.** While booted on `mlkem1024-mldsa87`, the spoke and hub shall authenticate each WebSocket connection with the in-band handshake of §5.6 and encrypt frames with the 32-byte session key it derives: `HKDF-SHA512(ikm = ML-KEM shared secret [|| psk], salt = "bound", info = "sync-v2" || suite_id || SHA-512(transcript))`, where `psk` is the peer's pre-shared key under R-SE31 when one is configured.

**R-SE28.** The hub shall hold a socket that has not completed the handshake in a pre-authentication state: it shall not register the socket with the connection manager or the sync transport, so an unauthenticated client cannot displace (close code 1008) a live spoke connection. A socket that does not complete the handshake within `sync.ws.handshake_timeout_ms` shall be closed with code 4008. A handshake carrying a different suite id shall be closed with code 4001 before any signature verification; a handshake addressed to a different hub site id shall be closed with code 4004 before any signature verification; every other handshake failure (malformed frame, stale timestamp, replayed nonce, unknown site, invalid signature, invalid KEM key) shall be closed with code 4003. The hub shall hold at most 64 unauthenticated sockets (pending or verifying `HANDSHAKE_INIT`) at once and close any socket opened past that cap with code 1013 before reading a frame from it, so an unauthenticated flood cannot queue unbounded ML-DSA-87 verifications.

**R-SE31.** The `mlkem1024-mldsa87` handshake shall accept an optional 32-byte pre-shared key per spoke-hub pair. The spoke reads it from `<data_dir>/host.psk` (base64, mode 0600, generated by `boundctl keygen --psk`); the hub reads it from `psk.json` `peers.<spoke_site_id>`. Pre-shared keys never appear in `keyring.json`, logs, `boundctl sync-status`, or `hostinfo`. Rationale: the PSK keeps captured traffic confidential against an adversary who later breaks ML-KEM-1024, at the cost of a second secret to distribute.

**R-SE32.** When the two ends of a handshake disagree on the pre-shared key (one side has a key and the other does not, or the keys differ), the handshake shall fail closed: the spoke shall reject `HANDSHAKE_RESPONSE` as `psk_mismatch`, close the socket with code 4009, and increment `sync_state.sync_errors` for the hub. Neither side shall fall back to the no-PSK key schedule.

**R-SE33.** On SIGHUP the system shall re-read `psk.json` and `host.psk`. For every peer whose pre-shared key was added, removed, or changed, the hub shall close that spoke's live connection with code 4010 and the spoke shall reconnect, so no session outlives the key it was derived under. A reload that fails to read either source shall keep the previous key set.

**R-SE34.** `HANDSHAKE_INIT` shall carry, under the spoke's signature, the site id of the hub it is addressed to. Rationale: the hub's replay cache is per process, so without the binding an INIT captured on its way to one hub could open a session on another hub in the same keyring, or on the same hub after a restart, and evict the spoke's live connection.

**R-SE29.** The site id persisted in `host_meta` is the host's durable identity. The system shall derive a site id from the active public key — SHA-256(SPKI)[0:16] for `ed25519`, SHA-512(SPKI)[0:16] for `ml-dsa-87`, hex — only when no site id is persisted yet. Rotating keys or switching suites shall not change the site id, so keyring entries keep their keys.

**R-SE30.** The key fingerprint shall be SHA-256(X25519 public key raw)[0:8] for `ed25519-x25519` (R-SE5) and SHA-512(ML-DSA-87 SPKI)[0:8] for `mlkem1024-mldsa87`, both as 16 hex characters.

---

## 4. Data Model Changes

### 4.1 Keyring Extension

The keyring lists each host's public keys by signature algorithm:

```json
{
  "hosts": {
    "<site_id>": {
      "public_keys": { "ed25519": "<base64 SPKI>", "ml-dsa-87": "<base64 SPKI>" },
      "url": "https://host.example"
    }
  }
}
```

The single-key form `"public_key": "ed25519:<base64 SPKI>"` is accepted and normalized into `public_keys.ed25519`; the two forms may be combined when they agree. The schema is strict: unknown algorithm names, non-base64 values, and hosts with no key are rejected. For `ed25519-x25519`, X25519 public keys are derived from the Ed25519 keys; no additional fields are needed. The derivation is performed at startup when the keyring is loaded.

Internally, the loaded keyring representation gains a computed field per host:

| Field | Type | Source | Notes |
|---|---|---|---|
| `x25519PublicKey` | `CryptoKey` | Derived from `public_key` (Ed25519) | Used for ECDH shared secret computation |
| `sharedSecret` | `Uint8Array` (32 bytes) | ECDH + HKDF | Cached per peer, recomputed on keyring reload |
| `keyFingerprint` | `string` (16 hex chars) | SHA-256(X25519 public key raw)[0:8] | Sent in `X-Key-Fingerprint` header |

These fields are runtime-only and never serialized.

### 4.2 HTTP Protocol Extension

The signed HTTP protocol (§13.4) gains three new headers:

| Header | Direction | Value | Notes |
|---|---|---|---|
| `X-Encryption` | Request + Response | `"xchacha20"` | Signals encrypted body. Absence = plaintext (rejected). |
| `X-Nonce` | Request + Response | Hex-encoded 192-bit random nonce | Per-message, never reused. |
| `X-Key-Fingerprint` | Request only | Hex-encoded first 8 bytes of SHA-256(X25519 pubkey) | Enables pre-decryption keyring mismatch detection. |

Updated protocol summary:

```
Request headers (encrypted sync):
  X-Site-Id:          sender's site ID (hex)
  X-Timestamp:        ISO 8601 (+-5 min skew tolerance)
  X-Agent-Version:    sender's version string
  X-Signature:        Ed25519(key, method + path + timestamp + SHA256(ciphertext))
  X-Encryption:       "xchacha20"
  X-Nonce:            hex-encoded 192-bit random nonce
  X-Key-Fingerprint:  hex-encoded SHA256(X25519 pubkey)[0:8]
  Content-Type:       application/octet-stream

Response headers (encrypted sync):
  X-Encryption:       "xchacha20"
  X-Nonce:            hex-encoded 192-bit random nonce

Verification order:
  1. X-Encryption present? (reject plaintext)
  2. X-Key-Fingerprint matches derived key for X-Site-Id? (reject mismatch)
  3. X-Signature valid over ciphertext? (reject forgery)
  4. X-Timestamp fresh? (reject replay)
  5. Decrypt body with shared secret + X-Nonce (reject corruption)
  6. Process plaintext JSON (existing logic, unchanged)
```

### 4.3 Encrypted Endpoints

All endpoints using the signed HTTP protocol (§13.4) are encrypted:

| Endpoint | Direction | Notes |
|---|---|---|
| `POST /sync/push` | Spoke -> Hub | Changeset body |
| `POST /sync/pull` | Spoke -> Hub | Pull request + response body |
| `POST /sync/ack` | Spoke -> Hub | Ack body |
| Relay phase (within sync) | Spoke <-> Hub | Relay outbox/inbox exchange |
| `POST /api/relay-deliver` | Hub -> Spoke | Eager push relay messages |

Endpoints NOT encrypted (not inter-host):

| Endpoint | Reason |
|---|---|
| `GET/POST /api/*` (non-relay) | Localhost-only web UI API |
| `GET /ws` | Localhost-only WebSocket |
| `POST /hooks/:platform` | Platform webhook ingress (external services, own auth) |

---

## 5. Behavioral Descriptions

### 5.1 Startup Key Derivation

At startup, after loading the Ed25519 keypair (§8.4) and before starting the sync loop:

1. Derive the local X25519 private key from the Ed25519 private key using the birational map (RFC 7748 / libsodium `crypto_sign_ed25519_sk_to_curve25519`).
2. Derive the local X25519 public key from the Ed25519 public key using the corresponding public key conversion (`crypto_sign_ed25519_pk_to_curve25519`).
3. For each host in the keyring:
   a. Derive the peer's X25519 public key from their Ed25519 public key.
   b. Compute the raw ECDH shared secret: `X25519(local_private, peer_public)`.
   c. Derive the symmetric key: `HKDF-SHA256(ikm=shared_secret, salt="bound", info="sync-v1", length=32)`.
   d. Compute the peer's key fingerprint: `SHA-256(peer_x25519_public_raw)[0:8]` as hex.
   e. Cache the symmetric key and fingerprint in memory, keyed by site ID.
4. Log at INFO level: `"Sync encryption initialized: {N} peer keys derived."`

If the Ed25519-to-X25519 conversion is unavailable in the runtime (R-SE19), log FATAL and exit. The conversion requires access to the raw Ed25519 key bytes — `crypto.subtle` does not expose this directly, so the implementation will need to use a library (e.g., `@noble/curves` or `tweetnacl`) for the conversion step.

### 5.2 Request Encryption Flow (Spoke)

When the `SyncClient` sends a request (push, pull, ack, relay phase):

1. Serialize the body to JSON (existing logic, unchanged).
2. Generate a random 192-bit nonce: `crypto.getRandomValues(new Uint8Array(24))`.
3. Encrypt the JSON body with XChaCha20-Poly1305 using the hub's symmetric key and the nonce. The output is ciphertext || authentication tag (combined, as produced by the AEAD).
4. Sign the request using the existing `signRequest()` function, passing the **ciphertext** as the body (so `BODY_SHA256` covers the encrypted bytes).
5. Set headers: existing signing headers + `X-Encryption`, `X-Nonce` (hex), `X-Key-Fingerprint`, `Content-Type: application/octet-stream`.
6. Send the request with the ciphertext as the body.

### 5.3 Request Decryption Flow (Hub)

When the hub receives an inter-host request (`/sync/*`, `/api/relay-deliver`):

1. Check for `X-Encryption` header. If absent, reject with HTTP 400 (R-SE10).
2. Read `X-Site-Id` to identify the sender. Look up the cached symmetric key and expected fingerprint.
3. Compare `X-Key-Fingerprint` against expected. If mismatch, reject with HTTP 400 (R-SE12).
4. Verify the Ed25519 signature over the ciphertext body (existing `verifyRequest()`, unchanged).
5. Read the 192-bit nonce from `X-Nonce` (hex-decode). Validate length (exactly 24 bytes). If malformed, reject with HTTP 400 (R-SE21).
6. Decrypt the body with XChaCha20-Poly1305 using the sender's symmetric key and the nonce.
7. If decryption fails (authentication tag mismatch), reject with HTTP 400 (R-SE11).
8. Parse the decrypted bytes as JSON. Proceed with existing sync logic.

Response encryption follows the same pattern in reverse: the hub encrypts its response body with the spoke's symmetric key and a fresh random nonce, and includes `X-Encryption` and `X-Nonce` headers. The spoke decrypts the response using the shared secret it derived for the hub. Successful decryption (AEAD authentication tag verification) implicitly authenticates the hub — only the hub possesses the X25519 private key needed to compute the shared secret and produce valid ciphertext. No `X-Key-Fingerprint` check is performed on responses (R-SE8). If the response lacks the `X-Encryption` header, the spoke shall check whether the HTTP status indicates an encryption-layer error (R-SE22) and parse the body as plaintext JSON error.

### 5.4 Eager Push Encryption

Eager push (`eagerPushToSpoke`) follows the same encryption scheme. The hub encrypts the push body with the target spoke's symmetric key. The spoke decrypts using the hub's symmetric key (which is the same shared secret — ECDH is symmetric). Headers and verification follow the same pattern as sync requests.

### 5.5 boundcurl Diagnostic Tool

`boundcurl` is a standalone CLI command (R-SE18, compiled as `dist/boundcurl`) that provides human-readable access to encrypted sync endpoints. It is intended for operator debugging, not programmatic use.

**Modes:**

- **Request mode** (default): `boundcurl POST /sync/pull --data '{"since":0}' [--config-dir X] [--data-dir X]`
  - Loads keypair from data dir, keyring from config dir.
  - Derives X25519 key, computes shared secret with hub (from sync.json hub reference).
  - Encrypts body, signs request, sends to hub URL.
  - Decrypts response, pretty-prints JSON.

- **Decrypt mode**: `boundcurl --decrypt --peer {site_id} [--nonce <hex>] < captured.bin`
  - Reads ciphertext from stdin.
  - Derives shared secret with the named peer.
  - If `--nonce` is provided, treats entire stdin as ciphertext and uses the supplied nonce.
  - If `--nonce` is omitted, interprets the first 24 bytes of stdin as the nonce and the remainder as ciphertext (nonce-prefixed convenience format).
  - Decrypts and prints plaintext JSON.

**Capture workflow:** To capture encrypted sync traffic for offline analysis, an operator can use a packet capture tool (tcpdump, mitmproxy) to extract the HTTP body and the `X-Nonce` header value separately. The body is passed on stdin; the nonce via `--nonce`. Alternatively, a future diagnostic mode could emit nonce-prefixed blobs to a file for single-command decryption.

### 5.6 In-Band Handshake (`mlkem1024-mldsa87`)

The spoke opens `/sync/ws` with no signature headers and sends one plaintext `HANDSHAKE_INIT` frame (type `0x08`). The hub answers with one plaintext `HANDSHAKE_RESPONSE` frame (type `0x09`). Every frame after that is an XChaCha20-Poly1305 frame under the session key. Each handshake field is a 4-byte big-endian length followed by its bytes.

```
HANDSHAKE_INIT     = 0x08 || suite_id || site_id || hub_site_id || timestamp (ISO 8601)
                          || client_nonce (32 B) || ML-KEM-1024 public key (1568 B)
                          || ML-DSA-87 signature (4627 B)
HANDSHAKE_RESPONSE = 0x09 || hub_site_id || server_nonce (32 B)
                          || ML-KEM-1024 ciphertext (1568 B) || ML-DSA-87 signature (4627 B)
                          || key_confirmation (32 B)

spoke signs  "bound-sync-v2 handshake-init"     || INIT fields 1-6
transcript = full HANDSHAKE_INIT frame || 0x09 || RESPONSE fields 1-3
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
8. Encapsulate to the ephemeral ML-KEM-1024 key, derive the session key with the PSK configured for `site_id` (if any), compute `key_confirmation`, send `HANDSHAKE_RESPONSE`, then register the connection and start the transport (snapshot seeding, changelog drain, spool drain).

Before step 1, a socket opened while 64 other sockets are unauthenticated is closed with 1013 (R-SE28).

The spoke checks that `hub_site_id` is the configured hub, verifies the hub's ML-DSA-87 signature over the transcript against the hub's keyring key, decapsulates, derives the session key with the PSK configured for the hub (if any), and recomputes `key_confirmation`. A mismatch after a valid signature means the pre-shared keys disagree; the spoke records `psk_mismatch`, closes with 4009, and backs off (R-SE32). Because the transcript contains the whole INIT, a response minted for any other INIT fails verification. Frames that arrive while the spoke is still verifying the response are queued and processed once the session key exists. A spoke that sees no valid response within `sync.ws.handshake_timeout_ms` tears the socket down and reconnects with a fresh ephemeral key.

---

## 6. Interaction with Existing Specifications

### 6.1 Base Spec (2026-03-20)

- **§8.4 (Authentication)**: Extended. Ed25519 keypair management at startup gains an X25519 derivation step (§5.1). The keypair files on disk (`host.key`, `host.pub`) remain Ed25519-only; X25519 keys are derived in memory at startup.
- **§13.4 (Signed HTTP Protocol)**: Extended. Three new headers. Signing base is unchanged but the `BODY_SHA256` now hashes ciphertext. Verification order gains encryption-specific steps before the existing signature check.
- **§8.3 (Event Exchange Protocol)**: Unchanged at the semantic level. Push, pull, ack, and relay continue to exchange the same JSON structures. Encryption/decryption is transparent to changeset serialization and reducer logic.
- **§8.5 (Live Hub Migration)**: `boundctl set-hub` drains relay messages before switching. The drain mechanism is unaffected — messages are decrypted at the transport boundary and re-encrypted for the new hub. The spoke already has a cached shared secret for the new hub (all keyring peers are pre-computed at startup per R-SE2); `set-hub` changes which cached secret is used for sync requests, not the key derivation itself (R-SE14).
- **§12.7 (`boundctl` CLI)**: Extended. `boundcurl` is a new binary target (R-SE18). The CLI compilation in `scripts/` and `packages/cli` must be updated to produce the `dist/boundcurl` binary.

**Deployment note:** Encrypted sync requests use `Content-Type: application/octet-stream` instead of `application/json`. Reverse proxies, WAFs, or middleware that inspect or transform request bodies based on Content-Type may need configuration updates. Operators using such middleware in front of the hub should verify that `application/octet-stream` bodies are passed through without modification.

### 6.2 Service Channel Spec (2026-03-25)

- **Relay transport**: All relay kinds (tool_call, inference, process, intake, platform_deliver, event_broadcast, cancel, and their response kinds) are encrypted identically. The relay processor operates on decrypted payloads; encryption is invisible to relay routing logic.
- **Eager push** (§3.5, §4.3): Encrypted per R-SE3 and §5.4. The hub encrypts pushed messages with the target spoke's symmetric key.
- **Metrics** (§9.2): The `relay_cycles` table records per-cycle latency and success. Encryption adds negligible latency (sub-millisecond for payloads under 2MB) and does not warrant a new metrics column. Encryption-layer failures (fingerprint mismatch, decryption failure, plaintext rejection) are logged at WARN/ERROR level per R-SE10, R-SE11, R-SE12. Structured metrics for encryption failures are deferred — logging is sufficient for the initial deployment, and the failure modes produce clear diagnostic messages. If operational experience reveals that structured queries over encryption failures are needed, a future RFC can add columns to `relay_cycles` or a dedicated table.

### 6.3 Sync Protocol Design Doc

- **Request signing** (`packages/sync/src/signing.ts`): The `signRequest()` and `verifyRequest()` functions are unchanged. They continue to sign/verify over the body bytes — which are now ciphertext bytes. No modification needed.
- **Crypto module** (`packages/sync/src/crypto.ts`): Loads and generates algorithm-tagged host keys. Suite primitives live behind the `CryptoSuite` interface in `packages/sync/src/suites/`; a new suite adds one implementation and one `crypto_suite` enum value. The in-band handshake is `packages/sync/src/handshake.ts`.

---

## 7. Cryptographic Choices

### 7.1 Why XChaCha20-Poly1305 over AES-256-GCM

Both are AEAD ciphers suitable for this use case. XChaCha20-Poly1305 is preferred for two reasons:

- **192-bit nonces** eliminate nonce collision risk. AES-GCM's 96-bit nonces have a birthday bound at ~2^32 messages per key. With static ECDH (one key per spoke-hub pair for the lifetime of the keypair), a high-frequency sync cycle (every 30 seconds for months) could approach this bound. XChaCha20's 192-bit random nonces have a collision probability of ~2^-97 at 2^48 messages — effectively zero.
- **No hardware dependency.** AES-GCM performance depends on AES-NI. XChaCha20 is fast in software on all architectures, including ARM (Raspberry Pi spokes) without AES acceleration.

### 7.2 Why Static ECDH (Not Ephemeral)

Static ECDH derives one shared secret per spoke-hub pair from their long-lived keys. Ephemeral ECDH would generate a fresh X25519 keypair per sync cycle.

Static ECDH is chosen because:

- **Zero round trips.** Shared secrets are derived at startup from the keyring. No handshake phase is needed.
- **Simpler protocol.** No ephemeral key negotiation, no session state, no key commitment schemes.
- **Acceptable tradeoff.** The cost is no forward secrecy: a compromised Ed25519 private key allows decryption of all past traffic captured with that keypair. This is accepted (R-SE15) because the Ed25519 private key is stored on disk with mode 0600, and the primary threat model is network-level adversaries, not host compromise.

### 7.3 Why HKDF

The raw ECDH output is a group element, not a uniformly random key. HKDF-SHA256 with a fixed salt (`"bound"`) and info string (`"sync-v1"`) extracts a proper symmetric key and domain-separates it from any other use of the same shared secret (future-proofing for key derivation if additional protocols are added). The non-empty salt follows RFC 5869's recommendation for the extract step, and the info string enables deriving distinct keys for different purposes from the same shared secret if needed in the future.

### 7.4 Why ML-KEM-1024 and ML-DSA-87

Shor's algorithm breaks X25519 and Ed25519 on a large quantum computer, and captured static-ECDH traffic can be decrypted retroactively once that happens. ML-KEM (FIPS 203) and ML-DSA (FIPS 204) are the NIST-standardized lattice replacements; the 1024 / 87 parameter sets are the Category 5 levels, matching the 256-bit symmetric strength of XChaCha20-Poly1305. An ephemeral KEM per connection adds forward secrecy, which static ECDH (§7.2) gave up. The cost is size, paid once per connection: about 6.2 KB for `HANDSHAKE_INIT` and 6.3 KB for `HANDSHAKE_RESPONSE`, and a 2,614-byte SPKI per keyring entry. HKDF uses SHA-512 so the hash output does not cap the derived key's post-quantum margin, and the transcript hash in `info` binds the session key to both signed handshake messages. Bun's WebCrypto implements all three primitives, so the suite adds no dependency.

---

## 8. Testing Strategy

- **Unit tests**: X25519 derivation from known Ed25519 keys (test vectors). ECDH shared secret symmetry (A derives same secret as B). Encrypt-decrypt round trip. Empty body encrypt-decrypt round trip. Fingerprint computation. Nonce uniqueness (statistical test over 10,000 generations). Rejection of missing/malformed headers. Plaintext error responses parsed correctly when `X-Encryption` header is absent (R-SE22).
- **Integration tests**: Full sync cycle (push/pull/ack/relay) with encryption enabled between two in-process hosts. Keyring mismatch detection (modify one host's key, verify fingerprint rejection). Decryption failure on corrupted ciphertext. Eager push with encryption. Hub migration: verify spoke switches to new hub's cached secret without restart.
- **Compatibility**: Verify that the signing protocol's signature verification passes when the body is ciphertext (not plaintext). This confirms R-SE6 — the signature covers ciphertext.
- **boundcurl**: Request mode against a running hub. Decrypt mode with nonce-prefixed blob. Decrypt mode with explicit `--nonce` flag. Verify output matches expected plaintext.
