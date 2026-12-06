---
title: Schedule recurring and event-driven tasks
description: Schedule deferred, cron, and event-driven tasks, chain dependencies, bind headless workspaces, and manage tasks in Timetable.
---

Use Bound's scheduler to run one-time follow-ups, recurring cron jobs, and event-driven workflows. Scheduled tasks execute through the same agent loop as interactive threads and replicate across hosts so each firing runs on one host.

## Prerequisites

- A running Bound server.
- For unattended repository tasks, the `boundless` terminal client running in `--workspace` mode against a Git repository.

## Schedule a task

Ask the agent to schedule a task in any thread, or invoke the `task` tool with `action: "schedule"`. Every scheduled task takes exactly one trigger (`delay`, `cron`, or `on_event`) and instructions in `task_description` or `payload` (when both are provided, `payload` takes precedence).

### One-time deferred tasks (`delay`)

Use `delay` with a positive integer and unit (`s`, `m`, `h`, or `d`), or pass `now`, `immediate`, or `0` to dispatch on the next scheduler poll:

```text
Schedule a deferred task in 2h to check whether the staging migration finished and summarize any errors.
```

Underlying `task` parameters:

```json
{
  "action": "schedule",
  "delay": "2h",
  "task_description": "Check whether the staging migration finished and summarize any errors."
}
```

### Recurring cron tasks (`cron`)

Use `cron` with a five-field expression (`minute hour day month weekday`):

```text
Schedule a cron task at "0 9 * * 1-5" to review open pull requests and post a morning summary.
```

Underlying `task` parameters:

```json
{
  "action": "schedule",
  "cron": "0 9 * * 1-5",
  "task_description": "Review open pull requests and post a morning summary."
}
```

### Event-driven tasks (`on_event`)

Use `on_event` to wake a task when a matching event fires, such as an advisory transition (`advisory:approved:<id>`, `advisory:created:friction`, or `advisory:resolved:<id>`):

```json
{
  "action": "schedule",
  "on_event": "advisory:approved:advisory-id",
  "task_description": "Apply the approved configuration change and verify health."
}
```

See [Scheduled work](/bound/reference/agent-tools/#scheduled-work) and [Agent system](/bound/concepts/agent-system/) for how triggers enter the agent loop.

## Chain dependent tasks

Build multi-step workflows by linking a downstream task to an upstream task ID:

- **`after`:** Waits until the specified task ID finishes before the downstream task can run.
- **`require_success`:** Set to `true` so the downstream task stays blocked if the upstream task fails.
- **`inject_mode`:** Controls how Bound passes upstream outcomes into the downstream task:
  - `results` (default): Injects the dependency's output into the downstream context.
  - `status`: Injects completion status without full output text.
  - `file`: Passes a file reference when upstream output is large.

Example follow-up task that runs only if an earlier audit task succeeds:

```json
{
  "action": "schedule",
  "delay": "now",
  "after": "<upstream-task-id>",
  "require_success": true,
  "inject_mode": "results",
  "task_description": "Open issues for each high-severity finding from the audit."
}
```

## Control context, models, and failure alerts

Tune how a scheduled task loads history, selects models, and reports failures:

| Parameter | Default | Purpose |
| --- | --- | --- |
| `no_history` | `false` | Set to `true` to skip loading prior thread messages on each run. Useful for stateless cron jobs and event handlers. |
| `model_hint` | Cluster default | Pin the task to a model ID, logical model, or alias. Validated against available cluster models when scheduled or updated. |
| `allow_fallback` | `false` | Set to `true` to use the model's fallback chain if `model_hint` is unavailable at fire time while keeping the stored hint unchanged. When `false`, an unavailable literal model parks the task. |
| `alert_threshold` | `3` | Number of consecutive failures before Bound creates an operational advisory. Must be greater than `0`. |

## Bind unattended coding tasks to a workspace

Scheduled tasks have no interactive terminal attached. To give an unattended task access to host file and shell tools (`boundless_*`), run a headless workspace session against the target Git repository:

```bash
boundless --workspace ~/src/my-repo
```

By default, the workspace registers under the directory name (`my-repo`). Override the name with `--workspace-name`.

Pass `workspace` when scheduling the task:

```json
{
  "action": "schedule",
  "cron": "0 3 * * *",
  "workspace": "my-repo",
  "no_history": true,
  "task_description": "Run the test suite and report any new failures."
}
```

Use `name` to target any host serving that workspace, or `name@host` to target a specific host. Bound gives each bound thread an isolated Git worktree and applies the same write-confinement sandbox as an interactive `boundless` session. See [Serve unattended threads from a workspace](/bound/interfaces/boundless/#serve-unattended-threads-from-a-workspace) for worktree cleanup and host options.

## Inspect, update, and cancel tasks

### Manage tasks in Timetable

1. Open **Timetable** in the web UI.
2. Filter tasks by status (`pending`, `running`, `failed`, `cancelled`, or `completed`).
3. Select a task row to inspect its ID, run count, failure count, schedule, host, and thread.
4. Select **History** to toggle `no_history` or **Fallback** to toggle `allow_fallback`.
5. Select **Cancel** and then **Confirm** to cancel an active or pending task.

See [Timetable](/bound/interfaces/web-ui/#timetable) for an overview of the view.

### Update a task with `task` or `boundctl`

Change mutable settings on an existing task without rescheduling it. The `task` tool's `update` action accepts `task_id` and any combination of `no_history`, `allow_fallback`, `model_hint`, and `alert_threshold` (omitted fields stay unchanged; pass `model_hint: ""` to return to the cluster default):

```json
{
  "action": "update",
  "task_id": "<task-id>",
  "model_hint": "fast",
  "no_history": true,
  "alert_threshold": 5
}
```

A running task cannot update itself through `task`; use `model_hint` to change the active turn's model. Schedule triggers and payloads cannot be edited in place; cancel the task and schedule a replacement.

From the command line, update the same settings with `boundctl`:

```bash
boundctl task update <task-id> --no-history --model fast --alert-threshold 5
```

### Cancel tasks with `cancel`

Ask the agent to cancel a task by ID or by matching text in its payload:

```json
{
  "task_id": "<task-id>"
}
```

```json
{
  "payload_match": "morning summary"
}
```

Heartbeat tasks cannot be cancelled. Tasks that back a live webhook or platform connector handle stay protected while the binding exists; delete the webhook or detach the connector handle to retire them.
