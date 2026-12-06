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

Use the pencil beside the header title to rename the thread. Enter or leaving the field saves
it, Escape cancels, and a blank or unchanged title leaves the thread as it was.

Each user-role message is labelled with its sender: the display name stamped when the message
was sent, else the thread owner's display name from the allowlist, else `You`. In an
auxiliary child thread, instructions dispatched by the main agent carry the main agent's name
instead of the operator's: the name recorded when the errand was sent, else the main agent's
current name, else **agent**.

While the agent is generating, the in-progress row shows its reasoning, its reply text, and any tool call whose arguments are still arriving. Each streaming tool call shows the tool name and one row per argument, with string values unescaped and long values trimmed to their newest text. The preview disappears when the persisted tool call appears or the agent goes idle.

Agent turns, tool-call groups, and the in-progress thinking row use the same identity. In an
auxiliary child thread they show the auxiliary agent's name; in any other thread they show the
main agent's name from the **Persona** page, or **Agent** when no name is set.

Notifications injected into the thread, such as task completions, new advisories, background
task summaries, and introspect requests from other threads, render as cards with an ochre left
rule. The card header shows **Notification** or **Introspect** beside a tag naming the source,
and the body shows the notification text without its provenance prefix. The agent still
receives the full text, including the unverified-summary disclaimer. The `boundless` client shows the same
notifications under a `◆ notification` or `◆ introspect` header. Other injected context
notes render as muted system rows.

Tool results that a tool returned as structured content blocks render as their content.
Text blocks join into one output panel, images render inline, and
documents show a short label with their title and media type. The web UI hides the
`[boundless]` provenance tag and the `<subtree-context>` directory guidance a read appends,
which are meant for the agent, and shows the `[duration: ...]` footer as a small elapsed-time
hint under the output. Plain-text results and JSON other than a content-block array
(such as `[1, 2, 3]`) render as stored.

The composer stages multiple attachments, including images pasted from the clipboard, then
sends them together. Press Escape with an empty input to clear staged attachments. An auxiliary
invocation shows its card, with a working **Open line** link to the aux thread, as soon as
the invocation starts. While the run is in flight the card sits at the end of the
conversation; once the invoking tool call is saved, the card moves to that call's position.
When the invocation finishes, the card shows its final status and stays at the end until the
saved tool call replaces it, for at most 15 seconds. A client that connects while a foreground
invocation is already running sees the card at once.

### Yard execution graphs

Yard runs render as inline stage timelines. Each timeline renders where its run started:
after the latest message sent at or before the run's start time. Messages that arrive during
the run, and the run's own saved tool call and result, render below it, and the timeline keeps
its place. Concurrent runs each keep their own position. Aux invocation cards and inline MCP
App panels split the tool-call group at the call that spawned them, so each one renders where
its call happened instead of below the whole group. Active timelines update live while a run is
in flight; completed timelines rebuild on reload, while older results keep a compact final card.

The header shows the trace id, elapsed time, and overall status; the progress line counts
settled, running, and failed nodes. A collapsed **Program** block holds the Yard source.
Each `yield` renders as one step with its kind (`aux`, `infer`, `tool`) and the agent,
model, or tool it targets. `sequence([...])` steps list their children in order with source
ordinals; `all([...])` steps list children that run in parallel and show a `×N` tag. Both
show a done/total count. Yields inside conditionals, loops, and `try` blocks render as
dynamic regions rather than guaranteed steps. An aux step links straight to its thread with
**open line ↗**.

Steps show **Pending**, **Running**, **Complete**, **Failed**, **Cancelled**, **Settled**, or
**Not run** status. **Cancelled** marks a step stopped by an abort or deadline; **Not run**
marks a planned step the run finished without reaching. Click a step to expand its recorded
arguments, prompt, and result as formatted values, plus its start and finish times; use
**Expand all** or **Collapse all** to toggle every step at once. When a page loads after the
run without its runtime events, the timeline is rebuilt from the program alone and labeled
**reconstructed from program · per-step status not recorded**.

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

**Contains:** Hosts, synchronization state, connectivity, and advertised models: the models
each host reports it can serve through its configured backends. Each host card shows the
sync crypto suite the host booted with and the peers it holds a pre-shared key for, or
`unknown` when the host advertises neither. The Sync Mesh table's **PSK** column reads `ON`
or `OFF` for the local node's session with each peer. Only suite names and peer membership
are shown, never key material.

**Related documentation:** [State, consistency, and multi-host
operation](/bound/concepts/sync/) explains replication and relay. [Inference and model
routing](/bound/concepts/inference/) explains advertised models, and [Security
boundaries](/bound/concepts/security-boundaries/) explains the cluster trust boundary.

## Advisories

**Purpose:** Review operational findings and their current state.

**Contains:** Advisories in `proposed`, `approved`, `applied`, `dismissed`, or `deferred`
state. State changes require a note.

Each state change wakes scheduled work waiting on it, so an advisory can serve as an operator
gate. A workflow that needs sign-off files an advisory with the plan in its detail and action,
schedules its continuation with `task` and `on_event: advisory:approved:<id>`, and goes idle.
Approving the advisory here runs the continuation. The woken task's wakeup carries the
advisory title, the new status, who changed it, and the note.

| Event key | Fires when |
| --- | --- |
| `advisory:created:<type>` | An advisory of that type is created. |
| `advisory:<status>:<id>` | The advisory moves to `approved`, `dismissed`, `deferred`, or `applied`. |
| `advisory:resolved:<id>` | Any of those four transitions, or a soft-delete of an advisory that was not already `applied` or `dismissed` (status `deleted`). |

The wakeup fires on the host where the waiting task lives, including when the change was made
on another host. A task scheduled after the change does not wake for it. Removing an
`applied` or `dismissed` advisory, such as the automatic cleanup of resolved entries, wakes
nothing.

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

### Counters

The Advisories tab shows two badges, each hidden at zero. The red badge counts `proposed`
advisories that need the operator; the yellow badge counts untriaged friction entries. Cards use
the same colours: a red Service Advisory accent, or a yellow Friction accent.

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

Per-component costs come from each turn's recorded cost breakdown captured at pricing time,
so they are exact for turns priced by a catalog, static operator pricing, or a
component-returning `price(turn)` callback. Older turns and turns priced by a plain-number
callback carry no breakdown and split their total proportionally by token count.

The view refreshes automatically when the selected range includes the current time.

**Related documentation:** [Inference and model routing](/bound/concepts/inference/)
explains provider requests and prompt caching. [State, consistency, and multi-host
operation](/bound/concepts/sync/) explains relay roles.

## Persona

**Purpose:** Inspect and edit the agent's shared persona.

**Contains:** A **Main-agent name** field above a Markdown editor for the cluster-wide persona.
The name labels the main agent's turns and its errands in auxiliary threads, and the main agent
sees it in its system prompt. It does not rename platform bot accounts such as the Discord bot,
whose name comes from the platform's bot configuration. **Save name** stores
the trimmed value, and **Clear**, or saving an empty field, returns to the default label. The field
accepts up to 64 characters; a name the server rejects, such as one containing control
characters, shows its error under the field and leaves the stored name unchanged.

The persona editor is capped at 64 KB. Both values are used by later turns and synchronize to
other hosts according to the cluster state model.

**Related documentation:** [Configuration reference](/bound/reference/configuration/) covers
configuration lookup, and [State, consistency, and multi-host
operation](/bound/concepts/sync/) explains cluster-wide state visibility.

## Models

**Purpose:** Manage cluster-wide model routing preferences and inspect per-host route supply.

**Contains:** A searchable, alphabetical list of logical models, each labeled with its display name,
route and host counts, and a health dot. Display names come from the provider catalog, then
`models.dev`, then the raw provider model ID, with the highest-precedence source winning when routes
disagree. Models that would share a name append their snapshot suffix in parentheses, such as
`GPT-4o (2024-08-06)`. The health dot is green when a preferred route is healthy, amber when the
model is serving through a fallback route, and gray when no route is available or no host has
reported the route's health.

Selecting a model opens a detail pane listing its routes in preference order as
`provider:model on host` (for example, `zai:glm-5.3-flash on MSI`). Each route shows its read-only
automatic health status (such as `Backing off, retrying in 4m`), up and down controls for route
order, and an **Enabled** toggle that excludes the route when turned off. A route listed in the
order that no host currently advertises appears as **Unavailable** with a **Remove** button. The
**Fallback policy** selector sets how the model handles refusals: **Cluster default**, **Custom
list**, or **Never fall back**.

The **Roles & aliases** section maps the built-in `default`, `heavy`, and `fast` roles and custom
alias names to available cluster models.

Route health belongs to the host that serves the route. That host records the outcome of every
call it makes to the provider, including calls it runs for other hosts, and the page shows that
host's view. For a route on another host, the host serving the page asks it over the cluster's
authenticated sync connection, with a 4-second limit per host, and asks again at most every 15
seconds. Once a host has answered, the page shows that answer at once and refreshes it in the
background; only the first request to a host waits, up to the 4-second limit. An answer that
arrives after the limit is still picked up and shown on the next read. A peer's report stays on
screen, with its age (`Healthy (reported 2m ago)`), for as long as that host's heartbeat is less
than 5 minutes old, and is dropped when the heartbeat goes stale. A route reads `Unknown` with the
reason in parentheses: the host's heartbeat is stale, no report has arrived yet, the last request
failed or timed out, the host did not list the route, or no local backend serves a local route.
Failed requests to a host are logged as warnings, at most once per 15-second retry window. A
recent heartbeat on its own never marks a route healthy, and a missing
answer never marks it failed. The page re-reads health every 30 seconds while open, and the model
picker re-reads it each time it opens and every minute. These reports only drive the display:
they never change how this host routes requests, and they are not synced. Route order, enabled
routes, fallback policies, and alias mappings are cluster-synced, so an edit on any host applies
everywhere.

**Related documentation:** [Inference and model routing](/bound/concepts/inference/) explains
route ranking, health recovery, drains, stickiness, and refusal fallback. [State, consistency,
and multi-host operation](/bound/concepts/sync/) explains cluster-wide state visibility.
