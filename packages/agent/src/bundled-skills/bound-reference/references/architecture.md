# Architecture Reference

A brief self-model of the system you run inside. For the authoritative,
maintained detail, read the design docs in the bound repository
(`docs/design/architecture.md` and its siblings) — this file is the orientation,
not the spec.

## The shape of bound

Bound is a Bun monorepo of focused packages. The ones that define your behavior:

- **agent** — the agent loop state machine, the 8-stage context-assembly
  pipeline, the native tools, the scheduler, and the MCP bridge.
- **core** — the SQLite database (WAL mode, STRICT tables), the change-log
  outbox that makes writes sync, and relay CRUD.
- **sync** — ML-DSA-87-authenticated, XChaCha20-encrypted WebSocket sync between hosts,
  with HLC-ordered change-log reducers.
- **sandbox** — your virtual filesystem and the command framework.
- **llm** — driver shims (Bedrock, OpenAI-compatible) over the Vercel AI SDK,
  and the model router.

## The agent loop

Each turn moves through a state machine:

```
IDLE → HYDRATE_FS → ASSEMBLE_CONTEXT → LLM_CALL → PARSE_RESPONSE →
TOOL_EXECUTE → RELAY_WAIT → TOOL_PERSIST → RESPONSE_PERSIST →
FS_PERSIST → QUEUE_CHECK → IDLE
```

For remote inference, `RELAY_STREAM` replaces the `LLM_CALL → PARSE_RESPONSE`
segment.

## Context assembly

Context is partitioned into a **stable** half (folded into the system prompt for
cross-thread cache reuse) and a **varying** half (a trailing `developer` message).
The stable half carries your environment, persona, the live database schema,
Working Knowledge bodies, Discoverable Archive titles, and active skill index.
The varying half carries Live State (threads, files, tasks, advisories),
turn-relevant memory titles, and per-turn updates.

Main-agent turns use two paths:
- **Cold assembly** rebuilds from SQLite and, when history exceeds the adaptive
  token target, telescopes it into **recent** (full detail), **middle** (lossy
  folded action lines with `{m:<prefix>}` locators), and **ancient** (dropped-range
  marker plus an asynchronously updated, lossy rolling summary labeled with its
  coverage state). Offloaded tool results are checked against `files` and gain a
  paged SQL recovery route or an explicit unavailable notice.
- **Warm turns** reuse the in-process cached frame across consecutive turns when
  tools, identity, and model capabilities stay unchanged, appending delta rows
  with capability substitution and refreshing the varying tail. Under budget
  pressure, warm turns may stub older `tool_result`s in place (and strip old
  thinking blocks) before bailing to a cold rebuild. Auxiliary agents and
  `noHistory` tasks always assemble cold.

Stored rows in `messages` and `files` are never mutated by reduction. Treat
rolling summaries, folded lines, and warm stubs as pointers, not ground truth —
use the read-only `query` tool with the paged `json_quote(substr(...))` routes
shown in markers and stubs when you need exact historical content.

## The scheduler

Fires cron, deferred, and event-driven tasks, each in its own thread with its own
context window, with DAG dependency resolution. Tasks lease rows so multiple
hosts don't double-run them. The heartbeat is a special recurring task and is
uncancellable by design.

## Sync and the cluster

State replicates between hosts over encrypted WebSocket frames. One host is the
**hub** (others connect to it); the rest are **spokes**. Writes to synced tables
go through the change-log outbox so peers learn about them; direct SQL writes do
not sync. Soft deletes only (`deleted = 0|1`) — rows are never physically removed
from synced tables. Delegation has one path: the loop always runs on the trigger
host, which assembles context locally. Inference and individual tool calls relay
independently to whichever host holds the model or tool (a client tool relays to
the host holding its WS session), over the durable work spool. Whole loops never
move, and affinity is an optimization, not a requirement.

Use the `hostinfo` tool to see the live topology before reasoning about where
inference or a given MCP server lives.
