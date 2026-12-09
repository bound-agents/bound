// `bound service restart`: ask a supervised daemon to restart in place. The
// daemon handles SIGUSR2 by stopping gracefully and exiting with
// RESTART_EXIT_CODE; the supervisor respawns it and bumps restartCount.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { loadConfigWithPrecedence } from "@bound/core";
import { DEFAULT_DRAIN_TIMEOUT_MS, serviceConfigSchema } from "@bound/shared";
import { type CliIO, defaultCliIO } from "../../lib/cli-app.js";
import { isPidAlive } from "../../lib/pid.js";
import { daemonRestartFile, type ServicePaths } from "./paths.js";
import { readSupervisorState } from "./supervisor-state.js";

export interface ServiceRestartArgs {
	readonly paths: Pick<ServicePaths, "pidFile" | "stateFile" | "dataDir">;
	/** Wait for the supervisor to report the respawn. */
	readonly wait: boolean;
}

export interface ServiceRestartDeps {
	kill: (pid: number, signal: NodeJS.Signals | 0) => void;
	platform: NodeJS.Platform;
	sleep: (ms: number) => Promise<void>;
	now: () => number;
	io: CliIO;
	pollIntervalMs: number;
	timeoutMs: number;
	/** Windows: asks the daemon to restart via its control file (no SIGUSR2). */
	triggerRestart: (dataDir: string, pid: number) => void;
}

/** Time past the drain for the old daemon's teardown and the supervisor's respawn. */
export const RESPAWN_MARGIN_MS = 60_000;

/**
 * How long a restart waits for the supervisor to report the respawn: the
 * graceful drain (#530) can hold the old daemon for up to `drainTimeoutMs`,
 * then teardown and respawn take up to {@link RESPAWN_MARGIN_MS} more.
 */
export function restartWaitMs(drainTimeoutMs: number): number {
	return drainTimeoutMs + RESPAWN_MARGIN_MS;
}

/** {@link restartWaitMs} for the daemon configured in `configDir` (`service.drain_timeout_ms`). */
export async function loadRestartWaitMs(configDir: string): Promise<number> {
	let drainTimeoutMs = DEFAULT_DRAIN_TIMEOUT_MS;
	try {
		const service = await loadConfigWithPrecedence(configDir, "service", serviceConfigSchema);
		if (service.ok) drainTimeoutMs = service.value.drain_timeout_ms;
	} catch {
		// An unreadable config leaves the daemon on the default drain too.
	}
	return restartWaitMs(drainTimeoutMs);
}

function isAlive(kill: ServiceRestartDeps["kill"], pid: number): boolean {
	return isPidAlive(pid, kill);
}

function readPid(pidFile: string): number | null {
	if (!existsSync(pidFile)) return null;
	const pid = Number.parseInt(readFileSync(pidFile, "utf-8").trim(), 10);
	return Number.isInteger(pid) && pid > 0 ? pid : null;
}

export async function runServiceRestart(
	args: ServiceRestartArgs,
	overrides: Partial<ServiceRestartDeps> = {},
): Promise<number> {
	const deps: ServiceRestartDeps = {
		kill: process.kill.bind(process),
		platform: process.platform,
		sleep: Bun.sleep,
		now: Date.now,
		io: defaultCliIO(),
		pollIntervalMs: 250,
		timeoutMs: restartWaitMs(DEFAULT_DRAIN_TIMEOUT_MS),
		triggerRestart: (dataDir, pid) => writeFileSync(daemonRestartFile(dataDir), String(pid)),
		...overrides,
	};
	const { pidFile, stateFile } = args.paths;

	const pid = readPid(pidFile);
	if (pid === null) {
		deps.io.error(`bound is not running: no daemon PID in ${pidFile}`);
		return 1;
	}
	if (!isAlive(deps.kill, pid)) {
		deps.io.error(`bound is not running: PID ${pid} from ${pidFile} is not alive`);
		return 1;
	}
	const before = readSupervisorState(stateFile);
	if (!before || before.childPid !== pid || !isAlive(deps.kill, before.supervisorPid)) {
		deps.io.error(
			"daemon is not running under `bound supervise`; use `bound service install`, or restart `bound start` by hand",
		);
		return 1;
	}

	if (deps.platform === "win32") deps.triggerRestart(args.paths.dataDir, pid);
	else deps.kill(pid, "SIGUSR2");
	deps.io.log(`Restart requested (daemon pid ${pid}).`);
	if (!args.wait) return 0;

	const deadline = deps.now() + deps.timeoutMs;
	while (deps.now() < deadline) {
		await deps.sleep(deps.pollIntervalMs);
		const current = readSupervisorState(stateFile);
		if (current && current.restartCount > before.restartCount && current.childPid !== null) {
			deps.io.log(`Daemon restarted (pid ${current.childPid}).`);
			return 0;
		}
		const kind = current?.lastEvent.kind;
		if (kind === "crash" || kind === "stop" || kind === "restart-storm") {
			deps.io.error(`supervisor reported "${kind}" instead of a restart`);
			return 1;
		}
	}
	deps.io.error(`timed out after ${deps.timeoutMs}ms waiting for the daemon to restart`);
	return 1;
}
