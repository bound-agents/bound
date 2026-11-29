import { dirname, join, resolve } from "node:path";
import { resolveDataDir } from "../../lib/db.js";

/** Every path the service commands touch, derived from one config dir. */
export interface ServicePaths {
	/** Absolute config directory. */
	configDir: string;
	/** `resolveDataDir(configDir)`. */
	dataDir: string;
	/** `dirname(configDir)`: the daemon's cwd, so `logs/` lands beside `config/` and `data/`. */
	workDir: string;
	/** Binary that runs `start` (and, in a unit, `supervise`). */
	execPath: string;
	/** Entry script passed before `start` when running from source; null for a compiled binary. */
	scriptPath: string | null;
	envFile: string;
	stateFile: string;
	pidFile: string;
	serviceLog: string;
}

/** True when `main` is the entry of a `bun build --compile` binary. */
export function isCompiledBinary(main: string = Bun.main): boolean {
	return main.startsWith("/$bunfs/") || main.startsWith("B:/~BUN/");
}

export function resolveServicePaths(
	configDir: string,
	execPath: string = process.execPath,
	main: string = Bun.main,
): ServicePaths {
	const absConfig = resolve(configDir);
	const dataDir = resolveDataDir(absConfig);
	return {
		configDir: absConfig,
		dataDir,
		workDir: dirname(absConfig),
		execPath,
		scriptPath: isCompiledBinary(main) ? null : main,
		envFile: join(dataDir, "service.env"),
		stateFile: join(dataDir, "supervisor.json"),
		pidFile: join(dataDir, "bound.pid"),
		serviceLog: join(dataDir, "service.log"),
	};
}
