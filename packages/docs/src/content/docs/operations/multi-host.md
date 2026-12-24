---
title: Configure a multi-host cluster
description: Connect a hub and one or more spokes, then verify synchronized state and host capabilities.
---

Use this guide to connect your first hub and spoke, verify the connection, and then add more
spokes.

A **host** is one Bound installation. The **hub** is the host whose `sync` section in
`config/config.js` (or `config/config.json`) has no `hub` field. A **spoke** is a host whose `sync`
section sets `hub` to the reachable URL of the hub. Standalone `sync.json` and `keyring.json` files
are deprecated; run `boundctl config consolidate --write` to migrate legacy files. Model backend
choices are independent of these sync roles: a hub or spoke can use any supported backend needed on
that host.

## Prerequisites

- Two or more machines
- Bound installed on every host
- Network reachability from each spoke to the hub's sync server
- A unique host name for each installation
- The hub's public key and reachable sync URL
- A supported model backend for each host that provides inference

If Bound is not yet installed, complete the installation step in the
[quick start](/bound/getting-started/quick-start/#1-install-bound) on each machine.

## 1. Initialize the hub

On the host that will be the hub, initialize Bound with a unique name. Do not use
`--with-sync` on the hub:

```bash
bound init --bedrock --region us-east-1 --name hub-host
```

This backend is only an example. Choose the backend preset appropriate for this host. The
`--with-sync` option adds a spoke `sync` section (`{ hub: "primary-host" }`) to `config/config.js`,
so do not use that template unchanged on a hub. If the hub has a `sync` section for other sync
settings, omit the `hub` field.

## 2. Initialize and configure the spoke

On the second host, initialize Bound with a different name and create the spoke sync
template:

```bash
bound init --ollama --with-sync --name spoke-1
```

Replace the generated placeholder in the spoke's `sync` section of `config/config.js` (or
`config/config.json`) with the full URL that this spoke can use to reach the hub. For example:

```json
{
  "sync": {
    "hub": "ws://hub.example.com:3000"
  }
}
```

Use `wss://` when the sync endpoint is configured for TLS. In the spoke's `keyring` section, add a
matching entry for that exact hub URL and the hub's public key. Operators manage `keyring` entries
directly. Follow the instructions printed by `bound init` and the
[`sync` section reference](/bound/reference/configuration/#syncjs--syncjson) for the
keyring and URL fields.

## 3. Start the hub, then the spoke

On the hub, start Bound with a bind address reachable by the spoke:

```bash
BIND_HOST=0.0.0.0 bound start
```

The sync server listens on port `3000` by default. Keep the process running while connecting
the spoke.

:::danger[Protect the sync server]
A non-loopback bind makes the sync server reachable over the network. Configure the host
firewall and any network firewall to allow TCP traffic to the configured sync port only from
known peer addresses. Do not expose the port broadly to the internet.
:::

After the hub is listening, start the spoke:

```bash
bound start
```

## 4. Verify the connection

Inspect peer propagation state:

```bash
boundctl sync-status
```

Open **Network** in the web UI. Confirm that the hub and spoke are online, that the spoke is
connected to the intended hub, and that each expected model appears under its host.

## 5. Optionally record the cluster hub designation

After the connection works, record the hub's host name in synchronized cluster
configuration. Run this against the local data/config context whose cluster is being
updated:

```bash
boundctl set-hub hub-host
```

`set-hub` records the hub designation in synchronized cluster configuration. Configure
the `sync` and `keyring` sections separately.

Use `--wait` to wait for registered peers' sync timestamps to advance past the write:

```bash
boundctl set-hub hub-host --wait
```

## 6. Add more spokes

For each additional spoke, repeat steps 2 through 4 with a unique host name. Configure its
full hub URL and matching hub URL/public-key entry before starting it, and verify its actual
connection before proceeding to the next host.

## Remove or rotate a peer's credentials

To revoke a spoke's sync access, remove its entry from the hub's `keyring` and apply the
configuration on the hub. The spoke cannot rejoin until you restore its entry. This does not
remove data already synced to the spoke. Deleting the keyring file revokes every peer if no
other keyring configuration remains.

On macOS and Linux, run `boundctl config reload all`. On Windows, restart Bound; Windows has
no `SIGHUP` reload. If a peer's SPKI cannot be imported, Bound refuses to start.

Apply the configuration on affected hosts after rotating a peer's public key or pre-shared key.
On reload, only sessions using changed credentials disconnect. They can reconnect once both sides
have matching configuration. If the reload rejects the sync credentials, the previous sessions
stay open.

## Non-automatic hub replacement

Hub replacement is a coordinated maintenance procedure that an operator runs deliberately. The cluster continues to serve the current hub until that procedure completes. Schedule a
maintenance window; the commands below do not provide an atomic transition or rollback.

1. Prepare a replacement hub that is reachable from every affected spoke, including the
   required keys and state.
2. Pause or coordinate active work before starting the switch, since tasks and writes do not move
   automatically to the new hub.
3. From the old/current hub's data and configuration context, run:

   ```bash
   boundctl drain replacement-hub --timeout 180
   ```

   The command pauses new scheduled work, waits for locally running tasks to finish, updates
   the synchronized hub designation, and resumes scheduling. Run it on the current hub and
   handle task migration, `sync` and `keyring` config sections, and DNS changes separately. If the
   timeout expires, the command proceeds with the designation change and reports a warning.
4. Manually update every affected spoke's `sync` section to the replacement's reachable full URL
   and update its `keyring` section with the matching URL and public key. Make any required DNS or
   network changes, then restart or reconnect each spoke.
5. Run `boundctl sync-status` and inspect **Network** to verify actual connections and expected
   synchronized state before resuming normal work.

See the [CLI and operations reference](/bound/operations/cli/) for `drain`, recovery,
consistency-check, and maintenance commands.

## Sign in to a remote host's OAuth provider

A `chatgpt-oauth` or `github-copilot` backend declared on a headless hub or remote spoke can be
signed in from any online node in the cluster. Tokens stay on the host that declares the backend
and take effect without a restart.

- **Web UI:** Open **Network > Model routing > OAuth providers** on any online host. Backends declared
  on peers appear with an `on <host>` label. Select **Sign in** (or **Re-authenticate**). For
  ChatGPT, set **Catch the ChatGPT localhost:1455 redirect on** to the host running your browser
  so it relays the callback to the declaring host.
- **CLI:** Run `bound login --backend <id> --host <host>` on a machine with a running daemon and
  browser. Omit `--host` when `<id>` is declared on only one online peer.

See [Sign in with a subscription](/bound/getting-started/model-providers/#sign-in-with-a-subscription)
for provider-specific steps and the redirect-URL paste fallback.

## Tune a slow inference relay

Keep the default relay timeouts unless a slow inference backend needs more time. To set an
inference timeout, edit the spoke's `sync` section in `config/config.json` (or `config/config.js`)
while preserving its full hub URL:

```json
{
  "sync": {
    "hub": "ws://hub.example.com:3000",
    "relay": {
      "enabled": true,
      "inference_timeout_ms": 300000
    }
  }
}
```

See the [`sync` section reference](/bound/reference/configuration/#syncjs--syncjson) for all relay and
WebSocket fields. A larger timeout extends how long the relay waits for a response.

## Troubleshoot the cluster

Run [`bound doctor`](/bound/operations/cli/#bound-doctor) on a host to verify its `sync` and
`keyring` configs, pre-shared key, booted crypto suite, and peer sync freshness in one pass.

### A host is missing synchronized data

Run `boundctl sync-status`, then `boundctl consistency-check`. Use `bound start --reseed`
only when the spoke's local replica should be replaced by a full hub snapshot and change-log
catch-up.

### A host shows offline while sync looks healthy

A spoke's hub session can wedge partway: the connection stays open but the hub stops pushing
changes, so other hosts' heartbeats stop arriving and they age into offline on that spoke. The
spoke redials on its own after a few stalled backfills. To recover at once, run
`boundctl sync-reconnect` on the spoke; it cycles the hub connection without restarting the daemon.

## Related concepts

- [System model](/bound/concepts/system-model/)
- [Agent loop and work lifecycle](/bound/concepts/agent-system/)
- [Security boundaries](/bound/concepts/security-boundaries/)
- [Sync and multi-host behavior](/bound/concepts/sync/)
