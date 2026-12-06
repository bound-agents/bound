---
title: Configure a multi-host cluster
description: Connect a hub and one or more spokes, then verify synchronized state and host capabilities.
---

Use this guide to connect your first hub and spoke, verify the connection, and then add more
spokes.

A **host** is one Bound installation. The **hub** is the host whose `sync.json` has no `hub`
field. A **spoke** is a host whose `sync.json` sets `hub` to the reachable URL of the hub.
Model backend choices are independent of these sync roles: a hub or spoke can use any
supported backend needed on that host.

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
`--with-sync` option creates a spoke template with `{ "hub": "primary-host" }`, so that
template must not be used unchanged on a hub. If the hub has a `sync.json` for other sync
settings, omit the `hub` field.

## 2. Initialize and configure the spoke

On the second host, initialize Bound with a different name and create the spoke sync
template:

```bash
bound init --ollama --with-sync --name spoke-1
```

Replace the generated placeholder in the spoke's `sync.json` with the full URL that this
spoke can use to reach the hub. For example:

```json
{
  "hub": "ws://hub.example.com:3000"
}
```

Use `wss://` when the sync endpoint is configured for TLS. In the spoke's `keyring.json`, add
a matching entry for that exact hub URL and the hub's public key. Neither `bound init`,
`bound start`, nor the connection handshake writes `keyring.json` or discovers, adds, or
repoints this entry. Follow the instructions printed
by `bound init` and the [`sync.json` configuration reference](/bound/reference/configuration/#syncjs--syncjson)
for the keyring and URL fields.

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
`sync.json` and `keyring.json` separately.

Use `--wait` to wait for registered peers' sync timestamps to advance past the write:

```bash
boundctl set-hub hub-host --wait
```

`--wait` checks local sync timestamps only. With zero registered peers it returns immediately;
if it times out, the command warns and leaves the new designation in place.

## 6. Add more spokes

For each additional spoke, repeat steps 2 through 4 with a unique host name. Configure its
full hub URL and matching hub URL/public-key entry before starting it, and verify its actual
connection before proceeding to the next host.

## Non-automatic hub replacement

Hub replacement is a coordinated maintenance procedure that an operator runs deliberately. The cluster continues to serve the current hub until that procedure completes. Schedule a
maintenance window; the commands below do not provide an atomic transition or rollback.

1. Prepare a replacement hub that is reachable from every affected spoke, including the
   required keys and state.
2. Pause or coordinate work so that tasks and writes are not assumed to move automatically.
3. From the old/current hub's data and configuration context, run:

   ```bash
   boundctl drain replacement-hub --timeout 180
   ```

   The command pauses new scheduled work, waits for locally running tasks to finish, updates
   the synchronized hub designation, and resumes scheduling. Run it on the current hub and
   handle task migration, `sync.json`, `keyring.json`, and DNS changes separately. If the
   timeout expires, the command proceeds with the designation change and reports a warning.
4. Manually update every affected spoke's `sync.json` to the replacement's reachable full URL
   and update `keyring.json` with the matching URL and public key. Make any required DNS or
   network changes, then restart or reconnect each spoke.
5. Run `boundctl sync-status` and inspect **Network** to verify actual connections and expected
   synchronized state before resuming normal work.

See the [CLI and operations reference](/bound/operations/cli/) for `drain`, recovery,
consistency-check, and maintenance commands.

## Tune a slow inference relay

Keep the default relay timeouts unless a slow inference backend needs more time. To set an
inference timeout, edit the spoke's `sync.json` while preserving its full hub URL:

```json
{
  "hub": "ws://hub.example.com:3000",
  "relay": {
    "enabled": true,
    "inference_timeout_ms": 300000
  }
}
```

See the [`sync.json` reference](/bound/reference/configuration/#syncjs--syncjson) for all relay and
WebSocket fields. A larger timeout extends how long the relay waits for a response.

## Troubleshoot the cluster

### A spoke doesn't appear

Confirm that the hub process is running and that the configured sync port is reachable from
the spoke. Check that each host has a unique name, the spoke's `sync.json` contains the hub's
reachable full URL, and `keyring.json` has a matching URL/public-key entry. Then run
`boundctl sync-status` again.

### A host is missing synchronized data

Run `boundctl sync-status`, then `boundctl consistency-check`. Use `bound start --reseed`
only when the spoke's local replica should be replaced by a full hub snapshot and change-log
catch-up.

### A host shows offline while sync looks healthy

A spoke's hub session can wedge partway: consistency checks and acknowledgements keep flowing, so
the receive timeout never fires, while the hub has stopped pushing change-log entries. Other hosts'
heartbeats stop arriving, so they age into offline on the wedged spoke. The spoke detects this on
its own when periodic backfills keep finding rows to pull while the hub's `last_received` in
`boundctl sync-status` stays fixed, and redials on the `ws.partial_wedge_threshold`-th such pass
(default 3). To recover at once, run `boundctl sync-reconnect` on the spoke; it cycles the hub connection
without restarting the daemon.

### A model doesn't appear under a host

Confirm that the host was initialized with the intended backend and that the host appears
online in **Network**.

## Related concepts

- [System model](/bound/concepts/system-model/)
- [Work lifecycle](/bound/concepts/work-lifecycle/)
- [Security boundaries](/bound/concepts/security-boundaries/)
- [Sync and multi-host behavior](/bound/concepts/sync/)
