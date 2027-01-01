import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { serviceAccountSid } from "@bound/core";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import type { CliIO } from "../../../lib/cli-app";
import {
	type AsyncAclRunner,
	checkDataDirAccess,
	createAclRunner,
} from "../../../lib/data-dir-acl";
import {
	runServiceCommand,
	runServiceInstall,
	runServiceStart,
	runServiceStatus,
	runServiceStop,
	runServiceUninstall,
	type ServiceCommandDeps,
	type ServiceInstallArgs,
	STATUS_ACTIVE,
	STATUS_INACTIVE,
	STATUS_NOT_INSTALLED,
} from "../commands";
import { readServiceEnvFile, writeServiceEnvFile } from "../env-file";
import { type BinaryVersion, binaryDowngrade, parseBinaryVersion } from "../paths";
import { writeSupervisorState } from "../supervisor-state";
import { quoteSystemdWord } from "../systemd";
import { fakeAclRunner, mockRunner, OPERATOR_SID } from "./mock-runner";

const COMPILED = "/$bunfs/root/bound";
const EXEC = "/usr/local/bin/bound";
const POSIX = process.platform !== "win32";

let root: string;
let home: string;
let configDir: string;
let dataDir: string;
let logs: string[];
let errors: string[];
let io: CliIO;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "bound-service-cmd-"));
	home = join(root, "home");
	configDir = join(root, "bound", "config");
	dataDir = join(root, "bound", "data");
	mkdirSync(home, { recursive: true });
	mkdirSync(configDir, { recursive: true });
	writeFileSync(join(configDir, "allowlist.json"), "{}");
	writeFileSync(join(configDir, "model_backends.js"), "export default {}");
	logs = [];
	errors = [];
	io = { log: (m) => logs.push(m), error: (m) => errors.push(m) };
});
afterEach(() => cleanupTmpDirSync(root));

function deps(
	platform: NodeJS.Platform,
	runner = mockRunner(),
	overrides: Partial<ServiceCommandDeps> = {},
): Partial<ServiceCommandDeps> {
	return {
		platform,
		runner,
		uid: 501,
		home,
		user: "kara",
		io,
		main: COMPILED,
		execPath: EXEC,
		processEnv: { HOME: home, PATH: "/usr/bin:/bin", SECRET_TOKEN: "s3cr3t-from-shell" },
		kill: () => {},
		sleep: async () => {},
		probeVersion: async () => null,
		selfVersion: async () => ({ version: "0.0.316", commit: "abc1234" }),
		...overrides,
	};
}

function installArgs(overrides: Partial<ServiceInstallArgs> = {}): ServiceInstallArgs {
	return { configDir, env: [], linger: true, force: false, ...overrides };
}

const plistPath = () => join(home, "Library", "LaunchAgents", "dev.bound.agent.plist");
const unitPath = () => join(home, ".config", "systemd", "user", "bound.service");

describe("runServiceInstall", () => {
	it("writes service.env at 0600, renders the plist, and bootstraps it", async () => {
		const runner = mockRunner();
		const code = await runServiceInstall(
			installArgs({ env: ["API_KEY=abc", "SECRET_TOKEN"] }),
			deps("darwin", runner),
		);
		expect(errors).toEqual([]);
		expect(code).toBe(0);
		const envFile = join(dataDir, "service.env");
		expect(readFileSync(envFile, "utf-8")).toBe("API_KEY=abc\nSECRET_TOKEN=s3cr3t-from-shell\n");
		if (POSIX) expect(statSync(envFile).mode & 0o777).toBe(0o600);
		const plist = readFileSync(plistPath(), "utf-8");
		expect(plist).toContain(`<string>${EXEC}</string>`);
		expect(plist).toContain(`<string>${configDir}</string>`);
		expect(runner.calls.at(-1)).toEqual(["launchctl", "bootstrap", "gui/501", plistPath()]);
		expect(logs.join("\n")).toContain(plistPath());
		expect(logs.join("\n")).toContain("2 variables");
		expect(logs.join("\n")).toContain(join(dataDir, "service.log"));
	});

	it("never leaks service.env values into the rendered unit", async () => {
		const secrets = ["sk-live-AAAA1111", "ghp_BBBB2222", "s3cr3t-from-shell", "file-secret-CCCC"];
		mkdirSync(dataDir, { recursive: true });
		writeServiceEnvFile(join(dataDir, "service.env"), new Map([["OLD", secrets[0] as string]]));
		const envFile = join(root, "extra.env");
		writeFileSync(envFile, `FROM_FILE=${secrets[3]}\n`);
		for (const platform of ["darwin", "linux"] as const) {
			const code = await runServiceInstall(
				installArgs({ env: [`GH=${secrets[1]}`, "SECRET_TOKEN"], envFile, force: true }),
				deps(platform),
			);
			expect(code).toBe(0);
			const unit = readFileSync(platform === "darwin" ? plistPath() : unitPath(), "utf-8");
			for (const secret of secrets) expect(unit).not.toContain(secret);
		}
		const env = readServiceEnvFile(join(dataDir, "service.env"));
		expect(env.ok && Object.fromEntries(env.value)).toEqual({
			OLD: secrets[0],
			FROM_FILE: secrets[3],
			GH: secrets[1],
			SECRET_TOKEN: secrets[2],
		});
	});

	it("layers --env over --env-file over the existing service.env", async () => {
		mkdirSync(dataDir, { recursive: true });
		writeServiceEnvFile(
			join(dataDir, "service.env"),
			new Map([
				["A", "old"],
				["B", "old"],
				["C", "old"],
			]),
		);
		const envFile = join(root, "extra.env");
		writeFileSync(envFile, "# comment\nB=file\nC=file\n");
		expect(await runServiceInstall(installArgs({ env: ["C=flag"], envFile }), deps("linux"))).toBe(
			0,
		);
		expect(readFileSync(join(dataDir, "service.env"), "utf-8")).toBe("A=old\nB=file\nC=flag\n");
	});

	it("installs systemd with linger by default and forwards --no-linger", async () => {
		const runner = mockRunner();
		expect(await runServiceInstall(installArgs(), deps("linux", runner))).toBe(0);
		expect(runner.calls.map((c) => c.join(" "))).toEqual([
			"systemctl --user daemon-reload",
			"systemctl --user enable --now bound.service",
			"loginctl enable-linger kara",
		]);
		const unit = readFileSync(unitPath(), "utf-8");
		// A Windows temp home has backslashes, which systemd quoting escapes.
		expect(unit).toContain(`Environment=${quoteSystemdWord(`HOME=${home}`, { exec: false })}`);
		expect(unit).toContain("Environment=PATH=/usr/bin:/bin");

		const again = mockRunner();
		expect(await runServiceInstall(installArgs({ linger: false }), deps("linux", again))).toBe(0);
		expect(again.calls.map((c) => c.join(" "))).toEqual([
			"systemctl --user daemon-reload",
			"systemctl --user enable --now bound.service",
			"systemctl --user restart bound.service",
		]);
	});

	it("prints a linger failure as a warning and still succeeds", async () => {
		const runner = mockRunner({ "loginctl enable-linger": { code: 1, stderr: "Access denied" } });
		expect(await runServiceInstall(installArgs(), deps("linux", runner))).toBe(0);
		expect(errors.join("\n")).toContain("warning:");
		expect(errors.join("\n")).toContain("Access denied");
	});

	it("falls back to a default PATH when the shell has none", async () => {
		const code = await runServiceInstall(
			installArgs(),
			deps("linux", mockRunner(), { processEnv: { HOME: home } }),
		);
		expect(code).toBe(0);
		expect(readFileSync(unitPath(), "utf-8")).toContain(
			"Environment=PATH=/usr/local/bin:/usr/bin:/bin",
		);
	});

	it("refuses a source checkout", async () => {
		const code = await runServiceInstall(
			installArgs(),
			deps("darwin", mockRunner(), { main: "/src/packages/cli/src/bound.ts" }),
		);
		expect(code).toBe(1);
		expect(errors.join("\n")).toContain("compiled `bound` binary");
		expect(existsSync(plistPath())).toBe(false);
	});

	it("requires the config dir and its required files, without loading them", async () => {
		expect(
			await runServiceInstall(installArgs({ configDir: join(root, "missing") }), deps("linux")),
		).toBe(1);
		expect(errors.join("\n")).toContain("does not exist");
		errors.length = 0;
		// A JS config that would throw if evaluated: install must only check existence.
		writeFileSync(join(configDir, "model_backends.js"), "throw new Error('evaluated')");
		cleanupTmpDirSync(join(configDir, "allowlist.json"));
		expect(await runServiceInstall(installArgs(), deps("linux"))).toBe(1);
		expect(errors.join("\n")).toContain("allowlist.js/.json");
		expect(errors.join("\n")).not.toContain("model_backends");
	});

	it("refuses to replace a unit for another binary or config dir unless --force", async () => {
		expect(await runServiceInstall(installArgs(), deps("darwin"))).toBe(0);
		// Same binary + config dir: reinstall is fine.
		expect(await runServiceInstall(installArgs(), deps("darwin"))).toBe(0);
		const other = deps("darwin", mockRunner(), { execPath: "/opt/other/bound" });
		expect(await runServiceInstall(installArgs(), other)).toBe(1);
		expect(errors.join("\n")).toContain(`already runs ${EXEC}`);
		expect(readFileSync(plistPath(), "utf-8")).toContain(`<string>${EXEC}</string>`);
		expect(await runServiceInstall(installArgs({ force: true }), other)).toBe(0);
		expect(readFileSync(plistPath(), "utf-8")).toContain("<string>/opt/other/bound</string>");
	});

	it("refuses to replace a unit bound did not write unless --force", async () => {
		mkdirSync(join(home, ".config", "systemd", "user"), { recursive: true });
		writeFileSync(unitPath(), "[Service]\nExecStart=/usr/bin/something-else\n");
		expect(await runServiceInstall(installArgs(), deps("linux"))).toBe(1);
		expect(errors.join("\n")).toContain("not written by bound");
		expect(await runServiceInstall(installArgs({ force: true }), deps("linux"))).toBe(0);
	});

	it.skipIf(!POSIX)("refuses a group-readable existing service.env", async () => {
		mkdirSync(dataDir, { recursive: true });
		const envFile = join(dataDir, "service.env");
		writeFileSync(envFile, "A=1\n");
		chmodSync(envFile, 0o644);
		expect(await runServiceInstall(installArgs(), deps("linux"))).toBe(1);
		expect(errors.join("\n")).toContain("chmod 600");
	});

	it("reports bad --env / --env-file input before touching the manager", async () => {
		const runner = mockRunner();
		expect(await runServiceInstall(installArgs({ env: ["1BAD=x"] }), deps("linux", runner))).toBe(
			1,
		);
		expect(
			await runServiceInstall(installArgs({ env: ["UNSET_VAR"] }), deps("linux", runner)),
		).toBe(1);
		expect(
			await runServiceInstall(
				installArgs({ envFile: join(root, "nope.env") }),
				deps("linux", runner),
			),
		).toBe(1);
		const bad = join(root, "bad.env");
		writeFileSync(bad, "  LEADING=space\n");
		expect(await runServiceInstall(installArgs({ envFile: bad }), deps("linux", runner))).toBe(1);
		expect(errors.join("\n")).toContain("invalid environment variable name");
		expect(errors.join("\n")).toContain("UNSET_VAR is not set");
		expect(errors.join("\n")).toContain("nope.env not found");
		expect(errors.join("\n")).toContain(`--env-file ${bad}: line 1`);
		expect(runner.calls).toEqual([]);
	});

	it("rejects a value with a line break", async () => {
		const code = await runServiceInstall(
			installArgs({ env: ["MULTI"] }),
			deps("linux", mockRunner(), { processEnv: { MULTI: "a\nb" } }),
		);
		expect(code).toBe(1);
		expect(errors.join("\n")).toContain("line break");
	});

	it("reports a manager install failure", async () => {
		const runner = mockRunner({ "launchctl bootstrap": { code: 5, stderr: "Bootstrap failed" } });
		expect(await runServiceInstall(installArgs(), deps("darwin", runner))).toBe(1);
		expect(errors.join("\n")).toContain("launchd install failed");
	});
});

describe("runServiceUninstall", () => {
	it("removes the unit and keeps service.env by default", async () => {
		await runServiceInstall(installArgs({ env: ["A=1"] }), deps("linux"));
		logs.length = 0;
		expect(await runServiceUninstall({ configDir, purgeEnv: false }, deps("linux"))).toBe(0);
		expect(existsSync(unitPath())).toBe(false);
		expect(existsSync(join(dataDir, "service.env"))).toBe(true);
		expect(logs.join("\n")).toContain("--purge-env");
	});

	it("deletes service.env with --purge-env", async () => {
		await runServiceInstall(installArgs(), deps("darwin"));
		expect(await runServiceUninstall({ configDir, purgeEnv: true }, deps("darwin"))).toBe(0);
		expect(existsSync(plistPath())).toBe(false);
		expect(existsSync(join(dataDir, "service.env"))).toBe(false);
	});

	it("deletes service.env temporaries a crashed write left behind with --purge-env (#903)", async () => {
		await runServiceInstall(installArgs({ env: ["A=1"] }), deps("darwin"));
		const envPath = join(dataDir, "service.env");
		writeFileSync(`${envPath}.tmp`, "SECRET=posix-leftover\n", { mode: 0o600 });
		writeFileSync(`${envPath}.0a1b2c3d.tmp`, "SECRET=windows-leftover\n", { mode: 0o600 });
		expect(await runServiceUninstall({ configDir, purgeEnv: true }, deps("darwin"))).toBe(0);
		expect(readdirSync(dataDir).filter((n) => n.startsWith("service.env"))).toEqual([]);
		expect(logs.join("\n")).toContain(`${envPath}.tmp`);
		expect(logs.join("\n")).toContain(`${envPath}.0a1b2c3d.tmp`);
	});

	it("purges leftover temporaries even when service.env itself is gone (#903)", async () => {
		mkdirSync(dataDir, { recursive: true });
		const envPath = join(dataDir, "service.env");
		writeFileSync(`${envPath}.tmp`, "SECRET=x\n", { mode: 0o600 });
		expect(await runServiceUninstall({ configDir, purgeEnv: true }, deps("linux"))).toBe(0);
		expect(existsSync(`${envPath}.tmp`)).toBe(false);
	});

	it("keeps leftover temporaries without --purge-env and leaves unrelated names alone (#903)", async () => {
		mkdirSync(dataDir, { recursive: true });
		const envPath = join(dataDir, "service.env");
		const unrelated = [
			"service.env.bak",
			"service.env.tmp.bak",
			"service.env.0A1B2C3D.tmp",
			"service.env.0a1b2c3.tmp",
			"service.env.0a1b2c3d4.tmp",
			"xservice.env.tmp",
			"other.tmp",
		];
		for (const name of unrelated) writeFileSync(join(dataDir, name), "keep");
		writeFileSync(`${envPath}.tmp`, "SECRET=x\n", { mode: 0o600 });
		expect(await runServiceUninstall({ configDir, purgeEnv: false }, deps("linux"))).toBe(0);
		expect(existsSync(`${envPath}.tmp`)).toBe(true);
		expect(await runServiceUninstall({ configDir, purgeEnv: true }, deps("linux"))).toBe(0);
		expect(existsSync(`${envPath}.tmp`)).toBe(false);
		for (const name of unrelated) expect(readFileSync(join(dataDir, name), "utf-8")).toBe("keep");
	});

	it.skipIf(!POSIX)(
		"never follows or removes a link or directory under a temporary's name (#903)",
		async () => {
			mkdirSync(dataDir, { recursive: true });
			const envPath = join(dataDir, "service.env");
			const target = join(root, "elsewhere.txt");
			writeFileSync(target, "not ours");
			symlinkSync(target, `${envPath}.tmp`);
			mkdirSync(`${envPath}.deadbeef.tmp`);
			writeFileSync(join(`${envPath}.deadbeef.tmp`, "inner"), "inner");
			expect(await runServiceUninstall({ configDir, purgeEnv: true }, deps("linux"))).toBe(0);
			expect(readFileSync(target, "utf-8")).toBe("not ours");
			expect(lstatSync(`${envPath}.tmp`).isSymbolicLink()).toBe(true);
			expect(readFileSync(join(`${envPath}.deadbeef.tmp`, "inner"), "utf-8")).toBe("inner");
		},
	);

	it("is a no-op when nothing is installed", async () => {
		const runner = mockRunner();
		expect(await runServiceUninstall({ configDir, purgeEnv: true }, deps("linux", runner))).toBe(0);
		expect(logs.join("\n")).toContain("No systemd service installed");
		expect(runner.calls).toEqual([]);
	});

	it("reports a manager failure", async () => {
		await runServiceInstall(installArgs(), deps("linux"));
		const runner = mockRunner({ "systemctl --user daemon-reload": { code: 1, stderr: "bus" } });
		expect(await runServiceUninstall({ configDir, purgeEnv: false }, deps("linux", runner))).toBe(
			1,
		);
		expect(errors.join("\n")).toContain("systemd uninstall failed");
	});
});

describe("runServiceStatus", () => {
	const showActive = {
		"systemctl --user show": {
			stdout:
				"LoadState=loaded\nActiveState=active\nSubState=running\nMainPID=900\nExecMainStatus=0\n",
		},
	};

	it("exits 0 for an active service and shows supervisor + daemon state", async () => {
		await runServiceInstall(installArgs(), deps("linux"));
		writeSupervisorState(join(dataDir, "supervisor.json"), {
			supervisorPid: 900,
			childPid: 901,
			binary: EXEC,
			commit: "abc1234",
			startedAt: "2026-11-29T00:00:00.000Z",
			restartCount: 2,
			lastEvent: { kind: "restart", at: "2026-11-29T01:00:00.000Z", exitCode: 75, signal: null },
		});
		writeFileSync(join(dataDir, "bound.pid"), "901\n");
		logs.length = 0;
		const code = await runServiceStatus({ configDir }, deps("linux", mockRunner(showActive)));
		expect(code).toBe(STATUS_ACTIVE);
		const out = logs.join("\n");
		expect(out).toContain("systemd");
		expect(out).toContain("active — active (running)");
		expect(out).toContain("Supervisor: pid 900");
		expect(out).toContain(`${EXEC} (commit abc1234)`);
		expect(out).toContain("Restarts:   2");
		expect(out).toContain("restart at 2026-11-29T01:00:00.000Z (exit 75)");
		expect(out).toContain("pid 901 (alive)");
	});

	it("exits 3 for an installed but inactive service and flags a stale PID", async () => {
		await runServiceInstall(installArgs(), deps("darwin"));
		mkdirSync(dataDir, { recursive: true });
		writeFileSync(join(dataDir, "bound.pid"), "4242");
		writeSupervisorState(join(dataDir, "supervisor.json"), {
			supervisorPid: 1,
			childPid: null,
			binary: EXEC,
			commit: "c",
			startedAt: "t0",
			restartCount: 0,
			lastEvent: { kind: "crash", at: "t1", exitCode: null, signal: "SIGKILL" },
		});
		logs.length = 0;
		const runner = mockRunner({ "launchctl print": { code: 113 } });
		const kill = () => {
			throw new Error("ESRCH");
		};
		expect(await runServiceStatus({ configDir }, deps("darwin", runner, { kill }))).toBe(
			STATUS_INACTIVE,
		);
		const out = logs.join("\n");
		expect(out).toContain("inactive — not loaded");
		expect(out).toContain("crash at t1 (SIGKILL)");
		expect(out).toContain("stale PID file");
	});

	it("exits 1 when not installed", async () => {
		const runner = mockRunner({ "systemctl --user show": { stdout: "LoadState=not-found\n" } });
		expect(await runServiceStatus({ configDir }, deps("linux", runner))).toBe(STATUS_NOT_INSTALLED);
		const out = logs.join("\n");
		expect(out).toContain("(not installed)");
		expect(out).toContain("Supervisor state: none");
		expect(out).toContain("no PID in");
	});

	it("omits the exit detail for an event without one", async () => {
		mkdirSync(dataDir, { recursive: true });
		writeSupervisorState(join(dataDir, "supervisor.json"), {
			supervisorPid: 1,
			childPid: 2,
			binary: EXEC,
			commit: "c",
			startedAt: "t0",
			restartCount: 0,
			lastEvent: { kind: "start", at: "t1", exitCode: null, signal: null },
		});
		await runServiceStatus({ configDir }, deps("linux", mockRunner(showActive)));
		expect(logs.join("\n")).toContain("Last event: start at t1\n");
	});
});

describe("runServiceStop", () => {
	it("stops an installed launchd or systemd service", async () => {
		await runServiceInstall(installArgs(), deps("darwin"));
		const mac = mockRunner();
		expect(await runServiceStop(deps("darwin", mac))).toBe(0);
		expect(mac.calls).toEqual([["launchctl", "kill", "SIGTERM", "gui/501/dev.bound.agent"]]);
		expect(logs.join("\n")).toContain("next login");

		await runServiceInstall(installArgs(), deps("linux"));
		const linux = mockRunner();
		expect(await runServiceStop(deps("linux", linux))).toBe(0);
		expect(linux.calls).toEqual([["systemctl", "--user", "stop", "bound.service"]]);
	});

	it("fails when not installed and when the manager fails", async () => {
		expect(await runServiceStop(deps("linux"))).toBe(1);
		expect(errors.join("\n")).toContain("no systemd service installed");
		await runServiceInstall(installArgs(), deps("linux"));
		const runner = mockRunner({ "systemctl --user stop": { code: 5, stderr: "not loaded" } });
		expect(await runServiceStop(deps("linux", runner))).toBe(1);
		expect(errors.join("\n")).toContain("systemd stop failed");
	});
});

describe("runServiceStart", () => {
	const inactive = { "systemctl --user show": { stdout: "ActiveState=inactive\n" } };

	it("starts an installed systemd unit when no daemon is running", async () => {
		await runServiceInstall(installArgs(), deps("linux"));
		const runner = mockRunner(inactive);
		expect(await runServiceStart({ configDir }, deps("linux", runner))).toBe(0);
		expect(runner.calls.at(-1)).toEqual(["systemctl", "--user", "start", "bound.service"]);
		expect(logs.join("\n")).toContain("Started the systemd service");
	});

	it("bootstraps an unloaded launchd agent, then kickstarts it", async () => {
		await runServiceInstall(installArgs(), deps("darwin"));
		const runner = mockRunner({ "launchctl print": { code: 113, stderr: "not found" } });
		expect(await runServiceStart({ configDir }, deps("darwin", runner))).toBe(0);
		expect(runner.calls.slice(-2)).toEqual([
			["launchctl", "bootstrap", "gui/501", plistPath()],
			["launchctl", "kickstart", "gui/501/dev.bound.agent"],
		]);
	});

	it("refuses when a live daemon PID file exists", async () => {
		await runServiceInstall(installArgs(), deps("linux"));
		writeFileSync(join(dataDir, "bound.pid"), "4242\n");
		const runner = mockRunner(inactive);
		expect(await runServiceStart({ configDir }, deps("linux", runner))).toBe(1);
		expect(errors.join("\n")).toContain("already running (pid 4242");
		expect(runner.calls.some((c) => c.includes("start"))).toBe(false);
	});

	it("ignores a stale PID file and refuses an already-active unit", async () => {
		await runServiceInstall(installArgs(), deps("linux"));
		writeFileSync(join(dataDir, "bound.pid"), "4242\n");
		const dead = () => {
			throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
		};
		expect(
			await runServiceStart({ configDir }, deps("linux", mockRunner(inactive), { kill: dead })),
		).toBe(0);

		const active = mockRunner({
			"systemctl --user show": { stdout: "ActiveState=active\nSubState=running\n" },
		});
		expect(await runServiceStart({ configDir }, deps("linux", active, { kill: dead }))).toBe(1);
		expect(errors.join("\n")).toContain("already active");
	});

	it("fails when not installed and when the manager fails", async () => {
		expect(await runServiceStart({ configDir }, deps("linux"))).toBe(1);
		expect(errors.join("\n")).toContain("no systemd service installed");
		await runServiceInstall(installArgs(), deps("linux"));
		const runner = mockRunner({
			...inactive,
			"systemctl --user start": { code: 1, stderr: "Job failed" },
		});
		expect(await runServiceStart({ configDir }, deps("linux", runner))).toBe(1);
		expect(errors.join("\n")).toContain("systemd start failed");
	});
});

describe("runServiceCommand", () => {
	it("dispatches each parsed command", async () => {
		const runner = mockRunner({ "systemctl --user show": { stdout: "LoadState=not-found\n" } });
		const d = deps("linux", runner);
		expect(await runServiceCommand({ command: "install", args: installArgs() }, d)).toBe(0);
		expect(await runServiceCommand({ command: "stop", args: {} }, d)).toBe(0);
		// The unit file exists but systemctl reports it inactive.
		expect(await runServiceCommand({ command: "status", args: { configDir } }, d)).toBe(
			STATUS_INACTIVE,
		);
		expect(
			await runServiceCommand({ command: "uninstall", args: { configDir, purgeEnv: false } }, d),
		).toBe(0);
		expect(existsSync(unitPath())).toBe(false);
	});
});

describe("Windows SCM", () => {
	const WIN_EXEC = "C:\\Bound\\bound.exe";
	let copiedBinaries: { from: string; to: string }[] = [];
	const win = (runner = mockRunner(), o: Partial<ServiceCommandDeps> = {}) => {
		copiedBinaries = [];
		// A real helper file: install refuses before touching SCM when none exists (#616).
		const helper = join(root, "bound-service.exe");
		writeFileSync(helper, "MZ");
		// No real mkdir: win32.join turns the POSIX tmpdir into a backslash-named relative path.
		return deps("win32", runner, {
			execPath: WIN_EXEC,
			serviceHelperPath: () => helper,
			serviceMkdir: () => {},
			serviceInstallBinaries: (copies) => void copiedBinaries.push(...copies),
			serviceAclRunner: fakeAclRunner().run,
			...o,
		});
	};
	const qc = (exec: string, cfg = configDir) => ({
		stdout: `        BINARY_PATH_NAME   : "C:\\Bound\\bound-service.exe" --exec "${exec}" --config-dir "${cfg}"\n`,
	});
	const absent = { code: 1060, stdout: "[SC] OpenService FAILED 1060:" };

	it("installs fresh with sc.exe create, then ACLs, then start", async () => {
		const runner = mockRunner({ "sc.exe qc": absent });
		expect(await runServiceInstall(installArgs(), win(runner))).toBe(0);
		const joined = runner.calls.map((c) => c.join(" "));
		const create = joined.findIndex((c) => c.startsWith("sc.exe create Bound"));
		const acl = joined.findIndex((c) => c.startsWith("icacls"));
		expect(create).toBeGreaterThan(-1);
		expect(acl).toBeGreaterThan(create);
		expect(joined.at(-1)).toBe("sc.exe start Bound");
		expect(logs.join("\n")).toContain("Installed scm service");
		expect(logs.join("\n")).toContain("NT SERVICE\\Bound read");
		// #665: the service runs a service-owned copy, not the shared bin dir's binary.
		expect(copiedBinaries[0]?.from).toBe(WIN_EXEC);
		expect(copiedBinaries[0]?.to).toMatch(/[\\/]data[\\/]bin[\\/]bound\.exe$/);
		const createCall = runner.calls.find((c) => c[1] === "create") ?? [];
		const binPath = createCall[createCall.indexOf("binPath=") + 1] ?? "";
		expect(binPath).toContain(`--exec "${copiedBinaries[0]?.to}"`);
		expect(binPath).not.toContain(`--exec "${WIN_EXEC}"`);
		expect(logs.join("\n")).toContain("Service binaries: copied to");
	});

	it("creates the data directory protected before service.env or anything else is written (#877)", async () => {
		const seen: { dataDir: boolean; staging: boolean }[] = [];
		const acl = fakeAclRunner({
			onCreate: (staging) =>
				seen.push({ dataDir: existsSync(dataDir), staging: existsSync(staging) }),
		});
		const code = await runServiceInstall(
			installArgs({ env: ["API_KEY=abc"] }),
			win(mockRunner({ "sc.exe qc": absent }), { serviceAclRunner: acl.run }),
		);
		expect(seen).toEqual([{ dataDir: false, staging: false }]);
		expect(errors).toEqual([]);
		expect(code).toBe(0);
		expect(readFileSync(join(dataDir, "service.env"), "utf-8")).toBe("API_KEY=abc\n");
	});

	it("writes no secrets and installs nothing when the directory cannot be protected (#877)", async () => {
		const runner = mockRunner({ "sc.exe qc": absent });
		const code = await runServiceInstall(
			installArgs({ env: ["API_KEY=abc"] }),
			win(runner, { serviceAclRunner: fakeAclRunner({ failCreate: true }).run }),
		);
		expect(code).toBe(1);
		expect(errors.join("\n")).toContain("CreateDirectoryW failed: 5");
		expect(existsSync(dataDir)).toBe(false);
		expect(runner.calls.every((c) => c[1] === "qc")).toBe(true);
	});

	it("shows who else can access an existing data directory during install (#877)", async () => {
		mkdirSync(dataDir);
		const acl = fakeAclRunner({ dirSd: `O:${OPERATOR_SID}D:PAI(A;OICI;FA;;;SY)(A;OICI;FR;;;BU)` });
		const code = await runServiceInstall(
			installArgs(),
			win(mockRunner({ "sc.exe qc": absent }), { serviceAclRunner: acl.run }),
		);
		expect(errors.join("\n")).toContain("warning: Other local accounts can access");
		expect(errors.join("\n")).toContain("S-1-5-32-545 (read)");
		expect(code).toBe(0);
	});

	it("creates service.env's replacement empty and restricted before writing secrets to it (#877)", async () => {
		mkdirSync(dataDir);
		const envPath = join(dataDir, "service.env");
		writeFileSync(envPath, "OLD=1\n", { mode: 0o600 });
		// Planted under the name the unrestricted writer used: never written through.
		writeFileSync(`${envPath}.tmp`, "planted");
		const seen: { sddl: string; content: string; current: string }[] = [];
		const acl = fakeAclRunner({
			onPrivateFile: (path, sddl) =>
				seen.push({
					sddl,
					content: readFileSync(path, "utf-8"),
					current: readFileSync(envPath, "utf-8"),
				}),
		});
		const code = await runServiceInstall(
			installArgs({ env: ["API_KEY=abc"] }),
			win(mockRunner({ "sc.exe qc": absent }), { serviceAclRunner: acl.run }),
		);
		expect(seen).toEqual([
			{
				sddl: `D:P(A;;FA;;;${OPERATOR_SID})(A;;FA;;;S-1-5-18)(A;;FA;;;S-1-5-32-544)(A;;FR;;;${serviceAccountSid("Bound")})`,
				content: "",
				current: "OLD=1\n",
			},
		]);
		expect(code).toBe(0);
		expect(readFileSync(envPath, "utf-8")).toBe("API_KEY=abc\nOLD=1\n");
		expect(readFileSync(`${envPath}.tmp`, "utf-8")).toBe("planted");
		expect(readdirSync(dataDir).sort()).toEqual(["service.env", "service.env.tmp"]);
	});

	it("keeps the old service.env and installs nothing when the restricted file cannot be created (#877)", async () => {
		mkdirSync(dataDir);
		const envPath = join(dataDir, "service.env");
		writeFileSync(envPath, "OLD=1\n", { mode: 0o600 });
		const runner = mockRunner({ "sc.exe qc": absent });
		const code = await runServiceInstall(
			installArgs({ env: ["API_KEY=abc"] }),
			win(runner, { serviceAclRunner: fakeAclRunner({ failPrivateFile: true }).run }),
		);
		expect(code).toBe(1);
		expect(errors.join("\n")).toContain("Access is denied.");
		expect(readFileSync(envPath, "utf-8")).toBe("OLD=1\n");
		expect(readdirSync(dataDir)).toEqual(["service.env"]);
		expect(runner.calls.every((c) => c[1] === "qc")).toBe(true);
	});

	it("records the installing operator's SID under the service's own registry key (#877)", async () => {
		const acl = fakeAclRunner();
		const runner = mockRunner({ "sc.exe qc": absent });
		expect(await runServiceInstall(installArgs(), win(runner, { serviceAclRunner: acl.run }))).toBe(
			0,
		);
		const add = acl.calls.find((c) => c.args[0] === "add");
		expect(add?.command).toMatch(/System32\\reg\.exe$/);
		expect(add?.args[1]).toBe("HKLM\\SYSTEM\\CurrentControlSet\\Services\\Bound\\Parameters");
		expect(add?.args.join(" ")).toContain(OPERATOR_SID);
	});

	it.skipIf(POSIX)("install creates a private data directory on real Windows (#877)", async () => {
		// sc.exe is mocked, and the registry write is intercepted: no service exists here.
		const real = createAclRunner(5_000);
		const run: AsyncAclRunner = async (command, args, options) =>
			/reg\.exe$/i.test(command)
				? { status: args[0] === "add" ? 0 : 1, stdout: "", stderr: "" }
				: real(command, args, options);
		const code = await runServiceInstall(
			installArgs({ env: ["API_KEY=abc"] }),
			win(mockRunner({ "sc.exe qc": absent }), { serviceAclRunner: run }),
		);
		expect(code, errors.join("\n")).toBe(0);
		expect(readFileSync(join(dataDir, "service.env"), "utf-8")).toBe("API_KEY=abc\n");
		const report = await checkDataDirAccess(dataDir, { run });
		expect(report, JSON.stringify(report)).toEqual({ status: "private" });
	});

	it.skipIf(POSIX)(
		"restricts service.env from creation in an exposed directory on real Windows (#877)",
		async () => {
			// icacls is mocked during install, so the file's access list comes from its creation alone.
			mkdirSync(dataDir);
			const system32 = win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32");
			const granted = spawnSync(
				win32.join(system32, "icacls.exe"),
				[dataDir, "/grant", "*S-1-5-32-545:(OI)(CI)(RX)"],
				{ encoding: "utf8", windowsHide: true },
			);
			expect(granted.status, granted.stdout + granted.stderr).toBe(0);
			const real = createAclRunner(30_000);
			const run: AsyncAclRunner = async (command, args, options) =>
				/reg\.exe$/i.test(command)
					? { status: args[0] === "add" ? 0 : 1, stdout: "", stderr: "" }
					: real(command, args, options);
			const code = await runServiceInstall(
				installArgs({ env: ["API_KEY=abc"] }),
				win(mockRunner({ "sc.exe qc": absent }), { serviceAclRunner: run }),
			);
			expect(code, errors.join("\n")).toBe(0);
			const envPath = join(dataDir, "service.env");
			expect(readFileSync(envPath, "utf-8")).toBe("API_KEY=abc\n");
			const acl = await real(
				win32.join(system32, "WindowsPowerShell", "v1.0", "powershell.exe"),
				["-NoProfile", "-NonInteractive", "-Command", "(Get-Acl -LiteralPath $env:P).Sddl"],
				{ env: { P: envPath } },
			);
			expect(acl.stdout, acl.stderr).toMatch(/D:P(AI)?\(/);
			expect(acl.stdout).not.toContain(";;;BU)");
			expect(acl.stdout).toContain(`;FR;;;${serviceAccountSid("Bound")})`);
		},
	);

	it("re-running install migrates a legacy in-place service to the service-owned copy (#665)", async () => {
		const runner = mockRunner({ "sc.exe qc": qc(WIN_EXEC) });
		expect(await runServiceInstall(installArgs(), win(runner))).toBe(0);
		const config = runner.calls.find((c) => c[1] === "config") ?? [];
		const binPath = config[config.indexOf("binPath=") + 1] ?? "";
		expect(binPath).toMatch(/--exec "[^"]*[\\/]data[\\/]bin[\\/]bound\.exe"/);
		expect(copiedBinaries.map((c) => c.from)).toContain(WIN_EXEC);
	});

	it("reinstalls the same binary with stop + config", async () => {
		const runner = mockRunner({ "sc.exe qc": qc(WIN_EXEC) });
		expect(await runServiceInstall(installArgs(), win(runner))).toBe(0);
		const joined = runner.calls.map((c) => c.join(" "));
		expect(joined).toContain("sc.exe stop Bound");
		expect(joined.some((c) => c.startsWith("sc.exe config Bound binPath="))).toBe(true);
		expect(joined.some((c) => c.startsWith("sc.exe create"))).toBe(false);
	});

	it("reinstalls from the canonical bin even when SCM spelled its paths differently (#808)", async () => {
		const canonical = join(configDir, "..", "data", "bin", "bound.exe");
		const runner = mockRunner({
			"sc.exe qc": qc(canonical.toUpperCase(), configDir.toUpperCase()),
		});
		expect(await runServiceInstall(installArgs(), win(runner, { execPath: canonical }))).toBe(0);
		expect(copiedBinaries).toEqual([]);
		expect(logs.join("\n")).not.toContain("Service binaries: copied to");
		expect(runner.calls.at(-1)).toEqual(["sc.exe", "start", "Bound"]);
	});

	it("refuses a foreign or mismatched service unless --force", async () => {
		const foreign = mockRunner({ "sc.exe qc": { stdout: "BINARY_PATH_NAME : C:\\x.exe\n" } });
		expect(await runServiceInstall(installArgs(), win(foreign))).toBe(1);
		expect(errors.join("\n")).toContain("not written by bound");
		expect(foreign.calls.every((c) => c[0] === "sc.exe" && c[1] === "qc")).toBe(true);

		const other = mockRunner({ "sc.exe qc": qc("C:\\Other\\bound.exe") });
		expect(await runServiceInstall(installArgs(), win(other))).toBe(1);
		expect(errors.join("\n")).toContain("already runs C:\\Other\\bound.exe");
		expect(other.calls).toHaveLength(1);

		const forced = mockRunner({ "sc.exe qc": qc("C:\\Other\\bound.exe") });
		expect(await runServiceInstall(installArgs({ force: true }), win(forced))).toBe(0);
	});

	it("refuses before any sc.exe mutation when no bound-service.exe exists", async () => {
		const runner = mockRunner({ "sc.exe qc": absent });
		const code = await runServiceInstall(
			installArgs(),
			deps("win32", runner, { execPath: WIN_EXEC, serviceHelperPath: () => null }),
		);
		expect(code).toBe(1);
		expect(errors.join("\n")).toContain("bound-service.exe was not found");
		expect(runner.calls.every((c) => c[0] === "sc.exe" && c[1] === "qc")).toBe(true);
	});

	it("uninstalls with stop + delete, and is a no-op when absent", async () => {
		const runner = mockRunner({ "sc.exe qc": qc(WIN_EXEC) });
		expect(await runServiceUninstall({ configDir, purgeEnv: false }, win(runner))).toBe(0);
		expect(runner.calls.map((c) => c.join(" "))).toEqual([
			"sc.exe qc Bound",
			"sc.exe stop Bound",
			"sc.exe queryex Bound",
			"sc.exe delete Bound",
			"sc.exe queryex Bound",
		]);
		const none = mockRunner({ "sc.exe qc": absent });
		expect(await runServiceUninstall({ configDir, purgeEnv: false }, win(none))).toBe(0);
		expect(logs.join("\n")).toContain("No scm service installed");
	});

	it("status maps RUNNING to active and 1060 to not installed", async () => {
		const running = mockRunner({
			"sc.exe queryex": {
				stdout: "        STATE              : 4  RUNNING\n        PID                : 77\n",
			},
		});
		expect(await runServiceStatus({ configDir }, win(running))).toBe(STATUS_ACTIVE);
		expect(logs.join("\n")).toContain("Supervisor: pid 77");
		const stopped = mockRunner({
			"sc.exe queryex": { stdout: "        STATE              : 1  STOPPED\n" },
		});
		expect(await runServiceStatus({ configDir }, win(stopped))).toBe(STATUS_INACTIVE);
		const missing = mockRunner({ "sc.exe queryex": absent });
		expect(await runServiceStatus({ configDir }, win(missing))).toBe(STATUS_NOT_INSTALLED);
	});

	it("stop runs sc.exe stop, refuses when absent, and hints elevation on access denied", async () => {
		const runner = mockRunner({ "sc.exe qc": qc(WIN_EXEC) });
		expect(await runServiceStop(win(runner))).toBe(0);
		expect(runner.calls.at(-1)).toEqual(["sc.exe", "queryex", "Bound"]);
		expect(runner.calls.map((c) => c.join(" "))).toContain("sc.exe stop Bound");
		expect(logs.join("\n")).toContain("sc.exe start Bound");
		expect(await runServiceStop(win(mockRunner({ "sc.exe qc": absent })))).toBe(1);
		expect(errors.join("\n")).toContain("no scm service installed");
		const denied = mockRunner({
			"sc.exe qc": qc(WIN_EXEC),
			"sc.exe stop": { code: 5, stdout: "[SC] OpenService FAILED 5:" },
		});
		expect(await runServiceStop(win(denied))).toBe(1);
		expect(errors.join("\n")).toContain("elevated (Administrator)");
	});

	describe("service binary version guard (#776)", () => {
		const v = (version: string, commit = "c0ffee1", buildTime?: string): BinaryVersion => ({
			version,
			commit,
			...(buildTime ? { buildTime } : {}),
		});
		const versions = (existing: BinaryVersion | null, self: BinaryVersion) => {
			const probed: string[] = [];
			return {
				probed,
				overrides: {
					probeVersion: async (binary: string) => {
						probed.push(binary);
						return existing;
					},
					selfVersion: async () => self,
				},
			};
		};

		it("refuses to replace a 0.0.316 service binary with a dev build and leaves it unchanged", async () => {
			const runner = mockRunner({ "sc.exe qc": qc(WIN_EXEC) });
			const { probed, overrides } = versions(v("0.0.316", "a4fa2ef"), v("dev", "5bad4d4f"));
			expect(await runServiceInstall(installArgs(), win(runner, overrides))).toBe(1);
			const error = errors.join("\n");
			expect(error).toContain("bound 0.0.316 (a4fa2ef)");
			expect(error).toContain("bound dev (5bad4d4f)");
			expect(error).toContain("a dev build with no build time");
			expect(error).toContain("bound service upgrade");
			expect(error).toContain("--force");
			expect(probed[0]).toMatch(/[\\/]data[\\/]bin[\\/]bound\.exe$/);
			expect(copiedBinaries).toEqual([]);
			// Nothing past reading the service config ran: no stop, config, or copy.
			expect(runner.calls.every((c) => c[0] === "sc.exe" && c[1] === "qc")).toBe(true);
		});

		it("refuses an older release the same way", async () => {
			const runner = mockRunner({ "sc.exe qc": qc(WIN_EXEC) });
			const { overrides } = versions(v("0.0.316", "rel0316"), v("0.0.315", "rel0315"));
			expect(await runServiceInstall(installArgs(), win(runner, overrides))).toBe(1);
			expect(errors.join("\n")).toContain("release 0.0.315 is older than 0.0.316");
			expect(copiedBinaries).toEqual([]);
		});

		for (const self of ["0.0.316", "0.0.317"]) {
			it(`replaces the binary from ${self} and prints both versions`, async () => {
				const runner = mockRunner({ "sc.exe qc": qc(WIN_EXEC) });
				const { overrides } = versions(v("0.0.316", "old1111"), v(self, "new2222"));
				expect(await runServiceInstall(installArgs(), win(runner, overrides))).toBe(0);
				const out = logs.join("\n");
				expect(out).toContain(`Service binary: ${WIN_EXEC} (bound ${self} (new2222))`);
				expect(out).toContain("replacing");
				expect(out).toContain("(bound 0.0.316 (old1111))");
				expect(copiedBinaries[0]?.from).toBe(WIN_EXEC);
				expect(errors).toEqual([]);
			});
		}

		it("--force allows the downgrade and logs it", async () => {
			const runner = mockRunner({ "sc.exe qc": qc(WIN_EXEC) });
			const { overrides } = versions(v("0.0.316", "a4fa2ef"), v("dev", "5bad4d4f"));
			expect(await runServiceInstall(installArgs({ force: true }), win(runner, overrides))).toBe(0);
			const error = errors.join("\n");
			expect(error).toContain("warning: --force: downgrading the service binary");
			expect(error).toContain("bound 0.0.316 (a4fa2ef)");
			expect(error).toContain("bound dev (5bad4d4f)");
			expect(copiedBinaries[0]?.from).toBe(WIN_EXEC);
		});

		it("replaces a dev or unreadable service binary without --force", async () => {
			for (const existing of [v("dev"), null]) {
				const runner = mockRunner({ "sc.exe qc": qc(WIN_EXEC) });
				const { overrides } = versions(existing, v("dev"));
				expect(await runServiceInstall(installArgs(), win(runner, overrides))).toBe(0);
				expect(copiedBinaries[0]?.from).toBe(WIN_EXEC);
			}
			expect(errors).toEqual([]);
		});

		it("does not copy the service binary onto itself when install runs from the service bin dir", async () => {
			const serviceExe = "C:\\Bound\\data\\bin\\bound.exe";
			const runner = mockRunner({ "sc.exe qc": qc(serviceExe) });
			const { overrides } = versions(v("0.0.316"), v("0.0.316"));
			expect(
				await runServiceInstall(installArgs(), win(runner, { ...overrides, execPath: serviceExe })),
			).toBe(0);
			expect(copiedBinaries.some((c) => c.from.toLowerCase() === c.to.toLowerCase())).toBe(false);
		});

		it("does not probe or copy onto itself when install runs from the service bin dir", async () => {
			const { serviceBinary } = await import("../paths");
			const serviceExe = serviceBinary(dataDir, "bound");
			const runner = mockRunner({ "sc.exe qc": qc(serviceExe) });
			const { probed, overrides } = versions(v("0.0.316"), v("0.0.316"));
			expect(
				await runServiceInstall(installArgs(), win(runner, { ...overrides, execPath: serviceExe })),
			).toBe(0);
			expect(probed).toEqual([]);
			expect(copiedBinaries.map((c) => c.from)).not.toContain(serviceExe);
		});

		it("checks a POSIX unit's binary when --force moves it, and logs the downgrade", async () => {
			const svc = "/opt/svc/bound";
			expect(
				await runServiceInstall(installArgs(), deps("linux", mockRunner(), { execPath: svc })),
			).toBe(0);
			const { probed, overrides } = versions(v("0.0.316", "rel0316"), v("dev", "dev5bad"));
			expect(
				await runServiceInstall(
					installArgs({ force: true }),
					deps("linux", mockRunner(), overrides),
				),
			).toBe(0);
			expect(probed).toEqual([svc]);
			expect(errors.join("\n")).toContain("warning: --force: downgrading the service binary");
			expect(readFileSync(unitPath(), "utf-8")).toContain(EXEC);
		});

		it("does not probe a POSIX unit that runs this binary in place", async () => {
			expect(await runServiceInstall(installArgs(), deps("darwin"))).toBe(0);
			const { probed, overrides } = versions(v("0.0.316"), v("dev"));
			expect(await runServiceInstall(installArgs(), deps("darwin", mockRunner(), overrides))).toBe(
				0,
			);
			expect(probed).toEqual([]);
			expect(logs.join("\n")).toContain(`Service binary: ${EXEC} (bound dev (c0ffee1))`);
		});

		it("allows a dev build newer than the release and refuses an older one, by build time", async () => {
			const release = {
				version: "0.0.316",
				commit: "a4fa2ef",
				buildTime: "2026-12-16T22:00:00.000Z",
			};
			const fresh = { version: "dev", commit: "9e9e9e9", buildTime: "2026-12-17T04:00:00.000Z" };
			const stale = { version: "dev", commit: "5bad4d4f", buildTime: "2026-12-15T10:00:00.000Z" };
			const ok = versions(release, fresh);
			expect(
				await runServiceInstall(
					installArgs(),
					win(mockRunner({ "sc.exe qc": qc(WIN_EXEC) }), ok.overrides),
				),
			).toBe(0);
			expect(logs.join("\n")).toContain("bound dev (9e9e9e9, built 2026-12-17T04:00:00.000Z)");
			expect(logs.join("\n")).toContain("bound 0.0.316 (a4fa2ef, built 2026-12-16T22:00:00.000Z)");
			expect(errors).toEqual([]);
			const bad = versions(release, stale);
			expect(
				await runServiceInstall(
					installArgs(),
					win(mockRunner({ "sc.exe qc": qc(WIN_EXEC) }), bad.overrides),
				),
			).toBe(1);
			expect(errors.join("\n")).toContain(
				"built 2026-12-15T10:00:00.000Z, before 2026-12-16T22:00:00.000Z",
			);
		});

		it("parses version lines and classifies downgrades", () => {
			expect(parseBinaryVersion("bound 0.0.316 (a4fa2ef, built 2026-12-17T00:00:00Z)\n")).toEqual({
				version: "0.0.316",
				commit: "a4fa2ef",
				buildTime: "2026-12-17T00:00:00Z",
			});
			expect(parseBinaryVersion("bound dev (dev, built unknown)")).toEqual({
				version: "dev",
				commit: "dev",
				buildTime: "unknown",
			});
			expect(parseBinaryVersion("not bound")).toBeNull();
			expect(binaryDowngrade(v("0.0.316", "a"), v("dev", "b"))).toContain("a dev build");
			expect(binaryDowngrade(v("0.0.316", "a"), v("0.0.2", "b"))).toContain("older than");
			expect(binaryDowngrade(v("0.0.316", "a"), v("weird", "b"))).toContain("non-release build");
			expect(binaryDowngrade(v("0.0.316", "a"), v("v0.0.316", "b"))).toBeNull();
			expect(binaryDowngrade(v("0.0.316", "a"), v("0.1.0", "b"))).toBeNull();
			expect(binaryDowngrade(v("0.0.316", "same"), v("dev", "same"))).toBeNull();
			expect(binaryDowngrade(v("dev", "a"), v("dev", "b"))).toBeNull();
			expect(binaryDowngrade(null, v("dev"))).toBeNull();
			expect(
				binaryDowngrade(
					v("dev", "a", "2026-12-17T00:00:00Z"),
					v("dev", "b", "2026-12-16T00:00:00Z"),
				),
			).toContain("before");
			expect(
				binaryDowngrade(
					v("0.0.316", "a", "2026-12-17T00:00:00Z"),
					v("dev", "b", "2026-12-18T00:00:00Z"),
				),
			).toBeNull();
		});
	});
});
