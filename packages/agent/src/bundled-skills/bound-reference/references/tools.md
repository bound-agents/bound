# Tools Reference

Check your live tool declarations first whenever you are unsure whether a tool is registered in the current thread — calling an unregistered tool name fails immediately. Tool availability depends on the thread's agent identity, attached client session, and bound event subscriptions.

## Tool families

1. **Native agent tools (`packages/agent/src/tools/index.ts`)** — fifteen JSON-schema tools built into Bound. The main agent has all fifteen; auxiliary agents structurally exclude `aux`, `task`, `cancel`, and `notify` before applying the identity's optional `tools` allowlist.
2. **Server VFS and sandbox tools (`bms_*`)** — `bms_read`, `bms_read_structure`, `bms_write`, `bms_edit`, `bms_search`, `bms_find_symbol`, `bms_ast_query`, and `bms_bash` (plus the no-op wakeup stub `retrieve_task`). File and code-intelligence tools act on the synced database-backed VFS; `bms_bash` runs in the `unkernel` Linux guest.
3. **Client workspace tools (`boundless_*`)** — present only when a `boundless` TUI, `--acp`, or `--workspace` session is attached (relayed automatically if the loop runs on another host). Act on the operator's host checkout rather than the VFS.
4. **Platform connector tools and MCP commands** — platform connectors register JSON-schema tools directly (`connector` plus `discord_*`, `telegram_*`, etc., scoped by thread binding; see `references/connectors.md`). Connected MCP servers (`mcp` config, `mcp.remote:*`, `mcp.bms:*`) expose CLI commands inside `bms_bash`, listed under `### Additional MCP Commands` in `## Orientation`.

Native tools carry full parameter schemas in your live tool definitions. The notes below cover behavioral contracts, guards, and cross-tool interactions that parameter descriptions omit.

## Native agent tools

### `task`

Schedules new tasks (`action="schedule"`) or updates mutable runtime settings on an existing task (`action="update"`).

- **`schedule`** — creates a `deferred` (`delay`, including `"now"` / `"immediate"` / `"0"` for next-tick dispatch), `cron`, or `event` (`on_event`) task. Each scheduled task runs in its own thread so its turns do not consume the caller's context window. The task inherits `owner_user_id` from the live calling thread (an explicit `thread_id` must also be live and belong to that same user), and its execution threads, cron rotations, retries, and child tasks preserve that owner across hosts so same-user `notify` back to the caller's threads works while cross-user targets remain denied. Legacy `NULL`-owner user tasks without system-producer provenance park with `task ownership unresolved` rather than inferring identity from `origin_thread_id` or prior execution threads; cancel and reschedule them from the owning user's thread. Use `after` / `require_success` and `inject_mode` (`"results"` | `"status"` | `"file"`) to chain DAG dependencies, `workspace` (`name` or `name@host`) to bind the task's thread to a headless `boundless --workspace` worktree, and `allow_fallback: true` to permit fallback routing if `model_hint` is unresolvable at fire time (default `false` parks the task on a dead literal model). Put full instructions in `payload`; if `payload` is omitted or blank, a nonblank `task_description` is copied into `payload`.
- **`update`** — mutates `model_hint` (`""` clears to system default), `no_history`, `allow_fallback`, or `alert_threshold` on `task_id`. Schedule cadence and dependencies cannot be edited in place; cancel and reschedule instead. A running task cannot `update` its own `task_id` — use `model_hint` to change the current task's model.

### `cancel`

Cancels scheduled tasks (by `task_id` or `payload_match` substring over `pending`/`claimed` tasks) or aborts an in-flight `background: true` shell/MCP/client tool execution on this host (by `background_id`).

Three task classes reject `cancel` (and are skipped during `payload_match` sweeps):
- `heartbeat` and `consolidation` tasks — perpetual system tasks re-armed by the scheduler healer.
- Event tasks referenced by a live `webhooks`, `checks`, or `connector_handles` row — delete the webhook or pre-check, or `detach` the connector handle, to retire its backing task.

Background `aux` runs do not use `background_id`; MCP Tasks started on upstream servers are cancelled via `<server> --task-cancel <id>` in `bms_bash` or `boundless_mcp_tasks`.

### `query`

Executes a single read-only SQLite query (`SELECT`, `WITH ... SELECT` including `WITH RECURSIVE`, `EXPLAIN`, `VALUES`, or inspection `PRAGMA`) on a `{ readonly: true }` connection, returning up to 1,000 TSV rows / 1 MiB (subject to the 256 KiB tool-result cap). Setter pragmas (`PRAGMA x = y` and non-inspection `PRAGMA name(arg)`), writes, `ATTACH`, and multi-statement strings are rejected.

Per R-CS4 (`SKILL.md`), `query` denies reads of `change_log`, `durable_work`, raw page virtual tables (`sqlite_dbpage`, `dbstat`), and secret columns (`credentials.ciphertext`, `credentials.nonce`, `webhooks.secret`). Name non-secret columns explicitly when querying `credentials` or `webhooks`. See `references/trace-queries.md` for turn, cost, and relay join recipes.

### `purge`

Appends a `role = "purge"` message masking specific `message_ids` or `last_n` messages in `thread_id` (defaulting to the current thread) with a short `summary` during context assembly. Stored rows are not deleted. Targeting a `tool_call` message automatically includes its paired `tool_result` so provider tool-pair invariants hold.

### `advisory`

Creates or transitions operator-facing advisories (`action`: `create` | `list` | `approve` | `apply` | `dismiss` | `defer`). Reserve advisories for actionable operational problems or recorded friction, not routine status logs.

- **`create`** — requires `title` and `detail`. `type: "friction"` additionally requires `recommended_action` and `impact` (recording a non-blocking issue whose fix is already known, which marks it triaged without waking a friction triager).
- **State transitions (`approve`, `apply`, `dismiss`, `defer`)** — accept a full `id` or unique prefix and require a `note` recording provenance. Valid source statuses match the web API: `approve` and `dismiss` from `proposed` or `deferred`; `defer` from `proposed`; `apply` from `approved`.

### `notify`

Sends a message to another live thread owned by the same user and triggers inference there (routing to the host holding the thread's live client WS session when attached). Compose with "we" and "our".

- **Synchronous (default)** — the wakeup carries a correlation id; the call polls synced `messages` metadata until that thread's final assistant message is stamped with the reply (`timeout`, default `300000` ms), returning early with an error if the target turn ends `error` or `aborted`. A timeout leaves the message queued on the target.
- **`background: true`** — enqueues the message and returns as soon as it is queued, without waiting for a reply. Use this for nudges and reminders.

Refuses self-targets, cross-user targets, and auxiliary threads that do not have an `AuxAgentLoop` actively running on the current host. A running aux thread receives the message before its next model call, always in background mode (aux loops never send correlated replies). If the target is a `boundless` thread with no live session attached, the wakeup still queues, with a warning that client tools are unavailable until reconnect.

### `archive`

Soft-deletes a single thread (`thread_id`) or sweeps threads inactive past an age cutoff (`older_than`, matching `^\d+(d|w|m)$`, e.g. `30d`, `2w`, `3m`). Threads referenced by a live `webhooks`, `rss_feeds`, `checks`, or `connector_handles` binding, or by an active task (`pending`, `claimed`, `running`), are refused on explicit `thread_id` and skipped on `older_than` sweeps.

### `model_hint`

Sets (`model`) or clears (`reset: true`) `tasks.model_hint` on the **currently running task**. Requires `taskId` in loop context — calls from interactive threads with no backing task return an error. Validates `model` against live cluster routes (`resolveModel`), warning rather than failing if recent thread images exceed the target model's vision capability.

### `hostinfo`

Formats live cluster topology from `hosts`, `sync_state`, `host_meta`, and `client_sessions`: hub/spoke roles, online vs `STALE` (> 120s since `modified_at`), inbound sync HLC age and error counts, negotiated `sync_crypto` / PSK peer membership, advertised models, MCP servers, platform connectors, and attached client sessions. Prefer `hostinfo` over `## Orientation` whenever a decision depends on current peer reachability.

### `show`

Stages 1–20 inline media items (`image/*`, `video/*`, `audio/*`) to render after your reply text in the Web UI and `boundless` (which draws PNGs inline and links other media). Each item sets either a VFS `path` (resolved against `/home/user`, up to 50 MiB, snapshotted into `files` under `shown-media/<id>/<name>`) or an `http(s)` `url`, plus optional `caption` and `media_type`. Host-disk files in a `boundless` workspace are not in the VFS — move them to `"main"` with `boundless_copy` before passing `path`. Shown media never replays into model context on later turns.

### `daemon`

Restarts this host's daemon or rolls it onto a local build, executed by the daemon itself outside the `boundless` OS sandbox, so a sandboxed session never needs to signal the daemon, write `<data_dir>/daemon.restart`, or copy binaries into the install dir. `status` reports whether `bound supervise` runs this daemon, why control is refused, and the last rollover outcome. `restart` requests a drained supervised restart: in-flight turns (including the calling one) finish and persist before the supervisor respawns the daemon. `rollover` takes an absolute `path` on the daemon host — a build directory such as `<repo>/dist` (`bound` or `bound-<target>` inside) or one `bound` binary — checks that it is a native executable whose `--version` names `bound` and that its `service preflight` passes against a copy of the live database, then launches a detached `bound service upgrade --local` (swap, drained restart, stability watch, rollback). Both refuse unless the daemon runs under `bound supervise`; rollover also refuses a daemon running from source. Only one restart or rollover per daemon process; call `status` after the daemon returns to read the outcome. The same actions are served on loopback-only `GET /api/daemon/status`, `POST /api/daemon/restart`, and `POST /api/daemon/rollover` (`x-bound-daemon-control: 1` header required).

### `memory`

Manages the synced knowledge graph (`semantic_memory` and `memory_edges`): `store`, `forget`, `search`, `connect`, `disconnect`, `traverse`, `neighbors`. On the main agent, optional `agent_name` targets an active auxiliary identity's memory namespace; inside an auxiliary agent, `agent_name` is ignored and operations stay walled to that aux's own namespace. `search` returns 100-char FTS5 snippets — read full bodies via `query`. See `references/memory.md` for tiers, pinned caps, and `CANONICAL_RELATIONS`.

### `skill`

Manages skills (`activate`, `list`, `read`, `deactivate`) across local skills (stored in `files`, imported from `/home/user/skills/<name>/` on first activation) and MCP-served skills (`<server>/<name>`). `activate` snapshots the skill into `skills`/`files` and pins its `SKILL.md` into the activating thread; `deactivate` drops the skill from the current thread's pinned block on the next cold rebuild without affecting other threads. Permanent skill deletion is operator-only (`boundctl skill delete` / `DELETE /api/skills/:id`). See `skill-authoring` before creating or editing a skill.

### `aux`

Manages and runs persona-scoped auxiliary agents (`action`: `define` | `update` | `retire` | `list` | `invoke`). Activate the `aux-agents` skill before defining an identity or writing nontrivial dispatch prompts.

- **Identity lifecycle (`define`, `update`, `retire`, `list`)** — each identity has a `^[a-z0-9]+(-[a-z0-9]+)*$` name, a `persona` describing temperament and working habits (never a one-off job spec), optional `tools` allowlist, and optional logical `model_hint`. `define` rejects duplicate active names so memory namespaces do not fragment; `retire` hides an identity from `list`/`invoke` while leaving its memories readable.
- **Execution (`invoke`)** — runs `instructions` in a fresh child thread (`AuxAgentLoop`, capped at 20 concurrent invocations per host), with optional per-call `model`, reasoning `effort`, and `background: true` (returns a placeholder immediately and re-wakes the parent thread with the final assistant text on completion). When the parent thread has an attached client session, the aux inherits allowed `boundless_*` tools and resolves them inline; if the parent session requires client tools that no live session can serve, dispatch rejects upfront.

### `yard`

Runs a deterministic QuickJS generator (`function* main(input)`) with zero ambient I/O to keep multi-step fan-out intermediates out of conversation history; only `{ result, trace_id, usage }` returns to context. Activate `yard-recipes` before writing a nontrivial program.

- **Effects:** `tool(name, args)` dispatches any tool in your current registry (including `boundless_*` client tools, awaited inline without re-waking a second loop); `aux(name, instructions, options?)` runs a synchronous aux loop (`background: true` is rejected; unavailable when Yard runs inside an aux); `infer(modelId, { prompt, input?, schema?, max_tokens?, schema_retries? })` makes a toolless single-shot model call (with JSON schema validation/retry when `schema` is set); `all(effects, { concurrency?, errors? })` and `sequence(effects)` compose them.
- **Input & budgets:** JSON-encoded object or array strings passed as `input` are automatically parsed before entering QuickJS; scalar strings pass through unchanged. Optional root `budget` (`{ timeout_seconds, concurrency }`) bounds the entire tree; nested `tool("yard", ...)` calls must omit `budget`.

## Server VFS and client workspace tools

Server tools operate on the Bound Main Station VFS (`references/sandbox.md`), resolving relative paths against `cwd` (default `/home/user`) and rejecting host-shaped paths like `C:\...`:

- **`bms_read`** — reads `path` or `paths` in `LINE:HASH|content` format (2,000 lines / 50 KB per-file default cap).
- **`bms_write` / `bms_edit`** — atomic full-file writes and `LINE:HASH` range replacements, confined to `/home/user`, `/tmp`, and writable mounts (`/mcp` is read-only).
- **`bms_search`** — regex or `fixed_strings` search returning `path:line:hash:preview` anchors across `path` / `paths`.
- **`bms_read_structure` / `bms_find_symbol` / `bms_ast_query`** — tree-sitter declaration outlines, identifier definition/reference lookup, and preset/S-expression AST queries with `LINE:HASH` anchors.
- **`bms_bash`** — runs POSIX shell commands in the `unkernel` Linux guest (supports `cwd`, `timeout`, and `background: true`), with bridged host commands on `PATH` (`workspool`, `bms-mcp`, and MCP server CLIs).
- **`retrieve_task`** — no-op stub matching the synthetic `retrieve_task` call the scheduler injects on task wakeup. Never call it; your task payload is already in context.

On a **`boundless`** session, client tools target the Boundless Satellite Station (the host working directory):

- **File, search, and tree-sitter tools:** `boundless_read` (single `file_path` or `paths`), `boundless_read_structure`, `boundless_write`, `boundless_edit`, `boundless_search`, `boundless_find_symbol`, `boundless_ast_query`. Prefer these over shelling out to `sed`, `grep`, or `python`.
- **Shell tool (platform-named):** `boundless_bash` (POSIX shells), `boundless_pwsh` (PowerShell), or `boundless_cmd` (`cmd.exe`), resolved from the client host's shell; supports `cwd`, `timeout`, and `background: true` (outside Yard). Check your live tool list — a session may register `boundless_pwsh` instead of `boundless_bash`, or omit the shell tool entirely.
- **Cross-station & host helpers:** `boundless_copy` transfers files directly between `"main"` (VFS) and `"satellite"` (host disk); `boundless_processes` (POSIX only) lists user processes and signals descendants spawned by this session's shell commands; `boundless_mcp_tasks`, `boundless_mcp_resources`, and `boundless_mcp_prompts` appear when boundless-local MCP servers are running.

## MCP commands in `bms_bash`

Each daemon-connected or peer-proxied MCP server listed under `### Additional MCP Commands` is invoked inside `bms_bash` as `<server> <subcommand> [--flag value ...]`:

- Run `<server> --help` to list subcommands and `<server> <subcommand> --help` for parameter schemas. Repeated `--flag a --flag b` arguments coerce to arrays when the tool schema expects one; avoid flag values starting with `--` in argv mode.
- MCP Tasks flags on server commands: `<server> --tasks` lists recorded tasks, `<server> --task-resume <id>` awaits a task's result, and `<server> --task-cancel <id>` cancels it.
- MCP resources are mounted read-only at `/mcp/<server>/...` for `bms_read`, `bms_search`, and `bms_bash` (`prompts`, `prompt`, `resource-templates`, and `complete` handle MCP prompts and URI templates when registered).
- `bms-mcp` (`install`, `list`, `inspect`, `remove`) manages cluster-replicated MCP servers jailed inside the `unkernel` guest under `/home/user/mcp-servers/<name>/`.
