import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Result } from "@bound/shared";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { createDaemonControl, daemonRolloverOutcomePath } from "../daemon-control";
import { daemonRestartFile, resolveServicePaths } from "../paths";
import { daemonRolloverHandoffPath } from "../rollover-notice";
import type { SupervisorState } from "../supervisor-state";
import { spawnPreflight } from "../upgrade";

// The production dependency wiring of createDaemonControl, exercised with only
// the process-affecting deps (signals, preflight) stubbed.

const ELF = new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]);
const COMPILED_MAIN = "/$bunfs/root/bound";

function stateFor(binary: string, childPid: number): SupervisorState {
	return {
		supervisorPid: process.pid,
		childPid,
		binary,
		commit: "abc",
		startedAt: new Date().toISOString(),
		restartCount: 0,
		lastEvent: { kind: "start", at: new Date().toISOString(), exitCode: null, signal: null },
	};
}

const okPreflight = async (): Promise<Result<void, string>> => ({ ok: true, value: undefined });

describe("daemon control production deps", () => {
	let root: string;
	let configDir: string;
	let dist: string;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "bound-daemon-control-prod-"));
		configDir = join(root, "config");
		mkdirSync(configDir, { recursive: true });
		dist = join(root, "dist");
		mkdirSync(dist, { recursive: true });
		writeFileSync(join(dist, "bound"), ELF);
	});

	afterEach(() => {
		cleanupTmpDirSync(root);
	});

	it("signals the restart after the default deferral", async () => {
		const installed = join(root, "bound");
		writeFileSync(installed, ELF);
		const paths = resolveServicePaths(configDir, installed, COMPILED_MAIN, "linux");
		const pid = 777_001;
		const signals: number[] = [];
		const control = createDaemonControl(
			{
				configDir,
				execPath: installed,
				main: COMPILED_MAIN,
				env: { BOUND_SUPERVISED: "1" },
				platform: "linux",
				arch: "x64",
				pid,
			},
			{
				readState: () => stateFor(paths.execPath, pid),
				signalRestart: (target) => signals.push(target),
			},
		);
		// isAlive runs for real against this test process's pid.
		expect(control.status().supervised).toBe(true);
		expect((await control.restart()).ok).toBe(true);
		expect(signals).toEqual([]);
		const deadline = Date.now() + 5000;
		while (signals.length === 0 && Date.now() < deadline) {
			await Bun.sleep(25);
		}
		expect(signals).toEqual([pid]);
	});

	// A win32 data dir only resolves to a real directory on a Windows host.
	it.skipIf(process.platform !== "win32")(
		"writes the Windows restart control file after the default deferral",
		async () => {
			const installed = join(root, "bound.exe");
			writeFileSync(installed, ELF);
			const paths = resolveServicePaths(configDir, installed, COMPILED_MAIN, "win32");
			mkdirSync(paths.dataDir, { recursive: true });
			const pid = 777_004;
			const control = createDaemonControl(
				{
					configDir,
					execPath: installed,
					main: COMPILED_MAIN,
					env: { BOUND_SUPERVISED: "1" },
					platform: "win32",
					arch: "x64",
					pid,
				},
				{ readState: () => stateFor(paths.execPath, pid) },
			);
			expect((await control.restart()).ok).toBe(true);
			const restartFile = daemonRestartFile(paths.dataDir);
			const deadline = Date.now() + 5000;
			while (!existsSync(restartFile) && Date.now() < deadline) {
				await Bun.sleep(25);
			}
			expect(readFileSync(restartFile, "utf8")).toBe(String(pid));
		},
	);

	it("rejects a binary whose --version probe cannot spawn", async () => {
		const installed = join(root, "bound");
		writeFileSync(installed, ELF);
		const paths = resolveServicePaths(configDir, installed, COMPILED_MAIN, "linux");
		const pid = 777_002;
		const control = createDaemonControl(
			{
				configDir,
				execPath: installed,
				main: COMPILED_MAIN,
				env: { BOUND_SUPERVISED: "1" },
				platform: "linux",
				arch: "x64",
				pid,
			},
			{ readState: () => stateFor(paths.execPath, pid), preflight: okPreflight },
		);
		// dist/bound has an ELF header but is not runnable here; the real probe
		// reports a failure instead of throwing.
		const result = await control.rollover(dist);
		expect(result).toMatchObject({ ok: false, kind: "invalid" });
		expect(!result.ok && result.error).toContain("is not a bound binary");
	});

	it.skipIf(process.platform === "win32")(
		"launches the detached upgrade and records the caller handoff",
		async () => {
			const installed = "/bin/sh";
			const paths = resolveServicePaths(configDir, installed, COMPILED_MAIN, "linux");
			mkdirSync(paths.dataDir, { recursive: true });
			const outcomeFile = daemonRolloverOutcomePath(paths.dataDir);
			writeFileSync(outcomeFile, "{}");
			const pid = 777_003;
			let launched = 0;
			const control = createDaemonControl(
				{
					configDir,
					execPath: installed,
					main: COMPILED_MAIN,
					env: { BOUND_SUPERVISED: "1", PATH: process.env.PATH ?? "" },
					platform: "linux",
					arch: "x64",
					pid,
					onRolloverLaunched: () => {
						launched++;
					},
				},
				{
					readState: () => stateFor(paths.execPath, pid),
					preflight: okPreflight,
					run: async () => ({
						code: 0,
						stdout: "bound 0.0.301 (def5678, built now)\n",
						stderr: "",
					}),
				},
			);
			const result = await control.rollover(dist, { threadId: "thread-1", userId: "user-1" });
			expect(result.ok).toBe(true);
			expect(launched).toBe(1);
			// removeOutcome ran for real before the launch.
			expect(existsSync(outcomeFile)).toBe(false);
			const handoff = JSON.parse(
				readFileSync(daemonRolloverHandoffPath(paths.dataDir), "utf8"),
			) as Record<string, unknown>;
			expect(handoff).toMatchObject({
				thread_id: "thread-1",
				user_id: "user-1",
				target_version: "0.0.301",
				target_commit: "def5678",
			});
			expect(typeof handoff.id).toBe("string");
			expect(Number.isNaN(Date.parse(String(handoff.started_at)))).toBe(false);
		},
	);
});

describe("spawnPreflight", () => {
	it("collects exit code and output", async () => {
		const result = await spawnPreflight([process.execPath, "--version"], tmpdir(), {
			PATH: process.env.PATH ?? "",
		});
		expect(result.code).toBe(0);
		expect(result.stdout.trim()).toMatch(/^\d+\.\d+/);
	});

	it("maps a spawn failure to exit 127", async () => {
		const result = await spawnPreflight([join(tmpdir(), "definitely-not-a-binary-xyz")], tmpdir());
		expect(result.code).toBe(127);
		expect(result.stderr).not.toBe("");
	});
});
