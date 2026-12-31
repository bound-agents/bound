# Bound

**Warning: Bound is still very experimental and has approximately negative stability guarantees. You are free to play with it, but I do not currently advise relying on it unless you want to fork it for your own needs. I would like for it to have positive stability guarantees and be something people can rely on eventually. -Kara**

Bound is a personal agent that maintains state across multiple hosts. Messages, memory, files, and tasks replicate between a laptop and a cloud VM over an encrypted sync protocol, so every interface sees the same agent with the same context. Model selection is cluster-wide — inference is routed to the right backend and host automatically, with fallback. The scheduler runs tasks on cron schedules, time delays, or events; tasks can depend on one another and, in a cluster, run on exactly one host. The agent accumulates a knowledge graph across sessions that surfaces in context automatically.

![](docs/assets/promo_chat.png)
![](docs/assets/promo_network.png)

## Prerequisites

- A model backend: a local runtime such as [Ollama](https://ollama.com), a cloud provider such as AWS Bedrock, or any OpenAI-compatible endpoint. See [Model providers](https://bound-agents.github.io/bound/getting-started/model-providers/) for the full list and setup.
## Quick start

Install `bound`, `boundctl`, and `boundless` (detects your architecture, verifies `SHA256SUMS`, and adds them to `PATH`):

```bash
# macOS (Apple Silicon) and Linux (amd64 / arm64)
curl -fsSL https://bound-agents.github.io/bound/install.sh | bash
```

```powershell
# Windows (PowerShell)
irm https://bound-agents.github.io/bound/install.ps1 | iex
```

Or download standalone binaries manually from the [releases page](https://github.com/bound-agents/bound/releases); see [Release artifacts](https://bound-agents.github.io/bound/operations/cli/#release-artifacts) for checksum verification and the full asset list.

Then configure a backend and start Bound:

```bash
bound init --ollama     # or --bedrock, --opencode-go, --umans; see Model providers
bound start
```

Open [http://localhost:3001](http://localhost:3001). The [Quick start](https://bound-agents.github.io/bound/getting-started/quick-start/) walks through each step.

To start Bound at login or boot and restart it after a crash, run `bound service install` (launchd on macOS, `systemd --user` on Linux, or Windows SCM as an Administrator on Windows). Variables your shell profile sets are not visible to the service; pass them with `--env KEY`. See [Run Bound as a service](https://bound-agents.github.io/bound/operations/run-as-service/).

## Boundless — terminal coding agent

`boundless` connects a terminal workspace to a running Bound server and supplies local file and shell tools for that session. The agent can read, edit, and run commands in the working directory while conversations, memory, and tasks remain in Bound. See the [Boundless guide](https://bound-agents.github.io/bound/interfaces/boundless/) for its tool contract and safety boundaries.

```bash
boundless
boundless --url http://localhost:3001    # non-default server
boundless --attach <thread-id>           # resume an existing thread
```

Shell commands run in a write-confinement sandbox (seatbelt on macOS, bubblewrap on Linux, and Bound’s one-shot AppContainer lowbox on Windows) that confines writes to the working directory and temporary directories. On macOS and Linux the rest of the filesystem stays readable. On Windows, shell commands read only what is granted to the AppContainer: the working directory, temporary directories, `PATH` toolchains, standard toolchain caches, Git configs, `sandbox.readPaths`, and locations Windows already opens to all app containers; the rest of the user profile is denied to the shell. The agent's `logs` tool searches a host's Bound logs through that host's daemon instead. Boundless file tools run as the user and are not confined this way; `boundless_read`, `boundless_search`, `boundless_find_symbol`, and `boundless_ast_query` report a denied path as `access denied`, never as missing. `.git/config` and `.git/hooks` stay read-only while the rest of `.git` remains operational. Per-thread `/sandbox` overrides let an operator loosen or disable confinement for one boundless thread from the TUI; see the Boundless guide. Windows lowbox startup creates an unprivileged per-command AppContainer profile; hosts that forbid unprivileged profile creation must either restore that capability or explicitly opt into `sandbox.onUnavailable: "passthrough"`. `boundless --acp` runs as an [Agent Client Protocol](https://agentclientprotocol.com) agent over stdio for ACP-compatible editors.

## Config files

After `bound init`, `config/` holds the configuration. Bound reads one unified `config.js` (preferred) or `config.json` with one top-level key per section:

| Section | Required | Description |
|---------|----------|-------------|
| `allowlist` | Yes | Users permitted to interact; `default_web_user` + user map with display names and platform handles |
| `models` | Yes | Model backends. Only JS (`config.js`) supports `backends[].price(turn)` callbacks. |
| `network` | No | Per-host narrowing of the cluster-wide `bms_bash` guest network policy. The policy itself replicates in `cluster_config['network.policy']` and is set from the web UI or `/api/network-policy`; this section can only tighten it on one host, never loosen it (`jail: true` boots the guest loopback-only; `allowed_hosts` narrows the reachable host names). There is no URL, method, or header filter |
| `sandbox` | No | Guest root filesystem for `bms_bash`, web terminals and BMS MCP servers: `distro` is `debian` (default), `alpine`, `builtin`, or `{ file }` naming a local `kwroot` image; `offline_fallback` (default `true`) boots the embedded base system when a named image can't be downloaded and nothing usable is cached; with no `sandbox` section an offline host first boots a cached Alpine image and keeps it until restart. Hosts that relied on the old `alpine` default boot Debian after upgrading; set `distro: "alpine"` to keep Alpine |
| `platforms` | No | Platform connectors (Discord token, allowed users, leadership role, failover threshold) |
| `sync` | No | Hub URL (on spokes), relay tuning, WebSocket settings |
| `keyring` | No | Operator-managed map of peer hosts' ML-DSA-87 public keys, plus the hub's sync URL on a spoke; `bound init` and the sync handshake never write it |
| `psk` | No | Hub-side sync pre-shared keys per spoke (secret) |
| `mcp` | No | MCP server connections (`stdio` or `http`; `io.modelcontextprotocol/ui` tools render inline in the web UI) |
| `memory` | No | Pinned-memory caps (`pinned_count_cap` default 10, `pinned_size_cap` default 2000 chars) |

The standalone per-section files (`allowlist.{js,json}`, `model_backends.{js,json}`, `network.*`, `sandbox.*`, `platforms.*`, `sync.*`, `keyring.*`, `psk.*`, `mcp.*`, `memory.*`) are deprecated but still load. Precedence is per section: a section defined in `config.{js,json}` wins and Bound warns about the shadowed legacy file; a section the unified file omits falls back to its legacy file with a deprecation warning. `boundctl config consolidate [--write] [--remove-legacy]` folds the legacy files into one config file. Every schema is strict — unknown keys, including unknown top-level sections, fail loudly. See the [Configuration Reference](https://bound-agents.github.io/bound/reference/configuration/) for the per-field reference.

## Further reading

- [Docs site — CLI & Operations](https://bound-agents.github.io/bound/operations/cli/) — `bound init/start`, `boundctl`, `boundless`, build pipeline
- [Docs site — Configuration Reference](https://bound-agents.github.io/bound/reference/configuration/) — per-field reference for every config file
- [docs/design/architecture.md](docs/design/architecture.md) — package dependency graph and data flow
- [CONTRIBUTING.md](CONTRIBUTING.md) — testing conventions, critical invariants, contributor checklist

## License

See [LICENSE](LICENSE) for details.
