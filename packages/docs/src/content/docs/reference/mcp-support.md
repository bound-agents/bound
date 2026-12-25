---
title: MCP feature support
description: Reference matrix of Model Context Protocol features supported by the Bound server and the boundless terminal client.
---

This reference lists Model Context Protocol (MCP) feature support across Bound's two MCP client surfaces: the Bound server (host-local `mcp.json` and cluster-registered remote `http` servers) and the `boundless` terminal client (`~/.bound/less/mcp.json` and ACP-supplied servers). For setup instructions, see [Connect MCP servers](/bound/integrations/mcp-servers/) and the [`mcp.json` configuration reference](/bound/reference/configuration/#mcpjs--mcpjson).

Status values in the tables below:

- **Supported:** Implemented and available for use.
- **Partial:** Implemented with documented limits or missing sub-features.
- **Not supported:** Not implemented on that surface.

## Transports and lifecycle

| Feature | Bound server | `boundless` client | Notes |
| --- | --- | --- | --- |
| stdio transport (`stdio`) | Supported | Supported | Configured with `command`, `args`, and optional `env` in host-local config. |
| BMS-jailed stdio (`bms`) | Supported | Not supported | Runs a stdio server inside the unkernel BMS guest from `/home/user/mcp-servers/<name>/`. Installed with `bms-mcp` in `bms_bash` and replicated as a cluster registration, or declared in host-local config. Starts on demand, parks after 10 idle minutes, restarts on next use, advertises `/home/user` as its root, and defaults to no guest network. |
| Streamable HTTP transport (`http`) | Supported | Supported | Supports custom static `headers`. Available in host-local config and as cluster-registered remote servers on Bound. |
| Legacy HTTP+SSE transport (`sse`) | Not supported | Not supported | Streamed SSE responses inside Streamable HTTP work; standalone `sse` is rejected in `mcp.json` and skipped with a warning when supplied by an ACP editor. |
| Server info and instructions | Supported | Supported | Captures `name`, `title`, `version`, `description`, and `instructions` at `initialize` for command summaries, **Interchanges > MCP Servers** on Bound, and `/mcp` plus session context in `boundless`. |
| Configuration hot-reload | Supported | Supported | Cluster-registered remote servers reload automatically across hosts via sync. Local `mcp.json` changes apply via `boundctl config reload mcp` on Bound, or by reloading local config in `boundless`. |
| Cross-host cluster relay | Supported | Not supported | Tools, `/mcp` resources, and MCP Apps proxy calls relay transparently to the host that owns the server. |

## Authorization

| Feature | Bound server | `boundless` client | Notes |
| --- | --- | --- | --- |
| Static HTTP headers | Supported | Supported | Configured via `headers` on `http` servers. Local `mcp.json` headers stay host-local; cluster-registered servers store static headers in the [replicated encrypted credential store](/bound/concepts/security-boundaries/#replicated-credential-store). |
| OAuth 2.1 Authorization Code + PKCE | Supported | Supported | Enabled with `auth: { "type": "oauth" }` in `mcp.json` or discovered automatically for cluster-registered `http` servers and `boundless` local/ACP `http` servers. Local tokens stay host-local (`config/mcp-auth.json` on Bound, `~/.bound/less/mcp-auth.json` in `boundless`); cluster-registered servers store OAuth tokens in the replicated encrypted credential store. |
| Metadata discovery (RFC 9728 and RFC 8414) | Supported | Supported | Protected resource metadata and authorization server metadata are discovered live at authorization time. |
| Resource Indicators (RFC 8707) | Supported | Supported | Canonical resource URI is included in authorization and token requests. |
| Client registration | Supported | Supported | Supports pre-registered `client_id` (public or confidential), Client-ID Metadata Document HTTPS URLs, and Dynamic Client Registration (public clients only). Confidential `client_secret` values stay host-local for `mcp.json` / `boundless` servers and are stored in the replicated encrypted credential store for cluster-registered servers. |
| Automatic token refresh and revocation recovery | Supported | Supported | Expired tokens refresh automatically. Terminal rejections (`invalid_grant`, `invalid_client`, `unauthorized_client`) discard the stored grant and raise a new authorization challenge; transient failures preserve stored tokens. |
| Incremental scope step-up (`403 insufficient_scope`) | Supported | Supported | Widens the requested scope union while preserving previously granted scopes and re-prompts for authorization when needed. |
| Cross-host consent handoff | Supported | Not supported | Resolve pending challenges from any host via `bound login --challenge <id>`, `bound login --mcp <server>`, or the web UI consent card. |

## Tools

| Feature | Bound server | `boundless` client | Notes |
| --- | --- | --- | --- |
| List and call tools (`tools/list`, `tools/call`) | Supported | Supported | Bound exposes each server as a sandbox command (`<server> <subcommand>`); `boundless` exposes tools directly to the session. |
| Tool allowlists | Supported | Supported | Set per server with `allow_tools` (`allowTools` in `boundless`). |
| Per-call approval for `confirm` | Not supported | Supported | Bound refuses calls to listed tools, including MCP App calls. `boundless` asks before each call to a listed tool on its own servers: the terminal UI shows a prompt that accepts an answer once keys have stopped arriving for a moment (`Ctrl+Y` runs the call once, `n` or `Esc` refuses), and ACP editors receive a permission request with allow-once and reject-once options. Denial, cancellation, a closed connection, and a 5-minute timeout refuse the call; headless workspace sessions refuse it. |
| Tool list change notifications (`notifications/tools/list_changed`) | Supported | Supported | Refreshes cached tool definitions when a connected server notifies of changes. |
| Tool annotations | Supported | Supported | Captures `readOnlyHint`, `idempotentHint`, `destructiveHint`, `openWorldHint`, and `title`. Bound replicates hints in cluster capabilities; `boundless` surfaces them in `/mcp` and tool metadata. |
| Pagination (`tools/list` `nextCursor`) | Supported | Supported | Follows `nextCursor` across pages up to safety limits. |
| Output schemas (`outputSchema`) | Supported | Supported | Captures `outputSchema`, validates `structuredContent` against it, and logs or annotates mismatches without dropping the payload. |

### Tool result content types

| Content type | Bound server | `boundless` client | Notes |
| --- | --- | --- | --- |
| `text` | Supported | Supported | Passed through as text content. |
| `image` | Supported | Supported | Returned as inline image content for supported image media types (PNG, JPEG, GIF, WebP). |
| `resource` (embedded text) | Supported | Supported | Inlined as text content. |
| `resource` (embedded binary) | Supported | Partial | Image blobs return as images on both surfaces. Other binary blobs persist as document attachments on Bound and flatten to a text summary in `boundless`. |
| `resource_link` | Supported | Supported | Bound formats each link with its `/mcp/<server>/...` path for on-demand reads. `boundless` formats links with their URI, name, and description for follow-up reads via `boundless_mcp_resources`. |
| `structuredContent` | Supported | Supported | Returns `structuredContent` as JSON text alongside `content`. When a text block is already the payload's JSON serialization, it is not repeated. |
| `audio` | Supported | Supported | Persists base64 audio blobs as file attachments so the model receives a usable attachment reference or path. |

## Resources

| Feature | Bound server | `boundless` client | Notes |
| --- | --- | --- | --- |
| List and read resources (`resources/list`, `resources/read`) | Supported | Supported | Bound mounts every cluster server's resources read-only under `/mcp/<server>/<scheme>/<authority>/<path>`, accessible via `bms_read`, `bms_search`, and `bms_bash`. `boundless` lists and reads local/ACP server resources via `boundless_mcp_resources` and `/mcp`. |
| Pagination (`resources/list` `nextCursor`) | Supported | Supported | Follows `nextCursor` across pages up to safety limits. |
| Binary resources | Supported | Supported | PNG, JPEG, GIF, and WebP return as images; other binary blobs return as attachments or summaries. |
| Resource list change notifications (`notifications/resources/list_changed`) | Supported | Supported | Refreshes the resource inventory without a restart. |
| Resource subscriptions (`resources/subscribe`, `resources/unsubscribe`, `notifications/resources/updated`) | Supported | Supported | Subscribes to resource updates, invalidates caches on update notifications, unsubscribes removed resources, and releases subscriptions on disconnect. |
| Resource templates (`resources/templates/list`) | Supported | Supported | Lists templates (following `nextCursor`) and supports on-demand reads of expanded template URIs. |

## Prompts

| Feature | Bound server | `boundless` client | Notes |
| --- | --- | --- | --- |
| List and invoke prompts (`prompts/list`, `prompts/get`) | Supported | Supported | Exposed in the sandbox via `prompts` and `prompt <server>/<name>` on Bound, and via `boundless_mcp_prompts` and `/mcp` in `boundless`. |
| Prompt content types | Supported | Supported | Text blocks and embedded text resources pass through as text. Images, audio, and binary resources attach through the same pipeline as tool results. |
| Prompt list change notifications (`notifications/prompts/list_changed`) | Supported | Supported | Refreshes the server's prompt inventory without a restart. |
| Pagination (`prompts/list` `nextCursor`) | Supported | Supported | Follows `nextCursor` across pages up to safety limits. |

## Client features (server-initiated requests)

Bound supports MCP Roots and Elicitation on both Bound server and `boundless`. Sampling is not yet implemented.

| Feature | Bound server | `boundless` client | Notes |
| --- | --- | --- | --- |
| Roots (`roots/list`, `notifications/roots/list_changed`) | Supported | Supported | `boundless` advertises the attached working directory and configured workspace roots and notifies on root changes. Bound server advertises configured per-server `roots` and notifies on reload. |
| Sampling (`sampling/createMessage`) | Not supported | Not supported | Servers cannot request model completions through Bound. |
| Elicitation (`elicitation/create`) | Supported | Supported | Renders form-mode (JSON Schema) and URL-mode elicitation prompts in the web UI (`McpElicitationCard`) and `boundless` TUI (`ElicitationPrompt`), declining cleanly in non-interactive or headless sessions. |

## Extensions and utilities

| Feature | Bound server | `boundless` client | Notes |
| --- | --- | --- | --- |
| MCP Apps (`io.modelcontextprotocol/ui`) | Supported | Not supported | Bound records tool UI bindings and renders interactive app UIs in the web UI over Bound's same-origin proxy in a sandboxed iframe (inline and fullscreen modes, theme variables, CSP, `ui/open-link`, `ui/message`, and `ui/update-model-context`) for `http`, `stdio`, `bms`, and built-in servers. Bound ships a built-in document viewer app (`bound-documents`) and a built-in visualizer app (`bound-visualizer`) for inline diagrams, charts, and widgets. |
| Events (`io.modelcontextprotocol/events`) | Supported | Not supported | Implemented for both built-in platform connectors and external `mcp.json` / cluster-registered servers via `events/list`, push `events/stream`, and cursor-backed `events/poll`, wired through `connector` and `connector_handles` with leader-elected activation. |
| Logging (`logging/setLevel`, `notifications/message`) | Supported | Supported | Forwards server log notifications into Bound's structured logger and configures per-server `log_level` when advertised. |
| Argument completions (`completion/complete`) | Supported | Not supported | Run `complete <server> --prompt <name> --argument <arg> [--value <prefix>]` or `complete <server> --template <uriTemplate> --argument <variable>` in the sandbox. Extra `--<name> <value>` flags pass already-filled arguments as context. Requires a server that advertises `capabilities.completions`; local to the host that owns the server. |
| Progress notifications (`notifications/progress`) | Supported | Supported | Attaches `_meta.progressToken` to MCP tool calls and forwards `notifications/progress` updates to live tool-call UIs. |
| Request cancellation (`notifications/cancelled`) | Supported | Supported | Propagates `AbortSignal` from turn aborts and timeouts to upstream `callTool`, `readResource`, and `getPrompt` requests so the SDK emits `notifications/cancelled`. |
| Tasks (`io.modelcontextprotocol/tasks`) | Supported | Supported | Tools that declare `execution.taskSupport` run as MCP tasks on servers that advertise task execution; other tools use ordinary `tools/call`. Task status changes appear as live tool-call status, and aborting the call sends `tasks/cancel`. A task still running when its connection closes is recorded as detached. On Bound, run `<server> --tasks` to list recorded tasks, `<server> --task-resume <id>` to wait for a task's result, or `<server> --task-cancel <id>` to cancel it; references replicate through `cluster_config`, but resume and cancel run on the host that owns the server. In `boundless`, the `boundless_mcp_tasks` tool lists, resumes, and cancels tasks recorded in `~/.bound/less/mcp-tasks.json`. |
| Skills (`io.modelcontextprotocol/skills`) | Supported | Not supported | Discovers remote MCP skills via `SkillsClient` (SEP-2640), publishes catalogs into cluster capabilities, surfaces them in `skill list` / `skill read` / `skill activate` under non-overlapping `.mcp` snapshot roots, and supports per-skill index exclusion toggles. |

## Related pages

- [Connect MCP servers](/bound/integrations/mcp-servers/)
- [`mcp.json` configuration reference](/bound/reference/configuration/#mcpjs--mcpjson)
- [boundless client reference](/bound/reference/boundless/)
