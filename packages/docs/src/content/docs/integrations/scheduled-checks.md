---
title: Create a scheduled pre-check
description: Run a sandboxed command on a schedule and wake a Bound task only when a trigger condition matches.
---

Use this guide to run a recurring shell command inside Bound's sandbox and wake a linked event task only when the command's exit status or output matches a trigger condition. Quiet intervals use no model inference.

## Prerequisites

- A running Bound instance
- `boundctl` configured for your Bound data directory, or access to the web API on port `3001`

## 1. Create the pre-check

Create a check with `boundctl check create`:

```bash
boundctl check create \
  --name deploy-alerts \
  --command "cat /home/user/alerts.txt" \
  --trigger on_nonempty \
  --interval 300 \
  --prompt "Review the new alerts and open an advisory if operator action is needed."
```

Creating a check provisions a delivery thread and a pending event task. The check name must be 1 to 64 characters using lowercase letters, digits, hyphens, and underscores, starting with a letter or digit.

By default, a check uses the `on_nonzero` trigger, runs every 300 seconds (minimum 60 seconds), and times out after 60 seconds (configurable from 1 to 600 seconds). Optional flags configure a `--description`, a custom `--prompt`, a pinned `--model`, or `--no-history` for stateless runs.

## 2. Verify with a dry run

Run a manual test against the running daemon before waiting for the schedule:

```bash
boundctl check run deploy-alerts
```

1. Review the printed exit code, captured `stdout` and `stderr`, and trigger result.
2. Pass `--fire` when ready to advance check state and wake the linked task on a match:

```bash
boundctl check run deploy-alerts --fire
```

A dry run executes the command in the daemon's sandbox without updating check state or waking the linked task. Pass `--url` if the web server listens on a non-default address (default `http://localhost:3001`).

## Choose a trigger mode

Select the trigger mode that matches the command's exit status or output:

| Trigger mode | Fires when |
| --- | --- |
| `on_nonzero` (default) | The command exits non-zero or times out |
| `on_change` | Standard output differs from the previous run |
| `on_nonempty` | Standard output contains non-whitespace characters |

### Baseline seeding for `on_change`

An `on_change` check records its first run's standard output as the initial baseline without waking the linked task. Later runs wake the task only when standard output differs from the stored baseline. Updating a check's command or switching its trigger mode resets the baseline so the next run seeds again.

## Sandbox boundary and limits

Scheduled pre-check commands run inside Bound's isolated Linux guest over the agent virtual filesystem, with no access to the host disk. Configured MCP server commands are available on `PATH`, and MCP resources are mounted read-only at `/mcp`. Outbound network access follows the sandbox setting in [`network.json`](/bound/reference/configuration/#networkjs--networkjson).

Each run enforces a 60-second default timeout (up to 600 seconds) and caps captured `stdout` and `stderr` at 16 KB per stream. Read [Agent virtual filesystem and Linux executor](/bound/concepts/security-boundaries/#agent-virtual-filesystem-and-linux-executor) for details on the guest environment.

## Manage checks via CLI and HTTP

Inspect, update, or delete checks with `boundctl`:

```bash
boundctl check list
boundctl check show deploy-alerts
boundctl check update --name deploy-alerts --interval 600 --no-history
boundctl check delete deploy-alerts
```

A check's name is immutable. Deleting a check cancels its linked event task while keeping the delivery thread.

To manage or trigger checks over HTTP, call the `/api/checks` endpoints on the web server (port `3001` by default):

```bash
curl -X POST http://localhost:3001/api/checks \
  -H "Content-Type: application/json" \
  -d '{
    "name": "deploy-alerts",
    "command": "cat /home/user/alerts.txt",
    "trigger_mode": "on_nonempty",
    "interval_seconds": 300,
    "prompt": "Review the new alerts and open an advisory if operator action is needed."
  }'
```

To run a check over HTTP, send `POST /api/checks/<id>/run`. An empty body performs a dry run; pass `{"fire": true}` to update state and wake the linked task when the trigger matches.

See [Manage scheduled pre-checks](/bound/operations/cli/#manage-scheduled-pre-checks) and [Scheduled pre-checks](/bound/reference/http-api/#scheduled-pre-checks) for all flags, validation rules, and endpoints.

## Multi-host behavior

In a multi-host cluster, one elected host runs scheduled pre-checks, and another host takes over if it goes offline. Check schedules and `on_change` baselines replicate across hosts so a failover preserves cadence and avoids re-seeding. For how event-driven work proceeds after a check fires, read [Agent loop and work lifecycle](/bound/concepts/agent-system/). For how hosts share state, read [State, consistency, and multi-host operation](/bound/concepts/sync/).

## Related concepts

- [Schedule recurring and event-driven tasks](/bound/workflows/scheduled-tasks/)
- [Agent loop and work lifecycle](/bound/concepts/agent-system/)
- [Security, sandboxes, and filesystems](/bound/concepts/security-boundaries/)
