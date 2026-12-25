# Sandbox

Bound uses two separate sandboxing layers that guard different filesystems and execution surfaces:

| Dimension | Server VFS & guest (`@bound/sandbox`) | Host workspace sandbox (`@bound/less`) |
|---|---|---|
| **Tools** | `bms_read`, `bms_write`, `bms_edit`, `bms_search`, `bms_read_structure`, `bms_find_symbol`, `bms_ast_query`, `bms_bash` | `boundless_read`, `boundless_write`, `boundless_edit`, `boundless_copy`, `boundless_search`, `boundless_read_structure`, `boundless_find_symbol`, `boundless_ast_query`, `boundless_bash` (`boundless_pwsh` / `boundless_cmd` on Windows) |
| **Filesystem** | Host-singleton in-memory `ClusterFs` (`MountableFs`), hydrated from and flushed to the synced SQLite `files` table via OCC snapshots | The operator's real checkout on disk (or a per-thread linked worktree under `boundless --workspace`) |
| **Shell runtime** | Warm [unkernel](https://github.com/pithings/unkernel) Linux kernel compiled to WebAssembly (emulated `aarch64` userland on a worker thread) | Native OS shell confined by `@microsoft/mxc-sdk` (seatbelt on macOS, bubblewrap on Linux) or `bound-lowbox.exe` (one-shot AppContainer lowbox on Windows) |
| **Read posture** | Isolated to VFS mounts (`/home/user`, `/tmp`, read-only `/mcp`); zero host disk visibility | `profile: "default"` reads broadly per OS permissions (selective user-profile grants on Windows); `profile: "strict"` and `denyRead` block credential stores and Bound key files at both OS and tool boundaries |
| **Write posture** | Writes stay in memory until `persistWorkspaceChanges` commits them (1 MiB/file, 50 MiB/turn batch caps) | Confined to session `cwd`, temp directories, external worktree `gitdir`/`commondir`, and `writablePaths`; `.git` control surfaces and `bound.db` protected |
| **Network** | Controlled by daemon `network` config (`jail: true` removes `eth0`, leaving loopback only; `false`/unset allows outbound TCP through the guarded Wisp relay, never to the host's own addresses) | Controlled by client `sandbox.network` (`"open"` default, `"blocked"` to drop network access) |

The first half of this document covers [`@bound/sandbox`](#boundsandbox); [Sandboxing in boundless](#sandboxing-in-boundless) covers the host client layer.

---

## @bound/sandbox

`@bound/sandbox` (`packages/sandbox/src/`) owns the server-side virtual filesystem, workspace hydration and OCC persistence, the host-command bridge for MCP tools, and the `unkernel` shell executor.

### Virtual filesystem

**Source:** `packages/sandbox/src/vfs/` (`types.ts`, `in-memory-fs.ts`, `mountable-fs.ts`, `internal.ts`)

`IFileSystem` is the POSIX VFS contract implemented by `InMemoryFs`, `MountableFs`, and `@bound/agent`'s `McpResourceFs`. Paths are normalized absolute POSIX paths; failures throw Node-style errors whose `code` and message prefix carry the POSIX errno (`ENOENT`, `EISDIR`, `ENOTDIR`, `EEXIST`, `ENOTEMPTY`, `EINVAL`, `ELOOP`, `EPERM`, `EXDEV`, `EBUSY`, `EROFS`, `ENOSYS`).

- **`InMemoryFs`** stores raw `Uint8Array` bytes per inode. String writes encode with the call's encoding (UTF-8 default) and reads decode with the read's encoding; binary `files` rows hydrate directly as `Uint8Array` so `readFileBuffer` / `readFileBytes` preserve exact bytes. Writes create missing parent directories. Symlinks resolve on intermediate components (`lstat`, `readlink`, `rm`, `cp`, and `mv` do not follow the final component) and fail with `ELOOP` after 40 hops. Hard links share a single node; `chmod` updates permission bits and `utimes` updates `mtime`.
- **`MountableFs`** routes paths to non-nested prefix mounts or a fallback `base` filesystem (mounts at `/` or nested inside another mount are rejected). Mount points and synthesized ancestors stat as directories; `rm` and `mv` on a mount point fail with `EBUSY`. Async operations resolve symlinks across mount boundaries before routing (`writeFileSync` and `mkdirSync` route lexically without symlink resolution). Cross-mount `cp` and `mv` copy bytes, modes, and symlinks; cross-mount `link` fails with `EXDEV`.

### ClusterFs

**Source:** `packages/sandbox/src/cluster-fs.ts`; daemon setup in `packages/cli/src/commands/start/sandbox.ts`

`createClusterFs` builds the host's `MountableFs` layout:

| Mount path | Backend | Role |
|---|---|---|
| `/` (base) | `InMemoryFs` | Catch-all for paths outside explicit mounts (including `/tmp`) |
| `/home/user` | `InMemoryFs` | Default agent working directory |
| `/mcp` | `McpResourceFs` (`@bound/agent`) | Read-only live/relayed MCP resources, mounted by `initSandbox` *after* hydration so `files` rows never land in it |

When called with `{ db, siteId }` (the daemon path), `createClusterFs` returns a `ClusterFsResult` (`{ fs, getInMemoryPaths, getMutationVersion, snapshot }`). Every mutating method on `baseFs`, `homeUserFs`, and `MountableFs` (`mount`/`unmount`) is wrapped to increment a monotonic `mutationVersion` both on entry and on settlement, so any snapshot racing an in-flight write sees the generation advance.

#### Snapshotting and diffing

- **`snapshotWorkspace(fs, { paths? })`** hashes each readable regular file with SHA-256 (`Map<path, hex>`). `ClusterFsResult.snapshot()` scopes `paths` to `getInMemoryPaths()` (skipping `/mcp`) and memoizes the hash map per `mutationVersion`, turning no-write turns (such as client-tool round-trips) into an O(1) map copy.
- **`diffWorkspace(before, after)`** computes `{ path, operation: "created" | "modified" | "deleted" }[]` purely over two hash maps.
- **`diffWorkspaceAsync(before, after, fs?)`** additionally reads created/modified files from `fs`, populating `sizeBytes` and either UTF-8 `content` or base64 `content` with `isBinary: true` when raw bytes do not round-trip as UTF-8.

#### Hydration

Workspace state enters `ClusterFs` through two paths that share `decodeFileContent` (`is_binary = 1` base64 → `Uint8Array`, `0` → UTF-8 string):

- **`hydrateWorkspace(fs, db)`** runs once at daemon startup *before* `wrapWithMemoryTracking`, loading all active (`deleted = 0`) `files` rows whose path is not under `/mnt/%`. Hydrating before attaching `MemoryTracker` keeps pre-existing workspace files from consuming the 500 MiB runtime write budget (`packages/sandbox/src/memory-tracker.ts`). Each hydrated file's mtime is set from its row's `modified_at`, so `stat` reports when the file last changed rather than when the host booted. The unkernel workspace bridge (`stageTreeIntoGuest` / `syncHostTreeIntoGuest`) and terminal inbound sync then copy that mtime onto the guest `MemoryFs` file via `setattr`, so `ls -l` in a web terminal shows the same times.
- **`createVfsRehydrator(fs, db)` / `rehydrateWorkspaceIncremental(fs, db, sinceIso)`** maintains a host-global timestamp cursor (captured *before* each `SELECT` so concurrent writes re-pull idempotently on the next pass rather than dropping). Every agent loop calls it during `HYDRATE_FS` **before** `capturePreSnapshot()`, pulling post-boot web uploads and synced peer `files` rows into the OCC baseline so `FS_PERSIST` never mistakes them for local agent edits ([Invariant #5](../invariants.md#5-occ-filesystem)).

#### Per-loop snapshot isolation

`createAgentLoopFactory` (`packages/cli/src/commands/start/agent-factory.ts`) creates a fresh `loopSandbox` closure per `MainAgentLoop` or `AuxAgentLoop` invocation. Each closure holds its own `preSnapshot` and `preVersion` over the shared `ClusterFsResult`:

- **`capturePreSnapshot()`** records `clusterFsObj.snapshot()` at `HYDRATE_FS` (after `rehydrateFs()`).
- **`persistFs()`** runs in `afterRun()`'s `finally` (`FS_PERSIST`). If `preVersion === clusterFsObj.getMutationVersion()`, it short-circuits immediately with `{ changes: 0 }`; otherwise it snapshots post-state and calls `persistWorkspaceChanges`.

Concurrent main loops and nested auxiliary loops share the live VFS without overwriting each other's OCC baselines.

---

### Filesystem Persistence (OCC)

**Source:** `packages/sandbox/src/fs-persist.ts`

`persistWorkspaceChanges(db, siteId, preSnapshot, postSnapshot, eventBus, options?, fs?)` flushes a loop's VFS diff to the synced `files` table under Optimistic Concurrency Control ([Invariant #5](../invariants.md#5-occ-filesystem) and [Invariant #6](../invariants.md#6-events-after-commit)):

1. **Diff and batch size gates:** Calls `diffWorkspaceAsync`. Rejects the whole batch with `Err<PersistError>` (`failedPaths`) before touching SQLite if any changed file exceeds `maxFileSizeBytes` (default `1_048_576`, 1 MiB) or the sum of changed files exceeds `maxTotalSizeBytes` (default `52_428_800`, 50 MiB).
2. **Conflict check (`BEGIN IMMEDIATE`):** For each changed path, hashes the decoded bytes of the active DB row with SHA-256. If that hash matches `postSnapshot.get(path)`, or the requested deletion has no active row, the path needs no write, conflict report, or event. A tombstone's old bytes do not count as a match for a creation or update. Otherwise, a mismatch against `preSnapshot.get(path)` increments `conflicts` / `conflictPaths`; if the stored row's `modified_at` is newer than wall-clock `Date.now()`, LWW skips the write.
3. **Outbox-routed write:** Deletions call `softDelete(db, "files", active.id, siteId)`. Creations and updates call `updateRow` when an active row or path-keyed tombstone already exists (`findFileById(db, change.path)`, preserving natural-key tombstones per [Invariant #2](../invariants.md#2-soft-deletes-only)) and `insertRow` otherwise.
4. **Post-commit events:** Emits `file:changed` (`{ path, operation }`) on `eventBus` only after `COMMIT` succeeds.

The result carries both the OCC conflict paths and the paths actually committed. At `FS_PERSIST` the agent loop writes one developer notice to the thread, listing conflicts it replaced (including by deleting the file) separately from conflicts it skipped. Each list shows up to ten paths and a count of any omitted paths. Only committed paths update the file-to-thread tracker.

A terminal flush also compares its last shared guest snapshot to the live workspace before write-back, so it can report a concurrent edit already present in the VFS as well as one detected by database OCC. A flush reports the union of committed overwrites once, at warning level and through the terminal WebSocket as a status notice, not PTY bytes. Reattach consumes the latest undelivered notice without replaying it as scrollback. Neither notice changes which version wins.
---

### Command Framework

**Source:** `packages/sandbox/src/commands.ts`

`CommandDefinition` dispatches host-backed commands invoked inside `bms_bash`. Native agent tools (`memory`, `task`, `yard`, `bms_read`, etc.) register as `RegisteredTool`s instead (see [`agent-system.md`](agent-system.md#unified-tool-registry-and-dispatch)); only `workspool`, `bms-mcp`, local MCP server CLIs, and remote MCP proxy CLIs use `CommandDefinition`.

`runCommandDefinition(def, context, argv, io?)` handles `--help` / `-h` (unless `customHelp: true`), parses `argv` into `Record<string, string>`, and runs `def.handler(args, effectiveCtx)` inside an OpenTelemetry command span, catching throws into `{ stdout: "", stderr, exitCode: 1 }`:

1. **Flag / `key=value` mode** (triggered when any token is `-h`, starts with `--`, or matches `/^[^\s=]+=/` so SQL strings containing spaces before `=` do not false-trigger): parses `--flag value`, boolean `--flag`, `key=value`, and leading/interleaved positional tokens in a single pass. A repeated flag is last-wins in `args`. When `preserveRepeatedFlags: true` (set on all MCP commands), every value of a repeated `--tag a --tag b` flag is also kept on `ctx.repeatedFlags` (`{ tag: ["a", "b"] }`), which the MCP bridge merges into the tool arguments as a real array for schema coercion.
2. **Positional mode** (no flags, `def.args.length > 0`): maps tokens to `def.args` in order and exits `1` on missing `required` args.
3. **JSON fallback** (no flags, `def.args.length === 0`): parses `argv.join(" ")` as a JSON object if valid, else binds `arg0`, `arg1`, ….

`loopContextStorage` (`AsyncLocalStorage`) merges per-invocation `{ threadId, taskId }` and `io` (`{ stdin, signal }`) into `CommandContext` without mutating shared state, and carries `relayRequest` (remote MCP proxy handoff) and `mcpApp` (`_meta.ui.resourceUri` bindings) back out to `createLoopSandbox`'s `exec` wrapper.

---

### Sandbox Factory

**Source:** `packages/sandbox/src/sandbox-factory.ts`, `memory-tracker.ts`

`createSandbox(config: SandboxConfig)` wraps `config.clusterFs` with `MemoryTracker` (`memoryThresholdBytes`, default 500 MiB across tracked `writeFile`/`appendFile`/`rm` calls), and instantiates `UnkernelExecutor` with `clusterFs`, `commandDefinitions` + `commandContext`, and `config.unkernel`. It returns `{ executor, checkMemoryThreshold, memoryTracker, dispose }`.

`initSandbox` (`packages/cli/src/commands/start/sandbox.ts`) wires `workspool`, `bms-mcp`, local MCP commands, and remote MCP proxies into `createSandbox` alongside `readOnlyMounts: { "/mcp": mcpResourceFs }` and the resolved network policy.

BMS-jailed MCP servers (#467) run in dedicated per-server `UnkernelExecutor`s owned by `createBmsMcpHost` (`packages/cli/src/commands/start/bms-mcp-host.ts`). Each boots the same `resolveSandboxDistro` spec as `bms_bash` (the embedded `builtin` root has no musl loader and no external network, so the kw `bun`/`node` shims would exit `127`) and the effective network policy narrowed by the server's own `network`. Registration and policy writes to `cluster_config` drive the serialized MCP reload, which connects the server immediately when enabled; failures are retried by `createMcpConnectRetry` with backoff. Per-host start-up diagnostics (stderr tail, last exit, last connect error) live in memory in `packages/agent/src/bms-mcp-diagnostics.ts` and surface through `bms-mcp inspect` / `list`. MCP media returned through a server's shell command (JSON `ContentBlock[]` on stdout) is lifted to `file_ref` blocks by `liftMediaCommandOutput` (`packages/agent/src/agent-loop-utils.ts`) before the shell offload threshold applies.

BMS MCP guest registrations (`mcp.bms.registration:<name>`) and operator tool policy (`mcp.bms.policy:<name>`) use independent LWW keys. Removing a registration writes a live absence marker and tombstones any legacy `mcp.bms:<name>` row, so hosts that predate the split keys stop the server and the legacy declaration cannot reappear after snapshot sync. Each MCP reload copies a live legacy row's tool lists into `mcp.bms.legacy_policy:<name>` (stamped with the legacy row's `modified_at`) unless that key was ever written, so an older host's remove-then-install cannot erase them. The copy is read only while no `mcp.bms.policy:<name>` row exists, and then tightened with any live legacy row's lists; it never competes with an operator write by timestamp, so neither arrival order nor clock skew lets a copied list replace an operator policy or undo an operator clear. Two hosts copying different legacy versions converge under LWW on the copy key. A legacy row written after the split registration supplies the launch settings. Effective tool access intersects guest and operator allowlists and unions confirmation lists.

A BMS server's disable is written to both `mcp.disabled_server:<name>` and `mcp.bms.disabled:<name>`; a live row under either key keeps the server off. Hosts that predate the split keys read only the first key and cannot see split registrations, so their toggle pruning and `bms-mcp remove` tombstone it. They never read or write the second key, so upgraded hosts keep enforcing the disable. A disable that exists only under the first key (made before the split keys, or on an upgraded host that had not yet received the registration) is copied into `mcp.bms.disabled:<name>` on each MCP reload for any name with BMS history. The copy carries the legacy row's `modified_at` and is skipped when the durable row is at least as new, so concurrent copies on two hosts are identical rows. An operator switch-on or switch-off on an upgraded host writes both keys (a switch-on tombstones them and creates the durable tombstone if absent) with one stamp: the later of the wall clock and 1 ms past the newest `modified_at` the host holds for either key, tombstones included. The switch therefore outranks every legacy row and copy the host has already received, whatever clock wrote them, in any arrival order on every upgraded host. The stamp exceeds the wall clock only by 1 ms over a stamp that already exists and only on operator writes, and reloads never restamp it, so it cannot grow without bound or ping-pong between hosts. Limits: a legacy row from an older host whose clock runs ahead, written before the switch but received by the switching host only after it, carries a later stamp and wins, because LWW cannot tell it from a disable made on that older host after the switch; repeating the switch on an upgraded host that has received the row outranks it and repairs the cluster. An older host itself runs the server once its copy of `mcp.disabled_server:<name>` is pruned, and honours an upgraded host's switch-off on that key only when the switching host had already received the older host's later-stamped prune; an operator re-enable made on an older host clears only the first key, so upgraded hosts keep the server off until it is re-enabled from an upgraded host; and if an older host removes and reinstalls a legacy-only server before any upgraded host has reloaded with the original row, its tool lists and disable are lost, because no upgraded host copied them.

---

### unkernel executor

**Source:** `packages/sandbox/src/unkernel/` (`executor.ts`, `workspace-bridge.ts`, `host-commands.ts`, `readonly-fs-mount.ts`, `distro.ts`, `assets.ts`)

Every `bms_bash` command runs inside `unkernel` — a Linux kernel compiled to WebAssembly running an unmodified `aarch64` userland on an emulated CPU inside a worker thread.

- **Runtime requirement:** Gates solely on WebAssembly JSPI (`WebAssembly.Suspending` and `WebAssembly.promising`, present in Bun 1.4.5+ across `darwin-arm64`, `darwin-x64`, `linux-arm64`, `linux-x64`, and `win32-x64`). Without JSPI, `initSandbox` logs a warning, VFS file tools remain active, and `bms_bash` rejects with `UnkernelUnsupportedError` (`UNKERNEL_UNSUPPORTED`).
- **Warm VM & 9p workspace sync:** The first `exec()` stages `ClusterFs` `/home/user` and `/tmp` (files, modes, symlinks, raw bytes) into unkernel `MemoryFs` mounts and boots the kernel. `/home/user` mounts in place; `/tmp` stages at `/run/bound/tmp` and `GUEST_PRELUDE` bind-mounts it over the guest's `/tmp` tmpfs once per VM before `cd`ing into `cwd` (default `/home/user`) and running `sh -c <command>` byte-for-byte. Subsequent calls reuse the warm VM in milliseconds: `syncHostTreeIntoGuest` applies only paths mutated on the host since the last shared manifest, `GUEST_PRELUDE` writes `3 > /proc/sys/vm/drop_caches` whenever host changes landed (preventing stale reads under `9p` `cache=loose,metatimeout=1000`), and post-command write-back touches `ClusterFs` only when `MemoryFs.onChange` fired. No host filesystem path or `unkernel` `nodeFs()` mount is ever attached.
- **Serialization & teardown:** One queue serializes `exec()`, idle stop, `setNetwork()`, and `dispose()`. A warm VM is torn down (after syncing any partial guest writes back to `ClusterFs`) on idle expiry (`idleTimeoutMs`, default 5 min, unref'd; `0` stops after every command), explicit `dispose()` (awaited by `NodeHandle.stop()` before closing SQLite), command timeout/abort, or unexpected VM exit (`exitCode: 126`). Guest state outside `/home/user`, `/tmp`, and (on distro images with a data disk) the persistent root lives only until VM teardown: background processes, kernel tunables.

| Containment gate | Enforcement |
|---|---|
| **Network** | Executor default is `"deny"` (no NIC, `lo` only); `"allow"` and `{ allowedHosts }` attach an `eth0` over unkernel's `wisp` backend to a per-VM relay (`packages/sandbox/src/unkernel/host-allowlist-relay.ts`) that admits every external name or only the listed ones (TCP only; UDP is refused under every policy, and guest DNS answers with placeholder addresses in `198.18.0.0/15` resolved for real on the host at connect time). The relay resolves each external name on the host once and refuses it when any answer `isHostLocalAddress` (`packages/shared/src/network.ts`: loopback, unspecified, live `os.networkInterfaces()` addresses, IPv4-mapped/compatible forms) or is not an IP literal. Independently of the policy, the allowlist, and the `isRefusedAddress` seam, it refuses a raw connect or any answer that `isCloudMetadataAddress` (same module: an explicit list of provider-documented endpoints, `169.254.169.254`, `fd00:ec2::254`, `169.254.170.2`, `169.254.170.23`, `fd00:ec2::23`, `fd20:ce::254`, `fd00:c1::a9fe:a9fe`, `100.100.100.200`, compared in canonical form so IPv4-mapped, IPv4-compatible, NAT64 `64:ff9b::/96`, and expanded IPv6 spellings match). The literal parser reads only dotted-decimal IPv4 and IPv6; a decimal (`2852039166`), octal, or hex spelling is not a literal, so it goes to the host resolver once and the answer check refuses it. While an `exec()` is in flight, the executor holds one `metadataBlockedNotice` (`blocked by policy`) per endpoint (`cloudMetadataEndpoint`), at most four plus a count line, and appends them to that command's stderr; refusals with no exec in flight (a spawned BMS MCP server) are not held. Every refusal also goes to `onNetworkBlocked`; BMS MCP VMs log `[mcp-bms] guest connect blocked by policy` at most three times per server per minute, then one suppressed count (`createBlockedConnectLog`). Guest-supplied hosts in notices and logs pass through `printableHost` (controls escaped, 256-character cap). After checking the answers, it dials up to four distinct addresses in `canonicalIpAddress` form and answer order (3 s per attempt, 15 s total including DNS). There is no second lookup, so DNS rebinding cannot reach the web API, other host listeners, or a metadata endpoint; internal routes (`bound:80`) are the only host-bound path. The rest of private LAN and link-local space stays reachable. The web terminal (`pty-session.ts`) boots without a `net` device, so the relay is the only network path for guest sockets. Bridged host commands (`/run/kw/bin/<name>`, MCP server CLIs) run on the host and use the host's network; the relay does not filter them. |
| **Memory & CPU** | Fixed per boot: `memoryMiB` default 256 MiB (clamped to `[64, 4096]`), single emulated CPU, JIT off, no block/display/USB/serial devices |
| **Watchdog & abort** | `timeoutMs` (default 60 s; `bms_bash` tool default 300 s) runs on the host thread and calls `stop()` to terminate the worker thread (`timedOut: true`, exit `124`), killing even a kernel livelock (`pithings/unkernel#6`). `AbortSignal` tears down the VM identically (`aborted: true`, exit `130`) |
| **Stream caps** | Guest stdout/stderr capped at `maxOutputBytes` (default 8 MiB each; kills the guest process on overflow). Bridged host commands cap piped stdin at `maxStdinBytes` (default 1 MiB, exit `1` on overflow) and truncate stdout/stderr at `maxOutputBytes` (8 MiB) |

Foreground `bms_bash` observes both guest pipes. The executor decodes each pipe incrementally and still enforces the same final-output cap. The agent strips terminal controls and batches bounded preview chunks before publishing `tool:output`. Neither callbacks nor preview frames alter the final stdout or stderr.

#### MCP host commands

**Source:** `packages/sandbox/src/unkernel/host-commands.ts`

`bridgeCommandDefinition(def, ctx)` exposes each `CommandDefinition` inside the guest at `/run/kw/bin/<name>` (first on `PATH`; names match `/^[A-Za-z0-9_][A-Za-z0-9._+-]*$/`, `kwcmd` and `kwbox` reserved). Guest pipelines (`echo q | tavily search --query - | jq .`) stream non-TTY stdin into `runCommandDefinition` and receive clamped `0..255` exit codes (or `130` on guest disconnect/abort) without ever rejecting into unkernel. Because unkernel dispatches host commands from its vsock listener outside `exec()`'s async stack, the executor captures `loopContextStorage.getStore()` at `exec()` entry and re-enters it per bridged call. `executor.syncCommands(...)` hot-swaps commands on a warm VM (`vm.addCommand` / `vm.removeCommand`) when MCP servers reload or complete OAuth, and reconciles the command set onto every fresh boot.

#### Read-only `/mcp` 9p mount

**Source:** `packages/sandbox/src/unkernel/readonly-fs-mount.ts`

`createReadOnlyFsMount(source)` adapts `McpResourceFs` to an unkernel 9p `Fs` attached at `/mcp` with `{ readOnly: true }`. Reads (`getattr`, `readdir`, `open` + `read`, `readlink`) query `source` on demand; mode bits strip `0o222`, regular files report `version: 0` so the guest never caches dynamic resource bytes, `open().getattr()` reports the served buffer length even when listings report size `0`, and every mutating 9p operation throws `EROFS`. Read-only mounts cannot overlap `/home/user`, `/tmp`, or `/run/bound/tmp` and never participate in write-back.

#### Root filesystem

**Source:** `packages/sandbox/src/unkernel/distro.ts`

`UnkernelExecutorOptions.distro` (`UnkernelDistroSpec`) selects the guest root. The daemon maps the `sandbox` config section onto it in `resolveSandboxDistro` (`packages/cli/src/commands/start/sandbox.ts`): no section → `{ kind: "named", name: "alpine", offlineFallback: true }` (`DEFAULT_SANDBOX_DISTRO`), `distro: "alpine" | "debian"` → `named` with `offlineFallback` from `offline_fallback` (default `true`), `distro: "builtin"` → `builtin`, `distro: { file }` → `file`, and an invalid section → `builtin`. The spec is fixed at boot; a SIGHUP reload updates the stored section but the executor keeps its booted distro until restart.

- `{ kind: "builtin" }` (executor default): the busybox + `kw` initramfs embedded inside `unkernel.wasm` (offline, zero setup, no CA certificates). Its busybox `wget` speaks TLS without verifying certificates, so a base-system boot (builtin, or an `offlineFallback` boot) never gets an external network: `prepareVm` boots it with no NIC under every policy, or with a relay that admits only `internalRoutes` (#728). `executor.network` still reports the requested policy, which applies again once a distro image boots.
- `{ kind: "file", path }`: a local readable `erofs` or `ext4` image (`UNKERNEL_DISTRO_MISSING` if absent/unreadable).
- `{ kind: "named", name: "alpine" | "debian", cacheDir?, releaseUrl?, offlineFallback? }`: fetched once via `unkernel`'s `fetchDistro()`, verified by size and SHA-256 against `distros.json`, and cached under `$UNKERNEL_CACHE_DIR` / `$XDG_CACHE_HOME/unkernel` / `~/.cache/unkernel`. With `offlineFallback: true`, an offline cache miss falls back to `builtin` (`distroFallback` records `{ name, reason }`); integrity mismatches always reject with `UNKERNEL_DISTRO_FETCH`.

Distro images attach read-only beneath an overlay root, and the executor passes `user: "root"` so `GUEST_PRELUDE`'s bind mount and `drop_caches` write succeed uniformly. Image resolution runs once before the first cold boot's watchdog starts.

#### Persistent guest root (#817)

**Source:** `packages/sandbox/src/unkernel/data-disk.ts`

`UnkernelExecutorOptions.dataDisk: { path }` attaches a host-local sparse ext4 image (created on first use from the kernel's `unkernel.datadisk` kwsparse template via `createImageFromKwsparse`; 4 GiB apparent size, a few MiB on disk) as `/dev/wdb` on distro-image boots only. unkernel mounts it at `/data` and keeps the overlay's upper layer in `/data/distros/<name>/upper`, so `apk add` and `~/.local/bin` installs survive reboots. Without it the upper layer is a tmpfs of about half the guest memory (~120 MiB at 256 MiB) discarded at teardown. Teardown calls `vm.sync()` (bounded by 5 s) before `stop()`. The daemon passes `<data_dir>/sandbox/bms-bash.kwdata` for `bms_bash`, `<data_dir>/sandbox/mcp-<name>.kwdata` per BMS MCP server, and `<data_dir>/sandbox/terminal.kwdata` for web terminals (`sandboxDataDiskDir`, `terminalDataDiskPath`); one image backs at most one running VM. Each executor owns its image. Web terminal VMs (#828, `UnkernelPtySessionOptions.dataDisk`) share theirs, so each terminal boot takes the process-wide `claimUnkernelDataDisk` claim first: the first open terminal on a distro image attaches the image, and a terminal that finds it claimed boots with the in-memory overlay (`session.dataDisk === null`, logged once per boot). The claim is released after the VM's `sync()` and `stop()` settle, or when the boot fails. The images are deliberately host-local: runtimes run to hundreds of MiB, and replicating them through the synced `files` table would push that to every peer. What replicates is the declaration, and each host installs from it: `cluster_config['mcp.bms:<name>'].runtimes` for a BMS MCP server, and `cluster_config['sandbox.guest_installs']` (`{ packages, runtimes }`, names only, written by the `bms-install` host command through `addClusterGuestInstalls` / `removeClusterGuestInstalls`) for `bms_bash`. Ad-hoc installs that were never recorded stay on the host that made them; web terminal VMs do not read the declaration.

`UnkernelExecutorOptions.guestSetup` returns `{ key, script }` (or `null`) and reads the current declaration from the database before every `exec()` on a distro VM. The daemon builds a check-then-install script (`apk info -e` / `apk add`, or `dpkg -s` / `apt-get install` on Debian, and `command -v` / the kw installer for runtimes) and uses its text as the key. Commands share a serial executor queue. Setup runs as root under the VM's network policy, once per boot and key, with its own 600 s watchdog. The command's timeout starts after setup and any VM recovery. A non-zero setup exit appends a warning and the last lines of installer stderr to the command's result. If setup exceeds its budget or loses the VM, the executor reclaims the VM, boots a replacement, and runs the command with a warning. The replacement inherits the attempted key so queued commands don't repeat that failed attempt. A later boot or declaration change can retry. Caller cancellation stops setup and skips the command.

On distro images every program gets `UNKERNEL_GUEST_PATH`, unkernel's fixed `PATH` without `/usr/lib/kw/bin`, so the kw shims never download a runtime implicitly; `/usr/lib/kw/bin/<tool> --version` is the explicit installer. `createBmsMcpHost` runs `bmsRuntimeScript` before each spawn: a `command -v` check under the server's policy (exit 3 lists missing runtimes), and when something is missing, the kw installers under the host's effective policy, then `setNetwork` back to the server's policy (which reboots the VM after syncing the disk). `bmsMcpRuntimesFor` adds the runtime the command itself names (`bun`, `npx` → `node`, ...). A failed `bms_bash` command whose stderr reports `ENOSPC` or a kw-shim free-space refusal gets a `guestDiskFullHint` line naming the volume and its size.

#### Compiled-binary embedding

**Source:** `packages/sandbox/src/unkernel/assets.ts`, `scripts/unkernel-sandbox-probe.ts`

`assets.ts` imports `unkernel/unkernel.wasm` `with { type: "file" }` so `bun build --compile` embeds the kernel + builtin initramfs into standalone binaries instead of failing on `/$bunfs/root/unkernel.wasm`. `loadUnkernelKernel()` caches the file once and passes `.slice()` per boot because worker-thread startup transfers (detaches) the `ArrayBuffer`. `dist/unkernel-sandbox-probe` (`.exe` on Windows) verifies VFS round-trip, loopback-only networking, and watchdog recovery in release builds and Windows CI.

---

## Sandboxing in boundless

`boundless` (`@bound/less`) runs tools directly against a host checkout, so containment combines OS-level process sandboxing for shell commands (`boundless_bash` / `boundless_pwsh` / `boundless_cmd`) with in-process path and database guards for TypeScript file, search, copy, and code-intelligence tools.

**Source:** `packages/less/src/config.ts`, `packages/less/src/tools/sandbox-policy.ts`, `sandbox-override.ts`, `sandbox.ts`, `mxc-runtime.ts`, `db-guard.ts`, `bash.ts`, `lowbox-runtime.ts`, `lowbox-setup.ts`, `git-credential-broker.ts`, `git-credential-env.ts`, `packages/less/src/native/bound-lowbox.cpp`, `lowbox-posix-sh.hpp`, and `packages/less/src/workspace/worktree-manager.ts`.

### Subtree guidance on reads

**Source:** `packages/less/src/tools/subtree-context.ts`, `read.ts`

`createReadTool` attaches one session-scoped `SubtreeGuidanceTracker` to `boundless_read`. On each successful read, it canonicalizes the session root and read paths via `realpathSync` and walks directories strictly between the session root (exclusive — root context files are already in the frozen system prompt) and `dirname(file)` (inclusive), outermost first. Reads outside the session root walk nothing, and passing a per-call `cwd` does not move the walk boundary. Each directory contributes at most one non-empty file from `["AGENTS.md", "CLAUDE.md"]` and one from `["AGENTS.local.md", "CLAUDE.local.md"]`, deduplicated per session (explicitly reading an instruction file marks it seen first). New files append as `<subtree-context-files>` blocks after the read result's file bodies and are stripped from TUI display alongside provenance tags (`bms_read` does not participate because server built-in tools rebuild per loop rather than per session).

### The policy shape

Configuration lives in `~/.bound/less/config.js` (read-only QuickJS base) overlaid by `~/.bound/less/config.json` under `sandbox` (`boolean` or strict object `{ enabled, profile, denyRead, writablePaths, readPaths, env, network, onUnavailable }`, normalized by `resolveSandboxConfig`):

- **Read posture (`profile` and `denyRead`, plus `readPaths`):**
  - `profile: "default"` (the default) is deny-writes-only on POSIX: `readableRoots` grants `"/"` on macOS and every readable top-level directory except `/dev`, `/proc`, and `/sys` on Linux (binding `/` in a Linux user namespace forces `nodev` over bubblewrap's private `/dev` and breaks `/dev/null`). Because reads follow the `boundless` OS user, a default-profile session on a Bound host can read `bound.db` and `vault.key` (and decrypt replicated cluster credentials). Windows does not meet the read-everything contract: an AppContainer token reads only objects whose DACL grants its package/capability SID or `ALL APPLICATION PACKAGES`, so the lowbox reads `policyCwd`, the spawn `cwd`, the temp root, linked-worktree metadata, read-only `PATH` toolchains, standard toolchain cache subdirectories, user Git configs, `sandbox.readPaths` (`~`-expanded), and system locations already open to all app containers. Broad profile containers (`~`, `AppData`, `Documents`, `Desktop`, `Downloads`, `%LOCALAPPDATA%\bound`) are never granted, so their other children are denied to the shell. That includes a Bound host's `<init root>\logs` and `<init root>\data`: the Windows service install (`aclCommands`) only adds `NT SERVICE\Bound` Modify ACEs there and leaves the interactive user's inherited access intact, so the in-process file tools (`boundless_read`, `boundless_search`), which run unsandboxed as that user, read the logs; the lowbox shell does not, because nothing grants its capability SID. Listing the logs directory in `sandbox.readPaths` grants the shell read-only access; never list `data\`, which holds `bound.db` and the key files. Reading another host's logs needs a daemon-mediated path, not a sandbox grant (#738).
  - `profile: "strict"` and `sandbox.denyRead` (`~`-expanded or home-relative) carve sensitive paths out of both reads and writes (`STRICT_DENY_READ_PATHS`: `~/.ssh`, `~/.aws`, `~/.azure`, `~/.gnupg`, `~/.kube`, `~/.docker/config.json`, `~/.config/{gh,hub,gcloud,op,doctl}`, `AppData/Roaming/GitHub CLI`, package/Git token files, shell/REPL histories, and Bound's `vault.key`, `host.ml-dsa-87.key`, and `host.psk` under `~/bound/data` and `~/.bound/data`; custom `--data-dir` key paths must be added to `denyRead`).
  - Enforcement is dual: at the OS boundary, mxc receives existing targets in `filesystem.deniedPaths` (canonical + lexical on macOS seatbelt; canonical-only on Linux bubblewrap, which rejects aliased mounts), while Windows lowbox filters overlapping `--readonly` / user-config grants and stamps `--deny-read` protected DACLs. In-process, `guardReadTarget`, `isReadDenied`, and `guardWriteTarget` enforce the same deny set across `boundless_read`, `boundless_read_structure`, `boundless_search`, `boundless_find_symbol`, `boundless_ast_query`, `boundless_copy`, `boundless_write`, and `boundless_edit`, resolving symlinks through the deepest existing ancestor (`resolveThroughExisting`).
  - OS read failures are classified by `classifyFsError` (`packages/less/src/tools/fs-errors.ts`): `ENOENT`/`ENOTDIR` are `not_found`, `EACCES`/`EPERM` (libuv's mapping of Windows `ERROR_ACCESS_DENIED`) are `access_denied`. `boundless_read` renders a denial as `access denied`, never `no such file or directory`, and a batch read reports each failed path inline without failing the readable ones. `boundless_search`, `boundless_find_symbol`, and `boundless_ast_query` share `collectPaths` and collect `SearchDiagnostics` during the walk: a root is opened before it is accepted, so a denied file root fails like a denied directory root; a call whose every root is missing or denied fails with `Error: path not found: <root>` / `Error: access denied: <root>`, a partially failed call keeps its matches and appends `Note:` lines, and directories or files the OS refused mid-walk are counted in a trailing `Note: skipped N unreadable entries (access denied)` line instead of vanishing from a `No matches found` result. Strict-profile deny-read skips stay silent.
- **Write posture (`writablePaths`, `cwd` vs `policyCwd`, and `db-guard.ts`):**
  - `computeWritableRoots` grants realpath-resolved `policyCwd`, `os.tmpdir()`, `/tmp` when present (macOS `os.tmpdir()` is under `/var/folders`, so `/tmp` is added explicitly), external `gitdir` + `commondir` when `policyCwd` is a linked Git worktree, and `sandbox.writablePaths` (plus `/dev/null`, `/dev/zero`, `/dev/fd` on macOS seatbelt).
  - The tool's per-call `cwd` argument changes only where the child starts (`spawnCwd`); `policyCwd` stays anchored to the session working directory (or to `<repo>/.worktrees/ws-<threadId>` in `boundless --workspace` headless sessions, `packages/less/src/workspace/worktree-manager.ts`), so `cwd` cannot widen write access.
  - `db-guard.ts` blocks direct `boundless_write`, `boundless_edit`, and `boundless_copy` mutations to `bound.db` (plus `-wal`/`-shm`/`-journal` siblings and SQLite files inside `data/`), classifying both the lexical path and its symlink-resolved target, so file tools cannot bypass the change-log outbox or corrupt FTS triggers. It fails closed: a path whose resolution errors for any reason other than "missing" counts as protected. Shell commands that invoke a SQLite CLI or target a protected path are blocked before spawning; bash commands are inspected structurally with tree-sitter (search commands such as `grep`/`rg`/`git log --grep` treat their arguments as search text), and a bash command that fails to parse, or any PowerShell/cmd command, is inspected token-by-token with no exemptions. `boundless_read` and `boundless_copy` sources still receive only an advisory nudge toward `query`.
  - Every pre-execution guard (`db-guard`, the #170 `shell-complexity` check, the `shell-file-substitute` nudge) reports through `@bound/shared/tool-guard`: `[guard:<id>] <blocked|advisory>: <summary>` plus detail lines. A `blocked` verdict is the whole body of an `isError` result; an `advisory` verdict is one line prepended to a normal result. The boundless TUI and the web UI parse this format and render guard verdicts as a distinct guard block or badge.
- **Network and Mach lookups (`network`):**
  - `"blocked"` passes `{}` to mxc (all egress/ingress defaults are `"deny"`) and omits `internetClient` on Windows.
  - `"open"` (default) sets `egress.default: "allow"`. Seatbelt sets both `ingress.default` and `ingress.hostLoopback` to `"allow"` (enabling local test servers; seatbelt rejects `hostLoopback: "allow"` with `ingress.default: "deny"`), adds `/private/var/run/mDNSResponder` to `readwritePaths`, and passes `extraMachLookups` (`seatbeltMachLookups`): OpenDirectory identity lookups always (`getpwuid` for `whoami`/`ssh`/`git`) plus DNS (`dnssd`, `DNSConfiguration`) and TLS trust evaluation (`com.apple.trustd`, `com.apple.trustd.agent` for Go `crypto/x509` in `gh`/`kubectl` without exposing the user keychain). Bubblewrap runs in a slirp network namespace where inbound/host-loopback allows are rejected, so both ingress fields stay `"deny"` while sandbox-internal loopback still works.
- **Environment and install caches (`env` and `nonInteractiveEnv`):**
  - Every spawn sets `GIT_PAGER=cat`, `PAGER=cat`, and `GIT_TERMINAL_PROMPT=0`. Sandboxed spawns redirect unset `BUN_INSTALL_CACHE_DIR` (`<tmpdir>/bound-bun-install-cache`) and `npm_config_devdir` (`<tmpdir>/bound-node-gyp`) into `os.tmpdir()`, and `prepareConfinedInstallCaches()` prunes empty `*_patch_hash=*` directory skeletons older than 10 minutes left by interrupted Bun installs. `sandbox.env` merges on top of host and toolchain defaults on both POSIX and Windows.

On macOS and Linux, `spawnSandboxed` (`packages/less/src/tools/sandbox.ts`) lazy-loads `@microsoft/mxc-sdk/v1` (avoiding top-level `node-pty` / koffi loads when unsandboxed) and stages embedded `libmxc_ffi` bytes into `~/.bound/less/mxc-runtime/<hash>/<arch>/` (`mxc-runtime.ts`) in compiled binaries. See [`docs/gotchas.md`](../gotchas.md#boundless-filesystem-sandbox) for the five mxc 1.1.0 runtime/build patches Bound carries.

### Satellite-to-satellite copies

When both satellites use the same daemon, `boundless_copy` stages through its local VFS `/tmp`. When the holding daemons differ, the calling daemon reserves a short-lived, direction-scoped stage on the source daemon. The source satellite uploads to that daemon after its read checks. The caller uses the existing durable relay to move the bytes to a stage on the destination daemon, then the destination satellite downloads the bytes and applies its normal write checks. The stage URL carries a per-copy capability; the durable relay scopes stage operations to the caller's site ID.

Cross-daemon stages live in daemon memory, outside the VFS. The caller drops both stages on completion or error, and an expiry reclaims them if the caller disappears. The relay carries one bounded payload per leg; its transient local spool rows retain bytes under ordinary durable-work retention. Neither path stages cross-daemon bytes in the synced `files` table or in model messages.

### The `.git` carve-out

Inside a writable repository, Git control surfaces that execute arbitrary code as the operator on a later host `git` invocation must remain read-only while `.git/index`, `refs/`, `logs/`, and `objects/` stay writable.

`captureGitWorktreeMetadata` snapshots `gitdir`, `commondir`, and protected paths once at session startup (stripping inherited `GIT_DIR` / `GIT_WORK_TREE` env vars) before the model receives any tool, so a tool-mutated `.git` file cannot redirect discovery. `ensureGitControlSurfaces` pre-creates missing `.git/hooks` directories (and `config.worktree` when `extensions.worktreeConfig` is enabled) so a sandboxed command cannot plant them later. `computeGitProtectedPaths` covers:

- `.git/hooks`, `.git/config`, and `.git/config.worktree` (across `cwd/.git`, `gitdir`, and `commondir`)
- Any existing `core.hooksPath` directory (e.g. `.githooks`)
- Linked-worktree repository pointers (`<worktree>/.git`, `<gitdir>/gitdir`, `<gitdir>/commondir`)

Enforcement differs by platform:

- **In-process TS file tools (`checkWritePath`):** Refuses writes on **all** platforms.
- **macOS (seatbelt) and Linux (bubblewrap):** Appends `computeGitProtectedPaths` to `readonlyPaths`. mxc resolves `readonlyPaths` / `readwritePaths` into a shallow-to-deep plan so the deepest intent wins: bubblewrap bind-mounts each protected path read-only *after* the writable `cwd` / `gitdir` / `commondir` bind, and seatbelt emits `(allow file-read* …)` plus an explicit `(deny file-write* network-bind network-outbound …)` per protected path, which last-match-wins applies over the shallower write grant. Direct writes, appends, rename-over, unlink, rename-away, hook plants, and `git config` lock-and-rename all fail in the shell; reads, `status`, `add`, `commit`, `fetch`, and `push` keep working (`packages/less/src/__tests__/sandbox-git-carveout.test.ts`, live on un-nested macOS and Linux runners).
- **Windows (`bound-lowbox.exe`):** Passes both lexical and canonical paths as `--git-protected` (rejecting hooks-root junctions/reparse points), strips app-package write ACEs under a protected DACL, denies delete on parent containers, and pins existing files/entries with non-`FILE_SHARE_DELETE` handles for the job's lifetime.
- **Residual on macOS and Linux:** the rules pin the named paths, not the containing `.git` directory. A shell command that renames or recreates `.git` itself (or a linked worktree's `<commondir>/worktrees/<name>` gitdir) can stage a fresh, writable control surface at the same path; Windows blocks this through parent-container delete denial and handle pinning.

### Degradation

`checkSandboxAvailable` (POSIX, memoized no-op `true` spawn probe with a 10 s ceiling) and `checkLowboxAvailable` / `spawnLowbox` (Windows) feed `onUnavailable`:

- `"error"` (default): fails closed, refusing to execute the shell command if the OS backend cannot initialize so an OS update, missing `bwrap`, or Group Policy restriction never silently drops confinement.
- `"passthrough"`: runs the command unsandboxed via `Bun.spawn`, logs a structured `sandbox_passthrough` warning, and prepends a `ran UNSANDBOXED` notice to the tool result.

Setting `sandbox: false` (or `sandbox.enabled: false`) disables both OS shell sandboxing and the in-process `guardReadTarget` / `guardWriteTarget` checks (the `db-guard.ts` system-DB write refusal remains active).

### Per-thread override (`/sandbox`)

**Source:** `packages/less/src/tools/sandbox-override.ts`

`/sandbox` in the TUI mutates `SandboxOverrideStore` in client memory, keyed by `threadId`:

- `/sandbox allow <path>` validates and `realpathSync`-resolves an existing path, unioning it into `writablePaths` while keeping `profile`, `denyRead`, `readPaths`, `env`, and `.git` protection intact.
- `/sandbox off` maps the thread to `DISABLED_SANDBOX` (disabling shell confinement, `.git` protection, and `strict`/`denyRead` guards for that thread).
- `/sandbox on` clears the thread's entry, restoring the configured default.

The model cannot reach this store: `/sandbox` is parsed exclusively from local TUI input (never exposed as a tool, tool argument, or ACP method), and tool execution receives only `store.resolverFor(threadId)` — a read-only `(base) => effective` closure pinned to that thread. Overrides vanish on `/clear` or client restart (including the `UpgradeReexecGate` re-exec) and surface in a persistent HUD badge while active.

Overrides are never rehydrated, since widening confinement across a restart would weaken the boundary (#532). Instead, the store's `onChange` listener writes a per-thread reset marker (`<configDir>/sandbox-overrides/<threadId>.json`, `packages/less/src/tools/sandbox-override-marker.ts`), and `/sandbox on` removes it. The next non-observer session on that thread consumes the marker once and shows an info banner naming the dropped override (#763). The marker only feeds that notice and never reaches the effective config.

### The Windows backend

**Source:** `packages/less/src/tools/lowbox-runtime.ts`, `lowbox-setup.ts`, `git-credential-env.ts`, `packages/less/src/native/bound-lowbox.cpp`, `lowbox-posix-sh.hpp`

Windows bypasses `@microsoft/mxc-sdk` completely and spawns commands through `bound-lowbox.exe`, Bound's native one-shot AppContainer lowbox helper (resolved in order: explicit `helperPath` → `BOUND_LOWBOX_HELPER` → embedded binary materialized at `~/.bound/less/lowbox-runtime/<hash>/bound-lowbox.exe` → sibling `bound-lowbox.exe`).

Its security and lifecycle model splits **persistent capability-SID DACL stamps** from **ephemeral per-command execution and cleanup**:

1. **Persistent DACL stamps & ledger (`applyPersistentGrants`):**
   - Rather than rewriting workspace subtrees on every command, `bound-lowbox.exe` derives deterministic capability SIDs via `DeriveCapabilitySidsFromName`: `bound.lowbox.base` plus `bound.lowbox.root.<fnv1a64>` per canonical writable root (namespaced under `--test-namespace` in tests). Owner and group are never modified (DACL-only, requiring no `SeRestorePrivilege`).
   - Writable roots reject drive roots, `\Users`, `%USERPROFILE%`, `%SystemRoot%`, `%ProgramFiles%`, `%ProgramFiles(x86)%`, `%ProgramData%`, `%LOCALAPPDATA%`, `%APPDATA%`, `%PUBLIC%`, and their parents (`LOWBOX_BROAD_ROOT`), as well as reparse-point roots. Valid roots receive inheritable read/write/execute + `DELETE` + `FILE_DELETE_CHILD` (needed to unlink hardlinked Bun cache files). Warm spawns see existing ACEs and perform zero ACL writes; pre-existing junctions inside a tree have their own DACL updated in place without traversing into their targets.
   - Ancestor directories receive non-inheritable traverse (`FILE_TRAVERSE | SYNCHRONIZE` / `FILE_READ_ATTRIBUTES`, without `FILE_LIST_DIRECTORY` so `%USERPROFILE%` cannot be enumerated).
   - Read-only grants (`--readonly` on `bound.lowbox.base`) cover existing user-profile `PATH` entries (`userPathReadonlyRoots`, resolving junctions and small-bin file symlinks while rejecting broad profile/system containers), standard toolchain cache subdirectories (`userToolchainReadonlyRoots` — .NET/NuGet, Cargo/Rustup, Go, Bun/npm/pnpm/Yarn, Gradle/Maven, pip/uv caches without their credential-bearing parents), `sandbox.readPaths`, and user Git config files (parsed via a bounded depth-5 INI reader that refuses `.git` segments and reparse points).
   - `--git-protected` and `--deny-read` run **last**: because Windows AppContainer access checks ignore `ACCESS_DENIED_ACE` entries for `S-1-15-*` SIDs, `protectDenyReadPersistent` stamps `SE_DACL_PROTECTED` with all `S-1-15-*` app-package/capability ALLOW ACEs stripped on the target and any package-allowed descendants (failing closed if a denied directory contains a reparse point).
   - Every stamp records an `ACE`, `DENY`, or `PROTECT` (original SDDL) line in `%LOCALAPPDATA%\bound\lowbox\grants.ledger` *after* verifying `WRITE_DAC`. `bound-lowbox revoke-grants` replays the ledger newest-first under the grants mutex to restore original DACLs and delete the ledger.
2. **Ephemeral profile, Job Object, handle pinning, and `cleanup-watch` journal:**
   - Each spawn creates an unprivileged AppContainer profile (`CreateAppContainerProfile`) whose lowbox token carries `bound.lowbox.base`, the command's per-root writable capabilities, and `WinCapabilityInternetClientSid` when `network === "open"`.
   - The shell starts suspended inside a `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` Job Object. Before resuming it, the helper writes a durable `AuthorityJournal` (`bound-lowbox-authority-v1`: `Transferring` → `Active` → `Recoverable`) and spawns `bound-lowbox cleanup-watch` with duplicated job/child handles and `.pins` targets.
   - The watcher opens non-inheritable handles *without* `FILE_SHARE_DELETE` on every existing `--git-protected` and `--deny-read` target, hook entry, and parent container for the life of the job (preventing `FILE_DELETE_CHILD` on `cwd` from unlinking or renaming them), owns cancellation, waits for job-tree termination proof, and deletes the per-command profile and journal. Any crashed run's journal is recovered on the next `bound-lowbox` start (`recoverStaleAuthority` / `cleanup-stale`).
3. **Host setup & Windows runtime adaptations:**
   - AppContainers cannot open `\Device\Null` (on Server editions) or `\Device\MountPointManager` (used by Git's `getcwd`), and cannot `WRITE_DAC` `<SystemDrive>:\` or `<SystemDrive>:\Users` unelevated. Missing grants surface once per session via `missingGrants`; `boundless --setup-sandbox` (elevated) copies the helper to admin-owned `%ProgramFiles%\bound\bound-lowbox.exe`, runs `setup-host`, and registers the `BoundLowboxHostSetup` SYSTEM boot task to re-apply volatile device ACEs across reboots (`check-host` inspects them).
   - Because MSYS2 `sh.exe` fails with `STATUS_DLL_INIT_FAILED` inside AppContainer, `bound-lowbox.exe` prepends shims (`sh.exe`, `bash.exe`, `env.exe`) backed by its built-in POSIX shell subset (`lowbox-posix-sh.hpp`) so `#!/bin/sh` Git hooks run natively.
   - `buildLowboxEnv` injects AppContainer-safe .NET/MSBuild/NuGet defaults when unset (`DOTNET_CLI_HOME` and NuGet caches under `tmpdir()`, `MSBUILDDISABLENODEREUSE=1`, `UseSharedCompilation=false` so Roslyn/MSBuild do not hang on blocked named pipes). PowerShell runs with `-NoProfile`, and PS 5.1's benign `InitializeDefaultDrives` first stderr line is stripped.

### Git credential broker

**Source:** `packages/less/src/tools/git-credential-broker.ts`, `git-credential-env.ts`, `packages/less/src/native/bound-lowbox.cpp`

AppContainer tokens cannot call `CredEnumerate` / `CredRead`, breaking Git Credential Manager inside the lowbox. Each Windows spawn brokers HTTPS credentials for the workspace's configured remotes without exposing the wider credential store:

1. **Pinned allowlist:** `resolveAllowedHosts` reads `<commondir>/config` (pinned at session start and write-protected in the lowbox) via `git config --file <path> --no-includes` in a repo-free temp directory, applying `url.*.insteadOf` / `pushInsteadOf` rewrites and extracting `https://<host>[:<port>]` origins (10 s cache; SSH and `http://` are excluded). Sandbox-written `.git/commondir`, `include.path`, or `includeIf` entries cannot add hosts.
2. **Isolated pipe pair:** When HTTPS remotes exist, the host listens on `\\.\pipe\bound-credbroker-<random>` (default user DACL, unreachable by AppContainers; 16 KiB cap, 30 s timeout, one request per connection). `bound-lowbox.exe` creates a per-command low-integrity proxy pipe `\\.\pipe\bound-cred-<random>` DACL-restricted to the user and *that command's* AppContainer SID (`BOUND_CREDENTIAL_PIPE`), isolating concurrent sandboxes from each other.
3. **Get-only forwarding:** `buildLowboxEnv` appends `GIT_CONFIG_KEY_n`/`VALUE_n` entries clearing inherited `credential.helper`s and installing `!'<helper>' credential-helper` (`GIT_TERMINAL_PROMPT=0`, `GCM_INTERACTIVE=never`). Only `get` contacts the pipe (`store` and `erase` no-op); the host broker requires `protocol=https` and an exact allowlist `host` match (rejecting `url` attributes and duplicate keys), runs `git credential fill` outside any repo, and returns only `protocol`, `host`, `username`, `password`, and `path`.

### Boundaries and limitations

- **Write-confinement guard, not an adversarial VM:** `@microsoft/mxc-sdk` documents that its sandboxes are not hardened security boundaries against a determined adversary. Across macOS, Linux, and Windows, `boundless` sandboxing guards against accidental or runaway out-of-workspace mutations and opportunistic credential reads under `strict`, unlike `@bound/sandbox`'s WASM VM which has no host filesystem access at all.
- **Default read visibility:** Unless `sandbox.profile: "strict"` (or `denyRead`) is set, POSIX commands and all `boundless` read/search tools can read any file accessible to the operator account — including `bound.db` and `vault.key` when running on a Bound daemon host.
- **`.git` carve-out pins paths, not `.git` itself:** As noted in [The `.git` carve-out](#the-git-carve-out), macOS seatbelt and Linux bubblewrap refuse shell writes to `.git/hooks`, `.git/config`, and the other control surfaces, but a command that renames or recreates the containing `.git` directory can stage a fresh control surface; only the Windows lowbox pins the parent containers. The carve-out is defense in depth against planting a payload, not a claim that writable project source cannot execute later.
- **Process visibility and nesting:** Seatbelt and bubblewrap hide the host process table (`ps`/`pgrep`/`pkill` see nothing inside `boundless_bash`; POSIX sessions use the host-side `boundless_processes` tool gated by `SessionProcessTracker`) and forbid nested `sandbox_init` / unprivileged user-ns creation inside an already-sandboxed shell (use `/sandbox off` when testing inner sandboxes).
- **Windows host prerequisites:** Lowbox requires unprivileged `CreateAppContainerProfile` (blocked by some enterprise policies; fails closed under `onUnavailable: "error"`), elevated one-time `boundless --setup-sandbox` for `NUL`/`MountPointManager` device ACEs, and POSIX-subset compatibility for `#!/bin/sh` Git hooks (`lowbox-posix-sh.hpp`).
