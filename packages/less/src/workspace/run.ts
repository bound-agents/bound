import { existsSync, statSync } from "node:fs";
import { basename, resolve } from "node:path";
import { BoundClient } from "@bound/client";
import { parseDurationMs } from "@bound/shared";
import type { AppLogger } from "../logging";
import { DaemonWaitError, waitForDaemon } from "../session/daemon-readiness";
import { reexecBoundless } from "../session/reexec-handoff";
import { buildReexecArgv } from "../session/upgrade-reexec";
import { resolveSandboxConfig, type SandboxSetting } from "../tools/sandbox-policy";
import type { ResolvedShell } from "../tools/shell";
import { WorkspaceWorker } from "./worker";

/** Mirrors the daemon's `workspace:register` name rule (@bound/core workspace-bindings). */
const WORKSPACE_NAME_REGEX = /^[A-Za-z0-9._-]{1,64}$/;

/** Default idle period after which a thread's worktree is removed. */
export const DEFAULT_WORKSPACE_IDLE_TTL_MS = 24 * 60 * 60 * 1000;

export interface WorkspaceModeArgs {
	repoPath: string;
	name: string | null;
	idleTtl: string | null;
	worktreeDir: string | null;
}

export interface ResolvedWorkspaceArgs {
	repoPath: string;
	name: string;
	idleTtlMs: number;
	worktreeBaseDir?: string;
}

/**
 * Validate `--workspace` flags: the repo path must be an existing directory,
 * the name defaults to its basename, and `--idle-ttl` accepts milliseconds or
 * an ISO 8601 / shorthand duration (`PT6H`, `6h`).
 */
export function resolveWorkspaceArgs(args: WorkspaceModeArgs): ResolvedWorkspaceArgs {
	const repoPath = resolve(args.repoPath);
	if (!existsSync(repoPath) || !statSync(repoPath).isDirectory()) {
		throw new Error(`--workspace path is not a directory: ${repoPath}`);
	}
	const name = args.name ?? basename(repoPath);
	if (!WORKSPACE_NAME_REGEX.test(name)) {
		throw new Error(
			`invalid workspace name "${name}" (letters, digits, '.', '_', '-'; 1-64 chars); pass --workspace-name`,
		);
	}
	let idleTtlMs = DEFAULT_WORKSPACE_IDLE_TTL_MS;
	if (args.idleTtl !== null) {
		idleTtlMs = /^\d+$/.test(args.idleTtl)
			? Number.parseInt(args.idleTtl, 10)
			: parseDurationMs(args.idleTtl);
		if (!(idleTtlMs > 0)) throw new Error("--idle-ttl must be positive");
	}
	return {
		repoPath,
		name,
		idleTtlMs,
		...(args.worktreeDir ? { worktreeBaseDir: resolve(args.worktreeDir) } : {}),
	};
}

export interface RunWorkspaceWorkerOptions extends ResolvedWorkspaceArgs {
	url: string;
	hostname: string;
	shell: ResolvedShell;
	sandboxSetting: SandboxSetting | undefined;
	logger: AppLogger;
	contextFiles?: string[];
	/** Signal source (injectable for tests); defaults to `process`. */
	signals?: Pick<NodeJS.Process, "once" | "off">;
	/** Status lines for the operator; defaults to stderr. */
	writeStatus?: (text: string) => void;
	/** Daemon readiness gate (injectable for tests); defaults to {@link waitForDaemon}. */
	waitForDaemon?: typeof waitForDaemon;
	/** Client factory (injectable for tests). */
	createClient?: (url: string) => BoundClient;
}

/** How a workspace session ended: an operator stop, or a daemon upgrade that wants a re-exec (#807). */
export type WorkspaceWorkerExit = "stopped" | "upgrade";

/**
 * Entry point for `boundless --workspace <repo>`. Holds up to 2 minutes for
 * the daemon (#533), serves the workspace until SIGINT/SIGTERM, then stops the
 * worker and drops the WebSocket so the daemon reaps the session and fails any
 * pending call with the existing lost-session result. Signals are wired before
 * the wait so Ctrl+C during a cold start stops cleanly.
 *
 * When the daemon comes back on a different build (#807), the worker waits
 * until no tool call is in flight and every result was sent, then this
 * resolves to `"upgrade"` so the caller re-execs onto the installed binary.
 */
export async function runWorkspaceWorker(
	opts: RunWorkspaceWorkerOptions,
): Promise<WorkspaceWorkerExit> {
	const writeStatus = opts.writeStatus ?? ((text: string) => process.stderr.write(text));
	const signals = opts.signals ?? process;
	const client = (opts.createClient ?? ((url) => new BoundClient(url)))(opts.url);
	const cancel = new AbortController();
	// Assigned from the worker's upgrade callback; the cast keeps TS from narrowing it.
	let exit = "stopped" as WorkspaceWorkerExit;
	let resolveStop: () => void = () => {};
	const stopped = new Promise<void>((resolve) => {
		resolveStop = resolve;
	});
	const stop = (signal: NodeJS.Signals) => {
		signals.off("SIGINT", stop);
		signals.off("SIGTERM", stop);
		opts.logger.info("workspace_worker_stopping", { workspace: opts.name, signal });
		cancel.abort();
		resolveStop();
	};
	signals.once("SIGINT", stop);
	signals.once("SIGTERM", stop);

	let announcedWait = false;
	try {
		await (opts.waitForDaemon ?? waitForDaemon)({
			url: opts.url,
			client,
			signal: cancel.signal,
			onStatus: (status) => {
				if (status.phase !== "waiting" || announcedWait) return;
				announcedWait = true;
				writeStatus(`Waiting up to 2m for Bound daemon at ${opts.url} (${status.lastStatus})...\n`);
			},
		});
	} catch (error) {
		client.disconnect();
		if (error instanceof DaemonWaitError && error.failure === "cancelled") return "stopped";
		signals.off("SIGINT", stop);
		signals.off("SIGTERM", stop);
		throw error;
	}
	const worker = new WorkspaceWorker({
		client,
		name: opts.name,
		repoPath: opts.repoPath,
		hostname: opts.hostname,
		shell: opts.shell,
		resolveSandbox: (cwd) => resolveSandboxConfig(opts.sandboxSetting, cwd),
		idleTtlMs: opts.idleTtlMs,
		worktreeBaseDir: opts.worktreeBaseDir,
		logger: opts.logger,
		contextFiles: opts.contextFiles,
		onDaemonUpgradeReady: () => {
			exit = "upgrade";
			signals.off("SIGINT", stop);
			signals.off("SIGTERM", stop);
			resolveStop();
		},
	});
	worker.start();
	writeStatus(
		`boundless workspace "${opts.name}" serving ${opts.repoPath} via ${opts.url} (Ctrl+C to stop)\n`,
	);

	await stopped;
	worker.stop();
	client.disconnect();
	if (exit === "upgrade") {
		writeStatus(`Daemon upgraded; restarting boundless workspace "${opts.name}".\n`);
	}
	return exit;
}

export interface ReexecWorkspaceOptions {
	/** The worker's own flags (`process.argv.slice(2)`), replayed unchanged. */
	args: readonly string[];
	execPath?: string;
	main?: string;
	env?: Readonly<Record<string, string | undefined>>;
	onExecFailed?: (reason: string) => void;
	/** The #545 handoff (injectable for tests); defaults to {@link reexecBoundless}. */
	reexec?: typeof reexecBoundless;
}

/**
 * Restart a workspace worker onto the installed binary after a daemon upgrade
 * (#807), with the same `--workspace` flags. Goes through the #545 handoff: an
 * in-place exec on POSIX, or the supervisor on Windows and when exec fails, so
 * restarts never stack processes. Resolves to the exit code to exit with.
 */
export function reexecWorkspaceWorker(opts: ReexecWorkspaceOptions): Promise<number> {
	const execPath = opts.execPath ?? process.execPath;
	const main = opts.main ?? Bun.main;
	return (opts.reexec ?? reexecBoundless)({
		threadId: null,
		buildArgv: () => buildReexecArgv(execPath, main, opts.args, null),
		env: opts.env ?? process.env,
		onExecFailed: opts.onExecFailed,
	});
}
