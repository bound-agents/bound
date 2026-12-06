---
title: boundless client reference
description: Look up boundless command-line flags, slash commands, fullscreen keybindings, configuration files, and status indicators.
---

This page lists the `boundless` terminal client's flags, commands, keybindings, configuration
files, and status indicators. For the getting-started workflow and troubleshooting, see
[Use the boundless terminal client](/bound/interfaces/boundless/).

## Command-line arguments

```text
boundless [--attach thread-id] [--url url] [--acp] [--fullscreen]
boundless --workspace repo-path [--workspace-name name] [--idle-ttl duration] [--worktree-dir path] [--url url]
```

Each flag takes its value either as the next argument or attached with `=`, so
`boundless --url=http://my-server:3001` matches `boundless --url http://my-server:3001`. A value
that starts with `-` needs the attached form.

`boundless --help` prints the flag list and exits 0 without connecting to a server.

`boundless` has no single-dash short flags. A token such as `-x` fails with
`Error: Unknown flag: -x` and exits 1, as does an unknown long flag such as `--bogus`.

`--fullscreen` opts into the [fullscreen layout](#fullscreen-layout). Without it, `boundless`
keeps the default layout.

`--workspace` runs `boundless` headless as a named workspace session instead of opening the
terminal UI. See
[Serve unattended threads from a workspace](/bound/interfaces/boundless/#serve-unattended-threads-from-a-workspace).

`--acp` runs `boundless` as an Agent Client Protocol agent. See
[Connect an ACP editor](/bound/interfaces/acp-editor/).

For the same options in the CLI overview, see
[`boundless` in the CLI reference](/bound/operations/cli/#boundless).

## Connect to another server

Override the configured server URL for the current run:

```bash
boundless --url http://my-server:3001
```

The override isn't persisted. The default URL is `http://localhost:3001`.

## Slash commands and keyboard shortcuts

Type `/help` for the command list. An unknown command suggests the closest match. `/model <name>`
accepts a model ID or display name, case-insensitively; an unknown name shows an error and
leaves the current model in place. `/sandbox` overrides sandbox confinement for one thread; see
[Override the sandbox for one thread](/bound/interfaces/boundless/#override-the-sandbox-for-one-thread).

If the connection drops, the input box stays editable and keeps the draft. Enter refuses to
send until the connection returns.

Press Esc or Ctrl-C once to close a picker. While a turn is running, Ctrl-C cancels it.
Pressing Ctrl-C twice within two seconds exits.

## Fullscreen layout

`boundless --fullscreen` switches the terminal to its alternate screen and scrolls the transcript inside `boundless` instead of in the terminal's own scrollback. The input, status row, and an activity line stay pinned below the transcript.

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

Plain `↑` / `↓` still recall input history, and printable keys still type into the input. Scrolling up stops following new output; a `↓ N more lines` row appears, and clicking it, pressing `Ctrl+G` or `End`, or sending a message resumes following. Clicking a hyperlink copies its target, and the activity line confirms it.

### Yard cards and the inspector

Yard cards render in the transcript where their run started, truncated with a `Ctrl+O to inspect` hint when long.

`Ctrl+O`, or a click on a Yard card, opens the Yard and aux inspector as a floating pane over the transcript. The list holds every Yard run on the thread with its effects, and every `aux` invocation from this thread, each with status and duration. `Enter` opens the selected entry: a Yard run shows its program, input, effects, and result; an effect shows its status, timing, error, and output; an aux invocation loads the aux thread's messages. Runs that finished before this terminal attached can still be opened from the thread's saved results, though their tool and `infer()` effects aren't recorded.

In the inspector, `↑`/`↓` or `j`/`k` move and scroll, `PgUp`/`PgDn` page, `g`/`G` jump to either end, `n`/`p` step between entries, and `Esc` goes back one level. A click outside the pane closes it.

### Copy and search

Dragging across the transcript highlights the span and copies the raw message text on release, without terminal soft-wrap line breaks or card borders. The copy uses an OSC 52 escape (tmux and GNU screen need clipboard passthrough enabled) and the native clipboard command when one is present. The activity line confirms the character count.

`Ctrl+F` opens a search bar above the input. Typing matches case-insensitively and jumps to the
first match at or below the current view; the bar shows the active match as `N/M`. `Enter` or `↓`
moves to the next match, `Shift+Enter` or `↑` to the previous one. Matches are highlighted, and
the active match uses a different color. `Esc` closes the search and returns typing to the input.

The terminal's own click-and-drag selection still works behind its bypass modifier (`Shift` in most
terminals, `Option` in iTerm2 and Terminal.app).

### Images and exit

Images pasted in this session render in place on kitty-protocol terminals (kitty, Ghostty, Konsole). Other terminals show a half-block preview, when one exists, and the `[image …]` caption. On exit, `boundless` restores the primary screen and prints a short summary with the `boundless --attach <thread-id> --fullscreen` command to resume. Use `/inspect`, or reattach, to read the transcript again.

## Client configuration files

Client configuration lives in `~/.bound/less/`:

| File | Purpose |
| --- | --- |
| `config.js` / `config.json` | Server URL, default model, context files, and shell override. The optional JS base is overlaid by writable JSON preferences. |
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

Context files are read once at session start. Instruction files in subdirectories, such as a nested `AGENTS.md`, are delivered to the agent when it first reads a file in that subtree.

## Status and tool output

The status row shows context-window usage (`ctx`), thread and daily spend, and active background
tool count when those values are available. Large shell output is shortened or offloaded before
reaching the transcript, while failed calls retain their diagnostic output.

## Related pages

- [Use the boundless terminal client](/bound/interfaces/boundless/)
- [Connect an ACP editor](/bound/interfaces/acp-editor/)
- [Agent tools](/bound/reference/agent-tools/#boundless-client-tools)
