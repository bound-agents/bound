---
title: HTTP API reference
description: Endpoints, request boundaries, and payload rules for Bound's web and webhook HTTP APIs.
---

The Bound web server listens on `http://localhost:3001` by default and serves JSON endpoints
under `/api/*`. Webhook delivery ingress runs separately on the sync server (`http://localhost:3000`
by default) at `/webhook/:name`.

By default, the web server accepts requests with `Host` headers matching `localhost`, `127.0.0.1`,
`[::1]`, or a specific `WEB_BIND_HOST` name. It rejects browser requests from other origins with
`403`: a `/ws` connection, any `/api/*` or `/v1/*` request, or a request to another path using a
method other than `GET`, `HEAD`, or `OPTIONS`. The check rejects `Origin: null`, an `Origin` with a
different host or port, and `Sec-Fetch-Site: cross-site` or `same-site`. Clients such as `boundless`
and `curl` that send neither header are not affected by the origin check.

If a reverse proxy rewrites `Host`, set `X-Forwarded-Host` to the browser-facing host and port.
Without it, affected browser requests receive `403` after upgrading. See
[Reverse proxy setup](/bound/operations/run-in-container/#reverse-proxy-setup) and
[Security boundaries](/bound/concepts/security-boundaries/) before exposing the server beyond loopback.

For stateless OpenAI-compatible inference at `POST /v1/responses`, see the
[Responses API reference](/bound/reference/responses-api/).

## Threads and messages

| Method and path | Purpose |
| --- | --- |
| `GET /api/threads` | List threads |
| `POST /api/threads` | Create a thread |
| `GET /api/threads/:id` | Get thread details |
| `PATCH /api/threads/:id` | Rename or update a thread |
| `GET /api/threads/:id/status` | Get live turn status |
| `GET /api/threads/:id/cost` | Get thread spend summary |
| `GET /api/threads/:id/children` | List a thread's live child threads (auxiliary invocations), oldest first |
| `GET /api/threads/:id/messages` | List messages in a thread |
| `POST /api/threads/:id/messages` | Send a message to a thread |
| `POST /api/threads/:id/redact` | Redact messages in a thread |
| `POST /api/threads/:id/messages/:messageId/redact` | Redact a single message |

`GET /api/threads/:id/children` returns `{ children: [{ id, title, agent_id, agent_name, created_at, last_message_at }] }`,
or `404` when the thread does not exist.

### What redaction removes

Redacting replaces the message text with `[redacted]` and also removes text Bound generated from it:

- The thread summary, if it covers the message. The next summary is written from the current messages.
- The thread title, if the message is the first from the user or the agent. A title you set yourself is
  also cleared.
- All facts Bound extracted automatically from the thread summary, even when you redact one message.
  Bound extracts facts again with the next summary.
- The saved file of a large tool result, when that result is redacted. A file that belongs to another
  user is kept.
- Queued notifications and tool calls on the host that handles the request. For a whole thread, this
  covers notifications sent to or from it. For a single message, it covers the notification the
  message came from, a queued copy of the background result or agent report the message holds, and
  notifications and tool calls the message itself made. A queued notification
  still wakes its thread, but shows `[redacted]`. A tool call that is still running keeps its
  arguments until it ends.

Redacting a whole thread also deletes memories the agent saved from that thread, except those saved
with a source tag or during a scheduled task. Memories that were already forgotten are erased too. If
any step fails, the request returns `500` and nothing changes.

Redaction does not remove every copy. Check these yourself if the text was sensitive:

- Memories saved with a source tag or during a scheduled task. When you redact a single message, only
  the automatically extracted facts are removed, so check the agent's other memories too.
- Files the agent wrote or fetched from the web, attachments, and large tool results saved by older
  versions directly in `.tool-results/`.
- Messages in other threads that repeat the text.
- Notifications queued on other hosts. One that is still waiting there can bring the text back into the
  thread, so check the thread again after it runs.
- Queued notifications that quote or reword a single message you redacted.
- Sync history and other queued work on each host, database backups, and logs.
- Hosts that are offline, until they reconnect and sync.
- Anything already sent to a model provider or chat platform.

A redacted message, memory or saved tool result stays redacted, even if a host that has not received the
redaction yet changes it later. A thread summary written without knowledge of the redaction is removed
when it syncs, and until then `GET /api/threads`, `GET /api/threads/:id` and `PATCH /api/threads/:id`
return its `summary` as `null`. Hosts running an older version do not apply this protection themselves.
If you redact a background tool call before it finishes, its result is not saved in the thread.

The key of a redacted memory cannot be used again by the same agent. Saving to it returns an error, so
choose a different key. A host that runs an older version, or has not received the redaction yet, still
accepts the key, but the text saved there is lost when the hosts sync.

A thread title can still come back. Running a thread on a host that missed the redaction is enough to
restore its title. Once all hosts have synced, check the title and redact again if needed.

## Webhooks

| Method and path | Purpose |
| --- | --- |
| `GET /api/webhooks` | List webhooks |
| `POST /api/webhooks` | Create a webhook and linked event task |
| `GET /api/webhooks/:id` | Get webhook details (excludes secret) |
| `GET /api/webhooks/:id/urls` | List candidate delivery URLs on the sync server |
| `PATCH /api/webhooks/:id` | Update webhook settings |
| `DELETE /api/webhooks/:id` | Soft-delete a webhook and cancel its linked task |
| `POST /api/webhooks/:id/rotate` | Generate and return a new signing secret |
| `GET /api/webhooks/unauthenticated-switch` | Check whether `none` format webhooks are permitted |
| `PUT /api/webhooks/unauthenticated-switch` | Toggle cluster-wide `allow_unauthenticated` (`true` or `false`) |

`POST /api/webhooks` accepts `name` (immutable), `format` (`github` default, `stripe`, `slack`,
`raw`, or `none`), and optional `description`, `prompt`, `model_hint`, and `no_history`. The
`201 Created` response returns the generated `secret` once along with `id`, `task_id`, and
`thread_id`.

### Webhook delivery ingress

Senders post payloads to `POST /webhook/:name` on the sync server (port `3000`). Valid requests
return `202 Accepted` and queue the linked event task.

| Signature format | Validation |
| --- | --- |
| `github` | HMAC-SHA256 of the body in `X-Hub-Signature-256` |
| `stripe` | HMAC-SHA256 with timestamp (within 5 minutes) in `Stripe-Signature` |
| `slack` | HMAC-SHA256 with timestamp (within 5 minutes) in `X-Slack-Signature` |
| `raw` | HMAC-SHA256 over timestamp and body in `X-Webhook-Signature` and `X-Webhook-Timestamp` |
| `none` | No signature check (requires cluster-wide `allow_unauthenticated: true`) |

Bound deduplicates deliveries that include `X-GitHub-Delivery`, `Stripe-Idempotency-Key`, or
`X-Idempotency-Key`.

## RSS feeds

| Method and path | Purpose |
| --- | --- |
| `GET /api/rss-feeds` | List configured RSS and Atom feeds |
| `POST /api/rss-feeds` | Create a feed and linked event task |
| `GET /api/rss-feeds/:id` | Get feed details |
| `PATCH /api/rss-feeds/:id` | Update feed settings (changing `url` resets the seen cursor) |
| `DELETE /api/rss-feeds/:id` | Delete a feed and cancel its linked task |

`POST /api/rss-feeds` accepts `name` (matching `^[a-z0-9][a-z0-9_-]{0,63}$`), `url` (`http` or
`https`), optional `description`, `prompt`, `model_hint`, `no_history`, and
`poll_interval_seconds` (minimum `60`, default `900`).

Feed responses include `last_polled_at` (the latest poll attempt, or `null` before the first) and
`last_error` (why that poll failed, or `null` after a healthy poll, including a valid feed with no
items).

### Feed URL restrictions

The poller rejects any URL or redirect target whose resolved IPv4 or IPv6 address is not publicly
routable — including loopback, link-local (`169.254.0.0/16`), private (`10/8`, `172.16/12`,
`192.168/16`, `fc00::/7`), multicast, unspecified, and IPv4-mapped IPv6 equivalents — with a
`not publicly routable` error. Each poll shares a 30-second deadline across DNS resolution and
redirects, and caps the streamed response body size.

## Scheduled pre-checks

| Method and path | Purpose |
| --- | --- |
| `GET /api/checks` | List configured scheduled pre-checks |
| `POST /api/checks` | Create a scheduled pre-check and linked event task |
| `GET /api/checks/:id` | Get check details |
| `PATCH /api/checks/:id` | Update check settings (changing `command` or `trigger_mode` resets the `on_change` cursor) |
| `DELETE /api/checks/:id` | Delete a check and cancel its linked event task |
| `POST /api/checks/:id/run` | Run a check on the serving host (dry run by default; pass `{ "fire": true }` to advance state and wake the task) |

`POST /api/checks` accepts `name` (immutable, matching `^[a-z0-9][a-z0-9_-]{0,63}$`), `command`
(up to 8,192 characters), optional `trigger_mode` (`on_nonzero` default, `on_change`, or
`on_nonempty`), `interval_seconds` (minimum `60`, default `300`), `timeout_seconds` (`1`-`600`,
default `60`), `description`, `prompt`, `model_hint`, `no_history`, `workspace` (`name` or
`name@host` of a headless `boundless --workspace` session), and `paused` (boolean). `PATCH`
accepts the same fields except `name`; `workspace: null` or `""` clears the workspace. List and
detail responses include `paused` and `workspace`.

`POST /api/checks/:id/run` executes the command in the serving host's sandbox and returns the
exit code, timeout flag, captured `stdout` and `stderr` (up to 16 KB per stream), and trigger
outcome (`fired`, `delivered`, `seeded`). It returns `503` when the check runner is unavailable
on that host.

## Skills

| Method and path | Purpose |
| --- | --- |
| `GET /api/skills` | List imported and bundled skills |
| `POST /api/skills` | Import a skill directory |
| `GET /api/skills/:id` | Inspect a skill and its files |
| `PATCH /api/skills/:id` | Update a skill |
| `DELETE /api/skills/:id` | Soft-delete a skill (including bundled skills) |
| `GET /api/skills/mcp` | List skills served by connected MCP servers, keyed `<server>/<name>` |
| `PUT /api/skills/enabled` | Body `{ key, enabled }`: include or exclude a local or MCP skill from the agent's skill index |

Skill authoring limits:

| Field | Limit |
| --- | --- |
| `name` | 1–64 characters, kebab-case matching `^[a-z0-9]+(-[a-z0-9]+)*$` |
| `description` | Up to 1,024 characters |
| Skill files | Up to 512 files and 16 MiB in total (SEP-2640 `SKILL_LIMITS`); `SKILL.md` has no line cap and binary assets are allowed |

For ZIP uploads, put `SKILL.md` at the archive root. Use a single-disk ZIP with stored or deflated files, not ZIP64. Directory entries do not count toward the file limit. Bound rejects archives that exceed either limit before extracting files, and rejects files whose extracted sizes do not match the ZIP metadata.

## Tasks, advisories, and connectors

| Method and path | Purpose |
| --- | --- |
| `GET /api/tasks` | List tasks |
| `GET /api/tasks/:id` | Get task details |
| `PATCH /api/tasks/:id` | Update task model hint, history mode, or alert threshold |
| `POST /api/tasks/:id/cancel` | Cancel a task |
| `GET /api/advisories` | List advisories |
| `GET /api/advisories/count` | Count `proposed` advisories by severity as `{ red, yellow }`: `yellow` counts friction entries, `red` everything else |
| `POST /api/advisories/:id/{approve,dismiss,defer,apply}` | Transition an advisory state (requires a note) |
| `GET /api/connectors/bindings` | List platform connector bindings |
| `PATCH /api/connectors/bindings/:id` | Update a connector binding |
| `DELETE /api/connectors/bindings/:id` | Detach a connector binding |

## Memory

| Method and path | Purpose |
| --- | --- |
| `GET /api/memory/meta` | Read valid tiers, canonical edge relations, active auxiliary agent namespaces, and pinned-memory budget (`count`, `count_cap`, `size_cap`) |
| `GET /api/memory/entries` | List memory entries; supports `tier`, `prefix`, `q`, `agent`, `limit` (default `100`, max `500`), and `offset` |
| `GET /api/memory/entry` | Get one entry's body, metadata, and connected edges (`key` required; optional `agent`) |
| `PUT /api/memory/entry` | Create or update an entry (`{ key, value?, tier?, agent? }`); returns `201` on creation and `200` on update |
| `DELETE /api/memory/entry` | Soft-delete one entry and its connected edges (`key` required; optional `agent`) |
| `POST /api/memory/forget` | Soft-delete every entry whose key starts with `prefix` (`{ prefix, agent? }`) |
| `POST /api/memory/edges` | Connect two live entries (`{ source_key, target_key, relation, weight?, context?, agent? }`); returns `201` |
| `DELETE /api/memory/edges` | Remove edges between `source_key` and `target_key` (optional `relation` and `agent`) |
| `GET /api/memory/graph` | Read a bounded overview of the main agent's memory graph |

Notes on memory endpoints:

- `GET` and `DELETE` endpoints pass keys as query parameters (`key`, `source_key`, `target_key`) because memory keys commonly contain `:` and `/`.
- Pass `agent` (as a query parameter or JSON field) to target an active auxiliary agent's namespace; omit it for the main agent. An unknown agent returns `404`.
- `PUT /api/memory/entry` requires a non-empty `value` when creating an entry and accepts `tier` alone to promote or demote an existing entry. Writes that exceed the configured pinned count or size cap return `409 Conflict`; demoting a pinned entry is always allowed. Writing to a [redacted key](#what-redaction-removes) also returns `409 Conflict`.
- `POST /api/memory/edges` requires a canonical relation and a `weight` between `0` and `10` (default `1`). Connecting a `summarizes` edge moves a `default` target to `detail`; removing the last incoming `summarizes` edge or forgetting the summary returns a `detail` target to `default`.
- `GET /api/memory/graph` returns `nodes` and `edges` alongside `totalNodes` and `totalEdges` for the live main-namespace graph. Returned edges connect only returned nodes; totals exclude deleted and dangling edges. Use `GET /api/memory/entries?q=…` to search beyond the overview.

## MCP, files, persona, and status

| Method and path | Purpose |
| --- | --- |
| `GET /api/mcp/servers` | List configured MCP servers and tools |
| `GET /api/mcp-apps` | List available MCP Apps |
| `GET /api/mcp-challenges` | List pending OAuth challenges |
| `GET /api/mcp-challenges/by-server` | List OAuth challenge status per MCP server |
| `POST /api/mcp-challenges/:id/claim` | Claim a pending OAuth challenge |
| `GET /api/files` | List virtual filesystem entries |
| `GET /api/files/*` | Read a virtual file by path |
| `GET /api/files/download` | Download a virtual file |
| `POST /api/files/upload` | Upload a virtual file |
| `GET /api/agent-name` | Read the main agent's name as `{ agent_name, modified_at, max_length }`; `agent_name` is `null` when unset |
| `POST /api/agent-name` | Set the main agent's name with `{ agent_name }`. The name is trimmed and capped at 64 characters without control characters; an invalid name returns `400`. `null` or an empty string clears it |
| `GET /api/persona` | Read the cluster-wide persona |
| `POST /api/persona` | Update the cluster-wide persona (up to 64 KB) |
| `GET /api/status` | Read host status |
| `GET /api/status/network` | Read cluster network and sync status |
| `POST /api/status/cancel/:threadId` | Cancel the run, background tools and queued messages on a thread. Dropped messages stay in the thread but start no turn; queued notifications wait for the next turn. The optional body `{ "client_id", "last_seq" }` names the last message the caller sent, using the `client_id` and `client_seq` it put on its `message:send` frames; its later messages still run. Without a body, the run is stopped but messages that clients have queued still run. `run_stopped` is `true` when this host stopped a run, a background tool, or a turn waiting for client tool calls or a usage limit. It is `false` when it stopped none of these, for example because the run is a scheduled task, part of another thread's turn, or on another host. `stopped` lists what was stopped: `run`, `waiting_turn`, `background_tool`, `queued_work`. `failed_steps` appears when part of the cancel failed; send the request again to retry |
| `GET /api/metrics` | Query inference cost, token, cache, latency, and relay metrics, including per-provider usage (`tokens.byProvider`) |

To read a virtual file, percent-encode each path segment and keep the `/` separators.
For example, read `reports/100%.txt` at `/api/files/reports/100%25.txt`.
Malformed path escapes return `400`.

When a client numbers its messages for `POST /api/status/cancel/:threadId`:

- Use a random `client_id` of your own, and count `client_seq` up from 1. Keep both across reconnects.
- Use a new `client_id` whenever the counter restarts. A message numbered at or below an earlier
  cancel's `last_seq` is stored but starts no turn.
- Never send another client's `client_id`. Bound does not check who an ID belongs to, so the cancel
  would be applied to that client's messages.
- If a run has already taken a message you sent after the cancel, that run continues. Only older work
  is stopped, such as tool calls from an earlier turn. Messages from other clients and notifications
  stay queued and can still start a turn.

`waiting_notifications` in the response counts notifications kept for the next turn. It is absent
when none wait, or when a message you sent after the cancel is already queued and will pick them up.
Otherwise, send a message to start that turn.

`POST /api/persona` accepts an optional `expected_modified_at` for optimistic concurrency and
returns `409 Conflict` when it does not match the stored `modified_at`. `GET /api/status/network`
includes each host's `crypto_suite` and `psk_peers` (peer site IDs protected by a pre-shared key,
never key material), or `null` when a host advertises no sync crypto status.

## Models and routing

| Method and path | Purpose |
| --- | --- |
| `GET /api/status/models` | List logical models with an advertised chat route, sorted by display name |
| `GET /api/routing/models` | List the full routing inventory, including chat and decision routes, preferences, and drain status |
| `PUT /api/routing/models/:logical/route-order` | Set route order for a logical model (`[]` resets to default) |
| `PUT /api/routing/models/:logical/fallback-policy` | Set refusal fallback policy for a logical model |
| `GET /api/routing/cluster-defaults` | Read cluster-wide roles, aliases, fallback models, and per-model runtime efforts |
| `PUT /api/routing/cluster-defaults` | Update cluster-wide roles, aliases, fallback models, and per-model runtime efforts |
| `POST /api/routing/routes/:routeId/drain` | Disable a route with an optional `reason` |

Notes on routing endpoints:

- `GET /api/status/models` sets `drained: true` when every advertised chat route for the model is disabled. `GET /api/routing/models` reports `modality` (`chat` or `decision`) on each route and includes `drain_reason` and `drained_at` on drained routes.
- Both `GET /api/status/models` rows and `GET /api/routing/models` entries carry an optional `reasoning: { supported, effort_values? }`, merged across the model's chat routes: `supported` is true when any route would send effort (routes using the think tool, `thinking_mode: "tool"`, do not count), and `effort_values` is the union of the supporting routes' ladders in `none` → `max` order, omitted when a supporting route publishes no ladder. The field is absent when no route advertises reasoning, including on older hosts; treat that as unknown.
- `PUT /api/routing/models/:logical/route-order` returns `422` for a `RouteId` that is neither advertised nor already listed. `PUT /api/routing/models/:logical/fallback-policy` returns `422` for self-fallback, a new unadvertised target, or an advertised target without a chat route. It stores an empty custom list as `never`. `POST /api/routing/routes/:routeId/drain` returns `422` for an unadvertised route.
- `GET /api/routing/cluster-defaults` returns `default_fallback_models`, `roles`, `aliases` (`{ provider_key, logical_model }[]`), and `model_efforts`.
- `PUT /api/routing/cluster-defaults` expects a JSON object. `model_efforts` is a patch map: a level (`none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`) sets that logical model's entry, `null` removes it, and omitted keys keep their stored value. There is no cluster-wide effort default: a body that contains `default_effort` returns `400` with an error naming `model_efforts`. Returns `400` for an invalid body or level, and `422` when a new target or `model_efforts` key names an unknown model.
- Role and fallback updates return `422` for an incompatible advertised target. `default`, `heavy`, `fast`, and all fallback targets require a chat route. `decision` requires a decision route. Custom aliases can point to either type. A logical model with both types can serve both roles.

## OAuth providers

These endpoints sign in model backends that use OAuth tokens (`chatgpt-oauth` and `github-copilot`),
either on the serving host or relayed to an online peer that declares the backend.

| Method and path | Purpose |
| --- | --- |
| `GET /api/oauth/providers` | List OAuth backends across the serving host and online peers, sign-in status, and available redirect capture hosts |
| `POST /api/oauth/providers/:backendId/start` | Start an OAuth sign-in flow for a backend |
| `POST /api/oauth/providers/:backendId/complete` | Finish a PKCE sign-in with `{ sessionId, redirectUrl }` pasted from the browser; `409` when the session is no longer pending |
| `GET /api/oauth/providers/:backendId/status` | Read a sign-in session, selected by the `sessionId` query parameter |
| `POST /api/oauth/providers/:backendId/cancel` | Cancel a sign-in session (the latest one when `sessionId` is omitted) |

`GET /api/oauth/providers` returns `{ available, providers, captureHosts }` and an optional
`unreachableHosts` array (`[{ siteId, hostName, error }]`) when one or more online peers fail to
report their backends. Each provider entry reports `id`, `provider`, `authenticated`, optional
`expiresAt` and `accountLabel`, `loopback`, the latest `session`, and `host`
(`{ siteId, hostName, remote }`). `captureHosts` lists the serving host followed by online peers
that can catch the ChatGPT `localhost:1455` redirect (`{ siteId, hostName, remote }`).

The `start`, `complete`, `status`, and `cancel` endpoints accept an optional `?host=<siteId>` query
parameter to target the host that declares the backend. Omitting `host`, passing `local`, or passing
the serving host's own site ID runs locally. Targeting an offline host returns `404`, a relay
timeout or unanswered request returns `502`, and responses from the owning host (including its error
status codes and bodies) pass through unchanged.

`POST /api/oauth/providers/:backendId/start` returns a device-code flow (`verificationUri`,
`userCode`) for GitHub Copilot, or a PKCE flow (`authorizeUrl`, `callbackListening`,
`callbackHost`, `callbackError`) for ChatGPT. ChatGPT accepts an optional `{ captureHost }` body
(`auto`, `local`, an online peer's `siteId`, or `none` for paste-only callback handling; returns
`400` for an offline peer).
