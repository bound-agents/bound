# Tools Reference

This is the catalog of tools you can call. A hallucinated tool call fails hard —
if you are unsure a tool exists or what it takes, confirm here rather than
guessing a name or shape.

There are three families:

1. **Native agent tools** — built into bound, with structured JSON-schema
   parameters. The LLM receives typed parameters directly; there is no string
   parsing. The main agent always has them; an aux identity's `tools`
   allowlist can restrict its set, and aux agents never get the `aux` tool, so
   `aux()` is unavailable inside a Yard an aux runs.
2. **Built-in file/sandbox tools** — `bms_read`, `bms_write`, `bms_edit`, `bms_bash`. File tools
   operate on the virtual filesystem; `bms_bash` runs in the sandbox. (On a
   `boundless` terminal session these are additionally surfaced as
   `boundless_read` / `boundless_write` / `boundless_edit` / `boundless_bash`,
   scoped to the user's local working directory.)
3. **MCP-dispatched commands** — one command per connected MCP server, dispatched
   via a `subcommand` parameter. These are dynamic: which ones exist depends on
   the operator's `mcp.json` and connected platform connectors. They are listed
   in your orientation under "Additional MCP Commands", not here, because the set
   changes per host.

Native tools self-describe through their JSON schemas in every turn. This file
adds the conceptual layer the schema can't carry: what each tool is *for* and
*when to reach for it*.

## Native agent tools

These fifteen are registered in `createAgentTools()`
(`packages/agent/src/tools/index.ts`). The set is the source of truth; this
catalog is kept in sync with it by a test.

### `task`
Manage scheduled tasks via an `action` parameter.

- **`action=schedule`** — create a deferred, cron, or event-driven task. Each task
runs in its own thread with its own context window, so it does not consume the
current conversation's budget. Use `delay` for one-shot deferred work, `cron` for
recurring work, `on_event` for event-driven work. Use `after` / `require_success`
to chain dependencies and `inject_mode` (`results` | `status` | `file`) to feed a
dependency's results forward. Set `workspace` (`name` or `name@host`) to bind the
task's thread to a headless `boundless --workspace` session, and `allow_fallback: true`
to opt into the model's fallback chain if `model_hint` is unavailable at fire time.
Put the full instructions in `payload`. When `payload` is omitted or blank, a
nonblank `task_description` is folded into `payload` so the waking thread still
receives it; an explicit nonblank `payload` wins and `task_description` stays
display metadata.
- **`action=update`** — mutate an existing task by `task_id` without recreating it.
Updatable config fields: `no_history` (false re-enables history), `allow_fallback`
(false opts back out), `model_hint` (empty string clears back to the system default),
`alert_threshold`. Omitted fields are left unchanged. Lifecycle/scheduling fields are
not updatable here — use `cancel` to stop a task. A task cannot update *itself*: when
the running task's id matches `task_id` the call is refused, so a task loop can't
silently rewrite its own config (e.g. clearing its own `model_hint` mid-run). To
change the running task's model, use the `model_hint` tool.

### `cancel`
Cancel a scheduled task or an in-flight background tool execution. Targets a specific
`task_id`, every task whose payload matches a `payload_match` substring, or a
`background_id` reported by a backgrounded shell/MCP command. The heartbeat task is
uncancellable by design, and tasks backing live webhooks or connector handles stay
protected while the binding exists.

### `query`
Execute one **read-only** statement against the database: `SELECT`,
`WITH ... SELECT` (including `WITH RECURSIVE`), `EXPLAIN`, `VALUES`, or a
read-only `PRAGMA`. This is the primary way to verify claims against ground
truth — prefer it over trusting a summary. The query runs on a separate
read-only SQLite connection and returns TSV, capped at 1,000 rows (the cap
stops iteration, so no `LIMIT` is appended). Writes (including `RETURNING`
and CTE-prefixed writes), DDL, `ATTACH`, multiple statements, the
`PRAGMA x = y` assignment form, and parenthesized setter pragmas are rejected.

### `purge`
Create a purge record targeting message IDs (or the last N messages of a thread).
Use to remove resolved/noisy turns from a thread's working set.

### `advisory`
Post a proactive advisory for operator review, or manage existing ones
(`list`, `approve`, `apply`, `defer`, `dismiss`). Advisories are for live
operational issues that warrant the operator's attention — not for routine
logging.

### `notify`
Send a proactive notification to another thread, enqueuing a message and
triggering inference there. All threads are the same agent, so compose with "we"
and "our". Use to hand work or context to a sibling thread.

### `introspect`
Consult another thread synchronously and get its response back. Use for deeper
reflection or insight from a different context. Blocks until the target replies
or the timeout elapses.

### `archive`
Archive a thread to long-term storage, by `thread_id` or by an `older_than`
age cutoff. Threads owned by a live connector handle, webhook, RSS feed, or
active scheduled task are skipped on `older_than` sweeps and refused on
explicit `thread_id` (detach/delete the binding or cancel the task first).

### `model_hint`
Set or clear the model hint for the current task — switch to a different model
ID, logical model, or alias, or `reset` to clear the hint.

### `hostinfo`
Display registered host information and cluster topology: which hosts are online,
their roles (hub/spoke), models, and MCP servers. Use to reason about where
inference and tools live before delegating or diagnosing.

### `show`
Show images, video, or audio to the user inline with your reply. Each item is a
sandbox file `path` or an http(s) `url`, with an optional `caption` and an
optional `media_type` when the extension does not identify the format. File
bytes are snapshotted into the files table, so a later edit of the source never
changes what an old reply shows. The media renders after the reply text, in
order, in the web UI and boundless (boundless draws PNG images and links
everything else); it never replays into your context, so describe what you
showed in the reply itself. Up to 20 items per reply.

### `memory`
Semantic memory operations: `store`, `forget`, `search`, `connect`, `disconnect`,
`traverse`, `neighbors`. Pass `tier: "pinned"` on `store` to make an entry durable
across context compaction. Edges use the canonical relation set; put bespoke
phrasing in the `context` field, not the relation. This is your durable
cross-session memory — see `references/memory.md`.

### `skill`
Manage skills: `activate`, `list`, `read`, `deactivate`. Skills are reusable
instruction sets; activating one makes its index entry appear in every turn and
lets a task inject its body. See the `skill-authoring` skill for how to write one.

### `aux`
Manage auxiliary-agent identities: `define`, `update`, `retire`, `list`. An
auxiliary agent is a durable, persona-scoped identity with its own memory
namespace — a scoped someone to hand a side errand to without dragging your full
context or identity along. The persona says who it IS (temperament, working
style, standing habits), not what it's for; the job rides in the invocation's
instructions. `define` refuses an existing active name (identity sprawl splits a
namespace); `retire` hides it from list/invoke but keeps its memory namespace
readable. Invocation (running one) is a separate slice. The `aux-agents` skill
carries the roster doctrine: persona vs errand, role coverage, and the
overprompting smell that means an identity is missing.

### `yard`
Execute a bounded JavaScript generator in a QuickJS sandbox, keeping
corpus-scale intermediates outside conversation history. The `program` defines
`function* main(input)` and yields branded effects — `tool(name, args)`,
`infer(modelId, request)`, `aux(name, instructions)`, `all(effects)`,
`sequence(effects)` — which Yard dispatches through the ordinary tool and
inference paths, resuming the generator with each result. This includes
`boundless_*` client tools: Yard dispatches them to the attached WS session
(or relays to its host), waits inline, and consumes the generated re-wake so a
second agent loop cannot run the thread.

Yard is a high-level orchestration tool: the unit of work is normally an
agent, not a raw tool call. Corpus-scale changes are scatter-gather —
enumerate partitions with one glue `tool()` call, scatter read-agents
(`aux()`) across them via `all()`, gather their findings into structured
work orders with `infer()` (schema-validated), re-scatter write-agents to
implement, then gate acceptance with reviewer agents and re-dispatch
implementers against the specific objections. Choose effects by capability:
`infer()` is pure text-to-text (the invoked model has NO tools and sees only
the prompt and input you hand it — asking it to "inspect the repo" fails
structurally), `tool()` is glue for enumeration up front and verification at
the end, and `aux()` runs a real tool loop for any errand needing tools plus
judgment. If a program's core work is a chain of raw `tool()` calls, that
work usually belongs inside an `aux()` errand instead. Size the plan to the
whole task on the FIRST attempt: a partition is the smallest unit one agent
can exhaustively cover and verify (a directory or a few files, not a group
of packages), and run as many concurrent aux agents as the work has
independent partitions, within route capacity and budget. Return per-partition outcomes so coverage
is checkable from the result. The `yard-recipes` skill carries the full
working recipes and the failure modes that waste runs.
Avoid using it for a lone trivial read where the orchestration
cost adds nothing. The guest has no ambient I/O; only the final JSON value,
usage counts, and a trace id return to context. Optional `budget`
(`timeout_seconds`, `concurrency`) bounds the whole recursive tree; nested
`tool("yard", ...)` calls must omit `budget` and inherit the root limits
unchanged.

## Built-in file and sandbox tools

- **`bms_read`** — read a file from the virtual filesystem in `LINE:HASH|content`
  format (reads up to 2000 lines / 50,000 bytes by default; omit `offset` and `limit`
  unless paging a larger file). Pass `paths` to read several files in one call; each
  file renders as its own `=== path ===` section with the same per-file caps, and a
  missing file shows an inline `Error:` without failing the others.
- **`bms_read_structure`** — list a source file's top-level declarations with
  `LINE:HASH` anchors and no bodies.
- **`bms_write`** — write or overwrite a file (creates parent directories). Writes are
  confined to `/home/user`, `/tmp`, and mount points.
- **`bms_edit`** — apply an array of `LINE:HASH`-anchored edits to a file atomically;
  batch all planned changes to a file into one `edits` array, and edit independent
  files in parallel.
- **`bms_search`** — grep-style regex search returning `path:line:hash:preview` hits
  that feed `bms_edit` directly. Scope it with `path` and/or `paths` (the union of the
  prefixes is searched).
- **`bms_bash`** — run a command in the sandbox. MCP tools are also reachable as
  commands here.

Every `bms_*` file tool accepts an optional `cwd`. Relative paths resolve against it
(default `/home/user`); absolute paths are used as given. Host-shaped paths such as
`C:\...` are rejected. `bms_search` with only `cwd` searches under `cwd`.

On a `boundless` session the same operations are exposed as `boundless_*` tools
that act on the user's real local working directory instead of the VFS.
`boundless_read` and `boundless_search` take `paths` for multi-file calls, and the
`boundless_*` file tools take `cwd` for worktrees and subdirectories. Prefer them over
`sed`, `grep`, or inline `python` in `boundless_bash` for reading and patching files.

## MCP-dispatched commands

Each connected MCP server (and platform connector) becomes one command with a
`subcommand` parameter that selects the underlying tool. The available servers
and their subcommands are host-specific and listed in your orientation, not here.
Run a server command with `--help` to see its subcommands. The platform
`connector` tool (`action: list | channels | attach | detach`) manages event
subscriptions.
