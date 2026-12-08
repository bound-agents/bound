---
title: Connect MCP servers
description: Connect a local or remote Model Context Protocol server and control its exposed tools.
---

Use this guide to connect one Model Context Protocol (MCP) server, limit the tools Bound
exposes, and verify the connection in the web UI.

## Prerequisites

- A running Bound installation
- A local MCP command or remote MCP endpoint
- Any credentials required by the MCP server

## 1. Add a server

Create or update `mcp.json` in your Bound configuration directory (see the
[configuration reference](/bound/reference/configuration/#mcpjs--mcpjson)). The
vendor packages, endpoints, and tool names below are illustrative and can change between
versions. Check the vendor's current documentation before using them.

### Local stdio

Add a `stdio` server to start a process on the Bound host:

```json
{
  "servers": [
    {
      "name": "github",
      "transport": "stdio",
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github"],
      "env": { "GITHUB_TOKEN": "ghp_..." },
      "allow_tools": ["create_issue", "get_issue", "list_issues"],
      "confirm": ["create_issue"]
    }
  ]
}
```

Replace the example token with the credential required by your server. `allow_tools` exposes
only the named tools. `confirm` requires approval for the selected exposed tools.

### Remote HTTP

To connect an HTTP endpoint instead of starting a local process, set `transport` to `http`
and provide its URL. Add headers when the endpoint requires them:

```json
{
  "servers": [
    {
      "name": "tavily",
      "transport": "http",
      "url": "https://mcp.tavily.com/mcp",
      "headers": { "Authorization": "Bearer tvly-..." }
    }
  ]
}
```

Use `stdio` with `command` and optional `args` and `env` for a process on the Bound host. Use
`http` with `url` and optional `headers` for a remote endpoint. To share a remote HTTP endpoint
across every host in a cluster without editing `mcp.json` on each host, see
[Register a remote server cluster-wide](#register-a-remote-server-cluster-wide).

:::caution[Tool access]
An MCP tool runs with the access granted to its server process or remote endpoint. Expose
only the tools the agent needs with `allow_tools`, and use `confirm` to require operator
approval for sensitive actions.
:::

## 2. Reload

Apply the change without restarting Bound:

```bash
boundctl config reload mcp
```

Restarting Bound applies the change too.

## 3. Verify

1. Open **Connections > MCP Servers**.
2. Find the configured server.
3. Confirm that it shows a connected status and the expected tools.

For multi-host installations, see the [System model](/bound/concepts/system-model/).

## Register a remote server cluster-wide

Register a remote HTTP MCP server in cluster state to connect it on every host automatically,
without editing `mcp.json` or reloading each host. Static headers and OAuth credentials are sealed
in the [replicated credential store](/bound/concepts/security-boundaries/#replicated-credential-store)
and never returned in API responses or listings.

If a host also defines a server with the same name in its local `mcp.json` or `mcp.js`, the
host-local configuration takes precedence on that host.

### From the web UI

1. Open **Connections > MCP Servers**.
2. Under **Cluster-registered servers**, select **Add server**.
3. Enter **Name** and **URL**, then choose **Authentication**:
   - **None** for an unauthenticated endpoint.
   - **Static headers** to paste a JSON object of header names to string values into
     **Headers (JSON, write-only)**.
   - **OAuth** to configure OAuth 2.1 with optional **Scopes**, **Client ID**, and write-only
     **Client secret** (requires **Client ID**).
4. Optionally limit exposure with **Allowed tools** or require approval with **Tools needing
   confirmation**.
5. Select **Register**.

Select **Edit** on a registered server to update its URL, tool filters, or authentication. Leave
write-only secret fields blank to keep the stored credential. Select **Remove** to delete the
registration and its stored credentials across the cluster.

### From the CLI

Use [`boundctl mcp`](/bound/operations/cli/#manage-remote-mcp-servers) against a running daemon:

```bash
# Unauthenticated remote server
boundctl mcp add docs --server-url https://mcp.example.com/mcp

# Static headers (read from standard input and sealed in the credential store)
printf '{"Authorization":"Bearer example-token"}' | \
  boundctl mcp add tavily --server-url https://mcp.tavily.com/mcp --headers-stdin

# OAuth 2.1 (shared grant stored in the credential store)
boundctl mcp add acme --server-url https://mcp.acme.com/mcp --oauth --scopes "read write"

# Inspect, update, or remove registrations
boundctl mcp list
boundctl mcp update acme --allow-tools "search,fetch"
boundctl mcp remove docs
```

For a confidential OAuth client, pass `--client-id` with `--client-secret-stdin` to seal the
client secret from standard input.

## Authenticate with OAuth

For an `http` server that requires OAuth 2.1, add an `auth` block of `type: "oauth"` instead of
static `headers`:

```json
{
  "servers": [
    {
      "name": "acme",
      "transport": "http",
      "url": "https://mcp.acme.com/mcp",
      "auth": {
        "type": "oauth",
        "scopes": ["read", "write"],
        "client_id": "your-registered-client-id"
      }
    }
  ]
}
```

Omit `client_id` to register a public client dynamically at consent time. Set `client_secret` on
the owning host's config for a confidential client. See the
[`auth` block reference](/bound/reference/configuration/#mcpjs--mcpjson) for every field.

When a tool call reaches an unauthorized OAuth server, Bound raises a challenge and keeps the
thread usable. Resolve a challenge in any of three ways:

- Run `bound login --challenge <id>` using the challenge ID shown in `boundless` or the web UI.
- Run `bound login --mcp <server>` to authorize a server ahead of its first use.
- Click **Authorize** on the web UI consent card or under **Connections > MCP Servers** (when the
  web server is bound to loopback).

Each option opens your browser for consent through a running local daemon. For a host-local server
in `mcp.json`, Bound stores the resulting token on the host that owns the server. For a
cluster-registered server, Bound seals the OAuth token bundle in the replicated credential store so
every host shares the grant and refreshes coordinate across the cluster. Once authorized, the
waiting thread resumes so the model can retry the call.

If the authorization server rejects a stored grant, for example after access is revoked, Bound
discards the rejected tokens and raises a new challenge for the server. Run
`bound login --mcp <server>` to authorize it again; the server reconnects without a restart.
Temporary failures such as network errors or rate limits keep the stored tokens.

## Read MCP resources

The agent sees every MCP server's resources as read-only files under `/mcp/<server>/`, including
servers configured on another host in the cluster. A resource URI maps to
`/mcp/<server>/<scheme>/<authority>/<path>`, with `_` filling an empty authority or final segment.
For example, `file:///guide/intro.md` on server `docs` appears at
`/mcp/docs/file/_/guide/intro.md`. The agent reads these files with the VFS tools `bms_read` and
`bms_search`, or with shell commands such as `ls`, `cat`, `grep`, and `find` run through
`bms_bash`. Writes to `/mcp` fail.

Binary resources behave like other binary files: `bms_read` returns PNG, JPEG, GIF, and WebP as
images and rejects other binary types. When a server sends `notifications/resources/list_changed`
or `notifications/resources/updated`, the listing or content changes without a restart.

## Use MCP Apps

Compatible `http` servers can render interactive UI inline for tool results in the web UI,
including servers configured on another host in the cluster. No extra `mcp.json` fields are
required; if an OAuth-protected app server has no grant yet, run `bound login --mcp <server>` and
reload the app. See the [MCP Apps documentation](https://modelcontextprotocol.io/extensions/apps)
for server support.

## Related documentation

- [MCP feature support](/bound/reference/mcp-support/)
- [System model](/bound/concepts/system-model/)
- [Agent loop and work lifecycle](/bound/concepts/agent-system/)
- [Security boundaries](/bound/concepts/security-boundaries/)
