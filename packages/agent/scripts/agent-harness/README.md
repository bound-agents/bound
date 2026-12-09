# Agent-Loop Diagnostic Harness

A hermetic, in-process driver for `MainAgentLoop` against live LLM inference. Run deterministic fixtures (`autonomous-task`, `production-shape`, `long-thread`, `think-force`) over an in-memory SQLite DB and VFS (`createHarnessEnvironment` in `packages/agent/src/harness/environment.ts`), capture outgoing wire bodies and per-inference `turns` rows, and inspect prompt-cache stability or progressive-fidelity truncation without restarting the daemon.

## Quick start

```bash
bun run packages/agent/scripts/agent-harness/run.ts \
  --config-dir ~/bound/config \
  --backend sonnet \
  --fixture autonomous-task \
  --diagnostic cache \
  --turns 5 \
  --budget 1.00
```

`--budget` is required and has no default. The harness checks cost at three checkpoints against this USD ceiling: pre-flight projection (local mode), per-user-turn projection, and a post-turn hard stop with 5% slack. No environment variables are read by the harness CLI; flags accept both `--name value` and `--name=value`.

Credentials and pricing load through `loadModelBackendsConfig` (`models` in `config.js` / `config.json`, falling back to legacy `model_backends.js` / `model_backends.json`).

## CLI flags

| Flag | Required | Default | Meaning |
| --- | --- | --- | --- |
| `--budget <usd>` | YES | — | Hard ceiling in USD (positive number). Bare invocation without it exits 2. |
| `--fixture <name>` | YES | — | Fixture from `fixtures/`: `autonomous-task`, `production-shape`, `long-thread`, or `think-force`. |
| `--config-dir <path>` | no | `./config` | Directory holding `config.{js,json}` (or legacy `model_backends.{js,json}`, `sync.{js,json}`, `keyring.{js,json}`). |
| `--backend <id>` | no (YES with `--remote`) | router default | Backend ID from config (local mode) or model ID to resolve across the hub (`--remote`). |
| `--diagnostic <names>` | no | `cache` | Comma-separated diagnostic plugin(s): `cache`, `fidelity`. |
| `--turns <n>` | no | `5` | Number of user-turn iterations to drive (each user turn may run multiple inner-loop inferences). |
| `--log-level <level>` | no | `silent` | `silent\|trace\|debug\|info\|warn\|error\|fatal`. `debug` surfaces AI SDK request logs. |
| `--dump-wire <path>` | no | unset | Write classified main-loop turn records to `<path>/turn-N.json` and auxiliary/unmatched wires to `<path>/unmatched-N.json`. |
| `--remote` | no | `false` | Relay inference through the hub via `WsSyncClient` (applies only the `hosts` snapshot; local harness rows never replicate). Requires `--backend <model-id>`, at least one local backend in config for auxiliary calls, and stopping the local daemon first (shared `site_id`). |
| `--data-dir <path>` | no | `~/bound/data` | Directory holding `host.ml-dsa-87.key` / `host.ml-dsa-87.pub` (used by `--remote`). |
| `-h`, `--help` | no | — | Print usage and exit 0. |

## Output

`cache` (`diagnostics/cache.ts`) emits one row per observed main-loop LLM inference, followed by a cumulative summary and the runner's `=== run summary ===` footer:

```text
  inf  ut   path  sys  msg  ti        cr        cw        cost_usd  wire_diff_vs_prev
  ---  ---  ----  ---  ---  --------  --------  --------  --------  -----------------
  1    1    cold  1    1    373       2,208     471       0.0171    n/a
  2    1    warm  1    1    184       2,679     150       0.0011    stable
  3    1    warm  1    1    210       2,829     200       0.0012    stable
  ...

  cumulative:
    total_ti:           1,420
    total_cr:           21,540
    total_cw:           1,250
    cache_hit_rate:     88.97%   (cr / (cr + cw + ti))
    total_cost_usd:     0.0853
    longest_stable_run: 8 turns
```

Columns:

- `inf` / `ut` — 1-indexed LLM inference number and 1-indexed operator user-turn iteration.
- `path` — `cold` / `warm` / `unknown` from `context_debug.cachePath`.
- `sys` / `msg` — cache markers scanned under top-level `system` vs `messages` in the outgoing JSON body.
- `ti` / `cr` / `cw` — non-cached `input_tokens`, `cache_read_tokens`, and `cache_write_tokens` normalized by `mapChunks` (`packages/llm/src/bridge/stream.ts`). Hit rate matches production: `cr / (cr + cw + ti)`.
- `cost_usd` — turn cost recorded by the loop's `recordTurn` (`calculateTurnCost` in `packages/agent/src/turn-pricing.ts`).
- `wire_diff_vs_prev` — first character index where this inference's wire body diverges from the prior inference's (`stable` = identical, `n/a` = first inference, `@N of M` = diverged at offset `N` of `M`).

`fidelity` (`diagnostics/fidelity.ts`, typically paired with `--fixture long-thread`) renders cold-turn progressive-fidelity tier counts and token utilization (`ancient`, `middle`, `recent`).

## Adding a fixture

Copy `fixtures/autonomous-task.ts` (or `fixtures/long-thread.ts` for pre-seeded truncation scenarios), define deterministic `toolStubs`, and register the fixture in `fixtures/index.ts` (`registerBuiltinFixtures()`). Fixtures describe prompt, history, volatile-prefix counts, and tools without provider-specific wire shapes.

## Adding a diagnostic

Implement `Diagnostic` (`collect(turnData)` + `render(records)`) from `diagnostics/types.ts`, add the module under `diagnostics/`, and register its factory in `diagnostics/index.ts` (`registerBuiltinDiagnostics()`). Combine multiple plugins in one run with `--diagnostic cache,fidelity`.

## Adding a provider

Provider support flows through `@bound/llm` with no per-provider branches in `run.ts`:

1. **Driver constructors** (`packages/llm/src/drivers/` — `bedrock.ts`, `bedrock-mantle.ts`, `bedrock-namespace.ts`, `anthropic.ts`, `openai-compatible.ts`, `opencode-go.ts`, `umans.ts`, `chatgpt-oauth/driver.ts`, `github-copilot/driver.ts`) accept an optional `fetch?: typeof fetch` option so `createModelRouter`'s `fetchByBackendId` can attach `createCapturingFetch()`.
2. **`createBackendFromConfig`** (`packages/llm/src/backend-factory.ts`, called by `packages/llm/src/model-router.ts`) dispatches on `BackendConfig.provider`.

If a new provider serializes explicit prompt-cache breakpoints under a JSON key outside `KNOWN_CACHE_MARKER_KEYS` (`cachePoint`, `cache_control`), add that key in `capture.ts`. Main-loop wires are separated from auxiliary summary/title calls by `isAgentLoopWire` in `driver.ts` (matching the stable-prefix `AGENT_PROMPT_SIGNATURE` literal); inspect `unmatched-N.json` under `--dump-wire` if a new wire envelope ever misses classification.

## Why not a CI test?

Live inference spends real budget and varies across model outputs. Deterministic pre-PR coverage of the same invariants runs without live inference in `packages/agent/src/__tests__/cache-marker-*.test.ts`, `cache-prediction*.test.ts`, and `packages/agent/src/stable-prefix/__tests__/`.

## Related docs

- [`../persona-lab/README.md`](../persona-lab/README.md) — emitted-content persona evaluation over the same `createHarnessEnvironment` (`packages/agent/src/harness/environment.ts`)
- [`../../../../docs/design/agent-system.md`](../../../../docs/design/agent-system.md) — `MainAgentLoop` state machine, context assembly, and warm/cold prompt caching
- [`../../../../docs/design/inference-backends.md`](../../../../docs/design/inference-backends.md) — `@bound/llm` drivers, wire bridge, and model routing
- [`../../../../docs/design/durable-work-spool.md`](../../../../docs/design/durable-work-spool.md) — `durable_work` relay spool exercised in `--remote` mode
- [`../../../../docs/design/observability.md`](../../../../docs/design/observability.md) and [`../../../../docs/design/web-ui.md`](../../../../docs/design/web-ui.md) — telemetry/metrics and UI surfaces (full index in [`../../../../docs/README.md`](../../../../docs/README.md))
