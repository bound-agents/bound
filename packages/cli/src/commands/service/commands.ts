// `bound service install|uninstall|status|stop|start`: the per-user service around
// `bound supervise`. The unit carries only HOME and PATH; everything else the
// daemon needs (API keys, tokens) goes to `<data_dir>/service.env` at 0600.

import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { join, posix, win32 } from "node:path";
import { getBuildInfo, loadBuildInfo } from "@bound/shared";
import { type CliIO, defaultCliIO } from "../../lib/cli-app.js";
import type { AsyncAclRunner } from "../../lib/data-dir-acl.js";
import { isPidAlive } from "../../lib/pid.js";
import {
	parseEnvAssignment,
	parseServiceEnv,
	readServiceEnvFile,
	removeServiceEnvTempFiles,
	type ServiceEnv,
	writeServiceEnvFile,
} from "./env-file.js";
import {
	bunCommandRunner,
	type CommandRunner,
	DEFAULT_UNIT_PATH,
	readInstalledUnit,
	type ServiceManager,
	selectServiceManager,
} from "./manager.js";
import {
	type BinaryVersion,
	binaryDowngrade,
	describeBinaryVersion,
	isCompiledBinary,
	resolveServicePaths,
	type ServicePaths,
	sameWin32File,
} from "./paths.js";
import { missingConfigs, runServicePreflight, type ServicePreflightArgs } from "./preflight.js";
import { readSupervisorState } from "./supervisor-state.js";
import { probeBinaryVersion, runServiceUpgrade, type ServiceUpgradeArgs } from "./upgrade.js";

const DEFAULT_PATH = DEFAULT_UNIT_PATH;

export interface ServiceCommandDeps {
	/** Picks the service manager (launchd, systemd, or the Windows refusal). */
	platform: NodeJS.Platform;
	/**
	 * Platform of the filesystem holding service.env, which decides whether its
	 * POSIX permission bits are enforced. Always the host at runtime; tests that
	 * mock `platform` leave this on the real host, where NTFS reports every file
	 * as 0666.
	 */
	fsPlatform: NodeJS.Platform;
	runner: CommandRunner;
	uid: number;
	/** Defaults to os.homedir() / os.userInfo() inside selectServiceManager. */
	home: string | undefined;
	user: string | undefined;
	io: CliIO;
	/** Entry module, for the compiled-binary check. */
	main: string;
	execPath: string;
	processEnv: NodeJS.ProcessEnv;
	kill: (pid: number, signal: 0) => void;
	/** Delay helper for service-manager polling/retries (defaults to setTimeout). */
	sleep?: (ms: number) => Promise<void>;
	/** Windows: resolves bound-service.exe (defaults to the embedded/sibling lookup). */
	serviceHelperPath?: (paths: ServicePaths) => string | null;
	/**
	 * Windows: creates the service data/logs dirs. Tests that mock `win32` on a
	 * POSIX host inject this, since `path.win32` turns their tmpdir into a
	 * backslash-named relative path that a real mkdir would create in the cwd.
	 */
	serviceMkdir?: (path: string) => void;
	/** Windows: copies binaries into the service-owned bin dir (#665); tests inject it like serviceMkdir. */
	serviceInstallBinaries?: (copies: readonly { from: string; to: string }[]) => void;
	/** Windows: runs the data directory permission commands; tests inject a fake. */
	serviceAclRunner?: AsyncAclRunner;
	/**
	 * Version of the binary at `binary` (`binary --version`), or null when it is
	 * missing or prints no bound version line (#776).
	 */
	probeVersion: (binary: string) => Promise<BinaryVersion | null>;
	/** Version of the running binary: the one install copies or points the unit at (#776). */
	selfVersion: () => Promise<BinaryVersion>;
}

async function runningBinaryVersion(): Promise<BinaryVersion> {
	await loadBuildInfo();
	const info = getBuildInfo();
	return {
		version: info.version,
		commit: info.commitHash,
		...(info.buildTime && info.buildTime !== "unknown" ? { buildTime: info.buildTime } : {}),
	};
}

function samePath(a: string, b: string, platform: NodeJS.Platform): boolean {
	return platform === "win32"
		? win32.normalize(a).toLowerCase() === win32.normalize(b).toLowerCase()
		: posix.normalize(a) === posix.normalize(b);
}

function sameBinary(a: string, b: string, platform: NodeJS.Platform): boolean {
	return platform === "win32" ? sameWin32File(a, b) : samePath(a, b, platform);
}

/**
 * The binary the installed service runs today, which this install replaces:
 * the manager's own copy (Windows SCM, #665) or the binary the unit names.
 */
function currentServiceBinary(
	mgr: ServiceManager,
	paths: ServicePaths,
	current: Awaited<ReturnType<typeof readInstalledUnit>>,
): string | null {
	if (mgr.installedExecPath) return mgr.installedExecPath(paths);
	return current !== null && current !== "foreign" ? current.execPath : null;
}

function resolveDeps(overrides: Partial<ServiceCommandDeps>): ServiceCommandDeps {
	return {
		platform: process.platform,
		fsPlatform: process.platform,
		runner: bunCommandRunner,
		uid: process.getuid?.() ?? 0,
		home: undefined,
		user: undefined,
		io: defaultCliIO(),
		main: Bun.main,
		execPath: process.execPath,
		processEnv: process.env,
		kill: process.kill.bind(process),
		probeVersion: probeBinaryVersion,
		selfVersion: runningBinaryVersion,
		...overrides,
	};
}

function manager(deps: ServiceCommandDeps): ServiceManager | null {
	const selected = selectServiceManager(deps.platform, deps.runner, deps.uid, {
		home: deps.home,
		user: deps.user,
		sleep: deps.sleep,
		helperPath: deps.serviceHelperPath,
		mkdir: deps.serviceMkdir,
		installBinaries: deps.serviceInstallBinaries,
		aclRunner: deps.serviceAclRunner,
	});
	if (!selected.ok) {
		deps.io.error(selected.error);
		return null;
	}
	return selected.value;
}

function homeOf(deps: ServiceCommandDeps): string {
	return deps.home ?? deps.processEnv.HOME ?? deps.processEnv.USERPROFILE ?? "";
}

export interface ServiceInstallArgs {
	readonly configDir: string;
	/** `KEY=VALUE`, or a bare `KEY` copied from the current environment. */
	readonly env: readonly string[];
	readonly envFile?: string;
	/** systemd: run `loginctl enable-linger` (default true; `--no-linger` skips it). */
	readonly linger: boolean;
	/**
	 * Replace a unit that points at another binary or config dir, and allow
	 * replacing a release service binary with an older release or a dev build (#776).
	 */
	readonly force: boolean;
}

/** service.env after layering `--env-file`, then each `--env`, over the existing file. */
function mergeEnv(
	existing: ServiceEnv,
	args: ServiceInstallArgs,
	processEnv: NodeJS.ProcessEnv,
): { ok: true; env: Map<string, string> } | { ok: false; error: string } {
	const env = new Map(existing);
	if (args.envFile !== undefined) {
		if (!existsSync(args.envFile))
			return { ok: false, error: `--env-file ${args.envFile} not found` };
		const parsed = parseServiceEnv(readFileSync(args.envFile, "utf-8"));
		if (!parsed.ok) return { ok: false, error: `--env-file ${args.envFile}: ${parsed.error}` };
		for (const [key, value] of parsed.value) env.set(key, value);
	}
	for (const arg of args.env) {
		const parsed = parseEnvAssignment(arg, processEnv, existing);
		if (!parsed.ok) return { ok: false, error: parsed.error };
		env.set(parsed.value[0], parsed.value[1]);
	}
	return { ok: true, env };
}

export async function runServiceInstall(
	args: ServiceInstallArgs,
	overrides: Partial<ServiceCommandDeps> = {},
): Promise<number> {
	const deps = resolveDeps(overrides);
	const mgr = manager(deps);
	if (!mgr) return 1;
	if (!isCompiledBinary(deps.main)) {
		deps.io.error(
			"bound service install needs the compiled `bound` binary (a release download or `just install`); a unit pointing at a source checkout breaks when the checkout moves",
		);
		return 1;
	}

	const paths = resolveServicePaths(args.configDir, deps.execPath, deps.main);
	if (!existsSync(paths.configDir)) {
		deps.io.error(`config directory ${paths.configDir} does not exist; run \`bound init\` first`);
		return 1;
	}
	const missing = missingConfigs(paths.configDir);
	if (missing.length > 0) {
		deps.io.error(
			`${paths.configDir} is missing ${missing.map((m) => `${m}.js/.json`).join(", ")}; run \`bound init\` first`,
		);
		return 1;
	}

	const current = await readInstalledUnit(mgr);
	const replace = current !== null;
	if (replace && !args.force) {
		const installed = current;
		if (installed === "foreign") {
			deps.io.error(
				`${mgr.unitPath} exists but was not written by bound; pass --force to replace it`,
			);
			return 1;
		}
		// A unit running the manager's own copy (#665), or a legacy one running
		// this binary in place, is the same install; anything else needs --force.
		const managed = mgr.installedExecPath?.(paths);
		const ours =
			sameBinary(installed.execPath, paths.execPath, deps.platform) ||
			(managed !== undefined && sameBinary(installed.execPath, managed, deps.platform));
		if (!ours || !samePath(installed.configDir, paths.configDir, deps.platform)) {
			deps.io.error(
				`${mgr.unitPath} already runs ${installed.execPath} with --config-dir ${installed.configDir}; pass --force to replace it`,
			);
			return 1;
		}
	}

	// #776: the service runs whatever binary ran install, so check it against
	// the binary it replaces before anything is written.
	const incoming = await deps.selfVersion();
	const target = currentServiceBinary(mgr, paths, current);
	let binaryLine = `Service binary: ${paths.execPath} (${describeBinaryVersion(incoming)})`;
	if (target !== null && !sameBinary(target, paths.execPath, deps.platform)) {
		const replaced = await deps.probeVersion(target);
		const downgrade = binaryDowngrade(replaced, incoming);
		if (downgrade !== null) {
			const what = `${target} runs ${describeBinaryVersion(replaced)}, and ${paths.execPath} is ${describeBinaryVersion(incoming)} (${downgrade})`;
			if (!args.force) {
				deps.io.error(
					`refusing to replace the service binary: ${what}. Run \`bound service upgrade\` to change the service's version, or pass --force to install this build anyway`,
				);
				return 1;
			}
			deps.io.error(`warning: --force: downgrading the service binary: ${what}`);
		}
		binaryLine += `, replacing ${target} (${describeBinaryVersion(replaced)})`;
	}

	const existing = readServiceEnvFile(paths.envFile, deps.fsPlatform);
	if (!existing.ok) {
		deps.io.error(existing.error);
		return 1;
	}
	const merged = mergeEnv(existing.value, args, deps.processEnv);
	if (!merged.ok) {
		deps.io.error(merged.error);
		return 1;
	}

	const unit = mgr.render(paths, {
		home: homeOf(deps),
		path: deps.processEnv.PATH ?? DEFAULT_PATH,
	});
	// #877: service.env holds secrets, so its directory is protected before the first write.
	if (mgr.prepareDataDir) {
		const prepared = await mgr.prepareDataDir();
		if (!prepared.ok) {
			deps.io.error(`${mgr.kind} install failed: ${prepared.error}`);
			return 1;
		}
		for (const warning of prepared.value) deps.io.error(`warning: ${warning}`);
	}
	try {
		let restrictedTmp: string | undefined;
		if (mgr.createPrivateFile) {
			// An existing data directory may be open to others, so the file gets its own access list
			// before the secrets go in. An account with Full Control or delete-child rights on the
			// directory could still swap the file before the write.
			restrictedTmp = `${paths.envFile}.${randomBytes(4).toString("hex")}.tmp`;
			await mgr.createPrivateFile(restrictedTmp);
		}
		writeServiceEnvFile(paths.envFile, merged.env, restrictedTmp);
	} catch (error) {
		deps.io.error(
			`failed to write ${paths.envFile}: ${error instanceof Error ? error.message : error}`,
		);
		return 1;
	}

	const installed = await mgr.install(unit, { linger: args.linger, replace });
	if (!installed.ok) {
		deps.io.error(`${mgr.kind} install failed: ${installed.error}`);
		return 1;
	}
	for (const warning of installed.value) deps.io.error(`warning: ${warning}`);

	deps.io.log(`Installed ${mgr.kind} service: ${mgr.unitPath}`);
	deps.io.log(binaryLine);
	const runs = mgr.installedExecPath?.(paths);
	if (runs !== undefined && !sameBinary(runs, paths.execPath, deps.platform)) {
		deps.io.log(
			`Service binaries: copied to ${runs} (upgrade the service with \`bound service upgrade\`; ${paths.execPath} is left as is)`,
		);
	}
	deps.io.log(
		mgr.kind === "scm"
			? `Environment file (ACL: you, NT SERVICE\\Bound read, SYSTEM, Administrators; ${merged.env.size} variables): ${paths.envFile}`
			: `Environment file (0600, ${merged.env.size} variables): ${paths.envFile}`,
	);
	deps.io.log(`Supervisor log: ${paths.serviceLog}`);
	deps.io.log(`Daemon log: ${join(paths.workDir, "logs", "bound.log")}`);
	return 0;
}

export interface ServiceUninstallArgs {
	readonly configDir: string;
	/** Also delete `<data_dir>/service.env`. */
	readonly purgeEnv: boolean;
}

export async function runServiceUninstall(
	args: ServiceUninstallArgs,
	overrides: Partial<ServiceCommandDeps> = {},
): Promise<number> {
	const deps = resolveDeps(overrides);
	const mgr = manager(deps);
	if (!mgr) return 1;
	const envFile = resolveServicePaths(args.configDir, deps.execPath, deps.main).envFile;

	if ((await readInstalledUnit(mgr)) !== null) {
		const removed = await mgr.uninstall();
		if (!removed.ok) {
			deps.io.error(`${mgr.kind} uninstall failed: ${removed.error}`);
			return 1;
		}
		deps.io.log(`Removed ${mgr.kind} service: ${mgr.unitPath}`);
	} else {
		deps.io.log(`No ${mgr.kind} service installed at ${mgr.unitPath}.`);
	}

	if (args.purgeEnv && existsSync(envFile)) {
		unlinkSync(envFile);
		deps.io.log(`Deleted ${envFile}.`);
	} else if (existsSync(envFile)) {
		deps.io.log(`Kept ${envFile} (pass --purge-env to delete it).`);
	}
	// #903: a write that crashed before its rename leaves a copy of the secrets.
	if (args.purgeEnv) {
		for (const tmp of removeServiceEnvTempFiles(envFile)) deps.io.log(`Deleted ${tmp}.`);
	}
	return 0;
}

function readPid(pidFile: string): number | null {
	if (!existsSync(pidFile)) return null;
	const pid = Number.parseInt(readFileSync(pidFile, "utf-8").trim(), 10);
	return Number.isInteger(pid) && pid > 0 ? pid : null;
}

/** LSB `status` exit codes: running, installed but not running, not installed. */
export const STATUS_ACTIVE = 0;
export const STATUS_INACTIVE = 3;
export const STATUS_NOT_INSTALLED = 1;

export async function runServiceStatus(
	args: { readonly configDir: string },
	overrides: Partial<ServiceCommandDeps> = {},
): Promise<number> {
	const deps = resolveDeps(overrides);
	const mgr = manager(deps);
	if (!mgr) return 1;
	const paths = resolveServicePaths(args.configDir, deps.execPath, deps.main);
	const status = await mgr.status();
	const io = deps.io;

	io.log(`Manager:    ${status.manager}`);
	io.log(`Unit:       ${mgr.unitPath}${status.installed ? "" : " (not installed)"}`);
	io.log(`State:      ${status.active ? "active" : "inactive"} — ${status.detail}`);
	if (status.pid !== null) io.log(`Supervisor: pid ${status.pid}`);

	const state = readSupervisorState(paths.stateFile);
	if (state) {
		const event = state.lastEvent;
		const exit = event.signal ?? (event.exitCode === null ? "" : `exit ${event.exitCode}`);
		io.log(`Binary:     ${state.binary} (commit ${state.commit})`);
		io.log(`Restarts:   ${state.restartCount} since ${state.startedAt}`);
		io.log(`Last event: ${event.kind} at ${event.at}${exit ? ` (${exit})` : ""}`);
	} else {
		io.log(`Supervisor state: none at ${paths.stateFile}`);
	}

	const pid = readPid(paths.pidFile);
	if (pid === null) {
		io.log(`Daemon:     no PID in ${paths.pidFile}`);
	} else {
		const alive = isPidAlive(pid, deps.kill);
		io.log(`Daemon:     pid ${pid} (${alive ? "alive" : "not running; stale PID file"})`);
	}

	if (!status.installed) return STATUS_NOT_INSTALLED;
	return status.active ? STATUS_ACTIVE : STATUS_INACTIVE;
}

export async function runServiceStop(overrides: Partial<ServiceCommandDeps> = {}): Promise<number> {
	const deps = resolveDeps(overrides);
	const mgr = manager(deps);
	if (!mgr) return 1;
	if ((await readInstalledUnit(mgr)) === null) {
		deps.io.error(`no ${mgr.kind} service installed at ${mgr.unitPath}`);
		return 1;
	}
	const stopped = await mgr.stop();
	if (!stopped.ok) {
		deps.io.error(`${mgr.kind} stop failed: ${stopped.error}`);
		return 1;
	}
	deps.io.log(
		mgr.kind === "launchd"
			? "Stopped. launchd starts it again at the next login; `bound service uninstall` removes it."
			: mgr.kind === "scm"
				? "Stopped. `sc.exe start Bound` (elevated) or the next boot starts it again."
				: "Stopped. `systemctl --user start bound.service` or the next boot starts it again.",
	);
	return 0;
}

/**
 * `bound service start` (#594): starts the installed unit without rewriting
 * it. A failed boot leaves no daemon PID, so `bound service restart` cannot
 * recover it; this can. Refuses when a daemon or supervisor is already alive
 * so it never stacks a second instance on the data directory.
 */
export async function runServiceStart(
	args: { readonly configDir: string },
	overrides: Partial<ServiceCommandDeps> = {},
): Promise<number> {
	const deps = resolveDeps(overrides);
	const mgr = manager(deps);
	if (!mgr) return 1;
	if ((await readInstalledUnit(mgr)) === null) {
		deps.io.error(
			`no ${mgr.kind} service installed at ${mgr.unitPath}; run \`bound service install\` first`,
		);
		return 1;
	}
	const paths = resolveServicePaths(args.configDir, deps.execPath, deps.main);
	const pid = readPid(paths.pidFile);
	if (pid !== null && isPidAlive(pid, deps.kill)) {
		deps.io.error(
			`a daemon is already running (pid ${pid} in ${paths.pidFile}); use \`bound service restart\` instead`,
		);
		return 1;
	}
	const state = readSupervisorState(paths.stateFile);
	if (state && isPidAlive(state.supervisorPid, deps.kill)) {
		deps.io.error(
			`a supervisor is already running (pid ${state.supervisorPid} in ${paths.stateFile}); use \`bound service restart\` instead`,
		);
		return 1;
	}
	const status = await mgr.status();
	if (status.active) {
		deps.io.error(
			`the ${mgr.kind} service is already active (${status.detail}); use \`bound service restart\` instead`,
		);
		return 1;
	}
	const started = await mgr.start();
	if (!started.ok) {
		deps.io.error(`${mgr.kind} start failed: ${started.error}`);
		return 1;
	}
	deps.io.log(
		`Started the ${mgr.kind} service. \`bound service status\` shows the daemon once it is up; supervisor log: ${paths.serviceLog}`,
	);
	return 0;
}

/** One parsed `bound service install|uninstall|status|stop|start|preflight|upgrade` (restart has its own module). */
export type ServiceCommandArgs =
	| { readonly command: "install"; readonly args: ServiceInstallArgs }
	| { readonly command: "uninstall"; readonly args: ServiceUninstallArgs }
	| { readonly command: "status"; readonly args: { readonly configDir: string } }
	| { readonly command: "stop"; readonly args: Record<string, never> }
	| { readonly command: "start"; readonly args: { readonly configDir: string } }
	| { readonly command: "preflight"; readonly args: ServicePreflightArgs }
	| { readonly command: "upgrade"; readonly args: ServiceUpgradeArgs };

/** Runs one parsed service command. */
export function runServiceCommand(
	parsed: ServiceCommandArgs,
	overrides: Partial<ServiceCommandDeps> = {},
): Promise<number> {
	switch (parsed.command) {
		case "install":
			return runServiceInstall(parsed.args, overrides);
		case "uninstall":
			return runServiceUninstall(parsed.args, overrides);
		case "status":
			return runServiceStatus(parsed.args, overrides);
		case "stop":
			return runServiceStop(overrides);
		case "start":
			return runServiceStart(parsed.args, overrides);
		case "preflight":
			return runServicePreflight(parsed.args, { io: overrides.io ?? defaultCliIO() });
		case "upgrade":
			return runServiceUpgrade(parsed.args, { io: overrides.io ?? defaultCliIO() });
	}
}
