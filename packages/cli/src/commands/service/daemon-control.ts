// Daemon-side control (#532). A `boundless` session's shell is OS-sandboxed:
// it cannot signal the daemon, write `<data_dir>/daemon.restart`, or copy a
// build into the install dir. The daemon runs outside that sandbox, so it
// restarts itself (SIGUSR2 to its own pid, or its own restart control file on
// Windows; both drain first, #530) and starts the local-build upgrade (#531)
// as a detached `bound service upgrade --local` that outlives the restart.

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	closeSync,
	existsSync,
	openSync,
	readFileSync,
	readSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import type {
	DaemonControl,
	DaemonControlResult,
	DaemonControlStatus,
	DaemonRolloverCaller,
	DaemonRolloverOutcome,
	DaemonServiceEnvChange,
	DaemonServiceEnvCheck,
	Result,
} from "@bound/shared";
import { getBuildInfo } from "@bound/shared";
import { errorMessage } from "../../lib/cli-app.js";
import { isPidAlive } from "../../lib/pid.js";
import {
	type OperationalEnvPlan,
	planOperationalEnvChange,
	readServiceEnvFile,
	type ServiceEnv,
	writeServiceEnvFile,
} from "./env-file.js";
import { SUPERVISED_ENV } from "./exit-codes.js";
import {
	bunCommandRunner,
	type CommandResult,
	DEFAULT_UNIT_PATH,
	type ServiceManager,
	selectServiceManager,
	writeUnitFile,
} from "./manager.js";
import {
	type BinaryVersion,
	binaryDowngrade,
	daemonRestartFile,
	describeBinaryVersion,
	resolveServicePaths,
	type ServicePaths,
	supervisorReexecFile,
} from "./paths.js";
import {
	daemonRolloverHandoffPath,
	type RolloverHandoff,
	writeHandoffFile,
} from "./rollover-notice.js";
import { readSupervisorState, type SupervisorState, supervisorCan } from "./supervisor-state.js";
import { preflight, probeBinaryVersion, releaseTarget, spawnPreflight } from "./upgrade.js";

/** Where the detached rollover upgrade records its {@link DaemonRolloverOutcome}. */
export function daemonRolloverOutcomePath(dataDir: string): string {
	return join(dataDir, "daemon-rollover-outcome.json");
}

/** The detached rollover upgrade's stdout/stderr. */
export function daemonRolloverLogPath(dataDir: string): string {
	return join(dataDir, "daemon-rollover.log");
}

/**
 * Where a `service_env` change records what the respawned daemon must see
 * (#751): per key a SHA-256 of the value (null for an unset key), never the
 * value itself, plus the check's outcome.
 */
export function serviceEnvCheckPath(dataDir: string): string {
	return join(dataDir, "service-env-check.json");
}

/** The on-disk {@link serviceEnvCheckPath} record. */
export interface ServiceEnvCheckRecord {
	requested_at: string;
	requested_by_pid: number;
	/** Key -> sha256(value), or null when the change removed the key. */
	expected: Record<string, string | null>;
	status: "pending" | "applied" | "mismatch";
	mismatched: string[];
	checked_at: string | null;
	checked_pid: number | null;
}

function sha256(value: string): string {
	return new Bun.CryptoHasher("sha256").update(value).digest("hex");
}

/** The record at `path`, or null when it is absent or malformed. */
export function readServiceEnvCheck(path: string): ServiceEnvCheckRecord | null {
	if (!existsSync(path)) return null;
	try {
		const raw = JSON.parse(readFileSync(path, "utf-8")) as Partial<ServiceEnvCheckRecord>;
		if (
			typeof raw.requested_at !== "string" ||
			typeof raw.requested_by_pid !== "number" ||
			typeof raw.expected !== "object" ||
			raw.expected === null ||
			(raw.status !== "pending" && raw.status !== "applied" && raw.status !== "mismatch")
		) {
			return null;
		}
		return {
			requested_at: raw.requested_at,
			requested_by_pid: raw.requested_by_pid,
			expected: raw.expected,
			status: raw.status,
			mismatched: Array.isArray(raw.mismatched) ? raw.mismatched : [],
			checked_at: typeof raw.checked_at === "string" ? raw.checked_at : null,
			checked_pid: typeof raw.checked_pid === "number" ? raw.checked_pid : null,
		};
	} catch {
		return null;
	}
}

function writeServiceEnvCheck(path: string, record: ServiceEnvCheckRecord): void {
	const tmp = `${path}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(record, null, "\t")}\n`, { mode: 0o600 });
	renameSync(tmp, path);
}

/**
 * Compares a pending check against `env` (the respawned daemon's own
 * `process.env`). Null when there is nothing to check: no record, already
 * checked, or written by this same process (it has not restarted yet).
 */
export function evaluateServiceEnvCheck(
	record: ServiceEnvCheckRecord | null,
	env: NodeJS.ProcessEnv,
	pid: number,
	now: Date,
): ServiceEnvCheckRecord | null {
	if (!record || record.status !== "pending" || record.requested_by_pid === pid) return null;
	const mismatched = Object.entries(record.expected)
		.filter(([key, digest]) => {
			const actual = env[key];
			return digest === null
				? actual !== undefined
				: actual === undefined || sha256(actual) !== digest;
		})
		.map(([key]) => key)
		.sort();
	return {
		...record,
		status: mismatched.length === 0 ? "applied" : "mismatch",
		mismatched,
		checked_at: now.toISOString(),
		checked_pid: pid,
	};
}

function publicCheck(record: ServiceEnvCheckRecord | null): DaemonServiceEnvCheck | null {
	if (!record) return null;
	return {
		requested_at: record.requested_at,
		status: record.status,
		keys: Object.keys(record.expected).sort(),
		mismatched: record.mismatched,
		checked_at: record.checked_at,
		checked_pid: record.checked_pid,
	};
}

/** Delay before the restart signal, so the HTTP response or tool result goes out first. */
const SIGNAL_DELAY_MS = 250;
const VERSION_PROBE_TIMEOUT_MS = 15_000;

export interface DaemonControlOptions {
	readonly configDir: string;
	readonly execPath: string;
	/** Entry module; a non-compiled entry means the daemon runs from source. */
	readonly main: string;
	readonly env: NodeJS.ProcessEnv;
	readonly platform: NodeJS.Platform;
	readonly arch: string;
	/** This daemon's pid. */
	readonly pid: number;
	/**
	 * Runs after a rollover with a caller has been handed off (#577), so this
	 * daemon can deliver the notice itself when the upgrade fails before it
	 * restarts anything.
	 */
	readonly onRolloverLaunched?: () => void;
	/**
	 * Where the boot-time `service_env` check reports (#751): `warn` for a
	 * mismatch, `info` when the change applied. Key names only.
	 */
	readonly log?: (level: "info" | "warn", message: string, meta: Record<string, unknown>) => void;
}

export interface DaemonControlDeps {
	readState: (stateFile: string) => SupervisorState | null;
	isAlive: (pid: number) => boolean;
	/** Sends SIGUSR2 to this daemon (POSIX). */
	signalRestart: (pid: number) => void;
	/** Writes the Windows restart control file. */
	writeRestartFile: (path: string, pid: number) => void;
	/** Runs `argv` and collects its output (the `--version` probe). */
	run: (argv: string[]) => Promise<CommandResult>;
	/** `service preflight` of `binary` against a copy of the live database. */
	preflight: (paths: ServicePaths, binary: string) => Promise<Result<void, string>>;
	/** Starts the detached upgrade; it must outlive this process. */
	launch: (execPath: string, argv: string[], logFile: string, env: NodeJS.ProcessEnv) => void;
	readOutcome: (path: string) => DaemonRolloverOutcome | null;
	removeOutcome: (path: string) => void;
	/** Records who asked for the rollover (#577). */
	writeHandoff: (path: string, handoff: RolloverHandoff) => void;
	removeHandoff: (path: string) => void;
	/** This daemon's version, commit, and build time (when stamped). */
	buildInfo: () => { version: string; commitHash: string; buildTime?: string };
	now: () => Date;
	newId: () => string;
	/** Runs `fn` shortly, after the caller's reply is out. */
	defer: (fn: () => void) => void;
	/** Reads `<data_dir>/service.env` (refuses a group/world-readable file). */
	readEnvFile: (path: string) => Result<ServiceEnv, string>;
	/** Writes `<data_dir>/service.env` atomically at 0600. */
	writeEnvFile: (path: string, env: ServiceEnv) => void;
	readEnvCheck: (path: string) => ServiceEnvCheckRecord | null;
	writeEnvCheck: (path: string, record: ServiceEnvCheckRecord) => void;
	/** This platform's per-user service manager (launchd, systemd) for `service_reinstall` (#654). */
	serviceManager: (platform: NodeJS.Platform) => Result<ServiceManager, string>;
	/** The installed unit file's text, or null when there is none. */
	readUnitText: (path: string) => string | null;
	/** Writes the unit file atomically. */
	writeUnit: (path: string, text: string) => void;
	/** What `binary --version` reports, or null (#776's downgrade guard). */
	probeVersion: (binary: string) => Promise<BinaryVersion | null>;
	/** Writes `<data_dir>/supervisor.reexec`, asking the supervisor to drain and re-exec (#751). */
	requestReexec: (path: string) => void;
}

function readFirstBytes(path: string, count: number): Uint8Array {
	const fd = openSync(path, "r");
	try {
		const buf = new Uint8Array(count);
		const read = readSync(fd, buf, 0, count, 0);
		return buf.subarray(0, read);
	} finally {
		closeSync(fd);
	}
}

/** True for an ELF, Mach-O (thin or fat), or PE executable header. */
export function isNativeExecutableHeader(head: Uint8Array): boolean {
	if (head.length < 4) return head.length >= 2 && head[0] === 0x4d && head[1] === 0x5a;
	const word =
		((head[0] ?? 0) << 24) | ((head[1] ?? 0) << 16) | ((head[2] ?? 0) << 8) | (head[3] ?? 0);
	const u32 = word >>> 0;
	return (
		u32 === 0x7f454c46 || // ELF
		u32 === 0xfeedface ||
		u32 === 0xfeedfacf ||
		u32 === 0xcefaedfe ||
		u32 === 0xcffaedfe || // Mach-O
		u32 === 0xcafebabe || // Mach-O universal
		(head[0] === 0x4d && head[1] === 0x5a) // PE "MZ"
	);
}

function isFile(path: string): boolean {
	try {
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

function sameFile(a: string, b: string): boolean {
	try {
		return realpathSync(a) === realpathSync(b);
	} catch {
		return false;
	}
}

async function runCollect(argv: string[]): Promise<CommandResult> {
	try {
		const proc = Bun.spawn({
			cmd: argv,
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
			timeout: VERSION_PROBE_TIMEOUT_MS,
		});
		const [stdout, stderr, code] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		return { code, stdout, stderr };
	} catch (error) {
		return { code: 127, stdout: "", stderr: errorMessage(error) };
	}
}

/** The outcome at `path`, or null when it is absent or malformed. */
export function readOutcomeJson(path: string): DaemonRolloverOutcome | null {
	if (!existsSync(path)) return null;
	try {
		const raw = JSON.parse(readFileSync(path, "utf-8")) as Partial<DaemonRolloverOutcome>;
		if (typeof raw.version !== "string" || typeof raw.ok !== "boolean") return null;
		return {
			version: raw.version,
			ok: raw.ok,
			error: typeof raw.error === "string" ? raw.error : null,
			finished_at: typeof raw.finished_at === "string" ? raw.finished_at : "",
		};
	} catch {
		return null;
	}
}

function launchDetached(
	execPath: string,
	argv: string[],
	logFile: string,
	env: NodeJS.ProcessEnv,
): void {
	const log = openSync(logFile, "a");
	try {
		const child = spawn(execPath, argv, { detached: true, stdio: ["ignore", log, log], env });
		child.unref();
	} finally {
		closeSync(log);
	}
}

function productionDeps(): DaemonControlDeps {
	return {
		readState: readSupervisorState,
		isAlive: (pid) => isPidAlive(pid),
		signalRestart: (pid) => process.kill(pid, "SIGUSR2"),
		writeRestartFile: (path, pid) => writeFileSync(path, String(pid)),
		run: runCollect,
		preflight: (paths, binary) => preflight({ runPreflight: spawnPreflight }, paths, binary),
		launch: launchDetached,
		readOutcome: readOutcomeJson,
		removeOutcome: (path) => rmSync(path, { force: true }),
		writeHandoff: writeHandoffFile,
		removeHandoff: (path) => rmSync(path, { force: true }),
		buildInfo: getBuildInfo,
		now: () => new Date(),
		newId: randomUUID,
		defer: (fn) => {
			setTimeout(fn, SIGNAL_DELAY_MS);
		},
		readEnvFile: (path) => readServiceEnvFile(path),
		writeEnvFile: writeServiceEnvFile,
		readEnvCheck: readServiceEnvCheck,
		writeEnvCheck: writeServiceEnvCheck,
		serviceManager: (platform) =>
			selectServiceManager(platform, bunCommandRunner, process.getuid?.() ?? 0),
		readUnitText: (path) => (existsSync(path) ? readFileSync(path, "utf-8") : null),
		writeUnit: writeUnitFile,
		probeVersion: probeBinaryVersion,
		requestReexec: (path) => writeFileSync(path, ""),
	};
}

const refused = (error: string): DaemonControlResult => ({ ok: false, kind: "refused", error });
const invalid = (error: string): DaemonControlResult => ({ ok: false, kind: "invalid", error });
const failed = (error: string): DaemonControlResult => ({ ok: false, kind: "failed", error });

export function createDaemonControl(
	options: DaemonControlOptions,
	overrides: Partial<DaemonControlDeps> = {},
): DaemonControl {
	const deps: DaemonControlDeps = { ...productionDeps(), ...overrides };
	const paths = resolveServicePaths(
		options.configDir,
		options.execPath,
		options.main,
		options.platform,
	);
	const outcomeFile = daemonRolloverOutcomePath(paths.dataDir);
	const handoffFile = daemonRolloverHandoffPath(paths.dataDir);
	const envCheckFile = serviceEnvCheckPath(paths.dataDir);
	const exe = options.platform === "win32" ? ".exe" : "";
	// One restart per process: after the signal the daemon is draining.
	let requested: string | null = null;
	const ROLLOVER_IN_PROGRESS = "a rollover is already in progress";
	const REINSTALL_IN_PROGRESS = "a service reinstall is already in progress";

	// #751: a respawned daemon checks the last service_env change against its own env.
	if (options.env[SUPERVISED_ENV] === "1") {
		try {
			const checked = evaluateServiceEnvCheck(
				deps.readEnvCheck(envCheckFile),
				options.env,
				options.pid,
				deps.now(),
			);
			if (checked) {
				deps.writeEnvCheck(envCheckFile, checked);
				const keys = Object.keys(checked.expected).sort();
				if (checked.status === "mismatch") {
					options.log?.(
						"warn",
						"[daemon] service_env change did not reach this daemon; it applies at next supervisor restart",
						{ keys, mismatched: checked.mismatched },
					);
				} else {
					options.log?.("info", "[daemon] service_env change applied", { keys });
				}
			}
		} catch (error) {
			options.log?.("warn", "[daemon] service_env check failed", { error: errorMessage(error) });
		}
	}

	/** Null when `bound supervise` runs this daemon; otherwise why not. */
	function supervisionProblem(): string | null {
		if (options.env[SUPERVISED_ENV] !== "1") {
			return "this daemon is not running under `bound supervise`, so nothing would respawn it; install it with `bound service install`";
		}
		const state = deps.readState(paths.stateFile);
		if (!state) return `no supervisor state at ${paths.stateFile}`;
		if (state.childPid !== options.pid) {
			return `${paths.stateFile} names daemon pid ${state.childPid ?? "none"}, not this daemon (pid ${options.pid})`;
		}
		if (!deps.isAlive(state.supervisorPid)) {
			return `the supervisor (pid ${state.supervisorPid}) is not running`;
		}
		return null;
	}

	function guard(): string | null {
		return requested ?? supervisionProblem();
	}

	function requestRestart(): void {
		requested = "a restart is already in progress";
		deps.defer(() => {
			try {
				if (options.platform === "win32") {
					deps.writeRestartFile(daemonRestartFile(paths.dataDir), options.pid);
				} else {
					deps.signalRestart(options.pid);
				}
			} catch {
				// The caller already has its answer; the next status() shows the daemon still up.
				requested = null;
			}
		});
	}

	/** The `bound` binary in `path`: the file itself, or `bound`/`bound-<target>` in a directory. */
	function locateBinary(path: string): Result<string, string> {
		if (!existsSync(path)) return { ok: false, error: `${path} does not exist` };
		if (statSync(path).isDirectory()) {
			const target = releaseTarget(options.platform, options.arch);
			const names = [`bound${exe}`, ...(target.ok ? [`bound-${target.value}${exe}`] : [])];
			const found = names.map((name) => join(path, name)).find(isFile);
			return found
				? { ok: true, value: found }
				: { ok: false, error: `${path} has no ${names.join(" or ")}` };
		}
		if (!isFile(path)) return { ok: false, error: `${path} is not a regular file` };
		return { ok: true, value: path };
	}

	return {
		status(): DaemonControlStatus {
			const problem = guard();
			const commit = deps.buildInfo().commitHash;
			const state = deps.readState(paths.stateFile);
			return {
				supervised: supervisionProblem() === null,
				reason: problem,
				pid: options.pid,
				commit,
				binary: paths.execPath,
				supervisor: state
					? {
							pid: state.supervisorPid,
							startedAt: state.startedAt,
							commit: state.commit,
							capabilities: state.capabilities ?? [],
							stale: state.commit !== commit,
						}
					: null,
				lastRollover: deps.readOutcome(outcomeFile),
				lastServiceEnv: publicCheck(deps.readEnvCheck(envCheckFile)),
			};
		},

		async restart() {
			const problem = guard();
			if (problem) return refused(`restart refused: ${problem}`);
			requestRestart();
			return {
				ok: true,
				message: `Restart requested (daemon pid ${options.pid}). The daemon drains in-flight turns, exits, and \`bound supervise\` respawns it.`,
			};
		},

		async rollover(path: string, caller?: DaemonRolloverCaller) {
			const problem = guard();
			if (problem) return refused(`rollover refused: ${problem}`);
			// #617: reserve the slot before the first await, so a second rollover (or a
			// restart) arriving while this one probes `--version` or runs preflight is
			// refused instead of launching a second upgrade. Any non-launch exit clears it.
			requested = ROLLOVER_IN_PROGRESS;
			let result: DaemonControlResult;
			try {
				result = await prepareAndLaunch(path, caller);
			} catch (error) {
				requested = null;
				throw error;
			}
			if (!result.ok) requested = null;
			return result;
		},

		async setServiceEnv(change: DaemonServiceEnvChange) {
			const problem = guard();
			if (problem) return refused(`service_env refused: ${problem}`);
			if (options.platform === "win32") {
				return refused(
					"service_env refused: on Windows the service account can only read service.env; change it from an elevated terminal with `bound service install --env KEY=VALUE`",
				);
			}
			const prepared = prepareEnvChange("service_env", change);
			if (!prepared.ok) return prepared.error;
			const committed = commitEnvChange(prepared.value);
			if (!committed.ok) return committed.error;
			requestRestart();
			const state = deps.readState(paths.stateFile);
			const respawn = supervisorCan(state, "env-reread")
				? "`bound supervise` respawns it with the new environment."
				: `the supervisor (pid ${state?.supervisorPid ?? "unknown"}, commit ${state?.commit ?? "unknown"}) does not report re-reading service.env on respawn, so the change applies at next supervisor restart (the next \`bound service upgrade\` re-execs a supervisor that supports it; otherwise \`bound service stop\` then \`bound service start\`).`;
			return {
				ok: true,
				message: `${describeEnvChange(prepared.value)} Restart requested (daemon pid ${options.pid}): the daemon drains in-flight turns, exits, and ${respawn}${committed.value}`,
			};
		},

		async reinstallService(change?: DaemonServiceEnvChange) {
			const problem = guard();
			if (problem) return refused(`service_reinstall refused: ${problem}`);
			// Reserve the slot before the first await (as rollover does, #617), so a
			// restart, rollover, service_env, or second reinstall arriving while this
			// one probes `--version` or runs `daemon-reload` is refused. Every exit
			// that does not end in a drain request releases it, including a throw.
			requested = REINSTALL_IN_PROGRESS;
			let result: DaemonControlResult;
			try {
				result = await reinstall(
					change && (change.set.length > 0 || change.unset.length > 0) ? change : undefined,
				);
			} catch (error) {
				requested = null;
				throw error;
			}
			if (!result.ok) requested = null;
			return result;
		},
	};

	interface PreparedEnvChange {
		readonly next: ServiceEnv;
		readonly plan: OperationalEnvPlan;
		readonly removed: readonly string[];
	}

	/**
	 * Validates a `service_env` change against the allowlist and merges it into
	 * the current `service.env` in memory; writes nothing. Other keys are kept.
	 */
	function prepareEnvChange(
		label: string,
		change: DaemonServiceEnvChange,
	): Result<PreparedEnvChange, DaemonControlResult> {
		const plan = planOperationalEnvChange(change);
		if (!plan.ok) return { ok: false, error: invalid(plan.error) };
		const existing = deps.readEnvFile(paths.envFile);
		if (!existing.ok) return { ok: false, error: refused(`${label} refused: ${existing.error}`) };
		const next = new Map(existing.value);
		for (const [key, value] of plan.value.set) next.set(key, value);
		const removed = plan.value.unset.filter((key) => next.delete(key));
		return { ok: true, value: { next, plan: plan.value, removed } };
	}

	/** Writes the merged `service.env` and the #751 check record; returns the check note. */
	function commitEnvChange(prepared: PreparedEnvChange): Result<string, DaemonControlResult> {
		try {
			deps.writeEnvFile(paths.envFile, prepared.next);
		} catch (error) {
			return {
				ok: false,
				error: failed(`writing ${paths.envFile} failed: ${errorMessage(error)}`),
			};
		}
		// #751: record what the respawned daemon must see (digests, never values).
		const expected: Record<string, string | null> = {};
		for (const [key, value] of prepared.plan.set) expected[key] = sha256(value);
		for (const key of prepared.plan.unset) expected[key] = null;
		try {
			deps.writeEnvCheck(envCheckFile, {
				requested_at: deps.now().toISOString(),
				requested_by_pid: options.pid,
				expected,
				status: "pending",
				mismatched: [],
				checked_at: null,
				checked_pid: null,
			});
		} catch (error) {
			return {
				ok: true,
				value: ` Recording the post-respawn check failed (${errorMessage(error)}), so nothing will confirm it.`,
			};
		}
		return {
			ok: true,
			value:
				" `daemon status` reports whether the respawned daemon sees the change as lastServiceEnv.",
		};
	}

	/** `Updated <file>: set A; unset B.` Key names only. */
	function describeEnvChange(prepared: PreparedEnvChange): string {
		const { plan, removed } = prepared;
		const parts = [
			...(plan.set.size > 0 ? [`set ${[...plan.set.keys()].join(", ")}`] : []),
			...(plan.unset.length > 0
				? [
						`unset ${plan.unset.join(", ")}${removed.length < plan.unset.length ? " (absent keys left as they were)" : ""}`,
					]
				: []),
		];
		return `Updated ${paths.envFile}: ${parts.join("; ")}.`;
	}

	/**
	 * `service_reinstall` (#654) after the supervision guard: re-renders the
	 * launchd plist or systemd user unit for this daemon's installed binary and
	 * config dir, optionally applies an allowlisted `service_env` change, then
	 * has the supervisor drain the daemon once and re-exec into that binary.
	 * Everything is validated before the first write. Windows SCM registration
	 * needs elevation, so it is refused there.
	 */
	async function reinstall(
		change: DaemonServiceEnvChange | undefined,
	): Promise<DaemonControlResult> {
		const no = (why: string) => refused(`service_reinstall refused: ${why}`);
		if (options.platform === "win32") {
			return no(
				"on Windows the service is registered with the Service Control Manager, which needs elevation; run `bound service install` from an elevated terminal",
			);
		}
		if (paths.scriptPath !== null) {
			return no(
				`this daemon runs from source (${paths.scriptPath}); the service unit must name a compiled bound binary`,
			);
		}
		let envChange: PreparedEnvChange | null = null;
		if (change) {
			const prepared = prepareEnvChange("service_reinstall", change);
			if (!prepared.ok) return prepared.error;
			envChange = prepared.value;
		}
		const state = deps.readState(paths.stateFile);
		if (state && state.binary !== paths.execPath) {
			return no(`the supervisor runs ${state.binary}, not this daemon's ${paths.execPath}`);
		}
		const selected = deps.serviceManager(options.platform);
		if (!selected.ok) return no(selected.error);
		const mgr = selected.value;
		let current: string | null;
		try {
			current = deps.readUnitText(mgr.unitPath);
		} catch (error) {
			return failed(`reading ${mgr.unitPath} failed: ${errorMessage(error)}`);
		}
		if (current === null) {
			return no(
				`no ${mgr.kind} service is installed at ${mgr.unitPath}; run \`bound service install\` first`,
			);
		}
		const installed = mgr.parseInstalled(current);
		if (!installed) {
			return no(
				`${mgr.unitPath} was not written by bound; replace it with \`bound service install --force\` from a terminal`,
			);
		}
		if (installed.configDir !== paths.configDir) {
			return no(
				`${mgr.unitPath} runs --config-dir ${installed.configDir}, not this daemon's ${paths.configDir}; change it with \`bound service install --force\` from a terminal`,
			);
		}
		const build = deps.buildInfo();
		const incoming: BinaryVersion = {
			version: build.version,
			commit: build.commitHash,
			...(build.buildTime && build.buildTime !== "unknown" ? { buildTime: build.buildTime } : {}),
		};
		let replacing = "";
		if (installed.execPath !== paths.execPath) {
			// #776: never point the service at an older build than the one it runs.
			const replaced = await deps.probeVersion(installed.execPath);
			const downgrade = binaryDowngrade(replaced, incoming);
			if (downgrade !== null) {
				return no(
					`${mgr.unitPath} runs ${installed.execPath} (${describeBinaryVersion(replaced)}), and this daemon's ${paths.execPath} is ${describeBinaryVersion(incoming)} (${downgrade}); run \`bound service upgrade\` to change the service's version, or \`bound service install --force\` from a terminal`,
				);
			}
			replacing = `, replacing ${installed.execPath} (${describeBinaryVersion(replaced)})`;
		}

		const unit = mgr.render(paths, {
			home: options.env.HOME ?? homedir(),
			path: options.env.PATH ?? DEFAULT_UNIT_PATH,
		});
		const changed = unit !== current;
		const notes: string[] = [];
		let envNote = "";
		if (envChange) {
			const committed = commitEnvChange(envChange);
			if (!committed.ok) return committed.error;
			envNote = `${describeEnvChange(envChange)}${committed.value}`;
		}
		const envWritten = envChange
			? ` ${paths.envFile} was already updated and applies at the next restart.`
			: "";
		if (changed) {
			try {
				deps.writeUnit(mgr.unitPath, unit);
			} catch (error) {
				return failed(`writing ${mgr.unitPath} failed: ${errorMessage(error)}.${envWritten}`);
			}
			if (mgr.kind === "systemd") {
				const argv = ["systemctl", "--user", "daemon-reload"];
				const reload = await deps.run(argv);
				notes.push(
					reload.code === 0
						? "systemd reloaded the unit."
						: `\`${argv.join(" ")}\` exited ${reload.code}, so systemd loads the new unit at its next reload.`,
				);
			} else {
				notes.push(
					"launchd reads the new plist the next time it loads the agent (login or `bound service install`).",
				);
			}
		}
		const wrote = changed
			? `Rewrote ${mgr.unitPath} for ${paths.execPath} (${describeBinaryVersion(incoming)})${replacing}.`
			: `${mgr.unitPath} already matches ${paths.execPath} (${describeBinaryVersion(incoming)}); left it unchanged.`;
		if (envNote) notes.push(envNote);

		if (supervisorCan(state, "reexec")) {
			requested = REINSTALL_IN_PROGRESS;
			deps.defer(() => {
				try {
					deps.requestReexec(supervisorReexecFile(paths.dataDir));
				} catch {
					requested = null;
				}
			});
			return {
				ok: true,
				message: [
					wrote,
					...notes,
					`Re-exec requested: the supervisor (pid ${state?.supervisorPid}) drains this daemon (pid ${options.pid}), then replaces itself with ${paths.execPath} and starts a new daemon. \`daemon status\` shows the new supervisor commit.`,
				].join(" "),
			};
		}
		requestRestart();
		const envStale =
			envChange && !supervisorCan(state, "env-reread")
				? ["The service.env change also waits for that restart."]
				: [];
		return {
			ok: true,
			message: [
				wrote,
				...notes,
				`The supervisor (pid ${state?.supervisorPid ?? "unknown"}, commit ${state?.commit ?? "unknown"}) cannot re-exec itself, so only the daemon restarts (drained); supervisor changes apply at the next service-manager restart (\`bound service stop\` then \`bound service start\`).`,
				...envStale,
			].join(" "),
		};
	}

	/** The rollover after its slot is reserved: validation, preflight, and the detached launch. */
	async function prepareAndLaunch(
		path: string,
		caller: DaemonRolloverCaller | undefined,
	): Promise<DaemonControlResult> {
		{
			if (paths.scriptPath !== null) {
				return refused(
					`rollover refused: this daemon runs from source (${paths.scriptPath}); rollover replaces an installed compiled binary`,
				);
			}
			const state = deps.readState(paths.stateFile);
			if (state && state.binary !== paths.execPath) {
				return refused(
					`rollover refused: the supervisor runs ${state.binary}, not this daemon's ${paths.execPath}`,
				);
			}
			if (path.trim() === "" || !isAbsolute(path)) {
				return invalid(
					`path must be absolute (the daemon's working directory is not the caller's): ${JSON.stringify(path)}`,
				);
			}
			const binary = locateBinary(path);
			if (!binary.ok) return invalid(binary.error);
			if (sameFile(binary.value, paths.execPath)) {
				return invalid(
					`${binary.value} is the installed binary ${paths.execPath}; point at a build output instead`,
				);
			}

			let head: Uint8Array;
			try {
				head = readFirstBytes(binary.value, 4);
			} catch (error) {
				return invalid(`reading ${binary.value} failed: ${errorMessage(error)}`);
			}
			if (!isNativeExecutableHeader(head)) {
				return invalid(`${binary.value} is not a compiled executable`);
			}
			const version = await deps.run([binary.value, "--version"]);
			const versionLine = version.stdout.trim().split("\n")[0] ?? "";
			if (version.code !== 0 || !/^bound \S+/.test(versionLine)) {
				const detail = (version.stderr.trim() || version.stdout.trim()).slice(0, 300);
				return invalid(
					`${binary.value} is not a bound binary: \`--version\` exited ${version.code}${detail ? ` (${detail})` : ""}`,
				);
			}

			let checked: Result<void, string>;
			try {
				checked = await deps.preflight(paths, binary.value);
			} catch (error) {
				checked = { ok: false, error: errorMessage(error) };
			}
			if (!checked.ok) {
				return refused(
					`rollover refused: ${binary.value} failed service preflight; the installed binaries are unchanged:\n${checked.error}`,
				);
			}

			const logFile = daemonRolloverLogPath(paths.dataDir);
			const targetVersion = versionLine.split(" ")[1] ?? "local";
			let handoff: RolloverHandoff | null = null;
			try {
				deps.removeOutcome(outcomeFile);
				deps.removeHandoff(handoffFile);
				if (caller) {
					const build = deps.buildInfo();
					handoff = {
						id: deps.newId(),
						thread_id: caller.threadId,
						user_id: caller.userId,
						previous_version: build.version,
						previous_commit: build.commitHash,
						target_version: targetVersion,
						target_commit: /\(([^,\s)]+)/.exec(versionLine)?.[1] ?? null,
						started_at: deps.now().toISOString(),
						handled_at: null,
						disposition: null,
						disposition_reason: null,
					};
					deps.writeHandoff(handoffFile, handoff);
				}
				deps.launch(
					paths.execPath,
					[
						"service",
						"upgrade",
						"--config-dir",
						paths.configDir,
						"--local",
						path,
						"--version",
						targetVersion,
						"--outcome-file",
						outcomeFile,
					],
					logFile,
					options.env,
				);
			} catch (error) {
				if (handoff) {
					try {
						deps.removeHandoff(handoffFile);
					} catch {
						// Best effort: the stale handoff expires on its own.
					}
				}
				return failed(`starting the upgrade failed: ${errorMessage(error)}`);
			}
			if (handoff) options.onRolloverLaunched?.();
			return {
				ok: true,
				message: [
					`Rollover to ${versionLine} started: preflight passed, and a detached \`bound service upgrade --local ${path}\` now swaps the binaries, restarts this daemon (draining in-flight turns), watches the new daemon, and rolls back on failure.`,
					`Log: ${logFile}. Outcome: ${outcomeFile}, also reported as lastRollover by the daemon tool's status action once the daemon is back.`,
					...(handoff
						? [
								`When the rollover finishes (success or rollback), the daemon that comes up wakes thread ${handoff.thread_id} once with the outcome.`,
							]
						: []),
				].join("\n"),
			};
		}
	}
}
