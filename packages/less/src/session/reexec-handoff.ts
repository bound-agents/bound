// Daemon-upgrade re-exec without ancestor stacking (#545).
//
// POSIX: exec the new image in place (same PID, nothing left behind).
// Windows, or when exec fails: the process becomes a supervisor, lazily, on
// its first restart. It spawns the new boundless with BOUNDLESS_REEXEC_FILE
// and BOUNDLESS_REEXEC_TOKEN set. A supervised child that needs to restart
// writes `{ token, threadId }` to that file and exits instead of spawning, and
// the supervisor starts the next child itself. Every hop therefore stays one
// level below the same supervisor.

import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execInPlace as defaultExecInPlace, type ExecInPlace } from "./exec-in-place";

export const REEXEC_FILE_ENV = "BOUNDLESS_REEXEC_FILE";
export const REEXEC_TOKEN_ENV = "BOUNDLESS_REEXEC_TOKEN";

type Env = Record<string, string | undefined>;

export interface SupervisorHandoff {
	file: string;
	token: string;
}

/** The handoff channel a supervisor gave this process, or null when unsupervised. */
export function readSupervisorHandoff(env: Readonly<Env>): SupervisorHandoff | null {
	const file = env[REEXEC_FILE_ENV];
	const token = env[REEXEC_TOKEN_ENV];
	if (!file || !token) return null;
	return { file, token };
}

/**
 * Child side: ask the supervisor to restart onto `threadId` (null: a draft
 * session that relaunches without `--attach`, #541). Atomic (temp + rename).
 */
function writeReexecHandoff(handoff: SupervisorHandoff, threadId: string | null): void {
	const temp = `${handoff.file}.${process.pid}.tmp`;
	writeFileSync(temp, JSON.stringify({ token: handoff.token, threadId }));
	renameSync(temp, handoff.file);
}

/** A restart request read from the handoff file; `threadId: null` restarts a draft session. */
export interface ReexecRequest {
	threadId: string | null;
}

/**
 * Supervisor side: consume the handoff file. Returns the restart request, or
 * null when there is no file, it is malformed, or its token does not match.
 * The file is removed in every case.
 */
export function takeReexecHandoff(file: string, token: string): ReexecRequest | null {
	let raw: string;
	try {
		raw = readFileSync(file, "utf8");
	} catch {
		return null;
	}
	rmSync(file, { force: true });
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return null;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
	const record = parsed as { token?: unknown; threadId?: unknown };
	if (record.token !== token) return null;
	if (record.threadId === null) return { threadId: null };
	if (typeof record.threadId !== "string" || record.threadId.length === 0) return null;
	return { threadId: record.threadId };
}

/** Runs one child to completion and resolves to its exit code. */
export type SupervisorSpawn = (argv: string[], env: Env) => Promise<number>;

export interface SupervisorOptions {
	initialThreadId: string | null;
	buildArgv: (threadId: string | null) => string[];
	env: Readonly<Env>;
	spawn?: SupervisorSpawn;
}

/**
 * Spawn children until one exits without asking for a restart, and return
 * that child's exit code. The handoff directory is removed on the way out.
 */
export async function runReexecSupervisor(options: SupervisorOptions): Promise<number> {
	const { buildArgv, env, spawn = spawnInheritingStdio } = options;
	const dir = mkdtempSync(join(tmpdir(), "boundless-reexec-"));
	const file = join(dir, "handoff.json");
	const token = randomUUID();
	const childEnv: Env = { ...env, [REEXEC_FILE_ENV]: file, [REEXEC_TOKEN_ENV]: token };
	try {
		let threadId = options.initialThreadId;
		for (;;) {
			rmSync(file, { force: true });
			const code = await spawn(buildArgv(threadId), childEnv);
			const next = takeReexecHandoff(file, token);
			if (next === null) return code;
			threadId = next.threadId;
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/**
 * Default supervisor spawn: the child owns the terminal. Ctrl-C reaches the
 * whole foreground group, so the supervisor ignores SIGINT and leaves it to the
 * child; SIGTERM and SIGHUP are forwarded.
 */
async function spawnInheritingStdio(argv: string[], env: Env): Promise<number> {
	const child = Bun.spawn({ cmd: argv, env, stdio: ["inherit", "inherit", "inherit"] });
	const ignore = () => {};
	const forward = (signal: NodeJS.Signals) => () => {
		try {
			child.kill(signal);
		} catch {
			// The child already exited.
		}
	};
	const onTerm = forward("SIGTERM");
	const onHup = forward("SIGHUP");
	process.on("SIGINT", ignore);
	process.on("SIGTERM", onTerm);
	if (process.platform !== "win32") process.on("SIGHUP", onHup);
	try {
		return await child.exited;
	} finally {
		process.off("SIGINT", ignore);
		process.off("SIGTERM", onTerm);
		process.off("SIGHUP", onHup);
	}
}

export interface ReexecOptions {
	/** The thread to restart onto; null relaunches a draft session without `--attach`. */
	threadId: string | null;
	buildArgv: (threadId: string | null) => string[];
	env: Readonly<Env>;
	platform?: NodeJS.Platform;
	execInPlace?: ExecInPlace;
	runSupervisor?: (options: SupervisorOptions) => Promise<number>;
	onExecFailed?: (reason: string) => void;
}

/** The stderr line boundless writes when in-place exec fails and it falls back (#565). */
export function execFailedMessage(reason: string): string {
	return `boundless: in-place re-exec failed (${reason}); falling back to the supervisor.\n`;
}

/**
 * Restart boundless onto `threadId` (or as a draft session when null) after
 * cleanup. Resolves to the exit code this process should exit with; on a
 * successful POSIX exec it never resolves.
 */
export async function reexecBoundless(options: ReexecOptions): Promise<number> {
	const {
		threadId,
		buildArgv,
		env,
		platform = process.platform,
		execInPlace = defaultExecInPlace,
		runSupervisor = runReexecSupervisor,
		onExecFailed,
	} = options;

	const handoff = readSupervisorHandoff(env);
	if (handoff !== null) {
		try {
			writeReexecHandoff(handoff, threadId);
			return 0;
		} catch {
			// The supervisor's channel is gone; supervise from here instead.
		}
	}
	const ownEnv: Env = { ...env };
	delete ownEnv[REEXEC_FILE_ENV];
	delete ownEnv[REEXEC_TOKEN_ENV];

	if (platform !== "win32") {
		const result = execInPlace(buildArgv(threadId), ownEnv);
		onExecFailed?.(result.reason);
	}
	return runSupervisor({ initialThreadId: threadId, buildArgv, env: ownEnv });
}
