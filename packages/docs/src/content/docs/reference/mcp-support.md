---
title: MCP feature support
description: Reference matrix of Model Context Protocol features supported by Bound, the web UI, and the boundless terminal client.
---

This reference lists Model Context Protocol (MCP) feature support across Bound's three MCP client surfaces: the Bound server (`mcp.json`), the web UI MCP Apps renderer, and the `boundless` terminal client (`~/.bound/less/mcp.json` and ACP-supplied servers). For setup instructions, see [Connect MCP servers](/bound/integrations/mcp-servers/) and the [`mcp.json` configuration reference](/bound/reference/configuration/#mcpjs--mcpjson).

Status values in the tables below:

- **Supported:** Implemented and available for use.
- **Partial:** Implemented with documented limits or missing sub-features.
- **Not supported:** Not implemented on that surface.

## Transports and lifecycle

| Feature | Bound server | Web UI (MCP Apps) | `boundless` client | Notes |
| --- | --- | --- | --- | --- |
| stdio transport (`stdio`) | Supported | Not supported | Supported | Configured with `command` and `args` (`boundless` also forwards `env`). |
| Streamable HTTP transport (`http`) | Supported | Supported | Supported | Supports custom static `headers`. The web UI connects through Bound's same-origin proxy so upstream URLs and credentials stay server-side. |
| Legacy HTTP+SSE transport (`sse`) | Not supported | Not supported | Not supported | Streamed SSE responses inside Streamable HTTP work; standalone `sse` is rejected in `mcp.json` and skipped with a warning when supplied by an ACP editor. |
| Server info and instructions | Supported | Not supported | Not supported | Bound captures `name`, `title`, `version`, `description`, and `instructions` at `initialize` for command summaries and **Connections > MCP Servers**. |
| Configuration hot-reload | Supported | Supported | Supported | Apply server changes with `boundctl config reload mcp` on Bound or by reloading local config in `boundless`. |
| Cross-host cluster relay | Supported | Supported | Not supported | Tools, `/mcp` resources, and MCP Apps proxy calls relay transparently to the host that owns the server. |

## Authorization

| Feature | Bound server | Web UI (MCP Apps) | `boundless` client | Notes |
| --- | --- | --- | --- | --- |
| Static HTTP headers | Supported | Supported | Supported | Configured via `headers` on `http` servers. |
| OAuth 2.1 Authorization Code + PKCE | Supported | Supported | Not supported | Enabled with `auth: { "type": "oauth" }` on `http` servers. Tokens stay on the owning host in `config/mcp-auth.json`. |
| Metadata discovery (RFC 9728 and RFC 8414) | Supported | Supported | Not supported | Protected resource metadata and authorization server metadata are discovered live at authorization time. |
| Resource Indicators (RFC 8707) | Supported | Supported | Not supported | Canonical resource URI is included in authorization and token requests. |
| Client registration | Supported | Supported | Not supported | Supports pre-registered `client_id` (public or confidential with host-local `client_secret`), Client-ID Metadata Document HTTPS URLs, and Dynamic Client Registration (public clients only). |
| Automatic token refresh and revocation recovery | Supported | Supported | Not supported | Expired tokens refresh automatically. Terminal rejections (`invalid_grant`, `invalid_client`, `unauthorized_client`) discard the stored grant and raise a new challenge; transient failures preserve stored tokens. |
| Incremental scope step-up (`403 insufficient_scope`) | Supported | Supported | Not supported | Widens the requested scope union while preserving previously granted scopes. |
| Cross-host consent handoff | Supported | Supported | Not supported | Resolve pending challenges from any host via `bound login --challenge <id>`, `bound login --mcp <server>`, or the web UI consent card. |

## Tools

| Feature | Bound server | `boundless` client | Notes |
| --- | --- | --- | --- |
| List and call tools (`tools/list`, `tools/call`) | Supported | Supported | Bound exposes each server as a sandbox command (`<server> <subcommand>`); `boundless` exposes tools directly to the session. |
| Tool allowlists and confirmation gates | Supported | Supported | Controlled per server with `allow_tools` (`allowTools` in `boundless`) and `confirm`. |
| Tool list change notifications (`notifications/tools/list_changed`) | Supported | Not supported | Bound refreshes its cached tool dispatch registry when a connected server notifies of changes. |
| Tool annotations | Partial | Not supported | Bound captures and replicates `readOnlyHint`, `idempotentHint`, and `destructiveHint`. `openWorldHint` and `title` are unused. |
| Pagination (`tools/list` `nextCursor`) | Not supported | Not supported | Only the first page of tools is read. |
| Output schemas (`outputSchema`) | Not supported | Not supported | Advertised output schemas are neither validated nor surfaced to the model. |

### Tool result content types

| Content type | Bound server | `boundless` client | Notes |
| --- | --- | --- | --- |
| `text` | Supported | Supported | Passed through as text content. |
| `image` | Supported | Supported | Returned as inline image content for supported image media types (PNG, JPEG, GIF, WebP). |
| `resource` (embedded text) | Supported | Supported | Inlined as text content. |
| `resource` (embedded binary) | Supported | Partial | Image blobs return as images on both surfaces. Other binary blobs persist as document attachments on Bound and flatten to a text summary in `boundless`. |
| `resource_link` | Supported | Not supported | Bound formats each link with its `/mcp/<server>/...` path for on-demand reads. `boundless` renders an unsupported-type placeholder. |
| `structuredContent` | Partial | Not supported | Bound serializes `structuredContent` as JSON text only when `content` contains no text or media blocks. |
| `audio` | Not supported | Not supported | Flattened to a text placeholder naming the media type. |

## Resources

| Feature | Bound server | `boundless` client | Notes |
| --- | --- | --- | --- |
| List and read resources (`resources/list`, `resources/read`) | Supported | Not supported | Bound mounts every cluster server's resources read-only under `/mcp/<server>/<scheme>/<authority>/<path>`, accessible via `bms_read`, `bms_search`, and `bms_bash`. |
| Pagination (`resources/list` `nextCursor`) | Supported | Not supported | Bound follows `nextCursor` across pages up to safety limits. |
| Binary resources | Supported | Not supported | PNG, JPEG, GIF, and WebP return as images from `bms_read`; raw bytes are readable through VFS and shell commands. |
| Resource list change notifications (`notifications/resources/list_changed`) | Supported | Not supported | Refreshes the `/mcp` inventory and republishes cluster capabilities without a restart. |
| Resource subscriptions (`resources/subscribe`, `notifications/resources/updated`) | Partial | Not supported | Bound subscribes automatically when a server advertises `capabilities.resources.subscribe` and invalidates its read cache on update notifications. `resources/unsubscribe` is unused. |
| Resource templates (`resources/templates/list`) | Not supported | Not supported | Parameterized URI templates are neither listed nor expanded. |

## Prompts

| Feature | Bound server | `boundless` client | Notes |
| --- | --- | --- | --- |
| List and invoke prompts (`prompts/list`, `prompts/get`) | Supported | Not supported | Exposed in the sandbox via `prompts` and `prompt <server>/<name>` and listed under **Connections > MCP Servers**. Local to the host that owns the server. |
| Prompt content types | Partial | Not supported | Text blocks and embedded text resources pass through; binary resources, images, and other content types flatten to placeholders. |
| Prompt list change notifications (`notifications/prompts/list_changed`) | Not supported | Not supported | Prompt inventories refresh on reconnect or config reload. |
| Pagination (`prompts/list` `nextCursor`) | Not supported | Not supported | Only the first page of prompts is read. |

## Client features (server-initiated requests)

Bound does not currently implement server-initiated MCP client capabilities on any surface.

| Feature | Bound server | `boundless` client | Notes |
| --- | --- | --- | --- |
| Roots (`roots/list`, `notifications/roots/list_changed`) | Not supported | Not supported | Workspace roots are not advertised to MCP servers. |
| Sampling (`sampling/createMessage`) | Not supported | Not supported | Servers cannot request model completions through Bound. |
| Elicitation (`elicitation/create`) | Not supported | Not supported | Servers cannot prompt operators for structured input during a tool call. |

## Extensions and utilities

| Feature | Bound server | Web UI (MCP Apps) | `boundless` client | Notes |
| --- | --- | --- | --- | --- |
| MCP Apps (`io.modelcontextprotocol/ui`) | Partial | Supported | Not supported | Bound records tool UI bindings; the web UI renders interactive app HTML in a sandboxed iframe with inline/fullscreen modes, theme variables, CSP, `ui/open-link`, `ui/message`, and `ui/update-model-context`. Available for `http` servers only. |
| Logging (`logging/setLevel`, `notifications/message`) | Not supported | Not supported | Not supported | Server log levels are not configured and server log notifications are ignored. |
| Argument completions (`completion/complete`) | Not supported | Not supported | Not supported | Autocomplete suggestions for prompt arguments and resource template variables are unused. |
| Progress notifications (`notifications/progress`) | Not supported | Not supported | Not supported | Progress tokens are not requested and progress notifications are ignored. |
| Request cancellation (`notifications/cancelled`) | Not supported | Not supported | Not supported | In-flight external MCP requests are not cancelled via protocol notifications. |
| Tasks (`tasks/*`) | Not supported | Not supported | Not supported | Protocol-level asynchronous MCP tasks are unused. |

## Related pages

- [Connect MCP servers](/bound/integrations/mcp-servers/)
- [`mcp.json` configuration reference](/bound/reference/configuration/#mcpjs--mcpjson)
- [boundless client reference](/bound/reference/boundless/)
