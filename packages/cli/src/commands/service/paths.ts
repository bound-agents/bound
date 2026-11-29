import { posix, win32 } from "node:path";

/** Every path the service commands touch, derived from one config dir. */
export interface ServicePaths {
	/** Absolute config directory. */
	configDir: string;
	/** `<dirname(configDir)>/data`, the same layout as `resolveDataDir(configDir)`. */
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

/**
 * `platform` picks the path flavor (`path.win32` on win32, `path.posix`
 * elsewhere). It defaults to the host, which is what every runtime caller
 * wants; tests pass it to derive another OS's paths on any runner.
 */
export function resolveServicePaths(
	configDir: string,
	execPath: string = process.execPath,
	main: string = Bun.main,
	platform: NodeJS.Platform = process.platform,
): ServicePaths {
	const path = platform === "win32" ? win32 : posix;
	const absConfig = path.resolve(configDir);
	const workDir = path.dirname(absConfig);
	const dataDir = path.join(workDir, "data");
	return {
		configDir: absConfig,
		dataDir,
		workDir,
		execPath,
		scriptPath: isCompiledBinary(main) ? null : main,
		envFile: path.join(dataDir, "service.env"),
		stateFile: path.join(dataDir, "supervisor.json"),
		pidFile: path.join(dataDir, "bound.pid"),
		serviceLog: path.join(dataDir, "service.log"),
	};
}
