import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { bunCommandRunner, commandFailure, selectServiceManager, writeUnitFile } from "../manager";
import { mockRunner } from "./mock-runner";

describe("selectServiceManager", () => {
	it("picks launchd on darwin and systemd on linux", () => {
		const runner = mockRunner();
		const mac = selectServiceManager("darwin", runner, 501, { home: "/Users/a", user: "a" });
		const linux = selectServiceManager("linux", runner, 1000, { home: "/home/a", user: "a" });
		expect(mac.ok && mac.value.kind).toBe("launchd");
		// The unit file lives on the host filesystem, so it joins with the host separator.
		expect(mac.ok && mac.value.unitPath).toBe(
			join("/Users/a", "Library", "LaunchAgents", "dev.bound.agent.plist"),
		);
		expect(linux.ok && linux.value.kind).toBe("systemd");
		expect(linux.ok && linux.value.unitPath).toBe(
			join("/home/a", ".config", "systemd", "user", "bound.service"),
		);
	});

	it("defaults home and user from the OS", () => {
		const selected = selectServiceManager("linux", mockRunner(), 1000);
		expect(selected.ok).toBe(true);
	});

	it("points Windows at #27 slice D and refuses other platforms", () => {
		const win = selectServiceManager("win32", mockRunner(), 0);
		expect(!win.ok && win.error).toContain("#27 slice D");
		const bsd = selectServiceManager("freebsd", mockRunner(), 0);
		expect(!bsd.ok && bsd.error).toContain("not supported on freebsd");
	});
});

describe("commandFailure", () => {
	it("names the command, code, and first output line", () => {
		expect(commandFailure(["a", "b"], { code: 5, stdout: "", stderr: "boom\nmore" })).toBe(
			"`a b` exited 5: boom",
		);
		expect(commandFailure(["a"], { code: 1, stdout: "out", stderr: "" })).toBe("`a` exited 1: out");
		expect(commandFailure(["a"], { code: 1, stdout: "", stderr: "" })).toBe("`a` exited 1");
	});
});

describe("writeUnitFile", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "bound-unit-"));
	});
	afterEach(() => cleanupTmpDirSync(dir));

	it("creates parent directories and writes the text", () => {
		const path = join(dir, "a", "b", "unit");
		writeUnitFile(path, "hello\n");
		expect(readFileSync(path, "utf-8")).toBe("hello\n");
		if (process.platform !== "win32") expect(statSync(path).mode & 0o022).toBe(0);
	});
});

describe("bunCommandRunner", () => {
	it("captures stdout, stderr, and the exit code", async () => {
		const result = await bunCommandRunner.run([
			process.execPath,
			"-e",
			"console.log('out'); console.error('err'); process.exit(3)",
		]);
		expect(result).toEqual({ code: 3, stdout: "out\n", stderr: "err\n" });
	});

	it("reports a missing binary as code 127", async () => {
		const result = await bunCommandRunner.run(["/nonexistent/bound-test-binary"]);
		expect(result.code).toBe(127);
		expect(result.stderr).not.toBe("");
	});
});
