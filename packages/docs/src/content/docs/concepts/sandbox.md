---
title: Sandbox and filesystems
description: How Bound separates replicated virtual files from host files exposed by a terminal session.
---

Bound exposes two filesystem models with different storage, availability, and security
boundaries. Distinguishing them explains why a file can be durable across agent turns but
separate from a project on the operator's computer.

## Operation and boundary matrix

| Operation | Agent virtual filesystem | Connected client filesystem |
| --- | --- | --- |
| Read a file | Reads database-backed virtual content | Reads through tools supplied by a connected terminal client, subject to that client process's OS permissions |
| Write or edit a file | Changes virtual content persisted by Bound | Changes host content within the client's write boundary |
| Run a shell command | Not part of this filesystem model | Runs through the client under OS-level write confinement |
| Continue on another turn | Persisted virtual files remain available | Requires an applicable client session and its tools |
| Appear on another Bound host | Selected virtual file state can synchronize | Client files do not synchronize through Bound's file state |

The tool name and active client context determine which filesystem an operation targets.

## Agent virtual filesystem

The agent virtual filesystem is an in-memory workspace backed by Bound's database. Reads
and writes operate on virtual files rather than directly on a host disk.

This model gives the agent durable working files inside Bound's own storage, with host
filesystem access left to a connected client. Its contents follow Bound's state model, with
their own paths independent of any connected computer's directory layout.

### Linux executor

The agent shell over this filesystem runs real aarch64 Linux programs on hosts that support
it, through an experimental executor backed by
[unkernel](https://github.com/pithings/unkernel), a Linux kernel compiled to WebAssembly.
Bound picks the executor at startup with no configuration: when the runtime provides
WebAssembly JSPI (the Bun version Bound ships with does), `bms_bash` commands run in the
Linux guest; otherwise they run in just-bash, a TypeScript bash interpreter. The startup log
names the active one (`[sandbox] Sandbox ready (executor: unkernel)` or `just-bash`). MCP
server commands and the read-only `/mcp` resource mount are available under either, and an
MCP config reload reaches a running guest without a restart.

When a caller selects it, the first command boots a Linux guest and copies the virtual
`/home/user` and `/tmp` into it. Later commands reuse that running guest, which takes a few
milliseconds instead of a fresh boot. Before each command, only the files you changed in the
virtual filesystem are copied in, and the command always sees those changes. After it, only
the files the guest changed are copied back, so they persist like any other virtual-file
write.

The guest is stopped after five minutes without a command (`idleTimeoutMs`; `0` stops it after
every command), when its owner calls `dispose()`, or when a command times out, is cancelled, or
the guest crashes. The next command then boots a fresh guest. While the guest runs, background
processes and files outside `/home/user` and `/tmp` carry over between commands.

The guest has no network access, a fixed memory size
(256 MiB by default), and a per-command time limit (60 seconds by default) after which the
whole guest is torn down. The guest's CPU is emulated, so it runs on any host operating system
and architecture whose runtime provides WebAssembly JSPI (the Bun version Bound ships with
does); without JSPI it reports an explicit unsupported error.

Inside the guest, Bound's MCP server commands (such as `github-bound` or `tavily`) can be
registered as host commands. Each one appears as a program on the guest's `PATH`, so it can
sit in an ordinary pipeline (`echo hello | tavily search --query - | tr a-z A-Z`). Its
arguments, `--help`, and repeated flags behave exactly as in the default shell. Piped input
is capped at 1 MiB and each output stream at 8 MiB. Commands can be added or removed while
the guest runs, and a fresh guest gets the current set.

MCP resources can be mounted read-only at `/mcp` in the guest. Programs list and read them
like files; any write fails with a read-only filesystem error, and nothing under `/mcp` is
copied back into the virtual filesystem.

By default the guest boots the small base system built into the executor (busybox and
unkernel's own tools), which needs no download and works offline. A caller can boot a full
distribution instead by passing a `distro` option:

- `{ kind: "builtin" }`, the default: the built-in base system.
- `{ kind: "file", path }`: a local read-only distro image (erofs or ext4). A missing or
  unreadable path fails the command with a clear error.
- `{ kind: "named", name: "alpine" }` or `"debian"`: an image published with unkernel's
  release. It downloads once, is checked against the release's size and SHA-256, and is reused
  from a local cache after that. With `offlineFallback: true`, a host that is offline and has no
  cached copy boots the built-in base system instead of failing.

The distro image is never modified. The guest's changes outside `/home/user` and `/tmp` go to
an in-memory layer over it and disappear when the guest stops, so every boot starts from the
same image. Commands run as root on every root filesystem.

## Connected client filesystem

A connected `boundless` terminal client, the command-line client that connects a local
working directory to Bound, can provide file and shell tools. These tools operate on the
connected client's filesystem, so their availability and effects are tied to that session.

Reads can reach files that the client process's operating-system permissions allow. Writes
and shell commands run under OS-level write confinement: writes are restricted to the working
directory and temporary directories allowed by the platform sandbox (seatbelt on macOS,
bubblewrap on Linux, and an AppContainer lowbox on Windows). `.git/config` and `.git/hooks`
stay read-only on every platform while ordinary Git state remains writable. On Windows they also
cannot be deleted, moved over, or renamed while a command runs.

## Next steps

- [Use the `boundless` terminal client](/bound/guides/boundless/) to connect a working
  directory and use its file and shell tools.
- [Agent tools](/bound/reference/agent-tools/) lists the available file and shell operations.
- [Security boundaries](/bound/concepts/security-boundaries/) explains the surrounding trust
  model and why client access should remain scoped.
