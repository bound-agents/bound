---
title: Connect Discord
description: Create a Discord bot, configure the Discord connector, map user IDs, and bind a channel or DM so Bound can read and reply to Discord messages.
---

This guide connects Bound to Discord so the agent receives messages from a direct message (DM) or a server channel and replies through the bot.

## Prerequisites

- A running Bound server. See the [quick start](/bound/getting-started/quick-start/).
- A Discord account that can create an application in the [Discord Developer Portal](https://discord.com/developers/applications).
- Access to the host's configuration directory (`config/`).

## Create the bot

1. Open the Discord Developer Portal and select **New Application**.
2. Open the **Bot** page and select **Reset Token**. Copy the token and store it securely.
3. On the same page, under **Privileged Gateway Intents**, enable **Message Content Intent**.
4. Open **OAuth2 > URL Generator**, select the `bot` scope, and grant **View Channels**, **Send Messages**, and **Read Message History**.
5. Open the generated URL to invite the bot to your server. Skip this step to use DMs only.

Bound connects with the `Guilds`, `GuildMessages`, `DirectMessages`, and `MessageContent` gateway intents. `MessageContent` and, for some bots, `GuildMessages` are privileged and must be enabled in the portal. Without them, the gateway delivers no message events.

## Configure the connector

Add a Discord entry to `platforms.json`, or to `platforms.js` for JavaScript configuration:

```json
{
  "connectors": [
    {
      "platform": "discord",
      "token": "${DISCORD_BOT_TOKEN}",
      "allowed_users": ["123456789012345678"]
    }
  ]
}
```

- `token` is the bot token. Use an environment reference so the secret stays out of the file.
- `allowed_users` lists Discord user IDs. It filters DM authors and interactions. Guild channels are gated by the channel binding instead, so any member of a bound channel can trigger the agent.

For multi-host setups, `leadership` (`auto`, `leader`, `standby`, or `all`) sets this host's role in leader election, and `failover_threshold_ms` (default `30000`) sets how long a leader may be silent before a standby takes over. Only the leader host runs the Discord gateway connection. See [Multi-host](/bound/operations/multi-host/) and the [`platforms.json` reference](/bound/reference/configuration/#platformsjs--platformsjson).

## Map Discord users to Bound users

Add each person's Discord user ID to `allowlist.json` so Bound recognizes them across interfaces:

```json
{
  "default_web_user": "alice",
  "users": {
    "alice": {
      "display_name": "Alice",
      "platforms": { "discord": "123456789012345678" }
    }
  }
}
```

To copy a user ID, enable **Developer Mode** in Discord settings, then right-click the user and select **Copy User ID**. See the [`allowlist.json` reference](/bound/reference/configuration/#allowlistjs--allowlistjson).

## Start Bound and bind a channel

1. Restart Bound:

   ```bash
   bound service restart
   ```

   If Bound isn't running as a service, stop it and run `bound start` again.

2. In any web UI thread, ask the agent to list Discord channels. The agent calls `discord_list_channels`, which returns DM channels and the visible text channels of each server the bot has joined.
3. Ask the agent to attach a channel or DM using the `connector` tool (`attach` action). Attaching creates a connector binding and a task that handles incoming messages.
4. Send a message in the bound channel or DM. The agent replies there.

To inspect or detach bindings, open **Connections > Connector bindings** in the [web UI](/bound/interfaces/web-ui/#connections). The [agent system](/bound/concepts/agent-system/) page explains how bound tasks handle events.

## Troubleshoot

**The bot is online but never responds.** Confirm **Message Content Intent** is enabled in the Developer Portal, then restart Bound. Without it, message events arrive empty or not at all.

**DMs are ignored.** The sender's ID is missing from `allowed_users`. Add the ID explicitly: the filter applies to every DM author.

**Guild messages never arrive.** Confirm the bot can view the channel, and that the channel is attached. Run `discord_list_channels` through the agent: a channel the bot can't view is omitted.

**Nothing happens on a multi-host cluster.** Only the leader host connects to Discord. Check that the token is configured on a host whose `leadership` allows it to lead, and that the host's `platforms.json` isn't set to `standby` everywhere. A standby takes over after `failover_threshold_ms` of leader silence.

**Login fails at startup.** An invalid or reset token prevents the connector from registering. Check the Bound log for `Failed to setup Discord server`, then replace the token.
