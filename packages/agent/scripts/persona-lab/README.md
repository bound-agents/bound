# persona-lab

Side-by-side multi-model persona iteration harness. Edit `persona.md`, run `compare.ts`, and compare emitted assistant replies (plus streamed thinking deltas and turn token/cost metrics) across models. Each `(model × prompt)` case runs through `MainAgentLoop` over the shared hermetic environment (`createHarnessEnvironment` in `packages/agent/src/harness/environment.ts`), exercising production context assembly, retry/backoff, and empty-completion handling without touching a live daemon DB.

## Setup

Working files are gitignored so the repo tracks only generic `.example` templates. `compare.ts` uses each local working file when present and falls back to its `.example` template automatically, so a fresh checkout runs as-is:

```sh
cd packages/agent/scripts/persona-lab
cp persona.example.md persona.md       # persona seeded into cluster_config['persona']
cp prompts.example.json prompts.json   # prompts to run (optional)
cp seed.example.json seed.json         # prior thread summary + messages (optional)
```

Named local variants (`persona.*.md`, `prompts.*.json`, `seed.*.json`, `fault-bands.*.json`, `*.out.md`, and `logs/`) are also gitignored in root `.gitignore`.

## Run

`--models` is required — pass comma-separated concrete `backends[].id` entries from your config (`models` in `config.js` / `config.json`, or legacy `model_backends.js` / `model_backends.json`). `compare.ts` matches `backends[].id` directly without running namespace readiness expansion; unknown IDs are reported as `(skipped)` rather than aborting the batch.

```sh
bun run packages/agent/scripts/persona-lab/compare.ts --models opus,gpt-5.5
bun run packages/agent/scripts/persona-lab/compare.ts --models opus --prompts colleague-debug
bun run packages/agent/scripts/persona-lab/compare.ts --models opus --persona /tmp/alt.md --out /tmp/run.md
```

Flags:

- `--models` (required) — comma-separated backend IDs from `models.backends`
- `--prompts` — comma-separated prompt names from the prompts file (default: all)
- `--persona` — persona Markdown path (default: `./persona.md`, else `persona.example.md`)
- `--seed` — seed transcript JSON (default: `./seed.json`, else `seed.example.json`)
- `--prompts-file` — prompts JSON (default: `./prompts.json`, else `prompts.example.json`)
- `--config-dir` — Bound config dir holding `config.{js,json}` or legacy `model_backends.{js,json}` (default: `$BOUND_CONFIG_DIR`, else `$HOME/bound/config`)
- `--out` — write the rendered Markdown report to this path in addition to stdout

## Reliability guards

- **Fresh-row check**: verifies `countAssistantMessages(db)` increased before reading `latestAssistantText(db)`, surfacing `wroteNew=false` and `(NO COMPLETION ...)` when a turn faults instead of echoing the last seed message.
- **Streamed reasoning capture**: collects `type: "thinking"` chunks live off the stream (no-tool turns do not persist thinking blocks to `messages`) into a collapsible `<details>` block per case.
- **Optional fault-band warning**: if a local `fault-bands.json` (copied from `fault-bands.example.json`) maps `<backend-id>` to `[low, high]` input-token bounds, warns in the report header when estimated input lands inside that window. Absent file = no warnings.
- **Hermetic synthetic seed**: runs entirely in `:memory:` SQLite with an empty tool registry — no live thread or daemon coupling.

## Files

Committed templates:

- `compare.ts` — CLI runner
- `persona.example.md` — persona template
- `prompts.example.json` — prompt list (`[{ "name", "text" }]`)
- `seed.example.json` — synthetic `{ "summary", "messages" }` conversation seed
- `fault-bands.example.json` — optional `{ "<backend-id>": [low, high] }` token-window format

## Related docs

- [`../agent-harness/README.md`](../agent-harness/README.md) — wire-body, prompt-cache (`cache`), and progressive-fidelity (`fidelity`) diagnostics over the same `createHarnessEnvironment`
- [`../../../../docs/design/agent-system.md`](../../../../docs/design/agent-system.md) — `MainAgentLoop`, persona injection, and context assembly
- [`../../../../docs/design/inference-backends.md`](../../../../docs/design/inference-backends.md), [`../../../../docs/design/durable-work-spool.md`](../../../../docs/design/durable-work-spool.md), [`../../../../docs/design/observability.md`](../../../../docs/design/observability.md), and [`../../../../docs/design/web-ui.md`](../../../../docs/design/web-ui.md) — full internal documentation index in [`../../../../docs/README.md`](../../../../docs/README.md)
