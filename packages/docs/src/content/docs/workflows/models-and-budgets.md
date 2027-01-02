---
title: Manage models, routing, effort, and budgets
description: Configure cluster model roles, fallback chains, reasoning effort, route drains, catalog refreshes, daily budgets, and custom pricing.
---

This guide covers day-to-day model operations in Bound: assigning cluster-wide roles and aliases, configuring refusal fallback chains, tuning reasoning effort, draining or pinning routes, refreshing the model catalog, and controlling spend with daily budgets and custom pricing.

## Prerequisites

- A running Bound server with at least one configured backend. See [Model providers](/bound/getting-started/model-providers/) for initial provider setup.
- `boundctl` on your `PATH` for command-line steps.

## Set cluster roles and aliases

Bound replicates a cluster-wide map of model names (`routing.model_roles`) so every host agrees on what each name resolves to:

- **Chat roles (`default`, `heavy`, `fast`):** Standard names that threads, tasks, and auxiliary agents can target instead of hardcoding a model. A turn without a model uses `default`. The host-local `models.default` in `config/config.js` or `config/config.json` is the bootstrap fallback when that role is unset.
- **Decision role (`decision`):** The model for Yard `decide()` calls that omit a model. Assign a logical model with a decision route.
- **Custom aliases:** Stable names that point to a logical model (for example, `coding` or `review`). Repoint an alias once to switch every task or auxiliary agent that references it.

Assign roles and aliases from the web UI:

1. Open **Network > Model routing** in the web UI. See [Model routing](/bound/interfaces/web-ui/#model-routing).
2. Scroll to **Roles & aliases**.
3. Assign chat models to `default`, `heavy`, and `fast`, or a decision model to `decision`.
4. Select **Add alias**, enter an alias name without `@`, and choose its target model.
5. Select **Save**.

A logical model with both route types can serve both kinds of roles. The chat picker lists models with chat routes; **Model routing** shows both route types.
Changes replicate across all hosts. An exact backend or advertised entry ID takes precedence over a same-named alias. For full resolution rules, see [Inference and model routing](/bound/concepts/inference/).

## Configure fallback chains

Bound handles backend faults and model refusals with two separate mechanisms:

- **Route failover:** When a route hits a rate limit, server error, or transport fault, Bound automatically moves the turn to the next eligible route for the same logical model on any host. Route failures never substitute a different model.
- **Refusal fallback:** When a model declines a request on policy or safety grounds, Bound substitutes another logical model according to the model's fallback policy.

### Set the cluster default fallback list

1. Open **Network > Model routing** in the web UI.
2. Under **Roles & aliases**, find **Cluster fallback list** (`routing.default_fallback_models`).
3. Choose logical models with chat routes from the dropdown to add them to the list.
4. Use the move controls to set preference order or remove entries.

### Set a per-model fallback policy

1. Open **Network > Model routing** and select a logical model.
2. Set **Fallback policy** to one of three modes:
   - **Cluster default:** Uses the provider's server-side fallback when available, then walks the cluster fallback list.
   - **Custom list:** Walks an ordered list of chat-capable logical models specific to this model. Add and reorder models directly below the selector.
   - **Never fall back:** Surfaces the refusal without trying another model.

## Tune reasoning effort

Reasoning effort controls how deeply a reasoning-capable model thinks before answering. Accepted levels are `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, and `max`. When a model does not list the requested level, the executing host clamps it to the nearest supported value on that model's reasoning ladder.

Each executing host resolves effort in this precedence order:

1. Explicit per-invocation effort (such as `effort` on an `aux` `invoke` or Yard `infer()` call).
2. Per-model runtime setting (`routing.model_efforts`).
3. Static `effort` in the `models` config section (the backend's own `effort`, a namespace entry's `effort`, or its `model_overrides` entry).
4. Nothing: Bound sends no effort and the provider's default applies.

There is no cluster-wide effort default. One level means different things on different models, so every setting names one model.

### Change effort with `boundctl`

Runtime effort changes replicate cluster-wide and apply on the next turn without restarting Bound or editing `config/config.js`.

Set effort for one logical model:

```bash
boundctl effort set low --model <logical-model>
```

Inspect per-model effort settings:

```bash
boundctl effort show
```

Remove a per-model setting:

```bash
boundctl effort clear --model <logical-model>
```

Replace `<logical-model>` with an advertised logical model name. See [Change reasoning effort at runtime](/bound/operations/cli/#change-reasoning-effort-at-runtime) for flags and exit behavior.

### Change effort from `boundless`

In the `boundless` terminal client, run `/effort <level>` to update the currently selected model's cluster-wide effort, `/effort` with no argument to inspect the effective level, or `/effort clear` to remove the per-model override.

`/effort` accepts the levels the selected model advertises, or every level when it publishes no ladder, and reports when a model does not support reasoning effort. The status bar shows `effort <level>` for a reasoning model, or `effort default` when no override is set.

### Change effort from the web UI

In a thread, the **Effort** selector next to the model picker shows the selected model's override, or `Default` when none is set. It appears only for models that advertise reasoning support and lists that model's levels. Choosing a level, or `Default` to clear it, changes the setting cluster-wide for that model, not only for the thread.

## Operate routes and refresh the catalog

### Reorder and drain routes

1. Open **Network > Model routing** and select a logical model.
2. Under **Route order**, use the move buttons to declare a custom preference order across hosts and providers, or select **Reset to default** to return to locality-first ranking.
3. Toggle **Enabled** off on a route to drain it for maintenance.

A drained route stays out of every candidate list and skips automatic recovery trials until re-enabled. Active threads move to the next ranked route on their next turn. When draining the last enabled route for a model, **Model routing** asks for confirmation and an optional drain reason.

### Pin a specific route for debugging

To bypass route failover and refusal fallback for a single thread, scheduled task, or auxiliary invocation, pass a hard route pin as the model hint:

- `<logical-model>@<route-id>` pins a logical model to one route.
- `@<route-id>` pins a route directly regardless of logical model.

Any route error or model refusal on a pinned call surfaces verbatim. See [Hard route pins](/bound/concepts/inference/#hard-route-pins) for details.

### Refresh the model catalog

Bound fetches metadata from `models.dev` every 24 hours by default to fill in context windows, capabilities, and pricing that local configuration and provider discovery omit. Run an on-demand refresh on a host after updating `context_window` or when a new model enters the catalog:

```bash
boundctl catalog-refresh
```

The host updates its catalog snapshot, re-evaluates backend readiness, and advertises newly ready models without a restart. See [Refresh the model catalog](/bound/operations/cli/#refresh-the-model-catalog) for options.

## Control spend and monitor usage

### Set a daily budget ceiling

Add `daily_budget_usd` under the `models` section of `config/config.json` or `config/config.js` to set a soft daily spend limit per host:

```json
{
  "models": {
    "daily_budget_usd": 25,
    "default": "opus",
    "backends": []
  }
}
```

Standalone `model_backends.json` and `model_backends.js` files are deprecated; run `boundctl config consolidate --write` to fold legacy files into one unified config file.

When recorded spend for the current UTC day reaches `daily_budget_usd`, the scheduler skips autonomous and system-initiated tasks until the next UTC day. Interactive conversations and user-initiated tasks continue to run so operator work stays unblocked.

Apply the change without restarting Bound on macOS or Linux:

```bash
boundctl config reload model_backends
```

On Windows, restart Bound to load the updated configuration. See the [`models` section reference](/bound/reference/configuration/#model_backendsjs--model_backendsjson) for all top-level and per-backend fields.

### Define custom pricing in `config.js`

When a provider omits pricing or bills under negotiated rates, define a `price(turn)` callback on the backend entry under `models.backends` in `config/config.js`. Return either a single USD total or an object with `input`, `output`, `cacheRead`, and `cacheWrite` fields so **Operations** shows exact per-component costs:

```js
export default {
  models: {
    default: "example",
    backends: [
      {
        id: "example",
        provider: "openai-compatible",
        model: "example-model",
        base_url: "https://api.example.com/v1",
        context_window: 128000,
        price(turn) {
          return {
            input: (turn.usage.inputTokens * 2) / 1_000_000,
            output: (turn.usage.outputTokens * 8) / 1_000_000,
            cacheRead: (turn.usage.cacheReadTokens * 0.5) / 1_000_000,
            cacheWrite: (turn.usage.cacheWriteTokens * 2.5) / 1_000_000,
          };
        },
      },
    ],
  },
};
```

Reload the configuration with `boundctl config reload model_backends` after editing `config/config.js`.

### Monitor usage in Operations

Open **Operations** in the web UI and select a time range to track spend and routing health:

- **Cost timeline:** Spend over time by model, split into input, output, cache-read, and cache-write components.
- **Token charts:** Input, output, cache-read, and cache-write token volumes.
- **Providers:** Turn counts, token totals, cost, and error counts aggregated across hosts and backends per provider.
- **Cache hit timeline:** Prompt-cache reuse rate over time.
- **Latency and Relay cycles:** Model response latency and cross-host relay timing and success rates.

See [Operations](/bound/interfaces/web-ui/#operations) for a full breakdown of the view.
