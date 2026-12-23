# Sandbox Reference

Bound separates **Bound Main Station** (the server-side database-backed VFS and `unkernel` Linux guest behind `bms_*`) from **Boundless Satellite Station** (the operator's host checkout behind `boundless_*`). Keeping the two apart prevents two recurring mistakes: editing VFS paths when you meant to edit a host repository, and querying SQLite `files` mid-turn expecting to see a `bms_write` that has not flushed yet.

## Server VFS (`ClusterFs`) and deferred persistence

The `bms_*` file, search, code-intelligence, and shell tools share one in-memory POSIX VFS (`ClusterFs`):

- **Writable roots:** `/home/user` (default `cwd`) and `/tmp` (plus any explicit writable mount). `bms_write` and `bms_edit` reject paths outside writable roots and reject host-shaped paths (`C:\...`).
- **Read-only `/mcp` mount:** live and peer-relayed MCP resources mount at `/mcp/<server>/...` with `EROFS` on writes and never enter workspace snapshots.
- **Hydration (`HYDRATE_FS`) and end-of-loop flush (`FS_PERSIST`):** before each loop's pre-snapshot, Bound incrementally pulls active `files` rows modified since its last cursor (web uploads and synced peer writes). Workspace mutations stay in memory during the turn and flush to the synced `files` table (LWW) **once when the loop ends** (`persistWorkspaceChanges`: SHA-256 OCC inside `BEGIN IMMEDIATE`, `file:changed` emitted after `COMMIT`, 1 MiB per-file and 50 MiB total-diff caps).

**Deferred-snapshot gotcha:** mid-loop, a file written with `bms_write` or `bms_bash` is immediately visible to `bms_read` and subsequent `bms_bash` commands, while `SELECT ... FROM files` still reflects the pre-turn state until `FS_PERSIST` runs. Verify workspace writes with `bms_read`, not `query`. (Direct `files` inserts such as `show` snapshots, user uploads, and binary MCP resources commit immediately.)

## The `unkernel` shell (`bms_bash`) and network access

Every `bms_bash` call runs `sh -c <command>` inside a warm **`unkernel`** Linux VM (compiled to WebAssembly, emulated `aarch64` userland on a worker thread; requires WebAssembly JSPI). `/home/user` and `/tmp` sync between `ClusterFs` and the guest before and after each serialized command; `/mcp` attaches read-only. Anything written outside `/home/user` and `/tmp` (or left as a background daemon inside the guest) disappears whenever the VM idles out (5 min default), times out (exit `124`), aborts (exit `130`), or reloads network policy.

**Network policy:**
- Controlled by host `config` section `network` (`packages/cli/src/commands/start/sandbox.ts`): when `network` is omitted or `jail: false` (default), the guest boots with `eth0` over host sockets; when `jail: true` (or if `network` config fails validation), the guest boots with loopback `lo` only.
- `network.allowed_hosts` (#551) narrows an unjailed guest to a host-name allowlist: exact names (`api.github.com`), `*.example.com` subdomain wildcards, or IPv4 literals, any port. The guest then boots over unkernel's `wisp` backend to a per-VM loopback relay on the daemon thread that checks each TCP connect's host name and dials that same name; everything else and all UDP are refused. It cannot be combined with `jail: true`. A blocked connect surfaces in the guest as a reset/refused connection, not a DNS failure (DNS answers with placeholder addresses).
- Matching is by host name only: no URL, method, or header filtering exists, and `network` config rejects `allowedUrlPrefixes`, `allowedMethods`, and `transform`. Never put credentials in the guest expecting header injection. Do not assume `curl` or TLS roots exist in the minimal builtin busybox initramfs either — verify available binaries before promising an HTTP fetch.
- **Loop context & bridged host commands:** `loopContextStorage` (`AsyncLocalStorage` from `@bound/sandbox`) automatically passes `{ threadId, taskId }` into host commands bridged at `/run/kw/bin/<name>`: `workspool`, `bms-mcp` (installs cluster-replicated MCP servers jailed inside the guest, defaulting to `network: "deny"`), and connected/proxied MCP server CLIs. Commands invoked outside an agent loop (`boundctl`) have no loop store.

## BMS-jailed MCP servers (`bms-mcp`)

**Lifecycle.** `bms-mcp install <name> --command ... ` writes `cluster_config['mcp.bms:<name>']`. That write (local or replicated) emits `changelog:written`, which queues the MCP reload on every host; the reload spawns the server in its own dedicated guest VM and runs MCP `initialize` + `tools/list` right away ("starts on first use" only describes later respawns after the 10-minute idle park). On success the `<name>` command appears under `/run/kw/bin/` for the next `bms_bash` call and the server's tools land in `hosts.mcp_capabilities`. On failure the server is dropped from the applied config and retried with backoff (15 s doubling to 5 min, log line `[mcp-reload] retrying failed MCP server connects`); the command does not appear until a connect succeeds. A fresh `install` (rewriting the row) also triggers an immediate retry.

**Guest runtime.** Each server VM boots the host's `sandbox.distro` image (default `alpine`, same as `bms_bash`); the VM is separate, so anything installed outside `/home/user` in your `bms_bash` VM (e.g. `/root/.bun`) is not visible to the server. `bun`, `bunx`, `node`, `npm`, `npx`, and `uv` are kw shims (`/usr/lib/kw/bin/`) that download the real program into `~/.local/bin` on first call (bun ~13 s, needs network and `libstdc++`, installed via `apk`); a server VM pays that download on its first spawn, so declare `--network allow` for a server whose command is a shim. The guest root overlay is small (~120 MiB) and can fill: `node` (≈240 MiB unpacked) can fail with a disk-space error while `bun` fits. npm dependencies work only if installed into the server directory (`bun install` in `/home/user/mcp-servers/<name>/`, which syncs) or vendored; a bundled single file (`bun build --target=bun`) is the most robust.

**Authoring.** Unless the request specifies another SDK, version, or language, use the current MCP TypeScript SDK: the v2 `@modelcontextprotocol/server` package (which pulls in `@modelcontextprotocol/core`), with `zod` at `^4.2.0` or later. Resolve the server SDK from npm’s `latest` dist-tag at build time and pin the resolved version exactly in `package.json`. `@modelcontextprotocol/sdk` is the v1 line. Use the SDK for stdio instead of hand-writing JSON-RPC: it handles cancellation and capability negotiation. Run `bun build <entry> --target=bun --outfile=server.js` and register the bundle rather than replicating a `node_modules` tree with the workspace.

**Debugging.** `bms-mcp inspect <name>` returns `connection` (`connected` | `idle` | `disconnected` | `unknown`), `tools`, and this host's start-up diagnostics: `last_error` (e.g. `Connection closed: server program ended (exit 127); stderr: bun: ...`), `last_error_at`, `last_exit`, and `stderr_tail` (last 20 stderr lines). `bms-mcp list` appends `last error:` for disconnected servers. Exit `127` means the command (or its kw shim install) failed. Host logs carry the same evidence under `[mcp-bms] server stderr`, `[mcp-bms] server process ended`, and `[mcp-reload] Failed to connect to <name>`. Test the program by hand first: `cd /home/user/mcp-servers/<name> && echo '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"t","version":"0"}}}' | bun server.ts`.

**Images.** The shell bridge emits MCP `image` content and image `resource` blobs as JSON content blocks. The local loop lifts those blocks to `file_ref` entries instead of offloading them as text (`9d415c6f`); context assembly expands the references for vision-capable models and uses placeholders for text-only models. Separately, `e307c469` gives all `inference_part` rows of a request the same expiry to address the multipart envelope mismatch. Neither change was verified end to end with a deployed BMS MCP image result sent to a remote inference host.

## Output offloading and the 256 KiB tool-result cap

Large outputs pass through two bounds:

1. **Shell offload (`50,000` chars):** `bms_bash` and the `boundless` shell tool offload outputs exceeding `50,000` characters to `/home/user/.tool-results/<toolCallId>.txt` (VFS) or `<tmpdir>/bound-tool-results/<uuid>.txt` (host) and return a `[Tool result offloaded: …]` pointer so you can inspect slices with `bms_read` / `boundless_read` or `grep`.
2. **Universal 256 KiB backstop (`262,144` bytes):** every tool result across all kinds passes through `capToolResultContent` after per-tool caps (`bms_read` lines/bytes, `query` 1,000 rows). Over-cap results are middle-cut with:

```text
[truncated N bytes from middle; tool result exceeded 262144-byte cap — re-run with a narrower scope or pipe through head/grep]
```

Narrow the query, path, or line range instead of retrying the same broad call.

## Boundless Satellite Station (host workspace)

When a `boundless` client is attached, `boundless_*` tools act on the operator's host filesystem (`cwd` in `<system-context>`, or `.worktrees/ws-<threadId>` under `boundless --workspace`).

Several clients can serve one thread at once. Each is a satellite addressed as `name@host`: `name` is the basename of an interactive session's cwd or a headless worker's workspace name, and `host` is the `host_name` of the bound host holding its connection (the `name@host` workspace-reference convention). `bms` names the Bound Main Station (the VFS); it has no `@`, so it never collides with a satellite ref.

- Every `boundless_*` tool takes a required `target` satellite ref in its fixed schema. The call runs only on that satellite; an unknown or offline ref returns an error listing the live satellites, never a fallback to another session. There is no unqualified `"satellite"` alias.
- A thread with no satellite of its own (web, Discord, a task without `workspace`) is still offered the `boundless_*` tools while its user runs a live satellite or headless workspace anywhere in the cluster; every call there names its `target` from the roster. The roster and `target` reach only satellites run by the thread's user, never another user's.
- Live satellites render in the Live State tail as `<session satellite="name@host" host="…" cwd="…" os="…" shell="…" live="…"/>`, so the cached tool schemas do not change as satellites come and go.
- `boundless_copy` takes `source` and `target`, each `bms` or a satellite ref. It copies between `bms` and a satellite or between two satellites in one call without sending file bytes through model context. Cross-daemon copies require current daemons and clients and support regular files up to 8 MiB.
- A second connection claiming the same `name@host` on a thread supersedes the first (`session:evicted`); different refs coexist.
- Tool results carry `metadata.target_host` (the satellite ref that ran the call).

Host confinement combines in-process path/DB guards with OS shell sandboxing (`~/.bound/less/config.{js,json}` `sandbox` policy):

- **Shell tool:** every satellite registers one `boundless_shell` and runs it with its own shell (bash/sh, PowerShell, or `cmd.exe`), so `target` reaches any satellite regardless of the calling thread's shell. The roster's `shell="posix|powershell|cmd"` attribute names each satellite's shell; `boundless_shell_info` reports the kind, executable path, version (e.g. PowerShell 7.4 Core vs Windows PowerShell 5.1), OS and arch, and sandbox mode without running a command. History rows may still name the retired `boundless_bash` / `boundless_pwsh` / `boundless_cmd`; they render and replay, but calling one returns a rename error.
- **Write confinement:** writes are restricted to the session `policyCwd` (passing per-call `cwd` changes path resolution / spawn directory without widening write roots), `os.tmpdir()` / `/tmp`, linked-worktree `gitdir`/`commondir`, and `sandbox.writablePaths`. `db-guard` always refuses `boundless_write`, `boundless_edit`, and `boundless_copy` writes to `bound.db` (and `-wal`/`-shm`/`-journal` or `data/*.db` files, including through symlinks), and fails closed: shell commands that invoke `sqlite3` or target those files are blocked before running (search text in `grep`/`rg` is exempt only when the command parses cleanly). Guard refusals arrive as `[guard:<id>] blocked: …`; one-line `[guard:<id>] advisory: …` notes mean the call ran.
- **Read posture & subtree context:** `profile: "default"` follows host user read permissions on POSIX and selective toolchain/cache/Git grants (plus `sandbox.readPaths`) on Windows; `profile: "strict"` and `sandbox.denyRead` block credential stores and Bound key material (`vault.key`, `host.ml-dsa-87.key`, `host.psk`) across both OS sandboxes and `boundless_*` file/search/code-intel tools. `boundless_read` automatically appends unseen `AGENTS.md` / `CLAUDE.md` files between the session root and the read file's directory.
- **OS shell backends & `.git` protection:**
  - **macOS (`@microsoft/mxc-sdk` seatbelt)** and **Linux (`@microsoft/mxc-sdk` bubblewrap)**: hide the host process table (`ps`/`pgrep`/`pkill` fail inside the shell — use `boundless_processes` to list processes or signal session descendants) and forbid nested sandboxes unless the operator sets TUI `/sandbox off`. `boundless_*` file tools block writes to `.git/hooks`, `.git/config`, `.git/config.worktree`, `core.hooksPath`, and worktree pointers on all OSes, and both POSIX shells keep them read-only too (seatbelt deny-write rules, bubblewrap read-only binds), so `git config <key> <value>` and `git remote add` fail with `could not lock config file` inside the shell while status/commit/fetch/push work.
  - **Windows (`bound-lowbox.exe`):** one-shot AppContainer lowbox with capability-SID DACLs, Job Object tree termination, `cleanup-watch` journal/handle pinning, read-only `.git` control surfaces and `--deny-read` protected DACLs, built-in POSIX shims for `#!/bin/sh` hooks, and a scoped HTTPS Git credential broker (`boundless_processes` is unsupported on Windows).
  - **Startup failure mode (`onUnavailable`):** defaults to `"error"` (fails closed if seatbelt, bubblewrap, or unprivileged `CreateAppContainerProfile` is unavailable); `"passthrough"` runs unsandboxed with an explicit `ran UNSANDBOXED` banner. Only the local operator can toggle per-thread `/sandbox allow <path>|off|on` in the TUI.

## What is NOT in the sandbox

Host `config/` and `data/` (`bound.db`, `vault.key`, `host.ml-dsa-87.key`) never appear in the VFS and cannot be reached from `bms_read` or `bms_bash`. See `references/config.md`.
