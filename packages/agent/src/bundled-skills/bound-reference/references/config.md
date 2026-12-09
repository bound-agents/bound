# Config Reference

Host configuration is **operator-owned disk state**, kept out of the sandbox VFS. Inspecting `/config` with `bms_read` or `bms_bash` finds nothing because host files are not mounted into the VFS. Bound loads `config/` from the host disk at startup (and on hot reload) behind closed Zod schemas.

## Where it lives

`bound` resolves `--config-dir` (default `./config` relative to the daemon's working directory) and places runtime state in the sibling `./data` directory (`resolveDataDir(configDir)` — `bound start` has no `--data-dir` flag; only direct-DB `boundctl` subcommands take `--data-dir`). Neither directory exists in the sandbox VFS. On a `boundless` session attached to the host directory you can read config files with `boundless_read`, though running behavior reflects what the daemon has loaded in memory (`bound doctor` inspects live config, DB, vault, and daemon health).

## The files

`bound init` writes one unified `config.js` (preferred) or `config.json` with one top-level key per section:

| Section | Required | Legacy fallback file | Holds |
|---------|----------|----------------------|-------|
| `allowlist` | yes | `allowlist.{js,json}` | permitted users (`default_web_user`, display names, platform IDs) |
| `models` | yes | `model_backends.{js,json}` | LLM backends or self-configuring provider namespaces |
| `network` | no | `network.{js,json}` | `bms_bash` guest `jail` toggle (`true` = loopback-only, `false`/unset = host sockets; invalid config fails closed); `allowedUrlPrefixes`, `allowedMethods`, and `transform` are not passed by `initSandbox` and do not filter or inject headers on raw `bms_bash` guest sockets (see `references/sandbox.md`) |
| `platforms` | no | `platforms.{js,json}` | connector tokens, allowed users, leadership role, failover timing |
| `sync` | no | `sync.{js,json}` | spoke `hub` URL, relay timeouts, WebSocket tuning, `crypto_suite` |
| `keyring` | no | `keyring.{js,json}` | operator-managed peer `ml-dsa-87` public keys and sync URLs |
| `psk` | no | `psk.{js,json}` | hub-side per-spoke pre-shared keys (`psk.peers.<site_id>`) |
| `mcp` | no | `mcp.{js,json}` | host-local MCP servers (`stdio`, `http` with optional OAuth, or `bms`) |
| `memory` | no | `memory.{js,json}` | pinned-memory caps (`pinned_count_cap` = 10, `pinned_size_cap` = 2000) |

Loader rules (`packages/core/src/config-loader.ts`):
- **Precedence and failure:** `config.js` wins over `config.json`. A syntax error, evaluation failure, or unknown top-level key in the unified file fails startup immediately without falling back to `config.json` or legacy files. When the unified file is valid, sections it defines shadow legacy standalone files (logging a warning); omitted sections fall back to legacy files with a deprecation warning. `boundctl config consolidate [--write] [--remove-legacy]` merges legacy files.
- **QuickJS evaluation (`config.js`):** evaluated in a hermetic QuickJS WASM runtime (8 MiB memory limit, no ambient I/O). Functions are permitted only at `models.backends[].price` and `models.backends[].model_overrides[*].price`.
- **Environment expansion:** `${VAR}` and `${VAR:-default}` expand across string values per section. Service units do not inherit interactive shell profiles; operator env vars for services live in `<data_dir>/service.env` (`bound service install --env KEY`).

For per-field syntax and examples, see `packages/docs/src/content/docs/reference/configuration.md`.

## Schemas are strict — unknown keys fail loudly

`unifiedConfigSchema` and every section or union member in `packages/shared/src/config-schemas.ts` use `.strict()` (Invariant #13). Any undeclared key rejects the section instead of being stripped, so new config fields must land in `config-schemas.ts` before appearing in a config file.

## How config reaches you

At startup, `createAppContext(configDir, dbPath, modelBackends)` validates required sections onto `AppContext.config` (`allowlist`, `modelBackends`) and optional sections onto `AppContext.optionalConfig`. Subsystems consume those typed values (`toRouterConfig()`, `PlatformMcpRegistry`, `KeyManager`, `resolveSandboxNetworkPolicy` for `network.jail`); you observe the resulting capabilities in `## Orientation`, `<stable-context>`, and `hostinfo`.

`boundctl config reload <target>` (`all`, `model_backends`, `mcp`, `keyring`, `psk`, `sync`, `platforms`, `network`, or `memory`) pre-validates the target with the daemon's loader so broken edits fail before signaling, then sends `SIGHUP` to `<data_dir>/bound.pid`. On `SIGHUP`, the daemon reloads all hot-reloadable sections in place (retaining the prior value of any section that fails to parse and refreshing cached AWS shared-config credentials). Exceptions:
- **Boot-only settings:** `allowlist`, `sync.crypto_suite`, and listener env vars (`PORT`, `BIND_HOST`, `WEB_PORT`, `WEB_BIND_HOST`) require a daemon restart.
- **Windows:** Windows has no `SIGHUP`; `boundctl config reload` validates the config and directs the operator to run `bound service restart`.

Key material split between `data/` and `config/`:
- **Host identity keypair (`data/host.ml-dsa-87.key` / `.pub`):** generated on first `bound start` when absent (or staged via `boundctl keygen`), establishing `host_meta.site_id`.
- **Vault key ring (`data/vault.key`):** XChaCha20-Poly1305 keys sealing replicated `credentials` rows; never stored in SQLite and synced across hosts via `VAULT_KEY_SYNC`.
- **Sync pre-shared keys (optional):** spoke holds `data/host.psk` (`bound init --with-sync --with-psk` or `boundctl keygen --psk`); hub maps each spoke under `psk.peers.<site_id>` in `config.{js,json}`. Both sides must match.
- **Peer keyring (`keyring` section):** operator-authored map of peer public keys and sync URLs. `bound init`, `bound start`, and `/sync/ws` handshakes never write or mutate it, so missing or stale peer keys require an operator edit + reload.

## Config vs the sandbox — the mental model

- **Sandbox VFS (`files` table, synced):** your writable workspace via `bms_read` / `bms_write` / `bms_edit` / `bms_bash`.
- **Host `config/` (host disk → `AppContext`):** per-host backends, connector tokens, local MCP servers, sync/keyring peers, network policy, and memory caps.
- **Synced runtime tables (`cluster_config`, `credentials`, `model_routing_rules`, `model_aliases`, `route_drains`):** cluster-wide settings mutated via `boundctl`, Web UI, or sandbox commands (`bms-mcp`) and replicated through `change_log` — including `persona`, `agent_name`, `emergency_stop`, `cluster_hub`, `platform_leader:*`, `routing.model_roles`, `routing.default_effort` / `routing.model_efforts`, `routing.default_fallback_models`, `webhooks_allow_unauthenticated`, cluster MCP registrations (`mcp.remote:*`, `mcp.bms:*`), and envelope-encrypted secrets in `credentials` (`query` exposes `credentials` metadata but blocks `ciphertext`/`nonce` and `webhooks.secret`). Scheduled cron jobs, webhooks, RSS feeds, and checks likewise live in synced tables (`tasks`, `webhooks`, `rss_feeds`, `checks`), not in `config/`.
