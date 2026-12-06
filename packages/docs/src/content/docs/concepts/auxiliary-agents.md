---
title: Auxiliary agents
description: How durable subordinate identities isolate bounded work and return focused results to the main agent.
---

Auxiliary agents let the main agent hand off a bounded piece of work and receive a focused
result. Use foreground work when the main agent needs that result before its next step; use
background work when the task is independent and the main agent can continue meanwhile.

Each auxiliary agent has a durable **identity**: a name, persona, and isolated memory used
across assignments. An **invocation** is one assignment to that identity. It runs in a child
thread and returns its result to the parent thread.

## Identity and invocation

The identity supplies a reusable working style, while each invocation supplies one-time
instructions for a particular errand. A broadly useful identity such as a terse,
evidence-focused scout can therefore handle unrelated investigations without creating a
new identity for each topic.

Only the main agent invokes auxiliary agents. The operator can ask it to define or use an identity,
and it decides whether delegation is useful. See [Agent
tools](/bound/reference/agent-tools/) for actions, parameters, and current limits.

## Foreground and background work

A foreground invocation pauses the main agent's next decision until the result arrives. A
background invocation lets the main agent continue and makes the result available when it
completes.

Both modes preserve the same parent-child authority relationship; they differ only in when
the parent waits. Interruption, dispatch, and recovery behavior follows the [work
lifecycle](/bound/concepts/work-lifecycle/).

## Memory isolation

Every auxiliary memory entry belongs to that identity's namespace. Key uniqueness is per
namespace, so different identities can use the same descriptive key without collision.

Visibility is intentionally asymmetric:

- An auxiliary identity reads only its own memory; the main agent's memory and a sibling identity's memory stay out of reach.
- The main agent can read and write an auxiliary identity's memory by naming that identity.

This boundary keeps the subordinate context narrow while allowing the main agent to retain
and revisit useful findings. Retiring an identity prevents new invocations, while its
existing memory remains readable to the main agent. [Memory and knowledge
graph](/bound/concepts/memory/) explains memory tiers, edges, and context selection.

## Capability boundaries

The main agent holds the orchestration capabilities for delegation, scheduling, and
cross-thread messaging, and auxiliary agents run without them. Delegation is one level deep,
and the main agent remains the scheduler. A tool allowlist can narrow the remaining
capabilities for an identity.

An invocation inherits the dispatching thread's surface context as well as its eligible
client tools. An invocation from the `boundless` terminal client therefore receives the same working directory, Git
context, and injected context files as its parent; connector and web invocations preserve
their corresponding platform context. The auxiliary persona replaces the main agent's
persona in the child thread's system prompt, so the identity speaks as itself. Orchestration
restrictions still apply to inherited context, and
host access still follows the [sandbox and filesystem model](/bound/concepts/sandbox/).
[Security boundaries](/bound/concepts/security-boundaries/) places these identity and
capability limits in the broader trust model.

Client tools reach an auxiliary agent even when its loop runs on a different host from the
parent's client session. Auxiliary agents share the parent session's client, so their client
tool calls share the per-session concurrency cap
([`max_inflight_client_tools_per_session`](/bound/reference/configuration/#syncjs--syncjson)).

If the parent's client session disappears or the parent turn is cancelled, errands that need
client tools stop with an error instead of running without them. Inside a
[Yard](/bound/concepts/yards/), Bound's multi-stage orchestration workflow, that failure ends
the run.

## Child threads and focused results

Each invocation creates a child thread associated with the parent and the auxiliary
identity. The auxiliary agent receives its instructions as work dispatched by the main agent
rather than as a human message. Child threads stay out of the web UI thread directory because
they are internal errands; the invoking chat turn carries the result and a link into the child
transcript.

This structure keeps exploratory steps out of the main conversation's immediate context.
The parent receives the answer it needs rather than every intermediate search, tool result,
or dead end. Child threads, tool availability, and owning hosts fit into the broader [system
model](/bound/concepts/system-model/), while the [agent
system](/bound/concepts/agent-system/) explains the parent loop.

Use an auxiliary agent when work has a wide working set but a narrow deliverable, or when an
independent task can run in the background. Keep work in the main thread when the steps are
small, tightly coupled to the conversation, or require frequent direction from the user.
