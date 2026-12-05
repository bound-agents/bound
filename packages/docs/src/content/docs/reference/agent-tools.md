---
title: Agent tools
description: Look up native agent tools, grouped actions, and the other sources that contribute tools to a thread.
---

Bound supplies native tools to its agent loop. This page is a scan-first behavioral index:
it explains what each tool is for and leaves the request shape to the runtime, where exact
structured schemas are supplied to the model.

For lifecycle, scheduling, and connector context, see [Agent system](/bound/concepts/agent-system/).

## Native tools at a glance

| Tool | Purpose and effect |
| --- | --- |
| `memory` | Stores, retrieves, searches, and removes durable knowledge; it can also maintain relationships between memory entries. |
| `skill` | Lists, reads, activates, and deactivates reusable instruction sets for the current thread. |
| `task` | Creates and manages deferred, recurring, and event-driven scheduled work. `workspace` (`name` or `name@host`) binds the task's thread to a headless `boundless --workspace` session; see [Serve unattended threads from a workspace](/bound/guides/boundless/#serve-unattended-threads-from-a-workspace). |
| `cancel` | Cancels scheduled work, or an in-flight background tool execution by its `background_id`. |
| `model_hint` | Changes the model selection for the current task. |
| `query` | Runs read-only SQL (`SELECT`, `WITH ... SELECT`, read-only `PRAGMA`s) against Bound's database, capped at 1,000 rows. |
| `introspect` | Asks another thread for reflection. |
| `purge` | Marks distracting or unnecessary messages for context substitution. |
| `advisory` | Creates and manages operational advisories. |
| `notify` | Sends a user-facing notification through an available interface. |
| `archive` | Archives a thread to long-term storage. |
| `hostinfo` | Displays registered-host and capability information, including the local node's booted sync crypto suite and, for each sync peer, whether a pre-shared key protects it (`psk on` / `psk off`; never key material). Each node block also shows the suite and PSK peers that host advertises on its synced `hosts` row (`crypto:` / `psk peers:`), and a **Sync crypto mismatches** section flags host pairs whose suites differ or where only one side holds a pre-shared key for the other, which cannot complete a handshake. |
| `connector` | Manages connector access when platform connectors make it available. `channels` returns each event's `delivery` and `payloadSchema`; `attach` accepts an optional `delivery_mode`. |
| `aux` | Defines, changes, invokes, and retires durable auxiliary-agent identities. |
| `yard` | Internally coordinates substantial, bounded, multi-stage work and retains intermediate findings during a run. It takes a requested outcome and derives the workflow itself. See [Work orchestration with Yards](/bound/guides/orchestrate-with-yard/). |

`connector` is conditionally available where configured platform connectors support it.
Native tools are distinct from the other tool sources described in [Tool sources](#tool-sources).

## Memory actions

`memory` operates on durable entries and their knowledge-graph relationships. Read
[Memory and knowledge graph](/bound/concepts/memory/) for tiers, retrieval, and graph
behavior.

| Action | Effect |
| --- | --- |
| `store` | Saves a durable fact, finding, preference, or correction. |
| `get` | Retrieves a memory entry. |
| `forget` | Removes a memory entry. |
| `batch_forget` | Removes a group of matching memory entries. |
| `search` | Finds memory entries by key or prefix. |
| `connect` | Creates a typed relationship between two memory entries. |
| `disconnect` | Removes a relationship between memory entries. |
| `traverse` | Walks relationships outward from a memory entry. |

## Skill actions

`skill` controls per-thread use of skills. A skill's body becomes part of that thread's
stable prompt context while active. See [Skills](/bound/concepts/skills/) for the model
and [Manage skills](/bound/guides/manage-skills/) to import, inspect, or delete skills;
those management operations are not `skill` tool actions.

| Action | Effect |
| --- | --- |
| `list` | Shows available skills. |
| `read` | Reads a skill's instructions. |
| `activate` | Adds a skill's instructions to the current thread. |
| `deactivate` | Removes a skill's instructions from the current thread. |

## Auxiliary-agent actions

`aux` manages identities that run bounded errands in isolated child threads and return a
result to the main agent. See [Auxiliary agents](/bound/concepts/auxiliary-agents/) for
identity, invocation, memory, and capability boundaries.

| Action | Effect |
| --- | --- |
| `define` | Creates an auxiliary-agent identity. |
| `update` | Changes an existing identity. |
| `invoke` | Assigns an errand to an identity and receives its result. |
| `retire` | Retires an identity so it is no longer active. |

## Scheduled work

Use `task` for one-time deferred work, recurring cron work, and work woken by connector,
webhook, RSS, or advisory events. Tasks can depend on earlier tasks and use their results as
input. See [Agent system](/bound/concepts/agent-system/) for scheduler behavior.

`on_event` stores the event key as given. An advisory key such as `advisory:approved:<id>` or
`advisory:resolved:<id>` parks the task behind an operator decision; see
[Advisories](/bound/concepts/web-ui/#advisories) for the key list.

`advisory` state changes follow the same rules as the web UI: `approve` and `dismiss` accept a
`proposed` or `deferred` advisory, `defer` accepts a `proposed` one, and `apply` accepts an
`approved` one. Each change requires a note and wakes tasks waiting on that advisory.

`advisory` `create` takes an optional `type`: `general` (the default) or `friction`. A
friction entry records something that happened without blocking the work and requires `detail`
(what happened), `recommended_action` (what removes it), and `impact` (why it was not a
blocker); `evidence` is optional. Because the action is already written, the entry skips the
`advisory:created:friction` triage wakeup. See [Friction entries](/bound/concepts/web-ui/#friction-entries).

## Cross-thread delivery

`introspect` and `notify` deliver into another thread by ID. Both require the target thread to
belong to the same user as the calling thread: the tool resolves the caller's owner and the
target's owner and refuses cross-user delivery. Threads without a recorded owner are treated as
unowned and remain reachable, so single-user deployments are unaffected. This prevents one
user's thread from injecting content or triggering inference in another user's thread on
multi-user deployments.

`notify` to an aux thread reaches only an aux loop that is running on the host where `notify`
runs. That loop injects the notification as a developer message before its next model call,
including after an answer it was about to finish with. When no aux loop is running for the
target there, `notify` returns an error and queues nothing.

## Background tool execution

`bms_bash`, the MCP server commands that run through it, and client shell tools such as
`boundless_bash` take an optional `background: true`. A background call returns a placeholder at
once and the thread keeps working. The placeholder names a background execution id
(`bg-...`) and how to stop it.

The host that received the call runs the command out of band. When it finishes, its output
replaces the placeholder and wakes the thread, the same way a background `aux` invocation
delivers. Failures and timeouts arrive the same way, as error results. Output gets the usual
treatment: results over 50,000 characters are offloaded to a file, and the 256 KiB cap applies.

Active background executions count toward the background badge in the `boundless` status row
and the web UI, next to background auxiliary agents. Any of these stops an execution and
delivers a cancellation error to the thread:

- `cancel` with `background_id` set to the execution id.
- Cancelling the thread.
- Shutting down the host. On the next start, the host resolves leftover placeholders from
  executions it no longer runs with an interrupted error.

Inside a [Yard](/bound/guides/orchestrate-with-yard/) program, `background: true` is rejected
for every tool, because a deferred result has no resolution path in a Yard run. Yield several
effects through `all()` for concurrency instead.

## Tool sources

A thread can receive tools from Bound, configured servers, a connected client, or an API
caller.

| Source | What it provides |
| --- | --- |
| Native tools | Bound's built-in agent capabilities, indexed on this page. |
| Platform connector tools | Tools supplied by available platform connectors. Event-bound threads receive scoped tools; ordinary threads receive read-only platform tools. |
| Configured MCP servers | Commands exposed by each configured Model Context Protocol (MCP) server. See [Connect MCP servers](/bound/guides/mcp-servers/). |
| Live `boundless` client | Host file and shell tools supplied for the duration of a connected terminal-client session. See [`boundless` client tools](#boundless-client-tools). |
| Responses API caller | Function definitions supplied by the caller. Bound returns function calls, and the caller executes them and sends back the results. See [Responses API](/bound/reference/responses-api/). |

## `boundless` client tools

When a `boundless` terminal client is attached to a thread, it registers these tools against the
client's working directory:

| Tool | Purpose |
| --- | --- |
| `boundless_read` | Reads one file, or several files in one call through `paths`, with stable line anchors. |
| `boundless_read_structure` | Lists top-level declarations from supported source files with line anchors. |
| `boundless_write` | Creates or replaces files atomically. |
| `boundless_edit` | Applies anchored edits from a prior read. |
| `boundless_search` | Searches directories or individual files with regular expressions; `paths` searches several at once. |
| `boundless_find_symbol` | Finds a symbol's definitions and references with tree-sitter; each hit carries an edit-ready line anchor. |
| `boundless_ast_query` | Runs a structural tree-sitter query (preset, node types, or S-expression) over source files. |
| `boundless_bash` | Executes a shell command under platform write confinement. |
| `boundless_copy` | Copies a file between the host and Bound's virtual filesystem. |
| `boundless_processes` | Lists the current user's host processes and kills processes descended from this session's shell commands. Not available on Windows. |

The file tools and `boundless_bash` accept an optional `cwd` that sets the directory relative
paths resolve against, such as a worktree or subdirectory. Write confinement and the system
database guard stay anchored to the session working directory whatever `cwd` names.
`boundless_read_structure` only reads files inside its effective `cwd`.

### Code-intelligence tools

`boundless_find_symbol` and `boundless_ast_query` parse source files with tree-sitter. The sandbox
tools `bms_find_symbol` and `bms_ast_query` take the same parameters and return the same output
over Bound's virtual filesystem. Supported languages: TypeScript, TSX, JavaScript, Python, Go,
Rust, Ruby, Java, Kotlin, C, C++, Swift, and shell. Files in other languages are skipped and not
counted as searched. Both tools skip the same vendor and VCS directories and binary files as
`boundless_search`.

Each hit renders as `path:line:hash:kind:preview`. `line:hash` is a hashline anchor that feeds
`boundless_edit` or `bms_edit` without a separate read.

| Parameter | Tool | Meaning |
| --- | --- | --- |
| `symbol` | find_symbol | Identifier to find. Exact match unless `prefix` is `true`; `case_insensitive` folds case. |
| `kind` | find_symbol | `all` (default), `definition`, or `reference`. |
| `query` | ast_query | A preset (`imports`, `exports`, `functions`, `classes`, `calls`), one or more node types such as `call_expression`, or an S-expression with at least one `@capture`. |
| `language` | ast_query | Restricts the scan to one language, such as `typescript` or `python`. |
| `path`, `paths`, `cwd` | both | Scope the scan to directories or files, as in `boundless_search`. |
| `max_results` | both | Result cap: 200 by default, 1000 at most. Output notes when it truncated. |

A definition is the name a declaration introduces: a function, class, type, or variable
declarator, a parameter, or a Python or Ruby assignment target. Every other identifier use is a
reference. Comments and strings never match. For `boundless_ast_query`, `kind` is the matched node
type or the capture name. An S-expression that does not compile for some scanned languages skips
them and names them in the summary. One that compiles for none returns an `Error: Invalid query`
result.

Write tools refuse paths targeting Bound's system database (`bound.db` and its WAL/SHM siblings).
When a shell command slices or patches files with `sed`, `perl -i`, `python`, or `cat >`,
`boundless_bash` prefixes its output with a `[tool-hint]` line pointing to the file tools. The
command still runs.
Shell output longer than 32 visual rows is elided in the middle, and output over 256 KiB is
offloaded before reaching the transcript.
