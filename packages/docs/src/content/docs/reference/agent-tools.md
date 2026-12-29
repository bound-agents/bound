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
| `task` | Creates and manages deferred, recurring, and event-driven scheduled work. `workspace` (`name` or `name@host`) binds the task's thread to a headless `boundless --workspace` session; see [Serve unattended threads from a workspace](/bound/interfaces/boundless/#serve-unattended-threads-from-a-workspace). |
| `cancel` | Cancels scheduled work, or an in-flight background tool execution by its `background_id`. Cancelling a task that is running stops it: a run on the same host stops at once, and a run on another host stops within about a minute of the cancel reaching it, while the reply says it is still finishing. A cancelled task is never retried, and a cancelled recurring task does not run again. Heartbeat and consolidation tasks cannot be cancelled, and a task cannot cancel itself from its own run. On a multi-user install, `cancel` and `task` updates reach only the calling user's tasks; the operator's own threads and system tasks also reach system tasks, but not other users' tasks. To stop another user's task, the operator cancels it from [Timetable](/bound/interfaces/web-ui/#timetable) or with `POST /api/tasks/:id/cancel`, whose response adds `run`: `stopped`, `finishing`, or `none`. |
| `model_hint` | Changes the model selection for the current task. |
| `query` | Runs read-only SQL (`SELECT`, `WITH ... SELECT`, read-only `PRAGMA`s) against Bound's database, capped at 1,000 rows. Each statement runs off the daemon's main thread and is cancelled after 30 seconds. On a multi-user install, a conversation started by another allowlisted user reads only that user's threads, messages, turns, tasks, advisories, saved tool results, stored media, and uploads, and its queries slow down as that user's history grows; the operator's own threads and system tasks read everything, including saved refusal requests, which other users cannot query. Memory and other workspace files stay shared. The sandbox file tools, `show`, and attached media follow the same file limit: another user's file looks missing, and an agent can't create new files in `/home/user/uploads` or the other directories that hold these files unless it acts for the operator. `bms_bash`, `bms` MCP servers, the built-in document viewer, `boundless_copy`, web terminals, and the web API can still open any user's saved results and uploads, and every saved refusal request. |
| `purge` | Marks distracting or unnecessary messages for context substitution. |
| `advisory` | Creates and manages operational advisories. |
| `notify` | Sends a message to another thread owned by the same user and triggers a reply there. Waits for that reply by default; `background: true` returns as soon as the message is queued. |
| `show` | Presents up to 20 images, videos, or audio clips inline after a reply from sandbox files or `http(s)` URLs, snapshotting sandbox files so later edits leave earlier replies unchanged. |
| `archive` | Archives a thread to long-term storage; skips or refuses threads owned by live connectors, webhooks, RSS feeds, or active tasks. |
| `daemon` | Restarts this host's daemon (drained, under `bound supervise`) or rolls it onto a local build after a preflight check; the daemon does the work outside the `boundless` sandbox. It can also set or unset a short list of operational variables in this host's `service.env` and restart onto them (`service_env`), and reports whether the respawned daemon received them. `service_reinstall` rewrites the launchd plist or systemd user unit for the daemon's own installed binary, refusing an older build than the one the unit runs, then replaces the supervisor; it can apply the same `service_env` change in that one restart, and it is refused on Windows. `status` shows the daemon's and the supervisor's pid, start time, and commit, so a supervisor still running an older build is visible. It also reads the staged cluster rollout (`rollout_status`, which lists each host's supervisor commit and whether it is stale) and, only while cluster dev-mode is on, sets, resumes, or clears it (`rollout_set`, `rollout_resume`, `rollout_clear`). See [Restart and roll over from an agent session](/bound/operations/run-as-service/#restart-and-roll-over-from-an-agent-session). |
| `clusterinfo` | Displays registered hosts, capabilities, sync crypto status, per-peer pre-shared key status, and mismatches. Reports pending sync recovery and any blocked merges on the host running the tool. |
| `logs` | Searches a host's Bound daemon log and its rotations by default. Set `source: "supervisor"` to search allowlisted service events from `service.log`, such as process starts and exits. This source does not expose raw child output or free-form error details. Time bounds exclude untimed events. The target daemon reads its own logs and reports omitted matches. |
| `connector` | Lists available platform connectors and channels, and attaches or detaches event bindings when configured platform connectors support it. A binding attached from an operator thread is system-owned. A binding attached from another user's thread belongs to that user, and its deliveries can read only that user's conversations. Several users can bind the same event and channel; each gets a separate binding. Other users can't see or detach it. |
| `aux` | Defines, changes, invokes, and retires durable auxiliary-agent identities. |
| `yard` | Internally coordinates substantial, bounded, multi-stage work and retains intermediate findings during a run. It takes a requested outcome and derives the workflow itself. See [Auxiliary agents and Yards](/bound/concepts/auxiliary-agents/#work-orchestration-with-yards). |
| `web_fetch` | Fetches a public web page or file over HTTP(S) `GET` and returns it as Markdown, plain text, or raw HTML; PNG, JPEG, GIF, and WebP responses come back as images. See [Web access](#web-access). |
| `web_search` | Searches the web through the cluster's configured search provider and returns the top results as Markdown sections. See [Web access](#web-access). |

`connector` is conditionally available where configured platform connectors support it.
Native tools are distinct from the other tool sources described in [Tool sources](#tool-sources).

## Memory actions

`memory` operates on durable entries and their knowledge-graph relationships. Read
[Memory and knowledge graph](/bound/concepts/memory/) for tiers, retrieval, and graph
behavior.

| Action | Effect |
| --- | --- |
| `store` | Saves a durable fact, finding, preference, or correction. |
| `forget` | Removes a memory entry by key or a group of entries by prefix. |
| `search` | Finds memory entries by full-text query and returns short snippets; use `query` to read a full entry body. |
| `connect` | Creates a typed relationship between two memory entries. |
| `disconnect` | Removes a relationship between memory entries. |
| `traverse` | Walks relationships outward from a memory entry. |
| `neighbors` | Lists entries directly connected to a memory entry. |

## Skill actions

`skill` controls per-thread use of skills. A skill's body becomes part of that thread's
stable prompt context while active. See [Manage skills](/bound/integrations/skills/) for skill
layout, import, inspection, and deletion; those management operations are not `skill` tool actions.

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

Every task firing runs in its own new thread. Passing `thread_id` to `schedule` records that
thread as the task's origin but doesn't run the task there; the schedule result adds a `Note:`
line saying so. To get results into that thread, have the task `notify` it.

Tasks triggered by advisory events wait for an operator decision; see
[Advisories](/bound/interfaces/web-ui/#advisories) for available triggers.

## Advisory actions

`advisory` creates and updates operational advisories, following the same state transitions as the
web UI: `approve` and `dismiss` accept a `proposed` or `deferred` advisory, `defer` accepts a
`proposed` one, and `apply` accepts an `approved` one. Each state change requires a note and wakes
tasks waiting on that advisory.

`advisory` `create` takes an optional `type`: `general` (the default) or `friction`. A friction
entry records a non-blocking issue with a known fix and requires `detail` (what happened),
`recommended_action` (what removes it), and `impact` (why it did not block work); `evidence` is
optional. Friction entries skip triage because the fix is already written. See
[Friction entries](/bound/interfaces/web-ui/#friction-entries).

## Cross-thread delivery

`notify` delivers into another thread by ID. It requires the target thread to
belong to the same user as the calling thread: the tool resolves the caller's owner and the
target's owner and refuses cross-user delivery. Threads without a recorded owner are treated as
unowned and remain reachable, so single-user deployments are unaffected. This prevents one
user's thread from injecting content or triggering inference in another user's thread on
multi-user deployments.

`notify` to an auxiliary thread reaches only an active auxiliary run on the same host. When no run
is active for that target on the current host, `notify` returns an error and queues nothing. Auxiliary
runs do not send replies back, so `notify` to an active auxiliary run always behaves as
`background: true`.

## Background tool execution

`bms_bash`, the MCP server commands that run through it, and client shell tools such as
`boundless_shell` take an optional `background: true`. A background call returns a placeholder at
once and the thread keeps working. The placeholder names a background execution id
(`bg-...`) and how to stop it.

The host that received the call runs the command out of band. When it finishes, its output
replaces the placeholder and wakes the thread, the same way a background `aux` invocation
delivers. Failures and timeouts arrive as error results.

Active background executions count toward the background badge in the `boundless` status row
and the web UI. Any of these stops an execution and delivers a cancellation error to the thread:

- `cancel` with `background_id` set to the execution id.
- Cancelling the thread.
- Shutting down the host. On the next start, the host resolves leftover placeholders from
  executions it no longer runs with an interrupted error. The error does not restart a background
  `aux` that had already reported; invoke a new one if the command still matters.

Inside a [Yard](/bound/concepts/auxiliary-agents/#work-orchestration-with-yards) program, `background: true` is rejected
for every tool, because a deferred result has no resolution path in a Yard run. Yield several
effects through `all()` for concurrency instead.

## Web access

`web_fetch` and `web_search` follow the same network policy as the `bms_bash` guest (see
[`network.policy`](/bound/reference/configuration/#networkpolicy)). When the effective policy on a host is jailed,
both tools refuse to run there. An `allowed_hosts` list applies to the requested URL, to every
redirect `web_fetch` follows, and to the search provider's API host.

`web_fetch` takes a `url`, an optional `format` (`markdown` by default, `text`, or `html`), an
optional `timeout` in seconds (30 by default, 120 at most), and an optional `max_chars` preview
length (200,000 by default). It:

- Sends a plain `GET` with a desktop-browser `User-Agent`, and sends no cookies or credentials.
- Refuses non-HTTP(S) URLs, URLs with embedded `user:pass@` credentials, and any destination that
  resolves to a private, loopback, or link-local address, including through a redirect.
- Follows up to 10 redirects and refuses bodies over 5 MB.
- Returns SVG and other binary types as an error instead of their bytes.

Two limits apply. The 5 MB limit is on the downloaded body; a larger response is an error. The
`max_chars` limit is on the converted text the tool returns. When the text is longer, the tool
returns the first `max_chars` characters, saves the complete text under
`/home/user/.tool-results/`, and marks the opening `<untrusted-web-content>` tag with
`truncated="true"`, `total_chars`, and `full_content` (the saved file's path). A notice before the
preview repeats this. Read the saved file, or fetch again with a larger `max_chars`, to get the
rest. Saved files are pruned after 48 hours.

Fetched text and search results arrive wrapped in an `<untrusted-web-content>` envelope that marks
them as data rather than instructions.

### Search providers

`web_search` uses one of these providers:

| Provider | ID | API key |
| --- | --- | --- |
| Exa | `exa` | Optional: `EXA_API_KEY` |
| Firecrawl | `firecrawl` | Optional: `FIRECRAWL_API_KEY` |
| Parallel | `parallel` | Optional: `PARALLEL_API_KEY` |
| TinyFish | `tinyfish` | Optional: `TINYFISH_API_KEY` |
| Tavily | `tavily` | Required: `TAVILY_API_KEY` |

Choose the provider under **Settings › Network** in the web UI, or with `PUT /api/web-search` and a
body of `{ "provider": <value> }`. `DELETE /api/web-search` restores the default. The choice
replicates to every host. Values:

- `"random"` (default): each thread stays on one usable provider. When that provider rate-limits
  the thread or runs out of quota, the thread moves to another provider, and the first one rests
  until its `Retry-After` passes or, after a quota error, for 15 minutes. Tavily joins the pool only
  when it has a key.
- A provider ID: every search uses that provider and never fails over.
- `false`: `web_search` is off.

An authentication error (`401` or `403`) is reported to the agent as-is, without failing over, so a
bad key stays visible.

To give a provider an API key, store a `secret` credential named `websearch:<id>:api_key` (for
example `websearch:tavily:api_key`) under **Settings › Credentials** or with
`PUT /api/credentials/websearch:tavily:api_key`. The credential replicates to every host. A host
with no such credential falls back to the provider's environment variable.

## Tool sources

A thread can receive tools from Bound, configured servers, a connected client, or an API
caller.

| Source | What it provides |
| --- | --- |
| Native tools | Bound's built-in agent capabilities, indexed on this page. |
| Platform connector tools | Tools supplied by available platform connectors. Event-bound threads receive scoped tools; ordinary threads receive read-only platform tools. |
| Configured MCP servers | Commands exposed by each configured Model Context Protocol (MCP) server. See [Connect MCP servers](/bound/integrations/mcp-servers/). |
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
| `boundless_shell` | Executes a command with the target satellite's own shell (bash/sh, PowerShell, or Command Prompt) under platform write confinement. |
| `boundless_shell_info` | Reports the target satellite's shell kind, executable path, version, OS and architecture, and sandbox mode without running a command. |
| `boundless_copy` | Copies a file between the host and Bound's virtual filesystem. |
| `boundless_processes` | Lists the current user's host processes and kills processes descended from this session's shell commands. Not available on Windows. |
| `boundless_mcp_tasks` | Lists, resumes, or cancels MCP tasks started by task-backed `boundless` MCP tool calls. `action` is `list` (default; optional `server` filter), `resume`, or `cancel`; `resume` and `cancel` take `server` and `task_id` and need the server to be running. Registered when `boundless` manages MCP servers. |

The file tools and `boundless_shell` accept an optional `cwd` that sets the directory relative
paths resolve against, such as a worktree or subdirectory. Write confinement and the system
database guard stay anchored to the session working directory whatever `cwd` names.
`boundless_read_structure` only reads files inside its effective `cwd`.

Write tools refuse paths targeting Bound's system database (`bound.db` and its WAL/SHM siblings).
Shell output over 256 KiB is offloaded before reaching the transcript.

### Code-intelligence tools

`boundless_find_symbol` and `boundless_ast_query` parse source files with tree-sitter. The sandbox
tools `bms_find_symbol` and `bms_ast_query` take the same parameters over Bound's virtual
filesystem. Supported languages: TypeScript, TSX, JavaScript, Python, Go, Rust, Ruby, Java,
Kotlin, C, C++, Swift, and shell. `boundless_read_structure` lists a file's top-level
declarations. Each hit from the search tools carries a line anchor that feeds `boundless_edit`
without a separate read.

| Parameter | Tool | Meaning |
| --- | --- | --- |
| `symbol` | find_symbol | Identifier to find. Exact match unless `prefix` is `true`; `case_insensitive` folds case. |
| `kind` | find_symbol | `all` (default), `definition`, or `reference`. |
| `query` | ast_query | A preset (`imports`, `exports`, `functions`, `classes`, `calls`), one or more node types such as `call_expression`, or an S-expression with at least one `@capture`. |
| `language` | ast_query | Restricts the scan to one language, such as `typescript` or `python`. |
| `path`, `paths`, `cwd` | both | Scope the scan to directories or files, as in `boundless_search`. |
| `max_results` | both | Result cap: 200 by default, 1000 at most. |
