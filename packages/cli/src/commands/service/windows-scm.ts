// Windows Service Control Manager backend for `bound service`. The service
// runs as the virtual account `NT SERVICE\Bound`, so installing it needs an
// elevated terminal (UAC) but never a password. SCM starts
// `bound-service.exe`, a small native host that runs `bound supervise` and
// translates SCM stop/shutdown controls into the supervisor's stop file.

import { existsSync, mkdirSync } from "node:fs";
import { win32 } from "node:path";
import { err, ok, type Result } from "@bound/shared";
import {
	type CommandResult,
	commandFailure,
	type InstalledUnit,
	type ManagerContext,
	type ServiceManager,
	type ServiceStatus,
} from "./manager.js";
import type { ServicePaths } from "./paths.js";

const SERVICE_NAME = "Bound";
const SERVICE_DISPLAY_NAME = "Bound Agent Daemon";
export const SERVICE_ACCOUNT = `NT SERVICE\\${SERVICE_NAME}`;
const SERVICE_DESCRIPTION = "Bound personal agent daemon (supervised)";
const ERROR_ACCESS_DENIED = 5;
const ERROR_SERVICE_DOES_NOT_EXIST = 1060;
const ERROR_SERVICE_NOT_ACTIVE = 1062;

/** Paths the SCM install grants `NT SERVICE\Bound` access to. */
export interface ScmAclTargets {
	helperPath: string;
	execPath: string;
	configDir: string;
	dataDir: string;
	/** Daemon working directory (parent of configDir); CreateProcessW needs RX on it. */
	workDir: string;
	logsDir: string;
	envFile: string;
	/** Account that ran `bound service install`; keeps full control of service.env. */
	user: string;
}

export interface WindowsScmContext extends ManagerContext {
	/** Resolves the bound-service.exe path that `render` puts in binPath. */
	helperPath: (paths: ServicePaths) => string;
	mkdir?: (path: string) => void;
	exists?: (path: string) => boolean;
}

function quote(path: string): string {
	return `"${path}"`;
}

/** Last `KEY : value` field of `sc.exe` output, e.g. `STATE : 4 RUNNING`. */
function scField(text: string, key: string): string | null {
	const match = new RegExp(`^\\s*${key}\\s*:\\s*(.+)$`, "m").exec(text);
	return match?.[1]?.trim() ?? null;
}

/** Win32 error code `sc.exe` reported (`FAILED 1060:`), else its exit code. */
function scErrorCode(result: CommandResult): number {
	const match = /FAILED (\d+)/.exec(`${result.stdout}\n${result.stderr}`);
	return match?.[1] ? Number(match[1]) : result.code;
}

/** Splits a Windows command line on whitespace outside double quotes. */
function splitCommandLine(line: string): string[] {
	const out: string[] = [];
	for (const match of line.matchAll(/"([^"]*)"|(\S+)/g)) out.push(match[1] ?? match[2] ?? "");
	return out;
}

/** `{ execPath, configDir }` from a bound-service.exe binPath; null if it isn't one. */
export function parseBinPath(binPath: string): InstalledUnit | null {
	const argv = splitCommandLine(binPath);
	if (!/bound-service(\.exe)?$/i.test(argv[0] ?? "")) return null;
	const exec = argv.indexOf("--exec");
	const config = argv.indexOf("--config-dir");
	const execPath = exec >= 0 ? argv[exec + 1] : undefined;
	const configDir = config >= 0 ? argv[config + 1] : undefined;
	return execPath && configDir ? { execPath, configDir } : null;
}

export function parseScQueryex(text: string): { state: string; pid: number | null } {
	const state = scField(text, "STATE")?.split(/\s+/)[1] ?? "UNKNOWN";
	const pid = Number.parseInt(scField(text, "PID") ?? "", 10);
	return { state, pid: Number.isInteger(pid) && pid > 0 ? pid : null };
}

/** The icacls invocations that give the virtual account what the daemon needs. */
export function aclCommands(t: ScmAclTargets): string[][] {
	const grant = (path: string, perm: string) => [
		"icacls",
		path,
		"/grant",
		`${SERVICE_ACCOUNT}:${perm}`,
	];
	return [
		[
			"icacls",
			t.envFile,
			"/inheritance:r",
			"/grant:r",
			`${t.user}:(F)`,
			"/grant:r",
			`${SERVICE_ACCOUNT}:(R)`,
			"/grant:r",
			"*S-1-5-18:(F)",
			"/grant:r",
			"*S-1-5-32-544:(F)",
		],
		grant(t.configDir, "(OI)(CI)M"),
		grant(t.dataDir, "(OI)(CI)M"),
		grant(t.logsDir, "(OI)(CI)M"),
		grant(win32.dirname(t.execPath), "(OI)(CI)(RX)"),
		grant(t.execPath, "(RX)"),
		grant(t.workDir, "(RX)"),
		grant(win32.dirname(t.helperPath), "(OI)(CI)(RX)"),
		grant(t.helperPath, "(RX)"),
	];
}

export function createWindowsScmManager(
	ctx: WindowsScmContext,
): ServiceManager & { aclTargets: ScmAclTargets | null } {
	const run = ctx.runner.run.bind(ctx.runner);
	const mkdir = ctx.mkdir ?? ((path: string) => mkdirSync(path, { recursive: true }));
	const exists = ctx.exists ?? existsSync;
	const accessHint = (failure: string) =>
		`${failure}\nInstalling, removing, or stopping the Windows service needs an elevated (Administrator) terminal.`;
	const sc = async (argv: string[]): Promise<Result<CommandResult, string>> => {
		const full = ["sc.exe", ...argv];
		const result = await run(full);
		if (result.code === 0) return ok(result);
		const failure = commandFailure(full, result);
		return err(scErrorCode(result) === ERROR_ACCESS_DENIED ? accessHint(failure) : failure);
	};
	const stopIfRunning = async (): Promise<Result<void, string>> => {
		const result = await run(["sc.exe", "stop", SERVICE_NAME]);
		const code = scErrorCode(result);
		if (
			result.code === 0 ||
			code === ERROR_SERVICE_NOT_ACTIVE ||
			code === ERROR_SERVICE_DOES_NOT_EXIST
		)
			return ok(undefined);
		const failure = commandFailure(["sc.exe", "stop", SERVICE_NAME], result);
		return err(code === ERROR_ACCESS_DENIED ? accessHint(failure) : failure);
	};

	const manager = {
		kind: "scm" as const,
		unitPath: `HKLM\\SYSTEM\\CurrentControlSet\\Services\\${SERVICE_NAME}`,
		aclTargets: null as ScmAclTargets | null,

		render(paths: ServicePaths): string {
			const helper = ctx.helperPath(paths);
			manager.aclTargets = {
				helperPath: helper,
				execPath: paths.execPath,
				configDir: paths.configDir,
				dataDir: paths.dataDir,
				workDir: win32.dirname(paths.configDir),
				logsDir: win32.join(paths.workDir, "logs"),
				envFile: paths.envFile,
				user: ctx.user,
			};
			return `${quote(helper)} --exec ${quote(paths.execPath)} --config-dir ${quote(paths.configDir)}`;
		},

		parseInstalled(unitText: string): InstalledUnit | null {
			const binPath = scField(unitText, "BINARY_PATH_NAME") ?? unitText.trim();
			return parseBinPath(binPath);
		},

		async readInstalled(): Promise<InstalledUnit | "foreign" | null> {
			const result = await run(["sc.exe", "qc", SERVICE_NAME]);
			if (result.code !== 0) return null;
			return manager.parseInstalled(result.stdout) ?? "foreign";
		},

		async install(
			unitText: string,
			opts: { linger: boolean; replace: boolean },
		): Promise<Result<string[], string>> {
			const warnings: string[] = [];
			const config = [
				"binPath=",
				unitText,
				"start=",
				"auto",
				"obj=",
				SERVICE_ACCOUNT,
				"DisplayName=",
				SERVICE_DISPLAY_NAME,
			];
			if (opts.replace) {
				const stopped = await stopIfRunning();
				if (!stopped.ok) return stopped;
				const configured = await sc(["config", SERVICE_NAME, ...config]);
				if (!configured.ok) return configured;
			} else {
				const created = await sc(["create", SERVICE_NAME, ...config]);
				if (!created.ok) return created;
			}
			for (const argv of [
				["description", SERVICE_NAME, SERVICE_DESCRIPTION],
				["sidtype", SERVICE_NAME, "unrestricted"],
				[
					"failure",
					SERVICE_NAME,
					"reset=",
					"60",
					"actions=",
					"restart/5000/restart/5000/restart/5000",
				],
				["failureflag", SERVICE_NAME, "1"],
			]) {
				const result = await sc(argv);
				if (!result.ok) warnings.push(result.error);
			}
			// ACLs go after sc.exe create/config + sidtype: a non-elevated run fails on
			// sc.exe before touching any ACL, and NT SERVICE\Bound exists to be granted.
			const targets = manager.aclTargets;
			if (targets) {
				for (const dir of [targets.dataDir, targets.logsDir]) if (!exists(dir)) mkdir(dir);
				for (const argv of aclCommands(targets)) {
					const result = await run(argv);
					if (result.code !== 0) {
						const failure = commandFailure(argv, result);
						if (argv[1] === targets.envFile) return err(accessHint(failure));
						warnings.push(failure);
					}
				}
			}
			// A service stopped for reconfiguration may still be in STOP_PENDING; give it a moment.
			for (let attempt = 0; ; attempt++) {
				const started = await sc(["start", SERVICE_NAME]);
				if (started.ok) break;
				if (attempt >= 10 || !/1056|1061/.test(started.error)) return started;
				await Bun.sleep(500);
			}
			return ok(warnings);
		},

		async uninstall(): Promise<Result<void, string>> {
			const stopped = await stopIfRunning();
			if (!stopped.ok) return stopped;
			const deleted = await sc(["delete", SERVICE_NAME]);
			return deleted.ok ? ok(undefined) : deleted;
		},

		async stop(): Promise<Result<void, string>> {
			return stopIfRunning();
		},

		async start(): Promise<Result<void, string>> {
			const started = await sc(["start", SERVICE_NAME]);
			return started.ok ? ok(undefined) : started;
		},

		async status(): Promise<ServiceStatus> {
			const result = await run(["sc.exe", "queryex", SERVICE_NAME]);
			if (result.code !== 0) {
				const code = scErrorCode(result);
				return {
					manager: "scm",
					installed: code !== ERROR_SERVICE_DOES_NOT_EXIST && code !== 127,
					active: false,
					pid: null,
					detail:
						code === ERROR_SERVICE_DOES_NOT_EXIST
							? "not installed"
							: commandFailure(["sc.exe", "queryex", SERVICE_NAME], result),
				};
			}
			const { state, pid } = parseScQueryex(result.stdout);
			return {
				manager: "scm",
				installed: true,
				active: state === "RUNNING" || state === "START_PENDING",
				pid,
				detail: `state = ${state}`,
			};
		},
	};
	return manager;
}
