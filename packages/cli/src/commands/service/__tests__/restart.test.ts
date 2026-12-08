import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import type { CliIO } from "../../../lib/cli-app";
import { runServiceRestart, type ServiceRestartDeps } from "../restart";
import { type SupervisorState, writeSupervisorState } from "../supervisor-state";

let dir: string;
let paths: { pidFile: string; stateFile: string };
let logs: string[];
let errors: string[];
let io: CliIO;
let alive: Set<number>;
let sent: Array<[number, NodeJS.Signals | 0]>;

const DAEMON = 5001;
const SUPERVISOR = 5000;

function state(overrides: Partial<SupervisorState> = {}): SupervisorState {
	return {
		supervisorPid: SUPERVISOR,
		childPid: DAEMON,
		binary: "/usr/local/bin/bound",
		commit: "abc",
		startedAt: "2026-11-29T00:00:00.000Z",
		restartCount: 2,
		lastEvent: { kind: "start", at: "2026-11-29T00:00:00.000Z", exitCode: null, signal: null },
		...overrides,
	};
}

function kill(onUsr2?: () => void): ServiceRestartDeps["kill"] {
	return (pid, signal) => {
		sent.push([pid, signal]);
		if (!alive.has(pid)) throw new Error("ESRCH");
		if (signal === "SIGUSR2") onUsr2?.();
	};
}

function deps(overrides: Partial<ServiceRestartDeps> = {}): Partial<ServiceRestartDeps> {
	return { io, platform: "darwin", kill: kill(), sleep: async () => {}, ...overrides };
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "bound-service-restart-"));
	paths = { pidFile: join(dir, "bound.pid"), stateFile: join(dir, "supervisor.json") };
	logs = [];
	errors = [];
	io = { log: (m) => logs.push(m), error: (m) => errors.push(m) };
	alive = new Set([DAEMON, SUPERVISOR]);
	sent = [];
	writeFileSync(paths.pidFile, `${DAEMON}\n`);
	writeSupervisorState(paths.stateFile, state());
});

afterEach(() => cleanupTmpDirSync(dir));

describe("runServiceRestart", () => {
	it("writes the restart control file on win32 instead of signalling", async () => {
		const triggered: [string, number][] = [];
		const code = await runServiceRestart(
			{ paths, wait: false },
			deps({ platform: "win32", triggerRestart: (dir, pid) => triggered.push([dir, pid]) }),
		);
		expect(code).toBe(0);
		expect(triggered).toHaveLength(1);
		expect(triggered[0]?.[0]).toBe(paths.dataDir);
		expect(sent.filter((s) => s.includes("SIGUSR2"))).toEqual([]);
	});

	it("reports a missing or unreadable PID file", async () => {
		cleanupTmpDirSync(paths.pidFile);
		expect(await runServiceRestart({ paths, wait: false }, deps())).toBe(1);
		writeFileSync(paths.pidFile, "garbage");
		expect(await runServiceRestart({ paths, wait: false }, deps())).toBe(1);
		expect(errors.every((e) => e.includes("no daemon PID"))).toBe(true);
	});

	it("reports a dead daemon PID", async () => {
		alive.delete(DAEMON);
		expect(await runServiceRestart({ paths, wait: false }, deps())).toBe(1);
		expect(errors.join("\n")).toContain(`PID ${DAEMON}`);
	});

	it("refuses a daemon that is not under bound supervise", async () => {
		const cases: Array<() => void> = [
			() => cleanupTmpDirSync(paths.stateFile),
			() => writeSupervisorState(paths.stateFile, state({ childPid: 9999 })),
			() => alive.delete(SUPERVISOR),
		];
		for (const setup of cases) {
			writeSupervisorState(paths.stateFile, state());
			alive.add(SUPERVISOR);
			setup();
			errors = [];
			io.error = (m) => errors.push(m);
			expect(await runServiceRestart({ paths, wait: false }, deps())).toBe(1);
			expect(errors.join("\n")).toContain("not running under `bound supervise`");
		}
		expect(sent.some(([, s]) => s === "SIGUSR2")).toBe(false);
	});

	it("sends SIGUSR2 to the daemon and returns at once with --no-wait", async () => {
		expect(await runServiceRestart({ paths, wait: false }, deps())).toBe(0);
		expect(sent).toContainEqual([DAEMON, "SIGUSR2"]);
		expect(logs.join("\n")).toContain("Restart requested");
	});

	it("waits until the supervisor reports the respawn", async () => {
		let polls = 0;
		const sleep = async () => {
			polls += 1;
			if (polls === 2) {
				writeSupervisorState(
					paths.stateFile,
					state({
						restartCount: 3,
						childPid: 6001,
						lastEvent: { ...state().lastEvent, kind: "restart" },
					}),
				);
			}
		};
		expect(await runServiceRestart({ paths, wait: true }, deps({ sleep }))).toBe(0);
		expect(polls).toBe(2);
		expect(logs.join("\n")).toContain("Daemon restarted (pid 6001)");
	});

	it("fails when the supervisor records a crash instead of a restart", async () => {
		const onUsr2 = () =>
			writeSupervisorState(
				paths.stateFile,
				state({ childPid: null, lastEvent: { ...state().lastEvent, kind: "crash", exitCode: 1 } }),
			);
		expect(await runServiceRestart({ paths, wait: true }, deps({ kill: kill(onUsr2) }))).toBe(1);
		expect(errors.join("\n")).toContain('reported "crash"');
	});

	it("times out when the restart never lands", async () => {
		let t = 0;
		const now = () => {
			t += 30_000;
			return t;
		};
		expect(await runServiceRestart({ paths, wait: true }, deps({ now, timeoutMs: 60_000 }))).toBe(
			1,
		);
		expect(errors.join("\n")).toContain("timed out after 60000ms");
	});

	it("uses the real process.kill by default", async () => {
		const proc = Bun.spawn({ cmd: [process.execPath, "-e", "0"] });
		await proc.exited;
		writeFileSync(paths.pidFile, String(proc.pid));
		const code = await runServiceRestart({ paths, wait: false }, { io, platform: "darwin" });
		expect(code).toBe(1);
		expect(errors.join("\n")).toContain("is not alive");
	});
});
