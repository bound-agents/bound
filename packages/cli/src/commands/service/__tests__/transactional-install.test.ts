// #616: reinstall rollback, fresh-install teardown, and confirmed stop/unload
// before unit removal, across launchd, systemd, and the Windows SCM.

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { createLaunchdManager } from "../launchd";
import type { CommandResult, CommandRunner } from "../manager";
import { resolveServicePaths } from "../paths";
import { createSystemdManager } from "../systemd";
import {
	createWindowsScmManager,
	parseScQc,
	SCM_DELETE_DEADLINE_MS,
	SCM_STOP_DEADLINE_MS,
	SERVICE_ACCOUNT,
} from "../windows-scm";
import { materializeServiceHelper } from "../windows-service-runtime";

/** A runner whose answer depends on the call; `undefined` means success with no output. */
function scripted(
	handler: (argv: string[], joined: string) => Partial<CommandResult> | undefined,
): CommandRunner & { calls: string[][]; joined: () => string[] } {
	const calls: string[][] = [];
	return {
		calls,
		joined: () => calls.map((c) => c.join(" ")),
		async run(argv) {
			calls.push(argv);
			return { code: 0, stdout: "", stderr: "", ...handler(argv, argv.join(" ")) };
		},
	};
}

let home: string;
beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "bound-txn-install-"));
});
afterEach(() => cleanupTmpDirSync(home));

describe("launchd install/uninstall transactions", () => {
	const make = (runner: CommandRunner, sleeps: number[] = []) =>
		createLaunchdManager({
			runner,
			uid: 501,
			home,
			user: "kara",
			sleep: async (ms) => {
				sleeps.push(ms);
			},
		});
	const seed = (path: string, text: string) => {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, text);
	};

	it("fails explicitly when bootout never finishes, without writing the new plist", async () => {
		const runner = scripted((_argv, j) =>
			j.startsWith("launchctl print") ? { code: 0 } : undefined,
		);
		const mgr = make(runner);
		seed(mgr.unitPath, "<old/>");
		const result = await mgr.install("<new/>", { linger: false, replace: true });
		expect(!result.ok && result.error).toContain("did not finish within 36000ms");
		expect(readFileSync(mgr.unitPath, "utf-8")).toBe("<old/>");
		expect(runner.joined().some((c) => c.startsWith("launchctl bootstrap"))).toBe(false);
	});

	it("restores and reloads the previous plist when bootstrap of the new one fails", async () => {
		let bootstraps = 0;
		const runner = scripted((_argv, j) => {
			if (j.startsWith("launchctl bootout")) return { code: 3 };
			if (j.startsWith("launchctl bootstrap")) {
				bootstraps++;
				return bootstraps === 1 ? { code: 37, stderr: "Operation already in progress" } : {};
			}
			return undefined;
		});
		const mgr = make(runner);
		seed(mgr.unitPath, "<old/>");
		const result = await mgr.install("<new/>", { linger: false, replace: true });
		expect(result.ok).toBe(false);
		const error = !result.ok ? result.error : "";
		expect(error).toContain("exited 37");
		expect(error).toContain("restored and reloaded the previous plist");
		expect(readFileSync(mgr.unitPath, "utf-8")).toBe("<old/>");
		expect(bootstraps).toBe(2);
	});

	it("surfaces both the primary and the rollback error when reloading the old plist fails", async () => {
		const runner = scripted((_argv, j) => {
			if (j.startsWith("launchctl bootout")) return { code: 3 };
			if (j.startsWith("launchctl bootstrap")) return { code: 37, stderr: "nope" };
			return undefined;
		});
		const mgr = make(runner);
		seed(mgr.unitPath, "<old/>");
		const result = await mgr.install("<new/>", { linger: false, replace: true });
		const error = !result.ok ? result.error : "";
		expect(error).toMatch(
			/exited 37: nope; rollback failed: reloading the previous plist: .*exited 37/,
		);
		expect(readFileSync(mgr.unitPath, "utf-8")).toBe("<old/>");
	});

	it("removes the plist of a failed fresh install", async () => {
		const runner = scripted((_argv, j) => {
			if (j.startsWith("launchctl bootout")) return { code: 3 };
			if (j.startsWith("launchctl bootstrap")) return { code: 37 };
			return undefined;
		});
		const mgr = make(runner);
		const result = await mgr.install("<new/>", { linger: false, replace: false });
		expect(result.ok).toBe(false);
		expect(existsSync(mgr.unitPath)).toBe(false);
	});

	it("keeps the plist when bootout fails with a real launchd error", async () => {
		const runner = scripted((_argv, j) =>
			j.startsWith("launchctl bootout")
				? { code: 1, stderr: "Operation not permitted" }
				: undefined,
		);
		const mgr = make(runner);
		seed(mgr.unitPath, "<old/>");
		const result = await mgr.uninstall();
		expect(!result.ok && result.error).toContain("Operation not permitted");
		expect(existsSync(mgr.unitPath)).toBe(true);
	});

	it("keeps the plist when bootout starts but the agent never unloads", async () => {
		const runner = scripted((_argv, j) =>
			j.startsWith("launchctl print") ? { code: 0 } : undefined,
		);
		const mgr = make(runner);
		seed(mgr.unitPath, "<old/>");
		expect((await mgr.uninstall()).ok).toBe(false);
		expect(existsSync(mgr.unitPath)).toBe(true);
	});

	it("unlinks only after the agent is confirmed unloaded", async () => {
		let prints = 0;
		const runner = scripted((_argv, j) => {
			if (j.startsWith("launchctl print")) return ++prints < 3 ? { code: 0 } : { code: 113 };
			return undefined;
		});
		const mgr = make(runner);
		seed(mgr.unitPath, "<old/>");
		expect((await mgr.uninstall()).ok).toBe(true);
		expect(prints).toBe(3);
		expect(existsSync(mgr.unitPath)).toBe(false);
	});
});

describe("systemd install/uninstall transactions", () => {
	const make = (runner: CommandRunner) =>
		createSystemdManager({ runner, uid: 1000, home, user: "kara" });
	const seed = (path: string, text: string) => {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, text);
	};

	it("restores and restarts the previous unit when the replacement fails to restart", async () => {
		let restarts = 0;
		const runner = scripted((_argv, j) => {
			if (j === "systemctl --user restart bound.service") {
				restarts++;
				return restarts === 1 ? { code: 1, stderr: "Job failed" } : {};
			}
			return undefined;
		});
		const mgr = make(runner);
		seed(mgr.unitPath, "[Unit]\nold\n");
		const result = await mgr.install("[Unit]\nnew\n", { linger: true, replace: true });
		const error = !result.ok ? result.error : "";
		expect(error).toContain("Job failed");
		expect(error).toContain("restored and restarted the previous unit");
		expect(readFileSync(mgr.unitPath, "utf-8")).toBe("[Unit]\nold\n");
		expect(runner.joined().slice(-2)).toEqual([
			"systemctl --user daemon-reload",
			"systemctl --user restart bound.service",
		]);
		expect(runner.joined().some((c) => c.startsWith("loginctl"))).toBe(false);
	});

	it("surfaces both errors when restarting the previous unit also fails", async () => {
		const runner = scripted((_argv, j) =>
			j === "systemctl --user restart bound.service"
				? { code: 1, stderr: "Job failed" }
				: undefined,
		);
		const mgr = make(runner);
		seed(mgr.unitPath, "[Unit]\nold\n");
		const result = await mgr.install("[Unit]\nnew\n", { linger: false, replace: true });
		const error = !result.ok ? result.error : "";
		expect(error).toMatch(/Job failed; rollback failed: .*restart bound.service.*Job failed/);
		expect(readFileSync(mgr.unitPath, "utf-8")).toBe("[Unit]\nold\n");
	});

	it("tears down a failed fresh install", async () => {
		const runner = scripted((_argv, j) =>
			j.startsWith("systemctl --user enable") ? { code: 1, stderr: "bad unit" } : undefined,
		);
		const mgr = make(runner);
		const result = await mgr.install("[Unit]\n", { linger: false, replace: false });
		expect(!result.ok && result.error).toContain("bad unit");
		expect(existsSync(mgr.unitPath)).toBe(false);
		expect(runner.joined()).toContain("systemctl --user disable --now bound.service");
	});

	it("keeps the unit file when disable fails and the unit is still active", async () => {
		const runner = scripted((_argv, j) => {
			if (j.startsWith("systemctl --user disable")) return { code: 1, stderr: "Access denied" };
			if (j.startsWith("systemctl --user show")) {
				return { stdout: "LoadState=loaded\nActiveState=active\n" };
			}
			return undefined;
		});
		const mgr = make(runner);
		seed(mgr.unitPath, "[Unit]\n");
		const result = await mgr.uninstall();
		expect(!result.ok && result.error).toContain("still active");
		expect(existsSync(mgr.unitPath)).toBe(true);
		expect(runner.joined()).not.toContain("systemctl --user daemon-reload");
	});

	it("keeps the unit file when the manager cannot be queried after a failed disable", async () => {
		const runner = scripted((_argv, j) => {
			if (j.startsWith("systemctl --user disable")) return { code: 1 };
			if (j.startsWith("systemctl --user show")) return { code: 1, stderr: "no bus" };
			return undefined;
		});
		const mgr = make(runner);
		seed(mgr.unitPath, "[Unit]\n");
		const result = await mgr.uninstall();
		expect(!result.ok && result.error).toContain("no bus");
		expect(existsSync(mgr.unitPath)).toBe(true);
	});

	it("removes the unit when disable fails only because the unit is already inactive", async () => {
		const runner = scripted((_argv, j) => {
			if (j.startsWith("systemctl --user disable")) return { code: 1 };
			if (j.startsWith("systemctl --user show")) {
				return { stdout: "LoadState=loaded\nActiveState=inactive\n" };
			}
			return undefined;
		});
		const mgr = make(runner);
		seed(mgr.unitPath, "[Unit]\n");
		expect((await mgr.uninstall()).ok).toBe(true);
		expect(existsSync(mgr.unitPath)).toBe(false);
	});
});

describe("Windows SCM install/uninstall transactions", () => {
	const paths = resolveServicePaths(
		"C:\\Users\\me\\bound\\config",
		"C:\\Program Files\\Bound\\bound.exe",
		"B:/~BUN/root/bound",
		"win32",
	);
	const HELPER = "C:\\Users\\me\\bound\\data\\bound-service.exe";
	const PRIOR_BIN = `"${HELPER}" --exec "C:\\Old\\bound.exe" --config-dir "C:\\Users\\me\\bound\\config"`;
	const QC = [
		"SERVICE_NAME: Bound",
		"        TYPE               : 10  WIN32_OWN_PROCESS",
		"        START_TYPE         : 2   AUTO_START  (DELAYED)",
		`        BINARY_PATH_NAME   : ${PRIOR_BIN}`,
		"        DISPLAY_NAME       : Bound Agent Daemon",
		`        SERVICE_START_NAME : ${SERVICE_ACCOUNT}`,
		"",
	].join("\n");
	const STATE = (s: string) => ({ stdout: `        STATE              : 4  ${s}\n` });
	const GONE = { code: 1060, stdout: "FAILED 1060:" };

	const make = (runner: CommandRunner, opts: { exists?: boolean; sleeps?: number[] } = {}) => {
		const mgr = createWindowsScmManager({
			runner,
			uid: 0,
			home: "C:\\Users\\me",
			user: "me",
			helperPath: () => HELPER,
			mkdir: () => {},
			installBinaries: () => {},
			exists: () => opts.exists ?? true,
			sleep: async (ms) => {
				opts.sleeps?.push(ms);
			},
		});
		const bin = mgr.render(paths, { home: "", path: "" });
		return { mgr, bin };
	};

	it("parses the sc.exe qc settings a reinstall overwrites", () => {
		expect(parseScQc(QC)).toEqual({
			binPath: PRIOR_BIN,
			start: "delayed-auto",
			obj: SERVICE_ACCOUNT,
			displayName: "Bound Agent Daemon",
		});
		expect(parseScQc("SERVICE_NAME: Bound\n")).toBeNull();
		expect(parseScQc(`BINARY_PATH_NAME : x\nSTART_TYPE : 3   DEMAND_START\n`)?.start).toBe(
			"demand",
		);
	});

	it("polls sc queryex after sc stop until STOPPED", async () => {
		let queries = 0;
		const sleeps: number[] = [];
		const runner = scripted((_argv, j) =>
			j.startsWith("sc.exe queryex")
				? ++queries < 3
					? STATE("STOP_PENDING")
					: STATE("STOPPED")
				: undefined,
		);
		const { mgr } = make(runner, { sleeps });
		expect((await mgr.stop()).ok).toBe(true);
		expect(queries).toBe(3);
		expect(sleeps).toEqual([500, 500]);
	});

	it("fails the stop once the service stays STOP_PENDING past the deadline", async () => {
		const sleeps: number[] = [];
		const runner = scripted((_argv, j) =>
			j.startsWith("sc.exe queryex") ? STATE("STOP_PENDING") : undefined,
		);
		const { mgr } = make(runner, { sleeps });
		const result = await mgr.stop();
		expect(SCM_STOP_DEADLINE_MS).toBeGreaterThan(30_000);
		expect(!result.ok && result.error).toContain(
			`not stopped within ${SCM_STOP_DEADLINE_MS}ms (last: STOP_PENDING)`,
		);
		expect(sleeps.length).toBe(SCM_STOP_DEADLINE_MS / 500);
	});

	it("waits after sc delete until SCM reports 1060", async () => {
		let deleted = false;
		let afterDelete = 0;
		const runner = scripted((_argv, j) => {
			if (j.startsWith("sc.exe delete")) {
				deleted = true;
				return undefined;
			}
			if (j.startsWith("sc.exe queryex")) {
				if (!deleted) return STATE("STOPPED");
				return ++afterDelete < 3 ? STATE("STOPPED") : GONE;
			}
			return undefined;
		});
		const { mgr } = make(runner);
		expect((await mgr.uninstall()).ok).toBe(true);
		expect(afterDelete).toBe(3);
	});

	it("fails the uninstall when a deleted service never disappears", async () => {
		const runner = scripted((_argv, j) =>
			j.startsWith("sc.exe queryex") ? STATE("STOPPED") : undefined,
		);
		const { mgr } = make(runner);
		const result = await mgr.uninstall();
		expect(!result.ok && result.error).toContain(`not deleted within ${SCM_DELETE_DEADLINE_MS}ms`);
	});

	it("deletes the newly created service when the service.env ACL fails", async () => {
		const runner = scripted((argv, j) => {
			if (argv[0] === "icacls" && argv.includes("/inheritance:r")) {
				return { code: 5, stderr: "Access is denied." };
			}
			if (j.startsWith("sc.exe queryex")) return GONE;
			return undefined;
		});
		const { mgr, bin } = make(runner);
		const result = await mgr.install(bin, { linger: true, replace: false });
		const error = !result.ok ? result.error : "";
		expect(error).toContain("Access is denied.");
		expect(error).toContain("deleted the newly created service");
		const joined = runner.joined();
		expect(joined).toContain("sc.exe delete Bound");
		expect(joined).not.toContain("sc.exe start Bound");
	});

	it("restores the snapshotted configuration and restarts it when the new one fails to start", async () => {
		let starts = 0;
		const runner = scripted((_argv, j) => {
			if (j.startsWith("sc.exe qc")) return { stdout: QC };
			if (j.startsWith("sc.exe stop")) return { code: 1062, stdout: "FAILED 1062:" };
			if (j.startsWith("sc.exe start")) {
				starts++;
				return starts === 1 ? { code: 1053, stdout: "[SC] StartService FAILED 1053:" } : {};
			}
			return undefined;
		});
		const { mgr, bin } = make(runner);
		const result = await mgr.install(bin, { linger: true, replace: true });
		const error = !result.ok ? result.error : "";
		expect(error).toContain("FAILED 1053");
		expect(error).toContain("restored and restarted the previous service configuration");
		const configs = runner.calls.filter((c) => c[1] === "config");
		expect(configs).toHaveLength(2);
		expect(configs[0]).toContain(bin);
		expect(configs[1]).toEqual([
			"sc.exe",
			"config",
			"Bound",
			"binPath=",
			PRIOR_BIN,
			"start=",
			"delayed-auto",
			"obj=",
			SERVICE_ACCOUNT,
			"DisplayName=",
			"Bound Agent Daemon",
		]);
		expect(starts).toBe(2);
	});

	it("surfaces both errors when the restored configuration also fails to start", async () => {
		const runner = scripted((_argv, j) => {
			if (j.startsWith("sc.exe qc")) return { stdout: QC };
			if (j.startsWith("sc.exe stop")) return { code: 1062, stdout: "FAILED 1062:" };
			if (j.startsWith("sc.exe start")) return { code: 1053, stdout: "FAILED 1053:" };
			return undefined;
		});
		const { mgr, bin } = make(runner);
		const result = await mgr.install(bin, { linger: true, replace: true });
		const error = !result.ok ? result.error : "";
		expect(error).toMatch(
			/FAILED 1053.*; rollback failed: starting the previous configuration: .*FAILED 1053/,
		);
	});

	it("restores the previous configuration when the service.env ACL fails on reinstall", async () => {
		const runner = scripted((argv, j) => {
			if (j.startsWith("sc.exe qc")) return { stdout: QC };
			if (j.startsWith("sc.exe stop")) return { code: 1062, stdout: "FAILED 1062:" };
			if (argv[0] === "icacls" && argv.includes("/inheritance:r")) return { code: 5 };
			return undefined;
		});
		const { mgr, bin } = make(runner);
		const result = await mgr.install(bin, { linger: true, replace: true });
		expect(!result.ok && result.error).toContain("restored and restarted the previous");
		expect(runner.calls.filter((c) => c[1] === "config").at(-1)).toContain(PRIOR_BIN);
		expect(runner.joined()).not.toContain("sc.exe delete Bound");
	});

	it("refuses before any SCM mutation when the helper executable is missing", async () => {
		const runner = scripted(() => undefined);
		const { mgr, bin } = make(runner, { exists: false });
		const result = await mgr.install(bin, { linger: true, replace: false });
		expect(!result.ok && result.error).toContain(`bound-service.exe was not found at ${HELPER}`);
		expect(runner.calls).toEqual([]);
	});

	it("refuses when no helper resolves at all", async () => {
		const runner = scripted(() => undefined);
		const mgr = createWindowsScmManager({
			runner,
			uid: 0,
			home: "C:\\Users\\me",
			user: "me",
			helperPath: () => null,
		});
		const bin = mgr.render(paths, { home: "", path: "" });
		expect(bin).toBe("");
		const result = await mgr.install(bin, { linger: true, replace: false });
		expect(!result.ok && result.error).toContain("bound-service.exe was not found");
		expect(runner.calls).toEqual([]);
	});
});

describe("materializeServiceHelper atomic write", () => {
	it("replaces a stale helper by temp file + rename, then stamps the hash", () => {
		const embedded = join(home, "embedded.exe");
		const dataDir = join(home, "data");
		writeFileSync(embedded, "MZ-new");
		mkdirSync(dataDir);
		writeFileSync(join(dataDir, "bound-service.exe"), "MZ-old");
		writeFileSync(join(dataDir, "bound-service.exe.hash"), "old-hash");
		const dest = materializeServiceHelper("new-hash", embedded, dataDir);
		expect(readFileSync(dest, "utf-8")).toBe("MZ-new");
		expect(readFileSync(`${dest}.hash`, "utf-8")).toBe("new-hash");
		expect(readdirSync(dataDir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
	});

	it("leaves the old helper and hash in place when the embedded copy cannot be read", () => {
		const dataDir = join(home, "data");
		mkdirSync(dataDir);
		writeFileSync(join(dataDir, "bound-service.exe"), "MZ-old");
		writeFileSync(join(dataDir, "bound-service.exe.hash"), "old-hash");
		expect(() =>
			materializeServiceHelper("new-hash", join(home, "missing.exe"), dataDir),
		).toThrow();
		expect(readFileSync(join(dataDir, "bound-service.exe"), "utf-8")).toBe("MZ-old");
		expect(readFileSync(join(dataDir, "bound-service.exe.hash"), "utf-8")).toBe("old-hash");
		expect(readdirSync(dataDir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
	});
});
