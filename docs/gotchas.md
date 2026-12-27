# Common Gotchas

Operational, provider, sandbox, and runtime traps encountered in this codebase. [CONTRIBUTING.md](../CONTRIBUTING.md#common-gotchas) summarizes the areas covered here; check the relevant section before debugging an unfamiliar failure.

## LLM drivers, AI SDK, and prompt caching

### AI SDK inputTokens is the summed total, not non-cached input

Across Bedrock and Anthropic adapters, the AI SDK's `usage.inputTokens` sums `noCache + cacheRead + cacheWrite`. The non-cached portion billed at the full input rate lives on `usage.inputTokenDetails.noCacheTokens`. `extractUsage` in `packages/llm/src/bridge/stream.ts` reads `inputTokenDetails.noCacheTokens` first and falls back to `inputTokens` only when details are absent, so `StreamChunk.done.usage.input_tokens` and `turns.tokens_in` store non-cached tokens only. `tokens_in`, `tokens_cache_read`, and `tokens_cache_write` are disjoint components whose sum is the wire prompt size (`applyActualUsageToContextDebug` sums all three back into `actualTotalTokens` for inflation tracking, while `calculateTurnCost` prices each bucket separately).

### Cross-provider tool_use portability (id and name)

`tool_use.id` and `tool_use.name` persist in `messages` and replay across model switches. Anthropic requires `^[a-zA-Z0-9_-]+$` on `tool_use.id`, and Bedrock Converse caps both `toolUseId` and `toolUse.name` at 64 chars (`[a-zA-Z0-9_.:-]+` and `[a-zA-Z0-9_-]{1,64}`). OpenAI-compatible upstreams violate both when synthesizing fallback IDs (`functions.<name>:<index>`) or leaking template tokens (such as Moonshot's `<|tool_call_argument_begin|>`) into tool IDs and names.

Stream-boundary handling in `mapChunks` (`packages/llm/src/bridge/stream.ts`) passes IDs and names through raw so models like Kimi keep their native ID shape on same-model turns, logging a warning only when length exceeds `MAX_TOOL_USE_ID_LENGTH` (64). Rewriting happens at the read boundary in `toModelMessages` (`packages/llm/src/bridge/messages.ts`) against the target `(provider, model)` `WireEnvelope` (`ANTHROPIC_ENVELOPE`, `BEDROCK_PERMISSIVE_ENVELOPE`, `PERMISSIVE_ENVELOPE`, `OPENAI_RESPONSES_ENVELOPE`) via `sanitizeToolUseId` and `sanitizeToolNameForEnvelope`. Both functions are deterministic and idempotent across assistant `tool_use` parts, `tool_result.tool_use_id`, `toolNameById`, and `toToolSet`, so historical rows self-heal on wire projection without mutating persisted messages. Route any new ID- or name-bearing bridge field through these helpers.

### OpenAI Responses reserves tool names (`tool_search`, `shell`, …)

`@ai-sdk/openai`'s Responses input converter (`convert-to-openai-responses-input.ts`) special-cases assistant tool calls matching OpenAI's server-tool names (`OPENAI_RESPONSES_RESERVED_TOOL_NAMES` in `packages/llm/src/bridge/messages.ts`: `tool_search`, `shell`, `local_shell`, `apply_patch`, `computer`). `tool_search` is rewritten unconditionally into a `tool_search_call` item while its plain-text result still serializes as `function_call_output`, orphaning `call_id` and failing on the wire with HTTP 400 `Invalid 'input': value did not match any expected variant` after local `validatePrompt` succeeds.

`OPENAI_RESPONSES_ENVELOPE` sets `reservedToolNames: OPENAI_RESPONSES_RESERVED_TOOL_NAMES`, and `sanitizeToolNameForEnvelope` appends `_fn` (`RESERVED_TOOL_NAME_SUFFIX`) after charset/length normalization across `tool_use`, `toolNameById`, and `toToolSet`. `/chat/completions` drivers keep `PERMISSIVE_ENVELOPE` without reserved-name escaping. Give any new provider whose wire converter special-cases tool names its own `WireEnvelope.reservedToolNames` set rather than renaming tools globally.

### thinking-signature portability

`thinking` `ContentBlock`s persist in `messages` and replay on later turns. Bedrock-Anthropic and Anthropic-direct reject any `thinking` block lacking a cryptographic `signature` (`messages.N.content.M.thinking.signature: Field required`, HTTP 400), which happens after an interrupted stream capture or when a signature-less reasoning block from a non-Anthropic model routes to an Anthropic target.

At the read boundary, `buildReasoningPart` (`packages/llm/src/bridge/messages.ts`) drops any `thinking` block that lacks both `signature` and Bedrock `redacted_data` whenever `reasoningProviderOptions` is `"bedrock"` or `"anthropic"`. Inline text and `tool_use` blocks on the same assistant turn survive intact, Bedrock `redacted_data` blocks still replay via `providerOptions.bedrock.redactedData`, and non-signature targets keep bare reasoning text.

A signed block can still fail: Anthropic binds each signature to the exact prefix that minted it, and Bound rewrites earlier context between turns (telescoping folds, volatile-context refreshes, offload pointers). The provider then rejects the whole request with ``Invalid `signature` in `thinking` block. The block is bound to a different conversation`` (HTTP 400). Two layers in `packages/llm/src/drivers/thinking-binding-recovery.ts` handle it on the Anthropic direct, Bedrock Converse, and Mantle anthropic-mode drivers:

- Claude requests with adaptive thinking send `thinking.block_binding.prefix_mismatch_behavior: "drop_block"` plus the `thinking-binding-controls-2026-08-01` beta (merged with any other betas). `@ai-sdk/anthropic` serializes `thinking.blockBinding` itself; `@ai-sdk/amazon-bedrock` rebuilds `additionalModelRequestFields.thinking` from `reasoningConfig.type` and would erase the field, so `buildConverseThinkingBinding` (`bedrock.ts`) sends the whole adaptive `thinking` object in `additionalModelRequestFields` and leaves only `maxReasoningEffort` in `reasoningConfig`. A route that rejects the beta or field is remembered in memory per route and stops receiving it.
- If the signature rejection still arrives (enabled/disabled thinking, or a route without binding controls), `withThinkingBindingRecovery` reissues once with `stripThinking: true`, which drops every replayed `thinking` block. No retry happens after content has streamed, and the rejection never reaches route-health.

### Tool-result content items must match ai@7's prompt schema

`buildToolResultOutput` (`packages/llm/src/bridge/messages.ts`) serializes media inside `tool_result` as `output: { type: "content", value: [...] }`. In `ai@7`, items in `value` must use tagged inline data — `{ type: "file", data: { type: "data", data }, mediaType }` — even though top-level user/assistant `filePartSchema` accepts bare `string | Uint8Array` data. Legacy `{ type: "media", ... }` or untagged items fail `modelMessageSchema` validation for every model on every subsequent turn.

Downstream handling also splits by adapter: Anthropic, Bedrock, Mantle, ChatGPT OAuth, and Copilot map `file` items natively, whereas `@ai-sdk/openai-compatible` JSON-stringifies `content` arrays into the tool message text (leaking raw base64 into every later prompt). Drivers on `/chat/completions` (`OpenAICompatibleDriver` and OpenCode Go's chat-completions leg) therefore pass `toolResultMedia: "text-only"`, substituting deterministic `[Image omitted: ...]` placeholders and `text_representation` for documents. As a final defense, `guardPromptSchema` validates every message against `modelMessageSchema`, replacing any invalid part with `[Unsupported <type> content omitted: it does not match the model prompt schema]` and logging a warning without breaking tool-call pairing or prompt-cache stability. Treat any `guardPromptSchema` warning as a bridge bug.

### Mantle GPT-5.x automatic prompt cache is exact-match, not prefix

Against `bedrock-mantle.<region>.api.aws/openai/v1`, automatic prompt caching keys on the full request rather than longest prefix: identical back-to-back payloads hit ~100% `cached_tokens` within a brief connection-affinity window, whereas normal agent turns that append tool results to a shared prefix report `cached_tokens: 0` (`prompt_cache_key` has no effect, and `promptCacheRetention: "24h"` plus `store: false` are required to cache at all).

`BedrockMantleDriver` (`packages/llm/src/drivers/bedrock-mantle.ts`) mitigates this on models that support explicit breakpoints (such as the GPT-5.6 family, which accepts up to four `prompt_cache_breakpoint` markers): it sends one anchor breakpoint on the `system` instructions message and up to `MAX_OPENAI_MESSAGE_BREAKPOINTS = 3` message/part/tool-output breakpoints via `attachOpenAIPromptCacheBreakpoint` (`packages/llm/src/bridge/messages.ts`). Breakpoints and `prompt_cache_options.ttl` are attempted by default and disabled per route via `CacheFieldRecoveryState` if rejected once (GPT-5.4/5.5 reject `prompt_cache_breakpoint` and fall back to the uncacheable exact-match path — avoid them for deep multi-turn sessions unless a future Mantle deploy fixes server-side prefix matching). Check warm-turn `tokens_cache_read` in `turns` or the agent harness `cache` diagnostic (`--dump-wire`) to verify hits.

### `@ai-sdk/openai` injects `reasoning.summary` on Mantle Responses turns

`@ai-sdk/openai`'s Responses model defaults `reasoning.summary` to `"detailed"` whenever `reasoningSummary === undefined`, reasoning is active, and `effort` is not `"none"`. Because `buildMantleOpenAIOptions` (`packages/llm/src/drivers/bedrock-mantle.ts`) sets `forceReasoning: true` (required because Mantle's `openai.*` IDs bypass the SDK's ID-based reasoning check) alongside an effort level, leaving `reasoningSummary` `undefined` causes every effort-bearing Mantle turn to fail with `400 Unsupported parameter: 'reasoning.summary'`.

`buildMantleOpenAIOptions` pins `reasoningSummary: null` unconditionally (`null` takes the SDK's explicit `.nullish()` branch and omits `summary` from the wire body; `undefined` falls back to `"detailed"`). The sole exception is `bedrock-runtime.<region>.amazonaws.com/openai/v1`, which constructs `BedrockMantleDriver` with `reasoningSummaries: true` and sends `reasoningSummary: "auto"` only when `thinking` is `{ type: "adaptive", display: "summarized" }`. If a runtime model still rejects `reasoning.summary` (`isReasoningSummaryRejection`), the driver records that model ID on the instance and retries once with `null`. Always-reasoning models (`isAlwaysReasoningModel` in `bedrock-reasoning-guards.ts`) map disabled thinking to effort `"low"` instead of `"none"`, keeping the summary gate independent.

### Encrypted reasoning is bound to the provider that minted it

OpenAI-Responses encrypted reasoning (`reasoning_encrypted_content`, returned under `store: false`) can only be decrypted by the exact endpoint and account that minted it. A single logical model (for example `gpt-5.6-sol`) can route across Bedrock Mantle, `chatgpt-oauth`, and `github-copilot` Responses — or across two accounts/regions on the same host — and replaying provider A's blob into provider B fails the request with HTTP 400 (`invalid encrypted reasoning` / `Encrypted content could not be decrypted or parsed` / `encrypted content missing recognized prefix` / `encrypted reasoning was created for a different account or provider`). Two `bedrock` or `bedrock-mantle` backends in one region (for example `bedrock-main` and `bedrock-share` on different AWS accounts) are distinct deployments; `openai.*` models on a `bedrock` namespace are served over Responses on bedrock-runtime by `BedrockMantleDriver`, not by the Converse `BedrockDriver` (the Converse wire carries no encrypted reasoning). Never infer the minting endpoint from the blob's text prefix.

Two layers in `packages/llm` handle cross-route switches:

1. **Origin stamping (`buildReasoningOrigin` in `drivers/shared.ts`)**: `reasoning-end` stamps `reasoning_origin` as `${siteId}:${provider}[:${detail}]` (region + mode + backend or namespace id on Bedrock and Mantle; backend `config.id` on `chatgpt-oauth` and `github-copilot`, inherited across expanded namespace models) and carries it across the relay. At request build, the executing driver passes its own `reasoningOrigin` to `toModelMessages`, and `buildReasoningPart` drops mismatched encrypted blobs before sending.
2. **Strip-and-retry (`withEncryptedReasoningRetry` in `drivers/shared.ts`)**: if an unstamped legacy or mismatched blob still triggers `isEncryptedReasoningRejection` (`bridge/request-diagnostics.ts`), the driver retries once with `stripEncryptedReasoning: true`, preserving inline text and tool calls on the turn.

### OpenAI-compatible providers never report cache-write tokens

OpenAI-compatible `/chat/completions` endpoints (GLM, Kimi, DeepSeek, …) report only `prompt_tokens_details.cached_tokens` (a read counter) and leave `turns.tokens_cache_write` `NULL`; `chatgpt-oauth` Responses reports `0` even on turns with six-figure cache reads. `packages/llm/src/bridge/stream.ts` already maps `usage.inputTokenDetails.cacheWriteTokens`, Bedrock `cacheWriteInputTokens`, and Anthropic `cacheCreationInputTokens`. Treat `NULL` or `0` `tokens_cache_write` on OpenAI-compatible and Codex routes as an upstream wire limitation, and judge cache health from warm-turn `tokens_cache_read` alone.

## Agent tools and runtime context

### Universal 256 KiB tool-result cap

Every tool result passes through `capToolResultContent` (`@bound/shared/strings`, `MAX_TOOL_RESULT_BYTES = 256 * 1024`) at two boundaries: the agent-loop dispatch return (builtin, sandbox, and platform tools) and `handleToolResult` in `packages/web/src/server/websocket.ts` (WS-deferred client tools). Results exceeding 262,144 bytes are middle-cut idempotently with `[truncated N bytes from middle; tool result exceeded 262144-byte cap — re-run with a narrower scope or pipe through head/grep]`. Per-tool caps run first; this backstop guarantees bounded payloads.

### Oversized bash output offloads to a file

Before the 256 KiB cap, both shell surfaces offload outputs larger than `TOOL_RESULT_OFFLOAD_THRESHOLD` (`50_000` chars, `@bound/shared`) to disk and return a `[Tool result offloaded: …]` pointer (`buildOffloadMessage`) so full output remains inspectable without filling context. The sandbox shell writes to `/home/user/.tool-results/<threadId>/<toolCallId>.txt` in the VFS (`packages/agent/src/tool-result-offload.ts`), while `boundless_bash` writes to `os.tmpdir()/bound-tool-results/<uuid>.txt` (`packages/less/src/tools/bash.ts`), falling back to inline output (subject to the 256 KiB cap) if the temp write fails.

### query accepts PRAGMAs

The native `query` tool (`packages/agent/src/tools/query.ts`, guard in `query-sql.ts`) allows a single read-only `SELECT`, `WITH ... SELECT` (`WITH RECURSIVE` included), `EXPLAIN`, `VALUES`, or inspection `PRAGMA`, capped at 1,000 rows by stepping `stmt.iterate()` without rewriting the SQL. It runs in a query worker process (`query-worker.ts`), which opens a `{ readonly: true }` `Database` handle (or `Database.deserialize(..., { readonly: true })` over a `serialize()` snapshot for `:memory:`), sets `query_only = ON` and `trusted_schema = OFF`, rejects trailing tokens past the first compiled statement, rejects `PRAGMA x = y`, restricts `PRAGMA name(arg)` to `PARENTHESIZED_INSPECTION_PRAGMAS` (because setter pragmas like `locking_mode(EXCLUSIVE)` still report `stmt.readonly === true`), and exempts zero-arg `PRAGMA journal_mode` from `stmt.readonly`.

### query workers are processes, and a compiled binary re-runs itself

A Bun `Worker` cannot stop a statement inside one native `sqlite3_step`: `worker.terminate()` lands at the next return to JavaScript, so a cancelled aggregate over a full scan keeps a core and its WAL read snapshot until the step returns. The pool therefore runs each statement in a child process and cancels with `SIGKILL` (#826). From source it spawns `bun packages/agent/src/tools/query-worker.ts`; a `bun build --compile` binary has no source file to hand Bun, so it spawns `process.execPath` with `BOUND_QUERY_WORKER=1` (`queryWorkerCommand()`), and the binary's entry point must call `startQueryWorker()` before loading anything else when `isQueryWorkerProcess()` is true (`packages/cli/src/bound.ts`, `scripts/query-worker-probe.ts`). Any other binary that runs agent tools needs the same check, or every query re-runs its full CLI.

### Yard's `input` can arrive as JSON text, not a value

`yard`'s `input` parameter uses `z.any()`, and models frequently serialize object or array arguments as a JSON string (`"{\"alpha\": 1}"`). Because `runYardProgram` round-trips `input` through `JSON.stringify` → `JSON.parse`, a raw string arrives inside the QuickJS guest with `typeof input === "string"` and `input.field === undefined`. `normalizeYardInput` (`packages/agent/src/tools/yard.ts`) decodes string inputs whose trimmed form starts with `{` or `[` and parses to a non-null object or array, while leaving scalar strings (`"hello"`, `"42"`, `"true"`) untouched.

### Mixed positional and flag arg parsing

`packages/sandbox/src/commands.ts` hand-parses argv for MCP bridge commands dispatched through `bms_bash`: bare tokens fill positionals in declaration order, a `--flag` followed by another `--flag` or end-of-input becomes `"true"`, and a flag value starting with `--` is misread as a second flag. A flag passed once reaches the handler as its raw string, so a JSON-shaped value on a `string` tool param arrives verbatim. A repeated flag keeps its last value in `args` and every value in `ctx.repeatedFlags`; the MCP bridge merges those in as a real array, which array params collect and other params read last-wins. Never encode a repeated flag into the `args` string, where it is indistinguishable from a literal JSON value (#781). CLI binaries (`bound`, `boundctl`, `boundless`) use Stricli instead, and native agent tools receive structured JSON schemas directly.

### loopContextStorage scope (AsyncLocalStorage)

`loopContextStorage` (`@bound/sandbox`) propagates `threadId` and `taskId` automatically to commands and tools executing inside the agent loop, and is `undefined` when code runs outside a loop (such as `boundctl` or standalone scripts).

### Thread interface tag

`POST /api/threads` (and `BoundClient.createThread`) accepts `{ interface?: string }` (default `"web"`, `/^[a-z0-9-]+$/i`, max 32 chars), stored on `threads.interface`. `isUserFacingInterface()` in `packages/shared/src/interface-tags.ts` exposes `platform: <name>` in volatile context for every tag except `NON_USER_FACING_INTERFACES` (`scheduler`, `webhook`), which also hide threads from the directory. The palette color cycle is a separate, positive allowlist: `POST /api/threads` advances from the newest thread whose tag is in `COLOR_CYCLED_INTERFACES` (`web`, `boundless`). aux, rss, connector, and check threads hardcode color 0 and must stay out of that list, or the next user thread lands on color 1. Extend `NON_USER_FACING_INTERFACES` when adding a new system-driven thread source; extend `COLOR_CYCLED_INTERFACES` only when a new surface creates threads through `POST /api/threads`.

## Boundless filesystem sandbox

### boundless_bash runs inside a filesystem sandbox by default

Boundless confines shell commands with seatbelt on macOS, bubblewrap on Linux, and Bound's native one-shot AppContainer lowbox (`bound-lowbox.exe`) on Windows (never mxc BaseContainer or IsolationSession). Policy lives in `~/.bound/less/config.json`:

- **Fail-closed startup**: `onUnavailable` defaults to `"error"`, refusing execution if the OS backend cannot initialize (for example when Windows policy blocks unprivileged `CreateAppContainerProfile`). Only `"onUnavailable": "passthrough"` (with a `ran UNSANDBOXED` warning) or `"sandbox": false` permits unsandboxed execution.
- **Write confinement**: writes outside session `cwd`, temp directories (`os.tmpdir()`, `/tmp`), linked-worktree `gitdir`/`commondir`, and `sandbox.writablePaths` fail with `EPERM`. `.git/config` and `.git/hooks` (plus `config.worktree`, `core.hooksPath`, and worktree pointers, including a linked worktree's common git dir) stay read-only across `boundless_*` file tools on all platforms and in the shell on macOS (seatbelt explicit deny-write rules nested under the writable grant), Linux (bubblewrap read-only bind mounts), and Windows (scoped DACLs and handle pinning, including nested hooks), while `.git/index`, `refs`, `logs`, and `objects` remain writable. Because the rules pin those paths rather than `.git` itself, `git config <key> <value>` and `git remote add` fail with `could not lock config file` inside the shell; run them outside `boundless_bash` or after `/sandbox off` (see [`docs/design/sandbox.md`](design/sandbox.md#the-git-carve-out)).
- **Read confinement (`strict` / `denyRead`)**: `"profile": "strict"` and `sandbox.denyRead` hide sensitive host credential paths (`STRICT_DENY_READ_PATHS` in `packages/less/src/tools/sandbox-policy.ts`) at both the OS sandbox and file-tool boundaries; `sandbox.readPaths` and `sandbox.env` add explicit read grants and environment overrides.
- **Windows shell reads are grant-only**: the lowbox reads only the working directory, temp, `PATH` toolchains, toolchain caches, Git configs, `sandbox.readPaths`, and paths open to `ALL APPLICATION PACKAGES`; other profile directories, including a Bound host's `<init root>\logs`, return `Access is denied` in the shell (and PowerShell cmdlets such as `Select-String` or `Test-Path` may misreport them as missing, so a `False` from `Test-Path` is not evidence of absence). The in-process file tools run unsandboxed as the interactive user, so `boundless_read` and `boundless_search` can read those logs; when any of `boundless_read`, `boundless_search`, `boundless_find_symbol`, or `boundless_ast_query` hits an OS denial it reports `access denied` (`classifyFsError`), not a missing path (#738, #742).

### Sandboxed commands can kill their own processes but cannot list them

Under `@microsoft/mxc-sdk` 1.1.0, seatbelt grants `(allow signal (target same-sandbox))` and `MxcProcess.kill()` reaps the descendant tree, while denying host process-table reads (`ps` fails with `Operation not permitted`; `pgrep`/`pkill` exit 3 with `Cannot get process list`). Inside a sandboxed command, signal known PIDs (`$!`, `child.pid`, pidfiles) rather than scanning with `ps` or `pgrep`.

To inspect or terminate processes from the agent, call `boundless_processes` (`packages/less/src/tools/processes.ts`, POSIX only), which runs in the boundless client outside seatbelt and gates `kill` on `SessionProcessTracker` (`packages/less/src/tools/process-tree.ts`) so only live descendants of this session's shell commands with matching `pgid` and start time can be signalled. On the host side, `SandboxSpawnResult.kill` runs the process-group tree reaper before `MxcProcess.kill()` (and backs unsandboxed `Bun.spawn` calls). Repo test scripts and `.githooks/pre-commit` also pass `bun --no-orphans` (Bun 1.4.5+) so descendants receive `SIGKILL` when their parent exits, though the host reaper is still needed if an intermediate parent is `SIGKILL`ed or orphaned.

### An mxc 1.1.0 sandbox cannot start inside another seatbelt sandbox

`@microsoft/mxc-sdk` 1.1.0 calls `sandbox_init(3)` in-process via `libmxc_ffi`, and macOS seatbelt (like unprivileged Linux bubblewrap user namespaces) forbids applying a second profile inside an already-sandboxed process (`Operation not permitted`). Use the TUI `/sandbox off` per-thread override when running tests or probes that spawn an inner mxc sandbox.

Bound carries five runtime/build patches for mxc 1.1.0, covered by `packages/less/src/__tests__/sandbox.test.ts`, `sandbox-go-tls.test.ts`, and `dist/mxc-sandbox-probe`:

- **Bun child pipes**: `patches/@microsoft%2Fmxc-sdk@1.1.0.patch` replaces `net.Socket({ fd })` (silent under Bun; `fs.createReadStream` throws `EAGAIN`) with `Bun.file(fd).stream()`.
- **`/dev/null` and `/dev` mounts**: `sandbox-policy.ts` grants `/dev/null`, `/dev/zero`, and `/dev/fd` on macOS (`writableDevices`), and on Linux `readableRoots` mounts top-level directories individually excluding `/dev`, `/proc`, and `/sys` so a user-namespace `nodev` bind mount on `/` never shadows bwrap's private `/dev`.
- **macOS DNS (`DNS_MACH_LOOKUPS`)**: when `network === "open"`, `sandbox-policy.ts` allows `com.apple.dnssd.service` and `DNSConfiguration` Mach lookups plus `/private/var/run/mDNSResponder` in `dnsSocketPaths` so `getaddrinfo(3)` (`git`, `ssh`, `curl`, `bun`) resolves hostnames.
- **macOS Go TLS (`TLS_TRUST_MACH_LOOKUPS`)**: when `network === "open"`, `seatbeltMachLookups` allows `com.apple.trustd.agent` and `com.apple.trustd` so Go binaries (`gh`, `kubectl`, `terraform`) pass `SecTrustEvaluateWithError` without enabling `keychainAccess` (which would expose the user keychain).
- **Compiled Linux `bwrap --version` probe**: `patchMxcBwrapProbePlugin` (`scripts/mxc-bwrap-probe-plugin.ts`, wired into `scripts/build.ts`) redirects mxc's disk-worker probe to `globalThis.__boundBwrapVersionRunner`, installed by `packages/less/src/tools/bwrap-version.ts` using `spawnSync("bwrap", ["--version"])` so `bun build --compile` binaries detect bubblewrap on Linux.

### `bun install` under the boundless sandbox writes its caches to tmpdir

Sandboxed spawns (`spawnSandboxed` and Windows `spawnLowbox`) call `nonInteractiveEnv({ confineInstallCaches: true })` (`packages/less/src/tools/sandbox-policy.ts`), redirecting two home-directory caches into writable temp paths unless overridden by the operator:

- `BUN_INSTALL_CACHE_DIR` → `<tmpdir>/bound-bun-install-cache` (without this, `bun install` fails on `~/.bun/install/cache` with the misleading `unable to write files to tempdir: PermissionDenied`).
- `npm_config_devdir` → `<tmpdir>/bound-node-gyp` (so `postinstall` `node-gyp` header downloads do not `EPERM` on `~/Library/Caches/node-gyp` or `~/.cache/node-gyp`).

An interrupted install can leave a zero-file `*_patch_hash=*` directory skeleton in the confined Bun cache that Bun treats as a valid hit, linking empty patched packages (`package.json` missing) on later installs. `prepareConfinedInstallCaches()` prunes empty `*_patch_hash=*` entries older than 10 minutes before each sandboxed spawn when `BUN_INSTALL_CACHE_DIR` points at the confined default. Meanwhile, `prepare` (`scripts/install-git-hooks.ts`) warns instead of failing when read-only `.git/config` blocks setting `core.hooksPath`. Always commit `bun.lock` updates alongside `package.json` edits so `bun install --frozen-lockfile` passes in CI.

## CLI, services, logging, and data formats

### bound CLI config and data dirs

`bound` resolves `--config-dir` to `./config` and `--data-dir` to `./data` relative to `process.cwd()` by default. Pass explicit paths or run from the initialized root directory.

### Service daemons don't see your shell environment

`bound service install` (macOS `launchd`, Linux `systemd --user`, and Windows SCM `NT SERVICE\Bound`) does not source `.zshrc`, `.bashrc`, or shell profiles; the service unit sets only `HOME` and install-time `PATH` (or the SCM host environment). Store provider credentials and runtime variables in `<data_dir>/service.env` (`bound service install --env KEY` copies `KEY` from your shell at mode `0600`) rather than in readable unit files. Check both `<init root>/logs/bound.log` (daemon pino log, anchored by the unit's working directory) and `<data_dir>/service.log` (supervisor and service-manager output) when diagnosing service failures.

On a Windows service host, a `boundless` lowbox shell gets "Access is denied" reading `<init root>\logs\bound.log*` because nothing grants the lowbox capability SID that directory. `bound service install` grants `NT SERVICE\Bound` modify rights on the config, data, and log directories without removing inherited entries (`aclCommands` in `windows-scm.ts`), so the interactive user and the unsandboxed `boundless_read` / `boundless_search` keep their access. A missing data directory is first created by `prepareDataDir` with its final DACL, before `service.env` is written. Install also records the operator's SID in `HKLM\SYSTEM\CurrentControlSet\Services\Bound\Parameters` (`DataDirOperator`), which `sc.exe delete` removes; without it, access warnings from the service list the operator and print no repair command. To search a host's logs from another host (or without a session there), use the agent's `logs` tool: that host's daemon runs the search, relayed as `log_search` from any peer. It covers `bound.log*` only, not `service.log`.

### Deploying from a sandboxed `boundless` session

The `boundless` shell sandbox can read `<data_dir>` but not write it, and cannot signal the daemon, touch `~/Library/LaunchAgents` or `~/.config/systemd/user`, or run `launchctl bootstrap`. Every routine deploy step therefore has a daemon-side path through the `daemon` agent tool, which the daemon runs outside the sandbox:

| Step | Sandboxed shell | Daemon-side (`daemon` tool) |
| --- | --- | --- |
| Build (`bun run build`) | runs (output stays in the repo) | — |
| Install a local build | `bound service upgrade --local` fails (`EPERM` on the install dir) | `rollover` with an absolute build path |
| Restart | `bound service restart` cannot signal the daemon | `restart` |
| Operational `service.env` keys | `EPERM` on `<data_dir>/service.env` | `service_env` (allowlisted keys only) |
| Rewrite the plist/unit and replace the supervisor | `bound service install` fails (`EPERM`) | `service_reinstall` (refuses a downgrade, #776) |
| Set, resume, or clear a rollout | `boundctl rollout set` fails with `attempt to write a readonly database`; the error points at the tool | `rollout_set` / `rollout_resume` / `rollout_clear` (need cluster dev-mode on), or the web UI under **Network > Rollout** |
| Read rollout state | `boundctl rollout status` works (read-only) | `rollout_status` |

What still needs an operator outside the sandbox: secrets and any non-allowlisted `service.env` key (`bound service install --env`), changing the unit's binary path or config dir (`bound service install --force`), and everything on Windows SCM (`service install`/`stop`/`start`, `service_env`, `service_reinstall` all need an elevated terminal). `service_reinstall` rewrites the unit only for the daemon's own installed binary; launchd reads a rewritten plist at its next load, systemd after the `daemon-reload` the action runs.

### Stale binaries

Install local builds with `just install`, which runs `bun run build` and atomically renames binaries into `~/.local/bin/` (avoiding in-place `cp` over a mapped inode, which triggers macOS AMFI `SIGKILL` on stale cached pages). Verify `bound --version`, `boundctl --version`, and `boundless --version` when runtime behavior diverges from source: release builds stamp `BOUND_RELEASE_VERSION`, while local builds report `dev` alongside the commit hash and build timestamp.

### Importing a package can create logs/bound.log in cwd

`createLogger()` (`packages/shared/src/logger.ts`) synchronously creates `logs/bound.log` under `process.cwd()` on first call unless `LOG_LEVEL=silent`. Never call `createLogger()` at module top level in a library package (`@bound/llm`, `@bound/core`, `@bound/shared`, …), or any consumer importing that package (such as `boundless`, which uses `~/.bound/less/logs/`) will drop an empty `logs/bound.log` into the user's working directory. Use a lazy `getLogger()` getter instead (`packages/llm/src/__tests__/import-side-effect.test.ts` guards `@bound/llm`).

### Legacy `turns` digest setup follows the metrics migration

Startup runs `applySchema` before `applyMetricsSchema`. A legacy `turns` table may lack `modified_at`, so its digest indexes and triggers are installed only after `applyMetricsSchema` adds that column.

### SQLite datetime vs ISO 8601

SQLite `datetime('now', ...)` formats timestamps with a space (`2026-03-28 22:23:33`), whereas JavaScript `toISOString()` uses `T` (`2026-03-28T22:23:33.091Z`). Because ASCII `'T'` sorts greater than `' '`, lexicographical SQL comparisons between the two formats misorder timestamps. Always compute ISO 8601 cutoffs in JavaScript (`new Date(Date.now() - ms).toISOString()`) and bind them as query parameters.

### Partial indexes need literal predicates

SQLite uses a partial index only when it can prove the index's `WHERE` clause from the query's terms at prepare time. Kysely binds `.where("m.role", "=", "user")` as `role = ?`, which proves nothing, so the planner falls back to a wider index or a full scan. Queries that target a partial index (`idx_messages_live_user_thread`, `idx_messages_mcp_tool_calls`, `idx_messages_mcp_shell_calls`, `idx_messages_redacted`, `idx_messages_parks` in `DEFERRED_INDEXES`) spell the indexed predicate as literal SQL (`` sql`m.deleted = 0 AND m.role = 'user'` ``). Pin the plan with an `EXPLAIN QUERY PLAN` test over the compiled statement.

`json_each` over a JSON array yields a non-object element's `value` as plain SQL text, and SQLite does not evaluate `WHERE` terms in written order, so `json_type(c.value) = 'object' AND json_extract(c.value, '$.x') ...` can still raise `malformed JSON` on a string element. Guard each extraction with `CASE WHEN c.type = 'object' THEN json_extract(...) END` (see `countShellCalls` in `mcp-tool-call-counts.ts`).

### Zod v4 z.record needs two arguments

In Zod v4, `z.record(keySchema, valueSchema)` requires both key and value schemas; single-argument `z.record(valueSchema)` fails typechecking.

## Bun, build, test, and coverage

### Compiled binaries must define `NODE_ENV=production`

`Bun.build` keeps `process.env.NODE_ENV` as a runtime read unless `define` pins it, and React, `react-reconciler`, `scheduler`, and ink pick their development builds whenever `NODE_ENV !== "production"`. `compileBinary()` in `scripts/build.ts` passes `PRODUCTION_DEFINE` (`scripts/production-bundle.ts`) so those branches fold to production at bundle time, and the build fails if `dist/boundless` still embeds a `*.development` React module (`assertProductionReactBundle`). Source runs (`bun packages/less/src/boundless.tsx`) stay in development.

### Boundless loads Shiki lazily

The TUI no longer warms the Shiki highlighter at startup. Attaching to an existing thread warms it only when the fetched history renders code (`historyNeedsHighlighting()` in `packages/less/src/tui/util/history-highlight.ts`, fired from `performAttach`'s `onHistory` hook): a fence with a highlighted language tag, a shell/query/yard tool call, or a read/edit/write of a file whose extension maps to a bundled language. A plain-text history attaches without loading Oniguruma. `highlightToTokens()` returns uncolored tokens and starts init on the first non-`plaintext` call; components that tokenize code read `useHighlighterReady()` (and `ChatView` tags transcript signatures via `withSyntaxState`) so rows painted cold repaint once. Any new render path that calls `highlightCodeLines` / `highlightLineToRows` inside a memo must include the ready flag in its dependencies, or its code stays uncolored. A new transcript surface that highlights content the history check does not recognize must extend `historyNeedsHighlighting()`, or attach paints that content uncolored on the first frame.

### Typecheck is per-package

Root `tsconfig` has no composite build, so `bun check -b` fails with `TS6306`. Run `bun run typecheck` (`scripts/typecheck-all.ts`) across all packages, or `bun check --no-script -p packages/<name>` for one package. Always include `--no-script` when invoking `bun check` directly — without it, Bun runs the root `package.json` `"check"` gate script instead of the typechecker.

### `bun --cwd <pkg> run <script>` silently no-ops

Put `--cwd` **after** `run`: `bun run --cwd packages/docs check`. Placing `--cwd` before `run` (`bun --cwd packages/docs run check`) prints `bun run` usage text and exits `0` without running the script. Treat any check command that exits `0` with usage text instead of tool output as a no-op failure.

### Dependency lifecycle scripts that call node-gyp race the isolated linker

Bun's isolated linker runs trusted dependency `install` scripts while sibling packages are still being linked into `node_modules`. Because `tree-sitter-kotlin@0.3.8` ships no prebuilds and sits on Bun's default-trusted list, allowing it to run at link time invokes `node-gyp rebuild` before `node-gyp`'s own dependencies (`tar`, `env-paths`, `nopt`) are linked, failing cold-cache `bun install --frozen-lockfile` runs.

Declaring an explicit `trustedDependencies` array in root `package.json` replaces Bun's default-trusted list (verified on Bun 1.5.0 with `bun pm untrusted`): it keeps `esbuild`, `node-pty`, `sharp`, and `tree-sitter`, excludes `tree-sitter-cli` (an unused transitive dependency whose GitHub download flakes CI), and defers `tree-sitter-kotlin` to root `postinstall` (`scripts/build-tree-sitter-kotlin.ts`), which runs after linking completes. `scripts/validate-kotlin-not-link-built.ts` enforces this in `bun check`; route any new prebuild-less `node-gyp` dependency through root `postinstall` the same way.

### bun test cli prints init stdout

`bun test packages/cli` prints `bound init` stdout during passing runs; check the process exit code rather than grepping stdout for clean output.

### Test servers must bind the address the client dials

`Bun.serve({ port: 0 })` without a `hostname` binds the wildcard address. On macOS the kernel can assign it an ephemeral port that another process already holds on `127.0.0.1`, and connections to `127.0.0.1:<port>` then reach that other process. The test sees an unexpected 404, 500, or `ECONNRESET`, or a WebSocket that fails before it opens. The chance grows with the number of loopback listeners on the machine. Pass `hostname: "127.0.0.1"` and dial `127.0.0.1`.

Dialing `localhost` does not avoid this. Where it resolves to `::1` first, a listener on `[::1]:<port>` can answer instead, whether the server is bound to the wildcard address or to `127.0.0.1`. Bind and dial the same address.

### global.fetch pollution in tests

Tests that stub `global.fetch` must save the original function and restore it in `afterEach` / `afterAll`, or subsequent tests in the same worker fail with unrelated network errors.

### TUI frame-capture tests and ambient stdout state

`packages/less` component tests assert on `ink-testing-library` `lastFrame()` strings, which two ambient `process.stdout` checks can corrupt when run from an interactive TTY (such as `.githooks/pre-commit`):

1. **Chalk color detection**: `scripts/test-preload.ts` pins `FORCE_COLOR=0` so `process.stdout.isTTY` never injects ANSI SGR codes into captured frames.
2. **Terminal control sequences**: TUI hooks that write escape sequences (such as mouse tracking in `useScrollableMessages.ts`) must check `isTTY` on Ink's injected `useStdout()` stream rather than global `process.stdout`.

Subscriptions to module-level event sources outside React (such as `onFullscreenMouse` in `tui/util/fullscreen.ts`) belong in `useLayoutEffect`, not `useEffect`. Ink paints a frame at commit, but passive effects can flush after that, so a wheel report arriving between the two finds no listener and is dropped. A test that waits for the frame and then emits input sees this as a dead component; a fixed-sleep test sees it as a runner-dependent flake (#652).

### `.svelte` imports under `bun test` need the preloaded svelte plugin

Bun has no built-in `.svelte` loader — without `scripts/svelte-test-plugin.ts` (loaded via `scripts/test-preload.ts`), importing `./Comp.svelte` returns a file-path string and runs zero component code. The plugin compiles `.svelte` files with `generate: "client"`, compiles `.svelte.js` / `.svelte.ts` runes modules with `compileModule`, and redirects `svelte`'s server export condition to the browser runtime so `mount()` works.

Mount components via `installDom()` (`packages/web/src/client/__tests__/harness/dom.ts`), never a per-test `new JSDOM()` — Svelte caches `window`, `document`, and `Element.prototype` getters on first render (`init_operations`), so replacing globals mid-process breaks later tests. Prefer `spyOn(moduleNamespace, "fn")` over process-wide `mock.module()`. Note that lcov reports line numbers against compiled JS rather than `.svelte` source (`compileSvelteModule` maps them back).

### Bun coverage thresholds are per-file, `--parallel` under-reports, and 1.4.0 over-reports

`scripts/validate-coverage.ts` enforces per-package line and function floors in `scripts/coverage-baseline.json` instead of `bunfig.toml` `coverageThreshold` because:

- `coverageThreshold` (valid keys: `lines`, `functions`; singular `line` / `function` are silently ignored) applies to **every individual file**, not the package total, and package-local `bunfig.toml` files are ignored when `bun test packages/<pkg>` runs from repo root.
- `bun test --parallel` drops coverage from worker processes, and Bun `1.4.0` over-reports line hits; always measure serially (`bun run scripts/validate-coverage.ts --measure`) on the Bun version pinned in `.github/workflows/ci.yml` (`1.5.0`).
- Bun omits unimported files from `lcov.info`; `validate-coverage.ts` adds unloaded `.ts` and `.svelte` files back at 0% using transpiled line/function estimates so adding a file's first test never lowers package coverage.

### `.rejects.toThrow` on a timer-settled promise can pin `bun test` on Windows

On Bun 1.4.5, `await expect(p).rejects.toThrow(...)` can spin at 100% CPU past `--timeout` when an `await` yield separates creating `p` from attaching `.rejects` and `p` later rejects from a timer (Windows) or a `MessageChannel` task (macOS, such as `@agentclientprotocol/sdk` `Connection.receive()`). Last reproduced on 1.4.5; minimal timer and `MessageChannel` probes pass on macOS under both 1.4.5 and 1.5.0, so 1.5.0 is unconfirmed either way. Catch the rejection explicitly instead:

```ts
let caught: unknown;
try {
  await p;
} catch (err) {
  caught = err;
}
expect(caught).toBeInstanceOf(Error);
```

### Bun's `child_process.spawn` never emits `'spawn'` for 4-fd stdio on Windows

On Bun for Windows (last verified on 1.4.5), `node:child_process.spawn` with a 4-fd `stdio` array (`["ignore", "pipe", "pipe", "pipe"]`) starts the process synchronously (`typeof child.pid === "number"` on return) and never emits `'spawn'` under `bun test`. Unconditionally awaiting `once(child, "spawn")` hangs indefinitely; wait for `'spawn'` only when `typeof child.pid !== "number"` (for EventEmitter test doubles) while keeping an `'error'` listener attached (`spawnLowbox` in `packages/less/src/tools/lowbox-runtime.ts`).

### pino 10.4 crashes once `Error.prepareStackTrace` has been deleted under Bun

`@bound/shared` pins `pino` at `10.3.1`. `pino` 10.4.0 calls `util.getCallSites().slice(2).map(...)` on logger creation, and on Bun 1.5.0 (as on 1.4.5) `node:util.getCallSites()` permanently returns a formatted stack `string` instead of `CallSite[]` once `Error.prepareStackTrace` is deleted anywhere in the process — even after restoring the original function — crashing subsequent `createLogger()` calls with `TypeError: getCallSites().slice(2).map is not a function`. Keep `pino` on `10.3.1` until Bun or `pino` fixes `getCallSites()` handling.