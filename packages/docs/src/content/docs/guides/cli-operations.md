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
| `bound` | Initialize configuration and run one Bound server |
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
$ bound --version
bound 0.0.274 (fabbff8e, built 2026-11-29T06:00:00.000Z)
```

Release builds stamp the version from the `BOUND_RELEASE_VERSION` build variable; a binary
built from a checkout without it, or run from source, reports `dev`. `boundless --version`
prints the version and exits even when combined with `--acp`, so it never starts the ACP
server.

For where these processes and their state run, see
[System model](/bound/concepts/system-model/). For task and agent-turn semantics, see
[Work lifecycle](/bound/concepts/work-lifecycle/).

## Release artifacts

Each [GitHub release](https://github.com/bound-agents/bound/releases) attaches 13 binaries
and one `SHA256SUMS` file. Binaries are named `<binary>-<target>`:

| Target | Runner | Files |
| --- | --- | --- |
| `linux-amd64` | Ubuntu 24.04 x64 | `bound-linux-amd64`, `boundctl-linux-amd64`, `boundless-linux-amd64` |
| `linux-arm64` | Ubuntu 24.04 arm64 | `bound-linux-arm64`, `boundctl-linux-arm64`, `boundless-linux-arm64` |
| `darwin-arm64` | macOS on Apple Silicon | `bound-darwin-arm64`, `boundctl-darwin-arm64`, `boundless-darwin-arm64` |
| `windows-x64` | Windows Server 2022 x64 | `bound-windows-x64.exe`, `boundctl-windows-x64.exe`, `boundless-windows-x64.exe`, `bound-lowbox-windows-x64.exe` |

There is no Intel macOS or Windows arm64 build. Before publishing, every target runs its
compiled native-addon probes from an empty directory with a bare environment, and checks
that each binary's `--version` line names the release version.

Verify downloads against `SHA256SUMS` from the directory that holds them;
`--ignore-missing` skips assets that were not downloaded:

```bash
sha256sum -c SHA256SUMS --ignore-missing         # Linux
shasum -a 256 -c SHA256SUMS --ignore-missing     # macOS
```

The macOS binaries are ad-hoc signed but not notarized. Remove the download quarantine
attribute before the first run, for example `xattr -d com.apple.quarantine bound-darwin-arm64`.

`boundless-windows-x64.exe` embeds the AppContainer lowbox helper, so
`bound-lowbox-windows-x64.exe` is optional. Download it only to point `BOUND_LOWBOX_HELPER`
at a specific helper, or to place it beside `boundless.exe` as `bound-lowbox.exe`.

A maintainer cuts a release by pushing a `vX.Y.Z` tag or by running the Release workflow
manually with a `version` input. The manual run refuses a version whose tag already exists,
and creates the tag on the dispatched commit only after every target builds.

## `bound`

### `bound init`

Create a configuration directory from one backend preset:

```text
bound init (--ollama | --bedrock --region REGION | --cerebras | --zai | --opencode-go | --umans | --hub) [OPTIONS]
```

Choose exactly one backend preset flag.

| Preset flag | Purpose |
| --- | --- |
| `--ollama` | Local Ollama backend |
| `--bedrock --region REGION` | AWS Bedrock through the AWS SDK credential chain |
| `--cerebras` | Cerebras Cloud using `CEREBRAS_API_KEY` |
| `--zai` | z.AI using `ZAI_API_KEY` |
| `--opencode-go` | OpenCode Go |
| `--umans` | Self-configuring umans.ai backend using `UMANS_API_KEY` |
| `--hub` | Relay hub with no local inference backend |

Common options:

| Option | Purpose |
| --- | --- |
| `--name NAME` | Set the operator or host name |
| `--with-sync` | Create a spoke-oriented `sync.json` template |
| `--with-mcp` | Create an `mcp.json` template |
| `--force` | Replace existing generated config files |
| `--config-dir DIR` | Use a config directory other than `config/` |

Examples:

```bash
bound init --ollama
bound init --bedrock --region us-west-2 --name workstation
bound init --hub --name hub-node
```

### `bound start`

Start the server:

```text
bound start [--config-dir DIR] [--reseed]
```

`--reseed` removes the local replica, requests a full snapshot from the hub, and catches up
through the change log. Use it to repair a spoke whose replica should be replaced.

The process handles `SIGINT` and `SIGTERM` with graceful shutdown. To keep it running across
reboots, install it as a service with [`bound service install`](#bound-service).

### `bound supervise`

Run `bound start` as a child process and respawn it when it asks to restart:

```text
bound supervise [--config-dir DIR]
```

Service units run this command; you rarely run it by hand. The supervisor starts
`<binary> start --config-dir DIR` with the directory above `DIR` as its working directory, and
layers `<data_dir>/service.env` over its own environment. `<data_dir>` is the `data/` directory
beside `DIR`.

| Child exit | Supervisor action |
| --- | --- |
| `75` (restart requested) | Starts a new daemon. More than 5 restarts within 60 seconds exits `1`. |
| `0` | Exits `0`. |
| Other code, or a signal | Exits with that code (`128 + signal number` for a signal). |

`SIGTERM` and `SIGINT` forward `SIGTERM` to the daemon, wait up to 30 seconds, then send
`SIGKILL`, and exit `0`. `SIGHUP` is forwarded so the daemon reloads its configuration. The
supervisor records its state in `<data_dir>/supervisor.json`.

`service.env` holds one `KEY=VALUE` per line. Blank lines and lines starting with `#` are
skipped. Keys must match `[A-Za-z_][A-Za-z0-9_]*`, and a line with leading whitespace fails
validation. The value is everything after the first `=`, taken literally: quotes, `$`, and an
`export` prefix are not processed. On macOS and Linux, the supervisor refuses a `service.env`
that any other user can read; run `chmod 600` on it.

### `bound service`

Manage Bound as a per-user service: a launchd LaunchAgent on macOS, a `systemd --user` unit on
Linux. Windows is not supported yet. For the full procedure, see
[Run Bound as a service](/bound/guides/run-as-service/).

```text
bound service install [--config-dir DIR] [--env KEY[=VALUE]]... [--env-file FILE] [--no-linger] [--force]
bound service uninstall [--config-dir DIR] [--purge-env]
bound service status [--config-dir DIR]
bound service stop
bound service restart [--config-dir DIR] [--no-wait]
bound service upgrade [--config-dir DIR] [--version TAG] [--repo OWNER/REPO] [--readiness-timeout MS]
bound service preflight [--config-dir DIR] --db-path FILE
```

| Command | Effect |
| --- | --- |
| `install` | Merges `--env-file`, then each `--env`, over the existing `service.env` and writes it at mode `0600`. Writes the unit, which runs `bound supervise` with only `HOME` and `PATH` set, and starts it. |
| `uninstall` | Stops and removes the unit. Keeps `service.env` unless `--purge-env` is set. |
| `status` | Prints the manager state, `supervisor.json`, and whether the PID in `bound.pid` is alive. Exits `0` when running, `3` when installed but stopped, and `1` when not installed. |
| `stop` | Stops the service. It starts again at the next login (macOS) or boot (Linux). |
| `restart` | Sends `SIGUSR2` to a supervised daemon, which stops gracefully and exits `75` for the supervisor to respawn. Waits for the respawn unless `--no-wait` is set. |
| `upgrade` | Downloads a release, verifies it against `SHA256SUMS`, preflights it on a copy of the database, swaps it in, and restarts the daemon. Restores the previous binaries and restarts again if the new daemon does not stay up. |
| `preflight` | Loads the configuration and opens `--db-path` the way `bound start` does, including schema and startup migrations, then exits `0`, or `1` with the error. Starts no servers. |

Notes on `install`:

- It requires the compiled `bound` binary, because the unit records the binary's path.
- It checks that `DIR` holds `allowlist` and `model_backends` without loading them.
- A bare `--env KEY` copies the value from the current environment.
- Values from `service.env` never appear in the unit file.
- It refuses to replace a unit that runs a different binary or config directory unless `--force`
  is set.

Notes on `upgrade`:

| Flag | Default | Purpose |
| --- | --- | --- |
| `--version TAG` | `latest` | Release tag to install. A bare `0.0.277` is read as `v0.0.277`. |
| `--repo OWNER/REPO` | `bound-agents/bound` | GitHub repository whose releases to install |
| `--readiness-timeout MS` | `30000` | How long the restart may take to report a respawned daemon |
| `--artifact-url-template URL` | none | Download each binary from this URL instead of the GitHub API. `{asset}`, `{tag}` (`v0.0.280`), and `{version}` (`0.0.280`) are substituted. Needs `--sha256sums-url`. |
| `--sha256sums-url URL` | none | `SHA256SUMS` location for `--artifact-url-template` |
| `--sha256sums-sig-url URL` | none | Detached ML-DSA-87 signature over the exact `SHA256SUMS` bytes, raw or base64. Needs `--signing-public-key`. |
| `--signing-public-key KEY` | none | Base64 SPKI ML-DSA-87 public key. A signature that does not verify fails the upgrade before any digest is trusted. |
| `--outcome-file PATH` | none | Write `{ version, ok, error, finished_at }` as JSON when the upgrade ends. The staged rollout uses it. |

- It requires the compiled `bound` binary and a running service whose `supervisor.json` names
  that binary. It supports `darwin-arm64`, `linux-amd64`, and `linux-arm64`.
- It upgrades `boundctl` and `boundless` too when they sit in the same directory as `bound`.
- It stages new binaries as `<binary>.next` and replaces each installed binary by renaming over
  it, so a running process keeps its original file. The previous binaries stay as `<binary>.prev`.
- Before the swap, the staged binary runs `bound service preflight` against a `VACUUM INTO`
  copy of `<data_dir>/bound.db` in a temporary directory. A failed preflight removes the staged
  files and exits `1` without restarting.
- After the restart, the new daemon must stay up for 10 seconds. A `crash`, `stop`, or
  `restart-storm` event, a timeout, or a daemon exit restores the `.prev` binaries, restarts the
  daemon on them, and exits `1`.

`preflight` writes to the database it opens. Point `--db-path` at a copy, never the live
`bound.db`.

Unit locations:

| Platform | Unit | Commands used |
| --- | --- | --- |
| macOS | `~/Library/LaunchAgents/dev.bound.agent.plist` | `launchctl bootstrap`, `bootout`, `kill`, `print` |
| Linux | `~/.config/systemd/user/bound.service` | `systemctl --user`, `loginctl enable-linger` |

On Linux, `install` runs `loginctl enable-linger` so the service runs without a login session;
a refusal prints a warning and the install still succeeds. `--no-linger` skips it, and
`uninstall` never disables linger.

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

After signing in, add a backend with `provider: "chatgpt-oauth"` to `model_backends` (see the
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
unlocks the rest. After signing in, add a backend with `provider: "github-copilot"` to
`model_backends`.

`--token-store-path PATH` writes the token bundle to `PATH` instead of the provider default, so a
second account of the same provider can sign in without overwriting the first. An absolute path is
used as-is; a relative path resolves against `--config-dir`, the same rule `bound start` applies to
the backend's `token_store_path`. When the flag is set, the command prints the
`token_store_path: "<path>"` line to add to that backend. A backend whose store file holds no tokens
fails at startup with an error naming the file and the matching `bound login ... --token-store-path`
command. See
[multiple accounts on one host](/bound/reference/configuration/#multiple-accounts-on-one-host).

#### Sign in from the web UI

**Settings › Models › OAuth providers** lists every `github-copilot` and `chatgpt-oauth`
backend declared in this host's `model_backends`, with its sign-in state, account, and access-token
expiry. **Sign in** (or **Re-authenticate**) runs the same flow as `bound login` against that
backend's resolved `token_store_path`, then hands the new tokens to the running backend through its
auth-refresh hook. A backend that had no tokens at startup was never constructed; the server
rebuilds the model router from the current config instead, so no restart is needed.

- **GitHub Copilot** shows the verification URL and a copyable user code, polls in the background,
  and flips to **Signed in** once the device is approved on github.com.
- **ChatGPT** opens the authorize URL in a new tab. OpenAI redirects that tab to
  `http://localhost:1455/auth/callback`, so the callback listener has to run on the machine the
  browser runs on (the *capture host*):
  - When the web server is bound to loopback, the serving host binds `127.0.0.1:1455` itself and
    finishes the login on its own.
  - When you browse a remote host (a hub's web UI from your laptop), the serving host asks an online
    peer to listen instead: by default the peer with the freshest heartbeat, or the host you pick
    under **Catch the ChatGPT localhost:1455 redirect on** (shown when peers are online). The panel
    reads **Listening via `<host>` (localhost:1455)**. That peer catches the redirect, checks its
    `state`, shows the tab a confirmation page, and relays the `code` back over the authenticated
    sync connection. The serving host, which alone holds the PKCE verifier, exchanges the code and
    writes its own token store. Tokens and the verifier never leave the serving host. The peer
    releases its listener once it relays the callback, when the attempt is cancelled or
    superseded, or when it expires.

  When no capture host is available (port 1455 is taken by a `bound login --chatgpt` or Codex
  login, the peer does not answer, or no peer is online), the panel says why; expand **Paste the redirect URL**, copy the
  full `http://localhost:1455/auth/callback?code=<code>&state=<state>` address from the browser, and submit
  it. A URL whose `state` does not match the attempt is rejected and the attempt stays open. An
  unfinished ChatGPT attempt expires after 10 minutes.

Starting a new sign-in for a backend cancels its previous attempt. Login sessions live in the
serving host's memory; they run against that host's token stores only. A relayed capture needs the
peer to run a bound version with the `oauth_callback_listen` / `oauth_callback_deliver` relay kinds;
an older peer leaves the attempt on the paste fallback. API-key backends do not
appear in this panel.

**Add another OAuth backend** builds a `model_backends.js` entry with its own
`token_store_path` for a second account. Add it to the config, reload Bound (`SIGHUP` or restart),
then sign it in from the panel.

The panel is backed by `GET /api/oauth/providers` and
`POST /api/oauth/providers/:backendId/{start,complete,cancel}` plus
`GET /api/oauth/providers/:backendId/status?sessionId=<id>` on the web port.

Authorize an OAuth-protected MCP server through a running local daemon:

```text
bound login --challenge ID [--url DAEMON_URL]
bound login --mcp SERVER [--url DAEMON_URL]
```

`--challenge` resolves a pending OAuth challenge raised by a tool call; `--mcp` raises and
resolves a challenge for a configured server ahead of its first use. Both open your browser for
consent, serve the loopback callback through the local daemon, and transfer the authorization
code to the host that owns the server. See
[Connect MCP servers](/bound/guides/mcp-servers/#authenticate-with-oauth) for the full flow.

## `boundctl`

Unless a command says otherwise, `boundctl` operates on `config/` and `data/` in the
current directory. In the commands below, a **host** is a running Bound instance, the **hub**
is the host that coordinates replication, and other synchronized hosts are **spokes**.
Cluster-wide commands take effect through synchronized state as noted; consult
[System model](/bound/concepts/system-model/) for the underlying host and state boundaries.

A command family run without a subcommand, such as `boundctl skill` or
`boundctl skill --verbose`, prints that family's usage line and exits 1.
`boundctl <family> --help` prints the generated help for every subcommand in the family.

A flag value that starts with `-` must be attached with `=`. In the separate form, the parser
reads a token such as `-terse` as a short flag and fails with `No alias registered for -t`:

```bash
boundctl webhook update --name deploys --prompt=-terse    # accepted
boundctl webhook update --name deploys --prompt -terse    # rejected
```

Values that start with `-` but contain anything other than letters, such as `-5` or
`"-be terse"`, parse in either form.

A command that opens `bound.db` and can't open it, for example because `--data-dir` names a
missing directory, prints one line and exits 1. The line names the failing command, for example
`skill command failed: <message>`, or `VACUUM failed: <message>` for `boundctl db vacuum`.

### `boundctl set-hub`

```text
boundctl set-hub HOST [--wait] [--timeout SECONDS]
```

Records `HOST` as the synchronized hub designation. Configure peer URLs, keys, and connections
separately before running this command.

`--wait` polls the local synchronization records until every currently registered peer has a
sync timestamp newer than the designation. With no registered peers it returns immediately.
A timeout produces a warning and leaves the new designation in place.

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
with an error and changes nothing. Each errand the main agent sends to an auxiliary agent records
the name current at send time, so a rename leaves earlier errands labelled with the old name.
[`agent_name`](/bound/reference/configuration/#agent_name) describes the stored value.

### `boundctl stop` and `boundctl resume`

```bash
boundctl stop
boundctl resume
```

`stop` sets the cluster-wide emergency flag. Hosts stop autonomous task execution after
receiving the synced change; the web UI and manual commands remain available.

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
change-log history, skips append-only tables such as `messages`, and leaves local-only
tables unchanged.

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
`memory`. An explicit target fails when its `.js`/`.json` file is missing; `all` validates
`model_backends` plus every optional config that exists.

The target scopes only the validation. On `SIGHUP` the daemon re-reads every hot-reloadable config:
it reconnects changed MCP servers, rebuilds the model router, reloads the keyring and pre-shared
keys, and applies `sync.ws` changes. A file that fails inside the daemon keeps its previous value
and is logged. `sync.crypto_suite` stays at the booted suite until restart.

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
pre-shared keys. A node that has not started since upgrading shows the suite as `unknown` and the
**PSK** column as `?`.

Compare synchronized row sets with a hub:

```text
boundctl consistency-check [--spoke-url URL] [--tables T1,T2] [--verbose]
```

Cycle a spoke's hub connection without restarting the daemon:

```text
boundctl sync-reconnect [--url URL]
```

Run it on the spoke. It posts to that host's web API (default `http://localhost:3001`), which
closes the hub WebSocket and dials a new one at once, skipping reconnect backoff. The new session
re-drains the change log and runs a backfill. Boundless and web sessions on the daemon stay
connected. Output names what happened: `cycling` (an open socket is closing and redials),
`dialing` (no socket was open, so a dial started now), or `in_progress` (a dial was already
running, so nothing new started). The command exits 1 on the hub, which has no hub connection of
its own, and on a host with no sync client. Confirm recovery with `boundctl sync-status`: the hub's
`last_received` should advance.

`sync-reconnect` and `catalog-refresh` call routes that only exist in a daemon started from a build
that includes them. Installing new binaries replaces `boundctl` at once, but the daemon already
running keeps serving the old build's routes, so both commands fail with `HTTP 404` until
`bound` is restarted from the new build once (`bound service upgrade` does this for a service install).
After that one restart, both commands run against the live daemon and need no further restart.

### Refresh the model catalog

```text
boundctl catalog-refresh [--url URL]
```

Forces a conditional `models.dev` refresh on the running host, then re-resolves the catalog,
re-runs the readiness gate, and re-advertises models. The gate re-runs even when the registry
answers `304`, so a `context_window` added to the live config takes effect here too. The command
waits for that resolve, gate, apply, and advertise pass to finish. Output prints the refresh status
(`updated` or `not-modified`), the snapshot time, and any backends still unready. It exits 1 when
the pass failed (the daemon answers `HTTP 500` with the error, and the unready list may be stale),
when the fetch failed (the gate still re-ran against the cached snapshot), when the host is
shutting down, or when `models_dev.enabled` is `false`. A later run after the cause is fixed
succeeds normally.

### Change reasoning effort at runtime

```text
boundctl effort show [--url URL]
boundctl effort set <level> [--model <logical-model>] [--url URL]
boundctl effort clear [--model <logical-model>] [--url URL]
```

Reads or edits the synced [`routing.default_effort` and
`routing.model_efforts`](/bound/reference/configuration/#routingdefault_effort-and-routingmodel_efforts)
rows through the running daemon's `/api/routing/cluster-defaults` route. Every executing host reads
the rows on its next inference, so no restart and no `model_backends` edit is needed.

- `show` prints the cluster default (or `(unset)`), each per-model entry sorted by model, and the
  precedence line.
- `set <level>` sets the cluster default; with `--model` it sets one logical model's entry and
  leaves the others alone. `<level>` is one of `none`, `minimal`, `low`, `medium`, `high`, `xhigh`,
  or `max`; any other value exits 1 before a request is sent.
- `clear` removes the cluster default; with `--model` it removes that model's entry.

Precedence on the executing host is explicit invocation effort (aux `invoke`, Yard `infer()`) >
per-model entry > cluster default > the static `model_backends` `effort`. The model's reasoning gates
and ladder clamp still apply to the winner. A `--model` that names no advertised logical model and
has no stored entry exits 1 with the daemon's `HTTP 422` error. `show` against a daemon built
before the effort fields exits 1 and asks for a restart from the new build.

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
database, records `NEW_HUB` as the synchronized hub designation, and clears the pause. It
does not migrate running tasks or update `sync.json`, `keyring.json`, DNS, or peer
connections. The default timeout is 120 seconds; on timeout, the command warns and proceeds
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

### Update a task

```text
boundctl task update ID [--no-history|--history] [--model ID] [--alert-threshold N]
```

An empty `--model ""` value returns the task to the system default. Scheduling and lifecycle
fields are not mutable through this command.

### Roll out a release across the cluster

```text
boundctl rollout status [--json] [--data-dir DIR]
boundctl rollout set <version> [--hub-first] [--artifact-url-template URL] [--sha256sums-url URL]
    [--sha256sums-sig-url URL --signing-public-key KEY] [--repo OWNER/REPO] [--data-dir DIR]
boundctl rollout resume [--data-dir DIR]
boundctl rollout clear [--data-dir DIR]
```

`set` writes the synced `cluster_config['release.target']` row. Every host runs a rollout
reconciler that reads it, and hosts upgrade one at a time in canary order: spokes in lexical
`site_id` order, then the hub. `--hub-first` puts the hub first, for a release whose spokes need
an endpoint only the new hub serves. A host starts only when every host before it reports the
target in `hosts.version`, an `online_at` at or after the target's `set_at`, and
`release.status:<site_id>` = `upgraded` for the target. A host records `upgraded` only after its
upgrade writes an `ok: true` outcome, which happens after the post-restart stability watch, so a
rollback inside that window still halts the rollout before the next host starts. Without URL flags,
the target points at the GitHub release for `<version>` in `--repo` (default
`bound-agents/bound`). `--sha256sums-sig-url` and `--signing-public-key` make every host verify
an ML-DSA-87 signature over `SHA256SUMS` before trusting any digest.

A host whose upgrade fails (download, signature, digest, preflight, or a rollback after the
swap) writes `cluster_config['release.halt']` with its site id, host name, version, error, and
time, and files one `rollout` advisory. No later host starts while the halt is live.

| Command | Effect |
| --- | --- |
| `status` | Prints the target, the canary order with each host's state (`upgraded`, `upgrading`, `pending`, `halted`), and the halt reason. Exits `2` while halted. `--json` prints the same view as `GET /api/rollout`. |
| `set` | Sets or replaces the target. Clears any halt and the per-host statuses, so the rollout restarts from the first host not yet on the target. |
| `resume` | Lifts the halt and keeps the target. The failed host retries on its next pass. |
| `clear` | Removes the target, the halt, and the per-host statuses. Hosts keep the version they run. |

The reconciler runs every 60 seconds; `BOUND_ROLLOUT_INTERVAL_MS` overrides it. An attempt that
reports no outcome within 30 minutes counts as failed. The web UI top bar shows the target's
progress, or the halt, while either is set. See
[Run Bound as a service](/bound/guides/run-as-service/#roll-out-a-release-across-the-cluster)
for how each host performs its upgrade.

An attached `boundless` notices when its daemon comes back on a different build, waits for the
current turn to finish, and re-execs itself with `--attach <thread-id>` so its tool schemas
match the upgraded daemon.

### Reclaim database space

```bash
boundctl db vacuum
```

This runs a full SQLite `VACUUM` against `data/` in the current directory, the default
`boundctl` data directory.

## `boundless`

```text
boundless [--attach thread-id] [--url url] [--acp] [--setup-sandbox] [--uninstall-sandbox-setup]
```

| Option | Purpose |
| --- | --- |
| `--attach thread-id` | Attach to an existing thread |
| `--url url` | Override the configured web API and UI server URL for this run |
| `--acp` | Run as an ACP server over standard input and output |
| `--setup-sandbox` | Windows, elevated: grant the lowbox `NUL` and `MountPointManager` (`FX`) device access plus non-inheritable traverse on `<SystemDrive>:\` and `<SystemDrive>:\Users`, and register the `BoundLowboxHostSetup` boot task |
| `--uninstall-sandbox-setup` | Windows, elevated: remove the boot task and the helper copy under `%ProgramFiles%\bound` |

See [Use the `boundless` terminal client](/bound/guides/boundless/) for filesystem access,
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
