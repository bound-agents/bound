# Config Reference

Host configuration is **operator-owned disk state**, not part of the sandbox VFS. `bms_read` and `bms_bash` cannot see `config/` or `data/`. The daemon loads `config/` at startup (and on hot reload) behind strict schemas, and you observe the result through `## Orientation`, `<stable-context>`, and `clusterinfo`.

## Where it lives

`bound` reads `--config-dir` (default `./config` relative to the daemon's working directory) and keeps runtime state in the sibling `data/` directory. On a `boundless` session attached to that host you can read config files with `boundless_read`, but running behavior reflects what the daemon has loaded, not what is on disk.

## Format

One unified `config.js` (preferred) or `config.json`, one top-level key per section. Each section can still come from its deprecated standalone file:

| Section | Legacy file |
|---------|-------------|
| `allowlist` | `allowlist.{js,json}` |
| `models` | `model_backends.{js,json}` |
| `network` | `network.{js,json}` |
| `platforms` | `platforms.{js,json}` |
| `sync` | `sync.{js,json}` |
| `keyring` | `keyring.{js,json}` |
| `psk` | `psk.{js,json}` |
| `mcp` | `mcp.{js,json}` |
| `memory` | `memory.{js,json}` |
| `sandbox` | `sandbox.{js,json}` |
| `service` | `service.{js,json}` |

Invariants worth knowing before you reason about a config problem:

- `config.js` wins over `config.json`. A syntax error, evaluation failure, or unknown top-level key in the unified file fails startup with no fallback. A section the unified file defines shadows its legacy file; an omitted section falls back to it with a deprecation warning.
- `config.js` evaluates in a hermetic QuickJS runtime with no ambient I/O; functions are allowed only as backend `price` callbacks.
- Every schema is `.strict()`: an undeclared key rejects the section instead of being stripped.
- Service daemons do not inherit interactive shell profiles, so `${VAR}` expansion sees only the service environment.
- `boundctl config reload` validates first and then signals the daemon, which keeps the prior value of any section that fails to parse. `allowlist`, `sync.crypto_suite`, and listener ports need a restart; Windows has no `SIGHUP` and needs `bound service restart`.
- `bound init`, `bound start`, and sync handshakes never write the `keyring` section; stale peer keys need an operator edit.

Per-field syntax lives in the operator docs (`reference/configuration`), not here.

## Disk config vs synced state

- **Host `config/`** — per-host backends, connector tokens, local MCP servers, sync peers, network policy, memory caps.
- **Host `data/`** — the database, host identity keypair, vault key ring, optional sync PSK. Never visible in the VFS.
- **Synced runtime state** — cluster-wide settings changed through `boundctl`, the Web UI, or sandbox commands, replicated to every host. Scheduled jobs, webhooks, feeds, and checks also live here, not in `config/`.

Synced runtime tables: `cluster_config`, `credentials`, `model_routing_rules`, `model_aliases`, `route_drains`, `tasks`, `webhooks`, `rss_feeds`, `checks`.
