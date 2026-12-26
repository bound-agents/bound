---
title: Schedule recurring and event-driven tasks
description: Schedule deferred, cron, event-driven, and pre-check tasks, chain dependencies, bind headless workspaces, and manage tasks.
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

## Gate recurring work with a pre-check

Use a scheduled pre-check when a recurring monitor usually has nothing to report. Bound runs a shell command inside its sandbox on a fixed interval and wakes the linked event task only when the trigger condition fires, so quiet intervals use no model inference.

1. Create the check with `boundctl`:

   ```bash
   boundctl check create \
     --name deploy-alerts \
     --command "cat /home/user/alerts.txt" \
     --trigger on_nonempty \
     --interval 300 \
     --prompt "Review the new alerts and open an advisory if operator action is needed."
   ```

2. Run a dry run against the running daemon to verify the command and trigger without advancing state or waking the task:

   ```bash
   boundctl check run deploy-alerts
   ```

   Pass `--fire` to run the check for real and wake the linked task when the trigger matches.

Creating a check provisions a delivery thread and a pending event task. Choose a trigger mode that matches the command's output:

| Trigger mode | Fires when |
| --- | --- |
| `on_nonzero` (default) | The command exits non-zero or times out |
| `on_change` | Standard output differs from the previous run (the first run records the baseline without waking the task) |
| `on_nonempty` | Standard output contains non-whitespace characters |

Commands run inside Bound's sandbox with a 60-second default timeout (configurable up to 600 seconds) and a 60-second minimum interval. Captured output is capped at 16 KB per stream. In a multi-host cluster, one elected host executes scheduled checks, and another host takes over if it goes offline.

Update settings with `boundctl check update --name <name>` (changing `--command` or `--trigger` resets the `on_change` baseline), or retire a check with `boundctl check delete <name>`. Deleting a check cancels its linked event task while keeping the delivery thread. See [Create a scheduled pre-check](/bound/integrations/scheduled-checks/) for the full setup guide, [Manage scheduled pre-checks](/bound/operations/cli/#manage-scheduled-pre-checks) for CLI flags, and [Scheduled pre-checks](/bound/reference/http-api/#scheduled-pre-checks) for HTTP endpoints.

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

If a restart or crash interrupts a run, Bound runs the task again and tells the agent that the earlier run may already have acted. A retry can still repeat an action, so ask for a check first when repeating it would cause harm.

In a cluster, a restarted host waits to catch up with its peers before it starts due tasks, so it does not repeat one that another host took over. A spoke waits up to five minutes for its hub; the hub waits 60 seconds for its spokes. A host with no peers starts due tasks without this wait.

## Preserve user ownership across scheduled runs

When the agent schedules a task from a conversation, the task inherits the calling thread's user as its owner:

- **Context threads:** Referencing another thread for task context requires an active thread belonging to the same user. Bound rejects missing, deleted, or cross-user context threads.
- **Retries, cron rotation, and child tasks:** Every firing, retry, rotated cron thread, and follow-up task scheduled during a run keeps that owner across hosts. Same-user notifications back to earlier threads succeed, while Bound continues to refuse cross-user notifications.
- **System tasks:** Heartbeats, memory consolidation, and event tasks for webhooks, scheduled pre-checks, RSS feeds, or platform connectors keep system ownership. When the scheduler creates a new execution thread for a system task, it assigns the executing host's default user; pre-existing system delivery threads keep their system identity.

:::caution[Upgrades and pre-existing user tasks]
In a multi-host cluster, stop every old daemon across all hosts, upgrade all nodes, and then restart the upgraded nodes, because daemon startup publishes the updated task schema to peers. System tasks and intact webhook, pre-check, RSS, or connector bindings continue running after the upgrade. Earlier user-scheduled tasks without recorded ownership park as `failed`, which **Timetable** cannot cancel. Ask the agent from an operator thread to cancel each one by task ID, then schedule replacements from the owning user's thread. See the [task-ownership migration plan](https://github.com/bound-agents/bound/issues/546) for the full rollout procedure.
:::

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

Ask the agent to cancel a task by name or ID, or cancel it from **Timetable**. The agent can cancel only tasks within the calling thread's reach (see [`cancel`](/bound/reference/agent-tools/#native-tools-at-a-glance)). To stop another user's task, the operator uses **Timetable** or `POST /api/tasks/:id/cancel`:

```text
Cancel the morning pull request summary task.
```

Heartbeat tasks cannot be cancelled directly. Tasks that back a live webhook, scheduled pre-check, or platform connector handle stay protected while that binding exists; delete the webhook or pre-check, or detach the connector handle, to retire them.
