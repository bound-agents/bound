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

By default, the client connects to `http://localhost:3001` and creates a thread for the
current working directory. The client session is the live connection; the thread is the
conversation that can be resumed later. To use another server, see
[Connect to another server](/bound/reference/boundless/#connect-to-another-server).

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

`boundless_find_symbol` and `boundless_ast_query` answer structural questions that a regex search
answers poorly. `boundless_find_symbol` separates a symbol's definitions from its references.
`boundless_ast_query` matches presets such as `functions` or `imports`, node types, or tree-sitter
S-expressions. Both return `path:line:hash:kind:preview` hits whose `line:hash` anchor feeds
`boundless_edit` directly. See [Code-intelligence tools](/bound/reference/agent-tools/#code-intelligence-tools).

:::danger[Filesystem access]
Read access follows the operating-system permissions of the `boundless` process. Writes and shell
commands are confined to the working directory and temporary directories by the platform sandbox
(seatbelt on macOS, bubblewrap on Linux, and an AppContainer lowbox on Windows). `.git/config`
and `.git/hooks` stay read-only, and direct writes to Bound's system database are blocked. Start
`boundless` in a directory whose contents are appropriate for the thread to access.
:::

With the network open, sandboxed commands can resolve hostnames and verify TLS certificates
against the system trust store, so Go-based CLIs such as `gh` and `kubectl` work on macOS as
well as tools like `curl` that read a CA bundle file.

### Run a command in the background

Pass `background: true` to `boundless_bash` to start a long command, such as a test suite or a
build, without blocking the thread. The call returns a placeholder with a background execution
id, and the command's output replaces it and wakes the thread when the command exits. The
status row counts the command as background work until then. Cancel it with the `cancel`
tool's `background_id`, or by cancelling the thread. See
[Background tool execution](/bound/reference/agent-tools/#background-tool-execution).

### Find and stop processes

The shell sandbox hides the process table, so `ps`, `pgrep`, and `pkill` inside `boundless_bash` find nothing. Use `boundless_processes` instead: it runs in the client outside the sandbox, lists your processes, and can stop one that a command from this session started. It is not available on Windows; use `Get-Process` and `Stop-Process` from the PowerShell tool. See [Agent tools](/bound/reference/agent-tools/#boundless-client-tools) for its parameters.

For details about host-tool trust boundaries and shell write confinement, read
[Security boundaries](/bound/concepts/security-boundaries/) and
[Sandbox and filesystems](/bound/concepts/sandbox/).

## Override the sandbox for one thread

The sandbox default comes from the `sandbox` key in `~/.bound/less/config.json`. Use the `/sandbox` command to change it for the current thread when a task needs looser confinement, for example when working on the sandbox code itself.

- `/sandbox` reports the thread's effective mode and writable paths.
- `/sandbox off` runs this thread's commands unsandboxed and lets `boundless_write`, `boundless_edit`, and `boundless_copy` write outside the working directory. This removes write confinement entirely, including the read-only protection on `.git/config` and `.git/hooks`.
- `/sandbox allow <path>` keeps the sandbox on and grants one more writable path for this thread, for shell commands and the file tools alike. Repeat to add several. The path must exist.
- `/sandbox on` clears the override and returns to the configured default.

The override applies only to the current thread and lasts until a thread switch, `/clear`, or a restart of `boundless`. The status line marks a thread whose sandbox is off or loosened.

The override is reachable only from `/sandbox` typed in the client. The agent cannot change its own confinement.

On a host where the sandbox cannot run, `/sandbox` reports the passthrough state and `/sandbox allow` explains that an extra writable path has no effect until the sandbox can confine commands.

## Add attachments

Attach several files to one message before sending it. Paste an image into the composer to stage it as an attachment. On macOS, `boundless` reads images through `pngpaste` or `osascript`; on Linux it uses `wl-paste` or `xclip`; on Windows it uses PowerShell. Install a reader appropriate to your platform when pasting an image.

Press Escape while the input is empty to clear every staged attachment.

## Follow replies and auxiliary work

Replies, reasoning, and tool calls stream into the terminal as the model writes them. Foreground and background auxiliary invocations show a live card while the client is connected. A client that connects after an invocation starts sees the completed result once it lands. For the status row and tool output indicators, see [Status and tool output](/bound/reference/boundless/#status-and-tool-output).

## Resume an existing thread

Pass the full thread ID shown in the status area:

```bash
boundless --attach <thread-id>
```

Replace `<thread-id>` with the target thread. This starts a new live client
session attached to that thread.

## Follow Yard execution

A running `yard` call shows live progress in the terminal as an inline card: each effect's status, target, and duration, with concurrent effects grouped. When the run finishes, the card moves into scrollback with its program, input, and result. With `--fullscreen`, press `Ctrl+O` or click a card to inspect runs and aux agents; see [Fullscreen layout](/bound/reference/boundless/#fullscreen-layout).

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

`workspace` takes `name` (any host serving that name) or `name@host` (only the session on that host). The loop can run on a different host than the workspace.

Each bound thread gets its own git worktree at `<repo>/.worktrees/ws-<thread-id>`, so concurrent threads on one workspace never see each other's uncommitted changes. Set `--worktree-dir` to keep worktrees elsewhere, and add `.worktrees/` to the repository's `.gitignore`. The sandbox policy matches the terminal client, with writes confined to the thread's worktree and temporary directories.

Worktrees are removed when the thread is deleted or its binding goes away, and after `--idle-ttl` without a tool call (default 24 hours). A worktree with uncommitted changes is kept past the idle timeout. An interactive `boundless --attach` to a bound thread takes precedence until it detaches.

## Connect an ACP editor

To use `boundless` from an Agent Client Protocol (ACP) editor instead of the terminal UI,
follow [Connect an ACP editor](/bound/interfaces/acp-editor/).

## Troubleshoot the client

### The client doesn't connect

Confirm that the Bound server is running. If it isn't at `http://localhost:3001`, pass its
web-server URL with `--url` or set the server URL in `~/.bound/less/config.json`. See the
[client reference](/bound/reference/boundless/) for both options.

### An attached thread isn't the expected thread

Copy the full thread ID from the status area and pass that value to `--attach`.

### Git fails inside the Windows sandbox

Git for Windows needs access to a few host objects that AppContainer processes can't open by default, so Git can fail with `could not open '/dev/null'` or `Unable to read current working directory`. Run this once from an elevated terminal:

```powershell
boundless --setup-sandbox
```

It installs the lowbox helper and applies the required grants, and re-applies them after each reboot. `boundless --uninstall-sandbox-setup` removes the helper and boot task; grants already applied stay in place.

When a grant is missing, `boundless` logs a warning naming it, such as `lowbox sandbox is missing host grants (device:MountPointManager)`. Run `bound-lowbox.exe check-host` to print the state of every host grant. `bound-lowbox.exe revoke-grants` removes the ACL changes the sandbox made.

Git hooks that start with `#!/bin/sh` or `#!/bin/bash` run under a small built-in POSIX shell. A hook that uses syntax it doesn't support prints `syntax error ...` and fails, so Git aborts the commit.

### Push and fetch over HTTPS from the Windows sandbox

Git inside the AppContainer can't read Windows Credential Manager, so `boundless` brokers credentials from the host. `git push` and `git fetch` over `https://` work for hosts named by the workspace's remotes. Requests for other hosts, or over `http://`, get no credentials and fail without a prompt. SSH remotes are not brokered, and with `sandbox.network: "blocked"` the push still has no network.

### Windows sandbox is unavailable

On Windows, `boundless` requires unprivileged AppContainer profile creation. If host policy
blocks it, the default `sandbox.onUnavailable: "error"` refuses shell commands. Restore
unprivileged profile creation, or set `sandbox.onUnavailable` to `"passthrough"` in
`~/.bound/less/config.json` to run commands unsandboxed (the tool reports `ran UNSANDBOXED`).

## Related concepts

- [System model](/bound/concepts/system-model/)
- [Work lifecycle](/bound/concepts/work-lifecycle/)
- [Security boundaries](/bound/concepts/security-boundaries/)
- [Sandbox and filesystems](/bound/concepts/sandbox/)

For concise option lookup, see the
[`boundless` client reference](/bound/reference/boundless/) and the
[`boundless` CLI entry](/bound/operations/cli/#boundless).
