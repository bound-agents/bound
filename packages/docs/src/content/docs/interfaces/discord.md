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

Add a `platforms` section to `config/config.json` (or `config/config.js` for JavaScript configuration):

```json
{
  "platforms": {
    "connectors": [
      {
        "platform": "discord",
        "token": "${DISCORD_BOT_TOKEN}",
        "allowed_users": ["123456789012345678"]
      }
    ]
  }
}
```

Standalone `platforms.json` and `platforms.js` files are deprecated; run `boundctl config consolidate --write` to fold legacy files into one unified config file.

- `token` is the bot token. Use an environment reference so the secret stays out of the file.
- `allowed_users` lists Discord user IDs. A non-empty list filters DM authors, slash commands routed to the agent, context-menu actions, and restricted built-in commands such as `/model`. An empty list allows all users. Guild channel messages are not filtered by this list: any member of a bound channel can trigger the agent.

For multi-host setups, `leadership` (`auto`, `leader`, or `standby`) sets this host's role in leader election: `leader` takes the connection at startup, and `standby` never takes it. `failover_threshold_ms` (default `300000`, 5 minutes) sets how long a leader may be silent before a standby takes over. Values below `300000` are raised to `300000`, because hosts only report liveness every 2 minutes. Only the leader host runs the Discord gateway connection. See [Multi-host](/bound/operations/multi-host/) and the [`platforms` section reference](/bound/reference/configuration/#platformsjs--platformsjson).

## Map Discord users to Bound users

Add each person's Discord user ID to the `allowlist` section of `config/config.json` (or `config/config.js`) so Bound recognizes them across interfaces:

```json
{
  "allowlist": {
    "default_web_user": "alice",
    "users": {
      "alice": {
        "display_name": "Alice",
        "platforms": { "discord": "123456789012345678" }
      }
    }
  }
}
```

To copy a user ID, enable **Developer Mode** in Discord settings, then right-click the user and select **Copy User ID**. See the [`allowlist` section reference](/bound/reference/configuration/#allowlistjs--allowlistjson).

## Start Bound and bind a channel

1. Restart Bound:

   ```bash
   bound service restart
   ```

   If Bound isn't running as a service, stop it and run `bound start` again. An invalid or reset bot token logs `Failed to setup Discord server` at startup and prevents the connector from registering.

2. In any web UI thread, ask the agent to list Discord channels. The agent calls `discord_list_channels`, which returns DM channels and the visible text channels of each server the bot has joined.
3. Ask the agent to attach a channel or DM using the `connector` tool (`attach` action). Attaching creates a connector binding and a task that handles incoming messages.
4. Send a message in the bound channel or DM. The agent replies there.

To inspect or detach bindings, open **Interchanges > Platform connectors** in the [web UI](/bound/interfaces/web-ui/#interchanges). The [agent system](/bound/concepts/agent-system/) page explains how bound tasks handle events.
