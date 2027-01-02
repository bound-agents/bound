---
title: CLI and operations
description: Command reference for initializing, running, inspecting, and maintaining Bound.
---

This reference covers the commands and network environment variables for Bound's three
binaries. It describes command scope and effects for lookup; use the linked guides for
procedures. Some operations change synchronized cluster state or rewrite local data, so
review command-specific safety notes and use preview modes where provided.

| Binary | Scope |
| --- | --- |
| `bound` | Initialize configuration, run one Bound server, and run health checks |
| `boundctl` | Perform cluster and data operations |
| `boundless` | Connect a terminal or Agent Client Protocol (ACP) editor to a running server |

Run any binary with `--help` for the command list built into that version. For `bound` and
`boundctl`, `COMMAND --help` (for example `boundctl webhook create --help`) lists that
command's flags, arguments, and defaults; a command family such as `boundctl webhook --help`
lists its subcommands. Flags may appear before or after positional arguments. An
unregistered flag, or a value flag such as `--model` given without a value, fails with exit
code 1 instead of being ignored.

Run any binary with `--version` (or `-V`) to print one line naming the binary, its release
version, commit, and build time, then exit 0:

```text
bound 0.0.274 (fabbff8e, built 2026-11-29T06:00:00.000Z)
```

Release builds stamp the version from the `BOUND_RELEASE_VERSION` build variable; a binary
built from a checkout without it, or run from source, reports `dev`. `boundless --version`
prints the version and exits even when combined with `--acp`, so it never starts the ACP
server.

`bound --licenses` and `boundctl --licenses` print the licence notices of the third-party
programs the binary embeds for sandbox guests (today `jq`, with the notices for the code
linked into it), then exit 0.

For where these processes and their state run, see
[System model](/bound/concepts/system-model/). For task and agent-turn semantics, see
[Agent loop and work lifecycle](/bound/concepts/agent-system/).

## Release artifacts

Each [GitHub release](https://github.com/bound-agents/bound/releases) attaches 14 binaries
and one `SHA256SUMS` file. Binaries are named `<binary>-<target>`:

| Target | Runner | Files |
| --- | --- | --- |
| `linux-amd64` | Ubuntu 24.04 x64 | `bound-linux-amd64`, `boundctl-linux-amd64`, `boundless-linux-amd64` |
| `linux-arm64` | Ubuntu 24.04 arm64 | `bound-linux-arm64`, `boundctl-linux-arm64`, `boundless-linux-arm64` |
| `darwin-arm64` | macOS on Apple Silicon | `bound-darwin-arm64`, `boundctl-darwin-arm64`, `boundless-darwin-arm64` |
| `windows-x64` | Windows Server 2022 x64 | `bound-windows-x64.exe`, `boundctl-windows-x64.exe`, `boundless-windows-x64.exe`, `bound-lowbox-windows-x64.exe`, `bound-service-windows-x64.exe` |

There is no Intel macOS or Windows arm64 build.

### Verify a download

Before running a downloaded binary, verify its GitHub artifact attestation. Install the
[GitHub CLI](https://cli.github.com/) and authenticate with `gh auth login`. From the download
directory, run the following commands. Replace `bound-linux-amd64` with the filename of each
binary downloaded, including any Windows helpers:

```bash
gh attestation verify bound-linux-amd64 --repo bound-agents/bound --signer-workflow bound-agents/bound/.github/workflows/release.yml --deny-self-hosted-runners
gh attestation verify SHA256SUMS --repo bound-agents/bound --signer-workflow bound-agents/bound/.github/workflows/release.yml --deny-self-hosted-runners
```

To verify the exact release commit as well, add `--source-digest` with the full commit SHA for
the release tag from a trusted source. Use the commit SHA rather than the tag ref: a release
can be built from a branch before its tag exists. Stop if verification fails. A release
published without attestations cannot be authenticated this way.

Passing attestation verification does not prove that the build passed the CI gate or came
from `main`.

Verify the downloads against the authenticated `SHA256SUMS` from the same directory;
`--ignore-missing` skips assets that were not downloaded:

```bash
sha256sum -c SHA256SUMS --ignore-missing         # Linux
shasum -a 256 -c SHA256SUMS --ignore-missing     # macOS
```

On Windows, run `Get-FileHash -Algorithm SHA256 .\bound-windows-x64.exe` and compare its hash
with the entry for that filename in `SHA256SUMS`. Repeat for each downloaded binary.

The install scripts and `bound service upgrade` check `SHA256SUMS` for official downloads.
They do not verify GitHub attestations. To require publisher verification, verify downloads
before a manual install or an [upgrade from a local build](/bound/operations/run-as-service/#upgrade-from-a-local-build).

The macOS binaries are ad-hoc signed but not notarized. Remove the download quarantine
attribute before the first run, for example `xattr -d com.apple.quarantine bound-darwin-arm64`.

`boundless-windows-x64.exe` embeds the AppContainer lowbox helper, so
`bound-lowbox-windows-x64.exe` is optional. Download it only to point `BOUND_LOWBOX_HELPER`
at a specific helper, or to place it beside `boundless.exe` as `bound-lowbox.exe`.

`bound-windows-x64.exe` embeds the Windows service host, so `bound-service-windows-x64.exe`
is also optional. Download it only to point `BOUND_SERVICE_HELPER` at a specific helper, or to
place it beside `bound.exe` as `bound-service.exe`.

Releases also publish multi-architecture Linux container images (`linux/amd64` and `linux/arm64`)
at `ghcr.io/bound-agents/bound:<version>` and `ghcr.io/bound-agents/bound:latest`. See
[Run Bound in a container](/bound/operations/run-in-container/) for Docker Compose deployment.

### Cutting a release

The `CI` workflow must be green on the release commit before a release builds. Push a
`vX.Y.Z` tag, or run the `Release` workflow manually with a `version` input. Both start by
checking for a successful `CI` run on that commit and stop before any build if they find none:

- If CI is still running, the release fails with `CI has not finished`. Wait for CI to pass,
  then re-run the release.
- If CI failed or never ran on the commit, the release fails and names the CI run and its
  conclusion, or reports that no CI run was found.

For an emergency release from a commit without green CI, run the workflow manually with
`force` set to `true`. The release logs a warning and skips the check. A tag push always
enforces it.

## `bound`

### `bound init`

Create a configuration directory:

```text
bound init [--ollama | --bedrock [--region REGION] | --cerebras | --zai | --opencode-go | --umans | --hub] [OPTIONS]
```

Without a preset flag, `bound init` configures no local inference: it writes
`models: { backends: [], default: "" }`. The host can use models on other hosts in its cluster,
or you can add a backend to the `models` section later. Pass at most one preset flag.

| Preset flag | Purpose |
| --- | --- |
| `--ollama` | Local Ollama backend |
| `--bedrock --region REGION` | AWS Bedrock through the AWS SDK credential chain |
| `--cerebras` | Cerebras Cloud using `CEREBRAS_API_KEY` |
| `--zai` | z.AI using `ZAI_API_KEY` |
| `--opencode-go` | OpenCode Go |
| `--umans` | Self-configuring umans.ai backend using `UMANS_API_KEY` |
| `--hub` | Relay hub with no local inference backend; prints hub setup steps |

Common options:

| Option | Purpose |
| --- | --- |
| `--name NAME` | Set the operator name: the default web user's ID and display name in `allowlist`. Defaults to `$USER`, then `operator`. Does not set the host name, which Bound reads from the operating system |
| `--with-sync` | Add a spoke-oriented `sync` section template to `config.js` |
| `--with-psk` | With `--with-sync` on a spoke, also generate the optional sync pre-shared key `data/host.psk` and print it once for the hub's `psk` section in `config.js` or `config.json` |
| `--with-mcp` | Add an `mcp` section template to `config.js` |
| `--force` | Replace existing generated config files |
| `--config-dir DIR` | Use a config directory other than `config/` |

Examples:

```bash
bound init
bound init --with-sync --name alice
bound init --ollama
bound init --bedrock --region us-west-2 --name alice
bound init --hub --name alice
```

### `bound start`

Start the server:

```text
bound start [--config-dir DIR] [--reseed [--reseed-without-backup]]
```

Use `--reseed` to repair a spoke by replacing its local replica with a full snapshot from
the hub. Stop Bound and close `boundctl`, `sqlite3`, and other database tools first. Bound
saves a copy at `data/bound.db.backup.*` that includes every committed change, and checks
both the original database and the copy before deleting anything. If another process is
using or changing the database, Bound stops. Existing backups and host keys are kept.

Reseed requires `data/bound.db` to be a regular file. If it is a symbolic link, Bound stops
without changing anything. Move the real database, with any `-wal`, `-shm`, and `-journal`
files beside it, to that path and retry.

Before reseeding, make sure the data volume has free space for one more full copy of the
database, plus twice the size of `bound.db-wal` if that file exists. The new replica reuses
the space freed by the old one, but needs more if the hub holds more data than this host.
The backup stays until you delete it. If an earlier reseed was killed partway through its
backup, the next `--reseed` removes the leftover `bound.db.reseed-staging.*` directory.

If the backup fails, Bound stops before wiping the replica. Free disk space or fix the
backup error and retry.

If Bound reports that the database is damaged, retrying does not help. To keep the chance
of recovering local data, copy `bound.db` and any `bound.db-wal`, `bound.db-shm`, and
`bound.db-journal` files to another volume. Then discard the replica without a backup:

```bash
bound start --reseed --reseed-without-backup
```

Anything not synced to the hub may be lost. If a wipe is interrupted or a database file
cannot be removed, ordinary startup stops and `bound.db` may be left read-only. Release any
locks or fix file permissions, then retry `bound start --reseed` to finish the wipe.

To restore the original replica by hand, choose the backup made before the wipe, not
one made on retry:

1. Stop Bound.
2. In the data directory, move aside `bound.db` if it exists.
3. Remove `bound.db-wal`, `bound.db-shm`, `bound.db-journal`, and
   `bound.db.reseed-in-progress` if present.
4. Copy the chosen backup to `bound.db`. Keep the backup file.
5. Start Bound normally, without `--reseed`.

The process handles `SIGINT` and `SIGTERM` with graceful shutdown. To keep it running across
reboots, install it as a service with [`bound service install`](#bound-service).

### `bound supervise`

Run `bound start` as a child process and respawn it when it asks to restart:

```text
bound supervise [--config-dir DIR]
```

Service units run this command, and it is rarely run by hand. The supervisor starts
`<binary> start --config-dir DIR`, layers `<data_dir>/service.env` over its own environment, and
respawns the daemon when it asks to restart. A daemon that restarts more than 5 times within 60
seconds makes the supervisor exit. `SIGTERM` and `SIGINT` stop the daemon gracefully, and `SIGHUP`
reloads its configuration. `<data_dir>` is the `data/` directory beside `DIR`.

`service.env` holds one `KEY=VALUE` per line. On macOS and Linux, the supervisor refuses a
`service.env` that other users can read; run `chmod 600` on it.

### `bound service`

Manage Bound as a system-managed service: a per-user launchd LaunchAgent on macOS, a
`systemd --user` unit on Linux, or a Windows Service Control Manager (SCM) service (`Bound`) on
Windows. For the full procedure, see [Run Bound as a service](/bound/operations/run-as-service/).

```text
bound service install [--config-dir DIR] [--env KEY[=VALUE]]... [--env-file FILE] [--no-linger] [--force]
bound service uninstall [--config-dir DIR] [--purge-env]
bound service status [--config-dir DIR]
bound service stop
bound service start [--config-dir DIR]
bound service restart [--config-dir DIR] [--no-wait]
bound service upgrade [--config-dir DIR] [--version TAG] [--repo OWNER/REPO] [--readiness-timeout MS] [--local PATH]
bound service preflight [--config-dir DIR] --db-path FILE [--read-only-live]
```

| Command | Effect |
| --- | --- |
| `install` | Merges `--env-file`, then each `--env`, over the existing `service.env` and restricts its permissions (`0600` on macOS and Linux; Windows ACL on Windows). Registers the service to run `bound supervise` and starts it. |
| `uninstall` | Stops and removes the unit or Windows service. Keeps `service.env` unless `--purge-env` is set, which also deletes temporary copies an interrupted write left beside it. |
| `status` | Prints the manager state, supervisor record, and whether the daemon PID in `bound.pid` is alive. Exits `0` when running, `3` when installed but stopped, and `1` when not installed. |
| `stop` | Stops the service. It starts again at the next login (macOS) or boot (Linux and Windows). |
| `start` | Starts the installed service, including one whose daemon failed to boot and left no PID for `restart` to signal. Exits `1` without starting anything when the daemon in `bound.pid`, the supervisor, or the service manager already reports it running. |
| `restart` | Signals a supervised daemon to stop gracefully so the supervisor respawns it. Waits for the respawn unless `--no-wait` is set. |
| `upgrade` | Downloads a release (or reads a local build with `--local`), verifies it against `SHA256SUMS`, preflights it on a copy of the database, swaps it in, and restarts the daemon. Restores the previous binaries and restarts again if the new daemon does not stay up. |
| `preflight` | Loads `<data_dir>/service.env`, validates the configuration, and opens `--db-path` the way `bound start` does, including schema and startup migrations, then exits `0`, or `1` with the error. Starts no servers. With `--read-only-live`, it validates the same configuration and only reads `--db-path`: exits `0` when opening it would migrate nothing, `2` when a full preflight against a copy is needed, and `1` when the configuration or `service.env` fails. |

Notes on `install`:

- It requires the compiled `bound` binary, because the unit records the binary's path.
- It checks that `DIR` holds `config.js` or `config.json` (or legacy `allowlist` and `model_backends` files) without loading them.
- A bare `--env KEY` copies the value from the current environment. If `KEY` is not set there,
  install fails and names both fixes: pass `--env KEY=<value>`, or export `KEY` first. When
  `service.env` already holds `KEY`, omitting the flag keeps that value.
- Values from `service.env` never appear in the unit file.
- It refuses to replace a unit that runs a different binary or config directory unless `--force`
  is set.
- On Windows the service runs from `<data_dir>\bin`. Install copies binaries there only when
  run from another directory. It prints the incoming binary's version, commit, and build time, and those of
  the service binary it replaces. It refuses to replace the service binary with an older build,
  names both versions, and points at `bound service upgrade`. Two releases compare by version;
  a `dev` build (such as `just install` output) compares by build time, so a build of current
  main replaces a release and a stale one does not. `--force` allows the downgrade and prints a
  warning.
- On Windows, install replaces a running service's `bound-service.exe` by renaming the in-use
  copy aside to `bound-service.exe.<ts>.old`; a later install deletes it.

Notes on `upgrade`:

| Flag | Default | Purpose |
| --- | --- | --- |
| `--version TAG` | `latest` | Release tag to install. A bare `0.0.277` is read as `v0.0.277`. |
| `--repo OWNER/REPO` | `bound-agents/bound` | GitHub repository whose releases to install |
| `--readiness-timeout MS` | `service.drain_timeout_ms` + `60000` | How long the restart may take to report a respawned daemon. The default outlasts the graceful drain, so a restart during a long turn is not read as a failure. An explicit value is used as given; when it is shorter than the default, the upgrade logs a warning before the swap, because a restart that outlasts it rolls back mid-drain and the rollback's second restart signal skips the drain and kills the running turn. |
| `--artifact-url-template URL` | none | Download each binary from this URL instead of the GitHub API. `{asset}`, `{tag}` (`v0.0.280`), and `{version}` (`0.0.280`) are substituted. Needs `--sha256sums-url`. |
| `--sha256sums-url URL` | none | `SHA256SUMS` location for `--artifact-url-template` |
| `--sha256sums-sig-url URL` | none | Detached ML-DSA-87 signature over the exact `SHA256SUMS` bytes, raw or base64. Needs `--signing-public-key`. |
| `--signing-public-key KEY` | none | Base64 SPKI ML-DSA-87 public key. A signature that does not verify fails the upgrade before any digest is trusted. |
| `--outcome-file PATH` | none | Write `{ version, ok, error, finished_at, replaced, skipped }` as JSON when the upgrade ends: `replaced` lists every binary it replaced, `skipped` the installed copies it left alone and why. The staged rollout uses it. |
| `--local PATH` | none | Install from a local build instead of a release: a directory such as `dist/` holding `bound` and the installed siblings, or one `bound` binary. Skips the GitHub lookup, the download, and `SHA256SUMS`. Cannot be combined with `--artifact-url-template` or `--sha256sums-sig-url`. See [Upgrade from a local build](/bound/operations/run-as-service/#upgrade-from-a-local-build). |

- It requires the compiled `bound` binary and a running supervised service for that binary.
  Release upgrades support `darwin-arm64`, `linux-amd64`, `linux-arm64`, and `windows-x64`;
  `--local` works on any host.
- It upgrades `boundctl` and `boundless` too when they sit in the same directory as `bound`.
- Before staging, it checks free space on the volume holding the binaries against the new
  binaries plus (off Windows) a `.prev` copy of each installed one, and exits `1` without writing
  anything when the volume is short, naming the required and available bytes.
- It replaces each installed binary atomically so a running process keeps its original file, and
  retains the previous binaries as `<binary>.prev`. A successful upgrade removes older `.prev`
  copies and leftover `.next`, `.tmp`, `.failed`, and `*.old` files.
- Before the swap, the new binary runs `bound service preflight --read-only-live` against the
  live `<data_dir>/bound.db`. When the database is already at the new binary's schema, the
  upgrade copies nothing and needs no free space for a copy. A configuration or `service.env`
  failure exits `1` without copying.
- When a schema migration is pending (or the new binary predates `--read-only-live`), the new
  binary runs `bound service preflight` against a copy of
  `<data_dir>/bound.db` made in a scratch directory inside `<data_dir>`, so the copy uses the
  database's volume. A failed preflight cleans up the staged files and exits `1` without
  restarting. Scratch directories left by an upgrade that crashed are removed by the next one.
- Before making that copy, it checks free space on `<data_dir>`'s volume against the
  database's in-use pages plus half again for the preflight's migration of the copy, plus 256 MiB
  for the running daemon. When the volume is short it exits `1` without copying, naming the
  required and available bytes. When free space cannot be read, the copy goes ahead without the
  check. The daemon-side rollover runs the same check.
- After the restart, the new daemon must stay up for 10 seconds and then answer `GET /api/status`
  within two minutes. If it crashes, stops, times out, hits a restart loop, or never answers,
  `upgrade` restores the `.prev` binaries, restarts the daemon on them, and
  exits `1`.

`preflight` writes to the database it opens. Point `--db-path` at a copy, never the live
`bound.db`, unless `--read-only-live` is set.

Unit locations:

| Platform | Unit | Commands used |
| --- | --- | --- |
| macOS | `~/Library/LaunchAgents/dev.bound.agent.plist` | `launchctl bootstrap`, `bootout`, `kickstart`, `kill`, `print` |
| Linux | `~/.config/systemd/user/bound.service` | `systemctl --user`, `loginctl enable-linger` |
| Windows | `HKLM\SYSTEM\CurrentControlSet\Services\Bound` | `sc.exe`, `icacls` |

On Linux, `install` runs `loginctl enable-linger` so the service runs without a login session;
a refusal prints a warning and the install still succeeds. `--no-linger` skips it, and
`uninstall` never disables linger.

On Windows, `install`, `uninstall`, `stop`, and `start` require an elevated Administrator terminal; `status`
and `restart` work without elevation.

Supervisor and manager output goes to `<data_dir>/service.log`. The daemon's own log stays at
`logs/bound.log` under the supervisor's working directory, the directory above `DIR`.

### `bound login`

Sign in with a ChatGPT subscription so a `chatgpt-oauth` backend can drive OpenAI models
without an API key:

```text
bound login --chatgpt [--token-store-path PATH] [--config-dir DIR]
```

`--chatgpt` runs the OAuth 2.0 Authorization Code + PKCE flow against `auth.openai.com` using a
loopback callback on `localhost:1455` and writes the token bundle (separate from
`~/.codex/auth.json`) to `<config-dir>/chatgpt-auth.json`. The running server refreshes the
access token automatically before expiry.

After signing in, add a backend with `provider: "chatgpt-oauth"` under `models.backends` in `config.js` or `config.json` (see the
[configuration reference](/bound/reference/configuration/#model_backendsjs--model_backendsjson)).

Sign in with a GitHub Copilot subscription so a `github-copilot` backend can drive Claude, GPT,
Gemini, Grok, and the `auto` selector without an API key:

```text
bound login --copilot [--token-store-path PATH] [--config-dir DIR]
```

`--copilot` runs the OAuth 2.0 Device Authorization flow against `github.com` using Bound's
public GitHub App. It prints a verification URL and a user code (and opens your browser), polls
for approval, validates the account's Copilot plan and API endpoint, and writes the token
bundle to `<config-dir>/copilot-auth.json`. The `ghu_` access token, rotating `ghr_` refresh
token, and expiry live in that Bound-owned file; the running server refreshes the access token
automatically before each expiry.

The Copilot API fronts several model families. Bound routes each model to the matching wire
surface automatically: Claude over Anthropic Messages, GPT-5.x and Grok over OpenAI
Responses, and the rest over chat completions. On a Free plan only zero-priced models (such as
`gpt-4.1`, `gpt-4o`, and `gpt-5.4-nano`) and the `auto` selector are callable; a paid plan
unlocks the rest. After signing in, add a backend with `provider: "github-copilot"` under `models.backends` in `config.js` or `config.json`.

`--token-store-path PATH` writes the token bundle to `PATH` instead of the provider default, so a
second account of the same provider can sign in without overwriting the first. An absolute path is
used as-is; a relative path resolves against `--config-dir`, the same rule `bound start` applies to
the backend's `token_store_path`. When the flag is set, the command prints the
`token_store_path: "<path>"` line to add to that backend. A backend whose store file holds no tokens
fails at startup with an error naming the file and the matching `bound login ... --token-store-path`
command. See
[multiple accounts on one host](/bound/getting-started/model-providers/#run-multiple-accounts-on-one-host).

Sign in a declared `chatgpt-oauth` or `github-copilot` backend on this host or any online peer
through a running local daemon:

```text
bound login --backend ID [--host HOST] [--url DAEMON_URL]
```

`--backend` targets a backend declared in the `models` config section on the local daemon or an online
cluster peer. When `--host` is omitted, a matching local backend takes precedence; otherwise the
backend ID must be unique across online peers. Pass `--host` with a host name or site ID to
select a specific peer. The declaring host runs the flow and writes tokens to its own token
store. For `chatgpt-oauth`, the local daemon catches the `localhost:1455` callback and relays it
to the declaring host, or prompts for the pasted redirect URL if no listener binds.

To sign in from the web UI instead, see
[Sign in from the web UI](/bound/getting-started/model-providers/#sign-in-from-the-web-ui).
Provider setup is covered in [Model providers](/bound/getting-started/model-providers/).

Authorize an OAuth-protected MCP server through a running local daemon:

```text
bound login --challenge ID [--url DAEMON_URL]
bound login --mcp SERVER [--url DAEMON_URL]
```

`--challenge` resolves a pending OAuth challenge raised by a tool call; `--mcp` raises and
resolves a challenge for a configured server ahead of its first use. Both open your browser for
consent, serve the loopback callback through the local daemon, and transfer the authorization
code to the host that owns the server. See
[Connect MCP servers](/bound/integrations/mcp-servers/#authenticate-with-oauth) for the full flow.

### `bound doctor`

Run read-only health and configuration checks across a Bound installation:

```text
bound doctor [--config-dir DIR] [--url URL] [--json]
```

| Flag | Default | Purpose |
| --- | --- | --- |
| `--config-dir DIR` | `config` | Configuration directory to inspect (resolves `data/` beside it) |
| `--url URL` | `http://localhost:$WEB_PORT` (or `3001`) | Local daemon web API base URL to probe |
| `--json` | off | Print the report as structured JSON |

Checks run in seven groups:

| Group | What it checks |
| --- | --- |
| `config` | Config directory presence and schema validation for `config.js` / `config.json` (and any legacy standalone files) covering `allowlist`, `models`, and each present optional section (`sync`, `keyring`, `psk`, `mcp`, `platforms`, `network`, `memory`) |
| `database` | Read-only open of `bound.db`, SQLite `quick_check`, WAL journal mode, oversized WAL file warning, `0600` permissions on `service.env` and `vault.key` (macOS and Linux), and vault readiness (presence, validity, and an active sealing key in `<data_dir>/vault.key` when live credentials exist) |
| `daemon` | Liveness of the PID in `bound.pid`, reachability of `<url>/api/status`, launchd, `systemd --user`, or Windows SCM service status, and version match between the installed binary and the running daemon |
| `models` | OAuth token stores (`chatgpt-oauth`, `github-copilot`), non-empty API keys, reachability of local backend URLs such as Ollama, and local model readiness reported by the running daemon |
| `sync` | Hub or spoke role, ML-DSA-87 keys in `keyring`, matching hub entry, `host.psk` or the `psk` section, configured vs. booted crypto suite, and peer sync freshness and errors |
| `mcp` | Host-local and cluster-registered MCP servers vs. connected servers on a running daemon, malformed cluster remote MCP registrations, pending MCP OAuth challenges, and configured platform connectors |
| `sandbox` | WebAssembly JSPI (`unkernel`) support for `bms_bash` and host write-confinement readiness for `boundless` (`sandbox-exec` on macOS, `bwrap` and user namespaces on Linux, `bound-lowbox.exe check-host` on Windows) |

Each check reports `pass`, `warn`, `fail`, or `skip`, and non-passing checks include a suggested
follow-up command. Output is redacted before printing: API keys, OAuth tokens, pre-shared keys,
`service.env` values, secret environment variables, and credential-shaped strings are replaced with
`[redacted]` in both text and JSON output.

Exit codes:

| Exit code | Meaning |
| --- | --- |
| `0` | No check failed (`warn` and `skip` results still exit `0`) |
| `1` | One or more checks failed, or the report could not be collected |

With `--json`, the command prints a single JSON object containing overall status, per-status counts,
and the ordered check list:

```json
{
  "ok": true,
  "counts": { "pass": 14, "warn": 1, "fail": 0, "skip": 3 },
  "checks": [
    {
      "group": "config",
      "id": "config.allowlist",
      "status": "pass",
      "summary": "allowlist loads and validates"
    },
    {
      "group": "daemon",
      "id": "daemon.pid",
      "status": "warn",
      "summary": "no daemon PID in /var/lib/bound/data/bound.pid",
      "remediation": "bound start (or bound service install)"
    }
  ]
}
```

Each entry in `checks` includes `group`, a stable `id`, `status`, `summary`, and an optional
`remediation` string when a follow-up action applies.

## `boundctl`

Unless a command says otherwise, `boundctl` operates on `config/` and `data/` in the
current directory. In the commands below, a **host** is a running Bound instance, the **hub**
is the host that coordinates replication, and other synchronized hosts are **spokes**.
Cluster-wide commands take effect through synchronized state as noted; consult
[System model](/bound/concepts/system-model/) for the underlying host and state boundaries.

A command family run without a subcommand, such as `boundctl skill`, prints that family's usage
line and exits 1. Run `boundctl <family> --help` for every subcommand in the family.

Attach any flag value that starts with `-` using `=` (for example `--prompt=-terse`) so the CLI
does not parse it as a separate flag.

### `boundctl set-hub`

```text
boundctl set-hub HOST [--wait] [--timeout SECONDS]
```

Records `HOST` as the synchronized `cluster_hub` designation. It does not move any spoke
connection: each spoke keeps syncing with the URL in its own `sync.hub` config until you change
that config and restart Bound on the spoke. After the write, the command lists every other
registered host that still needs that change. Configure peer URLs and keys separately.

`--wait` polls the local synchronization records until every currently registered peer has a
sync timestamp newer than the designation, which confirms the designation replicated, not that
any spoke reconnected to `HOST`. With no registered peers it returns immediately. A timeout
produces a warning and leaves the new designation in place.

### `boundctl set-persona`

Read Markdown from a file:

```bash
boundctl set-persona --file persona.md
```

Or read it from standard input:

```bash
cat persona.md | boundctl set-persona
```

The persona is cluster-wide, applies on the next agent turn, and is capped at 64 KB.

### `boundctl set-agent-name`

Name the main agent:

```bash
boundctl set-agent-name Polaris
```

Remove the name and return to the default `agent` label:

```bash
boundctl set-agent-name --clear
```

The name is cluster-wide and reaches other hosts on the next sync. It is trimmed, must be 1 to
64 characters, and must not contain newlines or other control characters; an invalid name exits
with an error and changes nothing.
[`agent_name`](/bound/reference/configuration/#agent_name) describes the stored value.

### `boundctl stop` and `boundctl resume`

```bash
boundctl stop
boundctl resume
```

`stop` sets the cluster-wide emergency flag. Hosts stop autonomous task execution after
receiving the synced change; the web UI and manual commands remain available.

### `boundctl workspool`

Run these commands from an operator shell on the host that owns the queue. Pass `--data-dir DIR` after the subcommand if the host uses a data directory other than `data/`. The commands open the existing database and work even when the daemon is stopped.

```text
boundctl workspool list [--stale-ms MS]
boundctl workspool redrive --id ROW_ID
boundctl workspool redrive --kind KIND --all-dead-lettered
boundctl workspool purge [--kind KIND] --dead-lettered [--older-than MS]
boundctl workspool purge [--kind KIND] --all-unclaimed [--older-than MS] [--force]
```

- `list` shows dead letters and stale rows with payload excerpts. Treat the output as sensitive.
- `redrive` puts an eligible row back in the queue after you fix the cause of failure. It does not wake an idle thread. Inspect the row before replaying work that could repeat an external action. It rejects a chat-platform message (`intake`) that is more than 15 minutes old, because such a message no longer gets a reply.

  `redrive` prints one outcome per row: `redriven` when the row is back in the queue, `dead-lettered: ...` when a stuck transfer has used all its attempts and became a dead letter instead, or `rejected: ...` with the reason the row was left unchanged. It exits `1` if any selected row was not redriven.
- `purge` permanently deletes matching rows. `--all-unclaimed` also includes eligible old local pending work. `--force` removes the pending age floor and includes work queued for offline peers.

The sandbox command `workspool status` reports counts and ages only. It cannot show payloads, retry work, or delete rows.

### `boundctl guest-layer`

List shared guest layers or remove one distro's shared layer from an operator shell on an initialized host:

```text
boundctl guest-layer list [--config-dir DIR]
boundctl guest-layer remove DISTRO --yes [--config-dir DIR]
```

`list` prints one JSON object per live layer, ordered by distro, with its publishing host,
architecture, image, generation, manifest digest, file and byte counts, and last update.
Malformed values have `status: "invalid"`; odd names have `name_status: "invalid"`.
Use the decoded `remove` field as `DISTRO`: it contains the distro or exact listed key.
A null `remove` has a `removal_error` explanation. Raw stored values are never printed.
An empty list prints `No shared guest layers.`

Removal takes effect on this host. Other hosts receive it at a consistency check
(`sync.ws.backfill_interval`, default 300 s), on reconnect, or at daemon start.
The spoke's interval is the one that counts, not the hub's. Setting it to `0`
disables only the periodic check.
A host with changed files, or one publishing or applying now, can publish the layer again.
Run `list` again later. Installed files stay, except that an interrupted apply restores or
deletes the paths it covered.

`--yes` is required; the command never prompts. Removal of an absent layer exits 0.
Missing confirmation, invalid arguments, and database errors exit 1.

These commands open the host's existing database and work with the daemon stopped.
`--config-dir DIR` selects the config directory; data must be in its sibling `data/` directory.
There is no `bms_bash` command or agent tool for this. The `boundless_shell` guard
steers agents away from `boundctl guest-layer remove`, but is not a security boundary:
an agent with host shell access can bypass it. Run removal from an operator shell.

### `boundctl restore`

Preview a point-in-time restore:

```text
boundctl restore --before TIMESTAMP --preview
```

Replace `TIMESTAMP` with the point-in-time cutoff to inspect. After reviewing the
preview, apply the restore with the same timestamp and table selection:

```text
boundctl restore --before TIMESTAMP
```

Use `--tables TABLE...` to limit the operation; repeating `--tables` also works. Restore reverts synchronized rows using
change-log history, skips append-only tables such as `messages`, redacted tool results and redacted
memories, and leaves local-only tables unchanged. It can bring back a redacted thread title or thread
summary, so check those in the preview.

:::danger[Review before applying]
A non-preview restore changes synchronized cluster state. Run `--preview` first and verify
the selected timestamp and tables.
:::

### Reload configuration

```bash
boundctl config reload mcp
boundctl config reload all
```

`boundctl config reload <target>` validates the target config with the same loader the daemon
uses, then sends `SIGHUP` to the `bound` process recorded in `data/bound.pid`. A file that fails
to load or validate exits non-zero and sends no signal.

Targets: `all`, `model_backends`, `mcp`, `keyring`, `psk`, `sync`, `platforms`, `network`, and
`memory`. Validation reads unified `config.js` / `config.json` first and falls back to deprecated
standalone files per section. An explicit target fails when its section is absent from both; `all`
validates `models` plus every optional section that exists.

To migrate legacy standalone files into one unified `config.json` (or `config.js` when any legacy
input is JavaScript), run:

```bash
boundctl config consolidate [--write] [--remove-legacy]
```

Without `--write`, the command prints the consolidated file to standard output. `--write` writes it
after verifying every section loads identically, and `--remove-legacy` deletes the folded-in files.

The target scopes only the validation. On `SIGHUP` the daemon re-reads every hot-reloadable config:
it reconnects changed MCP servers, rebuilds the model router, reloads the keyring and pre-shared
keys, and applies `sync.ws` changes. A file that fails inside the daemon keeps its previous value
and is logged. `sync.crypto_suite` stays at the booted suite until restart.

Platform connectors apply a changed `allowed_users` list without reconnecting, for additions and
removals. The new list also reaches a connector that is still logging in during the reload, and a
connector that starts later after a failover. A host that is not running the connector logs that
the list was recorded rather than applied. Other `platforms` changes (a connector's `token`,
`signing_secret`, `leadership`, or `failover_threshold_ms`, and adding, removing, or reordering
connectors) are not applied: the daemon logs
`Some config changes were not applied and take effect after a restart` with the fields, and keeps
the running values until Bound restarts. An invalid `platforms` section leaves the previous
settings in force and logs the error.

A reload has these limits:

- An empty Discord `allowed_users` list lets every user message the bot, as it does at boot. The
  daemon logs a warning when a reload empties a list that was not empty.
- A Telegram user mapped under `allowlist` (`platforms.telegram`) keeps access after removal from
  `allowed_users` until Bound restarts, because `allowlist` is read once at boot.
- Messages a connector accepted before the reload are still delivered.

`allowlist` is read once at boot; the command rejects it and a restart applies the change. With no
live daemon, the command reports that the configuration applies on the next start. Windows has no
`SIGHUP`, so the command validates and then exits non-zero; restart Bound (`bound service restart`)
to apply the change.

### Inspect synchronization

Show peer propagation state:

```bash
boundctl sync-status
```

The output opens with the sync crypto suite the running daemon booted with and how many peers have
a pre-shared key. The peer table's **PSK** column reads `yes` or `no` for each peer. It never shows
key material. The daemon records this status at boot and again when a `SIGHUP` reload changes the
pre-shared keys.

A **PSK policy** line follows: `disabled (optional)` with the steps to enable a key, `enabled for
all N peer(s)`, or `enabled for X of N peer(s)` with the peers that lack one. When a peer's advertised
status disagrees with this host, a **Sync crypto mismatches** block names the peer and the fix: a
pre-shared key held on only one side of a pair, or a different booted suite. A one-sided key blocks
that pair's handshake until both sides hold the same key.

Run `boundctl sync-status` on the hub to see any pending sync recovery. The report names
each affected peer, gives the time of its first missed write, and marks outbound replay
as paused. `boundctl sync-status` and `clusterinfo` also show the peer and reason if a local
verification attempt failed. For retryable failures, they show the consecutive failure count and
when a retry is available. Reopening the connection does not reset the wait. These diagnostics do
not include row contents. A verification receipt does not clear the retry record or resume
outbound replay. Both happen only after the hub accepts the receipt for the current gap.

Several retryable failures appear as `read-failed` in the status. To tell them apart, look for
`[sync] Recovery verification failed` in the hub log. A `reason` of `parent-stalled` means the
hub stopped the verifier without receiving a result, and `startup-timeout` means the verifier
process did not start in time. `clock-expired` means the clock changed, the host slept, or the
verifier process went more than a second without running, which an overloaded host can cause.
Repeated `clock-expired` entries may hide a verifier that is too slow, so check the host's load
as well as its clock.

Page reads during recovery have the same wall-clock limit. A large forward clock step during a
page read gives the spoke `read-failed` until it reconnects.

#### Retry after a verification timeout

`deadline-exceeded` means the verifier ran out of time and produced no proof. Reconnecting does
not clear the block. After addressing the cause, run this from an operator shell on the host
that reports the timeout. Use the full site ID printed by `boundctl sync-status`:

```text
boundctl sync-recovery-reset <peer-site-id> --yes [--config-dir <dir>]
```

The daemon can stay running. The command clears only that peer's recorded timeout, without
starting verification or reconnecting the peer. The next recovery request still observes any
retry delay and must prove recovery before outbound replay resumes. A peer with no recorded
timeout is not changed. If the block changed during the command, check `sync-status` again.

#### Resolve a blocked recovery merge

When both hosts support recovery pages, a returning spoke can merge hub state while the hub's
incremental replay to that spoke is paused. The spoke can still send its pending writes to
the hub. Run `boundctl sync-status` or `clusterinfo` on the spoke to see the latest transfer
state and what to do if it stopped. In `waiting`, the spoke retries on its own; keep it
connected. Waiting eventually stops if its budget runs out, including on page-only connections.
After addressing the cause, run `boundctl sync-reconnect` on the spoke to try again. A network
drop and automatic reconnect also starts a fresh transfer. Hosts that both support automatic
recovery attempt to verify the completed transfer and resume hub replay only if the proofs match.
An `accepted` status confirms that the hub accepted recovery. A `complete`
status on an older connection describes only the page pass; upgrade both hosts for automatic
verification. The transfer observation clears when the spoke receives resumed hub replay.

For a stopped pass, resolve the reported cause, then run `boundctl sync-reconnect` on the spoke.
A `proof-timeout` can mean a queue wait for another peer's reader, even on a page-only
connection, not an unavailable hub. It can also mean pending spoke writes have not reached
the hub or a proof reply did not arrive. A `timeout` can mean a missing page reply or exhausted
transfer time. Check both hosts' status and preserve pending writes. A changed comparison triggers another
catch-up and verification attempt automatically while the spoke stays connected. Persistent
changes or divergence can still exhaust recovery's retry or time budget. Applied pages keep
the inactivity deadline alive, including empty pages, but cannot extend the cumulative work
budget forever. A stopped transfer needs a reconnect; it never acknowledges the gap.
For a stopped `proof-digest-mismatch`, inspect merge diagnostics and reconnect after writes settle.
Repeated attempts do not guarantee recovery while the hub keeps changing. An older hub that
supports proof but refuses another pass leaves the preceding `proof-digest-mismatch` visible;
upgrade both hosts to the same supported build, then reconnect the spoke. The gap remains
unacknowledged. A verifier timeout
requires the reset procedure above: `proof-local-deadline` names a timeout on the spoke, while
`proof-blocked` names one on the hub.

`boundctl sync-status` and `clusterinfo` on the receiver show any merge conflicts by sending peer, affected table and key (when available), reason, and first-seen time. When details fill up, status names the tables and reasons with additional conflicts, without giving a count.

- `row-too-large` on the spoke: One record is over the 1 MiB (1,048,576 byte) page limit, measured on the whole record as it is encoded for transfer. Binary files are stored as base64, so they reach the limit at about 768 KiB. Run `boundctl sync-status` or `clusterinfo` on the hub. The saved `source-row-too-large` diagnosis names the affected table, even after a restart. Deleting a large file does not help, because the deleted record keeps its content and is still transferred. The record itself has to become smaller through that table's normal interface; then run `boundctl sync-reconnect` on the spoke. If there is no way to shrink it without discarding required data or pending writes, leave recovery paused and report the table and status without row contents.
- `invalid-row-image` in the hub log: Check that both hosts run the same supported build. Use the affected table's normal interface to repair the row if possible. Leave recovery paused if the row cannot be repaired; report the table and status without row contents.
- `resident-row-too-large` or `resident-read-budget`: The spoke could not read its existing copy within the page budget. Check the table and key in the spoke's merge diagnostics. After repairing the row through its normal interface, run `boundctl sync-reconnect` on the spoke. If resolving it would discard pending writes, leave recovery paused and report the reason without row contents.

- `secondary-unique-conflict`: Find the two records using the table and key and decide which
  should keep the shared name or key. Rename or remove the other through its normal interface.
  For example, retire a skill with `boundctl skill delete NAME`, a webhook with
  `boundctl webhook delete NAME`, or a memory edge with `memory` (`action: disconnect`).
  If the table has no supported way to resolve the collision, leave recovery paused.
- `credential-version-conflict`: For a valid but conflicting credential, identify its refresh
  owner with `boundctl credential list` and stop any conflicting refreshers. Reauthorize OAuth on
  the owner, use `boundctl credential set` on the authoritative host for a manually supplied secret,
  or use `boundctl credential delete` to retire it. The new generation must exceed both copies.
  There is no supported command to repair an invalid stored version. Never copy sealed fields or
  share secret values in a report.
- `schema-mismatch`: Upgrade both hosts to the same supported build and start them to run startup
  migrations. If the table still differs, leave recovery paused and report the affected table
  and both versions.
- `append-only-conflict`: If the record is a message and redaction is appropriate, use the
  [message redaction endpoint](/bound/reference/http-api/#threads-and-messages) on one host to create a
  versioned redaction. There is no supported repair for immutable records or for preserving one
  of two divergent originals. Leave recovery paused in those cases.
- `row-constraint-conflict`: Check that both hosts run the same supported build. Correct the
  affected record through its normal edit or removal interface, if one exists. If no supported
  action resolves the conflict, leave recovery paused and report the table, key, and versions.
- `invalid-row-image`: Check that both hosts run the same supported build. If a key is shown,
  use the record's normal edit or removal interface on the host with the malformed record,
  if one exists. If no key is shown or there is no supported repair, leave recovery paused
  and report the peer, table, reason, and both versions. Do not include row contents.

`incoming-unique-conflict` under `incoming changes held` means the peer sent a change that needs a
name, path or key another record on this host already has. Other changes keep syncing.

The `key` in this status line is the record's row ID, not its name, path or memory key. To find
those, ask the agent on the sending host to look the ID up with its `query` tool. The receiving
host may not have that row, or may have an older version of it. For a memory:

```sql
SELECT m.key, a.name AS agent_name
FROM semantic_memory m LEFT JOIN agents a ON a.id = m.agent_id
WHERE m.id = 'ROW_ID';
```

For a memory edge:

```sql
SELECT e.source_key, e.target_key, e.relation, a.name AS agent_name
FROM memory_edges e LEFT JOIN agents a ON a.id = e.agent_id
WHERE e.id = 'ROW_ID';
```

For other records, select `path` from `files`, or `name` from `skills`, `webhooks`, `rss_feeds` or
`checks`. Decide which record should keep the value, then change the other one on the host that
has it:

- File: rename or delete one of the two files at that path.
- Memory: only auxiliary agents' memories can conflict this way. Ask the main agent to use `memory`
  with `action: forget`, the `key`, and `agent_name` set to the name from the query. Without
  `agent_name`, it deletes the main agent's own memory under that key, if there is one. Forgetting a
  memory also removes its edges on that host. To keep both texts, first `store` one of them under a
  new key with the same `agent_name`.
- Memory edge: only auxiliary agents' edges can conflict this way. Ask the main agent to use
  `memory` with `action: disconnect`, `source_key`, `target_key`, `relation` and `agent_name` from
  the query. Always pass `relation`: without it, every relation from the first key to the second is
  removed. If the agent reports that no edge was found, try the other host. Do not retry without
  `relation`.
- Skill, webhook or check: remove one with `boundctl skill delete NAME`,
  `boundctl webhook delete NAME` or `boundctl check delete NAME`.
- RSS feed: delete one in **Timetable > RSS feeds**.

The agent commands accept only an active auxiliary agent's name, not a retired one's. RSS feeds and
checks cannot be renamed, and deleting one cancels its task. To keep both, create the deleted one
again under another name.

The change is then applied within about an hour, or at once after `boundctl sync-reconnect` on the
spoke. Do not leave a conflict unresolved for long. Until it is resolved, the sending host keeps its
change history from that point on and resends all of it at each retry. A conflict held on the hub
also delays recovery of a changelog gap for that spoke.

Do not edit SQLite rows or advance checkpoints by hand.

Compare synchronized row sets with a hub:

```text
boundctl consistency-check [--spoke-url URL] [--tables T1,T2] [--verbose]
```

Cycle a spoke's hub connection without restarting the daemon:

```text
boundctl sync-reconnect [--url URL]
```

Run it on the spoke. It closes the hub WebSocket and dials a new one at once, skipping reconnect
backoff. `boundless` and web sessions on the daemon stay connected. The command exits 1 on the hub
and on a host with no sync client. Check ordinary replication with `boundctl sync-status`: when
new spoke writes reach the hub, its `last_received` should advance.

### Refresh the model catalog

```text
boundctl catalog-refresh [--url URL]
```

Forces a `models.dev` catalog refresh on the running host, then re-evaluates backend readiness and
re-advertises available models. Backend readiness re-runs even when the catalog has not changed, so
a newly configured `context_window` takes effect immediately. Output prints the refresh status
(`updated` or `not-modified`), the snapshot time, and any backends still unready. The command
exits 1 if the refresh or fetch fails, the host is shutting down, or `models_dev.enabled` is
`false`.

### Change reasoning effort at runtime

```text
boundctl effort show [--url URL]
boundctl effort set <level> --model <logical-model> [--url URL]
boundctl effort clear --model <logical-model> [--url URL]
```

Reads or edits per-model reasoning effort on the running daemon (see
[`routing.model_efforts`](/bound/reference/configuration/#routingmodel_efforts)
for the stored config key). Every executing host applies updates on its next inference without a
restart or `models` config edit. There is no cluster-wide default: one effort level means different
things on different models, so `set` and `clear` always name a logical model.

- `show` prints each per-model entry sorted by model (or `(none)`), and the precedence line.
- `set <level> --model <logical-model>` sets one logical model's entry and leaves the others
  alone. `<level>` is one of `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`; any
  other value exits 1 before a request is sent.
- `clear --model <logical-model>` removes that model's entry.
- `set` or `clear` without `--model` exits 1 before a request is sent.

Precedence on the executing host is explicit invocation effort (aux `invoke`, Yard `infer()`) >
per-model entry > the static `models` config `effort` > nothing sent (the provider's default).
Model capability limits still apply to the effective level. Passing a `--model` that matches no
advertised logical model and has no stored entry exits 1 with an error.

```bash
boundctl effort set low --model ergo-1-0
boundctl effort show
boundctl effort clear --model ergo-1-0
```

### Drain scheduled work before changing a hub designation

Run this from the current hub's configuration and data context after preparing the replacement
host and updating the physical topology separately:

```bash
boundctl drain NEW_HUB [--timeout SECONDS]
```

The command temporarily pauses new scheduled work, waits for running tasks in the local
database, records `NEW_HUB` as the synchronized `cluster_hub` designation, and clears the pause.
It then lists every other registered host whose `sync.hub` still points at its current hub.
Spoke connections do not move: update each listed spoke's `sync` and `keyring` sections and
restart Bound there before taking down the old hub. The command does not migrate running tasks
or change DNS. The default timeout is 120 seconds; on timeout, the command warns and proceeds
with the designation change. Treat hub replacement as a maintenance procedure rather than an
atomic failover operation.

### Manage skills

```text
boundctl skill list [--verbose]
boundctl skill view NAME
boundctl skill import PATH
boundctl skill delete NAME [--reason TEXT]
```

Import expects a directory containing `SKILL.md`. Delete removes the replicated skill and
files and creates advisories for tasks that still reference it.

### Manage credentials

```text
boundctl credential list [--scope TYPE] [--url URL]
boundctl credential set ID --kind KIND --scope TYPE:ID [--stdin] [--refresh-owner SITE_ID] [--url URL]
boundctl credential delete ID [--url URL]
boundctl credential set-owner ID HOST [--url URL]
boundctl credential rotate-key [--url URL]
boundctl credential prune-keys [--key-id KEY_ID] [--url URL]
```

These commands manage encrypted cluster credentials through the running daemon's web API (`--url`,
default `http://localhost:3001`), and every change replicates across the cluster. All subcommands
are write-only with respect to secret values: responses contain metadata and vault status only.
The daemon owns `<data_dir>/vault.key`, so rotation and pruning run through the daemon's web API.

| Command | Effect |
| --- | --- |
| `list` | Print vault readiness, the active sealing key ID, and metadata for each live credential. Filter by `--scope` (`mcp`, `platform`, `webhook`, `web_auth`, `provider`, or `custom`). |
| `set` | Create or update credential `ID` with `--kind` (`secret`, `header_map`, `oauth_client`, or `oauth_bundle`) and `--scope TYPE:ID`. Pass `--stdin` to read a JSON payload from standard input; without `--stdin`, `secret` prompts with echo disabled, while other kinds require `--stdin`. Pass `--refresh-owner` to set an explicit site ID for a new `oauth_bundle`. |
| `delete` | Delete credential `ID` and clear its encrypted payload across the cluster. |
| `set-owner` | Reassign the OAuth refresh owner for `ID` to `HOST` (a host name from the cluster network view or a site ID). |
| `rotate-key` | Mint a new active vault key, synchronize it to connected peers, and re-seal every live credential under it. Exits non-zero if any credential fails to re-seal. |
| `prune-keys` | Retire unused non-active vault keys from `<data_dir>/vault.key` and propagate the prune across peers. Pass `--key-id` to target one key. Rejects any key still referenced by a live credential. |

```bash
boundctl credential list --scope mcp
boundctl credential set mcp:sentry:token --kind secret --scope mcp:sentry
boundctl credential rotate-key
boundctl credential prune-keys
```

See [Replicated credential store](/bound/concepts/security-boundaries/#replicated-credential-store)
for how encryption, key custody, and OAuth refresh ownership work across hosts.

### Manage remote MCP servers

```text
boundctl mcp list [--url URL]
boundctl mcp add NAME --server-url SERVER_URL [OPTIONS] [--url URL]
boundctl mcp update NAME [OPTIONS] [--url URL]
boundctl mcp remove NAME [--url URL]
boundctl mcp enable NAME [--url URL]
boundctl mcp disable NAME [--url URL]
```

These commands manage MCP servers through the running daemon's web API (`--url`, default
`http://localhost:3001`), replicating changes to every host. `list`, `add`, `update`, and `remove`
work on cluster-registered remote HTTP MCP servers. Static headers and OAuth client secrets are
write-only and sealed in the replicated credential store.

| Command | Effect |
| --- | --- |
| `list` | Print each cluster-registered remote MCP server's name, authentication mode, URL, tool filters, and OAuth scopes. Secret values are never printed. |
| `add` | Register a new remote HTTP MCP server across the cluster. Requires `--server-url`. |
| `update` | Update an existing cluster-registered server, preserving omitted fields and existing sealed credentials. |
| `remove` | Remove the server registration and delete its stored credentials across the cluster. |
| `enable` | Switch a server back on for the whole cluster. |
| `disable` | Switch a server off for the whole cluster without removing it. Works on every MCP server: ones in a host's `mcp` config, cluster-registered remote servers, BMS-jailed servers, and built-in servers. The agent loses that server's commands on every host until you run `enable`; its configuration and credentials stay in place. |

`enable` and `disable` set the same switch as the per-server toggle in the web UI. Running either
one when the server is already in that state changes nothing and says so.

Options for `add` and `update`:

| Flag | Purpose |
| --- | --- |
| `--server-url URL` | Remote MCP endpoint URL (`http` transport; required for `add`) |
| `--allow-tools TOOLS` | Comma-separated tools to expose |
| `--confirm TOOLS` | Comma-separated tools to block. Bound does not prompt for approval yet. |
| `--headers-stdin` | Read a JSON object of static headers from standard input and seal it |
| `--oauth` | Authorize with OAuth 2.1 |
| `--scopes SCOPES` | Comma- or space-separated OAuth scopes |
| `--client-id ID` | Pre-registered OAuth client ID |
| `--client-secret-stdin` | Read the OAuth client secret from standard input and seal it (requires `--client-id`; cannot be combined with `--headers-stdin`) |

```bash
boundctl mcp add docs --server-url https://mcp.example.com/mcp
printf '{"Authorization":"Bearer example-token"}' | boundctl mcp add api --server-url https://api.example.com/mcp --headers-stdin
boundctl mcp add acme --server-url https://mcp.acme.com/mcp --oauth --scopes "read write"
boundctl mcp list
boundctl mcp remove docs
boundctl mcp disable github
boundctl mcp enable github
```

See [Register a remote server cluster-wide](/bound/integrations/mcp-servers/#register-a-remote-server-cluster-wide)
for web UI steps, OAuth sharing, and host-local precedence.

### Manage memory

```text
boundctl memory list [--tier TIER] [--prefix PREFIX] [--search TEXT] [--limit N] [--agent NAME] [--url URL]
boundctl memory search TEXT [--tier TIER] [--prefix PREFIX] [--limit N] [--agent NAME] [--url URL]
boundctl memory get KEY [--agent NAME] [--url URL]
boundctl memory set KEY [--tier TIER] [--file PATH] [--agent NAME] [--url URL]
boundctl memory tier KEY TIER [--agent NAME] [--url URL]
boundctl memory forget KEY [--agent NAME] [--url URL]
boundctl memory forget --prefix PREFIX [--agent NAME] [--url URL]
```

These commands curate durable memory through the running daemon's web API (`--url`, default
`http://localhost:3001`), and every change replicates across the cluster. Pass `--agent NAME` to
target an active auxiliary agent's namespace; omit it for the main agent.

| Command | Effect |
| --- | --- |
| `list` | List entries, filtered by `--tier` (`pinned`, `summary`, `default`, `detail`), literal key `--prefix`, or case-insensitive `--search` over key and value. `--limit` defaults to `100` (max `500`). |
| `search` | Search keys and values for `TEXT`; accepts the same `--tier`, `--prefix`, `--limit`, and `--agent` filters as `list`. |
| `get` | Print one entry's metadata, connected edges, and full value. |
| `set` | Create or update an entry from `--file` or standard input (empty values are rejected). Without `--tier`, a new entry uses `default` and an existing entry keeps its current tier. |
| `tier` | Promote or demote an existing entry without changing its value. |
| `forget` | Soft-delete one entry by `KEY`, or every entry starting with `--prefix`, along with connected edges. Forgetting a `summary` entry returns its `detail` children to `default`. |

Writes enforce the configured pinned count and size caps; demoting an existing pinned entry is
always allowed.

```bash
boundctl memory list --tier pinned
boundctl memory set rule:deploy --tier pinned --file rule.md
boundctl memory tier rule:deploy default
boundctl memory forget --prefix scratch:
```

### Manage webhooks

```text
boundctl webhook list
boundctl webhook create --name NAME [OPTIONS]
boundctl webhook update --name NAME [OPTIONS]
boundctl webhook rotate-secret NAME
boundctl webhook delete NAME
boundctl webhook allow-unauthenticated
boundctl webhook disallow-unauthenticated
```

Create and update options include `--format`, `--description`, `--prompt`, `--model`,
`--no-history`, and `--history` where applicable. The `none` signature format is rejected
unless unauthenticated webhooks are enabled cluster-wide.

### Manage scheduled pre-checks

```text
boundctl check list
boundctl check create --name NAME --command CMD [OPTIONS]
boundctl check show NAME
boundctl check update --name NAME [OPTIONS]
boundctl check delete NAME
boundctl check run NAME [--fire] [--url URL]
```

Create and update options include `--trigger` (`on_nonzero` default, `on_change`, or
`on_nonempty`), `--interval` (seconds, minimum `60`, default `300`), `--timeout` (seconds,
`1`-`600`, default `60`), `--description`, `--prompt`, `--model`, `--no-history`, and
`--history` (on `update`), and `--workspace` (`name` or `name@host` of a headless
`boundless --workspace` session that runs wakeups). `create` accepts `--paused`; `update`
accepts `--pause` and `--resume`, and a paused check is skipped until resumed. Pass
`--workspace ""` to clear the workspace. Pass `--description ""` to clear a description or `--model ""` to
restore the cluster default. Changing `--command` or `--trigger` resets the `on_change`
baseline so the next run seeds without waking the task.

`boundctl check run` sends a manual run request to the running daemon (`--url`, default
`http://localhost:3001`) so the command executes in the daemon's sandbox. By default it runs a
dry run without advancing the cursor or waking the task; pass `--fire` to run for real. See
[Gate recurring work with a pre-check](/bound/workflows/scheduled-tasks/#gate-recurring-work-with-a-pre-check)
for workflow guidance.

### Update a task

```text
boundctl task update ID [--no-history|--history] [--model ID] [--alert-threshold N]
```

An empty `--model ""` value returns the task to the system default. Scheduling and lifecycle
fields are not mutable through this command.

### Roll out a release across the cluster

```text
boundctl rollout status [--json] [--config-dir DIR] [--data-dir DIR]
boundctl rollout set <version> [--hub-first] [--hub-only] [--artifact-url-template URL] [--sha256sums-url URL]
    [--sha256sums-sig-url URL --signing-public-key KEY] [--repo OWNER/REPO] [--data-dir DIR]
boundctl rollout resume [--data-dir DIR]
boundctl rollout clear [--data-dir DIR]
```

`set` records the target release version across the cluster. Hosts upgrade one at a time in canary
order: spokes in lexical host-ID order, then the hub.

| Flag | Purpose |
| --- | --- |
| `--hub-first` | Upgrade the hub first, for a release whose spokes need an endpoint only the new hub serves |
| `--hub-only` | Upgrade only the hub and skip all spokes |
| `--repo OWNER/REPO` | GitHub repository for the release (default `bound-agents/bound`). Hosts install another repository's release only when it is under their `service.rollout.trusted_url_prefixes` |
| `--artifact-url-template URL` | Download binaries from this URL instead of the GitHub release. Needs a matching `service.rollout.trusted_url_prefixes` entry on each host |
| `--sha256sums-url URL` | `SHA256SUMS` location for `--artifact-url-template` |
| `--sha256sums-sig-url URL`, `--signing-public-key KEY` | Verify an ML-DSA-87 signature over `SHA256SUMS` before trusting any digest. Hosts accept the key only when it equals their `service.rollout.signing_public_key` |
| `--data-dir DIR` | Use a data directory other than `data/` |
| `--config-dir DIR` | Read topology for `status` from a config directory other than `config/` |

A host whose upgrade fails halts the rollout cluster-wide and files a `rollout` advisory. No later
host starts while the halt is live. A host also halts the rollout when the target fails its own
trust check; see [What a host will install](/bound/operations/run-as-service/#what-a-host-will-install).

| Command | Effect |
| --- | --- |
| `status` | Prints the target, canary order, host states, which earlier host is blocking each pending host, each supervised host's supervisor commit (marked `stale` when it differs from the daemon's), and any halt reason. Exits `2` while halted. `--json` prints the same view as `GET /api/rollout`. |
| `set` | Sets or replaces the target and clears any halt. Already-current hosts acknowledge it without restarting. In-flight upgrades to the same version still finish their stability watch. |
| `resume` | Lifts the halt and keeps the target. The failed host retries on its next pass. |
| `clear` | Removes the target, the halt, and the per-host statuses. Hosts keep the version they run. |

A rollout clears its own target once every host in its scope runs the release and has finished its
post-restart stability watch. Skipped hosts do not hold it open. A pending, upgrading, or halted
rollout stays active until you resume, re-set, or clear it.

For canary ordering, readiness conditions, and how each host performs its upgrade, see
[Roll out a release across the cluster](/bound/operations/run-as-service/#roll-out-a-release-across-the-cluster).

An attached `boundless` notices when its daemon comes back on a different build, waits for the
current turn to finish, and re-execs itself with `--attach <thread-id>` so its tool schemas
match the upgraded daemon. A headless `boundless --workspace` session does the same once no tool
call is running, with its original `--workspace` flags. Before restarting, `boundless` checks that
the installed binary reports the daemon's new version and commit, retrying for up to 3 minutes
while the rollout replaces it. If the binary never catches up, the session keeps running its
current build: the terminal UI shows a banner and a workspace session logs a warning. Restart
`boundless` by hand once the new binary is installed.

### Reclaim database space

```bash
boundctl db vacuum
```

This runs a full SQLite `VACUUM` against `data/` in the current directory, the default
`boundctl` data directory.

### Build missing indexes

After an upgrade, Bound may need new indexes on large tables. While it runs, it builds one only
when it predicts the build will block other writes for under about 2 seconds. It leaves the rest
for this command, logs why, and raises one advisory per host that names it. Until the indexes
exist, some features are slower and a few background checks and lookups do not run; the advisory
lists what each missing index affects. It is resolved once Bound finds no index missing, at the
next start or when the remaining builds finish. A dismissed advisory stays dismissed while the
indexes are missing, across restarts; if they are built and later go missing again, Bound raises
a new one. Once Bound has timed a table and left its indexes for this command, later starts do not
read that table again unless the database has shrunk, the memory available to Bound has changed,
or a new release changes how Bound times a table.
Build the indexes while Bound is stopped when you see that advisory, when the log shows failed builds,
or when the host restarts before they finish.

List the missing indexes. This is safe while Bound runs and never changes the database:

```bash
boundctl db build-indexes --list
```

Run it as the user that runs Bound. It needs write access to the data directory, because SQLite
keeps its `-wal` and `-shm` files there. If another user runs it, those files can belong to that user
and Bound may fail to start with a read-only database error. Correct their ownership if that happens.
Never delete the `-wal` file, because it can hold data that is not yet in the main database file.

Then stop Bound and build them. If Bound runs [as a service](/bound/operations/run-as-service/),
stop it with `bound service stop` so that the service manager does not start it again:

```bash
boundctl db build-indexes
```

Keep Bound stopped until the command finishes. On the same machine, Bound fails to start during the
build. On another machine or VM that shares the data directory, nothing may block it. Afterwards, start
Bound again, with `bound service start` if it runs as a service.

The disk needs free space for each new index and for a temporary copy of it in the database's `-wal`
file. Sorting can also write large files to the system temporary directory. In a container, that
directory is on Docker's own storage, not in the data mount.

The command prints each index with its build time or error. Both forms exit `0` when no index is
missing. They exit `1` when one is missing or when the command could not run, with the reason on
standard error. It is safe to interrupt the build: finished indexes are kept, and running the
command again builds the rest.

Pass `--data-dir <dir>` if the database is not in `data/` under the current directory.

#### Build indexes in a container

For the [container deployment](/bound/operations/run-in-container/), run the build in a temporary
container from the release already deployed. First read that release from the existing container. This
works whether the container is running or stopped:

```bash
docker run --rm --entrypoint boundctl "$(docker inspect --format '{{.Image}}' bound)" --version
```

The output starts with `boundctl` and the release, such as `boundctl 0.0.346`. Set `BOUND_VERSION` to
that release. Without it, the Compose file selects `latest`, which can be an older image cached on
the host:

```bash
export BOUND_VERSION=0.0.346
```

If the Compose file uses `DOCKER_GID` for
[automated rollouts](/bound/operations/run-in-container/#automated-cluster-rollouts-with-bound_rollout_hook)
and `/srv/bound/.env` does not set it, set it too. Every `docker compose` command fails without it:

```bash
export DOCKER_GID="$(stat -c '%g' /var/run/docker.sock)"
```

Check that the image is available before you stop Bound. This downloads or builds it if needed, and
prints the same release as before:

```bash
docker compose -f /srv/bound/compose.yml run --rm --no-deps --entrypoint boundctl bound --version
```

Stop Bound and build the indexes:

```bash
docker compose -f /srv/bound/compose.yml stop bound
docker compose -f /srv/bound/compose.yml run --rm --no-deps --entrypoint boundctl bound db build-indexes
```

Ctrl-C may not stop a build in a container. To interrupt it, find the temporary container with
`docker ps` and run `docker stop` on it. Check that it is gone before you start Bound.

When the build finishes, or if it fails, start the same container again:

```bash
docker compose -f /srv/bound/compose.yml start bound
```

Use `start`, not `up`. `up` can replace the container with one from a different image, and an older
release may not work with the upgraded database.

#### When the build is refused

The command refuses to build in these cases:

- **Another process has the database open.** This includes a Bound container on the same Linux host
  that shares the data directory. No flag skips this check.
- **`bound.pid` exists.** Bound removes this file when it stops. A crash can leave it behind, and so
  can a stop that outlasts its grace period and is killed. Once Bound is certainly stopped, pass
  `--ignore-pid-file`.
- **The tables do not match this release.** The command never upgrades a database. Use the
  `boundctl` from the release that last ran on it, or start the new release once first.

:::caution[Data directories shared between machines]
The open-database check may not see a process on another machine or VM, such as one using a network
filesystem or a Docker Desktop bind mount. There, only `bound.pid` warns of a running Bound. Check
that Bound is stopped everywhere before using `--ignore-pid-file`.
:::

## `boundless`

```text
boundless [--attach thread-id] [--url url] [--acp] [--setup-sandbox] [--uninstall-sandbox-setup]
```

| Option | Purpose |
| --- | --- |
| `--attach thread-id` | Attach to an existing thread |
| `--url url` | Override the configured web API and UI server URL for this run |
| `--acp` | Run as an ACP server over standard input and output |
| `--setup-sandbox` | Windows, elevated: configure one-time host permissions for the AppContainer sandbox and register the `BoundLowboxHostSetup` boot task |
| `--uninstall-sandbox-setup` | Windows, elevated: remove the boot task and the helper copy under `%ProgramFiles%\bound` |

See [Use the `boundless` terminal client](/bound/interfaces/boundless/) for filesystem access,
status output, and editor configuration.

## Network environment variables

| Variable | Purpose | Default |
| --- | --- | --- |
| `PORT` | Sync server port | `3000` |
| `BIND_HOST` | Sync server bind host | `localhost` |
| `WEB_PORT` | Web API and UI port | `3001` |
| `WEB_BIND_HOST` | Web API and UI server bind host | `localhost` |
| `BOUND_ALLOW_UNSAFE_WEB_BIND` | Permit a non-loopback web API and UI server bind | Unset |

:::danger[Non-loopback web binding]
The web API includes control and filesystem endpoints that assume a loopback trust
boundary. Set `BOUND_ALLOW_UNSAFE_WEB_BIND=1` only when an external network boundary
protects the web server.
:::
