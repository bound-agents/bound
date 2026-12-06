---
title: Schedule recurring and event-driven tasks
description: Schedule deferred, cron, and event-driven tasks, chain dependencies, bind headless workspaces, and manage tasks in Timetable.
---

Use Bound's scheduler to run one-time follow-ups, recurring cron jobs, and event-driven workflows. Scheduled tasks execute through the same agent loop as interactive threads and replicate across hosts so each firing runs on one host.

## Prerequisites

- A running Bound server.
- For unattended repository tasks, the `boundless` terminal client running in `--workspace` mode against a Git repository.

## Schedule a task

Ask the agent to schedule a task in any thread. Describe when the task should run and what the agent should do when it fires.

### One-time follow-ups

Specify a relative delay (in seconds, minutes, hours, or days) or ask the agent to queue a task to run immediately:

```text
In 2 hours, check whether the staging migration finished and summarize any errors.
```

### Recurring schedules

Specify a recurring cadence in plain language or with a five-field cron expression (`minute hour day month weekday`):

```text
Every weekday at 9:00 AM (0 9 * * 1-5), review open pull requests and post a morning summary.
```

### Event-driven tasks

Ask the agent to wait for an event, such as an advisory approval, before running a follow-up action:

```text
Propose the routing update as an advisory, then schedule a task to apply the change and verify health once the advisory is approved.
```

See [Scheduled work](/bound/reference/agent-tools/#scheduled-work) and [Agent system](/bound/concepts/agent-system/) for how triggers enter the agent loop.

## Chain dependent tasks

Ask the agent to run a follow-up task after an earlier task finishes. Specify whether the follow-up should run only when the earlier task succeeds, and whether the agent should pass the full output, only the completion status, or a file reference for large results:

```text
After the nightly security audit finishes successfully, pass its findings to a follow-up task that opens issues for each high-severity item.
```

## Control context, models, and failure alerts

Specify runtime behavior in plain language when scheduling or updating a task:

- **Stateless runs:** Ask for a task to run without prior thread history so each firing starts from a clean context. This fits recurring checks and event handlers that do not depend on earlier conversation turns.
- **Model pinning:** Pin a task to a specific model ID, logical model, or cluster role such as `fast`. Bound validates the model against available cluster models when scheduling or updating the task.
- **Model fallback:** Allow fallback so Bound uses the model's fallback chain if the pinned model is unavailable when the task fires, while keeping the saved preference intact. Without fallback enabled, an unavailable literal model parks the task.
- **Failure alerts:** Set how many consecutive failures trigger an operational advisory. The default threshold is 3.

## Bind unattended coding tasks to a workspace

Scheduled tasks have no interactive terminal attached. To give an unattended task access to host file and shell tools, run a headless workspace session against the target Git repository:

```bash
boundless --workspace ~/src/my-repo
```

By default, the workspace registers under the directory name (`my-repo`). Override the name with `--workspace-name`.

Ask the agent to schedule the task against that workspace:

```text
Schedule a stateless task every night at 3:00 AM on workspace my-repo to run the test suite and report any new failures.
```

Use `name` to target any host serving that workspace, or `name@host` to target a specific host. Bound gives each bound thread an isolated Git worktree and applies the same write-confinement sandbox as an interactive `boundless` session. See [Serve unattended threads from a workspace](/bound/interfaces/boundless/#serve-unattended-threads-from-a-workspace) for worktree cleanup and host options.

## Inspect, update, and cancel tasks

### Manage tasks in Timetable

1. Open **Timetable** in the web UI.
2. Filter tasks by status (`pending`, `running`, `failed`, `cancelled`, or `completed`).
3. Select a task row to inspect its ID, run count, failure count, schedule, host, and thread.
4. Select **History** to toggle stateless execution or **Fallback** to toggle model fallback.
5. Select **Cancel** and then **Confirm** to cancel an active or pending task.

See [Timetable](/bound/interfaces/web-ui/#timetable) for an overview of the view.

### Update a task

Ask the agent to change a task's history mode, model, fallback setting, or failure alert threshold without rescheduling it, or update the same settings from the command line with `boundctl`:

```bash
boundctl task update <task-id> --no-history --model fast --alert-threshold 5
```

Replace `<task-id>` with the task's ID from **Timetable**. To return a task to the cluster default model, ask the agent to clear its pinned model or pass `--model ""` to `boundctl`. Schedule triggers and task instructions cannot be edited in place; cancel the task and schedule a replacement.

### Cancel a task

Ask the agent to cancel a task by name or ID, or cancel it from **Timetable**:

```text
Cancel the morning pull request summary task.
```

Heartbeat tasks cannot be cancelled directly. Tasks that back a live webhook or platform connector handle stay protected while that binding exists; delete the webhook or detach the connector handle to retire them.
