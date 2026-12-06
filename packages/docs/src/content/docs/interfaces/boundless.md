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

The shell sandbox denies `ps`, `pgrep`, and `pkill` their process-table reads, so a teardown
that scans for a process inside `boundless_bash` finds nothing. `boundless_processes` runs in the
`boundless` client outside the sandbox and covers that case:

- `action: "list"` (the default) returns the current user's processes with `pid`, `ppid`,
  `pgid`, `uid`, `elapsed`, `command`, `args`, and `is_session_descendant`. Narrow the list with
  `name` (an exact executable name), `pattern` (a regular expression over the command line, or a
  literal substring when the pattern isn't a valid expression), or `descendants_only`.
- `action: "kill"` sends `SIGTERM`, `SIGKILL`, or `SIGINT` to one `pid`. It refuses any process
  that is not a descendant of a command this session's shell tool started, and any pid whose
  process group or start time changed since the session saw it, because the operating system
  reused that pid.

A server started with `bun run dev &` in one shell call stays a session descendant after that
call returns, so a later call can find it with `pattern` and stop it with `kill`. On Windows the
tool returns an unsupported error; use `Get-Process` and `Stop-Process` from the PowerShell tool.

For details about host-tool trust boundaries and shell write confinement, read
[Security boundaries](/bound/concepts/security-boundaries/) and
[Sandbox and filesystems](/bound/concepts/sandbox/).

## Override the sandbox for one thread

The sandbox default comes from the `sandbox` key in `~/.bound/less/config.json`. Use the `/sandbox` command to change it for the current thread when a task needs looser confinement, for example when working on the sandbox code itself.

- `/sandbox` reports the thread's effective mode and writable paths.
- `/sandbox off` runs this thread's commands unsandboxed and lets `boundless_write`, `boundless_edit`, and `boundless_copy` write outside the working directory. This removes write confinement entirely, including the read-only protection on `.git/config` and `.git/hooks`.
- `/sandbox allow <path>` keeps the sandbox on and grants one more writable path for this thread, for shell commands and the file tools alike. Repeat to add several. The path must exist; a missing path is rejected.
- `/sandbox on` clears the override and returns to the configured default.

The change takes effect on the next tool call; the tool set is not rebuilt. The override applies only to the current thread and only in memory: `/attach` to another thread uses that thread's override (none by default), `/clear` starts a new thread with none, and restarting `boundless` resets every override. A status-line indicator marks a thread whose sandbox is off or loosened for as long as the override lasts. Each change also prints a short confirmation that clears on the next message, on a thread switch, or after a few seconds.

The override is reachable only from `/sandbox` typed in the client. The agent cannot change its own confinement.

On a host where the sandbox cannot run, `/sandbox` reports the passthrough state and `/sandbox allow` explains that an extra writable path has no effect until the sandbox can confine commands.

## Add attachments

Attach several files to one message before sending it. Paste an image into the composer to stage it as an attachment. On macOS, `boundless` reads images through `pngpaste` or `osascript`; on Linux it uses `wl-paste` or `xclip`; on Windows it uses PowerShell. Install a reader appropriate to your platform when pasting an image.

Press Escape while the input is empty to clear every staged attachment.

## Watch tool calls, replies, and auxiliary work

While the model writes a tool call's arguments, the live area shows a spinner with the tool name and up to four `key: value` argument lines, each trimmed to its newest text. The preview becomes the running tool card when the call dispatches to this terminal, and clears when the tool call is saved or the turn ends.

The agent's reply renders as the model writes it, as in the web UI. Reasoning shows as a dim `∴ thinking` block, and the reply text renders as Markdown under the agent header. Both clear when the saved assistant message arrives or the thread goes idle. In the default layout the preview keeps its newest lines and stays within the terminal height, with a `… N earlier lines streaming` row marking the cut. The fullscreen layout streams the whole reply at the end of the transcript.

Foreground and background auxiliary invocations show a live running card while this terminal
client is connected. Clients connecting after an invocation starts see the completed result once
it lands.

User-role messages carry their sender in the header: the display name stamped when the message
was sent, else the thread owner's display name, else `you`. In an attached auxiliary
child thread, the main agent's dispatched instructions carry the main agent's name rather than an
operator name: the name recorded when the errand was sent, else the main agent's current name,
else `agent`.

Agent headers follow the thread. In an auxiliary child thread they show the auxiliary agent's
name; in any other thread they show the main agent's name set with
[`boundctl set-agent-name`](/bound/operations/cli/#boundctl-set-agent-name), or `agent`
when no name is set. The names refresh on the same 15-second poll as the terminal title.

For the status row and tool output indicators, see
[Status and tool output](/bound/reference/boundless/#status-and-tool-output).

## Resume an existing thread

Pass the full thread ID shown in the status area:

```bash
boundless --attach <thread-id>
```

Replace `<thread-id>` with the target thread. This starts a new live client
session attached to that thread.

## Follow Yard execution

A running `yard` call renders as an inline card with a live execution view built from the run's
lifecycle events. Effects that ran concurrently group under a `∥ parallel ×N` row. Sequential
effects get one row each, and a nested `yard()` run indents beneath its effect. Each effect row
shows a status glyph, an `aux · <name>`, `infer · <model>`, or tool label, its duration, and a
one-line outcome: the error on failure, otherwise the summary or the start of the result. The
header counts effects by status. When the run finishes, the card moves into terminal scrollback
alongside its program, input, and result.

With `--fullscreen`, running cards render at the position where the run started instead of below
the transcript. The fullscreen inspector for Yard runs and aux agents is described in
[Fullscreen layout](/bound/reference/boundless/#fullscreen-layout).

## Serve unattended threads from a workspace

A scheduled task, webhook wakeup, or heartbeat thread has no terminal attached, so it normally gets
no `boundless_*` tools. A headless workspace session serves those tools for every thread bound to
it:

```bash
boundless --workspace ~/src/bound
```

The command connects to the Bound server, registers the workspace under the repository directory's
name (`bound` here; override with `--workspace-name`), and runs until `Ctrl+C` or `SIGTERM`. It
renders no terminal UI and attaches to no thread of its own.

Bind a thread to the workspace by scheduling a task with the `task` tool's `workspace` parameter.
Each firing binds the task's thread to that workspace:

```text
task action=schedule delay=now workspace=bound task_description="Run git status and bun test packages/core"
```

`workspace` takes `name` (any host serving that name) or `name@host` (only the session on the host
whose name is `host`), so one thread can run macOS and Windows commands by binding to each host's
workspace in turn. A loop running on another host reaches the workspace through the same client-tool
relay an interactive session uses. Each registered workspace advertises its tools and host to the
whole cluster, so a task that fires on one host and binds a workspace on another has the
`boundless_*` tools on its first turn.

Each bound thread gets its own linked git worktree, `<repo>/.worktrees/ws-<thread-id>`, created with
`git worktree add --detach` at the repository's `HEAD` on the thread's first tool call. Every tool
call for that thread runs with that worktree as its working directory, so two concurrent threads on
one workspace never see each other's uncommitted changes. Set `--worktree-dir` to keep the worktrees
somewhere else; add `.worktrees/` to the repository's `.gitignore` if it isn't there.

The tool set and sandbox policy match the terminal client: writes are confined to the thread's
worktree and temporary directories, `.git/config` and `.git/hooks` stay read-only, the database
guard applies, results are capped at 256 KiB, and auxiliary threads queue behind the per-session
in-flight cap.

Worktrees are removed:

- When the thread's workspace binding goes away, or the thread is deleted. Uncommitted changes in
  that worktree are discarded.
- After `--idle-ttl` without a tool call (default 24 hours; accepts milliseconds, `6h`, or
  `PT6H`). A worktree that still holds uncommitted changes is kept and checked again after another
  idle period.

Stopping the worker leaves worktrees on disk; a restarted worker reuses them. The server drops the
workspace session when the worker disconnects, and a tool call that was in flight fails with the
usual lost-client-session error. An interactive `boundless` attach to a bound thread takes
precedence over the workspace; the workspace resumes serving the thread once that terminal
detaches.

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

Git for Windows needs a few host objects that refuse AppContainer processes by default. Git opens
`NUL` at startup (`could not open '/dev/null'`); Windows 11 26H2 client builds already grant the
all-application-packages group access to `NUL`, Windows Server 2022 does not. Git for Windows resolves its
working directory through the mount manager (`Unable to read current working directory`), which
needs `FX` (`FILE_GENERIC_EXECUTE`, the mask Everyone already holds) on `\\.\MountPointManager`.
Path resolution under `C:\Users\<you>` also needs list/traverse on `<SystemDrive>:\` and
`<SystemDrive>:\Users`, which TrustedInstaller and SYSTEM own. The mount manager and both
directories need setup on every Windows edition, and only an elevated token can add the ACEs.

Run this once from an elevated terminal:

```powershell
boundless --setup-sandbox
```

It copies the lowbox helper to `%ProgramFiles%\bound`, applies the device grants and one
non-inheritable traverse ACE on `<SystemDrive>:\` and `<SystemDrive>:\Users`, and registers the
`BoundLowboxHostSetup` boot task, which re-applies the device grants as SYSTEM after each reboot
(the directory ACEs persist on disk). `boundless --uninstall-sandbox-setup` removes the task and
the helper copy; grants already applied stay in place.

The helper also grants traverse-only access (no listing) to every ancestor directory of the
writable roots. Writable roots, ancestors, and the read-only `.git` protections keep their ACLs
after each command, so later commands start without ACL work; `bound-lowbox.exe revoke-grants`
restores the original ACLs. An ancestor your account cannot
change and that `setup-host` has not granted is reported as missing.

Toolchains listed on `PATH` outside the system trees (bun, cargo, npm globals, nvm-windows
node, `C:\hostedtoolcache`, Chocolatey shims), including junction and symlink targets such as
`C:\Program Files\nodejs` or `~\.bun\bin\bun.exe`, and your global Git config files are
granted read access once and stay granted, so later commands start without ACL work. Run
`bound-lowbox.exe revoke-grants` to remove those grants. PowerShell runs with `-NoProfile`.

Git hooks that start with `#!/bin/sh`, `#!/usr/bin/env sh`, or `#!/bin/bash` run under a POSIX
`sh` and `env` subset built into the lowbox helper, because MSYS `sh.exe` cannot start inside an
AppContainer. The subset covers variables and parameter expansion, command substitution, pipes,
redirections, `if`/`for`/`while`/`case`, functions, `set -euxo pipefail`, `test`/`[`, and
arithmetic, plus built-in `cat`, `grep`, `sed`, `head`, `tail`, `wc`, `tr`, `mkdir`, `rm`, and
`uname`. Other commands run from `PATH` (for example `git` or `bun`). A construct the subset
does not parse prints `syntax error ...` on stderr and exits non-zero, so the hook fails and Git
aborts the commit rather than skipping it.

When a grant is missing, `boundless` logs one warning per session naming it, for example
`lowbox sandbox is missing host grants (device:MountPointManager)`. Run
`bound-lowbox.exe check-host` to print the state of all four host grants without changing anything.

### Push and fetch over HTTPS from the Windows sandbox

Git inside the AppContainer cannot read Windows Credential Manager, so `boundless` brokers
credentials from the host. `git push` and `git fetch` over `https://` work for hosts named by
this workspace's remotes (`remote.*.url`, `remote.*.pushurl`, after `url.*.insteadOf` and
`pushInsteadOf` rewrites). The broker answers `get` only: `git credential approve` and `reject`
succeed inside the sandbox without touching the host store, and a request for any other host,
or for `http://`, gets no credentials and fails without a prompt.

Inside the sandbox, the broker helper replaces any configured `credential.helper` settings.
SSH remotes are not brokered. Sandbox network access is unchanged: with
`sandbox.network: "blocked"` the push itself still has no network.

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
