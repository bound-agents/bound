---
title: Model providers
description: Configure ChatGPT, GitHub Copilot, Anthropic, AWS Bedrock, OpenCode Go, umans.ai, Cerebras, z.AI, Ollama, or an OpenAI-compatible endpoint.
---

This guide shows how to connect Bound to a model provider: the two forms a backend entry takes, how to sign in to subscription providers, and a configuration example for each supported provider. Backends live under the `models` section of `config/config.js` or `config/config.json` (standalone `model_backends.js` / `model_backends.json` files are deprecated; run `boundctl config consolidate --write` to migrate). For every field, default, and validation rule, see the [`models` section reference](/bound/reference/configuration/#model_backendsjs--model_backendsjson).

## Choose a backend entry form

Each entry in `backends` takes one of two forms.

- **Self-configuring namespace:** an entry with no `model`. At startup Bound fetches the provider's model listing with this host's own credentials and expands the entry into one backend per listed model. An expanded backend's ID is `<entry-id>-<provider-model-id>`, so the lineup is the same after every restart. Context windows, output limits, capabilities, display names, and pricing come from the listing, with `models.dev` filling any gaps.
- **Single-model entry:** an entry with a `model`. It defines one concrete backend for that model ID.

Every provider accepts the namespace form. A namespace entry takes blanket reasoning and cache controls (`thinking`, `effort`, `cache_ttl`, `system_prompt_suffix`) that every expanded backend inherits, and a `model_overrides` map keyed by provider model ID for per-model settings such as `logical_model`, `context_window`, or pricing. Set model-level values through `model_overrides` instead of the top-level `context_window`, `capabilities`, or `price_per_m_*` fields.

`default` names the backend used when a turn names no model. It can name an expanded ID such as `opencode-go-deepseek-v4.1-flash`. A failed or empty listing retries in the background, and the entry serves no inference until the lineup arrives.

### Expanded IDs and model hints

Model hints resolve in this order:

1. **Exact ID.** A hint that names a registered backend ID, an advertised cluster entry ID, or a [hard route pin](/bound/concepts/inference/#hard-route-pins) (`@RouteId`) resolves to it directly.
2. **Role or alias.** A hint that names an entry in [`routing.model_roles`](/bound/reference/configuration/#routingmodel_roles) follows the mapping to its target logical model.
3. **Logical model.** Otherwise the hint is normalized and matched against the advertised logical models. Normalization strips known provider prefixes such as `copilot-`, so `copilot-gpt-6.2-sol` matches `gpt-6-2-sol`. A hint never matches a different logical model.

An expanded `copilot-claude-opus-5.5` normalizes to `claude-opus-5-5` and pools with the Bedrock and Bedrock Mantle Anthropic routes. To map another name such as `copilot-opus-5.5` to that logical model on every host, add a cluster alias in `routing.model_roles`, for example `{ "copilot-opus-5.5": "claude-opus-5-5" }`. Cluster aliases replicate across hosts, whereas `model_overrides.logical_model` applies to one host.

## Sign in with a subscription

The `chatgpt-oauth` and `github-copilot` providers use a subscription's OAuth tokens instead of an API key. Each backend reads its tokens from a token store file, `<config-dir>/chatgpt-auth.json` or `<config-dir>/copilot-auth.json` by default. The running server refreshes the access token before it expires.

### ChatGPT

Sign in with a ChatGPT account that includes Codex access:

```bash
bound login --chatgpt
```

The command opens a browser sign-in, listens for the callback on `localhost:1455`, and writes the tokens to `<config-dir>/chatgpt-auth.json`. This file is separate from `~/.codex/auth.json`.

Add a namespace entry under `models` in `config/config.js`:

```js
export default {
  models: {
    backends: [{ id: "chatgpt", provider: "chatgpt-oauth" }],
    default: "chatgpt",
  },
};
```

The entry expands into the Codex models the account can call. Display names, context windows, image input, and reasoning levels come from the listing, and pricing fills from `models.dev`.

### GitHub Copilot

Sign in with a GitHub account that has Copilot access:

```bash
bound login --copilot
```

The command prints a verification URL and a user code, opens the browser, waits for approval, and writes the tokens to `<config-dir>/copilot-auth.json`. Bound discovers the plan-specific API endpoint from the account, so no endpoint setting exists in config.

A self-configuring entry expands into one backend per chat-capable model in the account's catalog. Bound reads each model's capabilities from the catalog and picks the matching API surface automatically. The `auto` selector is absent from the catalog, so it stays a separate single-model entry.

```js
export default {
  models: {
    backends: [
      {
        id: "copilot",
        provider: "github-copilot",
        // Blanket reasoning and cache controls inherited by every expanded backend.
        thinking: { type: "adaptive", display: "summarized" },
        effort: "medium",
        cache_ttl: "1h",
        // Per-model overrides, keyed by provider model ID.
        model_overrides: {
          "claude-opus-5.5": { logical_model: "opus-5-5" },
          "claude-sonnet-5.5": { logical_model: "sonnet-5-5" },
          "claude-haiku-5.5": { logical_model: "haiku-5-5" },
          "claude-fable-5.2": { logical_model: "fable-5-2" },
        },
      },
      {
        // `auto` is a provider-local selector, so it stays a single-model entry.
        id: "copilot-auto",
        provider: "github-copilot",
        model: "auto",
        context_window: 128000,
        max_output_tokens: 32000,
      },
    ],
    default: "copilot-auto",
  },
};
```

A single-model entry sets `model` to a Copilot model ID, for example `claude-sonnet-4.5`, with an explicit `context_window`.

On a Free plan only zero-priced models (for example `gpt-4.1`, `gpt-4o`, `gpt-5.4-nano`) and the `auto` selector are callable. Naming a premium model there fails with an `unavailable for this plan` error. A paid Copilot plan unlocks the rest.

`effort` applies to every Copilot model. Bound checks the value against the reasoning levels the model advertises and drops a value the model does not offer.

Pricing comes from Copilot's own catalog, so the entry needs no manual per-token prices. Setting any `price_per_m_*` field or a `price(turn)` callback on the entry overrides the catalog.

### Sign in from the web UI

**Network > Model routing > OAuth providers** lists every `github-copilot` and `chatgpt-oauth` backend declared on this host or any online peer in the cluster, with its host label (for peer backends), sign-in state, account, and access-token expiry. **Sign in** (or **Re-authenticate**) runs the login on the declaring host, writes tokens to that host's token store, and applies them without a restart.

- **GitHub Copilot** shows the verification URL and a copyable user code, then flips to **Signed in** once the device is approved on github.com.
- **ChatGPT** opens the authorize URL in a new tab. OpenAI redirects that tab to `http://localhost:1455/auth/callback`, so a listener has to run on the machine the browser runs on. When the browser runs on a different host from the backend, use **Catch the ChatGPT localhost:1455 redirect on** to pick the host running the browser; that peer catches the redirect and relays it to the declaring host.

When no listener is available, because another login holds port 1455 or no peer is online, the panel says why. Expand **Paste the redirect URL**, copy the full `http://localhost:1455/auth/callback?code=<code>&state=<state>` address from the browser, and submit it. An unfinished ChatGPT attempt expires after 10 minutes.

**Add another OAuth backend** builds a backend entry with its own `token_store_path` for a second account. Add it under `models.backends` in `config/config.js`, reload Bound (`SIGHUP` or a restart), then sign it in from the panel.

For the underlying endpoints, see the [HTTP API reference](/bound/reference/http-api/).

### Sign in to a remote host from the CLI

To sign in a declared `github-copilot` or `chatgpt-oauth` backend on this host or any online peer through a running local daemon, pass `--backend`:

```bash
bound login --backend copilot --host hub-host
```

Omit `--host` when the backend ID is declared locally or on only one online peer. `--host` accepts a host name or site ID. The declaring host runs the flow against its own token store and keeps the tokens; for ChatGPT, the local daemon catches the `localhost:1455` redirect and relays it to the declaring host, falling back to pasting the redirect URL if port `1455` is unavailable.

### Run multiple accounts on one host

Each `chatgpt-oauth` or `github-copilot` entry reads the account in its `token_store_path`. To run two accounts of the same provider on one host, sign each in to its own file and point one entry at each:

```bash
bound login --copilot
bound login --copilot --token-store-path copilot-work.json
```

`--token-store-path PATH` writes the tokens to `PATH` instead of the provider default. An absolute path is used as-is; a relative path resolves against `--config-dir`, the same rule `bound start` applies to a backend's `token_store_path`. The command prints the `token_store_path` line to add to that backend. A backend whose store file holds no tokens fails at startup with an error that names the file and the matching `bound login` command.

```js
export default {
  models: {
    backends: [
      { id: "copilot", provider: "github-copilot" },
      { id: "copilot-work", provider: "github-copilot", token_store_path: "copilot-work.json" },
    ],
    default: "copilot",
  },
};
```

The first entry uses the default `<config-dir>/copilot-auth.json`. The second resolves `copilot-work.json` against the config directory. Backends that share a path share one account.

Expanded models keep the namespace ID as a prefix (`copilot-claude-opus-5.5`, `copilot-work-claude-opus-5.5`) and pool under one logical model (`claude-opus-5-5`), so the router treats the two accounts as two routes for the same model.

## Use a cloud or hosted provider

### Anthropic

An `anthropic` entry needs an `api_key`. With no `model`, it expands into one backend per model the API lists.

```js
export default {
  models: {
    backends: [{ id: "anthropic", provider: "anthropic", api_key: process.env.ANTHROPIC_API_KEY }],
    default: "anthropic-claude-sonnet-5",
  },
};
```

### AWS Bedrock

A `bedrock` entry with no `model` is a self-configuring namespace for its `(profile, region)`. At startup it expands into one backend per model the account is entitled to call in that region. Create one entry per AWS profile and region combination. The entry ID is free-form, and the same model pools across every region entry and with Mantle and Copilot routes.

To generate a starting config from the AWS credential chain, run `bound init --bedrock --region us-east-1`.

```js
export default {
  models: {
    backends: [
      {
        // One namespace entry per (profile, region); the ID is free-form.
        id: "bedrock-us-east-1",
        provider: "bedrock",
        region: "us-east-1",
        profile: "my-aws-profile",
        // Preferred cross-region inference-profile scope for models that
        // require one. Default "global"; falls back to the geo profile.
        cross_region: "global",
        // Blanket reasoning and cache controls inherited by every expanded backend.
        thinking: { type: "adaptive", display: "summarized" },
        cache_ttl: "1h",
        // Per-model overrides, keyed by the bare foundation-model ID.
        model_overrides: {
          "anthropic.claude-haiku-5-5": {
            logical_model: "haiku",
            effort: "medium",
            // A per-model `price(turn)` callback is the per-model analogue of the
            // per-backend `price`: JS config only. Use it for a model whose rate
            // neither Bedrock nor `models.dev` publishes, such as a tiered
            // long-context price step.
            price(turn) {
              return turn.inputTokens > 100_000
                ? (turn.inputTokens * 0.5 + turn.outputTokens * 2.5) / 1_000_000
                : (turn.inputTokens * 0.1 + turn.outputTokens * 0.5) / 1_000_000;
            },
          },
        },
      },
    ],
    default: "bedrock-us-east-1",
  },
};
```

Bound lists only text models that are active in the region and callable either directly or through a system-defined inference profile, and it picks each model's API protocol from what Bedrock publishes. An unlisted model is one Bedrock does not offer to the account in that region.

Use `model_overrides.<id>` to adjust a model's metadata:

- `vision` pins image input on or off.
- `price_per_m_input`, `price_per_m_output`, `price_per_m_cache_read`, `price_per_m_cache_write`, and `price_per_m_cache_write_1h` each set one price component. An explicit `0` records the model as free. An omitted component falls back to `models.dev`, and a model that no source prices records no cost.
- `display_name` sets the name shown in model pickers.

A `bedrock` entry with a `model` (a model name or ARN) stays a single concrete backend.

### Bedrock Mantle

A `bedrock-mantle` namespace entry needs `region`. Authentication uses AWS SigV4 through the same credential chain as `bedrock`, so `profile` is optional and there is no `api_key`. The entry expands into the models that Mantle serves in the region.

GPT and Claude models are served through the `bedrock` provider per AWS's recommendation, so a `bedrock-mantle` namespace is only needed for a model served only on Mantle.

```js
export default {
  models: {
    backends: [
      {
        id: "mantle-us-east-1",
        provider: "bedrock-mantle",
        region: "us-east-1",
        profile: "my-aws-profile",
      },
    ],
    default: "mantle-us-east-1-openai.gpt-5.4",
  },
};
```

A concrete `bedrock-mantle` entry with a `model` requires `provider_mode`: `anthropic` or `openai_responses`. `base_url` overrides the endpoint, which is otherwise derived from `region` and `provider_mode`.

If Mantle reports that the account or project policy permits no retention mode for a model, Bound logs the affected backend, model, and region. You can keep retention disabled and use another route for that model. Bound does not change the policy or send a per-request override.

### OpenCode Go

An `opencode-go` entry with no `model` is a self-configuring namespace for its API key. At startup it expands into one backend per chat model the account can call. Display names, limits, capabilities, and pricing come from the listing.

```js
export default {
  models: {
    backends: [
      {
        id: "opencode-go",
        provider: "opencode-go",
        api_key: process.env.OPENCODE_API_KEY,
        model_overrides: {
          "deepseek-v4.1-flash": { logical_model: "deepseek-flash" },
        },
      },
    ],
    default: "opencode-go-deepseek-v4.1-flash",
  },
};
```

To generate a starting config, run `bound init --opencode-go`.

An `opencode-go` entry with a `model` is a single concrete backend.

### umans.ai

A `umans` backend is always a namespace entry with `provider`, `id`, and `api_key`. Bound fetches the lineup from `https://api.code.umans.ai` (override with `base_url`).

```js
export default {
  models: {
    backends: [{ provider: "umans", id: "umans", api_key: "sk-..." }],
    default: "umans",
  },
};
```

A `umans` entry rejects `model`, `context_window`, `capabilities`, and nondefault pricing fields. Set it up with `bound init --umans`, which reads `UMANS_API_KEY`.

### Cerebras and z.AI

`cerebras` and `zai` entries take an `api_key` and expand from the provider's model listing. The listing carries model IDs only, so context windows and pricing fill from `models.dev`; supply a `context_window` through `model_overrides` for a model `models.dev` does not know. `additional_headers` adds upstream HTTP headers for both providers.

```js
export default {
  models: {
    backends: [
      {
        id: "cerebras",
        provider: "cerebras",
        api_key: process.env.CEREBRAS_API_KEY,
        model_overrides: {
          "gpt-oss-120b": { context_window: 131072, logical_model: "gpt-oss-120b" },
        },
      },
    ],
    default: "cerebras-gpt-oss-120b",
  },
};
```

To generate a starting config, run `bound init --cerebras` (reads `CEREBRAS_API_KEY`) or `bound init --zai` (reads `ZAI_API_KEY`).

## Use a local or OpenAI-compatible provider

### Ollama

An `ollama` entry needs a `base_url` for the Ollama server. With [Ollama](https://ollama.com) running locally, pull a model and generate the config:

```bash
ollama pull llama3
bound init --ollama
```

### OpenAI-compatible endpoints

An `openai-compatible` entry needs a `base_url` and, if the endpoint requires one, an `api_key`. With no `model`, it expands into one backend per model the endpoint lists. The listing carries model IDs only, so set `context_window` in `model_overrides` for any model that `models.dev` does not know. Use `additional_headers` for extra upstream headers; they can override a same-named provider header, including `Authorization`.

```js
export default {
  models: {
    backends: [
      {
        id: "example",
        provider: "openai-compatible",
        base_url: "https://api.example.com/v1",
        api_key: process.env.EXAMPLE_API_KEY,
        model_overrides: {
          "example-model": { context_window: 128000 },
        },
      },
    ],
    default: "example-example-model",
  },
};
```

To price a model that no source prices, add a [`price(turn)` callback](/bound/reference/configuration/#price-callback) to a single-model entry or per model inside `model_overrides` on a namespace entry.

## Next steps

- Read the [`models` section reference](/bound/reference/configuration/#model_backendsjs--model_backendsjson) for every field, capability override, and pricing rule.
- Read [Inference](/bound/concepts/inference/) for how Bound routes a turn to a backend.
- Run `boundctl config reload model_backends` after editing `config/config.js` or `config/config.json`, as described in [CLI and operations](/bound/operations/cli/#reload-configuration).
