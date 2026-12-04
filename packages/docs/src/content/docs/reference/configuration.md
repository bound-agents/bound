---
title: Configuration reference
description: Fields, defaults, validation rules, and selected examples for Bound configuration files.
---

This reference lists Bound's host-local configuration files, their fields, defaults, and
validation rules. Bound reads these files from `./config` by default. Use `--config-dir` to
select another directory. The schemas are the source of truth; see
[`packages/shared/src/config-schemas.ts`](https://github.com/bound-agents/bound/blob/main/packages/shared/src/config-schemas.ts).
Every file schema is strict, so startup rejects unknown keys instead of ignoring them.

## Scope and propagation

Use this legend to distinguish files and secrets that stay on one host from state that
replicates or belongs to a single request or thread.

| Scope | Meaning | Entries on this page |
| --- | --- | --- |
| **Host-local file** | Read from one host's configuration directory. Values and secrets stay on that host. | `allowlist.js` / `allowlist.json`, `model_backends.js` / `model_backends.json`, `network.js` / `network.json`, `platforms.js` / `platforms.json`, `sync.js` / `sync.json`, `keyring.js` / `keyring.json`, `psk.js` / `psk.json`, `mcp.js` / `mcp.json`, `memory.js` / `memory.json` |
| **Replicated control state** | Stored outside the configuration-file set and replicated to hosts. | [`persona`](#persona), [`agent_name`](#agent_name) |
| **Per-thread or client-local concept** | Selected or derived for a single thread, turn, or client. | Per-thread backend cache windows and per-call model effort |

Unless a field description explicitly says otherwise, a file entry configures the host that
reads it. For example, the precedence-selected model backends config lists backends that the host can serve locally,
and fetch-specific headers apply on the host that performs the fetch.

## Duration fields

Every `*_timeout_ms` / `*_threshold_ms` field accepts either a millisecond
number or an ISO 8601 duration string, and both resolve to the same value:

```json
{ "inference_timeout_ms": 300000 }
{ "inference_timeout_ms": "PT5M" }
```

`PT30S`, `PT5M`, `PT1H30M`, and `PT0.5S` all parse. Existing numeric configs are
unaffected: the string is a spelling of the number and resolves to the same value.

Durations carrying days or larger (`P1D`, `P2W`, `P1M`) are rejected: a day is
23, 24, or 25 hours across a DST boundary, so converting one needs a calendar
reference the config layer has no way to supply. Write `PT24H` for 24
hours. Negative durations and sub-millisecond precision are rejected too.

Fields documented as `int >= 0` keep `0` as their disabled sentinel; `PT0S`
works there as well.

## Configuration files

| File | Required | Purpose |
|------|----------|---------|
| [`allowlist.js` / `allowlist.json`](#allowlistjs--allowlistjson) | Yes | Who may talk to the agent |
| [`model_backends.js` / `model_backends.json`](#model_backendsjs--model_backendsjson) | Yes | LLM backends, routing, pricing, caching |
| [`network.js` / `network.json`](#networkjs--networkjson) | No | Outbound HTTP policy for sandbox and `just-bash` execution |
| [`platforms.js` / `platforms.json`](#platformsjs--platformsjson) | No | Platform connectors (Discord, etc.) |
| [`sync.js` / `sync.json`](#syncjs--syncjson) | No | Hub URL, relay, WebSocket sync tuning |
| [`keyring.js` / `keyring.json`](#keyringjs--keyringjson) | No | Peer hosts' public keys and sync URLs (operator-managed) |
| [`psk.js` / `psk.json`](#pskjs--pskjson) | No | Hub-side sync pre-shared keys per spoke (secret) |
| [`mcp.js` / `mcp.json`](#mcpjs--mcpjson) | No | MCP server connections |
| [`memory.js` / `memory.json`](#memoryjs--memoryjson) | No | Pinned-memory caps |

---

## JavaScript alternatives

Every operator config supports a JavaScript alternative: `allowlist.js`, `model_backends.js`, `network.js`, `platforms.js`, `sync.js`, `keyring.js`, `psk.js`, `mcp.js`, and `memory.js`. When both forms exist, Bound selects `.js`; it never falls back to JSON after a selected JavaScript file fails to evaluate or validate. This keeps a broken override visible and makes startup/reload transactional: the previous loaded configuration remains active on a hot reload.

A JavaScript file is an ESM-like module that `export default`s one object. Comments and helper declarations (for example a shared pricing function assigned to a `const`) may precede the export. Bound evaluates it in a bounded QuickJS runtime, expands `${NAME}` and `${NAME:-default}` in the resulting string values, then applies the same strict Zod schema as JSON. Expansion runs on evaluated values, not on the source text, so template literals such as `` `test-${id}` `` evaluate as ordinary JavaScript; write an env reference as a plain quoted string (`"${API_KEY}"`). JavaScript serves as configuration within a constrained surface: `model_backends.js` alone may contain `backend.price(turn)` callbacks; all other config values must be data.

## `allowlist.js` / `allowlist.json`

Maps Bound users to identities on supported platforms.

| Field | Type | Default | Meaning |
|-------|------|---------|---------|
| `default_web_user` | string (non-empty) | — | The user ID assumed for unauthenticated web-UI sessions. Must be a key in `users`. |
| `users` | map&lt;id, user&gt; | — | At least one user required. Key is the user ID; value is the user entry below. |

**User entry:**

| Field | Type | Default | Meaning |
|-------|------|---------|---------|
| `display_name` | string (non-empty) | — | Human-readable name. |
| `platforms` | map&lt;string, string&gt; | absent | Identifies this Bound user on each platform, e.g. `{ "discord": "<discord-user-id>" }`. This is independent of connector-local `platforms.json` filtering. |

---

## `model_backends.js` / `model_backends.json`

Bound loads `model_backends.js` when it exists; otherwise it loads `model_backends.json`. The JavaScript form is an ESM-like module that `export default`s the LLM backends and routing configuration and runs in Bound's bounded QuickJS evaluator. Only the JavaScript form permits a backend `price(turn)` callback; JSON remains strict static configuration. Both forms reject undeclared fields through the same strict schema.

An empty `backends` array is valid for a hub-only node that relays all inference to spokes; in that case `default` must be `""`.

| Field | Type | Default | Meaning |
|-------|------|---------|---------|
| `backends` | array&lt;backend&gt; | — | The backends this host can serve locally. May be empty (hub-only). |
| `default` | string | `""` | Backend `id` used when a turn names no model. Must reference a real backend, or be `""` when `backends` is empty. May also name a self-configuring namespace's expanded id (`<entry-id>-<provider-model-id>`); it resolves when that namespace's lineup lands (see below). |
| `daily_budget_usd` | number ≥ 0 | absent | Optional soft daily spend ceiling. |
| `models_dev` | models.dev block | absent | `models.dev` fallback-registry settings (see below). Absent means fetch the public catalog every 24h. |
| `defaults` | defaults block | absent | Top-level operator-preference defaults applied to every backend that does not set the same field (see below). |

**Backend entry:**

| Field | Type | Default | Meaning |
|-------|------|---------|---------|
| `id` | string (non-empty) | — | Host-local backend identifier (for example, `"opus"` or `"copilot"`). Distinct from `model` and `logical_model`. |
| `provider` | enum | — | One of `ollama`, `bedrock`, `bedrock-mantle`, `anthropic`, `openai-compatible`, `cerebras`, `zai`, `opencode-go`, `umans`, `chatgpt-oauth`, `github-copilot`. |
| `model` | string (non-empty) | — | Provider-specific identifier (model name or Bedrock ARN). For `bedrock-mantle`, the Mantle model ID for the selected `provider_mode` (for example, `openai.gpt-5.4` or `anthropic.claude-sonnet-5`). Omitted for `umans` (the model lineup is fetched at runtime — see below). |
| `provider_mode` | enum `anthropic`\|`openai_responses` | — | Required for `bedrock-mantle`. Selects the Mantle protocol surface: Anthropic Messages (`/anthropic/v1/messages`) or OpenAI Responses (`/openai/v1/responses`). |
| `base_url` | url | absent | Required for `ollama` and `openai-compatible`. Optional override for `bedrock-mantle` (default is derived from `region` and `provider_mode`) and `umans` (default `https://api.code.umans.ai`). |
| `api_key` | string | absent | Required for `cerebras`, `anthropic`, `zai`, `opencode-go`, `umans`. Unused by `bedrock-mantle` (auth is AWS SigV4), `chatgpt-oauth`, and `github-copilot` (subscription OAuth tokens are used instead). |
| `token_store_path` | string | `<config-dir>/chatgpt-auth.json` (`chatgpt-oauth`), `<config-dir>/copilot-auth.json` (`github-copilot`) | Path to the persisted OAuth token bundle. An absolute path is used as-is; a relative path resolves against the config directory, not the working directory. Create it with `bound login --chatgpt` or `bound login --copilot`, passing `--token-store-path` with the same value for any non-default file. Backends that share a path share one account; give each account its own path to run several on one host. |
| `region` | string | absent | AWS region (Bedrock, and required for `bedrock-mantle` — the Mantle endpoint host is region-scoped). |
| `profile` | string | absent | AWS profile name (Bedrock and `bedrock-mantle`; falls back to the ambient credential chain when absent). |
| `context_window` | int > 0 | — | Optional override of the model's context-window budget. Resolved automatically from the provider's discovery API, then `models.dev`. Set it to cap the window below what those sources report, or for a model neither source knows. Omitted for `umans` (fetched per-model). A backend whose window resolves from no source stays unready (see below). |
| `logical_model` | string | absent | Operator-declared logical model this backend joins. Takes precedence over structural normalization but is overridden by a synced `model_aliases` entry. Absent → the logical model is resolved by normalization, or left unassigned when confidence is low. |
| `price_per_m_input` | number ≥ 0 | derived | USD per million non-cached input tokens. Optional override. Normally resolved from the provider's pricing API, then `models.dev` — including context-tiered rates. Set it only to override those sources; a deliberate `0` (free local model) overrides them, while omitting it falls through to the derived price. |
| `price_per_m_output` | number ≥ 0 | derived | USD per million output tokens. Optional override, same precedence as `price_per_m_input`. |
| `price_per_m_cache_write` | number ≥ 0 | derived | USD per million cache-write tokens at the protocol's default cache lifetime (5m for Anthropic Messages and Bedrock Converse, 30m for OpenAI Responses). It is also the fallback rate for write tokens whose lifetime has no published price. Optional override; resolved from provider pricing or `models.dev` when unset. |
| `price_per_m_cache_write_1h` | number ≥ 0 | derived | USD per million 1h-lifetime cache-write tokens. Optional override. When set, the 1h portion of a turn's reported write split bills at this rate and the rest at `price_per_m_cache_write`; when unset, 1h writes fall back to `price_per_m_cache_write`. The provider must report a per-lifetime write split for a lifetime-matched price to apply. When it does not, the whole cache-write total bills at the default-lifetime rate and the turn's pricing source is recorded as `estimate`. |
| `price_per_m_cache_read` | number ≥ 0 | derived | USD per million cache-read tokens. Optional override; resolved from provider pricing or `models.dev` when unset. |
| `price` | function | absent | Optional `price(turn)` callback returning this turn's USD cost. Highest-precedence pricing source: it overrides the static `price_per_m_*` fields, provider pricing, and `models.dev`. It runs in the bounded evaluator and receives the turn's usage and static prices. Candidate evaluation and validation errors reject startup or reload; an error in a runtime-only branch falls back to the static/derived pricing. |
| `capabilities` | capabilities override | absent | Force capability flags (see below). |
| `thinking` | thinking config | absent | Extended-thinking / reasoning config (see below). |
| `effort` | string (non-empty) | absent | Provider-validated reasoning depth. Common Anthropic and Bedrock Converse values are `low`, `medium`, `high`, `xhigh`, and `max`; other providers may support different values. An `effort` a model does not list is clamped to the nearest value it does, using the resolved reasoning ladder; with no resolved ladder the value is forwarded for the driver to accept or drop. Inherited from the top-level `defaults.effort` when unset here. At runtime the [`routing.model_efforts` and `routing.default_effort`](#routingdefault_effort-and-routingmodel_efforts) rows take precedence over this value, and an explicit per-invocation effort takes precedence over both; the winning value still passes the reasoning gates and ladder clamp. |
| `max_output_tokens` | int > 0 | absent | Optional override of the per-backend output-token cap, applied as the lower of this value and the default limit. Normally resolved automatically from the provider's discovery API, then `models.dev`; set it to cap output below what those sources report, or for a model neither source knows. A resolved (non-override) value larger than 25% of the resolved context window is capped at 25%, because context management reserves the output limit out of the window; an explicit override here is always respected. |
| `system_prompt_suffix` | string | absent | Text appended to the system prompt only when this backend serves the turn. |
| `cache_ttl` | enum `5m`\|`1h` | absent (`5m`) | Prompt-cache TTL hint. Unsupported `1h` hints fall back to `5m`. |
| `cache_warming` | cache-warming block | absent | Per-backend cache warming (see below). Absent disables warming for this backend. |
| `connect_timeout_ms` | int > 0 | absent (off) | Deadline for receiving response headers. It applies on the host making the request and is not forwarded over the relay; streaming after headers uses separate timeout handling. |
| `additional_headers` | map (string→string) | absent | Extra upstream HTTP headers for `openai-compatible`, `cerebras`, and `zai`. They apply on the host making the request and may override a same-named provider header, including `Authorization`. |

**Capabilities override** (`capabilities`) — all fields optional booleans except
`max_context`; set only to override what the catalog resolves from provider
discovery and `models.dev`: `streaming`, `tool_use`, `system_prompt`,
`prompt_caching`, `vision` (bool), `max_context` (int > 0). There is no hardcoded
per-driver `max_context` default: a backend whose `max_context` is set by none of
local config (`context_window` or this override), provider discovery, or
`models.dev` stays unready, unadvertised, and unroutable, and the host logs the missing
field. Set `context_window` for any model absent from both the provider's discovery API
and `models.dev`.

**Thinking config** (`thinking`) — either the literal `true` (legacy shorthand), or an
object:

| Field | Type | Meaning |
|-------|------|---------|
| `type` | `enabled`\|`adaptive`\|`tool` | `enabled` + `budget_tokens` is the legacy fixed-budget shape (removed on Opus 4.7); `adaptive` lets the model decide, with depth set by the backend's `effort`. `tool` disables the provider's native reasoning and exposes Bound's optional `think({ thought })` scratchpad tool instead. When `thinking` is absent entirely, Bound derives the reasoning request from the model's resolved reasoning metadata: no reasoning support → none; a toggle or effort ladder → enabled; a provider-advertised adaptive capability → adaptive. |
| `budget_tokens` | int > 0 | Legacy fixed thinking budget. Rejected (400) on Opus 4.7; incompatible with `adaptive` and `tool`. |
| `display` | `omitted`\|`summarized` | Opt into visible reasoning text on Opus 4.7 (default `omitted`); incompatible with `enabled` and `tool`. |

`tool` mode cannot set `effort`. It emits `Thinking complete - please continue your work.` after a `think` call and does not require the model to invoke that tool.

**Cache-warming block** (`cache_warming`) — opt-in periodic poke that
keeps the prompt cache hot on active threads so the next real message lands on a
cache-read instead of a cache-write. Off by default.

| Field | Type | Default | Meaning |
|-------|------|---------|---------|
| `enabled` | bool | `false` | Master toggle. |
| `max_pokes` | int ≥ 0 | `3` | Maximum pokes per thread since its last real activity. `0` disables warming on this backend even with `enabled: true`. |

The poke window is not configured — it is derived per-thread from that thread's backend
`cache_ttl` (a poke fires only when the cache would otherwise lapse before the next scan).

**models.dev block** (`models_dev`) — settings for the `models.dev` fallback
registry, the gap-filling metadata source that fills capability, context-window,
and pricing fields a backend's local config and live provider discovery leave
unset. It never grants model availability: a model present in `models.dev` but
absent from a host's own provider discovery is never served by that host. The
snapshot is cached on local disk only and never synced. Absent → fetch the public
catalog every 24 hours.

| Field | Type | Default | Meaning |
|-------|------|---------|---------|
| `enabled` | bool | `true` | Master toggle. Set `false` in air-gapped environments to skip all network fetches; a pre-seeded disk cache is still used. |
| `url` | url | `https://models.dev/api.json` | Catalog endpoint. Point at a private mirror when the public host is unreachable. |
| `refresh_interval_ms` | duration | `24h` | Background refresh cadence. Refreshes send `If-None-Match` with the cached `ETag`; a `304` keeps the existing snapshot. |

Startup, periodic, and operator refreshes share one queue, so only one fetch runs at a time and a
refresh requested during a fetch joins one follow-up fetch. When a refresh lands a changed snapshot,
the host re-resolves its catalog, re-runs the readiness gate, and re-advertises its models without a
restart, so a backend that started unready for want of a `max_context` becomes routable as soon as
`models.dev` lists it. `boundctl catalog-refresh` forces a refresh and always re-runs the gate, even
on a `304`; see [Refresh the model catalog](/bound/guides/cli-operations/#refresh-the-model-catalog).
The shared queue, the re-resolution on a changed snapshot, and the `catalog-refresh` route belong to
the daemon process: a host picks them up when `bound` restarts from a build that has them, not when
the binaries are installed. After that restart, refreshes and `boundctl catalog-refresh` need no
further restart.

A failed fetch never blocks startup: the host falls back to its cached snapshot,
or to local config and provider APIs alone when no cache exists. A backend whose
`max_context` is unresolved across all three layers (local config, provider
discovery, `models.dev`) stays unready.

**Defaults block** (`defaults`) — top-level operator-preference defaults applied to
every backend that does not set the same field itself. A per-backend value always wins.
This lets an operator state a cluster-wide preference once instead of copying it onto each
entry.

| Field | Type | Default | Meaning |
|-------|------|---------|---------|
| `effort` | string (non-empty) | absent | Default reasoning depth for backends that set no `effort`. Clamped per-model to the nearest listed value, same as a per-backend `effort`. At runtime the [`routing.model_efforts` and `routing.default_effort`](#routingdefault_effort-and-routingmodel_efforts) rows take precedence over this value, and an explicit per-invocation effort takes precedence over both; the winning value still passes the reasoning gates and ladder clamp. |
| `cache_ttl` | enum `5m`\|`1h` | absent | Default prompt-cache TTL hint for backends that set no `cache_ttl`. |

`thinking` is deliberately not a `defaults` field: the `thinking` shapes are
provider-specific (adaptive reasoning is Anthropic-only; a generic `enabled` would be wrong
for a model that only offers an effort ladder or a toggle), so a single cluster-wide
`thinking` default is not meaningfully generic. A backend that sets no `thinking` instead
has one derived per-model from the resolved reasoning metadata (see below).

### Price callback

Put dynamic pricing beside the backend it prices. A callback is evaluated in Bound's isolated pricing runtime, but it retains lexical access to constants and helpers declared in the same `model_backends.js` module. For example, cache reads can receive a different rate:

```js
export default {
  backends: [
    {
      id: "example",
      provider: "openai-compatible",
      model: "example-model",
      base_url: "https://api.example.com/v1",
      context_window: 128000,
      price(turn) {
        return (turn.usage.inputTokens * 2 + turn.usage.outputTokens * 8) / 1_000_000;
      },
    },
  ],
  default: "example",
};
```

The `turn` argument carries `turn.usage` (`inputTokens`, `outputTokens`, `cacheReadTokens`, `cacheWriteTokens`, and `cacheWrite1hTokens` — the 1h-TTL subset of `cacheWriteTokens`, `0` when the provider did not report a split) and `turn.pricesPerM` (the static `input` / `output` / `cacheRead` / `cacheWrite` rates, plus `cacheWrite1h`, which falls back to `cacheWrite` when `price_per_m_cache_write_1h` is unset). A callback that ignores the 1h fields computes exactly what it did before they existed.

The callback may return either a plain number (this turn's total USD) or an object `{ input, output, cacheRead, cacheWrite }` carrying the four per-component costs in USD — the total is their sum. Each part must be a finite non-negative number; a missing or invalid part rejects at startup/reload. Returning the object form makes the web UI's per-model cost chart show exact per-component costs for the turn instead of a token-weighted estimate; returning a plain number leaves that turn without a component split (the chart estimates it). Fold any 1h cache-write cost into `cacheWrite`.

```js
      price(turn) {
        return {
          input: (turn.usage.inputTokens * turn.pricesPerM.input) / 1_000_000,
          output: (turn.usage.outputTokens * turn.pricesPerM.output) / 1_000_000,
          cacheRead: (turn.usage.cacheReadTokens * turn.pricesPerM.cacheRead) / 1_000_000,
          cacheWrite: (turn.usage.cacheWriteTokens * turn.pricesPerM.cacheWrite) / 1_000_000,
        };
      },
```

### umans.ai

A minimal `umans` backend entry contains `provider`, `id`, and `api_key`. The top-level
`default` field is a sibling of `backends` and names the entry's `id`; it is not a backend
entry field.

```js
export default {
  backends: [{ provider: "umans", id: "umans", api_key: "sk-..." }],
  default: "umans",
};
```

Do not set `model`, `context_window`, `capabilities`, or nondefault pricing fields
on a `umans` entry; they are rejected. Other generic optional backend fields may be
accepted by the schema. Set up with `bound init --umans` (reads `UMANS_API_KEY`).

### GitHub Copilot

A `github-copilot` backend drives Copilot models through Bound's own GitHub App, authenticated
by the device-flow token `bound login --copilot` writes to `<config-dir>/copilot-auth.json` (no
`api_key`). The Copilot API fronts several model families; Bound reads each model's capabilities
from the live catalog and routes it to the matching wire surface automatically.

An entry takes one of two forms. **Self-configuring** (no `model`): the entry expands at startup
into one backend per chat-routable model in the account's Copilot catalog, with each model's
context window, output limit, capabilities, display name, pricing, and reasoning metadata read
from the catalog. **Single-model** (`model` set): one concrete backend for that Copilot model ID,
or the literal `auto` to let Copilot pick a model per request.

```js
export default {
  backends: [
    {
      id: "copilot-claude",
      provider: "github-copilot",
      model: "claude-sonnet-4.5",
      context_window: 200000,
    },
    {
      id: "copilot-auto",
      provider: "github-copilot",
      model: "auto",
      context_window: 128000,
    },
  ],
  default: "copilot-claude",
};
```

Plan caveats: on a Free plan only zero-priced models (for example `gpt-4.1`, `gpt-4o`,
`gpt-5.4-nano`) and the `auto` selector are callable directly; naming a premium model there
fails with an `unavailable for this plan` error. A paid Copilot plan unlocks the rest.
The API endpoint is plan-specific and discovered (and host-validated against `githubcopilot.com`)
from the account lookup — it is never set in config.

`effort` is honored on every route — Anthropic Messages (Claude), OpenAI Responses (GPT-5+, Grok,
mai-code), and chat completions (Gemini and the rest). The requested value is validated against the
reasoning levels the model advertises in the live catalog: an advertised value passes through,
`max` collapses to the highest level the model lists when `max` itself is absent, and a value the
model does not advertise is dropped rather than sent. A `thinking: { type: "disabled" }` config maps
to `none` when the model offers it. On the Responses route an active effort also runs the turn under
`store: false` with encrypted reasoning content so replayed reasoning rides inline.

Pricing is read from Copilot's own catalog: a `github-copilot` turn's cost is computed from the
resolved model's `billing.token_prices` (for `model: "auto"`, the model Copilot actually selected),
so the backend entry does not need manual per-token prices. The catalog's `long_context` rates apply
automatically once a turn's prompt exceeds the model's `max_prompt_tokens`, and a `1h`-TTL
cache-write price bills the 1h subset of cache writes separately when the catalog carries one.

The Auto pool's discount applies only to `model: "auto"` turns, and a time-boxed promo discount
applies only before its end date. Setting any `price_per_m_*` field or a `price(turn)` callback on
the backend overrides the catalog entirely; absent both, a turn with no catalog pricing records `0`.

#### Multiple accounts on one host

Each `chatgpt-oauth` or `github-copilot` entry reads the account in its `token_store_path`. To run
two accounts of the same provider on one host, sign each in to its own file and point one entry at
each:

```text
bound login --copilot
bound login --copilot --token-store-path copilot-work.json
```

```js
export default {
  backends: [
    { id: "copilot", provider: "github-copilot" },
    { id: "copilot-work", provider: "github-copilot", token_store_path: "copilot-work.json" },
  ],
  default: "copilot",
};
```

The first entry uses the default `<config-dir>/copilot-auth.json`; the second resolves
`copilot-work.json` against the config directory. Each store gets its own token manager, so a
refresh-token rotation on one account never touches the other. Expanded models keep the namespace
id as a prefix (`copilot-claude-opus-5.5`, `copilot-work-claude-opus-5.5`) and pool under one
logical model (`claude-opus-5-5`), so the router treats the two accounts as two routes for the same
model. Encrypted reasoning minted by one account is never replayed into the other: each entry stamps
its backend id into the reasoning origin.

#### Self-configuring form (one entry, whole lineup)

Instead of one entry per model, a single `github-copilot` entry with no `model` expands at
startup into one backend per chat-routable model in the account's catalog. A model whose
`supported_endpoints` the driver cannot route (for example, an embeddings-only model) is excluded,
and the `auto` selector is absent from the `/models` catalog, so it stays a separate single-model
entry when needed. An expanded backend's ID is `copilot-<provider-model-id>` (the entry ID plus the
catalog model ID), so the lineup is deterministic across restarts.

Authoritative per-model fields — context window, output limit, capabilities, display name, and
pricing — come from the catalog and are rejected on the namespace entry itself. A namespace entry
accepts blanket reasoning and cache controls (`thinking`, `effort`, `cache_ttl`,
`system_prompt_suffix`), which every expanded backend inherits, and a `model_overrides` map keyed
by provider model ID to set per-model request controls. `model_overrides` is provider-agnostic and
also works on the `bedrock` and `bedrock-mantle` namespace entries described below.

Example configuration with a self-configuring `copilot` namespace and a separate `copilot-auto`
entry:

```js
export default {
  backends: [
    {
      id: "copilot",
      provider: "github-copilot",
      // Blanket reasoning/cache controls inherited by every expanded backend.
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
      // `auto` is a provider-local selector, so it stays a separate single-model entry.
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

**Field sources for expanded Copilot backends:**

| Field | Source |
|---|---|
| `context_window`, `max_output_tokens`, capabilities, pricing, display name | Copilot catalog (per model) |
| `thinking`, `effort`, `cache_ttl`, `system_prompt_suffix` | Namespace-entry settings (inherited by each expanded backend; unsupported `effort` values are dropped) |
| Default reasoning mode | Catalog reasoning metadata and top-level `defaults` |
| Per-model `logical_model` or request-control overrides | `model_overrides` |
| `context_window`, `max_output_tokens` for `auto` | Explicit fields on the `copilot-auto` entry |

#### Expanded ids and existing references

Model hints resolve through logical models in the following order:

1. **Exact id.** A hint that names a registered backend ID or an advertised cluster entry ID
   (including an `@RouteId` pin) resolves to it directly.
2. **Role or alias.** A hint that names an entry in [`routing.model_roles`](#routingmodel_roles) —
   the three reserved roles or an operator-named alias — follows the mapping to its target logical
   model.
3. **Logical model.** Otherwise the hint is normalized and matched against the advertised logical
   models. Structural normalization strips known dashed provider prefixes (such as `copilot-`), so
   `copilot-gpt-6.2-sol` normalizes to `gpt-6-2-sol`. Matching never crosses to a different logical
   model.

Catalog IDs that carry a `claude-` segment preserve it during normalization, so an expanded
`copilot-claude-opus-5.5` normalizes to `claude-opus-5-5` and pools directly with Bedrock and
Bedrock Mantle Anthropic routes. To map another name such as `copilot-opus-5.5` to that logical
model across all hosts, add a cluster alias in [`routing.model_roles`](#routingmodel_roles) (for
example, `{ "copilot-opus-5.5": "claude-opus-5-5" }`). Cluster aliases replicate across hosts,
whereas `model_overrides.logical_model` is host-local.

#### Bedrock and Bedrock Mantle self-configuring namespaces

A `bedrock` or `bedrock-mantle` entry with no `model` is a self-configuring namespace for its
`(profile, region)`: at startup it fetches the account's entitled lineup from the control plane and
expands into one backend per eligible model. One entry per `(AWS profile, region)` permutation; the
region is part of the entry. An expanded backend's id is `<entry-id>-<provider-model-id>`. The entry
id is free-form: logical-model grouping and `models.dev` lookup read the raw provider model id, so
the same model pools across every region entry and with Mantle and Copilot routes regardless of
what the entry is called.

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
      // Blanket reasoning/cache controls inherited by every expanded backend.
      thinking: { type: "adaptive", display: "summarized" },
      cache_ttl: "1h",
      // Provider-agnostic per-model overrides, keyed by the bare foundation-model id
      // OR the resolved inference-profile id (either matches the expanded backend).
      model_overrides: {
        "anthropic.claude-haiku-5-5": {
          logical_model: "haiku",
          effort: "medium",
          // A per-model `price(turn)` callback is the per-model analogue of the
          // top-level per-backend `price`: JS-config only, and the same `turn`
          // shape. Use it for a model whose rate the control plane and `models.dev`
          // do not publish (e.g. a tiered long-context price step).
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

**Lineup filter.** Every inclusion decision comes from published control-plane fields, never a
model-ID branch: `ListFoundationModels` supplies `TEXT` input + text-only output, `modelLifecycle`
`ACTIVE`, `inferenceTypesSupported`, the per-model `inferenceAPIsSupported` block (which wire
protocols the model serves), and `explicitPromptCaching.isSupported`; `ListInferenceProfiles`
supplies the `SYSTEM_DEFINED` profiles whose covered ARNs make an `INFERENCE_PROFILE`-only model
callable. A model is callable by its bare id when it is `ON_DEMAND`, else by a `SYSTEM_DEFINED`
profile covering this region's model ARN (preferring `cross_region`, default `global`, falling back
to the geo profile, else excluded).

**Protocol per model.** `inferenceAPIsSupported.openAiResponses: true` → OpenAI Responses on
`bedrock-runtime` (reusing the Mantle Responses request builder; only the base URL differs). Else
`converse.streaming: true` → Converse. Else the model is excluded. `explicitPromptCaching.isSupported`
becomes the backend's `prompt_caching` capability (a `model_overrides.prompt_caching` still wins).

**Vision.** A published `inputModalities` list decides image input: a list with `IMAGE` → vision,
a text-only list such as `amazon.ergo-1.0`'s `["TEXT"]` → no vision. A model whose listing carries
no modality list keeps vision on until `models.dev` refines it. Set `model_overrides.<id>.vision` to
pin it either way; an explicit `false` wins over the listing and over `models.dev`.

**Pricing overrides.** `model_overrides.<id>.price_per_m_input`, `price_per_m_output`,
`price_per_m_cache_read`, `price_per_m_cache_write`, and `price_per_m_cache_write_1h` each set one
price component. An explicit `0` records the model as free. An omitted component is left to
`models.dev`; Bound never fills a missing price with `0`, so a model no source prices records no
cost rather than a false `$0`.

**Catalog lookup by callable id.** An expanded backend keeps the bare foundation-model id as its
identity: its backend id, `provider_model_id`, logical-model grouping, and `model_overrides` keys
all stay on `amazon.ergo-1.0` whichever profile it calls. The id it actually calls (the selected
`cross_region` profile such as `global.amazon.ergo-1.0`, or the bare id for an `ON_DEMAND` model) is
runtime-only catalog metadata. `models.dev` gaps are filled from that callable id's exact row in the
`amazon-bedrock` namespace first, so a global profile reads the global row's rate card and name. When
the namespace has no row for the callable id, the lookup falls back to the bare-id chain. A
model-bearing `bedrock` entry has no callable id and always uses the bare-id chain.

Per-field precedence after that lookup:

| Field | Precedence (highest first) |
|-------|----------------------------|
| Pricing components | `model_overrides.<id>.price_per_m_*` → control-plane listing → `models.dev` row |
| Display name | `model_overrides` / config `display_name` → `models.dev` row name → control-plane `modelName` → the provider model id |

Each pricing component resolves on its own, so an override that sets only `price_per_m_input`
keeps the `models.dev` output and cache prices. The display name prefers `models.dev` over the
provider's listing name so names read the same across providers.

**Summarized reasoning.** A model served over OpenAI Responses on `bedrock-runtime` sends
`reasoning.summary: "auto"` when its `thinking` sets `display: "summarized"`, so visible reasoning
text streams back. If that route rejects the field with `400 Unsupported parameter:
'reasoning.summary'`, Bound retries the turn once without it and stops sending it for that model
until the host restarts. Models on the Mantle host never send the field.

**Mantle namespace.** A `bedrock-mantle` namespace entry needs no `provider_mode` (the per-model
protocol is derived from the join). Its lineup comes from the Mantle `GET /v1/models` listing joined
with `ListFoundationModels` on the exact model id; a Mantle id with no protocol-bearing
foundation-model join (versioned snapshots, Anthropic Messages ids) is excluded and never guessed.
Because GPT and Claude are served on `bedrock-runtime` per AWS's recommendation, a `bedrock-mantle`
namespace is only needed for a model served only on Mantle.

**Explicit (model-bearing) entries still work unchanged.** A `bedrock` or `bedrock-mantle` entry
with a `model` is a single concrete backend; `provider_mode` is still required on
a concrete `bedrock-mantle` entry. Display names, limits, and pricing for every form fill from
`models.dev` where the control plane is silent.

#### OpenCode Go self-configuring namespace

An `opencode-go` entry with no `model` is a self-configuring namespace for its API key: at
startup it fetches `GET <base_url>/models` (default `https://opencode.ai/zen/go/v1/models`) and
expands into one backend per routable chat model. An expanded backend's id is
`<entry-id>-<provider-model-id>`. `default` may name an expanded id. An omitted-model turn that
starts before the lineup lands waits up to two minutes for it, then runs on the default the lineup
selects; if the lineup is still pending, the turn reports that model as warming up rather than
routing elsewhere. If the lineup
does not carry the named model, the namespace's first model becomes the default and the fallback is
logged.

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

**Lineup filter.** Only rows with `type: "chat"` (or no `type`) are kept; `decision` and
`embedding` rows are excluded. Each model is served on its `recommended_api` when Bound speaks it
(`chat-completions`, `messages`, or `responses`), otherwise on the first of `messages`,
`responses`, `chat-completions` listed in its `api` block, using that protocol's published
`base_url`. A model whose `api` block lists only protocols Bound does not speak (for example
`interactions` / `generate-content`) is excluded. Responses-protocol models run with `store: false`
and replay encrypted reasoning across turns.

**Metadata.** Display name, context window, output limit, vision (any `image/*` input modality),
tool use, the reasoning effort ladder, and per-token pricing (including context-threshold price
tiers from `cost.text.*.overrides`) all come from the listing. `context_window`, `capabilities`, and
`price_per_m_*` are rejected on the namespace entry; use `model_overrides` instead. An
`opencode-go` entry with a `model` is a single concrete backend.

#### ChatGPT OAuth, Anthropic, and OpenAI-compatible self-configuring namespaces

Every provider accepts the namespace form. A `chatgpt-oauth`, `anthropic`,
`openai-compatible`, `cerebras`, or `zai` entry with no `model` fetches its provider's model
listing at startup with this host's own credentials and expands into one backend per listed model,
id `<entry-id>-<provider-model-id>`. A failed or empty listing retries in the background with
backoff; the entry serves no inference until the lineup lands.

| Provider | Listing | Metadata from the listing |
|---|---|---|
| `chatgpt-oauth` | `GET https://chatgpt.com/backend-api/codex/models?client_version=1.0.0` | Display name, context window, image input, reasoning effort ladder |
| `anthropic` | `GET <base_url>/models` (default `https://api.anthropic.com/v1/models`) | Display name, limits, and fallback targets where published |
| `openai-compatible`, `cerebras`, `zai` | `GET <base_url>/models` | Model ids only |

The Codex listing keeps rows with `visibility: "list"` (or no `visibility`) that are not marked
`supported_in_api: false`, so hidden internal models such as `codex-auto-review` never expand. Every
expanded `chatgpt-oauth` backend shares one OAuth token manager per `token_store_path`, so a
refresh-token rotation is never raced between sibling models. Whatever a listing leaves out —
windows and pricing for the OpenAI-compatible family, pricing for Codex — fills from `models.dev`.

```js
export default {
  backends: [
    { id: "codex", provider: "chatgpt-oauth" },
    {
      id: "cerebras",
      provider: "cerebras",
      api_key: process.env.CEREBRAS_API_KEY,
      model_overrides: {
        "gpt-oss-120b": { context_window: 131072, logical_model: "gpt-oss-120b" },
      },
    },
  ],
  default: "codex-gpt-6.2-sol",
};
```

As with every namespace entry, `context_window`, `capabilities`, and `price_per_m_*` are rejected at
the top level; put per-model values in `model_overrides`. An entry with a `model` stays a single
concrete backend.

---

## `network.js` / `network.json`

Outbound HTTP policy for sandbox and `just-bash` egress only. Bound's own provider, sync,
platform, and MCP clients are unaffected.

| Field | Type | Meaning |
|-------|------|---------|
| `allowedUrlPrefixes` | array&lt;string&gt; | URL prefixes the sandbox may fetch. |
| `allowedMethods` | array&lt;string&gt; | HTTP methods permitted. |
| `transform` | array&lt;{ url, headers }&gt; | Optional per-URL header injection (e.g. auth headers). `headers` is a string→string map. |

---

## `platforms.js` / `platforms.json`

Platform connectors. Each is an in-process MCP server; only the leader host runs active
subscriptions, with failover to standbys.

| Field | Type | Default | Meaning |
|-------|------|---------|---------|
| `connectors` | array&lt;connector&gt; | — | The configured connectors. |

**Connector entry:**

| Field | Type | Default | Meaning |
|-------|------|---------|---------|
| `platform` | string (non-empty) | — | Platform name, e.g. `discord`. |
| `token` | string | absent | Bot token / credential. |
| `signing_secret` | string | absent | Webhook signing secret. |
| `allowed_users` | array&lt;string&gt; | `[]` | Connector-local platform user filter, independent of `allowlist.json` identity mapping. For Discord, this filters DMs and interactions. |
| `leadership` | enum | `auto` | `auto`, `leader`, `standby`, or `all` — this host's role in leader election. |
| `failover_threshold_ms` | int > 0 | `30000` | How long a leader may be silent before a standby takes over. |

---

## `sync.js` / `sync.json`

Multi-host sync. Absent means single-host.

| Field | Type | Meaning |
|-------|------|---------|
| `hub` | string (non-empty) | Reachable WebSocket URL of the hub this spoke syncs to. Absent on the hub itself. |
| `crypto_suite` | `"ed25519-x25519"` \| `"mlkem1024-mldsa87"` | Sync authentication and encryption suite, default `ed25519-x25519`. Every host in the cluster must run the same suite. Read once at startup: a SIGHUP that changes it logs a warning and is ignored until restart. `mlkem1024-mldsa87` authenticates each connection with mutual ML-DSA-87 signatures and derives a per-connection key from an ephemeral ML-KEM-1024 exchange. It refuses to start unless `data/host.ml-dsa-87.key` exists (`boundctl keygen --alg ml-dsa-87`) and every keyring host lists a `public_keys.ml-dsa-87` key. |
| `relay` | relay block | Inference-relay tuning (see below). |
| `ws` | ws block | WebSocket sync tuning (see below). |

**`relay` block:**

| Field | Type | Default | Meaning |
|-------|------|---------|---------|
| `enabled` | bool | `true` | Relay inference between hosts. |
| `max_payload_bytes` | int > 0 | `2097152` (2 MiB) | Max relay frame size. |
| `request_timeout_ms` | int > 0 | `30000` | Non-inference relay request timeout. |
| `prune_interval_seconds` | int > 0 | `60` | How often to prune relay tables. |
| `prune_retention_seconds` | int > 0 | `300` | How long delivered relay rows are retained. |
| `drain_timeout_seconds` | int > 0 | `120` | Graceful-drain budget on shutdown. |
| `inference_timeout_ms` | duration | `300000` (5m) | Per-host inference-streaming inactivity timeout. Relay heartbeats reset it during extended thinking. |
| `first_token_timeout_ms` | duration | `60000` (1m) | Deadline for the first real model token from a relay host. Heartbeats prove liveness but do not satisfy it; expiry fails over to the next eligible host. |

**`ws` block:**

| Field | Type | Default | Meaning |
|-------|------|---------|---------|
| `backfill_interval` | int ≥ 0 | `300` | Seconds between backfill reconciliation passes. |
| `backpressure_limit` | int > 0 | `2097152` | Buffered-bytes ceiling before applying backpressure. |
| `idle_timeout` | int > 0 | `120` | Seconds before an idle WS connection is closed. |
| `reconnect_max_interval` | int > 0 | `10` | Max seconds between reconnect attempts (backoff ceiling). |
| `receive_timeout_ms` | int ≥ 0 | `300000` (5m) | Receive-side liveness timeout. A spoke that gets no frame from the hub inside this window tears the connection down and reconnects — the changelog drain can stall while pings keep the socket alive. `0` disables. |
| `handshake_timeout_ms` | int ≥ 0 | `20000` (20s) | Handshake deadline. A socket that reaches neither `open` nor `close` inside this window is torn down and retried. A stalled upgrade fires no close event, so without this deadline the sync client stops attempting reconnects entirely and every remote host ages into `STALE` while the daemon keeps running. On `mlkem1024-mldsa87` the deadline also covers the in-band handshake: the spoke redials when no valid `HANDSHAKE_RESPONSE` arrives, and the hub closes an unauthenticated socket with code `4008`. `0` disables. |
| `partial_wedge_threshold` | int ≥ 0 | absent (`3`) | Spoke-side partial-wedge detection. Counts consecutive periodic backfill passes that find rows to pull from the hub while the hub's change-log cursor (`sync_state.last_received`) has not moved since the previous pass, or, for the first pass on a connection, since that connection opened. The spoke closes and redials its hub connection on the pass that reaches the threshold (the third with the default), which re-drains the change log and runs a backfill. A pass that sees the cursor move or finds nothing to pull restarts the count; a skipped pass neither counts nor restarts it; every new connection restarts it. Detection takes about this many `backfill_interval` periods. Requires a daemon started from a build that has it; installing the binaries alone changes nothing. Ignored on the hub. `0` disables. |
| `max_inflight_client_tools_per_session` | int > 0 | `8` | Most inherited client tool calls from auxiliary threads that one client connection runs at once. Calls over the cap wait in a first-in, first-out queue on the session host, and their wait starts when they are sent to the client. The parent thread's own client tool calls bypass the cap. |

---

## `keyring.js` / `keyring.json`

Peer public keys and sync URLs for sync trust. The operator writes and maintains every
entry. `bound start` generates the host's own Ed25519 keypair, `data/host.key` and
`data/host.pub`, on first boot when either file is absent. Other algorithms are staged with
`boundctl keygen --alg ml-dsa-87`, which writes `data/host.ml-dsa-87.key` (mode 0600) and
`data/host.ml-dsa-87.pub` and prints the value for peers' keyrings; `boundctl pubkey --alg
ml-dsa-87` prints it again. Neither `bound init`, `bound start`, nor the sync
handshake writes `keyring.js` / `keyring.json`, and none of them adds, updates, or removes
`keyring.json` entries. Before a spoke connects, add the hub's reachable URL and public key
to the spoke's keyring. Add or repoint entries by hand when a host joins, moves, or rotates
its key. See the [multi-host guide](/bound/guides/multi-host/) for the setup procedure.

| Field | Type | Meaning |
|-------|------|---------|
| `hosts` | map&lt;site-id, host&gt; | Each known host, keyed by its site id. |
| `hosts.*.public_keys` | map&lt;`ed25519` \| `ml-dsa-87`, string&gt; | Base64 SPKI public keys by signature algorithm. At least one key is required. Bound reads only the key for the booted `crypto_suite`, so keys for another suite can be added ahead of a suite change and reloaded with SIGHUP without disturbing live sync. |
| `hosts.*.public_key` | string | Single-key form `ed25519:<base64 SPKI>`, read as `public_keys.ed25519`. May sit alongside `public_keys` when the two Ed25519 values agree. |
| `hosts.*.url` | url | Sync endpoint. |

A host's site id is fixed the first time it boots and stays the same when it rotates keys or
switches `crypto_suite`, so its keyring entry keeps its key.

---

## `psk.js` / `psk.json`

Optional pre-shared keys mixed into the `mlkem1024-mldsa87` handshake. A configured key is
appended to the ML-KEM-1024 shared secret before HKDF, so recorded sync traffic stays
confidential even against an adversary who later breaks ML-KEM. The keyring never carries
these values: they are secrets, and this file holds them on the hub only.

On the spoke, `boundctl keygen --psk` writes `data/host.psk` (base64 of 32 random bytes,
mode 0600) and prints the value once. Bound refuses to start when `host.psk` is malformed or
readable by group or others. Copy the value into the hub's `psk.json` under the spoke's site
id:

| Field | Type | Meaning |
|-------|------|---------|
| `peers` | map&lt;site-id, string&gt; | Base64 encoding of exactly 32 bytes per spoke. |

```json
{
  "peers": {
    "3f9c0d5e8a1b4c7d9e2f6a0b1c3d5e7f": "q1y3Jc9mY0mI2a6n3w0bQkqv8p0eYc7dJxk2v3H5r1E="
  }
}
```

The two sides must agree. When only one side has a key, or the keys differ, the spoke
rejects the handshake as `psk_mismatch`, closes with code 4009, and counts the failure in
`sync_state.sync_errors`; it never falls back to a session without the key. To rotate,
delete `data/host.psk`, run `boundctl keygen --psk` again, update `psk.json`, and send
SIGHUP to both hosts: the hub drops every session whose key changed (code 4010) and the
spoke reconnects under the new key. Key values never appear in logs, `boundctl
sync-status`, or `hostinfo`. On `ed25519-x25519` pre-shared keys have no effect; Bound logs
a warning when they are configured.

```json
{
  "hosts": {
    "3f9c0d5e8a1b4c7d9e2f6a0b1c3d5e7f": {
      "public_keys": { "ed25519": "MCowBQYDK2VwAyEA...", "ml-dsa-87": "MIIKMjALBglghkgBZQMEAxMD..." },
      "url": "https://hub.example.com"
    }
  }
}
```

---

## `mcp.js` / `mcp.json`

MCP server connections. Tools from connected servers are auto-registered as agent
commands.

| Field | Type | Meaning |
|-------|------|---------|
| `servers` | array&lt;server&gt; | Discriminated on `transport`. |

**Common to every server:** `name` (non-empty string), `allow_tools` (optional
array&lt;string&gt; allowlist), `confirm` (optional array&lt;string&gt; of tools that require
confirmation).

**`transport: "stdio"`:** `command` (non-empty string), `args` (optional array&lt;string&gt;),
`env` (optional string→string map).

**`transport: "http"`:** `url` (url), `headers` (optional string→string map).

Each transport variant validates its own schema strictly.

**OAuth for `http` servers.** An `http` server may carry an optional `auth` block of
`type: "oauth"` for the OAuth 2.1 authorization-code flow with PKCE. Its absence leaves the
server on the static-`headers` bearer path. When a token has been obtained, it supplies the
`Authorization` header and outranks a configured `headers` entry, so a configured header
serves as a fallback until a token exists.

| Field | Type | Meaning |
|-------|------|---------|
| `type` | `"oauth"` | Selects the OAuth path. |
| `scopes` | optional array&lt;string&gt; | Requested scope set. The authorization server is authoritative on the granted scope. |
| `client_id` | optional string | A pre-registered client id, or a Client-ID-Metadata-Document https URL. Non-secret; it may appear in synced challenge rows. Omit it to register a public client dynamically at resolution time. |
| `client_secret` | optional string | A confidential-client secret. Declare it only in the owning host's config. It never syncs and never crosses the relay. |

A server that returns `401` or steps up scope with `403 insufficient_scope` raises a
challenge instead of failing permanently. Resolve it with `bound login --challenge <id>` or
`bound login --mcp <server>`, or from the web UI consent card. See the
[MCP servers guide](/bound/guides/mcp-servers/#authenticate-with-oauth) for the procedure.
Bound stores OAuth tokens in a per-host `config/mcp-auth.json` file.

**MCP Apps.** A configured HTTP server that advertises the
[MCP Apps](https://github.com/modelcontextprotocol/ext-apps) `io.modelcontextprotocol/ui`
capability can render UI-bearing tool results inline in the web UI. There is no separate
MCP Apps configuration. SSE may carry a streamed HTTP response, but it is not a
`transport` value in `mcp.json`.

---

## `memory.js` / `memory.json`

Pinned-memory caps — a context-management control. Absent means the defaults below apply
(the enforcement code falls back to the same numbers).

| Field | Type | Default | Meaning |
|-------|------|---------|---------|
| `pinned_count_cap` | int ≥ 1 | `10` | Max number of pinned memory entries. |
| `pinned_size_cap` | int ≥ 1 | `2000` | Max characters per pinned entry. |

---

## Replicated control state

### `persona`

`persona` is a single replicated, cluster-wide Markdown value included in the system prompt
and capped at 64 KB. A fresh install has no persona. Manage it with `boundctl set-persona`,
the web UI's **Persona** view, or the corresponding API.

### `agent_name`

`agent_name` is a single replicated, cluster-wide name for the main agent. A fresh install has
no name. When it is set, each errand the main agent sends to an auxiliary agent carries the
name as its sender, so the auxiliary agent sees `<user-message from="<name>" role="main" ...>`.
The name is recorded on each errand when it is sent: renaming the agent leaves earlier errands
unchanged.

The main agent also sees the name in its own system prompt, as the line
`Configured display name: <name>` directly after the persona. Auxiliary agents run under their
own identity and never receive it. A rename takes effect on the main agent's next turn.

`agent_name` does not rename platform connector accounts. A Discord bot's username and
nickname come from the bot's own Discord configuration, and other connectors work the same way.
Connector account names change on the platform.

The name is trimmed, must be 1 to 64 characters, and must not contain newlines or other control
characters. Set it with `boundctl set-agent-name <name>` or `POST /api/agent-name`; clear it with
`boundctl set-agent-name --clear` or by posting `null` or an empty string.

### `routing.model_roles`

`routing.model_roles` is a replicated, cluster-wide JSON object mapping names to logical models.
It holds two kinds of name, differing only in intent:

- The three **reserved roles** `default`, `heavy`, and `fast` carry documented semantics. A turn that
  requests no model, or the literal `"default"`, resolves to `routing.model_roles.default` and routes
  to any host serving that logical model, local or remote. When no host can serve it, the turn fails
  with a resolution error; Bound never switches to a different model. The per-host
  [`model_backends` `default`](#model_backendsjs--model_backendsjson) is only a bootstrap fallback
  used when the cluster role is unset.
- Any other name is an **alias**: a stable second name for a logical model. A hint naming the alias
  follows the mapping to its target, an aux agent or scheduled task targeting it follows the alias
  instead of parking, and an alias pointing at a model no host serves raises the same dangling-reference
  advisory a dead role does. Operators typically repoint roles while leaving aliases fixed, but the
  mechanism is identical.

Example: `{ "default": "opus", "heavy": "opus", "fast": "haiku", "copilot-opus-5.5": "claude-opus-5-5" }`.
Names must be non-empty and must not contain `@` (reserved for `logical@RouteId` pins). An exact
backend or advertised-entry id always beats an alias of the same name (see
[Expanded ids and existing references](#expanded-ids-and-existing-references) for the full resolution
order). Because the map is replicated, every host agrees on what each name means.

### `routing.default_effort` and `routing.model_efforts`

Two replicated, cluster-wide rows change reasoning effort at runtime, with no `model_backends` edit
and no restart:

- `routing.default_effort` is a JSON string, the cluster default effort.
- `routing.model_efforts` is a JSON object mapping logical model to effort, for example
  `{ "ergo-1-0": "low", "claude-opus-5-5": "high" }`.

Accepted levels are `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, and `max`. The host that
executes the provider request reads both rows from its own replica on every inference and picks one
requested effort:

1. An explicit per-invocation effort (aux `invoke` `effort`, Yard `infer()` `effort`, or the
   `effort` field a remote inference request carries).
2. The `routing.model_efforts` entry for the logical model the executing backend serves.
3. `routing.default_effort`.
4. The static `model_backends` `effort` (the backend's own value, else `defaults.effort`).

The winning value then passes the same per-backend gates a static `effort` does: `thinking: { type:
"tool" }` suppresses it, a model the catalog marks non-reasoning drops it unless the backend sets
`thinking`, and an unlisted level clamps to the nearest value on the model's resolved ladder. A
remote route forwards only an explicit invocation effort; the executing host resolves levels 2–4
from its own replica. Before sending, the requester applies the same gates against each
destination host's own advertisement (`thinking_mode` and `reasoning` in `hosts.models`), separately
for every attempt: it omits the effort field when that host's route uses `thinking: { type: "tool" }`
or does not advertise reasoning support, and clamps it to that host's advertised ladder otherwise.
On failover (for example after a first-token timeout) the next host is gated from the original
requested effort, never from the value clamped for the previous host. The executing host still
applies its own gates on receipt. A stored value outside the vocabulary, malformed JSON, or a non-object map
contributes nothing, so resolution falls through to the next level instead of failing the turn.

The rows are edited through `PUT /api/routing/cluster-defaults` (`default_effort`: a level sets it,
`null` clears it; `model_efforts`: a patch where a level sets one entry, `null` removes it, and absent
keys keep their stored value). A new `model_efforts` key must name an advertised logical model, else
the route answers `422`. `boundctl effort show|set|clear` wraps the route; see
[CLI & Operations](/bound/guides/cli-operations/#change-reasoning-effort-at-runtime).

### `routing.default_fallback_models`

`routing.default_fallback_models` is a replicated, cluster-wide JSON array of logical model IDs
(`["...", "..."]`) giving the ordered cluster-default list to try when a model refusal calls for
a different model and no per-model fallback override applies. It lists logical model IDs;
route-level failover for the same model is automatic and separate (see
[Inference and model routing](/bound/concepts/inference/#route-failures-and-model-refusals)).
