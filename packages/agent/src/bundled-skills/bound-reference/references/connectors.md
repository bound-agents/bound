# Connectors and Event Wakeups Reference

Bound wakes event-driven tasks through two paths:

1. **MCP event subscriptions (`connector` tool + `connector_handles`)** — in-process platform connectors (**Discord** and **Telegram** ship in `@bound/platforms`) and external MCP servers (`mcp` config or cluster-registered) that advertise the `io.modelcontextprotocol/events` extension.
2. **Operator-registered passive intakes (`webhooks`, `rss_feeds`, `checks`)** — inbound HTTP webhooks, polled RSS/Atom feeds, and scheduled zero-LLM sandbox pre-checks.

All four write passive intake rows into `durable_work`, emit `connector:event`, and deliver their payloads into the bound task's `<task-wakeup>` developer message.

## The `connector` tool

Registered as a `kind: "platform"` tool on threads when platform tooling is wired; its live schema lists the `list`, `channels`, `attach`, and `detach` actions. `detach` soft-deletes the handle and its backing task but preserves the conversation thread.

Each thread's `connector` tool acts as that thread's owner, under the same rule `notify` and `task` use. A subscription attached from an operator or system thread is system-owned. One attached from any other user's thread is owned by that user: its delivery thread and event task carry that user's id, so its deliveries get that user's `query` scope. `attach` and `detach` are refused when the calling thread has no live owner. Non-operator threads see only their own bindings in `channels`, and can detach only their own subscriptions; `detach` of a handle they cannot reach returns the same `not found` text as a missing handle. Operator and system threads see and detach all of them.

System-owned handle IDs are derived deterministically from `(server_name, event_name, event_args)`. A user-owned handle ID also folds in the owner, so several users can subscribe to the same event and arguments side by side, each with their own handle, task, and delivery thread, and no attach result names another user's handle. Re-attaching a subscription the caller already holds returns `"subscription already exists"` with the caller's own handle rather than duplicating it. Inspect live subscriptions directly with `query` (a non-operator sees only handles whose event task they own; a handle with no task or no recorded task owner counts as system-owned):

```sql
SELECT id, server_name, event_name, event_args, delivery_mode, cursor, task_id
FROM connector_handles WHERE deleted = 0;
```

## What `attach` creates

A successful `attach` performs four steps:

1. Inserts a **`threads`** row (`interface = "platform"`, `title = "<server>:<event>"`, history enabled), owned by the subscription owner.
2. Inserts a **`tasks`** row (`type = "event"`, `trigger_spec = "connector:event:<handleId>"`, `no_history = 0`, `owner_user_id` = the subscription owner) bound to that thread.
3. Inserts the **`connector_handles`** row linking `(server_name, event_name, event_args, delivery_mode)` to `task_id`.
4. **Activates** the subscription on the server's leader host. When the attaching host holds a local client for `server_name`, activation runs immediately and a permanent rejection (`InvalidParams`, `NotFound`, `Forbidden`, `Unsupported`) soft-deletes the new handle, task, and thread before returning an error. When attached from a non-leader host, the row replicates via `change_log` and `connector:handle_synced` activates it on the leader (rolling back handle and task there if rejected).

While a `connector_handles` row is live, `cancel` refuses its task and `archive` refuses its thread; call `connector` with `action="detach"` first.

## Tool and instruction scoping

Platform tool visibility (`resolvePlatformToolsForThread`) branches on whether the current thread is bound to a live connector handle (`thread → event task → connector_handles`):

- **Event-bound threads** receive the bound server's full tool set (including write tools such as `discord_send_message` or Telegram send tools) **plus** the `connector` tool. Remote platform tools discovered from fresh peers (`discoverRemoteTools`) relay `tools/call` over `durable_work`, so write tools work regardless of which host runs the loop.
- **All other threads** receive only read-only platform tools (`annotations.readOnlyHint === true`) plus `connector`. If you need to send a message on a platform from an unbound thread, either `notify` the event-bound thread that owns that channel or use a bound task rather than guessing write tool names.

Connectors can also publish server-level `instructions` (for example, platform markdown dialects and message-length limits). `getInstructionsForThread` injects those instructions only into threads bound to that connector when the server is registered on the loop host; treat them as authoritative for platform formatting and rate/size limits.

## Leader election and intake recovery

Active event streams and pollers for a platform run on a single host elected through `cluster_config['platform_leader:<platform>']` (and `mcp-events:<name>` for external MCP event servers). Standby hosts poll the leader's `hosts.modified_at` heartbeat and claim leadership once it exceeds `failover_threshold_ms` (default 5 minutes; values below 2.5 host heartbeats, i.e. 300000 ms, are raised to that floor); an active leader watches its seat and disconnects if replaced while asleep.

Accepted connector events land in host-local `durable_work` as `connector_intake` rows (7-day TTL) before `connector:event:<handleId>` fires, and cursors persist to `connector_handles.cursor`. Every host reconciles its own stale (> 15 min) unclaimed intake rows regardless of current leadership, re-emitting live bindings locally and dead-lettering orphaned ones (recoverable via `boundctl workspool` on the owning host).

## Webhooks, RSS feeds, and scheduled pre-checks

Operator-managed event sources share the same scheduler wakeup pipeline without using `connector` handles (managed instead via the Web UI, REST API, or `boundctl`):

- **Webhooks (`webhooks` table, `kind: "webhook_intake"`)** — `POST /webhook/:name` on the sync port (`3000`) validates signatures (`github`, `stripe`, `slack`, `raw`, or `none` when `cluster_config['webhooks_allow_unauthenticated'] = "true"`), deduplicates via delivery headers (`X-GitHub-Delivery`, `Stripe-Idempotency-Key`, `X-Idempotency-Key`), writes `webhook_intake`, and fires `connector:event` (`trigger_key: "webhook:<name>"`). (`webhooks.secret` is blocked in `query`.)
- **RSS / Atom feeds (`rss_feeds` table, `kind: "rss_intake"`)** — `RssPoller` (gated by `platform_leader:rss`) polls each feed on `poll_interval_seconds` (≥ 60s), tracks seen items in `rss_feeds.seen_guids` (first poll seeds without waking; URL change resets the cursor), and fires `connector:event` (`trigger_key: "rss:<name>"`) per new item.
- **Scheduled pre-checks (`checks` table, `kind: "check_intake"`)** — `CheckRunner` (gated by `platform_leader:check`) runs `command` inside the `unkernel` sandbox on `interval_seconds` (skipping `paused = 1` rows) with zero LLM spend, and fires `connector:event` (`trigger_key: "check:<name>"`) only when `trigger_mode` trips (`on_nonzero`, `on_nonempty`, or `on_change` against `last_output_hash`; first `on_change` run seeds without waking).

Live `webhooks` and `checks` rows protect their backing task from `cancel`, and live `webhooks`, `rss_feeds`, and `checks` rows protect their target thread from `archive`.

## When an event wakes you

1. **Read the `<task-wakeup>` message already in context** — the scheduler has already claimed and folded the `connector_intake`, `webhook_intake`, `rss_intake`, or `check_intake` payload(s) into it. Do not hunt `durable_work` for the current turn's payload.
2. **Follow connector instructions in context** for platform formatting, reply threading, and character caps.
3. **Use your scoped tools** — connector-bound threads already carry that server's write tools; webhook/RSS/check threads run with standard agent tools unless also bound.
