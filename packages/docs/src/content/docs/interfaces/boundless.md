---
title: Use the boundless terminal client
description: Connect a terminal workspace to Bound and use local file, shell, and MCP tools.
---

Use the `boundless` terminal client to connect your current working directory to a Bound
thread and make host-side file and shell tools available to that thread. For flags, slash
commands, keybindings, and configuration files, see the
[`boundless` client reference](/bound/reference/boundless/).

## Prerequisites

- A running Bound server
- The `boundless` binary on your `PATH`
- A working directory that the agent can read

## 1. Open the working directory

In a terminal, change to the directory the agent should work with. The client registers
tools against this real working directory.

## 2. Start a live session

Run the client:

```bash
boundless
```

By default, the client connects to `http://localhost:3001` and starts a new conversation for the
current working directory; the thread is created when you send the first message, so opening and
quitting boundless without sending leaves no empty thread behind. `/clear` works the same way. It opens in fullscreen mode on the terminal's alternate screen with
mouse-wheel scrolling and inline image rendering; see
[Fullscreen layout](/bound/reference/boundless/#fullscreen-layout) for navigation keys and
inspector shortcuts. The client session is the live connection; the thread is the conversation
that can be resumed later. To use another server, pass `--url` as described in
[Command-line arguments](/bound/reference/boundless/#command-line-arguments).

If the Bound daemon is still starting, `boundless` waits up to 2 minutes for it, showing the
connection target, elapsed time, and the last connection error. Press `Ctrl+C` or `Esc` to
cancel. A wrong URL, a TLS certificate error, or an authentication rejection fails immediately
instead of waiting. `boundless --workspace` waits the same way and prints one status line to
stderr.

## 3. Verify the live session

Check the status area for the connection state, thread ID, selected model, MCP server count,
and working directory. Send a message in the terminal UI and confirm that the thread
responds.

Copy the full thread ID to resume this thread later.

Type `/help` for the command list. See
[Slash commands and keyboard shortcuts](/bound/reference/boundless/#slash-commands-and-keyboard-shortcuts)
for the details of each command and key.

## Work with local files and commands

While connected, `boundless` exposes file, search, and shell tools scoped to your working
directory. See [Agent tools](/bound/reference/agent-tools/#boundless-client-tools) for the tool
list.

Alongside text search, the agent has structural code-intelligence tools (`boundless_find_symbol`
and `boundless_ast_query`) that distinguish symbol definitions from references and query syntax
trees directly. See [Code-intelligence tools](/bound/reference/agent-tools/#code-intelligence-tools)
for their full capabilities and parameters.

### Work with several boundless clients on one thread

More than one `boundless` client can serve the same thread: a terminal in one checkout, another
in a worktree, a `boundless --workspace` worker on another machine. Each client is a satellite
named `name@host`, where `name` is the basename of its working directory (or the workspace name for
`boundless --workspace`) and `host` is the name of the Bound host it connects to, for example
`bound@MSI` or `w2-m1@laptop`. The Bound Main Station (the server-side sandbox) is `bms`.

The agent names a satellite on every file and shell tool call, so a command runs only in the
client it addresses. Any live satellite you run can be named, including one attached to a
different conversation or connected through a different Bound host, and a headless `boundless --workspace`
worker bound to no thread. Satellites another user runs never appear. A conversation with no `boundless` client of its own, such as a web UI or
Discord thread or a task scheduled without `workspace`, can use the same tools while you have a
live client or `boundless --workspace` worker anywhere in the cluster; every call there names its
client. When that client is offline or unknown, the call fails with the list of live
satellites instead of running somewhere else. `boundless_copy` copies a file between `bms` and a
satellite, or between two satellites in one call, without putting file bytes in the conversation.
Each side applies its own filesystem rules. Copies between satellites connected to different Bound
hosts require up-to-date daemons and clients and are limited to 8 MiB per regular file.

Two clients with the same `name@host` on one thread do not run side by side: the newer one takes
over and the older one shows a banner saying it was detached. Run `/attach` in the older client and
pick the same thread to take it back (in an editor using `boundless --acp`, send another prompt), or
start clients from directories with different names, or pass
`--workspace-name`, to keep both attached. Tool cards in the terminal show which satellite ran each
call.

:::danger[Filesystem access]
By default on macOS and Linux, read access follows the operating-system permissions of the `boundless` process — including Bound's own data directory (`bound.db`, `vault.key`, and sync keys), which means a session running on a Bound host without `sandbox.profile: "strict"` can read and decrypt replicated cluster credentials locally. Set `sandbox.profile` to `"strict"` to hide Bound's key files, host credential stores, and shell history. Writes and shell commands are confined to the working directory and temporary directories by the platform sandbox (seatbelt on macOS, bubblewrap on Linux, and an AppContainer lowbox on Windows). `.git/config` and `.git/hooks` stay read-only, and direct writes to Bound's system database are blocked. Because `.git/config` is read-only, `git config <key> <value>` and `git remote add` fail inside the shell. Start `boundless` in a directory whose contents are appropriate for the thread to access.

On Windows, the AppContainer shell reads the working directory, temporary directories, `PATH` toolchains, standard toolchain caches, Git configs, any `sandbox.readPaths`, and locations Windows opens to every app container. It cannot read the rest of the user profile, including Bound's own `logs` directory on that host. To search Bound's logs, use the agent's `logs` tool, which reads them through that host's Bound daemon.

Boundless file and code-intelligence tools run as your account, outside the AppContainer, and still enforce Boundless read policy, including the strict profile and `sandbox.denyRead`. An OS denial is reported as `access denied` rather than `path not found`; it does not establish whether the target exists. Walks keep matches from readable locations and note OS-denied entries they encountered. Walks skip strict-profile and `sandbox.denyRead` targets without enumerating them. Inside the AppContainer, PowerShell `Test-Path` can return `False` for unreadable paths, so `False` is not evidence that a path is missing.
:::

### Long-running commands in the background

The agent can run long commands, such as test suites or builds, in the background without
blocking the thread. While a command runs, the status row tracks it as active background work;
its output wakes the thread when it exits. Cancel a running background command by cancelling
the thread or asking the agent to stop it. See
[Background tool execution](/bound/reference/agent-tools/#background-tool-execution) for tool
parameters.

### Find and stop processes

The shell sandbox hides the process table, so `ps`, `pgrep`, and `pkill` inside `boundless_shell` find nothing. Use `boundless_processes` instead: it runs in the client outside the sandbox, lists your processes, and can stop one that a command from this session started. It is not available on Windows; use `Get-Process` and `Stop-Process` through `boundless_shell` on a PowerShell satellite. See [Agent tools](/bound/reference/agent-tools/#boundless-client-tools) for its parameters.

### Shell command complexity

`boundless_shell` rejects compound scripts in every shell so the agent uses the dedicated file, search, and process tools instead. A command is rejected when it runs more than three simple commands across pipelines, lists, and substitutions, or contains a loop, a conditional, a `case` or `switch` statement, a function definition, a heredoc or here-string, or a nested command substitution. On a Command Prompt satellite, a label, `goto`, or `call :label` is also rejected. A script passed to another shell as one string (`bash -c`, `sh -c`, `zsh -c`, `pwsh -Command`, `powershell -Command`, `Invoke-Expression`, `cmd /c`) is held to the same limits, and an inline interpreter program (`python3 -c`, `node -e`, `bun -e`, `perl -e`, `ruby -e`) longer than 400 characters is rejected. The rejection names the tool for what the command was doing (for example `boundless_write` for a `cat > file` heredoc, `boundless_edit` for `sed -i` or a patch script, `boundless_search` for a `grep` pipeline) and counts repeat rejections in the session. A command that does not parse cleanly runs unchecked.

Bash and PowerShell commands are parsed with tree-sitter grammars. Command Prompt commands are parsed by a small parser built into Bound, which covers `&`, `&&`, `|`, `||`, parenthesised groups, `if`, `for`, labels, redirection, quoting, `^` escapes, and variable expansion. A Command Prompt line outside that grammar, or one with a line break, runs unchecked.

This check shapes how the agent uses the tools. It is not a security boundary; the sandbox is.

### Resume or cancel MCP tasks

A local MCP server that supports MCP tasks can keep a tool call running after the turn ends or `boundless` exits. `boundless` records each such task in `~/.bound/less/mcp-tasks.json`. Ask the agent to use `boundless_mcp_tasks` to list recorded tasks, wait for a task's result, or cancel it once the server is running again. See [Agent tools](/bound/reference/agent-tools/#boundless-client-tools) for its parameters.

For details about host-tool trust boundaries and shell write confinement, read
[Security, sandboxes, and filesystems](/bound/concepts/security-boundaries/).

## Hide host credentials with the strict profile

Set `sandbox.profile` to `"strict"` in `~/.bound/less/config.json` to block sandboxed shell commands and `boundless` file, search, copy, and code-intelligence tools from reading or writing Bound's key files (`vault.key`, `host.ml-dsa-87.key`, and `host.psk` under `~/bound/data` and `~/.bound/data`), common host credential stores, and shell history files. If your daemon uses a custom `--data-dir`, add its key files to `denyRead` as well:

```json
{
  "sandbox": {
    "profile": "strict",
    "denyRead": ["~/.config/my-cli"]
  }
}
```

Run `/sandbox` in a session to confirm the active profile and denied path list. See [Sandbox configuration](/bound/reference/boundless/#sandbox-configuration) for the full list of protected paths and options.

## Override the sandbox for one thread

The sandbox default comes from the `sandbox` key in `~/.bound/less/config.json`. Use the `/sandbox` command to change it for the current thread when a task needs looser confinement, for example when working on the sandbox code itself.

- `/sandbox` reports the thread's effective mode, writable paths, active profile, and any denied read paths.
- `/sandbox off` runs this thread's commands unsandboxed and lets `boundless_write`, `boundless_edit`, and `boundless_copy` write outside the working directory. This removes write confinement, read-only protection on `.git/config` and `.git/hooks`, and any `strict` or `denyRead` read restrictions.
- `/sandbox allow <path>` keeps the sandbox on and grants one more writable path for this thread, for shell commands and the file tools alike. Repeat to add several. The path must exist.
- `/sandbox on` clears the override and returns to the configured default.

The override applies only to the current thread and lasts until a thread switch, `/clear`, or a restart of `boundless`, including the automatic restart after a daemon upgrade. It is never restored on restart. When `boundless` starts on a thread whose previous session had an override, a banner says it was reset and gives the command to set it again. The status line marks a thread whose sandbox is off or loosened.

The override is reachable only from `/sandbox` typed in the client. The agent cannot change its own confinement.

### Deploying without `/sandbox off`

A routine deploy runs from a sandboxed session. The shell builds; the agent's `daemon` tool does everything that writes the daemon's data directory, install directory, or service unit, because the daemon runs it outside the sandbox:

- Build in the shell with `bun run build`.
- Install the build and restart onto it with the `daemon` tool's `rollover` and the build path.
- Change operational variables such as `BOUND_MEMORY_LOG_MS` with `service_env`.
- Rewrite the launchd plist or systemd user unit and replace a stale supervisor with `service_reinstall`. It refuses to point the service at an older build than the one it runs.
- Set, resume, or clear a cluster rollout with `rollout_set`, `rollout_resume`, or `rollout_clear` while cluster dev-mode is on, or from the web UI under **Network > Rollout**. `boundctl rollout set` in the sandboxed shell fails on the read-only database and says so.

These steps still need a terminal outside the sandbox: adding secrets or other variables with `bound service install --env`, moving the binary or config directory (`bound service install --force`), and any Windows service change, which needs an elevated terminal. See [Restart and roll over from an agent session](/bound/operations/run-as-service/#restart-and-roll-over-from-an-agent-session).

## Add attachments

Attach several files to one message before sending it. Paste an image into the composer to stage it as an attachment. On macOS, `boundless` reads images through `pngpaste` or `osascript`; on Linux it uses `wl-paste` or `xclip`; on Windows it uses PowerShell. Install a reader appropriate to your platform when pasting an image.

Press Escape while the input is empty to clear every staged attachment.

## Follow replies and auxiliary work

Replies, reasoning, tool calls, and auxiliary agent invocations stream live in the terminal. For status indicators and how large output is handled, see [Status and tool output](/bound/reference/boundless/#status-and-tool-output).

When the agent shows inline media with a reply, `boundless` draws stored PNG images in the terminal and renders other image formats, remote URLs, video, and audio as clickable terminal links.

## Resume an existing thread

Pass the full thread ID shown in the status area:

```bash
boundless --attach <thread-id>
```

Replace `<thread-id>` with the target thread. This starts a new live client
session attached to that thread.

While the thread's current session is running a tool call, a new attach from the same directory name waits for that call to finish before it takes over the thread's tools, so the running call is never cancelled.

### Watch a thread without taking it over

To follow a thread that another `boundless` session is driving, attach as an observer:

```bash
boundless --attach <thread-id> --observe
```

An observer shows the thread live and can send messages, but it never runs the thread's tools and never takes the thread from the session that does. It also takes no thread lock, so it can run next to that session from the same directory. `--observe` requires `--attach`.

If another session takes over the thread, `boundless` shows a banner. Sending a message, or picking the thread again in `/attach`, takes it back.

## Follow Yard execution

Running `yard` workflows display live progress in the terminal as effects execute and record their program, input, and result on completion. Press `Ctrl+O` (or click a Yard card) to open the inspector and examine runs and auxiliary agents; see [Fullscreen layout](/bound/reference/boundless/#fullscreen-layout).

## Serve unattended threads from a workspace

A scheduled task, webhook wakeup, or heartbeat thread has no terminal attached, so it normally gets no `boundless_*` tools. A headless workspace session serves those tools for every thread bound to it:

```bash
boundless --workspace ~/src/bound
```

The command registers the workspace under the repository directory's name (`bound` here; override with `--workspace-name`) and runs until `Ctrl+C` or `SIGTERM`. It renders no terminal UI.

Bind a thread to the workspace by scheduling a task with the `task` tool's `workspace` parameter:

```text
task action=schedule delay=now workspace=bound task_description="Run git status and bun test packages/core"
```

`workspace` takes `name` (any host serving that name) or `name@host` (only the session on that host). The loop can run on a different host than the workspace. Every firing of the task gets the workspace session's `boundless_*` tools from its first turn; when the loop runs on another host, its tool calls relay to the workspace host.

The schedule result reports whether a workspace session currently serves the workspace. A firing that no live session serves fails without running, with an error naming the workspace, and retries or reschedules like any failed task.

Each bound thread gets its own git worktree at `<repo>/.worktrees/ws-<thread-id>`, so concurrent threads on one workspace never see each other's uncommitted changes. Set `--worktree-dir` to keep worktrees elsewhere, and add `.worktrees/` to the repository's `.gitignore`. The sandbox policy matches the terminal client, with writes confined to the thread's worktree and temporary directories.

Worktrees are removed when the thread is deleted or its binding goes away, and after `--idle-ttl` without a tool call (default 24 hours). A worktree with uncommitted changes is kept past the idle timeout. An interactive `boundless --attach` to a bound thread takes precedence until it detaches.

When the Bound daemon comes back on a different build, for example after `bound service upgrade` or a staged rollout, the workspace session restarts itself onto the installed `boundless` with the same `--workspace` flags, so its tools match the upgraded daemon. It first lets every running tool call finish and send its result, and waits until the installed binary reports the daemon's new version and commit (up to 3 minutes); if it never does, the session logs a `workspace_worker_upgrade_binary_stale` warning and keeps serving on its current build. The restart replaces the process in place on macOS and Linux; on Windows, the first `boundless --workspace` process stays as a small supervisor that starts each new build, so restarts never pile up processes. Keep the `boundless` binary beside `bound` so `bound service upgrade` replaces it too.

## Connect an ACP editor

To use `boundless` from an Agent Client Protocol (ACP) editor instead of the terminal UI,
follow [Connect an ACP editor](/bound/interfaces/acp-editor/).

## Windows sandbox troubleshooting

### Git fails inside the Windows sandbox

Git for Windows needs access to a few host objects that AppContainer processes can't open by default, so Git can fail with `could not open '/dev/null'` or `Unable to read current working directory`. A workspace on a drive other than the system drive also needs its drive root opened to the sandbox, or Node and Biome fail with `EPERM: operation not permitted, lstat 'P:\'`. Run this once from an elevated terminal:

```powershell
boundless --setup-sandbox
```

It installs the lowbox helper and applies the required grants, including read-attributes access on the root of every fixed drive, and re-applies them after each reboot. The drive-root grant doesn't let the sandbox list the drive. Run it again after adding a drive. `boundless --uninstall-sandbox-setup` removes the helper and boot task; grants already applied stay in place.

When a grant is missing, `boundless` logs a warning naming it, such as `lowbox sandbox is missing host grants (device:MountPointManager)`. Run `bound-lowbox.exe check-host` to print the state of every host grant. `bound-lowbox.exe revoke-grants` removes the ACL changes the sandbox made.

The first shell command on a new host can take several minutes while the sandbox sets file permissions on the workspace, temporary, `PATH`, and toolchain-cache directories; later commands skip that work. When it takes longer than 10 seconds, the result starts with a `[sandbox] Preparing the sandbox took …` note. If the command times out or is cancelled during that setup, the tool returns straight away and says the command did not start. Setup keeps running in the background, so run the command again once it finishes, or pass a longer `timeout`.

Git hooks that start with `#!/bin/sh` or `#!/bin/bash` run under a small built-in POSIX shell. A hook that uses syntax it doesn't support prints `syntax error ...` and fails, so Git aborts the commit.

### Push and fetch over HTTPS from the Windows sandbox

Git inside the AppContainer can't read Windows Credential Manager, so `boundless` brokers credentials from the host. `git push` and `git fetch` over `https://` work for hosts named by the workspace's remotes. Requests for other hosts, or over `http://`, get no credentials and fail without a prompt. SSH remotes are not brokered, and with `sandbox.network: "blocked"` the push still has no network.

### Toolchains, caches, and strict mode on Windows

AppContainer processes cannot read user-profile directories by default, so `boundless` grants read-only access to existing user-profile `PATH` entries and standard toolchain cache subdirectories (.NET and NuGet, Cargo and Rustup, Go, Bun/npm/pnpm/Yarn, Gradle and Maven, pip and uv) while keeping credential-bearing parent folders inaccessible.

For builds that need additional read-only SDKs, caches, or custom environment variables, set `sandbox.readPaths` and `sandbox.env` in `~/.bound/less/config.json`:

```json
{
  "sandbox": {
    "readPaths": ["C:\\sdks\\custom-toolchain", "~/.cache/my-tool"],
    "env": {
      "MY_SDK_HOME": "C:\\sdks\\custom-toolchain"
    }
  }
}
```

For .NET, MSBuild, and NuGet builds, Windows lowbox commands redirect CLI and NuGet scratch caches into the system temporary directory and set `MSBUILDDISABLENODEREUSE=1` and `UseSharedCompilation=false` when unset, preventing MSBuild node reuse and the Roslyn compiler server from hanging on named pipes that AppContainer blocks. Host environment values take precedence over these defaults, and `sandbox.env` overrides both.

When `sandbox.profile` is `"strict"` or `sandbox.denyRead` is configured, the Windows lowbox enforces denial at the OS level by applying a protected DACL without AppContainer allow entries to each existing denied target, even if it sits inside a granted writable root. Run `bound-lowbox.exe revoke-grants` to restore the original DACLs. See [Sandbox configuration](/bound/reference/boundless/#sandbox-configuration) for the full cache list and environment defaults.

### Windows sandbox is unavailable

On Windows, `boundless` requires unprivileged AppContainer profile creation. If host policy
blocks it, the default `sandbox.onUnavailable: "error"` refuses shell commands. Restore
unprivileged profile creation, or set `sandbox.onUnavailable` to `"passthrough"` in
`~/.bound/less/config.json` to run commands unsandboxed (the tool reports `ran UNSANDBOXED`).

Before each command the helper reclaims journals whose recorded owner, watcher, and sandboxed process have all exited. A `LOWBOX_STALE_AUTHORITY_*` warning names a journal the helper left in place, with the owner and watcher status. If it reports a live sibling session or a live watcher, let that session finish. If it reports a dead owner or cannot verify the owner, keep the journal path and process details from the client log for troubleshooting. Don't delete the journal by hand: the owner status alone doesn't show whether the watcher or its job has finished. `LOWBOX_STALE_AUTHORITY_UNRECOVERED` names a journal the helper could not read or reclaim; the command still runs under a fresh profile.

## Related concepts

- [System model](/bound/concepts/system-model/)
- [Agent loop and work lifecycle](/bound/concepts/agent-system/)
- [Security, sandboxes, and filesystems](/bound/concepts/security-boundaries/)

For concise option lookup, see the
[`boundless` client reference](/bound/reference/boundless/) and the
[`boundless` CLI entry](/bound/operations/cli/#boundless).
