---
title: Run Bound as a service
description: Install Bound as a per-user launchd or systemd service that starts at login or boot and restarts after a crash.
---

Use this guide to run `bound start` as a per-user service on macOS or Linux. The service
starts when you log in (macOS) or when the machine boots (Linux, with lingering), restarts
the daemon after a crash, and lets the daemon restart itself in place.

Windows service support is not available yet; it is tracked in
[#27](https://github.com/bound-agents/bound/issues/27).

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
service running after you log out and starts it at boot. If your system refuses (for example,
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
starts it again. `bound service uninstall` keeps `service.env` unless you pass `--purge-env`,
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

**A provider fails with missing credentials under the service but works from your shell.** The
service does not read `.zshrc`, `.bashrc`, or `.profile`. Add the variable with
`bound service install --env NAME`, or edit `service.env` directly.

**The supervisor exits at startup with a `chmod 600` message.** `service.env` is readable by
other users. Run the `chmod 600` command from the message; the supervisor refuses the file
until then.

**The supervisor exits with `invalid environment variable name`.** Each `service.env` line must
be `KEY=VALUE` with no leading whitespace and no `export` prefix. Values are taken literally:
quotes and `$` are not processed.

**Upgrade fails with `preflight of the new binary exited 1`.** The new release could not load
your configuration or migrate a copy of your database. The output names the failing file or
migration; the running service is unchanged. Run the same check by hand against a copy of the
database:

```bash
bound service preflight --config-dir ~/bound/config --db-path /tmp/bound-copy.db
```

**macOS: install fails with `Bootstrap failed: 5: Input/output error`.** launchd had not
finished unloading the previous instance. Wait a few seconds and run install again.

For every flag, see [CLI and operations](/bound/guides/cli-operations/#bound-service).
