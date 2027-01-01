// Windows Service Control Manager backend for `bound service`. The service
// runs as the virtual account `NT SERVICE\Bound`, so installing it needs an
// elevated terminal (UAC) but never a password. SCM starts
// `bound-service.exe`, a small native host that runs `bound supervise` and
// translates SCM stop/shutdown controls into the supervisor's stop file.
//
// The service runs its binaries from a service-owned `<dataDir>\bin` (#665):
// install copies `bound.exe` and its siblings there and grants the virtual
// account Modify on that directory only, so self-update can stage `.next`
// files and rename them into place without write access to a shared user bin
// directory such as `~\.local\bin`.

import { copyFileSync, existsSync, lstatSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { win32 } from "node:path";
import {
	BOUND_SERVICE_NAME as SERVICE_NAME,
	SERVICE_SECRET_FILE_RIGHTS,
	VAULT_KEY_FILE_NAME,
} from "@bound/core";
import { err, ok, type Result } from "@bound/shared";
import { type AsyncAclRunner, createPrivateFile, prepareDataDir } from "../../lib/data-dir-acl.js";
import {
	type CommandResult,
	commandFailure,
	type InstalledUnit,
	type ManagerContext,
	type ServiceManager,
	type ServiceStatus,
} from "./manager.js";
import { type ServicePaths, sameWin32File, serviceBinary, serviceBinDir } from "./paths.js";

const SERVICE_DISPLAY_NAME = "Bound Agent Daemon";
export const SERVICE_ACCOUNT = `NT SERVICE\\${SERVICE_NAME}`;
const SERVICE_DESCRIPTION = "Bound personal agent daemon (supervised)";
const ERROR_ACCESS_DENIED = 5;
const ERROR_SERVICE_DOES_NOT_EXIST = 1060;
const ERROR_SERVICE_NOT_ACTIVE = 1062;

/** Paths the SCM install grants `NT SERVICE\Bound` access to. */
export interface ScmAclTargets {
	helperPath: string;
	/** The service-owned `bound.exe` binPath runs, inside `binDir`. */
	execPath: string;
	/** Service-owned binary directory; the virtual account may modify it (#665). */
	binDir: string;
	configDir: string;
	dataDir: string;
	/** Daemon working directory (parent of configDir); CreateProcessW needs RX on it. */
	workDir: string;
	logsDir: string;
	envFile: string;
	/** Account that ran `bound service install`; keeps full control of service.env. */
	user: string;
}

/** One binary install copies into the service bin dir. */
export interface BinaryCopy {
	from: string;
	to: string;
}

/** Binaries the service bin dir carries; siblings are copied when they sit beside `bound.exe`. */
const SERVICE_BINARIES = ["bound", "boundctl", "boundless"] as const;

export interface WindowsScmContext extends ManagerContext {
	/** Resolves the bound-service.exe path that `render` puts in binPath; null when none exists. */
	helperPath: (paths: ServicePaths) => string | null;
	/** Complete any deferred embedded-helper copy after data directory protection. */
	materializeHelper?: (paths: ServicePaths) => string | null;
	mkdir?: (path: string) => void;
	exists?: (path: string) => boolean;
	/** Whether a grant on this path reaches only this file; defaults to {@link isUnlinkedFile}. */
	isUnlinkedFile?: (path: string) => boolean;
	/**
	 * Creates a missing data directory with its final DACL, or checks an existing
	 * one. Resolves with access warnings.
	 */
	prepareDataDir?: (path: string, configDir: string) => Promise<string[]>;
	/** Runs the permission commands of the default `prepareDataDir` and of `createPrivateFile`. */
	aclRunner?: AsyncAclRunner;
	/** Records the installing operator in the service's registry key; resolves with a warning or null. */
	recordOperator?: (dataDir: string) => Promise<string | null>;
	/** Copies binaries into the service bin dir; defaults to {@link installBinariesAtomically}. */
	installBinaries?: (copies: readonly BinaryCopy[]) => void;
}

/**
 * Copies every binary to `<to>.tmp` first and renames them into place only
 * once all copies succeeded, so a failed copy leaves the installed files as
 * they were. A failed rename removes the copies not yet in place and names the
 * source, which the rename error itself does not show.
 */
function installBinariesAtomically(copies: readonly BinaryCopy[]): void {
	const staged: (BinaryCopy & { tmp: string })[] = [];
	const discard = () => {
		for (const { tmp } of staged) rmSync(tmp, { force: true });
	};
	try {
		for (const copy of copies) {
			const tmp = `${copy.to}.tmp`;
			rmSync(tmp, { force: true });
			staged.push({ ...copy, tmp });
			copyFileSync(copy.from, tmp);
		}
	} catch (error) {
		discard();
		throw error;
	}
	for (const { from, to, tmp } of staged) {
		try {
			renameSync(tmp, to);
		} catch (error) {
			discard();
			throw new Error(
				`${errorText(error)} (source ${from}; if a process is running ${to}, stop it and retry)`,
			);
		}
	}
}

/** Poll cadence for `sc queryex` after a stop or delete. */
const SCM_POLL_MS = 500;
/** How long a stop may take: past the supervisor's STOP_GRACE_MS (30s). */
export const SCM_STOP_DEADLINE_MS = 45_000;
/** How long SCM may take to drop a service marked for deletion. */
export const SCM_DELETE_DEADLINE_MS = 30_000;

/** The `sc.exe qc` settings a reinstall overwrites, kept to restore them on failure. */
export interface ScmConfigSnapshot {
	binPath: string;
	start: string;
	obj: string;
	displayName: string;
}

/** `start=` value for an `sc.exe qc` START_TYPE line such as `2   AUTO_START  (DELAYED)`. */
function startTypeArg(field: string | null): string {
	if (field === null) return "auto";
	const code = Number.parseInt(field, 10);
	if (code === 2) return /DELAYED/i.test(field) ? "delayed-auto" : "auto";
	if (code === 3) return "demand";
	if (code === 4) return "disabled";
	if (code === 1) return "system";
	if (code === 0) return "boot";
	return "auto";
}

/** The settings in `sc.exe qc` output that `install` overwrites; null without a binPath. */
export function parseScQc(text: string): ScmConfigSnapshot | null {
	const binPath = scField(text, "BINARY_PATH_NAME");
	if (binPath === null) return null;
	return {
		binPath,
		start: startTypeArg(scField(text, "START_TYPE")),
		obj: scField(text, "SERVICE_START_NAME") ?? SERVICE_ACCOUNT,
		displayName: scField(text, "DISPLAY_NAME") ?? SERVICE_DISPLAY_NAME,
	};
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
		// Modify on the service-owned bin dir only (#665): self-update stages and
		// renames there. The source bin dir (e.g. ~\.local\bin) gets no grant.
		grant(t.binDir, "(OI)(CI)M"),
		grant(t.execPath, "(RX)"),
		grant(t.workDir, "(RX)"),
		grant(win32.dirname(t.helperPath), "(OI)(CI)(RX)"),
		grant(t.helperPath, "(RX)"),
	];
}

/**
 * True for a regular file with one name. The service can create entries in the
 * data directory, so a symbolic or hard link there could point an elevated
 * grant at another file.
 */
export function isUnlinkedFile(path: string): boolean {
	try {
		const stat = lstatSync(path);
		return stat.isFile() && stat.nlink === 1;
	} catch {
		return false;
	}
}

/**
 * Grants the service the vault key of an earlier foreground start. That file
 * has inheritance removed, so the data directory's grant never reaches it. `/L`
 * acts on a symbolic link itself, not its target; {@link isUnlinkedFile} rejects
 * hard links first.
 */
export function vaultKeyAclCommand(path: string, account: string = SERVICE_ACCOUNT): string[] {
	return ["icacls", path, "/grant:r", `${account}:${SERVICE_SECRET_FILE_RIGHTS}`, "/L"];
}

export function createWindowsScmManager(
	ctx: WindowsScmContext,
): ServiceManager & { aclTargets: ScmAclTargets | null; binaryCopies: BinaryCopy[] } {
	const run = ctx.runner.run.bind(ctx.runner);
	const mkdir = ctx.mkdir ?? ((path: string) => mkdirSync(path, { recursive: true }));
	const exists = ctx.exists ?? existsSync;
	const prepare =
		ctx.prepareDataDir ??
		(async (path: string, configDir: string) => {
			const warnings: string[] = [];
			const result = await prepareDataDir(path, {
				platform: "win32",
				configDir,
				run: ctx.aclRunner,
				warn: (message) => warnings.push(message),
			});
			await result.report;
			return warnings;
		});
	/** The rendered targets, or why no helper can run the service. */
	const usableTargets = (): Result<ScmAclTargets, string> => {
		const targets = manager.aclTargets;
		// A deferred helper has a preview path but is materialized only after protection.
		if (targets !== null && (ctx.materializeHelper || exists(targets.helperPath)))
			return ok(targets);
		return err(
			`bound-service.exe was not found${targets ? ` at ${targets.helperPath}` : ""}; set BOUND_SERVICE_HELPER or install a bound build that bundles it`,
		);
	};
	const installBinaries = ctx.installBinaries ?? installBinariesAtomically;
	const accessHint = (failure: string) =>
		`${failure}\nInstalling, removing, or stopping the Windows service needs an elevated (Administrator) terminal.`;
	const sc = async (argv: string[]): Promise<Result<CommandResult, string>> => {
		const full = ["sc.exe", ...argv];
		const result = await run(full);
		if (result.code === 0) return ok(result);
		const failure = commandFailure(full, result);
		return err(scErrorCode(result) === ERROR_ACCESS_DENIED ? accessHint(failure) : failure);
	};
	const sleep = ctx.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
	const queryState = async (): Promise<{
		state: string;
		gone: boolean;
		failure: string | null;
	}> => {
		const argv = ["sc.exe", "queryex", SERVICE_NAME];
		const result = await run(argv);
		if (result.code === 0) return { ...parseScQueryex(result.stdout), gone: false, failure: null };
		if (scErrorCode(result) === ERROR_SERVICE_DOES_NOT_EXIST) {
			return { state: "DELETED", gone: true, failure: null };
		}
		return { state: "UNKNOWN", gone: false, failure: commandFailure(argv, result) };
	};
	/** Polls `sc queryex` until `done`, or fails once `deadlineMs` of polling has passed. */
	const pollUntil = async (
		done: (q: { state: string; gone: boolean }) => boolean,
		deadlineMs: number,
		what: string,
	): Promise<Result<void, string>> => {
		let last = "UNKNOWN";
		for (let waited = 0; ; waited += SCM_POLL_MS) {
			const q = await queryState();
			if (done(q)) return ok(undefined);
			last = q.failure ?? q.state;
			if (waited >= deadlineMs) {
				return err(
					`the ${SERVICE_NAME} service was not ${what} within ${deadlineMs}ms (last: ${last})`,
				);
			}
			await sleep(SCM_POLL_MS);
		}
	};
	/** `sc stop`, then waits for STOPPED: `sc stop` returns while the service is STOP_PENDING. */
	const stopIfRunning = async (): Promise<Result<void, string>> => {
		const result = await run(["sc.exe", "stop", SERVICE_NAME]);
		const code = scErrorCode(result);
		if (code === ERROR_SERVICE_DOES_NOT_EXIST || code === ERROR_SERVICE_NOT_ACTIVE)
			return ok(undefined);
		if (result.code !== 0) {
			const failure = commandFailure(["sc.exe", "stop", SERVICE_NAME], result);
			return err(code === ERROR_ACCESS_DENIED ? accessHint(failure) : failure);
		}
		return pollUntil((q) => q.gone || q.state === "STOPPED", SCM_STOP_DEADLINE_MS, "stopped");
	};
	/** `sc delete`, then waits until SCM reports the service gone (error 1060). */
	const deleteAndWait = async (): Promise<Result<void, string>> => {
		const deleted = await sc(["delete", SERVICE_NAME]);
		if (!deleted.ok) return deleted;
		return pollUntil((q) => q.gone, SCM_DELETE_DEADLINE_MS, "deleted");
	};
	const startWithRetry = async (): Promise<Result<void, string>> => {
		// A service stopped for reconfiguration may still be in STOP_PENDING; give it a moment.
		for (let attempt = 0; ; attempt++) {
			const started = await sc(["start", SERVICE_NAME]);
			if (started.ok) return ok(undefined);
			if (attempt >= 10 || !/1056|1061/.test(started.error)) return started;
			await sleep(SCM_POLL_MS);
		}
	};
	const configArgs = (binPath: string, start: string, obj: string, displayName: string) => [
		"binPath=",
		binPath,
		"start=",
		start,
		"obj=",
		obj,
		"DisplayName=",
		displayName,
	];
	/** Puts the snapshotted configuration back and starts it again (#616). */
	const restorePrior = async (
		prior: ScmConfigSnapshot,
		primary: string,
	): Promise<Result<never, string>> => {
		const stopped = await stopIfRunning();
		const configured = stopped.ok
			? await sc([
					"config",
					SERVICE_NAME,
					...configArgs(prior.binPath, prior.start, prior.obj, prior.displayName),
				])
			: stopped;
		if (!configured.ok) {
			return err(
				`${primary}; rollback failed: restoring the previous configuration: ${configured.error}`,
			);
		}
		const started = await startWithRetry();
		if (!started.ok) {
			return err(
				`${primary}; rollback failed: starting the previous configuration: ${started.error}`,
			);
		}
		return err(`${primary}; restored and restarted the previous service configuration`);
	};
	/** Deletes a service this install just created, after a required step failed (#616). */
	const deleteFresh = async (primary: string): Promise<Result<never, string>> => {
		const stopped = await stopIfRunning();
		const deleted = stopped.ok ? await deleteAndWait() : stopped;
		if (!deleted.ok) {
			return err(`${primary}; rollback failed: deleting the new service: ${deleted.error}`);
		}
		return err(`${primary}; deleted the newly created service`);
	};

	let renderedPaths: ServicePaths | null = null;
	const manager = {
		kind: "scm" as const,
		unitPath: `HKLM\\SYSTEM\\CurrentControlSet\\Services\\${SERVICE_NAME}`,
		aclTargets: null as ScmAclTargets | null,
		binaryCopies: [] as BinaryCopy[],

		/** The service-owned `bound.exe` binPath runs (#665). */
		installedExecPath(paths: ServicePaths): string {
			return serviceBinary(paths.dataDir, "bound");
		},

		render(paths: ServicePaths): string {
			renderedPaths = paths;
			const helper = ctx.helperPath(paths);
			if (helper === null) {
				// install() refuses before touching SCM; nothing runs this text.
				manager.aclTargets = null;
				manager.binaryCopies = [];
				return "";
			}
			const execPath = manager.installedExecPath(paths);
			const sourceDir = win32.dirname(paths.execPath);
			manager.binaryCopies = SERVICE_BINARIES.map((name) => ({
				from: name === "bound" ? paths.execPath : win32.join(sourceDir, `${name}.exe`),
				to: serviceBinary(paths.dataDir, name),
			}));
			manager.aclTargets = {
				helperPath: helper,
				execPath,
				binDir: serviceBinDir(paths.dataDir),
				configDir: paths.configDir,
				dataDir: paths.dataDir,
				workDir: win32.dirname(paths.configDir),
				logsDir: win32.join(paths.workDir, "logs"),
				envFile: paths.envFile,
				user: ctx.user,
			};
			return `${quote(helper)} --exec ${quote(execPath)} --config-dir ${quote(paths.configDir)}`;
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

		async prepareDataDir(): Promise<Result<string[], string>> {
			const usable = usableTargets();
			if (!usable.ok) return usable;
			try {
				return ok(await prepare(usable.value.dataDir, usable.value.configDir));
			} catch (error) {
				return err(errorText(error));
			}
		},

		async createPrivateFile(path: string): Promise<void> {
			await createPrivateFile(path, { run: ctx.aclRunner });
		},

		async install(
			unitText: string,
			opts: { linger: boolean; replace: boolean },
		): Promise<Result<string[], string>> {
			const usable = usableTargets();
			if (!usable.ok) return usable;
			const targets = usable.value;
			const warnings: string[] = [];
			const config = configArgs(unitText, "auto", SERVICE_ACCOUNT, SERVICE_DISPLAY_NAME);
			let prior: ScmConfigSnapshot | null = null;
			if (opts.replace) {
				const qc = await sc(["qc", SERVICE_NAME]);
				if (!qc.ok) return err(`reading the current service configuration failed: ${qc.error}`);
				prior = parseScQc(qc.value.stdout);
				if (prior === null) {
					return err("`sc.exe qc Bound` printed no BINARY_PATH_NAME; refusing to reconfigure");
				}
				const stopped = await stopIfRunning();
				if (!stopped.ok) return stopped;
				const configured = await sc(["config", SERVICE_NAME, ...config]);
				if (!configured.ok) return restorePrior(prior, configured.error);
			} else {
				const created = await sc(["create", SERVICE_NAME, ...config]);
				if (!created.ok) return created;
			}
			const undo = (primary: string) =>
				prior === null ? deleteFresh(primary) : restorePrior(prior, primary);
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
			try {
				if (!exists(targets.dataDir))
					warnings.push(...(await prepare(targets.dataDir, targets.configDir)));
				for (const dir of [targets.logsDir, targets.binDir]) if (!exists(dir)) mkdir(dir);
			} catch (error) {
				return undo(`creating the service directories failed: ${errorText(error)}`);
			}
			try {
				if (
					ctx.materializeHelper &&
					ctx.materializeHelper(
						renderedPaths ??
							(() => {
								throw new Error("service paths unavailable");
							})(),
					) !== targets.helperPath
				)
					throw new Error("the service helper changed path during installation");
				if (!exists(targets.helperPath))
					throw new Error(`bound-service.exe was not found at ${targets.helperPath}`);
			} catch (error) {
				return undo(`materializing the service helper failed: ${errorText(error)}`);
			}
			// The service is stopped (or not yet started), so its copies are not mapped.
			// Re-running install from the service copy itself copies nothing onto itself.
			const copies = manager.binaryCopies.filter(
				(copy, index) => (index === 0 || exists(copy.from)) && !sameWin32File(copy.from, copy.to),
			);
			try {
				if (copies.length > 0) installBinaries(copies);
			} catch (error) {
				return undo(`copying the binaries into ${targets.binDir} failed: ${errorText(error)}`);
			}
			for (const argv of aclCommands(targets)) {
				const result = await run(argv);
				if (result.code !== 0) {
					const failure = commandFailure(argv, result);
					if (argv[1] === targets.envFile) return undo(accessHint(failure));
					warnings.push(failure);
				}
			}
			const vaultKey = win32.join(targets.dataDir, VAULT_KEY_FILE_NAME);
			if (exists(vaultKey) && !(ctx.isUnlinkedFile ?? isUnlinkedFile)(vaultKey)) {
				warnings.push(
					`${vaultKey} is a link, has more than one name, or could not be checked, so the service was not given access to it. If the service cannot read it, it will not start.`,
				);
			} else if (exists(vaultKey)) {
				const argv = vaultKeyAclCommand(vaultKey);
				const result = await run(argv);
				// Not fatal: a file the service itself wrote on an older version refuses this
				// grant, and the service can already read it.
				if (result.code !== 0)
					warnings.push(
						`${commandFailure(argv, result)}\nUnless the service wrote this file itself, it cannot read its vault key and will not start. Run the command above as the account that first ran Bound.`,
					);
			}
			// Before the first start, so the service's own access check knows the operator (#877).
			const unrecorded = await ctx.recordOperator?.(targets.dataDir);
			if (unrecorded) warnings.push(unrecorded);
			const started = await startWithRetry();
			if (!started.ok) return undo(started.error);
			return ok(warnings);
		},

		async uninstall(): Promise<Result<void, string>> {
			const stopped = await stopIfRunning();
			if (!stopped.ok) return stopped;
			return deleteAndWait();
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

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
