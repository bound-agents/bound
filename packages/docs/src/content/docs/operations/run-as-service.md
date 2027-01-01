---
title: Run Bound as a service
description: Install Bound as a launchd, systemd, or Windows SCM service that starts at login or boot and restarts after a crash.
---

Use this guide to run `bound start` as a managed service on macOS, Linux, or Windows. The service
starts at user login (macOS) or at boot (Linux with lingering, and Windows), restarts the daemon
after a crash, and lets the daemon restart itself in place.

## Prerequisites

- The compiled `bound` binary from a release download or `just install`. `bound service install`
  refuses to run from a source checkout, because the unit records the binary's path.
- A config directory created by `bound init`, containing `allowlist` and `model_backends`.
- macOS: a logged-in GUI session (the service is a LaunchAgent in your user domain).
- Linux: a systemd user manager (`systemctl --user` works in your session).
- Windows: an elevated Administrator terminal for `install`, `uninstall`, and `stop`. The service
  registers with the Windows Service Control Manager (SCM) as `Bound` and runs under the virtual
  service account `NT SERVICE\Bound`, so no account password is required. `status` and `restart`
  work without elevation.

## How the service is put together

The service runs `bound supervise`, which starts `bound start` as a child process (on Windows, SCM
starts `bound-service.exe`, which runs `bound supervise`):

| Child exit | What happens |
| --- | --- |
| Restart code (75), sent after `bound service restart` | The supervisor starts a new daemon at once. More than 5 restarts within 60 seconds stops the supervisor with an error. |
| `0` | The supervisor exits `0` and the service stays stopped. |
| Any other code, or a signal | The supervisor exits with a failure and the service manager restarts it. |

The unit hands the supervisor only `HOME` and `PATH`. Anything else the daemon needs, such as
API keys, goes in `<data_dir>/service.env`, which the supervisor layers over that environment.
`<data_dir>` is the `data/` directory beside your `config/` directory.

## 1. Install the service

From the directory that holds `config/`, or with `--config-dir`:

```bash
bound service install --config-dir ~/bound/config --env AWS_PROFILE=bedrock --env UMANS_API_KEY
```

- `--env KEY=VALUE` adds a variable to `service.env`.
- A bare `--env KEY` copies the value from your current shell, so the secret never appears in
  your shell history. If the shell does not set `KEY`, install stops and asks for
  `--env KEY=<value>` or an `export KEY` first.
- `--env-file FILE` merges `KEY=VALUE` lines from a file.

Variables already in `service.env` are kept; `--env-file` values override them, and `--env`
values override both. On macOS and Linux, the file is written with mode `0600`.

On Linux, install also runs `loginctl enable-linger <user>`, so the user manager keeps the
service running after logout and starts it at boot. If the system refuses (for example,
through polkit), install prints a warning with the `sudo` command to run and still succeeds.
Pass `--no-linger` to skip this step.

On Windows, run `bound service install` from an elevated Administrator terminal. Install registers
the `Bound` service under `NT SERVICE\Bound`, extracts `bound-service.exe` to `<data_dir>` when
using the embedded helper, and sets Windows ACLs with `icacls`:

- `<data_dir>\service.env`: disables inherited permissions, grants Full Control to the installing
  user, `SYSTEM`, and `Administrators`, and grants Read to `NT SERVICE\Bound`.
- `config/`, `data/`, and `logs/`: grants Modify to `NT SERVICE\Bound`.
- `<data_dir>\vault.key`, when an earlier `bound start` created it: grants Read and Delete to
  `NT SERVICE\Bound`. The file does not inherit the grant on `data/`. Delete lets the service
  replace the file when keys change. The replacement grants the same access to the account that
  installed the service.
- `bound.exe`, `bound-service.exe`, their directories, and the working directory (parent of
  `config/`): grants Read & Execute to `NT SERVICE\Bound`.

Install creates a missing data directory with access limited to you, `SYSTEM`, `Administrators`, and
the service before it writes `service.env`. If the directory exists, install warns when other
accounts can access it. `service.env` is limited to the same accounts from the moment it is created.

Run install as the account that will operate Bound. Install records the account that runs it, even
if you elevated with another account's credentials. A service installed under a user profile will
probably log an incomplete access check at every start. For both, see
[Security, sandboxes, and filesystems](/bound/concepts/security-boundaries/).

Install prints the unit path, the service binary's version, commit, and build time, those of
the service binary it replaces, the environment file, and both log paths.

On Windows, the service runs `<data_dir>\bin\bound.exe`. If you run `bound service install`
from another directory, it copies the binaries into `<data_dir>\bin`. It refuses to replace
an existing service binary with an older build. Two releases compare
by version; a `dev` build compares by build time, so a build of current main still replaces a
release:

```text
refusing to replace the service binary: <data_dir>\bin\bound.exe runs bound 0.0.316 (a4fa2ef, built ...), and <path>\bound.exe is bound dev (5bad4d4f, built ...) (built ..., before ...). Run `bound service upgrade` to change the service's version, or pass --force to install this build anyway
```

Check `bound --version` in that shell, or change the service's version with
`bound service upgrade`. `--force` installs the older build anyway and prints a warning naming
both versions.

### Use the same Windows binaries in your shell and service

Run the [Windows installer](/bound/getting-started/quick-start/) from your usual account.
It puts `<data_dir>\bin` on your user `PATH`. The installer, `just install`, and staged rollouts
then replace the same executables. The service needs no write access to `~\.local\bin`.

Open a new PowerShell session and check which files run:

```powershell
Get-Command bound, boundctl, boundless | Select-Object Name, Source
```

All three should resolve to the service's `bin` directory. If another copy takes precedence,
check the machine and user `PATH` entries and any PowerShell aliases. Restart workspace workers
launched from an old directory once using the new `boundless`. A rollout doesn't update copies
in other directories.

## 2. Check that it is running

```bash
bound service status --config-dir ~/bound/config
```

The output shows the manager's state, the supervisor's record (binary, commit, restart count,
last event), and whether the PID in `<data_dir>/bound.pid` is alive. The exit code follows the
LSB convention:

| Exit code | Meaning |
| --- | --- |
| `0` | Installed and running |
| `3` | Installed but not running |
| `1` | Not installed |

Open [http://localhost:3001](http://localhost:3001) to confirm the web UI is up. To verify
configuration, `service.env` permissions, model backends, sync, MCP servers, and sandbox readiness in
one pass, run [`bound doctor`](/bound/operations/cli/#bound-doctor).

## 3. Restart, stop, and remove

```bash
bound service restart     # the daemon stops gracefully and the supervisor respawns it
bound service stop        # stop until the next login (macOS) or boot (Linux and Windows)
bound service start       # start the installed service again
bound service uninstall   # stop and remove the service
```

`bound service stop` leaves the service installed. `bound service start` starts it again without
waiting for the next login or boot. It also recovers a service whose daemon failed to boot: with no
running daemon there is nothing for `restart` to signal, so use `start` instead. `start` refuses
when a daemon or supervisor is already running; use `restart` for those. On Windows, `stop`,
`start`, and `uninstall` require an elevated Administrator terminal; `restart`
works without elevation. `bound service uninstall` keeps `service.env` unless `--purge-env` is
passed; `--purge-env` also deletes any temporary copy of it that an interrupted install or
environment change left behind. On Linux it never disables lingering because other user services may depend on it.

On macOS, the service runs as a standard-priority process, so the system does not throttle its
CPU, disk, or timers while it serves boundless and the web UI. A plist written by an older Bound
keeps its old settings until you run `bound service install` again, which rewrites the plist and
reloads the service.

### Graceful restarts drain in-flight work

`bound service restart`, `bound service upgrade`, and staged rollouts restart the daemon without
cutting off a reply in progress:

1. The daemon stops taking new work. Scheduled tasks are not claimed, new chat turns are not
   started, and requests from other hosts are held. Messages that arrive in this window are kept and
   answered by the new daemon.
2. Turns, scheduled tasks, and model requests served for other hosts that are already running
   finish, including their final replies.
3. Once nothing is running, or the drain timeout elapses, the daemon stops and exits with the
   restart code, and the supervisor starts the new binary.

The drain timeout defaults to two minutes. Set it with `service.drain_timeout_ms` in your config
file (for example `"PT5M"`, or `0` to stop at once); see the
[Configuration Reference](/bound/reference/configuration/#servicejs--servicejson). Sending a second
restart request, or a stop, during the drain stops the daemon at once. `bound service stop` never
drains.

An agent can restart the daemon it is running on from inside a turn: run
`bound service restart --no-wait`, then finish the reply. The daemon restarts as soon as that turn
ends. Without `--no-wait`, the command waits for a respawn that cannot start until its own turn
ends, and it reports a timeout.

## Upgrade to a new release

Run `bound service upgrade` with the installed `bound` binary while the service is running:

```bash
bound service upgrade --config-dir ~/bound/config                    # latest release
bound service upgrade --config-dir ~/bound/config --version v0.0.277 # a specific tag
```

The upgrade runs these steps in order and stops at the first failure:

1. Resolve the release through the GitHub API and pick the asset for this host: `darwin-arm64`,
   `linux-amd64`, `linux-arm64`, or `windows-x64`.
2. Download the binaries into private scratch files in the system temporary directory and verify
   every digest against `SHA256SUMS`. The temporary volume needs room for the downloads. Bound
   removes the scratch files after staging or if the upgrade fails.
3. Check that the volume holding the binaries has room for the new binaries and, on macOS and
   Linux, a `.prev` copy of each installed binary (on Windows the installed binary is renamed
   to `.prev`, which takes no extra space). If it doesn't, the upgrade stops before staging
   and names the volume, the bytes it needs, and the bytes available. A rollout that stops here
   halts with the same message.
4. Check the new binary against a copy of the live database, so a release that cannot start on
   this database fails before the service is touched. The copy is made inside the data
   directory, so the volume holding `bound.db` needs room for it.
5. Replace the installed binaries, keeping each previous binary as `<binary>.prev`.
6. Restart the daemon under the supervisor, wait until the new daemon has stayed up for 10
   seconds, then wait up to two minutes for its web server to answer `GET /api/status`. The
   address comes from `WEB_PORT` and `WEB_BIND_HOST` in `service.env`, defaulting to
   `localhost:3001`.

When the supervisor runs a different commit from the new build, step 6 replaces the supervisor
too, so changes to `bound supervise` itself reach the host with the upgrade. On macOS and Linux
the supervisor drains the daemon, then re-executes the new `bound` in the same process, so
launchd and systemd keep tracking it; the stability check accepts the supervisor and daemon pids
it reports afterwards. On Windows the supervisor drains the daemon and exits, and
`bound-service.exe` starts the new `bound` again inside the same running service, so the upgrade
itself keeps running. This needs the `bound-service.exe` that `bound service install` writes from
a build with this behavior; under an older helper, rerun `bound service install` once from an
elevated terminal. A supervisor that cannot be replaced this way, because it or its helper predates
the behavior, keeps running: the upgrade restarts only the daemon and warns that supervisor
changes apply at the next service-manager restart (`bound service stop`, then
`bound service start`). `bound service restart` restarts only the daemon on every platform.
The upgrade checks that the replaced supervisor reports the new build's commit and fails
when it lands on any other commit.

A failure before the replacement leaves the installed binaries and the running service untouched.
A failure after it restores the previous binaries automatically, restarts the daemon on them, and
exits `1` with both the upgrade error and the rollback result. When the upgrade had already
re-executed the supervisor, the rollback re-executes it again onto the restored `bound`, so the
previous supervisor and daemon run together. The restart step fails when the
new daemon crashes, or when it doesn't appear within `--readiness-timeout` milliseconds. The
default is the drain timeout plus one minute (three minutes with the default drain), so an
upgrade during a long turn waits for the drain instead of rolling back. `bound service restart`
waits the same amount.

If the upgrade itself is killed partway through replacing the binaries, the next
`bound service upgrade` or `bound supervise` start restores the previous set from the `.prev`
copies before it does anything else, so the daemon never starts on a mix of old and new
binaries. The supervisor logs the restored paths. When it cannot read or apply the leftover
record in the binary directory, it logs a warning and starts the daemon anyway; check the
binaries and the `.prev` copies by hand in that case.

After a successful upgrade, only this upgrade's `.prev` copies stay beside the binaries. The
upgrade removes leftover `.next`, `.tmp`, `.failed`, and `*.old` files and any older `.prev`
copies; on Windows a file a running process still holds stays until a later upgrade. To return
to the previous release by hand, move each `.prev` file over its binary and run
`bound service restart`.

`--repo owner/repo` installs from a fork's releases. Upgrade requires the compiled binary,
because it replaces the file at its own path.

For a mirror, pass `--artifact-url-template` and `--sha256sums-url`; add `--sha256sums-sig-url`
and `--signing-public-key` to require an ML-DSA-87 signature over `SHA256SUMS`. See
[`bound service`](/bound/operations/cli/#bound-service) for the flags.

### Upgrade from a local build

To install binaries you built yourself, pass `--local` with the build output directory or a single
`bound` binary:

```bash
bun run build
bound service upgrade --config-dir ~/bound/config --local ./dist        # bound, boundctl, boundless
bound service upgrade --config-dir ~/bound/config --local ./dist/bound  # one binary
```

`--local` skips the GitHub lookup, the download, and `SHA256SUMS`, then runs the same preflight,
swap, restart, and rollback as a release upgrade. It also works on hosts with no published release
binary, such as Intel Macs.

- A directory must hold every binary installed beside `bound`, named `bound`, `boundctl`, and
  `boundless` (with `.exe` on Windows) as `bun run build` writes them, or by their release asset
  names such as `bound-linux-amd64`. A missing one stops the upgrade before anything is staged.
- A single binary replaces `bound`. `boundctl` and `boundless` from the same directory replace
  the installed ones when present; otherwise the installed ones stay as they are.
- The build files are copied, never moved. `--local` refuses a path that is the installed binary
  itself.

### Restart and roll over from an agent session

A `boundless` session's shell runs in an OS sandbox that cannot signal the daemon or write into
its data and install directories. The agent's `daemon` tool asks the daemon to act instead, and
the daemon runs it outside the sandbox:

- `restart` requests the same drained restart as `bound service restart`. The turn that asked
  finishes and saves its reply before the supervisor respawns the daemon.
- `rollover` with an absolute `path`, such as `<repo>/dist` after `bun run build`, checks that
  the path holds a compiled `bound` binary and that its `service preflight` passes against a copy
  of the database. Then it runs `bound service upgrade --local <path>` in the background: swap,
  drained restart, stability watch, and rollback on failure. The installed binaries are untouched
  if any check fails.
- When a `rollover` finishes, whether it succeeded or rolled back, the daemon that comes up
  afterwards wakes the session that asked, once, with the version, commit, result, and finish
  time. If that session has been deleted or can no longer be woken, the notice is dropped.
- `status` shows whether control is available, the daemon's pid and commit, the supervisor's
  pid, start time, and commit (marked `stale` when it differs from the daemon's), the last
  rollover result, and whether the last `service_env` change reached the respawned daemon. The
  upgrade writes its log to `<data_dir>/daemon-rollover.log`.
- `rollout_status`, like `boundctl rollout status`, lists every host's supervisor commit and
  `supervisor_stale` flag as that host's daemon reported them when it last started, so a stale
  supervisor on another host is visible from here. The supervisor also logs one
  `supervisor started` line with its pid, commit, and capabilities each time it starts.
- `service_env` sets (`set: ["KEY=VALUE"]`) or removes (`unset: ["KEY"]`) operational variables
  in `<data_dir>/service.env`, then requests the same drained restart so the new daemon picks them
  up. It accepts only `BOUND_MEMORY_LOG_MS`, `BOUND_HEAP_SNAPSHOT_DIR`,
  `BOUND_HEAP_SNAPSHOT_RSS_MB`, and `BOUND_LOG_MAX_SIZE`, and checks each value before writing. It
  never shows existing values. The respawned daemon checks its own environment for the change and
  logs a warning on a mismatch; `status` reports the result as `lastServiceEnv` (`applied` or
  `mismatch`, with key names only). When the running supervisor predates re-reading
  `service.env` on respawn, the reply says the change applies at the next supervisor restart; the
  next `bound service upgrade` replaces such a supervisor once it can re-execute. API keys and
  every other variable still go through `bound service install --env`. On Windows,
  `service_env` is refused; use `bound service install --env` from an elevated terminal.
- `service_reinstall` rewrites the launchd plist or systemd user unit for the daemon's own
  installed binary and config directory, as `bound service install` would, then has the supervisor
  drain the daemon and re-execute onto that binary, so a stale supervisor is replaced too. It
  refuses when no unit is installed, when the unit was not written by Bound or names another config
  directory, and when the unit runs a newer build than the daemon's (use `bound service upgrade`
  instead). An unchanged unit is left as is. On Linux it runs `systemctl --user daemon-reload`; on
  macOS launchd reads the new plist the next time it loads the agent. A supervisor that cannot
  re-execute gets a daemon-only restart. With `set` and `unset`, it also makes the same
  `service.env` change as `service_env`, in the same restart. The change is checked first, and
  nothing is written if it is refused; other keys in `service.env` are kept. It is refused on
  Windows, where the service needs an elevated `bound service install`.
- While a `restart`, `rollover`, `service_env`, or `service_reinstall` is in progress, the others
  are refused until the daemon comes back.

All four actions refuse unless the daemon runs under `bound supervise`, and `rollover` and
`service_reinstall` refuse a daemon started from source. Local scripts can reach restart,
rollover, and reinstall at `GET /api/daemon/status`, `POST /api/daemon/restart`,
`POST /api/daemon/rollover` with a `{"path": "..."}` body, and `POST /api/daemon/reinstall` with
an empty body or `{"set": ["KEY=VALUE"], "unset": ["KEY"]}` (the `service_env` keys only; the
endpoint takes no paths). These routes answer only connections from the local machine, and each
`POST` must send the `x-bound-daemon-control: 1` header.

:::caution[Reverse proxies on the same host]
The loopback check trusts the TCP peer address of each connection. A reverse proxy running on
the same machine connects from loopback, so every request it forwards passes the check, including
requests from remote clients. If you front the web port with a local proxy, block
`/api/daemon/*` in the proxy.
:::

```bash
curl -X POST -H 'x-bound-daemon-control: 1' -H 'content-type: application/json' \
  -d '{"path": "/path/to/bound/dist"}' http://localhost:3001/api/daemon/rollover
curl -X POST -H 'x-bound-daemon-control: 1' -H 'content-type: application/json' \
  -d '{"set": ["BOUND_MEMORY_LOG_MS=30000"]}' http://localhost:3001/api/daemon/reinstall
```

## Collect heap snapshots

Set `BOUND_HEAP_SNAPSHOT_DIR` to an absolute directory to enable heap snapshots. Set
`BOUND_HEAP_SNAPSHOT_RSS_MB` to a positive number of MiB to capture when the daemon's
resident memory reaches that threshold. These variables are off by default. For a service,
pass them through `bound service install --env` or ask the agent to update the operational
service environment as described above.

Bound keeps the newest three snapshots in that directory, pruning older captures at daemon
startup and after each capture attempt. Later automatic captures can evict a manual capture.
Copy snapshots elsewhere before they rotate out if they are needed for a longer investigation.
Retention covers only regular files directly in the configured directory with Bound's snapshot
names; links, subdirectories, and other files are left alone. The snapshot directory itself
must not be a symbolic link.

Automatic captures are spaced at least 30 minutes apart within a daemon run, including when
memory stays above the threshold or repeatedly crosses it. Failed attempts and low-disk skips
also wait before retrying. To request a capture manually, create an empty `snapshot.request`
file in the snapshot directory. Bound consumes the request; manual requests bypass the
automatic cooldown but still use retention and the disk-space check.

Before generating a snapshot, Bound requires free space of twice its current resident memory
plus a 1 GiB reserve on the snapshot filesystem. This is a conservative estimate, not a
snapshot-size guarantee or a reservation against other writers. A low-disk capture is skipped
with a warning. Directory, capture, and pruning failures also produce warnings without
stopping the daemon.

Heap snapshots briefly pause the daemon and can contain secrets from memory. Store them in
a private directory. Open the `.heapsnapshot` files in Chrome DevTools to inspect them.

## Roll out a release across the cluster

`boundctl rollout set v0.0.280` upgrades every release host in the cluster, one at a time: spokes first in
lexical host-ID order, the hub last (or first with `--hub-first`, or the hub alone with `--hub-only`).
Hosts running a `dev` build are skipped unless cluster dev-mode is on and the host can upgrade itself.
Each host starts its upgrade once every eligible host ahead of it reports `upgraded` for the target.
You can expand a hub-only rollout to the rest of the cluster at the same version without restarting
an already-upgraded hub. Use `boundctl rollout status` to see which host each pending host is
waiting on; see [`boundctl rollout`](/bound/operations/cli/#roll-out-a-release-across-the-cluster).
The web UI offers the same controls under **Network > Rollout**, backed by `POST /api/rollout` (set a target),
`POST /api/rollout/resume`, and `POST /api/rollout/clear`. These endpoints and
`PUT /api/rollout/dev-mode` accept only connections from the host itself (a loopback peer), as
`/api/daemon` does. For a web server running directly on the host, open the web UI on `localhost`
to change the rollout. Docker port forwarding is not loopback from the container's point of view;
run `boundctl rollout` [inside the container](/bound/operations/run-in-container/#run-boundctl) instead.
Scripts calling these endpoints directly must send the `x-bound-rollout-control: 1` header and, with a body,
`content-type: application/json`; requests without them are refused, so a page on another site
cannot change the rollout through your browser.

### What a host will install

A rollout target replicates to every host, but each host decides for itself whether to install it,
before it downloads or runs anything:

- With no extra configuration, a host accepts only the official `bound-agents/bound` GitHub release
  for the target's version. A plain `boundctl rollout set v0.0.280` needs nothing more.
- A target that points at a fork (`--repo`), a mirror (`--artifact-url-template`,
  `--sha256sums-url`), or a signature location must fall under a `service.rollout.trusted_url_prefixes`
  entry on that host.
- A target that names a signing key is accepted only by hosts whose `service.rollout.signing_public_key`
  is that key. A host with a key configured verifies every rollout against it, whatever the target says,
  and looks for `SHA256SUMS.sig` beside `SHA256SUMS` when the target names no signature.
- A target older than the running version is refused unless `service.rollout.allow_downgrade` is set.
- Downloads may not be redirected off `https`. `SHA256SUMS` and its signature may be redirected only
  within the same origin, or from `github.com` to GitHub's release asset CDN.

For a GitHub fork, trust `https://github.com/OWNER/REPO/releases/download/` rather than the whole
repository. A broader prefix can also admit raw content from that fork. Setting `service.auto_rollout.repo`
does not grant trust: if the hub does not trust the release, it logs a refusal and does not set an
automatic target. For a cluster rollout, each participating spoke must opt in on its own.

A host that refuses an existing target halts the rollout and reports why. See the
[configuration reference](/bound/reference/configuration/#servicejs--servicejson).

### Cluster dev-mode

Cluster dev-mode is a replicated switch, off by default, set under **Network > Rollout** in the web UI
or with `PUT /api/rollout/dev-mode` (`{"enabled": true}`). While it is on:

- A compiled `dev` binary joins rollouts when it runs under `bound supervise` or has
  `BOUND_ROLLOUT_HOOK` set, and upgrades onto the release like any other host.
- A daemon that runs from source, or a compiled `dev` binary with neither a supervisor nor a hook,
  records itself as `skipped` so later hosts do not wait on it.
- Agents can set, resume, and clear rollouts through the `daemon` tool. With dev-mode off, the tool
  only reports rollout status.

To trigger rollouts automatically when a new GitHub release is published, enable `service.auto_rollout`
on the hub (`service.json` or the `service` section of `config.js`). With `scope: "hub"` (the default),
the hub polls `/releases/latest` using conditional `ETag` requests and writes a `hub_only` target once a
newer release with `SHA256SUMS` is published. See
[Configuration reference](/bound/reference/configuration/#servicejs--servicejson).

When it is a host's turn, its daemon starts `bound service upgrade` in the background, so the
host needs the compiled binary under `bound service install`. Its output goes to
`<data_dir>/rollout-upgrade.log`. The host stays `upgrading`, and the next host keeps waiting,
until the upgrade finishes. A rollback halts the rollout and files an advisory. Once the last host
in scope reports `upgraded`, the cluster clears the target on its own and `boundctl rollout status`
shows no target.

### Hosts that cannot replace their own binary

A hub in a container cannot swap its image from inside. Set `BOUND_ROLLOUT_HOOK` in the daemon's
environment to a shell command (`/bin/sh -c`; `cmd /c` on Windows), and the reconciler runs it
instead of `bound service upgrade`. The hook runs only after the target passes the host's trust
check, and receives the target in its environment:

| Variable | Value |
| --- | --- |
| `BOUND_ROLLOUT_VERSION` | `0.0.280` |
| `BOUND_ROLLOUT_TAG` | `v0.0.280` |
| `BOUND_ROLLOUT_ARTIFACT_URL_TEMPLATE` | The target's per-asset URL template |
| `BOUND_ROLLOUT_SHA256SUMS_URL` | The target's `SHA256SUMS` URL |
| `BOUND_ROLLOUT_SHA256SUMS_SIG_URL` | The signature URL the host requires, or empty |
| `BOUND_ROLLOUT_SIGNING_PUBLIC_KEY` | This host's `service.rollout.signing_public_key`, or empty |
| `BOUND_ROLLOUT_OUTCOME_FILE` | Where the hook must write its outcome for the next daemon |

Hook exit and outcome rules:

- A non-zero exit halts the rollout with the hook's last output lines as the error.
- A zero exit records nothing on its own. Once the new daemon proves stable (or the upgrade fails),
  the hook must write `{"version": "0.0.280", "ok": true}` (or `"ok": false` with an `"error"`
  field) to `BOUND_ROLLOUT_OUTCOME_FILE`.
- Until that file appears, the host stays `upgrading` and later hosts wait. An attempt with no
  outcome after 30 minutes halts the rollout.

A hook that recreates the container ends the daemon that ran it. Hand the upgrade work to a process
that outlives the container, and store the outcome file on a volume mounted at the same path in the
new container. For example, with the host's Docker socket and `/srv/bound` mounted into the
container:

```bash
BOUND_ROLLOUT_HOOK='docker run -d --rm -v /var/run/docker.sock:/var/run/docker.sock -v /srv/bound:/srv/bound -e BOUND_ROLLOUT_TAG -e BOUND_ROLLOUT_VERSION -e BOUND_ROLLOUT_OUTCOME_FILE docker:cli sh /srv/bound/upgrade.sh'
```

In this example, `upgrade.sh` pulls `ghcr.io/example/bound:$BOUND_ROLLOUT_TAG`, runs
`docker compose -f /srv/bound/compose.yml up -d --no-deps bound`, waits for the new container to
stay healthy, and writes the outcome (or rolls back to the previous image and writes `"ok": false`
if it fails). After a healthy upgrade it removes the obsolete images it owns and keeps the
rollback image, so repeated rollouts do not fill the disk.

The image must stamp the release version into the build, because the rollout gate checks each
host's reported release version; a source-built `dev` image never matches a target. For a complete
container deployment and `upgrade.sh` setup using the official GHCR image, see
[Run Bound in a container](/bound/operations/run-in-container/).

## Read the logs

The service writes two logs:

| Log | Contents |
| --- | --- |
| `<data_dir>/service.log` | Supervisor messages and anything the daemon prints to stdout or stderr |
| `<config_dir>/../logs/bound.log` | The daemon's structured log, the same file `bound start` writes when run from the init root |

The agent's [`logs` tool](/bound/reference/agent-tools/) with `source: "supervisor"` searches
only known service events and validated fields. Read `service.log` on the host when you need the
raw stdout, stderr, or full startup error. Time bounds exclude events without timestamps.

When the daemon stops responding, look in `service.log` for `event_loop_blocked` and
`event_loop_recovered`. The watchdog writes there even while the daemon cannot write to
`bound.log`. A report includes the operation and thread ID prefix when known. With
`OTEL_ENABLED=1`, check `bound.event_loop.delay` for the `p99` and `max` timer delays after recovery.

Bound rotates `bound.log` by size. When the active file would grow past the limit, it becomes
`bound.log.1`, older files shift up one number, and the oldest is deleted. The defaults are 50 MiB
per file and 5 files in total, about 250 MiB for the structured log. If the rename fails, for
example because another program holds `bound.log` open on Windows, Bound keeps writing to the same
file, leaves the older files untouched, and tries again after the file grows by another full limit.
Set these in `service.env` (or the shell that runs `bound start`) to change the policy:

| Variable | Default | Meaning |
| --- | --- | --- |
| `BOUND_LOG_MAX_SIZE` | `50M` | Size of each file, in bytes or with a `k`, `m`, or `g` suffix. `0` turns rotation off. |
| `BOUND_LOG_MAX_FILES` | `5` | Files kept, counting the active `bound.log`. |

Bound does not rotate `service.log`. The service manager (launchd, systemd, or the Windows
service host) holds it open and appends to it. Rotate it with the platform's tool, for example a
`newsyslog.d` entry on macOS or a `logrotate` rule with `copytruncate` on Linux.

## Change the binary or config directory

Install refuses to overwrite a unit that runs a different binary or config directory. After
moving the binary or the config, rerun install with `--force` (which also allows replacing a
release service binary with an older or `dev` build):

```bash
bound service install --config-dir ~/new/bound/config --force
```

Reinstalling with the same binary and config directory needs no flag; it picks up the new
`PATH` and restarts the service.

## Troubleshooting

### Missing provider credentials under the service

A provider fails with missing credentials under the service but works from an interactive shell. The
service does not read `.zshrc`, `.bashrc`, or `.profile`. Add the variable with
`bound service install --env NAME`, or edit `service.env` directly.

### Supervisor exits with a `chmod 600` message

The supervisor refuses to start because `service.env` is readable by other users. Run the
`chmod 600` command printed in the error message, then start the service again.

### Supervisor exits with `invalid environment variable name`

The supervisor rejects `service.env` because a line has invalid syntax. Format each line as
`KEY=VALUE` with no leading whitespace and no `export` prefix. Values are taken literally, without
quote or `$` expansion.

### Upgrade fails with `preflight of the new binary exited 1`

An upgrade stops before replacing the binary because the new release could not load the
configuration or migrate a copy of the database. The output names the failing file or migration,
and the running service stays unchanged. Run the same check by hand against a copy of the database:

```bash
bound service preflight --config-dir ~/bound/config --db-path /tmp/bound-copy.db
```

### macOS: install fails with `Bootstrap failed: 5: Input/output error`

Installing or reinstalling on macOS fails because launchd has not finished unloading the previous
instance. Wait a few seconds and run `bound service install` again.

For every flag, see [CLI and operations](/bound/operations/cli/#bound-service).
