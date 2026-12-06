---
title: Web UI reference
description: Look up the purpose, contents, and related documentation for each Bound web UI view.
---

The Bound web UI runs on the web server, which defaults to
`http://localhost:3001`. Its top navigation has nine views: **System Map**, **Timetable**,
**Network**, **Advisories**, **Files**, **Connections**, **Metrics**, **Persona**, and
**Models**.
**Line** is the separate conversation view that opens on entering an individual thread.

## Line

**Purpose:** Work in an individual conversation.

**Contains:** The thread's messages, live activity, and interaction surface. Threads opened
from **System Map** appear here.

Use the pencil beside the header title to rename the thread. Replies, reasoning, and tool calls stream into the conversation as the agent writes them. Notifications injected into the thread, such as task completions, new advisories, and introspect requests from other threads, render as notification cards.

The composer accepts multiple attachments, including images pasted from the clipboard, and sends them together. An auxiliary invocation shows a card with an **Open line** link to the aux thread as soon as it starts.

### Yard execution graphs

Yard runs render as inline stage timelines that update live while the run is in flight. The header shows the trace id, elapsed time, and overall status, and a collapsed **Program** block holds the Yard source. Each step shows its kind (`aux`, `infer`, or `tool`), its target, and its status. Sequential and parallel steps are grouped, and an aux step links to its thread with **open line ↗**. Click a step to expand its arguments, prompt, and result, or use **Expand all** and **Collapse all**.

**Related documentation:** [Agent system](/bound/concepts/agent-system/) explains how a
thread advances through the agent loop. [Work lifecycle](/bound/concepts/work-lifecycle/)
explains the states around active and interrupted work.

## System Map

**Purpose:** Find and inspect conversations and memory relationships.

**Contains:** Thread search, live activity, thread creation, inline thread renaming, links into
**Line**, and an interactive memory graph. Use the pencil beside a thread's timestamp to edit its
title; Enter or leaving the field saves it, while Escape cancels.

**Related documentation:** [System model](/bound/concepts/system-model/) explains the place
of threads in Bound. [Memory and knowledge graph](/bound/concepts/memory/) explains the
memory relationships shown here.

## Timetable

**Purpose:** Inspect scheduled and event-driven work.

**Contains:** Cron, deferred, event-driven, and heartbeat tasks; status filters; and
expandable scheduling and execution details.

**Related documentation:** [Work lifecycle](/bound/concepts/work-lifecycle/) explains task
execution and recovery boundaries. [Agent tools](/bound/reference/agent-tools/) documents
the task actions available to the agent.

## Network

**Purpose:** Inspect the multi-host deployment.

**Contains:** Hosts, synchronization state, connectivity, and advertised models: the models each host reports it can serve through its configured backends. Each host card shows the sync crypto suite and the peers the host holds a pre-shared key for, and the Sync Mesh table shows whether each peer session uses one. Key material is never shown.

**Related documentation:** [State, consistency, and multi-host
operation](/bound/concepts/sync/) explains replication and relay. [Inference and model
routing](/bound/concepts/inference/) explains advertised models, and [Security
boundaries](/bound/concepts/security-boundaries/) explains the cluster trust boundary.

## Advisories

**Purpose:** Review operational findings and their current state.

**Contains:** Advisories in `proposed`, `approved`, `applied`, `dismissed`, or `deferred`
state. State changes require a note.

Each state change wakes scheduled work waiting on it, so an advisory can serve as an operator gate. A workflow that needs sign-off files an advisory with the plan in its detail and action, schedules its continuation with `task` and `on_event: advisory:approved:<id>`, and goes idle. Approving the advisory here runs the continuation.

| Event key | Fires when |
| --- | --- |
| `advisory:created:<type>` | An advisory of that type is created. |
| `advisory:<status>:<id>` | The advisory moves to `approved`, `dismissed`, `deferred`, or `applied`. |
| `advisory:resolved:<id>` | Any of those four transitions, or a soft-delete of an advisory that was not already `applied` or `dismissed`. |

### Friction entries

A friction entry records something that went wrong without blocking the work: what happened,
why it was not a blocker, and what would remove it. Bound files one automatically for each
new signature of a thread alert, a task failure, a refused model that was substituted, a sticky
route that could not be resolved, and a turn that stayed empty after its retries. The agent can
also file one with the `advisory` tool.

The title is the signature: the message with ids, numbers, and quoted names stripped, prefixed
with `friction:`. Every occurrence of one defect lands on the same entry, whichever thread or
task produced it. Bound stores no occurrence count or last-seen time; the occurrences stay in
the thread messages, turns, and logs.

| Status | Meaning |
| --- | --- |
| `proposed` | Untriaged. An entry Bound filed has an empty action. |
| `approved` | Triaged: the fix is agreed but not done. |
| `applied` | The friction is removed. A later occurrence reopens the entry to `proposed`, with a note naming the build that saw it. |
| `dismissed` | Expected, or won't fix. Later occurrences leave it dismissed. |
| `deferred` | Transient; checked again at the defer date. |

A task scheduled with `on_event: advisory:created:friction` triages new entries. It wakes for
each entry Bound files and for each reopened one. Entries the agent files with an action already
written skip triage. While any friction entry is `proposed`, the agent's per-turn context carries
one line with the count and the newest signatures.

**Related documentation:** [Work lifecycle](/bound/concepts/work-lifecycle/) explains how
operational state relates to ongoing work. [Agent tools](/bound/reference/agent-tools/)
documents advisory actions available to the agent.

## Files

**Purpose:** Browse the agent's durable virtual files.

**Contains:** A browser and preview for the replicated virtual filesystem.

**Related documentation:** [Sandbox and filesystems](/bound/concepts/sandbox/) explains how
these files differ from files exposed by a terminal client.

## Connections

**Purpose:** Manage external event sources, reusable instructions, and MCP capabilities.

**Contains:** Five sections with connection-specific controls:

| Section | Contains | Related documentation |
| --- | --- | --- |
| **Webhooks** | Controls for creating endpoints, inspecting deliveries, rotating secrets, and changing whether unauthenticated webhooks are permitted cluster-wide | [Manage webhooks](/bound/integrations/webhooks/) and [Security boundaries](/bound/concepts/security-boundaries/) |
| **RSS feeds** | RSS or Atom subscriptions, polling settings, and task behavior | [Manage RSS feeds](/bound/integrations/rss-feeds/) |
| **Connector bindings** | Platform event subscriptions, backing tasks, model settings, and detach controls | [Connect Discord](/bound/interfaces/discord/) and [Agent system](/bound/concepts/agent-system/) |
| **Skills** | Skill import, inspection, and removal | [Manage skills](/bound/integrations/skills/) and [Skills and activation](/bound/concepts/skills/) |
| **MCP servers** | Connected MCP servers, their tools, and the host that owns each connection | [Agent tools](/bound/reference/agent-tools/) and [System model](/bound/concepts/system-model/) |

Allowing unauthenticated webhooks weakens the default request-authentication boundary. Review
the [security guidance](/bound/concepts/security-boundaries/) before enabling it.

## Metrics

**Purpose:** Inspect inference cost, token use, caching, latency, and relay behavior over a
selected time range.

**Contains:** A time-range selector and:

- **Cost timeline:** Spending over time by model, split into input, output, cache-read, and
  cache-write components.
- **Token charts:** Input, output, cache-read, and cache-write tokens.
- **Providers:** Turns, tokens, cost, and errors per configured provider, with each
  provider's share of turns and cost. The provider comes from the turn's route
  (`site:provider:backend`), summed across hosts and backends. Turns recorded without a
  route are counted under `unattributed`.
- **Cache hit timeline:** Prompt-cache hit rate over time.
- **Latency:** Response latency by model.
- **Relay cycles:** Cross-host relay timing and success rates.

**Related documentation:** [Inference and model routing](/bound/concepts/inference/)
explains provider requests and prompt caching. [State, consistency, and multi-host
operation](/bound/concepts/sync/) explains relay roles.

## Persona

**Purpose:** Inspect and edit the agent's shared persona.

**Contains:** A **Main-agent name** field above a Markdown editor for the cluster-wide persona. The name labels the main agent's turns and its errands in auxiliary threads. It does not rename platform bot accounts such as the Discord bot. Clear the field to return to the default label. Both values are used by later turns and synchronize to other hosts.

**Related documentation:** [Configuration reference](/bound/reference/configuration/) covers
configuration lookup, and [State, consistency, and multi-host
operation](/bound/concepts/sync/) explains cluster-wide state visibility.

## Models

**Purpose:** Manage cluster-wide model routing preferences and inspect per-host route supply.

**Contains:** A searchable list of logical models, each with its route and host counts and a health dot: green when a preferred route is healthy, amber when the model is serving through a fallback, and gray when no route is available or health is unknown.

Selecting a model opens its routes in preference order as `provider:model on host`. Each route shows its automatic health status, controls to reorder it, and an **Enabled** toggle that excludes it. The **Fallback policy** selector sets how the model handles refusals: **Cluster default**, **Custom list**, or **Never fall back**. The **Roles & aliases** section maps the built-in `default`, `heavy`, and `fast` roles and custom alias names to cluster models.

Route health is reported by the host that serves each route and is display-only: it never changes how requests are routed. Route order, enabled routes, fallback policies, and alias mappings are cluster-synced, so an edit on any host applies everywhere.

**Related documentation:** [Inference and model routing](/bound/concepts/inference/) explains
route ranking, health recovery, drains, stickiness, and refusal fallback. [State, consistency,
and multi-host operation](/bound/concepts/sync/) explains cluster-wide state visibility.
