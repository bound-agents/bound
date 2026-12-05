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

### Experimental Linux executor

The agent shell over this filesystem is just-bash, a TypeScript bash interpreter. The sandbox
package also carries an opt-in experimental executor backed by
[unkernel](https://github.com/pithings/unkernel), a Linux kernel compiled to WebAssembly that
runs real aarch64 Linux programs. It is off by default and is not wired to any agent tool yet.

When a caller selects it, each command boots a fresh Linux guest, copies the virtual
`/home/user` and `/tmp` into it, runs the command, and copies the guest's changes back, so they
persist like any other virtual-file write. The guest has no network access, a fixed memory size
(256 MiB by default), and a per-command time limit (60 seconds by default) after which the
whole guest is torn down. The guest's CPU is emulated, so it runs on any host operating system
and architecture whose runtime provides WebAssembly JSPI (the Bun version Bound ships with
does); without JSPI it reports an explicit unsupported error.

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
