---
title: Model providers
description: Configure ChatGPT, GitHub Copilot, Anthropic, AWS Bedrock, OpenCode Go, umans.ai, Cerebras, z.AI, Ollama, or an OpenAI-compatible endpoint.
---

This guide shows how to connect Bound to a model provider: the two forms a backend entry takes, how to sign in to subscription providers, and a configuration example for each supported provider. Backends live in `config/model_backends.js` or `config/model_backends.json`. For every field, default, and validation rule, see the [`model_backends` reference](/bound/reference/configuration/#model_backendsjs--model_backendsjson).

## Choose a backend entry form

Each entry in `backends` takes one of two forms.

- **Self-configuring namespace:** an entry with no `model`. At startup Bound fetches the provider's model listing with this host's own credentials and expands the entry into one backend per listed model. An expanded backend's id is `<entry-id>-<provider-model-id>`, so the lineup is deterministic across restarts. Context windows, output limits, capabilities, display names, and pricing come from the listing, with `models.dev` filling any gaps.
- **Single-model entry:** an entry with a `model`. It defines one concrete backend for that model ID.

Every provider accepts the namespace form. A namespace entry rejects `context_window`, `capabilities`, and `price_per_m_*` at the top level, because those values come from the listing. It accepts blanket reasoning and cache controls (`thinking`, `effort`, `cache_ttl`, `system_prompt_suffix`) that every expanded backend inherits, and a `model_overrides` map keyed by provider model ID for per-model settings such as `logical_model`.

`default` names the backend used when a turn names no model. It can name an expanded id such as `opencode-go-deepseek-v4.1-flash`; the name resolves once the lineup lands. A failed or empty listing retries in the background with backoff, and the entry serves no inference until the lineup arrives.

### Expanded ids and model hints

Model hints resolve through logical models in this order:

1. **Exact id.** A hint that names a registered backend ID or an advertised cluster entry ID, including an `@RouteId` pin, resolves to it directly.
2. **Role or alias.** A hint that names an entry in [`routing.model_roles`](/bound/reference/configuration/#routingmodel_roles), whether one of the three reserved roles or an operator-named alias, follows the mapping to its target logical model.
3. **Logical model.** Otherwise the hint is normalized and matched against the advertised logical models. Structural normalization strips known dashed provider prefixes such as `copilot-`, so `copilot-gpt-6.2-sol` normalizes to `gpt-6-2-sol`. Matching never crosses to a different logical model.

Catalog IDs that carry a `claude-` segment keep it during normalization, so an expanded `copilot-claude-opus-5.5` normalizes to `claude-opus-5-5` and pools with the Bedrock and Bedrock Mantle Anthropic routes. To map another name such as `copilot-opus-5.5` to that logical model on every host, add a cluster alias in `routing.model_roles`, for example `{ "copilot-opus-5.5": "claude-opus-5-5" }`. Cluster aliases replicate across hosts, whereas `model_overrides.logical_model` applies to one host.

## Sign in with a subscription

The `chatgpt-oauth` and `github-copilot` providers use a subscription's OAuth tokens instead of an API key. Each backend reads its tokens from a token store file, `<config-dir>/chatgpt-auth.json` or `<config-dir>/copilot-auth.json` by default. The running server refreshes the access token before it expires.

### ChatGPT

Sign in with a ChatGPT account that includes Codex access:

```bash
bound login --chatgpt
```

The command runs the OAuth 2.0 Authorization Code + PKCE flow against `auth.openai.com`. It listens for the callback on `localhost:1455` and writes the token bundle to `<config-dir>/chatgpt-auth.json`. This file is separate from `~/.codex/auth.json`.

Add a namespace entry to `model_backends.js`:

```js
export default {
  backends: [{ id: "chatgpt", provider: "chatgpt-oauth" }],
  default: "chatgpt",
};
```

The Codex listing (`GET https://chatgpt.com/backend-api/codex/models?client_version=1.0.0`) supplies display names, context windows, image input, and reasoning effort ladders. Bound keeps rows with `visibility: "list"` (or no `visibility`) that are not marked `supported_in_api: false`, so hidden internal models such as `codex-auto-review` never expand. Every expanded backend shares one token manager per `token_store_path`, so a refresh-token rotation never races between sibling models. Pricing fills from `models.dev`.

### GitHub Copilot

Sign in with a GitHub account that has Copilot access:

```bash
bound login --copilot
```

The command runs the OAuth 2.0 Device Authorization flow against `github.com` using Bound's public GitHub App. It prints a verification URL and a user code, opens the browser, polls for approval, validates the account's Copilot plan and API endpoint, and writes the token bundle to `<config-dir>/copilot-auth.json`. The `ghu_` access token, the rotating `ghr_` refresh token, and the expiry live in that Bound-owned file.

The Copilot API fronts several model families. Bound reads each model's capabilities from the live catalog and routes it to the matching wire surface: Claude over Anthropic Messages, GPT-5.x and Grok over OpenAI Responses, and the rest over chat completions. The API endpoint is plan-specific. Bound discovers it from the account lookup and validates the host against `githubcopilot.com`; it is never set in config.

A self-configuring entry expands into one backend per chat-routable model in the account's catalog. A model whose `supported_endpoints` the driver cannot route, such as an embeddings-only model, is excluded. The `auto` selector is absent from the catalog, so it stays a separate single-model entry.

```js
export default {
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
};
```

Sources for expanded Copilot backends:

| Field | Source |
| --- | --- |
| `context_window`, `max_output_tokens`, capabilities, pricing, display name | Copilot catalog, per model |
| `thinking`, `effort`, `cache_ttl`, `system_prompt_suffix` | Namespace entry, inherited by each expanded backend; unsupported `effort` values are dropped |
| Default reasoning mode | Catalog reasoning metadata and top-level `defaults` |
| `logical_model` or request-control overrides | `model_overrides` |
| `context_window`, `max_output_tokens` for `auto` | Explicit fields on the `copilot-auto` entry |

A single-model entry sets `model` to a Copilot model ID, for example `claude-sonnet-4.5`, with an explicit `context_window`.

On a Free plan only zero-priced models (for example `gpt-4.1`, `gpt-4o`, `gpt-5.4-nano`) and the `auto` selector are callable. Naming a premium model there fails with an `unavailable for this plan` error. A paid Copilot plan unlocks the rest.

`effort` is honored on every route: Anthropic Messages (Claude), OpenAI Responses (GPT-5+, Grok, mai-code), and chat completions (Gemini and the rest). Bound validates the requested value against the reasoning levels the model advertises in the live catalog. An advertised value passes through, `max` collapses to the highest listed level when `max` itself is absent, and a value the model does not advertise is dropped rather than sent. A `thinking: { type: "disabled" }` config maps to `none` when the model offers it. On the Responses route an active effort also runs the turn under `store: false` with encrypted reasoning content, so replayed reasoning rides inline.

Pricing comes from Copilot's own catalog: a turn's cost is computed from the resolved model's `billing.token_prices` (for `model: "auto"`, the model Copilot selected), so the entry needs no manual per-token prices. The catalog's `long_context` rates apply once a turn's prompt exceeds the model's `max_prompt_tokens`, and a `1h`-TTL cache-write price bills the 1h subset of cache writes separately when the catalog carries one. The Auto pool's discount applies only to `model: "auto"` turns, and a time-boxed promo discount applies only before its end date. Setting any `price_per_m_*` field or a `price(turn)` callback on the entry overrides the catalog entirely. Absent both, a turn with no catalog pricing records `0`.

### Sign in from the web UI

**Settings > Models > OAuth providers** lists every `github-copilot` and `chatgpt-oauth` backend declared in this host's `model_backends`, with its sign-in state, account, and access-token expiry. **Sign in** (or **Re-authenticate**) runs the same flow as `bound login` against that backend's resolved `token_store_path`, then hands the new tokens to the running backend through its auth-refresh hook. A backend that had no tokens at startup was never constructed, so the server rebuilds the model router from the current config. No restart is needed.

- **GitHub Copilot** shows the verification URL and a copyable user code, polls in the background, and flips to **Signed in** once the device is approved on github.com.
- **ChatGPT** opens the authorize URL in a new tab. OpenAI redirects that tab to `http://localhost:1455/auth/callback`, so the callback listener has to run on the machine the browser runs on (the capture host):
  - When the web server is bound to loopback, the serving host binds `127.0.0.1:1455` itself and finishes the login.
  - When the browser connects to a remote host (a hub's web UI from a laptop), the serving host asks an online peer to listen instead. By default that is the peer with the freshest heartbeat, or the host selected under **Catch the ChatGPT localhost:1455 redirect on** (shown when peers are online). The panel reads **Listening via `<host>` (localhost:1455)**. That peer catches the redirect, checks its `state`, shows the tab a confirmation page, and relays the `code` back over the authenticated sync connection. The serving host alone holds the PKCE verifier, so it exchanges the code and writes its own token store. Tokens and the verifier never leave the serving host. The peer releases its listener once it relays the callback, when the attempt is cancelled or superseded, or when it expires.

When no capture host is available (a `bound login --chatgpt` or Codex login holds port 1455, the peer does not answer, or no peer is online), the panel says why. Expand **Paste the redirect URL**, copy the full `http://localhost:1455/auth/callback?code=<code>&state=<state>` address from the browser, and submit it. A URL whose `state` does not match the attempt is rejected and the attempt stays open. An unfinished ChatGPT attempt expires after 10 minutes.

Starting a new sign-in for a backend cancels its previous attempt. Login sessions live in the serving host's memory and run against that host's token stores only. A relayed capture needs the peer to run a Bound version with the `oauth_callback_listen` and `oauth_callback_deliver` relay kinds; an older peer leaves the attempt on the paste fallback. API-key backends do not appear in this panel.

**Add another OAuth backend** builds a `model_backends.js` entry with its own `token_store_path` for a second account. Add it to the config, reload Bound (`SIGHUP` or a restart), then sign it in from the panel.

The panel uses `GET /api/oauth/providers`, `POST /api/oauth/providers/:backendId/{start,complete,cancel}`, and `GET /api/oauth/providers/:backendId/status?sessionId=<id>` on the web port. See the [HTTP API reference](/bound/reference/http-api/).

### Run multiple accounts on one host

Each `chatgpt-oauth` or `github-copilot` entry reads the account in its `token_store_path`. To run two accounts of the same provider on one host, sign each in to its own file and point one entry at each:

```bash
bound login --copilot
bound login --copilot --token-store-path copilot-work.json
```

`--token-store-path PATH` writes the token bundle to `PATH` instead of the provider default. An absolute path is used as-is; a relative path resolves against `--config-dir`, the same rule `bound start` applies to a backend's `token_store_path`. The command prints the `token_store_path: "<path>"` line to add to that backend. A backend whose store file holds no tokens fails at startup with an error that names the file and the matching `bound login ... --token-store-path` command.

```js
export default {
  backends: [
    { id: "copilot", provider: "github-copilot" },
    { id: "copilot-work", provider: "github-copilot", token_store_path: "copilot-work.json" },
  ],
  default: "copilot",
};
```

The first entry uses the default `<config-dir>/copilot-auth.json`. The second resolves `copilot-work.json` against the config directory. Backends that share a path share one account.

Each store gets its own token manager, so a refresh-token rotation on one account never touches the other. Expanded models keep the namespace id as a prefix (`copilot-claude-opus-5.5`, `copilot-work-claude-opus-5.5`) and pool under one logical model (`claude-opus-5-5`), so the router treats the two accounts as two routes for the same model. Encrypted reasoning minted by one account is never replayed into the other, because each entry stamps its backend id into the reasoning origin.

## Use a cloud or hosted provider

### Anthropic

An `anthropic` entry needs an `api_key`. With no `model`, it fetches `GET <base_url>/models` (default `https://api.anthropic.com/v1/models`) and expands into one backend per listed model, with display names, limits, and fallback targets where the listing publishes them.

```js
export default {
  backends: [{ id: "anthropic", provider: "anthropic", api_key: process.env.ANTHROPIC_API_KEY }],
  default: "anthropic-claude-sonnet-5",
};
```

### AWS Bedrock

A `bedrock` entry with no `model` is a self-configuring namespace for its `(profile, region)`. At startup it fetches the account's entitled lineup from the control plane and expands into one backend per eligible model. Create one entry per AWS profile and region permutation; the region is part of the entry. The entry id is free-form. Logical-model grouping and `models.dev` lookup read the raw provider model id, so the same model pools across every region entry and with Mantle and Copilot routes regardless of the entry id.

To generate a starting config from the AWS credential chain, run `bound init --bedrock --region us-east-1`.

```js
export default {
  backends: [
    {
      // One namespace entry per (profile, region); the id is free-form.
      id: "bedrock-us-east-1",
      provider: "bedrock",
      region: "us-east-1",
      profile: "my-aws-profile",
      // Preferred cross-region inference-profile scope for INFERENCE_PROFILE-only
      // models. Default "global"; falls back to the geo profile when no global.
      cross_region: "global",
      // Blanket reasoning and cache controls inherited by every expanded backend.
      thinking: { type: "adaptive", display: "summarized" },
      cache_ttl: "1h",
      // Per-model overrides, keyed by the bare foundation-model id
      // or the resolved inference-profile id (either matches the expanded backend).
      model_overrides: {
        "anthropic.claude-haiku-5-5": {
          logical_model: "haiku",
          effort: "medium",
          // A per-model `price(turn)` callback is the per-model analogue of the
          // per-backend `price`: JS config only, with the same `turn` shape. Use it
          // for a model whose rate neither the control plane nor `models.dev`
          // publishes, such as a tiered long-context price step.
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
};
```

**Lineup filter.** Every inclusion decision comes from published control-plane fields, never a model-ID branch. `ListFoundationModels` supplies `TEXT` input with text-only output, `modelLifecycle` `ACTIVE`, `inferenceTypesSupported`, the per-model `inferenceAPIsSupported` block (which wire protocols the model serves), and `explicitPromptCaching.isSupported`. `ListInferenceProfiles` supplies the `SYSTEM_DEFINED` profiles whose covered ARNs make an `INFERENCE_PROFILE`-only model callable. A model is callable by its bare id when it is `ON_DEMAND`, else by a `SYSTEM_DEFINED` profile that covers this region's model ARN (preferring `cross_region`, default `global`, falling back to the geo profile, else excluded).

**Protocol per model.** `inferenceAPIsSupported.openAiResponses: true` selects OpenAI Responses on `bedrock-runtime`, which reuses the Mantle Responses request builder with a different base URL. Otherwise `converse.streaming: true` selects Converse. Any other model is excluded. `explicitPromptCaching.isSupported` becomes the backend's `prompt_caching` capability, and a `model_overrides.prompt_caching` still wins.

**Vision.** A published `inputModalities` list decides image input: a list with `IMAGE` enables vision, and a text-only list such as `amazon.ergo-1.0`'s `["TEXT"]` disables it. A model whose listing carries no modality list keeps vision on until `models.dev` refines it. Set `model_overrides.<id>.vision` to pin it either way; an explicit `false` wins over the listing and over `models.dev`.

**Pricing overrides.** `model_overrides.<id>.price_per_m_input`, `price_per_m_output`, `price_per_m_cache_read`, `price_per_m_cache_write`, and `price_per_m_cache_write_1h` each set one price component. An explicit `0` records the model as free. An omitted component is left to `models.dev`. Bound never fills a missing price with `0`, so a model no source prices records no cost rather than a false `$0`.

**Catalog lookup by callable id.** An expanded backend keeps the bare foundation-model id as its identity: its backend id, `provider_model_id`, logical-model grouping, and `model_overrides` keys all stay on `amazon.ergo-1.0` whichever profile it calls. The id it calls (the selected `cross_region` profile such as `global.amazon.ergo-1.0`, or the bare id for an `ON_DEMAND` model) is runtime-only catalog metadata. Bound fills `models.dev` gaps from that callable id's exact row in the `amazon-bedrock` namespace first, so a global profile reads the global row's rate card and name. When the namespace has no row for the callable id, the lookup falls back to the bare-id chain. A model-bearing `bedrock` entry has no callable id and always uses the bare-id chain.

Per-field precedence after that lookup:

| Field | Precedence (highest first) |
| --- | --- |
| Pricing components | `model_overrides.<id>.price_per_m_*`, then the control-plane listing, then the `models.dev` row |
| Display name | `model_overrides` or config `display_name`, then the `models.dev` row name, then the control-plane `modelName`, then the provider model id |

Each pricing component resolves on its own, so an override that sets only `price_per_m_input` keeps the `models.dev` output and cache prices. The display name prefers `models.dev` over the provider's listing name so names read the same across providers.

**Summarized reasoning.** A model served over OpenAI Responses on `bedrock-runtime` sends `reasoning.summary: "auto"` when its `thinking` sets `display: "summarized"`, so visible reasoning text streams back. If that route rejects the field with `400 Unsupported parameter: 'reasoning.summary'`, Bound retries the turn once without it and stops sending it for that model until the host restarts. Models on the Mantle host never send the field.

A `bedrock` entry with a `model` (a model name or ARN) stays a single concrete backend.

### Bedrock Mantle

A `bedrock-mantle` namespace entry needs `region` and no `provider_mode`; the per-model protocol is derived from the join. Authentication uses AWS SigV4 through the same credential chain as `bedrock`, so `profile` is optional and there is no `api_key`. The lineup comes from the Mantle `GET /v1/models` listing joined with `ListFoundationModels` on the exact model id. A Mantle id with no protocol-bearing foundation-model join (versioned snapshots, Anthropic Messages ids) is excluded and never guessed.

GPT and Claude models are served on `bedrock-runtime` per AWS's recommendation, so a `bedrock-mantle` namespace is only needed for a model served only on Mantle.

```js
export default {
  backends: [
    {
      id: "mantle-us-east-1",
      provider: "bedrock-mantle",
      region: "us-east-1",
      profile: "my-aws-profile",
    },
  ],
  default: "mantle-us-east-1-openai.gpt-5.4",
};
```

A concrete `bedrock-mantle` entry with a `model` still requires `provider_mode` (`anthropic` for `/anthropic/v1/messages`, or `openai_responses` for `/openai/v1/responses`). `base_url` overrides the endpoint, which is otherwise derived from `region` and `provider_mode`. Display names, limits, and pricing for every form fill from `models.dev` where the control plane is silent.

### OpenCode Go

An `opencode-go` entry with no `model` is a self-configuring namespace for its API key. At startup it fetches `GET <base_url>/models` (default `https://opencode.ai/zen/go/v1/models`) and expands into one backend per routable chat model.

```js
export default {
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
};
```

To generate a starting config, run `bound init --opencode-go`.

An omitted-model turn that starts before the lineup lands waits up to two minutes for it, then runs on the default the lineup selects. If the lineup is still pending, the turn reports that model as warming up rather than routing elsewhere. If the lineup does not carry the named default, the namespace's first model becomes the default and Bound logs the fallback.

**Lineup filter.** Only rows with `type: "chat"` (or no `type`) are kept; `decision` and `embedding` rows are excluded. Each model is served on its `recommended_api` when Bound speaks it (`chat-completions`, `messages`, or `responses`). Otherwise it uses the first of `messages`, `responses`, `chat-completions` listed in its `api` block, with that protocol's published `base_url`. A model whose `api` block lists only protocols Bound does not speak (for example `interactions` or `generate-content`) is excluded. Responses-protocol models run with `store: false` and replay encrypted reasoning across turns.

**Metadata.** Display name, context window, output limit, vision (any `image/*` input modality), tool use, the reasoning effort ladder, and per-token pricing (including context-threshold price tiers from `cost.text.*.overrides`) all come from the listing. Use `model_overrides` instead of `context_window`, `capabilities`, or `price_per_m_*`. An `opencode-go` entry with a `model` is a single concrete backend.

### umans.ai

A `umans` backend is always a namespace entry. It contains `provider`, `id`, and `api_key`; the lineup is fetched at runtime from `https://api.code.umans.ai` (override with `base_url`). The top-level `default` field is a sibling of `backends` and names the entry's `id`.

```js
export default {
  backends: [{ provider: "umans", id: "umans", api_key: "sk-..." }],
  default: "umans",
};
```

A `umans` entry rejects `model`, `context_window`, `capabilities`, and nondefault pricing fields. Set it up with `bound init --umans`, which reads `UMANS_API_KEY`.

### Cerebras and z.AI

`cerebras` and `zai` entries take an `api_key` and expand from `GET <base_url>/models`. The listing carries model ids only, so windows and pricing fill from `models.dev`; supply a `context_window` through `model_overrides` for a model `models.dev` does not know. `additional_headers` adds upstream HTTP headers for both providers.

```js
export default {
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

An `openai-compatible` entry needs a `base_url` and, if the endpoint requires one, an `api_key`. With no `model`, it fetches `GET <base_url>/models` and expands into one backend per listed model. The listing carries model ids only, so set `context_window` in `model_overrides` for any model that `models.dev` does not know. Use `additional_headers` for extra upstream headers; they can override a same-named provider header, including `Authorization`.

```js
export default {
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
};
```

To price a model that no source prices, add a [`price(turn)` callback](/bound/reference/configuration/#price-callback) to a single-model entry.

## Next steps

- Read the [`model_backends` reference](/bound/reference/configuration/#model_backendsjs--model_backendsjson) for every field, capability override, and pricing rule.
- Read [Inference](/bound/concepts/inference/) for how Bound routes a turn to a backend.
- Run `boundctl config reload model_backends` after editing the file, as described in [CLI and operations](/bound/operations/cli/#reload-configuration).
