// The daemon side of the supervisor contract. `bound start` listens for
// SIGINT/SIGTERM (stop, exit 0) and, only when a supervisor launched it,
// SIGUSR2 (stop, exit RESTART_EXIT_CODE so the supervisor respawns it).

import { RESTART_EXIT_CODE, SUPERVISED_ENV } from "./exit-codes.js";

type ShutdownSignal = "SIGINT" | "SIGTERM" | "SIGUSR2";

export interface ShutdownSignalDeps {
	env: NodeJS.ProcessEnv;
	platform: NodeJS.Platform;
	on: (signal: ShutdownSignal, fn: () => void) => void;
	off: (signal: ShutdownSignal, fn: () => void) => void;
	/** Called for a signal that lands before {@link ShutdownSignals.attach}: nothing is up to stop yet. */
	exit: (code: number) => void;
}

export interface ShutdownSignals {
	/** The signals listened for. */
	readonly signals: readonly ShutdownSignal[];
	/**
	 * Hands over the booted node. The first signal after this runs `stop` once
	 * and resolves with the exit code the process should return.
	 */
	attach(stop: () => Promise<void>, log: (message: string) => void): Promise<number>;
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
	};
}

const MESSAGES: Record<ShutdownSignal, string> = {
	SIGINT: "Shutting down gracefully...",
	SIGTERM: "Terminating...",
	SIGUSR2: "Restart requested; stopping for the supervisor to respawn...",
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

	return {
		signals,
		attach(stop, log) {
			return new Promise<number>((resolve) => {
				let stopping = false;
				onSignal = (signal) => {
					if (stopping) return;
					stopping = true;
					log(`\n${MESSAGES[signal]}`);
					const code = signal === "SIGUSR2" ? RESTART_EXIT_CODE : 0;
					stop().then(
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
		},
	};
}
