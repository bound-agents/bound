---
title: Use auxiliary agents and Yards
description: Define reusable auxiliary-agent identities, run foreground or background errands, and coordinate multi-stage parallel work with Yards.
---

This guide covers how to define specialist auxiliary-agent identities, delegate foreground and background errands, request multi-stage parallel work with Yards, inspect child threads and execution graphs, and maintain the active roster.

## Prerequisites

- A running Bound server.
- The web UI or the `boundless` terminal client for inspecting child threads and Yard runs.

## Choose between inline work, auxiliary agents, and Yards

Match the delegation style to the size and structure of the task:

| Work shape | Best approach | Why |
| --- | --- | --- |
| Small edit, direct question, or interactive back-and-forth | Main thread | Keeps conversation context together with minimal overhead |
| Bounded research, review, or verification with a wide reading set | Auxiliary agent | Isolates exploratory tool calls in a child thread and returns a focused answer |
| Broad audit, multi-directory change, or multi-stage plan with review | Yard | Coordinates parallel auxiliary errands, synthesizes results, and gates acceptance |

For the underlying trust and isolation model, see [Auxiliary agents and Yards](/bound/concepts/auxiliary-agents/).

## Define a reusable auxiliary identity

An auxiliary identity defines a durable working style rather than a one-off task. Keep the persona focused on temperament, standards, and habits, and pass the specific assignment in each invocation's instructions.

Each identity can set:

- **Name:** Lowercase letters, digits, and hyphens, up to 64 characters (for example, `code-scout` or `change-reviewer`).
- **Persona:** Standing instructions that replace the main agent's persona in the child thread.
- **Default model (`model_hint`):** A logical model name or cluster role or alias (such as `fast` or `heavy`) so Bound can fail over across healthy routes.
- **Tool allowlist (`tools`):** An optional subset of available tools to narrow what the identity can call. Auxiliary agents always run without delegation, scheduling, or cross-thread orchestration tools. The allowlist also filters the tools an aux inherits from a `boundless` session: an identity listing only read tools (`boundless_read`, `boundless_search`, `bms_bash`) can read the working directory but has no `boundless_shell` or `boundless_processes`, so it cannot run commands or profilers on that host. Leave `tools` unset, or list the shell, for identities that must run host commands. When an allowlist withholds session tools, the aux is told which ones.

Ask the main agent to define a new identity in any thread:

```text
Define an auxiliary agent named code-scout with model_hint "fast".
Persona: Terse, evidence-first codebase researcher. Read files, trace call paths,
and cite exact file paths and symbol names. Make no edits.
Limit its tools to boundless_read, boundless_read_structure, boundless_search,
boundless_find_symbol, and boundless_ast_query.
```

Each identity receives an isolated memory namespace that persists across invocations. The auxiliary agent reads and writes only its own memory, while the main agent can inspect or update that namespace by name. See [Auxiliary-agent actions](/bound/reference/agent-tools/#auxiliary-agent-actions) for the full `aux` action set.

## Run foreground and background errands

When the main agent invokes an auxiliary identity, it creates a child thread and sends the errand instructions to that identity. Choose foreground or background execution based on whether the main thread needs the result immediately:

- **Foreground invocation:** Pauses the main thread until the auxiliary agent finishes and returns its result. Use foreground errands when the next decision depends on the findings.
- **Background invocation:** Returns immediately so the main thread continues working while the errand runs. The result wakes the parent thread when the auxiliary agent finishes.

Ask for either mode in ordinary language, and include a per-invocation `model` or `effort` override when a single errand calls for a different model or reasoning depth:

```text
Have code-scout trace how webhook signatures are validated and report the file paths in the foreground.
```

```text
Run change-reviewer in the background with high effort to audit the diff in packages/sync.
```

### Inspect child threads

Child threads stay out of the main thread directory so internal errands do not clutter conversation history. Inspect a child thread directly when reviewing intermediate tool calls or verifying evidence:

- **Web UI:** In **Line**, select **Open line** on the auxiliary invocation card to open the child thread while it runs or after it completes.
- **`boundless` terminal client:** Press `Ctrl+O` to open the inspector and browse auxiliary invocations from the current thread.

A background errand runs only on the host that started it. To message its agent, use that host's web UI. A message sent from another host is saved in the child thread but does not wake the agent, and an alert there names the right host.

If the only route for an auxiliary agent's model reaches its usage limit, the errand fails instead of waiting for the reset. The main agent gets the error, with the reset time if the provider gave one. If several routes failed, it is the earliest reset still to come. Ask for the errand again after the reset, or with another model.

In one turn, the main agent can have 20 foreground auxiliary agents running at once, counting those in a Yard. One more fails with an error saying that it did not start. Ask for it again when another has finished.

## Coordinate multi-stage work with Yards

Use a Yard when a request spans several independent scopes or benefits from distinct investigation, implementation, and review stages. Examples include auditing every package in a monorepo, applying a uniform refactor across independent directories, or comparing evidence from separate sources before deciding on edits.

### Request a Yard workflow

Describe the desired outcome, scope boundaries, and verification criteria in plain language. The main agent decides how to partition the work, writes the Yard plan, scatters errands across auxiliary agents in parallel, synthesizes their findings, and reports the outcome.

```text
Audit every package under packages/ for missing error handling on network calls.
Partition by package, have code-scout survey each package in parallel, summarize
the findings, and report any packages with no issues.
```

Inside a Yard, individual tools and auxiliary invocations run synchronously within parallel stages; `background: true` is rejected because the Yard manages concurrency directly. An errand that ends with an error counts as a failed step, so the Yard can retry it, report it, or stop. When a Yard completes, the main thread summarizes completed work, validation results, skipped scopes, blockers, and produced artifacts.

### Gate and route with a decision model

When the cluster has a decision model (a route whose modality is `decision`), a Yard can ask it typed questions with `decide()` instead of prompting a chat model for structured output. A decision model returns calibrated numbers: the probability that a condition holds, one option from a fixed set with a probability per option, or a level on an ordered rubric. Use it for pass/hold review gates, routing items to a known set of owners, and rubric grading; ask for it by name in the request:

```text
Triage the open issues in a Yard. Use the decision model to score severity and pick the
owning subsystem for each, route the ones it is at least 85% sure about, and list the rest
for me.
```

Decision calls count toward the Yard's `usage` as `decision_calls` and `decision_tokens`, bill input tokens only, and appear as `decide` steps on Yard cards.

### Inspect active and completed Yard runs

- **Web UI:** Watch the live stage timeline directly in **Line**. Expand any `aux`, `infer`, `decide`, or `tool` step to inspect its arguments, prompt, and result, or open an auxiliary step's child thread. See [Yard execution graphs](/bound/interfaces/web-ui/#yard-execution-graphs).
- **`boundless` terminal client:** Follow live stage progress in the terminal, or press `Ctrl+O` (or click a Yard card) to open the Yard and auxiliary inspector. See [Follow Yard execution](/bound/interfaces/boundless/#follow-yard-execution).

## Maintain the auxiliary roster

Keep the roster small and reusable by updating existing identities instead of creating near-duplicates that split memory namespaces.

- **List active identities:** Ask the main agent to list current auxiliary agents (`aux` `list`) to review names, default models, and personas.
- **Update an identity:** Ask the main agent to change an active identity's persona, `model_hint`, or `tools` allowlist (`aux` `update`). Existing memory carries over, and the updated definition applies on the next invocation while any in-flight turn finishes on the definition it started with.
- **Retire an unused identity:** Ask the main agent to retire an identity (`aux` `retire`) when it is no longer needed. Retirement removes the identity from the active roster and blocks new invocations while keeping its memory readable to the main agent. Defining the same name later starts a fresh identity.
