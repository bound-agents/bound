// `bound supervise`: the process a service unit runs. It spawns
// `bound start` as a child and respawns it whenever the child exits with
// RESTART_EXIT_CODE, so the daemon can restart itself without the service
// manager seeing a failure. Any other exit is passed up for the manager's
// on-failure policy to act on.
//
// It also re-execs itself (#751): when `<data_dir>/supervisor.reexec` appears
// (`bound service upgrade` writes it after swapping binaries), it drains the
// daemon, waits for it to exit, and replaces itself with the installed binary.
// On POSIX that is an execve() with its own argv: the pid stays the same, so
// launchd and systemd keep tracking the same process. Windows has no execve
// (#764): the supervisor exits with SUPERVISOR_RELAUNCH_EXIT_CODE and
// bound-service.exe starts the installed binary again in the same service
// process and job, so a detached rollout child survives. Either way
// supervisor-side code reaches the host with the rollout instead of waiting for
// an out-of-band service restart.

import { existsSync, unlinkSync, writeFileSync } from "node:fs";
import { constants } from "node:os";
import { posix, win32 } from "node:path";
import type { Result } from "@bound/shared";
import { type CliIO, defaultCliIO } from "../../lib/cli-app.js";
import { readServiceEnvFile } from "./env-file.js";
import {
	RESTART_EXIT_CODE,
	SERVICE_RELAUNCH_ENV,
	SUPERVISED_ENV,
	SUPERVISOR_RELAUNCH_EXIT_CODE,
} from "./exit-codes.js";
import {
	daemonRestartFile,
	daemonStopFile,
	type ServicePaths,
	supervisorReexecFile,
	supervisorStopFile,
} from "./paths.js";
import { DATA_DIR_ENV } from "./shutdown-signal.js";
import {
	resolveCommitHash,
	type SupervisorCapability,
	type SupervisorEventKind,
	type SupervisorState,
	supervisorCan,
	writeSupervisorState,
} from "./supervisor-state.js";
import { reconcileInterruptedSwap } from "./upgrade.js";

export interface ChildHandle {
	pid: number;
	/** Resolves with the exit code (128 + signo when killed by a signal). */
	exited: Promise<number>;
	/** Name of the signal that killed the child, read after `exited` settles. */
	readonly signalCode: string | null;
	kill(signal?: NodeJS.Signals): void;
}

export type SupervisorSignal = "SIGTERM" | "SIGINT" | "SIGHUP";

export interface SupervisorDeps {
	spawn: (argv: string[], env: Record<string, string>, cwd: string) => ChildHandle;
	now: () => Date;
	/** Registers `fn` for `sig`; returns the unregister function. */
	onSignal: (sig: SupervisorSignal, fn: () => void) => () => void;
	io: CliIO;
	/** Environment the service manager gave the supervisor. */
	processEnv: NodeJS.ProcessEnv;
	/** Commit hash recorded in supervisor.json. */
	commit: () => Promise<string>;
	/** Grace between forwarding SIGTERM and sending SIGKILL. */
	stopGraceMs: number;
	platform: NodeJS.Platform;
	/** Windows control-file watcher; returns a canceller. */
	poll: (fn: () => void, ms: number) => () => void;
	exists: (path: string) => boolean;
	unlink: (path: string) => void;
	writeFile: (path: string, text: string) => void;
	/**
	 * Finishes a multi-binary swap that a `bound service upgrade` left half done
	 * (#617, #635); resolves with the restored paths.
	 */
	reconcileSwap: (binDir: string, platform: NodeJS.Platform) => Result<string[], string>;
	/**
	 * Replaces this process with `file` (#751). Never returns on success; a
	 * throw is a failed exec, after which the supervisor keeps running. A test
	 * double that returns normally ends the run with 0.
	 */
	execve: (file: string, argv: string[], env: Record<string, string>) => void;
}

/** More than this many restart exits inside {@link STORM_WINDOW_MS} ends the run. */
const STORM_LIMIT = 5;
const STORM_WINDOW_MS = 60_000;
const STOP_GRACE_MS = 30_000;

/** Bun reports a killing signal as a name or, on some platforms, its number. */
function signalName(signal: string | number | null): string | null {
	if (typeof signal !== "number") return signal;
	const entry = Object.entries(constants.signals).find(([, signo]) => signo === signal);
	return entry ? entry[0] : String(signal);
}

function spawnWithBun(argv: string[], env: Record<string, string>, cwd: string): ChildHandle {
	const proc = Bun.spawn({ cmd: argv, env, cwd, stdio: ["inherit", "inherit", "inherit"] });
	return {
		pid: proc.pid,
		exited: proc.exited,
		get signalCode() {
			return signalName(proc.signalCode);
		},
		kill: (signal) => proc.kill(signal),
	};
}

function onProcessSignal(sig: SupervisorSignal, fn: () => void): () => void {
	process.on(sig, fn);
	return () => process.off(sig, fn);
}

/** The code a supervisor reports for a child killed by `signal`. */
export function signalExitCode(signal: string): number {
	const signo = constants.signals[signal as keyof typeof constants.signals];
	return typeof signo === "number" ? 128 + signo : 1;
}

/** `[execPath, (script,) "start", "--config-dir", configDir]`. */
export function daemonArgv(paths: ServicePaths): string[] {
	return [
		paths.execPath,
		...(paths.scriptPath ? [paths.scriptPath] : []),
		"start",
		"--config-dir",
		paths.configDir,
	];
}

/** `[execPath, (script,) "supervise", "--config-dir", configDir]`: what a re-exec runs (#751). */
export function supervisorArgv(paths: ServicePaths): string[] {
	return [
		paths.execPath,
		...(paths.scriptPath ? [paths.scriptPath] : []),
		"supervise",
		"--config-dir",
		paths.configDir,
	];
}

/**
 * What this supervisor advertises in supervisor.json (#751). A Windows
 * supervisor can only be replaced by the helper relaunching it (#764), so it
 * advertises `reexec` only when bound-service.exe set {@link SERVICE_RELAUNCH_ENV}.
 */
export function supervisorCapabilities(
	platform: NodeJS.Platform,
	env: NodeJS.ProcessEnv = {},
): SupervisorCapability[] {
	if (platform === "win32" && env[SERVICE_RELAUNCH_ENV] !== "1") return ["env-reread"];
	return ["env-reread", "reexec"];
}

/**
 * Restores the previous binary set when a `bound service upgrade` stopped
 * mid-swap (#635), so the daemon never starts from a mix of old and new
 * binaries. A failure is logged and boot continues: the supervisor is the
 * service's only process, and refusing to start would leave it down.
 */
function reconcileBeforeSpawn(
	paths: ServicePaths,
	deps: SupervisorDeps,
	log: (message: string) => void,
): void {
	const binDir = (deps.platform === "win32" ? win32 : posix).dirname(paths.execPath);
	let reconciled: Result<string[], string>;
	try {
		reconciled = deps.reconcileSwap(binDir, deps.platform);
	} catch (error) {
		log(
			`checking for an interrupted upgrade failed: ${error instanceof Error ? error.message : error}`,
		);
		return;
	}
	if (!reconciled.ok) {
		log(`warning: ${reconciled.error}; starting the daemon anyway`);
		return;
	}
	if (reconciled.value.length > 0) {
		log(`recovered an interrupted upgrade: restored ${reconciled.value.join(", ")} from .prev`);
	}
}

function definedEnv(env: NodeJS.ProcessEnv): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [key, value] of Object.entries(env)) {
		if (value !== undefined) out[key] = value;
	}
	return out;
}

export async function runSupervisor(
	paths: ServicePaths,
	overrides: Partial<SupervisorDeps> = {},
): Promise<number> {
	const deps: SupervisorDeps = {
		spawn: spawnWithBun,
		now: () => new Date(),
		onSignal: onProcessSignal,
		io: defaultCliIO(),
		processEnv: process.env,
		commit: resolveCommitHash,
		stopGraceMs: STOP_GRACE_MS,
		platform: process.platform,
		poll: (fn, ms) => {
			const timer = setInterval(fn, ms);
			return () => clearInterval(timer);
		},
		exists: existsSync,
		unlink: (path) => {
			try {
				unlinkSync(path);
			} catch {
				// Already gone.
			}
		},
		writeFile: (path, text) => writeFileSync(path, text),
		reconcileSwap: (binDir, platform) => reconcileInterruptedSwap(binDir, platform),
		execve: (file, argv, env) => {
			if (typeof process.execve !== "function") {
				throw new Error("process.execve is not available in this runtime");
			}
			process.execve(file, argv, env);
		},
		...overrides,
	};
	const log = (message: string) => deps.io.error(`[supervise] ${message}`);

	const serviceEnv = readServiceEnvFile(paths.envFile);
	if (!serviceEnv.ok) {
		log(serviceEnv.error);
		return 1;
	}
	reconcileBeforeSpawn(paths, deps, log);
	const childEnv = (fileEnv: ReadonlyMap<string, string>): Record<string, string> => ({
		...definedEnv(deps.processEnv),
		...Object.fromEntries(fileEnv),
		[SUPERVISED_ENV]: "1",
		[DATA_DIR_ENV]: paths.dataDir,
	});
	let env = childEnv(serviceEnv.value);

	const state: SupervisorState = {
		supervisorPid: process.pid,
		childPid: null,
		binary: paths.execPath,
		commit: await deps.commit(),
		startedAt: deps.now().toISOString(),
		restartCount: 0,
		lastEvent: { kind: "start", at: deps.now().toISOString(), exitCode: null, signal: null },
		capabilities: supervisorCapabilities(deps.platform, deps.processEnv),
	};
	// #754: one start-up line so the `logs` tool can confirm which supervisor runs.
	log(
		`supervisor started (pid ${state.supervisorPid}, commit ${state.commit}, capabilities ${(state.capabilities ?? []).join(",") || "none"})`,
	);
	const record = (kind: SupervisorEventKind, exitCode: number | null, signal: string | null) => {
		state.lastEvent = { kind, at: deps.now().toISOString(), exitCode, signal };
		writeSupervisorState(paths.stateFile, state);
	};

	let child: ChildHandle | null = null;
	let stopping = false;
	let reexecRequested = false;
	let killTimer: ReturnType<typeof setTimeout> | null = null;
	const stop = () => {
		if (stopping) return;
		stopping = true;
		// Signals arrive between event-loop turns, and the loop below never
		// awaits without a live child, so `child` is set here.
		const target = child as ChildHandle;
		if (deps.platform === "win32") {
			// No SIGTERM on Windows: ask `bound start` to stop through its control file.
			log("stop requested; asking the daemon to stop");
			try {
				deps.writeFile(daemonStopFile(paths.dataDir), String(target.pid));
			} catch (error) {
				log(
					`writing the daemon stop file failed: ${error instanceof Error ? error.message : error}`,
				);
				target.kill();
			}
		} else {
			log("stop requested; forwarding SIGTERM to the daemon");
			target.kill("SIGTERM");
		}
		killTimer = setTimeout(() => {
			log(`daemon still running after ${deps.stopGraceMs}ms; killing it`);
			target.kill("SIGKILL");
		}, deps.stopGraceMs);
	};
	const unregister = [
		deps.onSignal("SIGTERM", stop),
		deps.onSignal("SIGINT", stop),
		deps.onSignal("SIGHUP", () => {
			log("forwarding SIGHUP to the daemon");
			child?.kill("SIGHUP");
		}),
	];
	// #751/#764: a re-exec request drains the daemon (the same drained restart
	// `bound service restart` asks for); the loop below replaces the supervisor
	// once it exits. Only a supervisor that advertises `reexec` acts on it.
	const canReexec = supervisorCan(state, "reexec");
	const reexecFile = supervisorReexecFile(paths.dataDir);
	const checkReexec = () => {
		if (!canReexec || !child || !deps.exists(reexecFile)) return;
		deps.unlink(reexecFile);
		if (stopping || reexecRequested) return;
		reexecRequested = true;
		log("re-exec requested; draining the daemon before replacing the supervisor");
		const target = child;
		if (deps.platform !== "win32") {
			target.kill("SIGUSR2");
			return;
		}
		try {
			deps.writeFile(daemonRestartFile(paths.dataDir), String(target.pid));
		} catch (error) {
			log(
				`writing the daemon restart file failed: ${error instanceof Error ? error.message : error}; stopping the daemon instead`,
			);
			target.kill();
		}
	};
	if (canReexec) deps.unlink(reexecFile);
	if (deps.platform === "win32") {
		const stopFile = supervisorStopFile(paths.dataDir);
		deps.unlink(stopFile);
		unregister.push(
			deps.poll(() => {
				if (deps.exists(stopFile)) {
					deps.unlink(stopFile);
					if (child) stop();
					return;
				}
				checkReexec();
			}, 200),
		);
	} else {
		unregister.push(deps.poll(checkReexec, 200));
	}

	const restartTimes: number[] = [];
	const argv = daemonArgv(paths);
	try {
		for (;;) {
			try {
				child = deps.spawn(argv, env, paths.workDir);
			} catch (error) {
				log(`failed to spawn ${argv.join(" ")}: ${error instanceof Error ? error.message : error}`);
				state.childPid = null;
				record("crash", null, null);
				return 1;
			}
			state.childPid = child.pid;
			const kind = state.restartCount === 0 ? "start" : "restart";
			record(kind, kind === "restart" ? RESTART_EXIT_CODE : null, null);
			log(`daemon ${kind === "start" ? "started" : "restarted"} (pid ${child.pid})`);

			const code = await child.exited;
			const signal = child.signalCode;
			child = null;
			state.childPid = null;

			if (stopping) {
				record("stop", code, signal);
				log("daemon stopped");
				return 0;
			}
			if (reexecRequested) {
				reexecRequested = false;
				if (deps.platform === "win32") {
					// #764: bound-service.exe starts the installed binary again in this job.
					log(
						`daemon exited with ${signal ?? `code ${code}`}; exiting with ${SUPERVISOR_RELAUNCH_EXIT_CODE} so bound-service.exe relaunches ${paths.execPath}`,
					);
					return SUPERVISOR_RELAUNCH_EXIT_CODE;
				}
				const next = supervisorArgv(paths);
				log(`daemon exited with ${signal ?? `code ${code}`}; re-executing ${next.join(" ")}`);
				try {
					deps.execve(paths.execPath, next, definedEnv(deps.processEnv));
					return 0;
				} catch (error) {
					// The old image is still running: respawn the daemon as for a restart.
					log(
						`re-exec failed: ${error instanceof Error ? error.message : error}; respawning the daemon under the running supervisor`,
					);
					state.restartCount += 1;
					const reread = readServiceEnvFile(paths.envFile);
					if (reread.ok) env = childEnv(reread.value);
					continue;
				}
			}
			if (signal === null && code === RESTART_EXIT_CODE) {
				const nowMs = deps.now().getTime();
				restartTimes.push(nowMs);
				while (restartTimes.length > 0 && nowMs - (restartTimes[0] ?? nowMs) > STORM_WINDOW_MS) {
					restartTimes.shift();
				}
				if (restartTimes.length > STORM_LIMIT) {
					record("restart-storm", code, null);
					log(
						`daemon requested more than ${STORM_LIMIT} restarts within ${STORM_WINDOW_MS / 1000}s; giving up`,
					);
					return 1;
				}
				state.restartCount += 1;
				log("daemon requested a restart");
				// The daemon may have changed service.env before asking (#654), so the
				// respawn reads it again. An unreadable file keeps the last good env.
				const reread = readServiceEnvFile(paths.envFile);
				if (reread.ok) {
					env = childEnv(reread.value);
				} else {
					log(`${reread.error}; restarting with the previous environment`);
				}
				continue;
			}
			if (signal === null && code === 0) {
				record("stop", 0, null);
				log("daemon exited cleanly");
				return 0;
			}
			const exitCode = signal !== null ? signalExitCode(signal) : code === 0 ? 1 : code;
			record("crash", code, signal);
			log(`daemon exited with ${signal ?? `code ${code}`}`);
			return exitCode;
		}
	} finally {
		if (killTimer) clearTimeout(killTimer);
		for (const off of unregister) off();
	}
}
