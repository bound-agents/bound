---
title: Run Bound as a service
description: Install Bound as a per-user launchd or systemd service that starts at login or boot and restarts after a crash.
---

Use this guide to run `bound start` as a per-user service on macOS or Linux. The service
starts at user login (macOS) or when the machine boots (Linux, with lingering), restarts
the daemon after a crash, and lets the daemon restart itself in place.

Windows service support is not available.

## Prerequisites

- The compiled `bound` binary from a release download or `just install`. `bound service install`
  refuses to run from a source checkout, because the unit records the binary's path.
- A config directory created by `bound init`, containing `allowlist` and `model_backends`.
- macOS: a logged-in GUI session (the service is a LaunchAgent in your user domain).
- Linux: a systemd user manager (`systemctl --user` works in your session).

## How the service is put together

The unit does not run `bound start` directly. It runs `bound supervise`, which starts
`bound start` as a child process:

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
  your shell history.
- `--env-file FILE` merges `KEY=VALUE` lines from a file.

Variables already in `service.env` are kept; `--env-file` values override them, and `--env`
values override both. The file is written with mode `0600`.

On Linux, install also runs `loginctl enable-linger <user>`, so the user manager keeps the
service running after logout and starts it at boot. If the system refuses (for example,
through polkit), install prints a warning with the `sudo` command to run and still succeeds.
Pass `--no-linger` to skip this step.

Install prints the unit path, the environment file, and both log paths.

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

Open [http://localhost:3001](http://localhost:3001) to confirm the web UI is up.

## 3. Restart, stop, and remove

```bash
bound service restart     # the daemon stops gracefully and the supervisor respawns it
bound service stop        # stop until the next login (macOS) or boot (Linux)
bound service uninstall   # stop and remove the unit
```

`bound service stop` leaves the unit installed. On Linux, `systemctl --user start bound.service`
starts it again. `bound service uninstall` keeps `service.env` unless `--purge-env` is passed,
and it never disables lingering, because other user services may depend on it.

## Upgrade to a new release

Run `bound service upgrade` with the installed `bound` binary while the service is running:

```bash
bound service upgrade --config-dir ~/bound/config                    # latest release
bound service upgrade --config-dir ~/bound/config --version v0.0.277 # a specific tag
```

The upgrade runs these steps in order and stops at the first failure:

1. Resolve the release through the GitHub API and pick the asset for this host: `darwin-arm64`,
   `linux-amd64`, or `linux-arm64`.
2. Download `SHA256SUMS`, `bound-<target>`, and `boundctl-<target>` / `boundless-<target>` for
   whichever of those is installed beside `bound`. Every digest must match `SHA256SUMS` before
   anything is written to disk.
3. Write the verified binaries beside the installed ones as `<binary>.next`, at mode `0755`.
4. Copy the live database with SQLite `VACUUM INTO` to a temporary directory, and run
   `bound service preflight` from the staged binary against the copy. Preflight loads the
   configuration and applies the new schema and startup migrations, so a release that cannot
   start on this database fails here.
5. Copy each installed binary to `<binary>.prev`, then rename each `<binary>.next` over the
   installed path.
6. Restart the daemon under the supervisor and watch `<data_dir>/supervisor.json` until the new
   daemon has stayed up for 10 seconds.

A failure in steps 1 through 4 removes the staged files and leaves the installed binaries and the
running service untouched. A failure in step 6 restores every `<binary>.prev` copy, restarts the
daemon on it, and exits `1` with both the upgrade error and the rollback result. Step 6 fails when
the restart reports `crash`, `stop`, or `restart-storm`, when no new daemon appears within
`--readiness-timeout` milliseconds (default `30000`), or when the new daemon exits or respawns
during the stability window.

The `.prev` copies stay after a successful upgrade. To return to the previous release by hand,
move each `.prev` file over its binary and run `bound service restart`.

`--repo owner/repo` installs from a fork's releases. Upgrade requires the compiled binary,
because it replaces the file at its own path, and it is not available on Windows.

For a mirror, pass `--artifact-url-template` and `--sha256sums-url`; add `--sha256sums-sig-url`
and `--signing-public-key` to require an ML-DSA-87 signature over `SHA256SUMS`. See
[`bound service`](/bound/guides/cli-operations/#bound-service) for the flags.

## Roll out a release across the cluster

`boundctl rollout set v0.0.280` upgrades every host in the cluster, one at a time: spokes first in
`site_id` order, the hub last (or first with `--hub-first`). Each host's daemon runs a reconciler
that starts its own upgrade once every host before it reports `upgraded` for the target. Watch progress with
`boundctl rollout status`; the commands are listed under
[`boundctl rollout`](/bound/guides/cli-operations/#roll-out-a-release-across-the-cluster).

When it is a host's turn, its daemon starts `bound service upgrade` as a detached process with the
target's URLs and `--outcome-file <data_dir>/rollout-outcome.json`. The upgrade runs the steps
above, so the host needs the compiled binary under `bound service install`. Its output goes to
`<data_dir>/rollout-upgrade.log`. The new daemon boots before the upgrade finishes its stability
watch, so the host stays `upgrading` and the next host keeps waiting until the outcome file lands.
The daemon running at that point reads it: the new daemon records `upgraded` on an `ok: true`
outcome for the target, and the old daemon after a rollback writes the halt and files the
advisory. A host that runs `bound` from source halts the rollout with that reason instead.

### Hosts that cannot replace their own binary

A hub in a container cannot swap its image from inside. Set `BOUND_ROLLOUT_HOOK` in the daemon's
environment to a shell command (`/bin/sh -c`; `cmd /c` on Windows), and the reconciler runs it
instead of `bound service upgrade`. The hook receives the target in its environment:

| Variable | Value |
| --- | --- |
| `BOUND_ROLLOUT_VERSION` | `0.0.280` |
| `BOUND_ROLLOUT_TAG` | `v0.0.280` |
| `BOUND_ROLLOUT_ARTIFACT_URL_TEMPLATE` | The target's per-asset URL template |
| `BOUND_ROLLOUT_SHA256SUMS_URL` | The target's `SHA256SUMS` URL |
| `BOUND_ROLLOUT_SHA256SUMS_SIG_URL` | The signature URL, or empty |
| `BOUND_ROLLOUT_SIGNING_PUBLIC_KEY` | The ML-DSA-87 key, or empty |
| `BOUND_ROLLOUT_OUTCOME_FILE` | Where the hook must write its outcome for the next daemon |

A non-zero exit halts the rollout with the hook's last output lines as the error. A zero exit
records nothing: the hook must write `{"version": "0.0.280", "ok": true}` (or `"ok": false` with an
`"error"`) to `BOUND_ROLLOUT_OUTCOME_FILE` once the new daemon has proven stable, or once the
upgrade failed. Until that file appears the host stays `upgrading` and no later host starts; an
attempt with no outcome after 30 minutes halts the rollout. A hook that recreates the container
ends the daemon that ran it, so it has to hand the work to something that outlives the container
and keep the outcome file on a volume the new container mounts at the same path. For example, with
the host's Docker socket and `/srv/bound` mounted into the container:

```bash
BOUND_ROLLOUT_HOOK='docker run -d --rm -v /var/run/docker.sock:/var/run/docker.sock -v /srv/bound:/srv/bound -e BOUND_ROLLOUT_TAG -e BOUND_ROLLOUT_VERSION -e BOUND_ROLLOUT_OUTCOME_FILE docker:cli sh /srv/bound/upgrade.sh'
```

where `upgrade.sh` pulls `ghcr.io/example/bound:$BOUND_ROLLOUT_TAG`, runs
`docker compose -f /srv/bound/compose.yml up -d --no-deps bound`, waits for the new container to
stay healthy, and writes the outcome (rolling back to the previous image and writing `"ok": false`
if it does not).

The image must stamp the release version into the build, because the gate compares
`hosts.version`; a source-built `dev` image never matches a target.

## Read the logs

The service writes two logs:

| Log | Contents |
| --- | --- |
| `<data_dir>/service.log` | Supervisor messages and anything the daemon prints to stdout or stderr |
| `<config_dir>/../logs/bound.log` | The daemon's structured log, the same file `bound start` writes when run from the init root |

## Change the binary or config directory

Install refuses to overwrite a unit that runs a different binary or config directory. After
moving the binary or the config, rerun install with `--force`:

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

`service.env` is readable by
other users. Run the `chmod 600` command from the message; the supervisor refuses the file
until then.

### Supervisor exits with `invalid environment variable name`

Each `service.env` line must
be `KEY=VALUE` with no leading whitespace and no `export` prefix. Values are taken literally:
quotes and `$` are not processed.

### Upgrade fails with `preflight of the new binary exited 1`

The new release could not load
the configuration or migrate a copy of the database. The output names the failing file or
migration; the running service is unchanged. Run the same check by hand against a copy of the
database:

```bash
bound service preflight --config-dir ~/bound/config --db-path /tmp/bound-copy.db
```

### macOS: install fails with `Bootstrap failed: 5: Input/output error`

launchd had not
finished unloading the previous instance. Wait a few seconds and run install again.

For every flag, see [CLI and operations](/bound/guides/cli-operations/#bound-service).
