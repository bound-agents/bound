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

### Yard cards and the inspector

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
results. Their tool and `infer()` effects are not saved, but they can still be opened: a saved Yard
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

### Copy and search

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

### Images and exit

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

## Client configuration files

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

### Subtree guidance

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

## Status and tool output

The status row shows context-window usage (`ctx`), thread and daily spend, and active background
tool count when those values are available. Large shell output is shortened or offloaded before
reaching the transcript, while failed calls retain their diagnostic output.

## Related pages

- [Use the boundless terminal client](/bound/interfaces/boundless/)
- [Connect an ACP editor](/bound/interfaces/acp-editor/)
- [Agent tools](/bound/reference/agent-tools/#boundless-client-tools)
