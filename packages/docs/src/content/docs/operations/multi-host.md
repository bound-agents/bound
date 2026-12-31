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

This example runs Ollama on the spoke. For a spoke that only uses models on other hosts, omit the
preset: `bound init --with-sync --name spoke-1`.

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

## Guest installs on other hosts

What the agent installs in its `bms_bash` guest outside `/home/user` (`apk add`, `apt-get install`,
`npm -g`, `pip`, a `curl | sh` installer, a file copied into `/usr/local/bin`) reaches the other
hosts as files. Bound does not know which program put a file there; it copies the guest root's
changes as they are, with modes, owners, symlinks, and deletions. `/home/user` follows the
workspace through ordinary sync and is not part of this copy.

### What never replicates

These guest paths stay on the host that wrote them:

- Credentials and keys: `/root/.ssh`, `/root/.gnupg`, `/root/.aws`, `/root/.azure`,
  `/root/.config/gcloud`, `/root/.config/gh`, `/root/.docker`, `/root/.kube`, `/root/.netrc`,
  `/root/.npmrc`, `/root/.pypirc`, `/root/.git-credentials`, `/root/.cargo/credentials*`,
  `/root/.terraform.d/credentials.tfrc.json`, `/root/.vault-token`, `/root/.pgpass`, `/root/.my.cnf`,
  `/root/.yarnrc.yml`, `/root/.bunfig.toml`, `/root/.config/rclone`, `/root/.s3cfg`, `/root/.boto`,
  `/root/.m2/settings.xml`, `/root/.gem/credentials`, `/root/.huggingface`, `/etc/shadow`,
  `/etc/gshadow`, and `/etc/ssh/ssh_host_*`.
- Coding-agent CLI logins: `/root/.claude`, `/root/.claude.json`, `/root/.claude.json.backup`,
  `/root/.codex`, `/root/.gemini`, `/root/.config/opencode`, `/root/.local/share/opencode`,
  `/root/.config/github-copilot`, and `/root/.copilot`.
- Shell and REPL histories, `/root/.lesshst`, `/root/.viminfo`, `/root/.wget-hsts`, `/root/.cache`,
  `/root/.npm`, and the Bun install cache.
- `/home`, `/tmp`, `/run`, `/var/tmp`, `/var/log`, `/var/cache`, `/var/lock`, `/var/run`, `/data`,
  `/mcp`, `/media`, `/mnt`, `/lost+found`, `/proc`, `/sys`, `/dev`, and the guest's `/etc/hosts`,
  `/etc/hostname`, `/etc/resolv.conf`, and `/etc/mtab`.
- Device files, FIFOs, sockets, and names containing a newline.

When a directory was deleted and recreated on the origin (for example `rm -rf /root && mkdir /root`),
the copy on other hosts removes their own files in that directory too, except the paths above, which
stay as they are.

:::caution
Any other secret left in the guest root does replicate. A token in `/root/.env`, a key under
`/etc`, or a credentials file a tool writes to a directory not listed above reaches every host
whose guest boots the same distro. Keep secrets out of the guest, or delete them before the
guest goes idle.
:::

### When another host sees an install

A host captures its guest's changes when the guest stops: five minutes after the last
`bms_bash` command, or when the daemon shuts down. Commands in between pay nothing. The change
then syncs to the other hosts, which download the files from the host that made them in the
background at up to 8 MiB/s. A host applies the files before its next `bms_bash` command once
the download is complete; a command never waits for a download. Expect at least the idle period
plus the transfer time before an install shows up elsewhere.

### Size limits

The copy holds at most 2048 MiB of files, 1024 MiB per file, and 200,000 entries. A guest over a
limit publishes nothing, and the next `bms_bash` command on that host prints the limit on stderr:

```text
bms_bash: the guest root layer was not replicated: guest root layer of alpine at
/data/distros/alpine/upper on the bms_bash data disk holds at least 2148532224 bytes of files,
over the layer limit of 2048 MiB; the layer was not published
```

Remove what is not needed (for example with `apt-get remove`, or `apk del` on Alpine) and the next capture publishes again.

### Distros, architectures, and versions

- **Different distro.** A host whose guest boots another distro (or the embedded base system, or
  a `sandbox.distro` file image) never applies the copy. Record what the agent needs with
  `bms-install add package jq` or `bms-install add runtime bun`; each host installs a recorded
  name that is missing through its own package manager, under its own network policy. On a host
  that already received the files, `bms-install` finds them installed and does nothing.
- **Architecture.** Every guest runs the same emulated CPU, so the host's CPU architecture does
  not matter.
- **Image version.** A copy made over an older or newer image of the same distro still applies.
- **Offline host.** When the host that made the install is offline, others retry the download
  with growing delays (30 seconds up to 30 minutes) and finish once it is back; partial downloads
  resume. A host that was offline picks up the latest copy when it reconnects.
- **Older versions.** A host on a release without this feature neither publishes, serves, nor
  receives installs, and newer hosts never ask it for files. `bms-install` records keep working on it.

### Conflicts

When two hosts change the guest root before seeing each other's changes, each path changed on
only one side keeps that change. A path both sides changed differently keeps the newer copy;
a content-based ordering breaks equal-time ties the same way on every host. The next `bms_bash`
command lists the conflicting paths on stderr.

When two hosts share changes at the same moment, one copy replaces the other. The host whose copy
was replaced keeps its own installs and deletions, and shares both sets after its next `bms_bash`
command. If Bound cannot tell whether an added file was deleted on one host or is new on the other,
it keeps the file and lists it on stderr, so a file deleted on one host can come back. This can also
happen after an update of the guest was interrupted, or when Bound stopped just after sharing. Delete
the file again if it should be gone. Deleting a file that came with the distro image still carries
over. This protection needs every host on a version later than v0.0.350, and does not fully cover a
host restored from a backup.

Adding or changing a file while another host deletes a directory above it keeps the file and
restores its directory, for directories of the distro image and added ones alike. The command
reports the restored directory. Unchanged added files deleted with that directory stay deleted. If
nothing was added or changed beneath the directory, the deletion wins. Replacing a directory
with a file or symlink drops and reports changes beneath it.

The same holds when one host deletes and recreates a directory while another adds a file beneath
it. Image files the other host had deleted one by one stay deleted. Image files removed only
because their whole directory was deleted or recreated can reappear when the directory is
restored; delete them again if they are not wanted.

If a host has a symlink where an incoming file needs a directory that the shared copy does not
list, that host refuses the whole copy, writes nothing, and reports the path on stderr. Remove the
symlink there and the next try applies the copy.

Symlinks that are safe on each host can form a loop, or lead to a
[path that never replicates](#what-never-replicates), once combined. Bound then applies and shares
nothing: every guest keeps its files, and stderr on each host that has to combine them says
`symlinks cannot be shared safely` and lists up to ten symlinks to change. To resolve it on one of
those hosts:

1. Point a listed symlink at a safe target, for example with `ln -sfn /bin/busybox /bin/sh`.
   Delete it instead only if it did not replace a file of the distro image: deleting it would
   delete that file on every host.
2. Run another `bms_bash` command after 30 seconds. If more symlinks are listed, repeat.

The same message appears when a single guest has a symlink to a path that never replicates, such as
`/root/.ssh` or `/dev/null`. Until the symlink is changed or deleted, that guest shares nothing and
receives nothing from other hosts. Some distro packages install such symlinks, including `sudo` on
Debian and `nginx` on Alpine.

When three or more hosts change the same paths at once, the order in which their changes meet can
decide which copy is kept. All hosts still end up with the same copy.

Upgrade every host before changing installs concurrently. Older hosts can still lose files
while merging or applying changes, or share a copy that every host refuses to load. The upgrade
does not recover files already lost.

When another host stops sharing a file, it is deleted here too, and stderr lists it. If that file
had replaced one from the distro image, the image's copy does not come back; reinstall the package
that provides it. Paths that can hold files that never replicate, such as those directly under
`/root` whose names start with a dot, are kept and listed instead. They are shared again unless you
delete them.

### Remove a shared install that cannot load

A shared copy containing an unsafe symlink chain from an older host remains refused after an
upgrade. If one host captured that copy from its own guest, change the symlink named on stderr
there; the next capture replaces the shared copy. A copy that combined changes from several hosts
cannot be repaired this way: Bound keeps each guest's current files, publishes nothing over that
copy, and warns that the shared manifest is invalid. To remove it:

1. Upgrade every host so another old publisher cannot recreate the invalid copy.
2. On each host whose stderr lists symlinks to change, change them as described in
   [Conflicts](#conflicts).
3. Run `boundctl guest-layer remove DISTRO --yes` from an operator shell, replacing `DISTRO` with
   the affected distro name, such as `alpine`.
4. Choose one guest that has every install you want to keep. If none does, install what is missing
   in one of them first. Install or change something there, and let its next capture share its
   installs before changing any other guest. **Other hosts delete previously shared files that this
   guest lacks**, and a distro image file that one of those files had replaced does not come back.
5. Only if a host still cannot share or receive installs,
   [reset its guest and layer records](#repair-a-guest-that-lost-image-files) together. This
   discards unshared guest installs and guest credentials. Keep Bound stopped until both the disk
   and all layer records have been reset.

Hosts holding an unchanged valid copy do not republish it after removal. An interrupted apply
is still undone on its pending paths; removing the shared copy does not release those paths as
local edits. See [Interrupted applies](#interrupted-applies).

### Interrupted applies

When an apply from another host is cut short (the guest is stopped, or the daemon exits), this
host records which paths the apply was writing or removing. Until a later apply of the layer
completes, those paths take the incoming layer's copy: their half-written contents are never
published. A local edit or deletion of one of those paths made before the interruption was
noticed cannot be told apart from the apply's own work, so it gives way to the incoming layer.
An edit made afterwards is kept as a normal local change.

The interruption window is timed on the guest's own clocks, so neither a difference between the
guest's and the host's clocks nor the guest's clock being set during the apply moves it. The
exception is a guest clock set forward and back again before the apply ends: a half-written file
stamped in between can then look like a later local edit. If the daemon exits mid-apply, or the
guest can't be read once the apply has failed (for example because it was stopped), the window has
no end: every path in the incoming layer takes the incoming copy, including edits made after the
interruption, until a later apply completes.

Once a later apply completes, nothing on those paths gives way to it any more. If a directory it lists
still hides this host's distro image files, Bound keeps that fact from other hosts, and shares
everything else you do there: replacing the directory with a file or link, deleting it, changing its
mode, or adding files. A directory you make beneath it shares its files too, but not that it hides
the image files of that name; the next command that applies a layer lists it. Bound names these
directories when the apply completes, on the first command after a restart, and when the list changes.
The same goes for a directory made where Bound holds back a deletion, including one you make
yourself. Such a directory is listed as showing no distro image file only when a layer next applies.

If another apply is then cut short, its message lists these held paths apart from the pending ones.
In both cases your changes to held paths are kept, with two exceptions. At or beneath a path a newer
layer lists, its copy can win. For example, if you delete a directory of your own that this host has already
shared, and a newer layer lists it, the directory and its files can come back. Delete it again once
the layer has applied. A pending path beneath a held directory follows the rules for pending paths, so
undoing the apply can put back what was there before. If you delete the held directory itself, nothing
is put back beneath it.

If the layer is removed from the cluster while an apply is pending, the next command undoes the
apply. Files it wrote, whole or in part, are replaced by what this guest had there before, or
removed if there was nothing. Files it had not reached stay as they are. A distro image file that
the apply replaced or deleted does not come back; reinstall the package that provides it. A pending
path that a newer layer no longer includes is undone the same way.

Bound never deletes files under `/root/.<name>`, such as `/root/.local/bin`, so a new file the apply
wrote there stays and can be half written. Bound also can't bring back distro image files the apply
deleted, including those in a directory it replaced or emptied. It lists all of these on stderr and
shares neither the files nor the deletions. If the layer was removed from the cluster, this host
publishes nothing until they are settled. Delete a listed file you did not put there, or reinstall
the package that provides a missing one, then create the `clear-apply-<distro>` file described
below. This host then shares whatever those paths hold, including deletions. Empty directories the
apply created also stay, and can be shared.

The message lists separately any directory that shows no distro image file. Creating the
`clear-apply-<distro>` file also removes the image files the layer does not list there on every
other host. Reinstall the packages that provide them before you create it.

A distro image file you delete yourself, in a directory the interrupted apply was emptying or
removing, looks the same as one the apply deleted. It stays deleted here, is listed, and is shared
only after you create the `clear-apply-<distro>` file. If the apply was interrupted under an earlier
version of Bound, image files it removed while emptying or removing a directory are not recognised,
and their deletion can be shared. If you roll this host back to v0.0.352 or earlier while paths are
listed, that version can share them.

If Bound can't tell whether a file is this guest's own or was left by the apply, it keeps the file,
lists it on stderr, and publishes nothing from this host. This happens when the file was edited
after an interruption with no known end, or when the apply was interrupted under v0.0.350 or
earlier. If this host's last applied copy can't be loaded, Bound keeps every affected file in the
same way. Check the listed files, because they can be half written. Then create the
`clear-apply-<distro>` file described below to keep them as this host's own files.

A listed file can lie in a directory the apply created in place of this guest's own file or link.
Bound then keeps and lists that directory too, and does not put the earlier file or link back. To
get it back, delete the listed file; a later undo restores it. If that directory shows no distro image
file, the message says so. Creating the `clear-apply-<distro>` file then also removes the image files
the layer does not list there on every other host. If you put a file or link where a
directory was, Bound keeps it and puts nothing back beneath it. It lists the missing files, unless
it knows you made the change after the interruption ended.

Use [`boundctl guest-layer`](/bound/operations/cli/#boundctl-guest-layer) from an operator shell
to list or remove a shared layer. A host that holds the layer unchanged never publishes it again
on its own. No host deletes applied files from its guest root because of removal, except that
an interrupted apply is undone on the paths it covered.

A failed apply is retried after 30 seconds, and the wait doubles after each further failure up
to 30 minutes. While one is pending, each `bms_bash` command prints on stderr how many paths it
covers, when the next try runs, and the file that clears it. To give up on the incoming copy of
those paths and treat them as this host's own files again, create an empty file named
`clear-apply-<distro>` (for example `clear-apply-alpine`) in `<data_dir>/sandbox/guest-layer/`.
The next command removes the file, drops the pending apply, and retries at once. If the message also
lists held paths, the file shares what they hold too, including deletions. For a held directory that
shows no distro image file, that removes the image files the layer does not list there on every other
host.

If this host's record of the layer can't be read, it publishes nothing and says so on stderr until
the incoming layer has applied once; the incoming copy wins every path it names, and files it
does not name are kept. With no layer published in the cluster yet, the next capture publishes
as usual. If the incoming layer can never apply here (for example it was captured on another
architecture), the stderr note names the `clear-apply-<distro>` file: creating it makes this host
publish its guest's files again from the next stop. The unreadable record may have described an
apply that was cut short, so a file that apply left half written can then be published as if it
were a local change; check the guest before creating the file.

While a `state-<distro>.json` record can't be read, Bound also stops deleting old layer files, for
every distro, and its log names the record. Don't delete the record: on its own that can share
wrong deletions. Run a `bms_bash` command on that distro and let the guest stop when idle, which
rebuilds the record. If this host uses another distro now, set `sandbox.distro` to the named one and
restart Bound first, then set it back afterwards. If the log still names the record, check the
guest, create that distro's `clear-apply-<distro>` file, and run another command there.

### Repair a guest that lost image files

In v0.0.342 to v0.0.346, applying an install from another host could delete files that belong to
this host's distro image, such as `/usr/bin/find` or `/usr/lib/libz.so.1`. Upgrade every host.
An install captured by one of those versions stays shared after its publisher upgrades: upgraded
hosts apply it safely, but a host still on v0.0.342 to v0.0.346 can be damaged by it. For the same
reason, don't roll a host back to one of those versions. Upgrading prevents new damage but does
not bring deleted files back.

Signs of a damaged guest are basic commands that are missing in `bms_bash`, or one of these on
stderr:

- `an earlier version of Bound deleted image files from this guest`
- `guest reports no valid distro`
- `guest layer listing failed` with `find: not found` or `stat: not found`

A host that prints one of these shares nothing until the guest is reset. The first message can also
appear on a healthy guest, when every image file in one of the affected directories was deleted or
replaced and at least one was deleted. Deleting them by hand does this, and so can a package
upgrade. The guest still has to be reset before it shares installs again.

The data disk holds the guest root of every distro this host has used, so a reset covers all of
them. It discards everything that isn't in a shared install: local changes not shared yet, for
every distro, and [paths that never replicate](#what-never-replicates) such as `/root/.ssh`.
`/home/user` is not affected. To reset the guest on a damaged host:

1. Stop Bound.
2. Rename `<data_dir>/sandbox/bms-bash.kwdata`, for example to `bms-bash.kwdata.old`.
3. Delete every `state-*.json` file in `<data_dir>/sandbox/guest-layer/`, including those of
   distros not in use now. Leave the rest of that directory in place.
4. Start Bound. The next `bms_bash` command starts from a clean image and applies the shared
   install, once its files are downloaded. If stderr lists files that may have been deleted, they
   are files only this guest has, never ones missing from it.
5. When the guest works, delete the renamed file.

:::caution
Do steps 2 and 3 together, while Bound is stopped.

- If any state file is left in place, the empty guest of that distro looks like one where everything
  was uninstalled, and that is shared with the other hosts. This can happen much later, when the
  host next uses that distro.
- If only the state files are deleted, Bound can no longer tell that the guest is damaged, and can
  share the deletions.

:::

If files are still missing after a reset, the shared install itself contains the deletions. Remove
it with [`boundctl guest-layer remove`](/bound/operations/cli/#boundctl-guest-layer), reset the
guest on every host the same way, and install the packages again on one of them.

### Which guests take part

Only the agent's `bms_bash` guest on a named distro (`alpine` or `debian`). Web terminals and
BMS-jailed MCP server VMs keep their own disks and do not send or receive installs; MCP servers
declare their runtimes in `bms-mcp install --runtimes` instead.

## Related concepts

- [System model](/bound/concepts/system-model/)
- [Agent loop and work lifecycle](/bound/concepts/agent-system/)
- [Security boundaries](/bound/concepts/security-boundaries/)
- [Sync and multi-host behavior](/bound/concepts/sync/)
