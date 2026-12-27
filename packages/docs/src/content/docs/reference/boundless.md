---
title: boundless client reference
description: Look up boundless command-line flags, slash commands, fullscreen keybindings, configuration files, and status indicators.
---

This page lists the `boundless` terminal client's flags, commands, keybindings, configuration
files, and status indicators. For the getting-started workflow and troubleshooting, see
[Use the boundless terminal client](/bound/interfaces/boundless/).

## Command-line arguments

```text
boundless [--attach thread-id] [--url url] [--acp]
boundless --workspace repo-path [--workspace-name name] [--idle-ttl duration] [--worktree-dir path] [--url url]
```

Each flag takes its value either as the next argument or attached with `=`, so
`boundless --url=http://my-server:3001` matches `boundless --url http://my-server:3001`. A value
that starts with `-` needs the attached form.

`boundless --help` prints the flag list and exits 0 without connecting to a server.

`boundless` has no single-dash short flags. A token such as `-x` fails with
`Error: Unknown flag: -x` and exits 1, as does an unknown long flag such as `--bogus`.

`--url` overrides the configured server URL for the current run without persisting it. The
default URL is `http://localhost:3001`.

`--workspace` runs `boundless` headless as a named workspace session instead of opening the
terminal UI. See
[Serve unattended threads from a workspace](/bound/interfaces/boundless/#serve-unattended-threads-from-a-workspace).

`--acp` runs `boundless` as an Agent Client Protocol agent. See
[Connect an ACP editor](/bound/interfaces/acp-editor/).

For the same options in the CLI overview, see
[`boundless` in the CLI reference](/bound/operations/cli/#boundless).

## Slash commands and keyboard shortcuts

Type `/help` for the command list. An unknown command suggests the closest match. `/model <name>`
accepts a model ID or display name, case-insensitively; an unknown name shows an error and
leaves the current model in place. `/sandbox` overrides sandbox confinement for one thread; see
[Override the sandbox for one thread](/bound/interfaces/boundless/#override-the-sandbox-for-one-thread).

If the connection drops, the input box stays editable and keeps the draft. Enter refuses to
send until the connection returns.

Press Esc or Ctrl-C once to close a picker. While a turn is running, Ctrl-C cancels it.
Pressing Ctrl-C twice within two seconds exits. If a cancel request fails, an error appears and
the client stays open; wait two seconds, then press Ctrl-C to try again.

## Fullscreen layout

`boundless` runs in fullscreen mode on the terminal's alternate screen and scrolls the transcript inside the client using the mouse wheel or keyboard shortcuts. The input, status row, and an activity line stay pinned below the transcript.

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
| Open full reasoning, a shortened tool result, or a `query` result | Click its card, or press `Alt+i` for the newest inspectable card |

When the model returns visible reasoning, the `∴ thinking` card shows its line count and up to four rows from the end. Once the message appears in the transcript, click a thinking card marked `inspect` to read the full reasoning. The pane is not available while the card is streaming.

The query inspector shows stored BLOBs as a byte count and full hexadecimal value. It does not rerun the query.

Plain `↑` / `↓` still recall input history, and printable keys still type into the input. Scrolling up stops following new output; a `↓ N more lines` row appears, and clicking it, pressing `Ctrl+G` or `End`, or sending a message resumes following. Clicking a hyperlink copies its target, and the activity line confirms it.

### Yard cards and the inspector

Yard cards render in the transcript where their run started.

`Ctrl+O`, or a click on a Yard card, opens the Yard and aux inspector as a floating pane over the transcript. The list holds every Yard run on the thread with its effects, and every `aux` invocation from this thread, each with status and duration. `Enter` opens the selected entry: a Yard run shows its program, input, effects, and result; an effect shows its status, timing, error, and output; an aux invocation loads the aux thread's messages. Runs that finished before this terminal attached can still be opened from the thread's saved results, though their tool and `infer()` effects aren't recorded.

In the inspector, `↑`/`↓` or `j`/`k` move and scroll, `PgUp`/`PgDn` page, `g`/`G` jump to either end, `n`/`p` step between entries, and `Esc` goes back one level. A click outside the pane closes it.

### Query results

The transcript shows a `query` result as a short table with long values cut to one line. Clicking the result opens it in a pane that lists each row as a record: every column's name, its type, and the complete value, multiline text included. Numbers, text, and `NULL` are labeled and colored differently, so the number `7` and the text `"7"` stay distinct, and an empty string shows as `""`. The pane reads the stored result; it does not run the SQL again.

The pane reports when the query hit its row limit or a size cap shortened the output. If the stored text is missing, the pane marks it unavailable. If the text no longer matches its type information, the pane warns and shows what remains without type labels, even when it can't reconstruct a table.

### Copy and search

Dragging across the transcript highlights the span and copies the raw message text on release, without terminal soft-wrap line breaks or card borders. The copy uses an OSC 52 escape (tmux and GNU screen need clipboard passthrough enabled) and the native clipboard command when one is present. The activity line confirms the character count.

`Ctrl+F` opens a search bar above the input. Typing matches case-insensitively and jumps to the
first match at or below the current view. `Enter` or `↓` moves to the next match, and
`Shift+Enter` or `↑` moves to the previous one. `Esc` closes the search and returns typing to
the input.

The terminal's own click-and-drag selection still works behind its bypass modifier (`Shift` in most
terminals, `Option` in iTerm2 and Terminal.app).

### Images and exit

Images pasted in this session render inline on kitty-protocol terminals (kitty, Ghostty, Konsole) and iTerm2-protocol terminals (iTerm2, WezTerm). Other terminals show a half-block preview when available alongside the `[image ...]` caption. Set `BOUND_TERM_GRAPHICS` to `kitty`, `iterm2`, `none`, or `auto` to override graphics protocol detection. On exit, `boundless` restores the primary screen and prints a short summary with the `boundless --attach <thread-id>` command to resume. Use `/inspect`, or reattach, to read the transcript again.

## Client configuration files

Client configuration lives in `~/.bound/less/`:

| File | Purpose |
| --- | --- |
| `config.js` / `config.json` | Server URL, default model, context files, sandbox policy, and shell override. The optional JS base is overlaid by writable JSON preferences. |
| `mcp.js` / `mcp.json` | Local MCP servers, separate from the server's `mcp.json`. The optional JS base is overlaid by writable JSON preferences. |
| `mcp-tasks.json` | State file written by `boundless`, not edited by hand. Records MCP tasks started by task-backed tool calls, including tasks detached when a server connection or `boundless` closed, so `boundless_mcp_tasks` can resume or cancel them later. |

### Context files

On session start, `boundless` loads project instruction files from the working directory into the
thread's system prompt. The default set is `README.md`, `CONTRIBUTING.md`, `AGENTS.md`,
`AGENTS.local.md`, `CLAUDE.md`, and `CLAUDE.local.md`; override it with `contextFiles` in
`config.json`.

`AGENTS.local.md` and `CLAUDE.local.md` are developer-local companions loaded alongside their
repository-scoped base file. When `AGENTS.md` is present, `CLAUDE.md` is skipped (and
`AGENTS.local.md` similarly takes precedence over `CLAUDE.local.md`).

Context files are read once at session start. Instruction files in subdirectories, such as a nested `AGENTS.md`, are delivered to the agent when it first reads a file in that subtree.

### Sandbox configuration

The `sandbox` key in `~/.bound/less/config.json` (or `config.js`) accepts a boolean (default `true`) or an object:

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `enabled` | boolean | `true` | Enables OS-level write confinement and in-process path guards. |
| `profile` | `"default"` or `"strict"` | `"default"` | Read posture. On macOS and Linux, `"default"` leaves the filesystem readable (including Bound's `bound.db` and `vault.key` on the host); on Windows, lowbox commands read only granted paths (see `readPaths`). `"strict"` hides Bound's key files, host credential stores, and history files from commands and file tools. |
| `denyRead` | string array | `[]` | Extra paths to block from reads and writes, added on top of `profile`. Accepts absolute paths, `~/...`, or home-relative paths. |
| `writablePaths` | string array | `[]` | Extra directories commands and file tools may write to beyond the working directory and temporary directories. |
| `readPaths` | string array | `[]` | Extra read-only paths granted to Windows lowbox commands beyond `PATH` entries and standard toolchain caches. Accepts absolute paths, `~/...`, or home-relative paths. |
| `env` | object (`Record<string, string>`) | `{}` | Extra environment variables passed to sandboxed shell commands. Overrides host values and built-in toolchain defaults. |
| `network` | `"open"` or `"blocked"` | `"open"` | Controls outbound network access for sandboxed shell commands. |
| `onUnavailable` | `"error"` or `"passthrough"` | `"error"` | Behavior when the platform sandbox cannot start: refuse the command or run unsandboxed. |

When `profile` is `"strict"`, `boundless` blocks reads and writes to these home-relative paths:

- **Cloud, SSH, and secret stores:** `.ssh`, `.aws`, `.azure`, `.gnupg`, `.kube`, `.docker/config.json`, `.config/gh`, `.config/hub`, `.config/gcloud`, `.config/op`, `.config/doctl`, `.terraform.d/credentials.tfrc.json`, `.vault-token`, `.password-store`
- **Package and Git credentials:** `.netrc`, `.npmrc`, `.yarnrc.yml`, `.pypirc`, `.git-credentials`, `.cargo/credentials`, `.cargo/credentials.toml`
- **Shell and REPL history:** `.bash_history`, `.zsh_history`, `.python_history`, `.psql_history`, `.mysql_history`, `.node_repl_history`
- **Bound key files:** `bound/data/vault.key`, `bound/data/host.ml-dsa-87.key`, `bound/data/host.psk`, `.bound/data/vault.key`, `.bound/data/host.ml-dsa-87.key`, `.bound/data/host.psk` (if your daemon uses a custom `--data-dir`, add those paths to `denyRead`)

Denied paths are enforced by both the OS sandbox and the `boundless` file, search, copy, and code-intelligence tools. Symlinks are resolved before access checks, so a link inside the working directory that targets a denied path is refused. Directory-walking tools (`boundless_search`, `boundless_find_symbol`, `boundless_ast_query`) skip denied paths.

#### Windows lowbox behavior

On Windows, the AppContainer lowbox enforces `strict` and `denyRead` at the OS level: it skips read-only roots that overlap a denied path and applies a protected DACL with AppContainer allow entries stripped to each existing denied target, blocking access even when the target sits inside a granted writable root. Run `bound-lowbox.exe revoke-grants` to restore the original DACLs recorded by the sandbox.

Because AppContainer blocks user-profile reads by default, `boundless` automatically grants read-only access to existing user-profile `PATH` entries and standard toolchain cache subdirectories (excluding credential-bearing parent directories):

- **.NET and NuGet:** `~\.nuget\packages` (and `NUGET_PACKAGES`), `%LOCALAPPDATA%\NuGet\v3-cache`, `%LOCALAPPDATA%\NuGet\plugins-cache`, `~\.dotnet\tools`, and `DOTNET_ROOT` when under the user profile
- **Rust:** `registry`, `git`, and `bin` under `CARGO_HOME` (`~\.cargo`), plus `RUSTUP_HOME` (`~\.rustup`)
- **Go:** `GOMODCACHE` and `pkg` under `GOPATH` (`~\go`)
- **JavaScript:** `~\.bun\install\cache`, `NPM_CONFIG_CACHE`, `%LOCALAPPDATA%\npm-cache`, `%APPDATA%\npm-cache`, `%LOCALAPPDATA%\pnpm`, and `%LOCALAPPDATA%\Yarn`
- **JVM:** `caches` and `wrapper` under `GRADLE_USER_HOME` (`~\.gradle`), plus `~\.m2\repository`
- **Python:** `%LOCALAPPDATA%\pip`, `%LOCALAPPDATA%\uv`, `~\.cache\pip`, and `~\.cache\uv`

Any cache path overlapping a `denyRead` entry is skipped. Add other local caches or SDK directories with `sandbox.readPaths`.

When unset in the host environment, Windows lowbox commands also receive AppContainer-safe .NET, MSBuild, and NuGet defaults:

- `DOTNET_CLI_HOME`, `NUGET_HTTP_CACHE_PATH`, `NUGET_PLUGINS_CACHE_PATH`, and `NUGET_SCRATCH` point to subdirectories under the system temporary directory so CLI state and caches stay writable.
- `DOTNET_SKIP_FIRST_TIME_EXPERIENCE=1` and `DOTNET_CLI_TELEMETRY_OPTOUT=1` suppress first-run setup and telemetry.
- `MSBUILDDISABLENODEREUSE=1` and `UseSharedCompilation=false` disable MSBuild worker-node reuse and the Roslyn compiler server, which otherwise hang on named pipes blocked inside an AppContainer.

Host environment variables take precedence over these defaults, and `sandbox.env` overrides both (except Git's non-interactive and credential-broker variables).

## Status and tool output

The status row shows context-window usage (`ctx`), thread and daily spend, and active background
tool count when those values are available. Large shell output is shortened or offloaded before
reaching the transcript, while failed calls retain their diagnostic output.

## Related pages

- [Use the boundless terminal client](/bound/interfaces/boundless/)
- [Connect an ACP editor](/bound/interfaces/acp-editor/)
- [Agent tools](/bound/reference/agent-tools/#boundless-client-tools)
