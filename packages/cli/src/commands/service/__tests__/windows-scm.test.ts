import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { checkDataDirAccess } from "../../../lib/data-dir-acl";
import { resolveServicePaths, sameWin32File } from "../paths";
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
const SERVICE_BIN = "C:\\Users\\me\\bound\\data\\bin";
const SERVICE_EXEC = `${SERVICE_BIN}\\bound.exe`;

function manager(
	runner = mockRunner(),
	opts: {
		exists?: (p: string) => boolean;
		copyFails?: boolean;
		prepare?: (dir: string) => Promise<string[]>;
	} = {},
) {
	const dirs: string[] = [];
	const copied: { from: string; to: string }[][] = [];
	const mgr = createWindowsScmManager({
		runner,
		uid: 0,
		home: "C:\\Users\\me",
		user: "me",
		helperPath: () => HELPER,
		mkdir: (p) => dirs.push(p),
		exists: opts.exists ?? (() => true),
		prepareDataDir: opts.prepare,
		installBinaries: (copies) => {
			if (opts.copyFails) throw new Error("EACCES: copy");
			copied.push([...copies]);
		},
	});
	return { mgr, runner, dirs, copied };
}

describe("windows-scm", () => {
	it("renders a binPath that runs the service-owned copy and parses back", () => {
		const { mgr } = manager();
		const bin = mgr.render(paths, { home: "", path: "" });
		expect(bin).toBe(
			`"${HELPER}" --exec "${SERVICE_EXEC}" --config-dir "C:\\Users\\me\\bound\\config"`,
		);
		expect(mgr.installedExecPath(paths)).toBe(SERVICE_EXEC);
		expect(parseBinPath(bin)).toEqual({ execPath: SERVICE_EXEC, configDir: paths.configDir });
		expect(mgr.parseInstalled(`        BINARY_PATH_NAME   : ${bin}\n`)).toEqual({
			execPath: SERVICE_EXEC,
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

	it("protects the missing data directory before copying binaries or starting SCM", async () => {
		const events: string[] = [];
		const present = new Set([HELPER]);
		const { mgr, runner, copied } = manager(mockRunner(), {
			exists: (path) => present.has(path),
			prepare: async (dir) => {
				expect(dir).toBe(paths.dataDir);
				expect(copied).toEqual([]);
				expect(runner.calls.some((c) => c.join(" ") === "sc.exe start Bound")).toBe(false);
				events.push("protected");
				present.add(dir);
				return [];
			},
		});
		const bin = mgr.render(paths, { home: "", path: "" });
		expect((await mgr.install(bin, { linger: true, replace: false })).ok).toBe(true);
		expect(events).toEqual(["protected"]);
	});

	it("materializes a previewed helper only after the data directory is protected", async () => {
		const events: string[] = [];
		const present = new Set<string>();
		const runner = mockRunner();
		const mgr = createWindowsScmManager({
			runner,
			uid: 0,
			home: "C:\\Users\\me",
			user: "me",
			helperPath: () => HELPER,
			materializeHelper: () => {
				events.push("helper");
				present.add(HELPER);
				return HELPER;
			},
			prepareDataDir: async () => {
				events.push("protected");
				present.add(paths.dataDir);
				return [];
			},
			exists: (p) => present.has(p),
			mkdir: () => {},
			installBinaries: () => {},
		});
		const bin = mgr.render(paths, { home: "", path: "" });
		expect(events).toEqual([]);
		expect((await mgr.install(bin, { linger: true, replace: false })).ok).toBe(true);
		expect(events).toEqual(["protected", "helper"]);
	});
	it("install copies bound.exe and present siblings into the service bin dir before starting (#665)", async () => {
		const present = new Set([
			"C:\\Program Files\\Bound\\boundless.exe",
			paths.dataDir,
			"C:\\Users\\me\\bound\\logs",
			HELPER,
		]);
		const { mgr, runner, dirs, copied } = manager(mockRunner(), { exists: (p) => present.has(p) });
		const bin = mgr.render(paths, { home: "", path: "" });
		expect((await mgr.install(bin, { linger: true, replace: false })).ok).toBe(true);
		expect(dirs).toEqual([SERVICE_BIN]);
		expect(copied).toEqual([
			[
				{ from: paths.execPath, to: SERVICE_EXEC },
				{ from: "C:\\Program Files\\Bound\\boundless.exe", to: `${SERVICE_BIN}\\boundless.exe` },
			],
		]);
		const joined = runner.calls.map((c) => c.join(" "));
		expect(joined).toContain(`icacls ${SERVICE_BIN} /grant ${SERVICE_ACCOUNT}:(OI)(CI)M`);
		// The source directory (a shared user bin dir) is never granted anything.
		expect(joined.some((c) => c.startsWith("icacls C:\\Program Files\\Bound "))).toBe(false);
		expect(joined.some((c) => c.includes("C:\\Program Files\\Bound\\bound.exe"))).toBe(false);
		expect(joined.at(-1)).toBe("sc.exe start Bound");
	});

	for (const replace of [false, true]) {
		it(`${replace ? "reinstall" : "install"} uses canonical binaries and the existing shim in place`, async () => {
			const { mgr, copied } = manager(
				mockRunner({
					"sc.exe qc": {
						stdout: `BINARY_PATH_NAME : "${HELPER}" --exec "${SERVICE_EXEC}" --config-dir "${paths.configDir}"\n`,
					},
					"sc.exe stop": { code: 1062, stdout: "FAILED 1062:" },
				}),
				{ copyFails: true }, // Any attempted binary copy would fail on mapped images.
			);
			const bin = mgr.render({ ...paths, execPath: SERVICE_EXEC }, { home: "", path: "" });
			expect(bin).toBe(`"${HELPER}" --exec "${SERVICE_EXEC}" --config-dir "${paths.configDir}"`);
			expect((await mgr.install(bin, { linger: true, replace })).ok).toBe(true);
			expect(copied).toEqual([]);
		});
	}

	it("a failed binary copy deletes the new service and never starts it", async () => {
		const runner = mockRunner({ "sc.exe queryex": { code: 1060, stdout: "FAILED 1060:" } });
		const { mgr } = manager(runner, { copyFails: true });
		const bin = mgr.render(paths, { home: "", path: "" });
		const result = await mgr.install(bin, { linger: true, replace: false });
		expect(!result.ok && result.error).toContain(`copying the binaries into ${SERVICE_BIN} failed`);
		const joined = runner.calls.map((c) => c.join(" "));
		expect(joined).toContain("sc.exe delete Bound");
		expect(joined).not.toContain("sc.exe start Bound");
		expect(joined.some((c) => c.startsWith("icacls"))).toBe(false);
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
			execPath: SERVICE_EXEC,
			binDir: SERVICE_BIN,
			configDir: paths.configDir,
			dataDir: paths.dataDir,
			workDir: "C:\\Users\\me\\bound",
			logsDir: "C:\\Users\\me\\bound\\logs",
			envFile: paths.envFile,
			user: "me",
		}).map((c) => c.join(" "));
		expect(cmds[0]).toContain(`${SERVICE_ACCOUNT}:(R)`);
		expect(cmds).toContain(`icacls ${paths.dataDir} /grant ${SERVICE_ACCOUNT}:(OI)(CI)M`);
		expect(cmds).toContain(`icacls ${SERVICE_BIN} /grant ${SERVICE_ACCOUNT}:(OI)(CI)M`);
		expect(cmds).toContain(`icacls ${SERVICE_EXEC} /grant ${SERVICE_ACCOUNT}:(RX)`);
		expect(cmds).toContain(`icacls C:\\Users\\me\\bound /grant ${SERVICE_ACCOUNT}:(RX)`);
		expect(cmds.some((c) => c.includes("Program Files"))).toBe(false);
	});
});

describe.skipIf(process.platform !== "win32")(
	"service install data directory on real Windows",
	() => {
		let root: string;
		beforeEach(() => {
			root = realpathSync.native(mkdtempSync(join(tmpdir(), "bound-scm-acl-")));
		});
		afterEach(() => cleanupTmpDirSync(root));
		it("creates the protected directory as the installing operator before the service first starts", async () => {
			const configDir = join(root, "config");
			mkdirSync(configDir);
			const p = resolveServicePaths(
				configDir,
				join(root, "bound.exe"),
				join(root, "bound.js"),
				"win32",
			);
			const helper = join(root, "helper.exe");
			writeFileSync(helper, "helper");
			const runner = mockRunner();
			const mgr = createWindowsScmManager({
				runner,
				uid: 0,
				home: root,
				user: "operator",
				helperPath: () => helper,
				installBinaries: () => {},
			});
			const bin = mgr.render(p, { home: "", path: "" });
			expect(existsSync(p.dataDir)).toBe(false);
			const installed = await mgr.install(bin, { linger: true, replace: false });
			expect(installed.ok, JSON.stringify(installed)).toBe(true);
			expect(existsSync(p.dataDir)).toBe(true);
			const report = await checkDataDirAccess(p.dataDir, { configDir });
			expect(report.status, JSON.stringify(report)).not.toBe("unknown");
			// A separately exposed config directory or ancestor does not invalidate
			// the data directory's final DACL.
			if (report.status === "exposed")
				expect(report.findings.filter((f) => f.via === "directory" || f.via === "owner")).toEqual(
					[],
				);
			writeFileSync(join(p.dataDir, "operator-can-write"), "test");
		});

		/** `<root>\link` is a junction to `<root>\real`, which holds config and data\bin. */
		function linkedInstall() {
			const realBin = join(root, "real", "data", "bin");
			mkdirSync(realBin, { recursive: true });
			mkdirSync(join(root, "real", "config"));
			symlinkSync(join(root, "real"), join(root, "link"), "junction");
			const helper = join(root, "helper.exe");
			writeFileSync(helper, "helper");
			const install = (execPath: string) => {
				const runner = mockRunner({ "sc.exe queryex": { code: 1060, stdout: "FAILED 1060:" } });
				const mgr = createWindowsScmManager({
					runner,
					uid: 0,
					home: root,
					user: "operator",
					helperPath: () => helper,
				});
				const p = resolveServicePaths(
					join(root, "link", "config"),
					execPath,
					"B:/~BUN/root/bound",
					"win32",
				);
				const bin = mgr.render(p, { home: "", path: "" });
				return mgr.install(bin, { linger: true, replace: false });
			};
			return { realBin, linkBin: join(root, "link", "data", "bin"), install };
		}

		/** Runs `body` with the execPath a copy of Bun at `launch` reports, while that copy stays up. */
		async function whileRunning(launch: string, body: (execPath: string) => Promise<void>) {
			const child = Bun.spawn(
				[launch, "-e", "console.log(process.execPath); setInterval(() => {}, 1000)"],
				{ stdout: "pipe", stderr: "ignore", env: { ...process.env, BUN_BE_BUN: "1" } },
			);
			// Ends a child that never prints, so the read below cannot outlive the test.
			const watchdog = setTimeout(() => child.kill(), 20_000);
			try {
				const { value } = await child.stdout.getReader().read();
				await body(new TextDecoder().decode(value).trim());
			} finally {
				clearTimeout(watchdog);
				child.kill();
				await child.exited;
			}
		}

		it("does not copy a running binary onto itself through a junction", async () => {
			const { realBin, linkBin, install } = linkedInstall();
			copyFileSync(process.execPath, join(realBin, "bound.exe"));
			writeFileSync(join(realBin, "boundctl.exe"), "ctl");
			await whileRunning(join(linkBin, "bound.exe"), async (execPath) => {
				// The premise: Windows reports the resolved path, not the one launched.
				expect(execPath.toLowerCase()).toBe(join(realBin, "bound.exe").toLowerCase());
				const installed = await install(execPath);
				expect(installed.ok, JSON.stringify(installed)).toBe(true);
				expect(existsSync(join(realBin, "bound.exe.tmp"))).toBe(false);
				expect(readFileSync(join(realBin, "boundctl.exe"), "utf-8")).toBe("ctl");
			});
		}, 30_000);

		it("names the source and removes the staged copies when the target is running", async () => {
			const { realBin, linkBin, install } = linkedInstall();
			copyFileSync(process.execPath, join(realBin, "bound.exe"));
			const source = join(root, "bound.exe");
			writeFileSync(source, "other build");
			writeFileSync(join(root, "boundctl.exe"), "other ctl");
			await whileRunning(join(linkBin, "bound.exe"), async () => {
				const installed = await install(source);
				expect(!installed.ok && installed.error).toContain(`source ${source}`);
				expect(!installed.ok && installed.error).toContain("deleted the newly created service");
				expect(existsSync(join(realBin, "bound.exe.tmp"))).toBe(false);
				expect(existsSync(join(realBin, "boundctl.exe.tmp"))).toBe(false);
			});
		}, 30_000);

		it("still replaces a different binary with identical contents", async () => {
			const { realBin, linkBin, install } = linkedInstall();
			writeFileSync(join(realBin, "bound.exe"), "same bytes");
			const source = join(root, "bound.exe");
			writeFileSync(source, "same bytes");
			expect(sameWin32File(source, join(linkBin, "bound.exe"))).toBe(false);
			expect(sameWin32File(join(realBin, "bound.exe"), join(linkBin, "bound.exe"))).toBe(true);
			expect(sameWin32File(join(root, "absent.exe"), source)).toBe(false);
			writeFileSync(source, "new build");
			expect((await install(source)).ok).toBe(true);
			expect(readFileSync(join(realBin, "bound.exe"), "utf-8")).toBe("new build");
		}, 30_000);
	},
);
