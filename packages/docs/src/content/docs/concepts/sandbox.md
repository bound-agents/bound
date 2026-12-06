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
| Run a shell command | Runs `bms_bash` inside an isolated Linux guest over the virtual filesystem, with no host disk or network access | Runs through the client under OS-level write confinement |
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

The agent shell over this filesystem runs real Linux programs through
[unkernel](https://github.com/pithings/unkernel), a Linux kernel compiled to WebAssembly.
Every `bms_bash` command runs in this isolated guest, and no configuration is needed. The
guest has no network access, and its CPU is emulated, so it runs on any host operating
system and architecture.

The guest keeps the virtual `/home/user` and `/tmp` in sync with the agent virtual
filesystem: files the agent wrote are visible to each command, and files a command changes
persist like any other virtual-file write. The guest stops after a period of inactivity or
when a command times out, is cancelled, or crashes, and the next command boots a fresh one.

Bound's MCP server commands (such as `github-bound` or `tavily`) appear as programs on the
guest's `PATH`, so they can sit in an ordinary pipeline
(`echo hello | tavily search --query - | tr a-z A-Z`). MCP resources are mounted read-only at
`/mcp`. Programs list and read them like files, and writes fail.

By default the guest boots a small built-in base system that needs no download and works
offline. The executor can boot a full distribution image such as Alpine or Debian instead.
The image is never modified, so every boot starts from the same state, and commands run as
root.

## Connected client filesystem

The `boundless` terminal client connects a local working directory to Bound and provides file and
shell tools. These tools operate on the connected client's filesystem, so their availability and
effects are tied to that session.

Reads can reach files that the client process's operating-system permissions allow. Writes
and shell commands run under OS-level write confinement: writes are restricted to the working
directory and temporary directories allowed by the platform sandbox (seatbelt on macOS,
bubblewrap on Linux, and an AppContainer lowbox on Windows). `.git/config` and `.git/hooks`
stay read-only on every platform while ordinary Git state remains writable.

## Next steps

- [Use the `boundless` terminal client](/bound/interfaces/boundless/) to connect a working
  directory and use its file and shell tools.
- [Agent tools](/bound/reference/agent-tools/) lists the available file and shell operations.
- [Security boundaries](/bound/concepts/security-boundaries/) explains the surrounding trust
  model and why client access should remain scoped.
