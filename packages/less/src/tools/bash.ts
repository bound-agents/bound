import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import {
	buildOffloadMessage,
	checkShellComplexity,
	MAX_SHELL_SIMPLE_COMMANDS,
	SHELL_TOOL_NAME,
	type ShellComplexityConstruct,
	type ShellComplexityDialect,
	TOOL_RESULT_OFFLOAD_THRESHOLD,
} from "@bound/shared";
import { formatToolGuard } from "@bound/shared/tool-guard";
import { checkDbCommand, checkShellFileSubstitute } from "./db-guard";
import { spawnLowbox } from "./lowbox-runtime";
import { createTreeKiller, type SessionProcessTracker } from "./process-tree";
import { formatProvenance } from "./provenance";
import { checkSandboxAvailable, spawnSandboxed } from "./sandbox";
import {
	DISABLED_SANDBOX,
	decideSandboxSpawn,
	nonInteractiveEnv,
	type ResolvedSandboxConfig,
	type SandboxSpawnResult,
} from "./sandbox-policy";
import { type ResolvedShell, resolveShell } from "./shell";
import type { ToolHandler, ToolResult } from "./types";

/**
 * Parser the #170 complexity check uses for each shell: tree-sitter-bash,
 * airbus-cert/tree-sitter-powershell, and the in-house cmd.exe parser.
 */
function complexityDialectFor(shell: ResolvedShell): ShellComplexityDialect | null {
	if (shell.kind === "posix") return "bash";
	if (shell.kind === "powershell") return "powershell";
	if (shell.kind === "cmd") return "cmd";
	return null;
}

/** Dedicated-tool guidance per detected construct (#700), in report order. */
const CONSTRUCT_GUIDANCE: Record<ShellComplexityConstruct, string> = {
	"file-write": "Write whole files with boundless_write, not `cat > file`, `tee`, or a heredoc.",
	"file-edit":
		"Change existing files with boundless_edit (LINE:HASH anchors from boundless_read), not `sed -i` or `perl -i`.",
	"interpreter-program":
		"Patch files with boundless_edit or write them with boundless_write, not an inline or heredoc interpreter script.",
	"file-read": "Read files with boundless_read; paths[] reads several in one call.",
	search:
		"Search contents with boundless_search (paths[] + cwd), or boundless_find_symbol / boundless_ast_query for code.",
	listing:
		"Find files with boundless_search scoped by path, or run one listing command per shell call.",
	loop: "Replace a loop over files with one dedicated-tool call per file, or one call with paths[].",
	"wrapped-shell":
		"Wrapping the script in bash -c, pwsh -Command, Invoke-Expression, or cmd /c does not lift the limit.",
};

const GENERIC_GUIDANCE =
	"Use the dedicated tools instead: boundless_read / boundless_read_structure to read files, boundless_search / boundless_find_symbol / boundless_ast_query to search code, boundless_edit / boundless_write / boundless_copy to change files, and boundless_processes to inspect processes. Otherwise split the work into several short shell calls.";

function ordinal(n: number): string {
	const mod100 = n % 100;
	if (mod100 >= 11 && mod100 <= 13) return `${n}th`;
	return `${n}${["th", "st", "nd", "rd"][n % 10] ?? "th"}`;
}

/** Mutable per-tool-session count of complexity rejections (#700). */
interface ComplexityRejectionCounter {
	count: number;
}

/**
 * Blocked guard verdict for a command that fails the complexity check (#170),
 * in the shared tool-guard format (#581). Tool-use pressure toward the
 * dedicated tools, not a security boundary. The text states the rule as a
 * standing limit, names the tool for each detected construct, and counts
 * repeat hits so the model sees a pattern rather than a one-off (#700).
 */
function formatComplexityRejection(
	toolName: string,
	reasons: readonly string[],
	constructs: readonly ShellComplexityConstruct[] = [],
	rejectionNumber = 1,
): string {
	const repeat =
		rejectionNumber > 1 ? ` (${ordinal(rejectionNumber)} rejection in this session)` : "";
	const guidance =
		constructs.length > 0
			? [
					...constructs.map((construct) => CONSTRUCT_GUIDANCE[construct]),
					"Otherwise split the work into several short shell calls.",
				].join("\n")
			: GENERIC_GUIDANCE;
	return formatToolGuard({
		guard: "shell-complexity",
		action: "blocked",
		summary: `${toolName} rejected this command as too complex: it contains ${reasons.join(", ")}.${repeat}`,
		detail: [
			`This limit applies to every later shell call in this session, not only this one: at most ${MAX_SHELL_SIMPLE_COMMANDS} simple commands per call, with no loops, conditionals, case/switch, function definitions, heredocs/here-strings, nested command substitution, or long inline interpreter programs, including inside bash -c / pwsh -Command / cmd /c. This is tool-use guidance, not a security boundary.`,
			guidance,
		],
	});
}

/** Body layout of a shell tool result; {@link BASH_OUTPUT_PATTERN} parses it back. */
function formatBashOutput(exitCode: number, stdout: string, stderr: string): string {
	return `Exit code: ${exitCode}\nstdout:\n${stdout}\nstderr:\n${stderr}`;
}

export const BASH_OUTPUT_PATTERN = /^Exit code: (\d+)\nstdout:\n([\s\S]*)\nstderr:\n([\s\S]*)$/;

const DEFAULT_TIMEOUT_MS = 300000; // 5 minutes

/**
 * A spawn that has not handed over a process after this long is logged as
 * pending, and the result notes how long preparation took (#1109). On Windows
 * the first command on a host waits while the lowbox helper sets permissions on
 * every writable and toolchain root, which can take minutes.
 */
const SANDBOX_SETUP_NOTICE_MS = 10_000;

/**
 * Races a pending spawn against the abort signal. A spawn that rejects before
 * the abort rethrows; a rejection after the abort is absorbed.
 */
function raceSpawnAgainstAbort<T>(
	pending: Promise<T>,
	signal: AbortSignal,
): Promise<{ value: T } | "aborted"> {
	if (signal.aborted) {
		pending.catch(() => {});
		return Promise.resolve("aborted");
	}
	return new Promise((resolve, reject) => {
		const onAbort = () => resolve("aborted");
		signal.addEventListener("abort", onAbort, { once: true });
		pending.then(
			(value) => {
				signal.removeEventListener("abort", onAbort);
				resolve({ value });
			},
			(error) => {
				signal.removeEventListener("abort", onAbort);
				reject(error);
			},
		);
	});
}

/**
 * Stops a command whose spawn outlived the caller's timeout or cancel. The
 * helper is left to finish its setup: interrupting a permission walk midway
 * would leave a root stamped but its children unvisited, which later spawns
 * skip (#1109). Once the process is handed over it gets SIGTERM, then SIGKILL.
 */
function stopAbandonedSpawn(
	pending: Promise<{ proc: SandboxSpawnResult }>,
	startedAt: number,
	cwd: string,
	logger?: BashEventLogger,
): void {
	pending.then(
		({ proc }) => {
			logger?.warn("sandbox_spawn_abandoned", {
				cwd,
				pid: proc.pid,
				setupMs: Date.now() - startedAt,
			});
			proc.kill("SIGTERM");
			const forceKill = setTimeout(() => proc.kill("SIGKILL"), 2000);
			const clear = () => clearTimeout(forceKill);
			proc.exited.then(clear, clear);
		},
		() => {},
	);
}

/**
 * Minimal structured-logging seam for the bash tool. Matches the shape of
 * {@link AppLogger} (`level(event, fields)`) without importing it, so the spawn
 * path stays decoupled from the concrete sink and trivially testable with a
 * spy. The ACP server and the attach flow both pass their live `AppLogger`,
 * which satisfies this interface; callers without a logger pass nothing and the
 * events are dropped.
 */
export interface BashEventLogger {
	info(event: string, fields?: Record<string, unknown>): void;
	warn(event: string, fields?: Record<string, unknown>): void;
	debug?(event: string, fields?: Record<string, unknown>): void;
}

/** Plain `Bun.spawn`, normalized to the {@link SandboxSpawnResult} shape. */
function spawnUnsandboxed(command: string, cwd: string, shell: ResolvedShell): SandboxSpawnResult {
	const proc = Bun.spawn([shell.command, shell.execFlag, command], {
		cwd,
		stdout: "pipe",
		stderr: "pipe",
		env: nonInteractiveEnv(),
	});
	const killTree = createTreeKiller(proc.pid);
	return {
		stdout: proc.stdout as ReadableStream<Uint8Array>,
		stderr: proc.stderr as ReadableStream<Uint8Array>,
		exited: proc.exited,
		pid: proc.pid,
		kill: (signal) => {
			killTree(signal ?? "SIGTERM");
			try {
				proc.kill(signal as number);
			} catch {
				// Already gone.
			}
		},
	};
}

/** Bound-owned one-shot Windows AppContainer backend. */
async function trySandboxedViaLowbox(
	command: string,
	cwd: string,
	policyCwd: string,
	shell: ResolvedShell,
	sandbox: ResolvedSandboxConfig,
	logger?: BashEventLogger,
	testNamespace?: string,
): Promise<{ proc: SandboxSpawnResult; note?: string } | { unavailable: string }> {
	if (process.platform !== "win32") return { unavailable: "not win32" };
	try {
		const proc = await spawnLowbox(command, cwd, policyCwd, shell, sandbox, testNamespace, {
			// #779: record another session's unreclaimable authority journal in the client log.
			onStaleAuthority: (description, diagnostic) => {
				if (!logger) {
					console.error(`[boundless] lowbox: ${description}`);
					return;
				}
				logger.warn("lowbox_stale_authority", {
					cwd,
					code: diagnostic.code,
					journal: diagnostic.operation,
					ownerPid: diagnostic.owner_pid,
					ownerCreated: diagnostic.owner_created,
					ownerStatus: diagnostic.owner_status,
					watcherPid: diagnostic.watcher_pid,
					watcherCreated: diagnostic.watcher_created,
					description,
				});
			},
		});
		logger?.info("sandbox_spawn", {
			cwd,
			pid: proc.pid,
			network: sandbox.network,
			writableExtras: sandbox.writablePaths.length,
			backend: "appcontainer_lowbox",
		});
		return {
			proc,
			note: proc.staleAuthorityNotes.length
				? proc.staleAuthorityNotes.map((note) => `[sandbox] ${note}`).join("\n")
				: undefined,
		};
	} catch (err) {
		logger?.warn("lowbox_unavailable", {
			cwd,
			reason: err instanceof Error ? err.message : String(err),
		});
		return { unavailable: err instanceof Error ? err.message : String(err) };
	}
}

/**
 * Spawn `command` either inside the mxc filesystem sandbox or unsandboxed,
 * per the resolved config. Returns the normalized process handle plus an
 * optional `note` to surface to the agent (e.g. a degraded-to-passthrough
 * warning). Throws when the sandbox is required (`onUnavailable: "error"`) but
 * unavailable — the caller's try/catch turns that into an error result.
 */
async function spawnForBash(
	command: string,
	cwd: string,
	policyCwd: string,
	shell: ResolvedShell,
	sandbox: ResolvedSandboxConfig,
	logger?: BashEventLogger,
	testNamespace?: string,
): Promise<{ proc: SandboxSpawnResult; note?: string }> {
	// Windows always uses Bound's AppContainer lowbox. The generic mxc path is
	// POSIX-only and is never probed on Windows.
	if (sandbox.enabled && process.platform === "win32") {
		const lowbox = await trySandboxedViaLowbox(
			command,
			cwd,
			policyCwd,
			shell,
			sandbox,
			logger,
			testNamespace,
		);
		if (!("unavailable" in lowbox)) return lowbox;
		if (sandbox.onUnavailable === "passthrough") {
			logger?.warn("sandbox_passthrough", {
				cwd,
				reason: "AppContainer lowbox unavailable",
				onUnavailable: "passthrough",
			});
			return {
				proc: spawnUnsandboxed(command, cwd, shell),
				note: "[sandbox] AppContainer lowbox unavailable; ran UNSANDBOXED — the filesystem write guard was NOT active for this command.",
			};
		}
		throw new Error(
			`Filesystem sandbox unavailable (AppContainer lowbox unavailable: ${lowbox.unavailable.trim()}); refusing to run the command unsandboxed. Set sandbox.onUnavailable to "passthrough" only for an explicit unsandboxed fallback.`,
		);
	}

	const decision = decideSandboxSpawn(
		sandbox,
		sandbox.enabled ? await checkSandboxAvailable() : { supported: false },
	);
	switch (decision.mode) {
		case "sandboxed": {
			const proc = await spawnSandboxed(command, cwd, sandbox, policyCwd);
			// Normal enforcement: a command ran inside the write guard. INFO so the
			// happy path is recorded, not just the exceptions — without this, the
			// log can only ever tell you when the sandbox FAILED, never that it was
			// active. Network mode and writable extras are the policy facts worth
			// correlating an exit code against later.
			logger?.info("sandbox_spawn", {
				cwd,
				pid: proc.pid,
				network: sandbox.network,
				writableExtras: sandbox.writablePaths.length,
			});
			return { proc };
		}
		case "error": {
			logger?.warn("sandbox_unavailable", {
				cwd,
				reason: decision.reason,
				onUnavailable: "error",
			});
			throw new Error(
				`Filesystem sandbox unavailable (${decision.reason}); refusing to run the command unsandboxed. The sandbox is required by default so a backend that breaks can't silently drop write protection. Set sandbox.onUnavailable to "passthrough" only for an explicit unsandboxed fallback.`,
			);
		}
		case "passthrough": {
			// Silent degradation — the one event you MUST be able to find after the
			// fact: a command ran with NO write guard because the sandbox fell
			// through. WARN, durable, with the reason, so "did anything run
			// unsandboxed today" is answerable from the log rather than from a note
			// that scrolled off the agent's context.
			logger?.warn("sandbox_passthrough", {
				cwd,
				reason: decision.reason,
				onUnavailable: "passthrough",
			});
			return {
				proc: spawnUnsandboxed(command, cwd, shell),
				note: `[sandbox] mxc unavailable (${decision.reason}); ran UNSANDBOXED — the filesystem write guard was NOT active for this command.`,
			};
		}
		default:
			// sandbox.enabled === false: the operator opted out entirely. INFO, not
			// WARN — running unsandboxed is the configured intent here, not a
			// degradation, but still worth a record so "was the guard on" is never
			// ambiguous.
			logger?.info("sandbox_disabled", { cwd });
			return { proc: spawnUnsandboxed(command, cwd, shell) };
	}
}

/**
 * Offload oversized bash output to a local file and return a pointer message,
 * mirroring the agent VFS path. The host surface has real filesystem access,
 * so the full output is written to a temp file the agent can read back with a
 * follow-up `cat`/`grep` rather than middle-cutting it inline. Returns the
 * pointer text when offloaded, or `null` when the output fits in context (in
 * which case the universal 256 KiB `capToolResultContent` backstop still
 * applies downstream). A write failure falls back to inline output.
 */
function offloadIfOversized(output: string, toolName: string): string | null {
	if (output.length <= TOOL_RESULT_OFFLOAD_THRESHOLD) return null;
	try {
		const dir = join(tmpdir(), "bound-tool-results");
		mkdirSync(dir, { recursive: true });
		const filePath = join(dir, `${randomUUID()}.txt`);
		writeFileSync(filePath, output, "utf-8");
		return buildOffloadMessage(filePath, output.length, toolName);
	} catch {
		return null;
	}
}

/** POSIX `sh` fallback for callers that don't supply a resolved shell. */
const POSIX_DEFAULT_SHELL: ResolvedShell = {
	command: "sh",
	execFlag: "-c",
	toolName: SHELL_TOOL_NAME,
	label: "POSIX shell (sh)",
	kind: "posix",
};

/**
 * Spawn seam for {@link bashToolWithStreaming}: same contract as the internal
 * sandbox-aware spawner. Production callers never pass one; tests inject a fake
 * process to drive stream/exit failure orderings the real backends produce only
 * nondeterministically (e.g. MxcProcess destroying stderr after an abort).
 */
export type BashSpawner = (
	command: string,
	cwd: string,
	policyCwd: string,
	shell: ResolvedShell,
	sandbox: ResolvedSandboxConfig,
	logger?: BashEventLogger,
	testNamespace?: string,
) => Promise<{ proc: SandboxSpawnResult; note?: string }>;

export interface BashToolWithStreamingOptions {
	onStdoutChunk?: (chunk: string) => void;
	hostname?: string;
	shell?: ResolvedShell;
	sandbox?: ResolvedSandboxConfig;
	logger?: BashEventLogger;
	testNamespace?: string;
	/** Test-only spawn override; defaults to the sandbox-aware spawner. */
	spawn?: BashSpawner;
	/** Session tracker that records each spawned root pid for boundless_processes. */
	processTracker?: SessionProcessTracker;
	/**
	 * Test-only complexity-check override; defaults to {@link checkShellComplexity}.
	 * `false` skips the check so sandbox oracles can drive multi-statement scripts.
	 */
	checkComplexity?: typeof checkShellComplexity | false;
	/** Per-session rejection count; {@link createBashTool} owns one per tool instance. */
	rejectionCounter?: ComplexityRejectionCounter;
	/** Test-only override of {@link SANDBOX_SETUP_NOTICE_MS}. */
	sandboxSetupNoticeMs?: number;
}

/**
 * Test-only knobs for {@link createBashTool}. Production callers never pass
 * this; there is no config or environment path that reaches it.
 */
export interface CreateBashToolTestOptions {
	/** `false` disables the #170 complexity check (sandbox oracle scripts). */
	checkComplexity?: typeof checkShellComplexity | false;
}

export function createBashTool(
	hostname: string,
	shell: ResolvedShell = POSIX_DEFAULT_SHELL,
	sandbox: ResolvedSandboxConfig = DISABLED_SANDBOX,
	logger?: BashEventLogger,
	testNamespace?: string,
	processTracker?: SessionProcessTracker,
	testOptions: CreateBashToolTestOptions = {},
): ToolHandler {
	const rejectionCounter: ComplexityRejectionCounter = { count: 0 };
	return (args, signal, cwd, context) => {
		return bashToolWithStreaming(args, signal, cwd, {
			hostname,
			shell,
			sandbox: context?.sandbox ?? sandbox,
			logger,
			testNamespace,
			processTracker,
			checkComplexity: testOptions.checkComplexity,
			rejectionCounter,
		});
	};
}

export async function bashToolWithStreaming(
	args: Record<string, unknown>,
	signal: AbortSignal,
	cwd: string,
	{
		onStdoutChunk,
		hostname = "unknown",
		shell = POSIX_DEFAULT_SHELL,
		sandbox = DISABLED_SANDBOX,
		logger,
		testNamespace,
		spawn = spawnForBash,
		processTracker,
		checkComplexity = checkShellComplexity,
		rejectionCounter,
		sandboxSetupNoticeMs = SANDBOX_SETUP_NOTICE_MS,
	}: BashToolWithStreamingOptions = {},
): Promise<ToolResult> {
	const {
		command,
		timeout,
		cwd: cwdArg,
	} = args as {
		command?: string;
		timeout?: number;
		cwd?: string;
	};

	// The dedicated `cwd` arg picks where the command RUNS (relative paths resolve
	// against the session working dir). It deliberately does NOT move the
	// write-confinement boundary — that stays anchored to the session `cwd` as
	// `policyCwd` below. This mirrors an inline `cd`: you can run and read
	// anywhere, but writes outside the working dir are still denied. Treating the
	// arg as a writable-root override would turn it into a sandbox escape hatch.
	const spawnCwd =
		typeof cwdArg === "string" && cwdArg.length > 0
			? isAbsolute(cwdArg)
				? cwdArg
				: resolve(cwd, cwdArg)
			: cwd;

	const provenance = formatProvenance(hostname, spawnCwd, shell.toolName);

	if (!command || typeof command !== "string") {
		const result: ToolResult = {
			content: [
				provenance,
				{
					type: "text",
					text: "Error: command is required and must be a string",
				},
			],
			isError: true,
		};
		return result;
	}

	// Complexity check (#170): reject compound scripts so the agent reaches for
	// the dedicated tools. Fails open: a parse failure, or any exception thrown
	// by the analyzer, runs the command unchanged.
	const dialect = complexityDialectFor(shell);
	if (dialect && checkComplexity !== false) {
		let verdict: ReturnType<typeof checkShellComplexity> | undefined;
		try {
			verdict = checkComplexity(command, dialect);
		} catch (error) {
			logger?.debug?.("shell_complexity_check_failed", {
				tool: shell.toolName,
				error: error instanceof Error ? error.message : String(error),
			});
		}
		if (verdict?.rejected) {
			const rejectionNumber = rejectionCounter ? ++rejectionCounter.count : 1;
			logger?.info("shell_complexity_rejected", {
				tool: shell.toolName,
				reasons: verdict.reasons,
				constructs: verdict.constructs,
				rejectionNumber,
			});
			return {
				content: [
					provenance,
					{
						type: "text",
						text: formatComplexityRejection(
							shell.toolName,
							verdict.reasons,
							verdict.constructs ?? [],
							rejectionNumber,
						),
					},
				],
				isError: true,
			};
		}
	}

	// System-DB guard (#207, fail-closed per #580): refuse to run a command that
	// invokes the SQLite CLI or targets a protected database path. Only a
	// positive clear lets the command through; an unparseable command that
	// names a database shape is inspected token-by-token and blocked on any hit.
	const dbBlocked = checkDbCommand(command, {
		toolName: shell.toolName,
		cwd: spawnCwd,
		dialect,
	});
	if (dbBlocked) {
		logger?.info("db_guard_rejected", { tool: shell.toolName });
		return {
			content: [provenance, { type: "text", text: dbBlocked }],
			isError: true,
		};
	}
	// Tool-ergonomics nudge: shell sed/cat/python file slicing or patching
	// regenerates file text the file tools address by anchor. Advisory only.
	const toolHint = checkShellFileSubstitute(command);

	const timeoutMs = timeout ?? DEFAULT_TIMEOUT_MS;

	try {
		// Create an AbortController that combines external signal + timeout
		const internalController = new AbortController();

		const timeoutHandle = setTimeout(() => {
			internalController.abort();
		}, timeoutMs);

		// Chain with external signal
		const onAbort = () => {
			internalController.abort();
		};
		signal.addEventListener("abort", onAbort);

		try {
			// Spawn the subprocess (inside the mxc filesystem sandbox or not,
			// per resolved config). `sandboxNote` carries any degraded-to-
			// passthrough warning to surface back to the agent.
			const spawnStartedAt = Date.now();
			const pendingSpawn = spawn(command, spawnCwd, cwd, shell, sandbox, logger, testNamespace);
			const setupNotice = setTimeout(() => {
				logger?.info("sandbox_setup_pending", { cwd: spawnCwd, waitedMs: sandboxSetupNoticeMs });
			}, sandboxSetupNoticeMs);
			let spawned: { value: { proc: SandboxSpawnResult; note?: string } } | "aborted";
			try {
				spawned = await raceSpawnAgainstAbort(pendingSpawn, internalController.signal);
			} finally {
				clearTimeout(setupNotice);
			}
			// #1109: a timeout or cancel during setup answers now. The command is
			// stopped as soon as the helper hands it over, never left running.
			if (spawned === "aborted") {
				stopAbandonedSpawn(pendingSpawn, spawnStartedAt, spawnCwd, logger);
				const reason = signal.aborted
					? "Command cancelled"
					: `Command timed out after ${timeoutMs / 1000}s`;
				return {
					content: [
						provenance,
						{
							type: "text",
							text: `${reason} while the sandbox was still being prepared; the command did not start. On Windows the first command on a host sets file permissions on the workspace, temp, PATH and toolchain-cache directories, which can take minutes. That setup keeps running and the command is stopped once it is handed over; run it again when setup has finished, or pass a longer timeout.`,
						},
					],
					isError: true,
				};
			}
			const { proc, note: sandboxNote } = spawned.value;
			const setupMs = Date.now() - spawnStartedAt;
			let setupNote: string | undefined;
			if (setupMs >= sandboxSetupNoticeMs) {
				logger?.info("sandbox_setup_slow", { cwd: spawnCwd, pid: proc.pid, setupMs });
				setupNote = `[sandbox] Preparing the sandbox took ${(setupMs / 1000).toFixed(1)}s before the command started. On Windows the first command on a host sets file permissions once; later commands skip it.`;
			}
			if (proc.pid > 0) processTracker?.track(proc.pid);

			// Handle abort: SIGTERM -> 2s wait -> SIGKILL, each to the whole
			// process tree. `proc.kill` walks the host process table: the command
			// is not a process-group leader, and under the sandbox nothing inside
			// can signal anything but itself, so signalling only the direct child
			// orphans every descendant (see process-tree.ts).
			const abortHandler = () => {
				proc.kill("SIGTERM");
				setTimeout(() => proc.kill("SIGKILL"), 2000);
			};

			internalController.signal.addEventListener("abort", abortHandler);

			// Helper: race a promise against the internal abort signal. The
			// rejection handler is attached BEFORE the already-aborted early return:
			// once the signal has fired, the caller abandons `promise`, and a stream
			// the backend tears down on kill (MxcProcess destroys stderr, which
			// rejects `Bun.readableStreamToText`) would otherwise reject with no
			// handler and crash the process with an unhandled rejection (#366).
			function raceAbort<T>(promise: Promise<T>): Promise<T | "aborted"> {
				promise.catch(() => {});
				if (internalController.signal.aborted) return Promise.resolve("aborted" as const);
				return new Promise<T | "aborted">((resolve) => {
					const onAbort = () => resolve("aborted" as const);
					internalController.signal.addEventListener("abort", onAbort, { once: true });
					promise.then(
						(v) => {
							internalController.signal.removeEventListener("abort", onAbort);
							resolve(v);
						},
						() => {
							internalController.signal.removeEventListener("abort", onAbort);
							resolve("aborted" as const);
						},
					);
				});
			}

			// Collect stdout with a single TextDecoder
			let stdout = "";
			const decoder = new TextDecoder();
			if (proc.stdout) {
				const reader = proc.stdout.getReader();
				try {
					while (true) {
						const readResult = await raceAbort(reader.read());
						if (readResult === "aborted") {
							// Do NOT cancel the Web-stream wrapper here. For lowbox,
							// controller.abort() already asks the native helper/watcher to
							// terminate the job; the child process then closes its stdout
							// pipe naturally. Calling reader.cancel() races that native close
							// through Readable.toWeb and intermittently double-closes the
							// underlying Windows pipe (`UV_EBADF: recv`, CI #1163). Releasing
							// the JS lock is sufficient: the process-exit wait below owns the
							// bounded reap, while the native stream reaches EOF on its own.
							break;
						}
						const { done, value } = readResult;
						if (done) break;

						const chunk = decoder.decode(value, { stream: true });
						stdout += chunk;

						// Call streaming callback if provided
						if (onStdoutChunk) {
							onStdoutChunk(chunk);
						}
					}
					// Flush any remaining bytes
					stdout += decoder.decode();
				} finally {
					reader.releaseLock();
				}
			}

			// Collect stderr — also race against abort to prevent hanging
			let stderr = "";
			if (proc.stderr) {
				const stderrResult = await raceAbort(Bun.readableStreamToText(proc.stderr));
				if (stderrResult !== "aborted") {
					stderr = stderrResult;
				}
			}

			// Wait for the process to exit. On abort, the handler above has already
			// issued SIGTERM (then SIGKILL after 2s); await the *real* exit with a
			// bounded grace window so the process is actually reaped — and its cwd
			// handle released — before we return. Returning the synthetic code while
			// the process is still dying orphans it: on Windows the child keeps the
			// cwd locked, so a caller cleaning up that directory races it and hits
			// EBUSY. The 3s window clears the 2s SIGKILL deadline; the 137 sentinel
			// only stands if the process somehow outlived even SIGKILL.
			let exitCode: number;
			const exitResult = await raceAbort(proc.exited);
			if (exitResult === "aborted") {
				const reaped = await Promise.race([
					proc.exited.then(
						(code) => code,
						() => null,
					),
					new Promise<null>((resolve) => setTimeout(() => resolve(null), 3000)),
				]);
				exitCode = reaped ?? 137; // SIGKILL convention if it truly never died
			} else {
				exitCode = exitResult;
			}

			// Cleanup
			clearTimeout(timeoutHandle);
			signal.removeEventListener("abort", onAbort);
			internalController.signal.removeEventListener("abort", abortHandler);

			// Assemble the full result, then offload to a local file if it's too
			// large for the context window (mirrors the agent VFS offload path).
			const notes = [toolHint, setupNote, sandboxNote].filter(Boolean).join("\n");
			const formattedOutput = `${notes ? `${notes}\n` : ""}${formatBashOutput(exitCode, stdout, stderr)}`;
			const offloaded = offloadIfOversized(formattedOutput, shell.toolName);

			const result: ToolResult = {
				content: [
					provenance,
					{
						type: "text",
						text: offloaded ?? formattedOutput,
					},
				],
			};
			return result;
		} finally {
			clearTimeout(timeoutHandle);
			signal.removeEventListener("abort", onAbort);
		}
	} catch (err) {
		const error = err as NodeJS.ErrnoException;
		const result: ToolResult = {
			content: [
				provenance,
				{
					type: "text",
					text: `Error: ${error?.message || String(err)}`,
				},
			],
			isError: true,
		};
		return result;
	}
}

// Convenience export with no host identity and no override: resolve the host's
// shell the same way the live tool does (POSIX `sh` off-Windows; PowerShell, then
// cmd, on Windows). The hardcoded `POSIX_DEFAULT_SHELL` would spawn `sh`, which
// does not exist on a stock Windows host — so this export was unusable there.
export const bashTool: ToolHandler = createBashTool("unknown", resolveShell(undefined));
