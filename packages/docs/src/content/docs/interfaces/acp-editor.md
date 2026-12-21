---
title: Connect an ACP editor
description: Connect an ACP-compatible editor to Bound through boundless for agent sessions with editor-managed tools.
---

The `boundless` terminal client can run as an [Agent Client Protocol (ACP)](https://agentclientprotocol.com/) agent, exposing Bound to any ACP-compatible editor. Bound continues to provide inference, memory, and model routing; the editor remains responsible for workspace tools and their permission prompts.

## Prerequisites

Before connecting an editor, confirm the following are in place:

- A running Bound server.
- The `boundless` command available on your `PATH`.
- An ACP-compatible editor.

## Connect your editor

1. Configure your editor to launch `boundless --acp` as a custom ACP agent.

   For Zed, add the following agent-server configuration:

   ```json
   {
     "agent_servers": {
       "bound": {
         "type": "custom",
         "command": "boundless",
         "args": ["--acp"],
         "env": {}
       }
     }
   }
   ```

2. Start or open the Bound agent from your editor's agent interface.

3. Verify the division of responsibilities: Bound supplies inference, memory, and model routing, while the editor supplies workspace file and shell tools. The editor gates those tools with its own permission prompts.

## Session modes

Each session exposes a **Mode** selector.

| Mode | Permission prompts | Filesystem sandbox |
| --- | --- | --- |
| Ask every time (`default`) | Before every tool call | Configured `sandbox` policy |
| Accept edits (`acceptEdits`) | Only before shell commands | Configured `sandbox` policy |
| Bypass permissions (`bypassPermissions`) | None | Off: shell commands run unsandboxed and `boundless_write`, `boundless_edit`, and `boundless_copy` can write outside the working directory |

A mode change applies to the next tool call. Switching out of `bypassPermissions` restores the configured sandbox.

## Sessions and logs

ACP clients create and resume threads through the editor's session controls rather than the
`--attach` flag. `boundless` writes logs to `~/.bound/less/logs` and reports fatal startup
errors to standard error so your editor can display them.

When the Bound daemon upgrades and the newly installed `boundless` reports the same build,
the agent restarts itself onto that build at the next idle moment: after every editor request
has been answered and no tool call is running. Open sessions stay attached to their threads,
with the same working directory, MCP servers, model, and mode, so the editor needs no restart.
If the installed binary never reports the daemon's build, the agent keeps running the old one
and says so on standard error.

For more detail, see [Use the `boundless` terminal client](/bound/interfaces/boundless/), [security boundaries](/bound/concepts/security-boundaries/), and [`boundless` CLI options](/bound/operations/cli/#boundless).
