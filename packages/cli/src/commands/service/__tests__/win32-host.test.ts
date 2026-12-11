// The service commands target launchd and systemd, but their tests also run
// on the windows-2022 CI runner, where paths are `D:\a\_temp\...` and NTFS
// reports every file as mode 0666. This file reproduces both conditions on any
// host so a regression shows up on macOS and Linux too.

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import type { CliIO } from "../../../lib/cli-app";
import { runServiceInstall, runServiceStop, type ServiceCommandDeps } from "../commands";
import { writeServiceEnvFile } from "../env-file";
import { parseLaunchdPlist, renderLaunchdPlist } from "../launchd";
import { resolveServicePaths } from "../paths";
import { parseSystemdUnit, quoteSystemdWord, renderSystemdUnit } from "../systemd";
import { mockRunner } from "./mock-runner";

const COMPILED = "/$bunfs/root/bound";
const EXEC = "/usr/local/bin/bound";
const WIN_ROOT = "D:\\a\\_temp\\bound-service-cmd-AbC123";
const WIN_CONFIG = `${WIN_ROOT}\\bound\\config`;
const WIN_HOME = `${WIN_ROOT}\\home`;

describe("resolveServicePaths path flavor", () => {
	it("derives win32 paths from a drive-letter config dir", () => {
		const data = `${WIN_ROOT}\\bound\\data`;
		expect(resolveServicePaths(WIN_CONFIG, EXEC, COMPILED, "win32")).toEqual({
			configDir: WIN_CONFIG,
			dataDir: data,
			workDir: `${WIN_ROOT}\\bound`,
			execPath: EXEC,
			scriptPath: null,
			envFile: `${data}\\service.env`,
			stateFile: `${data}\\supervisor.json`,
			pidFile: `${data}\\bound.pid`,
			serviceLog: `${data}\\service.log`,
		});
	});

	it("keeps POSIX paths POSIX for darwin and linux on every host", () => {
		for (const platform of ["darwin", "linux"] as const) {
			const p = resolveServicePaths("/Users/kara/bound/config", EXEC, COMPILED, platform);
			expect(p.configDir).toBe("/Users/kara/bound/config");
			expect(p.workDir).toBe("/Users/kara/bound");
			expect(p.serviceLog).toBe("/Users/kara/bound/data/service.log");
		}
		// path.win32 would read the backslash as a separator; POSIX keeps it in the name.
		const odd = resolveServicePaths('/srv/100%/$x"y\\z/config', "/b", COMPILED, "linux");
		expect(odd.workDir).toBe('/srv/100%/$x"y\\z');
	});
});

describe("units rendered from win32 paths", () => {
	const paths = resolveServicePaths(WIN_CONFIG, EXEC, COMPILED, "win32");

	it("round-trips a backslash config dir through the systemd unit", () => {
		const unit = renderSystemdUnit(paths, { home: WIN_HOME, path: "/usr/bin:/bin" });
		const lines = unit.split("\n");
		expect(lines).toContain(`Environment=${quoteSystemdWord(`HOME=${WIN_HOME}`, { exec: false })}`);
		expect(lines).toContain(`Environment="HOME=${WIN_HOME.replace(/\\/g, "\\\\")}"`);
		expect(lines).toContain("Environment=PATH=/usr/bin:/bin");
		// Reinstall compares the parsed unit against the resolved paths.
		expect(parseSystemdUnit(unit)).toEqual({ execPath: EXEC, configDir: WIN_CONFIG });
	});

	it("round-trips a backslash config dir through the launchd plist", () => {
		const plist = renderLaunchdPlist(paths, { home: WIN_HOME, path: "/usr/bin:/bin" });
		expect(plist).toContain(`<string>${WIN_CONFIG}</string>`);
		expect(plist).toContain(`<string>${win32.join(paths.dataDir, "service.log")}</string>`);
		expect(parseLaunchdPlist(plist)).toEqual({ execPath: EXEC, configDir: WIN_CONFIG });
	});
});

describe("service.env on a filesystem that reports mode 0666", () => {
	let root: string;
	let home: string;
	let configDir: string;
	let envFile: string;
	let errors: string[];
	let io: CliIO;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "bound-service-win32-"));
		home = join(root, "home");
		configDir = join(root, "bound", "config");
		envFile = join(root, "bound", "data", "service.env");
		mkdirSync(home, { recursive: true });
		mkdirSync(configDir, { recursive: true });
		writeFileSync(join(configDir, "allowlist.json"), "{}");
		writeFileSync(join(configDir, "model_backends.js"), "export default {}");
		errors = [];
		io = { log: () => {}, error: (m) => errors.push(m) };
	});
	afterEach(() => cleanupTmpDirSync(root));

	/** A mocked launchd/systemd target on a host whose filesystem is `fsPlatform`. */
	function deps(
		platform: NodeJS.Platform,
		fsPlatform: NodeJS.Platform,
	): Partial<ServiceCommandDeps> {
		return {
			platform,
			fsPlatform,
			runner: mockRunner(),
			uid: 501,
			home,
			user: "kara",
			io,
			main: COMPILED,
			execPath: EXEC,
			processEnv: { HOME: home, PATH: "/usr/bin:/bin" },
			kill: () => {},
			sleep: async () => {},
		};
	}

	/** What `statSync().mode` reports for every file on NTFS, whatever chmod set. */
	function ntfsMode(): void {
		chmodSync(envFile, 0o666);
	}

	it("reinstalls over an existing 0666 service.env when the host is win32", async () => {
		writeServiceEnvFile(envFile, new Map([["A", "old"]]));
		ntfsMode();
		for (const platform of ["darwin", "linux", "darwin", "linux"] as const) {
			expect(
				await runServiceInstall(
					{ configDir, env: ["B=new"], linger: true, force: false },
					deps(platform, "win32"),
				),
			).toBe(0);
			ntfsMode();
		}
		expect(errors).toEqual([]);
		expect(readFileSync(envFile, "utf-8")).toBe("A=old\nB=new\n");
		expect(await runServiceStop(deps("linux", "win32"))).toBe(0);
	});

	it.skipIf(process.platform === "win32")(
		"still refuses the same file when the host filesystem is POSIX",
		async () => {
			writeServiceEnvFile(envFile, new Map([["A", "old"]]));
			ntfsMode();
			const args = { configDir, env: [], linger: true, force: false };
			expect(await runServiceInstall(args, deps("linux", "linux"))).toBe(1);
			expect(errors.join("\n")).toContain("has mode 666");
			expect(errors.join("\n")).toContain(`chmod 600 ${envFile}`);
		},
	);
});
