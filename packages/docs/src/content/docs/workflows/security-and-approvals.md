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

1. Ask the agent to propose a plan as an advisory and wait for approval before applying it:

   ```text
   Draft the routing change as an advisory and wait for approval before applying it and verifying health.
   ```

2. Open **Advisories** in the web UI and select the proposed entry to review its detail, impact, and recommended action.
3. Enter a rationale note and select an outcome:
   - **Approve** accepts the proposal and runs the agent's waiting continuation task automatically.
   - **Defer** postpones the proposal until a later date.
   - **Dismiss** closes the proposal without running the continuation.
4. Once the continuation completes, mark the approved advisory as applied with a closing note.

Every state transition requires a note so later reviewers can see why the decision was made. See [Advisories](/bound/interfaces/web-ui/#advisories) for the full list of advisory states and friction entries.

## Restrict sandbox HTTP egress

The `network` section of `config/config.json` (or `config/config.js`) controls the `bms_bash` guest's network jail and outbound HTTP policy for sandbox execution only. Standalone `network.json` and `network.js` files are deprecated; run `boundctl config consolidate --write` to fold legacy files into one unified config file. Bound's own model provider, sync, platform connector, and MCP clients remain unaffected.

By default, the `bms_bash` Linux guest has direct network access through the host's sockets. Allowlist rules (`allowedUrlPrefixes`, `allowedMethods`, and `transform`) do not filter an unjailed `bms_bash` guest using direct network access. To cut the guest off from the network (loopback only), set `"jail": true`.

1. Add or edit the `network` section in `config/config.json` (or `config/config.js`):

   ```json
   {
     "network": {
       "jail": true,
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
   }
   ```

   - `jail` (optional, default `false`) boots the `bms_bash` guest without a network device when set to `true`. Because `allowedUrlPrefixes` and `allowedMethods` are optional and default to `[]`, `{ "network": { "jail": true } }` is a complete section on its own.
   - `allowedUrlPrefixes` (optional, default `[]`) lists the URL prefixes the sandbox HTTP filter allows.
   - `allowedMethods` (optional, default `[]`) lists the HTTP methods permitted for matching requests.
   - `transform` injects headers for matching URL prefixes so credentials stay in host environment variables rather than agent prompts or tool arguments.

   To share constants or build rules programmatically, write `config.js` instead. Bound resolves each section from unified `config.js` (which takes precedence over `config.json`) before falling back to deprecated standalone per-section files (where `.js` takes precedence over `.json`), and expands `${ENV_VAR}` references in string values.

2. Reload the network policy without restarting Bound (macOS and Linux):

   ```bash
   boundctl config reload network
   ```

   `boundctl config reload network` validates the configuration and sends `SIGHUP` to the running daemon, which reloads all hot-reloadable configs. When `jail` changes, Bound stops any warm `bms_bash` guest booted under the previous policy after its running command finishes so the next command boots under the new policy. A file that fails to load keeps the previous active policy on reload (at startup, an invalid `network` configuration fails closed with the guest jailed). On Windows, `SIGHUP` is unavailable; run `bound service restart` instead.

See the [`network` section reference](/bound/reference/configuration/#networkjs--networkjson) for field details.

## Manage multi-user access and identity mapping

The `allowlist` section of `config/config.json` (or `config/config.js`) defines who may interact with Bound and maps each Bound user to their handles on connected platforms.

1. Edit the `allowlist` section in `config/config.json` (or `config/config.js`):

   ```json
   {
     "allowlist": {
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
- **Connector-local filtering:** Platform connectors enforce their own `allowed_users` list in the `platforms` config section independently of `allowlist`. Configure both when adding a Discord user so the connector accepts their DMs and Bound maps them to the right identity.
- **Web UI network boundary:** The web server defaults to loopback and assumes trust in the local machine. Place an authenticated proxy in front of any remotely reachable web server.

See the [`allowlist` section reference](/bound/reference/configuration/#allowlistjs--allowlistjson) for schema details.

## Tighten tool and filesystem boundaries

Combine approval gates, network egress rules, and user mapping with per-tool and per-workspace controls:

- **MCP tool allowlists and confirmation:** In the `mcp` section of `config/config.json` (or `config/config.js`), set `allow_tools` to expose only the tools the agent needs from each MCP server, and list sensitive actions in `confirm` to require operator approval before execution. See [Connect MCP servers](/bound/integrations/mcp-servers/).
- **Per-thread terminal sandbox overrides:** In the `boundless` terminal client, shell commands and host file writes stay confined to the working directory and temporary directories by default. Operators can inspect or temporarily loosen confinement for one thread with `/sandbox`, `/sandbox allow <path>`, `/sandbox off`, and `/sandbox on`; the agent cannot change its own confinement. See [Override the sandbox for one thread](/bound/interfaces/boundless/#override-the-sandbox-for-one-thread).

:::danger[Exposing Bound beyond loopback]
Loopback binding, user allowlists, sandbox egress filters, and tool confirmation each protect one layer. Review [Security and execution boundaries](/bound/concepts/security-boundaries/) before exposing the web server, webhooks, or MCP tools to untrusted networks or senders.
:::
