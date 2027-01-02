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
| **Host-local file** | Read from one host's configuration directory. Values and secrets stay on that host. | `allowlist.js` / `allowlist.json`, `model_backends.js` / `model_backends.json`, `network.js` / `network.json`, `platforms.js` / `platforms.json`, `sync.js` / `sync.json`, `keyring.js` / `keyring.json`, `psk.js` / `psk.json`, `mcp.js` / `mcp.json`, `memory.js` / `memory.json`, `service.js` / `service.json` |
| **Replicated control state** | Stored outside the configuration-file set and replicated to hosts. | [`persona`](#persona), [`agent_name`](#agent_name), [`routing.model_roles`](#routingmodel_roles), [`routing.model_groups` and `routing.prompt_additions`](#routingmodel_groups-and-routingprompt_additions), [`routing.default_effort` and `routing.model_efforts`](#routingdefault_effort-and-routingmodel_efforts), [`routing.default_fallback_models`](#routingdefault_fallback_models) |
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

All configuration lives in one file, `config.js` or `config.json`, with one top-level key per section. Every section is optional in the file itself, but `allowlist` and `models` must come from somewhere: either the unified file or a legacy standalone file.

| Section | Legacy standalone file | Required | Purpose |
|---------|------------------------|----------|---------|
| `allowlist` | [`allowlist.js` / `allowlist.json`](#allowlistjs--allowlistjson) | Yes | Who may talk to the agent |
| `models` | [`model_backends.js` / `model_backends.json`](#model_backendsjs--model_backendsjson) | Yes | LLM backends, routing, pricing, caching |
| `network` | [`network.js` / `network.json`](#networkjs--networkjson) | No | Sandbox network jail and host-name allowlist |
| `platforms` | [`platforms.js` / `platforms.json`](#platformsjs--platformsjson) | No | Platform connectors (Discord, Telegram) |
| `sync` | [`sync.js` / `sync.json`](#syncjs--syncjson) | No | Hub URL, relay, WebSocket sync tuning |
| `keyring` | [`keyring.js` / `keyring.json`](#keyringjs--keyringjson) | No | Peer hosts' public keys, and the hub's sync URL on a spoke (operator-managed) |
| `psk` | [`psk.js` / `psk.json`](#pskjs--pskjson) | No | Hub-side sync pre-shared keys per spoke (secret) |
| `mcp` | [`mcp.js` / `mcp.json`](#mcpjs--mcpjson) | No | MCP server connections |
| `memory` | [`memory.js` / `memory.json`](#memoryjs--memoryjson) | No | Pinned-memory caps |
| `service` | [`service.js` / `service.json`](#servicejs--servicejson) | No | Daemon restart drain timeout |

Each section's body uses the same fields as its legacy file, documented below. A minimal `config.json`:

```json
{
  "allowlist": {
    "default_web_user": "alice",
    "users": { "alice": { "display_name": "Alice" } }
  },
  "models": {
    "backends": [
      {
        "id": "ollama",
        "provider": "openai-compatible",
        "model": "llama3",
        "context_window": 8192,
        "base_url": "http://localhost:11434/v1",
        "api_key": "ollama"
      }
    ],
    "default": "ollama"
  },
  "psk": { "peers": {} }
}
```

An unknown top-level key fails the whole file, as does a `config.js` that does not evaluate. Bound never falls back to `config.json` or to legacy files when the selected unified file is broken.

### Migrating from standalone files

The standalone per-section files are deprecated. Bound resolves each section on its own:

- When `config.js` or `config.json` defines a section, that value is used. A legacy file for the same section is ignored, and Bound logs a warning naming it.
- When the unified file omits a section, or no unified file exists, Bound loads the legacy file and logs a deprecation warning for it.

So a migration can move one section at a time. `boundctl config consolidate` prints a consolidated file built from the legacy files in the config directory; `--write` writes it, and `--remove-legacy` (with `--write`) deletes the folded-in files. The output is `config.json` unless any legacy input is JavaScript, in which case it is `config.js` and each JavaScript section keeps its original module body, comments and helpers included. Before writing, the command checks that every section loads to the same value from the new file. It refuses to edit an existing `config.js`. Startup, `SIGHUP`, and `boundctl config reload` all apply the same precedence; `boundctl doctor` reads it too.

---

## JavaScript alternatives

`config.js` takes precedence over `config.json`. Each legacy file likewise has a JavaScript form (`allowlist.js`, `model_backends.js`, `network.js`, `platforms.js`, `sync.js`, `keyring.js`, `psk.js`, `mcp.js`, `memory.js`, `service.js`) that wins over its JSON twin. Bound never falls back to JSON after a selected JavaScript file fails to evaluate or validate. This keeps a broken override visible and makes startup/reload transactional: the previous loaded configuration remains active on a hot reload.

A JavaScript file is an ESM-like module that `export default`s one object. Comments and helper declarations (for example a shared pricing function assigned to a `const`) may precede the export. Bound evaluates it in a bounded QuickJS runtime, expands `${NAME}` and `${NAME:-default}` in the resulting string values, then applies the same strict Zod schema as JSON. Expansion runs on evaluated values rather than source text, so template literals such as `` `test-${id}` `` evaluate as ordinary JavaScript; write an env reference as a plain quoted string (`"${API_KEY}"`). JavaScript serves as configuration within a constrained surface: only `price(turn)` callbacks may be functions, at `models.backends[].price` and `models.backends[].model_overrides[*].price` in `config.js`, or the same positions in a legacy `model_backends.js`. A function anywhere else is rejected; all other config values must be data.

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
| `platforms` | map&lt;string, string&gt; | absent | Identifies this Bound user on each platform, for example `{ "discord": "<discord-user-id>", "telegram": "<numeric-user-id>" }`. `telegram` values must be numeric user IDs and also admit the user through the Telegram connector's sender gate. |

---

## `model_backends.js` / `model_backends.json`

Configures the LLM backends a host serves locally, along with routing, pricing, and caching settings. In the unified file this is the `models` section. Only JavaScript (`config.js` or `model_backends.js`) supports a `price(turn)` callback; see [JavaScript alternatives](#javascript-alternatives) for module rules.

An empty `backends` array is valid for a hub-only node that relays all inference to spokes; in that case `default` must be `""`.

| Field | Type | Default | Meaning |
|-------|------|---------|---------|
| `backends` | array&lt;backend&gt; | — | The backends this host can serve locally. May be empty (hub-only). |
| `default` | string | `""` | Backend `id` used when a turn names no model. Must reference a configured backend, a self-configuring namespace's expanded id (`<entry-id>-<provider-model-id>`), or `""` when `backends` is empty. See [Model providers](/bound/getting-started/model-providers/). |
| `daily_budget_usd` | number ≥ 0 | absent | Optional soft daily spend ceiling. |
| `models_dev` | models.dev block | absent | `models.dev` fallback-registry settings (see below). Absent means fetch the public catalog every 24h. |
| `refusal_capture` | refusal-capture block | absent | Opt-in saving of the raw provider request body when a model refuses a request (see below). Absent means nothing is saved. |
| `defaults` | defaults block | absent | Top-level operator-preference defaults applied to every backend that does not set the same field (see below). |

**Backend entry:**

| Field | Type | Default | Meaning |
|-------|------|---------|---------|
| `id` | string (non-empty) | — | Host-local backend identifier (for example, `"opus"` or `"copilot"`). Distinct from `model` and `logical_model`. |
| `provider` | enum | — | One of `ollama`, `bedrock`, `bedrock-mantle`, `anthropic`, `openai-compatible`, `cerebras`, `zai`, `opencode-go`, `umans`, `chatgpt-oauth`, `github-copilot`, `antigravity`. An `antigravity` entry requires `model`, runs whole turns through the Antigravity harness, signs in with the cluster's Antigravity login, and rejects `api_key`, `base_url`, `token_store_path`, `provider_mode`, `region`, `profile`, `cross_region`, `additional_headers`, and `model_overrides`. `effort` sets the harness thinking level; `cache_ttl`, `cache_warming`, `connect_timeout_ms`, and `max_output_tokens` have no effect on an `antigravity` entry. |
| `model` | string (non-empty) | — | Provider-specific model identifier or Bedrock ARN. Omitted for self-configuring namespaces such as `umans`; see [Model providers](/bound/getting-started/model-providers/). |
| `provider_mode` | enum `anthropic`\|`openai_responses` | — | Required for `bedrock-mantle`. Selects the Mantle protocol surface: Anthropic Messages (`/anthropic/v1/messages`) or OpenAI Responses (`/openai/v1/responses`). |
| `base_url` | url | absent | Required for `ollama` and `openai-compatible`. Optional override for `bedrock-mantle` (default is derived from `region` and `provider_mode`) and `umans` (default `https://api.code.umans.ai`). |
| `api_key` | string | absent | Required for `cerebras`, `anthropic`, `zai`, `opencode-go`, `umans`. Unused by `bedrock-mantle` (auth is AWS SigV4), `chatgpt-oauth`, and `github-copilot` (subscription OAuth tokens are used instead). |
| `token_store_path` | string | `<config-dir>/chatgpt-auth.json` (`chatgpt-oauth`), `<config-dir>/copilot-auth.json` (`github-copilot`) | Path to the persisted OAuth token bundle. Relative paths resolve against the config directory. |
| `region` | string | absent | AWS region (Bedrock, and required for `bedrock-mantle` — the Mantle endpoint host is region-scoped). |
| `profile` | string | absent | AWS profile name (Bedrock and `bedrock-mantle`; falls back to the ambient credential chain when absent). |
| `context_window` | int > 0 | — | Optional override of the model's context-window budget. Resolved from provider discovery and `models.dev` when omitted; omitted for `umans`. |
| `logical_model` | string | absent | Operator-declared logical model this backend joins. Takes precedence over structural normalization but is overridden by a synced `model_aliases` entry. |
| `price_per_m_input` | number ≥ 0 | derived | USD per million non-cached input tokens. Overrides provider pricing and `models.dev` when set, including an explicit `0`. |
| `price_per_m_output` | number ≥ 0 | derived | USD per million output tokens. Optional override with the same precedence as `price_per_m_input`. |
| `price_per_m_cache_write` | number ≥ 0 | derived | USD per million default-lifetime cache-write tokens (5m for Anthropic Messages and Bedrock Converse, 30m for OpenAI Responses). |
| `price_per_m_cache_write_1h` | number ≥ 0 | derived | USD per million 1h-lifetime cache-write tokens. Falls back to `price_per_m_cache_write` when unset or when the provider reports no per-lifetime split. |
| `price_per_m_cache_read` | number ≥ 0 | derived | USD per million cache-read tokens. Optional override; resolved from provider pricing or `models.dev` when unset. |
| `price` | function | absent | Optional `price(turn)` callback in `model_backends.js` returning the turn's USD cost. Highest-precedence pricing source; see [Price callback](#price-callback). |
| `capabilities` | capabilities override | absent | Force capability flags (see below). |
| `thinking` | thinking config | absent | Extended-thinking / reasoning config (see below). |
| `effort` | string (non-empty) | absent | Reasoning depth (for example, `low`, `medium`, `high`, `xhigh`, or `max`). Inherits `defaults.effort` when unset and is overridden by runtime effort settings. |
| `max_output_tokens` | int > 0 | absent | Optional override of the per-backend output-token cap. Resolved from provider discovery and `models.dev` when omitted. |
| `system_prompt_suffix` | string | absent | Text appended to the system prompt only when this backend serves the turn. |
| `cache_ttl` | enum `5m`\|`1h` | absent (`5m`) | Prompt-cache TTL hint. Unsupported `1h` hints fall back to `5m`. |
| `cache_warming` | cache-warming block | absent | Per-backend cache warming (see below). Absent disables warming for this backend. |
| `connect_timeout_ms` | int > 0 | absent (off) | Deadline for receiving response headers. It applies on the host making the request and is not forwarded over the relay; streaming after headers uses separate timeout handling. |
| `additional_headers` | map (string→string) | absent | Extra upstream HTTP headers for `openai-compatible`, `cerebras`, and `zai`. They apply on the host making the request and may override a same-named provider header, including `Authorization`. |

Notes on backend fields:

- Create an OAuth token bundle with `bound login --chatgpt` or `bound login --copilot`, passing `--token-store-path` for any non-default file. Backends that share a `token_store_path` share one account; assign separate paths to run multiple accounts on one host.
- When `price_per_m_cache_write_1h` is set and the provider reports a per-lifetime split, the 1h portion bills at `price_per_m_cache_write_1h` and the remainder at `price_per_m_cache_write`. When a provider reports no split, the full cache-write total bills at the default-lifetime rate as an estimate.
- An `effort` value unlisted for a model clamps to the nearest supported value on that model's reasoning ladder; without a resolved ladder, the value passes through to the driver. Runtime [`routing.model_efforts` and `routing.default_effort`](#routingdefault_effort-and-routingmodel_efforts) take precedence over static `effort`, and an explicit per-invocation effort takes precedence over both.
- A resolved (non-override) `max_output_tokens` larger than 25% of the resolved context window is capped at 25% so context management preserves input headroom; an explicit override is always respected.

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
| `type` | `enabled`\|`adaptive`\|`tool` | `enabled` sets a fixed budget with `budget_tokens`; `adaptive` lets the model choose depth using `effort`; `tool` disables native reasoning and exposes Bound's `think({ thought })` scratchpad tool. |
| `budget_tokens` | int > 0 | Legacy fixed thinking budget. Rejected (400) on Opus 4.7; incompatible with `adaptive` and `tool`. |
| `display` | `omitted`\|`summarized` | Opt into visible reasoning text on Opus 4.7 (default `omitted`); incompatible with `enabled` and `tool`. |

When `thinking` is omitted, Bound derives the reasoning mode from the model's resolved capabilities: none for non-reasoning models, `enabled` for toggle or effort-ladder models, and `adaptive` when the provider advertises adaptive reasoning. `tool` mode cannot set `effort` and does not require the model to call `think`.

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

When a refresh fetches an updated snapshot, the host updates its catalog and advertises newly
ready models without a restart. Run `boundctl catalog-refresh` to trigger a refresh on demand;
see [Refresh the model catalog](/bound/operations/cli/#refresh-the-model-catalog).

A failed fetch never blocks startup: the host falls back to its cached snapshot,
or to local config and provider APIs alone when no cache exists. A backend whose
`max_context` is unresolved across all three layers (local config, provider
discovery, `models.dev`) stays unready.

**Refusal-capture block** (`refusal_capture`) — saves the exact request body
Bound sent to the provider when the provider refuses it (a `refusal` stop, a
`content-filter` finish, or a provider safety block). Only the refused attempt is
saved; retries, fallbacks to another model, and every other outcome save nothing.
Use it to diagnose why a model refuses: the stored conversation can't reproduce
request-time inputs such as volatile context.

| Field | Type | Default | Meaning |
|-------|------|---------|---------|
| `enabled` | bool | `false` | Master toggle. Read at startup; restart after changing it. |
| `retention_ms` | duration | `7d` | Captures older than this are deleted. |
| `max_files` | int ≥ 1 | `50` | Newest captures kept; older ones are deleted. |

Captures appear at `/home/user/.refusal-captures/<host-id>/` in the virtual
filesystem (VFS). Each refusal writes `<time>-<attempt-id>.body`, the request body
byte for byte, and `<time>-<attempt-id>.json`, with the timestamp, provider, model,
backend, route, attempt ID, and refusal reason. Use the web UI's file browser or
ask the agent to read a capture on demand. HTTP headers and transport credentials
are not captured. Capture creation never adds the body to context, logs, or
transcripts. Reads and searches can put it in the conversation: in the operator's
conversations, unscoped `bms_search` includes this directory. Scope searches to another
directory when captures should stay out of the results.

Bodies larger than 1 MiB (1,048,576 bytes) are skipped, with a content-free warning.
Captures are never truncated. This limit leaves room for encoding when files
replicate between hosts. A capture is also skipped if its separate metadata
exceeds 64 KiB.

:::danger[Request bodies become readable by agents]
Enabling capture stores unredacted request bodies in the shared virtual filesystem.
The `query` tool, the sandbox file tools, and `show` expose them only to the operator, but
any permitted user who can direct an agent can still read every capture, including those
from other users' conversations, through `bms_bash`, `bms` MCP servers, the built-in
document viewer, `boundless_copy`, web terminals, and the web API.
These files replicate to other hosts in the cluster. Bodies can contain prompts,
memory, tool results, file contents, and secrets included in those inputs.
:::

The capture directory is read-only except for deletion. Agents, `bms_bash`, and web
terminals can read captures, copy them elsewhere, and delete them. Creating, editing,
moving, or renaming anything in the directory fails with a read-only file system error,
and so does putting a file or link in its place. To move a capture out, copy it and then
delete the original. A copy follows ordinary file retention, so the limits above don't
remove it.

To delete a capture, ask the agent to remove its exact `.body` and `.json` paths
using `rm` in `bms_bash` (the virtual filesystem shell). The deletion is stored when
the run ends. If Bound restarts before then, the capture comes back; delete it again.
To verify a deletion, check in a later run that both paths are absent. Copies
made earlier are separate files; delete those too. The web UI's file browser can read
captures but has no delete action. `DELETE /api/sandbox/file` reports success before
the deletion is stored; the next agent run on that host stores it.

Disabling capture stops new writes; retention cleanup continues for
existing captures while Bound runs, including when the configuration block is
removed. The age and count limits apply per originating host.

Stored deletion removes the active files. Cleanup also clears their retained payloads
on running hosts; offline hosts receive deletions when they reconnect. Historical
replication records can still contain the request bodies, with no fixed expiry:
a disconnected peer or a quiet single-host deployment can retain them indefinitely.
Database pages and backups can retain copies too. Deletion is not secure erasure;
apply the deployment's backup retention policy to those copies.

Older host-local captures in the data directory's `refusal-captures/` folder remain
private and are not copied into the VFS. Bound restricts that folder and its capture
files to the current OS user (with verified owner-only ACLs on Windows) and continues
pruning them while capture is disabled. The retention limits apply separately to
this legacy folder. Delete that folder from the host filesystem
to remove those older captures immediately. New captures have only the VFS home.
A capture failure produces a content-free warning and leaves refusal handling unchanged.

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
has one derived per-model from the resolved reasoning metadata (see **Thinking config** above).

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

The `turn` argument carries `turn.usage` (`inputTokens`, `outputTokens`, `cacheReadTokens`, `cacheWriteTokens`, and `cacheWrite1hTokens`, the 1h-TTL subset of `cacheWriteTokens` or `0` when unreported) and `turn.pricesPerM` (the static `input`, `output`, `cacheRead`, `cacheWrite`, and `cacheWrite1h` rates, with `cacheWrite1h` falling back to `cacheWrite` when `price_per_m_cache_write_1h` is unset). Callbacks may ignore the 1h fields when separate 1h billing is not needed.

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

### Provider walkthroughs

Self-configuring namespace entries, OAuth sign-in, multiple accounts, and per-provider examples for
Anthropic, AWS Bedrock, Bedrock Mantle, OpenCode Go, umans.ai, Cerebras, z.AI, Ollama, and
OpenAI-compatible endpoints live in [Model providers](/bound/getting-started/model-providers/).
For how a model hint resolves to a backend, see
[Expanded ids and model hints](/bound/getting-started/model-providers/#expanded-ids-and-model-hints).

---

## `network.js` / `network.json`

Sandbox network policy for the `bms_bash` guest: no network, the host's network, or the host's
network narrowed to a list of host names. Bound's own provider, sync, platform, and MCP clients
are unaffected.

| Field | Type | Default | Meaning |
|-------|------|---------|---------|
| `jail` | bool | `false` | When `true`, boots the `bms_bash` guest without a network device (loopback only). When `false` or omitted, the guest can open TCP connections to any external host. UDP is refused, and so is every connection to this host's own addresses (see below). |
| `allowed_hosts` | string[] | unset | Host names the guest may connect to, on any port. Entries are exact names (`api.github.com`), `*.` wildcards that match every subdomain but not the apex (`*.githubusercontent.com`), or IPv4 addresses. When set, every other host and all UDP traffic is refused. Cannot be combined with `jail: true`. |

```json
{
  "network": {
    "allowed_hosts": ["api.github.com", "*.githubusercontent.com", "registry.npmjs.org"]
  }
}
```

<!-- vale Llmisms.CorrectiveTail = NO -->
`allowed_hosts` matches the host name the guest connects to, and Bound resolves that same name
itself, so a guest cannot reach an unlisted server by spoofing a name. A connection to a bare IP
address is allowed only when that address is listed. Entries must be host names: a value with a
scheme, port, or path, such as `https://api.github.com`, fails validation. A refused connection
reaches the guest as a reset connection, not a DNS failure.
<!-- vale Llmisms.CorrectiveTail = YES -->

Under every policy, Bound refuses guest connections to the host itself: loopback (`127.0.0.0/8`,
`::1`), unspecified (`0.0.0.0`, `::`), the host's own interface addresses, and the IPv4-mapped
IPv6 forms of each. Bound checks every address a name resolves to and connects to the address it
checked, so a name that resolves to `127.0.0.1`, or changes its answer between lookups, cannot
reach the web API or other local services. Listing such a name or address in `allowed_hosts` does
not override this. The guest reaches Bound's own Responses API only at `http://bound` (see the
[Responses API](/bound/reference/responses-api/)).

Cloud instance metadata services are refused the same way, under every policy and even when
`allowed_hosts` lists them: `169.254.169.254` (AWS, Google Cloud, Azure, Oracle Cloud),
`fd00:ec2::254` (AWS IPv6), `169.254.170.2` (Amazon ECS task metadata and credentials),
`169.254.170.23` and `fd00:ec2::23` (EKS Pod Identity), `fd20:ce::254` (Google Cloud IPv6),
`fd00:c1::a9fe:a9fe` (Oracle Cloud IPv6-only VNICs), and `100.100.100.200` (Alibaba Cloud). IPv6
and IPv4-mapped spellings of these addresses are refused directly. Other spellings, such as
`2852039166` or octal and hex forms, are looked up on the host and refused by their answer. A name
with several answers is refused when any of them is one of these. The command that tried reports
`blocked by policy` on stderr. Other private and link-local addresses, such as a NAS on
`192.168.1.0/24`, stay reachable; use `allowed_hosts` or `jail` to restrict them.

These rules cover connections the guest opens itself. Host commands bridged into the guest, such
as MCP server commands, run on the host and use the host's network.

An unjailed guest carries TCP only. UDP is refused under every policy, including the default, so
guest tools that send UDP themselves (`dig`, `nslookup` against an outside server, NTP, QUIC) fail.
DNS inside the guest answers every name with a placeholder address from `198.18.0.0/15`.
Bound resolves the real address on the host when the guest connects. Commands that print
or compare resolved addresses therefore show the placeholder.

Bound does not filter guest traffic by URL, HTTP method, or header, so it rejects
`allowedUrlPrefixes`, `allowedMethods`, and `transform` with a validation error that names the
field. Remove them and choose `jail`, `allowed_hosts`, or neither. If the `network` section is
present at startup or on reload but fails validation, Bound fails closed and boots the `bms_bash`
guest without network access.

This section applies on top of the cluster-wide [`network.policy`](#networkpolicy). It can only
add restrictions: `jail: true` here jails this host's guest, and `allowed_hosts` here narrows the
cluster's list to the names both lists admit. It cannot reopen a network the cluster policy jails
or reach a host the cluster list leaves out.

---

## `sandbox.js` / `sandbox.json`

Root filesystem for the `bms_bash` guest.

| Field | Type | Default | Meaning |
|-------|------|---------|---------|
| `distro` | `"debian"` \| `"alpine"` \| `"builtin"` \| `{ "file": string }` | `"debian"` | `debian` or `alpine` downloads that image from the unkernel release once, checks its SHA-256, and reuses the cached copy. `builtin` boots the BusyBox base system embedded in Bound, which needs no download but has no CA certificates and no network access. `{ "file": path }` boots a local read-only erofs or ext4 image labelled `kwroot`. |
| `offline_fallback` | bool | `true` | For `debian` and `alpine`: when the image cannot be downloaded because the network is unreachable and no cached copy exists, boot the embedded base system instead of failing every `bms_bash` command. The fallback system has no network access. A checksum mismatch always fails. A host with no `sandbox` section first tries a cached Alpine image (see below). |

```json
{
  "sandbox": {
    "distro": "alpine",
    "offline_fallback": false
  }
}
```

With no `sandbox` section, the guest boots `debian` with offline fallback. When the Debian image
cannot be downloaded because the network is unreachable, a cached Alpine image boots first, and
the embedded base system only if no Alpine image is cached either. The daemon logs a warning and
the first command's stderr says which image booted; the host keeps that image until restart, even
once the network is back. If the section is present but fails validation, the guest boots the
embedded base system. Changing this section takes effect after a restart.

The default was `alpine` before. A host that relied on that default boots Debian after upgrading;
set `distro: "alpine"` to keep Alpine.

The embedded base system supplies BusyBox (`sh`, `grep`, `sed`, `awk`, `wget` and the other
BusyBox applets), with no package manager, CA certificates, or network access.

Whatever `distro` boots, every `bms_bash` guest and every BMS MCP server guest also has
`jq` 1.8.1. Bound ships it inside its own binaries, so it works offline and without installing
anything. A `jq` the image or the agent installs takes precedence. Its licence notices are in
each guest under `/run/bound/bin/LICENSES/jq/`, and `bound --licenses` prints them.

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
| `platform` | string (non-empty) | — | Platform name: `discord` or `telegram`. |
| `token` | string | absent | Bot token / credential. Required when `platform` is `telegram`. |
| `signing_secret` | string | absent | Webhook signing secret. Rejected when `platform` is `telegram`. |
| `allowed_users` | array&lt;string&gt; | `[]` | Connector-local platform user filter. For Discord, a non-empty list filters DMs, slash commands routed to the agent, context-menu actions, and restricted built-in commands; an empty list allows all users. Guild channel messages are not filtered by this list. For Telegram, entries must be numeric user IDs and combine with `allowlist.json` `platforms.telegram` mappings to gate both private chats and groups. |
| `leadership` | enum | `auto` | This host's role in leader election. `auto`: claim an empty seat, otherwise take over once the leader stops reporting liveness. `leader`: take the seat at startup even from a running leader; once replaced, behave like `auto`. `standby`: never run the connector, even when no other host does. `all` is rejected; use `auto`. |
| `failover_threshold_ms` | int > 0 | `300000` | How long a leader may be silent before a standby takes over. Values below `300000` are raised to `300000` (2.5 host heartbeats). |

---

## `sync.js` / `sync.json`

Multi-host sync. Absent means single-host.

| Field | Type | Meaning |
|-------|------|---------|
| `hub` | string (non-empty) | Base URL of the hub this spoke syncs to, with an `http://` or `https://` scheme and no `/sync/ws` path. Bound switches to WebSocket itself; a spoke cannot connect with a `ws://` or `wss://` URL. Absent on the hub itself, which still needs a `sync` section (`{}` is enough). |
| `crypto_suite` | `"mlkem1024-mldsa87"` | Sync authentication and encryption suite. Defaults to `mlkem1024-mldsa87`, the only accepted value; requires a restart to change. |
| `relay` | relay block | Inference-relay tuning (see below). |
| `ws` | ws block | WebSocket sync tuning (see below). |

`mlkem1024-mldsa87` authenticates each connection with mutual ML-DSA-87 signatures and derives a
per-connection key from an ephemeral ML-KEM-1024 exchange. Startup requires every keyring host to
list a valid `public_keys.ml-dsa-87` key. A SIGHUP reload that changes `crypto_suite` logs a
warning and keeps the booted suite until restart.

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
| `idle_timeout` | int > 0 | `120` | Seconds before an idle WS connection is closed. Keep it below 240 on the hub: a longer timeout delays noticing that a host has gone offline, and a notification sent to that host can expire before another host picks it up. |
| `reconnect_max_interval` | int > 0 | `10` | Max seconds between reconnect attempts (backoff ceiling). |
| `receive_timeout_ms` | int ≥ 0 | `300000` (5m) | Receive-side liveness timeout. A spoke that gets no frame from the hub inside this window tears the connection down and reconnects — the changelog drain can stall while pings keep the socket alive. `0` disables. |
| `handshake_timeout_ms` | int ≥ 0 | `20000` (20s) | Deadline for establishing and authenticating a sync connection. `0` disables. |
| `partial_wedge_threshold` | int ≥ 0 | absent (`3`) | Spoke-side detection of a hub session that stays open but stops pushing changes. After this many consecutive periodic backfill passes that find rows to pull without the hub's change-log cursor advancing, the spoke closes and redials its hub connection. Ignored on the hub. `0` disables. |
| `max_inflight_client_tools_per_session` | int > 0 | `8` | Most inherited client tool calls from auxiliary threads that one client connection runs at once. Calls over the cap wait in a first-in, first-out queue on the session host, and their wait starts when they are sent to the client. The parent thread's own client tool calls bypass the cap. |

If a sync socket fails to open or complete authentication before `handshake_timeout_ms` elapses,
the spoke tears down the connection and retries while the hub drops the unauthenticated socket.

---

## `keyring.js` / `keyring.json`

Peer public keys and the hub's sync URL for sync trust. The operator writes and maintains every
entry. `bound start` generates the host's own ML-DSA-87 keypair, `data/host.ml-dsa-87.key`
(mode 0600) and `data/host.ml-dsa-87.pub`, on first boot when either file is absent.
`boundctl keygen --alg ml-dsa-87` generates the pair ahead of first boot and prints the value
for peers' keyrings; `boundctl pubkey` prints it again. Neither `bound init`, `bound start`, nor the sync
handshake writes `keyring.js` / `keyring.json`, and none of them adds, updates, or removes
`keyring.json` entries. Before a spoke connects, add the hub's reachable URL and public key
to the spoke's keyring. Add or repoint entries by hand when a host joins, moves, or rotates
its key. See the [multi-host guide](/bound/operations/multi-host/) for the setup procedure.

| Field | Type | Meaning |
|-------|------|---------|
| `hosts` | map&lt;site-id, host&gt; | Each known host, keyed by its site id. |
| `hosts.*.public_keys` | map&lt;`ml-dsa-87`, string&gt; | Required base64 SPKI public key under `ml-dsa-87` (an optional `ml-dsa-87:` prefix is stripped). Other algorithms fail validation. |
| `hosts.*.url` | optional url | Peer's sync URL. Required on the hub's entry in a spoke's keyring, where it must match `sync.hub`; a trailing slash is ignored. Omit it for peers that only connect to this host, such as a spoke in the hub's keyring. |

A host's site id is fixed the first time it boots and stays the same when it rotates its key,
so its keyring entry stays keyed by it.

On a spoke, the hub's entry has a `url`:

```json
{
  "hosts": {
    "3f9c0d5e8a1b4c7d9e2f6a0b1c3d5e7f": {
      "public_keys": { "ml-dsa-87": "MIIKMjALBglghkgBZQMEAxMD..." },
      "url": "https://hub.example.com"
    }
  }
}
```

On the hub, a spoke's entry needs only the key:

```json
{
  "hosts": {
    "c9c732759cd34cc4afdd7792a5b8b85c": {
      "public_keys": { "ml-dsa-87": "MIIKMjALBglghkgBZQMEAxMD..." }
    }
  }
}
```

---

## `psk.js` / `psk.json`

Optional pre-shared keys mixed into the `mlkem1024-mldsa87` handshake. A configured key is
appended to the ML-KEM-1024 shared secret before HKDF, so recorded sync traffic stays
confidential even against an adversary who later breaks ML-KEM. The keyring never carries
these values: they are secrets, and this file holds them on the hub only.

On the spoke, `boundctl keygen --psk` writes `data/host.psk` (base64 of 32 random bytes,
mode 0600) and prints the value once; `bound init --with-sync --with-psk` does the same when
setting up a new spoke. Bound refuses to start when `host.psk` is malformed or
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

Both sides must configure the same key. When only one side has a key, or the keys differ, the
handshake fails and never falls back to an unkeyed session. To rotate, delete `data/host.psk`,
run `boundctl keygen --psk` again, update `psk.json`, and send SIGHUP to both hosts: the hub
drops every session whose key changed and the spoke reconnects under the new key. Key values
never appear in logs, `boundctl sync-status`, or `clusterinfo`.

---

## `mcp.js` / `mcp.json`

Host-local MCP server connections. Tools from connected servers are auto-registered as agent
commands. To register a remote HTTP MCP server once for every host in a cluster, see
[Register a remote server cluster-wide](/bound/integrations/mcp-servers/#register-a-remote-server-cluster-wide).
When a host-local entry and a cluster-registered server share a name, the host-local entry takes
precedence.

| Field | Type | Meaning |
|-------|------|---------|
| `servers` | array&lt;server&gt; | Discriminated on `transport`. |

**Common to every server:** `name` (non-empty string), `allow_tools` (optional
array&lt;string&gt; allowlist), `confirm` (optional array&lt;string&gt; of tool names; Bound
refuses calls to those tools because no approval prompt is available), `log_level` (optional;
one of `debug`, `info`, `notice`, `warning`, `error`,
`critical`, `alert`, `emergency`). When `log_level` is set and the server advertises logging
support, Bound sends it as `logging/setLevel` after every connect and reload. Unset leaves the
server's default. Server log messages are written to Bound's log, tagged with the server name,
regardless of this setting.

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
| `client_id` | optional string | A pre-registered client id, or a Client-ID-Metadata-Document HTTPS URL. Non-secret; omit it to register a public client dynamically. |
| `client_secret` | optional string | A confidential-client secret. Declare it only in the owning host's config. It never syncs and never crosses the relay. |

A server that returns `401` or steps up scope with `403 insufficient_scope` raises a
challenge instead of failing permanently. Resolve it with `bound login --challenge <id>` or
`bound login --mcp <server>`, or from the web UI consent card. See the
[MCP servers guide](/bound/integrations/mcp-servers/#authenticate-with-oauth) for the procedure.
Bound stores OAuth tokens in a per-host `config/mcp-auth.json` file.

**MCP Apps.** A configured HTTP server that advertises the
[MCP Apps](https://github.com/modelcontextprotocol/ext-apps) `io.modelcontextprotocol/ui`
capability can render UI-bearing tool results inline in the web UI. There is no separate
MCP Apps configuration. SSE may carry a streamed HTTP response, but it is not a
`transport` value in `mcp.json`.

See [MCP feature support](/bound/reference/mcp-support/) for the full per-feature MCP compatibility matrix.

---

## `memory.js` / `memory.json`

Pinned-memory caps for context management. When this file is absent, the defaults below apply.

| Field | Type | Default | Meaning |
|-------|------|---------|---------|
| `pinned_count_cap` | int ≥ 1 | `10` | Max number of pinned memory entries. |
| `pinned_size_cap` | int ≥ 1 | `2000` | Max characters per pinned entry. |

## `service.js` / `service.json`

Daemon lifecycle settings. When this file is absent, the defaults below apply.

| Field | Type | Default | Meaning |
|-------|------|---------|---------|
| `drain_timeout_ms` | [duration](#duration-fields) ≥ 0 | `120000` (`"PT2M"`) | How long a graceful restart (`bound service restart`, `bound service upgrade`, staged rollouts) waits for running turns and tasks to finish before stopping anyway. `0` stops at once. See [Run Bound as a service](/bound/operations/run-as-service/#graceful-restarts-drain-in-flight-work). |
| `auto_rollout.enabled` | boolean | `false` | When `true` on a hub running a release build, polls GitHub for newer releases and writes `release.target` automatically. Ignored on spokes and `dev` builds. |
| `auto_rollout.scope` | `"hub"` \| `"cluster"` | `"hub"` | `"hub"` sets `hub_only` so only the hub upgrades; `"cluster"` rolls out across all non-`dev` hosts in canary order. |
| `auto_rollout.repo` | string | `"bound-agents/bound"` | GitHub `owner/repo` polled for releases. For a fork, add `https://github.com/OWNER/REPO/releases/download/` to `service.rollout.trusted_url_prefixes` on the hub and on each host that will install the release. The hub logs a refusal and leaves the target unchanged if its own policy does not trust the release. |
| `auto_rollout.interval_ms` | [duration](#duration-fields) ≥ 10000 | `300000` (`"PT5M"`) | How often the hub checks `/releases/latest` (uses conditional `ETag` requests). |
| `auto_rollout.hub_first` | boolean | `false` | When `scope` is `"cluster"`, upgrade the hub before spokes. |
| `rollout.trusted_url_prefixes` | string[] | `[]` | Extra download locations this host accepts for a rollout target, each an `https://` URL ending in `/` (for example `https://mirror.example/bound/`). Every binary, `SHA256SUMS`, and signature URL in a target must be the official `bound-agents/bound` GitHub release for its version or start with one of these prefixes; otherwise the host refuses the upgrade before downloading anything. |
| `rollout.signing_public_key` | string | none | Base64 SPKI ML-DSA-87 key. When set, every rollout on this host must verify a `SHA256SUMS` signature by this key. A target cannot replace it or turn it off, and a target that names a different key is refused. |
| `rollout.allow_downgrade` | boolean | `false` | Accept a rollout target older than the version this host runs. |

The `rollout` settings are local to each host and never replicate. For GitHub forks, use a prefix ending in `/releases/download/`; a broader repository prefix can also admit raw content from the fork. Each host applies its own policy before installing. A host that refuses an existing target halts the rollout and reports why.

A successful configuration reload applies edits to `service.rollout` on the next trust check. To restore default trust by reload, keep the `service` section and remove its `rollout` settings rather than deleting the whole section.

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

### `network.policy`

`network.policy` is the replicated, cluster-wide base network policy for every host's `bms_bash`
guest. It takes the same `jail` and `allowed_hosts` fields as the [`network`
section](#networkjs--networkjson), with the same validation. Each host's own `network` section can
only narrow it:

| Cluster policy | Host `network` section | This host's guest |
|----------------|------------------------|-------------------|
| unset or `jail: false` | unset or `jail: false` | host network |
| any | `jail: true` | no network |
| `jail: true` | any | no network |
| `allowed_hosts` | unset or `jail: false` | the cluster's list |
| unset or `jail: false` | `allowed_hosts` | the host's list |
| `allowed_hosts` | `allowed_hosts` | names both lists admit; no network when none |

A stored policy that fails validation denies network access on every host. A change reaches every
host's running guest without a restart; a warm guest finishes its current command and the next
command boots under the new policy. Set it from the web UI's **Network › Access control** view or
with `PUT /api/network-policy` (body `{ "jail": bool, "allowed_hosts"?: string[] }`); clear it
with `DELETE /api/network-policy`. `GET /api/network-policy` returns the cluster policy, this
host's `network` section, and the policy the guest boots with on this host.

BMS-jailed MCP servers follow the same merged policy. A server registered with `network: "allow"`
boots with this host's guest policy, so a cluster `jail: true` jails it and an `allowed_hosts` list
narrows it; a server registered with `network: "deny"` never gets network access. A policy change
reaches running MCP server VMs without a restart, the same way it reaches `bms_bash`.

Every `bms_bash` guest can reach this host's [Responses API](/bound/reference/responses-api/#from-inside-bms_bash)
at `http://bound/v1/responses`, including under `jail: true` or an `allowed_hosts` list. No other
path or port on `bound` is reachable, and BMS-jailed MCP servers never get this route.

### `routing.model_roles`

`routing.model_roles` is a replicated, cluster-wide JSON object mapping names to logical models.
It holds two kinds of name, differing only in intent:

- The **chat roles** `default`, `heavy`, and `fast` require a chat route. A turn that
  requests no model, or the literal `"default"`, resolves to `routing.model_roles.default` and routes
  to any host serving that logical model, local or remote. When no host can serve it, the turn fails
  with a resolution error; Bound never switches to a different model. The per-host
  [`model_backends` `default`](#model_backendsjs--model_backendsjson) is only a bootstrap fallback
  used when the cluster role is unset.
- The **decision role** `decision` requires a decision route. Yard `decide()` uses this role when
  the call omits a model. A logical model with both route types can serve either kind of role.
- Any other name is an **alias**: a stable second name for a logical model. A hint naming the alias
  follows the mapping to its target, an aux agent or scheduled task targeting it follows the alias
  instead of parking, and an alias pointing at a model no host serves raises the same dangling-reference
  advisory a dead role does. Operators typically repoint roles while leaving aliases fixed, but the
  mechanism is identical.

Example: `{ "default": "opus", "heavy": "opus", "fast": "haiku", "copilot-opus-5.5": "claude-opus-5-5" }`.
Names must be non-empty and must not contain `@` (reserved for `logical@RouteId` pins). An exact
backend or advertised-entry id always beats an alias of the same name (see
[Expanded ids and model hints](/bound/getting-started/model-providers/#expanded-ids-and-model-hints) for the full resolution
order). Because the map is replicated, every host agrees on what each name means.

### `routing.model_groups` and `routing.prompt_additions`

Two replicated, cluster-wide rows attach reusable system prompt text to logical models. Edit both
from **Settings › Models › Prompt additions** in the web UI.

- **Model groups** name a set of logical models. Bound seeds one group per `models.dev` family
  (such as `claude-opus` and `gpt`) plus one per family root (`claude` spans every Claude family), from the
  families the cluster's hosts advertise. `routing.model_groups` stores operator edits: models added
  to or removed from a seeded group, and custom groups with their own members.
- **Prompt additions** in `routing.prompt_additions` each have a name, text, and the groups and
  logical models they are attached to.

On every turn, the prompt additions attached to the turn's logical model, directly or through any
group that contains it, join the system prompt after the route's
[`system_prompt_suffix`](#model_backendsjs--model_backendsjson). They are ordered by id, and an
addition reachable by more than one path appears once. Edits take effect on the next turn on every
host, with no restart.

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
`thinking`, and an unlisted level clamps to the nearest value on the model's reasoning ladder. A
remote route forwards only an explicit invocation effort; the executing host resolves the other
levels from its own replica, and each destination host applies its own gates.

The rows are edited through `PUT /api/routing/cluster-defaults` (`default_effort`: a level sets it,
`null` clears it; `model_efforts`: a patch where a level sets one entry, `null` removes it, and absent
keys keep their stored value). A new `model_efforts` key must name an advertised logical model, else
the route answers `422`. `boundctl effort show|set|clear` wraps the route; see
[CLI & Operations](/bound/operations/cli/#change-reasoning-effort-at-runtime).

### `routing.default_fallback_models`

`routing.default_fallback_models` is a replicated, cluster-wide JSON array of logical model IDs
(`["...", "..."]`) giving the ordered cluster-default list to try when a model refusal calls for
a different model and no per-model fallback override applies. Each target needs a chat route;
route-level failover for the same model is automatic and separate (see
[Inference and model routing](/bound/concepts/inference/#route-failures-and-model-refusals)).
