import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { searchLogDir } from "@bound/shared";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import type { CliIO } from "../../../lib/cli-app";
import { writeServiceEnvFile } from "../env-file";
import {
	RESTART_EXIT_CODE,
	SERVICE_RELAUNCH_ENV,
	SUPERVISOR_RELAUNCH_EXIT_CODE,
} from "../exit-codes";
import {
	daemonRestartFile,
	daemonStopFile,
	resolveServicePaths,
	type ServicePaths,
	supervisorReexecFile,
	supervisorStopFile,
} from "../paths";
import {
	type ChildHandle,
	daemonArgv,
	runSupervisor,
	type SupervisorDeps,
	type SupervisorSignal,
	signalExitCode,
	supervisorArgv,
	supervisorCapabilities,
} from "../supervisor";
import { readSupervisorState, supervisorCan } from "../supervisor-state";

const FIXTURE = join(import.meta.dir, "fixtures", "fake-daemon.ts");
const posixIt = it.skipIf(process.platform === "win32");

let dir: string;
let paths: ServicePaths;
let errors: string[];
let io: CliIO;
let handlers: Partial<Record<SupervisorSignal, () => void>>;

function onSignal(sig: SupervisorSignal, fn: () => void): () => void {
	handlers[sig] = fn;
	return () => {
		delete handlers[sig];
	};
}

function setMode(mode: string, extra: Record<string, string> = {}): void {
	writeServiceEnvFile(
		paths.envFile,
		new Map(Object.entries({ FAKE_DAEMON_MODE: mode, FAKE_DAEMON_DIR: dir, ...extra })),
	);
}

function baseDeps(overrides: Partial<SupervisorDeps> = {}): Partial<SupervisorDeps> {
	return {
		io,
		onSignal,
		processEnv: { PATH: process.env.PATH, HOME: process.env.HOME },
		commit: async () => "abc1234",
		platform: "linux",
		...overrides,
	};
}

async function waitFor(predicate: () => boolean, timeoutMs = 15_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error("condition not met in time");
		await Bun.sleep(20);
	}
}

const readyFile = () => existsSync(dir) && readdirReady();
function readdirReady(): boolean {
	const { readdirSync } = require("node:fs") as typeof import("node:fs");
	return readdirSync(dir).some((f) => f.startsWith("ready-"));
}

/** A scripted child that exits with each code in turn. */
function scriptedSpawn(codes: number[]): {
	spawn: SupervisorDeps["spawn"];
	calls: Array<{ argv: string[]; env: Record<string, string>; cwd: string }>;
} {
	const calls: Array<{ argv: string[]; env: Record<string, string>; cwd: string }> = [];
	return {
		calls,
		spawn: (argv, env, cwd) => {
			calls.push({ argv, env, cwd });
			const code = codes.shift() ?? 0;
			const handle: ChildHandle = {
				pid: 1000 + calls.length,
				exited: Promise.resolve(code),
				signalCode: null,
				kill: () => {},
			};
			return handle;
		},
	};
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "bound-supervise-"));
	mkdirSync(join(dir, "config"));
	paths = resolveServicePaths(join(dir, "config"), process.execPath, FIXTURE);
	errors = [];
	io = { log: () => {}, error: (m) => errors.push(m) };
	handlers = {};
});

afterEach(() => cleanupTmpDirSync(dir));

describe("daemonArgv / signalExitCode", () => {
	it("runs start against the config dir, with the script when running from source", () => {
		expect(daemonArgv(paths)).toEqual([
			process.execPath,
			FIXTURE,
			"start",
			"--config-dir",
			paths.configDir,
		]);
		expect(daemonArgv({ ...paths, scriptPath: null })).toEqual([
			process.execPath,
			"start",
			"--config-dir",
			paths.configDir,
		]);
	});

	it("maps a signal to 128 + signo, unknown names to 1", () => {
		expect(signalExitCode("SIGTERM")).toBe(143);
		expect(signalExitCode("SIGKILL")).toBe(137);
		expect(signalExitCode("SIGNOPE")).toBe(1);
	});

	it("re-execs into `supervise` with the same config dir (#751)", () => {
		expect(supervisorArgv({ ...paths, scriptPath: null })).toEqual([
			process.execPath,
			"supervise",
			"--config-dir",
			paths.configDir,
		]);
		expect(supervisorCapabilities("darwin")).toEqual(["env-reread", "reexec"]);
		expect(supervisorCapabilities("win32")).toEqual(["env-reread"]);
		// #764: only under a bound-service.exe that relaunches the supervisor.
		expect(supervisorCapabilities("win32", { [SERVICE_RELAUNCH_ENV]: "1" })).toEqual([
			"env-reread",
			"reexec",
		]);
	});
});

describe("runSupervisor re-exec (#751)", () => {
	posixIt(
		"drains the daemon on supervisor.reexec, then execs the installed binary as `supervise`",
		async () => {
			setMode("drain");
			const execs: Array<{ file: string; argv: string[]; env: Record<string, string> }> = [];
			const run = runSupervisor(
				paths,
				baseDeps({
					processEnv: { PATH: process.env.PATH, HOME: "/home/user" },
					execve: (file, argv, env) => {
						execs.push({ file, argv, env });
					},
				}),
			);
			await waitFor(readyFile);
			const state = readSupervisorState(paths.stateFile);
			expect(supervisorCan(state, "reexec")).toBe(true);
			expect(supervisorCan(state, "env-reread")).toBe(true);
			writeFileSync(supervisorReexecFile(paths.dataDir), "");
			expect(await run).toBe(0);
			// The daemon drained (SIGUSR2) before the exec, and the control file is consumed.
			expect(existsSync(join(dir, "usr2"))).toBe(true);
			expect(existsSync(supervisorReexecFile(paths.dataDir))).toBe(false);
			expect(execs).toEqual([
				{
					file: process.execPath,
					argv: supervisorArgv(paths),
					// The manager's env, not service.env: the new image reads that itself.
					env: { PATH: process.env.PATH as string, HOME: "/home/user" },
				},
			]);
			expect(errors.join("\n")).toContain("re-exec requested");
			expect(Object.keys(handlers)).toEqual([]);
		},
		30_000,
	);

	posixIt(
		"keeps supervising when the exec fails: respawns the daemon and counts a restart",
		async () => {
			setMode("drain");
			const run = runSupervisor(
				paths,
				baseDeps({
					execve: () => {
						throw new Error("ENOEXEC");
					},
				}),
			);
			await waitFor(readyFile);
			const firstChild = readSupervisorState(paths.stateFile)?.childPid;
			writeFileSync(supervisorReexecFile(paths.dataDir), "");
			await waitFor(() => {
				const s = readSupervisorState(paths.stateFile);
				return s?.restartCount === 1 && s.childPid !== null && s.childPid !== firstChild;
			});
			expect(errors.join("\n")).toContain("re-exec failed: ENOEXEC");
			handlers.SIGTERM?.();
			expect(await run).toBe(0);
		},
		30_000,
	);

	it("ignores supervisor.reexec on Windows under a helper that cannot relaunch it", async () => {
		let release: (code: number) => void = () => {};
		const spawn: SupervisorDeps["spawn"] = () => ({
			pid: 7171,
			exited: new Promise<number>((r) => {
				release = r;
			}),
			signalCode: null,
			kill: () => {},
		});
		let tick: (() => void) | null = null;
		const written: string[] = [];
		const run = runSupervisor(
			paths,
			baseDeps({
				spawn,
				platform: "win32",
				poll: (fn) => {
					tick = fn;
					return () => {};
				},
				writeFile: (path) => written.push(path),
			}),
		);
		await waitFor(() => tick !== null && readSupervisorState(paths.stateFile)?.childPid === 7171);
		expect(supervisorCan(readSupervisorState(paths.stateFile), "reexec")).toBe(false);
		writeFileSync(supervisorReexecFile(paths.dataDir), "");
		(tick as unknown as () => void)();
		expect(written).toEqual([]);
		release(0);
		expect(await run).toBe(0);
	});

	it("on Windows under a relaunching helper, drains through daemon.restart and exits with the relaunch code (#764)", async () => {
		let release: (code: number) => void = () => {};
		const killed: string[] = [];
		const spawn: SupervisorDeps["spawn"] = () => ({
			pid: 8181,
			exited: new Promise<number>((r) => {
				release = r;
			}),
			signalCode: null,
			kill: (sig) => killed.push(String(sig)),
		});
		let tick: (() => void) | null = null;
		const written: Array<[string, string]> = [];
		const execs: string[] = [];
		const run = runSupervisor(
			paths,
			baseDeps({
				spawn,
				platform: "win32",
				processEnv: { PATH: process.env.PATH, [SERVICE_RELAUNCH_ENV]: "1" },
				poll: (fn) => {
					tick = fn;
					return () => {};
				},
				writeFile: (path, text) => {
					written.push([path, text]);
					// The daemon drains and exits with the restart code.
					release(RESTART_EXIT_CODE);
				},
				execve: (file) => {
					execs.push(file);
				},
			}),
		);
		await waitFor(() => tick !== null && readSupervisorState(paths.stateFile)?.childPid === 8181);
		expect(supervisorCan(readSupervisorState(paths.stateFile), "reexec")).toBe(true);
		writeFileSync(supervisorReexecFile(paths.dataDir), "");
		(tick as unknown as () => void)();
		expect(await run).toBe(SUPERVISOR_RELAUNCH_EXIT_CODE);
		expect(written).toEqual([[daemonRestartFile(paths.dataDir), "8181"]]);
		expect(killed).toEqual([]);
		expect(execs).toEqual([]);
		expect(existsSync(supervisorReexecFile(paths.dataDir))).toBe(false);
		expect(errors.join("\n")).toContain(
			`exiting with ${SUPERVISOR_RELAUNCH_EXIT_CODE} so bound-service.exe relaunches`,
		);
	});

	it("on Windows a stop request wins over a pending re-exec", async () => {
		let release: (code: number) => void = () => {};
		const spawn: SupervisorDeps["spawn"] = () => ({
			pid: 9191,
			exited: new Promise<number>((r) => {
				release = r;
			}),
			signalCode: null,
			kill: () => {},
		});
		let tick: (() => void) | null = null;
		const written: string[] = [];
		const run = runSupervisor(
			paths,
			baseDeps({
				spawn,
				platform: "win32",
				processEnv: { [SERVICE_RELAUNCH_ENV]: "1" },
				poll: (fn) => {
					tick = fn;
					return () => {};
				},
				writeFile: (path) => {
					written.push(path);
					release(0);
				},
			}),
		);
		await waitFor(() => tick !== null && readSupervisorState(paths.stateFile)?.childPid === 9191);
		writeFileSync(supervisorReexecFile(paths.dataDir), "");
		writeFileSync(supervisorStopFile(paths.dataDir), "");
		(tick as unknown as () => void)();
		expect(await run).toBe(0);
		expect(written).toEqual([daemonStopFile(paths.dataDir)]);
	});
});

describe("runSupervisor (real child)", () => {
	it("respawns on the restart code, then exits 0 when the daemon exits cleanly", async () => {
		setMode("restart-once");
		const code = await runSupervisor(paths, baseDeps());
		expect(code).toBe(0);
		const state = readSupervisorState(paths.stateFile);
		expect(state?.restartCount).toBe(1);
		expect(state?.lastEvent.kind).toBe("stop");
		expect(state?.lastEvent.exitCode).toBe(0);
		expect(state?.childPid).toBeNull();
		expect(state?.commit).toBe("abc1234");
		expect(state?.binary).toBe(process.execPath);
		expect(state?.supervisorPid).toBe(process.pid);
		expect(errors.join("\n")).toContain("daemon requested a restart");
		expect(errors.join("\n")).toContain("daemon restarted");
		// #754: exactly one start-up line carrying the commit and capabilities.
		expect(errors.filter((m) => m.includes("supervisor started"))).toEqual([
			`[supervise] supervisor started (pid ${process.pid}, commit abc1234, capabilities env-reread,reexec)`,
		]);
		writeFileSync(paths.serviceLog, errors.join("\n"));
		const projected = await searchLogDir(paths.dataDir, {
			source: "supervisor_events",
			pattern: ".",
			regex: true,
		});
		expect(projected.matches.map(({ text }) => text)).toEqual([
			`[supervise] supervisor started (pid ${process.pid}, commit abc1234, capabilities env-reread,reexec)`,
			expect.stringMatching(/^\[supervise\] daemon started \(pid \d+\)$/),
			"[supervise] daemon requested a restart",
			expect.stringMatching(/^\[supervise\] daemon restarted \(pid \d+\)$/),
			"[supervise] daemon exited cleanly",
		]);
	}, 30_000);

	it("propagates a crash code so the manager's on-failure policy restarts it", async () => {
		setMode("exit:3");
		expect(await runSupervisor(paths, baseDeps())).toBe(3);
		const state = readSupervisorState(paths.stateFile);
		expect(state?.lastEvent).toMatchObject({ kind: "crash", exitCode: 3, signal: null });
	}, 30_000);

	posixIt(
		"maps a child killed by a signal to 128 + signo",
		async () => {
			setMode("self-term");
			expect(await runSupervisor(paths, baseDeps())).toBe(143);
			expect(readSupervisorState(paths.stateFile)?.lastEvent).toMatchObject({
				kind: "crash",
				signal: "SIGTERM",
			});
		},
		30_000,
	);

	it("layers service.env over the manager env and marks the child supervised", async () => {
		setMode("env", { FAKE_SECRET: "from-file", BOUND_SUPERVISED: "0" });
		const code = await runSupervisor(
			paths,
			baseDeps({
				processEnv: {
					PATH: process.env.PATH,
					FAKE_SECRET: "from-manager",
					FAKE_INHERITED: "kept",
					UNSET: undefined,
				},
			}),
		);
		expect(code).toBe(0);
		const seen = JSON.parse(readFileSync(join(dir, "env.json"), "utf-8"));
		expect(seen).toEqual({
			argv: ["start", "--config-dir", paths.configDir],
			cwd: realpathSync(paths.workDir),
			supervised: "1",
			secret: "from-file",
			inherited: "kept",
		});
	}, 30_000);

	posixIt(
		"forwards SIGTERM, waits for the daemon, and exits 0",
		async () => {
			setMode("trap");
			const run = runSupervisor(paths, baseDeps());
			await waitFor(readyFile);
			handlers.SIGTERM?.();
			expect(await run).toBe(0);
			expect(existsSync(join(dir, "term"))).toBe(true);
			expect(readSupervisorState(paths.stateFile)?.lastEvent.kind).toBe("stop");
			// Every handler was unregistered.
			expect(Object.keys(handlers)).toEqual([]);
		},
		30_000,
	);

	posixIt(
		"forwards SIGHUP and stays up; SIGINT then stops",
		async () => {
			setMode("trap");
			const run = runSupervisor(paths, baseDeps());
			await waitFor(readyFile);
			handlers.SIGHUP?.();
			await waitFor(() => existsSync(join(dir, "hup")));
			expect(readSupervisorState(paths.stateFile)?.lastEvent.kind).toBe("start");
			handlers.SIGINT?.();
			handlers.SIGINT?.(); // repeated stop requests are ignored
			expect(await run).toBe(0);
			expect(errors.join("\n")).toContain("forwarding SIGHUP");
		},
		30_000,
	);

	posixIt(
		"sends SIGKILL when the daemon outlives the stop grace",
		async () => {
			setMode("ignore-term");
			const run = runSupervisor(paths, baseDeps({ stopGraceMs: 200 }));
			await waitFor(readyFile);
			handlers.SIGTERM?.();
			expect(await run).toBe(0);
			expect(existsSync(join(dir, "term"))).toBe(true);
			expect(readSupervisorState(paths.stateFile)?.lastEvent).toMatchObject({
				kind: "stop",
				signal: "SIGKILL",
			});
			expect(errors.join("\n")).toContain("killing it");
		},
		30_000,
	);

	it("gives up after more than 5 restart requests inside 60s", async () => {
		setMode("restart-always");
		const fixed = new Date("2026-11-29T00:00:00Z");
		expect(await runSupervisor(paths, baseDeps({ now: () => fixed }))).toBe(1);
		const state = readSupervisorState(paths.stateFile);
		expect(state?.lastEvent).toMatchObject({ kind: "restart-storm", exitCode: RESTART_EXIT_CODE });
		expect(state?.restartCount).toBe(5);
	}, 60_000);

	it("runs with the default signal, IO and commit wiring", async () => {
		setMode("exit:0");
		const before = ["SIGTERM", "SIGINT", "SIGHUP"].map((s) => process.listenerCount(s));
		const origError = console.error;
		console.error = () => {};
		try {
			expect(await runSupervisor(paths, { processEnv: { PATH: process.env.PATH } })).toBe(0);
		} finally {
			console.error = origError;
		}
		expect(["SIGTERM", "SIGINT", "SIGHUP"].map((s) => process.listenerCount(s))).toEqual(before);
		expect(readSupervisorState(paths.stateFile)?.commit).toBeString();
	}, 30_000);
});

describe("runSupervisor (scripted child)", () => {
	it("forgets restarts older than the storm window", async () => {
		const { spawn, calls } = scriptedSpawn([75, 75, 75, 75, 75, 75, 75, 75, 0]);
		let t = 0;
		const now = () => {
			t += 20_000;
			return new Date(t);
		};
		expect(await runSupervisor(paths, baseDeps({ spawn, now }))).toBe(0);
		expect(calls).toHaveLength(9);
		expect(readSupervisorState(paths.stateFile)?.restartCount).toBe(8);
		expect(calls[0]?.cwd).toBe(paths.workDir);
	});

	it("re-reads service.env for the respawn after a restart exit (#654)", async () => {
		setMode("exit:0");
		const scripted = scriptedSpawn([RESTART_EXIT_CODE, 0]);
		const spawn: SupervisorDeps["spawn"] = (argv, env, cwd) => {
			if (scripted.calls.length === 0) {
				// The daemon rewrites service.env before it exits with the restart code.
				setMode("exit:0", { BOUND_MEMORY_LOG_MS: "60000" });
			}
			return scripted.spawn(argv, env, cwd);
		};
		expect(await runSupervisor(paths, baseDeps({ spawn }))).toBe(0);
		expect(scripted.calls).toHaveLength(2);
		expect(scripted.calls[0]?.env.BOUND_MEMORY_LOG_MS).toBeUndefined();
		expect(scripted.calls[1]?.env.BOUND_MEMORY_LOG_MS).toBe("60000");
		expect(scripted.calls[1]?.env.BOUND_SUPERVISED).toBe("1");
	});

	posixIt(
		"keeps the last good env when service.env turns unreadable before a respawn",
		async () => {
			setMode("exit:0", { BOUND_MEMORY_LOG_MS: "1000" });
			const scripted = scriptedSpawn([RESTART_EXIT_CODE, 0]);
			const spawn: SupervisorDeps["spawn"] = (argv, env, cwd) => {
				if (scripted.calls.length === 0) {
					setMode("exit:0", { BOUND_MEMORY_LOG_MS: "2000" });
					chmodSync(paths.envFile, 0o644);
				}
				return scripted.spawn(argv, env, cwd);
			};
			expect(await runSupervisor(paths, baseDeps({ spawn }))).toBe(0);
			expect(scripted.calls).toHaveLength(2);
			expect(scripted.calls[1]?.env.BOUND_MEMORY_LOG_MS).toBe("1000");
			expect(errors.join("\n")).toContain("restarting with the previous environment");
		},
	);

	it("on Windows, a service.stop file triggers a graceful stop through daemon.stop", async () => {
		let release: (code: number) => void = () => {};
		const killed: string[] = [];
		const spawn: SupervisorDeps["spawn"] = () => ({
			pid: 5151,
			exited: new Promise<number>((r) => {
				release = r;
			}),
			signalCode: null,
			kill: (sig) => killed.push(String(sig)),
		});
		let tick: (() => void) | null = null;
		let stopped = false;
		const written: Array<[string, string]> = [];
		const poll: SupervisorDeps["poll"] = (fn) => {
			tick = fn;
			return () => {
				stopped = true;
			};
		};
		const writeFile: SupervisorDeps["writeFile"] = (path, text) => {
			written.push([path, text]);
			release(0);
		};
		const run = runSupervisor(paths, baseDeps({ spawn, platform: "win32", poll, writeFile }));
		await waitFor(() => tick !== null && readSupervisorState(paths.stateFile)?.childPid === 5151);
		const stopFile = supervisorStopFile(paths.dataDir);
		mkdirSync(paths.dataDir, { recursive: true });
		writeFileSync(stopFile, "");
		(tick as unknown as () => void)();
		expect(await run).toBe(0);
		expect(written).toEqual([[daemonStopFile(paths.dataDir), "5151"]]);
		expect(killed).toEqual([]);
		expect(existsSync(stopFile)).toBe(false);
		expect(stopped).toBe(true);
		expect(readSupervisorState(paths.stateFile)?.lastEvent).toMatchObject({
			kind: "stop",
			exitCode: 0,
		});
	});

	it("win32 falls back to direct kill when writing daemon.stop fails and supports default polling", async () => {
		let release: (code: number) => void = () => {};
		const killed: Array<string | undefined> = [];
		const spawn: SupervisorDeps["spawn"] = () => ({
			pid: 6161,
			exited: new Promise<number>((r) => {
				release = r;
			}),
			signalCode: null,
			kill: (sig) => {
				killed.push(sig);
				release(0);
			},
		});
		const writeFile: SupervisorDeps["writeFile"] = () => {
			throw new Error("EACCES");
		};
		const run = runSupervisor(paths, baseDeps({ spawn, platform: "win32", writeFile }));
		await waitFor(() => readSupervisorState(paths.stateFile)?.childPid === 6161);
		const stopFile = supervisorStopFile(paths.dataDir);
		mkdirSync(paths.dataDir, { recursive: true });
		writeFileSync(stopFile, "");
		expect(await run).toBe(0);
		expect(killed).toEqual([undefined]);
		expect(errors.join("\n")).toContain("writing the daemon stop file failed: EACCES");
	});

	it("treats an exit that lands while stopping as a stop, not a restart", async () => {
		let release: (code: number) => void = () => {};
		const killed: string[] = [];
		const spawn: SupervisorDeps["spawn"] = () => ({
			pid: 4242,
			exited: new Promise<number>((r) => {
				release = r;
			}),
			signalCode: null,
			kill: (sig) => {
				killed.push(String(sig));
				release(RESTART_EXIT_CODE);
			},
		});
		const run = runSupervisor(paths, baseDeps({ spawn }));
		await waitFor(() => handlers.SIGTERM !== undefined);
		handlers.SIGTERM?.();
		expect(await run).toBe(0);
		expect(killed).toEqual(["SIGTERM"]);
		expect(readSupervisorState(paths.stateFile)?.restartCount).toBe(0);
	});

	it("reports a crash with code 1 when the child exits 0 by signal or the spawn throws", async () => {
		const spawn: SupervisorDeps["spawn"] = () => {
			throw new Error("ENOENT");
		};
		expect(await runSupervisor(paths, baseDeps({ spawn }))).toBe(1);
		expect(errors.join("\n")).toContain("failed to spawn");
		expect(readSupervisorState(paths.stateFile)?.lastEvent.kind).toBe("crash");
	});

	posixIt("refuses a group-readable service.env before spawning anything", async () => {
		setMode("exit:0");
		chmodSync(paths.envFile, 0o644);
		const { spawn, calls } = scriptedSpawn([0]);
		expect(await runSupervisor(paths, baseDeps({ spawn }))).toBe(1);
		expect(calls).toHaveLength(0);
		expect(errors.join("\n")).toContain("chmod 600");
		expect(existsSync(paths.stateFile)).toBe(false);
	});
});

describe("runSupervisor interrupted-swap recovery (#635)", () => {
	let binDir: string;
	let execPath: string;
	let binPaths: ServicePaths;
	const journal = () => join(binDir, ".bound-upgrade-journal.json");
	const writeJournal = (dests: string[]) =>
		writeFileSync(
			journal(),
			JSON.stringify({ version: 1, platform: "linux", dests, started_at: "2026-12-14T00:00:00Z" }),
		);

	beforeEach(() => {
		// These tests inject platform "linux" against the real filesystem, so the
		// supervisor takes the bin directory with posix rules; forward slashes keep
		// that dirname correct on a Windows runner, which accepts either separator.
		binDir = `${dir.replaceAll("\\", "/")}/bin`;
		mkdirSync(binDir);
		execPath = `${binDir}/bound`;
		binPaths = { ...paths, execPath, scriptPath: null };
		setMode("exit:0");
	});

	it("restores the previous binaries from .prev before spawning the daemon", async () => {
		const ctl = `${binDir}/boundctl`;
		// Interrupted after bound was swapped but before boundctl.
		writeFileSync(execPath, "new-bound");
		writeFileSync(`${execPath}.prev`, "old-bound");
		writeFileSync(ctl, "old-boundctl");
		writeFileSync(`${ctl}.prev`, "old-boundctl");
		writeFileSync(`${ctl}.next`, "new-boundctl");
		writeJournal([execPath, ctl]);
		const seenAtSpawn: string[] = [];
		const scripted = scriptedSpawn([0]);
		const spawn: SupervisorDeps["spawn"] = (argv, env, cwd) => {
			seenAtSpawn.push(readFileSync(execPath, "utf-8"));
			return scripted.spawn(argv, env, cwd);
		};
		expect(await runSupervisor(binPaths, baseDeps({ spawn }))).toBe(0);
		expect(seenAtSpawn).toEqual(["old-bound"]);
		expect(readFileSync(ctl, "utf-8")).toBe("old-boundctl");
		expect(existsSync(`${ctl}.next`)).toBe(false);
		expect(existsSync(journal())).toBe(false);
		expect(errors.join("\n")).toContain("recovered an interrupted upgrade");
		expect(scripted.calls[0]?.argv[0]).toBe(execPath);
	});

	it("is silent without a journal", async () => {
		writeFileSync(execPath, "bound");
		const { spawn, calls } = scriptedSpawn([0]);
		expect(await runSupervisor(binPaths, baseDeps({ spawn }))).toBe(0);
		expect(calls).toHaveLength(1);
		expect(errors.join("\n")).not.toContain("interrupted upgrade");
	});

	it("warns about an unreadable journal, keeps it, and still starts the daemon", async () => {
		writeFileSync(journal(), "{not json");
		const { spawn, calls } = scriptedSpawn([0]);
		expect(await runSupervisor(binPaths, baseDeps({ spawn }))).toBe(0);
		expect(calls).toHaveLength(1);
		expect(existsSync(journal())).toBe(true);
		const log = errors.join("\n");
		expect(log).toContain("warning:");
		expect(log).toContain("is unreadable");
		expect(log).toContain("starting the daemon anyway");
	});

	it("reconciles the Windows binary directory with win32 path rules", async () => {
		const seen: Array<{ binDir: string; platform: NodeJS.Platform }> = [];
		const { spawn, calls } = scriptedSpawn([0]);
		const code = await runSupervisor(
			{ ...binPaths, execPath: "C:\\Program Files\\bound\\bound.exe" },
			baseDeps({
				spawn,
				platform: "win32",
				poll: () => () => {},
				reconcileSwap: (d, platform) => {
					seen.push({ binDir: d, platform });
					return { ok: true, value: [] };
				},
			}),
		);
		expect(code).toBe(0);
		expect(seen).toEqual([{ binDir: "C:\\Program Files\\bound", platform: "win32" }]);
		expect(calls).toHaveLength(1);
	});

	it("logs a throwing reconciler and still starts the daemon", async () => {
		const { spawn, calls } = scriptedSpawn([0]);
		const code = await runSupervisor(
			binPaths,
			baseDeps({
				spawn,
				reconcileSwap: () => {
					throw new Error("EACCES");
				},
			}),
		);
		expect(code).toBe(0);
		expect(calls).toHaveLength(1);
		expect(errors.join("\n")).toContain("checking for an interrupted upgrade failed: EACCES");
	});
});

describe("supervisor.json", () => {
	it("reads garbage and wrong shapes as null", async () => {
		const { readSupervisorState: read, writeSupervisorState } = await import("../supervisor-state");
		expect(read(join(dir, "absent.json"))).toBeNull();
		writeFileSync(join(dir, "bad.json"), "{nope");
		expect(read(join(dir, "bad.json"))).toBeNull();
		writeFileSync(join(dir, "shape.json"), JSON.stringify({ supervisorPid: 1 }));
		expect(read(join(dir, "shape.json"))).toBeNull();
		writeFileSync(join(dir, "null.json"), "null");
		expect(read(join(dir, "null.json"))).toBeNull();
		const good = {
			supervisorPid: 1,
			childPid: null,
			binary: "b",
			commit: "c",
			startedAt: "t",
			restartCount: 0,
			lastEvent: { kind: "start", at: "t", exitCode: null, signal: null },
		} as const;
		writeSupervisorState(join(dir, "nested", "s.json"), good);
		expect(read(join(dir, "nested", "s.json"))).toEqual(good);
		writeFileSync(
			join(dir, "kind.json"),
			JSON.stringify({ ...good, lastEvent: { ...good.lastEvent, kind: "exploded" } }),
		);
		expect(read(join(dir, "kind.json"))).toBeNull();
	});
});

it("refuses a supervisor snapshot with a zero process ID", () => {
	const dir = mkdtempSync(join(tmpdir(), "supervisor-zero-pid-"));
	try {
		const path = join(dir, "supervisor.json");
		writeFileSync(
			path,
			JSON.stringify({
				supervisorPid: 0,
				childPid: null,
				binary: "b",
				commit: "c",
				startedAt: "t",
				restartCount: 0,
				lastEvent: { kind: "start", at: "t", exitCode: null, signal: null },
			}),
		);
		expect(readSupervisorState(path)).toBeNull();
	} finally {
		cleanupTmpDirSync(dir);
	}
});
