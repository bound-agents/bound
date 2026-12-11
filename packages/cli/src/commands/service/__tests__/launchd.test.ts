import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import {
	createLaunchdManager,
	escapeXml,
	LAUNCHD_LABEL,
	parseLaunchctlPrint,
	parseLaunchdPlist,
	renderLaunchdPlist,
} from "../launchd";
import { resolveServicePaths } from "../paths";
import { mockRunner } from "./mock-runner";

const COMPILED = "/$bunfs/root/bound";
const ENV = { home: "/Users/kara", path: "/usr/local/bin:/usr/bin:/bin" };

describe("renderLaunchdPlist", () => {
	const paths = resolveServicePaths(
		"/Users/kara/bound/config",
		"/usr/local/bin/bound",
		COMPILED,
		"darwin",
	);
	const plist = renderLaunchdPlist(paths, ENV);

	it("runs supervise with the absolute config dir from the init root", () => {
		expect(plist).toContain(`<string>${LAUNCHD_LABEL}</string>`);
		expect(plist).toContain(
			[
				"\t<array>",
				"\t\t<string>/usr/local/bin/bound</string>",
				"\t\t<string>supervise</string>",
				"\t\t<string>--config-dir</string>",
				"\t\t<string>/Users/kara/bound/config</string>",
				"\t</array>",
			].join("\n"),
		);
		expect(plist).toMatch(/<key>WorkingDirectory<\/key>\s*<string>\/Users\/kara\/bound<\/string>/);
	});

	it("passes only HOME and PATH, restarts on failure, and logs to service.log", () => {
		const envBlock = /<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/.exec(plist)?.[1];
		expect([...(envBlock ?? "").matchAll(/<key>(\w+)<\/key>/g)].map((m) => m[1])).toEqual([
			"HOME",
			"PATH",
		]);
		expect(plist).toMatch(/<key>RunAtLoad<\/key>\s*<true\/>/);
		expect(plist).toMatch(
			/<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key>\s*<false\/>/,
		);
		expect(plist).toMatch(
			/<key>StandardOutPath<\/key>\s*<string>\/Users\/kara\/bound\/data\/service.log<\/string>/,
		);
		expect(plist).toMatch(
			/<key>StandardErrorPath<\/key>\s*<string>\/Users\/kara\/bound\/data\/service.log<\/string>/,
		);
		expect(plist).toMatch(/<key>ProcessType<\/key>\s*<string>Standard<\/string>/);
		expect(plist).not.toContain("<string>Background</string>");
	});

	it("XML-escapes interpolated paths and round-trips them", () => {
		const odd = resolveServicePaths(
			"/Users/k&r <a>/b'\"/config",
			"/opt/b&d/bound",
			COMPILED,
			"darwin",
		);
		const text = renderLaunchdPlist(odd, { home: "/Users/k&r", path: "/a<b" });
		expect(text).toContain("/Users/k&amp;r &lt;a&gt;/b&apos;&quot;/config");
		expect(text).toContain("<string>/a&lt;b</string>");
		expect(text).not.toContain("k&r <a>");
		expect(parseLaunchdPlist(text)).toEqual({
			execPath: "/opt/b&d/bound",
			configDir: "/Users/k&r <a>/b'\"/config",
		});
	});
});

describe("escapeXml", () => {
	it("escapes all five predefined entities", () => {
		expect(escapeXml(`&<>"'`)).toBe("&amp;&lt;&gt;&quot;&apos;");
	});
});

describe("parseLaunchdPlist", () => {
	it("rejects plists bound did not write", () => {
		expect(parseLaunchdPlist("<plist/>")).toBeNull();
		expect(
			parseLaunchdPlist(
				"<key>ProgramArguments</key><array><string>/bin/x</string><string>start</string></array>",
			),
		).toBeNull();
		expect(
			parseLaunchdPlist(
				"<key>ProgramArguments</key><array><string>/b</string><string>start</string><string>--config-dir</string><string>/c</string></array>",
			),
		).toBeNull();
	});
});

describe("parseLaunchctlPrint", () => {
	it("reads state and pid", () => {
		expect(
			parseLaunchctlPrint("gui/501/dev.bound.agent = {\n\tstate = running\n\tpid = 4242\n"),
		).toEqual({ state: "running", pid: 4242 });
		expect(parseLaunchctlPrint("\tstate = not running\n")).toEqual({
			state: "not running",
			pid: null,
		});
	});
});

describe("createLaunchdManager", () => {
	let home: string;
	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "bound-launchd-"));
	});
	afterEach(() => cleanupTmpDirSync(home));

	const make = (runner = mockRunner()) => ({
		runner,
		mgr: createLaunchdManager({ runner, uid: 501, home, user: "kara" }),
	});

	it("writes the plist, boots out any old instance, and bootstraps the new one", async () => {
		const { runner, mgr } = make(
			mockRunner({ "launchctl bootout": { code: 3, stderr: "no such" } }),
		);
		const result = await mgr.install("<plist/>", { linger: true, replace: false });
		expect(result).toEqual({ ok: true, value: [] });
		expect(readFileSync(mgr.unitPath, "utf-8")).toBe("<plist/>");
		expect(runner.calls).toEqual([
			["launchctl", "bootout", "gui/501/dev.bound.agent"],
			["launchctl", "bootstrap", "gui/501", mgr.unitPath],
		]);
	});

	it("reports a bootstrap failure", async () => {
		const { mgr } = make(
			mockRunner({ "launchctl bootstrap": { code: 5, stderr: "Input/output error" } }),
		);
		const result = await mgr.install("<plist/>", { linger: false, replace: true });
		expect(!result.ok && result.error).toContain("exited 5: Input/output error");
	});

	it("uninstalls even when the agent is not loaded", async () => {
		const { runner, mgr } = make(mockRunner({ "launchctl bootout": { code: 113 } }));
		await mgr.install("<plist/>", { linger: false, replace: false });
		expect((await mgr.uninstall()).ok).toBe(true);
		expect(existsSync(mgr.unitPath)).toBe(false);
		expect((await mgr.uninstall()).ok).toBe(true);
		expect(runner.calls.at(-1)).toEqual(["launchctl", "bootout", "gui/501/dev.bound.agent"]);
	});

	it("stops with launchctl kill SIGTERM", async () => {
		const ok = make();
		expect((await ok.mgr.stop()).ok).toBe(true);
		expect(ok.runner.calls).toEqual([["launchctl", "kill", "SIGTERM", "gui/501/dev.bound.agent"]]);
		const bad = make(mockRunner({ "launchctl kill": { code: 3, stderr: "no such process" } }));
		const result = await bad.mgr.stop();
		expect(!result.ok && result.error).toContain("no such process");
	});

	it("reports status from launchctl print", async () => {
		const running = make(
			mockRunner({ "launchctl print": { stdout: "\tstate = running\n\tpid = 77\n" } }),
		);
		expect(await running.mgr.status()).toEqual({
			manager: "launchd",
			installed: true,
			active: true,
			pid: 77,
			detail: "state = running",
		});
		const idle = make(mockRunner({ "launchctl print": { stdout: "" } }));
		expect((await idle.mgr.status()).detail).toBe("state = unknown");
	});

	it("distinguishes not loaded from not installed", async () => {
		const { mgr } = make(mockRunner({ "launchctl print": { code: 113 } }));
		expect(await mgr.status()).toMatchObject({
			installed: false,
			active: false,
			detail: "not installed",
		});
		await mgr.install("<plist/>", { linger: false, replace: false });
		expect(await mgr.status()).toMatchObject({
			installed: true,
			active: false,
			detail: "not loaded",
		});
	});
});
