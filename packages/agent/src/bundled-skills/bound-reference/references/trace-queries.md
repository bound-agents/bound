# Trace Query Map

Bound's synced operational tables record a cluster-wide trace at turn and tool-call granularity. Use the read-only `query` tool with the join keys below instead of re-deriving table relationships from scratch.

## Canonical join keys

- **`thread_id` links a conversation's rows.** `threads.id` = `turns.thread_id` = `messages.thread_id` = `tasks.thread_id` = `client_sessions.thread_id`.
- `threads.parent_thread_id` → `threads.id` (with `threads.agent_id` → `agents.id`) — child threads spawned by auxiliary-agent (`aux` / `yard`) invocations.
- `turns.task_id` → `tasks.id` — scheduled or event task that triggered the turn (`NULL` on interactive and aux turns). `turns.dag_root_id` exists in the schema but is not populated by the loop; trace task fan-outs through `tasks.origin_thread_id` and `tasks.depends_on`.
- `tasks.origin_thread_id` — thread that scheduled the task. `tasks.depends_on` — upstream task ID (or JSON array of IDs). `tasks.thread_id` — thread where the task executes.
- `messages` tool pairing — `role = 'tool_call'` stores a JSON array of blocks in `content` (`type = 'tool_use'`, `id`, `name`, `input`) with `tool_name IS NULL`; each matching `role = 'tool_result'` row stores that call's `tool_use.id` in `messages.tool_name` and the execution outcome in `messages.exit_code`.
- `turns.host_origin`, `turns.relay_target`, `turns.route_id` — `host_origin` is the trigger host's `site_id` (`hosts.site_id`), `relay_target` is the remote inference host's `host_name` (`NULL` when local), and `route_id` is `${site_id}:${provider}:${backend}` (`turns.substituted_from` names the requested logical model when refusal fallback substituted another).
- `client_sessions.thread_id` + `site_id` + `connection_id` (`WHERE deleted = 0`) — which host holds a live `boundless` or web WebSocket attachment for the thread.

Synced tables carry no SQL `FOREIGN KEY` constraints because out-of-order sync replay would violate them, and rows soft-delete via `deleted = 1` — include `deleted = 0` in operational queries.

## Common questions → queries

**What did this conversation cost (including direct aux children)?**

```sql
SELECT
  SUM(cost_usd) AS cost_usd,
  SUM(tokens_in + COALESCE(tokens_cache_read, 0) + COALESCE(tokens_cache_write, 0)) AS prompt_tokens,
  SUM(tokens_out) AS output_tokens
FROM turns
WHERE deleted = 0
  AND (thread_id = '<thread_id>'
       OR thread_id IN (SELECT id FROM threads WHERE parent_thread_id = '<thread_id>' AND deleted = 0));
```

`turns.tokens_in` counts non-cached input tokens only; `tokens_cache_read` and `tokens_cache_write` are separate buckets. `cost_usd` is `NULL` when no pricing source matched.

**Which tasks or aux threads came from this thread?**

```sql
SELECT id, type, status, trigger_spec, thread_id, depends_on
FROM tasks
WHERE (thread_id = '<thread_id>' OR origin_thread_id = '<thread_id>')
  AND deleted = 0;

SELECT id, title, agent_id, created_at
FROM threads
WHERE parent_thread_id = '<thread_id>' AND deleted = 0
ORDER BY created_at;
```

Join `turns ON turns.task_id = tasks.id AND turns.deleted = 0` to inspect the turns a scheduled task produced.

**Is a thread attached to a live session, and on which host?**

```sql
SELECT cs.site_id, h.host_name, cs.connection_id
FROM client_sessions cs
LEFT JOIN hosts h ON h.site_id = cs.site_id AND h.deleted = 0
WHERE cs.thread_id = '<thread_id>' AND cs.deleted = 0;
```

**Which host and route served each turn, and did inference relay?**

```sql
SELECT created_at, model_id, status, host_origin, relay_target, relay_latency_ms, route_id, substituted_from
FROM turns
WHERE thread_id = '<thread_id>' AND deleted = 0
ORDER BY created_at;
```

`status` is `'ok'`, `'error'`, `'aborted'`, or `'open'` (legacy rows may be `NULL`, meaning ok). An `open` turn has started and not ended yet and has zero usage; leave it out of cost and count queries with `status IS NULL OR status <> 'open'`. `relay_target` is `NULL` when inference ran on `host_origin`.

**What tools ran in a thread, and which failed?**

```sql
SELECT
  json_extract(b.value, '$.name') AS tool,
  r.tool_name AS call_id,
  r.exit_code,
  r.created_at
FROM messages c,
  json_each(CASE WHEN json_valid(c.content) AND json_type(c.content) = 'array' THEN c.content ELSE '[]' END) b
LEFT JOIN messages r
  ON r.thread_id = c.thread_id
 AND r.role = 'tool_result'
 AND r.tool_name = json_extract(b.value, '$.id')
 AND r.deleted = 0
WHERE c.thread_id = '<thread_id>'
  AND c.role = 'tool_call'
  AND c.deleted = 0
  AND json_extract(b.value, '$.type') = 'tool_use'
ORDER BY c.created_at;
```

On executed tool results, `exit_code = 0` is success and `exit_code != 0` is failure (`exit_code IS NULL` appears on synthetic wakeup, purge, or repair rows rather than failed executions; a missing `r.call_id` means the call is still in flight or orphaned). For MCP subcommands, inspect `json_extract(b.value, '$.input.subcommand')`.

## Scope boundary

Database tables trace at turn and persisted-message granularity: they do not record sub-turn tool wall-clock duration or intra-batch execution order, and guest `workspool status` shows only aggregate spool metadata; row inspection requires operator `boundctl workspool list`. Per-span timings across loops and relays live in OpenTelemetry traces when OTLP export is configured.
