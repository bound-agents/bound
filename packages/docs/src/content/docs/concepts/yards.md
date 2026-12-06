---
title: Work orchestration with Yards
description: Understand how Bound agents coordinate bounded, multi-stage work and what to expect from the result.
---

Some requests need more than one bounded step: for example, auditing several areas, comparing
independent sources, or making a change that requires investigation, implementation, and review.
Ask for the outcome in ordinary language. The agent decides whether that shape fits the work;
it authors and controls its own internal workflow.

When it does, the agent sets up a **Yard**: a trainyard-like, bounded coordination plan that routes
focused errands through the work and gathers their results.

## When a Yard fits

Yard-backed work is suited to requests such as:

- a broad audit across several areas;
- a change that spans multiple independent parts of a project;
- a comparison that needs evidence from separate sources;
- work that benefits from distinct investigation and review stages.

A straightforward question, one direct action, or a small self-contained edit usually does not need a Yard.
The agent can handle those requests with its ordinary tools.

## How the work proceeds

A Yard is the bounded coordination plan behind the work. Auxiliary agents are its specialist
workers: each receives a focused errand, works in its own child thread, and returns a result for
the main agent to use. The main agent remains responsible for the request, the plan, and the final
response.

A substantial request can therefore take a recognizable shape:

1. **Parallel investigation**: specialists examine separate, independent scopes at the same time.
2. **Synthesis**: the main agent compares their findings and turns them into a decision or concrete
   next steps.
3. **Implementation and review**: a worker may make a focused change while another checks the
   actual result against the request.
4. **Targeted repair**: a failed check or review finding goes back only to the relevant scope,
   rather than restarting all of the work.

A request may need only one specialist, or stop after investigation when the evidence does not
support a change.

The agent writes and runs the Yard plan itself. The visible work is focused investigation, a
synthesis step, and a final answer from the main agent. Progress may be grouped by scope or
stage rather than reported step by step. See
[Auxiliary agents](/bound/concepts/auxiliary-agents/) for worker identity, isolation, and
capability boundaries.

## Safeguards

All work inside a Yard runs under the same access controls, sandboxing, and side-effect rules as
direct agent work.

Each run enforces time and concurrency limits. For file-editing work across multiple areas, the
plan partitions changes into non-overlapping scopes and runs review and validation stages before
delivering changes intended for release.

## Limits

Time limits, unavailable tools, failed steps, missing evidence, or external blockers can leave
part of a request incomplete. Review catches gaps and triggers targeted correction against the
available evidence, and the final response reports what remains. Some failures, such as a
lost client session, end the run outright (see
[Auxiliary agents](/bound/concepts/auxiliary-agents/)).

## What the result covers

A completed Yard run summarizes the outcome in the main thread, including:

- completed work and how it was validated;
- incomplete or unexamined scopes;
- blockers and remaining risks;
- resulting artifacts, such as changed files, reports, or other deliverables.

Operators can evaluate the delivered outcome from this summary without inspecting the internal
workflow.

## Inspecting Yard execution

In the web UI and the `boundless` terminal client, an active Yard run renders as a live
execution tree. See the [Web UI reference](/bound/interfaces/web-ui/#yard-execution-graphs) and
[Follow Yard execution](/bound/interfaces/boundless/#follow-yard-execution).
