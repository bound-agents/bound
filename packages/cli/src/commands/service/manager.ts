// The per-user service manager behind `bound service install|uninstall|status|stop`.
// launchd on macOS, systemd --user on Linux, and the Windows SCM (as the
// virtual account `NT SERVICE\Bound`). Every manager shells out through an
// injected CommandRunner, so tests never run launchctl, systemctl, or sc.exe.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname } from "node:path";
import { err, ok, type Result } from "@bound/shared";
import { type AsyncAclRunner, recordDataDirOperator } from "../../lib/data-dir-acl.js";
import { createLaunchdManager } from "./launchd.js";
import type { ServicePaths } from "./paths.js";
import { createSystemdManager } from "./systemd.js";
import { createWindowsScmManager } from "./windows-scm.js";
import { resolveServiceHelperPath } from "./windows-service-runtime.js";

export interface CommandResult {
	code: number;
	stdout: string;
	stderr: string;
}

export interface CommandRunner {
	run(argv: string[]): Promise<CommandResult>;
}

type ServiceManagerKind = "launchd" | "systemd" | "scm";

export interface ServiceStatus {
	manager: ServiceManagerKind;
	installed: boolean;
	active: boolean;
	pid: number | null;
	/** Manager-specific state, e.g. `active (running)` or `state = running`. */
	detail: string;
}

/** What an installed unit runs, parsed back out of the unit file. */
export interface InstalledUnit {
	execPath: string;
	configDir: string;
}

/** `PATH` a unit gets when the installing environment has none. */
export const DEFAULT_UNIT_PATH = "/usr/local/bin:/usr/bin:/bin";

/** Environment the unit hands the supervisor. Secrets stay in service.env. */
export interface UnitEnv {
	home: string;
	path: string;
}

export interface ServiceManager {
	readonly kind: ServiceManagerKind;
	/** Absolute path of the unit file. */
	readonly unitPath: string;
	render(paths: ServicePaths, env: UnitEnv): string;
	/**
	 * The binary the rendered unit runs, when the manager installs its own copy
	 * rather than running `paths.execPath` in place (Windows SCM, #665).
	 */
	installedExecPath?(paths: ServicePaths): string;
	/** Reads `execPath` / `configDir` back out of a unit this manager rendered; null if unrecognized. */
	parseInstalled(unitText: string): InstalledUnit | null;
	/**
	 * What is installed: the parsed unit, `"foreign"` for one bound did not
	 * write, or null when nothing is installed. File-backed managers leave this
	 * out and {@link readInstalledUnit} reads `unitPath`.
	 */
	readInstalled?(): Promise<InstalledUnit | "foreign" | null>;
	/**
	 * Windows: creates a missing data directory protected, or checks an existing
	 * one, before anything is written to it (#877). Needs a prior `render`.
	 * Resolves with access warnings.
	 */
	prepareDataDir?(): Promise<Result<string[], string>>;
	/** Windows: creates an empty file with its access already limited (#877). Rejects if it exists. */
	createPrivateFile?(path: string): Promise<void>;
	/**
	 * Writes the unit and starts it. `replace` means a unit was already there,
	 * so a running instance must pick up the new text. Resolves with warnings.
	 */
	install(
		unitText: string,
		opts: { linger: boolean; replace: boolean },
	): Promise<Result<string[], string>>;
	uninstall(): Promise<Result<void, string>>;
	stop(): Promise<Result<void, string>>;
	/** Starts the installed unit without rewriting it (`bound service start`, #594). */
	start(): Promise<Result<void, string>>;
	status(): Promise<ServiceStatus>;
}

/** {@link ServiceManager.readInstalled}, falling back to reading the unit file. */
export async function readInstalledUnit(
	mgr: ServiceManager,
): Promise<InstalledUnit | "foreign" | null> {
	if (mgr.readInstalled) return mgr.readInstalled();
	if (!existsSync(mgr.unitPath)) return null;
	return mgr.parseInstalled(readFileSync(mgr.unitPath, "utf-8")) ?? "foreign";
}

export interface ManagerContext {
	runner: CommandRunner;
	uid: number;
	home: string;
	user: string;
	/** Delay helper for polling/retries (defaults to setTimeout). */
	sleep?: (ms: number) => Promise<void>;
}

/** Runs argv with Bun.spawn, capturing stdout/stderr. A missing binary is code 127. */
export const bunCommandRunner: CommandRunner = {
	async run(argv) {
		try {
			const proc = Bun.spawn({ cmd: argv, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
			const [stdout, stderr, code] = await Promise.all([
				new Response(proc.stdout).text(),
				new Response(proc.stderr).text(),
				proc.exited,
			]);
			return { code, stdout, stderr };
		} catch (error) {
			return {
				code: 127,
				stdout: "",
				stderr: error instanceof Error ? error.message : String(error),
			};
		}
	},
};

/** First non-empty line of a failed command's output, for error messages. */
export function commandFailure(argv: string[], result: CommandResult): string {
	const output = (result.stderr.trim() || result.stdout.trim()).split("\n")[0] ?? "";
	return `\`${argv.join(" ")}\` exited ${result.code}${output ? `: ${output}` : ""}`;
}

/** Atomically writes a unit file (tmp + rename in the same directory). */
export function writeUnitFile(path: string, text: string): void {
	mkdirSync(dirname(path), { recursive: true });
	const tmp = `${path}.tmp`;
	writeFileSync(tmp, text, { mode: 0o644 });
	renameSync(tmp, path);
}

export function selectServiceManager(
	platform: NodeJS.Platform,
	runner: CommandRunner,
	uid: number,
	opts: {
		home?: string;
		user?: string;
		sleep?: (ms: number) => Promise<void>;
		/** Windows: resolves bound-service.exe; defaults to {@link resolveServiceHelperPath}. */
		helperPath?: (paths: ServicePaths) => string | null;
		/** Windows: creates the service data/logs dirs; defaults to a recursive mkdirSync. */
		mkdir?: (path: string) => void;
		/** Windows: copies binaries into the service bin dir (#665); defaults to an atomic copy. */
		installBinaries?: (copies: readonly { from: string; to: string }[]) => void;
		/** Windows: runs the data directory permission commands; defaults to real processes. */
		aclRunner?: AsyncAclRunner;
	} = {},
): Result<ServiceManager, string> {
	const ctx = (): ManagerContext => ({
		runner,
		uid,
		home: opts.home ?? homedir(),
		user: opts.user ?? userInfo().username,
		sleep: opts.sleep,
	});
	switch (platform) {
		case "darwin":
			return ok(createLaunchdManager(ctx()));
		case "linux":
			return ok(createSystemdManager(ctx()));
		case "win32": {
			const base = ctx();
			return ok(
				createWindowsScmManager({
					...base,
					...(opts.mkdir ? { mkdir: opts.mkdir } : {}),
					...(opts.installBinaries ? { installBinaries: opts.installBinaries } : {}),
					...(opts.aclRunner ? { aclRunner: opts.aclRunner } : {}),
					recordOperator: (dataDir) =>
						recordDataDirOperator(dataDir, { platform: "win32", run: opts.aclRunner }),
					// Rendering a binPath must not create an unprotected data directory.
					helperPath:
						opts.helperPath ??
						((paths) =>
							resolveServiceHelperPath({
								dataDir: paths.dataDir,
								execPath: paths.execPath,
								materialize: false,
							})),
					...(!opts.helperPath && {
						materializeHelper: (paths: ServicePaths) =>
							resolveServiceHelperPath({ dataDir: paths.dataDir, execPath: paths.execPath }),
					}),
				}),
			);
		}
		default:
			return err(
				`bound service is not supported on ${platform} (supported: macOS, Linux, Windows)`,
			);
	}
}
