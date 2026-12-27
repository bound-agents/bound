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

## Shell output

Commands run by either shell appear as terminal cards: `boundless_shell`, which runs on the
editor's host, and `bms_bash`, which runs in the daemon's sandbox. A card ends with the saved
output, including output too large for the model's context, subject to the limits below. A
`bms_bash` card also shows output as it arrives. The daemon keeps at most 256 KiB of a `bms_bash`
result and cuts the middle of anything longer.

- A `bms_bash` command run in the background shows no output while it runs. Its card stays
  running until the result arrives. If the session is loaded again while the command is still
  running, the card shows only the background notice until a later load. If the message holding
  the result is deleted, or more than 10,000 newer messages follow it, the card ends as failed.
- If the editor falls behind, live `bms_bash` output skips ahead to the newest part. The finished
  card still shows the saved output.
- A card shows at most 2 MiB of one saved output: the beginning and the end, with the path of the
  saved file between them.
- Output longer than about 10,000 terminal lines appears as a text block instead, because Zed's
  terminal would drop its beginning.
- If the saved copy of a large output has been removed or overwritten, the card says the output
  is unavailable. Loading a session waits about 30 seconds in total for saved copies that don't
  arrive, then marks the rest unavailable.
- Canceling a `bms_bash` call asks the daemon to stop the turn. No permission prompt appears for
  it, because it does not run on the editor's host.
- If a cancel request fails, the prompt still ends and a notice says the turn may still be running.
  The turn's output is shown until another prompt is sent.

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
