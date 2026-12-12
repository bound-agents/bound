import { describe, expect, it } from "bun:test";
import { resolveServicePaths } from "../paths";
import {
	aclCommands,
	createWindowsScmManager,
	parseBinPath,
	parseScQueryex,
	SERVICE_ACCOUNT,
} from "../windows-scm";
import { mockRunner } from "./mock-runner";

const paths = resolveServicePaths(
	"C:\\Users\\me\\bound\\config",
	"C:\\Program Files\\Bound\\bound.exe",
	"B:/~BUN/root/bound",
	"win32",
);
const HELPER = "C:\\Users\\me\\bound\\data\\bound-service.exe";

function manager(runner = mockRunner()) {
	const dirs: string[] = [];
	const mgr = createWindowsScmManager({
		runner,
		uid: 0,
		home: "C:\\Users\\me",
		user: "me",
		helperPath: () => HELPER,
		mkdir: (p) => dirs.push(p),
		exists: () => true,
	});
	return { mgr, runner, dirs };
}

describe("windows-scm", () => {
	it("renders a quoted binPath that parses back", () => {
		const { mgr } = manager();
		const bin = mgr.render(paths, { home: "", path: "" });
		expect(bin).toBe(
			`"${HELPER}" --exec "C:\\Program Files\\Bound\\bound.exe" --config-dir "C:\\Users\\me\\bound\\config"`,
		);
		expect(parseBinPath(bin)).toEqual({ execPath: paths.execPath, configDir: paths.configDir });
		expect(mgr.parseInstalled(`        BINARY_PATH_NAME   : ${bin}\n`)).toEqual({
			execPath: paths.execPath,
			configDir: paths.configDir,
		});
		expect(parseBinPath('"C:\\other\\svc.exe" --exec x --config-dir y')).toBeNull();
	});

	it("readInstalled: null when absent, foreign for another binary", async () => {
		expect(
			await manager(mockRunner({ "sc.exe qc": { code: 1060 } })).mgr.readInstalled?.(),
		).toBeNull();
		const foreign = mockRunner({ "sc.exe qc": { stdout: "BINARY_PATH_NAME : C:\\x.exe\n" } });
		expect(await manager(foreign).mgr.readInstalled?.()).toBe("foreign");
	});

	it("install creates, configures recovery, applies ACLs, and starts", async () => {
		const { mgr, runner } = manager();
		const bin = mgr.render(paths, { home: "", path: "" });
		const result = await mgr.install(bin, { linger: true, replace: false });
		expect(result).toEqual({ ok: true, value: [] });
		const joined = runner.calls.map((c) => c.join(" "));
		expect(joined.some((c) => c.startsWith("icacls") && c.includes("/inheritance:r"))).toBe(true);
		expect(runner.calls).toContainEqual([
			"sc.exe",
			"create",
			"Bound",
			"binPath=",
			bin,
			"start=",
			"auto",
			"obj=",
			SERVICE_ACCOUNT,
			"DisplayName=",
			"Bound Agent Daemon",
		]);
		expect(joined).toContain("sc.exe sidtype Bound unrestricted");
		expect(joined).toContain(
			"sc.exe failure Bound reset= 60 actions= restart/5000/restart/5000/restart/5000",
		);
		expect(joined).toContain("sc.exe failureflag Bound 1");
		expect(joined.at(-1)).toBe("sc.exe start Bound");
		const firstAcl = joined.findIndex((c) => c.startsWith("icacls"));
		expect(firstAcl).toBeGreaterThan(joined.indexOf("sc.exe failureflag Bound 1"));
		expect(joined.findIndex((c) => c.startsWith("sc.exe create"))).toBeLessThan(firstAcl);
		expect(joined).toContain(`icacls C:\\Users\\me\\bound /grant ${SERVICE_ACCOUNT}:(RX)`);
	});

	it("replace stops then reconfigures", async () => {
		const { mgr, runner } = manager(
			mockRunner({
				"sc.exe qc": {
					stdout: `        BINARY_PATH_NAME   : "${HELPER}" --exec x --config-dir y\n`,
				},
				"sc.exe stop": { code: 1062, stdout: "FAILED 1062:" },
			}),
		);
		const bin = mgr.render(paths, { home: "", path: "" });
		expect((await mgr.install(bin, { linger: true, replace: true })).ok).toBe(true);
		const joined = runner.calls.map((c) => c.join(" "));
		expect(joined).toContain("sc.exe stop Bound");
		expect(joined.some((c) => c.startsWith("sc.exe config Bound binPath="))).toBe(true);
		expect(joined.some((c) => c.startsWith("sc.exe create"))).toBe(false);
	});

	it("reports access denied with an elevation hint", async () => {
		const { mgr, runner } = manager(
			mockRunner({
				"sc.exe create": { code: 5, stdout: "[SC] OpenSCManager FAILED 5:\nAccess is denied." },
			}),
		);
		mgr.render(paths, { home: "", path: "" });
		const result = await mgr.install("x", { linger: true, replace: false });
		expect(!result.ok && result.error).toContain("elevated (Administrator)");
		expect(runner.calls.some((c) => c[0] === "icacls")).toBe(false);
	});

	it("uninstall stops and deletes", async () => {
		const { mgr, runner } = manager();
		expect((await mgr.uninstall()).ok).toBe(true);
		expect(runner.calls.map((c) => c.join(" "))).toEqual([
			"sc.exe stop Bound",
			"sc.exe queryex Bound",
			"sc.exe delete Bound",
			"sc.exe queryex Bound",
		]);
	});

	it("status parses queryex and maps 1060 to not installed", async () => {
		const out =
			"SERVICE_NAME: Bound\n        STATE              : 4  RUNNING\n        PID                : 1234\n";
		expect(parseScQueryex(out)).toEqual({ state: "RUNNING", pid: 1234 });
		const running = await manager(mockRunner({ "sc.exe queryex": { stdout: out } })).mgr.status();
		expect(running).toEqual({
			manager: "scm",
			installed: true,
			active: true,
			pid: 1234,
			detail: "state = RUNNING",
		});
		const missing = await manager(
			mockRunner({ "sc.exe queryex": { code: 1060, stdout: "FAILED 1060:" } }),
		).mgr.status();
		expect(missing).toEqual({
			manager: "scm",
			installed: false,
			active: false,
			pid: null,
			detail: "not installed",
		});
	});

	it("aclCommands grants the virtual account what the daemon needs", () => {
		const cmds = aclCommands({
			helperPath: HELPER,
			execPath: paths.execPath,
			configDir: paths.configDir,
			dataDir: paths.dataDir,
			workDir: "C:\\Users\\me\\bound",
			logsDir: "C:\\Users\\me\\bound\\logs",
			envFile: paths.envFile,
			user: "me",
		}).map((c) => c.join(" "));
		expect(cmds[0]).toContain(`${SERVICE_ACCOUNT}:(R)`);
		expect(cmds).toContain(`icacls ${paths.dataDir} /grant ${SERVICE_ACCOUNT}:(OI)(CI)M`);
		expect(cmds).toContain(
			`icacls C:\\Program Files\\Bound /grant ${SERVICE_ACCOUNT}:(OI)(CI)(RX)`,
		);
		expect(cmds).toContain(`icacls ${paths.execPath} /grant ${SERVICE_ACCOUNT}:(RX)`);
		expect(cmds).toContain(`icacls C:\\Users\\me\\bound /grant ${SERVICE_ACCOUNT}:(RX)`);
	});
});
