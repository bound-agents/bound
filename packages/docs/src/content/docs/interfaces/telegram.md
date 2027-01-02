---
title: Connect Telegram
description: Create a Telegram bot, configure the Telegram connector, map numeric user IDs, and bind a private chat or group so Bound can read and reply to messages.
---

This guide connects Bound to Telegram so the agent receives messages from a private chat or a group and replies through the bot.

## Prerequisites

- A running Bound server. See the [quick start](/bound/getting-started/quick-start/).
- A Telegram account that can message [@BotFather](https://t.me/BotFather).
- Access to the host's configuration directory (`config/`).

## Create the bot

1. Open Telegram and start a chat with `@BotFather`.
2. Send `/newbot`, then follow the prompts to set a display name and a username ending in `bot`.
3. Copy the HTTP API token that `@BotFather` returns and store it securely.
4. Open a private chat with the new bot and send `/start`. Telegram requires a user to initiate the conversation before a bot can message them.
5. For group chats, add the bot to the group and run `/setprivacy` in `@BotFather` to disable Group Privacy (or promote the bot to group admin) so the bot receives regular group messages.

Bound uses long-polling (`getUpdates`) to receive messages. Remove any existing webhook on the bot token before starting Bound, and run only one poller per token; Telegram rejects concurrent pollers with HTTP 409.

## Configure the connector

Add a `platforms` section to `config/config.json` (or `config/config.js` for JavaScript configuration):

```json
{
  "platforms": {
    "connectors": [
      {
        "platform": "telegram",
        "token": "${TELEGRAM_BOT_TOKEN}",
        "allowed_users": ["123456789"]
      }
    ]
  }
}
```

Standalone `platforms.json` and `platforms.js` files are deprecated; run `boundctl config consolidate --write` to fold legacy files into one unified config file.

- `token` is the required bot token from `@BotFather`. Use an environment reference so the secret stays out of the file.
- `allowed_users` lists numeric Telegram user IDs. Every incoming message, in private chats and groups alike, is gated on the sender being listed here or mapped under `platforms.telegram` in the `allowlist` section. Leaving both empty causes the connector to ignore all incoming messages.

Do not set `signing_secret` on a Telegram connector; startup validation rejects it.

For multi-host setups, `leadership` (`auto`, `leader`, or `standby`) sets this host's role in leader election: `leader` takes the connection at startup, and `standby` never takes it. `failover_threshold_ms` (default `300000`, 5 minutes) sets how long a leader may be silent before a standby takes over. Values below `300000` are raised to `300000`, because hosts only report liveness every 2 minutes. Only the leader host polls Telegram. See [Multi-host](/bound/operations/multi-host/) and the [`platforms` section reference](/bound/reference/configuration/#platformsjs--platformsjson).

## Map Telegram users to Bound users

Add each person's numeric Telegram user ID to the `allowlist` section of `config/config.json` (or `config/config.js`) so Bound recognizes them across interfaces and admits them through the sender gate:

```json
{
  "allowlist": {
    "default_web_user": "alice",
    "users": {
      "alice": {
        "display_name": "Alice",
        "platforms": { "telegram": "123456789" }
      }
    }
  }
}
```

Telegram IDs must be numeric strings (usernames with `@` fail validation). See the [`allowlist` section reference](/bound/reference/configuration/#allowlistjs--allowlistjson).

## Start Bound and bind a chat

1. Restart Bound:

   ```bash
   bound service restart
   ```

   If Bound isn't running as a service, stop it and run `bound start` again. An invalid bot token logs `Failed to setup Telegram server` at startup and prevents the connector from registering.

2. For a group chat, send one message in the group from an allowed account after Bound starts. The Telegram Bot API has no endpoint to enumerate a bot's groups, so Bound discovers a group when an allowed user messages it.
3. In any web UI thread, ask the agent to list Telegram chats. The agent calls `telegram_list_chats`, which returns private chats for allowed users and any groups the bot has seen since startup.
4. Ask the agent to attach a private chat or group using the `connector` tool (`attach` action). Attaching creates a connector binding and a task that handles incoming messages.
5. Send a message in the bound chat. The agent replies there and can send photos, documents, chat actions, and emoji reactions using the Telegram tools.

To inspect or detach bindings, open **Interchanges > Platform connectors** in the [web UI](/bound/interfaces/web-ui/#interchanges). The [agent system](/bound/concepts/agent-system/) page explains how bound tasks handle events.
