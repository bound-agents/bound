---
title: Web UI reference
description: Look up the purpose, contents, and related documentation for each Bound web UI view.
---

The Bound web UI runs on the web server, which defaults to
`http://localhost:3001`. Its top navigation has ten views: **System Map**, **Timetable**,
**Network**, **Advisories**, **Files**, **Connections**, **Metrics**, **Persona**, **Models**,
and **Memory**.
**Line** is the separate conversation view that opens on entering an individual thread.

## Line

**Purpose:** Work in an individual conversation.

**Contains:** The thread's messages, live activity, and interaction surface. Threads opened
from **System Map** appear here.

Threads can be renamed inline from the header. Replies, reasoning, and tool calls stream into the conversation as the agent writes them. Notifications injected into the thread, such as task completions, new advisories, and introspect requests from other threads, render as notification cards.

The composer accepts multiple attachments, including images pasted from the clipboard, and sends them together. Video attachments in MP4, WebM, QuickTime, or Ogg format are accepted up to 50 MB each and render in the message's media gallery; the composer rejects other video formats, and larger videos, before upload. An auxiliary invocation shows a card with an **Open line** link to the aux thread as soon as it starts. Assistant replies can also display inline media shown by the agent: images and video appear in a gallery with a lightbox viewer, and audio clips render with inline playback controls and a direct link.

### Yard execution graphs

Yard runs render as inline stage timelines that update live while the run is in flight. Each timeline shows the trace ID, elapsed time, overall status, and the Yard source program. Steps are grouped by sequential and parallel stages and show their kind (`aux`, `infer`, or `tool`), target, and status. Expand any step to inspect its arguments, prompt, and result, or open an aux step's thread directly.

**Related documentation:** [Agent loop and work lifecycle](/bound/concepts/agent-system/) explains how a
thread advances through the agent loop and the states around active and interrupted work.

## System Map

**Purpose:** Find and inspect conversations and memory relationships.

**Contains:** Thread search, live activity, thread creation, inline thread renaming, links into
**Line**, and a memory schematic. The overview shows pinned entries as a labeled trunk with the
pinned budget, and groups every other memory into namespace clusters joined by weighted lines.
Hovering a thread highlights the pinned entries and clusters it wrote. Open a cluster or search
for an entry to see its neighbors within two hops, then view, edit, pin, retier, connect, or
prune it in the editor below.

**Related documentation:** [System model](/bound/concepts/system-model/) explains the place
of threads in Bound. [Memory and knowledge graph](/bound/concepts/memory/) explains the
memory relationships shown here.

## Timetable

**Purpose:** Inspect scheduled and event-driven work.

**Contains:** Cron, deferred, event-driven, and heartbeat tasks; status filters; and
expandable scheduling and execution details.

**Related documentation:** [Agent loop and work lifecycle](/bound/concepts/agent-system/) explains task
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
distinct thread alert, task failure, substituted model refusal, unresolvable sticky route, or
empty turn after retries. The agent can also file one with the `advisory` tool. Repeated
occurrences of the same defect across threads or tasks reuse the existing entry.

| Status | Meaning |
| --- | --- |
| `proposed` | Untriaged. An entry Bound filed has an empty action. |
| `approved` | Triaged: the fix is agreed but not done. |
| `applied` | The friction is removed. A later occurrence reopens the entry to `proposed`. |
| `dismissed` | Expected, or won't fix. Later occurrences leave it dismissed. |
| `deferred` | Transient; checked again at the defer date. |

A task scheduled with `on_event: advisory:created:friction` triages new entries. It wakes for
each entry Bound files and for each reopened one. Entries the agent files with an action already
written skip triage.

**Related documentation:** [Agent loop and work lifecycle](/bound/concepts/agent-system/) explains how
operational state relates to ongoing work. [Agent tools](/bound/reference/agent-tools/)
documents advisory actions available to the agent.

## Files

**Purpose:** Browse the agent's durable virtual files.

**Contains:** A browser and preview for the replicated virtual filesystem.

**Related documentation:** [Security, sandboxes, and filesystems](/bound/concepts/security-boundaries/) explains how
these files differ from files exposed by a terminal client.

## Connections

**Purpose:** Manage external event sources, reusable instructions, and MCP capabilities.

**Contains:** Five sections with connection-specific controls:

| Section | Contains | Related documentation |
| --- | --- | --- |
| **Webhooks** | Controls for creating endpoints, inspecting deliveries, rotating secrets, and changing whether unauthenticated webhooks are permitted cluster-wide | [Manage webhooks](/bound/integrations/webhooks/) and [Security boundaries](/bound/concepts/security-boundaries/) |
| **RSS feeds** | RSS or Atom subscriptions, polling settings, and task behavior | [Manage RSS feeds](/bound/integrations/rss-feeds/) |
| **Connector bindings** | Platform event subscriptions, backing tasks, model settings, and detach controls | [Connect Discord](/bound/interfaces/discord/) and [Agent system](/bound/concepts/agent-system/) |
| **Skills** | Skill import, inspection, and removal | [Manage skills](/bound/integrations/skills/) |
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
- **Providers:** Turns, tokens, cost, and errors per configured provider, aggregated across
  hosts and backends, with each provider's share of turns and cost.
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

**Contains:** A searchable list of logical models, each with its route count, host count, and health status: healthy when a preferred route is active, degraded when serving through a fallback or backing off, and unavailable or unknown when no active route is reporting health.

Selecting a model opens its routes in preference order as `provider:model on host`. Each route shows its automatic health status, controls to reorder it, and an **Enabled** toggle that excludes it. The **Fallback policy** selector sets how the model handles refusals: **Cluster default**, **Custom list**, or **Never fall back**. The **Roles & aliases** section maps the built-in `default`, `heavy`, and `fast` roles and custom alias names to cluster models.

Route health is reported by the host that serves each route and is display-only: it never changes how requests are routed. Route order, enabled routes, fallback policies, and alias mappings are cluster-synced, so an edit on any host applies everywhere.

**Related documentation:** [Inference and model routing](/bound/concepts/inference/) explains
route ranking, health recovery, drains, stickiness, and refusal fallback. [State, consistency,
and multi-host operation](/bound/concepts/sync/) explains cluster-wide state visibility.

## Memory

**Purpose:** Browse, search, edit, and organize durable memory entries and knowledge graph edges.

**Contains:** A pinned-entry budget indicator, filter controls (text search, key prefix, tier,
and namespace selector for the main agent or any active auxiliary agent), **New entry** creation,
**Forget prefix** bulk deletion, and an entry detail pane.

Selecting an entry shows its metadata, rendered Markdown value, and connected edges. Operators
can edit the Markdown value, change the tier or use **Pin** and **Unpin**, delete the entry,
follow connected entries, and add or remove typed edges. Writes enforce the configured pinned
caps and synchronize across the cluster.

**Related documentation:** [Memory and knowledge graph](/bound/concepts/memory/) explains tiers,
budgets, and graph edges. [CLI and operations](/bound/operations/cli/#manage-memory) documents
`boundctl memory`, and [HTTP API reference](/bound/reference/http-api/#memory) lists the memory
endpoints.
