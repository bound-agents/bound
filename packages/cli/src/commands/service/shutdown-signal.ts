// The daemon side of the supervisor contract. `bound start` listens for
// SIGINT/SIGTERM (stop, exit 0) and, only when a supervisor launched it,
// SIGUSR2 (stop, exit RESTART_EXIT_CODE so the supervisor respawns it).

import { existsSync, unlinkSync } from "node:fs";
import { RESTART_EXIT_CODE, SUPERVISED_ENV } from "./exit-codes.js";
import { daemonRestartFile, daemonStopFile } from "./paths.js";

/** Env var the supervisor sets so a Windows daemon knows where its control files live. */
export const DATA_DIR_ENV = "BOUND_DATA_DIR";
const CONTROL_POLL_MS = 200;

type ShutdownSignal = "SIGINT" | "SIGTERM" | "SIGUSR2";

export interface ShutdownSignalDeps {
	env: NodeJS.ProcessEnv;
	platform: NodeJS.Platform;
	on: (signal: ShutdownSignal, fn: () => void) => void;
	off: (signal: ShutdownSignal, fn: () => void) => void;
	/** Called for a signal that lands before {@link ShutdownSignals.attach}: nothing is up to stop yet. */
	exit: (code: number) => void;
	/**
	 * Windows control-file watcher: calls `fn` every `ms`; returns a canceller.
	 * Windows has no SIGUSR2/SIGTERM delivery, so the supervisor and
	 * `bound service restart` drop files in the data dir instead.
	 */
	poll?: (fn: () => void, ms: number) => () => void;
	exists?: (path: string) => boolean;
	unlink?: (path: string) => void;
}

export interface ShutdownSignals {
	/** The signals listened for. */
	readonly signals: readonly ShutdownSignal[];
	/**
	 * Hands over the booted node. The first signal after this runs `stop` once
	 * and resolves with the exit code the process should return. A restart
	 * signal (SIGUSR2 / `daemon.restart`) first awaits `drain` (#530) so
	 * in-flight turns finish; a second signal during the drain aborts the wait,
	 * and SIGINT/SIGTERM never drain.
	 */
	attach(
		stop: () => Promise<void>,
		log: (message: string) => void,
		drain?: (signal: AbortSignal) => Promise<void>,
	): Promise<number>;
	/** Removes every listener. */
	dispose(): void;
}

function processShutdownDeps(): ShutdownSignalDeps {
	return {
		env: process.env,
		platform: process.platform,
		on: (signal, fn) => process.on(signal, fn),
		off: (signal, fn) => process.off(signal, fn),
		exit: (code) => process.exit(code),
		poll: (fn, ms) => {
			const timer = setInterval(fn, ms);
			timer.unref?.();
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
	};
}

const MESSAGES: Record<ShutdownSignal, string> = {
	SIGINT: "Shutting down gracefully...",
	SIGTERM: "Terminating...",
	SIGUSR2:
		"Restart requested; draining in-flight work, then stopping for the supervisor to respawn...",
};

/**
 * Registers the shutdown listeners immediately, so a signal that lands while
 * the node is still booting exits with the right code instead of taking the
 * default action.
 */
export function installShutdownSignals(
	deps: ShutdownSignalDeps = processShutdownDeps(),
): ShutdownSignals {
	const supervised = deps.env[SUPERVISED_ENV] === "1" && deps.platform !== "win32";
	const signals: ShutdownSignal[] = supervised
		? ["SIGINT", "SIGTERM", "SIGUSR2"]
		: ["SIGINT", "SIGTERM"];
	let onSignal: (signal: ShutdownSignal) => void = (signal) =>
		deps.exit(signal === "SIGUSR2" ? RESTART_EXIT_CODE : 0);
	const listeners = signals.map((signal) => {
		const fn = () => onSignal(signal);
		deps.on(signal, fn);
		return [signal, fn] as const;
	});

	let cancelPoll: (() => void) | null = null;
	const dataDir = deps.env[DATA_DIR_ENV];
	if (
		deps.platform === "win32" &&
		deps.env[SUPERVISED_ENV] === "1" &&
		dataDir &&
		deps.poll &&
		deps.exists &&
		deps.unlink
	) {
		const { exists, unlink } = deps;
		const restartFile = daemonRestartFile(dataDir);
		const stopFile = daemonStopFile(dataDir);
		unlink(restartFile);
		unlink(stopFile);
		cancelPoll = deps.poll(() => {
			if (exists(restartFile)) {
				unlink(restartFile);
				onSignal("SIGUSR2");
			} else if (exists(stopFile)) {
				unlink(stopFile);
				onSignal("SIGTERM");
			}
		}, CONTROL_POLL_MS);
	}

	return {
		signals,
		attach(stop, log, drain) {
			return new Promise<number>((resolve) => {
				let stopping = false;
				let code = 0;
				const drainAbort = new AbortController();
				onSignal = (signal) => {
					if (stopping) {
						// A second signal while draining cuts the wait short. SIGINT/SIGTERM
						// turn the restart into a plain stop; a repeated restart keeps it.
						if (!drainAbort.signal.aborted) {
							if (signal !== "SIGUSR2") code = 0;
							log(`\n${MESSAGES[signal]} (skipping drain)`);
							drainAbort.abort();
						}
						return;
					}
					stopping = true;
					log(`\n${MESSAGES[signal]}`);
					code = signal === "SIGUSR2" ? RESTART_EXIT_CODE : 0;
					const drained =
						signal === "SIGUSR2" && drain
							? drain(drainAbort.signal).catch((error: unknown) => {
									log(`Drain failed: ${error instanceof Error ? error.message : String(error)}`);
								})
							: Promise.resolve();
					void drained
						.then(() => {
							// Later signals no longer have a drain to cut short.
							drainAbort.abort();
							return stop();
						})
						.then(
							() => resolve(code),
							(error: unknown) => {
								log(`Shutdown failed: ${error instanceof Error ? error.message : String(error)}`);
								resolve(1);
							},
						);
				};
			});
		},
		dispose() {
			for (const [signal, fn] of listeners) deps.off(signal, fn);
			cancelPoll?.();
			cancelPoll = null;
		},
	};
}
