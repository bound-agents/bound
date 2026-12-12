# Tools Reference

Your live tool declarations are the source of truth for which tools exist in this thread and what parameters they take. Calling an unregistered name fails immediately, and availability changes with the thread's agent identity, attached client session, and connector bindings. This file covers only the contracts and guards that parameter descriptions leave out.

## Tool families

1. **Native agent tools** — JSON-schema tools built into Bound (`packages/agent/src/tools/index.ts`). The main agent gets the whole set; an auxiliary agent gets the set minus the capability boundary below, further narrowed by the identity's optional `tools` allowlist.
2. **Server VFS and sandbox tools (`bms_*`)** — act on the synced database-backed VFS; `bms_bash` runs in the `unkernel` Linux guest. A scheduled task firing arrives as a `<task-wakeup>` developer message carrying the run number and payload; earlier firings in the thread appear as one-line collapsed markers.
3. **Client workspace tools (`boundless_*`)** — present only while a `boundless` TUI, `--acp`, or `--workspace` session is attached, relayed automatically when the loop runs on another host. They act on the operator's host checkout, not the VFS. The shell tool is named for the client's shell (`boundless_bash`, `boundless_pwsh`, or `boundless_cmd`) and may be absent.
4. **Platform connector tools and MCP commands** — connectors register `connector` plus platform tools scoped by thread binding (`references/connectors.md`). Connected MCP servers expose CLI commands inside `bms_bash`, listed under `### Additional MCP Commands` in `## Orientation`.

Native set: `advisory`, `archive`, `aux`, `cancel`, `daemon`, `clusterinfo`, `memory`, `model_hint`, `notify`, `purge`, `query`, `show`, `skill`, `task`, `yard`.

Aux exclusions: `aux`, `task`, `cancel`, `notify`.

## Native tool contracts

### `task`

- Each scheduled task runs in its own thread, so its turns never consume the caller's context window.
- A task inherits `owner_user_id` from the live calling thread and keeps it across execution threads, cron rotations, retries, child tasks, and hosts. That owner is what lets the task `notify` the same user's threads while cross-user targets stay denied. Legacy `NULL`-owner user tasks without system-producer provenance park with `task ownership unresolved`; cancel and reschedule them from the owning user's thread.
- `payload` carries the instructions the task thread receives. When `payload` is omitted or blank, a nonblank `task_description` is used as the payload.
- Cadence and dependencies cannot be edited in place (`action="update"` changes runtime settings only); cancel and reschedule instead.

### `cancel`

Three task classes refuse `cancel` and are skipped by `payload_match` sweeps: `heartbeat` and `consolidation` (perpetual system tasks the scheduler re-arms), and event tasks backing a live `webhooks`, `checks`, or `connector_handles` row (retire the webhook or check, or `detach` the handle). Background `aux` runs have no `background_id`; MCP Tasks on upstream servers cancel through `<server> --task-cancel <id>` in `bms_bash` or `boundless_mcp_tasks`.

### `query`

Runs on a read-only connection. It refuses `change_log`, `durable_work`, raw page virtual tables (`sqlite_dbpage`, `dbstat`), and secret columns (`credentials.ciphertext`, `credentials.nonce`, `webhooks.secret`), so name non-secret columns explicitly when inspecting `credentials` or `webhooks`. See `references/trace-queries.md` for join recipes.

### `notify`

Sends a message to another live thread owned by the same user and triggers inference there, routed to the host holding that thread's live client session. By default it waits for the correlated reply (up to `timeout`) and returns early if the target turn errors or aborts; a timeout leaves the message queued. `background: true` returns once the message is queued; use it for nudges and reminders.

It refuses self-targets, cross-user targets, and aux threads with no `AuxAgentLoop` running on this host. A running aux thread receives the message before its next model call and never replies, so delivery there is always background. A `boundless` target with no live session still queues, with a warning that client tools wait for reconnect.

### `archive`

Threads referenced by a live `webhooks`, `rss_feeds`, `checks`, or `connector_handles` row, or by an active task, are refused on explicit `thread_id` and skipped by `older_than` sweeps.

### `aux`

Activate the `aux-agents` skill before defining an identity or writing a nontrivial dispatch. An identity's `persona` describes temperament and working habits, never a one-off job. Each `invoke` runs in a fresh child thread. When the parent has an attached client session, the aux inherits the allowed `boundless_*` tools; dispatch rejects upfront if the parent needs client tools no live session can serve.

### `yard`

Activate `yard-recipes` before writing a nontrivial program. The QuickJS generator has no ambient I/O; only `{ result, trace_id, usage }` returns to context, which keeps fan-out intermediates out of history. `aux(...)` effects are synchronous and unavailable when Yard runs inside an aux, and nested `tool("yard", ...)` calls must omit `budget`.

### `memory`

On the main agent, `agent_name` targets an active aux identity's namespace; inside an aux, it is ignored and operations stay in that aux's namespace. `search` returns snippets only, so read full bodies through `query`. See `references/memory.md`.

### `skill`

`activate` snapshots the skill and pins its `SKILL.md` into the activating thread; `deactivate` drops it from this thread's pinned block on the next cold rebuild without touching other threads. Permanent deletion is operator-only. See `skill-authoring` before creating or editing a skill.

## MCP commands in `bms_bash`

Each server under `### Additional MCP Commands` runs as `<server> <subcommand> [--flag value ...]`; `<server> --help` and `<server> <subcommand> --help` print the live schemas. Repeated flags coerce to arrays when the schema expects one. `<server> --tasks`, `--task-resume <id>`, and `--task-cancel <id>` manage MCP Tasks. MCP resources mount read-only at `/mcp/<server>/...`. `bms-mcp` manages cluster-replicated MCP servers jailed inside the `unkernel` guest.

**Per-server on/off toggle (#167).** The operator can switch any MCP server off cluster-wide: host-local `mcp` config, cluster-registered remote, BMS-jailed, and built-in servers alike. A switched-off server's commands disappear from `### Additional MCP Commands` on every host until it is switched back on; it is not uninstalled and keeps its config and credentials. The toggle is a replicated `cluster_config` row keyed `mcp.disabled_server:<name>` (present = off). Operators flip it with `boundctl mcp disable <name>` / `boundctl mcp enable <name>`, the web UI's per-server switch, or `PUT /api/mcp/servers/<name>/enabled` with `{ "enabled": boolean }`. Per-tool switches use `mcp.disabled_tools:<server>`. When a server you expect is missing, check `SELECT key FROM cluster_config WHERE key LIKE 'mcp.disabled_server:%' AND deleted = 0` before assuming it is disconnected; do not flip the toggle yourself unless the operator asks.
