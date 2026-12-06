---
title: Auxiliary agents and Yards
description: How durable subordinate identities isolate bounded work and how Yards coordinate multi-stage errands.
---

Auxiliary agents let the main agent hand off a bounded piece of work and receive a focused
result. Use foreground work when the main agent needs that result before its next step; use
background work when the task is independent and the main agent can continue meanwhile. For
multi-stage requests, the main agent can coordinate several auxiliary agents inside a Yard.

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
the parent waits. Interruption, dispatch, and recovery behavior follows the
[work lifecycle](/bound/concepts/agent-system/#work-lifecycle-stages).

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
restrictions still apply to inherited context, and host access still follows
[Security, sandboxes, and filesystems](/bound/concepts/security-boundaries/).

Client tools reach an auxiliary agent even when its loop runs on a different host from the
parent's client session. Auxiliary agents share the parent session's client, so their client
tool calls share the per-session concurrency cap
([`max_inflight_client_tools_per_session`](/bound/reference/configuration/#syncjs--syncjson)).

If the parent's client session disappears or the parent turn is cancelled, errands that need
client tools stop with an error instead of running without them. Inside a
[Yard](#work-orchestration-with-yards), that failure ends the run.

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

## Work orchestration with Yards

Some requests need more than one bounded step, such as auditing several areas, comparing
independent sources, or making a change that requires investigation, implementation, and
review. Ask for the outcome in ordinary language; the main agent decides when to set up a
**Yard**, a bounded coordination plan that routes focused errands to auxiliary agents and
gathers their results.

### When a Yard fits

Yard-backed work is suited to requests such as:

- a broad audit across several areas;
- a change that spans multiple independent parts of a project;
- a comparison that needs evidence from separate sources;
- work that benefits from distinct investigation and review stages.

A straightforward question, one direct action, or a small self-contained edit uses the agent's
ordinary tools.

### How multi-stage work proceeds

Auxiliary agents act as specialist workers inside a Yard. Each receives a focused errand, works
in its own child thread, and returns a result for the main agent to use. The main agent remains
responsible for the request, the plan, and the final response.

A substantial request typically follows four stages:

1. **Parallel investigation:** Specialists examine separate, independent scopes at the same
   time.
2. **Synthesis:** The main agent compares their findings and turns them into a decision or
   concrete next steps.
3. **Implementation and review:** Workers apply focused changes while reviewers check the
   actual result against the request.
4. **Targeted repair:** A failed check or review finding returns to the affected scope so the
   rest of the work stays intact.

A request may need only one specialist, or stop after investigation when the evidence does not
support a change. Progress may be grouped by scope or stage in the main thread.

### Safeguards and limits

All work inside a Yard runs under the same access controls, sandboxing, and side-effect rules
as direct agent work. Each run enforces time and concurrency limits. For file-editing work
across multiple areas, the plan partitions changes into non-overlapping scopes and runs review
and validation stages before delivering changes intended for release.

Time limits, unavailable tools, failed steps, missing evidence, or external blockers can leave
part of a request incomplete. Review catches gaps and triggers targeted correction against the
available evidence, and the final response reports what remains. Some failures, such as a lost
client session, end the run outright.

### Results and inspection

A completed Yard run summarizes the outcome in the main thread, including:

- completed work and how it was validated;
- incomplete or unexamined scopes;
- blockers and remaining risks;
- resulting artifacts, such as changed files, reports, or other deliverables.

Operators can evaluate the delivered outcome from this summary without inspecting the internal
workflow. In the web UI and the `boundless` terminal client, an active Yard run renders as a
live execution tree. See the [Web UI reference](/bound/interfaces/web-ui/#yard-execution-graphs)
and [Follow Yard execution](/bound/interfaces/boundless/#follow-yard-execution).
