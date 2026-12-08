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
| Streamable HTTP transport (`http`) | Supported | Supported | Supports custom static `headers`. Available in host-local config and as cluster-registered remote servers on Bound. |
| Legacy HTTP+SSE transport (`sse`) | Not supported | Not supported | Streamed SSE responses inside Streamable HTTP work; standalone `sse` is rejected in `mcp.json` and skipped with a warning when supplied by an ACP editor. |
| Server info and instructions | Supported | Not supported | Bound captures `name`, `title`, `version`, `description`, and `instructions` at `initialize` for command summaries and **Connections > MCP Servers**. |
| Configuration hot-reload | Supported | Supported | Cluster-registered remote servers reload automatically across hosts via sync. Local `mcp.json` changes apply via `boundctl config reload mcp` on Bound, or by reloading local config in `boundless`. |
| Cross-host cluster relay | Supported | Not supported | Tools, `/mcp` resources, and MCP Apps proxy calls relay transparently to the host that owns the server. |

## Authorization

| Feature | Bound server | `boundless` client | Notes |
| --- | --- | --- | --- |
| Static HTTP headers | Supported | Supported | Configured via `headers` on `http` servers. Local `mcp.json` headers stay host-local; cluster-registered servers store static headers in the [replicated encrypted credential store](/bound/concepts/security-boundaries/#replicated-credential-store). |
| OAuth 2.1 Authorization Code + PKCE | Supported | Not supported | Enabled with `auth: { "type": "oauth" }` in `mcp.json` or discovered automatically for cluster-registered `http` servers. Local `mcp.json` tokens stay host-local in `config/mcp-auth.json`; cluster-registered servers store OAuth tokens in the replicated encrypted credential store. |
| Metadata discovery (RFC 9728 and RFC 8414) | Supported | Not supported | Protected resource metadata and authorization server metadata are discovered live at authorization time. |
| Resource Indicators (RFC 8707) | Supported | Not supported | Canonical resource URI is included in authorization and token requests. |
| Client registration | Supported | Not supported | Supports pre-registered `client_id` (public or confidential), Client-ID Metadata Document HTTPS URLs, and Dynamic Client Registration (public clients only). Confidential `client_secret` values stay host-local for `mcp.json` servers and are stored in the replicated encrypted credential store for cluster-registered servers. |
| Automatic token refresh and revocation recovery | Supported | Not supported | Expired tokens refresh automatically. Terminal rejections (`invalid_grant`, `invalid_client`, `unauthorized_client`) discard the stored grant and raise a new challenge; transient failures preserve stored tokens. |
| Incremental scope step-up (`403 insufficient_scope`) | Supported | Not supported | Widens the requested scope union while preserving previously granted scopes. |
| Cross-host consent handoff | Supported | Not supported | Resolve pending challenges from any host via `bound login --challenge <id>`, `bound login --mcp <server>`, or the web UI consent card. |

## Tools

| Feature | Bound server | `boundless` client | Notes |
| --- | --- | --- | --- |
| List and call tools (`tools/list`, `tools/call`) | Supported | Supported | Bound exposes each server as a sandbox command (`<server> <subcommand>`); `boundless` exposes tools directly to the session. |
| Tool allowlists and confirmation gates | Supported | Supported | Controlled per server with `allow_tools` (`allowTools` in `boundless`) and `confirm`. |
| Tool list change notifications (`notifications/tools/list_changed`) | Supported | Not supported | Bound refreshes its cached tool dispatch registry when a connected server notifies of changes. |
| Tool annotations | Supported | Not supported | Bound captures and replicates `readOnlyHint`, `idempotentHint`, `destructiveHint`, `openWorldHint`, and `title`. Hints appear in `<server> <tool> --help` and as chips under **Connections > MCP Servers**. |
| Pagination (`tools/list` `nextCursor`) | Supported | Supported | Follows `nextCursor` across pages up to safety limits. |
| Output schemas (`outputSchema`) | Supported | Not supported | Bound shows the schema in `<server> <tool> --help`, replicates it in cluster capabilities, and validates `structuredContent` against it. A mismatch is logged and annotated in the tool result; the payload is still delivered. |

### Tool result content types

| Content type | Bound server | `boundless` client | Notes |
| --- | --- | --- | --- |
| `text` | Supported | Supported | Passed through as text content. |
| `image` | Supported | Supported | Returned as inline image content for supported image media types (PNG, JPEG, GIF, WebP). |
| `resource` (embedded text) | Supported | Supported | Inlined as text content. |
| `resource` (embedded binary) | Supported | Partial | Image blobs return as images on both surfaces. Other binary blobs persist as document attachments on Bound and flatten to a text summary in `boundless`. |
| `resource_link` | Supported | Not supported | Bound formats each link with its `/mcp/<server>/...` path for on-demand reads. `boundless` renders an unsupported-type placeholder. |
| `structuredContent` | Supported | Not supported | Bound returns `structuredContent` as JSON text alongside `content`. When a text block is already the payload's JSON serialization, Bound does not repeat it. |
| `audio` | Supported | Supported | Persists base64 audio blobs as file attachments so the model receives a usable attachment reference or path. |

## Resources

| Feature | Bound server | `boundless` client | Notes |
| --- | --- | --- | --- |
| List and read resources (`resources/list`, `resources/read`) | Supported | Not supported | Bound mounts every cluster server's resources read-only under `/mcp/<server>/<scheme>/<authority>/<path>`, accessible via `bms_read`, `bms_search`, and `bms_bash`. |
| Pagination (`resources/list` `nextCursor`) | Supported | Not supported | Bound follows `nextCursor` across pages up to safety limits. |
| Binary resources | Supported | Not supported | PNG, JPEG, GIF, and WebP return as images from `bms_read`; raw bytes are readable through VFS and shell commands. |
| Resource list change notifications (`notifications/resources/list_changed`) | Supported | Not supported | Refreshes the `/mcp` inventory and republishes cluster capabilities without a restart. |
| Resource subscriptions (`resources/subscribe`, `resources/unsubscribe`, `notifications/resources/updated`) | Supported | Not supported | Bound subscribes automatically when a server advertises `capabilities.resources.subscribe` and invalidates its read cache on update notifications. It unsubscribes resources dropped from a refreshed listing and releases remaining subscriptions before a graceful disconnect. |
| Resource templates (`resources/templates/list`) | Supported | Not supported | Bound lists templates (following `nextCursor`), replicates them in cluster capabilities, and shows them in **Connections > MCP Servers** and via the `resource-templates` sandbox command. Expand a template's RFC 6570 variables and read the URI's `/mcp/<server>/...` path; the URI does not need to appear in `resources/list`. |

## Prompts

| Feature | Bound server | `boundless` client | Notes |
| --- | --- | --- | --- |
| List and invoke prompts (`prompts/list`, `prompts/get`) | Supported | Not supported | Exposed in the sandbox via `prompts` and `prompt <server>/<name>` and listed under **Connections > MCP Servers**. Local to the host that owns the server. |
| Prompt content types | Supported | Not supported | Text blocks and embedded text resources pass through as text. Images, audio, and binary resources attach through the same pipeline as tool results. |
| Prompt list change notifications (`notifications/prompts/list_changed`) | Supported | Not supported | Republishes the server's prompt inventory to cluster capabilities without a restart. |
| Pagination (`prompts/list` `nextCursor`) | Supported | Not supported | Follows `nextCursor` across pages up to safety limits. |

## Client features (server-initiated requests)

Bound supports MCP Roots on both Bound server and `boundless`. Sampling and Elicitation are not yet implemented.

| Feature | Bound server | `boundless` client | Notes |
| --- | --- | --- | --- |
| Roots (`roots/list`, `notifications/roots/list_changed`) | Supported | Supported | `boundless` advertises the attached working directory and configured workspace roots and notifies on root changes. Bound server advertises configured per-server `roots` and notifies on reload. |
| Sampling (`sampling/createMessage`) | Not supported | Not supported | Servers cannot request model completions through Bound. |
| Elicitation (`elicitation/create`) | Not supported | Not supported | Servers cannot prompt operators for structured input during a tool call. |

## Extensions and utilities

| Feature | Bound server | `boundless` client | Notes |
| --- | --- | --- | --- |
| MCP Apps (`io.modelcontextprotocol/ui`) | Supported | Not supported | Bound records tool UI bindings and renders interactive app UIs in the web UI over Bound's same-origin proxy in a sandboxed iframe (inline and fullscreen modes, theme variables, CSP, `ui/open-link`, `ui/message`, and `ui/update-model-context`) for both `http` and `stdio` servers. |
| Events (`io.modelcontextprotocol/events`) | Supported | Not supported | Implemented for both built-in platform connectors and external `mcp.json` / cluster-registered servers via `events/list`, push `events/stream`, and cursor-backed `events/poll`, wired through `connector` and `connector_handles` with leader-elected activation. |
| Logging (`logging/setLevel`, `notifications/message`) | Supported | Supported | Forwards server log notifications into Bound's structured logger and configures per-server `log_level` when advertised. |
| Argument completions (`completion/complete`) | Supported | Not supported | Run `complete <server> --prompt <name> --argument <arg> [--value <prefix>]` or `complete <server> --template <uriTemplate> --argument <variable>` in the sandbox. Extra `--<name> <value>` flags pass already-filled arguments as context. Requires a server that advertises `capabilities.completions`; local to the host that owns the server. |
| Progress notifications (`notifications/progress`) | Supported | Supported | Attaches `_meta.progressToken` to MCP tool calls and forwards `notifications/progress` updates to live tool-call UIs. |
| Request cancellation (`notifications/cancelled`) | Supported | Supported | Propagates `AbortSignal` from turn aborts and timeouts to upstream `callTool`, `readResource`, and `getPrompt` requests so the SDK emits `notifications/cancelled`. |
| Tasks (`tasks/*`) | Not supported | Not supported | Protocol-level asynchronous MCP tasks are unused. |

## Related pages

- [Connect MCP servers](/bound/integrations/mcp-servers/)
- [`mcp.json` configuration reference](/bound/reference/configuration/#mcpjs--mcpjson)
- [boundless client reference](/bound/reference/boundless/)
