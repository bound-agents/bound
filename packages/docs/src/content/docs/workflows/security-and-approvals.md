---
title: Control approvals, network egress, and access
description: Gate agent actions with advisories, restrict sandbox HTTP egress, map multi-user identities, and tighten tool and filesystem boundaries.
---

Use this guide to put operator controls around agent activity in Bound: require sign-off before sensitive work runs, restrict sandbox outbound HTTP access, map multi-user identities across interfaces, and narrow tool and filesystem permissions. For the full trust model across surfaces, see [Security and execution boundaries](/bound/concepts/security-boundaries/).

## Prerequisites

- A running Bound server with access to its configuration directory (`config/`).
- Access to the web UI for reviewing advisories.
- `boundctl` on your `PATH` for hot-reloading configuration.

## Gate sensitive work with advisories

An advisory can pause a workflow until an operator reviews and approves the plan. State changes in **Advisories** wake scheduled tasks subscribed to that advisory's events, so the agent can propose work, go idle, and resume only after sign-off.

### How the approval loop works

1. The agent creates an advisory with the `advisory` tool (`action: "create"`), placing the proposed change in `title`, `detail`, and `recommended_action`.
2. The agent schedules a continuation task with the `task` tool using `on_event: "advisory:approved:<id>"` and goes idle:

   ```json
   {
     "action": "schedule",
     "on_event": "advisory:approved:<advisory-id>",
     "task_description": "Apply the approved routing change and verify health."
   }
   ```

   Replace `<advisory-id>` with the ID returned when the advisory was created.
3. Open **Advisories** in the web UI and select the proposed entry to review its detail, impact, and recommended action.
4. Enter a rationale note and choose an outcome:
   - **Approve** moves a `proposed` or `deferred` advisory to `approved` and wakes any task waiting on `advisory:approved:<id>` or `advisory:resolved:<id>`.
   - **Defer** moves a `proposed` advisory to `deferred` until a later date and fires `advisory:deferred:<id>`.
   - **Dismiss** closes a `proposed` or `deferred` advisory as `dismissed` and fires `advisory:dismissed:<id>` (and `advisory:resolved:<id>`).
5. Once the continuation completes, mark the approved advisory `applied` with a closing note.

Every state transition requires a note so later reviewers can see why the decision was made. To handle both approvals and rejections in one workflow, subscribe a cleanup task to `advisory:resolved:<id>`. See [Advisories](/bound/interfaces/web-ui/#advisories) for the full list of advisory states, friction entries, and event triggers.

## Restrict sandbox HTTP egress

`network.json` (or `network.js`) sets the outbound HTTP policy for sandbox execution only. Bound's own model provider, sync, platform connector, and MCP clients remain unaffected.

1. Create or edit `network.json` in your Bound configuration directory:

   ```json
   {
     "allowedUrlPrefixes": [
       "https://api.github.com/",
       "https://status.example.com/"
     ],
     "allowedMethods": ["GET", "HEAD"],
     "transform": [
       {
         "url": "https://api.github.com/",
         "headers": {
           "Authorization": "Bearer ${GITHUB_READ_TOKEN}"
         }
       }
     ]
   }
   ```

   - `allowedUrlPrefixes` lists the URL prefixes the sandbox may fetch. Requests to any other URL are blocked.
   - `allowedMethods` lists the HTTP methods permitted for matching requests.
   - `transform` injects headers for matching URL prefixes so credentials stay in host environment variables rather than agent prompts or tool arguments.

   To share constants or build rules programmatically, write `network.js` instead; Bound selects `.js` over `.json` when both exist and expands `${ENV_VAR}` references in string values.

2. Reload the network policy without restarting Bound:

   ```bash
   boundctl config reload network
   ```

See the [`network.js` / `network.json` reference](/bound/reference/configuration/#networkjs--networkjson) for field details.

## Manage multi-user access and identity mapping

`allowlist.json` (or `allowlist.js`) defines who may interact with Bound and maps each Bound user to their handles on connected platforms.

1. Edit `allowlist.json` in your Bound configuration directory:

   ```json
   {
     "default_web_user": "alice",
     "users": {
       "alice": {
         "display_name": "Alice",
         "platforms": {
           "discord": "123456789012345678"
         }
       },
       "bob": {
         "display_name": "Bob",
         "platforms": {
           "discord": "234567890123456789"
         }
       }
     }
   }
   ```

   - `default_web_user` names the user ID assumed for unauthenticated web UI sessions and must match a key in `users`.
   - Each entry in `users` sets a `display_name` and an optional `platforms` map linking the Bound user to platform-specific IDs.

2. Restart Bound to apply the change:

   ```bash
   bound service restart
   ```

   If Bound is running in the foreground, stop it and run `bound start` again. Bound reads `allowlist` at startup.

### Isolation and platform filtering

- **Per-user thread isolation:** Each thread belongs to its creating user. Cross-thread tools (`introspect` and `notify`) check thread ownership and refuse delivery across different users, preventing one user's thread from injecting content or triggering inference in another user's thread.
- **Connector-local filtering:** Platform connectors enforce their own `allowed_users` list in `platforms.json` independently of `allowlist.json`. Configure both when adding a Discord user so the connector accepts their DMs and Bound maps them to the right identity.
- **Web UI network boundary:** The web server defaults to loopback and assumes trust in the local machine. Place an authenticated proxy in front of any remotely reachable web server.

See the [`allowlist.js` / `allowlist.json` reference](/bound/reference/configuration/#allowlistjs--allowlistjson) for schema details.

## Tighten tool and filesystem boundaries

Combine approval gates, network egress rules, and user mapping with per-tool and per-workspace controls:

- **MCP tool allowlists and confirmation:** In `mcp.json`, set `allow_tools` to expose only the tools the agent needs from each MCP server, and list sensitive actions in `confirm` to require operator approval before execution. See [Connect MCP servers](/bound/integrations/mcp-servers/).
- **Per-thread terminal sandbox overrides:** In the `boundless` terminal client, shell commands and host file writes stay confined to the working directory and temporary directories by default. Operators can inspect or temporarily loosen confinement for one thread with `/sandbox`, `/sandbox allow <path>`, `/sandbox off`, and `/sandbox on`; the agent cannot change its own confinement. See [Override the sandbox for one thread](/bound/interfaces/boundless/#override-the-sandbox-for-one-thread).

:::danger[Exposing Bound beyond loopback]
Loopback binding, user allowlists, sandbox egress filters, and tool confirmation each protect one layer. Review [Security and execution boundaries](/bound/concepts/security-boundaries/) before exposing the web server, webhooks, or MCP tools to untrusted networks or senders.
:::
