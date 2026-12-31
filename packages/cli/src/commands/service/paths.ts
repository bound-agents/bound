import { statSync } from "node:fs";
import { posix, win32 } from "node:path";
import { compareSemver, isDevVersion } from "@bound/shared";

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

/** What a bound binary's `--version` reports (#776). */
export interface BinaryVersion {
	version: string;
	commit: string;
	/** `built <time>` from the version line; absent when the line has none. */
	buildTime?: string;
}

/** `{ version, commit, buildTime }` from a `bound X (<commit>, built <time>)` line, or null. */
export function parseBinaryVersion(line: string): BinaryVersion | null {
	const match = /^bound (\S+) \(([^,\s)]+)(?:, built ([^)]+))?\)/.exec(line.trim());
	if (!match?.[1] || !match[2]) return null;
	return {
		version: match[1],
		commit: match[2],
		...(match[3] ? { buildTime: match[3].trim() } : {}),
	};
}

/** `bound 0.0.316 (a4fa2ef, built <time>)`, or `an unknown version` when the probe failed. */
export function describeBinaryVersion(v: BinaryVersion | null): string {
	if (!v) return "an unknown version";
	return v.buildTime
		? `bound ${v.version} (${v.commit}, built ${v.buildTime})`
		: `bound ${v.version} (${v.commit})`;
}

function buildTimeMs(v: BinaryVersion): number | null {
	if (!v.buildTime) return null;
	const ms = Date.parse(v.buildTime);
	return Number.isNaN(ms) ? null : ms;
}

/**
 * Why `incoming` is an older build than `existing` (#776), or null when it is
 * not. Two releases compare by version. Otherwise (a `dev` build on either
 * side, e.g. `just install` output) the build timestamps decide, so a dev
 * build from current main replaces a release and a stale one does not. When
 * neither applies, a non-release build is refused over a release, since its
 * age is unknown. The same commit is never a downgrade.
 */
export function binaryDowngrade(
	existing: BinaryVersion | null,
	incoming: BinaryVersion | null,
): string | null {
	if (existing === null || incoming === null) return null;
	if (existing.commit === incoming.commit && !isDevVersion(existing.commit)) return null;
	const cmp = compareSemver(incoming.version, existing.version);
	if (cmp !== null) {
		return cmp < 0 ? `release ${incoming.version} is older than ${existing.version}` : null;
	}
	const inMs = buildTimeMs(incoming);
	const exMs = buildTimeMs(existing);
	if (inMs !== null && exMs !== null) {
		return inMs < exMs ? `built ${incoming.buildTime}, before ${existing.buildTime}` : null;
	}
	if (compareSemver(existing.version, existing.version) !== null) {
		return `${isDevVersion(incoming.version) ? "a dev build" : "a non-release build"} with no build time, over release ${existing.version}`;
	}
	return null;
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

function joinFor(dataDir: string, name: string): string {
	return (/^[A-Za-z]:[\\/]|^\\\\/.test(dataDir) ? win32 : posix).join(dataDir, name);
}

/**
 * Canonical Windows binary directory. SCM runs `bound.exe` from here and
 * grants `NT SERVICE\Bound` Modify on it, so upgrades can stage and swap
 * binaries without write access to a shared user bin directory (#665).
 * Service install copies binaries here only when invoked from elsewhere.
 */
export function serviceBinDir(dataDir: string): string {
	return joinFor(dataDir, "bin");
}

/** `<serviceBinDir>\<name>.exe`, e.g. the `bound.exe` the SCM service runs. */
export function serviceBinary(dataDir: string, name: string): string {
	return joinFor(serviceBinDir(dataDir), `${name}.exe`);
}

/**
 * True when two Windows paths name one file. Windows reports `process.execPath`
 * with junctions resolved, so a binary launched as `C:\bound\data\bin\bound.exe`
 * can report another spelling of the same file. Paths that differ as text are
 * compared by volume and file id, plus size and modification time because ReFS
 * does not guarantee unique 64-bit ids. A missing file, or a filesystem without
 * file ids, never matches that way.
 */
export function sameWin32File(a: string, b: string): boolean {
	if (win32.normalize(a).toLowerCase() === win32.normalize(b).toLowerCase()) return true;
	try {
		const left = statSync(a, { bigint: true });
		const right = statSync(b, { bigint: true });
		return (
			left.ino !== 0n &&
			left.ino === right.ino &&
			left.dev === right.dev &&
			left.size === right.size &&
			left.mtimeNs === right.mtimeNs
		);
	} catch {
		return false;
	}
}

/** Control file the Windows SCM shim writes to ask `bound supervise` to stop. */
export function supervisorStopFile(dataDir: string): string {
	return joinFor(dataDir, "service.stop");
}

/**
 * Control file `bound service upgrade` writes to ask `bound supervise` to
 * drain its daemon and re-exec itself from the installed binary (#751; on
 * Windows through a bound-service.exe relaunch, #764).
 */
export function supervisorReexecFile(dataDir: string): string {
	return joinFor(dataDir, "supervisor.reexec");
}

/** Control file the supervisor writes to ask `bound start` to stop (Windows has no SIGTERM). */
export function daemonStopFile(dataDir: string): string {
	return joinFor(dataDir, "daemon.stop");
}

/** Control file `bound service restart` writes on Windows in place of SIGUSR2. */
export function daemonRestartFile(dataDir: string): string {
	return joinFor(dataDir, "daemon.restart");
}
