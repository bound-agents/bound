# Threat model and trust boundaries

This document states who Bound defends against, what it trusts, where each boundary is enforced, and
where the boundaries are incomplete. Use it as a design-review checklist. Operator guidance lives in
[Security, sandboxes, and filesystems](../packages/docs/src/content/docs/concepts/security-boundaries.md).

## Summary

- Bound is a single-operator system. It does not isolate mutually hostile users.
- The web API and `/ws` have no authentication. A bind address, a `Host` check, and a browser origin
  check limit who reaches them. A local process that is not a browser passes all three.
- Every cluster host is fully trusted. A compromised peer is a compromised cluster.
- Prompt injection is not prevented. The agent's tool authority is the limit on what injected text
  can do, and that authority can include replacing the daemon binary.
- Official releases from v0.0.342 carry GitHub build attestations, and releases after v0.0.345 also
  attest container images. The installers, upgrader, and rollouts do not check them.

## Protected assets

- The operator's host: files, processes, and credentials readable by the Bound and `boundless` users.
- Replicated state in `bound.db`: conversations, memory, tasks, files, skills, and cluster settings.
- Secrets: `vault.key`, the host identity key, pre-shared keys, provider and MCP credentials, webhook
  secrets, and saved refusal requests.
- Execution integrity: which binary each host runs and which tasks and commands run on it.
- Spend: inference and other metered API calls.

## Threat actors and trust levels

| Actor | Controls | Trust |
| --- | --- | --- |
| Operator | Configuration, binaries, hosts, `boundctl` | Full |
| Cluster peer in `keyring` | Replicated rows and relayed requests | Full (see [Cluster sync](#cluster-sync-and-credentials)) |
| Platform sender | Message text and attachments | Can drive the agent; no per-sender tool limits |
| Model and provider | Every tool call the agent makes; all context sent to it | Acts with the agent's authority |
| External content | Web pages, search results, MCP results, webhook bodies, feed items, files | Untrusted |
| Agent-executed code | `bms_bash` guest programs, `boundless` shell commands | Untrusted or semi-trusted |
| MCP App or visualizer HTML | Script in a browser frame | Untrusted |
| MCP server | Tool definitions and results; host process for local `stdio` servers | As trusted as its transport (see [MCP](#mcp-servers-and-mcp-apps)) |
| Web page in the operator's browser | Cross-origin requests to loopback | Untrusted |
| Local or network caller | Any request to a reachable listener | Untrusted, but not authenticated on the web listener |
| Dependency and release channel | Code that ships in or replaces the binaries | Trusted at install time |

## Trust assumptions

Bound does not defend against compromise of any of the following:

- The operating system, kernel, and Bun runtime.
- Processes running as the Bound or `boundless` user outside a sandbox.
- Local configuration files, the data directory, and environment variables.
- Binaries, local `stdio` MCP servers, and rollout hooks that the operator installs or configures.
- The sandbox engines: unkernel, `@microsoft/mxc-sdk`, seatbelt, bubblewrap, and AppContainer. The
  host sandboxes are containment for agent mistakes, not boundaries against a determined adversary
  (see [Sandbox design](design/sandbox.md)).
- The daemon that a `boundless` client connects to. The daemon directs the client's local tools.
- Model providers, for the confidentiality of the context sent to them.

Out of scope: full-database encryption at rest, isolation between users of one Bound cluster, and
denial of service by the operator, a cluster peer, or a process running as the Bound user.

## Boundaries and defenses

### Agent tool authority

Content that reaches the model can request any tool the loop offers.

Current defenses:

- `web_fetch` and `web_search` wrap text results in an untrusted-content envelope that tells the model
  not to follow instructions in it.
- `web_fetch`, `web_search`, and the RSS poller refuse private, loopback, and link-local
  destinations, check every redirect, and pin the connection to the checked address.
- `web_fetch` and `web_search` also follow the network policy: a jail blocks them, and a host
  allowlist limits each request hop.
- `query` runs on a read-only connection and blocks `change_log`, `durable_work`, credential
  ciphertext, webhook secrets, and raw page tables.
- MCP servers and tools can be disabled or require confirmation (see
  [MCP servers and MCP Apps](#mcp-servers-and-mcp-apps)).
- `query` scopes a non-operator user's reads of threads, messages, turns, tasks, advisories, and
  connector bindings to that user. It also scopes saved tool results, event bodies, stored media, and
  uploads in the `files` table; files of these kinds with no recorded owner are readable by the
  operator only. This scoping is not yet a complete isolation boundary.
- The `bms_*` file tools and searches, `show`, skill imports, and `file_ref` blocks apply the same
  ownership rule. Another user's file looks like a missing one, also through a link. In the
  directories that hold these files, a non-operator's agent can change only files that user already
  owns. When a stored file is loaded into the workspace, a path that contains `..` or passes through a
  link cannot make it replace another user's file.
- Tasks record an owner. Through the agent's `task` and `cancel` tools, a user's thread can update or
  cancel only that user's scheduled tasks. Operator threads, system-owned threads, and system-owned
  tasks can change the operator's tasks and system tasks, including tasks with no recorded owner, but
  not another user's.
- `notify` refuses to cross from one user's thread to another's. A connector binding attached from a
  non-operator's thread belongs to that user, and other non-operator users cannot see or detach it.
- The `daemon` tool's rollout changes require cluster dev-mode.

Gaps:

- The envelope is an instruction to the model. It enforces nothing. Other tool results and inbound
  messages carry no equivalent envelope.
- There are no per-sender tool permissions. `query` and `connector` limit data by the thread's owner,
  not by who sent the message.
- Operator threads, system-owned threads, and system-owned tasks can read every conversation through
  `query`. System-owned threads include webhook, RSS, and check deliveries and connector bindings the
  operator attached, so untrusted text in one can request those reads.
- `query` does not scope memory or ordinary workspace files, which all users share.
- File ownership is not enforced everywhere
  ([#865](https://github.com/bound-agents/bound/issues/865)). Another user's saved tool results,
  event bodies, stored media, and uploads, and every saved refusal request, stay reachable through:
  - the `bms_bash` guest, which mounts the whole workspace;
  - `bms` MCP servers, whose guests mount the same workspace;
  - the built-in document viewer, which opens any workspace path;
  - `/api/files`, which lists and reads every user's stored files as the operator, without sign-in;
  - `/api/sandbox/file`, which reads and writes any workspace path without authentication, and
    `boundless_copy`, which uses it with a path the agent chooses;
  - web terminals, which mount the same workspace.
- A copy made through one of those routes into the shared workspace is an ordinary shared file.
- The web UI has no approval prompt, so a `confirm` list blocks its tools outright on daemon-run
  servers ([#839](https://github.com/bound-agents/bound/issues/839)).

Accepted behavior:

- Local-build rollover is autonomous ([#532](https://github.com/bound-agents/bound/issues/532)). The
  `daemon` tool's `rollover` action installs a compiled binary from an absolute path on the daemon
  host. It needs a supervised, compiled install and a passing preflight, and no operator approval. An
  agent that can place a binary on the host can run code outside every sandbox.
- Web rollout controls work with cluster dev-mode off
  ([#623](https://github.com/bound-agents/bound/issues/623)), because the rollout API does not check
  it. A local process that passes the loopback and header checks can change a rollout.

### `bms_bash` guest and web terminal

`bms_bash` and web terminal sessions run in unkernel, a Linux kernel compiled to WebAssembly. The
guest sees the virtual filesystem and no host disk. See [Sandbox design](design/sandbox.md).

Current defenses:

- `bms_bash` external networking follows the replicated `network.policy` narrowed by the host's
  `network` section: jailed, a host-name allowlist, or open outbound TCP.
- All guest connections pass through a relay on the host. It resolves each name once, refuses the
  connection if any answer is loopback, unspecified, or an address of one of the host's interfaces,
  and dials only checked addresses. UDP is refused, and guest DNS returns placeholder addresses.
- The relay also refuses a fixed list of cloud metadata and credential addresses under every policy,
  even if `allowed_hosts` names one. This covers BMS server guests too.
- `http://bound` is the one network route from the guest to a host service. It serves only the
  Responses and model-list endpoints and rejects cross-origin browser requests. The web API is not on
  it.
- Web terminal and BMS server VMs get neither the host command bridge nor `http://bound`.
- Web terminal VMs boot without a network device.
- Named distribution images are checked for size and SHA-256. The built-in base system, which does
  not verify TLS certificates, gets no external network.
- Guest memory is capped. `bms_bash` also caps output size and run time.
- With a named distribution and a persistent data disk, changes to the `bms_bash` guest's system
  files replicate to hosts running the same distribution. `/home/user`, temporary and volatile paths,
  and listed credential paths are excluded. Receivers verify each file's SHA-256, enforce size limits,
  and reject unsafe paths and links. Web terminals and BMS server guests do not take part.
- Guest install declarations hold only validated package and runtime names. A host installs missing
  names in its own guest under its own network policy.
- The guest `workspool` command offers `status` only: counts and oldest age by work kind and claim
  state. Listing payloads, redriving, and purging need `boundctl workspool` on the host that owns the
  queue. For host shells, see [`boundless` host sandboxes](#boundless-host-sandboxes).
- When a guest write replaces a concurrent workspace change, Bound reports the affected paths to the
  agent or the terminal. The agent is also told about skipped writes.
- A workspace file that cannot be saved, for example because it is over a size limit, does not block
  other files. Bound keeps the last saved version, tells the agent or terminal, and retries. A retry
  never replaces a version stored since the edit. For a saved tool result, it also never replaces a
  file another user owns; Bound discards that edit and logs the path.
- A deletion is postponed while an unsaved file may hold the only other copy of the deleted content.
  If the stored version changes meanwhile, Bound abandons the deletion and the newer file returns.
  Removals of saved refusal requests are never postponed or abandoned.

Gaps and residual risk:

- Guests can reach private-LAN and other link-local addresses whenever the network policy admits
  them. The metadata block covers listed addresses only.
- The host-address check covers addresses on the host itself. A device elsewhere that forwards
  traffic back to a host service is outside it.
- The default is open outbound networking, so guest code can send any virtual file elsewhere. A
  host-name allowlist restricts neither ports, URL paths, methods, nor headers.
- `http://bound` has no authentication and stays reachable from a jailed `bms_bash` guest, where it
  spends inference.
- Host commands are bridged into the `bms_bash` guest: `workspool`, `bms-mcp`, `bms-install`, and
  MCP server commands. Guest code can run them. MCP server commands use the host's network and
  credentials regardless of the guest network policy.
- Guest code runs as root. With a persistent data disk, changes to the guest system, including
  planted programs, survive reboots, and replication carries them to other hosts.
- Replicated guest files arrive over cluster sync, so a jailed guest still receives them. Hashes
  detect corruption, not a malicious origin. Secrets outside the excluded paths replicate too.
- [`boundctl guest-layer remove`](../packages/docs/src/content/docs/operations/cli.md#boundctl-guest-layer)
  stops sharing a layer. Other hosts learn of the removal at a consistency check, on reconnect, or at
  daemon start. A host with changed files, or one publishing or applying at the time, can publish the
  layer again. Removal leaves installed files in place, except that an interrupted apply restores or
  deletes the paths it covered. It does not revoke copied secrets, and an agent with host shell access
  can run it too.
- Guest code can add install names with `bms-install`. Hosts whose guest runs a distribution image
  then install any they are missing, as root in the guest.
- Workspace files that the guest or a terminal writes persist to the synced `files` table and reach
  every host. Overwrite notices report a concurrent change; they do not preserve it.
- An unsaved file exists only in one host's memory, and a restart loses it. Until a postponed
  deletion is stored, other hosts still have the file and a restart restores it, so deleting a file
  is not proof that its content is gone.
- Agent runs that overlap on one host share a live workspace. Bound records which agent run or terminal
  made each change and credits the edit to it. A change made outside those paths, such as a web upload,
  has no recorded writer, so it can be credited to the run that saves it or to the path's previous
  writer. If that edit cannot be saved, its path and size, but not its contents, can go to the wrong
  conversation, which can belong to another user.
- A named image's size and SHA-256 come from an index in the same release, so the check detects a
  corrupted download, not a compromised publisher.

Accepted behavior:

- A locally configured image file is not checked against a digest. The guest boots whatever the file
  contains.

### `boundless` host sandboxes

`boundless` shell commands run on the real checkout under seatbelt (macOS), bubblewrap (Linux), or an
AppContainer lowbox (Windows). File tools run in the `boundless` process and apply their own path
checks.

Current defenses:

- Writes are confined to the session directory, temporary directories, linked-worktree Git metadata,
  and configured `writablePaths`.
- `.git/hooks`, `.git/config`, and `core.hooksPath` directories stay read-only.
- `profile: "strict"` hides a fixed list of credential stores and Bound key files in their
  conventional locations, and `denyRead` hides the paths the operator lists.
- A sandbox that cannot start fails closed unless `onUnavailable` is `"passthrough"`.
- `/sandbox` overrides are typed by the operator in the TUI and do not survive a restart.
- Agent Client Protocol (ACP) sessions ask the editor for permission before running a tool, unless a
  session mode or remembered decision allows it. Tools in a `confirm` list always need approval for
  each call.

Gaps and residual risk:

- The default profile reads everything the user can read on macOS and Linux, including `bound.db`
  (which holds saved refusal requests) and `vault.key` on a daemon host.
- `strict` hides key files only in the conventional data directories and does not hide refusal
  captures left by older versions. Add other paths to `denyRead`.
- Neither profile denies reads of `bound.db`. On macOS and Linux, a sandboxed shell can therefore read
  durable work payloads that the guest `workspool` command withholds, unless `denyRead` covers the
  data directory. Changing the queue, as `boundctl workspool redrive` and `purge` do, needs a data
  directory inside a writable root or confinement turned off. The tool check that refuses shell
  commands naming the database is a heuristic for preventing mistakes.
- On macOS and Linux, protection pins paths under `.git`, not the `.git` directory itself.
- `/sandbox off` removes shell confinement, `.git` protection, and read denial for that thread. The
  ACP `bypassPermissions` mode removes the sandbox and every prompt except those for `confirm`-listed
  MCP tools.
- On some platforms, sandboxed shell commands can reach host loopback and therefore the
  unauthenticated web API ([#561](https://github.com/bound-agents/bound/issues/561)). The macOS
  open network policy, which is the default, allows it. The Linux policy denies it, and the Windows
  lowbox relies on AppContainer loopback isolation. Treat the Linux and Windows denials as policy
  settings, not verified guarantees.

### Web UI and API

The web listener (default `localhost:3001`) serves the UI, `/api/*`, `/v1/*`, and `/ws`.

Current defenses:

- The daemon refuses a non-loopback `WEB_BIND_HOST` unless `BOUND_ALLOW_UNSAFE_WEB_BIND=1`.
- A `Host` header, when present, must name a loopback host or the specific bind host, which blocks DNS
  rebinding. A request without the header passes this check.
- Browser requests from another origin, including another local port or a sandboxed frame, are
  rejected on `/api/*`, `/v1/*`, `/ws`, and every state-changing request.
- `/api/daemon` and rollout changes accept loopback TCP peers only, and their state-changing requests
  require a custom header.
- Rendered Markdown and Mermaid SVG pass through DOMPurify. Remote images load only after a click on
  a button that names the host.
- UI pages send a Content Security Policy that limits scripts and connections to Bound's own origin,
  and they refuse framing by other sites.
- Stored files download as attachments unless they are non-SVG images, audio, or video, and carry
  `nosniff`.
- Credential API responses carry metadata only.

Gaps:

- There is no authentication on any route, including loopback
  ([#21](https://github.com/bound-agents/bound/issues/21),
  [#561](https://github.com/bound-agents/bound/issues/561)). Any caller that reaches the listener can
  change MCP servers, server switches and tool policy, network policy, checks, skills, files,
  credentials, and rollout settings, and
  can start turns and terminals. Loopback-only routes are open to every local process.
- The origin check relies on headers that browsers add. It does not identify other clients, which
  can also send any `Host` header.
- A reverse proxy on the same machine connects from loopback, so requests it forwards pass the
  loopback checks. With a non-loopback bind, put an authenticating proxy or private network in front.
- Remote audio and video attachments fetch metadata when they render, without a click. This can
  reveal to the media host that the message was viewed.

### MCP servers and MCP Apps

| Transport | Where the server runs | Confinement |
| --- | --- | --- |
| `stdio` | Host process | None |
| `bms` | Dedicated unkernel guest | No external network unless declared and permitted by policy; runtime installation uses the host's policy |
| `http` | Remote | Requests made by the daemon with stored headers or OAuth tokens |

Current defenses:

- `allow_tools` limits exposed tools, and the cluster-wide disable toggles apply to relayed calls.
  For `bms` servers, the operator's server switch and tool policy belong to the server name and
  survive removal and reinstallation. A guest can narrow that policy but not widen it.
- The daemon refuses a call to a `confirm`-listed tool in conversations, task runs, aux agents,
  relayed calls, and MCP Apps. For its own servers, `boundless` shows the arguments and asks for each
  call. Denial, cancellation, a five-minute timeout, or having no way to ask refuses it.
- MCP App tool lists and calls are checked against `allow_tools` and the per-tool disable toggles.
  Calls are also checked against `confirm`. For a peer-owned server, the serving host applies its own
  configuration and the replicated `http` and `bms` registrations, and the owner checks its own
  lists.
- MCP App HTML runs in a frame with `allow-scripts` and no `allow-same-origin` or form submission.
  Its opaque origin keeps it away from the host page, and the web API rejects its requests. A separate
  response policy blocks external connections unless the app declares their origins. Upstream
  credentials stay server-side in the proxy.

Gaps:

- An app's server chooses which external origins its frame may contact, and Bound does not ask the
  operator. The built-in visualizer allows four public CDNs.
- An app can post messages to its conversation and ask the browser to open any URL. Bound asks for no
  approval for either.
- A host serving a peer's MCP App cannot see an `allow_tools` or `confirm` list held only in the
  peer's private configuration. Enforcement of that list rests with the owner, which must run a
  release that checks App calls.
- The `bms` switch and tool policy apply to a name, not a program. Guest code can register the same
  program under another name.
- Hosts on v0.0.341 or earlier do not apply the `bms` tool policy and can stop honoring a server's
  switch.

Accepted behavior:

- Agents and guest code may add, replace, or remove `bms` servers with `bms-mcp` without operator
  approval ([#840](https://github.com/bound-agents/bound/issues/840)). Registrations and program
  files replicate, a registration can ask for the host's network policy, and the server's tools reach
  the agent on every host. The limits are the operator's network policy, server switch, and tool
  policy.

### Cluster sync and credentials

Hosts connect over `/sync/ws`. See [Sync protocol](design/sync-protocol.md) and the
[credential store](design/specs/2026-12-07-replicated-credential-store.md).

Current defenses:

- Peers authenticate with operator-listed ML-DSA-87 keys and derive per-connection keys with
  ML-KEM-1024. Frames use XChaCha20-Poly1305.
- An optional per-peer pre-shared key is mixed into the session key. Changing it closes the session.
- The handshake binds the intended hub and rejects stale or repeated attempts.
- Application credentials replicate as ciphertext. The vault key ring stays outside the database.
  Each OAuth bundle has one owner host that serializes its writes, a rule that hosts follow rather
  than one that constrains a compromised peer.
- Each host checks a replicated release target against its own local trust settings (see
  [Supply chain](#supply-chain-and-releases)).
- Change-log recovery requests run only on an authenticated session that negotiated them, and only
  for that peer's recorded gap. Replay resumes only after the peer's state digest matches the hub's
  and the peer acknowledges a one-use receipt. Changed credentials invalidate the attempt. Nothing
  in production creates a recovery gap, so this path is not active.

Gaps and residual risk:

- There is no authorization between peers. Replicated rows are applied on the sender's authority,
  including cluster settings, MCP registrations and tool policy, tasks, skills, checks, memory, guest
  system files, guest install declarations, and release targets.
- Every host holds the vault key ring, so one compromised spoke exposes all replicated credentials.
- Relayed work is authorized by the delivering peer, not by the originating host
  ([relay trust](design/specs/2026-06-02-spoke-relay-trust.md)). A compromised hub can claim any
  origin.
- Removing a peer from `keyring` and reloading closes its session, but the peer keeps everything it
  already synced. Rotate every secret it held; vault key rotation does not revoke copied values. If
  any part of the reload fails, the old keys and sessions stay active, so check the log. Windows needs
  a restart.
- A host that stays offline prevents change-log pruning, so the log can grow without limit
  ([#854](https://github.com/bound-agents/bound/issues/854)).
- Under a network partition, two hosts can each run the same scheduled firing
  ([#183](https://github.com/bound-agents/bound/issues/183)). Stored results converge; inference cost
  and external side effects happen twice.

### Local data directory

Current defenses:

- On Windows, `bound init`, `bound start`, and `bound service install` create a missing data directory
  with its final access list in the creation call: the current account, SYSTEM, Administrators, and
  the Bound service. If that fails, the command stops and writes nothing there. Service install does
  this before it writes `service.env`, which it creates with its access already limited.
- Bound creates the directory under a temporary name and refuses to use it if anything appeared in it.
  A leftover temporary directory that holds an entry or is a link stops later starts. Bound removes
  only an empty one whose name matches Bound's format, after its creator exits or ten minutes pass.
- On Windows, Bound checks an existing data directory and warns when another account can read, change,
  or replace it. The check covers the directory, every folder above it, the files inside, and the
  config directory itself. An incomplete check is reported as incomplete, with the findings made so
  far.
- `bound service install` records the installing account's SID in the service's registry key, which
  by default only administrators and SYSTEM can write. The service uses it to keep that account's
  access in the repair command it prints, and prints no command without it.
- On macOS and Linux, key files are written owner-only.
- On Windows, `vault.key` does not inherit access. The account that wrote it and Administrators have
  Full Control. The Bound service and the recorded operator each get Read and Delete on a file the
  other wrote. An account's own write gives the service access only when the install record names that
  data directory. Service install grants on an existing `vault.key` only if it is a regular file with one
  name, because the service can create links in the data directory.

Gaps:

- Bound only warns about an existing Windows directory that other accounts can reach. An account that
  can create folders in the parent can create the data directory first, and Bound then treats it as
  existing.
- An account that can create entries in the parent can block the first start by planting a temporary
  entry.
- The check runs at startup, `bound init`, and service install. It does not notice later changes. It
  does not follow links or junctions, stops after a time limit, and names only a sample of the files
  that share the same permissions.
- The check does not cover files inside the config directory.
- The recorded operator is the account that ran the elevated install. If a standard user elevated with
  another account's credentials, the service may report that user's access, and the printed repair
  removes it.
- A service installed under a user profile probably cannot read the permissions of the folders above
  it, so its check is incomplete at every start.
- The check does not report grants to AppContainer SIDs and does not evaluate deny entries.
- Service install checks `vault.key` for links just before the grant. The file could be swapped between
  the two steps.
- The install record matches a data directory by path text. If a foreground start reaches the directory
  by another spelling, such as a junction, and rewrites `vault.key`, the service loses access until
  `bound service install` runs again.
- The printed repair changes the data directory only. Access granted directly on files inside, on
  folders above, or on the config directory remains until the operator removes it.
- On macOS and Linux, Bound sets no mode on the data directory or `bound.db`. Access depends on the
  umask and parent directories.

### Saved refusal requests

With `refusal_capture` enabled, a host saves the request body of each refused model call as a file
under `/home/user/.refusal-captures` in the virtual filesystem. Capture is off by default. See
[Refusal request captures](design/refusal-captures.md).

Current defenses:

- Bound does not log captures or add them to context itself, and HTTP headers are not saved.
- Agents, guest code, web terminals, and the sandbox file API can read, copy, and delete captures, but
  cannot create, change, move, or replace them.
- `query`, the `bms_*` file tools, and `show` expose captures only to the operator and system-owned
  work. They have no recorded owner, so even the user whose request was refused cannot read them that
  way.
- Retention is bounded by age and count per originating host, and continues after capture is disabled.
  Bodies over 1 MiB are not saved.
- Captures that older versions left in the data directory stay on that host and are pruned the same
  way. Bound restricts them to the current user, with an owner-only access list on Windows, and warns
  if it cannot.

Gaps:

- A capture holds the full prompt in plain text, including memory, tool results, and file contents.
- Captures replicate to every host in the cluster, in the `files` table and the change log.
- Any user who can direct an agent can still read every capture, including those from other users'
  conversations, through `bms_bash`, `bms` MCP servers, the document viewer, `boundless_copy`, web
  terminals, `/api/files`, and `/api/sandbox/file`
  ([#865](https://github.com/bound-agents/bound/issues/865)). The operator's own unscoped file
  searches include them, and guest code can send them out if the network policy allows it.
- The same callers can delete captures, so a capture is not a tamper-proof record.
- A deletion is stored when the run ends. If the daemon restarts first, the capture comes back.
  `DELETE /api/sandbox/file` reports success before the deletion is stored.
- Deletion and retention clear the current rows. Change-log history, database pages, and backups can
  keep the bodies, with no fixed limit while a peer is offline.
- Copies made elsewhere are ordinary files that capture retention does not remove.
- Any process running as the same user can read captures through `bound.db`, including a
  default-profile `boundless` shell.

### Webhook and platform ingress

`POST /webhook/:name` is served on the sync listener (default `localhost:3000`).

Current defenses:

- GitHub, Stripe, Slack, and raw formats verify HMAC-SHA-256 in constant time. Stripe, Slack, and raw
  reject timestamps older than five minutes.
- The unsigned format works only while the cluster-wide unauthenticated switch is on.
- Bodies are capped at 1 MiB, and a rejected delivery does not reveal whether the webhook name
  exists.
- Telegram rejects senders outside its allowlist and mapped identities; with neither, it rejects
  everyone. A non-empty Discord `allowed_users` list limits direct messages, restricted built-in
  commands, and event-routed slash commands and context-menu actions in both DMs and guilds.
  Rejected event-routed interactions receive a private "not authorized" reply before any attachment
  download, callback storage, or event emission. A failed rejection reply does not admit the interaction.

Gaps:

- A valid signature authenticates the sender service. The body remains untrusted input to the agent.
- In an attached guild channel, any member can trigger the agent. If the operator attached the
  channel, those turns can read every user's conversations through `query`.
- Discord `allowed_users` does not filter guild channel messages; channel subscriptions determine
  which guild conversations reach the agent.

Accepted behavior:

- The GitHub format has no replay window. Deduplication uses delivery ID headers that no signature
  covers, so a captured delivery can be deliberately replayed and run again. The other signed formats
  can be replayed the same way within their five-minute window.
- An empty Discord `allowed_users` list admits any direct-message sender and event-routed interaction
  user. A stock install registers only the gated built-in `/model`; event-routed interactions require
  another command registered on the Discord application and an `interaction.received` attachment.

### Supply chain and releases

Current defenses:

- Release builds install from the lockfile with `--frozen-lockfile` and restore no shared Actions or
  Bun cache.
- The install scripts and `bound service upgrade` check each binary against `SHA256SUMS`.
- Before a rollout downloads or runs anything, the host requires a release version, no downgrade
  unless its own `service.rollout.allow_downgrade` permits one, and artifact URLs from the official
  release or a prefix listed in its own `service.rollout` settings.
- A host with its own `signing_public_key` requires a valid ML-DSA-87 signature over `SHA256SUMS`. A
  target cannot replace that key.
- The release workflow attests every release binary and `SHA256SUMS`. Releases after v0.0.345 also
  attest each platform image and the multi-architecture index before assigning release tags.
  Operators can
  [verify an image](../packages/docs/src/content/docs/operations/run-in-container.md#verify-an-image-by-digest).
  Workflow actions are pinned to commit hashes, and each release job gets only the permissions it
  declares.

Gaps:

- The install scripts, `bound service upgrade`, and rollouts do not check release attestations. Their
  checksums come from the same source as the binaries, so they detect corruption, not a compromised
  publisher. Operators can
  [verify a download](../packages/docs/src/content/docs/operations/cli.md#verify-a-download) by hand.
  ML-DSA-87 signature checks are for operators who sign and host their own artifacts.
- An attestation shows which workflow built a file or image. It does not show that CI passed or that
  the commit came from `main`.
- A replicated or API-written target can move hosts to any newer official release. The upgrade
  runs the downloaded binary for preflight before installing it.
- With `BOUND_ROLLOUT_HOOK` set, the hook replaces Bound's download and verification after the trust
  check. The hook must verify what it downloads and quote the values it receives.
- Dependencies run with the daemon's full authority.

## Design review checklist

For a change that adds a surface, tool, or data flow, answer each question:

1. Which actor supplies the input, and what is its trust level?
2. Does it add an unauthenticated route or WebSocket message? What can a sandboxed command or other
   local process do with it?
3. Does it let model output, a replicated row, or a relayed request reach host execution?
4. Does it send data off the host? Which network policy applies?
5. Does it expose a secret to a response, log, span, `query`, or guest filesystem?
6. Does it change what a compromised peer can do?
7. If it relies on operator approval, which code asks, and what happens with no one present?
8. Which section of this document changes?

Update this document when a boundary changes or a linked issue closes.
