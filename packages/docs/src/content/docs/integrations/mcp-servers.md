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

Add an `mcp` section to `config/config.json` (or `config/config.js`) in your Bound configuration
directory (see the [`mcp` section reference](/bound/reference/configuration/#mcpjs--mcpjson)).
Standalone `mcp.json` and `mcp.js` files are deprecated; run `boundctl config consolidate --write`
to fold legacy files into one unified config file. The vendor packages, endpoints, and tool names
below are illustrative and can change between versions. Check the vendor's current documentation
before using them.

### Local stdio

Add a `stdio` server to start a process on the Bound host:

```json
{
  "mcp": {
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
}
```

Replace the example token with the credential required by your server. `allow_tools` exposes
only the named tools, both to the agent and to an MCP App's tool list. Bound refuses calls to
tools listed in `confirm`, including in conversations and MCP Apps; the web UI does not show an
approval prompt yet. `boundless` asks before each call to a listed tool on its own servers.

In the `boundless` terminal UI, the approval card shows the server, tool, requesting thread, and
exact arguments. Press `Ctrl+Y` to run that one call, or `n` or `Esc` to refuse it. The card
accepts an answer only after keys have stopped arriving for a moment, so typing or a paste in
progress when it appears cannot answer it; any other key restarts the wait. Each queued call
waits again. In an ACP editor, the editor's permission prompt offers allow once and reject once;
no mode or remembered decision approves a listed tool.

### Remote HTTP

To connect an HTTP endpoint instead of starting a local process, set `transport` to `http`
and provide its URL. Add headers when the endpoint requires them:

```json
{
  "mcp": {
    "servers": [
      {
        "name": "tavily",
        "transport": "http",
        "url": "https://mcp.tavily.com/mcp",
        "headers": { "Authorization": "Bearer tvly-..." }
      }
    ]
  }
}
```

Use `stdio` with `command` and optional `args` and `env` for a process on the Bound host. Use
`http` with `url` and optional `headers` for a remote endpoint. To share a remote HTTP endpoint
across every host in a cluster without editing `config.json` on each host, see
[Register a remote server cluster-wide](#register-a-remote-server-cluster-wide). To run a server
inside Bound's sandbox guest instead of on the host, see
[Run a server jailed in the BMS guest](#run-a-server-jailed-in-the-bms-guest).

:::caution[Tool access]
An MCP tool runs with the access granted to its server process or remote endpoint. Expose
only the tools the agent needs with `allow_tools`. List tools in `confirm` to block calls
through Bound, or to require approval of each call in `boundless`. A host serving a peer's MCP App
cannot see that peer's private configuration. Upgrade the owner before relying on its
host-local tool restrictions for relayed App calls.
:::

## 2. Reload

Apply the change without restarting Bound:

```bash
boundctl config reload mcp
```

Restarting Bound applies the change too.

## 3. Verify

1. Open **Interchanges > MCP Servers**.
2. Find the configured server.
3. Confirm that it shows a connected status and the expected tools.

Expand a server to see each tool's call count across the cluster's history. Counts include calls
the agent makes through `bms_bash` (one per tool call, even when a single command runs several); a
help listing is not a call. Shell calls made before this release are not counted. Counts refresh each
time the server is expanded, not on the page's background poll. Each tool row also
has an on/off switch: turning a tool off hides it from the agent's listing and refuses calls to it
on every host, for both host-local servers and cluster-registered servers. Turning it back on
allowed tool, but it cannot expose a tool that `allow_tools` excludes.

For multi-host installations, see the [System model](/bound/concepts/system-model/).

## Manage long-running MCP tasks

When a server advertises MCP task execution, tools that declare task support run as tasks. The
agent sees task status changes while it waits, and a task still running when the connection
closes is kept as detached instead of being cancelled. Each server command accepts three
task flags in the sandbox:

```bash
<server> --tasks                 # list recorded tasks: task_id, tool, status, created_at
<server> --task-resume <task-id> # wait for a recorded task and print its result
<server> --task-cancel <task-id> # send tasks/cancel and drop the record
```

Task records replicate across the cluster, but resume and cancel run only on the host that owns
the server connection. In `boundless`, the `boundless_mcp_tasks` tool does the same for local
servers; see [Agent tools](/bound/reference/agent-tools/#boundless-client-tools).

## Run a server jailed in the BMS guest

A BMS-jailed server is a stdio MCP server that runs inside the same Linux guest `bms_bash`
uses, instead of on the Bound host. Its files live in the agent workspace under
`/home/user/mcp-servers/<name>/`, and its registration replicates cluster-wide, so every host can
run it without host config, host packages, or host filesystem access.

Install one from `bms_bash`:

```bash
bms-mcp install notes --command node --args '["server.js"]'
bms-mcp install fetcher --command python3 --args server.py --network allow --env LOG=info
bms-mcp list
bms-mcp inspect notes
bms-mcp remove notes
```

`install` creates `/home/user/mcp-servers/<name>/` when `--cwd` is omitted; an explicit `--cwd`
must already exist. Repeat `--args` and `--env` for multiple values, or pass a JSON array.
`--network` defaults to `deny`, which gives the server's guest loopback only. `allow_tools`,
`confirm`, and `log_level` work as in the `mcp` config section. `remove` deletes the registration and leaves
the server's files in the workspace.

For a cluster-registered BMS server, set the operator's tool policy with
`PUT /api/mcp/bms/:name/policy`. The JSON body replaces that name's operator policy. For example,
`{"allow_tools":["read","write"],"confirm":["write"]}` allows only those two tools and keeps `write`
in the confirmation list. Omit `allow_tools` for no operator allowlist; `[]` allows no tools.
Omit `confirm` to clear the operator's confirmation list. Send `{}` to clear both restrictions.

The policy follows the name even when no server is registered. A guest can narrow the allowlist or
add tools to the confirmation list, but it cannot remove the operator's restrictions. Bound treats
lists on older registrations that did not record their source as operator policy until you replace
that policy explicitly.

Hosts running v0.0.333 or earlier do not apply this policy and cannot see servers registered by
newer hosts. Upgrade every host that serves BMS MCP servers.

### Upload a server bundle

In **Interchanges > MCP Servers**, **Upload BMS bundle** installs a server from a `.zip` archive or
an `.mcpb` desktop-extension bundle. Bound unpacks it under `/home/user/mcp-servers/<name>/`,
replacing any files already there, and registers the server for the whole cluster.

- **Wrapper folder.** When every file sits under one top-level folder, Bound drops that folder, so
  `notes-1.2/server.js` lands at `/home/user/mcp-servers/notes/server.js`.
- **`manifest.json`.** A `manifest.json` at the bundle root fills in the name, command, arguments,
  environment, and runtimes. Bound reads the `.mcpb` form (`server.mcp_config`, or `server.type` plus
  `server.entry_point`) and a minimal `{ "command": ..., "args": [...], "env": {...} }` form.
  `${__dirname}` becomes the server's directory; Bound leaves other placeholders, such as
  `${user_config.*}`, in place and warns about them. Edit any field before uploading. A bundle
  without a manifest needs a name and a command.
- **Runtimes.** Use the **Runtimes** field for dependencies the command does not imply, such as
  `bun` when `sh` launches a script that invokes Bun. Enter a comma-separated list from `bun`,
  `node`, `uv`, `claude`, `opencode`, and `fx`. A manifest can declare `"runtimes": ["bun"]` at the
  root or in `server.mcp_config` (which takes precedence). Clear the field to remove those
  declarations without disabling inference from the command. Invalid declarations reject the upload.
- **Network.** Uploads default to `deny`. A manifest never grants network access; choose **Allow
  outbound network** in the form to opt in.
- **Replacing a server.** Uploading over an existing BMS server asks you to confirm the replacement.

Bound rejects archives larger than 25 MiB, archives that extract to more than 50 MiB or hold a file
larger than 10 MiB, archives with more than 5000 entries, and entries that are symlinks, special
files, encrypted, or paths that would escape the server directory. Names follow the same rules as
`bms-mcp install`, and reserved built-in names are refused.

The same upload is available as `POST /api/mcp/bms/bundle` (multipart fields `bundle`, `name`,
`command`, `args` and `runtimes` as JSON arrays, `env` as a JSON object, `network`, and
`replace=true`). Omit `runtimes` to use the manifest or send `[]` to clear its declaration.
`POST /api/mcp/bms/bundle/inspect` previews a bundle without installing it.

Bound connects a BMS-jailed server as soon as its registration reaches a host, in its own guest VM
booted from the host's `sandbox.distro` image. Once connected, its command appears in `bms_bash`.
The session stays warm while the agent uses it and closes after 10 minutes without requests; the
next tool call, resource read, or listing restarts it. A server that exits on its own also restarts
on its next use. A server that fails to start is retried with backoff (up to every 5 minutes).
Files the server writes under `/home/user` sync back to the workspace while it runs and when it
exits. The server sees `/home/user` as its MCP root.

Each server VM keeps its installed state (system packages and runtimes) on its own persistent disk
on the host, so a runtime is installed once per host and the server then boots with no download.
A server whose command is `bun`, `bunx`, `node`, `npm`, `npx`, `uv`, or `uvx` gets that runtime
automatically; declare others with `--runtimes`, for example `--runtimes bun,node`. Before the
first start on a host, Bound installs any missing runtime under the host's network policy, even
for a server set to `deny`, then starts the server under its own policy. Removing the server
deletes its disk. Install npm dependencies into the server's directory or bundle the server into
one file.

`bms-mcp inspect <name>` reports, for this host, the last start-up error, how the server program
last exited, and its last 20 stderr lines; `bms-mcp list` shows the last error next to a
disconnected server. Images a server's tools return reach vision-capable models as images.

In **Interchanges > MCP Servers**, a BMS-jailed server carries a **BMS** badge. Expand it to see
its command, working directory, network policy, environment variable names, and whether it is
running on this host, or to **Remove** it. The same data is available from `GET /api/mcp/bms` and
`GET /api/mcp/bms/:name`. A host-local `mcp` config server or a cluster-registered remote server with the
same name takes precedence.

A BMS-jailed server can also be declared in the `mcp` section of `config.json` (or `config.js`) with
`transport: "bms"`, `command`, and optional `args`, `cwd`, `env`, `network`, and `runtimes`; that
entry applies to its host only.

## Register a remote server cluster-wide

Register a remote HTTP MCP server in cluster state to connect it on every host automatically,
without editing `config.json` or reloading each host. Providing a name and URL works for both
Bound discovers OAuth automatically and raises the shared authorization prompt. Automatic
registration supports OAuth Client ID Metadata Documents (CIMD) and Dynamic Client Registration
(DCR), so servers that advertise CIMD instead of DCR work with only a name and URL. Static headers
and OAuth credentials are sealed in the
[replicated credential store](/bound/concepts/security-boundaries/#replicated-credential-store) and
never returned in API responses or listings.

If a host also defines a server with the same name in its local `mcp` config section, the
host-local configuration takes precedence on that host.

### From the web UI

1. Open **Interchanges > MCP Servers**.
2. Select **Add server**.
3. Enter **Name** and **URL**, then choose **Authentication**:
   - **Automatic (no auth or OAuth discovery)** for unauthenticated endpoints and standard OAuth
     2.1 servers.
   - **Static headers** to add write-only header name and value pairs.
   - **Custom OAuth client** for pre-registered or confidential OAuth clients that require
     explicit **Scopes**, **Client ID**, or write-only **Client secret**.
4. Optionally expand **Advanced tool controls** to set **Allowed tools** or **Tools needing
   confirmation**.
5. Select **Register**.

Select **Edit** on a registered server to update its URL, tool filters, or authentication. Leave
write-only secret fields blank to keep the stored credential. Select **Remove** to delete the
registration and its stored credentials across the cluster.

### From the CLI

Use [`boundctl mcp`](/bound/operations/cli/#manage-remote-mcp-servers) against a running daemon:

```bash
# Unauthenticated or standard OAuth 2.1 server (OAuth discovered automatically on 401)
boundctl mcp add docs --server-url https://mcp.example.com/mcp

# Static headers (read from standard input and sealed in the credential store)
printf '{"Authorization":"Bearer example-token"}' | \
  boundctl mcp add tavily --server-url https://mcp.tavily.com/mcp --headers-stdin

# Pre-registered or custom-scope OAuth 2.1 client
boundctl mcp add acme --server-url https://mcp.acme.com/mcp --oauth --scopes "read write"

# Inspect, update, or remove registrations
boundctl mcp list
boundctl mcp update acme --allow-tools "search,fetch"
boundctl mcp remove docs
```

Pass `--oauth`, `--scopes`, `--client-id`, or `--client-secret-stdin` only when a server requires
custom scopes or a pre-registered or confidential OAuth client.

## Authenticate with OAuth

For a host-local `http` server in `config.json` (or `config.js`) that requires OAuth 2.1, add an
`auth` block of `type: "oauth"` instead of static `headers` (cluster-registered servers discover
standard OAuth automatically from a name and URL):

```json
{
  "mcp": {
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
}
```

Omit `client_id` to register a public client automatically at consent time using CIMD (when
advertised) or DCR. Set `client_secret` on the owning host's config for a confidential client. See
the [`auth` block reference](/bound/reference/configuration/#mcpjs--mcpjson) for every field.

When a tool call reaches an unauthorized OAuth server, Bound raises a challenge and keeps the
thread usable. Resolve a challenge in any of three ways:

- Run `bound login --challenge <id>` using the challenge ID shown in `boundless` or the web UI.
- Run `bound login --mcp <server>` to authorize a server ahead of its first use.
- Click **Authorize** on the web UI consent card or under **Interchanges > MCP Servers** (when the
  web server is bound to loopback).

Each option opens your browser for consent through a running local daemon. For a host-local server
in `config.json` (or `config.js`), Bound stores the resulting token on the host that owns the server. For a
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
including servers configured on another host in the cluster. No extra `mcp` config fields are
required; if an OAuth-protected app server has no grant yet, run `bound login --mcp <server>` and
reload the app. See the [MCP Apps documentation](https://modelcontextprotocol.io/extensions/apps)
for server support.

When a server sets `allow_tools` or `confirm`, Bound checks every response the app receives from
that server and refuses any single response or stream event larger than 4 MiB.

### Built-in document viewer

Every host runs the built-in `bound-documents` MCP App server. It needs no `mcp` config and
appears in the MCP servers view with a **built-in** badge. Its `show_document` tool opens a file
from the agent's sandbox filesystem inline in the conversation, scrolls to a line range, and
highlights ranges. Ranges use the same `LINE:HASH` anchors that the sandbox `read` tool prints,
so the viewer still finds a line after earlier lines change. The viewer cannot open host files.

Long documents open one page at a time. The viewer header shows which lines are on screen, and
**Prev** and **Next** page through the rest. When the agent calls `show_document` again for a
file that is already open in the thread, the open viewer moves to the new scroll and highlight
targets instead of opening a second copy.

The name `bound-documents` is reserved. A `mcp.json` entry, cluster registration, or `bms-mcp
install` with that name is rejected with an error, so the agent cannot replace the viewer.

### Built-in visualizer

Every host also runs the built-in `bound-visualizer` MCP App server, with no `mcp` config. The
agent uses it to draw diagrams, charts, interactive widgets, UI mockups, and illustrations inline
in the conversation:

- `read_me` loads design guidelines for the kinds of widget the agent is about to draw
  (`diagram`, `chart`, `interactive`, `mockup`, `art`). The guidelines use the web UI's own
  colors and type, so widgets match the rest of the interface.
- `show_widget` renders an HTML or SVG fragment with a title. The widget draws itself while the
  agent is still writing it, and its scripts run once the fragment is complete.

Widgets can load code only from `cdnjs.cloudflare.com`, `esm.sh`, `cdn.jsdelivr.net`, and
`unpkg.com`. Every other external address is blocked, including API calls. When a widget holds an
SVG, its header shows **Copy SVG** and **Download SVG**; the exported file renders the same
outside Bound.

The name `bound-visualizer` is reserved the same way as `bound-documents`. Switch it off like any
other server if you do not want the agent drawing widgets.

## Switch a server on or off

Every server in the MCP servers view has an on/off switch at the top of its detail panel. This
includes `mcp.json`, cluster-registered, BMS-jailed, and built-in servers. Switching a server off
applies to the whole cluster: each host disconnects it, and its tools and apps become unavailable
to the agent. The server stays listed with an **off** badge, so you can switch it back on. The
switch does not change any config file. Removing a cluster-registered BMS server keeps its switch
and tool policy. If the same name is registered again, it stays off until you switch it back on.
For other server sources, removing the registration still lets Bound clear the switch.

While a host running v0.0.333 or earlier is in the cluster, switch BMS servers back on from an
upgraded host. Upgraded hosts ignore a switch-on made on an older host, and an older host can stop
honouring a BMS server's switch on that host alone. If an older host's clock runs ahead, a switch
it made before yours can reach the cluster after yours and override it; check the switch once every
host has synced, and flip it again from an upgraded host if it changed back. Start an upgraded host
before an older host removes and reinstalls a server registered from an older host: until an
upgraded host has loaded the original registration, that reinstall clears the server's switch and
tool limits.

## Related documentation

- [MCP feature support](/bound/reference/mcp-support/)
- [System model](/bound/concepts/system-model/)
- [Agent loop and work lifecycle](/bound/concepts/agent-system/)
- [Security boundaries](/bound/concepts/security-boundaries/)
