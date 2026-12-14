import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import type { CliIO } from "../../../lib/cli-app";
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
import { writeSupervisorState } from "../supervisor-state";
import { quoteSystemdWord } from "../systemd";
import { mockRunner } from "./mock-runner";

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
});
