# Sandbox

This document covers two distinct sandboxing layers in Bound: the `@bound/sandbox` package (the agent's server-side virtual filesystem, OCC persistence, and command framework) and the OS-level filesystem sandbox that `boundless` (the terminal coding-agent client) uses to confine shell commands on the operator's real machine.

The two solve different problems. `@bound/sandbox` is an in-memory VFS whose contents never reach durable storage until they are persisted to the `files` table, so a stray write can never escape onto a real disk. boundless's sandbox, by contrast, guards a *real* working directory on the operator's host against writes outside it. The first half of this document covers `@bound/sandbox`; the [Sandboxing in boundless](#sandboxing-in-boundless) section at the end covers the latter.

---

## @bound/sandbox

The sandbox package provides the agent's shell and virtual filesystem. It implements a native in-memory VFS, runs every shell command in the unkernel Linux guest, persists workspace changes to a SQLite database, and bridges Bound commands into the guest.

### Virtual filesystem

**Source:** `packages/sandbox/src/vfs/`

`IFileSystem` is the VFS contract every sandbox filesystem implements (`InMemoryFs`, `MountableFs`, `McpResourceFs`). Paths are absolute POSIX paths; implementations collapse `.`/`..`, duplicate slashes, and trailing slashes. Failures throw Node-style errors whose `code` is the errno (`ENOENT`, `EISDIR`, `ENOTDIR`, `EEXIST`, `ENOTEMPTY`, `EINVAL`, `ELOOP`, `EPERM`, `EXDEV`, `EBUSY`, `EROFS`, `ENOSYS`) and whose message starts with it (`ENOENT: no such file or directory, open '/x'`).

- **`InMemoryFs`** stores bytes. A string write is encoded with the write's encoding (UTF-8 by default) and a read decodes with the read's, so a latin1 "binary string" (one char per byte) written and read with the defaults round-trips unchanged as a string. Hydrated binary `files` rows are written as their raw bytes, so `readFileBuffer` / `readFileBytes` return the exact upload. Writes create missing parent directories. Symlinks resolve on every path component (`lstat`, `readlink`, `rm`, `cp`, and `mv` do not follow the last one), with `ELOOP` after 40 hops. Hard links share one node, so a write through either path shows through both. `chmod` keeps permission bits only; `utimes` sets `mtime`.
- **`MountableFs`** routes each path to the filesystem mounted at its matching prefix, or to its base. Mounts may not nest or sit at `/`. Mount points and their ancestors read as directories, and a non-recursive `mkdir` directly beneath a synthesized ancestor succeeds (the ancestor is materialized in the base). `rm` and `mv` of a mount point fail with `EBUSY`. Async operations resolve symlinks across the whole namespace before routing: a link inside a mount whose absolute target names another filesystem lands there, and `realpath` of a base link into a mount crosses the boundary. `writeFileSync` / `mkdirSync` route without resolving links; `writeFileSync` forwards its encoding. `cp` and `mv` across filesystems copy bytes, modes, and symlinks, then (for `mv`) remove the source; `link` across them fails with `EXDEV`. `getAllPaths()` merges the base with every mount's paths under its prefix.

### ClusterFs

**Source:** `packages/sandbox/src/cluster-fs.ts`

`createClusterFs` constructs a `MountableFs` instance that routes filesystem paths to different underlying storage backends.

The layout is fixed:

| Mount path | Backend | Notes |
|---|---|---|
| `/` (base) | `InMemoryFs` | Catch-all for everything not otherwise mounted |
| `/home/user` | `InMemoryFs` | The agent's primary working directory |
| `/mcp` | `McpResourceFs` (`@bound/agent`) | Read-only MCP resources, mounted by `initSandbox` after hydration; never snapshotted or persisted (see `docs/design/agent-system.md`) |

```typescript
import { createClusterFs } from "@bound/sandbox";

const fs = createClusterFs({
  hostName: "worker-1",
  syncEnabled: true,
});
```

#### Snapshotting and diffing

The OCC (Optimistic Concurrency Control) persistence model relies on before/after snapshots of the in-memory workspace. Two functions handle this:

- **`snapshotWorkspace(fs, options?)`**: Returns a `Map<string, string>` of `path -> SHA-256 hash`. When `options.paths` is provided, only those specific paths are snapshotted; the agent loop uses this to scope pre-execution snapshots to in-memory (agent-written) files only. Without `paths`, falls back to scanning all `/home/user/` paths via `fs.getAllPaths()`. Directories and unreadable entries are skipped.

  ```typescript
  snapshotWorkspace(fs: IFileSystem, options?: { paths?: string[] }): Promise<Map<string, string>>
  ```

- **`diffWorkspace(before, after)`**: Synchronously compares two snapshots and returns a `FileChange[]` listing which paths were `"created"`, `"modified"`, or `"deleted"`. No filesystem access is needed; it operates purely on the hash maps.
- **`diffWorkspaceAsync(before, after, fs?)`**: Same diff logic, but if an `IFileSystem` is provided it also reads each changed file and populates the `content` and `sizeBytes` fields on each `FileChange`. This is the variant used by the persistence layer.

```typescript
interface FileChange {
  path: string;
  operation: "created" | "modified" | "deleted";
  content?: string;    // populated by diffWorkspaceAsync when fs is supplied
  sizeBytes?: number;
}
```

#### Hydration

Two helpers restore previously persisted files into a fresh filesystem at startup:

- **`hydrateWorkspace(fs, db)`**: Loads all non-deleted rows from the `files` table whose `path` does NOT start with `/mnt/` and writes them into `fs`. This covers all agent-written paths (including any outside `/home/user/`), allowing the VFS to persist arbitrary paths across restarts.

  ```typescript
  hydrateWorkspace(fs: MountableFs, db: Database): Promise<void>
  ```

#### Per-loop snapshot isolation

The bootstrap sequence creates a `loopSandbox` wrapper per `AgentLoop` invocation via `agentLoopFactory`. Each invocation receives its own closure over the `ClusterFsResult`, providing two lifecycle hooks:

- **`capturePreSnapshot()`**: Called at the HYDRATE_FS agent loop state. Calls `snapshotWorkspace` scoped to the set of in-memory paths returned by `ClusterFsResult.getInMemoryPaths()`, capturing a before-image of the VFS for that specific loop run.
- **`persistFs()`**: Called at the FS_PERSIST agent loop state. Takes a post-execution snapshot of the same paths, diffs it against the pre-snapshot captured above, and calls `persistWorkspaceChanges` to flush any changes to the `files` table.

Because each loop invocation gets its own snapshot state via a closure, concurrent agent loops running against the same `ClusterFs` do not interfere with each other's pre/post snapshots.

---

### Filesystem Persistence (OCC)

**Source:** `packages/sandbox/src/fs-persist.ts`

`persistWorkspaceChanges` is the single entry point for flushing an agent's in-memory workspace changes to the database. It implements an optimistic concurrency control protocol to detect conflicting concurrent writes, enforces per-file and total-workspace size limits, and emits `file:changed` events after a successful commit.

#### Function signature

```typescript
async function persistWorkspaceChanges(
  db: Database,
  siteId: string,
  preSnapshot: Map<string, string>,
  postSnapshot: Map<string, string>,
  eventBus: TypedEventEmitter,
  options?: PersistOptions,
  fs?: IFileSystem,
): Promise<Result<PersistResult, PersistError>>
```

#### Lifecycle

1. **Diff**: `diffWorkspaceAsync` is called with the pre- and post-snapshots, plus the live `IFileSystem` so file contents are available for insert/update.
2. **Size checks**: Each changed file is checked against `maxFileSizeBytes` (default 1 MB). If any file exceeds the limit, the function returns an `err` without touching the database. If no individual file is too large, the total size of all changes is checked against `maxTotalSizeBytes` (default 50 MB).
3. **OCC conflict detection**: Inside a `BEGIN IMMEDIATE` transaction, each changed path is read from the database. If the current database content hashes differently from the pre-snapshot hash for that path, a conflict is recorded. The resolution strategy is last-write-wins (LWW): if the database row's `modified_at` timestamp is newer than the current time, the incoming write is skipped; otherwise it proceeds.
4. **Apply**: Created and modified files call `insertRow` or `updateRow` from `@bound/core`. Deleted files call `softDelete`, which sets `deleted = 1` rather than removing the row.
5. **Commit and emit**: After a successful `COMMIT`, `file:changed` events are emitted for each affected path on the provided `eventBus`.

#### Return types

```typescript
interface PersistResult {
  changes: number;       // number of rows written
  conflicts: number;     // number of OCC conflicts detected
  conflictPaths: string[];
}

interface PersistError extends Error {
  failedPaths: string[]; // paths that triggered a size limit violation
}
```

#### Size limit options

```typescript
interface PersistOptions {
  maxFileSizeBytes?: number;  // default: 1_048_576  (1 MB)
  maxTotalSizeBytes?: number; // default: 52_428_800 (50 MB)
}
```

---

### Command Framework

> **Note:** The `CommandDefinition` framework is now used only for MCP bridge commands. Agent tools use the `RegisteredTool` pattern (see `docs/design/agent-system.md`). The following documentation applies to MCP bridge command dispatch only.

**Source:** `packages/sandbox/src/commands.ts`

Custom commands give agents access to system capabilities (database queries, event publishing, etc.) that are not available through standard shell utilities. The framework pairs typed argument parsing with a shared context object; the unkernel host-command bridge dispatches each guest invocation through it.

#### Types

```typescript
interface CommandDefinition {
  name: string;
  args: Array<{ name: string; required: boolean; description?: string }>;
  handler: (args: Record<string, string>, ctx: CommandContext) => Promise<CommandResult>;
}

interface CommandContext {
  db: Database;
  siteId: string;
  eventBus: TypedEventEmitter;
  logger: Logger;
  threadId?: string;
  taskId?: string;
  mcpClients?: Map<string, unknown>;
  modelRouter?: unknown; // ModelRouter from @bound/llm
  fs?: IFileSystem;
}

interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}
```

`CommandContext` is injected at registration time and shared across all commands in the set. It provides access to the database, the CRDT site identifier, the event bus, and optional thread/task scoping.

#### runCommandDefinition

`runCommandDefinition(def, context, argv, io?)` parses `argv` and runs the handler. The unkernel host-command bridge calls it for every guest invocation, passing piped stdin and the guest process's `AbortSignal` as `io`.

Argument parsing supports three input styles, chosen per-invocation based on the shape of `argv`:

1. **Flag / key-value**: if any token starts with `--` or matches `<identifier>=`, the parser handles `--key value` pairs, `key=value` pairs, and leading positional tokens in a single pass. Unrecognised positional tokens fill the declared arg slots in declaration order.
2. **Positional**: with no flag/key-value tokens and at least one declared arg, `argv[0]` maps to the first declared arg, `argv[1]` to the second, and so on.
3. **JSON fallback**: with no flags and no declared args, the parser tries `JSON.parse(argv.join(" "))`; if it yields an object, its entries become string-coerced args, otherwise each token is assigned to `arg0`, `arg1`, etc.

If a required argument is absent (positional mode only), the handler returns `exitCode: 1` immediately with an appropriate message on `stderr`. Handler exceptions are caught and surfaced as `exitCode: 1` with the error message on `stderr`.

Per-invocation `threadId` and `taskId` are propagated through `loopContextStorage` (an `AsyncLocalStorage`) and merged into the `CommandContext` passed to the handler, so concurrent agent loops see their own scoping without sharing mutable context.

#### Example: defining a command

```typescript
import { runCommandDefinition } from "@bound/sandbox";
import type { CommandDefinition, CommandContext } from "@bound/sandbox";

const definitions: CommandDefinition[] = [
  {
    name: "db-query",
    args: [
      { name: "sql", required: true, description: "SQL statement to run" },
    ],
    handler: async (args, ctx) => {
      try {
        const rows = ctx.db.query(args.sql).all();
        return {
          stdout: JSON.stringify(rows, null, 2),
          stderr: "",
          exitCode: 0,
        };
      } catch (err) {
        return {
          stdout: "",
          stderr: err instanceof Error ? err.message : String(err),
          exitCode: 1,
        };
      }
    },
  },
];

const context: CommandContext = {
  db,
  siteId: "site-abc",
  eventBus,
  logger,
};

const result = await runCommandDefinition(definitions[0], context, ["SELECT 1"]);
```

---

### Sandbox Factory

**Source:** `packages/sandbox/src/sandbox-factory.ts`

`createSandbox` builds the sandbox's unkernel executor over a `ClusterFs`, wraps the ClusterFs with memory tracking, and applies an optional URL allowlist. The returned `Sandbox` exposes `executor` (the only shell), a `checkMemoryThreshold()` helper, the underlying `MemoryTracker`, a `UrlFilter`, and `dispose()` (stops the warm VM).

```typescript
interface SandboxConfig {
  clusterFs: MountableFs;
  memoryThresholdBytes?: number;
  allowedUrlPrefixes?: string[];
  unkernel?: {
    memoryMiB?: number;
    timeoutMs?: number;
    idleTimeoutMs?: number; // default 300000; 0 = stop after every command
    maxOutputBytes?: number;
    worker?: boolean;
    network?: "allow" | "deny"; // default "deny"; bound start resolves it from network.json `jail`
    commands?: Record<string, HostCommand>;     // raw unkernel host commands
    hostCommandLimits?: { maxStdinBytes?: number; maxOutputBytes?: number };
    readOnlyMounts?: Record<string, IFileSystem>; // e.g. { "/mcp": mcpResourceFs }
    distro?: UnkernelDistroSpec; // default { kind: "builtin" }
    fetchDistro?: FetchUnkernelDistro; // test seam; default unkernel's fetchDistro
  };
  // Bridged into the guest as host commands when both are set.
  commandDefinitions?: CommandDefinition[];
  commandContext?: CommandContext;
}

interface Sandbox {
  executor: UnkernelExecutor;
  checkMemoryThreshold: () => MemoryThresholdResult;
  memoryTracker: MemoryTracker;
  urlFilter: UrlFilter;
  dispose: () => Promise<void>;
}
```

The guest shell receives each command string byte-for-byte as `sh -c <command>`, so indentation inside quoted multiline arguments and heredocs is preserved.

#### End-to-end sandbox creation example

```typescript
import { createClusterFs, createSandbox, hydrateWorkspace } from "@bound/sandbox";

// 1. Build the filesystem
const clusterFs = createClusterFs({
  hostName: "worker-1",
  syncEnabled: true,
});

// 2. Hydrate from the database so prior state is available
await hydrateWorkspace(clusterFs, db);

// 3. Take a pre-snapshot before the agent runs (scope to in-memory paths only)
const preSnapshot = await snapshotWorkspace(clusterFs, { paths: clusterFs.getInMemoryPaths() });

// 4. Create the sandbox, bridging Bound commands into the guest
const sandbox = await createSandbox({
  clusterFs,
  commandDefinitions: definitions,
  commandContext: context,
});

// 5. Run the agent's shell script in the guest
await sandbox.executor.exec('echo "hello from the sandbox"');

// 6. Persist any changes the agent made
const postSnapshot = await snapshotWorkspace(clusterFs, { paths: clusterFs.getInMemoryPaths() });
const result = await persistWorkspaceChanges(
  db, siteId, preSnapshot, postSnapshot, eventBus, {}, clusterFs
);
```

### unkernel executor

**Source:** `packages/sandbox/src/unkernel/` (`executor.ts`, `distro.ts`, `workspace-bridge.ts`, `host-commands.ts`, `readonly-fs-mount.ts`, `assets.ts`); selection in `packages/cli/src/commands/start/sandbox.ts`

Every sandbox shell command runs in [unkernel](https://github.com/pithings/unkernel), the Linux kernel compiled to WebAssembly, running an unmodified aarch64 userland on an emulated CPU.

`initSandbox()` creates the sandbox with `workspool`, the local MCP commands, and the remote MCP proxies as `commandDefinitions` + `commandContext`, and `unkernel: { readOnlyMounts: { "/mcp": mcpResourceFs } }`. It needs no operator config. Startup logs `[sandbox] Sandbox ready (executor: unkernel)`; on a runtime without WebAssembly JSPI it logs a warning instead, the VFS tools keep working, and every `bms_bash` call fails with `UnkernelUnsupportedError`. The daemon wiring:

- `bms_bash` runs through `executor.exec(cmd, { cwd, signal, timeoutMs })` inside `loopContextStorage.run(...)` (`createLoopSandbox` in `agent-factory.ts`), so bridged MCP commands see the loop's `threadId` / `taskId` and the `relayRequest` / `mcpApp` side channels. The native file tools always use the ClusterFs directly.
- MCP hot reload (`reloadMcpServers`) and a resolved OAuth reconnect (`reconnectResolvedMcpServer`) call `executor.syncCommands(...)` with `workspool`, the regenerated MCP commands, and the remote proxies, so a warm VM sees added, removed, and reconnected servers without a restart.
- `NodeHandle.stop()` awaits `executor.dispose()` before the DB closes, so the warm VM's worker thread never pins process exit and its last guest writes reach the ClusterFs.

`exec(command, { cwd, env, stdin, timeoutMs, signal })` resolves with `{ stdout, stderr, exitCode, timedOut, aborted }`. The executor keeps one warm VM across calls:

1. The first `exec()` stages the ClusterFs `/home/user` and `/tmp` trees (files, directories, symlinks, exact bytes) into in-memory filesystems (unkernel `MemoryFs`) and boots a kernel on a worker thread with those filesystems mounted over 9p. `/home/user` mounts in place; the guest's `/tmp` is already a tmpfs mount point, so the synced tree mounts at `/run/bound/tmp` and a prelude bind-mounts it over `/tmp` (once per VM; the prelude checks `/proc/mounts` first) before entering `cwd` (default `/home/user`).
2. Each command runs as `sh -c <command>` in the guest's root filesystem: by default the base system bundled inside `unkernel.wasm` (busybox plus unkernel's tools; no distro image is downloaded), or a distro image selected by `distro` (see [Root filesystem](#root-filesystem)). Later calls reuse the running VM: a warm command costs a few milliseconds instead of a 150–550 ms boot.
3. Before a warm command, the executor walks the ClusterFs roots and applies only the paths that differ from the manifest the guest and ClusterFs last shared (`syncHostTreeIntoGuest`). The guest mounts use `cache=loose` with `metatimeout=1000`, so a file the host replaced can still read stale bytes from the guest page cache; when the sync applied anything, the prelude runs `echo 3 > /proc/sys/vm/drop_caches` first, and the command always sees the host's latest writes.
4. After a command, each mount whose `MemoryFs.onChange` fired is written back into the ClusterFs through its ordinary mutators: only changed paths are written, removed paths are `rm`'d, and an untouched tree leaves the ClusterFs mutation version unchanged.

Calls are serialized through one queue, so two commands never share the VM concurrently, and idle teardown and `dispose()` wait behind a running command. A signal that aborts while its call is still queued returns `aborted` without running. A warm VM is stopped and its last changes are written back when:

- it has been idle for `idleTimeoutMs` (default 5 minutes; `0` stops it after every command). The idle timer is unref'd. A running VM does keep the process alive, so a long-lived owner calls `dispose()` on shutdown.
- `dispose()` is called. The executor stays usable; the next `exec()` boots a new VM.
- a command times out, is aborted, or fails to start (exit 126), or the VM exits on its own (exit 126, `the VM exited unexpectedly`). A wedged or dead VM is never reused; the next `exec()` boots fresh.

State in the guest outside the synced mounts (processes started in the background, files under other paths, kernel tunables) persists until the VM is stopped. `bootCount` and `warm` report the lifecycle.

Because write-back uses the same ClusterFs the agent loop snapshots, guest writes reach the `files` table through the unchanged `snapshotWorkspace` → `persistWorkspaceChanges` path, with OCC conflict detection, `BEGIN IMMEDIATE`, and post-commit `file:changed` events (invariant #5). Only the ClusterFs is ever mounted: no host path reaches the guest, and unkernel's `nodeFs()` adapter is not used.

Containment:

| Gate | Behavior |
|---|---|
| Network | `network` option: `"deny"` (executor default) never passes `net`, so the guest has only `lo`; `"allow"` boots an `eth0` over the host sockets (`{ kind: "net", backend: { kind: "direct" } }`). `bound start` passes `"allow"` unless `network.json` sets `jail: true` (an invalid `network.json` fails closed to `"deny"`). `setNetwork(policy)` changes the policy for later boots and stops a warm VM booted under the old one (after its running command, with write-back), so the next `exec()` boots under the new policy; `exec()` also refuses to reuse a warm VM whose boot policy no longer matches. A SIGHUP reload that changes `network.json` calls `setNetwork` through `applySandboxNetworkPolicy`; a reloaded file that fails to load keeps the previous policy |
| Memory | Fixed per boot: `memoryMiB` default 256, bounded to [64, 4096]; one CPU, no memory fallback |
| Wall clock | Per-command watchdog (`timeoutMs`, default 60 s) covering boot, the host sync, and the command; on expiry `stop()` terminates the kernel's worker thread and the result has `timedOut: true`, exit code 124 |
| Cancellation | An aborted `signal` tears the VM down the same way; exit code 130 |
| Output | `maxOutputBytes` (default 8 MiB) per stream; beyond it the guest program is killed |
| Output of host commands | Piped stdin read up to `maxStdinBytes` (default 1 MiB, more fails the command with exit 1); each of stdout and stderr truncated at `maxOutputBytes` (default 8 MiB) with a note on stderr |
| Host mounts | Only the ClusterFs roots and the caller's `readOnlyMounts`, the latter served with `readOnly: true` |
| Devices | No disks, display, sound, USB, or serial; JIT off; host commands only the ones registered (below) |

The worker-thread boot matters for the watchdog: a guest stuck in a kernel livelock ([pithings/unkernel#6](https://github.com/pithings/unkernel/issues/6)) never yields, but the watchdog runs on the host thread and `stop()` kills the worker instead of asking the guest to exit. A timed-out or aborted command's partial writes are still synced back.

#### MCP host commands

**Source:** `packages/sandbox/src/unkernel/host-commands.ts`

The MCP bridge commands (`github-bound`, `tavily`, `workspool`, and every relayed server) are `CommandDefinition`s. `bridgeCommandDefinition(def, ctx)` adapts one to an unkernel `HostCommand`; unkernel links it at `/run/kw/bin/<name>`, first on the guest `PATH`, so a guest pipeline such as `echo q | tavily search --query - | jq .` runs the host handler as an ordinary guest process.

- Arguments go through `runCommandDefinition`: `--flag value`, `key=value`, positional arguments, JSON arguments, repeated flags under `preserveRepeatedFlags`, missing-argument errors, and `--help` produce the same `args` record as a direct call.
- Piped stdin is read (Web Stream, bounded by `maxStdinBytes`) and passed to the handler as `ctx.stdin`; a terminal stdin is never read, so an interactive guest never blocks on it. The guest process's `AbortSignal` arrives as `ctx.signal`.
- The handler's `stdout` and `stderr` are written to the guest streams, truncated at `maxOutputBytes`. Its exit code is clamped to 0–255. A throw becomes stderr text and exit 1; the guest process going away (Ctrl-C, a closed pipe, VM teardown) aborts the signal and ends the call with exit 130. A rejected guest write is swallowed. Nothing a handler does rejects into unkernel.
- unkernel invokes handlers from its vsock listener, outside the calling `exec()`'s async context. The executor captures the caller's `loopContextStorage` store at `exec()` time and runs each bridged handler inside it, so `threadId`, `taskId`, and the `relayRequest` / `mcpApp` side channels reach the agent loop.

Registration lives on the executor, not the VM. `commandDefinitions` + `commandContext` (or `createSandbox({ commandDefinitions, commandContext })`) and raw `commands` seed the set; `addCommand(def, ctx)`, `addCommand(name, handler)`, `removeCommand(name)`, and `syncCommands(defs, ctx)` change it. A warm VM receives each change through `vm.addCommand` / `vm.removeCommand` without a reboot. Every boot links the current set through `createKernel({ commands })`, and changes made while a VM boots are reconciled onto it once it is up, so commands survive idle, watchdog, and crash teardown. A failed change on a VM that died or is being stopped is not an error; the next boot links the set. Names must match `[A-Za-z0-9_][A-Za-z0-9._+-]*`, and `kwcmd` / `kwbox` are reserved.

#### Read-only `/mcp` 9p mount

**Source:** `packages/sandbox/src/unkernel/readonly-fs-mount.ts`

`readOnlyMounts: { "/mcp": mcpResourceFs }` exposes MCP resources inside the guest. `createReadOnlyFsMount(source, { root?, makeError? })` wraps any `IFileSystem` (`McpResourceFs`, a ClusterFs subtree) as an unkernel 9p `Fs`:

- `getattr` (from `lstat`), `readdir` (`readdirWithFileTypes`, else `readdir` + `lstat`), `open` + `read(offset, length)`, `readlink`, and `statfs` read the source on demand.
- Write bits are stripped from every mode, and regular files report `version: 0`, so the guest never caches resource data. An open file's `getattr` reports the size of the bytes it serves, which covers sources such as `McpResourceFs` whose listing reports size 0.
- `create`, `mkdir`, `symlink`, `remove`, `rename`, `link`, `setattr`, and opening for write, truncate, or append throw `EROFS`. Source errors answer with their errno (the error's `code`, a leading `E…:` token in its message, else `EIO`). The executor builds these as unkernel `FsError`s.

Read-only mounts are attached at boot with `{ readOnly: true }`, so the guest kernel refuses writes (`Read-only file system`) before they reach the host. They are never part of the synced mount set, so teardown writes nothing back and nothing under them reaches the `files` table. Mount paths may not overlap `/home/user`, `/tmp`, or `/run/bound/tmp`.

The executor gates only on WebAssembly JSPI (`WebAssembly.Suspending` and `WebAssembly.promising`; Bun 1.4.5 provides both). The guest's aarch64 CPU is emulated, so there is no OS or architecture allowlist: `darwin-arm64`, `darwin-x64`, `linux-arm64`, `linux-x64`, and `win32-x64` all qualify. Without JSPI the executor is still created, `support` reports the reason, and `exec()` rejects with `UnkernelUnsupportedError` (`code: "UNKERNEL_UNSUPPORTED"`).

#### Root filesystem

`distro` (an `UnkernelDistroSpec`, resolved by `distro.ts`) picks what the guest boots. There is no operator config file for it; callers pass it through `createSandbox({ unkernel: { distro } })` or `createUnkernelExecutor({ distro })`.

| Spec | Root filesystem | Network |
|---|---|---|
| `{ kind: "builtin" }` (default, also when omitted) | The base initramfs embedded in `unkernel.wasm`: busybox and the kw tools | None; works offline |
| `{ kind: "file", path }` | A local erofs or ext4 image labelled `kwroot` | None |
| `{ kind: "named", name: "alpine" \| "debian", cacheDir?, releaseUrl?, offlineFallback? }` | An image from the unkernel release matching the installed package, via unkernel's `fetchDistro()` | First use only |

A distro image is passed to `createKernel({ distro })`, which attaches it read-only as the first disk and lays an in-memory overlay over it as the root. The guest's root writes land in the overlay and vanish with the VM, so the image is byte-identical on every boot and safe to share between executors and processes. `/home/user` and `/tmp` still come from the ClusterFs over 9p, exactly as on the base system.

Resolution happens once per executor, at the first cold boot, before that boot's watchdog starts: a first download of the Debian image (about 78 MB) can outlast any one command's `timeoutMs`. The `exec()` `signal` still cancels it. Later cold boots reuse the resolved path. `activeDistro` reports `{ kind, name, path }` for the image the last boot mounted, or `null` for the base system.

- `file`: the path is made absolute and must name a readable regular file. A missing, unreadable, or non-file path rejects `exec()` with `UnkernelDistroError` (`code: "UNKERNEL_DISTRO_MISSING"`), and nothing boots.
- `named`: `fetchDistro(name, { cacheDir, releaseUrl, signal })` downloads the image once, checks it against the release's `distros.json` (size and SHA-256), and keeps it in unkernel's cache directory (`defaultCacheDir()`: `$UNKERNEL_CACHE_DIR`, else `$XDG_CACHE_HOME/unkernel` or `~/.cache/unkernel`) unless `cacheDir` overrides it. A verified cached copy needs no network. A fetch failure rejects `exec()` with `UnkernelDistroError` (`code: "UNKERNEL_DISTRO_FETCH"`, the `DistroFetchError` as `cause`). A failed resolution is not kept, so the next `exec()` tries again.
- `offlineFallback: true`: when `fetchDistro` fails with `offline` set (the network is unreachable and nothing usable is cached), the executor boots the base system instead, `activeDistro` stays `null`, and `distroFallback` records `{ name, reason }`. The fallback holds for the executor's lifetime. Integrity failures (a size or SHA-256 mismatch) never fall back.
- An invalid spec (empty path, unknown name or kind) throws `UnkernelDistroError` (`code: "UNKERNEL_DISTRO_INVALID"`) when the executor is created.

Distro images run `exec()` programs as the account `user` by default, but the prelude's bind mount and `drop_caches` write need root. On a distro the executor passes `user: "root"`, so commands run as root on every root filesystem, as they already do on the base system. unkernel creates the `/home/user` and `/run/bound/tmp` mount points and mounts them through its guest agent after init has run, so a distro init that mounts its own tmpfs on `/run` or `/tmp` does so first and cannot hide them; the prelude's `/proc/mounts` check and bind work the same under busybox and util-linux `mount`.

The executor never snapshots a VM. A caller adding `snapshot()` / `createKernel({ restore })` would need to restore against the same distro image (unkernel identifies it by content and rejects a different one) and pass the same `mounts`; the 9p mounts' contents are not part of a snapshot, so the ClusterFs trees would have to be restaged first.

#### Compiled-binary embedding

unkernel's default loader reads `unkernel.wasm` from beside its entry module, which inside a `bun build --compile` binary is `/$bunfs/root/`, where the bundler never placed the file (`BootError: cannot read /$bunfs/root/unkernel.wasm: ENOENT`). `assets.ts` imports `unkernel/unkernel.wasm` with `{ type: "file" }`, so the compiler embeds it, and the executor passes the bytes to `createKernel({ kernel })`. The base initramfs lives inside the kernel image, so this one embedded file is the whole guest. Each boot gets its own copy of the bytes, because a worker boot transfers (detaches) the buffer.

`scripts/unkernel-sandbox-probe.ts` is the compiled smoke probe. `scripts/build.ts` compiles it to `dist/unkernel-sandbox-probe` (`.exe` on Windows) on every target. The release workflow runs it on all four release targets, and CI's Windows compiled-binary smoke job runs `unkernel-sandbox-probe.exe`, each from an empty directory with a bare environment. It checks the ClusterFs round trip, loopback-only networking, and watchdog teardown followed by a clean boot.

---

## Sandboxing in boundless

`boundless` (the terminal coding-agent client, package `@bound/less`) faces a different containment problem from `@bound/sandbox` above. The `@bound/sandbox` VFS is in-memory and server-side: the agent loop reads and writes a `MountableFs` that only reaches durable storage when `persistWorkspaceChanges` flushes it to the `files` table. boundless's tools, by contrast, act on the operator's *real* working directory: `boundless_read` / `boundless_write` / `boundless_edit` touch real files and `boundless_bash` runs real shell commands. That surface needs OS-level containment. macOS and Linux use Microsoft [mxc](https://github.com/microsoft/mxc) (`@microsoft/mxc-sdk`); Windows uses Bound's native one-shot AppContainer lowbox helper.

**Source:** `packages/less/src/tools/sandbox-policy.ts` (shared policy and config core), `packages/less/src/tools/sandbox.ts` (POSIX mxc spawn path), `packages/less/src/tools/lowbox-runtime.ts` and `packages/less/src/native/bound-lowbox.cpp` (Windows spawn and native confinement).

### Subtree guidance on reads

`boundless_read` is also the delivery path for instruction files nested below the session root. `createReadTool` owns one `SubtreeGuidanceTracker` (`packages/less/src/tools/subtree-context.ts`), and `buildToolSet` builds one read handler per session, so the tracker's `seen` set dedups per session. After a read, the tracker canonicalizes the session `cwd` and each successfully read path with `realpathSync`. It then walks from `dirname(file)` up to, but excluding, the root, and only while the directory is strictly inside the root, so a read outside the root walks nothing. Each directory contributes at most one file from each precedence pair, `AGENTS.md` over `CLAUDE.md` and `AGENTS.local.md` over `CLAUDE.local.md`, the same precedence `collectContextFiles` applies to the root. The walk is bounded by the session root, not the per-call `cwd` argument. Read paths enter `seen` before the walk, so an explicit read of an instruction file suppresses its later injection. New files are wrapped as `<subtree-context path="...">` nodes inside one `<subtree-context-files>` text block, outermost directory first, and appended after the file-body blocks. The provenance block stays at index 0 and the body blocks keep their positions. The TUI's `withoutBoundlessProvenance` drops the block by its `<subtree-context` prefix along with the provenance tag. `bms_read` does not participate: `createBuiltInTools` is rebuilt per agent loop, so a per-tool set would re-inject on every turn rather than once per session.

### The policy shape

One rule, three knobs: read anything, write almost nothing, talk to the network freely. `buildPolicy` produces the cross-backend restriction shape that rides on an mxc 1.1.0 `ContainerRequest` (`filesystem` + directional `network`), with:

- **`readonlyPaths: ["/"]`**: the whole filesystem is readable. Compilers and tools need system headers, libraries, and configs.
- **`readwritePaths: [cwd, tmpdir, ...extras]`**: writes are confined to the working directory, the system temp dir, and any operator-listed extra paths. A command can edit the project it is working in but cannot clobber `~/.ssh`, `/etc`, or a sibling checkout.
- **Network open**: outbound requests are unrestricted (package installs, API calls). In v1 this maps to a directional policy: `egress.default: "allow"` for outbound, and an ingress pair that depends on the backend. Seatbelt (macOS) gets `ingress.default: "allow"` + `ingress.hostLoopback: "allow"` so a sandboxed process can bind/listen on local ports (seatbelt rejects `hostLoopback: "allow"` paired with `ingress.default: "deny"`, and an omitted `hostLoopback` is `"deny"`, not an inherit, so both are set). Bubblewrap (Linux) rejects both as `"allow"`: the sandbox runs in its own network namespace behind slirp, with no inbound route and a loopback that is not the host's, so both are `"deny"` there. Listeners inside the sandbox stay reachable from inside it on either backend. "blocked" is the empty object, since every omitted egress/ingress default is `"deny"`.

On macOS and Linux, `spawnSandboxed` calls mxc's `spawn(ContainerRequest)` and the SDK's v1 FFI path (`libmxc_ffi.dylib`/`.so` loaded in-process via koffi) compiles the request to seatbelt (macOS) or bubblewrap (Linux). macOS passes `containment: { type: "seatbelt", config: { extraMachLookups: seatbeltMachLookups(network) } }`, the Mach-lookup escape hatch. It always carries the identity lookups that keep `getpwuid(3)` (hence `whoami`, `ssh`, `git push`) working; with the network open it adds the resolver services behind `getaddrinfo(3)` and the trustd services Security.framework calls to verify TLS certificates (Go's `crypto/x509`, hence `gh` and `kubectl`). None of them grants filesystem access. Linux omits `containment` so the abstract `process` intent resolves to bubblewrap, which resolves identity via NSS and reads CA files from `/etc/ssl`, needing no escape hatch. Windows bypasses mxc and maps the same policy to Bound's AppContainer token, scoped filesystem DACLs, and kill-on-close Job Object. v1 pins its own contract version (`SDK_CONTRACT_VERSION`); callers pass no schema version.

### The `.git` carve-out

One subpath runs the other way. Inside the writable cwd, `.git/hooks` and `.git/config` are pinned **read-only**. They hold scripts and config directives (`core.hooksPath`, `core.fsmonitor`, `core.sshCommand`, aliases) that Git later executes as the operator, *outside* the sandbox, so without the carve-out a sandboxed run could plant a hook that fires on the operator's next `git` command and escape containment entirely. Git's own operations only ever read these paths, so the carve-out never breaks normal work. `computeGitProtectedPaths` computes the protected set.

It is enforced on Linux by layering read-only binds after the cwd read-write bind, by the in-process file tools on every platform, and on Windows by the lowbox helper's scoped DACL restoration. The Windows oracle covers existing and nested hook paths: `.git/config` and `.git/hooks` remain readable but cannot be replaced, while `.git/index`, refs, logs, and objects remain writable so normal Git operations continue to work.

### Degradation

When the selected platform backend cannot start, behavior follows the `onUnavailable` setting: `"error"` (default) refuses to run the command rather than execute it without write confinement, so a backend that breaks (e.g. after an OS update) can't silently drop write protection; the error names the exact config edit to opt into the lower-friction posture. `"passthrough"` runs the command unsandboxed with a warning instead. The sandbox is configured in `~/.bound/less/config.json` under the `sandbox` key: `false` to disable, or an object (`enabled`, `writablePaths`, `network`, `onUnavailable`) for finer control.

### Per-thread override (`/sandbox`)

The config `sandbox` key is the default for every thread. The `/sandbox` TUI slash command deviates from it for one thread at a time, for the case where the operator must loosen or disable confinement in-session (working on the sandbox itself, say, where the in-process backend cannot nest inside the outer seatbelt). `SandboxOverrideStore` (`packages/less/src/tools/sandbox-override.ts`) holds these overrides in the boundless client process, keyed by thread ID. `/sandbox off` runs the thread's commands unsandboxed; `/sandbox allow <path>` keeps confinement on and grants an extra writable path (realpath-resolved, rejected if the path does not exist); `/sandbox on` clears the override. `applySandboxOverride` folds the thread's override into the base resolved config: `off` collapses to `DISABLED_SANDBOX`, `allow` unions the extra paths onto `writablePaths` while preserving the `.git` carve-out.

The override is operator-only and the model cannot reach it. It is driven solely by text typed into the TUI, is not a tool, tool parameter, or ACP method, and the only thing the tool-execution path receives is a thread-pinned read-only resolver (`resolverFor(threadId)`: a base-to-effective function with no mutation surface). The bash tool resolves the effective config through that resolver per command, so a change takes effect on the next command without reconnecting. The store is session-scoped memory: it is never persisted, `/attach` to another thread sees that thread's override (default none), `/clear` starts a fresh thread with none, and a boundless restart resets every override. A persistent HUD indicator marks a thread whose sandbox is off or loosened so a forgotten override stands out.

### The Windows backend

Windows commands go directly to Bound's native **one-shot AppContainer lowbox** backend; boundless never probes or falls back to mxc's BaseContainer or IsolationSession paths. Each command creates an AppContainer profile and lowbox token, grants only the working directory, temporary directories, a linked worktree's external `gitdir` and `commondir`, and configured extras (the `.git` config/hooks protection is applied after these grants), launches the shell in a kill-on-close Job Object, and transfers cleanup authority to a watcher. The watcher owns cancellation after handoff, proves the descendant process tree is dead, restores ACLs, deletes the profile and journal, and reports cleanup failures.

ACL authority is DACL-only. The helper never changes an owner or group, so it captures and restores only the DACL (with its protection bit); restoring needs no ownership or SeRestorePrivilege. Each path is snapshotted once per command even when it appears as several roots. Writable roots restore their snapshot through `SetNamedSecurityInfoW`, which re-propagates inheritance to the subtree. Ancestor grants (below) are written in place with `SetKernelObjectSecurity`, which does not walk descendants, so their grant and restore cost O(1) per directory. Their journal entry is `REMOVE-ACE:<profile SID>`: restore removes exactly that profile's explicit ACE from the current DACL, so concurrent helpers sharing an ancestor never erase each other's grants. Journals written before DACL-only restore still recover; their owner and group sections are ignored.

Git needs two kinds of reachability a fresh AppContainer lacks:

- **Device objects.** `\Device\Null` grants Everyone read/write, and Git opens `/dev/null` at startup. Windows 11 26H2 client builds already carry an ALL APPLICATION PACKAGES ACE on it; Windows Server 2022 does not. `\Device\MountPointManager` answers the DOS-volume query in `GetFinalPathNameByHandleW(VOLUME_NAME_DOS)`, which Git for Windows' `getcwd` uses, and needs an ACE on every edition. The helper adds one ALL APPLICATION PACKAGES ACE to each (read/write on NUL; `FX`, `FILE_GENERIC_EXECUTE`, on the mount manager, the mask Everyone and Restricted already hold). Neither device stores files, so no filesystem authority is added. The ACEs live on in-memory device objects until reboot and are idempotent across helpers. Both devices are owned by BUILTIN\Administrators, so only an elevated token can add them.
- **Ancestor directories.** `GetLongPathNameW`, git's fallback, lists each ancestor of the cwd. For every ancestor of every writable root the helper adds a non-inheritable `FILE_TRAVERSE | FILE_READ_ATTRIBUTES | SYNCHRONIZE` ACE for the base capability SID, unless ALL APPLICATION PACKAGES already holds that mask. `FILE_LIST_DIRECTORY` is omitted, so the sandbox can resolve a path through `%USERPROFILE%` or `Documents` but cannot enumerate them. Ancestors the user cannot WRITE_DAC are skipped. `<SystemDrive>:\` and `<SystemDrive>:\Users` are owned by TrustedInstaller and SYSTEM, so `setup-host` adds the same mask once for ALL APPLICATION PACKAGES, non-inheritable, on both; per-spawn grants then find it and skip them.

A grant the helper cannot add does not fail the spawn. The readiness line carries `missingGrants` (`device:NUL`, `device:MountPointManager`, `ancestor:<path>`), and boundless logs one warning per session naming them. `bound-lowbox setup-host` applies the host grants (elevated) and `check-host` reports them read-only; both print `{"ok","nul","mountPointManager","systemDriveRoot","usersRoot"}` and exit 3 when a grant is missing.

Writable roots carry `FILE_GENERIC_READ | FILE_GENERIC_EXECUTE | FILE_GENERIC_WRITE | DELETE | FILE_DELETE_CHILD` (`0x001301FF`). `FILE_DELETE_CHILD` lets commands unlink hardlinked files in `node_modules` whose inodes come from `~/.bun/install/cache` and never inherited `DELETE`. Because the same right on `repo` and `.git` would let `del`, `move /y`, or `ren` replace a protected entry regardless of its own DACL, the watcher pins every existing `--git-protected` path and every immediate entry of each protected hooks directory before arming: it holds a non-inheritable `FILE_READ_DATA | FILE_READ_ATTRIBUTES` handle opened without `FILE_SHARE_DELETE` (an attributes-only handle is exempt from share-mode checks and blocks nothing) on each one for the life of the job, and closes them after the job terminates. The directory containing each protected path (`.git`, a worktree gitdir) is pinned the same way, so `ren .git x && mkdir .git` fails.

`--git-protected` covers `.git/config`, `.git/config.worktree`, `.git/hooks`, the effective `core.hooksPath` (for example `.githooks`) in both normal checkouts and linked worktrees, and, in a linked worktree, the pointer files that select the repository: `<worktree>\.git`, `<gitdir>\gitdir`, and `<gitdir>\commondir`.

`--writable` rejects a root with `LOWBOX_BROAD_ROOT` when it is a drive root, `<SystemDrive>:\Users`, one of `%USERPROFILE%`, `%SystemRoot%`, `%ProgramFiles%`, `%ProgramFiles(x86)%`, `%ProgramData%`, `%LOCALAPPDATA%`, `%APPDATA%`, `%PUBLIC%`, or any parent of one of them (so `%USERPROFILE%\AppData` is rejected too).

Grants persist on disk. Writable roots keep their inheritable capability ACE, ancestors keep their traverse ACE, and each protected Git surface keeps its protected DACL (write-capable app-package ACEs removed, base capability read/execute) after the command exits. A later spawn over the same roots finds every ACE in place and performs no ACL writes. Each write appends a line to `%LOCALAPPDATA%\bound\lowbox\grants.ledger` (`grants-<namespace>.ledger` for tests): `ACE`/`DENY` lines name the SID, inheritance and path; `PROTECT` lines store the original DACL as SDDL. `bound-lowbox revoke-grants` replays the ledger newest-first, restores each saved `PROTECT` DACL, removes each explicit capability ACE (using `writeInheritableRoot` / `propagateInheritedAce` via `GetKernelObjectSecurity` and `SetKernelObjectSecurity` whenever the subtree contains a reparse point, since `SetNamedSecurityInfoW` propagation follows junctions), and deletes the ledger once every line succeeds. An `ACE`/`DENY` line whose path is gone, or whose object (read with `READ_CONTROL` only) carries no explicit ACE for the SID, counts as already revoked, so duplicates and entries on unwritable paths never fail; when some lines do fail, the ledger is rewritten with only those lines. Stamps open `WRITE_DAC` before appending a ledger line, so a path the helper cannot rewrite leaves no entry. `revoke-grants` holds the same grants mutex as spawns.

Non-system toolchains on `PATH` (bun, cargo, npm globals, nvm-windows node, `C:\hostedtoolcache`, `C:\ProgramData\chocolatey\bin`) are not readable by AppContainers. `userPathReadonlyRoots` resolves each `PATH` entry through junctions first, so `C:\Program Files\nodejs -> %APPDATA%\nvm\vX` yields its target, and scans small bin directories (at most 64 entries) for file symlinks, adding each link target's directory, so `~\.bun\bin\bun.exe -> C:\hostedtoolcache\...\bun.exe` grants the toolcache directory. Directories under `SystemRoot`, `ProgramFiles`, and `ProgramFiles(x86)` are skipped (they already carry `ALL APPLICATION PACKAGES` read), as are drive roots, `\Users`, `\Windows`, `\Program Files`, `\ProgramData`, `%LOCALAPPDATA%\bound`, the profile itself, and the broad profile containers (`AppData`, `AppData\Local`, `AppData\Roaming`, `AppData\LocalLow`, `Documents`, `Desktop`, `Downloads`); `bound-lowbox.exe` rejects broad containers again natively. Each remaining directory becomes a `--readonly` root granted read/execute persistently: the first stamp walks the tree once, later spawns find the ACE and write nothing. Existing user Git config files (`~/.gitconfig`, `~/.config/git/{config,ignore,attributes}`, `~/.gitignore`, `~/.gitattributes`) get the same persistent read grant without list access on their parent, as do files named by user-level path keys (`core.excludesFile`, `core.attributesFile`, `commit.template`, `blame.ignoreRevsFile`, `gpg.ssh.allowedSignersFile`, `include.path`). The helper reads these keys with a bounded INI parser (no `git` subprocess), expands `~/`, resolves `include.path` against the including file (depth 5, cycle-guarded), and never grants directories, reparse points, or any path with a `.git` segment. Persistent grants are recorded in a per-namespace `grants-*.ledger`; `bound-lowbox revoke-grants` removes them. Test namespaces receive no ambient `PATH` roots, since each mints a fresh capability SID.

boundless resolves the helper in this order: an explicit `helperPath`, `BOUND_LOWBOX_HELPER`, the helper embedded in the compiled binary (materialized once under `~/.bound/less/lowbox-runtime/<hash>/` and reused on every later call, re-materialized if deleted), then `bound-lowbox.exe` beside the running executable. Embedded comes before the sibling so a stale installed helper cannot shadow a fresh build. `propagateInheritedAce` updates the own DACL of each reparse point it meets in place (`FILE_FLAG_OPEN_REPARSE_POINT` handle plus `SetKernelObjectSecurity`) so pre-existing workspace junctions stay traversable, but it never recurses through one and never touches its target. Each spawn also grants non-inheritable traverse + read-attributes (no list) on `%LOCALAPPDATA%\Packages` to the base capability (ledger-recorded) and on `%LOCALAPPDATA%\Packages\<profile>` to the per-command profile SID (removed with the profile), so PowerShell 5.1 path normalization under `$env:TEMP` succeeds while sibling packages stay unlistable.

PowerShell shells run with `-NoProfile`; `$PROFILE` lives in Documents, which the sandbox cannot read. Windows PowerShell 5.1 cannot query mapped network drives inside the AppContainer and prints one `InitializeDefaultDrives ... 'FileSystem'` error at startup; `spawnLowbox` drops that line only when it is the first stderr line (`pwsh` and `cmd` are not filtered).

### Git credential broker

An AppContainer token cannot call `CredEnumerate`/`CredRead`, so Git Credential Manager fails inside the lowbox (`Failed to enumerate credentials ... Access is denied`). Each Windows spawn routes `git credential` through a get-only broker instead:

- **Allowlist.** Before the spawn, `resolveAllowedHosts` reads only the pinned repository config, `<commondir>/config` (commondir captured at session start; the file is write-protected in the lowbox), via `git config --file <path> --no-includes --get-regexp` for `remote.*.url`, `remote.*.pushurl`, `url.*.insteadOf`, and `url.*.pushInsteadOf`, run from a temp cwd with a repository-free, prompt-free env. A sandbox-written `.git/commondir`, `include.path`, or `includeIf` therefore cannot add hosts. It applies the longest-prefix rewrites and keeps `https://<host>[:<port>]` keys (lowercased). SSH and scp-like remotes are not brokered. The result is cached per policy cwd for 10 seconds. With no https remote, or on any read failure, no broker starts.
- **Host pipe.** `startCredentialBroker` listens on `\\.\pipe\bound-credbroker-<random>` with libuv's default pipe DACL, which no AppContainer token satisfies. It accepts one request per connection, capped at 16 KiB and timed out after 30 seconds, and closes when the command exits, is killed, or fails to start.
- **Per-command pipe.** `spawn --credential-broker <host pipe>` makes the native helper create `\\.\pipe\bound-cred-<random>` with DACL `D:P(A;;GA;;;<user>)(A;;GRGW;;;<profile SID>)` and a low mandatory label, export it as `BOUND_CREDENTIAL_PIPE`, and proxy each connection to the host pipe. Only this command's AppContainer SID can open it, so concurrent lowbox commands cannot reach each other's broker. A proxy that fails to start is reported as `missingGrants: ["credential-broker"]`.
- **Client.** `buildLowboxEnv` appends two `GIT_CONFIG_KEY_n`/`GIT_CONFIG_VALUE_n` entries after any existing `GIT_CONFIG_COUNT`: an empty `credential.helper` that clears system, global, and repository helpers, then `!'<helper>' credential-helper`. `bound-lowbox credential-helper get` sends git's request to the pipe and prints the reply; `store` and `erase` exit 0 without opening the pipe. The env also carries `GIT_TERMINAL_PROMPT=0` and `GCM_INTERACTIVE=never`, and the helper's directory is granted read-only.
- **Decision.** The broker rejects malformed, oversized, or non-`get` requests, requests carrying a `url` attribute or duplicate `protocol`/`host`, and any request whose `protocol` is not `https` or whose `host` is not in the allowlist (exact match, no subdomain wildcard). An accepted request is forwarded to host `git credential fill` outside any repository (temp cwd, nonexistent `GIT_DIR`), so only global and system helpers apply, and only the `protocol`, `host`, `path`, `username`, `capability[]`, and `wwwauth[]` attributes are passed through. Only `protocol`, `host`, `username`, `password`, and `path` come back, and a reply without `password` is dropped. Every rejection is an empty reply, which makes the client exit 1 and git fail authentication without prompting. Logs record verb, host, and outcome, never secrets.

The broker widens what a sandboxed command can learn, not what it can write or reach: a command can obtain the token git would use for this workspace's https remotes and nothing else, and AppContainer network isolation is unchanged.

Profile creation is intentionally unprivileged. A host policy or Windows configuration that prevents the current user from calling `CreateAppContainerProfile` makes lowbox unavailable. The default `onUnavailable: "error"` posture refuses the command with guidance. `"passthrough"` is an explicit unsandboxed escape hatch and is always surfaced as `ran UNSANDBOXED`. The optional `--setup-sandbox` boot task only re-applies the device ACEs (the directory ACEs persist on disk); it is not a privileged service and lowbox works without it for commands that do not need them.

The POSIX mxc project notes that its sandboxes "should not be treated as security boundaries currently." Across all platforms, boundless treats this machinery as a write-confinement guard against careless or accidental writes outside the working tree, not as a hard jail against a determined adversary.
