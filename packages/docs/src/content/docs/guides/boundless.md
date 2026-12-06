---
title: Use the boundless terminal client
description: Connect a terminal workspace to Bound and use local file, shell, and MCP tools.
---

Use the `boundless` terminal client to connect your current working directory to a Bound
thread and make host-side file and shell tools available to that thread.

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
conversation that can be resumed later.

## 3. Verify the live session

Check the status area for the connection state, thread ID, selected model, MCP server count,
and working directory. Send a message in the terminal UI and confirm that the thread
responds.

Copy the full thread ID to resume this thread later.

Type `/help` for the command list. An unknown command suggests the closest match. `/model <name>` accepts a model ID or display name, case-insensitively; an unknown name shows an error and leaves the current model in place. If the connection drops, the input box stays editable and keeps your draft. Enter refuses to send until the connection returns.

Press Esc or Ctrl-C once to close a picker. While a turn is running, Ctrl-C cancels it. Pressing Ctrl-C twice within two seconds exits.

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

The sandbox default comes from the `sandbox` key in `~/.bound/less/config.json`. Use the `/sandbox` command to change it for the current thread when a task needs looser confinement — for example, working on the sandbox code itself.

- `/sandbox` — report the thread's effective mode and writable paths.
- `/sandbox off` — run this thread's commands unsandboxed and let `boundless_write`, `boundless_edit`, and `boundless_copy` write outside the working directory. This removes write confinement entirely, including the read-only protection on `.git/config` and `.git/hooks`.
- `/sandbox allow <path>` — keep the sandbox on and grant one more writable path for this thread, for shell commands and the file tools alike. Repeat to add several. The path must exist; a missing path is rejected.
- `/sandbox on` — clear the override and return to the configured default.

The change takes effect on the next tool call; the tool set is not rebuilt. The override applies only to the current thread and only in memory: `/attach` to another thread uses that thread's override (none by default), `/clear` starts a new thread with none, and restarting `boundless` resets every override. A status-line indicator marks a thread whose sandbox is off or loosened for as long as the override lasts. Each change also prints a short confirmation that clears on your next message, on a thread switch, or after a few seconds.

The override is reachable only from `/sandbox` typed in the client. The agent cannot change its own confinement.

On a host where the sandbox cannot run, `/sandbox` reports the passthrough state and `/sandbox allow` explains that an extra writable path has no effect until the sandbox can confine commands.

## Add attachments

Attach several files to one message before sending it. Paste an image into the composer to stage it as an attachment. On macOS, `boundless` reads images through `pngpaste` or `osascript`; on Linux it uses `wl-paste` or `xclip`; on Windows it uses PowerShell. Install a reader appropriate to your platform when pasting an image.

Press Escape while the input is empty to clear every staged attachment.

## Watch tool calls stream

While the model writes a tool call's arguments, the live area shows a spinner with the tool name and up to four `key: value` argument lines, each trimmed to its newest text. The preview becomes the running tool card when the call dispatches to this terminal, and clears when the tool call is saved or the turn ends.

## Watch replies stream

The agent's reply renders as the model writes it, as in the web UI. Reasoning shows as a dim `∴ thinking` block, and the reply text renders as Markdown under the agent header. Both clear when the saved assistant message arrives or the thread goes idle. In the default layout the preview keeps its newest lines and stays within the terminal height, with a `… N earlier lines streaming` row marking the cut. The fullscreen layout streams the whole reply at the end of the transcript.

## Watch auxiliary work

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
[`boundctl set-agent-name`](/bound/guides/cli-operations/#boundctl-set-agent-name), or `agent`
when no name is set. The names refresh on the same 15-second poll as the terminal title.

## Connect to another server

Override the configured server URL for the current run:

```bash
boundless --url http://my-server:3001
```

The override isn't persisted. The default URL is `http://localhost:3001`.

## Command-line arguments

```text
boundless [--attach thread-id] [--url url] [--acp] [--fullscreen]
boundless --workspace repo-path [--workspace-name name] [--idle-ttl duration] [--worktree-dir path] [--url url]
```

Each flag takes its value either as the next argument or attached with `=`, so
`boundless --url=http://my-server:3001` matches the example above. A value that starts with
`-` needs the attached form.

`boundless --help` prints the flag list and exits 0 without connecting to a server.

`boundless` has no single-dash short flags. A token such as `-x` fails with
`Error: Unknown flag: -x` and exits 1, as does an unknown long flag such as `--bogus`.

`--fullscreen` opts into the fullscreen layout described in
[Use the fullscreen layout](#use-the-fullscreen-layout). Without it, `boundless` keeps the default
layout.

`--workspace` runs `boundless` headless as a named workspace session instead of opening the
terminal UI. See [Serve unattended threads from a workspace](#serve-unattended-threads-from-a-workspace).

## Use the fullscreen layout

`boundless --fullscreen` switches the terminal to its alternate screen and scrolls the transcript
inside `boundless` instead of in the terminal's own scrollback. The input, status row, and a
one-row activity line stay pinned below the transcript. The turn in progress (the pending message,
streaming tool arguments, and in-flight tool cards) renders at the end of the transcript, so the
viewport keeps its height while a turn streams.

| Action | Keys |
|--------|------|
| Scroll 3 lines | Mouse wheel |
| Scroll 1 line | `Shift+↑` / `Shift+↓` or `Ctrl+↑` / `Ctrl+↓` |
| Scroll one page | `PgUp` / `PgDn` |
| Jump to the top | `Home` or `Alt+g` |
| Jump to the bottom and follow new output | `Ctrl+G`, `End`, or `Alt+Shift+G` |
| Select and copy text | Drag with the left mouse button |
| Copy a link | Click it |
| Jump back to the bottom | Click the `↓ N more lines` row |
| Copy the last agent message | `Alt+y` |
| Search the transcript | `Ctrl+F` |
| Inspect Yard runs and aux agents | `Ctrl+O`, or click a Yard card |

Plain `↑` / `↓` still recall input history, and printable keys still type into the input. While the
view is at the bottom, new output scrolls into view. Scrolling up stops following and shows a
`↓ N more lines` row above the input; clicking that row, returning to the last page, pressing
`Ctrl+G` or `End`, or sending a
message resumes following. A terminal resize re-wraps the transcript and keeps the top line in
place. Once the transcript is taller than the viewport, a one-column scrollbar (`│` track, `┃`
thumb) runs down the right edge; the thumb's length is the visible share of the transcript and its
position is the view's place in it. The transcript wraps one column narrower while the bar shows.

A plain left click (press and release on the same cell, no drag) on a hyperlink copies its target:
OSC 8 links such as file paths copy their `file://` or web URL, and a bare `http://` or `https://`
URL in the text copies as written. The activity line confirms with `Copied link <url>`. Dragging
from a link still selects text.

Running Yard cards render in the transcript at the point where their run started, next to the
`yard` call, and stay there when the run finishes. In fullscreen a card shows the first 8 program
lines and the first 12 lines of its input and result. A `… +N more lines · Ctrl+O to inspect` row
marks each cut.

`Ctrl+O`, or a click on a Yard card, opens the Yard and aux inspector as a floating pane over the
transcript. The transcript stays visible, dimmed, around the pane's border, and the pane takes
keyboard and mouse-wheel input until it closes. Esc steps back one level (detail, then list,
then closed); a plain click anywhere outside the pane closes it in one step, from any level.
The list holds every Yard run on the thread, each run's effects indented beneath it, and every
`aux` invocation from this thread. Each row shows status, duration, and the aux thread ID.
Runs that finished before this terminal attached come from the thread's saved tool calls and
results. Their tool and `infer()` effects are not saved, but you can still open them: a saved Yard
shows its program, input, and result, and a saved aux invocation loads its thread.
Every `aux` effect inside a Yard links to the exact aux thread it ran on, and `Enter` on it opens
that thread. A saved Yard lists its aux effects indented beneath it from the thread IDs its result
recorded. Yards saved before results recorded them match the thread's child threads by time: a
child thread created while the Yard ran lists under it, and any other child thread lists as a
standalone aux invocation. A saved Yard takes its duration and tool and `infer()` counts from the run's recorded usage,
for example `10 tools, 1 infer · 1m 23s`, and omits them when the result recorded none. A saved aux
invocation shows no duration until its thread loads, then the span from the thread's first message
to its last. Aux invocations made outside a Yard are listed after the runs. `Enter` opens the selected
entry in full:

- a Yard run shows the whole highlighted program, input, every effect, result, and summary
- an effect shows its status, timing, error, and output
- an aux invocation also loads the aux thread's messages, starting with its instructions, and
  reloads them every 2 seconds while the run is active. The messages render the same way as the
  main transcript, with Markdown, highlighted code, and tool cards

Lifecycle events never carry an effect's arguments, so the inspector cannot show them for tool
or `infer()` effects. Both the list and the detail scroll with the same right-edge scrollbar as the
transcript. `↑`/`↓` or `j`/`k` move and scroll, `PgUp`/`PgDn` page, `g`/`G` jump to
either end, the mouse wheel scrolls, `n`/`p` step to the next or previous entry, and `Esc` goes
back one level, from detail to the list and then out of the inspector.

Dragging across the transcript highlights the span and copies the underlying raw message text on
release, without inserting line breaks from terminal soft-wrapping and with message gutters,
card borders, and styling removed. The copy goes out as an OSC 52 escape (wrapped for tmux and GNU
screen, which need clipboard passthrough enabled) and through the native clipboard command when
one is present: `pbcopy`, `clip.exe`, `wl-copy`, `xclip`, or `xsel`. The activity line confirms
the character count.

`Ctrl+F` opens a search bar above the input. Typing matches case-insensitively and jumps to the
first match at or below the current view; the bar shows the active match as `N/M`. `Enter` or `↓`
moves to the next match, `Shift+Enter` or `↑` to the previous one. Matches are highlighted, and
the active match uses a different color. `Esc` closes the search and returns typing to the input.

The terminal's own click-and-drag selection still works behind its bypass modifier (`Shift` in most
terminals, `Option` in iTerm2 and Terminal.app).

Images pasted in this session render in place on kitty-protocol terminals (kitty, Ghostty,
Konsole). Each image uploads once and is drawn at its current row while all of its rows are inside
the viewport. It moves as the view scrolls or the terminal re-wraps, and it is removed when any
row leaves the viewport, when another view takes the screen, and on thread switch, `/clear`, or
exit. The reserved rows and the `[image …]` caption stay in the transcript. On iTerm2, WezTerm, and
terminals with no graphics protocol, fullscreen shows the half-block preview (when one exists)
and the caption, and never sends an image escape. On exit, `boundless`
restores the primary screen and prints a short summary: message counts, the last exchange, and the
`boundless --attach <thread-id> --fullscreen` command to resume. The transcript itself stays in
the thread. Use `/inspect`, or reattach, to read it again.

## Resume an existing thread

Pass the full thread ID shown in the status area:

```bash
boundless --attach <thread-id>
```

Replace `<thread-id>` with the target thread. This starts a new live client
session attached to that thread.

## Configuration files

Client configuration lives in `~/.bound/less/`:

| File | Purpose |
| --- | --- |
| `config.js` / `config.json` | Server URL, default model, injected context files, and shell override. The optional JS base is overlaid by writable JSON preferences. |
| `mcp.js` / `mcp.json` | Local MCP servers, separate from the server's `mcp.json`. The optional JS base is overlaid by writable JSON preferences. |

### Context files

On session start, `boundless` loads project instruction files from the working directory into the
thread's system prompt. The default set is `README.md`, `CONTRIBUTING.md`, `AGENTS.md`,
`AGENTS.local.md`, `CLAUDE.md`, and `CLAUDE.local.md`; override it with `contextFiles` in
`config.json`.

`AGENTS.local.md` and `CLAUDE.local.md` are developer-local companions loaded alongside their
repository-scoped base file. When `AGENTS.md` is present, `CLAUDE.md` is skipped (and
`AGENTS.local.md` similarly takes precedence over `CLAUDE.local.md`). Context files are loaded
once at session start.

The git context and context files read at attach are held frozen for the session. Against a
daemon that advertises the `frozen-session-prompt` capability, `boundless` sends those exact
`<git-context>` and `<context-files>` bytes as a separate session-frozen field, and the daemon
places them in the cached system prompt; the surface line, host, working directory, and a
`Git context: (...)` warning for a non-repository directory stay in the per-turn tail. Against an
older daemon that sends no capability frame, `boundless` falls back to the previous combined
addition, with both blocks inline. The capability is negotiated again on every connection, so a
reconnect to a different daemon build never reuses the previous connection's answer. Either way
the blocks appear in the prompt exactly once.

#### Subtree guidance

Instruction files below the working directory reach the agent when it first reads from their
subtree. A successful `boundless_read` (single `file_path` or a `paths` batch) checks each directory
between the read file and the session working directory for `AGENTS.md` (or `CLAUDE.md` when
`AGENTS.md` is absent) and `AGENTS.local.md` (or `CLAUDE.local.md`). Any file not yet delivered this
session is appended to the read result as one trailing `<subtree-context-files>` block, broader
directories first.

- The working directory itself is excluded: its instruction files are already in the system prompt.
- A read outside the working directory never walks the host's ancestor directories.
- Each file is injected at most once per session, and reading an instruction file directly counts
  as delivering it.
- `README.md`, `CONTRIBUTING.md`, and custom `contextFiles` entries are not injected this way.
- `boundless_search`, `boundless_read_structure`, `boundless_find_symbol`, and
  `boundless_ast_query` do not inject guidance. Neither does the
  server-side `bms_read`.

The terminal UI hides the guidance block, so a read's line count and highlighted body describe only
the file that was read.

## Read status and tool output

The status row shows context-window usage (`ctx`), thread and daily spend, and active background
tool count when those values are available. Large shell output is shortened or offloaded before
reaching the transcript, while failed calls retain their diagnostic output.

## Follow Yard execution

A running `yard` call renders as an inline card with a live execution view built from the run's
lifecycle events. Effects that ran concurrently group under a `∥ parallel ×N` row. Sequential
effects get one row each, and a nested `yard()` run indents beneath its effect. Each effect row
shows a status glyph, an `aux · <name>`, `infer · <model>`, or tool label, its duration, and a
one-line outcome: the error on failure, otherwise the summary or the start of the result. The
header counts effects by status. When the run finishes, the card moves into terminal scrollback
alongside its program, input, and result.
With `--fullscreen`, running cards render at the position where the run started instead of below
the transcript.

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
follow [Connect an ACP editor](/bound/guides/acp-editor/).

## Troubleshoot the client

### The client doesn't connect

Confirm that the Bound server is running. If it isn't at `http://localhost:3001`, pass its
web-server URL with `--url` or set the server URL in `~/.bound/less/config.json`.

### An attached thread isn't the expected thread

Copy the full thread ID from the status area and pass that value to `--attach`.

### Git fails inside the Windows sandbox

Git for Windows needs a few host objects that refuse AppContainer processes by default. Git opens
`NUL` at startup (`could not open '/dev/null'`); Windows 11 26H2 client builds already grant ALL
APPLICATION PACKAGES access to `NUL`, Windows Server 2022 does not. Git for Windows resolves its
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
[`boundless` command reference](/bound/guides/cli-operations/#boundless).
