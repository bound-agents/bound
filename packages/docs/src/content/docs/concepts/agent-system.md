---
title: Agent loop and work lifecycle
description: How Bound turns triggers into durable work, model decisions, tool calls, and persisted conversation state.
---

Bound presents one persistent agent across threads and interfaces. This page explains the
loop that advances that agent, the tools it can use, and the lifecycle that moves work from
intake to completion. For the larger architectural picture, see the
[system model](/bound/concepts/system-model/).

## The agent loop

A trigger starts or resumes work on a thread. The trigger can be a user message, scheduled
work, or an external event. The loop then:

1. Assembles the thread's conversation, relevant memory, active skills, and live state.
2. Resolves a model and sends it the assembled context.
3. Interprets the model response as either a reply or one or more tool calls.
4. Executes each requested tool, adds its result to the conversation, and asks the model for
   the next decision. Steps 3 and 4 repeat while the model requests more tools.
5. Exits the decision cycle when the model returns a reply without another tool call, then
   persists the resulting messages and state before the turn becomes idle.

The loop host coordinates this cycle. [Inference routing](/bound/concepts/inference/) and
tool routing can place individual operations on another host without moving the loop itself.

Each turn runs with an identity in its system context. For the main agent, that includes the
cluster-wide [persona](/bound/reference/configuration/#persona) and optional
[`agent_name`](/bound/reference/configuration/#agent_name). Auxiliary agents substitute their own
identity, and platform connector accounts, such as a Discord bot, use the name configured in their
platform settings.

## Tool categories

Bound combines several sources of tools in one registry:

- **State and coordination tools** work with memory, tasks, advisories, threads, and host
  information.
- **Agent extension tools** activate skills or delegate bounded work to
  [auxiliary agents](/bound/concepts/auxiliary-agents/).
- **Integration tools** come from platform connectors and Model Context Protocol (MCP)
  servers.
- **Client tools** are supplied by a live client session, such as the file and shell tools
  exposed by the `boundless` terminal client.

Which tools a turn receives depends on its interface, thread context, connected services,
and capability boundaries. See [Agent tools](/bound/reference/agent-tools/) for tool names,
actions, and parameters.

## Context assembly and history telescoping

Every turn prepares a prompt that fits the selected model's context window while keeping full
conversation history stored in Bound's database.

When a thread fits within its token target, Bound sends the stored conversation intact. When a
long thread exceeds that target, Bound telescopes history across three levels of detail:

- **Recent turns** stay at full resolution so the active task keeps its exact context.
- **Middle history** folds older tool activity into compact action summaries that carry short
  locators back to the stored records.
- **Ancient history** replaces the oldest turns with a dropped-range marker and an asynchronously
  updated rolling summary labeled with its coverage state (absent, current, stale, partial, or
  failed).

Rolling summaries and folded lines are lossy orientation aids. When the agent needs exact wording
or output from earlier in a thread, it recovers the retained record page by page through the
read-only `query` tool using the routes embedded in markers and stubs. Large tool outputs stored
outside the main message log remain recoverable while their backing file exists; if that file
was deleted or never persisted, the prompt marks the output unavailable so the agent knows to
re-run the tool.

Between consecutive turns in the same main-agent thread, Bound can reuse in-process assembled
context and append only new messages when the active tools, identity, and model capabilities stay
unchanged. Under budget pressure on a warm turn, Bound may replace older inline tool results with
recovery stubs before falling back to a full rebuild. Upstream provider prompt caching operates
separately from this in-process reuse; Bound keeps stable prompt prefixes intact to support cache
hits, while retention and eviction depend on the model provider.

## Scheduled and event-driven turns

Recurring, deferred, and event-driven tasks all trigger the same agent loop. Once triggered,
they follow the same model-decision, tool-call, and tool-result cycle as a user message.

External events enter through integrations such as [webhooks](/bound/integrations/webhooks/),
[RSS feeds](/bound/integrations/rss-feeds/), and platform connectors. Connectors can also
contribute scoped tools appropriate to the receiving thread.

A task runs on its own model hint first, then its thread's hint, then the cluster default model.

## Work lifecycle stages

Work moves through a subset of these stages depending on its source:

1. **Trigger.** A message, scheduled deadline, external event, invocation, or API request asks
   Bound to do work.
2. **Validate and authorize.** The intake path checks the request and applies its authorization
   rules.
3. **Deduplicate where supported.** Some intake paths recognize a stable source identifier;
   others do not provide that boundary.
4. **Persist or enqueue.** Bound records the message, task, or invocation state and makes the
   work available to run.
5. **Claim or route.** The scheduler or intake path selects a host to own the loop (the
   **loop host**).
6. **Run the agent loop.** The loop host builds context and runs the model-and-tool cycle.
   Individual model and tool operations can run locally or relay while the loop stays on the
   loop host.
7. **Persist the result.** The loop records its response and relevant task or invocation state.
8. **Replicate selected state.** In a cluster, selected state follows
   [State, consistency, and multi-host operation](/bound/concepts/sync/).
9. **Complete, fail, or retry.** Completion, failure, and retry behavior follow the source that
   created the work.

The Responses API sits outside these durable stages. It handles a stateless model request, and
the caller manages conversation state and retries.

## Source comparison

| Source | Durable Bound work? | Ownership | Deduplication | Retry or delivery note |
| --- | --- | --- | --- | --- |
| Interactive message | Yes; the message is recorded in its thread. | Receiving host is the loop host. | None. | Runs one turn per recorded message. |
| Scheduled or deferred task | Yes; the scheduler wakes recorded work. | Task claiming selects the loop host. | Claimed once per due firing. | Controlled by the task schedule and retry policy. |
| Webhook | Yes; a valid HTTP event wakes linked work. | Selected host is the loop host. | Delivery ID headers when present. | Delivery retries depend on the sending service. See [Webhooks](/bound/integrations/webhooks/). |
| RSS feed | Yes; polling discovers an item and wakes work. | Selected host is the loop host. | Previously seen items are skipped. | Delivery depends on polling. See [RSS feeds](/bound/integrations/rss-feeds/). |
| Connector event | Yes; an external event wakes work. | Selected host is the loop host. | Platform-dependent. | Undelivered events are recovered automatically. |
| Advisory change | Yes; a change to an advisory wakes tasks waiting on it. | The waiting task's home host is the loop host. | A replayed change wakes nothing. | Undelivered events are recovered automatically. See [Advisories](/bound/interfaces/web-ui/#advisories). |
| Auxiliary invocation | Yes; the main agent starts foreground or background work. | Selected host is the loop host. | None. | Work may restart from its initial input after interruption. See [Auxiliary agents and Yards](/bound/concepts/auxiliary-agents/). |
| Responses API | No. | Caller owns conversation state; there is no durable loop host. | Caller-managed. | Caller-managed. |

### Operator gates

An advisory can pause work until an operator acts. The agent stages a change, files an advisory
describing it, and schedules a continuation that waits on the advisory while the thread goes
idle. When the operator approves, dismisses, defers, or applies the advisory, the continuation
wakes with the advisory's new status and resolution note.

## Reliability and distribution

Intake deduplication and single-host claiming reduce duplicate execution, but they do not
guarantee exactly-once external side effects. Retry and delivery semantics vary by source.

Make automation idempotent. Tools that create, send, charge, or update an external resource
should tolerate a repeated request and use a stable external idempotency key when the target
supports one.

Conversation and tool results are durable Bound state; host-local capabilities remain tied
to the host or client that provides them. See [State, consistency, and multi-host
operation](/bound/concepts/sync/) for how durable state and remote capabilities cross host
boundaries.
