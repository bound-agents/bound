import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { resolveServicePaths } from "../paths";
import {
	createSystemdManager,
	parseSystemctlShow,
	parseSystemdUnit,
	quoteSystemdWord,
	renderSystemdUnit,
	splitSystemdWords,
} from "../systemd";
import { mockRunner } from "./mock-runner";

const COMPILED = "/$bunfs/root/bound";
const ENV = { home: "/home/kara", path: "/usr/local/bin:/usr/bin" };

describe("renderSystemdUnit", () => {
	const unit = renderSystemdUnit(
		resolveServicePaths("/home/kara/bound/config", "/usr/local/bin/bound", COMPILED, "linux"),
		ENV,
	);

	it("runs supervise from the init root with on-failure restart and mixed kill", () => {
		const lines = unit.split("\n");
		expect(lines).toContain(
			"ExecStart=/usr/local/bin/bound supervise --config-dir /home/kara/bound/config",
		);
		expect(lines).toContain("WorkingDirectory=/home/kara/bound");
		expect(lines).toContain("Restart=on-failure");
		expect(lines).toContain("KillMode=mixed");
		expect(lines).toContain("TimeoutStopSec=45");
		expect(lines).toContain("StandardOutput=append:/home/kara/bound/data/service.log");
		expect(lines).toContain("StandardError=append:/home/kara/bound/data/service.log");
		expect(lines).toContain("WantedBy=default.target");
	});

	it("sets only HOME and PATH", () => {
		const env = unit.split("\n").filter((l) => l.startsWith("Environment"));
		expect(env).toEqual([
			"Environment=HOME=/home/kara",
			"Environment=PATH=/usr/local/bin:/usr/bin",
		]);
	});

	it("double-quotes paths and env values with spaces, and round-trips ExecStart", () => {
		const paths = resolveServicePaths(
			"/home/k r/my bound/config",
			"/opt/my apps/bound",
			COMPILED,
			"linux",
		);
		const text = renderSystemdUnit(paths, { home: "/home/k r", path: "/a b:/c" });
		const lines = text.split("\n");
		expect(lines).toContain(
			'ExecStart="/opt/my apps/bound" supervise --config-dir "/home/k r/my bound/config"',
		);
		expect(lines).toContain('Environment="HOME=/home/k r"');
		expect(lines).toContain('Environment="PATH=/a b:/c"');
		expect(lines).toContain("WorkingDirectory=/home/k r/my bound");
		expect(parseSystemdUnit(text)).toEqual({
			execPath: "/opt/my apps/bound",
			configDir: "/home/k r/my bound/config",
		});
	});

	it("escapes specifiers, variables, quotes, and backslashes", () => {
		const paths = resolveServicePaths('/srv/100%/$x"y\\z/config', "/b", COMPILED, "linux");
		const text = renderSystemdUnit(paths, ENV);
		expect(text).toContain('--config-dir "/srv/100%%/$$x\\"y\\\\z/config"');
		expect(text).toContain('WorkingDirectory=/srv/100%%/$x"y\\z');
		expect(parseSystemdUnit(text)?.configDir).toBe('/srv/100%/$x"y\\z/config');
	});

	it("rejects a line break in any value", () => {
		const paths = resolveServicePaths("/srv/a\nb/config", "/b", COMPILED, "linux");
		expect(() => renderSystemdUnit(paths, ENV)).toThrow("line break");
	});
});

describe("quoteSystemdWord", () => {
	it("quotes the empty word and leaves plain words alone", () => {
		expect(quoteSystemdWord("", { exec: true })).toBe('""');
		expect(quoteSystemdWord("plain", { exec: false })).toBe("plain");
		expect(quoteSystemdWord("$HOME", { exec: false })).toBe("$HOME");
		expect(quoteSystemdWord("it's", { exec: false })).toBe(`"it's"`);
	});
});

describe("splitSystemdWords / parseSystemdUnit", () => {
	it("splits on spaces and tabs", () => {
		expect(splitSystemdWords('  a\t"b c"  d ')).toEqual(["a", "b c", "d"]);
	});

	it("rejects unterminated quotes and escapes", () => {
		expect(splitSystemdWords('"abc')).toBeNull();
		expect(splitSystemdWords('"abc\\')).toBeNull();
	});

	it("rejects units bound did not write", () => {
		expect(parseSystemdUnit("[Service]\n")).toBeNull();
		expect(parseSystemdUnit('ExecStart="/x')).toBeNull();
		expect(parseSystemdUnit("ExecStart=/x start --config-dir /c")).toBeNull();
		expect(parseSystemdUnit("ExecStart=/x supervise")).toBeNull();
	});
});

describe("parseSystemctlShow", () => {
	it("parses Key=Value lines and ignores the rest", () => {
		const props = parseSystemctlShow("LoadState=loaded\nActiveState=active\n\nnoise\nX=a=b\n");
		expect(Object.fromEntries(props)).toEqual({
			LoadState: "loaded",
			ActiveState: "active",
			X: "a=b",
		});
	});
});

describe("createSystemdManager", () => {
	let home: string;
	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "bound-systemd-"));
	});
	afterEach(() => cleanupTmpDirSync(home));

	const make = (runner = mockRunner()) => ({
		runner,
		mgr: createSystemdManager({ runner, uid: 1000, home, user: "kara" }),
	});

	it("reloads, enables --now, and enables linger", async () => {
		const { runner, mgr } = make();
		const result = await mgr.install("[Unit]\n", { linger: true, replace: false });
		expect(result).toEqual({ ok: true, value: [] });
		expect(readFileSync(mgr.unitPath, "utf-8")).toBe("[Unit]\n");
		expect(runner.calls).toEqual([
			["systemctl", "--user", "daemon-reload"],
			["systemctl", "--user", "enable", "--now", "bound.service"],
			["loginctl", "enable-linger", "kara"],
		]);
	});

	it("restarts a replaced unit and skips linger with --no-linger", async () => {
		const { runner, mgr } = make();
		await mgr.install("[Unit]\n", { linger: false, replace: true });
		expect(runner.calls).toEqual([
			["systemctl", "--user", "daemon-reload"],
			["systemctl", "--user", "enable", "--now", "bound.service"],
			["systemctl", "--user", "restart", "bound.service"],
		]);
	});

	it("turns a linger failure into a warning, not an install failure", async () => {
		const { mgr } = make(
			mockRunner({ "loginctl enable-linger": { code: 1, stderr: "Access denied" } }),
		);
		const result = await mgr.install("[Unit]\n", { linger: true, replace: false });
		expect(result.ok).toBe(true);
		const warnings = result.ok ? result.value : [];
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("Access denied");
		expect(warnings[0]).toContain("sudo loginctl enable-linger kara");
	});

	it("fails the install when systemctl fails", async () => {
		const { runner, mgr } = make(
			mockRunner({ "systemctl --user enable": { code: 1, stderr: "Failed to connect to bus" } }),
		);
		const result = await mgr.install("[Unit]\n", { linger: true, replace: false });
		expect(!result.ok && result.error).toContain("Failed to connect to bus");
		expect(runner.calls.some((c) => c[0] === "loginctl")).toBe(false);
	});

	it("uninstalls with disable --now, unlink, daemon-reload and never touches linger", async () => {
		const { runner, mgr } = make(
			mockRunner({
				"systemctl --user disable": { code: 1 },
				"systemctl --user show": { stdout: "LoadState=not-found\nActiveState=inactive\n" },
			}),
		);
		await mgr.install("[Unit]\n", { linger: false, replace: false });
		runner.calls.length = 0;
		expect((await mgr.uninstall()).ok).toBe(true);
		expect(existsSync(mgr.unitPath)).toBe(false);
		expect(runner.calls).toEqual([
			["systemctl", "--user", "disable", "--now", "bound.service"],
			["systemctl", "--user", "show", "bound.service", "-p", "LoadState,ActiveState"],
			["systemctl", "--user", "daemon-reload"],
		]);
		expect(runner.calls.some((c) => c.join(" ").includes("linger"))).toBe(false);
	});

	it("stops with systemctl --user stop", async () => {
		const { runner, mgr } = make();
		expect((await mgr.stop()).ok).toBe(true);
		expect(runner.calls).toEqual([["systemctl", "--user", "stop", "bound.service"]]);
	});

	it("reports an active unit from systemctl show", async () => {
		const { runner, mgr } = make(
			mockRunner({
				"systemctl --user show": {
					stdout:
						"LoadState=loaded\nActiveState=active\nSubState=running\nMainPID=321\nExecMainStatus=0\n",
				},
			}),
		);
		expect(await mgr.status()).toEqual({
			manager: "systemd",
			installed: true,
			active: true,
			pid: 321,
			detail: "active (running)",
		});
		expect(runner.calls[0]).toEqual([
			"systemctl",
			"--user",
			"show",
			"bound.service",
			"-p",
			"LoadState,ActiveState,SubState,MainPID,ExecMainStatus",
		]);
	});

	it("reports a failed unit's exit status, and an unknown unit as not installed", async () => {
		const failed = make(
			mockRunner({
				"systemctl --user show": {
					stdout:
						"LoadState=loaded\nActiveState=failed\nSubState=failed\nMainPID=0\nExecMainStatus=1\n",
				},
			}),
		);
		expect(await failed.mgr.status()).toMatchObject({
			installed: true,
			active: false,
			pid: null,
			detail: "failed (failed), last exit status 1",
		});
		const missing = make(
			mockRunner({ "systemctl --user show": { stdout: "LoadState=not-found\n" } }),
		);
		expect(await missing.mgr.status()).toMatchObject({ installed: false, active: false });
		const empty = make(mockRunner({ "systemctl --user show": { stdout: "" } }));
		expect(await empty.mgr.status()).toMatchObject({
			installed: false,
			detail: "unknown (unknown)",
		});
	});

	it("reports a failing systemctl show", async () => {
		const { mgr } = make(mockRunner({ "systemctl --user show": { code: 1, stderr: "no bus" } }));
		expect(await mgr.status()).toMatchObject({ installed: false, active: false });
		expect((await mgr.status()).detail).toContain("no bus");
	});
});
