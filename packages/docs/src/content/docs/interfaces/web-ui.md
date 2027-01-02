---
title: Web UI reference
description: Look up the purpose, contents, and related documentation for each Bound web UI view.
---

The Bound web UI runs on the web server, which defaults to
`http://localhost:3001`. Its top navigation has seven views: **System Map**, **Timetable**,
**Network**, **Interchanges**, **Advisories**, **Operations**, and **Depot**.
**Line** is the conversation view that opens on entering an individual thread.

If a view fails to load, select **Retry** to try it again without leaving the page. After a server
upgrade, select **Reload page** to get the current web UI and reopen the same view.

## Terminal

The **Terminal** ribbon at the bottom of every view opens a tabbed shell drawer. Each tab runs a shell in its own sandbox guest, separate from the one the agent's `bms_bash` commands use, so an open shell never waits on agent commands and an agent sandbox restart never ends it. The shell starts in `/home/user`: files you write there reach the agent's workspace and the rest of the cluster shortly after you stop typing, and the agent's edits appear in the shell unless you changed the same file first. When both sides change one file, the last write wins.

When a shell write or deletion replaces a concurrent edit, the drawer names the affected files in a dismissible notice. It also names files that could not be saved; see [workspace file limits](/bound/concepts/security-boundaries/#workspace-file-limits).

Shells keep running until you close their tab or the daemon stops. Reloading the page reattaches open tabs and replays their recent output. On phones the drawer fills the screen above the on-screen keyboard and adds **Ctrl**, **Esc**, **Tab**, arrow, **Copy**, and **Paste** keys.

Terminal tabs have no network access. Before installing, put the packages or runtime archives
and their dependencies in the shared workspace (`/home/user`):

- Attach the files to a message in **Line** and send it. Installer files can be up to 50 MiB
  each. Bound saves them under `/home/user/uploads/` and adds a short hash to each filename.
  Find the stored names in **Depot > Files**.
- Ask the agent to fetch the files and save them under `/home/user`. The source must be
  reachable under the agent's network policy.

Install from the local files. Commands that fetch installers, such as the Bun download shim,
need network access and cannot install from a terminal tab.

When a tab runs a distro image (the default is Debian), installs outside `/home/user` persist when you close and reopen the tab on the same host. Only one tab at a time uses that persistent disk. Tabs opened while it is in use start from the distro image, show a notice saying so, and lose their installs when they close. Installs do not follow the workspace to other hosts.

## Line

**Purpose:** Work in an individual conversation.

**Contains:** The thread's messages, live activity, and interaction surface. Threads opened
from **System Map** appear here.

Threads can be renamed inline from the header. Replies, reasoning, and tool calls stream into the conversation as the agent writes them. Notifications injected into the thread, such as task completions, new advisories, and messages from other threads, render as notification cards.

To erase sensitive text, use **Redact message** on a message's hover actions, or **Redact this thread** in the header to erase every message, the title, the summary, and the memories drawn from the thread. Both ask for confirmation, apply on every host, and cannot be undone; redacted messages show `[redacted]`.

The composer accepts multiple attachments, including images pasted from the clipboard, and sends them together. Video attachments in MP4, WebM, QuickTime, or Ogg format are accepted up to 50 MB each and render in the message's media gallery; the composer rejects other video formats, and larger videos, before upload. An auxiliary invocation shows a card with an **Open line** link to the aux thread as soon as it starts. Assistant replies can also display inline media shown by the agent: images and video appear in a gallery with a lightbox viewer, and audio clips render with inline playback controls and a direct link.

If you try to send while the connection is down, the composer keeps your draft and attachments. Send again when the connection returns; the draft does not send automatically.

Running `bms_bash` cards can show recent stdout and stderr. Shell calls served by a Boundless terminal attached to the same daemon can also show recent stdout. The preview can skip output and disappears when the final result arrives. For shell calls relayed across daemons, look for the final result instead.

When an MCP server requests structured input or an out-of-band URL action during a tool call, an elicitation card appears inline in the thread so an operator can submit, decline, or cancel the request.

Expand a `query` tool call to see its stored results. Each cell shows its type, so text such as `007`, numbers, `NULL`, and empty strings (`""`) stay distinct. Multiline values keep their line breaks and tabs. If a result was cut short or its types cannot be recovered, the table shows a notice. For results saved to a file, select **Inspect output** to open the same view without running the query again.

### Yard execution graphs

Yard runs render as a series-parallel execution schematic paired with a live stage timeline and untruncated step inspector. The panel shows the trace ID, elapsed time, overall status, and the Yard source program. Sequential and parallel stages show each step's kind (`aux`, `infer`, `decide`, or `tool`), target, and status. Select any node in the schematic or expand a step in the timeline to inspect its full arguments, prompt, and result, or open an aux step's thread directly.

**Related documentation:** [Agent loop and work lifecycle](/bound/concepts/agent-system/) explains how a
thread advances through the agent loop and the states around active and interrupted work.

## System Map

**Purpose:** Find and inspect conversations and memory relationships.

**Contains:** Thread search, live activity, thread creation, inline thread renaming, links into
**Line**, and a two-level **Macro/Micro** memory schematic with an integrated Markdown curator.
The Macro overview shows pinned entries as a labeled trunk with the pinned budget and groups other
memories into namespace clusters joined by weighted lines. Hovering a thread highlights the pinned
entries and clusters it wrote. Large graphs show a partial overview, prioritizing pinned and summary
entries, then the most recently modified entries. Search can still find and open any memory in the
main namespace. Open a cluster or an entry on the map to inspect its visible neighbors within two hops.
Use the curator to view, edit, pin, retier, connect, or prune an entry, even if it is not on the map.

**Related documentation:** [System model](/bound/concepts/system-model/) explains the place
of threads in Bound. [Memory and knowledge graph](/bound/concepts/memory/) explains the
memory relationships shown here.

## Timetable

**Purpose:** Inspect and manage scheduled work and the event drivers that wake it.

**Contains:** A unified **Signal Flow** schematic at the top that summarizes active and paused
drivers and switches between four sections:

| Section | Contains | Related documentation |
| --- | --- | --- |
| **Tasks** | Cron, deferred, event-driven, and heartbeat tasks; departure board; status filters; and expandable scheduling and execution details | [Agent loop and work lifecycle](/bound/concepts/agent-system/) and [Agent tools](/bound/reference/agent-tools/) |
| **Webhooks** | Controls for creating endpoints, inspecting deliveries, rotating secrets, and changing whether unauthenticated webhooks are permitted cluster-wide | [Create a webhook](/bound/integrations/webhooks/) and [Security boundaries](/bound/concepts/security-boundaries/) |
| **RSS feeds** | RSS or Atom subscriptions, polling settings, and linked task behavior | [Add an RSS feed](/bound/integrations/rss-feeds/) |
| **Pre-checks** | Scheduled sandboxed commands that wake a linked task on a matching trigger, with dry-run, pause, resume, and delete controls | [Create a scheduled pre-check](/bound/integrations/scheduled-checks/) |

Allowing unauthenticated webhooks weakens the default request-authentication boundary. Review
the [security guidance](/bound/concepts/security-boundaries/) before enabling it.

## Network

**Purpose:** Inspect the multi-host cluster, manage cluster-wide model routing, and set the
cluster's sandbox network policy.

**Contains:** Three sections:

### Topology

Shows the cluster topology schematic, per-host cards, and the Sync Mesh table. Each host card
displays the host's status, sync crypto suite, peers that hold a pre-shared key, and advertised
models and MCP servers. A peer whose outbound sync replay is paused for recovery shows as
**connected, replication paused** with the reason recovery is blocked; `boundctl sync-status`
reports the same state. The Sync Mesh table shows peer sync timestamps, errors, and whether each
session uses a pre-shared key. Key material is never shown.

### Model routing

Shows a searchable list of logical models (filterable by assigned roles or routes needing attention)
with each model's route count, host count, role badges, and health status: healthy when a preferred
route is active, degraded when serving through a fallback or backing off, and unavailable or unknown
when no active route reports health.

Selecting a model opens its **Routing Rails** schematic alongside its routes in preference order as
`provider:model on host`, with automatic health status, reorder controls, and an **Enabled** toggle
to drain a route. The **Fallback policy** selector sets how the model handles refusals: **Cluster
default**, **Custom list**, or **Never fall back**. Filtering by **Roles** opens the **Roles &
aliases** editor inline to map the built-in `default`, `heavy`, and `fast` roles and custom alias
names. Below the routing workspace, the **Cluster fallback list** sets default fallbacks and
**OAuth providers** groups declared `github-copilot` and `chatgpt-oauth` backends into one row per
provider and host with sign-in and re-authentication controls.

Route health is reported by the host that serves each route and is display-only. Route order,
enabled routes, fallback policies, and alias mappings synchronize across the cluster.

### Access control

Sets the cluster-wide network policy for every host's `bms_bash` guest: **Host network**,
**Allowed hosts only** (one host name or `*.` wildcard per line), or **Jail (loopback only)**.
**Save cluster policy** replicates it to every host and applies it without a restart; **Clear**
removes it. Above the form, the view shows the cluster policy, this host's own `network` config
section, and the policy this host's guest boots with. A host's `network` section can narrow the
cluster policy and cannot widen it; see [`network.policy`](/bound/reference/configuration/#networkpolicy).

**Related documentation:** [State, consistency, and multi-host
operation](/bound/concepts/sync/) explains replication and relay. [Inference and model
routing](/bound/concepts/inference/) explains route ranking, health recovery, drains, stickiness,
and refusal fallback. [Security boundaries](/bound/concepts/security-boundaries/) explains the
cluster trust boundary.

## Interchanges

**Purpose:** Manage external tool servers, platform event bindings, and replicated cluster secrets.

**Contains:** A three-zone **Boundary & Vault** schematic that switches between three sections:

| Section | Contains | Related documentation |
| --- | --- | --- |
| **MCP Servers** | Host-local, cluster-registered remote HTTP, and BMS-jailed MCP servers; tool call counts; per-tool on/off switches; OAuth authorization; remote server registration; and `.zip` / `.mcpb` bundle upload for BMS-jailed servers | [Connect MCP servers](/bound/integrations/mcp-servers/) and [Agent tools](/bound/reference/agent-tools/) |
| **Platform connectors** | Platform event subscriptions (Discord, Telegram), backing tasks, model settings, and detach controls | [Connect Discord](/bound/interfaces/discord/) and [Connect Telegram](/bound/interfaces/telegram/) |
| **Credential vault** | Encrypted cluster secrets, vault readiness, active sealing key, key rotation, and OAuth refresh ownership (write-only; secret values are never displayed) | [Security boundaries](/bound/concepts/security-boundaries/#replicated-credential-store) |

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

## Operations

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

## Depot

**Purpose:** Manage the persistent identity, instructions, memory, and files the agent carries
across runs.

**Contains:** Four sections:

### Persona

Provides a **Main-agent name** field above a Markdown editor for the cluster-wide persona. The name
labels the main agent's turns and its errands in auxiliary threads; platform bot accounts keep the
names configured on their own platforms. Clear the field to return to the default label. Both values
apply on later turns and synchronize across hosts.

### Skills

Lists local skills and **MCP Skills** served by connected MCP servers. For local skills, operators
can create a skill via form or upload a `.md` file or `.zip` archive, inspect rendered Markdown
and supporting files, edit, delete, or toggle **Show to agent** and **Hide from agent** to control
whether the skill appears in the agent's skill index. MCP skills display their server-qualified key
and activation mode alongside the same **Show to agent** and **Hide from agent** toggle.

### Memory

Provides a pinned-entry budget indicator, filter controls (text search, key prefix, tier, and
namespace selector for the main agent or any active auxiliary agent), **New entry** creation,
**Forget prefix** bulk deletion, and an entry detail pane.

Selecting an entry shows its metadata, rendered Markdown value, and connected edges. Operators can
edit the Markdown value, change the tier or use **Pin** and **Unpin**, delete the entry, follow
connected entries, and add or remove typed edges. Writes enforce the configured pinned caps and
synchronize across the cluster.

### Files

Provides a hierarchical browser and type-aware preview for the agent's replicated virtual filesystem.

**Related documentation:** [Customize persona, memory, and instructions](/bound/workflows/customize-agent/),
[Manage skills](/bound/integrations/skills/), [Memory and knowledge graph](/bound/concepts/memory/),
[CLI and operations](/bound/operations/cli/#manage-memory), and
[Security, sandboxes, and filesystems](/bound/concepts/security-boundaries/).
