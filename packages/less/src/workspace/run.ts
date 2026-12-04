import { existsSync, statSync } from "node:fs";
import { basename, resolve } from "node:path";
import { BoundClient } from "@bound/client";
import { parseDurationMs } from "@bound/shared";
import type { AppLogger } from "../logging";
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
}

/**
 * Entry point for `boundless --workspace <repo>`. Connects to the daemon,
 * serves the workspace until SIGINT/SIGTERM, then stops the worker and drops
 * the WebSocket so the daemon reaps the session and fails any pending call
 * with the existing lost-session result.
 */
export async function runWorkspaceWorker(opts: RunWorkspaceWorkerOptions): Promise<void> {
	const writeStatus = opts.writeStatus ?? ((text: string) => process.stderr.write(text));
	const signals = opts.signals ?? process;
	const client = new BoundClient(opts.url);
	await client.connect();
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
	});
	worker.start();
	writeStatus(
		`boundless workspace "${opts.name}" serving ${opts.repoPath} via ${opts.url} (Ctrl+C to stop)\n`,
	);

	await new Promise<void>((resolveStop) => {
		const stop = (signal: NodeJS.Signals) => {
			signals.off("SIGINT", stop);
			signals.off("SIGTERM", stop);
			opts.logger.info("workspace_worker_stopping", { workspace: opts.name, signal });
			resolveStop();
		};
		signals.once("SIGINT", stop);
		signals.once("SIGTERM", stop);
	});
	worker.stop();
	client.disconnect();
}
