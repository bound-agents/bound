#!/usr/bin/env bun

import { mkdirSync, writeSync } from "node:fs";
import { hostname as getHostname, homedir } from "node:os";
import { join } from "node:path";
import { BoundApiError, BoundClient } from "@bound/client";
import {
	formatVersionLine,
	getBuildInfo,
	initTelemetry,
	loadBuildInfo,
	shutdownTelemetry,
	type Thread,
} from "@bound/shared";
import {
	ArgumentScannerError,
	buildApplication,
	buildCommand,
	type CommandContext,
	formatMessageForArgumentScannerError,
	run,
	type StricliProcess,
	text_en,
} from "@stricli/core";
import { render } from "ink";
// biome-ignore lint/correctness/noUnusedImports: React is used implicitly in JSX
import React from "react";
import { ACP_RESUME_FILE_ENV, createAcpReexec, readAcpResumeFile } from "./acp/resume-state";
import { runAcpServer } from "./acp/server";
import { rememberLocalSession } from "./acp/session-registry";
import { loadConfig, loadMcpConfig } from "./config";
import { acquireLock, releaseLock } from "./lockfile";
import { AppLogger } from "./logging";
import { ApprovalQueue } from "./mcp/approval";
import { ElicitationQueue } from "./mcp/elicitation";
import { McpServerManager } from "./mcp/manager";
import { defaultLessMcpAuthPath } from "./mcp/oauth";
import { configureSessionTools, performAttach } from "./session/attach";
import {
	DAEMON_WAIT_WINDOW_MS,
	DaemonWaitError,
	monotonicNow,
	probeDaemonStatus,
	validateDaemonUrl,
	WARM_START_PROBE_MS,
	waitForDaemon,
} from "./session/daemon-readiness";
import { execFailedMessage, reexecBoundless } from "./session/reexec-handoff";
import {
	createStartupStatusLogger,
	logDaemonWaitFailure,
	logFastProbeOutcome,
	logStartupStageFailure,
} from "./session/startup-log";
import { buildReexecArgv, ReexecSession } from "./session/upgrade-reexec";
import { configureLessTelemetryFromOpenTelemetry } from "./telemetry";
import { setupSandbox, uninstallSandboxSetup } from "./tools/lowbox-setup";
import { buildToolSet, keepToolSetInSync } from "./tools/registry";
import { SandboxOverrideStore } from "./tools/sandbox-override";
import { recordSandboxOverride } from "./tools/sandbox-override-marker";
import { resolveSandboxConfig } from "./tools/sandbox-policy";
import { type ResolvedShell, resolveShell } from "./tools/shell";
import { App } from "./tui/App";
import { takeFullscreenExitSummary } from "./tui/util/fullscreen";
import { createFullscreenStdin } from "./tui/util/fullscreen-stdin";
import { createFullscreenStdout } from "./tui/util/fullscreen-stdout";
import { prewarmForHistory } from "./tui/util/history-highlight";
import { installInkOutputCache } from "./tui/util/ink-output-cache";
import { BOUNDLESS_INK_RENDER_OPTIONS } from "./tui/util/ink-render-options";
import { formatThreadTitleForTerminal, TerminalTitleController } from "./tui/util/terminal-title";
import { StartupWaitStore, StartupWaitView } from "./tui/views/StartupWaitView";
import { reexecWorkspaceWorker, resolveWorkspaceArgs, runWorkspaceWorker } from "./workspace/run";

export async function shutdownBeforeFatalExit(
	shutdown: () => Promise<void> = shutdownTelemetry,
	exit: (code: number) => void = process.exit,
): Promise<void> {
	try {
		await shutdown();
	} catch {
		// Fatal shutdown must still terminate when the exporter itself fails.
	}
	exit(1);
}

export type FatalKind = "uncaughtException" | "unhandledRejection";

export interface FatalProcessHandlerDeps {
	logger: Pick<AppLogger, "error">;
	/** The active thread; null (or a getter returning null) for a draft session (#541). */
	threadId: string | null | (() => string | null);
	configDir: string;
	terminalTitle: { restore(): void };
	releaseLock?: (configDir: string, threadId: string) => void;
	/** Final telemetry-flush + exit step; defaults to {@link shutdownBeforeFatalExit}. */
	fatalExit?: () => Promise<void>;
	writeStderr?: (text: string) => void;
}

/** The `process` surface the fatal handlers attach to (injectable for tests). */
export interface FatalEventTarget {
	on(event: FatalKind, listener: (error: unknown) => void): unknown;
	off(event: FatalKind, listener: (error: unknown) => void): unknown;
}

function describeFatal(error: unknown): { error: string; stack?: string } {
	if (error instanceof Error) return { error: error.message, stack: error.stack };
	return { error: String(error) };
}

/**
 * Install process-level fatal handlers for TUI mode. Without them an escaped
 * rejection (#366: a stream promise rejecting after `tool:cancel`) kills Bun
 * with exit 1 and nothing in application.log, leaving the thread lockfile
 * stale and the terminal title rewritten. Each handler records the failure,
 * releases the lock, restores the title, then exits through the telemetry
 * flush. Every step is isolated so one failing cleanup cannot skip the rest,
 * and only the first fatal runs the shutdown; later ones are logged only.
 * Returns an uninstaller for the normal-exit path.
 */
export function installFatalProcessHandlers(
	deps: FatalProcessHandlerDeps,
	target: FatalEventTarget = process,
): () => void {
	const {
		logger,
		threadId: threadIdSource,
		configDir,
		terminalTitle,
		releaseLock: release = releaseLock,
		fatalExit = () => shutdownBeforeFatalExit(),
		writeStderr = (text) => process.stderr.write(text),
	} = deps;
	let shuttingDown = false;
	// The active thread can change after install (/clear, thread switch: #438).
	const currentThreadId = () =>
		typeof threadIdSource === "function" ? threadIdSource() : threadIdSource;
	const attempt = (step: () => void) => {
		try {
			step();
		} catch {
			// Fatal path: a failing cleanup step must not block the remaining ones.
		}
	};
	const handle = (kind: FatalKind, error: unknown) => {
		const event =
			kind === "uncaughtException" ? "fatal_uncaught_exception" : "fatal_unhandled_rejection";
		const details = describeFatal(error);
		attempt(() => logger.error(event, { threadId: currentThreadId(), ...details }));
		if (shuttingDown) return;
		shuttingDown = true;
		attempt(() => {
			// A draft session (#541) holds no lock.
			const threadId = currentThreadId();
			if (threadId !== null) release(configDir, threadId);
		});
		attempt(() => terminalTitle.restore());
		attempt(() => writeStderr(`Fatal error (${kind}): ${details.error}\n`));
		void fatalExit();
	};
	const onException = (error: unknown) => handle("uncaughtException", error);
	const onRejection = (error: unknown) => handle("unhandledRejection", error);
	target.on("uncaughtException", onException);
	target.on("unhandledRejection", onRejection);
	return () => {
		target.off("uncaughtException", onException);
		target.off("unhandledRejection", onRejection);
	};
}

export interface ParsedArgs {
	attachArg: string | null;
	urlArg: string | null;
	/** Run as an ACP agent server over stdio instead of rendering the TUI. */
	acp: boolean;
	/** Read-only observer attach (#759): never the thread's tool session, no lock. */
	observe: boolean;
	/** Windows: one-time elevated lowbox host setup (#335). */
	setupSandbox: boolean;
	/** Windows: remove the boot task and helper copy installed by --setup-sandbox. */
	uninstallSandboxSetup: boolean;
	/** Headless workspace mode (#342): repo path served to bound threads, or null. */
	workspace: string | null;
	/** Workspace name threads bind to (default: basename of the repo path). */
	workspaceName: string | null;
	/** Idle period before a thread's worktree is removed (ms or duration string). */
	idleTtl: string | null;
	/** Directory for per-thread worktrees (default `<repo>/.worktrees`). */
	worktreeDir: string | null;
}

const parseArgsCommand = buildCommand({
	docs: { brief: "Terminal coding agent for a Bound server" },
	parameters: {
		flags: {
			attach: {
				kind: "parsed",
				parse: String,
				brief: "Resume an existing thread",
				optional: true,
				placeholder: "thread-id",
			},
			url: {
				kind: "parsed",
				parse: String,
				brief: "Bound server URL (default from config)",
				optional: true,
				placeholder: "url",
			},
			acp: {
				kind: "boolean",
				brief: "Run as an ACP agent server over stdio",
				default: false,
				withNegated: false,
			},
			observe: {
				kind: "boolean",
				brief: "With --attach: watch the thread read-only, never taking its tools",
				default: false,
				withNegated: false,
			},
			setupSandbox: {
				kind: "boolean",
				brief: "Windows: grant lowbox host access (elevated, once) and register a boot task",
				default: false,
				withNegated: false,
			},
			uninstallSandboxSetup: {
				kind: "boolean",
				brief: "Windows: remove the lowbox boot task installed by --setup-sandbox",
				default: false,
				withNegated: false,
			},
			workspace: {
				kind: "parsed",
				parse: String,
				brief: "Run headless, serving boundless tools for threads bound to this repo",
				optional: true,
				placeholder: "repo-path",
			},
			workspaceName: {
				kind: "parsed",
				parse: String,
				brief: "Workspace name threads bind to (default: repo directory name)",
				optional: true,
				placeholder: "name",
			},
			idleTtl: {
				kind: "parsed",
				parse: String,
				brief: "Remove a thread's idle worktree after this long (default 24h)",
				optional: true,
				placeholder: "duration",
			},
			worktreeDir: {
				kind: "parsed",
				parse: String,
				brief: "Directory for per-thread worktrees (default <repo>/.worktrees)",
				optional: true,
				placeholder: "path",
			},
		},
		positional: { kind: "array", parameter: { brief: "Ignored", parse: String } },
	},
	func(
		this: ParseArgsContext,
		flags: {
			attach?: string;
			url?: string;
			acp: boolean;
			observe: boolean;
			setupSandbox: boolean;
			uninstallSandboxSetup: boolean;
			workspace?: string;
			workspaceName?: string;
			idleTtl?: string;
			worktreeDir?: string;
		},
		..._ignored: string[]
	): void {
		this.parsed = {
			attachArg: flags.attach ?? null,
			urlArg: flags.url ?? null,
			acp: flags.acp,
			observe: flags.observe,
			setupSandbox: flags.setupSandbox,
			uninstallSandboxSetup: flags.uninstallSandboxSetup,
			workspace: flags.workspace ?? null,
			workspaceName: flags.workspaceName ?? null,
			idleTtl: flags.idleTtl ?? null,
			worktreeDir: flags.worktreeDir ?? null,
		};
	},
});

interface ParseArgsContext extends CommandContext {
	readonly process: StricliProcess;
	parsed: ParsedArgs | null;
}

const parseArgsApp = buildApplication<ParseArgsContext>(parseArgsCommand, {
	name: "boundless",
	scanner: { caseStyle: "allow-kebab-for-camel" },
	localization: {
		loadText: () => ({
			...text_en,
			exceptionWhileParsingArguments: (exc: unknown) =>
				exc instanceof ArgumentScannerError
					? formatMessageForArgumentScannerError(exc, {
							// biome-ignore-start lint/correctness/noComponentHookFactories: these are stricli error-class keys, not React components
							FlagNotFoundError: (e) => `Unknown flag: --${e.input}`,
							AliasNotFoundError: (e) => `Unknown flag: -${e.input}`,
							UnsatisfiedFlagError: (e) => `Flag --${e.externalFlagName} requires a value`,
							// biome-ignore-end lint/correctness/noComponentHookFactories: stricli error-class keys
						})
					: String(exc),
		}),
	},
});

/**
 * Parses boundless argv with Stricli. Resolves to the parsed flags, or to
 * `null` when the input was `--help` or `--version` / `-V` (the help text or
 * version line has already been written to `stdout`). Rejects with the scanner
 * diagnostic on bad input.
 *
 * `--version` is intercepted before Stricli runs, so it wins over every other
 * flag: `boundless --acp --version` prints the version and exits without
 * entering ACP mode.
 */
export async function parseArgs(
	args: string[],
	stdout: (text: string) => void = (text) => process.stdout.write(text),
): Promise<ParsedArgs | null> {
	if (args.includes("--version") || args.includes("-V")) {
		await loadBuildInfo();
		stdout(`${formatVersionLine("boundless")}\n`);
		return null;
	}
	const errors: string[] = [];
	const context: ParseArgsContext = {
		process: {
			stdout: { write: stdout },
			stderr: { write: (text) => errors.push(text.replace(/\n$/, "")) },
			env: { STRICLI_NO_COLOR: "1", STRICLI_SKIP_VERSION_CHECK: "1" },
			exitCode: undefined,
		},
		parsed: null,
	};
	await run(parseArgsApp, args, context);
	if (errors.length > 0) throw new Error(errors.join("\n"));
	return context.parsed;
}

export async function resolveThread(
	client: BoundClient,
	attachArg: string | null,
): Promise<Thread> {
	if (attachArg) {
		return await client.getThread(attachArg);
	}
	// Tag new threads as `boundless` so the remote bound daemon can inject
	// the right platform context into the agent's volatile state.
	return await client.createThread({ interface: "boundless" });
}

export async function resolveThreadId(
	client: BoundClient,
	attachArg: string | null,
): Promise<string> {
	const thread = await resolveThread(client, attachArg);
	return thread.id;
}

/** Budget for the startup getThread/createThread request once the daemon is up. */
export const RESOLVE_THREAD_TIMEOUT_MS = 30_000;

export type StartupThreadResult = { ok: true; thread: Thread } | { ok: false; message: string };

/**
 * Resolve the launch thread exactly once. Only a `BoundApiError` 404 on
 * `--attach` reports "Thread not found"; transport failures and other
 * statuses say what actually happened. A timed-out `createThread` is NOT
 * retried: the POST may already have reached the daemon, and a re-POST would
 * leave a duplicate empty thread behind.
 */
export async function resolveStartupThread(
	client: BoundClient,
	attachArg: string | null,
	timeoutMs = RESOLVE_THREAD_TIMEOUT_MS,
): Promise<StartupThreadResult> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timedOut = new Promise<"timeout">((resolve) => {
		timer = setTimeout(() => resolve("timeout"), timeoutMs);
	});
	const request = resolveThread(client, attachArg);
	// The losing request may still reject later; never let that escape.
	request.catch(() => {});
	try {
		const outcome = await Promise.race([request, timedOut]);
		if (outcome === "timeout") {
			return {
				ok: false,
				message: attachArg
					? `Timed out loading thread ${attachArg} after ${timeoutMs / 1000}s`
					: `Timed out creating a thread after ${timeoutMs / 1000}s (not retried; the daemon may have created it)`,
			};
		}
		return { ok: true, thread: outcome };
	} catch (error) {
		if (attachArg && error instanceof BoundApiError && error.status === 404) {
			return { ok: false, message: `Thread not found: ${attachArg}` };
		}
		const detail = error instanceof Error ? error.message : String(error);
		return {
			ok: false,
			message: attachArg
				? `Could not load thread ${attachArg}: ${detail}`
				: `Could not create a thread: ${detail}`,
		};
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Runs boundless as an ACP agent server over stdio. Loads config, resolves the
 * shell, initializes the file logger, then hands control to {@link runAcpServer}
 * which owns the stdio JSON-RPC channel until the connection closes.
 *
 * stdout is reserved for ACP frames in this mode — diagnostics go to stderr
 * (fatal startup errors) or the file logger. `--attach` is accepted but ignored
 * here: ACP clients open sessions via session/new and session/load.
 */
async function runAcpMode(args: {
	attachArg: string | null;
	urlArg: string | null;
}): Promise<void> {
	// Settle build info so initialize() can report the running commit. This does
	// not write to stdout, so it is safe in ACP mode.
	await loadBuildInfo();

	const configDir = join(homedir(), ".bound", "less");
	mkdirSync(configDir, { recursive: true });
	const [config, mcpConfig] = await Promise.all([loadConfig(configDir), loadMcpConfig(configDir)]);
	if (args.urlArg) {
		config.url = args.urlArg;
	}

	let shell: ResolvedShell;
	try {
		shell = resolveShell(config.shell);
	} catch (error) {
		process.stderr.write(`${(error as Error).message}\n`);
		process.exit(1);
	}

	const logger = new AppLogger(configDir);
	const hostname = getHostname();

	// An upgrade re-exec (#816) names the previous process's state here. Drop it
	// from the environment so tool subprocesses and later re-execs never see it.
	const resumeFile = process.env[ACP_RESUME_FILE_ENV];
	delete process.env[ACP_RESUME_FILE_ENV];
	let resume = null;
	if (resumeFile) {
		try {
			resume = readAcpResumeFile(resumeFile);
		} catch (error) {
			process.stderr.write(
				`boundless: cannot resume the ACP sessions after an upgrade (${(error as Error).message}); restart the agent from the editor.\n`,
			);
			logger.close();
			process.exit(1);
		}
	}

	let exitCode: number | null = null;
	try {
		exitCode = await runAcpServer({
			url: config.url,
			configDir,
			mcpConfigs: mcpConfig.servers,
			hostname,
			shell,
			sandbox: resolveSandboxConfig(config.sandbox),
			logger,
			modelId: config.model,
			contextFiles: config.contextFiles,
			resume,
			reexec: createAcpReexec({
				execPath: process.execPath,
				main: Bun.main,
				args: process.argv.slice(2),
				env: process.env,
				onExecFailed: (reason) => logger.warn("acp_reexec_exec_failed", { reason }),
			}),
		});
	} finally {
		logger.close();
		await shutdownTelemetry();
	}
	if (exitCode !== null) process.exit(exitCode);
}

/**
 * Runs boundless headless as a named workspace session (`--workspace`, #342):
 * no TUI, no thread of its own. Threads bound to the workspace name get the
 * boundless tool set, each in its own linked worktree of the repo.
 */
async function runWorkspaceMode(parsed: ParsedArgs & { workspace: string }): Promise<void> {
	let resolved: ReturnType<typeof resolveWorkspaceArgs>;
	try {
		resolved = resolveWorkspaceArgs({
			repoPath: parsed.workspace,
			name: parsed.workspaceName,
			idleTtl: parsed.idleTtl,
			worktreeDir: parsed.worktreeDir,
		});
	} catch (error) {
		process.stderr.write(`Error: ${(error as Error).message}\n`);
		process.exit(1);
	}
	await loadBuildInfo();
	const configDir = join(homedir(), ".bound", "less");
	mkdirSync(configDir, { recursive: true });
	const config = await loadConfig(configDir);
	if (parsed.urlArg) config.url = parsed.urlArg;
	let shell: ResolvedShell;
	try {
		shell = resolveShell(config.shell);
	} catch (error) {
		process.stderr.write(`${(error as Error).message}\n`);
		process.exit(1);
	}
	const logger = new AppLogger(configDir);
	let exit: Awaited<ReturnType<typeof runWorkspaceWorker>> = "stopped";
	try {
		exit = await runWorkspaceWorker({
			...resolved,
			url: config.url,
			hostname: getHostname(),
			shell,
			sandboxSetting: config.sandbox,
			logger,
			contextFiles: config.contextFiles,
		});
	} catch (error) {
		process.stderr.write(`Error: ${(error as Error).message}\n`);
		process.exitCode = 1;
	} finally {
		logger.close();
		await shutdownTelemetry();
	}
	// #807: the daemon came back on another build and no tool call is in flight.
	if (exit === "upgrade") {
		process.exit(
			await reexecWorkspaceWorker({
				args: process.argv.slice(2),
				// The logger is closed; write synchronously before exec replaces the image.
				onExecFailed: (reason) => writeSync(2, execFailedMessage(reason)),
			}),
		);
	}
}

async function main(): Promise<void> {
	const terminalTitle = new TerminalTitleController();
	try {
		// Telemetry. No-op unless OTEL_ENABLED is set. Done first so
		// every subsequent operation that creates a span (sendMessage, tool
		// execution, etc.) gets exported to the configured OTLP endpoint.
		initTelemetry("boundless");
		configureLessTelemetryFromOpenTelemetry();

		// Parse arguments. Done before any stdout-touching work because
		// in --acp mode stdout is the JSON-RPC channel and must stay pristine.
		let parsed: ParsedArgs | null;
		try {
			parsed = await parseArgs(process.argv.slice(2));
		} catch (error) {
			process.stderr.write(`Error: ${(error as Error).message}\n`);
			process.exit(1);
		}
		if (!parsed) process.exit(0);
		const { attachArg, urlArg, acp, observe } = parsed;
		if (observe && (attachArg === null || acp || parsed.workspace !== null)) {
			process.stderr.write("Error: --observe requires --attach and the terminal UI.\n");
			process.exit(1);
		}
		if (parsed.setupSandbox || parsed.uninstallSandboxSetup) {
			const result = parsed.setupSandbox ? setupSandbox() : uninstallSandboxSetup();
			(result.ok ? process.stdout : process.stderr).write(`${result.message}\n`);
			process.exit(result.ok ? 0 : 1);
		}

		// ACP mode: run as an ACP agent server over stdio. Branch BEFORE the
		// highlighter prewarm / build-info / TUI render — none of which may run
		// here, since anything written to stdout would corrupt the JSON-RPC
		// frames. Build metadata is still loaded (it does not write to stdout)
		// so initialize() can report the running commit as the agent version.
		if (acp) {
			await runAcpMode({ attachArg, urlArg });
			return;
		}
		if (parsed.workspace !== null) {
			await runWorkspaceMode({ ...parsed, workspace: parsed.workspace });
			return;
		}

		// Shiki (Oniguruma WASM + grammars, two 16 MiB+ WASM memories) loads
		// lazily on the first code render and repaints on ready (#668), so a
		// draft session, the thread picker, and plain-text chat never pay for
		// it. Attaching warms it only when the fetched history renders code
		// (#683), starting as soon as the messages arrive so init overlaps the
		// rest of attach and the initial transcript paints highlighted.
		let highlighterReady: Promise<void> | null = null;

		// Load build metadata (commit hash, build time) used by the session
		// splash header. Same fire-now/await-before-render pattern: cheap to
		// kick off in parallel, must be settled before <App> mounts so the
		// SessionHeader shows the right commit hash.
		const buildInfoReady = loadBuildInfo();

		const configDir = join(homedir(), ".bound", "less");
		mkdirSync(configDir, { recursive: true });
		const [config, mcpConfig] = await Promise.all([
			loadConfig(configDir),
			loadMcpConfig(configDir),
		]);

		// Override config.url if --url provided (without persisting)
		if (urlArg) {
			config.url = urlArg;
		}

		// Resolve the shell for the bash-family tool. An invalid override is a
		// fatal error at startup — surface it cleanly rather than falling back.
		let shell: ResolvedShell;
		try {
			shell = resolveShell(config.shell);
		} catch (error) {
			process.stderr.write(`${(error as Error).message}\n`);
			process.exit(1);
		}

		// Resolve the filesystem sandbox policy (opt-out: enabled unless the
		// config disables it). Threaded into the bash tool alongside the shell.
		const sandbox = resolveSandboxConfig(config.sandbox);

		// Per-thread sandbox override store (the `/sandbox` TUI command). Session-
		// scoped, in-process, operator-only — see sandbox-override.ts. Created once
		// per boundless session and shared by the tool-call hook (read-only resolver)
		// and the ChatView `/sandbox` dispatch (mutator). Each change records a
		// reset marker so the next session on the thread says the override was
		// dropped (#763); an observer never records one.
		const sandboxOverrides = new SandboxOverrideStore(
			observe ? {} : { onChange: (id, override) => recordSandboxOverride(configDir, id, override) },
		);

		// Ink requires raw-mode stdin — without a TTY it throws "Raw mode is
		// not supported", and the error path inside Ink has a race condition
		// between waitUntilExit() and unmount() that causes a silent hang.
		// Checked before any network I/O so a piped launch fails immediately
		// instead of after a daemon wait (#533).
		if (!process.stdin.isTTY) {
			process.stderr.write("Error: boundless requires a terminal (TTY).\n");
			process.stderr.write("  stdin is not a TTY — are you piping or redirecting input?\n");
			process.exit(1);
		}
		try {
			validateDaemonUrl(config.url);
		} catch (error) {
			process.stderr.write(`Error: ${(error as Error).message}\n`);
			process.exit(1);
		}
		// The startup wait screen shows the commit hash, so settle it up front.
		await buildInfoReady;
		const { commitHash } = getBuildInfo();

		// Peel SGR mouse reports off stdin before Ink sees them (Ink 8 drops
		// key-less CSI sequences ahead of useInput), and route stdout through the
		// frame-overlay proxy so iTerm2 images ride inside Ink's frames (#322).
		const fullscreenStdin = createFullscreenStdin(process.stdin);
		const fullscreenStdout = createFullscreenStdout(process.stdout);

		// #607: open application.log before the readiness gate so every startup
		// exit (unreachable daemon, wait timeout, thread lookup, lock) is logged.
		const logger = new AppLogger(configDir);
		logger.info("startup.begin", {
			url: config.url,
			attach: attachArg,
			cwd: process.cwd(),
			commitHash,
		});

		// #533: hold up to 2 minutes for the daemon. A warm daemon answers the
		// 150ms fast-path probe and goes straight to <App> with no wait screen;
		// otherwise the station-style StartupWaitView holds the platform.
		const client = new BoundClient(config.url);
		const cancelStartup = new AbortController();
		const onStartupSigint = () => cancelStartup.abort();
		process.on("SIGINT", onStartupSigint);
		const waitStartedAt = monotonicNow();
		const waitStartedEpoch = Date.now();
		let waitScreen: { store: StartupWaitStore; clear(): void; unmount(): void } | null = null;
		const teardownWaitScreen = () => {
			if (!waitScreen) return;
			waitScreen.clear();
			waitScreen.unmount();
			waitScreen = null;
		};
		const abandonStartup = async (code: number, message: string | null): Promise<never> => {
			teardownWaitScreen();
			process.off("SIGINT", onStartupSigint);
			fullscreenStdin.dispose();
			client.disconnect();
			if (code === 130) logger.info("startup.abandoned", { code, message });
			else logger.error("startup.abandoned", { code, message });
			logger.close();
			if (message) process.stderr.write(`Error: ${message}\n`);
			await shutdownTelemetry();
			terminalTitle.restore();
			process.exit(code);
		};

		let fastProbeReady = false;
		try {
			const fast = await probeDaemonStatus(config.url, {
				timeoutMs: WARM_START_PROBE_MS,
				signal: cancelStartup.signal,
			});
			logFastProbeOutcome(logger, config.url, fast);
			if (fast.kind === "fatal") {
				await abandonStartup(1, `Could not reach bound server at ${config.url}: ${fast.message}`);
			}
			fastProbeReady = fast.kind === "ready";
			if (fast.kind === "transient") {
				const store = new StartupWaitStore();
				// A 150ms fast-path timeout says nothing about the daemon; only show real causes.
				if (fast.status !== "timed out") store.update({ lastStatus: fast.status });
				const screen = render(
					<StartupWaitView
						url={config.url}
						commitHash={commitHash}
						cwd={process.cwd()}
						store={store}
						windowMs={DAEMON_WAIT_WINDOW_MS}
						startedAt={waitStartedEpoch}
						onCancel={() => cancelStartup.abort()}
					/>,
					{ ...BOUNDLESS_INK_RENDER_OPTIONS, stdin: fullscreenStdin, stdout: fullscreenStdout },
				);
				waitScreen = { store, clear: screen.clear, unmount: screen.unmount };
			}
			await waitForDaemon({
				url: config.url,
				client,
				signal: cancelStartup.signal,
				startedAt: waitStartedAt,
				assumeReady: fastProbeReady,
				onStatus: createStartupStatusLogger(logger, config.url, (status) =>
					waitScreen?.store.update(
						status.phase === "waiting"
							? { phase: "waiting", lastStatus: status.lastStatus }
							: { phase: "connecting" },
					),
				),
			});
			logger.info("startup.daemon_ready", {
				url: config.url,
				elapsedMs: Math.round(monotonicNow() - waitStartedAt),
			});
		} catch (error) {
			logDaemonWaitFailure(logger, config.url, error);
			if (error instanceof DaemonWaitError && error.failure === "cancelled") {
				await abandonStartup(130, null);
			}
			await abandonStartup(1, (error as Error).message);
		}
		waitScreen?.store.update({ phase: "attaching" });

		// #541: without --attach the session starts as a draft. No thread is
		// created (nor locked, registered, or subscribed) until the first send.
		let initialThread: Thread | null = null;
		if (attachArg !== null) {
			const resolved = await resolveStartupThread(client, attachArg);
			if (!resolved.ok) {
				logStartupStageFailure(
					logger,
					"resolve_thread",
					{ attach: attachArg },
					new Error(resolved.message),
				);
				await abandonStartup(1, resolved.message);
			}
			if (cancelStartup.signal.aborted) await abandonStartup(130, null);
			initialThread = (resolved as { ok: true; thread: Thread }).thread;
			logger.info("startup.thread_resolved", { threadId: initialThread.id });
		}
		const threadId = initialThread?.id ?? null;

		// An observer (#759) takes no lock and no registry entry: it must neither
		// block nor be blocked by the session running the thread's tools.
		if (threadId !== null && !observe) {
			try {
				acquireLock(configDir, threadId, process.cwd());
			} catch (error) {
				logStartupStageFailure(logger, "acquire_lock", { threadId, cwd: process.cwd() }, error);
				await abandonStartup(1, (error as Error).message);
			}

			// Record this thread + its local cwd in the session registry so the ACP
			// import (listSessions) can offer it later. A TUI attach establishes a
			// local working dir for the thread on this machine exactly as an ACP
			// loadSession does, so it earns a registry entry the same way.
			rememberLocalSession(configDir, threadId, process.cwd());
		}

		// Server-initiated MCP elicitations (#525) prompt in the TUI.
		const elicitations = new ElicitationQueue();
		// Approval prompts for local MCP tools listed in `confirm` (#839).
		const approvals = new ApprovalQueue();
		const mcpManager = new McpServerManager(logger, {
			elicitationHandler: elicitations.handle,
			authStorePath: defaultLessMcpAuthPath(configDir),
			onAuthorizationUrl: (serverName, url) => {
				process.stderr.write(
					`MCP server '${serverName}' needs authorization. Open this URL to continue:\n  ${url}\n`,
				);
			},
		});
		const hostname = getHostname();

		const attachParams = {
			client,
			mcpManager,
			mcpConfigs: mcpConfig.servers,
			cwd: process.cwd(),
			hostname,
			logger,
			injectContextFiles: config.contextFiles,
			shell,
			sandbox,
		};
		// A draft still starts MCP servers, builds tools, and configures the
		// session prompt now, so the first send pays no cold-start latency.
		const attachResult =
			threadId !== null
				? await performAttach({
						...attachParams,
						threadId,
						observe,
						onHistory: (messages) => {
							highlighterReady = prewarmForHistory(messages);
						},
					})
				: await configureSessionTools(attachParams).then(() => ({
						messages: [],
						lastUsedModelId: null,
						requestedModelHint: null,
					}));
		if (cancelStartup.signal.aborted) {
			await mcpManager.terminateAll();
			if (threadId !== null && !observe) releaseLock(configDir, threadId);
			await abandonStartup(130, null);
		}

		const mcpTools = mcpManager.getRunningTools();
		const toolSet = buildToolSet({
			hostname,
			mcpTools,
			mcpManager,
			boundUrl: config.url,
			shell,
			sandbox,
		});
		// MCP tools can change mid-session (list_changed, a completed OAuth grant);
		// keep the dispatcher's handler map current.
		keepToolSetInSync(mcpManager, toolSet, { hostname, boundUrl: config.url, shell, sandbox });

		// Attach with code in the history only: block on the shiki highlighter
		// before render so the initial history is syntax-highlighted on its
		// first frame. Init overlaps MCP startup and tool configuration, so the
		// await is usually short. Highlighter failure degrades to plain text
		// instead of aborting startup.
		if (highlighterReady) await (highlighterReady as Promise<void>).catch(() => undefined);

		// Hand the live client straight from the wait screen to <App>.
		teardownWaitScreen();
		process.off("SIGINT", onStartupSigint);

		terminalTitle.set(formatThreadTitleForTerminal(initialThread?.title));

		// #344: App calls this between turns once the daemon reconnects on a new
		// build; we unmount, clean up, and re-exec with --attach <threadId> (no
		// --attach for a draft session, #541). The session follows /clear, thread
		// switches, and the first send so the restart and the lock release land
		// on the thread in use, not the launch thread (#438).
		const session = new ReexecSession(threadId);
		let unmountApp: (() => void) | null = null;
		const onDaemonUpgraded = (currentThreadId: string | null) => {
			session.requestReexec(currentThreadId);
			unmountApp?.();
		};
		const onActiveThreadChange = (currentThreadId: string | null) => {
			session.setActiveThread(currentThreadId);
		};

		const uninstallInkCache = installInkOutputCache();
		const { waitUntilExit, unmount } = render(
			<App
				client={client}
				threadId={threadId}
				configDir={configDir}
				cwd={process.cwd()}
				commitHash={commitHash}
				hostname={hostname}
				mcpManager={mcpManager}
				elicitations={elicitations}
				approvals={approvals}
				mcpConfigs={mcpConfig.servers}
				logger={logger}
				initialMessages={attachResult.messages}
				model={attachResult.requestedModelHint ?? attachResult.lastUsedModelId ?? config.model}
				toolHandlers={toolSet.handlers}
				initialThreadTitle={initialThread?.title ?? null}
				terminalTitle={terminalTitle}
				contextFiles={config.contextFiles}
				shell={shell}
				sandbox={sandbox}
				sandboxOverrides={sandboxOverrides}
				onDaemonUpgraded={onDaemonUpgraded}
				onActiveThreadChange={onActiveThreadChange}
				observe={observe}
			/>,
			{ ...BOUNDLESS_INK_RENDER_OPTIONS, stdin: fullscreenStdin, stdout: fullscreenStdout },
		);
		unmountApp = unmount;

		// From here on logger, lock, and title are live: route any escaped
		// exception/rejection through a logged, lock-releasing shutdown (#366).
		const uninstallFatalHandlers = installFatalProcessHandlers({
			logger,
			threadId: () => session.activeThreadId,
			configDir,
			terminalTitle,
		});

		// Release the active thread's lock; a draft session (#541) holds none.
		const releaseActiveLock = () => {
			const active = session.activeThreadId;
			if (active !== null && !observe) releaseLock(configDir, active);
		};

		// SIGTERM handler for graceful shutdown
		process.on("SIGTERM", async () => {
			elicitations.cancelAll();
			approvals.refuseAll();
			await mcpManager.terminateAll();
			releaseActiveLock();
			client.disconnect();
			logger.close();
			await shutdownTelemetry();
			terminalTitle.restore();
			process.exit(0);
		});

		await waitUntilExit().finally(uninstallInkCache);

		// The alternate screen took the transcript with it; leave a short
		// summary on the primary screen (Ink has unmounted, so the alternate
		// screen is already restored).
		fullscreenStdin.dispose();
		const summary = takeFullscreenExitSummary();
		if (summary) process.stdout.write(summary);

		// Clean up on normal exit
		await mcpManager.terminateAll();
		releaseActiveLock();
		client.disconnect();
		uninstallFatalHandlers();
		logger.close();
		await shutdownTelemetry();
		terminalTitle.restore();
		if (session.reexecRequested) {
			const reexecThreadId = session.reexecThreadId;
			// Synchronous write: a successful exec replaces this image before any
			// buffered stderr would flush.
			writeSync(
				2,
				reexecThreadId === null
					? "Daemon upgraded; restarting boundless.\n"
					: "Daemon upgraded; restarting boundless on the same thread.\n",
			);
			const args = process.argv.slice(2);
			process.exit(
				await reexecBoundless({
					threadId: reexecThreadId,
					buildArgv: (next) => buildReexecArgv(process.execPath, Bun.main, args, next),
					env: process.env,
					// The logger is already closed; write synchronously so the errno
					// lands before the supervisor's child takes the terminal (#565).
					onExecFailed: (reason) => writeSync(2, execFailedMessage(reason)),
				}),
			);
		}
	} catch (error) {
		terminalTitle.restore();
		process.stderr.write(`Fatal error: ${(error as Error).message}\n`);
		await shutdownBeforeFatalExit();
	}
}

/**
 * Detect whether this module is the program entry point.
 *
 * In source mode, {@link import.meta.main} is true when the file is run
 * directly via `bun run`. In a `Bun.build({ compile: … })` binary, however,
 * `import.meta.main` is always `false` (Bun v1.3.14).  The compiled binary
 * is a single-module executable, so `Bun.main` matches `import.meta.path`
 * (after normalising slashes).  Use that as a reliable fallback.
 */
function isEntryPoint(): boolean {
	if (import.meta.main) return true;
	if (typeof Bun === "undefined") return false;
	// Bun.main always uses `/` regardless of platform, so normalise
	// import.meta.path to match.
	return Bun.main !== undefined && Bun.main === import.meta.path.replace(/\\/g, "/");
}

// Only run main() when this file is executed directly as the CLI entrypoint,
// not when imported by tests or other modules. Without this guard, importing
// anything from boundless.tsx (e.g. parseArgs in boundless-startup.test.ts)
// would trigger a full Ink render against the non-TTY test stdin and abort
// the whole test suite with "Raw mode is not supported".
if (isEntryPoint()) {
	main();
}
