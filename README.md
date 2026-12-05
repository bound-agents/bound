# Bound

**Warning: Bound is still very experimental and has approximately negative stability guarantees. You are free to play with it, but I do not currently advise relying on it unless you want to fork it for your own needs. I would like for it to have positive stability guarantees and be something people can rely on eventually. -Kara**

Bound is a personal agent that maintains state across multiple hosts. Messages, memory, files, and tasks replicate between a laptop and a cloud VM over an encrypted sync protocol, so every interface sees the same agent with the same context. Model selection is cluster-wide — inference is routed to the right backend and host automatically, with fallback. The scheduler runs tasks on cron schedules, time delays, or events; tasks can depend on one another and, in a cluster, run on exactly one host. The agent accumulates a knowledge graph across sessions that surfaces in context automatically.

![](docs/assets/promo_chat.png)
![](docs/assets/promo_network.png)

## Prerequisites

- An LLM backend (one of):
  - [Ollama](https://ollama.com) running locally — easiest to start
  - AWS Bedrock access
  - Any OpenAI-compatible endpoint (Cerebras, z.AI, OpenCode Go, etc.)
  - [umans.ai](https://code.umans.ai) — self-configuring; routed through its Anthropic Messages API with prompt caching (`UMANS_API_KEY`)

## Quick start

Download the latest binaries from the [releases page](https://github.com/bound-agents/bound/releases). Each release carries `bound`, `boundctl` and `boundless` for four targets: `linux-amd64`, `linux-arm64`, `darwin-arm64` (Apple Silicon only) and `windows-x64` (`.exe`), named `<binary>-<target>`, for example `bound-linux-amd64` or `bound-windows-x64.exe`. Verify the downloads against the release's `SHA256SUMS`, then make the binary executable and put it on your `PATH`:

```bash
sha256sum -c SHA256SUMS --ignore-missing      # macOS: shasum -a 256 -c SHA256SUMS --ignore-missing
mv bound-linux-amd64 bound
chmod +x bound
sudo mv bound /usr/local/bin/
bound --version
```

The macOS binaries are ad-hoc signed, not notarized; clear the download quarantine with `xattr -d com.apple.quarantine bound` before the first run. See [Release artifacts](https://bound-agents.github.io/bound/guides/cli-operations/#release-artifacts) for the full asset list.

```bash
# Pick a backend
bound init --ollama
bound init --bedrock --region us-east-1
bound init --opencode-go
bound init --umans          # needs UMANS_API_KEY; self-configuring

bound start
```

Open [http://localhost:3001](http://localhost:3001). The sync protocol listens on port 3000 (`PORT`); the web UI on port 3001 (`WEB_PORT`).

To start Bound at login or boot and restart it after a crash, run `bound service install` (launchd on macOS, `systemd --user` on Linux). Variables your shell profile sets are not visible to the service; pass them with `--env KEY`. See [Run Bound as a service](https://bound-agents.github.io/bound/guides/run-as-service/).

## Boundless — terminal coding agent

`boundless` connects a terminal workspace to a running Bound server and supplies local file and shell tools for that session. The agent can read, edit, and run commands in the working directory while conversations, memory, and tasks remain in Bound. See the [Boundless guide](https://bound-agents.github.io/bound/guides/boundless/) for its tool contract and safety boundaries.

```bash
boundless
boundless --url http://localhost:3001    # non-default server
boundless --attach <thread-id>           # resume an existing thread
```

Shell commands run in a write-confinement sandbox (seatbelt on macOS, bubblewrap on Linux, and Bound’s one-shot AppContainer lowbox on Windows): the whole filesystem is readable but writes are confined to the working directory and temporary directories. `.git/config` and `.git/hooks` stay read-only while the rest of `.git` remains operational. Per-thread `/sandbox` overrides let an operator loosen or disable confinement for one boundless thread from the TUI; see the Boundless guide. Windows lowbox startup creates an unprivileged per-command AppContainer profile; hosts that forbid unprivileged profile creation must either restore that capability or explicitly opt into `sandbox.onUnavailable: "passthrough"`. `boundless --acp` runs as an [Agent Client Protocol](https://agentclientprotocol.com) agent over stdio for ACP-compatible editors.

## Config files

After `bound init`, `config/` contains:

| File | Required | Description |
|------|----------|-------------|
| `allowlist.js` / `allowlist.json` | Yes | Users permitted to interact; `default_web_user` + user map with display names and platform handles |
| `model_backends.js` / `model_backends.json` | Yes | JS takes precedence when present; otherwise JSON static backend configuration is loaded. Only JS supports `backend.price(turn)` callbacks. |
| `network.js` / `network.json` | No | Outbound HTTP allowlist for the sandbox, with per-URL header injection |
| `platforms.js` / `platforms.json` | No | Platform connectors (Discord token, allowed users, leadership role, failover threshold) |
| `sync.js` / `sync.json` | No | Hub URL (on spokes), relay tuning, WebSocket settings |
| `keyring.js` / `keyring.json` | No | Operator-managed map of peer hosts' ML-DSA-87 public keys and sync URLs; `bound init` and the sync handshake never write it |
| `mcp.js` / `mcp.json` | No | MCP server connections (`stdio` or `http`; `io.modelcontextprotocol/ui` tools render inline in the web UI) |
| `memory.js` / `memory.json` | No | Pinned-memory caps (`pinned_count_cap` default 10, `pinned_size_cap` default 2000 chars) |

All operator configs support a `.js` alternative that takes precedence over JSON; each default-exports one object and uses the same strict schema. `model_backends.js` is the only JavaScript config permitted to define `backend.price(turn)` callbacks. All schemas are strict — unknown keys fail loudly. See the [Configuration Reference](https://bound-agents.github.io/bound/reference/configuration/) for the per-field reference.

## Further reading

- [Docs site — CLI & Operations](https://bound-agents.github.io/bound/guides/cli-operations/) — `bound init/start`, `boundctl`, `boundless`, build pipeline
- [Docs site — Configuration Reference](https://bound-agents.github.io/bound/reference/configuration/) — per-field reference for every config file
- [docs/design/architecture.md](docs/design/architecture.md) — package dependency graph and data flow
- [CONTRIBUTING.md](CONTRIBUTING.md) — testing conventions, critical invariants, contributor checklist

## License

See [LICENSE](LICENSE) for details.
