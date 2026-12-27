---
name: yard-recipes
description: Working recipes for the yard tool — scatter-gather orchestration, effect selection, partitioning doctrine, and the failure modes that waste runs.
allowed_tools: skill
---

# Yard Recipes

Yard executes a bounded JavaScript generator (`function* main(input)`) that
yields branded effects — `tool()`, `infer()`, `decide()`, `aux()`, `all()`, `sequence()` —
while corpus-scale intermediates stay inside the program. Read this before
writing a nontrivial program; the recipes here are the difference between a
run that covers the task and a run that samples it.

## Choosing the right effect

The unit of substantive work is an **agent**, not a raw tool call.

- `aux(name, instructions, options?)` — the normal unit of work. An aux agent
  runs a real tool loop: it can read, edit, run commands, and exercise
  judgment. Anything that is itself "a job" belongs in an aux errand.
- `infer(modelId, { prompt, input?, schema? })` — pure text-to-text. The
  invoked model has NO tools, no filesystem, and sees nothing beyond your
  prompt and input. Asking it to "inspect the repo" or "apply edits" fails
  structurally. Use it to structure and synthesize data already in hand —
  always with a `schema` when the result feeds another stage. A reply that
  misses the schema gets `schema_retries` repair re-asks (default 1, max 2,
  0 opts out) carrying the error and a raw excerpt; each miss lands on the
  effect's trace span and its tokens count toward usage.
- `decide(modelId, { state, questions })` — a decision model: a fixed-format
  evaluator that answers typed questions over one shared `state` in a single
  pass and returns calibrated numbers, not text. `noul` gives the probability
  a condition holds, `choice` picks one key of `criteria` with a probability
  per option, `score` places the state on an ordered 2–10 level rubric. It
  has no tools and bills input tokens only.
- `tool(name, args)` — glue. Enumeration up front (a listing, a search),
  verification at the end (a test run). If a program's core work is a chain
  of raw `tool()` calls, that work belongs inside an `aux()` errand instead.

### `decide()` or `infer({ schema })`?

Reach for `decide()` when the answer is a judgment over fixed outcomes and
the program branches on it: a pass/hold gate, routing among known labels,
grading against a rubric, several such questions over the same state. You
get a probability to threshold, the questions are validated at
construction, and there is no parse-and-repair loop to pay for. Reach for
`infer({ schema })` when the answer is open-ended: extracted fields,
generated text, a plan, a list whose members the model has to invent.

`decide()` takes an explicit decision-model id (a `decision`-modality
route; pass it in `input`, e.g. `input.judge_model`). A chat model is
rejected at resolution, and a decision model cannot serve `infer()`.
Answers come back keyed by question id; a question the model declined is
absent, so check each id before reading it.

## Passing data between stages

Effect results are ordinary JS values inside the program. Two rules:

1. **Never interpolate an object into a string.** The guest throws at the
   coercion site (`` `${someObject}` `` would embed `[object Object]`).
   `JSON.stringify()` the value, or extract the fields you need. `String(x)`
   is the same trap: aux/tool results can be structured objects, and
   `String(result).slice(0, n)` dies identically. Truncate AFTER stringify:
   `JSON.stringify(value).slice(0, n)`.
2. **`infer()` takes structured data via `request.input`**, not via prompt
   interpolation. The prompt says what to do; `input` carries the data.

## Sizing: partition on the first attempt

A corpus-scale request ("clean up the codebase", "audit every handler")
deserves a partitioned plan from the start — not a hand-run survey in your
own loop first, and not two broad errands that sample the surface.

- A **partition** is the smallest unit one agent can exhaustively cover and
  verify: a directory or a batch of a few files. Not a group of packages.
- Fan out to as many concurrent aux agents as the work has **independent**
  partitions, bounded by route capacity (rate limits, live hosts) and
  budget. Dozens is reasonable for repo-wide work that decomposes cleanly;
  it is not a target for work that funnels into shared files.
- Every errand gets an explicit scope and a concrete standard for what to
  change. The persona carries standing behavior (temperament, discipline);
  the instructions carry only the errand. If you are writing multi-kilobyte
  instructions re-teaching workflow, the roster is missing an identity —
  see the `aux-agents` skill.
- Return **per-partition outcomes** (files touched, items skipped and why)
  so coverage is checkable from the result. A blended summary hides
  unworked ground.
- Budget generously (`budget: { timeout_seconds, concurrency }`) rather
  than shrinking the plan to fit a default.

## Models: the roster is the default

The model normally rides the aux identity's `model_hint`, set at
definition time from the stable-context metadata; leave `model` off
`aux()` effects by default. A per-invocation `model` override is
supported (`aux(name, instructions, { model })`) for an errand that
genuinely needs a different model or route. If a program keeps
overriding the same identity the same way, fix the identity's
`model_hint` or define the missing role — the `aux-agents` skill carries
the model-to-role guidance.

`infer()` has no identity, so it always takes an
explicit model id. Planning, verdict extraction, and synthesis are
judgment work — give it a `heavy`-role model (pass it in `input`, e.g.
`input.planner_model`).

## Recipe: scatter-gather corpus change

Read-agents survey every partition; `infer()` structures the plan;
write-agents implement; reviewer agents gate acceptance; failures
re-dispatch once with the specific objections.

```js
function* main(input) {
  // Partitions via one glue tool() call.
  const listing = String(yield tool("boundless_shell", { command: "ls -d packages/*/" }));
  const pkgs = listing.match(/^packages\/[\w-]+(?=\/)/gm) ?? [];
  if (pkgs.length === 0) throw new Error("no partitions");

  // SCATTER: a read-agent surveys each partition. No edits yet.
  const surveys = yield all(
    pkgs.map((pkg) => aux("scout", `Survey ${pkg} for: ${input.goal}. Make NO edits; report findings or say none.`)),
    { concurrency: 4, errors: "settled" },
  );
  // A failed survey is unworked ground: report it, never count it as skipped.
  const surveyed = pkgs.flatMap((pkg, i) =>
    surveys[i].status === "fulfilled" ? [{ pkg, survey: surveys[i].value }] : []);
  const unsurveyed = pkgs.flatMap((pkg, i) =>
    surveys[i].status === "rejected" ? [{ pkg, reason: surveys[i].reason }] : []);
  if (surveyed.length === 0) throw new Error("every survey failed");

  // GATHER: structure the free-text reports into per-partition work orders.
  const orders = yield infer(input.planner_model, {
    prompt: `Turn each survey into a concrete work order for: ${input.goal}. Return one entry per pkg, copying pkg exactly. No real candidates => skip=true.`,
    input: surveyed,
    schema: { type: "array", items: {
      type: "object",
      properties: { pkg: { type: "string" }, skip: { type: "boolean" }, order: { type: "string" } },
      required: ["pkg", "skip", "order"],
    } },
  });
  // A model can drop, repeat or invent entries: trust a pkg's entry only if it is the only one.
  const only = (entries, pkg) => {
    const matches = entries.filter((e) => e.pkg === pkg);
    return matches.length === 1 ? matches[0] : undefined;
  };
  const planned = surveyed.flatMap(({ pkg }) => only(orders, pkg) ?? []);
  const unplanned = surveyed.map(({ pkg }) => pkg).filter((pkg) => !only(orders, pkg));
  const ignoredOrders = orders.filter((o) => !planned.includes(o)).map((o) => o.pkg);

  // RE-SCATTER: a write-agent implements each order.
  let active = planned.filter((o) => !o.skip);
  const built = yield all(
    active.map((o) => aux("implementer", `In ${o.pkg}, do exactly this, then report per-file outcomes: ${o.order}`)),
    { concurrency: 4, errors: "settled" },
  );
  // The reviewer judges the diff even when the implementer failed partway.
  const withError = (o, result) => ({ ...o, error: result.status === "rejected" ? result.reason : "none" });
  active = active.map((o, i) => withError(o, built[i]));

  // REVIEW GATE: reviewers inspect real diffs; failures re-dispatch once.
  const outcomes = [];
  for (let round = 0; active.length > 0; round++) {
    const reviews = yield all(
      active.map((o) => aux("reviewer", `Run git diff -- ${o.pkg} and judge whether the changes satisfy: ${o.order}. Implementer error: ${o.error}. Name specific gaps.`)),
      { concurrency: 4, errors: "settled" },
    );
    // Only completed reviews get a verdict, matched by pkg and never by position.
    const completed = active.flatMap(({ pkg }, i) =>
      reviews[i].status === "fulfilled" ? [{ pkg, review: reviews[i].value }] : []);
    const verdicts = completed.length === 0 ? [] : yield infer(input.planner_model, {
      prompt: "For each review, decide pass/fail and extract the objections. Return one entry per pkg, copying pkg exactly.",
      input: completed,
      schema: { type: "array", items: {
        type: "object",
        properties: { pkg: { type: "string" }, pass: { type: "boolean" }, objections: { type: "string" } },
        required: ["pkg", "pass", "objections"],
      } },
    });
    const failed = [];
    active.forEach((o, i) => {
      const verdict = only(verdicts, o.pkg);
      // No review or no clear verdict: never a pass, and nothing to rework from.
      if (reviews[i].status === "rejected") outcomes.push({ pkg: o.pkg, pass: false, objections: `review failed: ${reviews[i].reason}` });
      else if (!verdict) outcomes.push({ pkg: o.pkg, pass: false, objections: "missing or repeated verdict" });
      else if (!verdict.pass && round === 0) failed.push({ ...o, objections: verdict.objections });
      else outcomes.push(verdict);
    });
    if (failed.length === 0) break;
    const reworked = yield all(
      failed.map((o) => aux("implementer", `Rework ${o.pkg} — the reviewer rejected it: ${o.objections}. Original order: ${o.order}`)),
      { concurrency: 4, errors: "settled" },
    );
    active = failed.map((o, i) => withError(o, reworked[i]));
  }
  // Every partition is in exactly one of unsurveyed, unplanned, skipped and outcomes.
  const skipped = planned.filter((o) => o.skip).map((o) => o.pkg);
  return { partitions: pkgs.length, unsurveyed, unplanned, ignoredOrders, skipped, outcomes };
}
```

The reviewer instruction names the acceptance criteria; the rework
instruction carries the reviewer's specific objections, not "try again".
One rework round is the default — unbounded loops burn the budget on a
partition that needs a human decision.

## Recipe: parallel specialist judgment, structured synthesis

```js
function* main(input) {
  const reviews = yield all([
    aux("pricing-skeptic", input.pricing_question),
    aux("reviewer", input.design_question),
  ], { concurrency: 2, errors: "settled" });

  const synthesis = yield infer(input.planner_model, {
    prompt: "Synthesize a compact decision artifact. Preserve disagreements and name the next implementation slice.",
    input: reviews,
    schema: {
      type: "object",
      properties: {
        decision: { type: "string" },
        risks: { type: "array", items: { type: "string" } },
        next_slice: { type: "string" },
      },
      required: ["decision", "risks", "next_slice"],
    },
  });
  return { reviews, synthesis };
}
```

`errors: "settled"` returns input-ordered `{ status, value | reason }`
entries so one failed specialist doesn't abort the panel. An errand that
ended with an error is a `rejected` entry with its text in `reason`. Without
`settled`, the first failed errand throws out of `all()`.

## Recipe: decision gates, routing, and grading

`decide()` replaces the classify-with-a-schema step wherever the program
branches on a fixed outcome. Three shapes cover most uses, and one call can
ask all three kinds of question over the same state:

```js
function* main(input) {
  const triage = yield all(
    input.issues.map((issue) =>
      decide(input.judge_model, {
        state: issue,
        questions: {
          actionable: { type: "noul", instructions: "The report names a concrete, reproducible defect or request." },
          area: {
            type: "choice",
            instructions: "Which subsystem owns this?",
            criteria: { sync: "Sync protocol and reducers", agent: "Agent loop and tools", web: "Web UI" },
          },
          severity: {
            type: "score",
            instructions: "How severe is the impact?",
            criteria: ["cosmetic", "annoying", "blocks a workflow", "data loss or outage"],
          },
        },
      }),
    ),
    { concurrency: 8, errors: "settled" },
  );

  // Threshold the calibrated numbers; route the confident, escalate the rest.
  const routed = [];
  const unsure = [];
  triage.forEach((entry, i) => {
    const a = entry.status === "fulfilled" ? entry.value : {};
    const confident = a.actionable && a.actionable.noul >= input.min_confidence;
    if (confident && a.area && a.area.probabilities[a.area.choice] >= input.min_confidence) {
      routed.push({ issue: input.issues[i].id, area: a.area.choice, severity: a.severity && a.severity.score });
    } else {
      unsure.push(input.issues[i].id);
    }
  });
  return { routed, unsure };
}
```

The same gate shape works as a review step: implement with `aux()`, then
`decide()` a `noul` over the reviewer's report ("every objection is
addressed") and re-dispatch below the threshold instead of parsing a
free-text verdict. Pick the threshold for the cost of a wrong call, not
0.5: a release gate wants 0.9 and a cheap retry tolerates less. A declined
question is absent from the answers — treat it as below threshold.

## Recipe: locate → delegate → verify

When the change is small enough for one implementer but you still want the
program to gate it:

```js
function* main(input) {
  const hits = String(yield tool("boundless_search", { pattern: input.pattern, path: input.path }));
  if (!hits.includes(":")) throw new Error(`pattern not found: ${input.pattern}`);

  const report = yield aux("implementer", `Apply this change at the sites below, then run ${input.verify_command} and report per-file outcomes. Do NOT commit or push.\n\nChange: ${input.instruction}\n\nSites:\n${hits}`);

  const check = String(yield tool("boundless_shell", { command: input.verify_command }));
  if (!check.includes("Exit code: 0")) return { report, verified: false, released: false };

  const release = yield aux("implementer", `The verified uncommitted diff for "${input.instruction}" is approved. Commit it with the required author, let the pre-commit gate run (never --no-verify), push, and report the commit hash.`);
  return { report, verified: true, release };
}
```

Even in this smallest shape the release is its own errand, dispatched only
after verification — an implement errand that commits pre-empts every gate
downstream of it.

## Recipe: dynamic multi-round orchestration

The rounds do NOT need to be known when the program is written. Results are
ordinary values, so the next fan-out can be COMPUTED from the last one — an
`infer()` planning step between rounds turns the program into a dispatcher
that keeps working until the job is done, instead of a fixed pipeline that
ends after its last authored stage and hands control back to your loop.
Prefer this shape whenever you cannot enumerate every stage up front:
survey → plan → work → review → repair → release can be ONE program even
when the middle rounds depend on what the early rounds find.

```js
function* main(input) {
  const history = [];
  // Roster FIRST: the planner may dispatch ONLY identities that exist (an
  // invented name burns silently as a rejection under errors:"settled").
  const roster = String(yield tool("aux", { action: "list" }));

  // Seed round: read-only survey of every area.
  let results = yield all(
    input.areas.map((a) => aux("scout", `Survey ${a} for: ${input.goal}. Make NO edits; report findings or say none.`)),
    { concurrency: 6, errors: "settled" },
  );

  for (let round = 0; round < input.max_rounds; round++) {
    // PLAN: infer() has no tools, so it plans purely from the results handed
    // to it. This step is the run's single point of failure: schema_retries
    // covers a malformed reply; the outer loop covers the effect failing whole.
    let plan;
    for (let attempt = 0; ; attempt++) {
      try {
        plan = yield infer(input.planner_model, {
          prompt:
            `You dispatch aux errands toward: ${input.goal}. Decide the next round from the results. ` +
            `Dispatch ONLY identities that appear on this roster:\n${roster}\n` +
            "Rules: findings-free narration is MISSING coverage (re-dispatch that scope, smaller). " +
            "Route repairs to a write-shaped identity carrying the reviewer's objections verbatim. " +
            "Implementation rounds must precede a review round; nothing releases unreviewed. " +
            "A missing dependency is USUALLY an errand (install it, lock it, test it); treat it as a boundary only with evidence — the exact failing command plus a failed alternate route — and carry that evidence in the report. " +
            "When the work is complete and reviewed, return done=true with exactly one release errand.",
          input: { round, results, history },
          schema: { type: "object", properties: {
            done: { type: "boolean" },
            errands: { type: "array", items: { type: "object", properties: {
              identity: { type: "string" },
              instructions: { type: "string" },
            }, required: ["identity", "instructions"] } },
          }, required: ["done", "errands"] },
        });
        break;
      } catch (err) {
        if (attempt >= 1) throw err;
      }
    }
    history.push({ round, decision: plan });
    if (plan.done && plan.errands.length === 0) break;

    results = yield all(
      plan.errands.map((e) => aux(e.identity, e.instructions)),
      { concurrency: 4, errors: "settled" },
    );
    if (plan.done) break; // release round dispatched; stop after it lands
  }
  return { history };
}
```

The round cap is a budget guard, not a plan — the planner ends the run by
returning `done`, and the cap only stops a dispatcher that never converges.
Caps and abort conditions govern NON-PROGRESS (the same blocker unchanged
after the route already changed, no accepted units across rounds), never
productive work — a Yard that is still landing units should keep running.
Give the planner the standing rules (coverage skepticism, repair routing,
review-before-release) in its prompt: it makes those calls between every
round, which is precisely where live runs have historically dropped them.

Two notes that make this shape safe at migration scale:

- **External gates are gates.** CI is a review whose verdict arrives
  slowly; dispatch a watcher errand for the run and route its failures
  back as repair errands INSIDE the same program, exactly like reviewer
  objections. A program that returns at the first CI red hands
  coordination back to your loop, and a long arc fragments into many
  stateless Yard invocations with the parent absorbing every diagnosis.
- **Planner state is yours to mutate.** Effect constructors snapshot
  their args (JSON copy at construction), so keeping one mutable state
  object across rounds — decorate it, push history, pass it to
  `infer()` — is safe and is the intended shape. Generator locals
  survive every `yield`; a run lasting days needs no checkpoint
  feature, just a budget that covers it.

## Recipe: isolated write lanes in linked worktrees

When parallel write lanes overlap on shared files or each run a package
gate, give every lane its own linked worktree. Don't `git clone` into
`/tmp` and `rm -rf` it after: a clone copies `.git` and `node_modules` and
burns ~70s per lane. A linked worktree shares the object store:

- Create it: `git worktree add --detach .worktrees/<lane> HEAD`
  (`.worktrees/` is gitignored).
- Pass `cwd: ".worktrees/<lane>"` straight to `boundless_read`,
  `boundless_edit`, `boundless_write`, `boundless_search`, and
  `boundless_shell` in the lane's errand.
- Lanes commit locally in their worktree; ONE release errand cherry-picks or
  applies the reviewed commits onto `main` and runs the gate there.
- Clean up with `git worktree remove --force .worktrees/<lane>`.

## Failure modes that waste runs

- **`infer()` asked to act.** It has no tools. It will explain that it
  cannot inspect the repository, and the run completes having done nothing.
- **Object interpolated into instructions.** Throws at the coercion site
  (see "Passing data between stages"). Fix the interpolation, don't work
  around it.
- **Two broad errands over ten partitions each.** Both come back green, the
  summary reads complete, most of the tree went unexamined. Partition
  finely; return per-partition outcomes.
- **`background: true` on aux inside Yard** — rejected at dispatch. Yard
  invocations are synchronous; concurrency comes from `all()`.
- **`aux()` inside an aux agent's Yard** — fails at construction. An aux
  toolset structurally excludes the `aux` tool, so nested fan-out cannot
  run; the first `aux(` call site throws before anything dispatches. Do the
  errand's work with `tool()` and `infer()` effects, or return findings so
  the MAIN agent orchestrates further aux dispatch.
- **Nested `tool("yard", ...)` with a `budget`** — rejected. Nested runs
  inherit the root deadline and concurrency unchanged.
- **Schema violation from `infer()`** — the effect re-asks `schema_retries`
  times (default 1) with the violation and a raw excerpt, then fails with
  the last error and the excerpt. The repairs are visible in the trace, not
  hidden. A gather step at the end of hours of aux work should still catch
  the failure and return the partition results rather than dying whole.
- **A reviewer errand told to "fix it directly" or own the release.** That is
  role-forcing: the reviewer judges; repairs go to an implementer
  re-dispatched with the reviewer's specific objections.
- **A survey arm told to implement.** The scatter phase reads; the implement
  phase writes. An arm instructed to "implement fully" during the survey
  races the other arms' reads, and its work is discarded by the later
  implement stage anyway.
- **Release ownership split across arms.** "Commit and push if the
  implementer has not already done so" makes two agents responsible for one
  irreversible step. Exactly one errand owns commit/push; everyone else
  reports.
- **The program ends at the scatter.** Survey results are values in scope
  only inside the program. Returning them raw to your own loop and starting
  a second Yard discards the pipeline: the gather stage and the re-scatter
  must ride the SAME program. A STAGED sequence of Yards is a fallback
  (an uncommitted diff survives between runs; a survey report does not):
  every return to your loop hand-carries verdicts across the boundary and
  invites absorbing the work yourself. Plan dependent stages INSIDE one
  program (see Recipe: dynamic multi-round orchestration); stage Yards only
  for a genuine operator decision between stages.
- **Review after release.** The review gate holds work BEFORE the release
  errand fires; a reviewer inspecting a pushed commit can only fix forward.
  Sequence: implement (no commit) → review → rework → one release errand.
  The commonest cause is the operator's "commit/push when done" pasted into
  the implement errand; "when done" means when the PROGRAM is done.
- **"Fulfilled" is not "reported."** An aux errand that runs out of budget
  mid-work returns its last progress note as its result, and `all()` marks
  it fulfilled. The gather stage must treat a findings-free narration ("I'm
  tracing X now…") as MISSING coverage — re-dispatch that scope with a
  smaller partition, or name it unexamined in the outcomes. Partition size
  is a budget question too: an errand must FIT inside one aux run.
- **Repairs handed to the finder.** When a review surfaces defects, the
  rework goes to the write-shaped identity carrying the finder's
  objections — not back to the analyst who found them, however natural
  "fix what you found" feels. And when a repair errand fails, narrow it and
  re-dispatch; absorbing the implementation into your own loop discards
  the parallelism, context isolation, and reviewability you paid for.
- **Write-arms sharing a worktree.** A scatter whose arms implement
  directly merges scout and implementer: the gather/prioritization stage
  disappears (no cross-scope synthesis to reject weak candidates early),
  N concurrent arms edit one worktree at once, and repairs have no
  distinct write identity to route to. If you take this shortcut, arm
  scopes must be disjoint by construction and the pre-release review gate
  is mandatory. Disjoint means disjoint FILES, not disjoint topics: a
  partition by language or feature whose every arm edits the same shared
  registry, extractor, or manifest is a collision by construction. If the
  work funnels into one file, it is ONE implementer errand, not a scatter.
- **Dispatch to an identity that doesn't exist.** `aux()` fails at dispatch
  ("no active auxiliary agent named …"), and under `errors: "settled"` the
  arm burns silently as a rejection. Read the roster inside the program
  (`tool("aux", { action: "list" })`) and constrain the planner to it;
  define missing roles BEFORE the run.
- **An unbindable client session is fatal, not a retry.** When the parent
  thread is attached to a client session that no live host can serve, the
  first `aux()` is refused with `client session unavailable for aux
  dispatch` and the whole run ends: in-flight siblings are aborted, later
  `all()`/`sequence()` children never dispatch (even under
  `errors: "settled"`), a `try`/`catch` never sees it, and a nested Yard
  ends its parent. Don't wrap aux() in rework loops hoping to outlast it —
  reattach the session and re-run. An **aborted aux loop** (the parent turn
  was cancelled mid-errand) is fatal to the whole Yard tree the same way:
  siblings abort and no settled wave or catch dispatches the next round of
  doomed errands. Every other aux failure (an errand that ends with an error,
  an unknown identity) is thrown as a catchable Error, or is a `rejected`
  entry under `errors: "settled"`, so retry and rework remain the program's
  call. A reviewer's rejection is an ordinary report, not a failure.
- **A missing dependency misclassified.** Classify from EVIDENCE, not
  disposition, in both directions: a missing library is usually an errand
  (add, lock, test), not a reason to narrow scope, and an install failure
  is not a wall until verified. Reproduce the exact failing command,
  attempt one alternate route, reconcile with prior evidence (an earlier
  success demands an explanation of what differs), and report ground state
  either way. If the route succeeds, finish the errand: commit the lockfile
  change and remove scratch state. Checked-in probe evidence obeys the
  release rule too: regenerate it in the run that ships it — stale
  copied-forward evidence contradicting the shipped code is a
  release-blocking defect.
- **Retrying a blocked errand unchanged.** The same blocker returned by
  consecutive runs means the PLAN must change — smaller scope, different
  route, a one-command reproduction to verify the blocker — or the blocker
  goes to the operator.
- **A red gate bypassed at release.** `git commit --no-verify` does not fix
  a failing gate; it ships the failure. A red gate is a rework signal —
  route the specific failure back to an implementer errand. A validation
  claim in any report must name a command that ran green against the
  worktree state being released, never one inferred from an earlier run.
- **A status invented after a failed read.** A Yard's offloaded result
  file IS the ground truth. Read it with NARROW extraction (parse the JSON
  and print specific keys; tail a bounded range); if every read fails, say
  "the run completed but I could not extract the result; the file is at
  <path>" — never a guessed status, and never a present-tense "still
  running" for a completed run.
- **A gate with no track past red.** A statically-shaped program whose LAST
  stage is a review/release gate has nowhere to route a failure: the gate
  correctly blocks, the generator returns, and the run ends with unshipped
  work nobody owns. Every gate needs an outgoing edge: loop repair→review
  until the review passes or the round cap trips (see Recipe: dynamic
  multi-round orchestration — the planner ends the run by returning done,
  and done REQUIRES a passed review). If the cap trips first, the result
  must say so as a blocked handoff — remaining objections, worktree state,
  exact failing commands — not as a completed run.
- **A program bug read as a shape failure.** When a Yard dies on a
  program-level error (a coercion guard, a schema violation, a typo), the
  WORK is not lost — completed arms live in the worktree and their aux
  threads — and the SHAPE is not wrong. Fix the one line and re-dispatch;
  a repaired program can re-review existing diffs in minutes. Don't
  abandon Yard for serial foreground aux or your own loop over one bug.

## Roster

The recipes assume role-shaped identities exist (a scout, an implementer, a
reviewer). Check `aux` action `list` before writing a program; if a role is
missing, define it first — the `aux-agents` skill carries the doctrine.
