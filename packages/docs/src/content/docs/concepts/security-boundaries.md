---
title: Security, sandboxes, and filesystems
description: Trust, authorization, confinement, and filesystem boundaries across Bound interfaces, hosts, and clients.
---

Bound combines interfaces, hosts, providers, and tools with different trust boundaries. No
single control secures all of them. Evaluate authentication, authorization, confirmation,
confinement, and transport encryption separately.

## Security controls

- **Authentication** establishes who or what is connecting, such as webhook signatures and the
  sync handshake.
- **Authorization** decides what an authenticated identity may do, such as user allowlists and
  connector restrictions.
- **Confirmation** asks for operator approval before running a selected operation. MCP's
  `confirm` list blocks calls to listed tools in Bound, which has no approval prompt yet.
  `boundless` asks before each call to a listed tool on its own servers; one approval covers
  one call with the arguments shown.
- **Confinement** restricts where code can write or which network destinations it can reach.
- **Transport encryption** protects data in transit between endpoints.

Before comparing surfaces, it helps to separate the roles. An **operator** configures and
runs Bound. A **sender**, such as a platform user, a webhook source, or a Responses API client,
sends work. A **Bound host** receives or runs that work.
A **provider** supplies a model or tool, and a host or live client owns the connection used
to reach it. One person or machine can fill more than one role.

## Surface comparison

| Surface | Execution and data boundary | Primary control |
| --- | --- | --- |
| Web UI and web API | The web server exposes conversations and operational controls. Its default local-only address assumes trust in the local machine. | Listen address, network access, and configured user identity. |
| Platform connector | A connector receives platform events and makes a limited set of tools available. | Platform credentials, allowed users, and the connector's allowed actions. |
| Webhook | An HTTP endpoint receives an external request and wakes linked work after validation. | Signature validation; accepting unsigned requests requires an explicit setting for the cluster. |
| `boundless` terminal client | Bound runs the agent loop while a live client provides file and shell tools. Rules for reads and writes are separate. | Client connection, working directory, operating-system restrictions, and tool permissions. |
| Agent Client Protocol (ACP) editor | Bound supplies the agent and model access while the editor supplies workspace tools. | Editor permissions and the live client session. |
| Configured MCP server | The server supplies tools and receives their arguments through the host connected to it. | Server settings, the allowed-tool list, and refusal of calls to tools listed in `confirm`. |
| Relayed inference | The host running the loop sends model context to the selected inference host. | Trust between cluster hosts, provider credentials, signed host identities, and encrypted sync traffic. |
| Responses API | The Responses API client supplies complete stateless model input. Bound does not load agent memory, skills, or thread history. | Network access or an operator-provided authenticated proxy. The endpoint has no bearer-token authentication; any supplied bearer token is ignored. |

## Network and host boundaries

The web server defaults to loopback. Exposing it beyond the local machine also exposes API
surfaces that were designed around that trust boundary. Put an access-controlled proxy or
an equivalent network boundary in front of a remotely reachable deployment.

Other sites cannot embed the web UI. Messages and diagrams show the host name in place of a remote
image. Select **Load image from** to request it from your browser without sending the page URL as a
referrer. Local message attachments still display automatically.

MCP Apps run in isolated frames. Packaged app code can run without network access. An app that
needs external assets, connections, or nested frames must declare their origins. Bound does not
allow apps to submit forms or run plugins.

Webhook traffic enters through an HTTP listener. Signed formats validate the sender using
the configured secret. The unsigned format performs no signature validation and is disabled
unless an operator explicitly allows unauthenticated webhooks across the cluster. Keep such
an endpoint behind a boundary that admits only intended senders.

Hosts use signed identities and encrypted sync traffic. This protects cluster transport, but
it is distinct from user authorization and from the decision to send model context to a
remote inference host.

## Replicated credential store

Bound replicates shared application credentials across cluster hosts as XChaCha20-Poly1305
ciphertext stored in the synchronized database. Plaintext secrets stay out of SQLite, sync logs,
snapshots, and diagnostic output.

- **Vault key custody.** The cluster vault key ring lives outside the database in
  `<data_dir>/vault.key` (mode `0600` on macOS and Linux, an owner-only ACL on Windows, written
  atomically by the daemon). Authenticated cluster
  peers synchronize the key ring over the encrypted sync session so every host can decrypt static
  secrets and unexpired access tokens locally. Any host can rotate the sealing key or prune
  retired keys with [`boundctl credential`](/bound/operations/cli/#manage-credentials); pruning
  removes retired key bytes across peers once no live credential references them.
- **Data directory access on Windows.** NTFS ignores file modes, so when `bound init` or
  `bound start` creates the data directory, it builds it under a temporary name next to it
  (`<data dir>.bound-new-…`), limits access to you, SYSTEM, Administrators, and the
  `NT SERVICE\Bound` service account, and only then moves it into place. If limiting access
  fails or takes too long, Bound logs a warning and continues. Until the limit takes effect,
  other local accounts can create, hard-link or move files into the new directory, so Bound
  confirms it is still empty first. If it holds anything at all, or Bound can't list it,
  `bound init` and `bound start` stop with an error that names the entries and the temporary
  directory. Bound doesn't open, trust or delete them, and keeps refusing to start while the
  temporary directory exists; find out who created its contents, remove it with the command the
  error shows, and start again. Bound never looks behind a link or junction there, and the command
  it prints never recurses through one: for a link or junction it removes only the link, for a
  file only the file, and for a directory it uses `rmdir /s /q` or a PowerShell command that
  removes each link or junction inside without entering it, never `Remove-Item -Recurse`. When
  the path can't be named safely in a one-line command, the
  error names the entry and asks you to inspect and remove it by hand. A start that finds another
  start still building the directory waits for it, then stops with the same error. Startup waits
  at most 30 seconds for these steps.
  Bound never changes the permissions of an existing
  data directory, including one reached through a link or junction, because that could lock out
  a service account or another operator. Instead, it logs a warning when another account owns the
  directory, can read or write it, or can delete or rename it through its parent folder. The
  warning includes one command, for Command Prompt and for PowerShell, that limits the directory to
  you, SYSTEM, Administrators and the Bound service. It works whether or not the service is
  installed, and adds an `icacls /setowner` step first when another account owns the directory.
  When Bound can't read the permissions, the warning says their state is unknown. A daemon that
  runs as any account other than you or the Bound service needs its own grant, for example
  `icacls "<data dir>" /grant "<account>:(OI)(CI)M"`.
- **Webhook secrets.** Webhook HMAC secrets are stored as sealed credentials. A secret created or
  rotated with `boundctl webhook` is held in plaintext until the running daemon seals it, at
  startup and then once a minute.
- **Write-only operator surfaces and agent isolation.** The web UI, `/api/credentials`,
  `boundctl credential`, and `bound doctor` expose credential metadata and vault status only. The
  agent's read-only `query` tool blocks access to encrypted credential payloads and internal sync
  tables.
- **Single-owner OAuth refresh.** Rotating OAuth credentials (`oauth_bundle`) designate one
  `refresh_owner` host (defaulting to the hub) that serializes token refreshes and mutations so
  two hosts never race on a single-use refresh token. Non-owner hosts read unexpired access tokens
  locally and relay refresh requests to the owner. When a spoke owner goes offline, the hub adopts
  ownership; while the hub is offline, spokes keep using unexpired tokens locally and wait for the
  hub to return before refreshing.
- **Host key-file protection.** Rotating or pruning vault keys prevents a removed peer from
  decrypting future credentials, while any secret already held before compromise must still be
  rotated upstream. Under the `boundless` `"default"` sandbox profile, reads follow the client
  process's OS permissions, so a session running on a Bound host can read both `<data_dir>/bound.db`
  and `<data_dir>/vault.key` and decrypt replicated credentials locally. Under the `strict` sandbox
  profile, both client file tools and OS command sandboxes deny reads of `vault.key`, host identity
  private keys (`host.ml-dsa-87.key`), and host pre-shared keys (`host.psk`) under the conventional
  `~/bound/data` and `~/.bound/data` roots (add custom `--data-dir` key paths via `sandbox.denyRead`).

## Tool and filesystem boundaries

A tool's **provider** is the component that makes the tool available, such as Bound, an MCP
server, or a live client. Its **owner** is the host or client that maintains the connection
and handles the call. Native tools act on Bound state, MCP tools run through their server,
and live client tools act on the client host. Remote and client tools are available only while
their owning server or client is connected.

Bound exposes two filesystem models with different storage, availability, and security
boundaries: an in-memory agent virtual filesystem persisted in Bound's database, and a
connected client filesystem supplied by a live terminal session.

### Operation and boundary matrix

| Operation | Agent virtual filesystem | Connected client filesystem |
| --- | --- | --- |
| Read a file | Reads database-backed virtual content | Reads through tools supplied by a connected terminal client, subject to that client process's OS permissions and any configured deny-read rules |
| Write or edit a file | Changes virtual content persisted by Bound | Changes host content within the client's write boundary |
| Run a shell command | Runs `bms_bash` inside an isolated Linux guest over the virtual filesystem, with no host disk access and direct network access unless jailed in `network.json` | Runs through the client under OS-level write confinement and optional credential read-denial |
| Continue on another turn | Persisted virtual files remain available | Requires an applicable client session and its tools |
| Appear on another Bound host | Selected virtual file state can synchronize | Client files do not synchronize through Bound's file state |

The tool name and active client context determine which filesystem an operation targets.

### Agent virtual filesystem and Linux executor

The agent virtual filesystem is an in-memory workspace backed by Bound's database. Reads and
writes operate on virtual files whose paths are independent of any connected computer's
directory layout, and its contents follow Bound's state model.

The agent shell over this filesystem runs real Linux programs through
[unkernel](https://github.com/pithings/unkernel), a Linux kernel compiled to WebAssembly.
Every `bms_bash` command runs in this isolated guest with no configuration required. By
default, the guest has direct network access through the host's sockets. Set `"jail": true` in
[`network.json`](/bound/reference/configuration/#networkjs--networkjson) to boot the guest
without a network device (loopback only). Its CPU is emulated, so it runs on any host
operating system and architecture.

The guest keeps the virtual `/home/user` and `/tmp` in sync with the agent virtual filesystem:
files the agent wrote are visible to each command, and files a command changes persist like any
other virtual-file write. The guest stops after a period of inactivity or when a command times
out, is cancelled, or crashes, and the next command boots a fresh one.

Bound's MCP server commands (such as `github-bound` or `tavily`) appear as programs on the
guest's `PATH`, so they can sit in an ordinary pipeline
(`echo hello | tavily search --query - | tr a-z A-Z`). MCP resources are mounted read-only at
`/mcp`: programs list and read them like files, and writes fail.

By default, the guest boots a small built-in base system that works offline with no download.
The executor can boot a full distribution image such as Alpine or Debian instead. The image is
never modified, so every boot starts from the same state, and commands run as root.

### Connected client filesystem

The `boundless` terminal client connects a local working directory to Bound and provides file
and shell tools. These tools operate on the connected client's filesystem, so their
availability and effects are tied to that session.

By default, reads can reach files that the client process's operating-system permissions allow. Writes and shell commands run under OS-level write confinement: writes are restricted to the working directory and temporary directories allowed by the platform sandbox (seatbelt on macOS, bubblewrap on Linux, and an AppContainer lowbox on Windows). `.git/config` and `.git/hooks` stay read-only on every platform while ordinary Git state remains writable.

Setting `sandbox.profile` to `"strict"` adds read and write denial for common host credential stores, shell history files, and Bound's own key files (`vault.key`, host identity private keys, and pre-shared keys), and `sandbox.denyRead` extends that list with extra paths. Both the OS sandbox and the client's file, search, copy, and code-intelligence tools enforce these rules and resolve symlinks before granting access. See [Sandbox configuration](/bound/reference/boundless/#sandbox-configuration) for the protected path list and options.

## Limits of these controls

Each control protects one layer. Loopback binding restricts network reachability as a
deployment boundary. Application-level authentication for the web server belongs to an
external proxy, because the Responses API ignores bearer tokens. Transport encryption
protects traffic in transit. Keys and allowlists govern party authorization. MCP's `confirm`
setting governs calls through Bound, not direct access to the upstream server. The host OS
provides process isolation.
Write confinement restricts where host writes can land, and the `strict` sandbox profile hides listed host credential stores from client commands and file tools. Other readable files and outbound tools follow their own permissions.

## Related documentation

- [How Bound fits together](/bound/concepts/system-model/) for host, agent, and interface roles.
- [State, consistency, and multi-host operation](/bound/concepts/sync/) for replication and
  cluster transport.
- [Create a webhook](/bound/integrations/webhooks/) for webhook setup and signature options.
- [Connect MCP servers](/bound/integrations/mcp-servers/) for tool allowlists and the `confirm` setting.
- [Use the `boundless` terminal client](/bound/interfaces/boundless/) to connect a working
  directory and use its file and shell tools.
- [Agent tools](/bound/reference/agent-tools/) lists the available file and shell operations.
- [Responses API](/bound/reference/responses-api/) for endpoint behavior and deployment.
