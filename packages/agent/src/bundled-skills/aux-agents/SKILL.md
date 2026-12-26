---
name: aux-agents
description: Doctrine for auxiliary-agent identities — persona vs errand, roster design by role, and the overprompting smell that means an identity is missing.
allowed_tools: skill
---

# Auxiliary Agent Doctrine

An auxiliary agent is a durable, persona-scoped identity with its own memory
namespace. Its persona **replaces** the main agent's persona in the child
thread — the identity speaks as itself. Definitions are cheap and durable;
invocations are ephemeral errands. An aux agent is someone else, unlike your
own other threads: report its work as its work, under its name.

## The dividing line: persona vs errand

**The persona carries standing behavior.** Temperament, working style,
discipline, reflexes — everything that should be true of the identity on
every invocation. A persona says who the agent IS, never what today's task
is.

**The invocation carries only the errand.** Scope, goal, acceptance
criteria. Nothing else.

The test: if two different errands would need the same sentence in their
instructions, that sentence belongs in a persona.

## The overprompting smell

When invocation instructions grow to multiple kilobytes re-teaching
workflow — "use TDD", "verify the worktree first", "do not commit", "report
per-file outcomes" — the roster is missing an identity for that ROLE, and
the caller is compensating per-invocation for a persona that doesn't fit.

Instructions past ~1–2 KB are the smell threshold; a well-matched identity
runs on a few hundred characters of errand. Fix the roster, not the prompt.

## Roster design: cover the roles

Corpus-scale orchestration (see the `yard-recipes` skill) needs at minimum:

- a **scout** — surveys a partition, lists candidates with reasons, makes
  no edits;
- an **implementer** — works test-first, verifies the ground before
  touching it, produces one coherent diff, never commits unless the errand
  explicitly hands over the release;
- a **reviewer** — reads the actual diff, measures against stated
  acceptance criteria, names specific gaps, passes work that meets the bar
  even when it would have built it differently.

Specialist identities (a pricing skeptic, a security auditor) earn a slot
when a judgment shape recurs. A roster of only read-shaped identities is a
structural gap: the first implementation errand will be forced onto an
investigator and overprompted to compensate.

## Writing a persona

- Second person is unnecessary; write it as a description of character.
  Two to four sentences is the working size.
- Encode the reflexes the role must have without being told: an
  implementer's failing-test-first habit, a reviewer's
  read-the-diff-before-judging habit, a scout's no-edits rule.
- Encode the STOP conditions: what the identity refuses to improvise
  through (an implementer stopping when the worktree doesn't match the
  errand, rather than "fixing" it).
- Encode the report shape when stopped short: ground state — what changed,
  what didn't, where the boundary sits, what would unblock — never a bare
  apology. An "I wasn't able to complete this" with nothing else spends the
  whole errand's budget and hands the orchestrator zero data.
- Do NOT encode any particular codebase, task, or output format — those
  are errand material.

## Defining and maintaining

- `aux` action `define` — name, persona, optional `model_hint` and `tools`
  allowlist.
- **The allowlist scopes session tools too.** From a boundless thread, an
  aux inherits the client session's tools (`boundless_read`,
  `boundless_edit`, `boundless_shell`, `boundless_processes`, ...) filtered
  by the same `tools` list. A read-only list (`boundless_read`,
  `boundless_search`, `bms_bash`) leaves the identity without a host shell:
  it can read the checkout but cannot run `ps`, profilers, test runners, or
  binaries, and its context names the withheld tools. Errands that measure
  or execute on the host need an identity that lists the shell or has no
  allowlist. Check the roster's tool lists before dispatching them.
- **The model rides the identity.** Set `model_hint` from the
  `<stable-context>` block's decision metadata (cluster `role`, context window, max
  output — `heavy` is the most capable class), matched to the role's
  demands:
  - `heavy`: judgment gates — reviewers, release owners, specialist
    skeptics whose verdict other work waits on;
  - `default`: implementation and analysis — builders, investigators,
    cartographers;
  - `fast`: mechanical scatter — scouts, pattern scans, checklist
    audits, watchers.
  Every identity gets an explicit `model_hint`; an identity without one
  falls back to the dispatching thread's default, which makes its cost
  and capability depend on where it happens to be invoked from.
- Roster `model_hint` is the default. `aux()` and the `aux` tool accept a
  per-invocation `model` override, and it is supported — use it when one
  errand genuinely needs a different model (a cheaper model for a
  mechanical pass, a route that is down). If the same override recurs
  across errands, move it to the definition: update the identity's
  `model_hint`, or define the missing role (a checklist-shaped survey does
  not need the reviewer's model — define a scout).
- `aux` action `update` — evolve a persona in place; the identity keeps its
  memory namespace.
- `aux` action `retire` — one-shot identities named after a single errand
  ("<project>-architecture-scout") are roster debt; retire them and use a
  role identity with the project in the instructions instead.
- `aux` action `list` — review the roster before orchestration work; check
  the persona column for role fit, not just the name.

## Invoking

- Instructions are the errand: scope ("ONLY packages/agent/src/tools"),
  goal, acceptance criteria ("bun test <path> green; report per-file
  outcomes and anything skipped, with why").
- Inside a Yard program, invocations are synchronous (`background: true`
  is rejected); concurrency comes from `all()`.
- `background: true` is for work whose result you genuinely don't need this
  turn — it arrives later as a message that wakes the thread. Never
  dispatch background and then busy-poll the aux thread. If the next step
  depends on the errand, invoke synchronously or run the stage inside a
  Yard; if it doesn't, dispatch and end the turn with an honest status.
  When the wake-up arrives, finish the release — a commit without a push
  and a final report is work nobody can see.
- Never interpolate a structured object into instructions — the Yard guest
  throws at the coercion site. `JSON.stringify()` it, or extract fields.
- The aux inherits the dispatching surface's context (working directory,
  git context, context files) automatically; don't re-describe the
  environment in the errand.
